import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomInt } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { setTimeout } from "node:timers/promises";
import { parseAllDocuments } from "yaml";
import { installP1PreviewPlatformAccess } from "../preview-platform-access.ts";
import { renderRunnerAdmission } from "./render-admission.ts";

const namespace = "agent-infra-preview-p1";
const probeName = "agent-infra-preview-access-probe";
const probeAnnotation = { "agent-infra.agora.io/p1-access-probe": "true" };
const chartPath = "deploy/ack/chart";
const invalidInput = "RUNNER_PREVIEW_DEPLOY_INPUT_INVALID";
const invalidSource = "RUNNER_PREVIEW_DEPLOY_SOURCE_INVALID";
const interrupted = "RUNNER_PREVIEW_DEPLOY_INTERRUPTED";
const platformValues = ["values-p1.yaml", "values-generic-chart-p1.yaml"];

type Input = {
	kubeSystemUid: string;
	/** The App main commit and chart are taken from the caller's protected approval. */
	sourceSha: string;
	chart: string;
	platform: { laneRoot: string; work: string; env: NodeJS.ProcessEnv };
	admission: {
		slot: "p1";
		host: string;
		imagePrefix: string;
		storageClass: string;
		issuer: string;
	};
};
type Result = { status: number | null; stdout: string; stderr: string };
type Installer = {
	/** All commands use the caller's verified cluster endpoint and installer identity. */
	kubectl(args: string[], input?: string): Promise<Result>;
	/** Rechecks the approved deployment input, endpoint and installer identity. */
	requireUnchanged(): void;
	signal: AbortSignal;
	delay?(ms: number): Promise<void>;
};
type BoundInstaller = Pick<Installer, "kubectl" | "delay"> & { requireCurrent(): void };

function platformSource({ laneRoot, work }: Input["platform"]) {
	const identity = (path: string) => {
		assert(isAbsolute(path) && realpathSync(path) === path);
		return lstatSync(path, { bigint: true });
	};
	const workIdentity = () => {
		const stat = identity(work);
		assert(stat.isDirectory() && stat.uid === BigInt(process.getuid!()) && !(stat.mode & 0o077n));
		return [stat.dev, stat.ino, stat.mode].join("/");
	};
	const value = (name: string) => {
		const path = join(laneRoot, name);
		const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
		try {
			const stat = fstatSync(fd, { bigint: true });
			assert(stat.isFile());
			const bytes = readFileSync(fd);
			const after = identity(path);
			assert(after.dev === stat.dev && after.ino === stat.ino && after.ctimeNs === stat.ctimeNs && after.size === BigInt(bytes.length));
			return { identity: [stat.dev, stat.ino, stat.ctimeNs].join("/"), bytes };
		} finally {
			closeSync(fd);
		}
	};
	assert(identity(laneRoot).isDirectory());
	const directory = workIdentity();
	const files = platformValues.map(value);
	return {
		files,
		requireUnchanged() {
			assert(workIdentity() === directory);
			for (const [index, name] of platformValues.entries()) {
				const current = value(name);
				assert(current.identity === files[index]!.identity && current.bytes.equals(files[index]!.bytes));
			}
		},
	};
}

function requireChart(approved: Pick<Input, "chart" | "sourceSha">) {
	try {
		assert(typeof approved.sourceSha === "string" && approved.sourceSha.length === 40 &&
			/^[a-f0-9]{40}$/u.test(approved.sourceSha) && isAbsolute(approved.chart));
		const root = realpathSync(resolve(approved.chart, "../../.."));
		const chart = realpathSync(approved.chart);
		assert(chart === join(root, chartPath));
		const git = (args: string[]) => execFileSync("git", [
			"--no-optional-locks", "--no-replace-objects", "--literal-pathspecs", "-C", root, ...args,
		], {
			env: Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_"))),
			encoding: "utf8", timeout: 30_000, stdio: ["ignore", "pipe", "pipe"],
		});
		assert(git(["rev-parse", "--show-toplevel"]).trimEnd() === root &&
			git(["rev-parse", "HEAD"]).trimEnd() === approved.sourceSha &&
			!git(["status", "--porcelain", "--untracked-files=all", "--ignored=matching", "--", chartPath]));
		// Dirty markers can be disabled in Git's index. Require normal tracked chart files.
		const files = git(["ls-files", "-v", "--stage", "-z", "--", chartPath]).split("\0").filter(Boolean);
		assert(files.some(file => file.endsWith(`\t${chartPath}/Chart.yaml`)) &&
			files.every(file => /^H 100(?:644|755) [a-f0-9]{40} 0\t/u.test(file)));
		return chart;
	} catch {
		throw new Error(invalidSource);
	}
}

