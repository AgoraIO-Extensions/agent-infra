import { previewSourceCleanupTarget } from "./preview-source-sampling.ts";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash, createPublicKey } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, posix } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { gunzipSync, gzipSync } from "node:zlib";
import { parseNetworkPolicyDeploymentConfigV1 } from "../../packages/platform-core/src/workload-network-policy.ts";
import { prefixPattern } from "../release/image-mirror.ts";
import { previewBrowserBinding } from "../release/standard-browser.mjs";
import { dispatchSha } from "./app-executor.ts";
import { deploymentRepositoryHistory } from "./deployment-repository-history.ts";
import { deploymentScriptOutsideAdapters } from "./deployment-repository-layout.ts";
import { oidcKubeconfig } from "./github-oidc-credential.ts";
import { parseNetworkPolicyEvidence, verifyNetworkPolicyEvidenceTime } from "./networkpolicy-evidence.ts";
import { previewPiCheckpointSample, previewPiCheckpointSelection } from "./pi-checkpoint-pod-loss.ts";
import { piCheckpointSqlKey, piCheckpointSqlPath } from "./pi-checkpoint-readonly.ts";
import { parsePreviewBrowserSite, precheckBrowserSite } from "./preview-browser-acceptance-site.ts";
import { browserOperatorKeyIdentity } from "./preview-browser-operator.ts";
import { previewRecoveryBinding } from "./preview-recovery-input.ts";
import { previewSourceCheckBinding, previewSourceCheckCommand } from "./preview-source-check.ts";
import { matchesPreviewCandidateInstallation, previewNamespace, previewSlot, type PreviewSlot } from "./preview-slot.ts";
import {
	configurationVersionBytes,
	configurationArchiveBytes,
	decodePreviewConfigurationPackage,
	previewConfigurationBindingKey,
	previewConfigurationPackageKey,
	previewConfigurationArchivePath,
	previewConfigurationVersionPath,
	previewConfigurationMarker,
} from "./preview-configuration-package.ts";

const repository = "AgoraIO-Extensions/agent-infra";
const control = "agent-infra-preview-control";
const maxBytes = 12 * 1024 * 1024;
const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

function check(value: unknown): asserts value {
	if (!value) throw new Error("PREVIEW_DEPLOY_INPUT_INVALID");
}

type PreviewInputStage = "identity" | "input" | "private_git" | "binding" | "source" | "target" | "write" | "readback";
type PrivateMainRead = "check" | "initial" | "pre_patch";
type PreviewInputReason =
	| "KUBECONFIG_PREPARATION_FAILED"
	| "OIDC_CREDENTIAL_TIMEOUT"
	| "KUBERNETES_AUTHENTICATION_FAILED"
	| "KUBERNETES_READ_DENIED"
	| "KUBERNETES_READ_TIMEOUT"
	| "KUBERNETES_INPUT_READ_FAILED"
	| "KUBERNETES_INPUT_INVALID"
	| "PRIVATE_MAIN_READ_FAILED"
	| "PRIVATE_MAIN_READ_TIMEOUT"
	| "PRIVATE_MAIN_CONNECT_TIMEOUT"
	| "PRIVATE_MAIN_HANDSHAKE_TIMEOUT"
	| "PRIVATE_MAIN_CONNECTION_FAILED"
	| "PRIVATE_MAIN_HOST_VERIFICATION_FAILED"
	| "PRIVATE_MAIN_ACCESS_DENIED"
	| "PRIVATE_MAIN_REF_MISSING"
	| "PRIVATE_MAIN_READ_UNKNOWN"
	| "PRIVATE_MAIN_REF_INVALID"
	| "PREVIEW_INPUT_SOURCE_CHECK_DISPATCH_INVALID"
	| "PRIVATE_HISTORY_CHECK_FAILED"
	| "PREVIEW_PRIVATE_MAIN_MOVED"
	| "PRIVATE_ARCHIVE_READ_FAILED"
	| "PRIVATE_ARCHIVE_COMMIT_INVALID"
	| "PRIVATE_ARCHIVE_CONTENT_INVALID"
	| "PREVIEW_NAMESPACE_INPUT_INVALID"
	| "KUBERNETES_TARGET_READ_FAILED"
	| "KUBERNETES_TARGET_INVALID"
	| "PREVIEW_TARGET_BINDING_INVALID"
	| "PATCH_PREPARATION_FAILED"
	| "KUBERNETES_WRITE_OUTCOME_UNKNOWN"
	| "KUBERNETES_READBACK_FAILED"
	| "KUBERNETES_READBACK_INVALID"
	| "KUBERNETES_READBACK_MISMATCH"
	| "PREVIEW_SLOT_REGISTRY_NOT_CONFIGURED";

export class PreviewInputFailure extends Error {
	readonly stage: PreviewInputStage;
	readonly reason: PreviewInputReason;
	readonly outcome: "unknown" | undefined;
	readonly read: PrivateMainRead | undefined;

	constructor(stage: PreviewInputStage, reason: PreviewInputReason, outcome?: "unknown", read?: PrivateMainRead) {
		super(reason);
		this.stage = stage;
		this.reason = reason;
		this.outcome = outcome;
		this.read = read;
	}
}

function inputBoundary<T>(
	stage: PreviewInputStage,
	reason: PreviewInputReason,
	action: () => T,
): T {
	try {
		return action();
	} catch (error) {
		if (error instanceof PreviewInputFailure) throw error;
		throw new PreviewInputFailure(stage, reason);
	}
}

const withoutDiagnostics: typeof inputBoundary = (_stage, _reason, action) => action();

function kubectlBoundary<T>(
	stage: "input" | "target" | "write" | "readback",
	reason: PreviewInputReason,
	action: () => T,
): T {
	try {
		return action();
	} catch (error) {
		const failure = error as { code?: string; stderr?: Buffer };
		// Use only recognized kubectl diagnostics for attribution. The original
		// error and output may include private input material or runner paths.
		const stderr = failure.stderr?.toString("utf8") ?? "";
		const authStage = stage === "input" ? "identity" : stage;
		const outcome = stage === "write" ? "unknown" : undefined;
		if (/^(?:github-oidc-credential: The operation was aborted due to timeout|.*getting credentials: .*context deadline exceeded)/imu.test(stderr))
			throw new PreviewInputFailure(authStage, "OIDC_CREDENTIAL_TIMEOUT", outcome);
		if (/^github-oidc-credential:|getting credentials: exec:|^Error from server \(Unauthorized\):|^error: You must be logged in/imu.test(stderr))
			throw new PreviewInputFailure(authStage, "KUBERNETES_AUTHENTICATION_FAILED", outcome);
		if (stage === "input") {
			if (/^Error from server \(Forbidden\):/mu.test(stderr))
				throw new PreviewInputFailure(stage, "KUBERNETES_READ_DENIED");
			if (failure.code === "ETIMEDOUT" || /context deadline exceeded|Client\.Timeout exceeded/iu.test(stderr))
				throw new PreviewInputFailure(stage, "KUBERNETES_READ_TIMEOUT");
		}
		throw new PreviewInputFailure(stage, reason);
	}
}

function diagnosedInputSource(config: string, slot: PreviewSlot, env: NodeJS.ProcessEnv) {
	const resource = slot + "-input-source";
	const response = kubectlBoundary("input", "KUBERNETES_INPUT_READ_FAILED", () => readSecret(config, resource, env));
	return inputBoundary("input", "KUBERNETES_INPUT_INVALID", () =>
		parseSecret(response, resource).data);
}

function inputSourceSecret(config: string, slot: PreviewSlot, env: NodeJS.ProcessEnv, diagnostics: boolean) {
	const resource = slot + "-input-source";
	const response = diagnostics
		? kubectlBoundary("input", "KUBERNETES_INPUT_READ_FAILED", () => readSecret(config, resource, env))
		: readSecret(config, resource, env);
	return (diagnostics ? inputBoundary : withoutDiagnostics)("input", "KUBERNETES_INPUT_INVALID", () => parseSecret(response, resource));
}

