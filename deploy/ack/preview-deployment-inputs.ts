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
import { holdFirstReceipt, matchFirstNetwork, initialEvidenceFile, initialPackageWindow, initialProbeSource, initialScope, type InitialWindow } from "./preview-initial-evidence.ts";
import { bindFirstReceipt, firstSubmissionReceipt, currentNetworkRecord, type FirstNetworkInput, type FirstNetworkRecord, p3ScopeError, reviewedP3Window, type P3Scope } from "./preview-p3-scope.ts";
import { p3Application, p3Deadline, p3PackageStage, p3SequenceError, p3SequenceRequest, p3Stages, p3Transition } from "./preview-p3-sequence.ts";
import { previewRecoveryBinding } from "./preview-recovery-input.ts";
import { parsePreviewOrdinaryDiff, previewOrdinaryDiffPath, previewOrdinaryReclaimAnnotation, verifyPreviewOrdinaryDiffReclaim, type PreviewOrdinaryDiffV1 } from "./preview-ordinary-diff.ts";
import { previewSourceCheckBinding, previewSourceCheckCommand } from "./preview-source-check.ts";
import { matchesPreviewCandidateInstallation, p3SiteProjection, previewNamespace, previewSiteCheck, previewSlot, type PreviewSlot } from "./preview-slot.ts";
import {
	configurationVersionBytes,
	configurationFiles,
	materialTarget,
	fileDeploymentPublicKeys,
	checkFileDeploymentPublicKey,
	roleFiles,
	modelEvidenceFiles,
	configurationArchiveBytes,
	firstNetworkKey, firstNetworkSnapshot, firstNetworkUpdate,
	initialRegistryKey,
	initialRegistryOrigin,
	initialRegistryPublication,
	readConfigurationArchive,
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
	return (diagnostics ? inputBoundary : withoutDiagnostics)("input", "KUBERNETES_INPUT_INVALID", () => {
		const parsed = parseSecret(response, resource);
		if (Object.hasOwn(parsed.data ?? {},firstNetworkKey)) {
			check(slot === "p3");
			firstNetworkSnapshot(response,"p3-input-source");
		}
		return parsed;
	});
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

function protectedConfiguration(secret: ReturnType<typeof inputSourceSecret>, diagnostics: boolean) {
	const read = diagnostics ? inputBoundary : withoutDiagnostics;
	return read("input", "KUBERNETES_INPUT_INVALID", () => {
		const source = secret.data;
		check(secret.metadata.uid && source && ![piCheckpointSqlKey, "helm-repository", "helm-deploy-key", "known-hosts"]
			.some(key => Object.hasOwn(source, key)));
		const decoded = decodePreviewConfigurationPackage(source[previewConfigurationPackageKey]);
		check(secret.metadata.annotations?.[previewConfigurationMarker] === decoded.package.installationId);
		const binding = JSON.parse(decode(source[previewConfigurationBindingKey]).toString("utf8"));
		check(isDeepStrictEqual(binding, decoded.binding));
		return decoded;
	});
}

function previewData(work: string, config: string, slot: PreviewSlot, env: NodeJS.ProcessEnv, diagnostics = false) {
	// p3 configuration packages are self-contained. The package source is read from
	// the existing named Secret and never opens the historical private Git remote.
	if (slot === "p3") {
		const secret = inputSourceSecret(config, slot, env, diagnostics);
		const decoded = protectedConfiguration(secret, diagnostics);
		const files = decoded.package.files;
		const metadata = configurationVersionBytes(decoded.package, decoded.bytes);
		const source = secret.data;
		const packageVersion = decoded.binding.version;
		const packageDigest = decoded.binding.packageSha256;
		const sourceIdentity = { uid: secret.metadata.uid, resourceVersion: secret.metadata.resourceVersion };
		const samePackage = () => {
			const current = inputSourceSecret(config, slot, env, diagnostics);
			check(current.metadata.uid === secret.metadata.uid && current.metadata.resourceVersion === secret.metadata.resourceVersion &&
				current.metadata.annotations?.[previewConfigurationMarker] === decoded.package.installationId && isDeepStrictEqual(current.data, source));
			if (Object.hasOwn(files, previewOrdinaryDiffPath)) check(current.metadata.annotations?.[previewOrdinaryReclaimAnnotation] ===
				secret.metadata.annotations?.[previewOrdinaryReclaimAnnotation]);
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
			source,
			sourceIdentity,
			initialRegistry(scope: P3Scope, previous: string, id: { run: string; attempt: string }) {
				const encoded = source[initialRegistryKey];
				if (encoded === undefined) {
					check(!scope.creation);
					return;
				}
				const origin = initialRegistryOrigin(decoded.package, sourceIdentity.uid, encoded, scope);
				check(!secret.metadata.deletionTimestamp && origin.previousVersion === previous);
				return initialRegistryPublication(sourceIdentity, packageDigest, encoded, id.run, id.attempt);
			},
			sourceAnnotations: { ...(secret.metadata.annotations ?? {}) },
			configurationSha256: packageDigest,
			configurationVersion: packageVersion,
			current: samePackage,
			unchangedSince,
			legacy,
			read,
			contains,
		};
	}
	const gitSource = privateGitSource(work, config, slot, env, diagnostics);
	const { source, remote, gitEnv } = gitSource;
	const atBoundary = diagnostics ? inputBoundary : withoutDiagnostics;
	const commit = privateMain(work, gitSource, diagnostics);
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
	const current = () => unchangedSince(commit, privateMain(work, gitSource, diagnostics));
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
	return { commit, source, sourceAnnotations: undefined, configurationVersion: undefined, configurationSha256: undefined, current, unchangedSince, legacy, read, contains };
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
		return { ...id, slot, prefixSha256: sha(Buffer.from(prefix)),
			...(data.configurationVersion ? { configurationVersion: data.configurationVersion, configurationSha256: data.configurationSha256 } : {}) };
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

function publishableInputs(data: ReturnType<typeof previewData>, slot: PreviewSlot, command: "deploy" | "accept" | "destroy", sourceSha: unknown, env: NodeJS.ProcessEnv, acceptance?: Record<string, unknown>, replacing = false, recovery = false, review?: P3Scope) {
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
			if (evidence.namespace.initialNetwork) {
				const executor = dispatchSha(env);
				check(sourceSha === p3Application && (!review || review.executorSha === executor) &&
					evidence.namespace.initialNetwork.executorSha === (review?.measurement?.executorSha ?? executor));
			}
			check(evidence.cluster.kubeSystemNamespaceUid === lane.cluster?.kubeSystemUid && evidence.namespace.name === lane.namespace);
			if (!replacing) {
				// The archived V1 stays historical. The separate V1 is checked
				// against the actual execution by reviewedSource on this snapshot.
				const historical = review?.measurement && data.source && Object.hasOwn(data.source,firstNetworkKey);
				verifyNetworkPolicyEvidenceTime(evidence,historical ? review!.measurement!.reservedAt : Date.now());
			}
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
		const publicKeys = fileDeploymentPublicKeys(fileConfig, descriptor.files);
		check([...required].every(path => Object.hasOwn(descriptor.files, path)));
		for (const path of targets) check(!data.contains(paths.secrets + path));
		for (const path of publicKeys) checkFileDeploymentPublicKey(read(paths.secrets + path, true)!);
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

function reviewedSource(data: ReturnType<typeof previewData>, scope?: P3Scope) {
	const attached = Object.hasOwn(data.source ?? {},firstNetworkKey);
	if (attached) check(scope?.measurement && data.sourceIdentity);
	if (!scope) return;
	const bytes = data.read(previewConfigurationArchivePath);
	check(bytes);
	const { package: value, binding } = readConfigurationArchive(bytes);
	return initialPackageWindow(value, p3Application, scope.executorSha, scope, attached ?
		{ encoded:data.source![firstNetworkKey],source:data.sourceIdentity!,configuration:binding } : undefined);
}

// Compare the subset actually projected to the writer with its own archive.
// A missing selection must not turn an adoption into an apparent withdrawal.
function checkPostInstallProjection(files: Record<string, string>, archive: ReturnType<typeof readConfigurationArchive>, stage: string) {
	const { package: value, bytes } = archive;
	const selection = "environments/p3/operator/paseo-stdio-candidate.json";
	const browser = ".secrets/p3/config/worker/browser-conformance-candidate.json";
	check(typeof stage === "string" && value.namespaceUid &&
		files[previewConfigurationArchivePath] === configurationArchiveBytes(value, bytes).toString("base64") &&
		files[previewConfigurationVersionPath] === configurationVersionBytes(value, bytes).toString("base64") &&
		[...slotPaths("p3").required, ".secrets/p3/material/installation.json", selection, browser].every(path =>
			files[path] === value.files[path]) &&
		Object.entries(files).every(([path, content]) => path === previewConfigurationVersionPath ||
			path === previewConfigurationArchivePath || (Object.hasOwn(value.files, path) && value.files[path] === content)));
	if (stage === "install" || stage === "ordinary" || stage.startsWith("withdraw-")) {
		check(files[selection] === undefined && files[browser] === undefined);
	} else {
		const { target } = JSON.parse(decode(files[selection]).toString("utf8"));
		check(target?.templateId === stage && target.provider === stage && target.slot === "p3" &&
			target.namespaceUid === value.namespaceUid && target.installationId === value.installationId &&
			target.clusterUid === JSON.parse(decode(files["environments/p3/lane.json"]).toString("utf8")).cluster.kubeSystemUid);
	}
}

// The receipt stays bound to the ordinary revision across later packages.
// An abort can only accompany cleanup of an existing choice.
function readOrdinaryReclaim(record: unknown, stage: string, ordinary: PreviewOrdinaryDiffV1, source: { uid: string; resourceVersion: string }) {
	check(typeof record === "string");
	let reclaim;
	try { reclaim = JSON.parse(record); } catch { reclaim = undefined; }
	check(reclaim?.schemaVersion === 1 && reclaim.uid === source.uid && source.uid === ordinary.previousApply.source.uid &&
		source.resourceVersion !== ordinary.previousApply.source.resourceVersion && reclaim.creator &&
		typeof reclaim.resourceVersion === "string" && /^[1-9]\d{0,30}$/u.test(reclaim.resourceVersion) &&
		reclaim.resourceVersion !== source.resourceVersion && reclaim.resourceVersion !== ordinary.previousApply.source.resourceVersion &&
		(reclaim.mode === "normal" || (reclaim.mode === "abort" && stage.startsWith("withdraw-"))));
	return reclaim;
}

// The same preview-inputs identity owns both reads. Bind the previous
// protected target to precheck and compare again before the conditional patch.
function sequenceInput(data: ReturnType<typeof previewData>, target: ReturnType<typeof getSecret>, id: { run: string; attempt: string },
	executorSha: string, reviewed: ReturnType<typeof reviewedSource>) {
	const previous = JSON.parse(decode(target.data["binding.json"]).toString("utf8"));
	const bytes = decode(target.data["inputs.gz"]);
	check(previous.slot === "p3" && previous.attempt === "1" && previous.sha256 === sha(bytes) &&
		!previous.recovery && !previous.sourceCleanup && !previous.piCheckpointSampleSha256 &&
		target.metadata.uid && !target.metadata.deletionTimestamp);
	const files = JSON.parse(gunzipSync(bytes, { maxOutputLength: maxBytes }).toString("utf8"));
	const archive = data.read(previewConfigurationArchivePath);
	check(archive);
	const next = readConfigurationArchive(archive).package;
	const [lane, installation] = namespaceInputs("p3") as [string, string];
	const prepared = JSON.parse(decode(files[installation]).toString("utf8"));
	check(prepared.installationId === next.installationId &&
		JSON.parse(decode(files[lane]).toString("utf8")).cluster.kubeSystemUid ===
			JSON.parse(decode(next.files[lane]).toString("utf8")).cluster.kubeSystemUid);
	check(!Object.hasOwn(target.data,firstNetworkKey));
	if (reviewed) check(previous.run === "51381248649" && !Object.hasOwn(previous, "firstReceipt") &&
		!Object.hasOwn(previous,"networkEvidence") && !Object.hasOwn(previous,"networkEvidenceId") &&
		!Object.hasOwn(files, previewConfigurationArchivePath) &&
		(prepared.namespaceUid === undefined || prepared.namespaceUid === next.namespaceUid) &&
		identityPattern.test(previous.configurationVersion) && previous.configurationVersion !== next.version);
	let prior: Parameters<typeof p3PackageStage>[1];
	if (Object.hasOwn(files, previewConfigurationArchivePath)) {
		const old = readConfigurationArchive(decode(files[previewConfigurationArchivePath]));
		check(previous.configurationVersion === old.binding.version && previous.configurationSha256 === old.binding.packageSha256 &&
			previous.commit === old.binding.sourceSha &&
			isDeepStrictEqual(JSON.parse(decode(files[previewConfigurationVersionPath]).toString("utf8")), old.binding));
		// A preceding publication can identify the exact pair of versions. It
		// cannot attest that the earlier writer or its business checks succeeded.
		check(typeof previous.run === "string" && previous.previousAttempt === 1 && /^[a-f0-9]{40}$/u.test(executorSha) &&
			Number.isSafeInteger(previous.previousRun) && previous.previousRun > 0 && previous.previousRun < Number(previous.run) &&
			typeof previous.previousVersion === "string" && identityPattern.test(previous.previousVersion) &&
			previous.previousVersion !== old.binding.version && previous.previousVersion !== next.version &&
			typeof target.metadata.uid === "string" && typeof data.sourceIdentity?.uid === "string" &&
			previous.sourceIdentity?.uid === data.sourceIdentity.uid &&
			typeof previous.sourceIdentity.resourceVersion === "string" && /^[1-9]\d{0,30}$/u.test(previous.sourceIdentity.resourceVersion));
		checkPostInstallProjection(files, old, previous.p3Stage);
		prior = { value: old.package, stage: previous.p3Stage };
	} else check(Object.keys(files).length === 2 && !Object.hasOwn(previous, "p3Stage"));
	const stage = reviewed ? "install" : p3PackageStage(next, prior);
	if (prior) check(previous.sourceIdentity.resourceVersion !== data.sourceIdentity!.resourceVersion);
	const initialWindow = reviewed?.window ?? (stage === "install" ? initialPackageWindow(next, p3Application, executorSha).window : undefined);
	const ordinary = next.files[previewOrdinaryDiffPath] === undefined ? undefined : parsePreviewOrdinaryDiff(JSON.parse(decode(next.files[previewOrdinaryDiffPath]!).toString("utf8")));
	// The descriptor is created from the last successful Apply. It is bound to
	// the install run for the ordinary write and remains unchanged through each
	// later adoption or withdrawal. Only the ordinary transition itself may
	// equal the immediately preceding run.
	if (ordinary) check(ordinary.previousApply.attempt === 1 &&
		(stage === "ordinary" ? ordinary.previousApply.run === Number(previous.run) : ordinary.previousApply.run < Number(previous.run)));
	if (prior) {
		const record = data.sourceAnnotations?.[previewOrdinaryReclaimAnnotation];
		if (!ordinary || stage === "ordinary") {
			check(record === undefined && previous.ordinaryReclaim === undefined &&
				previous.ordinarySource === undefined && previous.ordinaryDiffDigest === undefined);
			if (ordinary) check(isDeepStrictEqual(previous.sourceIdentity, ordinary.previousApply.source));
		} else {
			const original = ordinary.previousApply;
			const reclaim = readOrdinaryReclaim(record, stage, ordinary, data.sourceIdentity!);
			check(previous.ordinaryDiffDigest === ordinary.diffDigest && isDeepStrictEqual(previous.ordinarySource, original.source) &&
				prior.value.files[previewOrdinaryDiffPath] === next.files[previewOrdinaryDiffPath] &&
				isDeepStrictEqual(reclaim.creator, original.creator) && reclaim.complete === true);
			// Only the first adoption can observe the ordinary write's UID/RV
			// directly. Later publications must carry the same receipt bytes.
			if (prior.stage === "ordinary") check(previous.previousRun === original.run && previous.ordinaryReclaim === undefined &&
				reclaim.resourceVersion === previous.sourceIdentity.resourceVersion);
			else check(previous.previousRun > original.run && previous.ordinaryReclaim === record &&
				reclaim.resourceVersion !== previous.sourceIdentity.resourceVersion);
		}
	}
	const { prefixSha256 } = configuredRegistryBinding(data, "p3", id);
	const fingerprint = sha(Buffer.from(JSON.stringify([target.metadata.uid, target.metadata.resourceVersion, previous,
		...(prior ? [executorSha, data.sourceIdentity, data.configurationSha256] : [])])));
	const text = [stage, previous.run, prefixSha256, fingerprint, ...(ordinary ? [ordinary.diffDigest] : [])].join("/");
	p3Transition(text, Number(id.run));
	const postInstall = prior && {
		sameWriter(env: NodeJS.ProcessEnv) {
			check(isDeepStrictEqual(runIdentity(env), id) && dispatchSha(env) === executorSha);
		},
		checkTime() {
			// Reclassify the same two protected packages after the final source
			// read. No timestamp from precheck can extend the adoption window.
			check(p3PackageStage(next, prior) === stage);
			if (ordinary && !stage.startsWith("withdraw-")) {
				const now = Date.now();
				check(now >= ordinary.startsAt && now < ordinary.expiresAt);
			}
		},
	};
	return { text, stage, initialWindow, ordinary, postInstall, sourceIdentity: data.sourceIdentity!, previousRun: Number(previous.run), previousAttempt: Number(previous.attempt), previousVersion: previous.configurationVersion };
}

export function checkBrowserSiteBeforeImages(env: NodeJS.ProcessEnv) {
	const id = runIdentity(env);
	const { inputs } = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH!, "utf8"));
	check(inputs?.command === "deploy" || inputs?.command === "sample-browser-source");
	const slot = previewSlot(inputs.slot);
	const requested = p3SequenceRequest(inputs, id.attempt);
	const scope = requested ? initialScope(dispatchSha(env)!, "precheck") : undefined;
	const work = mkdtempSync(join(env.RUNNER_TEMP!, "preview-browser-precheck-"));
	try {
		const config = slotKubeconfig(work, env);
		if (scope) reviewedP3Window(scope);
		const data = previewData(work, config, slot, env);
		const reviewed = reviewedSource(data, scope);
		const pin = slot === "p3" ? `~${data.configurationVersion}~${data.configurationSha256}` : "";
		if (inputs.command === "sample-browser-source") {
			const { releaseRun, releaseAttempt } = packSourceSamplingInputs(data, slot, inputs.source_sha, env);
			data.current();
			return `${id.run}/${id.attempt}/sample/${data.commit}/${releaseRun}/${releaseAttempt}${pin}`;
		}
		const site = checkedBrowserSiteConfig(data, slot, inputs, args => client(config, args, env));
		const target = requested ? getSecret(config, "p3-deploy-input", env) : undefined;
		const sequence = target ? sequenceInput(data, target, id, dispatchSha(env)!, reviewed) : undefined;
		if (scope?.creation) check(sequence?.stage === "install" && data.initialRegistry?.(scope, sequence.previousVersion, id));
		data.current();
		if (scope?.measurement) {
			check(target && sequence && reviewed?.input && sequence.initialWindow);
			firstSubmissionReceipt(scope, env, Date.parse(reviewed.evidence.expiresAt), () => {
				check(isDeepStrictEqual(target, getSecret(config, "p3-deploy-input", env)) &&
					data.initialRegistry?.(scope, sequence.previousVersion, id));
				data.current();
				reviewed.window.check();
			}, { ...reviewed.input, observedAt: Date.parse(reviewed.evidence.observedAt) });
			matchFirstNetwork(scope,reviewed.input,currentNetworkRecord(scope),reviewed.evidence);
		}
		sequence?.initialWindow?.check();
		sequence?.postInstall?.sameWriter(env);
		sequence?.postInstall?.checkTime();
		const until = reviewed && scope ? `~${Date.parse(reviewed.evidence.expiresAt)}.${scope.reviewId}` : "";
		return `${id.run}/${id.attempt}/${site}${sequence ? "/" + sequence.text : ""}${pin}${until}`;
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
		protectedConfiguration(source, true);
		return id;
	} finally {
		rmSync(work, { recursive: true, force: true });
	}
}

const publicationUnknown = "PREVIEW_P3_PUBLICATION_UNCONFIRMED";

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
	const sequence = p3SequenceRequest(inputs, id.attempt);
	const scope = sequence ? initialScope(dispatchSha(env)!, "publish") : undefined;
	const projection = sequence ? p3SiteProjection(env.PREVIEW_SITE_PRECHECK) : undefined;
	if (scope) {
		check(projection?.version === scope.configurationVersion && projection?.reviewId === scope.reviewId && projection.until !== undefined);
		reviewedP3Window(scope, projection.until);
	} else check(projection?.until === undefined);
	const diagnostics = inputs.command === "prepare-namespace";
	const atBoundary = diagnostics ? inputBoundary : withoutDiagnostics;
	const atKubectl = diagnostics ? kubectlBoundary : withoutDiagnostics;
	const work = atBoundary("identity", "KUBECONFIG_PREPARATION_FAILED", () =>
		mkdtempSync(join(env.RUNNER_TEMP!, "preview-inputs-")));
	try {
		const config = atBoundary("identity", "KUBECONFIG_PREPARATION_FAILED", () => slotKubeconfig(work, env));
		const data = previewData(work, config, slot, env, diagnostics);
		const reviewed = reviewedSource(data, scope);
		if (reviewed) check(projection?.until === Date.parse(reviewed.evidence.expiresAt));
		const { commit, source } = data;
		const siteCheck = inputs.command === "deploy" || inputs.command === "sample-browser-source"
			? previewSiteCheck(slot, env.PREVIEW_SITE_PRECHECK, data) : undefined;
		if (inputs.command === "deploy") {
			const site = checkedBrowserSiteConfig(data, slot, inputs, args => client(config, args, env));
			if (siteCheck !== undefined) {
				// The precheck may have read an earlier private main; it binds while the slot's inputs are unchanged.
				const [precheckRun, precheckAttempt, checked, ...rest] = siteCheck.split("/");
				const ordinaryTransition = rest.length === 5;
				if (precheckRun !== id.run || precheckAttempt !== id.attempt ||
					(sequence ? (rest.length !== (ordinaryTransition ? 5 : 4)) : rest.length !== 0) || checked === undefined ||
					(checked === "none") !== (site === "none") || (checked !== "none" && !/^[a-f0-9]{40}$/u.test(checked)))
					throw new Error("PREVIEW_BROWSER_SITE_INVALID");
				if (checked !== "none") data.unchangedSince(checked, site);
			}
		}
		const sampling = inputs.command === "sample-browser-source" ? packSourceSamplingInputs(data, slot, inputs.source_sha, env) : undefined;
		if (sampling) {
			const [run, attempt, mode, commit, releaseRun, releaseAttempt, ...trailing] = (siteCheck ?? "").split("/");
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
			: publishableInputs(data, slot, inputs.command, inputs.source_sha, env, acceptance, inputs.replace === true || inputs.replace === "true", Boolean(recovery), scope);
		reviewed?.window.check();
		const targetResponse = atKubectl("target", "KUBERNETES_TARGET_READ_FAILED", () => readSecret(config, name, env));
		const target = atBoundary("target", "KUBERNETES_TARGET_INVALID", () => parseSecret(targetResponse, name));
		const transition = sequence ? sequenceInput(data, target, id, dispatchSha(env)!, reviewed) : undefined;
		if (transition) {
			check(siteCheck === `${id.run}/${id.attempt}/none/${transition.text}` && registryBinding);
			Object.assign(registryBinding, { p3Stage: transition.stage });
		}
		const firstReceipt = scope?.measurement && reviewed
			? firstSubmissionReceipt(scope, env, Date.parse(reviewed.evidence.expiresAt), undefined,
				reviewed.input && { ...reviewed.input, observedAt: Date.parse(reviewed.evidence.observedAt) }) : undefined;
		const network = scope?.measurement ? currentNetworkRecord(scope) : undefined;
		if (network) {
			check(reviewed?.input && scope);
			matchFirstNetwork(scope,reviewed.input,network,reviewed.evidence);
		}
		check(!Object.hasOwn(target.data ?? {},firstNetworkKey));
		if (scope?.measurement) check(firstReceipt && network && transition?.stage === "install");
		data.current();
		const initialRegistrySha256 = scope && transition?.stage === "install"
			? data.initialRegistry?.(scope, transition.previousVersion, id) : undefined;
		if (scope?.creation) check(initialRegistrySha256);
		const bind = {
			...id, slot, commit, sha256: sha(bytes),
			...(initialRegistrySha256 && { initialRegistrySha256 }),
			...(firstReceipt && { firstReceipt }),
			...network,
			...(scope && { reviewId: scope.reviewId }),
			...(transition && { p3Stage: transition.stage, previousRun: transition.previousRun, previousAttempt: transition.previousAttempt, previousVersion: transition.previousVersion,
				...(transition.sourceIdentity && { sourceIdentity: transition.sourceIdentity }),
				...(transition.ordinary && {
					ordinaryDiffDigest: transition.ordinary.diffDigest,
					ordinarySource: transition.ordinary.previousApply.source,
					...(data.sourceAnnotations?.[previewOrdinaryReclaimAnnotation] && { ordinaryReclaim: data.sourceAnnotations[previewOrdinaryReclaimAnnotation] }),
				}) }),
			...(data.configurationVersion ? { configurationVersion: data.configurationVersion, configurationSha256: data.configurationSha256 } : {}),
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
					last.commit === commit && last.sha256 === bind.sha256 && last.reviewId === bind.reviewId && last.firstReceipt === firstReceipt &&
					last.networkEvidence === network?.networkEvidence && last.networkEvidenceId === network?.networkEvidenceId &&
					last.configurationVersion === bind.configurationVersion && last.configurationSha256 === bind.configurationSha256 &&
					last.ordinaryDiffDigest === bind.ordinaryDiffDigest && last.initialRegistrySha256 === bind.initialRegistrySha256 &&
					isDeepStrictEqual(last.ordinarySource, bind.ordinarySource) &&
					isDeepStrictEqual(last.sourceIdentity, bind.sourceIdentity) &&
					last.ordinaryReclaim === bind.ordinaryReclaim &&
					last.piCheckpointSampleSha256 === checkpoint && isDeepStrictEqual(last.recovery, recovery) && isDeepStrictEqual(last.sourceCleanup, sourceCleanup)))));
		});
		const patch = join(work, "patch.json");
		const next = {
			"inputs.gz":bytes.toString("base64"),"binding.json":Buffer.from(JSON.stringify(bind)).toString("base64"),
			...(network && { [firstNetworkKey]:reviewed!.input!.encoded }),
		};
		const update = network && firstNetworkUpdate(firstNetworkSnapshot(targetResponse,"p3-deploy-input"),next);
		atBoundary("write", "PATCH_PREPARATION_FAILED", () =>
			writeFileSync(patch, update?.request ?? JSON.stringify({metadata:{resourceVersion:target.metadata.resourceVersion},data:next}),
				{mode:0o600,flag:"wx"}));
		if (update) data.current();
		// Finish preparing and re-reading the source before the last time check.
		// The same write's readback is still mandatory if the response is late.
		transition?.initialWindow?.check();
		const postInstall = transition?.postInstall;
		postInstall?.sameWriter(env);
		postInstall?.checkTime();
		let acknowledged = false;
		let answer = "";
		try {
			answer = atKubectl("write", "KUBERNETES_WRITE_OUTCOME_UNKNOWN", () =>
				client(config, ["patch", "secret", name, "--type=merge", "--patch-file", patch, "-o", update ? "json" : "name"], env));
			acknowledged = true;
		} catch (error) {
			// A lost reply can only be reconciled against this exact target.
			// Even a matching read must not advance this attempt to Apply.
			if (!reviewed && !postInstall) throw error;
			if (postInstall) {
				const stderr = (error as { stderr?: Buffer }).stderr?.toString("utf8") ?? "";
				if (/^Error from server \((?:Forbidden|Unauthorized)\):|^github-oidc-credential:|getting credentials:|^error: You must be logged in/imu.test(stderr))
					throw new Error(publicationUnknown);
			}
		}
		try {
			// Never repeat the PATCH. The same workflow identity may observe its
			// result once, including after the write window has closed.
			postInstall?.sameWriter(env);
			const response = atKubectl("readback", "KUBERNETES_READBACK_FAILED", () => readSecret(config, name, env));
			const matches = atBoundary("readback", "KUBERNETES_READBACK_INVALID", () => {
				const live = parseSecret(response, name);
				if (update) update.received(answer,response);
				else check(!Object.hasOwn(live.data,firstNetworkKey));
				return (!(reviewed || postInstall) || (live.metadata.uid === target.metadata.uid && !live.metadata.deletionTimestamp)) &&
					decode(live.data["inputs.gz"]).equals(bytes) && decode(live.data["binding.json"]).toString() === JSON.stringify(bind);
			});
			atBoundary("readback", "KUBERNETES_READBACK_MISMATCH", () => check(matches && acknowledged));
		} catch (error) {
			if (reviewed || postInstall) throw new Error(publicationUnknown);
			throw error;
		}
		return { commit, registryBinding, ...(data.configurationVersion ? { configurationVersion: data.configurationVersion } : {}) };
	} finally {
		rmSync(work, {recursive:true,force:true});
	}
}

