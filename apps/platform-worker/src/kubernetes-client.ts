import {
	CoreV1Api,
	createConfiguration,
	KubeConfig,
	type KubernetesObject,
	KubernetesObjectApi,
	ServerConfiguration,
	type V1DeleteOptions,
} from "@kubernetes/client-node";

export const workloadApiVersions = {
	Sandbox: "agents.x-k8s.io/v1beta1",
	Deployment: "apps/v1",
	ReplicaSet: "apps/v1",
	StatefulSet: "apps/v1",
	Service: "v1",
	Endpoints: "v1",
	ConfigMap: "v1",
	Job: "batch/v1",
	ServiceAccount: "v1",
	PersistentVolumeClaim: "v1",
	Secret: "v1",
	Pod: "v1",
	NetworkPolicy: "networking.k8s.io/v1",
	Ingress: "networking.k8s.io/v1",
	Certificate: "cert-manager.io/v1",
} as const;
export type WorkloadResourceKind = keyof typeof workloadApiVersions;

export interface WorkerKubernetesClientV1 {
	readonly namespace: string;
	read<T extends KubernetesObject>(
		kind: WorkloadResourceKind,
		name: string,
	): Promise<T | null>;
	/** Strict PartialObjectMetadata negotiation; never requests Secret contents. */
	readMetadata?(
		kind: "Secret",
		name: string,
	): Promise<Pick<KubernetesObject, "metadata"> | null>;
	list<T extends KubernetesObject>(
		kind: WorkloadResourceKind,
		selector: string,
	): Promise<T[]>;
	create<T extends KubernetesObject>(object: T): Promise<T>;
	replace<T extends KubernetesObject>(object: T): Promise<T>;
	delete(object: KubernetesObject): Promise<void>;
	/**
	 * Conditional delete result used by durable Session Sandbox cleanup.
	 * `absent` means the API returned 404; it is not a DELETE acknowledgement.
	 */
	deleteResult?(object: KubernetesObject): Promise<"acknowledged" | "absent">;
}

export type WorkloadKubernetesVerb =
	| "get"
	| "list"
	| "create"
	| "update"
	| "delete";

/** Credential-free facts about a failed call, for diagnostics only. */
export interface WorkloadKubernetesFailureDetailsV1 {
	/** HTTP status of the API response; absent when the call never got one. */
	readonly status?: number;
	/** Kubernetes admission rejected the object because a ResourceQuota was exceeded. */
	readonly quota?: true;
	readonly kind?: WorkloadResourceKind;
	readonly verb?: WorkloadKubernetesVerb;
}

export class WorkloadKubernetesError extends Error {
	constructor(
		readonly code: "conflict" | "unavailable" | "policy",
		/** Never the response body, resource names or credentials. */
		readonly details: WorkloadKubernetesFailureDetailsV1 = {},
	) {
		super("Kubernetes Workload operation failed");
	}
}

/**
 * Map any failure of a Kubernetes call to the bounded error type, keeping only
 * the HTTP status, the resource kind and the verb for diagnostics.
 */
export function workloadKubernetesFailureV1(
	error: unknown,
	context: {
		readonly kind: WorkloadResourceKind;
		readonly verb: WorkloadKubernetesVerb;
	},
): WorkloadKubernetesError {
	if (error instanceof WorkloadKubernetesError) return error;
	const httpStatus = status(error);
	const quota = quotaRejection(error);
	return new WorkloadKubernetesError(
		httpStatus === 409 ? "conflict" : "unavailable",
		{
			...(httpStatus === undefined ? {} : { status: httpStatus }),
			...(quota ? { quota: true as const } : {}),
			kind: context.kind,
			verb: context.verb,
		},
	);
}

/** Inspect only the bounded admission marker; never retain or emit the body. */
function quotaRejection(error: unknown): boolean {
	if (typeof error !== "object" || error === null || !("body" in error))
		return false;
	const body = (error as { readonly body?: unknown }).body;
	if (typeof body !== "string" || body.length > 16_384) return false;
	return /(?:exceeded|exceeds)[\s\S]{0,80}quota|quota[\s\S]{0,80}(?:exceeded|exceeds)/i.test(
		body,
	);
}

