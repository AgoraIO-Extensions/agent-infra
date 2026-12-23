import assert from "node:assert/strict";
import {
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
} from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { mount } from "./support/pilot-control-boundary.mjs";
import { fixture } from "./support/pilot-control-fixture.mjs";
import {
	privateScope,
	fixture as tree,
} from "./support/pilot-version-fixture.mjs";

const { initialControl } = await import(
	"../deploy/ack/runners/pilot-initial.ts"
);
const { pilotDigest } = await import("../deploy/ack/pilot-version.ts");
const { approvalName, journalName } = await import(
	"../deploy/ack/runners/pilot-control.ts"
);
const { pilotRegistration } = await import(
	"../deploy/ack/runners/pilot-registration.ts"
);
const { measure } = await import("../deploy/ack/runners/pilot-measure.ts");
const { custody } = await import("../deploy/ack/runners/pilot-custody.ts");
const digest = (value) => pilotDigest(JSON.stringify(value));
const read = (path) => JSON.parse(readFileSync(path, "utf8"));
const encoded = (value) =>
	Buffer.from(JSON.stringify(value)).toString("base64");
const operation = "99999999-0000-4000-8000-000000000001";
const lifetime = () => ({
	observedAt: Date.now() - 5000,
	expires: Date.now() + 300000,
});

test("first installation derives a proposal without login, checks all roles independently, rejects empty or displaced originals and never self-grants", (t) => {
	const { state, control, objects, journal } = fixture(t);
	const directory = process.env.HOME;
	control.subjects.observer =
		"system:serviceaccount:agent-infra-runners:pilot-execution-observer";
	const { approvalUid, journalUid, ...principals } = control;
	const { installation, namespaceUid, clusterUid, subjects } = control;
	const cleanup = {
		installation,
		namespaceUid,
		clusterUid,
		issuer: subjects.installer,
		operation,
		previous: [],
		...lifetime(),
	};
	const { sequence, sha256 } = journal;
	const firstVoid = JSON.parse(journal.events[1]).event;
	const original = {
		control: principals,
		historySha256: digest(journal),
		cleanupSha256: digest(cleanup),
		directory,
		firstVoid,
		sequence,
		sha256,
		notBefore: cleanup.observedAt,
		expires: cleanup.expires,
	};
	mount("initial-history.json", journal);
	mount("initial-cleanup.json", cleanup);
	mount("control.json", {});
	state.override = () => assert.fail("unexpected client before installation");
	for (const change of [
		{ sequence: 0 },
		{ control: { ...principals, token: "synthetic-private" } },
		{ firstVoid: { ...firstVoid, operation } },
		{ historySha256: "0".repeat(64) },
		{ expires: 1 },
		{
			control: {
				...principals,
				subjects: { ...subjects, writer: subjects.custodian },
			},
		},
	]) {
		mount("initial.json", { ...original, ...change });
		assert.throws(() => initialControl("prepare"));
	}
	mount("initial.json", original);
	initialControl("prepare");
	assert.throws(() => initialControl("prepare"));
	const file = join(directory, "pilot-initial.json");
	assert.equal(statSync(file).mode & 0o777, 0o600);
	const { items } = read(file);
	assert.equal(items.filter((o) => o.kind === "Secret").length, 2);
	assert.equal(items.filter((o) => o.kind === "Role").length, 4);
	assert.ok(!items.some((o) => o.kind === "AutoscalingRunnerSet"));
	assert.doesNotMatch(
		JSON.stringify(items),
		/tokenFile|credential|private.key/i,
	);
	mount("control.json", control);
	const lease = items.find((o) => o.kind === "Lease");
	for (const row of items)
		Object.assign(row.metadata, {
			uid: "uid-" + row.kind,
			resourceVersion: "10",
			generation: 1,
		});
	state.override = (cmd, kind, key) => {
		if (cmd !== "get" || ["secret", "namespace"].includes(kind)) return;
		const found = items.find(
			(o) => o.kind.toLowerCase() === kind && o.metadata.name === key,
		);
		assert.ok(found);
		return { ...found, status: { observedGeneration: 1, typeChecking: {} } };
	};
	state.role = "installer";
	assert.throws(() => initialControl("verify"));
	mount("execution-clean.json", {
		installation,
		issuer: subjects.installer,
		operation,
		uid: lease.metadata.uid,
		resourceVersion: "10",
		previousSha256: digest([]),
		...lifetime(),
	});
	for (const role of ["installer", "writer", "custodian"]) {
		state.role = role;
		initialControl("verify");
		state.wide = true;
		assert.throws(() => initialControl("verify"));
		state.wide = false;
	}
	state.role = "installer";
	lease.metadata.resourceVersion = "11";
	assert.throws(() => initialControl("verify"));
	lease.metadata.resourceVersion = "10";
	objects[journalName].data.record = encoded({
		...journal,
		sequence: 0,
		sha256: "0".repeat(64),
		events: [],
	});
	assert.throws(() => initialControl("verify"));
	assert.equal(state.attempts, 0);
});

