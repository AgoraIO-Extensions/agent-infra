import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	closeSync,
	constants,
	fstatSync,
	fsyncSync,
	linkSync,
	lstatSync,
	openSync,
	readFileSync,
	renameSync,
	mkdtempSync,
	rmdirSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { dirname, isAbsolute } from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import {
	admissionObjects,
	bootstrapObjects,
	installedNamespaceUid as namespaceUid,
	namespaceBindingLabel,
	namespaceUidPattern,
	policyName,
	positiveInteger,
	writerIdentity,
} from "./bootstrap.ts";
import {
	type Declaration,
	declaredObjects,
	image,
	digest,
	namespace,
	ordered,
	sha256,
} from "./objects.ts";

import { ReceiptError } from "./restore.ts";
import { runtimeProbeName } from "./pull-admission.ts";
import { receiverRuntime } from "./runtime.ts";

// Only the interrupted installation identified in the original #5122 receipt.
const originalPackage = "50a9c273bb483146e955daad1104d6d944598de8d5ef2b98521d231ea91bec74";
// Raw file SHA-256 roots from the original installation and the 12/18 write audit.
const originalEvidenceRoot = "f80a4d944838c806278c5312bfb6a01fd785eed760e8dd136941ffbe2519c5b5";
const installedAdmissionRoot = "122138b8ba9f4319865103d570ada1f87e1ecaddd9355aceea09317118b5cbef";
const originalEvidenceDigests = [
	"e56f468766691c285643a4a906aba525ba3718e53c8e5f31948957206d14d370",
	"5b4c9f73f85c4dc3607dfca91853a76a5d853ebcae87845b784e9c9a3ef49a2f",
	"c97a7e523f72f73f59e516ea41bdb24328d1eb3e22e74d987f7a90d0bac858be",
	"70d9610a7334fb30d7d6adfaa3e4e21dfe04b2c7c2ec0bbd5d469f4dd6816c00",
	"ac8424a9587f121f6d4d41d16f0cc1f9b87ad95d82559c92379f9974d435926e",
	"795509029de74975bcd61cea27e5279569c7e61930404301e92a095427ec6f18",
	"99cca8edd8eb65582e307c24e2f26e10530c6453dabb6cfcd0bd6417f51de024",
	"1c995107096343ca8cb7fa82453923914b81093d6f8e2468eb6de51e766bc806",
	"2692adb41e1d40e2467ad9de4f03319a5526de09e8f41d3d537b6be0f06441ec",
];
// Fixed admission receipts in bootstrap declaration order. RBAC starts at index 12.
const installedAdmissionDigests = [
	null,
	"d30174a9f4f58a111241be48655c735c850d4e65611e188d3c81a83449dac2eb",
	null,
	"858e7e4f6986db22952dbc0d80950c5dcdb2e5f83803172a36bf7239ae00d372",
	"db51d377f991c37b7a477bf9c4153897744fb9a549de49bd7c34d816bd275b90",
	"767fa419d6a2c8b7edc641e06f142663ec80a6382f0be651d88d1010630d87a7",
	"b885fb3ec08cdefeaba493bdfafc6384971f84a7dc26123b627d2c5c88569b07",
	"9e46596e94f316543571d047abda6c527e9d6209ceb0039a0982184a01e54c33",
	"5792823fac03f5ad121b4e66ffad25480939e5e59e4ab9c125a7f5c4077f7f52",
	"c7f433f706817afd783e01651b130c03ba17517c8aff80d0279c47d4579da839",
	"3fa012b1e5ca1ceefa20ba7a78b2626190e14fcf97f3091a8f493ea2c9315b98",
	"a0143964380de627decc5eec79701af199f595c27ce53dd421ad367f337af1f1",
];
const originalWrites = [
	{ index: 0, uid: "71324d7e-76f3-48bf-b6ec-0450fd9e0c81", rv: "74052233" },
	{ index: 2, uid: "41f81b9f-ccc3-4832-8d1d-dc4f5bc49066", rv: "74052260" },
	{ index: 4, uid: "e3f8319a-b5a2-49a9-a281-b01569401e27", rv: "74052318" },
];
const deploymentPolicyIndex = 4;
const deploymentReceiptIndex = 2;
const policy = "ValidatingAdmissionPolicy";
const binding = "ValidatingAdmissionPolicyBinding";
const rbacOrder = ["Role", "ClusterRole", "RoleBinding", "ClusterRoleBinding"];

type ObjectRecord = {
	apiVersion: string;
	kind: string;
	metadata: {
		name: string;
		namespace?: string | null;
		uid?: string;
		resourceVersion?: string;
		generation?: number;
		deletionTimestamp?: string | null;
		labels?: Record<string, string>;
		annotations?: Record<string, string>;
		ownerReferences?: unknown[];
		finalizers?: string[];
	};
	spec?: unknown;
	status?: {
		phase?: string;
		observedGeneration?: number;
		typeChecking?: { expressionWarnings?: unknown[] };
	};
};
export type Snapshot = {
	namespace: ObjectRecord;
	installationPresent: boolean;
	unexpectedAccess: boolean;
	created: ObjectRecord[];
	originalReadbacks?: ObjectRecord[];
	originalDryRuns?: ObjectRecord[];
	live: (ObjectRecord | null)[];
	writes: (ObjectRecord | null)[];
	writeSources?: (string | null)[];
	writeSourceRoot?: string;
};
type Stage = "repair" | "bindings" | "probe-and-plan-rbac" | "retract-probe" | "finish";
type SafeFailure = { phase: "api" | "admission" | "patch" | "wait" | "rbac" | "journal" | "probe"; object: string; result: string; exit: number | "unknown" };

function same(left: unknown, right: unknown) {
	return isDeepStrictEqual(ordered(left), ordered(right));
}

function identity({ apiVersion, kind, metadata }: ObjectRecord) {
	return [apiVersion, kind, metadata.name, metadata.namespace ?? null];
}

function definition({ metadata, status: _status, ...fields }: ObjectRecord) {
	const { name, namespace, labels, annotations, ownerReferences, finalizers } = metadata;
	return {
		...fields,
		metadata: {
			name,
			namespace: namespace ?? null,
			labels,
			annotations,
			ownerReferences,
			finalizers,
		},
	};
}

// Kubernetes encodes the current Policy with Go's JSON encoder. Its patch
// library compares escaped string bytes inside JSON Patch test operations.
export function encodePolicyPatch(patch: ReturnType<typeof deploymentPolicyPatch>) {
	return JSON.stringify(patch).replace(/[<>&]/gu, (character) =>
		"\\u" + character.charCodeAt(0).toString(16).padStart(4, "0"),
	);
}

export function deploymentPolicyPatch(uid: string, resourceVersion: string, spec: unknown) {
	return [
		{ op: "test", path: "/metadata/uid", value: uid },
		{ op: "test", path: "/metadata/resourceVersion", value: resourceVersion },
		{ op: "replace", path: "/spec", value: spec },
	];
}

function withoutChangedExpressions(object: ObjectRecord) {
	const copy = structuredClone(object);
	const spec = copy.spec as { validations: { expression: string }[] };
	assert.ok(spec?.validations?.length === 5);
	for (const index of [3, 4]) {
		assert.equal(typeof spec.validations[index].expression, "string");
		spec.validations[index].expression = "";
	}
	return copy;
}

function verifyObserved(object: ObjectRecord) {
	const check = object.status?.typeChecking;
	const valid =
		object.status?.observedGeneration === object.metadata.generation &&
			check &&
			typeof check === "object" &&
			!Array.isArray(check) &&
			(check.expressionWarnings === undefined ||
				(Array.isArray(check.expressionWarnings) && check.expressionWarnings.length === 0));
	if (!valid) throw controlledFailure({ phase: "wait", object: object.metadata.name, result: "generation-unverified", exit: "unknown" });
}

