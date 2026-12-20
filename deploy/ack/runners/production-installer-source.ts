import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync,
	realpathSync, symlinkSync, unlinkSync, writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import type * as Evaluation from "../production-evaluation-input.ts";
import type * as Workload from "../production-workload-adoption.ts";

const invalid = "DEPLOY_EVALUATION_INSTALLER_SOURCE_INVALID";
const ack = "deploy/ack";
const chartPath = `${ack}/chart`;
const renderer = "production-evaluation-input.ts";
const evaluationFiles = [renderer, "production-configuration.ts", "production-image-markers.ts", "production-render-values.ts"];
const adoption = "production-workload-adoption.ts";
const workloadFiles = [adoption, "ordinary-manifest-revision.ts"];
const gitOverrides = /^GIT_(?:DIR|COMMON_DIR|WORK_TREE|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|GRAFT_FILE|SHALLOW_FILE|NAMESPACE|EXEC_PATH|CONFIG(?:_.*)?)$/u;

type Installer = ReturnType<typeof Evaluation.prepareProductionEvaluationInstallation>;
type SelectedInstaller = Readonly<Pick<Installer, "chart" | "requireUnchanged" | "renderSelectedValues">>;
export type CachePlanInstaller = SelectedInstaller & Readonly<Pick<Installer, "cachePlanWorkerConfiguration">>;
type CandidateInput = Omit<Parameters<typeof Workload.renderSelectedProductionWorkloadCandidate>[0], "installer">;
type AdoptionInput = Omit<Parameters<typeof Workload.prepareSelectedProductionWorkloadAdoption>[0], "installer">;
type SelectedWorkload = Readonly<{
	renderSelectedProductionWorkloadCandidate(input: CandidateInput): ReturnType<typeof Workload.renderSelectedProductionWorkloadCandidate>;
	prepareSelectedProductionWorkloadAdoption(input: AdoptionInput): ReturnType<typeof Workload.prepareSelectedProductionWorkloadAdoption>;
}>;
type Base = { sourceRoot: string; installer: SelectedInstaller };
type Loaded = Base & { workload?: SelectedWorkload };
type CachePlanSource = Omit<Base, "installer"> & { installer: CachePlanInstaller };
type Options = ({ workloadAdoption?: boolean; cachePlan?: false } |
	{ workloadAdoption?: false; cachePlan: true }) & { env?: NodeJS.ProcessEnv };

function git(root: string, ...args: string[]) {
	return execFileSync("git", ["--no-optional-locks", "--no-replace-objects", "--literal-pathspecs", "-C", root, ...args], {
		env: Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_"))),
		timeout: 30_000, maxBuffer: 8 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"],
	});
}

function checkout(root: string, sha: string) {
	// The delegated App checks also run Git. Refuse ambient overrides before invoking them.
	assert(!Object.keys(process.env).some(key => gitOverrides.test(key)));
	assert(git(root, "rev-parse", "--show-toplevel").toString().trimEnd() === root &&
		git(root, "rev-parse", "HEAD").toString().trimEnd() === sha &&
		git(root, "status", "--porcelain", "--untracked-files=all").length === 0 &&
		git(root, "ls-files", "--others", "-z", "--", chartPath).length === 0);
	git(root, "merge-base", "--is-ancestor", sha, "refs/remotes/origin/main");
}

function file(path: string) {
	assert(realpathSync(path) === path);
	const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		const previous = fstatSync(fd);
		assert(previous.isFile());
		const bytes = readFileSync(fd);
		const current = fstatSync(fd);
		const named = lstatSync(path);
		assert(named.isFile() && previous.ino === named.ino && previous.dev === named.dev &&
			current.mtimeMs === previous.mtimeMs && current.ctimeMs === previous.ctimeMs && bytes.length === previous.size);
		return { bytes, identity: [previous.dev, previous.ino, previous.mode, previous.ctimeMs, previous.mtimeMs] };
	} finally {
		closeSync(fd);
	}
}

type Snapshot = ReturnType<typeof file>;

function tree(root: string) {
	assert(realpathSync(root) === root && lstatSync(root).isDirectory());
	const files = new Map<string, Snapshot>();
	const visit = (directory: string) => {
		for (const entry of readdirSync(join(root, directory), { withFileTypes: true })) {
			const name = join(directory, entry.name);
			if (entry.isDirectory()) visit(name);
			else files.set(name, file(join(root, name)));
		}
	};
	visit("");
	return files;
}

