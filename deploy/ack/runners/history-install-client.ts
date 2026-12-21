import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, mkdtempSync, openSync, readSync, realpathSync, rmSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve as resolvePath } from "node:path";
import { setImmediate, setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { parseDocument } from "yaml";
import { installationHelm, type ArcHelm, type ArcInstallationSelection, type ProductionHelm, type ProductionSelection } from "./installation-helm.ts";
import type { installProductionHelmHistory } from "./install-storage.ts";
import { roleName as cacheGrant, runnerNamespace as cacheNamespace } from "./production-cache-access.ts";
import { name as secretGrant } from "./production-release-secret-policy.ts";
import { installPreviewInputs } from "./provision-preview-inputs.ts";
import { readRunnerStatus } from "./runner-status.ts";

type HistoryIO = Parameters<typeof installProductionHelmHistory>[0];
type MetadataRequest = Parameters<HistoryIO["request"]>[0];
type StorageIO = Pick<HistoryIO, "kubectl" | "request">;
type MetadataScope = "history" | "logs" | "arc";
type PreviewInput = Parameters<typeof installPreviewInputs>;
type Workloads = { action: "production-workloads" };
type InstallSelection = ProductionSelection | ArcInstallationSelection | Workloads;
type InstallCommands = Pick<StorageIO, "kubectl">;
type Installation = {
	(selection: Workloads, requireInputUnchanged: () => void): InstallCommands;
	(selection: ProductionSelection, requireInputUnchanged: () => void): InstallCommands & { helm: ProductionHelm };
	(selection: ArcInstallationSelection, requireInputUnchanged: () => void): InstallCommands & { helm: ArcHelm; request: StorageIO["request"] };
};
type BoundClient = HistoryIO & {
	/** The entry point checks the target UID and installer identity on this client first. */
	readStatus(kubeSystemUid: string): ReturnType<typeof readRunnerStatus>;
	installPreviewInputs(target: PreviewInput[0], action: PreviewInput[1]): ReturnType<typeof installPreviewInputs>;
	logStorage: StorageIO;
	arcMetadata: Pick<StorageIO, "request">;
	installation: Installation;
	close(): Promise<void>;
};

const timeout = 30_000;
const bufferLimit = 4 * 1024 * 1024;
const mib = 1024 * 1024;
const targetError = "RUNNER_INSTALL_KUBECONFIG_INVALID";
const proxyError = "RUNNER_INSTALL_METADATA_TRANSPORT_FAILED";
const historyNamespace = "agent-infra-helm-history";
const logNamespace = "agent-infra-deploy-logs";
const runnerNamespace = "agent-infra-runners";
const invalidCommand = "RUNNER_INSTALL_KUBECTL_COMMAND_INVALID";
const failedCommand = "RUNNER_INSTALL_KUBECTL_COMMAND_FAILED";
const requestTimeoutError = "RUNNER_INSTALL_REQUEST_TIMEOUT_INVALID";
const sourceChangedError = "RUNNER_INSTALL_SOURCE_CHANGED";
const interruptedError = "RUNNER_INSTALL_INTERRUPTED";
const arcRollbackBudget = 5 * 60_000;
const productionNamespace = "agent-infra";
const rbac = "rbac.authorization.k8s.io/v1";
const grants = {
	"production-caches": [cacheGrant, "ClusterRoleBinding", "cache"],
	"production-workloads": ["production-deployer-release-workloads", "RoleBinding", "workload"],
	"production-secrets": [secretGrant, "RoleBinding", "release-secret"],
} as const;
const cacheProbe = {
	apiVersion: "eci.alibabacloud.com/v1",
	kind: "ImageCache",
	metadata: { generateName: "production-cache-probe-", labels: { "agent-infra.agora.io/cache-access-probe": "true" } },
	spec: {
		images: ["registry.invalid/probe@sha256:" + "0".repeat(64)],
		imagePullSecrets: ["agent-infra:probe"],
		imageCacheSize: 20,
	},
};
const dryRun = ["create", "--dry-run=server", "-f", "-", "-o", "name"];
const grantCreate = ["create", "-f", "-", "-o", "json"];
const same = isDeepStrictEqual;
const json = (value: string | undefined) => {
	try { return value === undefined ? undefined : JSON.parse(value); } catch { return undefined; }
};
const atom = (value: unknown): value is string => typeof value === "string" && !!value && !/[\s\u0000-\u001f\u007f]/u.test(value);

function grantContract(action: InstallSelection["action"]) {
	if (action === "apply" || action === "ci-runners") return undefined;
	const [name, kind, purpose] = grants[action];
	const namespace = kind === "RoleBinding" ? productionNamespace : undefined;
	const scope = namespace ? ["-n", namespace] : [];
	const collection = namespace ? "namespaces/" + namespace + "/rolebindings/" : "clusterrolebindings/";
	return {
		read: (args: string[]) => [kind, kind.toLowerCase()].some(resource =>
			same(args, [...scope, "get", resource, name, "--ignore-not-found", "-o", "json"])),
		remove: ["delete", "--raw", "/apis/" + rbac + "/" + collection + name, "-f", "-"],
		identity(value: ReturnType<typeof json>) {
			if (value?.apiVersion !== rbac || value.kind !== kind || value.metadata?.name !== name ||
				value.metadata.namespace !== namespace || value.metadata.deletionTimestamp) return undefined;
			const attempt = value.metadata.annotations?.[`agent-infra.agora.io/${purpose}-grant-attempt`];
			if (atom(attempt)) return { attempt, uid: value.metadata.uid, resourceVersion: value.metadata.resourceVersion };
		},
	};
}

function installationRead(selection: InstallSelection, args: string[]) {
	const { action } = selection;
	const scoped = args[0] === "-n";
	const namespace = scoped ? args[1] : undefined;
	const [, resource, name, ...flags] = scoped ? args.slice(2) : args;
	const kind = resource?.toLowerCase();
	if (kind === "namespace" && !namespace) {
		if (action === "production-caches" && name === historyNamespace) {
			return selection.historyNamespace === name && same(args, ["get", "namespace", historyNamespace, "-o",
				'go-template={{index .metadata.labels "agent-infra.agora.io/role"}}']);
		}
		const names = action === "apply" ? ["kube-system", logNamespace] : action === "ci-runners" ? ["kube-system"]
			: action === "production-secrets" ? ["kube-system", productionNamespace, historyNamespace]
			: action === "production-caches" ? ["kube-system", productionNamespace] : [productionNamespace];
		return names.includes(name ?? "");
	}
	if (action === "apply" || action === "ci-runners")
		return same(args, ["get", "endpointslices", "-n", "default", "-l", "kubernetes.io/service-name=kubernetes", "-o", "json"]);
	if (kind === "secret") {
		return action === "production-secrets" && namespace === productionNamespace &&
			/^[a-z0-9][a-z0-9.-]*$/u.test(name ?? "") && same(flags, ["--ignore-not-found", "-o",
				'go-template={{.metadata.name}}|{{.type}}|{{if .immutable}}true{{else}}false{{end}}|{{index .metadata.labels "app.kubernetes.io/managed-by"}}|{{index .metadata.annotations "meta.helm.sh/release-name"}}|{{index .metadata.annotations "meta.helm.sh/release-namespace"}}']);
	}
	if (name !== grants[action][0]) return false;
	if (action === "production-caches") return kind === "configmap" ?
		same(args, ["-n", cacheNamespace, "get", "ConfigMap", cacheGrant, "--ignore-not-found", "-o", "json"]) :
		namespace === undefined && ["clusterrole", "clusterrolebinding", "validatingadmissionpolicy", "validatingadmissionpolicybinding"].includes(kind ?? "");
	if (kind === "role" || kind === "rolebinding") return namespace === productionNamespace;
	return action === "production-secrets" && namespace === undefined &&
		["validatingadmissionpolicy", "validatingadmissionpolicybinding"].includes(kind ?? "");
}

function cacheObject(value: ReturnType<typeof json>) {
	const apis = new Map([
		["ConfigMap", "v1"],
		["ValidatingAdmissionPolicy", "admissionregistration.k8s.io/v1"],
		["ValidatingAdmissionPolicyBinding", "admissionregistration.k8s.io/v1"],
		["ClusterRole", rbac],
	]);
	return apis.has(value?.kind) && value.apiVersion === apis.get(value.kind) && value.metadata?.name === cacheGrant &&
		value.metadata.namespace === (value.kind === "ConfigMap" ? cacheNamespace : undefined) &&
		value.metadata.generateName === undefined;
}

function installationCreate(action: InstallSelection["action"], args: string[], input: string | undefined, isCacheProbe: boolean) {
	const value = json(input);
	const metadata = value?.metadata;
	const attempt = grantContract(action)?.identity(value)?.attempt;
	if (attempt && metadata.generateName === undefined && same(args, grantCreate)) return true;
	if (action === "production-caches") return isCacheProbe || same(args, grantCreate) && cacheObject(value);
	if (action === "production-secrets") return same(args, ["-n", productionNamespace, "create", "secret", "generic",
		"agent-infra-release-secret-admission-probe", "--from-literal=probe=fixture", "--dry-run=server", "-o", "name"]);
	if (action === "production-workloads") {
		const name = /^production-rbac-probe-[0-9]+$/u;
		if (same(args, ["-n", productionNamespace, "create", "service", "clusterip", args[5]!, "--tcp=443:8443",
			"--dry-run=client", "-o", "json"])) return name.test(args[5]!);
		const api = new Map([["Pod", "v1"], ["Job", "batch/v1"], ["Deployment", "apps/v1"],
			["StatefulSet", "apps/v1"], ["Service", "v1"]]);
		return same(args, dryRun) && api.has(value?.kind) && value.apiVersion === api.get(value.kind) &&
			metadata?.namespace === productionNamespace && typeof metadata.name === "string" &&
			name.test(metadata.name) && metadata.generateName === undefined;
	}
	if (action === "apply") {
		if (same(args, ["create", "-f", "-"])) return same(value, {
			apiVersion: "v1", kind: "Namespace",
			metadata: { name: logNamespace, labels: { "agent-infra.agora.io/log-owner": "production-deployer" } },
		});
		if (same(args, ["-n", logNamespace, "create", "secret", "generic", "deploy-log-admission-probe",
			"--dry-run=server", "--from-literal=probe=synthetic", "-o", "name"])) return true;
	}
	if (input === undefined || !same(args, ["create", "--dry-run=client", "-f", "-", "-o", "json"])) return false;
	try {
		const document = parseDocument(input);
		if (document.errors.length !== 0) return false;
		const object = document.toJS();
		const meta = object?.metadata;
		return meta?.generateName === undefined && (
			object?.apiVersion === "actions.github.com/v1alpha1" && object.kind === "AutoscalingRunnerSet" &&
				meta?.name === "ack-eci" && meta.namespace === runnerNamespace ||
			object?.apiVersion === "eci.alibabacloud.com/v1" && object.kind === "ImageCache" &&
				meta?.namespace === undefined && typeof meta?.name === "string" && /^agent-infra-ci-runner-[a-f0-9]{8}$/u.test(meta.name)
		);
	} catch {
		return false;
	}
}

function kubectlCommand(selection: InstallSelection, argv: string[], input?: string) {
	const { action } = selection;
	const explicit = argv[0]?.startsWith("--request-timeout=");
	const args = explicit ? argv.slice(1) : [...argv];
	const duration = explicit ? argv[0] : "--request-timeout=30s";
	const isCacheProbe = action === "production-caches" && same(args, dryRun) && same(json(input), cacheProbe);
	assert(!args.some(arg => arg.startsWith("--request-timeout")) &&
		(duration === "--request-timeout=30s" && !isCacheProbe || duration === "--request-timeout=10s" && isCacheProbe),
	requestTimeoutError);
	assert(action !== "production-caches" || !args.some(arg => arg.startsWith("--dry-run")) || isCacheProbe, invalidCommand);
	const operation = args[0] === "-n" ? args[2] : args[0];
	const flags = /^(?:-n|-o|-l|-f|--ignore-not-found|--server-side|--field-manager=[a-z-]+|--dry-run=(?:client|server)|--from-literal=probe=(?:fixture|synthetic)|--tcp=443:8443|--overwrite|--raw)$/u;
	assert(args.every((arg, index) => (!arg.startsWith("-") || flags.test(arg) || arg === "-" && args[index - 1] === "-f") &&
		(arg !== "-f" || args[index + 1] === "-") && !arg.includes("\0")), invalidCommand);
	const actionManagers = {
		"production-caches": "",
		"production-workloads": "agent-infra-production-workloads",
		"production-secrets": "production-release-secrets",
		apply: "agent-infra-runners",
		"ci-runners": "agent-infra-runners",
	};
	const logCleanup = action === "apply" &&
		same(args, ["-n", logNamespace, "delete", "rolebinding", "production-deployer-logs", "--ignore-not-found"]);
	const grant = grantContract(action);
	const removal = grant && same(args, grant.remove) ? json(input) : undefined;
	const deletesGrant = removal?.apiVersion === "v1" && removal.kind === "DeleteOptions" &&
		atom(removal.preconditions?.uid) && atom(removal.preconditions?.resourceVersion) &&
		same(Object.keys(removal).sort(), ["apiVersion", "kind", "preconditions"]) &&
		same(Object.keys(removal.preconditions).sort(), ["resourceVersion", "uid"]);
	const takesStdin = args.includes("-f");
	assert(typeof input === (takesStdin ? "string" : "undefined") &&
		(!args.includes("--raw") || deletesGrant) && (
			operation === "get" && !takesStdin && installationRead(selection, args) ||
			operation === "version" && same(args, ["version", "-o", "json"]) ||
			operation === "apply" && actionManagers[action] !== "" &&
				same(args, ["apply", "--server-side", "--field-manager=" + actionManagers[action], "-f", "-"]) ||
			operation === "create" && installationCreate(action, args, input, isCacheProbe) ||
			operation === "replace" && action === "production-caches" &&
				same(args, ["replace", "-f", "-", "-o", "json"]) && cacheObject(json(input)) ||
			operation === "delete" && (deletesGrant || logCleanup) ||
			operation === "label" && action === "apply" && args[1] === "namespace" && args[2] === logNamespace
		), invalidCommand);
	return { args, duration, grant, removal: deletesGrant ? removal.preconditions as { uid: string; resourceVersion: string } : undefined,
		readsGrant: !takesStdin && grant?.read(args),
		attempt: grant && same(args, grantCreate) ? grant.identity(json(input))?.attempt : undefined };
}

function probeDiagnostic(args: string[], stdout: string, stderr: string) {
	if (!args.includes("--dry-run=server")) return "";
	const diagnostics = (stderr || stdout).trimEnd().split(/\r?\n/u).filter(line => line && !line.startsWith("Warning: "));
	if (diagnostics.length !== 1) return "";
	const [line] = diagnostics;
	if (/^The imagecaches "production-cache-probe-(?:[a-z0-9]{5})?" is invalid: : ValidatingAdmissionPolicy 'agent-infra-production-release-caches' with binding 'agent-infra-production-release-caches' denied request: PRODUCTION_CACHE_(?:NAME_[a-f0-9]{64}|INPUTS_UNAVAILABLE)$/u.test(line!) ||
		/^The (?:pods|jobs|deployments|statefulsets|services) "production-rbac-probe-[0-9]+" is invalid: : ValidatingAdmissionPolicy 'agent-infra-production-(?:release-(?:pods|jobs|deployments|statefulsets)|publication-service)' with binding 'agent-infra-production-(?:release-(?:pods|jobs|deployments|statefulsets)|publication-service)' denied request: PRODUCTION_(?:RELEASE_WORKLOAD|PUBLICATION_SERVICE)_NAME$/u.test(line!) ||
		/^error: failed to create secret secrets "agent-infra-release-secret-admission-probe" is forbidden: ValidatingAdmissionPolicy 'agent-infra-production-release-secrets' with binding 'agent-infra-production-release-secrets' denied request: PRODUCTION_RELEASE_SECRET_NAME(?:_[a-f0-9]{64})?$/u.test(line!)) return line!;
	if (line!.includes("agent-infra-deploy-log-secrets") && line!.includes("This namespace accepts only deploy executor run logs."))
		return "agent-infra-deploy-log-secrets This namespace accepts only deploy executor run logs.";
	return "";
}
const tableMedia = "application/json;as=Table;g=meta.k8s.io;v=v1";
const metadataMedia = "application/json;as=PartialObjectMetadata;g=meta.k8s.io;v=v1";
const secretMetadata = (namespace: string, record: string, manager: string, media: string) => {
	const path = `/api/v1/namespaces/${namespace}/secrets`;
	return { namespace, manager, media, list: `${path}?includeObject=None`,
		paths: `^${path}(/${record})?$`,
		patch: new RegExp(`^${path}/(${record})\\?dryRun=All&fieldManager=${manager}$`, "u"),
	};
};
const storage = {
	history: secretMetadata(historyNamespace, "sh\\.helm\\.release\\.v1\\.agent-infra\\.v[1-9][0-9]*",
		"history-install-probe", "application/merge-patch+json"),
	logs: secretMetadata(logNamespace, "deploy-log-[0-9]+-[0-9]+-(plan|apply)",
		"deploy-log-install-probe", "application/apply-patch+yaml"),
};
const arcPaths = [
	`/api/v1/namespaces/${runnerNamespace}/secrets/arc-github-app`,
	`/apis/networking.k8s.io/v1/namespaces/${runnerNamespace}/networkpolicies/ci-runner-egress`,
];
const arcPattern = `^(${arcPaths.join("|").replaceAll(".", "\\.")})$`;
const record = (value: unknown): Record<string, unknown> =>
	value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};