function slotPaths(slot: PreviewSlot) {
	const secrets = `.secrets/${slot}/`;
	const environment = `environments/${slot}/`;
	const fixed = [`values-${slot}.yaml`, `values-generic-chart-${slot}.yaml`];
	const directories = [environment, secrets];
	const required = [...fixed, environment + "lane.json", secrets + "secrets.json"];
	function allowed(path: string) {
		const parts = path.split("/");
		return path !== piCheckpointSqlPath && parts.every(part => part.length > 0 && part !== ".." && part !== "." &&
			part.toLowerCase() !== ".git" && !/[\\\p{C}]/u.test(part)) &&
			(fixed.includes(path) || directories.some(prefix => path.startsWith(prefix)));
	}
	function selected(path: string, mode: string) {
		return !path.split("/").slice(0, -1).includes("templates") &&
			!deploymentScriptOutsideAdapters("agent-infra/" + path, () => mode === "100755");
	}
	return { secrets, required, allowed, selected, gitPaths: [...fixed, ...directories] };
}

function run(command: string, args: string[], env: NodeJS.ProcessEnv, input?: string | Buffer, cwd?: string) {
	return execFileSync(command, args, { env, input, cwd, timeout: 120_000, maxBuffer: maxBytes, stdio: ["pipe", "pipe", "pipe"] });
}

// Read Git blobs from one commit. Resolve aliases only inside the same delivery subtree.
// Neither the checkout nor Git metadata are included in the slot's input.
export function packInputs(repo: string, commit: string, slot: PreviewSlot = "p1", acceptance?: Record<string, unknown>, checkpoint?: string): Buffer {
	const paths = slotPaths(previewSlot(slot));
	check(/^[a-f0-9]{40}$/u.test(commit));
	const git = (...args: string[]) => run("git", ["-C", repo, ...args], process.env);
	const rows = git("ls-tree", "-r", "-z", commit, "--", ...paths.gitPaths.map(path => "agent-infra/" + path)).toString("utf8").split("\0").filter(Boolean);
	const blobs = new Map<string, { mode: string; object: string }>();
	for (const row of rows) {
		const match = /^(100644|100755|120000) blob ([a-f0-9]{40})\tagent-infra\/(.+)$/u.exec(row);
		check(match && paths.allowed(match[3]!));
		blobs.set(match[3]!, { mode: match[1]!, object: match[2]! });
	}
	const selected = new Map([...blobs].filter(([path, blob]) => paths.selected(path, blob.mode)));
	if (!paths.required.every(path => selected.has(path))) throw new Error("PREVIEW_SLOT_CONFIGURATION_NOT_READY");
	const reference = blobs.get(`environments/${slot}/deploy-materials.json`);
	if (reference) {
		// A declared non-Git target must not be in the repository. Check tree names before reading any payload blob.
		check(reference.mode === "100644");
		let descriptor;
		try { descriptor = JSON.parse(git("cat-file", "blob", reference.object).toString("utf8")); }
		catch { throw new Error("PREVIEW_DEPLOY_INPUT_INVALID"); }
		check(descriptor?.files && typeof descriptor.files === "object" && !Array.isArray(descriptor.files));
		for (const file of Object.keys(descriptor.files)) {
			const path = paths.secrets + file;
			check(paths.allowed(path) && ![...blobs.keys()].some(key => key === path || key.startsWith(path + "/") || path.startsWith(key + "/")));
		}
	}
	let size = 0;
	const files: Record<string,string> = Object.create(null);
	for (const [path, blob] of selected) {
		let entry = blob;
		let current = path;
		const seen = new Set<string>();
		while (entry.mode === "120000") {
			check(path.startsWith(paths.secrets) && !seen.has(current));
			seen.add(current);
			const target = git("cat-file", "blob", entry.object).toString("utf8");
			check(target && !posix.isAbsolute(target) && !/[\\\p{C}]/u.test(target));
			current = posix.join(posix.dirname(current), target);
			const next = selected.get(current);
			check(current.startsWith(paths.secrets) && next);
			entry = next;
		}
		const bytes = git("cat-file", "blob", entry.object);
		size += bytes.length;
		check(size <= maxBytes / 2);
		files[path] = bytes.toString("base64");
	}
	return packedInputs(files, slot, acceptance, checkpoint);
}

function packedInputs(files: Record<string, string>, slot: PreviewSlot, acceptance?: Record<string, unknown>, checkpoint?: string) {
	let size = Object.values(files).reduce((total, value) => total + Buffer.byteLength(value, "base64"), 0);
	check(size <= maxBytes / 2);
	if (acceptance) {
		for (const [key, path] of Object.entries({
			"oidc-acceptance.json": `environments/${slot}/oidc-acceptance.json`,
			"task-acceptance.json": `.secrets/${slot}/material/task-acceptance.json`,
		})) {
			if (!Object.hasOwn(acceptance, key)) continue;
			check(!Object.keys(files).some(file => file.startsWith(path + "/") || path.startsWith(file + "/")));
			const bytes = decode(acceptance[key]);
			check(bytes.length <= maxBytes / 2);
			size += bytes.length - Buffer.byteLength(files[path] ?? "", "base64");
			try {
				const input: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes));
				check(input && typeof input === "object" && !Array.isArray(input));
			} catch {
				throw new Error("PREVIEW_DEPLOY_INPUT_INVALID");
			}
			files[path] = bytes.toString("base64");
		}
		check(size <= maxBytes / 2);
	}
	if (checkpoint !== undefined) {
		check(slot === "p1" && acceptance && Object.hasOwn(acceptance, "task-acceptance.json"));
		previewPiCheckpointSample(JSON.parse(decode(acceptance["task-acceptance.json"]).toString("utf8")), checkpoint);
	}
	const json = JSON.stringify(files);
	check(Buffer.byteLength(json) <= maxBytes);
	const packed = gzipSync(json);
	check(packed.length < 1024 * 1024 - 1024);
	return packed;
}

function runIdentity(env: NodeJS.ProcessEnv) {
	check(env.GITHUB_EVENT_NAME === "workflow_dispatch" && env.GITHUB_REPOSITORY === repository &&
		env.GITHUB_REF === "refs/heads/main" && env.GITHUB_REF_PROTECTED === "true" &&
		env.GITHUB_WORKFLOW_REF === repository + "/.github/workflows/deploy-preview.yml@refs/heads/main" &&
		/^[1-9]\d{0,15}$/u.test(env.GITHUB_RUN_ID ?? "") && /^[1-9]\d{0,8}$/u.test(env.GITHUB_RUN_ATTEMPT ?? ""));
	return { run: env.GITHUB_RUN_ID!, attempt: env.GITHUB_RUN_ATTEMPT! };
}

export function slotKubeconfig(work: string, env: NodeJS.ProcessEnv) {
	check(typeof env.KUBERNETES_OIDC_AUDIENCE === "string" && /^[\w.:-]{1,128}$/u.test(env.KUBERNETES_OIDC_AUDIENCE));
	const file = join(work, "kubeconfig");
	writeFileSync(file, oidcKubeconfig(env.KUBERNETES_OIDC_AUDIENCE, fileURLToPath(new URL("./github-oidc-credential.ts", import.meta.url)),
		"/etc/agent-infra/kube-ca/ca.crt"), {flag:"wx", mode:0o600});
	return file;
}

const client = (config: string, args: string[], env: NodeJS.ProcessEnv, input?: string) =>
	run("kubectl", ["--kubeconfig", config, "--request-timeout=20s", "-n", control, ...args], env, input).toString("utf8");

function decode(value: unknown) {
	check(typeof value === "string");
	const bytes = Buffer.from(value, "base64");
	check(bytes.toString("base64") === value);
	return bytes;
}

function readSecret(config: string, resource: string, env: NodeJS.ProcessEnv) {
	return client(config, ["get", "secret", resource, "-o", "json"], env);
}

function parseSecret(response: string, resource: string) {
	const object = JSON.parse(response);
	check(object?.type === "Opaque" && object.metadata?.namespace === control && object.metadata.name === resource &&
		typeof object.metadata.resourceVersion === "string" && object.metadata.resourceVersion.length > 0);
	return object;
}

function getSecret(config: string, resource: string, env: NodeJS.ProcessEnv) {
	return parseSecret(readSecret(config, resource, env), resource);
}

