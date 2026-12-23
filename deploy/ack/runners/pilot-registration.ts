import assert from "node:assert/strict";
import { closeSync, fsyncSync, lstatSync, openSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { protectedSource } from "./history-install-client.ts";
import { pilotDigest, pilotJson, pilotKey, pilotSha256 } from "../pilot-version.ts";
import { currentPilotEvidence } from "../pilot-current.ts";
import { readPilotAuthority } from "../pilot-authority.ts";

const invalid = "RUNNER_INSTALL_PILOT_RECORD_UNKNOWN";
const operationPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const recordName = /^pilot-history-[0-9]{12}\.json$/u;
type Witness = { sequence: number; sha256: string };
type Identity = { version: string; operation: string };
export type State = Identity & { state: "reserved" | "void" | "submitted" | "observed" | "confirmed"; intent?: string; uid?: string };
type RecordEntry = Witness & { event: State };

export function localSource(path: string) {
	const source = protectedSource(path, invalid);
	const stat = lstatSync(path);
	assert(source.path === path && stat.isFile() && stat.nlink === 1 && stat.uid === process.getuid?.() &&
		(stat.mode & 0o7777) === 0o600, invalid);
	return source;
}

export function createOnce(file: string, contents: string) {
	const fd = openSync(file, "wx", 0o600);
	try {
		writeFileSync(fd, contents);
		fsyncSync(fd);
	} finally { closeSync(fd); }
	const parent = openSync(dirname(file), "r");
	try { fsyncSync(parent); } finally { closeSync(parent); }
}

function directory(path: string) {
	const stat = lstatSync(path);
	assert(realpathSync(path) === path && stat.isDirectory() && stat.uid === process.getuid?.() &&
		(stat.mode & 0o7777) === 0o700, invalid);
}

export function applyPilotEvent(current: Map<string, State>, operations: Map<string, string>, event: State) {
	const { version, operation, state, intent, uid } = event;
	pilotKey(version);
	assert(typeof operation === "string" && operationPattern.test(operation) && isDeepStrictEqual(event, {version, operation, state,
		...(intent !== undefined && {intent}), ...(uid !== undefined && {uid})}));
	const old = current.get(version);
	if (!old) {
		assert(!operations.has(operation) && state === "reserved" && intent === undefined && uid === undefined);
		operations.set(operation, version);
	} else {
		assert(old.operation === operation && operations.get(operation) === version);
		if (state === "void") assert(old.state === "reserved" && intent === undefined && uid === undefined);
		else if (state === "submitted") assert(old.state === "reserved" && typeof intent === "string" && pilotSha256.test(intent) && uid === undefined);
		else if (state === "observed") assert(old.state === "submitted" && old.intent === intent &&
			typeof uid === "string" && /^[a-zA-Z0-9-]{1,128}$/u.test(uid));
		else assert(state === "confirmed" && old.state === "observed" && old.intent === intent && old.uid === uid);
	}
	current.set(version, event);
}

// Only one history is writable. The independent owner supplies the latest
// witnessed tip, including after restoring a snapshot or migrating old receipts.
export function pilotRegistration(root: string, version: string, operation: string, witness: () => Witness) {
	pilotKey(version);
	assert(typeof operation === "string" && operationPattern.test(operation), invalid);
	directory(root);
	directory(join(root, operation));
	// The local intent is durable, the privilege to attempt a CREATE is not.
	let pending: Witness | undefined;
	const attempt = join(root,operation,version+".attempt");
	const files = () => readdirSync(root).filter(file => file.startsWith("pilot-history-")).sort();
	function load() {
		const entries = new Map<string, State>();
		const operations = new Map<string, string>();
		const names=files();
		// The local initial predecessor is only a candidate. checked() and
		// the live owner must both agree before a single append is possible.
		const first=names[0];
		const seed=first ? pilotJson(localSource(join(root,first)).text).sha256 : witness().sha256;
		assert(typeof seed==="string" && pilotSha256.test(seed) && (first || seed!=="0".repeat(64)),invalid);
		let tip = { sequence: 0, sha256: seed };
		for (const file of names) {
			const text = localSource(join(root, file)).text;
			const { sequence, sha256, event }: RecordEntry = pilotJson(text);
			assert(recordName.test(file) && sequence === tip.sequence + 1 && file === filename(sequence) &&
				sha256 === tip.sha256 && text === JSON.stringify({ sequence, sha256, event }), invalid);
			applyPilotEvent(entries, operations, event);
			tip = { sequence, sha256: pilotDigest(text) };
		}
		return { tip, entries, operations };
	}
	const filename = (n: number) => "pilot-history-" + String(n).padStart(12, "0") + ".json";
	const checked = () => {
		const history = load();
		assert(isDeepStrictEqual(history.tip, witness()), invalid);
		return history;
	};
	function append(event: State, ownIntent?: Witness) {
		const { tip, entries, operations } = checked();
		if (ownIntent) assert(isDeepStrictEqual(tip, ownIntent) && ["observed", "confirmed"].includes(event.state), invalid);
		applyPilotEvent(entries, operations, event);
		const sequence = tip.sequence + 1;
		const text = JSON.stringify({ sequence, sha256: tip.sha256, event });
		currentPilotEvidence(event.state, operation, version, tip, {
			...(event.intent && { intent: event.intent }), ...(event.uid && { uid: event.uid }),
		});
		createOnce(join(root, filename(sequence)), text);
		const next = { sequence, sha256: pilotDigest(text) };
		assert(isDeepStrictEqual(load().tip, next), invalid);
		return next;
	}
	function read() {
		const { entries, operations, tip } = checked();
		const entry = entries.get(version);
		assert((!entry || entry.operation === operation) && (!operations.has(operation) || operations.get(operation) === version), invalid);
		return { entry, tip };
	}
	return {
		status() {
			const {entry, tip} = read();
			currentPilotEvidence("status", operation, version, tip);
			return entry?.state ?? "absent";
		},
		requireReserved(action: string, records: Record<string, string>) {
			const { entry, tip } = read();
			assert(entry?.state === "reserved", invalid);
			currentPilotEvidence(action, operation, version, tip, records);
		},
		// One-time import of records reconstructed and witnessed by the
		// original custodian. An interrupted import is never restarted here.
		migrate(events: State[]) {
			assert(files().length === 0 && Array.isArray(events) && events.length > 0, invalid);
			const owners = new Map<string, State>();
			const ids = new Map<string, string>();
			let sequence = 0;
			let sha256 = "0".repeat(64);
			const records = events.map(event => {
				applyPilotEvent(owners, ids, event);
				const text = JSON.stringify({ sequence: ++sequence, sha256, event });
				sha256 = pilotDigest(text);
				return text;
			});
			assert(isDeepStrictEqual(witness(), { sequence, sha256 }), invalid);
			for (const [i, text] of records.entries()) {
				currentPilotEvidence("migrate", operation, version, { sequence, sha256 });
				createOnce(join(root, filename(i + 1)), text);
			}
			checked();
		},
		reserve: () => append({ version, operation, state: "reserved" }),
		void: () => append({ version, operation, state: "void" }),
		start(intent: string) {
			return append({ version, operation, state: "submitted", intent });
		},
		// A different process may continue only after independent witnessing.
		// The exclusive attempt file is never cleared, including on timeout.
		ticket(intent: string) {
			const {entry,tip}=read();
			assert(entry?.state==="submitted" && entry.intent===intent &&
				!lstatSync(attempt,{throwIfNoEntry:false}),invalid);
			pending=Object.freeze(tip);
			return pending;
		},
		requireAttempt(intent:string) {
			assert(localSource(attempt).text===JSON.stringify({operation,version,intent}),invalid);
		},
		observe: (intent: string, uid: string, ownIntent: Witness) => append({ version, operation, state: "observed", intent, uid }, ownIntent),
		confirm: (intent: string, uid: string, ownIntent: Witness) => append({ version, operation, state: "confirmed", intent, uid }, ownIntent),
		requireOriginal(intent: string) {
			const {entry, tip} = read();
			currentPilotEvidence("requireOriginal", operation, version, tip, { intent });
			assert(entry && ["submitted", "observed", "confirmed"].includes(entry.state) && entry.intent === intent, invalid);
			return entry.uid;
		},
		// In-flight receipt for this process only. It never authorizes a fresh
		// invocation to repeat a CREATE after an ambiguous response.
		requireTip(expected: Witness) {
			assert(pending && pending === expected, invalid);
			pending = undefined;
			const { entry, tip } = read();
			assert(entry?.state === "submitted" && entry.intent && isDeepStrictEqual(tip, expected), invalid);
			currentPilotEvidence("requireTip", operation, version, tip, { intent: entry.intent });
			createOnce(attempt,JSON.stringify({operation,version,intent:entry.intent}));
		},
	};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	try {
		const action = process.argv[2];
		assert(process.argv.length === 3 && process.env.PILOT_VERSION_REQUEST);
		const path = process.env.PILOT_VERSION_REQUEST;
		const { version, operation } = pilotJson(localSource(path).text);
		const root = dirname(dirname(path));
		assert(path === join(root, operation, "version.json"));
		assert(["migrate", "reserve", "void", "status"].includes(action!));
		const record = pilotRegistration(root, version, operation, () => readPilotAuthority("witness.json"));
		if (action === "migrate") record.migrate(readPilotAuthority("legacy.json"));
		else if (action === "reserve") record.reserve();
		else if (action === "void") record.void();
		else {
			assert(action === "status");
			const state = record.status();
			assert(state !== "absent");
			console.info("PILOT_VERSION_" + state.toUpperCase());
		}
		if (action !== "status") console.info("PILOT_VERSION_AWAITING_WITNESS");
	} catch {
		console.error(invalid);
		process.exitCode = 1;
	}
}
