import { request, type RequestOptions } from "node:https";
import { openSupplierJournal } from "./journal.ts";
import { verifyNativePreservation } from "./native-preservation.ts";
import {
	type MaterialData,
	prepareMaterials,
	verifyMaterials,
} from "./materials.ts";
import {
	createPortalClient,
	digest,
	object,
	type PortalTransport,
	target,
} from "./portal.ts";
import {
	checkSupplierMounts,
	loadApprovedSupplierCandidate,
	type Operation,
	parseSupplierAuthorization,
	readProtectedSupplierFile,
	readSupplierWindow,
	supplierJournal,
	verifySupplierAuthorizationUnchanged,
} from "./protected-inputs.ts";
import {
	type Candidate,
	type ClosedFailure,
	type Dispatch,
	type NativeWriteRequest,
	type PublisherRuntime,
	verifyPortalRegistration,
	verifySupplierVacancy,
} from "./publisher.ts";
import {
	readInstalledRelease,
	readNativeWorkloads,
	readNamespaceUid,
	verifySupplierWorkloads,
} from "./site.ts";

export type ProtectedRuntime = PublisherRuntime & {
	prepare(candidate: Candidate): ReturnType<typeof prepareMaterials>;
};

function requireProtected(value: unknown, code: string): asserts value {
	if (!value) throw new Error(code);
}

function tlsTransport(
	origin: URL,
	client: Pick<RequestOptions, "ca" | "cert" | "key"> = {},
): PortalTransport {
	return (path, options) =>
		new Promise((resolve, reject) => {
			const endpoint = new URL(path, origin);
			if (!path.startsWith("/") || endpoint.origin !== origin.origin) {
				reject(new Error("SUPPLIER_ENDPOINT_MISMATCH"));
				return;
			}
			const req = request(
				endpoint,
				{
					...client,
					method: options.method,
					headers: Object.fromEntries(new Headers(options.headers)),
					agent: false,
					minVersion: "TLSv1.2",
					rejectUnauthorized: true,
					signal: options.signal ?? AbortSignal.timeout(15_000),
				},
				(res) => {
					const status = res.statusCode ?? 0;
					if (status < 200 || (status >= 300 && status < 400)) {
						res.destroy();
						reject(new Error("SUPPLIER_HTTP_FAILED"));
						return;
					}
					let size = 0;
					const chunks: Buffer[] = [];
					res.on("data", (chunk: Buffer) => {
						size += chunk.length;
						if (size > 8 * 1024 * 1024)
							res.destroy(new Error("SUPPLIER_RESPONSE_TOO_LARGE"));
						else chunks.push(chunk);
					});
					res.on("error", () => reject(new Error("SUPPLIER_HTTP_FAILED")));
					res.on("end", () =>
						resolve(
							new Response(
								status === 204 || status === 205 ? null : Buffer.concat(chunks),
								{ status },
							),
						),
					);
				},
			);
			req.on("error", () => reject(new Error("SUPPLIER_HTTP_FAILED")));
			req.end(typeof options.body === "string" ? options.body : undefined);
		});
}

function secretHeader(input: Buffer) {
	const value = input.toString("utf8").trim();
	requireProtected(
		value.length > 0 && /^[!-~]+$/u.test(value),
		"SUPPLIER_EXECUTION_UNAVAILABLE",
	);
	return value;
}

async function fileObject(name: string) {
	return object(
		JSON.parse((await readProtectedSupplierFile(name)).toString("utf8")),
	);
}

export function requireSupplierWriteChartBinding(): void {
	// The first production write needs the reviewed 0.2.8 release receipt and exact source binding.
	throw new Error("SUPPLIER_CHART_SOURCE_NOT_BOUND");
}

export async function verifyProtectedNativeWrite(
	kube: PortalTransport,
	request: NativeWriteRequest,
	readWindow: () => Promise<string>,
) {
	const { site } = request;
	const reservation = await readWindow();
	requireProtected(reservation === site.reservation, "HCI_NATIVE_WRITE_SCOPE_MISMATCH");
	const [namespaceUid, release, live] = await Promise.all([
		readNamespaceUid(kube, site.namespaceUid),
		readInstalledRelease(kube, true),
		readNativeWorkloads(kube),
	]);
	requireProtected(
		namespaceUid === site.namespaceUid && release.revision === site.revision &&
		release.nativeConfig === site.nativeConfig && typeof release.manifest === "string" &&
		(await readWindow()) === reservation,
		"HCI_NATIVE_WRITE_SCOPE_MISMATCH",
	);
	// The supplier route must authenticate the complete projection against the
	// original request (including the approved Portal result digest). The
	// current route has no source for this evidence.
	return verifyNativePreservation({
		requestDigest: digest(request),
		historicalManifest: release.manifest,
		live,
		projection: null,
	});
}

