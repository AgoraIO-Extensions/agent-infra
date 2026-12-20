import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { Loader, Metafile } from "esbuild";
import {
	diagnosticCodeFormat,
	diagnosticTypes,
	inventoryStages,
	safeInventoryDetail,
	snapshotInventoryError,
} from "./consumption-diagnostics.ts";
import { isPreviewSlot } from "./preview-slot.ts";

const toolRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const workerEntry = "deploy/ack/normal-consumption-worker.ts";
const configPath = "packages/config/tsconfig.base.json";
const toolFiles = new Set([
	workerEntry,
	"deploy/ack/consumption-hash.ts",
	"deploy/ack/consumption-scheduling.ts",
	"deploy/ack/consumption-producer.ts",
	"deploy/ack/consumption-diagnostics.ts",
	"deploy/ack/preview-slot.ts",
	"package.json",
	configPath,
]);
const sourceSha = /^[a-f0-9]{40}$/u;
const gitEnvironment = () =>
	Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")));

function git(root: string, args: string[]) {
	return execFileSync(
		"git",
		["--no-optional-locks", "--no-replace-objects", "--literal-pathspecs", "-C", root, ...args],
		{
			env: gitEnvironment(),
			encoding: "utf8",
			maxBuffer: 16 * 1024 * 1024,
			timeout: 30_000,
			stdio: ["ignore", "pipe", "pipe"],
		},
	);
}

function checkout(root: string, sha: string) {
	if (!isAbsolute(root) || !sourceSha.test(sha)) throw new Error("CACHE_SOURCE_WORKTREE_MISMATCH");
	const worktree = realpathSync(root);
	const requireUnchanged = () => {
		if (
			realpathSync(root) !== worktree ||
			git(worktree, ["rev-parse", "--show-toplevel"]).trim() !== worktree ||
			git(worktree, ["rev-parse", "HEAD"]).trim() !== sha ||
			git(worktree, ["status", "--porcelain", "--untracked-files=all"]).trim()
		)
			throw new Error("CACHE_SOURCE_WORKTREE_CHANGED");
	};
	requireUnchanged();
	const entries = git(worktree, ["ls-tree", "-rz", "--full-tree", sha]).split("\0").filter(Boolean);
	const blobs = new Map<string, string>();
	const tracked = new Set<string>();
	for (const entry of entries) {
		const tab = entry.indexOf("\t");
		const file = entry.slice(tab + 1);
		tracked.add(file);
		const blob = /^(?:100644|100755) blob ([a-f0-9]{40})$/u.exec(entry.slice(0, tab))?.[1];
		if (blob) blobs.set(file, blob);
	}
	return { worktree, requireUnchanged, blobs, tracked };
}

function relativeInput(root: string, file: string) {
	const path = relative(root, file);
	if (!path || isAbsolute(path) || path === ".." || path.startsWith(".." + sep))
		throw new Error("CACHE_WORKER_PROJECTION_UNVERIFIED");
	return path;
}

function blobId(bytes: Buffer) {
	return createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
}

function readVerified(root: string, path: string, expected: string | undefined) {
	const file = join(root, path);
	if (!expected || realpathSync(file) !== file || !lstatSync(file).isFile())
		throw new Error("CACHE_WORKER_PROJECTION_UNVERIFIED");
	const bytes = readFileSync(file);
	if (blobId(bytes) !== expected) throw new Error("CACHE_WORKER_PROJECTION_UNVERIFIED");
	return bytes;
}

const loaders: Readonly<Record<string, Loader>> = {
	ts: "ts",
	mts: "ts",
	cts: "ts",
	tsx: "tsx",
	js: "js",
	mjs: "js",
	cjs: "js",
	jsx: "jsx",
	json: "json",
};

function preferredInputs(inputs: Metafile["inputs"]) {
	const absent = new Set<string>();
	for (const [file, input] of Object.entries(inputs)) {
		for (const edge of input.imports) {
			if (edge.external) continue;
			if (!edge.original?.startsWith(".")) throw new Error("CACHE_WORKER_PROJECTION_UNVERIFIED");
			const requested = join(dirname(file), edge.original);
			if (requested === edge.path) continue;
			const candidates = requested.endsWith(".js")
				? [requested, requested.slice(0, -3) + ".ts", requested.slice(0, -3) + ".tsx"]
				: ["", ".tsx", ".ts", ".jsx", ".js", ".css", ".json"].map((extension) => requested + extension);
			const resolved = candidates.indexOf(edge.path);
			if (resolved < 0) throw new Error("CACHE_WORKER_PROJECTION_UNVERIFIED");
			for (const earlier of candidates.slice(0, resolved)) absent.add(earlier);
		}
	}
	return absent;
}