function verifyLive(
	object: ObjectRecord | null,
	desired: ObjectRecord,
	receipt: ObjectRecord,
	generation?: number,
): asserts object is ObjectRecord {
	if (!(object && same(identity(receipt), identity(desired))))
		throw controlledFailure({ phase: "api", object: desired.metadata.name, result: "missing-object-or-receipt", exit: "unknown" });
	const valid =
		same(definition(object), definition(desired)) &&
			!object.metadata.deletionTimestamp &&
			namespaceUidPattern.test(receipt.metadata.uid ?? "") &&
			object.metadata.uid === receipt.metadata.uid &&
			positiveInteger.test(receipt.metadata.resourceVersion ?? "") &&
			positiveInteger.test(object.metadata.resourceVersion ?? "") &&
			BigInt(object.metadata.resourceVersion!) >= BigInt(receipt.metadata.resourceVersion!) &&
			same(definition(receipt), definition(desired)) &&
			!receipt.metadata.deletionTimestamp &&
			object.metadata.generation === generation &&
			receipt.metadata.generation === generation;
	if (!valid) throw controlledFailure({ phase: "api", object: desired.metadata.name, result: "object-drift", exit: "unknown" });
}

function verifyNamespace(ns: ObjectRecord, expectedUid: string) {
	const valid =
		same(identity(ns), ["v1", "Namespace", namespace, null]) &&
			ns.metadata.uid === expectedUid &&
			ns.metadata.labels?.[namespaceBindingLabel] === expectedUid &&
			positiveInteger.test(ns.metadata.resourceVersion ?? "") &&
			ns.status?.phase === "Active" &&
			!ns.metadata.deletionTimestamp;
	if (!valid) throw controlledFailure({ phase: "api", object: namespace, result: "namespace-drift", exit: "unknown" });
}

type Revision = { uid: string; resourceVersion: string; generation: number; sha256: string };
type Trial = { name: string; before: Revision; opened?: Revision; closed?: Revision };
export type ProbeJournal = { source: string; trials: Trial[] };
export type InstallationAdmission = {
	writer: string;
	namespaceUid: string;
	callerSha256: string;
	journal: ProbeJournal;
	patchDirectory: string;
	save(): void;
	request(
		args: string[],
		input?: unknown,
	): {
		status: number | null;
		stdout: string;
		stderr: string;
	};
};
type PolicyPair = { declaration: ObjectRecord; live: ObjectRecord; binding: ObjectRecord; bindingReceipt: ObjectRecord };

export function probeJournalSource(desired: ObjectRecord[], callerSha256: string) {
	return digest({ desired, callerSha256 });
}

export function receiptSource(receipt: ObjectRecord) {
	return digest({ definition: definition(receipt), metadata: receipt.metadata });
}

export function receiptSourceRoot(sources: (string | null)[]) {
	return digest(sources.map((value) => value ?? "").join("\n"));
}

function decode<T>(text: string, message: string, object = "response"): T {
	try {
		return JSON.parse(text);
	} catch {
		throw controlledFailure({ phase: "api", object, result: "invalid-json", exit: "unknown" });
	}
}

function apiOutput(
	io: Pick<InstallationAdmission, "request">,
	label: string,
	args: string[],
	input?: unknown,
) {
	const result = io.request(args, input);
	if (result.status !== 0) {
		const denied = /forbidden|cannot create|authorization/iu.test(result.stderr);
		const error = new Error("api request failed") as Error & { failure: SafeFailure };
		error.failure = { phase: "api", object: label, result: denied ? "authorization-denied" : "api-failed", exit: result.status ?? "unknown" };
		throw error;
	}
	return result.stdout;
}

function apiObject<T>(
	io: InstallationAdmission,
	label: string,
	args: string[],
	input?: unknown,
): T {
	return decode<T>(apiOutput(io, label, args, input), label);
}

// kubectl may wrap even a single manifest read from stdin in a v1 List.
export function readRuntimeInstallationObject(
	io: Pick<InstallationAdmission, "request">,
	declaration: ObjectRecord,
): ObjectRecord {
	const name = declaration.metadata.name;
	const output = apiOutput(io, name, ["get", "-f", "-", "-o", "json"], declaration);
	const response = decode<
		(ObjectRecord & {
			items?: ObjectRecord[];
			metadata: ObjectRecord["metadata"] & {
				continue?: string;
				remainingItemCount?: number;
			};
		}) | null
	>(output, "Runtime installation readback", name);

	let object: ObjectRecord | null = response;
	if (response?.kind === "List") {
		const { metadata, items, apiVersion } = response;
		if (
			apiVersion !== "v1" ||
			!Array.isArray(items) ||
			items.length !== 1 ||
			(metadata?.continue !== undefined && metadata.continue !== "") ||
			(metadata?.remainingItemCount !== undefined && metadata.remainingItemCount !== 0)
		) {
			throw controlledFailure({
				phase: "api",
				object: name,
				result: "runtime-installation-list-invalid",
				exit: "unknown",
			});
		}
		object = items[0];
	}
	if (!object?.metadata || !same(identity(object), identity(declaration))) {
		throw controlledFailure({
			phase: "api",
			object: name,
			result: "runtime-installation-target-mismatch",
			exit: "unknown",
		});
	}
	return object;
}

function originalCaller(io: InstallationAdmission) {
	const record = apiObject<{ status?: { userInfo?: { username?: string } } }>(
		io,
		"Original installer identity could not be verified",
		["auth", "whoami", "-o", "json"],
	);
	const caller = record.status?.userInfo?.username;
	const valid =
		typeof caller === "string" &&
			caller &&
			caller !== io.writer &&
			sha256(caller) === io.callerSha256;
	if (!valid) throw controlledFailure({ phase: "api", object: "installer", result: "identity-mismatch", exit: "unknown" });
	verifyNamespace(
		apiObject(io, "Original namespace could not be read", [
			"get",
			"namespace",
			namespace,
			"-o",
			"json",
		]),
		io.namespaceUid,
	);
	return caller;
}

const matchPath = "/spec/matchConditions/0/expression";
const probeLabel = "agent-infra.agora.io/ack-4438-admission-probe";

function temporaryPolicy(declared: ObjectRecord, caller: string, manifest: Declaration) {
	const temporary = structuredClone(declared);
	const spec = temporary.spec as { matchConditions: { name: string; expression: string }[] };
	if (!(spec.matchConditions.length === 1 && spec.matchConditions[0].name === "dedicated-oidc"))
		throw controlledFailure({ phase: "patch", object: declared.metadata.name, result: "unexpected-match-condition", exit: "unknown" });
	const match = spec.matchConditions[0];
	const q = JSON.stringify;
	match.expression = `(${match.expression}) || (request.userInfo.username == ${q(caller)} && request.dryRun == true && request.operation == "CREATE" && request.namespace == ${q(namespace)} && object.metadata.name == ${q(manifest.metadata.name)})`;
	return temporary;
}

function expression(object: ObjectRecord) {
	return (object.spec as { matchConditions: { expression: string }[] }).matchConditions[0]
		.expression;
}

function revision(object: ObjectRecord): Revision {
	const { uid, resourceVersion, generation } = object.metadata;
	const valid = uid &&
			namespaceUidPattern.test(uid) &&
			resourceVersion &&
			positiveInteger.test(resourceVersion) &&
			typeof generation === "number" &&
			Number.isSafeInteger(generation) &&
			generation > 0;
	if (!valid) throw controlledFailure({ phase: "api", object: object.metadata.name, result: "invalid-policy-revision", exit: "unknown" });
	return { uid, resourceVersion, generation, sha256: digest(object.spec) };
}

function verifyRevision(actual: Revision, expected: Revision, name: string, exactVersion = false) {
	const valid = actual.uid === expected.uid && actual.generation === expected.generation && actual.sha256 === expected.sha256 &&
		(exactVersion ? actual.resourceVersion === expected.resourceVersion : BigInt(actual.resourceVersion) >= BigInt(expected.resourceVersion));
	if (!valid) throw controlledFailure({ phase: "api", object: name, result: "revision-drift", exit: "unknown" });
}

