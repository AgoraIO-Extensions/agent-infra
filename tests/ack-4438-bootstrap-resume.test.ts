import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
	bootstrapObjects,
	namespaceBindingLabel,
	policyName,
	writerIdentity,
} from "../deploy/ack/external-service-acceptance/bootstrap.ts";
import {
	type InstallationAdmission,
	type ProbeJournal,
	planBootstrapResume,
	probeJournalSource,
	receiptSource,
	receiptSourceRoot,
	type Snapshot,
} from "../deploy/ack/external-service-acceptance/bootstrap-resume.ts";
import {
	type Declaration,
	namespace,
} from "../deploy/ack/external-service-acceptance/objects.ts";

const namespaceUid = "7c10ed82-51c9-4258-a346-0afd6e938246";
const desired = bootstrapObjects(namespaceUid, writerIdentity("10", "20"));

function fixture() {
	const original = structuredClone(desired);
	// Only the original Deployment validation expressions differ.
	const deployment = original[4];
	assert.ok(
		"spec" in deployment && deployment.spec && deployment.spec.validations,
	);
	deployment.spec.validations[3].expression = "original-a";
	deployment.spec.validations[4].expression = "original-b";
	const created = [
		[0, "71324d7e-76f3-48bf-b6ec-0450fd9e0c81", "74052233"],
		[2, "41f81b9f-ccc3-4832-8d1d-dc4f5bc49066", "74052260"],
		[4, "e3f8319a-b5a2-49a9-a281-b01569401e27", "74052318"],
	].map(([index, uid, resourceVersion]) => ({
		apiVersion: original[Number(index)].apiVersion,
		kind: original[Number(index)].kind,
		metadata: {
			name: original[Number(index)].metadata.name,
			uid: String(uid),
			resourceVersion: String(resourceVersion),
			generation: 1,
		},
		...(original[Number(index)].kind === "ValidatingAdmissionPolicy"
			? { spec: (original[Number(index)] as { spec: unknown }).spec }
			: {}),
	}));
	const observed = (generation: number) => ({
		observedGeneration: generation,
		typeChecking: {},
	});
	const live: Snapshot["live"] = original.map(() => null);
	for (const [i, index] of [0, 2, 4].entries()) {
		live[index] = {
			...original[index],
			metadata: {
				...created[i].metadata,
				resourceVersion: String(
					Number(created[i].metadata.resourceVersion) + 1,
				),
			},
			status: observed(1),
		};
	}
	const snapshot: Snapshot = {
		namespace: {
			apiVersion: "v1",
			kind: "Namespace",
			metadata: {
				name: namespace,
				uid: namespaceUid,
				resourceVersion: "74052221",
				labels: { [namespaceBindingLabel]: namespaceUid },
			},
			status: { phase: "Active" },
		},
		installationPresent: false,
		unexpectedAccess: false,
		created,
		live,
		writes: original.map(() => null),
		writeSources: original.map(() => null),
	};
	return { original, snapshot, observed };
}

function stored(snapshot: Snapshot, index: number) {
	const item = snapshot.live[index];
	assert.ok(item);
	return item;
}

test("the fixed resume plans one Deployment CAS and the other missing policies", () => {
	const { original, snapshot } = fixture();
	const plan = planBootstrapResume("repair", original, desired, snapshot);
	assert.equal(plan.patch?.length, 3);
	assert.deepEqual(plan.patch?.slice(0, 2), [
		{
			op: "test",
			path: "/metadata/uid",
			value: "e3f8319a-b5a2-49a9-a281-b01569401e27",
		},
		{ op: "test", path: "/metadata/resourceVersion", value: "74052319" },
	]);
	assert.deepEqual(
		plan.create.map((object) => object.kind),
		Array(3).fill("ValidatingAdmissionPolicy"),
	);
});