function privateGitSource(work: string, config: string, slot: PreviewSlot, env: NodeJS.ProcessEnv, diagnostics: boolean, sourceOverride?: Record<string, string>) {
	const source = sourceOverride ?? (diagnostics
		? diagnosedInputSource(config, slot, env)
		: getSecret(config, slot + "-input-source", env).data);
	const atBoundary = diagnostics ? inputBoundary : withoutDiagnostics;
	const key = join(work, "id"), hosts = join(work, "known_hosts");
	const remote = atBoundary("input", "KUBERNETES_INPUT_INVALID", () => {
		check(source && !Object.hasOwn(source, piCheckpointSqlKey));
		const remote = decode(source?.["helm-repository"]).toString("utf8").trim();
		check(/^ssh:\/\/[a-zA-Z0-9._@:/-]+$/u.test(remote));
		writeFileSync(key, decode(source?.["helm-deploy-key"]), {mode:0o600});
		writeFileSync(hosts, decode(source?.["known-hosts"]), {mode:0o600});
		return remote;
	});
	const quote = (path: string) => "'" + path.replaceAll("'", "'\\''") + "'";
	const gitEnv = { PATH: env.PATH, HOME: work, GIT_CONFIG_NOSYSTEM:"1", GIT_TERMINAL_PROMPT:"0",
		GIT_SSH_COMMAND: "ssh -F /dev/null -o IdentitiesOnly=yes -o IdentityAgent=none -o BatchMode=yes -o StrictHostKeyChecking=yes -o UserKnownHostsFile=" + quote(hosts) + " -i " + quote(key) };
	return { source, remote, gitEnv };
}

const privateMainNativeFailures = [
	["PRIVATE_MAIN_CONNECT_TIMEOUT", /^ssh: connect to host \S+ port \d+: (?:Connection|Operation) timed out$/u],
	["PRIVATE_MAIN_HANDSHAKE_TIMEOUT", /^Connection timed out during banner exchange$/u],
	["PRIVATE_MAIN_CONNECTION_FAILED", /^ssh: (?:Could not resolve hostname [^\r\n]+|connect to host \S+ port \d+: (?:Connection refused|Connection reset by peer|No route to host|Network is unreachable))$/u],
	["PRIVATE_MAIN_HOST_VERIFICATION_FAILED", /^Host key verification failed\.?$/u],
	["PRIVATE_MAIN_ACCESS_DENIED", /^(?:\S+@\S+: Permission denied \([a-z,]+\)\.|ERROR: Repository not found\.|remote: The requested repository either does not exist or you do not have access\.)$/u],
] as const;

function privateMainFailure(error: unknown): PreviewInputReason {
	const failure = error as { code?: string; status?: number; stdout?: Buffer; stderr?: Buffer };
	if (failure.code === "ETIMEDOUT") return "PRIVATE_MAIN_READ_TIMEOUT";
	if (failure.code || failure.stdout?.length) return "PRIVATE_MAIN_READ_UNKNOWN";
	const lines = Buffer.isBuffer(failure.stderr) ? failure.stderr.toString("utf8").split(/\r?\n/u) : [];
	const reasons = privateMainNativeFailures.filter(([, pattern]) => lines.some(line => pattern.test(line)));
	const reason = reasons.length === 1 ? reasons[0]![0] : undefined;
	// The address line can accompany the banner diagnostic. Alone, or with other evidence, it cannot identify a phase.
	const addressTimeout = lines.some(line => /^Connection to \S+ port \d+ timed out$/u.test(line));
	const dispatchTimeout = lines.some(line => /^ssh_dispatch_run_fatal: Connection to \S+ port \d+: (?:Connection|Operation) timed out$/u.test(line));
	if (dispatchTimeout || (addressTimeout && reason !== "PRIVATE_MAIN_HANDSHAKE_TIMEOUT")) return "PRIVATE_MAIN_READ_UNKNOWN";
	// With --exit-code, Git exits 2 when the named ref does not match.
	if (failure.status === 2 && reasons.length === 0) return "PRIVATE_MAIN_REF_MISSING";
	if (failure.status === 128 && reason) return reason;
	return "PRIVATE_MAIN_READ_UNKNOWN";
}

function privateMain(work: string, { remote, gitEnv }: ReturnType<typeof privateGitSource>, diagnostics: boolean, read?: PrivateMainRead) {
	const args = ["ls-remote", "--exit-code", remote, "refs/heads/main"];
	const atBoundary = diagnostics ? inputBoundary : withoutDiagnostics;
	if (!read) {
		const row = atBoundary("private_git", "PRIVATE_MAIN_READ_FAILED", () => run("git", args, gitEnv).toString("utf8").trim());
		return atBoundary("source", "PRIVATE_MAIN_REF_INVALID", () => {
			const match = /^([a-f0-9]{40})\trefs\/heads\/main$/u.exec(row);
			check(match);
			return match[1]!;
		});
	}
	let row: string;
	try {
		row = run("git", args, {
			...gitEnv, LC_ALL: "C", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CEILING_DIRECTORIES: dirname(work), GIT_SSH_VARIANT: "ssh",
			GIT_SSH_COMMAND: gitEnv.GIT_SSH_COMMAND + " -o GlobalKnownHostsFile=/dev/null -o ConnectTimeout=30 -o ConnectionAttempts=1",
		}, undefined, work).toString("utf8");
	} catch (error) {
		const reason = privateMainFailure(error);
		throw new PreviewInputFailure("private_git", reason, reason === "PRIVATE_MAIN_READ_UNKNOWN" ? "unknown" : undefined, read);
	}
	const match = /^([a-f0-9]{40})\trefs\/heads\/main\n$/u.exec(row);
	if (!match || match[0] !== row || match[1] === "0".repeat(40))
		throw new PreviewInputFailure("source", "PRIVATE_MAIN_REF_INVALID", undefined, read);
	return match[1]!;
}