function gitFiles(root: string, sha: string, required: string[]) {
	const objects = new Map<string, Snapshot>();
	for (const row of git(root, "ls-tree", "-rz", sha, "--", chartPath, ...required).toString("utf8").split("\0").filter(Boolean)) {
		const entry = /^100(?:644|755) blob ([0-9a-f]{40})\t(.+)$/su.exec(row);
		assert(entry);
		const [, blob, path] = entry;
		assert(required.includes(path) || path.startsWith(chartPath + "/"));
		const current = file(join(root, path));
		const bytes = git(root, "cat-file", "blob", blob);
		assert(current.bytes.equals(bytes) && createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex") === blob);
		objects.set(path, current);
	}
	assert(required.every(path => objects.has(path)) && objects.has(`${chartPath}/Chart.yaml`));
	return objects;
}

function contains(root: string, path: string) {
	const name = relative(root, path);
	return name && name !== ".." && !name.startsWith(".." + sep) && !isAbsolute(name);
}

function privateDirectory(path: string) {
	const stat = lstatSync(path);
	assert(stat.isDirectory() && !(stat.mode & 0o077) && stat.uid === process.getuid?.());
	return [stat.dev, stat.ino, stat.mode];
}

function assertCopies(actual: Map<string, Snapshot>, source: Map<string, Snapshot>) {
	assert(actual.size === source.size);
	for (const [name, original] of source) {
		const copied = actual.get(name);
		assert(copied && (copied.identity[2] & 0o7777) === 0o400 && copied.bytes.equals(original.bytes));
	}
}

export function loadProductionEvaluationInstaller(directory: string, options: Options & { workloadAdoption: true }): Promise<Base & { workload: SelectedWorkload }>;
export function loadProductionEvaluationInstaller(directory: string, options: Options & { cachePlan: true }): Promise<CachePlanSource>;
export function loadProductionEvaluationInstaller(directory: string, options?: Options): Promise<Loaded>;
export async function loadProductionEvaluationInstaller(directory: string, { workloadAdoption = false, cachePlan = false, env = process.env }: Options = {}): Promise<Loaded | CachePlanSource> {
	try {
		assert(!cachePlan || !workloadAdoption);
		const sourceEnv = { ...env };
		const chartInput = sourceEnv.AGENT_INFRA_CHART_DIR ?? "";
		const sha = sourceEnv.AGENT_INFRA_PRODUCTION_EXECUTOR_SHA ?? "";
		assert(isAbsolute(chartInput) && /^[a-f0-9]{40}$/u.test(sha) && sha.length === 40);
		const root = resolve(chartInput, "../../..");
		assert(resolve(chartInput) === join(root, chartPath) && realpathSync(chartInput) === resolve(chartInput) &&
			(sourceEnv.AGENT_INFRA_EVALUATION_RENDERER_MODULE === undefined ||
				sourceEnv.AGENT_INFRA_EVALUATION_RENDERER_MODULE === join(root, ack, renderer)));
		checkout(root, sha);
		const work = realpathSync(directory);
		const workIdentity = privateDirectory(directory);
		const modules = [...evaluationFiles, ...(workloadAdoption ? workloadFiles : [])];
		for (const name of ["chart", "yaml", "node_modules", ...modules])
			assert(!lstatSync(join(work, name), { throwIfNoEntry: false }));
		const originals = gitFiles(root, sha, ["package.json", ...modules.map(name => join(ack, name))]);
		const chartFiles = new Map([...originals].filter(([path]) => path.startsWith(chartPath + "/"))
			.map(([path, snapshot]) => [relative(chartPath, path), snapshot]));
		const dependencies = join(root, "node_modules");
		const yamlLink = join(dependencies, "yaml");
		const yaml = realpathSync(yamlLink);
		assert(realpathSync(dependencies) === dependencies && contains(dependencies, yaml));
		const yamlFiles = tree(yaml);
		const pinned = JSON.parse(originals.get("package.json")!.bytes.toString("utf8")).devDependencies?.yaml;
		const manifest = JSON.parse(yamlFiles.get("package.json")!.bytes.toString("utf8"));
		assert(typeof pinned === "string" && manifest.name === "yaml" && manifest.version === pinned &&
			Object.keys(manifest.dependencies ?? {}).length === 0);

		for (const name of [renderer, ...(workloadAdoption ? workloadFiles : [])])
			writeFileSync(join(work, name), originals.get(join(ack, name))!.bytes, { flag: "wx", mode: 0o400 });
		const stagedYaml = join(work, "node_modules/yaml");
		mkdirSync(join(work, "node_modules"), { mode: 0o700 });
		mkdirSync(stagedYaml, { mode: 0o700 });
		for (const [name, { bytes }] of yamlFiles) {
			const path = join(stagedYaml, name);
			mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
			writeFileSync(path, bytes, { flag: "wx", mode: 0o400 });
		}
		const evaluation = await import(pathToFileURL(join(work, renderer)).href) as typeof Evaluation;
		const prepared = evaluation.prepareProductionEvaluationInstallation(work, sourceEnv);
		// The App creates this link. Use the private package snapshot for both staged entry points.
		const workYaml = join(work, "yaml");
		assert(lstatSync(workYaml).isSymbolicLink() && realpathSync(workYaml) === yaml);
		unlinkSync(workYaml);
		symlinkSync(stagedYaml, workYaml, "dir");
		const chart = join(work, "chart");
		assert(prepared.chart === chart);
		const copiedChart = tree(chart);
		const copiedYaml = tree(stagedYaml);
		const copiedModules = new Map(modules.map(name => [name, file(join(work, name))]));
		assertCopies(copiedChart, chartFiles);
		assertCopies(copiedYaml, yamlFiles);
		assertCopies(copiedModules, new Map(modules.map(name => [name, originals.get(join(ack, name))!])));

		function requireUnchanged() {
			try {
				checkout(root, sha);
				assert(isDeepStrictEqual(privateDirectory(directory), workIdentity) && realpathSync(directory) === work &&
					realpathSync(yamlLink) === yaml && isDeepStrictEqual(tree(yaml), yamlFiles) &&
					lstatSync(workYaml).isSymbolicLink() && realpathSync(workYaml) === stagedYaml &&
					isDeepStrictEqual(tree(stagedYaml), copiedYaml) && isDeepStrictEqual(tree(chart), copiedChart));
				for (const [path, snapshot] of originals)
					assert(isDeepStrictEqual(file(join(root, path)), snapshot));
				for (const [name, snapshot] of copiedModules)
					assert(isDeepStrictEqual(file(join(work, name)), snapshot));
			} catch {
				throw new Error(invalid);
			}
			return prepared.requireUnchanged();
		}
		requireUnchanged();
		const installer: SelectedInstaller = Object.freeze({
			chart, requireUnchanged,
			async renderSelectedValues(...args: Parameters<Installer["renderSelectedValues"]>) {
				requireUnchanged();
				const values = await prepared.renderSelectedValues(...args);
				requireUnchanged();
				return values;
			},
		});
		if (cachePlan) {
			assert(typeof prepared.cachePlanWorkerConfiguration === "function");
			return { sourceRoot: root, installer: Object.freeze({
				...installer,
				cachePlanWorkerConfiguration(...args: Parameters<Installer["cachePlanWorkerConfiguration"]>) {
					requireUnchanged();
					try { return prepared.cachePlanWorkerConfiguration(...args); }
					finally { requireUnchanged(); }
				},
			}) };
		}
		if (!workloadAdoption) return { sourceRoot: root, installer };
		const loaded = await import(pathToFileURL(join(work, adoption)).href) as typeof Workload;
		assert(typeof loaded.renderSelectedProductionWorkloadCandidate === "function" &&
			typeof loaded.prepareSelectedProductionWorkloadAdoption === "function");
		requireUnchanged();
		const workload: SelectedWorkload = Object.freeze({
			async renderSelectedProductionWorkloadCandidate(input: CandidateInput) {
				requireUnchanged();
				const candidate = await loaded.renderSelectedProductionWorkloadCandidate({ ...input, installer });
				requireUnchanged();
				return candidate;
			},
			async prepareSelectedProductionWorkloadAdoption(input: AdoptionInput) {
				requireUnchanged();
				const candidate = await loaded.prepareSelectedProductionWorkloadAdoption({ ...input, installer });
				requireUnchanged();
				return candidate;
			},
		});
		return { sourceRoot: root, installer, workload };
	} catch {
		throw new Error(invalid);
	}
}