test("unknown origin, drift and unexpected authorization stop the first write", () => {
	const attempts: ((snapshot: Snapshot) => void)[] = [
		(snapshot) => {
			snapshot.created[2].metadata.resourceVersion = "1";
		},
		(snapshot) => {
			stored(snapshot, 0).metadata.uid = "replacement";
		},
		(snapshot) => {
			stored(snapshot, 2).spec = {};
		},
		(snapshot) => {
			stored(snapshot, 4).metadata.resourceVersion = "74052317";
		},
		(snapshot) => {
			snapshot.live[1] = snapshot.created[0];
		},
		(snapshot) => {
			snapshot.live[13] = snapshot.created[0];
		},
		(snapshot) => {
			snapshot.installationPresent = true;
		},
		(snapshot) => {
			snapshot.unexpectedAccess = true;
		},
		(snapshot) => {
			snapshot.namespace.metadata.labels = {};
		},
	];
	for (const invalidate of attempts) {
		const { original, snapshot } = fixture();
		invalidate(snapshot);
		assert.throws(() =>
			planBootstrapResume("repair", original, desired, snapshot),
		);
	}
});

const installer = "original-installer";
const callerSha256 = createHash("sha256").update(installer).digest("hex");

function installedAdmissions() {
	const { original, snapshot, observed } = fixture();
	for (let index = 0; index < 12; index++) {
		if (index === 0 || index === 2) continue;
		const object = desired[index];
		const metadata = {
			...object.metadata,
			uid:
				index === 4
					? snapshot.created[2].metadata.uid
					: `00000000-0000-0000-0000-${String(index).padStart(12, "0")}`,
			resourceVersion: String(74052340 + index),
			generation: index === 4 ? 2 : 1,
		};
		snapshot.writes[index] = {
			apiVersion: object.apiVersion,
			kind: object.kind,
			metadata,
			spec: (object as { spec: unknown }).spec,
		};
		const receipt = snapshot.writes[index];
		assert.ok(receipt);
		snapshot.writeSources[index] = receiptSource(receipt);
		snapshot.live[index] = {
			...object,
			metadata,
			...(object.kind === "ValidatingAdmissionPolicy"
				? { status: observed(metadata.generation) }
				: {}),
		};
	}
	const protectedHandoffSources = [...snapshot.writeSources];
	snapshot.writeSourceRoot = receiptSourceRoot(protectedHandoffSources);
	// The source root comes from an independent protected handoff fixture.
	return { original, snapshot };
}

test("receipt source root rejects writes and sources replaced together", () => {
	const { original, snapshot } = installedAdmissions();
	const { io } = simulatedInstaller(snapshot);
	const replacement = structuredClone(snapshot.writes[5]);
	assert.ok(replacement);
	replacement.metadata.uid = "11111111-1111-4111-8111-111111111111";
	snapshot.writes[5] = replacement;
	snapshot.writeSources[5] = receiptSource(replacement);
	assert.throws(
		() =>
			planBootstrapResume(
				"probe-and-plan-rbac",
				original,
				desired,
				snapshot,
				io,
			),
		(error) =>
			(error as Error & { failure?: { result?: string } }).failure?.result ===
			"receipt-source-root-drift",
	);
});