export type P3Input = { previousRun: number; previousAttempt: number; previousVersion: string; configuration: string; version: string; ordinary?: PreviewOrdinaryDiffV1; sourceIdentity?: { uid: string; resourceVersion: string } } & (
	{ stage: "install"; initialWindow: InitialWindow } |
	{ stage: "ordinary"; ordinary: PreviewOrdinaryDiffV1; sourceIdentity: { uid: string; resourceVersion: string }; initialWindow?: never } |
	{ stage: Exclude<typeof p3Stages[number], "install">; initialWindow?: never; ordinary?: PreviewOrdinaryDiffV1; sourceIdentity?: { uid: string; resourceVersion: string } }
);

// Only readInputs can associate a verified Apply window with the protected
// publication. A copied window, an archive or a material binding alone cannot.
type RegistryRead = (link: unknown, writer: { runId: string; attempt: string }, registration: unknown, name: string) =>
	Promise<ReturnType<typeof initialRegistryOrigin>>;
const registryReads = new WeakMap<object, RegistryRead>();

export function takeInitialRegistryRead(window: object) {
	const read = registryReads.get(window);
	registryReads.delete(window);
	check(read);
	return read;
}

export function readInputs(work: string, config: string, expectedCommit: string, env: NodeJS.ProcessEnv, expectedSlot: PreviewSlot = "p1",
	onSequence?: (binding: P3Input) => void) {
	const id = runIdentity(env);
	const { inputs } = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH!, "utf8"));
	check(inputs && typeof inputs === "object");
	const slot = previewSlot(inputs.slot);
	const checkpoint = previewPiCheckpointSelection(inputs, id.attempt);
	const sourceCleanup = previewSourceCleanupTarget(inputs, id.run);
	const recovery = previewRecoveryBinding(inputs, dispatchSha(env));
	check(slot === expectedSlot);
	const paths = slotPaths(slot);
	const sequence = p3SequenceRequest(inputs, id.attempt);
	const scope = sequence ? initialScope(dispatchSha(env)!, "apply") : undefined;
	if (scope) check(scope.configurationVersion === env.PREVIEW_CONFIGURATION_VERSION);
	const fullTarget = readSecret(config,slot + "-deploy-input",env);
	const data = parseSecret(fullTarget,slot + "-deploy-input").data;
	const attached = Object.hasOwn(data ?? {},firstNetworkKey);
	let renewal: { entry:FirstNetworkRecord;input:FirstNetworkInput } | undefined;
	if (attached) {
		check(scope?.measurement && slot === "p3");
		firstNetworkSnapshot(fullTarget,"p3-deploy-input");
	}
	// Sequence reclaim belongs to the protected p3 input source. The deploy
	// input Secret only carries the consumer binding and must never be treated
	// as the source object or its annotations.
	const bindingBytes = decode(data?.["binding.json"]);
	const bind = JSON.parse(bindingBytes.toString("utf8"));
	if (scope?.measurement) {
		check(slot === "p3" && bind.p3Stage === "install" && bindingBytes.equals(Buffer.from(JSON.stringify(bind))));
		check(attached && Object.hasOwn(bind,"networkEvidenceId") && Object.hasOwn(bind,"networkEvidence"));
		bindFirstReceipt(scope, env, () => bind.firstReceipt, () =>
			({networkEvidenceId:bind.networkEvidenceId,networkEvidence:bind.networkEvidence}));
	} else check(!["firstReceipt","networkEvidence","networkEvidenceId"].some(key=>Object.hasOwn(bind,key)));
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
	if (sequence) {
		if (scope) check(bind.reviewId === scope.reviewId && bind.p3Stage === "install" && bind.previousRun === 51381248649 && bind.previousAttempt === 1 &&
			bind.previousVersion !== bind.configurationVersion);
		else check(Date.now() < p3Deadline);
		check((p3Stages.some(stage => stage === bind.p3Stage) || bind.p3Stage === "ordinary") &&
			Number.isSafeInteger(bind.previousRun) && bind.previousRun > 0 && bind.previousRun < Number(id.run) &&
			Number.isSafeInteger(bind.previousAttempt) && bind.previousAttempt > 0 &&
			identityPattern.test(bind.previousVersion) && bind.configurationVersion === env.PREVIEW_CONFIGURATION_VERSION &&
			bind.sourceIdentity && typeof bind.sourceIdentity.uid === "string" && bind.sourceIdentity.uid.length > 0 &&
			typeof bind.sourceIdentity.resourceVersion === "string" && /^[1-9]\d{0,30}$/u.test(bind.sourceIdentity.resourceVersion));
		const archived = readConfigurationArchive(decode(files[previewConfigurationArchivePath]));
		const hasOrdinary = Object.hasOwn(archived.package.files, previewOrdinaryDiffPath);
		if (bind.p3Stage !== "install") {
			if (bind.previousAttempt !== 1) throw new Error(p3SequenceError);
			check(typeof bind.previousVersion === "string" && bind.previousVersion !== bind.configurationVersion &&
				(hasOrdinary ? Boolean(bind.ordinaryDiffDigest) :
					bind.ordinaryDiffDigest === undefined && bind.ordinarySource === undefined && bind.ordinaryReclaim === undefined));
			checkPostInstallProjection(files, archived, bind.p3Stage);
		}
		check(bind.p3Stage !== "ordinary" || hasOrdinary);
		check(!hasOrdinary || (typeof bind.ordinaryDiffDigest === "string" && bind.ordinarySource &&
			typeof bind.ordinarySource.uid === "string" && typeof bind.ordinarySource.resourceVersion === "string"));
		check(archived.binding.version === bind.configurationVersion && archived.binding.packageSha256 === bind.configurationSha256 &&
			archived.binding.sourceSha === bind.commit && isDeepStrictEqual(archived.binding,
				JSON.parse(decode(files[previewConfigurationVersionPath]).toString("utf8"))));
		const previous = { previousRun: bind.previousRun, previousAttempt: bind.previousAttempt, previousVersion: bind.previousVersion,
			configuration: archived.binding.packageSha256, version: archived.binding.version };
		if (bind.p3Stage === "install") {
			if (attached) renewal = {
				entry: currentNetworkRecord(scope!),
				input: {encoded:data[firstNetworkKey],source:bind.sourceIdentity,configuration:archived.binding},
			};
			const { window, evidence, original } = initialPackageWindow(archived.package,p3Application,dispatchSha(env)!,scope,renewal?.input);
			if (renewal) matchFirstNetwork(scope!,renewal.input,renewal.entry,evidence);
			if (scope) check(Object.entries(files).every(([path, content]) => path === previewConfigurationVersionPath ||
				path === previewConfigurationArchivePath || archived.package.files[path] === content));
			check(files[initialEvidenceFile] === archived.package.files[initialEvidenceFile]);
			if (scope?.creation) check(bind.initialRegistrySha256 !== undefined);
			if (scope && bind.initialRegistrySha256 !== undefined) {
				check(typeof bind.initialRegistrySha256 === "string" && /^[a-f0-9]{64}$/u.test(bind.initialRegistrySha256));
				registryReads.set(window, async (link, writer, registration, name) => {
					window.check();
					check(writer.runId === id.run && writer.attempt === id.attempt && link && typeof link === "object" &&
						"encoded" in link && typeof link.encoded === "string");
					check(isDeepStrictEqual(link, { source: original ?? bind.sourceIdentity, encoded: link.encoded }) &&
						initialRegistryPublication(bind.sourceIdentity, archived.binding.packageSha256, link.encoded, id.run, id.attempt) === bind.initialRegistrySha256);
					const origin = initialRegistryOrigin(archived.package, bind.sourceIdentity.uid, link.encoded, scope);
					check(origin.previousVersion === bind.previousVersion);
					// Check the sealed declaration, not just the projected files and a
					// supplier's matching registration. This uses no additional GET.
					const { matchesP3MaterialBinding } = await import("./preview-deploy-materials.ts");
					check(initialProbeSource(archived.package).pull.probePullSecret === name &&
						await matchesP3MaterialBinding(archived.package, registration));
					window.check();
					return origin;
				});
			}
			onSequence?.({ ...previous, stage: "install", initialWindow: window });
		} else if (bind.ordinaryDiffDigest) {
			const ordinary = parsePreviewOrdinaryDiff(JSON.parse(decode(archived.package.files[previewOrdinaryDiffPath]!).toString("utf8")));
			check(ordinary.previousApply.attempt === 1 && (bind.p3Stage === "ordinary"
				? ordinary.previousApply.run === bind.previousRun : ordinary.previousApply.run < bind.previousRun) &&
				bind.ordinaryDiffDigest === ordinary.diffDigest && bind.ordinarySource?.uid === ordinary.previousApply.source.uid &&
				typeof bind.ordinarySource.resourceVersion === "string" && bind.ordinarySource.resourceVersion === ordinary.previousApply.source.resourceVersion &&
				bind.sourceIdentity.uid === ordinary.previousApply.source.uid && bind.sourceIdentity.resourceVersion !== ordinary.previousApply.source.resourceVersion);
			if (bind.p3Stage !== "ordinary") {
				const reclaim = readOrdinaryReclaim(bind.ordinaryReclaim, bind.p3Stage, ordinary, bind.sourceIdentity);
				verifyPreviewOrdinaryDiffReclaim({ descriptor: ordinary, readback: {
					...reclaim, uid: bind.sourceIdentity.uid, resourceVersion: bind.sourceIdentity.resourceVersion,
				}, mode: reclaim.mode, expectedSource: bind.sourceIdentity });
			} else check(bind.ordinaryReclaim === undefined);
			onSequence?.({ ...previous, stage: bind.p3Stage, ordinary, sourceIdentity: bind.sourceIdentity });
		} else {
			// Direct install-to-codex remains the pre-existing path. Ordinary
			// itself was rejected above when its descriptor was absent.
			check(bind.p3Stage !== "ordinary");
			onSequence?.({ ...previous, stage: bind.p3Stage });
		}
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
	if (scope?.measurement) holdFirstReceipt(root, env, scope, bind.firstReceipt,renewal);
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
		} else console.error(!checking && error instanceof Error && [p3ScopeError, publicationUnknown, "PREVIEW_DESTROY_CONFIRMATION_REQUIRED", "PREVIEW_SLOT_REGISTRY_NOT_CONFIGURED", "PREVIEW_SLOT_CONFIGURATION_NOT_READY", "PREVIEW_BROWSER_SITE_INVALID", "PREVIEW_PRIVATE_MAIN_MOVED"].includes(error.message)
			? error.message : failure);
		process.exitCode = 1;
	}
}
