import assert from "node:assert/strict";
import test from "node:test";
import { mount } from "./support/pilot-control-boundary.mjs";
import { fixture } from "./support/pilot-control-fixture.mjs";

const { pilotDigest } = await import("../deploy/ack/pilot-version.ts");
const { currentPilotEvidence } = await import("../deploy/ack/pilot-current.ts");
const { custody } = await import("../deploy/ack/runners/pilot-custody.ts");
const { controlRoles, approvalName, journalName } = await import(
	"../deploy/ack/runners/pilot-control.ts"
);

const operation = "11111111-1111-4111-8111-111111111111";
const change = "22222222-1111-4111-8111-111111111111";
const version = `pv1-${"2".repeat(32)}`;
const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64");
test("native confirmation uses two separately protected named records, not the caller's directory", (t) => {
	const { state, tip, control, objects } = fixture(t);
	const verify = () =>
		currentPilotEvidence("reserved", operation, version, tip);
	assert.throws(verify);
	custody("check", change);
	assert.equal(state.attempts, 0);
	state.mode = "lost";
	custody("apply", change);
	custody("reconcile", change);
	assert.throws(() => custody("apply", change));
	assert.equal(state.attempts, 1);
	assert.throws(verify);
	state.role = "writer";
	verify();
	assert.throws(() => custody("apply", change));
	state.wide = true;
	assert.throws(verify);
	state.wide = false;
	state.down = true;
	assert.throws(verify);
	state.down = false;
	objects[journalName].metadata.uid = "replacement";
	assert.throws(verify);
	assert.equal(state.attempts, 1);
	const rules = controlRoles(control).filter((o) => o.kind === "Role");
	assert.equal(
		rules.filter((r) =>
			r.rules.some(
				(x) => x.resources.includes("secrets") && x.verbs.includes("update"),
			),
		).length,
		1,
	);
	assert.equal(
		rules.filter((r) =>
			r.rules.some(
				(x) => x.resources.includes("leases") && x.verbs.includes("update"),
			),
		).length,
		1,
	);
});
test("unknown PUT never retries an old value, a broken history and a reused tombstone cannot grant", (t) => {
	const { state, objects, journal, proposal } = fixture(t);
	state.mode = "before";
	assert.throws(() => custody("apply", change));
	assert.throws(() => custody("reconcile", change));
	assert.throws(() => custody("apply", change));
	assert.equal(state.attempts, 1);
	objects[journalName].data.record = encode({
		...journal,
		events: journal.events.slice(1),
	});
	assert.throws(() => custody("check", change));
	objects[journalName].data.record = encode(journal);
	proposal.approval.version = JSON.parse(journal.events[0]).event.version;
	mount(`${change}.change.json`, proposal);
	assert.throws(() => custody("check", change));
});

test("approved transition is ordered after reservation, revocation survives restoring local inputs", (t) => {
	const { state, tip, objects, journal, approval, item, control, proposal } =
		fixture(t);
	const inventory = "9".repeat(64);
	for (const role of ["writer", "custodian"])
		item.permissions.push({
			action: "calculate",
			role,
			records: { inventory },
		});
	proposal.nextSha256 = pilotDigest(
		JSON.stringify({ ...approval, approvals: [item] }),
	);
	mount(change + ".change.json", proposal);
	custody("apply", change);
	const reserved = { ...approval, approvals: [item] };
	const record = JSON.stringify({
		sequence: 3,
		sha256: tip.sha256,
		event: { version, operation, state: "reserved" },
	});
	const witnessed = {
		...journal,
		sequence: 3,
		sha256: pilotDigest(record),
		events: [...journal.events, record],
	};
	const verified = {
		...item,
		state: "approved",
		permissions: [
			{ role: "writer", action: "verify", records: { plan: "a".repeat(64) } },
		],
		content: {
			prefixSha256: "5".repeat(64),
			sha256: "7".repeat(64),
			scopeSha256: "8".repeat(64),
			planSha256: "a".repeat(64),
			installer: control.subjects.writer,
			scope: { sourceSha: "2".repeat(40) },
		},
	};
	const approved = { ...approval, approvals: [verified] };
	function prepare(id, kind, object, previous, next, body) {
		const value = {
			change: id,
			kind,
			installation: control.installation,
			operation,
			uid: object.metadata.uid,
			resourceVersion: object.metadata.resourceVersion,
			previousSha256: pilotDigest(JSON.stringify(previous)),
			nextSha256: pilotDigest(JSON.stringify(next)),
			notBefore: Date.now() - 500,
			expires: Date.now() + 30000,
			...body,
		};
		mount(`${id}.change.json`, value);
	}
	const id = "44444444-1111-4111-8111-111111111111";
	prepare(id, "approve", objects[approvalName], reserved, approved, {
		approval: verified,
	});
	assert.throws(() => custody("apply", id));
	assert.equal(state.attempts, 1);
	const step = "55555555-1111-4111-8111-111111111111";
	prepare(step, "event", objects[journalName], journal, witnessed, { record });
	custody("apply", step);
	assert.throws(() => custody("apply", id));
	const { sha256, scopeSha256, prefixSha256, planSha256 } = verified.content;
	const copy = {
		operation,
		version,
		installation: control.installation,
		subject: control.subjects.writer,
		witness: { sequence: 3, sha256: pilotDigest(record) },
		inventory,
		sha256,
		scopeSha256,
		prefixSha256,
		planSha256,
	};
	mount(operation + ".writer.measured.json", copy);
	mount(operation + ".custodian.measured.json", copy);
	assert.throws(() => custody("apply", id));
	mount(operation + ".custodian.measured.json", {
		...copy,
		subject: control.subjects.custodian,
	});
	custody("apply", id);
	state.role = "writer";
	const read = () =>
		currentPilotEvidence(
			"verify",
			operation,
			version,
			{ sequence: 3, sha256: pilotDigest(record) },
			{ plan: "a".repeat(64) },
		);
	read();
	assert.throws(() =>
		currentPilotEvidence("verify", operation, version, tip, {
			plan: "a".repeat(64),
		}),
	);
	const undo = "66666666-1111-4111-8111-111111111111";
	const revoked = { ...verified, state: "revoked", permissions: [] };
	prepare(
		undo,
		"revoke",
		objects[approvalName],
		approved,
		{ ...approval, approvals: [revoked] },
		{ approval: revoked },
	);
	state.role = "custodian";
	custody("apply", undo);
	state.role = "writer";
	mount("approval.json", approved);
	mount("witness.json", tip);
	assert.throws(read);
	assert.equal(state.attempts, 4);
});