function simulatedInstaller(snapshot: Snapshot) {
	const state = structuredClone(snapshot);
	const writes: string[] = [];
	const journal: ProbeJournal = {
		source: probeJournalSource(desired, callerSha256),
		trials: [],
	};
	const response = (object: unknown) => ({
		status: 0,
		stdout: JSON.stringify(object),
		stderr: "",
	});
	const io: InstallationAdmission = {
		writer: writerIdentity("10", "20"),
		namespaceUid,
		callerSha256,
		patchDirectory: "/tmp",
		journal,
		save() {
			structuredClone(journal);
		},
		request(args, input) {
			if (args[0] === "auth") {
				assert.deepEqual(args, ["auth", "whoami", "-o", "json"]);
				return response({
					status: {
						userInfo: { username: installer, groups: ["system:authenticated"] },
					},
				});
			}
			if (args[0] === "get" && args[1] === "namespace")
				return response(state.namespace);
			if (args[0] === "get" && args.includes("--ignore-not-found"))
				return { status: 0, stdout: "", stderr: "" };
			if (args[0] === "create") {
				assert.deepEqual(args, [
					"create",
					"--dry-run=server",
					"-f",
					"-",
					"-o",
					"json",
				]);
				const manifest = input as Declaration;
				assert.equal(manifest.metadata.namespace, namespace);
				const name = policyName(manifest.kind);
				const entry = journal.trials.at(-1);
				assert.ok(entry?.opened && !entry.closed && entry.name === name);
				if (
					!manifest.metadata.labels[
						"agent-infra.agora.io/ack-4438-admission-probe"
					]
				)
					return response(manifest);
				return {
					status: 1,
					stdout: "",
					stderr: `Error from server (Forbidden): ValidatingAdmissionPolicy '${name}' with binding '${name}' denied request: Receiver object differs from the reviewed declaration`,
				};
			}
			const object = state.live.find(
				(item) =>
					item &&
					item.metadata.name === args[2] &&
					item.kind.toLowerCase() === args[1],
			);
			if (args[0] === "wait") return response(null);
			assert.ok(object);
			if (args[0] === "get") return response(object);
			assert.equal(args[0], "patch");
			assert.equal(args[1], "validatingadmissionpolicy");
			assert.equal(args[3], "--type=json");
			assert.match(
				args[4],
				/^--patch-file=\/tmp\/probe-patch-[^/]+\/patch\.json$/u,
			);
			assert.deepEqual(args.slice(5), ["-o", "json"]);
			const spec = object.spec as { matchConditions: { expression: string }[] };
			const patchPath = args[4].slice("--patch-file=".length);
			const [uid, version, definition, patch] = JSON.parse(
				readFileSync(patchPath, "utf8"),
			) as {
				op: string;
				path: string;
				value: unknown;
			}[];
			assert.deepEqual(uid, {
				op: "test",
				path: "/metadata/uid",
				value: object.metadata.uid,
			});
			assert.deepEqual(version, {
				op: "test",
				path: "/metadata/resourceVersion",
				value: object.metadata.resourceVersion,
			});
			assert.deepEqual(definition, { op: "test", path: "/spec", value: spec });
			assert.deepEqual(patch, {
				op: "replace",
				path: "/spec/matchConditions/0/expression",
				value: patch.value,
			});
			const entry = journal.trials.at(-1);
			assert.equal(
				entry?.name,
				args[2],
				"intent must be persisted before PATCH",
			);
			assert.equal(typeof patch.value, "string");
			spec.matchConditions[0].expression = String(patch.value);
			if (object.metadata.generation === 1) {
				assert.match(
					spec.matchConditions[0].expression,
					/request.dryRun == true && request.operation == "CREATE"/u,
				);
				assert.match(
					spec.matchConditions[0].expression,
					/request.userInfo.username == "original-installer"/u,
				);
			}
			object.metadata.resourceVersion = String(
				Number(object.metadata.resourceVersion) + 1,
			);
			const generation = Number(object.metadata.generation) + 1;
			object.metadata.generation = generation;
			object.status = { observedGeneration: generation, typeChecking: {} };
			writes.push(args[2]);
			return response(object);
		},
	};
	return { io, state, writes };
}

test("current zero warning and the six original Deny receipts precede any probe writes", () => {
	const { original, snapshot } = installedAdmissions();
	const { io, writes } = simulatedInstaller(snapshot);
	const binding = stored(snapshot, 11);
	const before = binding.spec;
	binding.spec = { validationActions: ["Warn"] };
	assert.throws(() =>
		planBootstrapResume("probe-and-plan-rbac", original, desired, snapshot, io),
	);
	binding.spec = before;
	const object = stored(snapshot, 4);
	const status = object.status;
	for (const invalid of [
		{ observedGeneration: 1, typeChecking: {} },
		{ observedGeneration: 2 },
		{ observedGeneration: 2, typeChecking: { expressionWarnings: [{}] } },
	]) {
		object.status = invalid;
		assert.throws(() =>
			planBootstrapResume(
				"probe-and-plan-rbac",
				original,
				desired,
				snapshot,
				io,
			),
		);
	}
	object.status = status;
	assert.deepEqual(writes, []);
	assert.throws(
		() =>
			planBootstrapResume("probe-and-plan-rbac", original, desired, snapshot),
		(error) =>
			(error as Error & { failure?: { result?: string } }).failure?.result ===
			"missing-admission-context",
	);
});