function verifyTransition(next: Revision, previous: Revision, desired: ObjectRecord) {
	const valid =
		next.uid === previous.uid &&
			next.generation === previous.generation + 1 &&
			positiveInteger.test(next.resourceVersion) &&
			BigInt(next.resourceVersion) > BigInt(previous.resourceVersion) &&
			next.sha256 === digest(desired.spec);
	if (!valid) throw controlledFailure({ phase: "patch", object: desired.metadata.name, result: "invalid-write-receipt", exit: "unknown" });
}

function probeManifest(name: string) {
	const manifest = declaredObjects().objects.find((object) => policyName(object.kind) === name);
	if (!manifest) throw controlledFailure({ phase: "admission", object: name, result: "unknown-policy", exit: "unknown" });
	return manifest;
}

function policyHistory(
	declaration: ObjectRecord,
	receipt: ObjectRecord,
	journal: ProbeJournal,
	caller: string,
	recover: boolean,
) {
	const name = declaration.metadata.name;
	const temporary = temporaryPolicy(declaration, caller, probeManifest(name));
	if (receipt.spec === undefined) throw controlledFailure({ phase: "api", object: name, result: "missing-receipt-spec", exit: "unknown" });
	let expected = revision({ ...receipt, spec: receipt.spec });
	let pending: Trial | undefined;
	for (const trial of journal.trials.filter((item) => item.name === name)) {
		if (pending || !positiveInteger.test(trial.before?.resourceVersion ?? ""))
			throw controlledFailure({ phase: "journal", object: name, result: "invalid-trial-order", exit: "unknown" });
		verifyRevision(trial.before, expected, name);
		if (!trial.opened) throw controlledFailure({ phase: "patch", object: name, result: "missing-temporary-receipt", exit: "unknown" });
		verifyTransition(trial.opened, trial.before, temporary);
		if (!trial.closed) {
			if (!recover) throw controlledFailure({ phase: "probe", object: name, result: "pending-retraction", exit: "unknown" });
			pending = trial;
			expected = trial.opened;
		} else {
			verifyTransition(trial.closed, trial.opened, declaration);
			expected = trial.closed;
		}
	}
	return { expected, pending, declaration: pending ? temporary : declaration };
}

function livePolicy(io: InstallationAdmission, name: string) {
	return apiObject<ObjectRecord>(io, `Policy read failed: ${name}`, [
		"get",
		"validatingadmissionpolicy",
		name,
		"-o",
		"json",
	]);
}

function liveBinding(io: InstallationAdmission, expected: ObjectRecord, receipt?: ObjectRecord) {
	const name = expected.metadata.name;
	const read = apiObject<ObjectRecord>(io, `Binding read failed: ${name}`, [
		"get",
		"validatingadmissionpolicybinding",
		name,
		"-o",
		"json",
	]);
	const valid =
		same(definition(read), definition(expected)) &&
			same(read.metadata.uid, expected.metadata.uid) &&
			read.metadata.resourceVersion === expected.metadata.resourceVersion &&
			read.metadata.generation === expected.metadata.generation &&
		(!receipt ||
			(same(identity(receipt), identity(expected)) &&
				namespaceUidPattern.test(receipt.metadata.uid ?? "") &&
				positiveInteger.test(receipt.metadata.resourceVersion ?? "") &&
				receipt.spec !== undefined &&
				same(receipt.spec, expected.spec) &&
				read.metadata.uid === receipt.metadata.uid &&
			read.metadata.resourceVersion === receipt.metadata.resourceVersion &&
				receipt.metadata.generation === 1)) &&
			!read.metadata.deletionTimestamp;
	if (!valid) throw controlledFailure({ phase: "api", object: name, result: "binding-drift", exit: "unknown" });
}

function checkPolicy(object: ObjectRecord, expected: ObjectRecord) {
	if (!(same(definition(object), definition(expected)) && !object.metadata.deletionTimestamp))
		throw controlledFailure({ phase: "api", object: expected.metadata.name, result: "policy-drift", exit: "unknown" });
}

function waitForGeneration(io: InstallationAdmission, expected: ObjectRecord, written: Revision) {
	const name = expected.metadata.name;
	const observed = io.request([
		"wait",
		`validatingadmissionpolicy/${name}`,
		`--for=jsonpath={.status.observedGeneration}=${written.generation}`,
		"--timeout=20s",
	]);
	if (observed.status !== 0)
		throw controlledFailure({ phase: "wait", object: name, result: "type-check-failed", exit: observed.status ?? "unknown" });
	const live = livePolicy(io, name);
	checkPolicy(live, expected);
	verifyRevision(revision(live), written, name);
	verifyObserved(live);
	return live;
}

function changeMatch(io: InstallationAdmission, live: ObjectRecord, desired: ObjectRecord, onReceipt?: (receipt: Revision) => void) {
	const before = revision(live);
	const name = desired.metadata.name;
	const patch = [
			{ op: "test", path: "/metadata/uid", value: before.uid },
			{ op: "test", path: "/metadata/resourceVersion", value: before.resourceVersion },
			{ op: "test", path: "/spec", value: live.spec },
			{ op: "replace", path: matchPath, value: expression(desired) },
	];
	let patchDirectory: string;
	try { patchDirectory = mkdtempSync(`${io.patchDirectory}/probe-patch-`); } catch { throw controlledFailure({ phase: "patch", object: name, result: "temp-directory-create-failed", exit: "unknown" }); }
	const patchPath = `${patchDirectory}/patch.json`;
	let written: ObjectRecord | undefined;
	let cleanupError: unknown;
	try {
		try { writeFileSync(patchPath, encodePolicyPatch(patch), { mode: 0o600 }); } catch { throw controlledFailure({ phase: "patch", object: name, result: "patch-file-write-failed", exit: "unknown" }); }
		written = apiObject<ObjectRecord>(io, `Policy match PATCH failed: ${name}`, [
			"patch", "validatingadmissionpolicy", name, "--type=json",
			`--patch-file=${patchPath}`, "-o", "json",
		]);
	} finally {
		try { unlinkSync(patchPath); } catch (error) { cleanupError = error; }
		try { rmdirSync(patchDirectory); } catch (error) { cleanupError ??= error; }
	}
	if (!written) throw controlledFailure({ phase: "patch", object: name, result: "missing-write-receipt", exit: "unknown" });
	checkPolicy(written, desired);
	const after = revision(written);
	verifyTransition(after, before, desired);
	onReceipt?.(after);
	if (cleanupError) throw controlledFailure({ phase: "patch", object: name, result: "cleanup-failed", exit: "unknown" });
	return after;
}

function retract(
	io: InstallationAdmission,
	declaration: ObjectRecord,
	temporary: ObjectRecord,
	trial: Trial,
) {
	const live = livePolicy(io, trial.name);
	if (trial.closed) {
		checkPolicy(live, declaration);
		verifyRevision(revision(live), trial.closed, trial.name);
		try { io.save(); } catch { throw controlledFailure({ phase: "journal", object: trial.name, result: "closed-receipt-save-failed-retry", exit: "unknown" }); }
		return;
	}
	if (!trial.opened) throw controlledFailure({ phase: "patch", object: trial.name, result: "missing-temporary-receipt", exit: "unknown" });
	checkPolicy(live, temporary);
	verifyRevision(revision(live), trial.opened, trial.name);
	try {
		trial.closed = changeMatch(io, live, declaration, (receipt) => {
			trial.closed = receipt;
		});
	} catch (error) {
		if (trial.closed) {
			try { io.save(); } catch {
				throw controlledFailure({ phase: "journal", object: trial.name, result: "closed-receipt-save-failed-retry", exit: "unknown" });
			}
		}
		throw error;
	}
	try { io.save(); } catch { throw controlledFailure({ phase: "journal", object: trial.name, result: "closed-receipt-save-failed-retry", exit: "unknown" }); }
	waitForGeneration(io, declaration, trial.closed);
}

