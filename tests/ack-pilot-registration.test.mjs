import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { pilotDigest } from "../deploy/ack/pilot-version.ts";
import {
	reply,
	selectCustodian,
	useWitness,
} from "./support/pilot-custodian.mjs";

const { pilotRegistration } = await import(
	"../deploy/ack/runners/pilot-registration.ts"
);

const version = `pv1-${"7".repeat(32)}`;
const first = "11111111-1111-4111-8111-111111111111";
const other = "22222222-2222-4222-8222-222222222222";
const intent = "a".repeat(64);
const empty = { sequence: 0, sha256: "e".repeat(64) };
function setup(t) {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "pilot-register-")));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	for (const op of [first, other]) {
		mkdirSync(join(root, op), { mode: 0o700 });
		writeFileSync(
			join(root, op, "version.json"),
			JSON.stringify({ version, operation: op }),
			{ mode: 0o600 },
		);
	}
	const mount = join(root, "independent");
	mkdirSync(mount);
	writeFileSync(join(mount, "witness.json"), JSON.stringify(empty), {
		mode: 0o600,
	});
	const record = (n) =>
		join(root, `pilot-history-${String(n).padStart(12, "0")}.json`);
	const command = (op, live = false) => [
		process.execPath,
		[
			"--import",
			join(import.meta.dirname, "support/pilot-authority-fs.mjs"),
			...(live
				? []
				: [
						"--import",
						join(import.meta.dirname, "support/pilot-reservation-owner.mjs"),
					]),
			"deploy/ack/runners/pilot-registration.ts",
			"reserve",
		],
		{
			env: {
				HOME: root,
				PATH: "",
				PILOT_AUTHORITY_DIR: "/synthetic-authority",
				PILOT_VERSION_REQUEST: join(root, op, "version.json"),
			},
		},
	];
	let witness = empty;
	let independent = structuredClone(empty);
	let blocked;
	selectCustodian((request) => {
		const records = [
			"submitted",
			"observed",
			"confirmed",
			"requireOriginal",
			"requireTip",
		].includes(request.action)
			? { intent }
			: {};
		if (["observed", "confirmed"].includes(request.action))
			records.uid = "uid-1";
		return [
			reply(
				request,
				version,
				independent,
				records,
				blocked === request.action ? { decision: "revoked" } : {},
			),
		];
	});
	const view = () => structuredClone(witness);
	const entry = (op) => pilotRegistration(root, version, op, view);
	return {
		root,
		command,
		record,
		entry,
		block: (action) => {
			blocked = action;
		},
		restoreLocal: (tip) => {
			witness = structuredClone(tip);
		},
		ack: (tip) => {
			independent = structuredClone(tip);
			witness = structuredClone(tip);
		},
	};
}
test("one witnessed sequence has one winner across processes, operations and permanent void", async (t) => {
	const { command, record, entry, ack } = setup(t);
	assert.equal((await once(spawn(...command(first, true)), "exit"))[0], 1);
	const outcomes = await Promise.all(
		[first, other].map((op) => once(spawn(...command(op)), "exit")),
	);
	assert.deepEqual(outcomes.map(([code]) => code).sort(), [0, 1]);
	const winner = outcomes[0][0] === 0 ? first : other;
	const original = entry(winner);
	assert.throws(original.status); // owner has not witnessed the winning append yet
	const stored = readFileSync(record(1));
	assert.equal(JSON.parse(stored).event.operation, winner);
	ack({ sequence: 1, sha256: pilotDigest(stored) });
	assert.equal(original.status(), "reserved");
	const voided = original.void();
	ack(voided);
	assert.equal(original.status(), "void");
	for (const op of [first, other]) assert.throws(entry(op).reserve);
	assert.throws(() => original.start(intent));
	rmSync(record(2));
	for (const op of [first, other]) assert.throws(entry(op).reserve);
	assert.throws(original.status);
});