test("even an otherwise valid control client rejects caller Node hooks", (t) => {
	const { state } = fixture(t);
	custody("check", change);
	for (const [key, value] of [
		["NODE_OPTIONS", "--no-warnings"],
		["NODE_PATH", "/synthetic-modules"],
		["LD_PRELOAD", "synthetic"],
	]) {
		process.env[key] = value;
		try {
			assert.throws(() => custody("apply", change));
		} finally {
			delete process.env[key];
		}
	}
	assert.equal(state.attempts, 0);
});

test("the protected permission binds only the intent; native after-create audit supplies the original UID to writer and custodian", async (t) => {
	const { state, control, objects, journal, approval, item } = fixture(t);
	const { creationIntent } = await import(
		"../deploy/ack/runners/pilot-creation.ts"
	);
	const { pilotNamespace, pilotKey } = await import(
		"../deploy/ack/pilot-version.ts"
	);
	const content = {
		prefixSha256: "5".repeat(64),
		installer: control.subjects.writer,
		scope: { sourceSha: "1".repeat(40) },
		planSha256: "2".repeat(64),
		sha256: "3".repeat(64),
		scopeSha256: "4".repeat(64),
	};
	const intent = creationIntent({
		...content,
		operation,
		version,
		namespaceUid: control.namespaceUid,
		clusterUid: control.clusterUid,
	});
	const rules = ["observed", "confirmed"].map((action) => ({
		action,
		role: "writer",
		records: { intent },
	}));
	const authorize = (permissions) => {
		objects[approvalName].data.record = encode({
			...approval,
			approvals: [{ ...item, content, state: "approved", permissions }],
		});
	};
	authorize(rules);
	function append(previous, event) {
		const sequence = previous.sequence + 1;
		const record = JSON.stringify({
			sequence,
			sha256: previous.sha256,
			event: { version, operation, ...event },
		});
		return {
			...previous,
			sequence,
			sha256: pilotDigest(record),
			events: [...previous.events, record],
		};
	}
	const submitted = append(append(journal, { state: "reserved" }), {
		state: "submitted",
		intent,
	});
	objects[journalName].data.record = encode(submitted);
	state.role = "writer";
	const uid = "native-create";
	const observed = append(submitted, { state: "observed", intent, uid });
	const verify = (action, history) =>
		currentPilotEvidence(
			action,
			operation,
			version,
			{ sequence: history.sequence, sha256: history.sha256 },
			{ intent, uid },
		);
	assert.throws(() => verify("observed", submitted));
	const audit = {
		stage: "ResponseComplete",
		verb: "create",
		code: 201,
		auditId: change,
		clusterUid: control.clusterUid,
		namespaceUid: control.namespaceUid,
		namespace: pilotNamespace,
		resource: "secrets",
		name: pilotKey(version),
		user: control.subjects.writer,
		operation,
		planSha256: content.planSha256,
		uid,
		resourceVersion: "42",
		createdAt: Date.now(),
	};
	const project = (overrides) =>
		mount(operation + ".creation.json", { ...audit, ...overrides });
	for (const bad of [
		{ code: 200 },
		{ verb: "get" },
		{ user: control.subjects.installer },
		{ uid: "replacement" },
		{ operation: change },
		{ createdAt: 1 },
	]) {
		project(bad);
		assert.throws(() => verify("observed", submitted));
	}
	project({});
	authorize([{ ...rules[0], records: { intent, uid } }]);
	assert.throws(() => verify("observed", submitted));
	authorize(rules);
	verify("observed", submitted);
	assert.throws(() => verify("confirmed", submitted));
	state.role = "custodian";
	mount(change + ".change.json", {
		change,
		installation: control.installation,
		operation,
		kind: "event",
		uid: objects[journalName].metadata.uid,
		resourceVersion: objects[journalName].metadata.resourceVersion,
		previousSha256: pilotDigest(JSON.stringify(submitted)),
		nextSha256: pilotDigest(JSON.stringify(observed)),
		notBefore: item.notBefore,
		expires: item.expires,
		record: observed.events.at(-1),
	});
	project({ uid: "replacement" });
	assert.throws(() => custody("apply", change));
	assert.equal(state.attempts, 0);
	project({});
	custody("apply", change);
	assert.equal(state.attempts, 1);
	state.role = "writer";
	verify("confirmed", observed);
	project({ uid: "replacement" });
	assert.throws(() => verify("confirmed", observed));
	assert.equal(state.attempts, 1);
});
