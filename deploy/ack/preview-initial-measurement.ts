import assert from "node:assert/strict";
import { fork, type ChildProcess } from "node:child_process";
import { createHash, createPublicKey, type KeyObject, randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { isAsyncFunction, isPromise } from "node:util/types";
import type { RuntimeEventReplayResponseV4, RuntimeOperationFactV2, RuntimeOperationResponseV4, RuntimeSubmitTurnRequestV4, RuntimeSubmitTurnTransportV4 } from "../../packages/contracts/src/runtime/index.ts";
import { trialUseUntil, type P3Scope } from "./preview-p3-scope.ts";
import { initialTrialReference, renewedEvidenceFile } from "./preview-initial-evidence.ts";
import { privateBytesSync } from "./private-input.ts";
import { preflightDiagnosticMaxLength, readPreviewPreflightFailure } from "./template-preflight-failure-codes.mjs";

const drift = "PREFLIGHT_NETWORK_DRIFT";
const hash = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");

// Only the writer has the original in-memory batch key. Never derive the
// expected value from a prepared Job, an App render or the live Pod.
export function initialMeasurement(publicKey: KeyObject) {
	assert(publicKey.type === "public" && publicKey.asymmetricKeyType === "ed25519", drift);
	return { measureId: randomUUID(), grantPublicKeySha256: hash(publicKey.export({ type: "spki", format: "pem" })) };
}

export type InitialMeasurement = ReturnType<typeof initialMeasurement>;

// Reserve the V4 Execution from the writer's one existing nonce. Even if the
// runner disappears, only that Execution can belong to this measurement.
// The Driver assigns its own operationRef and attemptRef later.
export function initialExecutionId(measurement: InitialMeasurement) {
	checkInitialMeasurement(measurement);
	return "template-validation-" + measurement.measureId;
}

// The deploy writer already shares its private append-only command log
// with the preflight processes. Preserve observations while their original
// owners are alive. Nothing reads these diagnostics to allow a submission.
function appendObservation(measurement: InitialMeasurement, grantFile: string, detail: string) {
	const file = process.env.AGENT_INFRA_PREVIEW_LOG_FILE;
	if (!file) return;
	try {
		const work = dirname(file);
		if (!isAbsolute(file) || file !== join(work, "command.log") || realpathSync(file) !== file ||
			!["", "claude-paseo", "paseo-stdio"].some(stage =>
				grantFile === join(work, "preview-template-preflight-p3", stage, "grant.pem"))) return;
		const fd = openSync(file, constants.O_WRONLY | constants.O_APPEND | constants.O_NOFOLLOW | constants.O_NONBLOCK);
		try {
			const stat = fstatSync(fd);
			if (stat.isFile() && stat.nlink === 1 && stat.uid === process.getuid?.() && !(stat.mode & 0o077))
				writeFileSync(fd, "initial-preflight executionSha256=" + hash(initialExecutionId(measurement)) + " " + detail + "\n");
		} finally {
			closeSync(fd);
		}
	} catch {
		// An unavailable log cannot replace the original rejection or interrupt cleanup.
	}
}

type InitialSubmission = {
	job: { templateId: string; modelId: string; runtimeConfigVersion: string; transport?: string;
		validationContext: { clusterUid: string; namespaceUid: string; installationId: string } };
	window: { check(): void; reviewed?: P3Scope; named?: true };
	claims: { grantId: string; requestDigest: string; issuedAt: number; expiresAt: number };
	send(body: RuntimeSubmitTurnTransportV4, trialExpiresAt: number): Promise<unknown>;
};

type TrialMaterial = ReturnType<typeof import("./preview-deploy-materials.ts").readInitialTrialMaterial>;
export type InitialTrialJob = InitialSubmission["job"] & { modelOptionId: string; reasoningLevel: string };
const unavailable = "PREVIEW_MODEL_AUTHORIZATION_UNAVAILABLE";

// Only a protected, freshly verified package can supply the comparison
// digest. No parent process can select this value for the runner.
async function trialReader(reviewed?: P3Scope) {
	const { readInitialTrialMaterial } = await import("./preview-deploy-materials.ts");
	if (!reviewed) return (directory: string) => readInitialTrialMaterial(directory);
	return (directory: string) => readInitialTrialMaterial(directory, initialTrialReference(reviewed, directory));
}

// A named deployment has its own package. Read versions from the
// existing protected projection, never from the Job or the provider's
// report. These are comparison inputs, not evidence of an entitlement.
function namedVersions(materials: string, context: InitialSubmission["job"]["validationContext"]) {
	const environment = join(materials, "../../environments/p3");
	const version = (file: string) => {
		const value = JSON.parse(privateBytesSync(join(environment, file)).toString());
		assert(value.schemaVersion === 1 && value.slot === "p3" && value.namespace === "agent-infra-preview-p3" &&
			value.namespaceUid === context.namespaceUid && value.installationId === context.installationId &&
			typeof value.version === "string" && value.version);
		return value;
	};
	const configuration = version("configuration-version.json");
	const material = version("deploy-materials.json");
	assert(configuration.version === process.env.PREVIEW_CONFIGURATION_VERSION &&
		material.files["material/relay-key"] === "text");
	return { configurationVersion: configuration.version, materialVersion: material.version };
}

// The sealed selection or verified Job identifies the entry, never the issuer or payer.
// Count matches before checking any other field, including receiver availability.
function trialBinding(material: TrialMaterial, directory: string, job: InitialSubmission["job"],
	selection: Pick<InitialTrialJob, "modelOptionId" | "reasoningLevel">, reviewed?: P3Scope) {
	const { templateId, modelId, runtimeConfigVersion } = job;
	const { modelOptionId, reasoningLevel } = selection;
	// Apply has no measurement Job. Only the checked role declarations
	// can establish its transport. Later consumers check the actual Job.
	if (material.nativeOnly) assert(reviewed?.action === "apply"
		? initialTrialReference(reviewed, directory)
		: reviewed?.action === "model" && job.transport === undefined);
	if (reviewed?.measurement) assert(material.nativeOnly);
	const matches = reviewed ? material.scope?.filter(item => item.issued?.templateId === templateId) : [material];
	assert(matches?.length === 1);
	const binding = matches[0]!;
	const { issued } = binding;
	assert(issued && typeof issued.subject === "string" && issued.subject.trim() &&
		typeof issued.payer === "string" && issued.payer.trim() &&
		typeof issued.keyVersion === "string" && issued.keyVersion.trim());
	const { clusterUid, namespaceUid, installationId } = job.validationContext;
	const { configurationVersion, materialVersion } = reviewed ?? namedVersions(directory, job.validationContext);
	const { validFrom, expiresAt, keyVersion, subject, payer, keySha256 } = issued;
	trialUseUntil(reviewed, issued);
	assert(typeof keySha256 === "string" && /^[a-f0-9]{64}$/u.test(keySha256) &&
		isDeepStrictEqual(issued, {
			reference: "material/relay-key", configurationVersion, materialVersion, clusterUid, namespaceUid, installationId,
			templateId, modelId, modelOptionId, runtimeConfigVersion, reasoningLevel,
			purpose: "isolated-template-validation", subject, payer, keyVersion, keySha256, validFrom, expiresAt,
		}));
	return { issued: { ...issued }, binding };
}

// Match every original exactly once, independent of supply order. The
// caller decides which templates still need a current validity check.
function checkTrialScope(material: TrialMaterial, issues: ReadonlyMap<string, NonNullable<TrialMaterial["issued"]>>) {
	const unmatched = new Map(issues);
	assert(material.scope);
	for (const { issued } of material.scope) {
		assert(issued && isDeepStrictEqual(unmatched.get(issued.templateId), issued));
		unmatched.delete(issued.templateId);
	}
	assert(unmatched.size === 0);
}

// Apply only knows the original four issuances. Hold on to this one
// response for local rechecks. Neither readKey nor a Turn receiver is
// part of this decision. Measurement still obtains its own current scope.
export async function checkInitialTrialSupply(directory: string, reviewed: P3Scope, settings: string,
	validationContext: InitialTrialJob["validationContext"]) {
	try {
		const readInitialTrialMaterial = await trialReader(reviewed);
		const material = readInitialTrialMaterial(directory);
		const ids = ["codex", "claude", "opencode", "pi"];
		assert(reviewed.action === "apply" && Array.isArray(material.scope) && material.scope.length === ids.length);
		const selection = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(settings, "base64")));
		assert(selection.schemaVersion === 1);
		const originals = new Map(ids.map(templateId => {
			const { modelId, modelOptionId, reasoningLevel, runtimeConfigVersion } = selection.templates[templateId];
			assert([modelId, modelOptionId, reasoningLevel, runtimeConfigVersion].every(field => typeof field === "string" && field));
			const job = { templateId, modelId, modelOptionId, reasoningLevel, runtimeConfigVersion, validationContext };
			return [templateId, trialBinding(material, directory, job, job, reviewed).issued] as const;
		}));
		// One immutable projection cannot satisfy two different credential
		// digests. Agreement here still leaves the actual Key check to launch.
		assert(new Set([...originals.values()].map(issue => issue.keySha256)).size === 1);
		const check = () => {
			try {
				checkTrialScope(material, originals);
				for (const issued of originals.values()) trialUseUntil(reviewed, issued);
			} catch { throw new Error(unavailable); }
		};
		check();
		return check;
	} catch { throw new Error(unavailable); }
}

