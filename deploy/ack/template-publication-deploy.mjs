// Plan from the installation's previous and proposed Helm values. Only the compact
// non-secret plan is sent to the control process inside the API container.
import { readFileSync, realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { setTimeout as sleep } from "node:timers/promises";

const templateIds = ["claude", "codex", "opencode", "pi"];
const publicationIdPattern = /^(?!\.{1,2}$)[A-Za-z0-9._~-]{1,128}$/u;
const cursorPattern = /^target-[a-f0-9]{64}$/u;

function catalog(values, templateId, expectedDigest) {
	const raw =
		values.configuration?.api?.[`template-validation-${templateId}.json`];
	const validation =
		raw && JSON.parse(Buffer.from(raw, "base64").toString("utf8"));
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
function officialDigest(values, templateId) {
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
	if (!/^sha256:[0-9a-f]{64}$/u.test(digest))
		throw new Error(`cannot establish official catalog for ${templateId}`);
	return digest;
}

export function publicationPlan(current, target, rollback = false) {
	const before = current?.automaticTemplatePublication;
	const after = target.automaticTemplatePublication;
	const previousIds = before?.publicationIds ?? {};
	const stagedIds = before?.bootstrapPrepareIds ?? {};
	const ids = after?.publicationIds ?? {};
	const previousSuccessors = before?.successorOf ?? {};
	const successors = after?.successorOf ?? {};
	if (
		Object.entries(successors).some(
			([templateId, predecessor]) =>
				!templateIds.includes(templateId) ||
				!ids[templateId] ||
				!publicationIdPattern.test(predecessor) ||
				Object.values(ids).includes(predecessor),
		)
	)
		throw new Error("invalid predecessor IDs");
	if (
		new Set(Object.values(ids)).size !== Object.keys(ids).length ||
		Object.entries(ids).some(
			([key, id]) =>
				!templateIds.includes(key) || !publicationIdPattern.test(id),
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
				origin: after.origin,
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
				origin: before.origin,
				retiring: true,
			});
	}
	return plan;
}

const started = new Set(["active", "partial", "completed"]);

async function verifyPredecessor(item, request) {
	const invalid = () =>
		new Error(
			`${item.successorOf} lacks complete pre-commit not_admitted evidence`,
		);
	const agents = new Set();
	let expectedCount;
	let cursor = null;
	do {
		const result = await request("predecessor-status", item, cursor);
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
export async function runPublicationPhase(phase, plan, request, wait = sleep) {
	if (!["check", "activate", "status"].includes(phase))
		throw new Error("invalid publication phase");
	const results = [];
	for (const item of plan) {
		if (item.retiring && phase === "activate") continue;
		let result = await request(
			phase === "check" && (item.change || item.replacing)
				? "prepared-status"
				: "status",
			item,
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
		if (item.successorOf && result.status === "prepared")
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
		if (result.status === "prepared" && phase === "activate") {
			// If a write was accepted but the reply disappeared, read the persisted
			// record under the original ID. A future resume uses exactly this ID too.
			for (let waits = 0; result.status === "prepared"; waits++) {
				try {
					result = await request("activate", item);
				} catch {
					result = await request("status", item);
					break;
				}
				if (!result.waitingForWorker) break;
				if (waits === 24)
					throw new Error(
						`Worker has not adopted ${item.publicationId}; resume the same publication after checking readiness`,
					);
				await wait(5000);
				result = await request("status", item);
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
	command,
	binding,
	origin,
	auth,
	createTransport,
	cursor = null,
) {
	const id = binding.publicationId;
	const read =
		command === "status" ||
		command === "prepared-status" ||
		command === "predecessor-status";
	if (!read && command !== "activate")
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
		? async () => (await auth.completedStatusReader(id)).material
		: () => auth.currentKey(id);
	const endpoint = new URL(
		`/internal/ops/standard-template-releases/${id}/${read ? "status" : "activate"}-automatic`,
		origin,
	);
	if (cursor !== null) endpoint.searchParams.set("cursor", cursor);
	const response = await createTransport({ currentKey }).request(
		new Request(endpoint, {
			method: read ? "GET" : "POST",
			headers,
			redirect: "error",
			signal: AbortSignal.timeout(30_000),
			body: read ? undefined : JSON.stringify({ schemaVersion: 1 }),
		}),
	);
	return { response, completedOnly };
}

export function publicationPhaseRequest({
	config,
	publicationFetch,
	createTransport,
	parseStatus,
}) {
	return async (command, item, cursor) => {
		const successor = await config.loadBinding(item.publicationId);
		if (
			successor.publicationId !== item.publicationId ||
			successor.templateId !== item.templateId ||
			successor.catalogRevision !== item.catalogRevision ||
			successor.targetImageDigest !== item.imageDigest ||
			successor.deploymentRef !== item.deploymentRef ||
			(item.expectedPreviousPublicationId &&
				successor.expectedPreviousPublicationId !==
					item.expectedPreviousPublicationId)
		)
			throw new Error("mounted publication does not match Helm target");
		let binding = successor;
		if (
			item.successorOf &&
			(command === "predecessor-status" || command === "activate")
		) {
			const predecessor = await config.loadBinding(item.successorOf);
			if (
				predecessor.publicationId !== item.successorOf ||
				successor.expectedPreviousPublicationId !== item.successorOf ||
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
				].some((key) => !isDeepStrictEqual(predecessor[key], successor[key])) ||
				!(Date.parse(predecessor.expiresAt) > Date.now())
			)
				throw new Error(
					"mounted successor differs from original publication authority",
				);
			if (command === "predecessor-status") binding = predecessor;
		}
		const origin = new URL(item.origin);
		if (
			origin.protocol !== "https:" ||
			origin.username ||
			origin.password ||
			origin.pathname !== "/" ||
			origin.search ||
			origin.hash
		)
			throw new Error("invalid publication origin");
		const read = command !== "activate";
		const send = await publicationFetch?.(origin);
		const { response, completedOnly } = await publicationControlRequest(
			command,
			binding,
			origin,
			config.serviceAuthentication,
			(options) => createTransport({ ...options, fetch: send }),
			cursor,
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
export function renderedPolicy(manifest) {
	const matches = [
		...manifest.matchAll(
			/^    agent-infra\.agora\.io\/template-publication-config: "([A-Za-z0-9+/=]+)"$/gmu,
		),
	];
	if (matches.length > 1) throw new Error("ambiguous publication policy");
	return matches.length
		? JSON.parse(Buffer.from(matches[0][1], "base64").toString("utf8"))
		: { enabled: false };
}

if (process.argv[1] === "-") {
	try {
		const [phase, raw] = process.argv.slice(2);
		// Sign and parse inside the API container. The host sees only the aggregate.
		const { createApiPublicationConfiguration, publicationFetch } =
			await import("/app/deployment/template-publication.mjs");
		const { createTemplatePublicationServiceTransportV1 } = await import(
			"@agent-infra/platform-core"
		);
		const { TemplatePublicationStatusV1Schema } = await import(
			"@agent-infra/contracts/pilot"
		);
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
			error instanceof SyntaxError ? "invalid publication plan" : error.message,
		);
		process.exitCode = 1;
	}
} else if (
	process.argv[1] &&
	import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href
) {
	try {
		const [source, target, action, argument] = process.argv.slice(2);
		const read = (filename) => JSON.parse(readFileSync(filename, "utf8"));
		if (source === "verify-live") {
			const live = read(target);
			const actual = publicationPlan(live, live);
			for (const wanted of JSON.parse(action).filter(
				(item) => !item.retiring,
			)) {
				const same = actual.find(
					(item) => item.templateId === wanted.templateId,
				);
				if (
					!same ||
					[
						"publicationId",
						"imageDigest",
						"catalogRevision",
						"deploymentRef",
						"origin",
						"successorOf",
					].some((key) => same[key] !== wanted[key])
				)
					throw new Error("deployed catalog differs from prepared publication");
			}
			process.exit(0);
		}
		const desired = read(target);
		if (action === "deploy")
			desired.automaticTemplatePublication = renderedPolicy(
				readFileSync(argument, "utf8"),
			);
		const plan = publicationPlan(read(source), desired, action === "rollback");
		if (action === "select" && argument) {
			const selected = plan.find((item) => item.publicationId === argument);
			if (!selected)
				throw new Error(
					"publication ID is not selected by the deployed Helm revision",
				);
			console.log(JSON.stringify([selected]));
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
				: error.message,
		);
		process.exitCode = 1;
	}
}