test("a stale snapshot, foreign journal or unexpected live RBAC prevent the first PATCH", () => {
	const { original, snapshot } = installedAdmissions();
	const { io, state, writes } = simulatedInstaller(snapshot);
	const storedPolicy = stored(state, 0);
	const initialVersion = storedPolicy.metadata.resourceVersion;
	storedPolicy.metadata.resourceVersion = "90000000";
	assert.throws(
		() =>
			planBootstrapResume(
				"probe-and-plan-rbac",
				original,
				desired,
				snapshot,
				io,
			),
		(error) =>
			(error as Error & { failure?: { result?: string } }).failure?.result ===
			"revision-drift",
	);
	storedPolicy.metadata.resourceVersion = initialVersion;
	io.journal.source = "foreign";
	assert.throws(
		() =>
			planBootstrapResume(
				"probe-and-plan-rbac",
				original,
				desired,
				snapshot,
				io,
			),
		(error) =>
			(error as Error & { failure?: { result?: string } }).failure?.result ===
			"source-mismatch",
	);
	io.journal.source = probeJournalSource(desired, callerSha256);
	const request = io.request;
	io.request = (args, input) =>
		args.includes("--ignore-not-found")
			? {
					status: 0,
					stdout: "role.rbac.authorization.k8s.io/already-present",
					stderr: "",
				}
			: request(args, input);
	assert.throws(
		() =>
			planBootstrapResume(
				"probe-and-plan-rbac",
				original,
				desired,
				snapshot,
				io,
			),
		(error) =>
			(error as Error & { failure?: { result?: string } }).failure?.result ===
			"unexpected-existing-or-unreadable",
	);
	assert.deepEqual(writes, []);
});

test("the original caller verifies all six before any RBAC plan and retracts each original UID", () => {
	const { original, snapshot } = installedAdmissions();
	const { io, state, writes } = simulatedInstaller(snapshot);
	const admitted = planBootstrapResume(
		"probe-and-plan-rbac",
		original,
		desired,
		snapshot,
		io,
	);
	assert.equal(admitted.denials?.length, 6);
	assert.deepEqual(
		admitted.create.map((object) => object.kind),
		[
			"Role",
			"Role",
			"ClusterRole",
			"RoleBinding",
			"RoleBinding",
			"ClusterRoleBinding",
		],
	);
	assert.equal(writes.length, 12);
	for (const trial of io.journal.trials) {
		assert.ok(trial.opened && trial.closed);
		assert.equal(trial.closed.uid, trial.before.uid);
		assert.equal(trial.closed.generation, trial.before.generation + 2);
		assert.equal(trial.closed.sha256, trial.before.sha256);
	}
	assert.deepEqual(
		state.live.slice(0, 12).map((object) => object?.spec),
		snapshot.live.slice(0, 12).map((object) => object?.spec),
	);
});

test("a journal save failure after PATCH still retracts the acknowledged temporary Policy", () => {
	const { original, snapshot } = installedAdmissions();
	const { io, writes } = simulatedInstaller(snapshot);
	const save = io.save;
	let failed = false;
	io.save = () => {
		if (
			!failed &&
			io.journal.trials.some((trial) => trial.opened && !trial.closed)
		) {
			failed = true;
			throw new Error("journal save failed");
		}
		save();
	};
	assert.throws(
		() =>
			planBootstrapResume(
				"probe-and-plan-rbac",
				original,
				desired,
				snapshot,
				io,
			),
		(error) =>
			(error as Error & { failure?: { result?: string } }).failure?.result ===
			"closed-receipt-save-failed-retry",
	);
	assert.equal(writes.length, 2);
	assert.ok(io.journal.trials[0].opened && io.journal.trials[0].closed);
	assert.equal(
		io.journal.trials[0].closed.uid,
		io.journal.trials[0].before.uid,
	);
});