// Check all known entries before preparation opens any credential. Keep
// the comparison in this writer only. No intent or admission exists yet.
export async function initialTrialBatch(directory: string, jobs: ReadonlyMap<string, InitialTrialJob>, reviewed: P3Scope) {
	try {
		const readInitialTrialMaterial = await trialReader(reviewed);
		const original = readInitialTrialMaterial(directory);
		assert(original.scope?.length === jobs.size);
		const issues = new Map([...jobs].map(([id, job]) => {
			assert(id === job.templateId && reviewed.action === "model");
			return [id, trialBinding(original, directory, job, job, reviewed).issued] as const;
		}));
		return (job: InitialTrialJob, current: { readonly keySha256: string } | void) => {
			try {
				const material = readInitialTrialMaterial(directory);
				// A completed template may have expired since the batch check.
				checkTrialScope(material, issues);
				const { issued } = trialBinding(material, directory, job, job, reviewed);
				assert(current && current.keySha256 === issued.keySha256);
			} catch { throw new Error(unavailable); }
		};
	} catch { throw new Error(unavailable); }
}

type TrialReceiver = NonNullable<TrialMaterial["receiver"]>;
type TrialTurn = Parameters<TrialReceiver["admit"]>[0];
type TrialLookup = Readonly<Pick<NonNullable<TrialMaterial["issued"]>,
	"clusterUid" | "namespaceUid" | "installationId" | "configurationVersion" | "materialVersion" | "templateId">>;
