import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { closeSync, constants, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir, userInfo } from "node:os";
import { isAbsolute, join, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { isAsyncFunction, isPromise, isProxy } from "node:util/types";
import { parseAcceptanceInputJson } from "./acceptance-source.ts";
import { privateBytesSync } from "./private-input.ts";
import { checkMeasurementInterval } from "./preview-initial-trial.ts";
import type {
	PreviewConfigurationBindingV1 as Prepared, PreviewConfigurationPackageV1 as Package,
	PreviewConfigurationSnapshot as Secret, verifyPreviewConfigurationSource,
} from "./preview-configuration-package.ts";
import type { Binding, Project, Status } from "./preview-initial-node-intake.ts";
import { localMeasurementScope, reviewedP3Window, type P3Scope } from "./preview-p3-scope.ts";
import { p3Application } from "./preview-p3-sequence.ts";
import { suppliedInitialRegistry } from "./registry-bootstrap.ts";

// A preload can only register the holders. Loading either CLI here would
// execute configuration before registration or cache the material entry.
const load = createRequire(import.meta.url);
const configuration = (): typeof import("./preview-configuration-package.ts") => load("./preview-configuration-package.ts");
const evidence = (): typeof import("./preview-initial-evidence.ts") => load("./preview-initial-evidence.ts");

const invalid = "PREVIEW_MEASUREMENT_UNCONFIRMED";
const descriptor = "environments/p3/deploy-materials.json";
const namespace = "agent-infra-preview-p3";
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const digest = /^[a-f0-9]{64}$/u;
const hash = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
const equal = (a: unknown, b: unknown) => assert(isDeepStrictEqual(a, b), invalid);
const json = (bytes: Buffer) => parseAcceptanceInputJson(new TextDecoder("utf8", { fatal: true }).decode(bytes)) as Record<string, any>;

type Review = Readonly<{ executorSha: string; reviewId: string; action: string }>;
type Request = Review & Readonly<{ operation: string; inputsSha256: string; trialSha256: string }>;
export type SupplyRequest = Request & Readonly<{ action: "materials" }>;
type Compose = (request: SupplyRequest) => void;
type Delivery = { fullSupply: "absent" } | { fullSupply: "thisDelivery"; inboxFile: string; deliverySha256: string };
type Interval = { validFrom: number; expiresAt: number };
type Retained = Project & Review & { inputsSha256: string; trialSha256: string } & Delivery;
type StoppedGroup = {
	executorSha: string; reviewId: string; runId: string; inputsSha256: string;
	// Contemporaneous result established by the original holder, not a
	// reconstructed stderr line or a conclusion drawn from the marker.
	answer: { status: "failed"; scope: "networkpolicy-probe"; code: "PROBE_POD_CHANGED" };
	stopped: true; handedOff: false; unresolved: string[];
};
type Originals = {
	draft: string; previousDraft: string; nextDraft: string; prepared: Prepared; session: string; agent: string; descriptor: string;
	registry: string; failed: string; previousFailed: string; inboxFile: string; sourceUid: string; encoded: string;
};
// Only the holders bind these synchronous readers in the protected launcher.
// "absent" includes the supplier's independent empty-recipient check. A file
// stat or an old project grant is never an answer. No take or registration.
export type MeasurementHolders = {
	supplier: { lookup(operation: string): Status; retained(request: Request): Retained;
		compileDelivery?: Compose; deliverExclusive?: Compose };
	installer: {
		originals(review: Review): Originals;
		current(request: Request): Review & Interval & {
			binding: Binding; uid: string; resourceVersion: string; identity: string;
			sourceUid: string; encoded: string; referencesOutsideGroup: string[]; isolation: "enforced";
			owner: "installer"; failedGroups: [StoppedGroup, StoppedGroup]; executions: number; handedOff: boolean;
		};
	};
	publisher(review: Review): Review & Interval & {
		bindingSha256: string; installationSha256: string; prepared: { run: number; attempt: number };
		creation: string; stoppedExecutors: [string, string]; dispatch: "dispatched"; previous: "stopped"; deploy: "unreserved";
		workflows: string[]; cancellations: string[];
	};
	issuer(review: Review): Review & Interval & {
		issuedAt: number;
		installationSha256: string; originalTrialSha256: string; previousTrialSha256: string; trialSha256: string;
		previous: "stopped"; usage: { templateId: string; intents: number; accepted: number; outstanding: number }[];
	};
};

let holders: MeasurementHolders | undefined;
let registered = false;
function plain(value: object) {
	if (isPromise(value)) {
		void Promise.prototype.then.call(value, undefined, () => undefined);
		throw new Error(invalid);
	}
	assert(value && !isProxy(value) && Object.getPrototypeOf(value) === Object.prototype, invalid);
	for (const key of Reflect.ownKeys(value)) {
		const field = Object.getOwnPropertyDescriptor(value, key)!;
		assert(typeof key === "string" && field.enumerable && Object.hasOwn(field, "value"), invalid);
	}
}
export function provideReviewedMeasurement(source: MeasurementHolders) {
	if (registered) {
		holders = undefined;
		throw new Error(invalid);
	}
	registered = true;
	plain(source);
	const { installer, supplier, publisher, issuer } = source;
	plain(installer);
	plain(supplier);
	const { originals, current } = installer;
	const { lookup, retained, compileDelivery, deliverExclusive } = supplier;
	const methods: unknown[] = [originals, current, lookup, retained, publisher, issuer];
	if (compileDelivery !== undefined || deliverExclusive !== undefined) {
		assert(compileDelivery && deliverExclusive, invalid);
		methods.push(compileDelivery, deliverExclusive);
	}
	assert(new Set(methods).size === methods.length && methods.every(method =>
		typeof method === "function" && !isAsyncFunction(method) && !isProxy(method)), invalid);
	holders = { installer: { originals, current }, supplier: { lookup, retained, compileDelivery, deliverExclusive }, publisher, issuer };
	return () => { holders = undefined; };
}

function directory(path: string) {
	const stat = lstatSync(path);
	assert(isAbsolute(path) && realpathSync(path) === path && stat.isDirectory() &&
		stat.uid === process.getuid?.() && !(stat.mode & 0o077), invalid);
	return { dev: stat.dev, ino: stat.ino };
}
function read(file: string, inbox = false) {
	const stat = inbox ? configuration().protectedPackagePath(file) : lstatSync(file);
	assert(realpathSync(file) === file && stat.nlink === 1 && (stat.mode & 0o777) === 0o600, invalid);
	return privateBytesSync(file, stat, inbox ? stat.size : undefined);
}
function changeOnce(bytes: Buffer, before: string, after: string) {
	const parts = bytes.toString("utf8").split(before);
	assert(parts.length === 2 && Buffer.from(parts.join(before)).equals(bytes), invalid);
	return Buffer.from(parts.join(after));
}

// Compare the original envelope as well as its one embedded descriptor.
// Canonicalizing the outer JSON or re-encoding any other file changes custody.
function draftsForReview(files: Originals, scope: P3Scope) {
	const { initialEvidenceFile, checkInitialPackage } = evidence();
	const parse = (path: string) => {
		const raw = read(path, true);
		const value = configuration().parsePreviewConfigurationPackage(json(raw));
		assert(!Object.hasOwn(value.files, initialEvidenceFile), invalid);
		checkInitialPackage(value, scope);
		const encoded = value.files[descriptor]!;
		const inner = Buffer.from(encoded, "base64");
		const trial: string = json(inner).initialTrialSha256;
		assert(typeof trial === "string" && digest.test(trial), invalid);
		return { raw, value, inner, encoded, trial };
	};
	assert(new Set([files.draft, files.previousDraft, files.nextDraft]).size === 3, invalid);
	const old = parse(files.draft);
	const previous = parse(files.previousDraft);
	const next = parse(files.nextDraft);
	for (const [from, to] of [[old, previous], [previous, next]] as const) {
		assert(changeOnce(from.inner, from.trial, to.trial).equals(to.inner) &&
			changeOnce(from.raw, from.encoded, to.encoded).equals(to.raw), invalid);
	}
	return { old, previous, next };
}

function checkPlans(files: Originals, value: Package, clusterUid: string) {
	const { prepared, sourceUid } = files;
	const privateSource = hash(JSON.stringify([sourceUid, prepared]));
	const descriptorDigest = hash(read(files.descriptor, true));
	const plans = [files.session, files.agent].map((folder, index) => {
		directory(folder);
		const raw = read(join(folder, "session-eci-plan.json"));
		const plan = json(raw);
		const { nonce, definitions, kubeconfigDigest, request } = plan;
		assert(uuid.test(nonce) && digest.test(definitions) && digest.test(kubeconfigDigest) &&
			/^[a-f0-9]{40}$/u.test(request.executorSha), invalid);
		equal(plan, { nonce, definitions, privateSource, descriptorDigest, kubeconfigDigest, clusterUid,
			predecessor: null, resources: [null, null], request: {
				slot: "p3", executorSha: request.executorSha, sourceSha: p3Application, privateSha: prepared.sourceSha,
				namespaceUid: value.namespaceUid, installationId: value.installationId, branch: "main",
				prepareAttempt: "51381248649/1", configurationVersion: prepared.version, ...(index ? { admission: "agent" } : {}),
			} });
		return { nonce, kubeconfigDigest, sha: hash(raw) };
	});
	assert(plans[0]!.nonce !== plans[1]!.nonce && plans[0]!.kubeconfigDigest === plans[1]!.kubeconfigDigest, invalid);
	return { sessionPlanSha256: plans[0]!.sha, agentPlanSha256: plans[1]!.sha };
}

// On both stopped versions the placeholder is written before initialReadback.
// The same error after sampling would also persist samples. Require the
// holder's separately bound CLI result as well as these native records.
function failedGroup(folder: string, origin: NonNullable<P3Scope["creation"]>, value: Package, seen: Set<string>) {
	const identity = directory(folder);
	const originals: string[] = [];
	const load = (name: string) => {
		const raw = read(join(folder, name + ".json"));
		originals.push(hash(raw));
		return json(raw);
	};
	const run = load("run");
	const { runId, initialNetwork, initialTarget } = run;
	const { clusterUid, pull } = evidence().initialProbeSource(value);
	const { executorSha, reviewId } = origin;
	const inputsSha256 = evidence().initialInputsSha256(value);
	const at = Date.parse(run.createdAt);
	assert(run.schemaVersion === 1 && run.kind === "agent-infra-networkpolicy-probe-run" &&
		typeof runId === "string" && /^[a-z0-9]{6,12}$/u.test(runId) &&
		at >= origin.start && at < origin.expiresAt && at <= Date.now() && new Date(at).toISOString() === run.createdAt &&
		Array.isArray(run.nodes) && run.nodes.length === 4 &&
		run.namespace === namespace && run.reviewId === reviewId &&
		initialTarget.clusterUid === clusterUid && initialTarget.namespace.uid === value.namespaceUid &&
		initialTarget.namespace.name === namespace && initialNetwork.executorSha === executorSha &&
		initialNetwork.applicationSha === p3Application && initialNetwork.inputsSha256 === inputsSha256 &&
		initialNetwork.probeImage === pull.probeImage && initialNetwork.probePullSecret === pull.probePullSecret &&
		initialNetwork.probeConfigDigest === pull.probeConfigDigest &&
		!["evidence.json", "cleanup-recheck.pending"].some(file => lstatSync(join(folder, file), { throwIfNoEntry: false })), invalid);
	for (const [index, node] of run.nodes.entries()) {
		const base = "np-probe-" + runId + "-n" + index;
		assert(node.index === index, invalid);
		equal(node.names, { base, target: base + "-target", sourceWorker: base + "-src-worker",
			sourceOther: base + "-src-other", original: base + "-allow", deny: base + "-deny" });
	}
	equal(readdirSync(join(folder, "results")), ["n0.json"]);
	const result = load("results/n0");
	equal(result, { index: 0, target: result.target, deploymentUid: result.deploymentUid,
		sourceWorkerUid: result.sourceWorkerUid, sourceOtherUid: result.sourceOtherUid,
		steps: {}, failed: result.failed });
	equal(result.failed, { step: "allow", code: "PROBE_NOT_RECORDED", policyUid: result.failed.policyUid });
	const receipt = load("cleanup-receipt");
	const names = run.nodes[0].names;
	const child = (name: string, uid: string) => {
		assert(typeof name === "string" && name.startsWith(names.target + "-") &&
			/^[a-z0-9-]+[a-z0-9]$/u.test(name) && name.length <= 253 && uuid.test(uid) && !seen.has(uid), invalid);
		seen.add(uid);
	};
	child(result.target.pod, result.target.uid);
	child(result.target.replicaSet.name, result.target.replicaSet.uid);
	assert(Array.isArray(receipt.deleted) && receipt.deleted.length === 4, invalid);
	equal(receipt, { status: "cleaned", runId, deleted: receipt.deleted });
	const requests = readdirSync(folder).filter(name => name.startsWith("delete-"));
	assert(requests.length === 4, invalid);
	for (const [kind, name, uid, api] of [
		["deployment", names.target, result.deploymentUid, "/apis/apps/v1"],
		["pod", names.sourceWorker, result.sourceWorkerUid, "/api/v1"],
		["pod", names.sourceOther, result.sourceOtherUid, "/api/v1"],
		["networkpolicy", names.original, result.failed.policyUid, "/apis/networking.k8s.io/v1"],
	]) {
		const row = receipt.deleted.find((item: any) => item.name === name);
		assert(uuid.test(uid) && !seen.has(uid) && row?.kind === kind && row.uid === uid && row.status === "absent" &&
			typeof row.resourceVersion === "string" && row.resourceVersion, invalid);
		equal(row, { kind, name, uid, status: "absent", resourceVersion: row.resourceVersion });
		seen.add(uid);
		const plural = kind === "networkpolicy" ? "networkpolicies" : kind + "s";
		equal(load("delete-" + name), { path: api + "/namespaces/" + namespace + "/" + plural + "/" + name,
			preconditions: { uid, resourceVersion: row.resourceVersion } });
	}
	return { facts: { executorSha, reviewId, runId, inputsSha256 }, identity, at, originals };
}

// The two CAS answers were transient. The private journals identify the
// create only. Independently verify the retained source and the live item.
function history(files: Originals, scope: P3Scope, value: Package) {
	const { sourceUid, prepared, encoded, registry } = files;
	const { clusterUid, pull } = evidence().initialProbeSource(value);
	const origin = configuration().initialRegistryOrigin(value, sourceUid, encoded, scope.creation);
	const { operation, previousVersion, receipt, supplied } = origin;
	assert(prepared.version === previousVersion && !prepared.namespaceUid && prepared.slot === "p3" &&
		prepared.namespace === namespace && prepared.installationId === value.installationId, invalid);
	const name = pull.probePullSecret;
	const item = json(Buffer.from(value.files[".secrets/p3/secrets.json"]!, "base64")).items[name];
	const key = ".dockerconfigjson";
	const path = item.keys[key];
	assert(item.type === "kubernetes.io/dockerconfigjson" && typeof path === "string" && path, invalid);
	const { installationId, namespaceUid } = value;
	const binding: Binding = Object.freeze({ operation, clusterUid, namespace, namespaceUid: namespaceUid!, installationId,
		configurationVersion: scope.configurationVersion, materialVersion: scope.materialVersion,
		...checkPlans(files, value, clusterUid), name, path, key, image: pull.probeImage });
	const started = { name, operation, clusterUid, namespaceUid, installationId, version: scope.materialVersion };
	directory(registry);
	const journal = (suffix: string) => read(join(registry, "initial-registry." + suffix));
	assert(journal("started").equals(Buffer.from(JSON.stringify(started) + "\n")), invalid);
	const raw = journal("created");
	const { uid, resourceVersion, identity } = json(raw);
	const created = { ...started, namespace, release: "agent-infra", type: item.type, uid, resourceVersion, identity };
	assert(uuid.test(uid) && typeof resourceVersion === "string" && resourceVersion && digest.test(identity) &&
		raw.equals(Buffer.from(JSON.stringify(created) + "\n")) && hash(JSON.stringify(["p3-created", operation, identity])) === receipt, invalid);
	const intake = json(read(files.inboxFile, true));
	equal(Object.keys(intake), [path]);
	const bytes = Buffer.from(intake[path], "base64");
	assert(bytes.length && bytes.toString("base64") === intake[path] &&
		suppliedInitialRegistry(operation, receipt, bytes) === supplied, invalid);
	return { binding, operation, uid, resourceVersion, identity, itemSha256: hash(bytes) };
}

// The original registration predates fences. The second attempt has one
// interrupted entry, not a completed step or permission to continue it.
function stoppedGroups(files: Originals, scope: P3Scope, drafts: ReturnType<typeof draftsForReview>, parent: string) {
	const seen = new Set<string>();
	const first = failedGroup(files.failed, scope.creation!, drafts.old.value, seen);
	const second = failedGroup(files.previousFailed, scope.interruption!, drafts.previous.value, seen);
	assert(first.facts.runId !== second.facts.runId && first.at < second.at &&
		!isDeepStrictEqual(first.identity, second.identity), invalid);
	const folder = join(parent, "p3-6045-measurement");
	const fence = directory(folder);
	equal(readdirSync(folder).sort(), ["0.done", "0.start", "1.start", "group"]);
	const original = (name: string, data: object) =>
		assert(read(join(folder, name)).equals(Buffer.from(JSON.stringify(data) + "\n")), invalid);
	const { executorSha, reviewId, runId } = second.facts;
	original("group", { executorSha, reviewId, run: runId, path: files.previousFailed, ...second.identity });
	original("0.start", { step: "render" });
	original("0.done", { step: "render" });
	original("1.start", { step: "probe-0-allow" });
	const failedGroups = [first.facts, second.facts] as const;
	return { failedGroups, history: hash(JSON.stringify([first, second, fence])) };
}

// Only new negative fences live here. This fixed path cannot be changed with
// --dir, the contents of the draft, a second checkout or a different run id.
// Neither a reservation nor a completed local step can authorize its successor.
function exclusion(parent: string, binding: string) {
	const folder = join(parent, "p3-6045-next-measurement");
	const file = (name: string) => join(folder, name);
	const store = (name: string, data: object) => {
		const fd = openSync(folder, constants.O_DIRECTORY | constants.O_RDONLY | constants.O_NOFOLLOW);
		try {
			directory(folder);
			writeFileSync(file(name), JSON.stringify(data) + "\n", { flag: "wx", mode: 0o600, flush: true });
			fsyncSync(fd);
		} finally { closeSync(fd); }
	};
	const record = (name: string) => json(read(file(name)));
	const open = (review: Review, run: string, path: string, fresh: boolean) => {
		const group = { executorSha: review.executorSha, reviewId: review.reviewId, binding, run, path, ...directory(path) };
		if (fresh) {
			mkdirSync(folder, { mode: 0o700 });
			store("group", group);
		}
		directory(folder);
		equal(record("group"), group);
	};
	const prefix = () => {
		directory(folder);
		// All processes contend on the same next index, including different
		// nodes. An unanswered operation leaves the whole group stopped.
		const files = readdirSync(folder);
		const count = files.filter(name => name.endsWith(".start")).length;
		assert(files.length === 1 + count * 2, invalid);
		const order = Array.from({ length: 4 }, (_, node) => [
			"probe-" + node + "-allow", "probe-" + node + "-nonWorker", "retire-deny-" + node,
			"probe-" + node + "-deny", "retire-recovery-" + node, "probe-" + node + "-recovery",
		]);
		const next = (i: number) => i === 0 ? ["render"] : i <= 24 ? order.map(steps => steps[0]).filter(Boolean)
			: [["assemble"], ["seal"], ["configuration"], ["supply"], ["materials"]][i - 25] ?? [];
		for (let i = 0; i < count; i++) {
			const { step } = record(i + ".start");
			assert(typeof step === "string" && next(i).includes(step) && record(i + ".done").step === step, invalid);
			order.find(steps => steps[0] === step)?.shift();
		}
		return { count, allowed: next(count) };
	};
	const begin = (step: string, check: () => void) => {
		const { count, allowed } = prefix();
		assert(allowed.includes(step), invalid);
		check();
		store(count + ".start", { step });
		return (result = {}, confirm = check) => {
			confirm();
			store(count + ".done", { step, ...result });
		};
	};
	return { open, begin, record, prefix };
}

function checked<T extends object>(value: T) {
	plain(value);
	// A holder may reuse or mutate its own objects. Never retain its reference
	// as a baseline, invoke accessors or leave a rejected promise unobserved.
	const visit = (node: unknown) => {
		if (!node || typeof node !== "object") return;
		if (!Array.isArray(node)) plain(node);
		else {
			assert(!isProxy(node) && Object.getPrototypeOf(node) === Array.prototype && Object.keys(node).length === node.length, invalid);
			for (let index = 0; index < node.length; index++)
				assert(Object.hasOwn(Object.getOwnPropertyDescriptor(node, String(index)) ?? {}, "value"), invalid);
		}
		for (const entry of Object.values(node)) visit(entry);
	};
	visit(value);
	return structuredClone(value);
}

function authorize(scope: P3Scope, consuming: boolean) {
	const provider = holders;
	const { reviewId, executorSha, action, installationSha256, creation, interruption } = scope;
	assert(provider && creation && interruption && (!consuming || (action === "materials" &&
		!provider.supplier.compileDelivery && !provider.supplier.deliverExclusive)), invalid);
	const review = Object.freeze({ reviewId, executorSha, action });
	reviewedP3Window(scope);
	const publisher = () => {
		const grant = checked(provider.publisher(review));
		const { validFrom, expiresAt } = grant;
		equal(grant, { ...review, validFrom, expiresAt, installationSha256, bindingSha256: scope.bindingSha256,
			prepared: { run: 51381248649, attempt: 1 }, creation: creation.executorSha,
			stoppedExecutors: [creation.executorSha, interruption.executorSha],
			dispatch: "dispatched", previous: "stopped", deploy: "unreserved", workflows: [], cancellations: [] });
		return grant;
	};
	const interval = ({ validFrom, expiresAt }: Interval) => {
		assert(Number.isSafeInteger(validFrom) && validFrom > 0 && Number.isSafeInteger(expiresAt) &&
			validFrom <= Date.now() && Date.now() < expiresAt, invalid);
	};
	const dispatch = publisher();
	interval(dispatch);
	// A different HOME or working tree must not provide a second fence.
	const home = realpathSync(homedir());
	assert(home === realpathSync(userInfo().homedir), invalid);
	const parent = join(home, ".local/state/agent-infra/private");
	directory(parent);
	const files = checked(provider.installer.originals(review));
	const drafts = draftsForReview(files, scope);
	const { old, previous, next } = drafts;
	const { binding, operation, uid, resourceVersion, identity, itemSha256 } = history(files, scope, old.value);
	const retired = stoppedGroups(files, scope, drafts, parent);
	const { failedGroups } = retired;
	// Bound inside the installer's private journal only. The registration,
	// old envelopes and prior trials never travel with the new review.
	const fence = exclusion(parent, hash(JSON.stringify([operation, retired.history, files.nextDraft,
		hash(old.raw), hash(previous.raw), hash(next.raw)])));
	const request = Object.freeze({ ...review, operation, inputsSha256: evidence().initialInputsSha256(next.value), trialSha256: next.trial });
	const lookup = () => {
		const taken = checked(provider.supplier.lookup(operation));
		assert(taken.state === "taken", invalid);
		const { pullRevision, challenge, validFrom, expiresAt } = taken;
		assert(typeof pullRevision === "string" && pullRevision && pullRevision.trim() === pullRevision &&
			typeof challenge === "string" && uuid.test(challenge) && Number.isSafeInteger(validFrom) && validFrom > 0 && validFrom <= Date.now() &&
			Number.isSafeInteger(expiresAt) && Math.max(creation.start, validFrom) < Math.min(creation.expiresAt, expiresAt), invalid);
		equal(taken, { state: "taken", binding, itemSha256, inboxFile: files.inboxFile, pullRevision, challenge, validFrom, expiresAt });
		return taken;
	};
	const original = lookup();
	const { operation: _id, ...fields } = request;
	const observe = (delivered = consuming) => {
		const project = checked(provider.supplier.retained(request));
		interval(project);
		// This is the continuous project interval for the very same pull
		// revision. A newly acquired grant cannot bridge a custody gap.
		assert(project.validFrom <= Math.max(creation.start, original.validFrom), invalid);
		const delivery = project.fullSupply === "thisDelivery" && delivered
			? { fullSupply: "thisDelivery", inboxFile: project.inboxFile, deliverySha256: project.deliverySha256 } as const
			: { fullSupply: "absent" } as const;
		assert(delivered === (delivery.fullSupply === "thisDelivery"), invalid);
		if (delivery.fullSupply === "thisDelivery") assert(isAbsolute(delivery.inboxFile) &&
			delivery.inboxFile !== files.inboxFile && digest.test(delivery.deliverySha256), invalid);
		equal(project, { ...fields, binding, pullRevision: original.pullRevision, current: true, pullOnly: true, inventory: "local",
			upstream: false, validFrom: project.validFrom, expiresAt: project.expiresAt, ...delivery });
		const current = checked(provider.installer.current(request));
		interval(current);
		// A marker and a cleanup receipt do not establish where sampling
		// stopped. Compare each holder's own observation with its own run.
		assert(Array.isArray(current.failedGroups) && current.failedGroups.length === 2, invalid);
		for (const [index, facts] of failedGroups.entries()) {
			equal(current.failedGroups[index], { ...facts, stopped: true, handedOff: false, unresolved: [],
				answer: { status: "failed", scope: "networkpolicy-probe", code: "PROBE_POD_CHANGED" } });
		}
		equal(current, { ...review, binding, uid, resourceVersion, identity, sourceUid: files.sourceUid, encoded: files.encoded,
			referencesOutsideGroup: [], isolation: "enforced", owner: "installer", failedGroups: current.failedGroups, executions: 0, handedOff: false,
			validFrom: current.validFrom, expiresAt: current.expiresAt });
		const trial = checked(provider.issuer(review));
		interval(trial);
		checkMeasurementInterval(trial, scope);
		assert(Number.isSafeInteger(trial.issuedAt) && trial.issuedAt > 0 && trial.issuedAt <= trial.validFrom, invalid);
		const templates = new Set(["codex", "claude", "opencode", "pi"]);
		assert(Array.isArray(trial.usage) && trial.usage.length === templates.size &&
			trial.usage.every(({ templateId }) => templates.delete(templateId)), invalid);
		equal(trial, { ...review, installationSha256, originalTrialSha256: old.trial,
			previousTrialSha256: previous.trial, trialSha256: next.trial, previous: "stopped",
			usage: trial.usage.map(({ templateId }) => ({ templateId, intents: 0, accepted: 0, outstanding: 0 })),
			issuedAt: trial.issuedAt, validFrom: trial.validFrom, expiresAt: trial.expiresAt });
		return { project, current, trial };
	};
	const originalRights = observe();
	const until = Math.min(dispatch.expiresAt, ...Object.values(originalRights).map(source => source.expiresAt));
	const live = reviewedP3Window(scope, until);
	const check = (expected = originalRights) => {
		assert(provider === holders, invalid);
		live.check();
		equal(publisher(), dispatch);
		equal(lookup(), original);
		equal(stoppedGroups(files, scope, drafts, parent), retired);
		equal(observe(expected.project.fullSupply === "thisDelivery"), expected);
		live.check();
		for (const grant of [dispatch, ...Object.values(originalRights)]) interval(grant);
		assert(provider === holders, invalid);
	};
	check();
	const delivered = () => {
		const after = observe(true);
		assert(after.project.fullSupply === "thisDelivery", invalid);
		const { inboxFile: _file, deliverySha256: _bytes, ...unchanged } = after.project;
		equal({ ...after, project: { ...unchanged, fullSupply: "absent" } }, originalRights);
		check(after);
		return after;
	};
	return { check: () => check(), delivered, supplier: provider.supplier, request, files, failedGroups, review, next, fence, project: originalRights.project };
}

export type ProbeInvocation = { dir: string; command: string; node?: number; step?: string };

// Guard the original render, probe, retire, assemble and seal commands. The
// existing cleanup path remains independent even on an interrupted first step.
export function reviewedProbe(scope: P3Scope, invocation: ProbeInvocation, draft: string) {
	const { dir, command, node, step } = invocation;
	const { next, check, failedGroups, review, files, fence } = authorize(scope, false);
	assert(draft === files.nextDraft && [files.failed, files.previousFailed, files.registry].every(
		original => dir !== original && !dir.startsWith(original + sep)), invalid);
	const action = command === "render" ? "probe" : command === "assemble" ? "seal" : command;
	assert(action === scope.action && ["probe", "retire-deny", "retire-recovery", "seal"].includes(action), invalid);
	const key = command === "probe" ? [command, node, step].join("-") :
		command.startsWith("retire-") ? command + "-" + node : command;
	return { check, bytes: next.raw, enter(run: { runId: string; nodes: unknown[]; reviewId: string }) {
		assert(run.nodes.length === 4 && run.reviewId === scope.reviewId &&
			failedGroups.every(group => run.runId !== group.runId), invalid);
		fence.open(review, run.runId, dir, command === "render");
		const finish = fence.begin(key, check);
		return (sealed?: Buffer, output?: string) => {
			if (command !== "seal") return finish();
			assert(sealed && output && read(output, true).equals(sealed), invalid);
			finish({ sealed: hash(sealed), output });
		};
	} };
}

function sourceStep(scope: P3Scope, consuming: boolean) {
	const { initialRegistryKey, previewConfigurationPackageBinding } = configuration();
	const { initialEvidenceFile, initialPackageWindow } = evidence();
	const held = authorize(scope, consuming);
	const { fence } = held;
	const group = fence.record("group");
	fence.open(held.review, group.run, group.path, false);
	// render + four nodes (four probes and two retirements each) + assemble.
	const seal = fence.record("26.done");
	assert(seal.step === "seal" && digest.test(seal.sealed) && typeof seal.output === "string" && isAbsolute(seal.output), invalid);
	const match = (value: Package, snapshot: Secret) => {
		fence.open(held.review, group.run, group.path, false);
		equal(fence.record("26.done"), seal);
		const { metadata, data } = snapshot;
		assert(data && metadata?.uid === held.files.sourceUid && data[initialRegistryKey] === held.files.encoded, invalid);
		const draft = { ...value, files: { ...value.files } };
		delete draft.files[initialEvidenceFile];
		assert(JSON.stringify(draft) === JSON.stringify(held.next.value) && hash(JSON.stringify(value)) === seal.sealed, invalid);
		const { window } = initialPackageWindow(value, p3Application, scope.executorSha, scope);
		return () => { held.check(); window.check(); };
	};
	const configured = (value: Package, source: Secret) => {
		const check = match(value, source);
		equal(fence.record("27.done"), { step: "configuration", uid: source.metadata!.uid,
			resourceVersion: source.metadata!.resourceVersion, packageSha256: previewConfigurationPackageBinding(value).packageSha256 });
		assert(source.metadata!.resourceVersion, invalid);
		check();
		return check;
	};
	return { ...held, match, configured, fence, seal };
}

export function configureMeasurement(file?: string) {
	const scope = localMeasurementScope("configuration");
	const held = sourceStep(scope, false);
	if (file !== undefined) assert(file === held.seal.output, invalid);
	assert(hash(read(held.seal.output, true)) === held.seal.sealed, invalid);
	return (value: Package, snapshot: Secret, previous: Prepared) => {
		equal(previous, held.files.prepared);
		const check = held.match(value, snapshot);
		const confirmed = held.fence.begin("configuration", check);
		return { scope, check, confirm(meta: { uid: string; resourceVersion: string }) {
			confirmed({ ...meta, packageSha256: configuration().previewConfigurationPackageBinding(value).packageSha256 });
		} };
	};
}

function deliveryReceipt(project: Retained) {
	assert(project.fullSupply === "thisDelivery", invalid);
	return hash(JSON.stringify(["6045-next-measurement", project.binding.operation, project.executorSha, project.reviewId,
		project.inputsSha256, project.trialSha256, project.pullRevision, project.inboxFile, project.deliverySha256]));
}

// Only the installer runs this reader, in the protected checkout. The supplier
// keeps its own lookup and custody checks and never gets a kube client, local
// journal, or checkout. Check before opening the inputs and before delivery.
export function prepareReviewedSupply(sealedFile: string, kube: Parameters<typeof verifyPreviewConfigurationSource>[0]): void {
	const { previewConfigurationPackageKey, previewConfigurationPackageBinding, verifyPreviewConfigurationSource } = configuration();
	const scope = localMeasurementScope("materials");
	const held = sourceStep(scope, false);
	const { compileDelivery, deliverExclusive } = held.supplier;
	assert(compileDelivery && deliverExclusive && held.fence.prefix().count === 28, invalid);
	const request = held.request as SupplyRequest;
	const check = () => {
		held.check();
		assert(sealedFile === held.seal.output, invalid);
		const raw = read(sealedFile, true);
		assert(hash(raw) === held.seal.sealed, invalid);
		const value = configuration().parsePreviewConfigurationPackage(json(raw));
		verifyPreviewConfigurationSource(kube, previewConfigurationPackageBinding(value), false, source => {
			assert(source.data![previewConfigurationPackageKey], invalid);
			held.configured(value, source);
		});
		held.check();
	};
	// Only the supplier can open the private inputs, keep the compiled
	// delivery, or put it in the recipient. No payload crosses either call.
	const invoke = (method: Compose) => {
		const result: unknown = method(request);
		if (isPromise(result)) void Promise.prototype.then.call(result, undefined, () => undefined);
		assert(result === undefined, invalid);
	};
	const finish = held.fence.begin("supply", held.check);
	check();
	invoke(compileDelivery);
	check();
	invoke(deliverExclusive);
	const answer = held.delivered();
	finish({ delivery: deliveryReceipt(answer.project) }, () => equal(held.delivered(), answer));
}

export function consumeReviewedSupply() {
	const scope = localMeasurementScope("materials");
	const held = sourceStep(scope, true);
	const project = held.project;
	assert(project.fullSupply === "thisDelivery" && held.fence.prefix().count === 29, invalid);
	equal(held.fence.record("28.done"), { step: "supply", delivery: deliveryReceipt(project) });
	return (value: Package, source: Secret) => {
		const check = held.configured(value, source);
		const confirm = held.fence.begin("materials", check);
		return { scope, check, confirm, read(file: string) {
			check();
			assert(file === project.inboxFile, invalid);
			const raw = read(file, true);
			assert(hash(raw) === project.deliverySha256, invalid);
			check();
			return json(raw);
		} };
	};
}