export function protectedSource(original: string, error: string) {
	const read = () => {
		try {
			const path = realpathSync(original);
			const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
			try {
				const before = fstatSync(fd);
				assert(before.isFile() && before.size <= 1024 * 1024 && !(before.mode & 0o022));
				const bytes = Buffer.alloc(before.size + 1);
				let size = 0;
				while (size < bytes.length) {
					const count = readSync(fd, bytes, size, bytes.length - size, size);
					if (count === 0) break;
					size += count;
				}
				const after = fstatSync(fd);
				const named = lstatSync(path);
				assert(size === before.size && after.size === before.size &&
					after.ctimeMs === before.ctimeMs && after.mtimeMs === before.mtimeMs &&
					named.ino === before.ino && named.dev === before.dev && realpathSync(original) === path);
				const contents = bytes.subarray(0, size);
				const digest = createHash("sha256").update(contents).digest("hex");
				return { path, identity: JSON.stringify([path, before.ino, before.dev, before.ctimeMs, digest]), bytes: contents };
			} finally {
				closeSync(fd);
			}
		} catch {
			throw new Error(error);
		}
	};
	const { path, identity, bytes } = read();
	return {
		path,
		text: bytes.toString("utf8"),
		requireUnchanged() {
			assert(read().identity === identity, "RUNNER_INSTALL_SOURCE_CHANGED");
		},
	};
}