export type InitialTrialAdmission = (lookup: TrialLookup & TrialTurn, deliver: Parameters<TrialReceiver["admit"]>[1]) => void;

// When present, the receiver owns the function. Its decision cannot
// arrive as data in a Job, a parent message or a material file.
type Connection = { measurement: InitialMeasurement; admit: InitialTrialAdmission; intentSha256?: string };
let connection: Connection | "closed" | undefined;
export function provideInitialTrialAdmission(measurement: InitialMeasurement, admit: InitialTrialAdmission) {
	const first = connection === undefined;
	connection = "closed";
	assert(first && process.connected && typeof admit === "function" && !isAsyncFunction(admit), unavailable);
	checkInitialMeasurement(measurement);
	connection = { measurement: { ...measurement }, admit };
	return () => { connection = "closed"; };
}

// Called only after the runner verifies the actual signer, intent and
// egress. A source offered at startup cannot submit a Turn on its own.
export function connectInitialTrialReceiver(measurement: InitialMeasurement, intentSha256: string) {
	const source = connection;
	if (!source) return; // Existing per-issuance receivers are checked at submission.
	connection = "closed";
	assert(source !== "closed" && process.connected && !source.intentSha256 &&
		/^[a-f0-9]{64}$/u.test(intentSha256) && isDeepStrictEqual(measurement, source.measurement), unavailable);
	connection = { ...source, intentSha256 };
}

