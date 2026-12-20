// Plan from the installation's previous and proposed Helm values. Only the compact
// non-secret plan is sent to the control process inside the API container.
import { readFileSync, realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import type {
	TemplatePublicationBindingV1,
	TemplatePublicationDeploymentBindingV1,
	TemplatePublicationStatusV1,
} from "../../packages/contracts/src/pilot/template-publication.ts";
import type { TemplatePublicationServiceKeyV1 } from "../../packages/platform-core/src/template-publication-service.ts";
import { setTimeout as sleep } from "node:timers/promises";

const templateIds = ["claude", "codex", "opencode", "pi"] as const;
type TemplateId = (typeof templateIds)[number];
type PublicationIds = Partial<Record<TemplateId, string>>;
type PublicationPolicy = {
	enabled: boolean;
	origin?: string;
	secretRef?: { name: string; key: string };
	clusterTLS?: { caConfigMapName?: string; deployerPort?: boolean };
	publicationIds?: PublicationIds;
	bootstrapPrepareIds?: PublicationIds;
	successorOf?: PublicationIds;
};
export type HelmValues = {
	automaticTemplatePublication?: PublicationPolicy;
	configuration?: { api?: Record<string, string> };
	deploymentRelease?: {
		version?: string;
		source?: { previewSlot?: string };
		manifests?: {
			"templates-amd64"?: {
				images?: Partial<Record<TemplateId, { digest: string }>>;
			};
		};
	};
	imageCaches?: { images?: string[] };
};
type ValidationReceipt = {
	schemaVersion?: number;
	candidate?: {
		templateId: string;
		imageDigest: string;
		configurationRevision: string;
	};
	adoption?: { target?: { installationId: string } };
};
export type PublicationPlanItem = {
	templateId: TemplateId;
	publicationId: string;
	imageDigest: string;
	catalogRevision: string;
	deploymentRef: string;
	validationRef?: string;
	origin?: string;
	change?: boolean;
	retiring?: boolean;
	successorOf?: string;
	expectedPreviousPublicationId?: string | null;
	replacing?: boolean;
};
type PublicationCommand =
	| "status"
	| "prepared-status"
	| "predecessor-status"
	| "activate"
	| "prepare"
	| "binding";
type PublicationSummary = Pick<
	TemplatePublicationStatusV1,
	"publicationId" | "status" | "counts"
>;
type PublicationPhaseResult =
	| PublicationSummary
	| TemplatePublicationStatusV1
	| { waitingForWorker: true }
	| { bound: true };
type PhaseRequest = (
	command: PublicationCommand,
	item: PublicationPlanItem,
	cursor?: string | null,
	signal?: AbortSignal,
) => Promise<PublicationPhaseResult>;
type CurrentKey = () => Promise<TemplatePublicationServiceKeyV1>;
type PublicationAuthentication = {
	currentKey: (id: string) => Promise<TemplatePublicationServiceKeyV1>;
	completedStatusReader?: (
		id: string,
	) => Promise<{ material: TemplatePublicationServiceKeyV1 }>;
};
type PublicationTransport = {
	request: (request: Request) => Promise<Response>;
};
type PublicationPhaseOptions = {
	config: {
		loadBinding: (
			id: string,
		) => Promise<
			TemplatePublicationBindingV1 | TemplatePublicationDeploymentBindingV1
		>;
		serviceAuthentication: PublicationAuthentication;
	};
	publicationFetch?: (origin: URL) => Promise<typeof fetch | undefined>;
	createTransport: (options: {
		currentKey: CurrentKey;
		fetch?: typeof fetch;
	}) => PublicationTransport;
	parseStatus: (value: unknown) => TemplatePublicationStatusV1;
	/** Audit facts the deploy executor sends when it prepares (workflow Spec §10.3.3). */
	deployment?: PublicationDeployment;
};
const publicationIdPattern = /^(?!\.{1,2}$)[A-Za-z0-9._~-]{1,128}$/u;
const cursorPattern = /^target-[a-f0-9]{64}$/u;
/** Public facts of the production deploy run that authorizes its catalog's publications (workflow Spec §10.3.3). */
export type PublicationDeployment = {
	run: string;
	attempt: string;
	approval: string;
	version: string;
};
// Workflow Spec §10.3.3: the deploy executor confirms each preparation within 5 minutes, requests included.
export const publicationPrepareWait = { intervalMs: 10_000, budgetMs: 300_000 } as const;

function catalog(
	values: HelmValues,
	templateId: TemplateId,
	expectedDigest?: string | null,
) {
	const raw =
		values.configuration?.api?.[`template-validation-${templateId}.json`];
	const validation: ValidationReceipt | undefined = raw
		? JSON.parse(Buffer.from(raw, "base64").toString("utf8"))
		: undefined;
	const candidate = validation?.candidate;
	const deploymentRef = validation?.adoption?.target?.installationId;
	if (
		validation?.schemaVersion !== 2 ||
		candidate?.templateId !== templateId ||
		!/^sha256:[0-9a-f]{64}$/u.test(candidate.imageDigest) ||
		!candidate.configurationRevision ||
		!deploymentRef ||
		(expectedDigest && expectedDigest !== candidate.imageDigest)
	)
		throw new Error(`cannot establish adopted catalog for ${templateId}`);
	return {
		imageDigest: candidate.imageDigest,
		catalogRevision: candidate.configurationRevision,
		deploymentRef,
	};
}

// The executor persists the immutable catalog. Pre-executor Helm revisions
// kept the four current refs in imageCaches.images; retained refs are in groups.
function officialDigest(values: HelmValues, templateId: TemplateId) {
	let digest;
	if (values.deploymentRelease) {
		digest =
			values.deploymentRelease.manifests?.["templates-amd64"]?.images?.[
				templateId
			]?.digest;
	} else if (values.imageCaches?.images) {
		const refs = values.imageCaches.images.filter(
			(ref) =>
				typeof ref === "string" &&
				ref.split("/").at(-1)?.startsWith(`agent-runtime-${templateId}@`),
		);
		if (refs.length === 1) digest = refs[0].split("@")[1];
	} else if (
		values.configuration?.api?.[`template-validation-${templateId}.json`]
	) {
		digest = catalog(values, templateId).imageDigest;
	} else {
		return null;
	}
	if (!digest || !/^sha256:[0-9a-f]{64}$/u.test(digest))
		throw new Error(`cannot establish official catalog for ${templateId}`);
	return digest;
}

function unconfiguredPublication(policy: PublicationPolicy | undefined) {
	return (
		policy === undefined ||
		isDeepStrictEqual(policy, { enabled: false }) ||
		isDeepStrictEqual(policy, { enabled: false, publicationIds: {} })
	);
}

export function publicationPlan(
	current: HelmValues | null,
	target: HelmValues,
	rollback = false,
	renderedDeployPolicy?: PublicationPolicy | null,
	renderedSlot?: string,
): PublicationPlanItem[] {
	const before = current?.automaticTemplatePublication;
	const requested = target.automaticTemplatePublication;
	const after =
		renderedDeployPolicy === undefined
			? requested
			: (renderedDeployPolicy ?? { enabled: false });
	// The protected preview release carries a source slot. Its chart render must
	// confirm the disabled policy, including any bindings from Helm overlays.
	const unconfiguredPreview =
		!rollback &&
		renderedSlot !== undefined &&
		target.deploymentRelease?.source?.previewSlot === renderedSlot &&
		renderedDeployPolicy != null &&
		unconfiguredPublication(before) &&
		unconfiguredPublication(requested) &&
		unconfiguredPublication(renderedDeployPolicy);
	const previousIds = before?.publicationIds ?? {};
	const stagedIds = before?.bootstrapPrepareIds ?? {};
	const ids = after?.publicationIds ?? {};
	const previousSuccessors = before?.successorOf ?? {};
	const successors = after?.successorOf ?? {};
	if (
		Object.entries(successors).some(
			([templateId, predecessor]) =>
				!templateIds.some((id) => id === templateId) ||
				!Object.hasOwn(ids, templateId) ||
				!publicationIdPattern.test(predecessor) ||
				Object.values(ids).includes(predecessor),
		)
	)
		throw new Error("invalid predecessor IDs");
	if (
		new Set(Object.values(ids)).size !== Object.keys(ids).length ||
		Object.entries(ids).some(
			([key, id]) =>
				!templateIds.some((id) => id === key) || !publicationIdPattern.test(id),
		)
	)
		throw new Error("invalid catalog publication IDs");
	if (!current) {
		if (Object.keys(ids).length)
			throw new Error("first installation has no previous catalog");
		return [];
	}
	const plan = [];
	for (const templateId of templateIds) {
		const oldDigest = officialDigest(current, templateId);
		const newDigest = officialDigest(target, templateId);
		if ((oldDigest === null) !== (newDigest === null))
			throw new Error(`cannot compare official catalog for ${templateId}`);
		if (unconfiguredPreview) continue;
		const change = oldDigest !== newDigest;
		const id = ids[templateId];
		const previousId = previousIds[templateId];
		const successorOf = successors[templateId];
		const linkedBefore = previousSuccessors[templateId];
		const replacing = id && id !== previousId;
		if (
			successorOf &&
			(change ||
				!before?.enabled ||
				!after?.enabled ||
				(replacing
					? rollback ||
						linkedBefore ||
						successorOf !== previousId ||
						current.deploymentRelease?.version !== "v0.1.13" ||
						target.deploymentRelease?.version !== "v0.1.13"
					: successorOf !== linkedBefore))
		)
			throw new Error(`invalid same-target successor for ${templateId}`);
		if (id && id === previousId && linkedBefore !== successorOf)
			throw new Error(
				`cannot change the predecessor of selected ${templateId} publication`,
			);
		if (change && rollback)
			throw new Error(
				`rollback of ${templateId} requires a new forward deployment with a fresh publication ID`,
			);
		if (
			(change || successorOf) &&
			(!before?.enabled ||
				!after?.enabled ||
				before.origin !== after.origin ||
				before.secretRef?.name !== after.secretRef?.name ||
				before.secretRef?.key !== after.secretRef?.key)
		)
			throw new Error(
				`stage publication transport on the previous catalog before switching ${templateId}`,
			);
		if (change && Object.keys(stagedIds).length && stagedIds[templateId] !== id)
			throw new Error(
				`publication ID differs from the staged binding for ${templateId}`,
			);
		if (change && (!id || id === previousId))
			throw new Error(`fresh publication ID required for ${templateId}`);
		if (!change && replacing && !successorOf)
			throw new Error(
				`publication ID changed for unchanged ${templateId} digest`,
			);
		if (id) {
			const adopted = catalog(target, templateId, newDigest);
			if (successorOf) {
				const original = catalog(current, templateId, oldDigest);
				if (
					adopted.catalogRevision !== original.catalogRevision ||
					adopted.deploymentRef !== original.deploymentRef
				)
					throw new Error(
						`adopted catalog changed for same-target successor ${templateId}`,
					);
			}
			plan.push({
				templateId,
				publicationId: id,
				...adopted,
				origin: after?.origin,
				change,
				...(successorOf
					? {
							successorOf,
							expectedPreviousPublicationId: successorOf,
							...(replacing ? { replacing: true } : {}),
						}
					: change && previousId
						? { expectedPreviousPublicationId: previousId }
						: {}),
			});
		} else if (previousId)
			plan.push({
				templateId,
				publicationId: previousId,
				...catalog(current, templateId, oldDigest),
				origin: before?.origin,
				retiring: true,
			});
	}
	return plan;
}

const started = new Set(["active", "partial", "completed"]);

async function verifyPredecessor(
	item: PublicationPlanItem,
	request: PhaseRequest,
) {
	const invalid = () =>
		new Error(
			`${item.successorOf} lacks complete pre-commit not_admitted evidence`,
		);
	const agents = new Set<string>();
	let expectedCount: number | undefined;
	let cursor: string | null = null;
	do {
		const result = await request("predecessor-status", item, cursor);
		if (!("targets" in result)) throw invalid();
		const { counts, targets, nextCursor } = result;
		// The Store sets partial only after the discovery pass finds no missing Agent.
		if (
			result.publicationId !== item.successorOf ||
			result.status !== "partial" ||
			counts.applied !== 0 ||
			counts.pending !== 0 ||
			counts.unknown !== 0 ||
			!Number.isSafeInteger(counts.rejected) ||
			counts.rejected <= 0 ||
			(expectedCount !== undefined && counts.rejected !== expectedCount) ||
			!targets.length ||
			(nextCursor !== null &&
				(targets.length !== 256 || nextCursor !== targets.at(-1)?.targetRef))
		)
			throw invalid();
		expectedCount = counts.rejected;
		for (const target of targets) {
			if (
				target.status !== "rejected" ||
				target.errorCode !== "not_admitted" ||
				target.configurationRevision !== null ||
				agents.has(target.agentId) ||
				!cursorPattern.test(target.targetRef) ||
				(cursor !== null && target.targetRef <= cursor)
			)
				throw invalid();
			agents.add(target.agentId);
			cursor = target.targetRef;
		}
		if (nextCursor === null) {
			if (agents.size !== expectedCount) throw invalid();
			return;
		}
		if (agents.size >= expectedCount) throw invalid();
		cursor = nextCursor;
	} while (cursor !== null);
}
function requireStatus(result: PublicationPhaseResult): PublicationSummary {
	if ("waitingForWorker" in result || "bound" in result)
		throw new Error("publication status missing");
	return result;
}

async function readable(read: () => Promise<PublicationPhaseResult>) {
	try {
		return requireStatus(await read());
	} catch {
		return undefined;
	}
}

/**
 * Retries every interval under one deadline that also bounds each request, and stops with the fixed
 * code once it has passed; a result that arrives after the deadline is not confirmed.
 */
async function waitFor<T>(
	attempt: (signal: AbortSignal) => Promise<T>,
	wait: (milliseconds: number) => Promise<unknown>,
	code: string,
	now: () => number,
): Promise<T> {
	const deadline = now() + publicationPrepareWait.budgetMs;
	for (;;) {
		let result: { value: T } | undefined;
		try {
			result = {
				value: await attempt(AbortSignal.timeout(Math.max(1, deadline - now()))),
			};
		} catch {}
		const remaining = deadline - now();
		if (remaining <= 0) throw new Error(code);
		if (result) return result.value;
		await wait(Math.min(publicationPrepareWait.intervalMs, remaining));
	}
}

export async function runPublicationPhase(
	phase: string,
	plan: PublicationPlanItem[],
	request: PhaseRequest,
	wait: (milliseconds: number) => Promise<unknown> = sleep,
	deploy = false,
	now: () => number = Date.now,
) {
	if (!["check", "activate", "status"].includes(phase))
		throw new Error("invalid publication phase");
	const results = [];
	for (const item of plan) {
		if (item.retiring && phase === "activate") continue;
		// Workflow Spec §10.3.3: the production deploy itself authorizes its catalog's publications.
		// It prepares a record that is still absent and activates a prepared one under the same ID.
		const authorized = deploy && !item.retiring && !item.successorOf;
		if (phase === "check" && authorized) {
			// A readable record is reused under its ID. Without one, this deploy must be able to prepare
			// the ID itself, so only a binding derived from the standing identity passes.
			const existing = await readable(() =>
				request(item.change ? "prepared-status" : "status", item),
			);
			if (!existing)
				try {
					await request("binding", item);
				} catch {
					throw new Error("PRODUCTION_PUBLICATION_AUTHORITY_UNAVAILABLE");
				}
			if (
				existing &&
				existing.status !== "prepared" &&
				(item.change || !started.has(existing.status))
			)
				throw new Error(
					`${item.publicationId} is ${existing.status}; only an absent or prepared record can be published`,
				);
			if (existing) results.push(existing);
			continue;
		}
		let result =
			phase === "activate" && authorized
				? await waitFor(
						async (signal) =>
							(await readable(() =>
								request("status", item, undefined, signal),
							)) ??
							requireStatus(
								await request("prepare", item, undefined, signal),
							),
						wait,
						"PRODUCTION_PUBLICATION_PREPARE_UNCONFIRMED",
						now,
					)
				: requireStatus(
						await request(
							phase === "check" && (item.change || item.replacing)
								? "prepared-status"
								: "status",
							item,
						),
					);
		if (phase === "status") {
			results.push(result);
			continue;
		}
		if (item.retiring) {
			if (result.status !== "completed")
				throw new Error(
					`${item.publicationId} must complete before retiring its binding`,
				);
			continue;
		}
		if (phase === "check" && item.change && result.status !== "prepared")
			throw new Error(
				`${item.publicationId} must be prepared before the catalog switch (status ${result.status})`,
			);
		if (phase === "check" && item.successorOf && result.status === "prepared")
			await verifyPredecessor(item, request);
		if (
			item.successorOf &&
			phase === "check" &&
			item.replacing &&
			result.status !== "prepared"
		)
			throw new Error(
				`${item.publicationId} must be prepared before superseding ${item.successorOf}`,
			);
		if (
			phase === "activate" &&
			!item.change &&
			!item.replacing &&
			!item.successorOf &&
			!(authorized && result.status === "prepared")
		) {
			// A configuration-only upgrade keeps the catalog binding unchanged.
			// Read its status for the receipt, but never replay activation for the
			// existing publication record.
			if (!started.has(result.status))
				throw new Error(`${item.publicationId} is ${result.status}; resume the same publication after resolving its status`);
			results.push(result);
			continue;
		}
		if (result.status === "prepared" && phase === "activate") {
			// If a write was accepted but the reply disappeared, read the persisted
			// record under the original ID. A future resume uses exactly this ID too.
			for (let waits = 0; result.status === "prepared"; waits++) {
				if (item.successorOf) await verifyPredecessor(item, request);
				let activation: PublicationPhaseResult;
				try {
					activation = await request("activate", item);
				} catch {
					result = requireStatus(await request("status", item));
					break;
				}
				if (!("waitingForWorker" in activation)) {
					result = activation;
					break;
				}
				if (waits === 24)
					throw new Error(
						`Worker has not adopted ${item.publicationId}; resume the same publication after checking readiness`,
					);
				await wait(5000);
				result = requireStatus(await request("status", item));
			}
		}
		if (
			!started.has(result.status) &&
			!(phase === "check" && result.status === "prepared")
		)
			throw new Error(
				`${item.publicationId} is ${result.status}; resume the same publication after resolving its status`,
			);
		results.push(result);
	}
	return results;
}

// The execution key cannot read after expiry. A separately provisioned reader
// may retrieve only an authenticated completion summary for that same record.
export async function publicationControlRequest(
	command: PublicationCommand,
	binding: Pick<TemplatePublicationBindingV1, "publicationId" | "expiresAt">,
	origin: string | URL,
	auth: PublicationAuthentication,
	createTransport: (options: {
		currentKey: CurrentKey;
	}) => PublicationTransport,
	cursor: string | null = null,
	body: unknown = { schemaVersion: 1 },
	signal?: AbortSignal,
) {
	const id = binding.publicationId;
	const read =
		command === "status" ||
		command === "prepared-status" ||
		command === "predecessor-status";
	if (!read && command !== "activate" && command !== "prepare")
		throw new Error("invalid publication operation");
	if (
		cursor !== null &&
		(command !== "predecessor-status" || !cursorPattern.test(cursor))
	)
		throw new Error("invalid publication status cursor");
	const completedOnly =
		command === "status" && Date.parse(binding.expiresAt) <= Date.now();
	const headers = new Headers();
	if (completedOnly)
		headers.set("x-platform-template-publication-completion", "1");
	if (!read) headers.set("content-type", "application/json");
	const currentKey = completedOnly
		? async () => {
				if (!auth.completedStatusReader)
					throw new Error("missing completed status reader");
				return (await auth.completedStatusReader(id)).material;
			}
		: () => auth.currentKey(id);
	const endpoint = new URL(
		`/internal/ops/standard-template-releases/${id}/${read ? "status" : command}-automatic`,
		origin,
	);
	if (cursor !== null) endpoint.searchParams.set("cursor", cursor);
	const response = await createTransport({ currentKey }).request(
		new Request(endpoint, {
			method: read ? "GET" : "POST",
			headers,
			redirect: "error",
			// A caller's deadline (the preparation wait) also ends the request.
			signal: signal
				? AbortSignal.any([AbortSignal.timeout(30_000), signal])
				: AbortSignal.timeout(30_000),
			body: read ? undefined : JSON.stringify(body),
		}),
	);
	return { response, completedOnly };
}

export function publicationPhaseRequest({
	config,
	publicationFetch,
	createTransport,
	parseStatus,
	deployment,
}: PublicationPhaseOptions): PhaseRequest {
	return async (command, item, cursor, signal) => {
		const successor = await config.loadBinding(item.publicationId);
		// Workflow Spec §10.3.3: the API fixes a derived binding's validation and predecessor when it prepares.
		const fixed = "authority" in successor ? undefined : successor;
		if (
			successor.publicationId !== item.publicationId ||
			successor.templateId !== item.templateId ||
			successor.catalogRevision !== item.catalogRevision ||
			successor.targetImageDigest !== item.imageDigest ||
			successor.deploymentRef !== item.deploymentRef ||
			(item.validationRef !== undefined && fixed && fixed.validationRef !== item.validationRef) ||
			(item.expectedPreviousPublicationId !== undefined && fixed &&
				fixed.expectedPreviousPublicationId !==
					item.expectedPreviousPublicationId)
		)
			throw new Error("mounted publication does not match Helm target");
		if (command === "binding") {
			// Without a record this deploy prepares the ID, which needs a binding derived from the standing identity.
			if (!("authority" in successor))
				throw new Error("mounted publication is not derived by the deployment");
			if (!(Date.parse(successor.expiresAt) > Date.now()))
				throw new Error("mounted publication authorization expired");
			return { bound: true };
		}
		if (command === "prepare" && (!deployment || !("authority" in successor)))
			throw new Error("only the deploy executor prepares a deployment-derived publication");
		let binding: Pick<TemplatePublicationBindingV1, "publicationId" | "expiresAt"> = successor;
		if (
			item.successorOf &&
			(command === "predecessor-status" || command === "activate")
		) {
			const predecessor = await config.loadBinding(item.successorOf);
			if (
				!fixed ||
				"authority" in predecessor ||
				predecessor.publicationId !== item.successorOf ||
				fixed.expectedPreviousPublicationId !== item.successorOf ||
				(
					[
						"schemaVersion",
						"deploymentRef",
						"catalogRevision",
						"templateId",
						"targetImageDigest",
						"validationRef",
						"servicePrincipalRef",
						"authorizationRevision",
						"expiresAt",
						"operatorIds",
					] as const
				).some((key) => !isDeepStrictEqual(predecessor[key], fixed[key])) ||
				!(Date.parse(predecessor.expiresAt) > Date.now())
			)
				throw new Error(
					"mounted successor differs from original publication authority",
				);
			if (command === "predecessor-status") binding = predecessor;
		}
		const origin = new URL(item.origin ?? "");
		if (
			origin.protocol !== "https:" ||
			origin.username ||
			origin.password ||
			origin.pathname !== "/" ||
			origin.search ||
			origin.hash
		)
			throw new Error("invalid publication origin");
		const read = command !== "activate" && command !== "prepare";
		const send = await publicationFetch?.(origin);
		const { response, completedOnly } = await publicationControlRequest(
			command,
			binding,
			origin,
			config.serviceAuthentication,
			(options) => createTransport({ ...options, fetch: send }),
			cursor,
			command === "prepare" ? { schemaVersion: 1, deployment } : undefined,
			signal,
		);
		if (
			command === "activate" &&
			response.status === 409 &&
			response.headers.get("retry-after") === "5"
		) {
			await response.body?.cancel();
			return { waitingForWorker: true };
		}
		if (response.status !== (read ? 200 : 202))
			throw new Error("protected API refused the operation");
		const reader = response.body?.getReader();
		if (!reader) throw new Error("missing publication status");
		const chunks = [];
		let length = 0;
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			length += value.length;
			if (length > 1_048_576) {
				await reader.cancel();
				throw new Error("oversize publication status");
			}
			chunks.push(value);
		}
		const result = parseStatus(
			JSON.parse(Buffer.concat(chunks).toString("utf8")),
		);
		if (
			result.publicationId !== binding.publicationId ||
			(completedOnly &&
				(result.status !== "completed" ||
					result.targets.length ||
					result.nextCursor !== null))
		)
			throw new Error("unexpected publication status");
		if (command === "predecessor-status") return result;
		return {
			publicationId: result.publicationId,
			status: result.status,
			counts: result.counts,
		};
	};
}
function readRenderedPolicy(manifest: string): PublicationPolicy | null {
	const matches = [
		...manifest.matchAll(
			/^    agent-infra\.agora\.io\/template-publication-config: "([A-Za-z0-9+/=]+)"$/gmu,
		),
	];
	if (matches.length > 1) throw new Error("ambiguous publication policy");
	if (!matches.length) return null;
	const policy = JSON.parse(Buffer.from(matches[0][1], "base64").toString("utf8"));
	if (typeof policy?.enabled !== "boolean")
		throw new Error("invalid rendered publication policy");
	return policy;
}