/** The caller provides the admitted tool and App SHAs. Only the tool checkout can provide the Worker adapter. */
export async function buildNormalProducer({
	toolsSha,
	appWorktree,
	appSha,
}: {
	toolsSha: string;
	appWorktree: string;
	appSha: string;
}) {
	try {
		const tools = checkout(toolRoot, toolsSha);
		const app = checkout(appWorktree, appSha);
		const captured = new Map<string, string>();
		const read = (path: string) => {
			const expected = tools.blobs.get(path);
			if (!toolFiles.has(path) && expected !== app.blobs.get(path)) throw new Error();
			const bytes = readVerified(tools.worktree, path, expected);
			if (!toolFiles.has(path)) readVerified(app.worktree, path, expected);
			if (!expected) throw new Error();
			captured.set(path, expected);
			return bytes;
		};
		read("deploy/ack/consumption-producer.ts");
		read("deploy/ack/consumption-diagnostics.ts");
		read("deploy/ack/preview-slot.ts");
		read("package.json");
		const tsconfigRaw = read(configPath).toString("utf8");
		const esbuild: typeof import("esbuild") = createRequire(join(tools.worktree, "package.json"))(
			"esbuild",
		);
		const result = await esbuild.build({
			entryPoints: [join(tools.worktree, workerEntry)],
			absWorkingDir: tools.worktree,
			bundle: true,
			write: false,
			platform: "node",
			format: "cjs",
			packages: "external",
			metafile: true,
			tsconfigRaw,
			logLevel: "silent",
			plugins: [
				{
					name: "verified-consumption-sources",
					setup(build) {
						build.onLoad({ filter: /.*/, namespace: "file" }, (input) => {
							const path = relativeInput(tools.worktree, input.path);
							const loader = loaders[path.split(".").at(-1) ?? ""];
							if (!loader) throw new Error();
							return { contents: read(path), loader, resolveDir: dirname(input.path) };
						});
					},
				},
			],
		});
		const [output] = result.outputFiles ?? [];
		if (!output || result.outputFiles?.length !== 1 || !result.metafile || !captured.has(workerEntry))
			throw new Error();
		const inputs = result.metafile.inputs;
		if (!Object.keys(inputs).every((path) => captured.has(path))) throw new Error();
		const absent = preferredInputs(inputs);
		const requireUnchanged = () => {
			try {
				tools.requireUnchanged();
				app.requireUnchanged();
				for (const [path, expected] of captured) {
					readVerified(tools.worktree, path, expected);
					if (!toolFiles.has(path)) readVerified(app.worktree, path, expected);
				}
				for (const path of absent) {
					for (const source of [tools, app]) {
						const file = resolve(source.worktree, path);
						relativeInput(source.worktree, file);
						if (source.tracked.has(path) || lstatSync(file, { throwIfNoEntry: false }))
							throw new Error();
					}
				}
			} catch {
				throw new Error("CACHE_WORKER_PROJECTION_UNVERIFIED");
			}
		};
		requireUnchanged();
		const externals = [
			...new Set(
				Object.values(result.metafile.outputs).flatMap((file) =>
					file.imports
						.filter((edge) => edge.external && edge.kind !== "dynamic-import")
						.map((edge) => edge.path),
				),
			),
		].sort();
		return { program: { code: output.text, externals }, requireUnchanged };
	} catch {
		throw new Error("CACHE_WORKER_PROJECTION_UNVERIFIED");
	}
}