// The signed request binds the temporary application to its Agent. It
// cannot nominate a payer, issue a credential or lift a revocation.
export async function submitInitialTurn(measurement: InitialMeasurement, grantFile: string, intentSha256: string, modelConfig: string,
	request: RuntimeSubmitTurnRequestV4, { job, window, claims, send }: InitialSubmission) {
	assert(request.executionId === initialExecutionId(measurement), drift);
	// Freeze the source before the first asynchronous read. Registration
	// during projection cannot turn an unbound attempt into an approval.
	const current = window.reviewed ? connection : undefined;
	if (window.reviewed && !current) connection = "closed";
	let response: Promise<unknown> | undefined;
	try {
		const { reviewed } = window;
		const evidence = process.env.AGENT_INFRA_NETWORKPOLICY_EVIDENCE_FILE;
		assert(typeof evidence === "string" && (evidence.endsWith("/.secrets/p3/evidence.json") ||
			reviewed?.measurement && evidence.endsWith("/"+renewedEvidenceFile)) &&
			(window.named ? !reviewed : reviewed?.action === "model"));
		const readInitialTrialMaterial = await trialReader(reviewed);
		const { validateRuntimePrivateRelayKeyFieldV1 } = await import("../../packages/contracts/src/runtime/index.ts");
		const { schemaVersion, grant: _grant, input: _input, selection, ...frozen } = request;
		const { principal, executionSource, channelId, agentId, keyBinding, executionId } = frozen;
		assert(schemaVersion === 4 && executionSource === "eval" && channelId === "isolated-template-validation" &&
			principal.kind === "application" && keyBinding.purpose === "agent-default" && keyBinding.subjectId === agentId);
		window.check();
		const directory = dirname(evidence);
		const material = readInitialTrialMaterial(directory);
		const { issued, binding: { receiver: original } } = trialBinding(material, directory, job, selection, reviewed);
		const { keySha256 } = issued;
		const expiresAt = trialUseUntil(reviewed, issued);
		const { grantId, requestDigest } = claims;
		assert(current !== "closed" && (!current || current.intentSha256 === intentSha256));
		const checkCurrent = () => {
			window.check();
			if (current) assert(current === connection);
			if (current || material.nativeOnly) assert(process.connected);
			const now = Date.now();
			assert(trialUseUntil(reviewed, issued) === expiresAt && claims.issuedAt <= now && now < claims.expiresAt);
		};
		const submit = () => {
			checkCurrent();
			const relayKey = material.readKey();
			assert(hash(relayKey) === keySha256);
			const privateKeyField = validateRuntimePrivateRelayKeyFieldV1({
				schemaVersion: 1, context: { ...frozen, grantId, requestDigest }, keyDelivery: { relayKey },
			}, { request, grantId, requestDigest });
			checkCurrent();
			return send({ businessRequest: request, privateKeyField }, expiresAt);
		};
		// Only the reviewed install pins the four Native issuances in this
		// runner's package. Never fall back here after a receiver refusal.
		if (material.nativeOnly && !current && !original) {
			assert(reviewed?.action === "model" && initialTrialReference(reviewed, directory) &&
				/^[a-f0-9]{64}$/u.test(intentSha256));
			return submit();
		}
		const receiver: TrialReceiver | undefined = current ? {
			admit(turn, deliver) {
				assert(!original && job.transport === undefined && isDeepStrictEqual(current.measurement, measurement));
				checkCurrent();
				// Supply only lookup fields. The receiver must independently
				// establish the account, model, key version, use and validity.
				const { clusterUid, namespaceUid, installationId, configurationVersion, materialVersion, templateId } = issued;
				const result: unknown = current.admit(Object.freeze({ clusterUid, namespaceUid, installationId,
					configurationVersion, materialVersion, templateId, ...turn }), deliver);
				// A regular function can also return a Promise. Never await
				// it or let a late rejection terminate the runner and lose
				// the original Host response after a synchronous handoff.
				if (isPromise(result)) void result.catch(() => undefined);
				assert(result === undefined);
			},
		} : original;
		assert(receiver);
		const turn = Object.freeze({ intentSha256, principalId: principal.id, agentId, executionId });
		const expected = { ...issued, ...turn, revoked: false };
		let open = true;
		try {
			receiver.admit(turn, live => {
				assert(open);
				open = false;
				assert(isDeepStrictEqual(live, expected));
				response = submit();
			});
		} finally { open = false; }
		assert(response);
	} catch {
		// If delivery started, preserve the original answer or uncertainty.
		// A later receiver failure must never be interpreted as not sent.
		if (response) return response;
		appendObservation(measurement, grantFile, "PREVIEW_MODEL_AUTHORIZATION_UNAVAILABLE intentSha256=" + intentSha256 +
			" modelConfigSha256=" + hash(modelConfig));
		throw new Error(unavailable);
	} finally {
		if (window.reviewed) connection = "closed";
	}
	// No retry. Once handed off, a missing answer is not an authority
	// rejection. Keep the original intent for reconciliation and cleanup.
	return response;
}