export function createWorkerKubernetesClientV1(
	namespace: string,
	config?: KubeConfig,
): WorkerKubernetesClientV1 {
	if (!/^[a-z0-9](?:[-a-z0-9]{0,61}[a-z0-9])?$/.test(namespace))
		throw new WorkloadKubernetesError("policy");
	const kubeConfig = config ?? new KubeConfig();
	// Production never falls back to the developer's current kubeconfig context.
	if (!config) kubeConfig.loadFromCluster();
	const cluster = kubeConfig.getCurrentCluster();
	if (!cluster) throw new WorkloadKubernetesError("policy");
	const configuration = (metadataOnly = false) =>
		createConfiguration({
			baseServer: new ServerConfiguration(cluster.server, {}),
			authMethods: { default: kubeConfig },
			promiseMiddleware: [
				{
					async pre(context) {
						context.setSignal(AbortSignal.timeout(10_000));
						const path = new URL(context.getUrl()).pathname.split("/");
						if (
							metadataOnly &&
							path.at(-4) === "namespaces" &&
							path.at(-3) === namespace &&
							path.at(-2) === "secrets"
						)
							context.setHeaderParam(
								"Accept",
								"application/json;as=PartialObjectMetadata;g=meta.k8s.io;v=v1",
							);
						return context;
					},
					async post(context) {
						return context;
					},
				},
			],
		});
	const api = new KubernetesObjectApi(configuration());
	const metadataApi = new CoreV1Api(configuration(true));
	const header = (kind: WorkloadResourceKind, name: string) => ({
		apiVersion: workloadApiVersions[kind],
		kind,
		metadata: { namespace, name },
	});
	const check = (object: KubernetesObject, verb: WorkloadKubernetesVerb) => {
		if (
			object.metadata?.namespace !== namespace ||
			object.kind === "ReplicaSet" ||
			(object.kind === "Certificate" && verb !== "create") ||
			!Object.hasOwn(workloadApiVersions, object.kind ?? "") ||
			object.apiVersion !==
				workloadApiVersions[object.kind as WorkloadResourceKind]
		)
			throw new WorkloadKubernetesError("policy");
	};
	async function operation<T>(
		callback: () => Promise<T>,
		context: {
			readonly kind: WorkloadResourceKind;
			readonly verb: WorkloadKubernetesVerb;
		},
	): Promise<T> {
		try {
			return await callback();
		} catch (error) {
			throw workloadKubernetesFailureV1(error, context);
		}
	}
	return {
		namespace,
		async readMetadata(kind: "Secret", name: string) {
			if (kind !== "Secret") throw new WorkloadKubernetesError("policy");
			return operation(
				async () => {
					try {
						// The typed core API can decode PartialObjectMetadata, whereas the
						// generic Object API cannot identify that response model in SDK 2.
						const object = await metadataApi.readNamespacedSecret({
							namespace,
							name,
						});
						if (
							object.apiVersion !== "meta.k8s.io/v1" ||
							object.kind !== "PartialObjectMetadata" ||
							object.metadata?.namespace !== namespace ||
							object.metadata.name !== name ||
							object.data !== undefined ||
							object.stringData !== undefined
						)
							throw new WorkloadKubernetesError("policy");
						const select = (
							values: Record<string, string> | undefined,
							names: readonly string[],
						) =>
							Object.fromEntries(
								names.flatMap((name) =>
									values?.[name] === undefined ? [] : [[name, values[name]]],
								),
							);
						// Public ownership facts only. Never propagate last-applied or arbitrary labels/annotations.
						const labels = select(
							object.metadata.labels,
							[
								"managed",
								"agent",
								"revision",
								"agent-ref",
								"session-ref",
								"sandbox-id",
								"generation",
								"workspace-archive",
							].map((name) => `agent-infra.agora.io/${name}`),
						);
						const annotations = select(
							object.metadata.annotations,
							[
								"agent-id",
								"secret-id",
								"secret-version",
								"config-revision",
								"session-id",
								"managed",
								"fence",
								"executor-instance-digest",
								"executor-host-key-id",
							].map((name) => `agent-infra.agora.io/${name}`),
						);
						return {
							metadata: {
								name: object.metadata.name,
								namespace: object.metadata.namespace,
								uid: object.metadata.uid,
								resourceVersion: object.metadata.resourceVersion,
								deletionTimestamp: object.metadata.deletionTimestamp,
								ownerReferences: object.metadata.ownerReferences,
								...(Object.keys(labels).length ? { labels } : {}),
								...(Object.keys(annotations).length ? { annotations } : {}),
							},
						};
					} catch (error) {
						if (status(error) === 404) return null;
						throw error;
					}
				},
				{ kind: "Secret", verb: "get" },
			);
		},
		async read<T extends KubernetesObject>(
			kind: WorkloadResourceKind,
			name: string,
		) {
			return operation(
				async () => {
					try {
						return await api.read<T>(header(kind, name));
					} catch (error) {
						if (status(error) === 404) return null;
						throw error;
					}
				},
				{ kind, verb: "get" },
			);
		},
		async list<T extends KubernetesObject>(
			kind: WorkloadResourceKind,
			selector: string,
		) {
			return operation(
				async () =>
					(
						await api.list<T>(
							workloadApiVersions[kind],
							kind,
							namespace,
							undefined,
							undefined,
							undefined,
							undefined,
							selector,
						)
					).items,
				{ kind, verb: "list" },
			);
		},
		async create<T extends KubernetesObject>(object: T) {
			check(object, "create");
			return operation(() => api.create(object), {
				kind: object.kind as WorkloadResourceKind,
				verb: "create",
			});
		},
		async replace<T extends KubernetesObject>(object: T) {
			check(object, "update");
			if (!object.metadata?.resourceVersion || !object.metadata.uid)
				throw new WorkloadKubernetesError("policy");
			return operation(() => api.replace(object), {
				kind: object.kind as WorkloadResourceKind,
				verb: "update",
			});
		},
		async delete(object) {
			await this.deleteResult?.(object);
		},
		async deleteResult(object) {
			check(object, "delete");
			if (!object.metadata?.uid || !object.metadata.resourceVersion)
				throw new WorkloadKubernetesError("policy");
			const options: V1DeleteOptions = {
				propagationPolicy: "Foreground",
				preconditions: {
					uid: object.metadata.uid,
					resourceVersion: object.metadata.resourceVersion,
				},
			};
			return operation(
				async () => {
					try {
						await api.delete(
							object,
							undefined,
							undefined,
							undefined,
							undefined,
							undefined,
							options,
						);
						return "acknowledged" as const;
					} catch (error) {
						if (status(error) === 404) return "absent" as const;
						throw error;
					}
				},
				{ kind: object.kind as WorkloadResourceKind, verb: "delete" },
			);
		},
	};
}

function status(error: unknown): number | undefined {
	if (
		typeof error === "object" &&
		error !== null &&
		"code" in error &&
		typeof error.code === "number"
	)
		return error.code;
	return undefined;
}