function previewData(work: string, config: string, slot: PreviewSlot, env: NodeJS.ProcessEnv, diagnostics = false) {
	// p3 configuration packages are self-contained. The package source is read from
	// the existing named Secret and never opens the historical private Git remote.
	const p3Secret = slot === "p3" ? inputSourceSecret(config, slot, env, diagnostics) : undefined;
	if (p3Secret) {
		const secret = p3Secret;
		if (secret.data?.[previewConfigurationPackageKey]) {
			const decoded = decodePreviewConfigurationPackage(secret.data[previewConfigurationPackageKey]!);
			check(secret.metadata.annotations?.[previewConfigurationMarker] === decoded.package.installationId);
			const bindingEncoded = secret.data[previewConfigurationBindingKey];
			check(bindingEncoded);
			const binding = JSON.parse(decode(bindingEncoded).toString("utf8"));
			check(binding?.schemaVersion === 1 && binding.slot === slot && binding.version === decoded.binding.version &&
				binding.sourceSha === decoded.binding.sourceSha && binding.packageSha256 === decoded.binding.packageSha256 &&
				binding.namespace === decoded.binding.namespace && binding.installationId === decoded.binding.installationId &&
				binding.namespaceUid === decoded.binding.namespaceUid);
			const files = decoded.package.files;
			const metadata = configurationVersionBytes(decoded.package, decoded.bytes);
			const source = secret.data;
			const packageVersion = decoded.binding.version;
			const packageDigest = decoded.binding.packageSha256;
			const samePackage = () => {
				const current = inputSourceSecret(config, slot, env, diagnostics);
				check(current.metadata.uid === secret.metadata.uid && current.metadata.resourceVersion && current.data?.[previewConfigurationPackageKey] === secret.data?.[previewConfigurationPackageKey] &&
					current.data?.[previewConfigurationBindingKey] === secret.data?.[previewConfigurationBindingKey]);
			};
			const unchangedSince = (from: string, to: string) => {
				check(from === decoded.package.sourceSha && to === decoded.package.sourceSha);
				samePackage();
			};
			const read = (path: string) => {
				if (path === previewConfigurationVersionPath) return metadata;
				if (path === previewConfigurationArchivePath) return configurationArchiveBytes(decoded.package, decoded.bytes);
				const encoded = files[path];
				return encoded === undefined ? undefined : decode(encoded);
			};
			const contains = (path: string) => Object.keys(files).some(name => name === path || name.startsWith(path + "/"));
			const legacy = () => { throw new Error("PREVIEW_DEPLOY_INPUT_INVALID"); };
			return {
				commit: decoded.package.sourceSha,
				source: { ...source, configurationVersion: packageVersion, configurationSha256: packageDigest },
				configurationVersion: packageVersion,
				current: samePackage,
				unchangedSince,
				legacy,
				read,
				contains,
			};
		}
	}
	if (slot === "p3") throw new Error("PREVIEW_SLOT_CONFIGURATION_NOT_READY");
	const gitSource = privateGitSource(work, config, slot, env, diagnostics, p3Secret?.data);
	const { source, remote, gitEnv } = gitSource;
	const atBoundary = diagnostics ? inputBoundary : withoutDiagnostics;
	const diagnosedMain = diagnostics && slot === "p3";
	const commit = privateMain(work, gitSource, diagnostics, diagnosedMain ? "initial" : undefined);
	let history: ReturnType<typeof deploymentRepositoryHistory> | undefined;
	const verified = new Set<string>();
	// Spec §10.3: the run keeps the private commit it recorded while later commits leave this slot's input paths unchanged.
	const unchangedSince = (from: string, to: string) => atBoundary("source", "PRIVATE_HISTORY_CHECK_FAILED", () => {
		check(/^[a-f0-9]{40}$/u.test(from) && /^[a-f0-9]{40}$/u.test(to));
		if (from === to || verified.has(from + ".." + to)) return;
		if (!history) {
			const dir = join(work, "history.git");
			mkdirSync(dir, {mode:0o700});
			history = deploymentRepositoryHistory(args => {
				const result = spawnSync("git", ["-C", dir, ...args], { env: gitEnv, encoding: "utf8", timeout: 120_000, maxBuffer: maxBytes });
				return { status: result.status, stdout: result.stdout ?? "" };
			}, remote, { requireOmittedBlobs: true });
		}
		let drift: { main: string; changed: number } | undefined;
		try {
			drift = history.changes(from, to, slot);
		} catch {
			throw new Error("PREVIEW_DEPLOY_INPUT_INVALID");
		}
		if (!drift || drift.changed > 0) {
			if (diagnostics) throw new PreviewInputFailure("source", "PREVIEW_PRIVATE_MAIN_MOVED");
			console.error(drift ? `private main changed ${drift.changed} ${slot} input path(s) during this run; dispatch again`
				: "the recorded private commit is not in private main's history; dispatch again");
			throw new Error("PREVIEW_PRIVATE_MAIN_MOVED");
		}
		verified.add(from + ".." + to);
	});
	const current = () => unchangedSince(commit, privateMain(work, gitSource, diagnostics, diagnosedMain ? "pre_patch" : undefined));
	const archive = (paths: string[], exclude = false): Buffer | undefined => {
		const include = paths.map(path => ":(literal)agent-infra/" + path);
		const excludePaths = exclude ? paths.map(path => ":(exclude,literal)agent-infra/" + path) : [];
		let tar: Buffer;
		try {
			tar = run("git", ["archive", "--remote=" + remote, "--format=tar", "refs/heads/main", "--", ...include, ...excludePaths], gitEnv);
		} catch (error) {
			const stderr = (error as { stderr?: Buffer }).stderr?.toString() ?? "";
			if (paths.length === 1 && stderr.split("\n").some(line =>
				line.trim().endsWith("pathspec '" + include[0] + "' did not match any files"))) return;
			if (diagnostics) throw new PreviewInputFailure("private_git", "PRIVATE_ARCHIVE_READ_FAILED");
			throw new Error("PREVIEW_DEPLOY_INPUT_INVALID");
		}
		const archivedCommit = atBoundary("source", "PRIVATE_ARCHIVE_COMMIT_INVALID", () =>
			run("git", ["get-tar-commit-id"], gitEnv, tar).toString().trim());
		unchangedSince(commit, archivedCommit);
		return tar;
	};
	const read = (path: string) => {
		const payload = archive([path]);
		if (!payload) return;
		return atBoundary("private_git", "PRIVATE_ARCHIVE_CONTENT_INVALID", () => {
			const file = "agent-infra/" + path;
			const contents = run("tar", ["-tf", "-"], gitEnv, payload).toString().trimEnd().split("\n");
			check(contents.filter(name => !name.endsWith("/")).join("\n") === file);
			const value = run("tar", ["-xOf", "-", "--", file], gitEnv, payload);
			check(value.length > 0);
			return value;
		});
	};
	const contains = (path: string) => {
		// A matching include is validated by upload-archive before its paired exclusion removes the blob.
		const payload = archive([path], true);
		if (!payload) return false;
		check(!run("tar", ["-tf", "-"], gitEnv, payload).toString().trim());
		return true;
	};
	const legacy = () => {
		const repo = join(work, "repo");
		run("git", ["clone", "--quiet", "--bare", "--depth=1", "--single-branch", "--branch", "main", "--no-tags", remote, repo], gitEnv);
		const head = run("git", ["-C", repo, "rev-parse", "refs/heads/main"], gitEnv).toString().trim();
		unchangedSince(commit, head);
		return { repo, head };
	};
	return { commit, source, configurationVersion: undefined, current, unchangedSince, legacy, read, contains };
}

function configuredRegistryBinding(data: ReturnType<typeof previewData>, slot: PreviewSlot, id: { run: string; attempt: string }) {
	const error = "PREVIEW_SLOT_REGISTRY_NOT_CONFIGURED";
	try {
		const bytes = data.read(`environments/${slot}/lane.json`);
		check(bytes);
		const lane = JSON.parse(bytes.toString("utf8"));
		const base = lane.images?.pullPrefix;
		const prefix = lane.images?.releasePullPrefix;
		if (lane.environment !== slot || lane.namespace !== "agent-infra-preview-" + slot ||
			typeof base !== "string" || !prefixPattern.test(base) || prefix !== base + "/preview/" + slot) throw new Error(error);
		return { ...id, slot, prefixSha256: sha(Buffer.from(prefix)) };
	} catch (cause) {
		if (cause instanceof PreviewInputFailure || (cause instanceof Error && cause.message === "PREVIEW_PRIVATE_MAIN_MOVED")) throw cause;
		throw new Error(error);
	}
}

export function readPreviewRegistryBinding(slot: PreviewSlot, env: NodeJS.ProcessEnv, id: { run: string; attempt: string }) {
	const work = inputBoundary("identity", "KUBECONFIG_PREPARATION_FAILED", () =>
		mkdtempSync(join(env.RUNNER_TEMP!, "preview-registry-target-")));
	try {
		const config = inputBoundary("identity", "KUBECONFIG_PREPARATION_FAILED", () => slotKubeconfig(work, env));
		const data = previewData(work, config, slot, env, true);
		const binding = inputBoundary("binding", "PREVIEW_SLOT_REGISTRY_NOT_CONFIGURED", () =>
			configuredRegistryBinding(data, slot, id));
		data.current();
		return binding;
	} finally {
		rmSync(work, {recursive:true,force:true});
	}
}

