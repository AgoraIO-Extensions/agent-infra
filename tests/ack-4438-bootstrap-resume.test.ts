import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
	chmodSync,
	linkSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
	planReceiverRuntimePolicy,
	prepareBootstrapHandoff,
	probeJournalSource,
	readBootstrapHandoff,
	receiptSource,
	receiptSourceRoot,
	type Snapshot,
	verifyHistoricalSources,
	writeExclusiveOutput,
} from "../deploy/ack/external-service-acceptance/bootstrap-resume.ts";
import {
	type Declaration,
	declaredObjects,
	namespace,
	runtimePullSecret,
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
	const snapshot: Snapshot & { writeSources: (string | null)[] } = {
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

function projectedAdmissions() {
	const { original, snapshot } = installedAdmissions();
	const originalReadbacks: Snapshot["created"] = snapshot.created.map(
		(created, position) => ({
			...structuredClone(created),
			metadata: {
				...created.metadata,
				resourceVersion: ["74052234", "74052261", "74052320"][position],
			},
		}),
	);
	const originalDryRuns = originalReadbacks.map(({ metadata, ...object }) => ({
		...structuredClone(object),
		metadata: { name: metadata.name, generation: 1 },
	}));
	for (const created of snapshot.created) delete created.spec;
	return {
		original,
		snapshot: { ...snapshot, originalDryRuns, originalReadbacks },
	};
}

test("the native CREATE projections and independent history reach the twelve-object continuation", () => {
	const { original, snapshot } = projectedAdmissions();
	const { io } = simulatedInstaller(snapshot);
	const plan = planBootstrapResume(
		"probe-and-plan-rbac",
		original,
		desired,
		snapshot,
		io,
	);
	assert.equal(plan.create.length, 6);
	assert.ok(snapshot.created.every((created) => !("spec" in created)));
});

test("projected receipts require separate historical declarations from both original requests", () => {
	for (const invalidate of [
		(snapshot: ReturnType<typeof projectedAdmissions>["snapshot"]) => {
			snapshot.originalReadbacks.pop();
		},
		(snapshot: ReturnType<typeof projectedAdmissions>["snapshot"]) => {
			snapshot.originalDryRuns[2].spec = stored(snapshot, 4).spec;
		},
		(snapshot: ReturnType<typeof projectedAdmissions>["snapshot"]) => {
			snapshot.originalReadbacks[2] = stored(snapshot, 4);
		},
	]) {
		const { original, snapshot } = projectedAdmissions();
		invalidate(snapshot);
		const { io } = simulatedInstaller(snapshot);
		io.request = () => assert.fail("API called before history validation");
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
				"original-history-mismatch",
		);
	}
});

test("fixed historical roots accept the real 18-position initial and finish layouts", () => {
	const original = [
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
	const writes = [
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
		null,
		null,
		null,
		null,
		null,
		null,
	];
	assert.equal(writes.length, 18);
	verifyHistoricalSources([...original, ...writes], "initial");
	const finishWrites = [
		...writes.slice(0, 12),
		...Array.from({ length: 6 }, (_, index) =>
			createHash("sha256").update(`rbac-${index}`).digest("hex"),
		),
	];
	verifyHistoricalSources([...original, ...finishWrites], "finish");
	for (const [index, value] of [
		[5, null],
		[5, writes[3]],
	] as const) {
		const badWrites = [...writes];
		badWrites[index] = value;
		assert.throws(
			() => verifyHistoricalSources([...original, ...badWrites], "initial"),
			(error) =>
				(error as Error & { failure?: { result?: string } }).failure?.result ===
				"installed-admission-root-mismatch",
		);
	}
	assert.throws(() =>
		verifyHistoricalSources([...original, ...writes], "finish"),
	);
	assert.throws(() =>
		verifyHistoricalSources([...original, ...finishWrites], "initial"),
	);
});

test("offline handoff locks protected native files independently of the snapshot", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "receiver-handoff-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const { original, snapshot } = projectedAdmissions();
	const write = (path: string, value: unknown) =>
		writeFileSync(path, JSON.stringify(value), { mode: 0o600 });
	const native = (group: string, values: unknown[]) =>
		values.map((value, index) => {
			if (value === null) return null;
			const path = join(dir, `${group}-${index}.json`);
			write(path, value);
			return path;
		});
	const paths = {
		created: native("create", snapshot.created),
		readbacks: native("readback", snapshot.originalReadbacks),
		dryRuns: native("dry-run", snapshot.originalDryRuns),
		writes: native("write", snapshot.writes),
	};
	const source = join(dir, "sources.json");
	const caller = join(dir, "caller.sha256");
	const handoff = join(dir, "handoff.json");
	const snapshotPath = join(dir, "snapshot.json");
	write(source, paths);
	writeFileSync(caller, callerSha256, { mode: 0o600 });
	write(snapshotPath, snapshot);
	const pinned = prepareBootstrapHandoff(
		source,
		handoff,
		caller,
		original,
		desired,
		false,
	);
	assert.equal(statSync(handoff).mode & 0o777, 0o600);
	assert.throws(() =>
		prepareBootstrapHandoff(source, handoff, caller, original, desired, false),
	);
	const read = () =>
		readBootstrapHandoff(handoff, pinned.sha256, snapshotPath, caller);
	assert.deepEqual(read().snapshot.writes, snapshot.writes);
	const reject = (result: string) =>
		assert.throws(
			read,
			(error) =>
				(error as Error & { failure?: { result?: string } }).failure?.result ===
				result,
		);
	chmodSync(dir, 0o755);
	reject("directory-not-private");
	chmodSync(dir, 0o700);
	chmodSync(handoff, 0o644);
	reject("file-not-private");
	chmodSync(handoff, 0o600);
	const alias = join(dir, "handoff-alias");
	linkSync(handoff, alias);
	reject("file-not-private");
	rmSync(alias);
	const writePath = paths.writes[5];
	const receipt = snapshot.writes[5];
	assert.ok(writePath && receipt);
	receipt.metadata.uid = "11111111-1111-4111-8111-111111111111";
	stored(snapshot, 5).metadata.uid = receipt.metadata.uid;
	snapshot.writeSources[5] = receiptSource(receipt);
	snapshot.writeSourceRoot = receiptSourceRoot(snapshot.writeSources);
	write(snapshotPath, snapshot);
	reject("snapshot-source-mismatch");
	write(writePath, receipt);
	reject("native-file-digest-mismatch");
	const replacement = join(dir, "replacement.json");
	prepareBootstrapHandoff(
		source,
		replacement,
		caller,
		original,
		desired,
		false,
	);
	assert.throws(
		() =>
			readBootstrapHandoff(replacement, pinned.sha256, snapshotPath, caller),
		(error) =>
			(error as Error & { failure?: { result?: string } }).failure?.result ===
			"handoff-digest-mismatch",
	);
});

test("handoff receipt output is exclusive and preserves a previous retry result", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "receiver-output-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const output = join(dir, "handoff-receipt.json");
	writeExclusiveOutput(output, '{"sha256":"first"}\n');
	assert.throws(() => writeExclusiveOutput(output, '{"sha256":"second"}\n'));
	assert.equal(readFileSync(output, "utf8"), '{"sha256":"first"}\n');
});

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
	const state = {
		...structuredClone(snapshot),
		live: structuredClone(snapshot.live),
	};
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