export async function openProtectedSupplierRuntime(
	input: Dispatch,
	command: Operation,
	env: NodeJS.ProcessEnv,
): Promise<ProtectedRuntime> {
	await checkSupplierMounts();
	const authorize = async () =>
		parseSupplierAuthorization(
			await fileObject("authorization.json"),
			input,
			command,
			env,
		);
	const binding = await authorize();
	const isReadOnly = command === "status" || command === "verify";
	let activeReservation: string | undefined;

	async function requireWindow() {
		requireProtected(!isReadOnly, "SUPPLIER_WRITE_NOT_AUTHORIZED");
		requireSupplierWriteChartBinding();
		const current = await authorize();
		verifySupplierAuthorizationUnchanged(binding, current);
		const reservation = await readSupplierWindow(
			input,
			binding.owner,
			binding.material.namespaceUid,
		);
		requireProtected(
			!activeReservation || activeReservation === reservation,
			"SUPPLIER_WRITE_WINDOW_CHANGED",
		);
		activeReservation = reservation;
		return reservation;
	}

	const [user, password, ca, cert, key] = await Promise.all([
		readProtectedSupplierFile("portal-service-user"),
		readProtectedSupplierFile("portal-service-password"),
		readProtectedSupplierFile("kubernetes-ca.pem"),
		readProtectedSupplierFile("kubernetes-client-cert.pem"),
		readProtectedSupplierFile("kubernetes-client-key.pem"),
	]);
	const requestPortal = tlsTransport(new URL("https://cicd.agoralab.co"));
	const requestKube = tlsTransport(new URL(binding.kubernetesOrigin), {
		ca,
		cert,
		key,
	});
	const portal = createPortalClient(async (path, options) => {
		if (options.method === "POST") {
			requireProtected(
				(command === "plan" &&
					(path.endsWith("/task") || path.endsWith("/dryrun"))) ||
					(command === "apply" && path.endsWith("/commit")),
				"SUPPLIER_WRITE_NOT_AUTHORIZED",
			);
			await requireWindow();
		}
		const headers = new Headers(options.headers);
		headers.set("agora-service-user", secretHeader(user));
		headers.set("agora-service-password", secretHeader(password));
		return requestPortal(path, { ...options, headers });
	});
	const kube: PortalTransport = async (path, options) => {
		if (options.method === "POST") {
			requireProtected(command === "prepare", "SUPPLIER_WRITE_NOT_AUTHORIZED");
			await requireWindow();
		}
		return requestKube(path, options);
	};
	const journal = openSupplierJournal(supplierJournal, binding.writer);
	let files: MaterialData | undefined;
	async function materialData() {
		if (!files) {
			const [accounts, grant, token] = await Promise.all([
				readProtectedSupplierFile("accounts.json"),
				readProtectedSupplierFile("employee-grant.json"),
				readProtectedSupplierFile("worker-token"),
			]);
			files = {
				"accounts.json": accounts,
				"employee-grant.json": grant,
				"worker-token": token,
			};
		}
		return files;
	}
	async function readRelease() {
		const [namespaceUid, release] = await Promise.all([
			readNamespaceUid(kube, binding.material.namespaceUid),
			readInstalledRelease(kube),
		]);
		return { namespaceUid, ...release };
	}
	function checkNativeConfig(release: Awaited<ReturnType<typeof readRelease>>) {
		requireProtected(
			release.nativeConfig === binding.nativeConfig,
			"HCI_NATIVE_CONFIGURATION_DRIFT",
		);
	}
	const runtime: ProtectedRuntime = {
		portal,
		journal,
		async approvedCandidate(privateCommit) {
			requireProtected(
				privateCommit === input.privateCommit,
				"CANDIDATE_REJECTED",
			);
			await authorize();
			return loadApprovedSupplierCandidate(input);
		},
		async readSite() {
			const reservation = await requireWindow();
			const release = await readRelease();
			checkNativeConfig(release);
			const material = await verifyMaterials(
				kube,
				binding.material,
				await materialData(),
			);
			return {
				namespaceUid: release.namespaceUid,
				revision: release.revision,
				nativeConfig: release.nativeConfig,
				reservation,
				materials: digest(material),
			};
		},
		async verifyNativeWrite(request) {
			requireProtected(
				request.candidate === input.candidateDigest &&
				request.site.namespaceUid === binding.material.namespaceUid,
				"HCI_NATIVE_WRITE_SCOPE_MISMATCH",
			);
			return verifyProtectedNativeWrite(kube, request, requireWindow);
		},
		async readRelease() {
			const { namespaceUid, revision } = await readRelease();
			return { namespaceUid, revision };
		},
		async readClosedFailure(taskId) {
			requireProtected(
				/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(
					taskId,
				),
				"PORTAL_TASK_BINDING_MISMATCH",
			);
			const history = await fileObject("closed-failures.json");
			const record = history[taskId];
			if (record === undefined) return null;
			const {
				owner,
				target: scope,
				reconciliation,
				...fields
			} = object(record);
			requireProtected(
				owner === binding.owner &&
					digest(scope) === digest(target) &&
					typeof reconciliation === "string" &&
					reconciliation.length > 0 &&
					/^[0-9a-f]{64}$/u.test(String(fields.proofDigest)),
				"SUPPLIER_FAILURE_RECONCILIATION_UNCONFIRMED",
			);
			return fields as ClosedFailure;
		},
		async prepare(candidate) {
			const reservation = await requireWindow();
			requireProtected(
				!(await journal.read(input.candidateDigest)),
				"SUPPLIER_PREPARATION_ALREADY_PLANNED",
			);
			const release = await readRelease();
			checkNativeConfig(release);
			await verifyPortalRegistration(portal, candidate);
			await verifySupplierVacancy(runtime, candidate, null, {
				...release,
				reservation,
			});
			return prepareMaterials(kube, binding.material, await materialData());
		},
		async verifyDeployed(approved, taskId) {
			const release = await readRelease();
			checkNativeConfig(release);
			requireProtected(
				release.chartVersion === "0.2.7" &&
					release.manifestDigest === binding.deployedManifest,
				"HCI_DEPLOYED_CONFIGURATION_MISMATCH",
			);
			const materials = await materialData();
			const readback = await verifyMaterials(kube, binding.material, materials);
			requireProtected(
				readback.pvc.phase === "Bound",
				"MATERIAL_PVC_NOT_READY",
			);
			await verifySupplierWorkloads(
				kube,
				`ghcr.io/agoraio-extensions/agent-infra/agents-anywhere-adapter@${approved.image}`,
			);
			await verifyAdapter(binding, materials["worker-token"]);
			const latest = await readRelease();
			const task = object(await portal.task(taskId));
			requireProtected(
				latest.revision === release.revision &&
					latest.manifestDigest === release.manifestDigest &&
					latest.nativeConfig === release.nativeConfig &&
					task.status === "deployed-successful",
				"HCI_DEPLOYMENT_CHANGED",
			);
			return release.revision;
		},
	};
	return runtime;
}

