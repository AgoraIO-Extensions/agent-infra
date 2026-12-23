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
import { pilotRegistration } from "../deploy/ack/runners/pilot-registration.ts";

const version = `pv1-${"7".repeat(32)}`;
const first = "11111111-1111-4111-8111-111111111111";
const other = "22222222-2222-4222-8222-222222222222";
const intent = "a".repeat(64);
const empty = { sequence: 0, sha256: "0".repeat(64) };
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
	const command = (op) => [
		process.execPath,
		[
			"--import",
			join(import.meta.dirname, "support/pilot-authority-fs.mjs"),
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
	const view = () => structuredClone(witness);
	const entry = (op) => pilotRegistration(root, version, op, view);
	return {
		root,
		command,
		record,
		entry,
		ack: (tip) => {
			witness = structuredClone(tip);
		},
	};
}
test("one witnessed sequence has one winner across processes, operations and permanent void", async (t) => {
	const { command, record, entry, ack } = setup(t);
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
	let tip = empty;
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