function observerSource(path: string) {
	const error = "PREVIEW_INPUT_PROVISION_FAILED";
	const check = () => {
		try {
			assert(isAbsolute(path));
			const stat = lstatSync(path, { throwIfNoEntry: false });
			assert(stat?.isFile() && (stat.mode & 0o7777) === 0o600 && stat.size <= 64 * 1024);
		} catch {
			throw new Error(error);
		}
	};
	check();
	const source = protectedSource(path, error);
	return () => {
		check();
		source.requireUnchanged();
	};
}

function selectedContext(output: string) {
	try {
		const config = JSON.parse(output);
		const context = config["current-context"];
		assert(config.apiVersion === "v1" && config.kind === "Config" && typeof context === "string" &&
			context.trim() === context && context && config.contexts?.length === 1 && config.clusters?.length === 1 &&
			config.users?.length === 1 && config.contexts[0].name === context);
		const { cluster, user } = config.contexts[0].context;
		assert(typeof user === "string" && user && config.users[0].name === user &&
			typeof cluster === "string" && cluster && config.clusters[0].name === cluster);
		const selected = config.clusters[0].cluster;
		assert(typeof selected.server === "string" && !/\s/u.test(selected.server));
		const server = new URL(selected.server);
		assert(server.protocol === "https:" && !server.username && !server.password && !server.search && !server.hash &&
			(!selected["insecure-skip-tls-verify"]) && !selected["proxy-url"]);
		const credential = config.users[0].user;
		const paths: unknown[] = [selected["certificate-authority"], credential["client-certificate"],
			credential["client-key"], credential.tokenFile];
		return { context, server: selected.server as string, paths };
	} catch {
		throw new Error(targetError);
	}
}