const configurationFiles = [
	"deploy-access.yaml", "status-access.yaml", "template-preflight.json",
	"browser-acceptance-site.json", "postgres-initialization.json", "operator/single-agent-template-release.json",
	"directory-source/adapter.ts", "directory-source/package.json", "directory-source/source.ts",
];
const roleFiles = [
	"configuration.mjs", "oidc.json", "encryption-public.json", "session-capacity.json",
	"session-reserves.json", "single-agent-release-reader.mjs", "skill-hub-api.mjs", "skill-hub-worker.mjs",
	"skill-policy.mjs", "skill-scanner.mjs", "worker-network.mjs", "wecom-production.mjs",
	"template-validation-codex.json", "template-validation-claude.json", "template-validation-opencode.json",
	"template-validation-pi.json", "execution-capacity-profiles.json", "file-signing-public.pem",
	"file-runtime-grant-public.pem", "skill-signer-public.pem",
];
const modelEvidenceFiles = new Map([
	["api", ["template-validation-codex.json", "template-validation-claude.json", "template-validation-opencode.json", "template-validation-pi.json"]],
	["worker", ["execution-capacity-profiles.json"]],
]);
const materialTarget = /^(?:material|config\/(?:api|worker))\/[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/u;
const identityPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;

function verifyBrowserCandidate(bytes: Buffer, namespace: string, source: unknown, env: NodeJS.ProcessEnv, withdrawalEligible: boolean) {
	const module = new URL("../../packages/contracts/src/runtime/browser-release-adoption.ts", import.meta.url);
	const require = createRequire(module);
	try {
		require.resolve("zod");
	} catch {
		execFileSync("pnpm", ["--filter", "@agent-infra/contracts", "install", "--prod", "--frozen-lockfile", "--ignore-scripts"], {
			cwd: fileURLToPath(new URL("../../", import.meta.url)), env, timeout: 10 * 60_000, stdio: "ignore",
		});
	}
	const { BrowserReleaseCandidateV1Schema } = require(fileURLToPath(module)) as typeof import("../../packages/contracts/src/runtime/browser-release-adoption.ts");
	const parsed = BrowserReleaseCandidateV1Schema.safeParse(JSON.parse(bytes.toString("utf8")));
	check(parsed.success && parsed.data.namespace === namespace);
	const expired = parsed.data.validUntil <= Date.now();
	check(expired ? withdrawalEligible && parsed.data.claudePaseo : parsed.data.source === source);
	return parsed.data;
}

const namespaceInputs = (slot: PreviewSlot) => [
	`environments/${slot}/lane.json`, `.secrets/${slot}/material/installation.json`,
];

const sourceCleanupRenderInputs = (slot: PreviewSlot) => [
	`environments/${slot}/template-preflight.json`,
	`.secrets/${slot}/config/worker/session-capacity.json`,
	`.secrets/${slot}/config/worker/worker-network.mjs`,
];

const sourceSamplingInputs = (slot: PreviewSlot) => [
	...namespaceInputs(slot),
	`environments/${slot}/certificate.json`,
	`environments/${slot}/template-preflight.json`,
	`.secrets/${slot}/config/api/configuration.mjs`,
	`.secrets/${slot}/config/worker/configuration.mjs`,
	`.secrets/${slot}/config/worker/worker-network.mjs`,
	`.secrets/${slot}/config/worker/session-capacity.json`,
	`.secrets/${slot}/networkpolicy-config.json`,
	`environments/${slot}/operator/preview-source-sampling.json`,
];

function packSourceSamplingInputs(data: ReturnType<typeof previewData>, slot: PreviewSlot, sourceSha: unknown, env: NodeJS.ProcessEnv) {
	const paths = sourceSamplingInputs(slot);
	const files = Object.fromEntries(paths.map(path => {
		const bytes = data.read(path);
		if (!bytes) throw new Error("PREVIEW_SLOT_CONFIGURATION_NOT_READY");
		return [path, bytes.toString("base64")];
	}));
	const operatorPath = paths.at(-1)!;
	const read = (path: string) => JSON.parse(Buffer.from(files[path]!, "base64").toString("utf8"));
	const lane = read(`environments/${slot}/lane.json`);
	const installation = read(`.secrets/${slot}/material/installation.json`);
	const certificate = read(`environments/${slot}/certificate.json`);
	check(lane.namespace === previewNamespace(slot) && lane.release === "agent-infra" &&
		(lane.environment === slot || (slot === "p1" && lane.environment === undefined)) &&
		identityPattern.test(lane.cluster?.kubeSystemUid) && installation.schemaVersion === 1 &&
		installation.environment === slot && installation.namespace === lane.namespace &&
		identityPattern.test(installation.installationId) && identityPattern.test(installation.namespaceUid) &&
		typeof certificate.ingress?.host === "string" && certificate.publicOrigin === "https://" + certificate.ingress.host &&
		!lane.productionHosts?.includes(certificate.ingress.host));
	const settings = read(operatorPath);
	const candidate = data.read(`.secrets/${slot}/config/worker/browser-conformance-candidate.json`);
	check(candidate);
	const scope = verifyBrowserCandidate(candidate, previewNamespace(slot), sourceSha, env, false);
	const named = scope.claudePaseo;
	if (named) {
		const { inputs } = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH!, "utf8"));
		check(matchesPreviewCandidateInstallation(named, { slot, clusterUid: lane.cluster.kubeSystemUid,
			installationId: installation.installationId, namespaceUid: installation.namespaceUid }) &&
			previewBrowserBinding(inputs?.browser_declaration, slot) === named.browserDeclarationSha256 &&
			new Set(scope.userIds).size === scope.userIds.length &&
			!data.contains(`environments/${slot}/operator/single-agent-template-release.json`));
	}
	check(typeof settings.operator === "string" && scope.userIds.includes(settings.operator) &&
		typeof settings.operatorPublicKey === "string" && settings.operatorPublicKey.length <= 1024 &&
		/^-----BEGIN PUBLIC KEY-----\r?\n[A-Za-z0-9+/=\r\n]+-----END PUBLIC KEY-----\s*$/u.test(settings.operatorPublicKey) &&
		createPublicKey(settings.operatorPublicKey).asymmetricKeyType === "rsa" &&
		browserOperatorKeyIdentity(slot, settings.operatorPublicKey) === settings.operatorUser &&
		typeof settings.controllerNamespace === "string" && /^[a-z0-9][a-z0-9-]{0,62}$/u.test(settings.controllerNamespace) &&
		Array.isArray(settings.templates) && settings.templates.length > 0 && settings.templates.length <= 2 &&
		new Set(settings.templates).size === settings.templates.length &&
		settings.templates.every((template: string) => ["claude", "opencode"].includes(template)) &&
		Object.keys(settings).sort().join(",") === "controllerNamespace,operator,operatorPublicKey,operatorUser,templates");
	files[operatorPath] = Buffer.from(JSON.stringify({ ...settings, scopeExpiresAt: scope.validUntil,
		scopeReleaseRun: scope.releaseRun, scopeReleaseAttempt: scope.attempt, ...(named && { claudePaseo: named }) })).toString("base64");
	return { bytes: packedInputs(files, slot), releaseRun: scope.releaseRun, releaseAttempt: scope.attempt };
}

function packNamespaceInputs(data: ReturnType<typeof previewData>, slot: PreviewSlot, sourceCleanup: boolean, atBoundary: typeof inputBoundary) {
	const [lanePath, installationPath] = namespaceInputs(slot) as [string, string];
	const required = (path: string) => {
		const bytes = data.read(path);
		if (!bytes) throw new Error("PREVIEW_SLOT_CONFIGURATION_NOT_READY");
		return bytes;
	};
	const laneBytes = required(lanePath);
	const installationBytes = required(installationPath);
	atBoundary("source", "PREVIEW_NAMESPACE_INPUT_INVALID", () => {
		const lane = JSON.parse(laneBytes.toString("utf8"));
		const identity = JSON.parse(installationBytes.toString("utf8"));
		check(lane.namespace === `agent-infra-preview-${slot}` && lane.release === "agent-infra" &&
			(lane.environment === slot || (slot === "p1" && lane.environment === undefined)) &&
			identityPattern.test(lane.cluster?.kubeSystemUid) && identity.schemaVersion === 1 &&
			identity.environment === slot && identity.namespace === lane.namespace && identityPattern.test(identity.installationId) &&
			(identity.namespaceUid === undefined || identityPattern.test(identity.namespaceUid)));
	});
	const files = { [lanePath]: laneBytes.toString("base64"), [installationPath]: installationBytes.toString("base64") };
	if (sourceCleanup) {
		for (const path of sourceCleanupRenderInputs(slot)) {
			const content = data.read(path);
			if (content) files[path] = content.toString("base64");
		}
	}
	return atBoundary("source", "PREVIEW_NAMESPACE_INPUT_INVALID", () => packedInputs(files, slot));
}