test("a generic authorization refusal stops RBAC and retracts only the acknowledged probe", () => {
	const { original, snapshot } = installedAdmissions();
	const { io, state, writes } = simulatedInstaller(snapshot);
	const request = io.request;
	io.request = (args, input) =>
		args[0] === "create"
			? {
					status: 1,
					stdout: "",
					stderr:
						'Error from server (Forbidden): synthetic User cannot create resource "configmaps"',
				}
			: request(args, input);
	assert.throws(
		() =>
			planBootstrapResume(
				"probe-and-plan-rbac",
				original,
				desired,
				snapshot,
				io,
			),
		(error) =>
			(error as Error & { failure?: { result?: string } }).failure?.result ===
			"authorization-denied",
	);
	assert.equal(writes.length, 2);
	assert.deepEqual(stored(state, 0).spec, stored(snapshot, 0).spec);
	assert.ok(io.journal.trials[0].closed);
});

test("a missing response stops before any attempted retraction or later policy", () => {
	const { original, snapshot } = installedAdmissions();
	const { io, writes, state } = simulatedInstaller(snapshot);
	const request = io.request;
	io.request = (args, input) => {
		const result = request(args, input);
		return args[0] === "patch"
			? { status: null, stdout: "", stderr: "" }
			: result;
	};
	assert.throws(
		() =>
			planBootstrapResume(
				"probe-and-plan-rbac",
				original,
				desired,
				snapshot,
				io,
			),
		/api request failed/u,
	);
	assert.equal(writes.length, 1);
	assert.equal(io.journal.trials[0].opened, undefined);
	assert.throws(
		() =>
			planBootstrapResume("probe-and-plan-rbac", original, desired, state, io),
		(error) =>
			(error as Error & { failure?: { result?: string } }).failure?.result ===
			"original-receipt-mismatch",
	);
	assert.throws(
		() => planBootstrapResume("retract-probe", original, desired, state, io),
		(error) =>
			(error as Error & { failure?: { result?: string } }).failure?.result ===
			"original-receipt-mismatch",
	);
	assert.equal(writes.length, 1);
});

test("only explicit retraction resolves an acknowledged temporary state", () => {
	const { original, snapshot } = installedAdmissions();
	const { io, writes, state } = simulatedInstaller(snapshot);
	const request = io.request;
	io.request = (args, input) =>
		args[0] === "patch" && writes.length === 1
			? { status: 1, stdout: "", stderr: "conflict" }
			: request(args, input);
	assert.throws(
		() =>
			planBootstrapResume(
				"probe-and-plan-rbac",
				original,
				desired,
				snapshot,
				io,
			),
		(error) =>
			(error as Error & { failure?: { phase?: string } }).failure?.phase ===
			"api",
	);
	assert.ok(io.journal.trials[0].opened);
	assert.equal(io.journal.trials[0].closed, undefined);
	assert.notDeepEqual(stored(state, 0).spec, stored(snapshot, 0).spec);
	assert.throws(
		() =>
			planBootstrapResume("probe-and-plan-rbac", original, desired, state, io),
		(error) =>
			(error as Error & { failure?: { result?: string } }).failure?.result ===
			"original-receipt-mismatch",
	);
	io.request = request;
	assert.equal(io.journal.trials[0].closed, undefined);
	assert.notDeepEqual(stored(state, 0).spec, stored(snapshot, 0).spec);
});

test("explicit retraction rejects a drifted temporary Policy", () => {
	const { original, snapshot } = installedAdmissions();
	const { io, state, writes } = simulatedInstaller(snapshot);
	const request = io.request;
	io.request = (args, input) =>
		args[0] === "patch" && writes.length === 1
			? { status: 1, stdout: "", stderr: "conflict" }
			: request(args, input);
	assert.throws(() =>
		planBootstrapResume("probe-and-plan-rbac", original, desired, snapshot, io),
	);
	io.request = request;
	const policy = stored(state, 0);
	(
		policy.spec as { matchConditions: { expression: string }[] }
	).matchConditions[0].expression = "drift";
	assert.throws(
		() => planBootstrapResume("retract-probe", original, desired, state, io),
		(error) =>
			(error as Error & { failure?: { result?: string } }).failure?.result ===
			"original-receipt-mismatch",
	);
	assert.equal(io.journal.trials[0].closed, undefined);
});