function metadataHeaders(scope: MetadataScope, input: MetadataRequest) {
	if (scope === "arc") {
		assert(input.method === "GET" && arcPaths.includes(input.path) && input.body === undefined &&
			isDeepStrictEqual(input.headers, { Accept: metadataMedia }), proxyError);
		return input.headers;
	}
	const { list, namespace, manager, patch, media } = storage[scope];
	if (input.method === "GET" && input.path === list && input.body === undefined &&
		isDeepStrictEqual(input.headers, { Accept: tableMedia })) return input.headers;
	const name = patch.exec(input.path)?.[1];
	assert(input.method === "PATCH" && name && typeof input.body === "string" &&
		isDeepStrictEqual(input.headers, { Accept: metadataMedia, "Content-Type": media }), proxyError);
	try {
		assert(isDeepStrictEqual(JSON.parse(input.body), {
			...(scope === "logs" ? { apiVersion: "v1", kind: "Secret" } : {}),
			metadata: { name, namespace, annotations: { [`agent-infra.agora.io/${manager}`]: "validated" } },
		}), proxyError);
	} catch { throw new Error(proxyError); }
	return { ...input.headers, "Content-Length": String(Buffer.byteLength(input.body)) };
}

function installationMetadata(scope: "logs" | "arc", input: MetadataRequest, body: unknown) {
	const { apiVersion, kind, metadata, columnDefinitions, rows, ...extra } = record(body);
	assert(apiVersion === "meta.k8s.io/v1" && Object.keys(extra).length === 0, proxyError);
	if (scope === "logs" && input.method === "GET") {
		assert(kind === "Table" && Array.isArray(columnDefinitions) && Array.isArray(rows), proxyError);
		const { continue: next, remainingItemCount } = record(metadata);
		assert((next == null || typeof next === "string") &&
			(remainingItemCount == null || typeof remainingItemCount === "number"), proxyError);
		return { apiVersion, kind, metadata: { continue: next, remainingItemCount },
			columnDefinitions: columnDefinitions.map(column => {
				const { name } = record(column);
				assert(typeof name === "string", proxyError);
				return { name };
			}),
			rows: rows.map(row => {
				const { cells, object } = record(row);
				assert(object == null && Array.isArray(cells) &&
					cells.every(cell => typeof cell === "number" || typeof cell === "string"), proxyError);
				return { cells };
			}),
		};
	}
	assert(kind === "PartialObjectMetadata" && columnDefinitions === undefined && rows === undefined, proxyError);
	const { name, namespace, deletionTimestamp } = record(metadata);
	assert(name === input.path.split("?", 1)[0]?.split("/").at(-1) &&
		namespace === (scope === "arc" ? runnerNamespace : logNamespace), proxyError);
	// Neither installation needs annotations or labels, which may contain previous object contents.
	if (scope === "arc") assert(!deletionTimestamp, proxyError);
	return { apiVersion, kind, metadata: { name, namespace } };
}

