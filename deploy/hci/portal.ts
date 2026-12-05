import { createHash } from "node:crypto";

export const target = Object.freeze({
	project: "static-spaces",
	env: "prod",
	cluster: "shanghai3s-bgp",
	namespace: "sh3-static-spaces-prod",
	release: "agents-anywhere-prod",
});
const project = `/api/rest/projects/${target.project}`;
const deployments = `${project}/pipeline/deployment/hci`;
const environment = `${project}/envs/${target.env}`;
const release = `${environment}/releases/${target.release}`;
const taskIdPattern =
	/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

export type PortalTransport = (
	path: string,
	options: RequestInit,
) => Promise<Response>;

export function object(value: unknown): Record<string, unknown> {
	if (value === null || typeof value !== "object" || Array.isArray(value)) {
		throw new Error("INVALID_SUPPLIER_RESPONSE");
	}
	return value as Record<string, unknown>;
}

function orderedProperty(record: object, key: string) {
	const descriptor = Object.getOwnPropertyDescriptor(record, key);
	if (!descriptor?.enumerable || !Object.hasOwn(descriptor, "value"))
		throw new Error("INVALID_SUPPLIER_DIGEST_INPUT");
	return orderedJson(descriptor.value);
}

function orderedJson(value: unknown): unknown {
	if (
		value === null ||
		typeof value === "string" ||
		typeof value === "boolean" ||
		(typeof value === "number" && Number.isFinite(value))
	) {
		return value;
	}
	if (typeof value !== "object")
		throw new Error("INVALID_SUPPLIER_DIGEST_INPUT");
	const prototype = Object.getPrototypeOf(value);
	const keys = Reflect.ownKeys(value);
	if (Array.isArray(value)) {
		if (prototype !== Array.prototype || keys.length !== value.length + 1)
			throw new Error("INVALID_SUPPLIER_DIGEST_INPUT");
		return Array.from({ length: value.length }, (_, index) =>
			orderedProperty(value, String(index)),
		);
	}
	if (prototype !== Object.prototype && prototype !== null)
		throw new Error("INVALID_SUPPLIER_DIGEST_INPUT");
	if (!keys.every((key): key is string => typeof key === "string"))
		throw new Error("INVALID_SUPPLIER_DIGEST_INPUT");
	return Object.fromEntries(
		keys.sort().map((key) => [key, orderedProperty(value, key)]),
	);
}

export function digest(value: unknown) {
	return createHash("sha256")
		.update(JSON.stringify(orderedJson(value)))
		.digest("hex");
}

export function createPortalClient(transport: PortalTransport) {
	async function request(
		path: string,
		data?: object,
		allowMissing = false,
	): Promise<unknown> {
		try {
			const options: RequestInit = {
				method: data === undefined ? "GET" : "POST",
				headers: {
					accept: "application/json",
					"content-type": "application/json",
				},
				redirect: "error",
				cache: "no-store",
				signal: AbortSignal.timeout(15_000),
			};
			if (data !== undefined) options.body = JSON.stringify(data);
			const response = await transport(path, options);
			const envelope = object(await response.json());
			if (!response.ok || response.redirected || envelope.code !== 200)
				throw new Error();
			if (allowMissing && envelope.msg === "Success" && envelope.data == null)
				return null;
			if (envelope.data == null) throw new Error();
			return envelope.data;
		} catch {
			throw new Error("PORTAL_REQUEST_FAILED");
		}
	}

	function validTask(id: string) {
		if (!taskIdPattern.test(id)) throw new Error("INVALID_PORTAL_TASK_ID");
		return id;
	}

	return {
		identity: () => request("/api/rest/oauth/userinfo"),
		clusters: () => request(`${environment}/clusters`),
		release: () => request(release),
		clusterValues: () => request(`${release}/setting/clusters/custom_values`),
		task: (id: string) =>
			request(`${deployments}/task/${validTask(id)}`, undefined, true),
		page: (
			page: number,
			projectId: number,
			envId: number,
			releaseId: number,
		) => {
			const query = new URLSearchParams({
				query: JSON.stringify({
					project_id: projectId,
					env_id: envId,
					release_id: releaseId,
				}),
				page_number: String(page),
				page_size: "50",
				order_by: "id",
			});
			return request(`${deployments}/task?${query}`);
		},
		create: (id: string, lockedArtifacts: boolean) =>
			request(`${deployments}/task`, {
				task_id: validTask(id),
				env: target.env,
				release: target.release,
				selector: [target.cluster],
				skip_dry_run: false,
				...(lockedArtifacts ? { release_override: {} } : {}),
			}),
		dryrun: (id: string) =>
			request(`${deployments}/dryrun`, { task_id: validTask(id) }),
		commit: (id: string) =>
			request(`${deployments}/commit`, {
				task_id: validTask(id),
				skip_dry_run: false,
			}),
	};
}

export type PortalClient = ReturnType<typeof createPortalClient>;