export function noteInitialProjection(measurement: InitialMeasurement, grantFile: string,
	hashes: { intentSha256: string; checkpointSha256: string; rawSha256: string }) {
	appendObservation(measurement, grantFile, "before-projection " + JSON.stringify(hashes));
}

type ModelFact = Extract<RuntimeOperationFactV2, { kind: "model" }>;
type Operation = { operationSha256: string; attemptSha256: string; usage: NonNullable<ModelFact["usage"]> | "unreported" };
type ResultBinding = { executionId: string; intentSha256: string; hostSessionRefSha256: string };

// Commit the actual completed facts in the private raw receipt before
// projection. The public candidate and the App's receipt stay unchanged.
function resultHash(binding: ResultBinding, phase: ModelFact["phase"], op: Operation) {
	return hash(JSON.stringify([binding.executionId, binding.intentSha256, binding.hostSessionRefSha256,
		op.operationSha256, op.attemptSha256, phase, op.usage]));
}

export function initialResultHashes(executionId: string, intentSha256: string, session: string, facts: ModelFact[]) {
	const binding = { executionId, intentSha256, hostSessionRefSha256: hash(session) };
	return facts.map(fact => resultHash(binding, fact.phase, {
		operationSha256: hash(fact.operationRef), attemptSha256: hash(fact.attemptRef), usage: fact.usage ?? "unreported",
	}));
}

// Only after the original Host response, both child returns and cleanup
// have been correlated. The completed model result proves acceptance for
// this operation. Neither it nor its usage reports a monetary settlement.
export function readInitialAccount(turn: ResultBinding & { operations: Operation[] }, index: number,
	raw: { executionId: string; hostSessionRefSha256: string; modelOperationRefs: string[]; initialResultHashes: string[] }) {
	const operation = turn.operations[index];
	assert(operation && raw.executionId === turn.executionId && raw.hostSessionRefSha256 === turn.hostSessionRefSha256 &&
		raw.modelOperationRefs[index] === operation.operationSha256 && Array.isArray(raw.initialResultHashes) &&
		raw.initialResultHashes.length === turn.operations.length &&
		raw.initialResultHashes[index] === resultHash(turn, "completed", operation), drift);
	return { ...operation, result: "completed", fee: "pending" };
}

type OriginalTurn = { frozen: Record<string, unknown>; authorizationRecordId: string; submittedAt: number };

// At the pinned App, OpenCode Native and Paseo use the same provider
// namespace. Pi Paseo reuses the Native profile. Both drivers project the
// native ID into a V2 metadata ID, preserving literal underscores. Never
// recover a configured (or a provider-returned) name from that projection.
export function initialTelemetryModelId({ templateId, modelId }: { templateId: string; modelId: string }) {
	const native = templateId === "opencode" ? "anthropic/" + modelId :
		templateId === "pi" ? "configured/" + modelId : modelId;
	const observed = native.replace(/[^A-Za-z0-9._:-]/g, "_");
	assert(["codex", "claude", "opencode", "pi"].includes(templateId) &&
		/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(modelId) && observed.length <= 128, drift);
	return observed;
}