async function verifyAdapter(
	binding: ReturnType<typeof parseSupplierAuthorization>,
	token: Uint8Array,
) {
	const transport = tlsTransport(new URL(binding.adapterOrigin));
	const headers = {
		authorization: `Bearer ${secretHeader(Buffer.from(token))}`,
		"content-type": "application/json",
	};
	const [manifest, directory] = await Promise.all([
		transport("/.well-known/agent-infra-adapter", { headers, method: "GET" }),
		transport("/v1/resources/query", {
			headers,
			method: "POST",
			body: JSON.stringify({ schemaVersion: 1, subjectId: binding.subjectId }),
		}),
	]);
	requireProtected(manifest.ok && directory.ok, "HCI_ADAPTER_AUTH_UNCONFIRMED");
	const capabilities = object(await manifest.json());
	const discovered = object(await directory.json());
	requireProtected(
		capabilities.schemaVersion === 1 &&
			capabilities.instanceId === binding.instanceId &&
			Array.isArray(capabilities.capabilities) &&
			capabilities.capabilities.includes("discovery") &&
			capabilities.capabilities.includes("execution") &&
			discovered.schemaVersion === 1 &&
			discovered.instanceId === binding.instanceId &&
			discovered.subjectId === binding.subjectId &&
			Array.isArray(discovered.devices) &&
			discovered.devices.length > 0,
		"HCI_ADAPTER_AUTH_UNCONFIRMED",
	);
}
