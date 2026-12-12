import {
	type DirectorySnapshot,
	DirectoryUnavailableError,
	requireCurrentSnapshot,
} from "./snapshot.js";
import { fromDirectorySnapshot } from "./wire.js";

export const directoryDeploymentMigrationPath =
	"/internal/directory/deployment-migration";

export interface DirectoryClientConfig {
	endpoint: string;
	token: string;
	/** Maximum time to wait for the directory snapshot response. */
	timeoutMs?: number;
	fetch?: typeof fetch;
}

export function createDirectoryClient(config: DirectoryClientConfig) {
	const endpoint = new URL(config.endpoint);
	if (
		endpoint.protocol !== "https:" ||
		endpoint.username ||
		endpoint.password ||
		endpoint.search ||
		endpoint.hash ||
		Buffer.byteLength(config.token) < 32
	) {
		throw new DirectoryUnavailableError();
	}
	const timeoutMs = config.timeoutMs ?? 5_000;
	if (!Number.isInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 30_000) {
		throw new DirectoryUnavailableError();
	}
	const fetcher = config.fetch ?? fetch;
	async function fetchSnapshot(fresh = false): Promise<DirectorySnapshot> {
		const signal = AbortSignal.timeout(timeoutMs);
		try {
			const response = await fetcher(endpoint, {
				method: "GET",
				headers: { Authorization: `Bearer ${config.token}` },
				redirect: "error",
				...(fresh ? { cache: "no-store" as const } : {}),
				signal,
			});
			if (!response.ok) throw new DirectoryUnavailableError();
			return fromDirectorySnapshot(await response.json());
		} catch (error) {
			const timedOut =
				signal.aborted ||
				(error instanceof DOMException && error.name === "TimeoutError");
			throw new DirectoryUnavailableError(
				timedOut
					? {
							cause: new DOMException(
								"Directory snapshot deadline exceeded",
								"TimeoutError",
							),
						}
					: undefined,
			);
		}
	}
	/**
	 * 正在进行的那次取快照（#2740）。同一时刻的调用共用它，而不是各发一次请求：Worker 重启时
	 * 同一时刻有几十个身份解析，各自新建连接、各做一次 DNS 解析，会排进 libuv 线程池而超时。
	 * 请求结束（成功或失败）就清空，之后的调用重新取，不缓存已经取到的快照。
	 */
	let inflight: Promise<DirectorySnapshot> | undefined;
	return {
		async readDeploymentMigrationTime(
			deploymentToken: string,
			parent: AbortSignal,
		): Promise<number | null> {
			if (
				Buffer.byteLength(deploymentToken) < 32 ||
				deploymentToken === config.token
			)
				return null;
			try {
				const response = await fetcher(
					new URL(directoryDeploymentMigrationPath, endpoint),
					{
						headers: { Authorization: `Bearer ${deploymentToken}` },
						redirect: "error",
						cache: "no-store",
						signal: AbortSignal.any([parent, AbortSignal.timeout(timeoutMs)]),
					},
				);
				if (!response.ok) return null;
				const result = (await response.json()) as { migrationTime?: number };
				return Number.isSafeInteger(result.migrationTime) &&
					result.migrationTime! >= 0
					? result.migrationTime!
					: null;
			} catch {
				return null;
			}
		},
		/** Starts a new request even while another consumer is reading an older publication. */
		async loadFresh(now = Date.now()): Promise<DirectorySnapshot> {
			return requireCurrentSnapshot(await fetchSnapshot(true), now);
		},

		async loadCurrent(now = Date.now()): Promise<DirectorySnapshot> {
			try {
				if (!inflight) {
					const pending = fetchSnapshot();
					inflight = pending;
					void pending
						.finally(() => {
							if (inflight === pending) inflight = undefined;
						})
						.catch(() => undefined);
				}
				const snapshot = await inflight;
				// 有效期仍按每个调用自己的时间校验；每个调用拿到独立副本，互不影响。
				return requireCurrentSnapshot(structuredClone(snapshot), now);
			} catch (error) {
				if (error instanceof DirectoryUnavailableError) throw error;
				throw new DirectoryUnavailableError();
			}
		},
	};
}
