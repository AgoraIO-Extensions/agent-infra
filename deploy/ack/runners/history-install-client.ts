import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, mkdtempSync, openSync, readSync, realpathSync, rmSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve as resolvePath } from "node:path";
import { setImmediate, setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import type { installProductionHelmHistory } from "./install-storage.ts";
import { installPreviewInputs } from "./provision-preview-inputs.ts";
import { readRunnerStatus } from "./runner-status.ts";

type HistoryIO = Parameters<typeof installProductionHelmHistory>[0];
type MetadataRequest = Parameters<HistoryIO["request"]>[0];
type StorageIO = Pick<HistoryIO, "kubectl" | "request">;
type MetadataScope = "history" | "logs" | "arc";
type PreviewInput = Parameters<typeof installPreviewInputs>;
type BoundClient = HistoryIO & {
	/** The entry point checks the target UID and installer identity on this client first. */
	readStatus(kubeSystemUid: string): ReturnType<typeof readRunnerStatus>;
	installPreviewInputs(target: PreviewInput[0], action: PreviewInput[1]): ReturnType<typeof installPreviewInputs>;
	logStorage: StorageIO;
	arcMetadata: Pick<StorageIO, "request">;
	close(): Promise<void>;
};

const timeout = 30_000;
const bufferLimit = 4 * 1024 * 1024;
const targetError = "RUNNER_INSTALL_KUBECONFIG_INVALID";
const proxyError = "RUNNER_INSTALL_METADATA_TRANSPORT_FAILED";
const historyNamespace = "agent-infra-helm-history";
const logNamespace = "agent-infra-deploy-logs";
const runnerNamespace = "agent-infra-runners";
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
	const run = async (tool: "kubectl" | "helm", args: string[], input?: string, verify = proveSource) => {
		await setImmediate(undefined, { signal });
		verify();
		const result = await new Promise<{ status: number; stdout: string; stderr: string }>(resolve => {
			const child = execFile(tool, args, {
				env: tool === "helm" ? { ...env, HELM_DRIVER: "secret" } : env,
				encoding: "utf8", timeout, maxBuffer: bufferLimit, signal, killSignal: "SIGKILL",
			}, (error, stdout, stderr) => {
				if (error && typeof error.code !== "number") resolve({ status: 1, stdout: "", stderr: "" });
				else resolve({ status: Number(error?.code ?? 0), stdout, stderr });
			});
			child.stdin?.on("error", () => { /* The exit callback determines the command result. */ });
			child.stdin?.end(input);
		});
		verify();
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
	async function requestMetadata(scope: MetadataScope, input: MetadataRequest) {
		const selected = { ...input, headers: { ...input.headers } };
		await setImmediate(undefined, { signal });
		proveSource();
		assert(!closed, proxyError);
		const headers = metadataHeaders(scope, selected);
		let proxy = proxies.get(scope);
		if (!proxy) {
			proxy = startProxy(scope);
			proxies.set(scope, proxy);
		}
		await proxy.ready;
		proveSource();
		assert(!closed, proxyError);
		const reply = await sendMetadata(proxy.socket, selected, headers, signal);
		proveSource();
		if (scope === "history") return reply;
		return { status: reply.status, body: installationMetadata(scope, selected, reply.body) };
	}

	return {
		kubectl: kube,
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