test("unwitnessed, rolled back, corrupt and reordered histories refuse recovery and reuse", (t) => {
	const { record, entry, ack } = setup(t);
	const current = entry(first);
	const reservation = current.reserve();
	assert.throws(current.status);
	ack(reservation);
	const sent = current.start(intent);
	assert.throws(() => current.requireOriginal(intent));
	ack(sent);
	assert.equal(current.status(), "submitted");
	assert.throws(() => entry(first).requireTip(sent));
	assert.throws(() => current.requireTip(structuredClone(sent)));
	current.requireTip(current.ticket(intent));
	assert.throws(() => current.requireTip(sent));
	assert.throws(() => current.requireOriginal("b".repeat(64)));
	assert.throws(() => current.start(intent));
	assert.throws(current.void);
	assert.throws(entry(other).reserve);
	const observed = current.observe(intent, "uid-1", sent);
	ack(observed);
	assert.equal(current.requireOriginal(intent), "uid-1");
	assert.throws(() => current.confirm(intent, "uid-2", observed));
	const done = current.confirm(intent, "uid-1", observed);
	ack(done);
	assert.equal(current.status(), "confirmed");
	const second = readFileSync(record(2));
	writeFileSync(record(2), readFileSync(record(1)));
	assert.throws(current.status);
	writeFileSync(record(2), second);
	writeFileSync(record(4), "partial");
	assert.throws(current.status);
	for (let n = 1; n <= 4; n++) rmSync(record(n));
	assert.throws(entry(other).reserve);
	assert.throws(current.void);
});

test("legacy tombstones migrate once only against the original external tip", (t) => {
	const { entry, ack } = setup(t);
	const events = ["reserved", "void"].map((state) => ({
		version,
		operation: first,
		state,
	}));
	let tip = { sequence: 0, sha256: "0".repeat(64) };
	for (const event of events) {
		const sequence = tip.sequence + 1;
		const sha256 = pilotDigest(
			JSON.stringify({ sequence, sha256: tip.sha256, event }),
		);
		tip = { sequence, sha256 };
	}
	const original = entry(first);
	assert.throws(() => original.migrate(events));
	ack(tip);
	original.migrate(events);
	assert.equal(original.status(), "void");
	assert.throws(() => original.migrate(events));
	assert.throws(entry(other).reserve);
});

test("a local writable copy cannot supply the independent witness", async (t) => {
	const { root } = setup(t);
	const { readPilotAuthority } = await import(
		"../deploy/ack/pilot-authority.ts"
	);
	assert.throws(
		() => readPilotAuthority("witness.json", join(root, "independent")),
		/PILOT_AUTHORITY_UNAVAILABLE/,
	);
});

test("a joint restore cannot reinstate an earlier reservation after a witnessed void", (t) => {
	const { entry, record, ack, restoreLocal } = setup(t);
	const registry = entry(first);
	const reserved = registry.reserve();
	ack(reserved);
	const terminal = registry.void();
	ack(terminal);
	rmSync(record(2));
	restoreLocal(reserved);
	for (const action of [
		registry.status,
		registry.void,
		() => registry.start(intent),
		() => registry.requireTip(reserved),
	])
		assert.throws(action);
	assert.throws(() => readFileSync(record(2)), { code: "ENOENT" });
});

test("live query refuses historical review, restored approval, substitution, stale nonce and lost owner", async () => {
	const { currentPilotEvidence } = await import(
		"../deploy/ack/pilot-current.ts"
	);
	const records = { plan: "a".repeat(64) };
	const invoke = () =>
		currentPilotEvidence("verify", first, version, empty, records);
	let issued;
	selectCustodian((request) => {
		issued = reply(request, version, empty, records);
		return [issued];
	});
	invoke();
	for (const lookup of [
		undefined,
		() => [issued],
		() => [],
		() => [{ review: "PASS" }],
		() => {
			throw Error("synthetic-private");
		},
		(r) => [
			reply(r, version, empty, records),
			reply(r, version, empty, records),
		],
		...["revoked", "superseded"].map((decision) => (r) => [
			reply(r, version, empty, records, { decision }),
		]),
		...[
			{ action: "void" },
			{ operation: other },
			{ records: { plan: "b".repeat(64) } },
			{ witness: { sequence: 1, sha256: "f".repeat(64) } },
			{ expires: 1 },
			{ issuedAt: Date.now() + 10000 },
		].map((change) => (r) => [reply(r, version, empty, records, change)]),
	]) {
		selectCustodian(lookup);
		assert.throws(invoke, /CURRENT_EVIDENCE_UNAVAILABLE/);
	}
});