function observeDenial(io: InstallationAdmission, name: string, manifest: Declaration) {
	const args = ["create", "--dry-run=server", "-f", "-", "-o", "json"];
	const expected = `ValidatingAdmissionPolicy '${name}' with binding '${name}' denied request: Receiver object differs from the reviewed declaration`;
	const negative = {
		...manifest,
		metadata: {
			...manifest.metadata,
			labels: { ...manifest.metadata.labels, [probeLabel]: "true" },
		},
	};
	const deadline = Date.now() + 12_000;
	const diagnose = (result: ReturnType<InstallationAdmission["request"]>) => {
		if (result.status === 0) return "allowed";
		const forbidden = result.stderr
			.split("\n")
			.find((line) => line.startsWith("Error from server (Forbidden):"));
		if (result.status === 1 && forbidden?.trimEnd().endsWith(expected))
			return "exact admission denial";
		if (result.status === 1 && forbidden?.includes("cannot create resource"))
			return "authorization denied";
		return "other API or transport failure";
	};
	while (true) {
		const result = io.request(args, negative);
		const decision = diagnose(result);
		if (decision === "exact admission denial") break;
		if (result.status === 0 && Date.now() < deadline) {
			// The policy informer refreshes asynchronously. Only repeat a non-persistent probe.
			Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250);
			continue;
		}
		const resultCode = decision === "authorization denied" ? "authorization-denied" : "admission-denied";
		throw controlledFailure({ phase: "admission", object: name, result: resultCode, exit: result.status ?? "unknown" });
	}
	const positive = io.request(args, manifest);
	if (positive.status !== 0)
		throw controlledFailure({ phase: "admission", object: name, result: "admission-denied", exit: positive.status ?? "unknown" });
	const allowed = decode<Declaration>(positive.stdout, `Invalid legal dry-run response: ${name}`);
	if (!same(identity(allowed), identity(manifest))) throw controlledFailure({ phase: "admission", object: name, result: "wrong-legal-dry-run-target", exit: "unknown" });
	return {
		kind: manifest.kind,
		target: manifest.metadata.name,
		policy: name,
		binding: name,
		denied: true,
		allowed: true,
	};
}

export function verifyReceiverDenials(
	io: InstallationAdmission,
	pairs: PolicyPair[],
	caller = originalCaller(io),
) {
	if (pairs.length !== 6) throw controlledFailure({ phase: "admission", object: "fixed-deny-bindings", result: "incomplete", exit: "unknown" });
	if (!io.journal.trials.every((trial) => trial.closed))
		throw controlledFailure({ phase: "journal", object: "probe-trials", result: "unfinished-trial", exit: "unknown" });
	for (const { live, declaration, binding, bindingReceipt } of pairs) {
		const current = livePolicy(io, declaration.metadata.name);
		checkPolicy(current, declaration);
		verifyRevision(revision(current), revision(live), declaration.metadata.name, true);
		verifyObserved(current);
		liveBinding(io, binding, bindingReceipt);
	}
	const denials = pairs.map(({ declaration, live, binding, bindingReceipt }) => {
		const name = declaration.metadata.name;
		const manifest = probeManifest(name);
		const temporary = temporaryPolicy(declaration, caller, manifest);
		liveBinding(io, binding, bindingReceipt);
		const trial: Trial = { name, before: revision(live) };
		io.journal.trials.push(trial);
		try { io.save(); } catch { throw controlledFailure({ phase: "journal", object: name, result: "trial-intent-save-failed", exit: "unknown" }); }
		let failure: unknown;
		try {
			trial.opened = changeMatch(io, live, temporary, (receipt) => {
				trial.opened = receipt;
			});
			try { io.save(); } catch (error) { failure = error; throw controlledFailure({ phase: "journal", object: name, result: "trial-receipt-save-failed", exit: "unknown" }); }
			waitForGeneration(io, temporary, trial.opened);
			return observeDenial(io, name, manifest);
		} catch (error) {
			failure = failure ?? error;
			throw error;
		} finally {
			if (trial.opened && !trial.closed) {
				try {
					retract(io, declaration, temporary, trial);
				} catch (error) {
					const detail: SafeFailure = error instanceof Error && "failure" in error ? (error as Error & { failure: SafeFailure }).failure : { phase: "patch", object: name, result: "retraction-failed", exit: "unknown" as const };
					throw controlledFailure({ phase: detail.phase, object: detail.object, result: `retraction-${detail.result}`, exit: detail.exit });
				}
			}
		}
	});
	for (const { declaration, binding, bindingReceipt } of pairs) {
		const name = declaration.metadata.name;
		const current = livePolicy(io, name);
		checkPolicy(current, declaration);
		const last = io.journal.trials.findLast((trial) => trial.name === name)?.closed;
		if (!last) throw controlledFailure({ phase: "journal", object: name, result: "missing-retraction-receipt", exit: "unknown" });
		verifyRevision(revision(current), last, name);
		verifyObserved(current);
		liveBinding(io, binding, bindingReceipt);
	}
	verifyNamespace(
		apiObject(io, "Original namespace could not be read", [
			"get",
			"namespace",
			namespace,
			"-o",
			"json",
		]),
		io.namespaceUid,
	);
	return denials;
}

type ReceiptPaths = {
	created: string[];
	readbacks: string[];
	dryRuns: string[];
	writes: (string | null)[];
};
type NativeReceipts = Pick<Snapshot, "created" | "originalReadbacks" | "originalDryRuns" | "writes">;
type Handoff = {
	paths: ReceiptPaths;
	fileDigests: (string | null)[];
	callerSha256: string;
	writeSources: (string | null)[];
	writeSourceRoot: string;
};

function handoffFailure(result: string) {
	return controlledFailure({ phase: "journal", object: "handoff", result, exit: "unknown" });
}

function privateDirectory(path: string) {
	if (!isAbsolute(path)) throw handoffFailure("path-not-absolute");
	const parent = lstatSync(dirname(path));
	if (!(parent.isDirectory() && parent.uid === process.getuid?.() && (parent.mode & 0o077) === 0)) {
		throw handoffFailure("directory-not-private");
	}
}