test("the final handoff plans runtime adoption with kubectl stdin readback and rejects unsafe results", (t) => {
	const { original, snapshot } = projectedAdmissions();
	const { io, state } = simulatedInstaller(snapshot);
	planBootstrapResume("probe-and-plan-rbac", original, desired, snapshot, io);
	for (let index = 12; index < 18; index++) {
		const item = structuredClone(desired[index]);
		const receipt = {
			...item,
			metadata: {
				...item.metadata,
				uid: `00000000-0000-0000-0000-${String(index).padStart(12, "0")}`,
				resourceVersion: String(74052400 + index),
			},
		};
		state.writes[index] = receipt;
		state.live[index] = structuredClone(receipt);
	}
	const dir = mkdtempSync(join(tmpdir(), "receiver-finish-handoff-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const write = (path: string, value: unknown) =>
		writeFileSync(path, JSON.stringify(value), { mode: 0o600 });
	const native = (group: string, values: unknown[]) =>
		values.map((value, index) => {
			if (value === null) return null;
			const path = join(dir, `${group}-${index}.json`);
			write(path, value);
			return path;
		});
	const source = join(dir, "source.json");
	const handoffPath = join(dir, "handoff.json");
	const caller = join(dir, "caller.sha256");
	const snapshotPath = join(dir, "snapshot.json");
	write(source, {
		created: native("create", snapshot.created),
		readbacks: native("readback", snapshot.originalReadbacks),
		dryRuns: native("dry-run", snapshot.originalDryRuns),
		writes: native("write", state.writes),
	});
	writeFileSync(caller, callerSha256, { mode: 0o600 });
	write(snapshotPath, state);
	const pinned = prepareBootstrapHandoff(
		source,
		handoffPath,
		caller,
		original,
		desired,
		false,
		"finish",
	);
	const read = () =>
		readBootstrapHandoff(handoffPath, pinned.sha256, snapshotPath, caller)
			.snapshot;
	assert.deepEqual(
		planBootstrapResume("finish", original, desired, read(), io).create,
		[],
	);
	const request = io.request;
	const list = (items: unknown[], metadata = {}) => ({
		apiVersion: "v1",
		kind: "List",
		metadata,
		items,
	});
	let wrapReadback = true;
	io.request = (args, manifest) => {
		if (args[0] === "get" && args[1] === "-f") {
			const index = desired.indexOf(manifest as (typeof desired)[number]);
			assert.ok(index >= 0);
			return {
				status: 0,
				stdout: JSON.stringify(
					wrapReadback ? list([stored(state, index)]) : stored(state, index),
				),
				stderr: "",
			};
		}
		return request(args, manifest);
	};
	const digest = "sha256:" + "a".repeat(64);
	const runtime = {
		image: `registry.example.test/protected/ack-4438-receiver@${digest}`,
		publicImage: `ghcr.io/agoraio-extensions/agent-infra/ack-4438-receiver@${digest}`,
	};
	const old = read();
	const planned = planReceiverRuntimePolicy(
		original,
		desired,
		old,
		io,
		runtime,
	);
	assert.ok(
		"patch" in planned &&
			planned.patch &&
			"before" in planned &&
			planned.before,
	);
	assert.deepEqual(
		planned.patch.map(({ op, path }) => [op, path]),
		[
			["test", "/metadata/generation"],
			["test", "/spec"],
			["test", "/metadata/uid"],
			["test", "/metadata/resourceVersion"],
			["replace", "/spec"],
		],
	);
	wrapReadback = false;
	assert.deepEqual(
		planReceiverRuntimePolicy(original, desired, old, io, runtime),
		planned,
	);
	wrapReadback = true;

	const installedRequest = io.request;
	for (const [expected, stdout, status = 0] of [
		["runtime-installation-list-invalid", JSON.stringify(list([]))],
		[
			"runtime-installation-list-invalid",
			JSON.stringify(list([stored(state, 0), stored(state, 0)])),
		],
		[
			"runtime-installation-list-invalid",
			JSON.stringify(list([stored(state, 0)], { continue: "next" })),
		],
		["runtime-installation-target-mismatch", JSON.stringify(list([null]))],
		[
			"runtime-installation-target-mismatch",
			JSON.stringify(list([stored(state, 2)])),
		],
		[
			"runtime-installation-target-mismatch",
			JSON.stringify(
				list([
					{
						...stored(state, 0),
						apiVersion: "admissionregistration.k8s.io/v1beta1",
					},
				]),
			),
		],
		[
			"runtime-installation-target-mismatch",
			JSON.stringify({ ...stored(state, 0), kind: "ConfigMap" }),
		],
		[
			"runtime-installation-target-mismatch",
			JSON.stringify(
				list([
					{
						...stored(state, 0),
						metadata: { ...stored(state, 0).metadata, namespace },
					},
				]),
			),
		],
		[
			"runtime-installation-drift",
			JSON.stringify(
				list([
					{
						...stored(state, 0),
						metadata: {
							...stored(state, 0).metadata,
							uid: "11111111-1111-4111-8111-111111111111",
						},
					},
				]),
			),
		],
		[
			"runtime-installation-drift",
			JSON.stringify(list([{ ...stored(state, 0), spec: {} }])),
		],
		["invalid-json", "{"],
		["invalid-json", ""],
		["api-failed", JSON.stringify(list([stored(state, 0)])), 1],
	] as const) {
		io.request = (args, manifest) => {
			assert.notEqual(args[0], "patch");
			return args[0] === "get" && args[1] === "-f" && manifest === desired[0]
				? { status, stdout, stderr: "" }
				: installedRequest(args, manifest);
		};
		assert.throws(
			() => planReceiverRuntimePolicy(original, desired, old, io, runtime),
			{
				failure: {
					phase: "api",
					object: desired[0].metadata.name,
					result: expected,
					exit: status || "unknown",
				},
			},
		);
	}
	io.request = installedRequest;

	const policy = stored(state, 4);
	const stale = { ...old, live: [...old.live] };
	stale.live[4] = {
		...policy,
		metadata: { ...policy.metadata, resourceVersion: "74052321" },
	};
	assert.throws(() =>
		planReceiverRuntimePolicy(original, desired, stale, io, runtime),
	);
	assert.throws(() =>
		planReceiverRuntimePolicy(original, desired, old, io, {
			...runtime,
			publicImage: runtime.publicImage.replaceAll(
				"a".repeat(64),
				"b".repeat(64),
			),
		}),
	);
	const writeRoot = old.writeSourceRoot;
	let runtimeProbePresent = false;
	const runtimeRequest = io.request;
	io.request = (args, input) =>
		args[1] === "pod"
			? { status: 0, stdout: runtimeProbePresent ? "{}" : "", stderr: "" }
			: runtimeRequest(args, input);
	const pullFromHistorical = planReceiverRuntimePolicy(
		original,
		desired,
		old,
		io,
		runtime,
		undefined,
		{},
	);
	assert.ok("patch" in pullFromHistorical && pullFromHistorical.patch);
	assert.deepEqual(
		pullFromHistorical.patch.slice(0, -1),
		planned.patch.slice(0, -1),
	);
	assert.match(
		JSON.stringify(pullFromHistorical.patch.at(-1)?.value),
		new RegExp(runtimePullSecret, "u"),
	);
	runtimeProbePresent = true;
	assert.throws(() =>
		planReceiverRuntimePolicy(
			original,
			desired,
			old,
			io,
			runtime,
			undefined,
			{},
		),
	);
	runtimeProbePresent = false;
	const adopted = {
		...policy,
		spec: planned.patch.at(-1)?.value,
		metadata: {
			...policy.metadata,
			resourceVersion: "80000000",
			generation: planned.before.generation + 1,
		},
		status: {
			observedGeneration: planned.before.generation + 1,
			typeChecking: {},
		},
	};
	state.live[4] = adopted;
	const verified = planReceiverRuntimePolicy(
		original,
		desired,
		old,
		io,
		runtime,
		adopted,
	);
	assert.ok(
		"runtimePolicy" in verified &&
			verified.runtimePolicy?.uid === planned.before.uid,
	);
	assert.throws(() =>
		planReceiverRuntimePolicy(original, desired, old, io, runtime, {
			...adopted,
			metadata: {
				...adopted.metadata,
				uid: "11111111-1111-4111-8111-111111111111",
			},
		}),
	);
	const liveAdopted = {
		...adopted,
		metadata: { ...adopted.metadata, resourceVersion: "80000002" },
	};
	state.live[4] = liveAdopted;
	const pullPlan = planReceiverRuntimePolicy(
		original,
		desired,
		old,
		io,
		runtime,
		undefined,
		{
			priorRuntimeWrite: adopted,
		},
	);
	assert.ok("before" in pullPlan && pullPlan.before && pullPlan.patch);
	assert.equal(pullPlan.before.uid, adopted.metadata.uid);
	assert.equal(
		pullPlan.before.resourceVersion,
		liveAdopted.metadata.resourceVersion,
	);
	assert.deepEqual(pullPlan.patch[1]?.value, adopted.spec);
	assert.deepEqual(
		pullPlan.patch.at(-1)?.value,
		pullFromHistorical.patch.at(-1)?.value,
	);
	assert.throws(() =>
		planReceiverRuntimePolicy(
			original,
			desired,
			old,
			io,
			runtime,
			undefined,
			{},
		),
	);
	const pulled = {
		...adopted,
		spec: pullPlan.patch.at(-1)?.value,
		metadata: {
			...adopted.metadata,
			resourceVersion: "80000003",
			generation: pullPlan.before.generation + 1,
		},
		status: {
			...adopted.status,
			observedGeneration: pullPlan.before.generation + 1,
		},
	};
	state.live[4] = pulled;
	assert.deepEqual(
		planReceiverRuntimePolicy(original, desired, old, io, runtime, pulled, {
			priorRuntimeWrite: adopted,
			planned: pullPlan,
		}),
		{
			declarationDigest: declaredObjects(undefined, runtime.image, true)
				.declarationDigest,
			runtimePolicy: {
				uid: pulled.metadata.uid,
				resourceVersion: pulled.metadata.resourceVersion,
				generation: pulled.metadata.generation,
			},
		},
	);
	for (const different of [
		{
			...pulled,
			spec: JSON.parse(
				JSON.stringify(pulled.spec).replaceAll(
					runtimePullSecret,
					"other-secret",
				),
			),
		},
		{
			...pulled,
			metadata: {
				...pulled.metadata,
				uid: "11111111-1111-4111-8111-111111111111",
			},
		},
		{
			...pulled,
			metadata: {
				...pulled.metadata,
				resourceVersion: liveAdopted.metadata.resourceVersion,
			},
		},
	]) {
		assert.throws(() =>
			planReceiverRuntimePolicy(
				original,
				desired,
				old,
				io,
				runtime,
				different,
				{ priorRuntimeWrite: adopted, planned: pullPlan },
			),
		);
	}
	assert.equal(read().writeSourceRoot, writeRoot);
	state.live[4] = policy;
	stored(state, 12).metadata.uid = "11111111-1111-4111-8111-111111111111";
	write(snapshotPath, state);
	assert.throws(
		() => planBootstrapResume("finish", original, desired, read(), io),
		(error) =>
			(error as Error & { failure?: { result?: string } }).failure?.result ===
			"object-drift",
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
		(error) => Boolean((error as Error & { failure?: unknown }).failure),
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
			"unexpected-pending-trial",
	);
	assert.throws(
		() => planBootstrapResume("retract-probe", original, desired, state, io),
		(error) =>
			(error as Error & { failure?: { result?: string } }).failure?.result ===
			"missing-temporary-receipt",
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
			"unexpected-pending-trial",
	);
	io.request = request;
	assert.deepEqual(
		planBootstrapResume("retract-probe", original, desired, state, io).create,
		[],
	);
	assert.ok(io.journal.trials[0].closed);
	assert.deepEqual(stored(state, 0).spec, stored(snapshot, 0).spec);
	assert.equal(writes.length, 2);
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
			"policy-drift",
	);
	assert.equal(io.journal.trials[0].closed, undefined);
});