function publishableInputs(data: ReturnType<typeof previewData>, slot: PreviewSlot, command: "deploy" | "accept" | "destroy", sourceSha: unknown, env: NodeJS.ProcessEnv, acceptance?: Record<string, unknown>, replacing = false, recovery = false) {
	const paths = slotPaths(slot);
	const environment = `environments/${slot}/`;
	const files: Record<string, string> = Object.create(null);
	const read = (path: string, required = false) => {
		const bytes = data.read(path);
		if (!bytes && required) throw new Error("PREVIEW_SLOT_CONFIGURATION_NOT_READY");
		if (bytes) files[path] = bytes.toString("base64");
		return bytes;
	};
	const lane = JSON.parse(read(environment + "lane.json", true)!.toString("utf8"));
	const certificate = JSON.parse(read(environment + "certificate.json", true)!.toString("utf8"));
	check(lane.environment === slot && lane.namespace === "agent-infra-preview-" + slot &&
		typeof certificate.ingress?.host === "string" && certificate.publicOrigin === "https://" + certificate.ingress.host &&
		!lane.productionHosts?.includes(certificate.ingress.host));
	if (command === "deploy") {
		const evidenceFile = read(paths.secrets + "evidence.json", !replacing);
		const evidence = evidenceFile && parseNetworkPolicyEvidence(JSON.parse(evidenceFile.toString("utf8")));
		if (evidence) {
			check(evidence.cluster.kubeSystemNamespaceUid === lane.cluster?.kubeSystemUid && evidence.namespace.name === lane.namespace);
			if (!replacing) verifyNetworkPolicyEvidenceTime(evidence, Date.now());
		}
		const optional = read(paths.secrets + "networkpolicy-config.json");
		if (optional) parseNetworkPolicyDeploymentConfigV1(JSON.parse(optional.toString("utf8")));
		const descriptorFile = read(environment + "deploy-materials.json", true)!;
		const identityFile = read(paths.secrets + "material/installation.json", true)!;
		const manifestFile = read(paths.secrets + "secrets.json", true)!;
		const descriptor = JSON.parse(descriptorFile.toString("utf8"));
		const identity = JSON.parse(identityFile.toString("utf8"));
		const manifest = JSON.parse(manifestFile.toString("utf8"));
		check(descriptor?.schemaVersion === 1 && descriptor.slot === slot && descriptor.namespace === "agent-infra-preview-" + slot &&
			descriptor.installationId === identity?.installationId && identity.schemaVersion === 1 && identity.environment === slot &&
			identity.namespace === descriptor.namespace && descriptor.namespaceUid === identity.namespaceUid &&
			identityPattern.test(descriptor.installationId) && identityPattern.test(descriptor.version) &&
			(descriptor.namespaceUid === undefined || (identityPattern.test(descriptor.namespaceUid) && (!evidence || descriptor.namespaceUid === evidence.namespace.uid))) &&
			descriptor.files && typeof descriptor.files === "object" && !Array.isArray(descriptor.files) &&
			manifest?.items && typeof manifest.items === "object" && !Array.isArray(manifest.items));
		const candidateName = "browser-conformance-candidate.json";
		const workerCandidate = "config/worker/" + candidateName;
		check(!Object.hasOwn(descriptor.files, workerCandidate));
		for (const path of ["config/api/" + candidateName, ...["api", "worker"].flatMap(role =>
			["browser-deployment-release.json", "claude-paseo-candidate-binding.json", "paseo-stdio-candidate-binding.json"].map(name => "config/" + role + "/" + name))]) {
			check(!Object.hasOwn(descriptor.files, path) && !data.contains(paths.secrets + path));
		}
		const stdio = read(environment + "operator/paseo-stdio-candidate.json");
		if (stdio) check(slot === "p3" && !replacing && !recovery && identity.namespaceUid &&
			!data.contains(environment + "operator/single-agent-template-release.json"));
		const scope = read(paths.secrets + workerCandidate);
		if (scope) {
			const candidate = verifyBrowserCandidate(scope, lane.namespace, sourceSha, env, !replacing && !recovery).claudePaseo;
			if (candidate) check(!replacing && matchesPreviewCandidateInstallation(candidate, { slot, clusterUid: lane.cluster?.kubeSystemUid,
				installationId: identity.installationId, namespaceUid: identity.namespaceUid }) &&
				!data.contains(environment + "operator/single-agent-template-release.json"));
		}

		const targets = Object.keys(descriptor.files);
		check(targets.length > 0 && targets.length <= 64 && targets.every(path =>
			materialTarget.test(path) && path !== "material/installation.json" &&
			["text", "json", "pem", "role-passwords"].includes(descriptor.files[path])));
		const required = new Set(["material/relay-key"]);
		for (const item of Object.values(manifest.items)) {
			const keys = (item as { keys?: Record<string, string> })?.keys;
			check(keys && typeof keys === "object" && !Array.isArray(keys));
			for (const path of Object.values(keys)) required.add(path);
		}
		const identities = "config/api/deployment-identities.json";
		check(!Object.hasOwn(descriptor.files, identities));
		read(paths.secrets + identities);
		const fileConfigPath = "config/api/file-deployment.json";
		check(!Object.hasOwn(descriptor.files, fileConfigPath));
		const fileConfig = read(paths.secrets + fileConfigPath);
		const publicKeys = new Set<string>();
		const projectedRole = (reference: unknown) => {
			const mount = "/app/deployment/";
			if (typeof reference !== "string" || !reference.startsWith(mount)) return;
			const file = "config/api/" + reference.slice(mount.length);
			check(materialTarget.test(file) && !/\.(?:[cm]?js|tsx?|sh|py)$/iu.test(file));
			return file;
		};
		if (fileConfig) {
			const files = JSON.parse(fileConfig.toString("utf8"));
			for (const [reference, format] of [
				[files.storage?.credentialsFile, "json"], [files.checkpoints?.credentialsFile, "json"],
				[files.signing?.privateKeyFile, "pem"], ...(files.services ?? []).map((service: { tokenFile?: string }) => [service.tokenFile, "text"]),
			]) {
				const file = projectedRole(reference);
				if (file) check(Object.hasOwn(descriptor.files, file) && descriptor.files[file] === format);
			}
			for (const entry of [...(files.signing?.publicKeys ?? []), ...(files.runtime?.publicKeys ?? [])]) {
				const file = projectedRole(entry.publicKeyFile);
				if (file && Object.hasOwn(descriptor.files, file)) check(descriptor.files[file] === "pem");
				else if (file) publicKeys.add(file);
			}
		}
		check([...required].every(path => Object.hasOwn(descriptor.files, path)));
		for (const path of targets) check(!data.contains(paths.secrets + path));
		for (const path of publicKeys) {
			const bytes = read(paths.secrets + path, true)!;
			check(bytes.length <= 1024 && /^-----BEGIN PUBLIC KEY-----\r?\n[A-Za-z0-9+/=\r\n]+-----END PUBLIC KEY-----\s*$/u.test(bytes.toString("utf8")) &&
				createPublicKey(bytes).asymmetricKeyType === "ed25519");
		}
		const initialization = descriptor.files["material/postgres-initialization.sql"];
		check((initialization === undefined || initialization === "role-passwords") &&
			!data.contains(environment + "postgres-initialization.sql"));
		for (const name of configurationFiles)
			read(environment + name, name === "postgres-initialization.json" && initialization === "role-passwords");
		for (const role of ["api", "worker"]) {
			for (const name of roleFiles) {
				const path = `config/${role}/${name}`;
				if (!Object.hasOwn(descriptor.files, path) && !Object.hasOwn(files, paths.secrets + path)) read(paths.secrets + path);
			}
		}
		if (typeof sourceSha === "string" && /^[a-f0-9]{40}$/u.test(sourceSha)) {
			for (const [role, names] of modelEvidenceFiles) {
				for (const name of names) read(paths.secrets + `release-config/${sourceSha}/${role}/${name}`);
			}
		}
		read(paths.secrets + "config/operations/configuration.json");
		for (const name of ["encryption-public.json", "runtime-grant-public.pem", "file-signing-public.pem", "skill-signer-public.pem"]) {
			const path = "material/" + name;
			if (!Object.hasOwn(descriptor.files, path)) read(paths.secrets + path);
		}
	} else {
		read(paths.secrets + "material/installation.json");
		if (command === "destroy") {
			read(environment + "deploy-access.yaml");
		} else {
			if (!acceptance || !Object.hasOwn(acceptance, "task-acceptance.json")) throw new Error("PREVIEW_SLOT_CONFIGURATION_NOT_READY");
			const oidc = read(environment + "oidc-acceptance.json");
			if (!oidc && !Object.hasOwn(acceptance, "oidc-acceptance.json")) throw new Error("PREVIEW_SLOT_CONFIGURATION_NOT_READY");
		}
	}
	if (data.configurationVersion) {
		read(previewConfigurationVersionPath, true);
		read(previewConfigurationArchivePath, true);
	}
	for (const path of paths.required) if (!Object.hasOwn(files, path)) read(path, true);
	return packedInputs(files, slot, acceptance);
}