export function renderedPolicy(manifest: string): PublicationPolicy {
	return readRenderedPolicy(manifest) ?? { enabled: false };
}

export function selectPublicationPlan(plan: PublicationPlanItem[], publicationId: string | undefined) {
	if (!publicationId) return plan;
	const selected = plan.find(item => item.publicationId === publicationId);
	if (!selected) throw new Error("publication ID is not selected by the deployed Helm revision");
	return [selected];
}

export function publicationPlanForRender(current: HelmValues | null, desired: HelmValues, manifest: string) {
	const slots = [...manifest.matchAll(/^    agent-infra\.agora\.io\/template-publication-slot: "(p[1-5])"$/gmu)];
	if (slots.length > 1) throw new Error("ambiguous rendered publication slot");
	return publicationPlan(current, desired, false, readRenderedPolicy(manifest), slots[0]?.[1]);
}

if (process.argv[1] === "-") {
	try {
		const [phase, raw] = process.argv.slice(2);
		// Sign and parse inside the API container. The host sees only the aggregate.
		const configurationModule = "/app/deployment/template-publication.mjs";
		const coreModule = "@agent-infra/platform-core";
		const contractsModule = "@agent-infra/contracts/pilot";
		const {
			createApiPublicationConfiguration,
			publicationFetch,
		}: {
			createApiPublicationConfiguration: () => PublicationPhaseOptions["config"];
			publicationFetch?: PublicationPhaseOptions["publicationFetch"];
		} = await import(configurationModule);
		const {
			createTemplatePublicationServiceTransportV1,
		}: {
			createTemplatePublicationServiceTransportV1: PublicationPhaseOptions["createTransport"];
		} = await import(coreModule);
		const {
			TemplatePublicationStatusV1Schema,
		}: {
			TemplatePublicationStatusV1Schema: {
				parse: PublicationPhaseOptions["parseStatus"];
			};
		} = await import(contractsModule);
		const request = publicationPhaseRequest({
			config: createApiPublicationConfiguration(),
			publicationFetch,
			createTransport: createTemplatePublicationServiceTransportV1,
			parseStatus: (payload) =>
				TemplatePublicationStatusV1Schema.parse(payload),
		});
		const results = await runPublicationPhase(
			phase,
			JSON.parse(raw),
			async (op, item, cursor) => {
				try {
					return await request(op, item, cursor);
				} catch {
					throw new Error(
						`cannot ${op} ${item.publicationId}; verify its prepared record, mounted binding and protected API`,
					);
				}
			},
		);
		console.log(JSON.stringify(results));
	} catch (error) {
		console.error(
			error instanceof SyntaxError
				? "invalid publication plan"
				: error instanceof Error
					? error.message
					: "publication phase failed",
		);
		process.exitCode = 1;
	}
} else if (
	process.argv[1] &&
	import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href
) {
	try {
		const [source, target, action, argument] = process.argv.slice(2);
		const read = (filename: string): HelmValues | null =>
			JSON.parse(readFileSync(filename, "utf8"));
		if (!source || !target) throw new Error("publication values are required");
		if (source === "verify-live") {
			if (!action) throw new Error("publication plan is required");
			const live = read(target);
			if (!live) throw new Error("deployed publication values are required");
			const actual = publicationPlan(live, live);
			const wantedPlan: PublicationPlanItem[] = JSON.parse(action);
			for (const wanted of wantedPlan.filter((item) => !item.retiring)) {
				const same = actual.find(
					(item) => item.templateId === wanted.templateId,
				);
				if (
					!same ||
					(
						[
							"publicationId",
							"imageDigest",
							"catalogRevision",
							"deploymentRef",
							"origin",
							"successorOf",
						] as const
					).some((key) => same[key] !== wanted[key])
				)
					throw new Error("deployed catalog differs from prepared publication");
			}
			process.exit(0);
		}
		const desired = read(target);
		if (!desired) throw new Error("desired publication values are required");
		if (action === "deploy" && !argument)
			throw new Error("rendered publication manifest is required");
		const plan = action === "deploy"
			? publicationPlanForRender(read(source), desired, readFileSync(argument!, "utf8"))
			: publicationPlan(read(source), desired, action === "rollback");
		if (action === "select") {
			console.log(JSON.stringify(selectPublicationPlan(plan, argument)));
		} else {
			console.log(
				JSON.stringify(
					action === "rollback" ? plan.filter((item) => item.retiring) : plan,
				),
			);
		}
	} catch (error) {
		// A JSON parse error can include configuration bytes.
		console.error(
			error instanceof SyntaxError
				? "cannot parse catalog values"
				: error instanceof Error
					? error.message
					: "publication operation failed",
		);
		process.exitCode = 1;
	}
}