// Start at the live Turn response. A checkpoint is never an input to the
// event reader. Preserve each observation before a later page or cleanup
// can fail, without persisting the session, model name or response text.
export function observeInitialTurn(job: {
	initialMeasurement: InitialMeasurement; grantPrivateKeyFile: string; outputDirectory: string;
	templateId: string; modelId: string; modelOptionId: string; runtimeConfigVersion: string; reasoningLevel?: string;
}, intentSha256: string, modelConfig: string, original: OriginalTurn, accepted: RuntimeOperationResponseV4) {
	const failure = "TEMPLATE_PREFLIGHT_BINDING_INVALID";
	const executionId = initialExecutionId(job.initialMeasurement);
	assert(/^[a-f0-9]{64}$/u.test(intentSha256) && original.frozen.executionId === executionId &&
		accepted.operationId === executionId && accepted.result.outcome === "accepted", failure);
	const { hostSessionRef } = accepted;
	const checkpointSha256 = hash(JSON.stringify({ ...original, accepted }) + "\n");
	function checkOriginal() {
		assert(hash(privateBytesSync(join(job.outputDirectory, "submit-intent.json"))) === intentSha256 &&
			hash(privateBytesSync(join(job.outputDirectory, "in-flight.json"))) === checkpointSha256, failure);
	}
	const note = (data: object) => appendObservation(job.initialMeasurement, job.grantPrivateKeyFile,
		"runtime " + JSON.stringify({ intentSha256, hostSessionRefSha256: hash(hostSessionRef), ...data }));
	note({ accepted: accepted.result.status, responseSha256: checkpointSha256, modelConfigSha256: hash(modelConfig) });
	const operations = new Map<string, { attempt: string; phase: ModelFact["phase"] }>();
	const completed: Operation[] = [];
	let terminal: string | undefined;
	const active = ["running", "completed"].includes(accepted.result.status);
	function observe(fact: ModelFact, source: "events" | "journal") {
		const { operationRef, attemptRef, phase, model, usage } = fact;
		const prior = operations.get(operationRef);
		assert(model.configVersion === job.runtimeConfigVersion && model.modelOptionId === job.modelOptionId &&
			model.modelId === initialTelemetryModelId(job) && model.reasoningLevel === job.reasoningLevel, failure);
		assert(!prior || (prior.attempt === attemptRef && (prior.phase === "intent" && phase !== "intent" ||
			prior.phase === "started" && phase !== "intent" && phase !== "started")), failure);
		operations.set(operationRef, { attempt: attemptRef, phase });
		if (phase === "completed") completed.push({
			operationSha256: hash(operationRef), attemptSha256: hash(attemptRef), usage: usage ?? "unreported",
		});
		note({ source, operationSha256: hash(operationRef), attemptSha256: hash(attemptRef), phase,
			modelSha256: hash(JSON.stringify(model)), usage: usage ?? "unreported" });
	}
	return {
		checkRead(frozen: Record<string, unknown>, session: string, authorization: string) {
			assert(session === hostSessionRef && authorization === original.authorizationRecordId &&
				isDeepStrictEqual(frozen, original.frozen), failure);
			checkOriginal();
		},
		replay(page: RuntimeEventReplayResponseV4) {
			assert(page.hostSessionRef === hostSessionRef && page.executionId === executionId, failure);
			for (const event of page.events) {
				assert(event.executionId === executionId, failure);
				if (event.type === "operation" && event.payload.kind === "model") {
					assert(!terminal, failure);
					observe(event.payload, "events");
				}
				if (event.type === "completed" || (event.type === "status" && ["failed", "unknown", "cancelled"].includes(event.payload.status))) {
					assert(!terminal || (terminal !== "completed" && terminal === event.payload.status), failure);
					terminal = event.payload.status;
					note({ terminal });
				}
			}
		},
		journal(fact: ModelFact) { observe(fact, "journal"); },
		checkProjection(refs: string[]) {
			checkOriginal();
			assert(active && terminal === "completed" && completed.length && operations.size === completed.length &&
				isDeepStrictEqual(refs, completed.map(item => item.operationSha256)), failure);
			return { executionId, intentSha256, checkpointSha256, hostSessionRefSha256: hash(hostSessionRef),
				operations: completed };
		},
	};
}