function checkedBrowserSiteConfig(data: ReturnType<typeof previewData>, slot: PreviewSlot, inputs: Record<string, unknown>, kube: (args: string[]) => string) {
	const directory = `environments/${slot}/`;
	const fixture = data.read(directory + "browser-acceptance-site.json");
	if (!fixture) return "none";
	const lane = data.read(directory + "lane.json");
	const certificate = data.read(directory + "certificate.json");
	check(lane && certificate && typeof inputs.branch === "string" && inputs.branch &&
		[undefined, false, true, "false", "true"].includes(inputs.replace as boolean | string | undefined));
	const site = parsePreviewBrowserSite(slot, JSON.parse(fixture.toString("utf8")),
		JSON.parse(lane.toString("utf8")), JSON.parse(certificate.toString("utf8")));
	precheckBrowserSite(site, inputs.branch, inputs.replace === true || inputs.replace === "true", kube);
	return data.commit;
}

function checkBrowserSiteBeforeImages(env: NodeJS.ProcessEnv) {
	const id = runIdentity(env);
	const { inputs } = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH!, "utf8"));
	check(inputs?.command === "deploy" || inputs?.command === "sample-browser-source");
	const slot = previewSlot(inputs.slot);
	const work = mkdtempSync(join(env.RUNNER_TEMP!, "preview-browser-precheck-"));
	try {
		const config = slotKubeconfig(work, env);
		const data = previewData(work, config, slot, env);
		if (inputs.command === "sample-browser-source") {
			const { releaseRun, releaseAttempt } = packSourceSamplingInputs(data, slot, inputs.source_sha, env);
			data.current();
			return `${id.run}/${id.attempt}/sample/${data.commit}/${releaseRun}/${releaseAttempt}`;
		}
		const site = checkedBrowserSiteConfig(data, slot, inputs, args => client(config, args, env));
		data.current();
		return `${id.run}/${id.attempt}/${site}`;
	} finally {
		rmSync(work, {recursive:true,force:true});
	}
}

function checkInputSource(env: NodeJS.ProcessEnv) {
	const id = inputBoundary("identity", "PREVIEW_INPUT_SOURCE_CHECK_DISPATCH_INVALID", () => {
		const id = runIdentity(env);
		const { inputs } = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH!, "utf8"));
		check(env.EXECUTOR_SOURCE_SHA === dispatchSha(env) &&
			previewSourceCheckBinding(inputs, env) === env.PREVIEW_INPUT_SOURCE_CHECK);
		return id;
	});
	const work = inputBoundary("identity", "KUBECONFIG_PREPARATION_FAILED", () =>
		mkdtempSync(join(env.RUNNER_TEMP!, "preview-inputs-")));
	try {
		const config = inputBoundary("identity", "KUBECONFIG_PREPARATION_FAILED", () => slotKubeconfig(work, env));
		const source = inputSourceSecret(config, "p3", env, true);
		if (source.data?.[previewConfigurationPackageKey]) {
			const decoded = decodePreviewConfigurationPackage(source.data[previewConfigurationPackageKey]);
			const encoded = source.data[previewConfigurationBindingKey];
			check(encoded && isDeepStrictEqual(JSON.parse(decode(encoded).toString("utf8")), decoded.binding));
		} else throw new Error("PREVIEW_SLOT_CONFIGURATION_NOT_READY");
		return id;
	} finally {
		rmSync(work, { recursive: true, force: true });
	}
}

export function publishInputs(env: NodeJS.ProcessEnv) {
	const id = runIdentity(env);
	const { inputs } = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH!, "utf8"));
	const recovery = inputs && previewRecoveryBinding(inputs, dispatchSha(env));
	const slot = previewSlot(inputs?.slot);
	const checkpoint = previewPiCheckpointSelection(inputs, id.attempt);
	const sourceCleanup = previewSourceCleanupTarget(inputs, id.run);
	const name = slot + "-deploy-input";
	if (inputs?.command === "destroy" && inputs.confirm_slot !== slot) throw new Error("PREVIEW_DESTROY_CONFIRMATION_REQUIRED");
	check(inputs?.command === "deploy" || inputs?.command === "sample-browser-source" || inputs?.command === "destroy" || inputs?.command === "accept" || inputs?.command === "prepare-namespace" || inputs?.command === "cleanup-browser-source");
	if (inputs.command === "prepare-namespace" || inputs.command === "sample-browser-source") {
		check([undefined, false, "false"].includes(inputs.replace) && !inputs.confirm_slot);
	}
	const diagnostics = inputs.command === "prepare-namespace";
	const atBoundary = diagnostics ? inputBoundary : withoutDiagnostics;
	const atKubectl = diagnostics ? kubectlBoundary : withoutDiagnostics;
	const work = atBoundary("identity", "KUBECONFIG_PREPARATION_FAILED", () =>
		mkdtempSync(join(env.RUNNER_TEMP!, "preview-inputs-")));
	try {
		const config = atBoundary("identity", "KUBECONFIG_PREPARATION_FAILED", () => slotKubeconfig(work, env));
		const data = previewData(work, config, slot, env, diagnostics);
		const { commit, source } = data;
		if (inputs.command === "deploy") {
			const site = checkedBrowserSiteConfig(data, slot, inputs, args => client(config, args, env));
			if (env.PREVIEW_SITE_PRECHECK !== undefined) {
				// The precheck may have read an earlier private main; it binds while the slot's inputs are unchanged.
				const [precheckRun, precheckAttempt, checked, ...rest] = env.PREVIEW_SITE_PRECHECK.split("/");
				if (precheckRun !== id.run || precheckAttempt !== id.attempt || rest.length > 0 || checked === undefined ||
					(checked === "none") !== (site === "none") || (checked !== "none" && !/^[a-f0-9]{40}$/u.test(checked)))
					throw new Error("PREVIEW_BROWSER_SITE_INVALID");
				if (checked !== "none") data.unchangedSince(checked, site);
			}
		}
		const sampling = inputs.command === "sample-browser-source" ? packSourceSamplingInputs(data, slot, inputs.source_sha, env) : undefined;
		if (sampling) {
			const [run, attempt, mode, commit, releaseRun, releaseAttempt, ...trailing] = (env.PREVIEW_SITE_PRECHECK ?? "").split("/");
			check(run === id.run && attempt === id.attempt && mode === "sample" &&
				/^[a-f0-9]{40}$/u.test(commit ?? "") && releaseRun === String(sampling.releaseRun) &&
				releaseAttempt === String(sampling.releaseAttempt) && trailing.length === 0);
			data.unchangedSince(commit!, data.commit);
		}
		const registryBinding = ["deploy", "sample-browser-source"].includes(inputs.command) ? configuredRegistryBinding(data, slot, id) : undefined;
		const acceptance = inputs.command === "accept" ? source : undefined;
		const legacy = slot === "p1" && !["prepare-namespace", "sample-browser-source", "cleanup-browser-source"].includes(inputs.command) ? data.legacy() : undefined;
		const bytes = inputs.command === "prepare-namespace" || sourceCleanup ? packNamespaceInputs(data, slot, Boolean(sourceCleanup), atBoundary)
			: sampling ? sampling.bytes
			: legacy ? packInputs(legacy.repo, legacy.head, slot, acceptance, checkpoint)
			: publishableInputs(data, slot, inputs.command, inputs.source_sha, env, acceptance, inputs.replace === true || inputs.replace === "true", Boolean(recovery));
		const targetResponse = atKubectl("target", "KUBERNETES_TARGET_READ_FAILED", () => readSecret(config, name, env));
		const target = atBoundary("target", "KUBERNETES_TARGET_INVALID", () => parseSecret(targetResponse, name));
		data.current();
		const bind = {
			...id, slot, commit, sha256: sha(bytes),
			...(data.configurationVersion ? { configurationVersion: data.configurationVersion, configurationSha256: (data.source as Record<string, string>).configurationSha256 } : {}),
			...(recovery ? { recovery } : {}),
			...(sourceCleanup ? { sourceCleanup } : {}),
			...(checkpoint === undefined ? {} : { piCheckpointSampleSha256: checkpoint }),
		};
		atBoundary("binding", "PREVIEW_TARGET_BINDING_INVALID", () => {
			if (target.data?.["binding.json"] === undefined) return;
			const last = JSON.parse(decode(target.data["binding.json"]).toString("utf8"));
			check(previewSlot(last.slot) === slot);
			check(/^[1-9]\d{0,15}$/u.test(last.run) && /^[1-9]\d{0,8}$/u.test(last.attempt));
			check(BigInt(last.run) < BigInt(id.run) || (last.run === id.run &&
				(BigInt(last.attempt) < BigInt(id.attempt) || (last.attempt === id.attempt &&
					last.commit === commit && last.sha256 === bind.sha256 &&
					last.configurationVersion === bind.configurationVersion && last.configurationSha256 === bind.configurationSha256 &&
					last.piCheckpointSampleSha256 === checkpoint && isDeepStrictEqual(last.recovery, recovery) && isDeepStrictEqual(last.sourceCleanup, sourceCleanup)))));
		});
		const patch = join(work, "patch.json");
		atBoundary("write", "PATCH_PREPARATION_FAILED", () =>
			writeFileSync(patch, JSON.stringify({metadata:{resourceVersion:target.metadata.resourceVersion},data:{
				"inputs.gz":bytes.toString("base64"),"binding.json":Buffer.from(JSON.stringify(bind)).toString("base64")
			}}), { mode: 0o600, flag: "wx" }));
		// A failed client call cannot prove whether the server applied the patch.
		atKubectl("write", "KUBERNETES_WRITE_OUTCOME_UNKNOWN", () =>
			client(config, ["patch", "secret", name, "--type=merge", "--patch-file", patch, "-o", "name"], env));
		const response = atKubectl("readback", "KUBERNETES_READBACK_FAILED", () => readSecret(config, name, env));
		const matches = atBoundary("readback", "KUBERNETES_READBACK_INVALID", () => {
			const live = parseSecret(response, name);
			return decode(live.data["inputs.gz"]).equals(bytes) && decode(live.data["binding.json"]).toString() === JSON.stringify(bind);
		});
		atBoundary("readback", "KUBERNETES_READBACK_MISMATCH", () => check(matches));
		return { commit, registryBinding, ...(data.configurationVersion ? { configurationVersion: data.configurationVersion } : {}) };
	} finally {
		rmSync(work, {recursive:true,force:true});
	}
}