function grants(name: "roles" | "binding") {
	const docs = parseAllDocuments(readFileSync(new URL(`./preview-deploy/${name}.yaml`, import.meta.url), "utf8"));
	assert(docs.every(doc => doc.errors.length === 0));
	return docs.map(doc => doc.toJS() as unknown);
}

function list(items: unknown[]) {
	return JSON.stringify({ apiVersion: "v1", kind: "List", items });
}

function prepare(input: Input) {
	try {
		assert(typeof input.kubeSystemUid === "string" && input.kubeSystemUid.length > 0 &&
			input.kubeSystemUid.trim() === input.kubeSystemUid && !/\s/u.test(input.kubeSystemUid) &&
			input.admission?.slot === "p1");
		return {
			admission: list([
				...renderRunnerAdmission("preview-deploy-admission", input.admission),
				...renderRunnerAdmission("preview-resource-admission", input.admission),
			]),
			roles: list(grants("roles")),
			binding: list(grants("binding")),
		};
	} catch {
		throw new Error(invalidInput);
	}
}

async function command(io: BoundInstaller, args: string[], input?: string) {
	io.requireCurrent();
	try {
		return await io.kubectl(["--request-timeout=30s", ...args], input);
	} catch {
		return undefined;
	} finally {
		io.requireCurrent();
	}
}

async function apply(io: BoundInstaller, manifest: string, error: string) {
	const reply = await command(io, [
		"apply", "--server-side", "--field-manager=agent-infra-preview-installer", "-f", "-",
	], manifest);
	assert(reply?.status === 0, error);
}

function probe(io: BoundInstaller, object: object) {
	return command(io, ["create", "--dry-run=server", "-f", "-"], JSON.stringify({ apiVersion: "v1", ...object }));
}

function denied(reply: Result | undefined, resource: string, name: RegExp, policy: string, reason: string) {
	if (reply?.status !== 1 || reply.stdout !== "") return false;
	const diagnostics = reply.stderr.trimEnd().split(/\r?\n/u)
		.filter(line => line && !line.startsWith("Warning: "));
	if (diagnostics.length !== 1) return false;
	// Kubectl prints the Invalid cause separately from warnings. Match the complete cause and probe.
	const refusal = /^The ([a-z]+) "([^"]+)" is invalid: : (.+)$/u.exec(diagnostics[0]);
	return refusal?.[1] === resource && name.test(refusal[2]) &&
		refusal[3] === `ValidatingAdmissionPolicy '${policy}' with binding '${policy}' denied request: ${reason}`;
}

function service(type: "ClusterIP" | "NodePort") {
	return {
		kind: "Service",
		metadata: { namespace: "default", generateName: probeName + "-", annotations: probeAnnotation },
		spec: { type, ports: [{ port: 80 }] },
	};
}

async function observed(io: BoundInstaller) {
	const ns = await probe(io, { kind: "Namespace", metadata: { name: probeName, annotations: probeAnnotation } });
	if (!denied(ns, "namespaces", /^agent-infra-preview-access-probe$/u, `${namespace}-deploy-scope`, "P1_NAMESPACE_SCOPE"))
		return false;

	const creator = await probe(io, {
		kind: "Namespace",
		metadata: { name: namespace, annotations: { "agent-infra.agora.io/p1-created-attempt": "1/1" } },
	});
	if (!denied(creator, "namespaces", /^agent-infra-preview-p1$/u, `${namespace}-creator`, "P1_NAMESPACE_CREATOR_REQUIRED"))
		return false;

	if ((await probe(io, service("ClusterIP")))?.status !== 0) return false;
	const nodePort = await probe(io, service("NodePort"));
	if (!denied(nodePort, "services", /^agent-infra-preview-access-probe-(?:[a-z0-9]{5})?$/u,
		`${namespace}-resource-scope`, "P1_SERVICE_SCOPE")) return false;

	const receiptName = `preview-accept-1${randomInt(32768)}${randomInt(32768)}-started`;
	const receipt = await probe(io, {
		kind: "Secret", type: "Opaque",
		metadata: { namespace: "default", name: receiptName, annotations: probeAnnotation },
	});
	return denied(receipt, "secrets", new RegExp(`^${receiptName}$`, "u"), `${namespace}-resource-scope`, "P1_ACCEPT_RECEIPT_WRITER");
}