// Use the creator's in-memory ledger, not the directory left by a runner.
// In particular, an absent intent does not mean no resources were created.
export function noteInitialResources(measurement: InitialMeasurement, grantFile: string,
	resources: Map<string, { uid: string | null; state: string }>, ledger: string, failure?: string) {
	const states = [];
	// Only retain the existing allowlisted diagnostic, never raw stderr.
	const original = failure && readPreviewPreflightFailure(1, failure + "\n");
	if (original) states.push("stage=" + original.stage, "code=" + original.code);
	for (const kind of ["Pod", "Secret", "PersistentVolumeClaim", "NetworkPolicy", "ServiceAccount"]) {
		const entry = resources.get(kind);
		if (entry && ["create-attempted", "created", "absent", "deleted", "cleanup-unverified"].includes(entry.state))
			states.push(kind + "=" + entry.state + (entry.uid ? ":" + hash(entry.uid) : ""));
	}
	appendObservation(measurement, grantFile, "resourcesSha256=" + hash(ledger) + " " + states.join(" "));
}

export function checkInitialMeasurement(value: InitialMeasurement) {
	assert(value && typeof value.measureId === "string" &&
		/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u.test(value.measureId) &&
		typeof value.grantPublicKeySha256 === "string" && /^[a-f0-9]{64}$/u.test(value.grantPublicKeySha256) &&
		Object.keys(value).length === 2, drift);
}

export function checkInitialSigner(measurement: InitialMeasurement, key: KeyObject) {
	checkInitialMeasurement(measurement);
	assert(key.type === "private" && key.asymmetricKeyType === "ed25519" &&
		hash(createPublicKey(key).export({ type: "spki", format: "pem" })) === measurement.grantPublicKeySha256, drift);
}

type Container = {
	name: string; command?: string[]; args?: string[];
	env?: { name: string; value?: string }[]; envFrom?: unknown[];
};
type Pod = { spec: { containers: Container[] } };

// The fixed App has no dedicated Host. The App render or a replacement
// Pod cannot select another command, protocol or issuer for this batch.
export function checkInitialGrant(measurement: InitialMeasurement, pod: Pod) {
	checkInitialMeasurement(measurement);
	const runtimes = pod.spec.containers.filter(container => container.name === "runtime");
	const runtime = runtimes[0];
	assert(runtimes.length === 1 && runtime && runtime === pod.spec.containers[0] && !runtime.envFrom?.length, drift);
	const literal = (name: string) => {
		const entries = runtime.env?.filter(entry => entry.name === name);
		const value = entries?.[0]?.value;
		assert(entries?.length === 1 && typeof value === "string" && isDeepStrictEqual(entries[0], { name, value }), drift);
		return value;
	};
	assert(literal("AGENT_INFRA_RUNTIME_GRANT_ISSUER") === "ack-template-validation" &&
		literal("AGENT_INFRA_RUNTIME_GRANT_KEY_ID") === "ack-validation-v1" &&
		literal("AGENT_INFRA_RUNTIME_WORKER_ID") === "ack-template-validator" &&
		hash(literal("AGENT_INFRA_RUNTIME_GRANT_PUBLIC_KEY")) === measurement.grantPublicKeySha256, drift);
	assert(runtime.command === undefined && runtime.args === undefined, drift);
}

type Instance = { initialMeasurement: InitialMeasurement; initialPodUid: string; initialContainerId: string };
type RunningPod = Pod & {
	metadata: { uid: string; deletionTimestamp?: string };
	status: { containerStatuses: { name: string; containerID: string; ready: boolean; restartCount: number }[] };
};

export function checkInitialRuntime(job: Instance, pod: RunningPod) {
	checkInitialGrant(job.initialMeasurement, pod);
	const statuses = pod.status?.containerStatuses?.filter(item => item.name === "runtime");
	const runtime = statuses?.[0];
	assert(job.initialPodUid && job.initialContainerId && pod.metadata?.uid === job.initialPodUid && !pod.metadata.deletionTimestamp &&
		statuses?.length === 1 && runtime?.containerID === job.initialContainerId && runtime.ready === true && runtime.restartCount === 0, drift);
}

// The job and the writer's expectation travel separately. The return path
// on the same private pipe cannot authorize a model write.
export async function readInitialMeasurement(job: Buffer): Promise<InitialMeasurement> {
	assert(process.connected && process.send, drift);
	const measurement = await new Promise<InitialMeasurement>((resolve, reject) => {
		const disconnected = () => reject(new Error(drift));
		process.once("disconnect", disconnected);
		process.once("message", value => {
			process.off("disconnect", disconnected);
			resolve(value as InitialMeasurement);
		});
		process.send!(hash(job), (error: Error | null) => { if (error) disconnected(); });
	});
	checkInitialMeasurement(measurement);
	return measurement;
}