function sendMetadata(socketPath: string, input: MetadataRequest, headers: Record<string, string>, signal: AbortSignal) {
	return new Promise<{ status: number; body: unknown }>((resolve, reject) => {
		const fail = () => reject(new Error(proxyError));
		const call = request({
			socketPath, path: input.path, method: input.method, agent: false,
			headers: { ...headers, Host: "localhost" },
			signal: AbortSignal.any([signal, AbortSignal.timeout(timeout)]),
		}, response => {
			response.on("error", fail);
			if (response.statusCode !== 200 || typeof response.headers["content-type"] !== "string" ||
				response.headers["content-type"].split(";")[0] !== "application/json") {
				response.destroy();
				fail();
				return;
			}
			let size = 0;
			const chunks: Buffer[] = [];
			response.on("data", (chunk: Buffer) => {
				size += chunk.length;
				if (size > bufferLimit) {
					response.destroy();
					fail();
				} else chunks.push(chunk);
			});
			response.on("end", () => {
				try { resolve({ status: 200, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown }); }
				catch { fail(); }
			});
		});
		call.on("error", fail);
		call.end(input.body);
	});
}

export async function historyInstallClient(
	kubeconfig: string,
	environment: NodeJS.ProcessEnv,
	signal: AbortSignal,
	requireUnchanged: () => void,
): Promise<BoundClient> {
	const env = Object.fromEntries(Object.entries(environment).filter(([key]) =>
		!/^(?:HELM_|KUBE_|KUBECTL_|KUBERNETES_|KUBECONFIG$|(?:HTTP|HTTPS|ALL|NO)_PROXY$|SSL_CERT_(?:FILE|DIR)$)/iu.test(key)));
	env.KUBECTL_KUBERC = "false";
	const prefix = ["--kubeconfig", kubeconfig];
	const kubePrefix = [...prefix, "--request-timeout=30s"];
	const referencedSources: Array<() => void> = [];
	const proveSource = () => {
		signal.throwIfAborted();
		requireUnchanged();
		for (const verify of referencedSources) verify();
	};
	type Limits = { timeout: number; maxBuffer: number };
	const run = async (tool: "kubectl" | "helm", args: string[], input?: string, verify = proveSource,
		limits?: Limits, observeSuccess?: (stdout: string) => void) => {
		await setImmediate(undefined, { signal });
		verify();
		const reply = await new Promise<{ known: boolean; status: number; stdout: string; stderr: string }>(resolve => {
			let callbackResult: { known: boolean; status: number; stdout: string; stderr: string } | undefined;
			let exited = false;
			const child = execFile(tool, args, {
				env: tool === "helm" ? { ...env, HELM_DRIVER: "secret" } : env,
				encoding: "utf8", ...(limits ?? { timeout, maxBuffer: bufferLimit }),
				signal: limits ? undefined : signal, killSignal: "SIGKILL",
			}, (error, stdout, stderr) => {
				const known = !error || typeof error.code === "number";
				callbackResult = known
					? { known, status: Number(error?.code ?? 0), stdout, stderr }
					: { known, status: 1, stdout: "", stderr: "" };
				// Installation callers recheck only after the child has actually closed its stdio.
				if (!limits || exited) resolve(callbackResult);
			});
			if (limits) {
				let forceExit: ReturnType<typeof setTimeout> | undefined;
				const cancel = () => {
					// Only an ARC upgrade can still be rolling back after termination is requested.
					if (tool !== "helm" || args[helmTarget.length] !== "upgrade") {
						child.kill("SIGKILL");
						return;
					}
					child.kill("SIGTERM");
					forceExit = setTimeout(() => child.kill("SIGKILL"), arcRollbackBudget);
					forceExit.unref();
				};
				signal.addEventListener("abort", cancel, { once: true });
				child.once("close", () => {
					exited = true;
					signal.removeEventListener("abort", cancel);
					clearTimeout(forceExit);
					if (callbackResult) resolve(callbackResult);
				});
				if (signal.aborted) cancel();
			}
			child.stdin?.on("error", () => { /* The exit callback determines the command result. */ });
			child.stdin?.end(input);
		});
		// Record a completed create even if the post-command source check fails.
		if (reply.known && reply.status === 0) observeSuccess?.(reply.stdout);
		verify();
		const { known, ...result } = reply;
		if (limits && !known) throw new Error(failedCommand);
		return result;
	};
	const view = await run("kubectl", [...kubePrefix, "config", "view", "--minify", "-o", "json"]);
	assert(view.status === 0, targetError);
	const { context, server, paths } = selectedContext(view.stdout);
	for (const path of paths) {
		if (path === undefined || path === "") continue;
		assert(typeof path === "string", targetError);
		const source = protectedSource(resolvePath(dirname(kubeconfig), path), targetError);
		referencedSources.push(source.requireUnchanged);
	}
	const target = ["--context", context, "--server", server];
	const bound = [...kubePrefix, ...target];
	const helmTarget = [...prefix, "--kube-context", context, "--kube-apiserver", server];

	async function withBoundSources<T>(
		execute: (verify: () => void) => Promise<T>,
		requireInputUnchanged?: () => void,
	) {
		let sourceChanged = false;
		const verify = () => {
			assert(!signal.aborted, "RUNNER_INSTALL_INTERRUPTED");
			assert(!sourceChanged, "RUNNER_INSTALL_SOURCE_CHANGED");
			try {
				proveSource();
				requireInputUnchanged?.();
			} catch {
				assert(!signal.aborted, "RUNNER_INSTALL_INTERRUPTED");
				sourceChanged = true;
				throw new Error("RUNNER_INSTALL_SOURCE_CHANGED");
			}
		};
		verify();
		try {
			return await execute(verify);
		} finally {
			// Status reports inconclusive Secret reads as unknown. A lost source or cancellation is fatal.
			await setImmediate();
			verify();
		}
	}

	const command = (verify: () => void, allowShort: boolean) => ([requestTimeout, ...args]: string[], input?: string) => {
		assert(requestTimeout === "--request-timeout=30s" || (allowShort && requestTimeout === "--request-timeout=20s"),
			"RUNNER_INSTALL_REQUEST_TIMEOUT_INVALID");
		return run("kubectl", [...prefix, requestTimeout, ...target, ...args], input, verify);
	};
	type Proxy = { socket: string; ready: Promise<void>; close(): Promise<void> };
	const proxies = new Map<MetadataScope, Proxy>();
	let closed = false;
	let boundInstallation = false;
	let closing: Promise<void> | undefined;

	function startProxy(scope: MetadataScope) {
		proveSource();
		const directory = mkdtempSync(join(realpathSync(tmpdir()), "rh-"));
		const socket = join(directory, "metadata.sock");
		try {
			const child = spawn("kubectl", [...bound, "proxy", "--unix-socket", socket, "--append-server-path",
				`--accept-paths=${scope === "arc" ? arcPattern : storage[scope].paths}`, "--accept-hosts=^localhost$",
				`--reject-methods=^(CONNECT|DELETE|HEAD|OPTIONS|${scope === "arc" ? "PATCH|" : ""}POST|PUT|TRACE)$`,
			], { env, stdio: "ignore" });
			let exited = false;
			const exit = new Promise<void>(done => {
				const stop = () => { exited = true; done(); };
				child.once("error", stop);
				child.once("exit", stop);
			});
			const ready = (async () => {
				for (let attempt = 0; attempt < 100 && !exited; attempt += 1) {
					if (lstatSync(socket, { throwIfNoEntry: false })?.isSocket()) {
						proveSource();
						return;
					}
					await delay(25, undefined, { signal });
				}
				throw new Error(proxyError);
			})();
			return { socket, ready, async close() {
				try {
					if (!exited) {
						child.kill("SIGTERM");
						await Promise.race([exit, delay(1000, undefined, { ref: false })]);
						if (!exited) child.kill("SIGKILL");
						await exit;
					}
				} finally {
					rmSync(directory, { recursive: true, force: true });
				}
			} };
		} catch {
			rmSync(directory, { recursive: true, force: true });
			throw new Error(proxyError);
		}
	}

	const kube = (args: string[], input?: string) => run("kubectl", [...bound, ...args], input);
	async function requestMetadata(scope: MetadataScope, input: MetadataRequest, verify = proveSource) {
		const selected = { ...input, headers: { ...input.headers } };
		await setImmediate(undefined, { signal });
		verify();
		assert(!closed, proxyError);
		const headers = metadataHeaders(scope, selected);
		let proxy = proxies.get(scope);
		if (!proxy) {
			proxy = startProxy(scope);
			proxies.set(scope, proxy);
		}
		await proxy.ready;
		verify();
		assert(!closed, proxyError);
		const reply = await sendMetadata(proxy.socket, selected, headers, signal);
		verify();
		if (scope === "history") return reply;
		return { status: reply.status, body: installationMetadata(scope, selected, reply.body) };
	}

	function installation(selection: Workloads, requireInputUnchanged: () => void): InstallCommands;
	function installation(selection: ProductionSelection, requireInputUnchanged: () => void): InstallCommands & { helm: ProductionHelm };
	function installation(selection: ArcInstallationSelection, requireInputUnchanged: () => void):
		InstallCommands & { helm: ArcHelm; request: StorageIO["request"] };
	function installation(selection: InstallSelection, requireInputUnchanged: () => void) {
		const selected = { ...selection };
		const { action } = selected;
		assert(!boundInstallation && !closed &&
			(action === "apply" || action === "ci-runners" || Object.hasOwn(grants, action)), invalidCommand);
		boundInstallation = true;
		const limits = action === "production-caches" ? { timeout: 60_000, maxBuffer: 32 * mib }
			: action === "production-secrets" ? { timeout: 0, maxBuffer: 128 * mib }
			: action === "production-workloads" ? { timeout, maxBuffer: bufferLimit }
			: { timeout: 0, maxBuffer: 32 * mib };
		let lostInput = false;
		let lostTarget = false;
		let unknown = false;
		let active = false;
		let attempt: string | undefined;
		let confirmedGrant: { uid: string; resourceVersion: string } | undefined;
		let grantUnrecoverable = false;
		let recoveryDelete = false;
		const requireTarget = () => {
			assert(!signal.aborted, interruptedError);
			assert(!lostTarget && !closed, sourceChangedError);
			try { proveSource(); } catch {
				lostTarget = true;
				throw new Error(sourceChangedError);
			}
		};
		const requireSources = () => {
			requireTarget();
			assert(!lostInput, sourceChangedError);
			try { requireInputUnchanged(); } catch {
				lostInput = true;
				throw new Error(sourceChangedError);
			}
			requireTarget();
		};
		const requireCurrent = () => {
			requireSources();
			assert(!unknown, failedCommand);
		};
		const runAction = async (tool: "kubectl" | "helm", args: string[], body: string | undefined,
			verify: () => void, observeSuccess?: (stdout: string) => void) => {
			assert(!active, invalidCommand);
			active = true;
			try {
				return await run(tool, args, body, verify, limits, observeSuccess);
			} catch (error) {
				if (error instanceof Error && error.message === failedCommand) unknown = true;
				assert(!signal.aborted, interruptedError);
				throw error;
			} finally {
				active = false;
			}
		};
		const kubectl: InstallCommands["kubectl"] = async (argv, body) => {
			const command = kubectlCommand(selected, argv, body);
			const withdrawAttempt = command.removal !== undefined && attempt !== undefined;
			const canWithdraw = withdrawAttempt && confirmedGrant && !grantUnrecoverable && !recoveryDelete && same(command.removal, confirmedGrant);
			if (withdrawAttempt) assert(canWithdraw, sourceChangedError);
			const canRecover = attempt !== undefined && (command.readsGrant || canWithdraw);
			// Once a grant create was issued, only its named read and UID/version withdrawal can
			// outlive drift in rendering inputs. They still require the original target.
			const verify = () => {
				try { requireCurrent(); } catch (error) {
					if (!canRecover || !(lostInput || unknown)) throw error;
					requireTarget();
				}
			};
			const identifyGrant = (stdout: string) => {
				const binding = command.grant?.identity(json(stdout));
				if (binding && binding.attempt === attempt && atom(binding.uid) && atom(binding.resourceVersion))
					return { uid: binding.uid, resourceVersion: binding.resourceVersion };
			};
			let launched = false;
			const result = await runAction("kubectl", [...prefix, command.duration!, ...target, ...command.args], body, () => {
				verify();
				if (!launched) {
					launched = true;
					if (command.attempt) {
						assert(attempt === undefined, invalidCommand);
						attempt = command.attempt;
					}
					if (canWithdraw) recoveryDelete = true;
				}
			}, command.attempt ? stdout => {
				confirmedGrant = identifyGrant(stdout);
				// An unusable success receipt cannot be replaced by a later observation.
				grantUnrecoverable = confirmedGrant === undefined;
			} : undefined);
			if (result.status !== 0)
				return { status: result.status, stdout: "", stderr: probeDiagnostic(command.args, result.stdout, result.stderr) };
			if (command.readsGrant && attempt !== undefined) {
				const observed = identifyGrant(result.stdout);
				if (confirmedGrant && !same(observed, confirmedGrant)) grantUnrecoverable = true;
				if (!observed || grantUnrecoverable) return { status: 0, stdout: "", stderr: "" };
				// Only an unknown create result can acquire its identity from a named read.
				confirmedGrant ??= observed;
			}
			return { ...result, stderr: "" };
		};
		const io = {
			signal, requireUnchanged: requireSources,
			runHelm: (args: string[], body?: string, verify = requireSources) => {
				assert(!unknown, failedCommand);
				return runAction("helm", [...helmTarget, ...args], body, verify);
			},
		};
		switch (selected.action) {
			case "production-workloads": return { kubectl };
			case "production-caches":
			case "production-secrets": return { kubectl, helm: installationHelm(selected, io) };
			default: return {
				kubectl, helm: installationHelm(selected, io),
				request(input: MetadataRequest) {
					const logs = action === "apply" && typeof input.path === "string" &&
						input.path.startsWith(`/api/v1/namespaces/${logNamespace}/secrets`);
					return requestMetadata(logs ? "logs" : "arc", input, requireCurrent);
				},
			};
		}
	}

	return {
		kubectl: kube,
		installation,
		logStorage: { kubectl: kube, request: input => requestMetadata("logs", input) },
		arcMetadata: { request: input => requestMetadata("arc", input) },
		readStatus: kubeSystemUid => withBoundSources(verify => readRunnerStatus({ kubeSystemUid }, {
			kubectl: command(verify, false),
			helm(args) {
				assert(args.length === 3 && args[0] === "list" && args[1] === "-n" &&
					["arc-systems", "agent-infra-runners"].includes(args[2]!), "RUNNER_INSTALL_STATUS_LIST_INVALID");
				return run("helm", [...helmTarget, ...args], undefined, verify);
			},
		})),
		installPreviewInputs: (target, action) => {
			const selected = { ...action };
			let requireObserverUnchanged: (() => void) | undefined;
			return withBoundSources(verify => {
				if (selected.kind === "observer-update") {
					requireObserverUnchanged = observerSource(selected.file);
					verify();
				}
				return installPreviewInputs(target, selected, { kubectl: command(verify, true) });
			}, () => requireObserverUnchanged?.());
		},
		helm: (args, options) => {
			assert(options.HELM_DRIVER === "secret" && isDeepStrictEqual(args.slice(0, 5),
				["get", "metadata", "agent-infra", "-n", historyNamespace]) && args.length === 9 &&
				args[5] === "--revision" && /^[1-9][0-9]*$/u.test(args[6]) && args[7] === "-o" && args[8] === "json",
			"RUNNER_INSTALL_HELM_METADATA_INVALID");
			return run("helm", [...helmTarget, ...args]);
		},
		request: input => requestMetadata("history", input),
		close() {
			closed = true;
			return closing ??= Promise.all([...proxies.values()].map(proxy => proxy.close())).then(() => undefined);
		},
	};
}