/** Select the approved tools for the operator's environment and bind them to the release checkout. */
export async function prepareConsumptionProducer(
	environment: string,
	release: { sha: string },
	env: NodeJS.ProcessEnv = process.env,
) {
	const invalid = new Error("CACHE_PRODUCER_SOURCE_INVALID");
	const production = environment === "prod";
	const {
		AGENT_INFRA_CHART_DIR: chart = "",
		AGENT_INFRA_SOURCE_WORKTREE: appWorktree = "",
		AGENT_INFRA_PRODUCTION_EXECUTOR_SHA,
		GITHUB_SHA,
		GITHUB_WORKSPACE = "",
		GITHUB_REPOSITORY,
		GITHUB_REF,
		GITHUB_REF_PROTECTED,
	} = env;
	const toolsSha = production ? AGENT_INFRA_PRODUCTION_EXECUTOR_SHA : GITHUB_SHA;
	if (
		!toolsSha ||
		!sourceSha.test(toolsSha) ||
		!isAbsolute(appWorktree) ||
		(!production &&
			(!isPreviewSlot(environment) ||
				GITHUB_REPOSITORY !== "AgoraIO-Extensions/agent-infra" ||
				GITHUB_REF !== "refs/heads/main" ||
				GITHUB_REF_PROTECTED !== "true" ||
				!isAbsolute(GITHUB_WORKSPACE)))
	)
		throw invalid;
	const checkAuthority = () => {
		try {
			if (
				!isAbsolute(chart) ||
				realpathSync(chart) !== join(toolRoot, "deploy/ack/chart") ||
				(!production && realpathSync(GITHUB_WORKSPACE) !== toolRoot)
			)
				throw invalid;
			if (production)
				git(toolRoot, ["merge-base", "--is-ancestor", toolsSha, "refs/remotes/origin/main"]);
		} catch {
			throw invalid;
		}
	};
	checkAuthority();
	const assembled = await buildNormalProducer({ toolsSha, appWorktree, appSha: release.sha });
	const requireUnchanged = () => {
		checkAuthority();
		assembled.requireUnchanged();
	};
	requireUnchanged();
	return { program: assembled.program, requireUnchanged };
}

export function normalProgramLoader(requireRoot = "/app/package.json", diagnostics = false) {
	return `
let stage='INPUT',inventoryStage='ENTRY';
const inventoryStages=${JSON.stringify(inventoryStages)};
const snapshotInventoryError=${snapshotInventoryError.toString()};
const safeInventoryDetail=${safeInventoryDetail.toString()};
const diagnosticTypes=${JSON.stringify(diagnosticTypes)};
const diagnosticCodeFormat=${diagnosticCodeFormat.toString()};
const timer=setTimeout(()=>{process.stderr.write('CACHE_NORMAL_ENUMERATION_TIMEOUT\\n');process.exit(1);},55000);
try{
 const chunks=[];for await(const c of process.stdin)chunks.push(c);
 const envelope=JSON.parse(Buffer.concat(chunks).toString('utf8'));
 const {createRequire}=await import('node:module');const nativeRequire=createRequire(${JSON.stringify(requireRoot)});
 stage='MODULE_IMPORT';
 const external=new Map(await Promise.all(envelope.program.externals.map(async name=>[name,await import(name)])));
 stage='MODULE_EVALUATION';
 const m={exports:{}};new Function('require','module','exports',envelope.program.code)(name=>external.get(name)??nativeRequire(name),m,m.exports);
 stage='INVENTORY';
 const result=await m.exports.readNormalInventory(envelope.request,undefined,value=>{if(inventoryStages.includes(value))inventoryStage=value;});
 process.stdout.write(JSON.stringify(result),()=>process.exit(0));
}catch(error){
 const snapshot=snapshotInventoryError(error,${diagnostics === true}&&stage==='INVENTORY');
 let category='UNKNOWN';
 if(['MODULE_NOT_FOUND','ERR_MODULE_NOT_FOUND','ERR_PACKAGE_PATH_NOT_EXPORTED'].includes(snapshot.code))category='MODULE_RESOLUTION';
 else if(['42501','28P01','28000'].includes(snapshot.code))category='DATABASE_PERMISSION';
 else if(['42P01','42703','3F000'].includes(snapshot.code))category='DATABASE_SCHEMA';
 else if(['ECONNREFUSED','ETIMEDOUT','CONNECT_TIMEOUT','CONNECTION_CLOSED','ENOTFOUND'].includes(snapshot.code))category='DATABASE_CONNECTION';
 else if(['ENOENT','EACCES','ENOTDIR'].includes(snapshot.code))category='FILESYSTEM';
 const diagnostic=${diagnostics === true}?('CACHE_NORMAL_DIAGNOSTIC_'+stage+'_'+category+'\\n'):'';
 const detail=${diagnostics === true}&&stage==='INVENTORY'?'CACHE_NORMAL_DETAIL '+JSON.stringify(safeInventoryDetail(inventoryStage,undefined,snapshot))+'\\n':'';
 process.stderr.write(diagnostic+detail+(typeof snapshot.message==='string'&&/^CACHE_NORMAL_[A-Z_]{1,80}$/.test(snapshot.message)?snapshot.message:'CACHE_NORMAL_ENUMERATION_UNAVAILABLE')+'\\n',()=>process.exit(1));}
finally{clearTimeout(timer);}`;
}