async function confirmAdmission(io: BoundInstaller) {
	const unconfirmed = "RUNNER_PREVIEW_DEPLOY_ADMISSION_UNCONFIRMED";
	for (let attempt = 0; attempt < 30; attempt += 1) {
		if (await observed(io)) return;
		try { await (io.delay ?? setTimeout)(1000); } catch {
			io.requireCurrent();
			throw new Error(unconfirmed);
		}
		io.requireCurrent();
	}
	throw new Error(unconfirmed);
}

/** Install the existing p1 admission and grants through the bound installation client. */
export async function installPreviewDeploy(input: Input, io: Installer): Promise<void> {
	const approved = { ...input, platform: { ...input.platform, env: { ...input.platform?.env } } };
	const { admission, roles, binding } = prepare(approved);
	const chart = requireChart(approved);
	const { signal } = io;
	const checkSignal = () => {
		if (signal.aborted) throw new Error(interrupted);
	};
	checkSignal();
	let source: ReturnType<typeof platformSource>;
	try {
		io.requireUnchanged();
		source = platformSource(approved.platform);
	} catch {
		throw new Error(invalidSource);
	}
	let sourceChanged = false;
	const requireCurrent = () => {
		checkSignal();
		assert(!sourceChanged, invalidSource);
		try {
			io.requireUnchanged();
			source.requireUnchanged();
		} catch {
			sourceChanged = true;
			throw new Error(invalidSource);
		}
		checkSignal();
	};
	const verifyChart = () => {
		try { assert(requireChart(approved) === chart, invalidSource); } catch {
			sourceChanged = true;
			throw new Error(invalidSource);
		}
	};
	const bound = {
		kubectl: io.kubectl.bind(io),
		delay: io.delay?.bind(io) ?? (ms => setTimeout(ms, undefined, { signal })),
		requireCurrent,
	} satisfies BoundInstaller;
	const uid = await command(bound, ["get", "namespace", "kube-system", "-o", "jsonpath={.metadata.uid}"]);
	assert(uid?.status === 0 && uid.stdout.replace(/\n+$/u, "") === approved.kubeSystemUid,
		"RUNNER_PREVIEW_DEPLOY_CLUSTER_UID_INVALID");

	await apply(bound, admission, "RUNNER_PREVIEW_DEPLOY_ADMISSION_FAILED");
	await confirmAdmission(bound);
	verifyChart();
	requireCurrent();
	const { work, env } = approved.platform;
	const platformFailed = "RUNNER_PREVIEW_DEPLOY_PLATFORM_FAILED";
	try {
		const laneRoot = mkdtempSync(join(work, "p1-platform-values-"));
		try {
			for (const [index, name] of platformValues.entries())
				writeFileSync(join(laneRoot, name), source.files[index]!.bytes, { flag: "wx", mode: 0o600 });
			await installP1PreviewPlatformAccess({ id: "p1", namespace, laneRoot }, chart, work, env, async (args, body) => {
				const writes = args[1] === "--field-manager=agent-infra-preview-installer";
				if (writes) verifyChart();
				const reply = await command(bound, args, body);
				if (writes) verifyChart();
				assert(reply?.status === 0 && typeof reply.stdout === "string", platformFailed);
				return reply.stdout;
			});
		} finally {
			rmSync(laneRoot, { recursive: true, force: true });
		}
	} catch {
		requireCurrent();
		throw new Error(platformFailed);
	}
	verifyChart();
	await apply(bound, roles, "RUNNER_PREVIEW_DEPLOY_ROLES_FAILED");
	verifyChart();
	await apply(bound, binding, "RUNNER_PREVIEW_DEPLOY_BINDING_FAILED");
	verifyChart();
}