test("independent witness CAS advances one successor only, lost replies are read back without replay", async () => {
	const { advancePilotWitness } = await import(
		"../deploy/ack/pilot-current.ts"
	);
	const original = {
		name: "synthetic",
		uid: "uid",
		owner: "custodian",
		resourceVersion: "1",
		tip: empty,
	};
	const item = JSON.stringify({
		sequence: 1,
		sha256: empty.sha256,
		event: { version, operation: first, state: "reserved" },
	});
	let remote = structuredClone(original);
	let writes = 0;
	const authority = {
		read: async () => structuredClone(remote),
		history: async () => [],
		advance: async (old, tip) => {
			assert.deepEqual(old, remote);
			writes++;
			remote = { ...remote, resourceVersion: "2", tip };
			throw Error("lost");
		},
	};
	useWitness(authority);
	const binding = {
		location: pilotDigest(JSON.stringify(original)),
		successor: pilotDigest(item),
	};
	selectCustodian((r) => [
		reply(r, version, remote.tip, binding, { decision: "revoked" }),
	]);
	await assert.rejects(
		advancePilotWitness("advance", original, item),
		/WITNESS_UNKNOWN/,
	);
	assert.equal(writes, 0);
	selectCustodian((r) => [reply(r, version, remote.tip, binding)]);
	await Promise.allSettled(
		[1, 2].map(() => advancePilotWitness("advance", original, item)),
	);
	assert.equal(writes, 1);
	assert.deepEqual(
		await advancePilotWitness("reconcile", original, item),
		remote,
	);
	for (const change of [
		{ uid: "replaced" },
		{ owner: "other" },
		{ resourceVersion: "1" },
		{ tip: empty },
	]) {
		useWitness({ ...authority, read: async () => ({ ...remote, ...change }) });
		await assert.rejects(
			advancePilotWitness("reconcile", original, item),
			/WITNESS_UNKNOWN/,
		);
	}
	useWitness(authority);
	await assert.rejects(
		advancePilotWitness("advance", remote, item),
		/WITNESS_UNKNOWN/,
	);
	useWitness({ ...authority, read: async () => original });
	await assert.rejects(
		advancePilotWitness("reconcile", original, item),
		/WITNESS_UNKNOWN/,
	);
	useWitness(undefined);
	await assert.rejects(
		advancePilotWitness("advance", original, item),
		/WITNESS_UNKNOWN/,
	);
	assert.equal(writes, 1);
});

test("each journal transition needs a fresh matching permission and an independently witnessed predecessor", (t) => {
	const { entry, record, ack, block, restoreLocal } = setup(t);
	const current = entry(first);
	function denied(stage, callback, n) {
		block(stage);
		assert.throws(callback, /CURRENT_EVIDENCE_UNAVAILABLE/);
		assert.throws(() => readFileSync(record(n)), { code: "ENOENT" });
		block(undefined);
	}
	denied("reserved", current.reserve, 1);
	const tip = current.reserve();
	ack(tip);
	denied("void", current.void, 2);
	denied("status", current.status, 2);
	denied("submitted", () => current.start(intent), 2);
	const sent = current.start(intent);
	ack(sent);
	denied("requireOriginal", () => current.requireOriginal(intent), 3);
	denied("requireTip", () => current.requireTip(current.ticket(intent)), 3);
	assert.throws(() => current.requireTip(sent));
	assert.equal(current.requireOriginal(intent), undefined);
	denied("observed", () => current.observe(intent, "uid-1", sent), 3);
	restoreLocal(tip);
	assert.throws(() => current.observe(intent, "uid-1", sent));
	ack(sent);
	const observed = current.observe(intent, "uid-1", sent);
	ack(observed);
	denied("confirmed", () => current.confirm(intent, "uid-1", observed), 4);
	assert.equal(current.requireOriginal(intent), "uid-1");
	assert.throws(() => current.start(intent));
	assert.throws(current.void);
	assert.throws(() => readFileSync(record(4)), { code: "ENOENT" });
});

test("revocation stops migration before the first append", (t) => {
	const { entry, record, ack, block } = setup(t);
	const event = { version, operation: first, state: "reserved" };
	ack({
		sequence: 1,
		sha256: pilotDigest(
			JSON.stringify({ sequence: 1, sha256: "0".repeat(64), event }),
		),
	});
	block("migrate");
	assert.throws(
		() => entry(first).migrate([event]),
		/CURRENT_EVIDENCE_UNAVAILABLE/,
	);
	assert.throws(() => readFileSync(record(1)), { code: "ENOENT" });
});