// The first frame is the existing job or Pod handshake. Only the child
// that received this parent's start signal may return one result. A send
// callback does not prove the peer read the digest. Require the matching
// acknowledgement back on this pipe and drain until close for duplicates.
export function initialResultChannel(child: ChildProcess, stopInvalidOuterFrame?: () => void) {
	let frames = 0;
	let started = false;
	let result: unknown;
	let acknowledgement: string | undefined;
	let confirmed = false;
	child.on("message", message => {
		if (++frames === 1) return;
		if (frames === 3 && acknowledgement && message === acknowledgement) {
			confirmed = true;
			return;
		}
		if (!started || frames !== 2 || !child.connected) return;
		// A repeated handshake or incomplete report must not elicit a
		// second send from the writer. Check the envelope here and verify
		// its contents against the originals after close.
		if (stopInvalidOuterFrame && (!message || typeof message !== "object" ||
			!["turn", "cleanup", "preflightSha256", "capacitySha256"].every(key => Object.hasOwn(message, key))))
			return stopInvalidOuterFrame();
		// Let the runner close its own pipe so the creator can finish cleanup.
		// Extra frames invalidate afterClose().
		if (message && typeof message === "object") {
			result = message;
			acknowledgement = randomUUID();
		}
		child.send(acknowledgement ? [hash(JSON.stringify(message)), acknowledgement] : "invalid", error => {
			if (error) result = undefined;
		});
	});
	return {
		start() {
			assert(frames === 1 && !started && child.connected, drift);
			started = true;
		},
		afterClose() {
			return frames === 3 && confirmed ? result : undefined;
		},
	};
}

export async function sendInitialResult(result: object) {
	assert(process.connected && process.send, drift);
	const expected = hash(JSON.stringify(result));
	await new Promise<void>((resolve, reject) => {
		const disconnected = () => reject(new Error(drift));
		process.once("disconnect", disconnected);
		process.once("message", value => {
			process.off("disconnect", disconnected);
			if (!Array.isArray(value) || value.length !== 2 || value[0] !== expected ||
				typeof value[1] !== "string" || value[1].length !== 36 || !process.connected) return disconnected();
			process.send!(value[1], (error: Error | null) => { if (error) disconnected(); else resolve(); });
		});
		process.send!(result, (error: Error | null) => { if (error) disconnected(); });
	});
}

export async function runInitialMeasurement(workspace: string, file: string, job: Buffer, measurement: InitialMeasurement,
	env: NodeJS.ProcessEnv) {
	checkInitialMeasurement(measurement);
	const { GH_TOKEN: _gh, GITHUB_TOKEN: _github, ...childEnv } = env;
	const child = fork(join(workspace, "deploy/ack/template-model-preflight.mjs"), [file, "--preview-diagnostics"], {
		cwd: workspace, env: childEnv, execArgv: [], stdio: ["ignore", "ignore", "pipe", "ipc"],
	});
	const expected = hash(job);
	let stderr = "";
	let matched = false;
	let timedOut = false;
	let failed = false;
	function stop() {
		if (failed) return;
		failed = true;
		child.kill();
	}
	const returned = initialResultChannel(child, stop);
	const timer = setTimeout(() => { timedOut = true; stop(); }, 20 * 60_000);
	try {
		child.stderr!.setEncoding("utf8").on("data", chunk => {
			stderr = (stderr + chunk).slice(0, preflightDiagnosticMaxLength + 1);
		});
		child.on("error", stop);
		child.once("message", received => {
			if (received !== expected || failed || !child.connected) return stop();
			matched = true;
			returned.start();
			child.send(measurement, (error: Error | null) => { if (error) stop(); });
		});
		return await new Promise<{ status: number | null; signal: NodeJS.Signals | null; stderr: string; timedOut: boolean; result?: unknown }>(resolve => {
			child.once("close", (status, signal) => resolve({ status: failed || !matched ? null : status, signal, stderr, timedOut,
				result: returned.afterClose() }));
		});
	} finally {
		clearTimeout(timer);
	}
}