export function readPrivate(path: string, seen = new Set<string>()) {
	let fd: number | undefined;
	try {
		privateDirectory(path);
		fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
		const info = fstatSync(fd);
		const inode = `${info.dev}:${info.ino}`;
		if (!info.isFile() || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0 || info.nlink !== 1) {
			throw handoffFailure("file-not-private");
		}
		if (seen.has(inode)) throw handoffFailure("shared-inode");
		seen.add(inode);
		return readFileSync(fd, "utf8");
	} catch (error) {
		if (error instanceof Error && "failure" in error) throw error;
		throw handoffFailure("input-read-failed");
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
}

function fileDigest(text: string) {
	return createHash("sha256").update(text).digest("hex");
}

function nativeReceipts(paths: ReceiptPaths, seen: Set<string>) {
	if (!(Array.isArray(paths?.created) && paths.created.length === 3 &&
		Array.isArray(paths.readbacks) && paths.readbacks.length === 3 &&
		Array.isArray(paths.dryRuns) && paths.dryRuns.length === 3 &&
		Array.isArray(paths.writes) && paths.writes.length === 18)) throw handoffFailure("invalid-source-layout");

	const fileDigests: (string | null)[] = [];
	const read = (path: string | null) => {
		if (path === null) {
			fileDigests.push(null);
			return null;
		}
		const text = readPrivate(path, seen);
		fileDigests.push(fileDigest(text));
		const receipt = decode<ObjectRecord>(text, "Invalid native receipt");
		if (!(receipt?.metadata && typeof receipt.metadata.name === "string")) {
			throw handoffFailure("invalid-native-receipt");
		}
		return receipt;
	};
	const required = (group: string[]) => group.map((path) => {
		const value = read(path);
		if (value === null) throw handoffFailure("missing-original-receipt");
		return value;
	});
	const receipts: NativeReceipts = {
		created: required(paths.created),
		originalReadbacks: required(paths.readbacks),
		originalDryRuns: required(paths.dryRuns),
		writes: paths.writes.map(read),
	};
	return { receipts, fileDigests };
}

type HandoffStage = "initial" | "finish";

export function verifyHistoricalSources(fileDigests: (string | null)[], stage: HandoffStage) {
	const originalFiles = fileDigests.slice(0, 9);
	if (!same(originalFiles, originalEvidenceDigests) || digest(originalFiles) !== originalEvidenceRoot) {
		throw handoffFailure("original-evidence-root-mismatch");
	}

	const admissionFiles = fileDigests.slice(9, 21);
	if (!same(admissionFiles, installedAdmissionDigests) ||
		digest(admissionFiles.filter((value) => value !== null)) !== installedAdmissionRoot) {
		throw handoffFailure("installed-admission-root-mismatch");
	}

	const rbacFiles = fileDigests.slice(21);
	const rbacComplete = stage === "finish"
		? rbacFiles.every((value) => value !== null && /^[a-f0-9]{64}$/u.test(value))
		: rbacFiles.every((value) => value === null);
	if (rbacFiles.length !== 6 || !rbacComplete) {
		throw handoffFailure("rbac-source-layout-mismatch");
	}
}

export function prepareBootstrapHandoff(
	sourcePath: string,
	handoffPath: string,
	callerPath: string,
	original: ObjectRecord[],
	desired: ObjectRecord[],
	verifyFixedSources = true,
	stage: HandoffStage = "initial",
) {
	const seen = new Set<string>();
	const paths = decode<ReceiptPaths>(readPrivate(sourcePath, seen), "Invalid source paths");
	const callerSha256 = readCaller(callerPath, seen);
	const { receipts, fileDigests } = nativeReceipts(paths, seen);
	if (verifyFixedSources) verifyHistoricalSources(fileDigests, stage);
	const firstWrites = verifyOriginalReceipts(original, receipts);
	for (const [index, receipt] of receipts.writes.entries()) {
		if (!receipt) continue;
		const item = desired[index];
		if (index === 0 || index === 2) throw handoffFailure("unexpected-retained-write");
		const generation = item.kind === policy ? index === deploymentPolicyIndex ? 2 : 1 : item.kind === binding ? 1 : undefined;
		verifyLive(receipt, item, receipt, generation);
		if (index === deploymentPolicyIndex) {
			verifyTransition(revision(receipt), revision(firstWrites[deploymentReceiptIndex]), item);
		}
	}
	const writeSources = receipts.writes.map((receipt) => receipt ? receiptSource(receipt) : null);
	const handoff: Handoff = {
		paths, fileDigests, callerSha256, writeSources,
		writeSourceRoot: receiptSourceRoot(writeSources),
	};
	const text = JSON.stringify(handoff) + "\n";
	try {
		privateDirectory(handoffPath);
		writeFileSync(handoffPath, text, { flag: "wx", mode: 0o600 });
	} catch (error) {
		if (error instanceof Error && "failure" in error) throw error;
		throw handoffFailure("handoff-create-failed");
	}
	return { sha256: fileDigest(text), writeSourceRoot: handoff.writeSourceRoot };
}

export function writeExclusiveOutput(path: string, text: string) {
	privateDirectory(path);
	const temporary = `${path}.tmp-${process.pid}`;
	let fd: number | undefined;
	try {
		fd = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
		writeFileSync(fd, text);
		fsyncSync(fd);
		closeSync(fd);
		fd = undefined;
		linkSync(temporary, path);
	} catch (error) {
		if (error instanceof Error && "failure" in error) throw error;
		throw handoffFailure("output-create-failed");
	} finally {
		if (fd !== undefined) closeSync(fd);
		try { unlinkSync(temporary); } catch { /* preserve the primary failure */ }
	}
}

export function readCaller(path: string, seen = new Set<string>()) {
	const fingerprint = readPrivate(path, seen).trim();
	if (!/^[a-f0-9]{64}$/u.test(fingerprint)) throw handoffFailure("invalid-caller-fingerprint");
	return fingerprint;
}

export function readBootstrapHandoff(
	handoffPath: string,
	expectedHandoffSha256: string,
	snapshotPath: string,
	callerPath: string,
	stage?: HandoffStage,
) {
	const seen = new Set<string>();
	const handoffText = readPrivate(handoffPath, seen);
	if (fileDigest(handoffText) !== expectedHandoffSha256) throw handoffFailure("handoff-digest-mismatch");
	const handoff = decode<Handoff>(handoffText, "Invalid protected handoff");
	const snapshot = decode<Snapshot>(readPrivate(snapshotPath, seen), "Invalid installation snapshot");
	const callerSha256 = readCaller(callerPath, seen);
	const { receipts, fileDigests } = nativeReceipts(handoff.paths, seen);
	if (stage) verifyHistoricalSources(fileDigests, stage);
	if (!same(fileDigests, handoff.fileDigests)) throw handoffFailure("native-file-digest-mismatch");
	if (callerSha256 !== handoff.callerSha256) throw handoffFailure("caller-receipt-mismatch");
	if (!same(snapshot.created, receipts.created) || !same(snapshot.writes, receipts.writes)) {
		throw handoffFailure("snapshot-source-mismatch");
	}
	const writeSources = receipts.writes.map((receipt) => receipt ? receiptSource(receipt) : null);
	if (!same(writeSources, handoff.writeSources) || receiptSourceRoot(writeSources) !== handoff.writeSourceRoot) {
		throw handoffFailure("write-source-root-mismatch");
	}
	return {
		callerSha256,
		snapshot: {
			...snapshot,
			...receipts,
			writeSources,
			writeSourceRoot: handoff.writeSourceRoot,
		},
	};
}

function verifyOriginalReceipts(
	original: ObjectRecord[],
	{ created, originalReadbacks, originalDryRuns }: Pick<Snapshot, "created" | "originalReadbacks" | "originalDryRuns">,
) {
	return originalWrites.map(({ index, uid, rv }, position) => {
		const declared = original[index];
		const receipt = created[position];
		const fail = (result: string) => controlledFailure({
			phase: "api", object: declared.metadata.name, result, exit: "unknown",
		});
		if (!(receipt && same(identity(receipt), identity(declared)) &&
			receipt.metadata.uid === uid &&
			receipt.metadata.resourceVersion === rv &&
			receipt.metadata.generation === 1 &&
			!receipt.metadata.deletionTimestamp)) throw fail("original-receipt-mismatch");

		if (receipt.spec !== undefined) {
			if (!same(definition(receipt), definition(declared))) throw fail("original-receipt-mismatch");
			return receipt;
		}

		const readback = originalReadbacks?.[position];
		const dryRun = originalDryRuns?.[position];
		if (!(readback && dryRun &&
			same(definition(readback), definition(declared)) &&
			same(definition(dryRun), definition(declared)) &&
			!readback.metadata.deletionTimestamp &&
			!dryRun.metadata.deletionTimestamp &&
			readback.metadata.uid === uid &&
			readback.metadata.generation === 1 &&
			dryRun.metadata.generation === 1 &&
			dryRun.metadata.resourceVersion === undefined &&
			positiveInteger.test(readback.metadata.resourceVersion ?? "") &&
			BigInt(readback.metadata.resourceVersion!) > BigInt(rv))) {
			throw fail("original-history-mismatch");
		}
		return readback;
	});
}

export function planBootstrapResume(
	stage: Stage,
	original: ObjectRecord[],
	desired: ObjectRecord[],
	snapshot: Snapshot,
	admission?: InstallationAdmission,
) {
	const { live, writes, created } = snapshot;
	if (!(original.length === 18 &&
			desired.length === 18 &&
			live.length === 18 &&
			writes.length === 18 &&
			created.length === 3)) throw controlledFailure({ phase: "api", object: "bootstrap-snapshot", result: "shape-invalid", exit: "unknown" });
	verifyNamespace(snapshot.namespace, namespaceUid);
	if (!(snapshot.installationPresent === false && snapshot.unexpectedAccess === false)) throw controlledFailure({ phase: "rbac", object: "installer", result: "unexpected-authorization", exit: "unknown" });
	const originalReceipts = verifyOriginalReceipts(original, snapshot);

	const probeStage = stage === "probe-and-plan-rbac";
	const recovering = stage === "retract-probe";
	const useJournal = probeStage || recovering || stage === "finish";
	let caller: string | undefined;
	if (useJournal) {
		if (!(admission && admission.namespaceUid === namespaceUid)) throw controlledFailure({ phase: "journal", object: "probe-journal", result: "missing-admission-context", exit: "unknown" });
		const { journal } = admission;
		if (!(journal.source === probeJournalSource(desired, admission.callerSha256) && Array.isArray(journal.trials))) throw controlledFailure({ phase: "journal", object: "probe-journal", result: "source-mismatch", exit: "unknown" });
		const names = new Set(
			desired.filter((item) => item.kind === policy).map((item) => item.metadata.name),
		);
		if (!journal.trials.every((trial) => names.has(trial.name))) throw controlledFailure({ phase: "journal", object: "probe-journal", result: "unknown-policy", exit: "unknown" });
			if (!(journal.trials.filter((trial) => !trial.closed).length === (recovering ? 1 : 0) && (!recovering || !journal.trials.at(-1)?.closed))) throw controlledFailure({ phase: "journal", object: "probe-journal", result: "unexpected-pending-trial", exit: "unknown" });
		caller = originalCaller(admission);
	}

	const create: ObjectRecord[] = [];
	const pairs: PolicyPair[] = [];
	let retraction: { declaration: ObjectRecord; temporary: ObjectRecord; trial: Trial } | undefined;
	for (const [index, item] of desired.entries()) {
		const priorIndex = originalWrites.findIndex((entry) => entry.index === index);
		const before = original[index];
			if (!(index === deploymentPolicyIndex
				? same(withoutChangedExpressions(before), withoutChangedExpressions(item))
				: same(before, item)
			)) throw controlledFailure({ phase: "api", object: item.metadata.name, result: "source-change", exit: "unknown" });
		const retained = priorIndex >= 0 && (index !== deploymentPolicyIndex || stage === "repair");
		if (retained && writes[index] !== null) throw controlledFailure({ phase: "api", object: item.metadata.name, result: "unexpected-retained-write", exit: "unknown" });
		const mustExist =
			retained ||
			stage === "finish" ||
			(stage !== "repair" && item.kind === policy) ||
			((probeStage || recovering) && item.kind === binding);
		if (!mustExist) {
			if (!(live[index] === null && writes[index] === null)) throw controlledFailure({ phase: "api", object: item.metadata.name, result: "unexpected-existing-object", exit: "unknown" });
			if (
				(stage === "repair" && item.kind === policy) ||
				(stage === "bindings" && item.kind === binding) ||
				probeStage
			)
				create.push(item);
			continue;
		}

		const receipt = retained ? originalReceipts[priorIndex] : writes[index];
		if (!(receipt && same(identity(receipt), identity(item)))) throw controlledFailure({ phase: "api", object: item.metadata.name, result: "missing-write-receipt", exit: "unknown" });
		if ((probeStage || recovering || stage === "finish") && !retained) {
			const source = snapshot.writeSources?.[index];
			if (!(source && source === receiptSource(receipt))) throw controlledFailure({ phase: "api", object: item.metadata.name, result: "untrusted-receipt-source", exit: "unknown" });
			if (!snapshot.writeSourceRoot || receiptSourceRoot(snapshot.writeSources ?? []) !== snapshot.writeSourceRoot) throw controlledFailure({ phase: "api", object: item.metadata.name, result: "receipt-source-root-drift", exit: "unknown" });
		}
		if (index === deploymentPolicyIndex && !retained) {
			const prior = revision(originalReceipts[deploymentReceiptIndex]);
			const repaired = revision(receipt);
			if (repaired.uid !== prior.uid) throw controlledFailure({ phase: "api", object: item.metadata.name, result: "deployment-uid-mismatch", exit: "unknown" });
			verifyTransition(repaired, prior, item);
		}
		const generation =
			item.kind === policy
				? index === deploymentPolicyIndex && !retained
					? 2
					: 1
				: item.kind === binding
					? 1
					: undefined;
		if (receipt.metadata.generation !== generation) throw controlledFailure({ phase: "api", object: item.metadata.name, result: "write-generation-mismatch", exit: "unknown" });
		const existing = live[index];
		if (item.kind === policy && admission && caller && useJournal) {
	if (!existing) throw controlledFailure({ phase: "api", object: item.metadata.name, result: "missing-policy", exit: "unknown" });
			if (recovering && admission.journal.trials.some((trial) => trial.name === item.metadata.name && trial.closed === undefined && existing && same(definition(existing), definition(item)))) {
				const pending = admission.journal.trials.find((trial) => trial.name === item.metadata.name && trial.closed === undefined);
				if (pending?.opened) {
					const liveRevision = revision(existing);
					if (pending.opened.uid !== liveRevision.uid || pending.opened.generation !== liveRevision.generation || pending.opened.sha256 !== liveRevision.sha256 || BigInt(liveRevision.resourceVersion) < BigInt(pending.opened.resourceVersion))
						throw controlledFailure({ phase: "journal", object: item.metadata.name, result: "pending-recovery-revision-mismatch", exit: "unknown" });
					pending.closed = liveRevision;
					try { admission.save(); } catch { throw controlledFailure({ phase: "journal", object: item.metadata.name, result: "closed-receipt-save-failed-retry", exit: "unknown" }); }
				}
			}
			if (!same(definition(receipt), definition(item))) throw controlledFailure({ phase: "api", object: item.metadata.name, result: "write-definition-mismatch", exit: "unknown" });
			const history = policyHistory(item, receipt, admission.journal, caller, recovering);
			checkPolicy(existing, history.declaration);
			verifyRevision(revision(existing), history.expected, item.metadata.name);
			if (history.pending) {
				retraction = { declaration: item, temporary: history.declaration, trial: history.pending };
			} else {
				verifyObserved(existing);
			}
			const liveDeny = live[index + 1];
			const bindingReceipt = writes[index + 1];
			if (!(liveDeny && bindingReceipt && liveDeny.kind === binding && liveDeny.metadata.name === item.metadata.name)) throw controlledFailure({ phase: "admission", object: item.metadata.name, result: "missing-deny-binding", exit: "unknown" });
			if (!(bindingReceipt.spec !== undefined && same(bindingReceipt.spec, liveDeny.spec))) throw controlledFailure({ phase: "admission", object: item.metadata.name, result: "binding-spec-mismatch", exit: "unknown" });
			if (!(
				namespaceUidPattern.test(bindingReceipt.metadata.uid ?? "") &&
				positiveInteger.test(bindingReceipt.metadata.resourceVersion ?? "") &&
				bindingReceipt.metadata.generation === 1
			)) throw controlledFailure({ phase: "admission", object: item.metadata.name, result: "binding-receipt-metadata-mismatch", exit: "unknown" });
			pairs.push({ declaration: item, live: existing, binding: liveDeny, bindingReceipt });
		} else {
			verifyLive(existing, retained ? before : item, receipt, generation);
			if (item.kind === policy && !(index === deploymentPolicyIndex && stage === "repair"))
				verifyObserved(existing);
		}
	}

	let patch: ReturnType<typeof deploymentPolicyPatch> | undefined;
	if (stage === "repair") {
		const existing = live[deploymentPolicyIndex];
		if (!(existing?.metadata.uid && existing.metadata.resourceVersion)) throw controlledFailure({ phase: "patch", object: desired[deploymentPolicyIndex].metadata.name, result: "missing-deployment-revision", exit: "unknown" });
		patch = deploymentPolicyPatch(
			existing.metadata.uid,
			existing.metadata.resourceVersion,
			desired[deploymentPolicyIndex].spec,
		);
	}
	let denials: ReturnType<typeof verifyReceiverDenials> | undefined;
	if (probeStage && admission && caller) {
		verifyAbsentRBAC(admission, create);
		denials = verifyReceiverDenials(admission, pairs, caller);
		verifyAbsentRBAC(admission, create);
	} else if (recovering && admission) {
		verifyAbsentRBAC(admission, desired.slice(12));
		if (!retraction && admission.journal.trials.some((trial) => !trial.closed))
			throw controlledFailure({ phase: "probe", object: "retraction", result: "missing-pending-retraction", exit: "unknown" });
		if (!retraction) return { patch, denials, create: [] };
		for (const pair of pairs) {
			const name = pair.declaration.metadata.name;
			const current = livePolicy(admission, name);
			checkPolicy(
				current,
				name === retraction.trial.name ? retraction.temporary : pair.declaration,
			);
			verifyRevision(revision(current), revision(pair.live), name, true);
			liveBinding(admission, pair.binding, pair.bindingReceipt);
		}
		retract(admission, retraction.declaration, retraction.temporary, retraction.trial);
	}
	return {
		patch,
		denials,
		create: probeStage
			? rbacOrder.flatMap((kind) => create.filter((item) => item.kind === kind))
			: create,
	};
}

// The final handoff and journal describe the 18/18 installation before this
// transition. This step reads them without adding a write to either record.
type RuntimePolicyPlan = {
	policy: string;
	runtimeImage: string;
	namespaceUid: string;
	before: Revision;
	patch: { op: string; path: string; value: unknown }[];
};

export function planReceiverRuntimePolicy(
	original: ObjectRecord[],
	historical: ObjectRecord[],
	snapshot: Snapshot,
	admission: InstallationAdmission,
	runtime: Pick<ReturnType<typeof receiverRuntime>, "image" | "publicImage">,
	written?: ObjectRecord,
	pull?: { priorRuntimeWrite?: ObjectRecord; planned?: RuntimePolicyPlan },
) {
	planBootstrapResume("finish", original, historical, snapshot, admission);
	const candidate = declaredObjects(undefined, runtime.image, Boolean(pull));
	const target = historical[deploymentPolicyIndex];
	const buildAdmission = (objects: Declaration[]) => admissionObjects(namespaceUid, admission.writer, objects);
	const next = buildAdmission(candidate.objects);
	const accepted = next[deploymentPolicyIndex];
	const baseline = buildAdmission(declaredObjects().objects);
	if (!(runtime.image !== image &&
		runtime.image.endsWith(runtime.publicImage.slice(runtime.publicImage.indexOf("@"))) &&
		same(baseline, historical.slice(0, 12)) &&
		same(next.filter((_, index) => index !== deploymentPolicyIndex),
			historical.slice(0, 12).filter((_, index) => index !== deploymentPolicyIndex)))) {
		throw controlledFailure({ phase: "patch", object: target.metadata.name, result: "runtime-policy-diff", exit: "unknown" });
	}

	const historicalPolicy = snapshot.live[deploymentPolicyIndex]!;
	const priorRuntimeWrite = pull?.priorRuntimeWrite;
	const priorRuntimePolicy = buildAdmission(declaredObjects(undefined, runtime.image).objects)[deploymentPolicyIndex];
	if (priorRuntimeWrite) {
		checkPolicy(priorRuntimeWrite, priorRuntimePolicy);
		verifyTransition(revision(priorRuntimeWrite), revision(historicalPolicy), priorRuntimePolicy);
	}

	const liveNamespace = apiObject<ObjectRecord>(admission, namespace, ["get", "namespace", namespace, "-o", "json"]);
	verifyNamespace(liveNamespace, namespaceUid);
	if (liveNamespace.metadata.resourceVersion !== snapshot.namespace.metadata.resourceVersion) {
		throw controlledFailure({ phase: "api", object: namespace, result: "namespace-drift", exit: "unknown" });
	}
	if (pull && apiOutput(admission, runtimeProbeName, ["get", "pod", runtimeProbeName, "-n", namespace, "--ignore-not-found", "-o", "json"]).trim()) {
		throw controlledFailure({ phase: "api", object: runtimeProbeName, result: "runtime-probe-present", exit: "unknown" });
	}
	const transition = (old: ObjectRecord, previous: Revision): RuntimePolicyPlan => ({
		policy: target.metadata.name,
		runtimeImage: runtime.publicImage,
		namespaceUid,
		before: previous,
		patch: [
			{ op: "test", path: "/metadata/generation", value: previous.generation },
			{ op: "test", path: "/spec", value: old.spec },
			...deploymentPolicyPatch(previous.uid, previous.resourceVersion, accepted.spec),
		],
	});
	let old = historicalPolicy;
	let previous = revision(old);
	for (const [index, declaration] of historical.entries()) {
		const current = readRuntimeInstallationObject(admission, declaration);
		if (index === deploymentPolicyIndex) {
			if (priorRuntimeWrite) {
				// The native receipt proves the prior transition. Its API readback
				// may have a newer resource version after the type check completes.
				old = priorRuntimeWrite;
				previous = revision(priorRuntimeWrite);
			}
			if (written) {
				if (pull) {
					const planned = pull.planned;
					if (!planned) throw handoffFailure("missing-pull-policy-plan");
					verifyRevision(planned.before, previous, declaration.metadata.name, !priorRuntimeWrite);
					if (!same(planned, transition(old, planned.before))) throw handoffFailure("pull-policy-plan-mismatch");
					previous = planned.before;
				}
				checkPolicy(written, accepted);
				verifyTransition(revision(written), previous, accepted);
				checkPolicy(current, accepted);
				verifyRevision(revision(current), revision(written), declaration.metadata.name);
				verifyObserved(current);
				continue;
			}
			if (priorRuntimeWrite) {
				checkPolicy(current, priorRuntimePolicy);
				verifyRevision(revision(current), previous, declaration.metadata.name);
				verifyObserved(current);
				old = current;
				previous = revision(current);
				continue;
			}
		}
		const expected = snapshot.live[index]!;

		if (!same(definition(current), definition(expected)) ||
			current.metadata.uid !== expected.metadata.uid ||
			current.metadata.resourceVersion !== expected.metadata.resourceVersion ||
			current.metadata.generation !== expected.metadata.generation ||
			current.metadata.deletionTimestamp) {
			throw controlledFailure({ phase: "api", object: declaration.metadata.name, result: "runtime-installation-drift", exit: "unknown" });
		}
	}
	if (written) {
		const { uid, resourceVersion, generation } = revision(written);
		return { declarationDigest: candidate.declarationDigest, runtimePolicy: { uid, resourceVersion, generation } };
	}
	return transition(old, previous);
}

function safeError(error: unknown) {
	if (error instanceof ReceiptError && /^ACK_4438_RUNTIME_[A-Z_]+$/u.test(error.message)) return error.message;
	const failure = error instanceof Error && "failure" in error ? (error as Error & { failure?: SafeFailure }).failure : undefined;
	if (!failure) return "installer operation failed; phase=probe; object=protected-bootstrap; result=internal-failure; exit=1";
	return `installer operation failed; phase=${failure.phase}; object=${failure.object}; result=${failure.result}; exit=${failure.exit}`;
}

function controlledFailure(failure: SafeFailure): Error & { failure: SafeFailure } {
	const error = new Error("controlled installer failure") as Error & { failure: SafeFailure };
	error.failure = failure;
	return error;
}

function verifyAbsentRBAC(admission: InstallationAdmission, rbac: ObjectRecord[]) {
	for (const item of rbac) {
		const response = admission.request(
			["get", "--ignore-not-found", "-f", "-", "-o", "name"],
			item,
		);
		if (!(response.status === 0 && response.stdout.trim() === ""))
			throw controlledFailure({ phase: "rbac", object: item.metadata.name, result: "unexpected-existing-or-unreadable", exit: response.status ?? "unknown" });
	}
}

function protectedJournal(path: string, source: string, allowNew: boolean) {
	let parent;
	try { parent = lstatSync(dirname(path)); } catch { throw controlledFailure({ phase: "journal", object: path, result: "journal-directory-read-failed", exit: "unknown" }); }
	if (!(isAbsolute(path) &&
			parent.isDirectory() &&
			parent.uid === process.getuid?.() &&
			(parent.mode & 0o077) === 0)) throw controlledFailure({ phase: "journal", object: path, result: "journal-directory-invalid", exit: "unknown" });
	const lockPath = `${path}.lock`;
	let lock: number;
	try { lock = openSync(lockPath, "wx", 0o600); } catch { throw controlledFailure({ phase: "journal", object: path, result: "journal-lock-create-failed", exit: "unknown" }); }
	let released = false;
	let closed = false;
	const release = () => {
		if (released) return;
		if (!closed) {
			try { closeSync(lock); } catch { throw controlledFailure({ phase: "journal", object: path, result: "lock-close-failed", exit: "unknown" }); }
			closed = true;
		}
		try { unlinkSync(lockPath); } catch { throw controlledFailure({ phase: "journal", object: path, result: "lock-release-failed", exit: "unknown" }); }
		released = true;
	};
	try {
		try { writeFileSync(lock, `${process.pid}\n`); } catch { throw controlledFailure({ phase: "journal", object: path, result: "lock-write-failed", exit: "unknown" }); }
		let journal: ProbeJournal;
		let file;
		try { file = lstatSync(path, { throwIfNoEntry: false }); } catch { throw controlledFailure({ phase: "journal", object: path, result: "journal-stat-failed", exit: "unknown" }); }
		if (file) {
			if (!(file.isFile() && file.uid === parent.uid && (file.mode & 0o077) === 0)) throw controlledFailure({ phase: "journal", object: path, result: "journal-file-invalid", exit: "unknown" });
				try { journal = decode(readFileSync(path, "utf8"), "Probe journal is unreadable"); } catch { throw controlledFailure({ phase: "journal", object: path, result: "journal-read-failed", exit: "unknown" }); }
		} else {
			if (!allowNew) throw controlledFailure({ phase: "journal", object: path, result: "journal-missing", exit: "unknown" });
			journal = { source, trials: [] };
		}
		const save = () => {
			const temporary = `${path}.tmp-${process.pid}`;
			let fd: number | undefined;
			try {
				try { fd = openSync(temporary, "wx", 0o600); } catch { throw controlledFailure({ phase: "journal", object: path, result: "journal-temp-open-failed", exit: "unknown" }); }
				try { writeFileSync(fd, JSON.stringify(journal) + "\n"); fsyncSync(fd); } catch { throw controlledFailure({ phase: "journal", object: path, result: "journal-temp-write-failed", exit: "unknown" }); }
			} catch (error) {
				try { unlinkSync(temporary); } catch { /* preserve original failure */ }
				throw error;
			} finally {
				if (fd !== undefined) { try { closeSync(fd); } catch { throw controlledFailure({ phase: "journal", object: path, result: "journal-temp-close-failed", exit: "unknown" }); } }
			}
			try { renameSync(temporary, path); } catch { throw controlledFailure({ phase: "journal", object: path, result: "journal-rename-failed", exit: "unknown" }); }
		};
		return { journal, save, release };
	} catch (error) {
		try { release(); } catch { /* preserve the original failure */ }
		throw error;
	}
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	const [stage, originalPath, inputPath, ownerId, repositoryId, originalCallerPath, journalOrOutputPath, handoffPath, handoffSha256, runtimeOutputPath, runtimeWritePath, priorRuntimePath, pullPlanPath] = process.argv.slice(2);
	let release: (() => void) | undefined;
	try {
		if (!(
			stage === "prepare-handoff" ||
			stage === "prepare-finish-handoff" ||
			stage === "repair" ||
			stage === "bindings" ||
			stage === "probe-and-plan-rbac" ||
			stage === "retract-probe" ||
			stage === "finish" || stage === "plan-runtime-policy" || stage === "verify-runtime-policy" ||
			stage === "plan-pull-policy" || stage === "verify-pull-policy"
		)) throw controlledFailure({ phase: "api", object: "bootstrap", result: "invalid-stage", exit: "unknown" });
		let bytes: Buffer;
		try { bytes = readFileSync(originalPath); } catch { throw controlledFailure({ phase: "api", object: "bootstrap", result: "package-read-failed", exit: "unknown" }); }
		if (createHash("sha256").update(bytes).digest("hex") !== originalPackage) throw controlledFailure({ phase: "api", object: "bootstrap", result: "package-mismatch", exit: "unknown" });
		const original = decode<{ apiVersion: string; kind: string; items: ObjectRecord[] }>(
			bytes.toString("utf8"),
			"Original installation package is invalid",
		);
		if (!(original.apiVersion === "v1" && original.kind === "List")) throw controlledFailure({ phase: "api", object: "bootstrap", result: "invalid-original-package", exit: "unknown" });
		const writer = writerIdentity(ownerId, repositoryId);
		const desired = bootstrapObjects(namespaceUid, writer);
		if (stage === "prepare-handoff" || stage === "prepare-finish-handoff") {
			const handoffStage = stage === "prepare-finish-handoff" ? "finish" : "initial";
			const prepared = prepareBootstrapHandoff(inputPath, journalOrOutputPath, originalCallerPath, original.items, desired, true, handoffStage);
			const output = handoffPath ? `${JSON.stringify(prepared)}\n` : undefined;
			if (output) writeExclusiveOutput(handoffPath, output);
			else console.log(JSON.stringify(prepared));
			process.exit(0);
		}
		const pullStage = stage === "plan-pull-policy" || stage === "verify-pull-policy";
		const runtimeStage = pullStage || stage === "plan-runtime-policy" || stage === "verify-runtime-policy";
		const complete = stage === "finish" || runtimeStage;
		const usesJournal = stage === "probe-and-plan-rbac" || stage === "retract-probe" || complete;
		const handoffStage = complete ? "finish" : "initial";
		const { snapshot, callerSha256 } = readBootstrapHandoff(handoffPath, handoffSha256, inputPath, originalCallerPath, handoffStage);
		const journalPath = journalOrOutputPath;
		let admission: InstallationAdmission | undefined;
		if (usesJournal) {
			const kubeconfig = process.env.ACK_4438_INSTALLER_KUBECONFIG;
			if (!(kubeconfig && originalCallerPath && journalPath)) throw controlledFailure({ phase: "journal", object: "installer", result: "missing-context", exit: "unknown" });
			const file = protectedJournal(
				journalPath,
				probeJournalSource(desired, callerSha256),
				stage === "probe-and-plan-rbac",
			);
			release = file.release;
			admission = {
				writer,
				namespaceUid,
				callerSha256,
				patchDirectory: dirname(journalPath),
				journal: file.journal,
				save: file.save,
				request: (args, manifest) =>
					spawnSync("kubectl", ["--kubeconfig", kubeconfig, "--request-timeout=25s", ...args], {
						encoding: "utf8",
						input: manifest === undefined ? undefined : JSON.stringify(manifest),
						timeout: 30_000,
					}),
			};
		}
		if (runtimeStage) {
			const verifying = stage === "verify-runtime-policy" || stage === "verify-pull-policy";
			if (!runtimeOutputPath || !admission || verifying !== Boolean(runtimeWritePath && runtimeWritePath !== "-") ||
				(!pullStage && priorRuntimePath) || Boolean(pullPlanPath) !== (pullStage && verifying)) {
				throw handoffFailure("runtime-arguments-invalid");
			}
			const runtime = receiverRuntime(process.env, process.env.ACK_4438_REVIEWED_SHA ?? "");
			const written = verifying
				? decode<ObjectRecord>(readPrivate(runtimeWritePath, new Set()), "Runtime policy response invalid")
				: undefined;
			const priorRuntimeWrite = priorRuntimePath && priorRuntimePath !== "-"
				? decode<ObjectRecord>(readPrivate(priorRuntimePath, new Set()), "Prior runtime policy response invalid")
				: undefined;
			const planned = pullPlanPath
				? decode<RuntimePolicyPlan>(readPrivate(pullPlanPath), "Pull Policy plan invalid")
				: undefined;
			const plan = planReceiverRuntimePolicy(original.items, desired, snapshot, admission, runtime, written,
				pullStage ? { priorRuntimeWrite, planned } : undefined);
			writeExclusiveOutput(runtimeOutputPath, JSON.stringify(plan) + "\n");
		} else {
			console.log(JSON.stringify(planBootstrapResume(stage, original.items, desired, snapshot, admission)));
		}
			try { release?.(); } catch { throw controlledFailure({ phase: "journal", object: journalPath ?? "journal", result: "lock-release-failed", exit: "unknown" }); }
		release = undefined;
	} catch (error) {
		console.error(`Bootstrap resume stopped: ${safeError(error)}`);
		process.exitCode = 1;
	} finally {
		try { release?.(); } catch { /* preserve the primary controlled failure */ }
	}
}