export function readInputs(work: string, config: string, expectedCommit: string, env: NodeJS.ProcessEnv, expectedSlot: PreviewSlot = "p1") {
	const id = runIdentity(env);
	const { inputs } = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH!, "utf8"));
	check(inputs && typeof inputs === "object");
	const slot = previewSlot(inputs.slot);
	const checkpoint = previewPiCheckpointSelection(inputs, id.attempt);
	const sourceCleanup = previewSourceCleanupTarget(inputs, id.run);
	const recovery = previewRecoveryBinding(inputs, dispatchSha(env));
	check(slot === expectedSlot);
	const paths = slotPaths(slot);
	const data = getSecret(config, slot + "-deploy-input", env).data;
	const bind = JSON.parse(decode(data?.["binding.json"]).toString("utf8"));
	check(previewSlot(bind.slot) === slot && bind.piCheckpointSampleSha256 === checkpoint &&
		isDeepStrictEqual(bind.recovery, recovery) && isDeepStrictEqual(bind.sourceCleanup, sourceCleanup));
	if (slot === "p3" && env.PREVIEW_CONFIGURATION_VERSION) check(bind.configurationVersion === env.PREVIEW_CONFIGURATION_VERSION);
	check(/^[a-f0-9]{40}$/u.test(expectedCommit) && bind.commit === expectedCommit && bind.run === id.run && bind.attempt === id.attempt);
	const packed = decode(data?.["inputs.gz"]);
	check(sha(packed) === bind.sha256);
	const files = JSON.parse(gunzipSync(packed,{maxOutputLength:maxBytes}).toString("utf8"));
	const preparing = inputs.command === "prepare-namespace" || Boolean(sourceCleanup);
	const sampling = inputs.command === "sample-browser-source";
	const required = preparing ? namespaceInputs(slot) : sampling ? sourceSamplingInputs(slot) : paths.required;
	check(files && typeof files === "object" && !Array.isArray(files) && required.every(path => Object.hasOwn(files, path)));
	const optional = sourceCleanup ? sourceCleanupRenderInputs(slot) : [];
	check(Object.keys(files).every(preparing || sampling ? path => required.includes(path) || optional.includes(path) : paths.allowed));
	if (slot === "p3" && bind.configurationVersion !== undefined && Object.hasOwn(files, previewConfigurationVersionPath)) {
		const metadata = JSON.parse(decode(files[previewConfigurationVersionPath]).toString("utf8"));
		check(metadata?.schemaVersion === 1 && metadata.slot === slot && metadata.version === bind.configurationVersion &&
			metadata.sourceSha === bind.commit && metadata.packageSha256 === bind.configurationSha256 && /^[a-f0-9]{64}$/u.test(metadata.packageSha256));
		check(Object.hasOwn(files, previewConfigurationArchivePath));
	}
	if (checkpoint !== undefined) {
		previewPiCheckpointSample(JSON.parse(decode(files[".secrets/p1/material/task-acceptance.json"]).toString("utf8")), checkpoint);
	}
	const root = join(work, "agent-infra");
	mkdirSync(root, {mode:0o700});
	for (const [path, content] of Object.entries(files)) {
		const file = join(root,path);
		mkdirSync(dirname(file), {recursive:true,mode:0o700});
		writeFileSync(file, decode(content), {flag:"wx",mode:0o600});
	}
	return root;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	const checking = process.argv[2] === previewSourceCheckCommand;
	const failure = checking ? "PREVIEW_INPUT_SOURCE_CHECK_FAILED" : "PREVIEW_INPUT_PUBLICATION_FAILED";
	try {
		if (checking) {
			const { run, attempt } = checkInputSource(process.env);
			console.log(`PREVIEW_INPUT_SOURCE_CHECK_OK slot=p3 run=${run} attempt=${attempt}`);
		} else if (process.argv[2] === "precheck") {
			check(process.env.GITHUB_OUTPUT);
			const site = checkBrowserSiteBeforeImages(process.env);
			writeFileSync(process.env.GITHUB_OUTPUT, "site_precheck=" + site + "\n", { flag:"a" });
		} else {
			check(process.argv[2] === undefined && process.env.GITHUB_OUTPUT);
			const { commit, registryBinding, configurationVersion } = publishInputs(process.env);
			writeFileSync(process.env.GITHUB_OUTPUT, "private_sha=" + commit + "\n" +
				(registryBinding ? "registry_binding=" + JSON.stringify(registryBinding) + "\n" : "") +
				(configurationVersion ? "configuration_version=" + configurationVersion + "\n" : ""), { flag:"a" });
		}
	} catch (error) {
		if (error instanceof PreviewInputFailure) {
			const outcome = error.outcome ? ` outcome=${error.outcome}` : "";
			const read = error.read ? ` read=${error.read}` : "";
			console.error(`${failure} stage=${error.stage} reason=${error.reason}${read}${outcome}`);
		} else console.error(!checking && error instanceof Error && ["PREVIEW_DESTROY_CONFIRMATION_REQUIRED", "PREVIEW_SLOT_REGISTRY_NOT_CONFIGURED", "PREVIEW_SLOT_CONFIGURATION_NOT_READY", "PREVIEW_BROWSER_SITE_INVALID", "PREVIEW_PRIVATE_MAIN_MOVED"].includes(error.message)
			? error.message : failure);
		process.exitCode = 1;
	}
}