test("two independent measurements start with the reserved inventory, no application or expected H/D, and cannot authorize their own output", (t) => {
	const { state, objects, control, approval, journal } = fixture(t);
	const source = tree(t);
	rmSync(source.app, { recursive: true });
	const { sha256, scopeSha256, ...plan } = source.plan;
	const { operation, binding } = plan;
	binding.version = "pv1-" + "9".repeat(32);
	const version = binding.version;
	const expected = pilotDigest(source.reference());
	control.namespaceUid = plan.namespaceUid;
	control.installation = binding.installationId;
	control.subjects.writer = plan.installer;
	mount("control.json", control);
	const common = {
		namespaceUid: control.namespaceUid,
		installation: control.installation,
	};
	objects[approvalName].metadata.namespace = "agent-infra-deployer";
	const inventory = digest(plan);
	const permissions = ["writer", "custodian"].map((role) => ({
		action: "calculate",
		role,
		records: { inventory },
	}));
	permissions.push(
		...["migrate", "reserved", "status"].map((action) => ({
			action,
			role: "writer",
			records: {},
		})),
	);
	const candidate = {
		version,
		operation,
		state: "reserved",
		notBefore: plan.notBefore,
		expires: plan.expires,
		permissions,
	};
	const reserved = { ...approval, ...common, approvals: [candidate] };
	objects[approvalName].data.record = encoded(reserved);
	const history = { ...journal, ...common };
	objects[journalName].data.record = encoded(history);
	const root = join(process.env.HOME, "history");
	mkdirSync(root, { mode: 0o700 });
	mkdirSync(join(root, operation), { mode: 0o700 });
	const witness = () => ({
		sequence: history.sequence,
		sha256: history.sha256,
	});
	const ledger = pilotRegistration(root, version, operation, witness);
	state.role = "writer";
	ledger.migrate(history.events.map((s) => JSON.parse(s).event));
	assert.throws(() => ledger.migrate([]));
	ledger.reserve();
	const request = { plan, root: source.root, directory: process.env.HOME };
	mount(operation + ".inventory.json", request);
	assert.throws(() => measure(operation));
	const row = readFileSync(
		join(root, "pilot-history-000000000003.json"),
		"utf8",
	);
	history.events.push(row);
	history.sequence++;
	history.sha256 = pilotDigest(row);
	objects[journalName].data.record = encoded(history);
	const before = readdirSync(process.env.HOME);
	for (const modified of [
		{ ...plan, sha256, scopeSha256 },
		{ ...plan, files: plan.files.slice(1) },
		{ ...plan, helmMain: "a".repeat(40) },
	]) {
		mount(operation + ".inventory.json", { ...request, plan: modified });
		assert.throws(() => measure(operation));
	}
	mount(operation + ".inventory.json", request);
	state.role = "installer";
	assert.throws(() => measure(operation));
	assert.deepEqual(readdirSync(process.env.HOME), before);
	const proofs = {};
	for (const role of ["writer", "custodian"]) {
		state.role = role;
		measure(operation);
		assert.throws(() => measure(operation));
		const name = `${operation}.${role}.measured.json`;
		const file = join(process.env.HOME, name);
		const proof = read(file);
		assert.equal(statSync(file).mode & 0o777, 0o600);
		assert.equal(proof.sha256, expected);
		assert.equal(
			proof.scopeSha256,
			privateScope({ ...plan, sha256: expected }),
		);
		assert.equal(proof.subject, control.subjects[role]);
		assert.doesNotMatch(
			JSON.stringify(proof),
			/fixture\.invalid|synthetic-private|material\/|\.secrets/,
		);
		proofs[role] = proof;
		mount(name, proof);
	}
	assert.equal(state.attempts, 0);
	const { subject, ...left } = proofs.writer;
	assert.deepEqual(
		{ ...left, subject: control.subjects.custodian },
		proofs.custodian,
	);
	const { planSha256, prefixSha256 } = left;
	const approved = {
		...candidate,
		state: "approved",
		permissions: [],
		content: {
			sha256: expected,
			scopeSha256: left.scopeSha256,
			installer: plan.installer,
			scope: { sourceSha: "a".repeat(40) },
			planSha256,
			prefixSha256,
		},
	};
	const change = "99999999-0000-4000-8000-000000000002";
	const proposal = {
		operation,
		change,
		kind: "approve",
		approval: approved,
		installation: control.installation,
		uid: control.approvalUid,
		resourceVersion: "10",
		previousSha256: digest(reserved),
		nextSha256: digest({ ...reserved, approvals: [approved] }),
		notBefore: plan.notBefore,
		expires: plan.expires,
	};
	mount(change + ".change.json", proposal);
	custody("check", change);
	assert.equal(state.attempts, 0);
	mount(operation + ".custodian.measured.json", {
		...proofs.custodian,
		scopeSha256: "f".repeat(64),
	});
	assert.throws(() => custody("apply", change));
	assert.equal(state.attempts, 0);
});
