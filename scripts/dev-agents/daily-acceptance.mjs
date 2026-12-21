#!/usr/bin/env node

import { createHash, randomUUID } from "node:crypto";
import {
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	writeFileSync,
} from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { assertRedacted, stateDir } from "./state.mjs";

const environments = ["production", "p1"];
const observations = ["not-deployed", "not-ready", "waiting-user", "paused"];
const terminal = ["pass", "fail", "not-deployed", "not-ready", "waiting-user"];
const dayPattern = /^\d{4}-\d{2}-\d{2}$/;
const slotPattern = /^\d{4}-\d{2}-\d{2}-(?:[01]\d|2[0-3])$/;
const instantPattern =
	/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/;
const shaPattern = /^[0-9a-f]{40}$/;
const record = (value) =>
	value && typeof value === "object" && !Array.isArray(value);
const filled = (value) => typeof value === "string" && value.trim().length > 0;
const instant = (value) =>
	typeof value === "string" && instantPattern.test(value)
		? Date.parse(value)
		: Number.NaN;
const dateOf = (slot) => slot.slice(0, 10);
const keyOf = ({ issue, ac, environment }) => `${issue}/${ac}/${environment}`;
const identity = ({ issue, ac, environment }) => ({ issue, ac, environment });
const compare = (a, b) =>
	JSON.stringify(a).localeCompare(JSON.stringify(b), "en");
const fingerprint = (data) =>
	createHash("sha256").update(JSON.stringify(data)).digest("hex");

function requireValue(condition, reason) {
	if (!condition) throw new Error(reason);
}

// The database contains no tables or state. Its file lock is released by the
// OS on exit, and a slow live writer cannot lose the lock to an elapsed timer.
function withDailyLock(directory, action) {
	const lock = new DatabaseSync(join(directory, ".daily-acceptance.lock"));
	try {
		lock.exec("PRAGMA busy_timeout = 5000; BEGIN EXCLUSIVE");
		return action();
	} finally {
		lock.close();
	}
}

function readText(file, fallback) {
	try {
		return readFileSync(file, "utf8");
	} catch (error) {
		if (error.code !== "ENOENT") throw error;
		return fallback;
	}
}

function readJson(file, fallback) {
	const text = readText(file);
	if (text === undefined) return fallback;
	try {
		return JSON.parse(text);
	} catch {
		throw new Error(`Invalid JSON in ${basename(file)}`);
	}
}

function put(file, text) {
	const temporary = `${file}.${process.pid}.tmp`;
	writeFileSync(temporary, text, { mode: 0o600 });
	renameSync(temporary, file);
}

function putJson(file, data) {
	const text = JSON.stringify(data, null, 2);
	put(file, `${text}\n`);
}

// These files can also contain unrelated Daily outcomes. Own only the AC rows
// for these environments and the generated section of the existing summary.
function openSlot(root, slot, name) {
	requireValue(filled(name), "Evidence directory is required");
	const directory = resolve(root, name);
	const filename = basename(directory);
	requireValue(
		dirname(directory) === join(root, "daily", "orca") &&
			filename.startsWith(`${slot}-`) &&
			/^[a-zA-Z0-9_-]+$/.test(filename),
		"Evidence directory must be the existing Daily slot location",
	);
	const resultsFile = join(directory, "all-results.json");
	const summaryFile = join(directory, "summary.md");
	const rows = readJson(resultsFile, []);
	requireValue(Array.isArray(rows), "Invalid all-results.json");
	return {
		directory,
		resultsFile,
		summaryFile,
		name: relative(root, directory),
		rows,
		summary: readText(summaryFile, ""),
	};
}

const managed = (row) =>
	environments.includes(row?.environment) &&
	Number.isSafeInteger(row.issue) &&
	row.issue > 0 &&
	Number.isSafeInteger(row.ac) &&
	row.ac > 0;

function marker(slot) {
	return `<!-- daily-ac-results:${slot} -->`;
}

function saveSlot(files, slot, rows, { replaceInventory }) {
	const next = new Map(rows.map((row) => [keyOf(row), row]));
	const prior = new Map(
		files.rows.filter(managed).map((row) => [keyOf(row), row]),
	);
	const output = files.rows.filter(
		(row) => !managed(row) || (!replaceInventory && !next.has(keyOf(row))),
	);
	for (const row of next.values()) {
		output.push({ ...prior.get(keyOf(row)), ...row });
	}
	const counts = {};
	for (const row of output.filter(managed)) {
		const status = row.reusedFrom ? "reused" : row.result;
		counts[status] = (counts[status] ?? 0) + 1;
	}
	const boundary = marker(slot);
	const parts = files.summary.split(boundary);
	requireValue(
		parts.length === 1 || parts.length === 3,
		"Incomplete Daily summary section",
	);
	const section = [
		boundary,
		"Daily 现场 AC 见 [all-results.json](all-results.json)。",
		"",
		...Object.entries(counts).map(
			([status, count]) => `- ${status} — ${count}`,
		),
		boundary,
	].join("\n");
	const summary =
		parts.length === 3
			? `${parts[0]}${section}${parts[2]}`
			: `${files.summary.trimEnd()}\n\n${section}\n`.trimStart();
	mkdirSync(files.directory, { recursive: true, mode: 0o700 });
	putJson(files.resultsFile, output);
	put(files.summaryFile, summary);
}

function readDays(directory) {
	return new Map(
		readdirSync(directory)
			.filter((file) => file.endsWith(".json"))
			.map((file) => file.slice(0, -5))
			.filter((day) => dayPattern.test(day))
			.sort()
			.map((day) => {
				const data = readJson(join(directory, `${day}.json`));
				requireValue(
					record(data) && (data.date === undefined || data.date === day),
					"Invalid Daily day record",
				);
				return [day, { date: day, ...data }];
			}),
	);
}

function validateItems(items) {
	requireValue(Array.isArray(items), "Invalid Daily inventory");
	const seen = new Set();
	for (const item of items) {
		requireValue(managed(item), "Invalid Daily AC identity");
		requireValue(!seen.has(keyOf(item)), "Duplicate Daily AC identity");
		seen.add(keyOf(item));
	}
}

function readiness(snapshot, item, observedAt) {
	const env = snapshot.environments?.[item.environment];
	if (
		!record(env) ||
		!filled(env.version) ||
		!filled(env.source) ||
		!filled(env.revision) ||
		!shaPattern.test(env.sourceSha ?? "") ||
		!filled(item.requirement) ||
		!Array.isArray(item.commits) ||
		!item.commits.every(
			(entry) =>
				record(entry) &&
				filled(entry.repository) &&
				shaPattern.test(entry.sha ?? ""),
		) ||
		!Array.isArray(item.evidence) ||
		!item.evidence.every(
			(row) =>
				record(row) &&
				filled(row.id) &&
				filled(row.reference) &&
				filled(row.value) &&
				(!row.expiresAt || instant(row.expiresAt) > observedAt),
		)
	) {
		return { state: "unknown" };
	}
	const states = ["ready", ...observations];
	if (!states.includes(env.state) || !states.includes(item.state))
		return { state: "unknown" };
	const state = env.state === "ready" ? item.state : env.state;
	if (state !== "ready" && item.evidence.length === 0)
		return { state: "unknown" };
	const evidence = item.evidence
		.map(({ id, value, reference, expiresAt }) => ({
			id,
			value,
			reference,
			expiresAt: expiresAt ? instant(expiresAt) : null,
		}))
		.sort(compare);
	const commits = [
		...new Map(
			item.commits.map(({ repository, sha }) => {
				const commit = { repository, sha };
				return [JSON.stringify(commit), commit];
			}),
		).values(),
	].sort(compare);
	const deployment = {
		version: env.version,
		source: env.source,
		sourceSha: env.sourceSha,
		revision: env.revision,
	};
	return {
		state,
		deployment,
		evidence,
		signature: fingerprint({
			state,
			requirement: item.requirement.trim(),
			commits,
			deployment,
			evidence,
		}),
	};
}

// The day record independently binds the exact conclusion and deployment in
// the original slot. Formatting and unrelated legacy fields are irrelevant.
function evidenceFingerprint(row) {
	return fingerprint({
		...identity(row),
		slot: row.slot,
		result: row.result,
		version: row.version,
		source: row.source,
		sourceSha: row.sourceSha,
		revision: row.revision,
		evidenceSource: row.evidenceSource,
		validUntil: row.validUntil,
		verifiedThisWake: row.verifiedThisWake,
		verificationDispatched: row.verificationDispatched,
	});
}

function readOrigin(root, prior, item, signature, observedAt) {
	if (!signature || prior?.signature !== signature || !prior.origin)
		return undefined;
	const { slot, directory, id, proof } = prior.origin;
	try {
		const files = openSlot(root, slot, directory);
		if (files.summary.split(marker(slot)).length !== 3) return undefined;
		const rows = files.rows.filter(
			(row) => managed(row) && keyOf(row) === keyOf(item),
		);
		if (rows.length !== 1) return undefined;
		const [row] = rows;
		if (
			!record(row.selection) ||
			row.selection.id !== id ||
			row.selection.signature !== signature ||
			evidenceFingerprint(row) !== proof ||
			row.slot !== slot ||
			row.reusedFrom ||
			!filled(row.evidenceSource) ||
			(row.validUntil && !(instant(row.validUntil) > observedAt))
		)
			return undefined;
		if (
			!(
				observations.includes(row.result) ||
				(row.verifiedThisWake === true && terminal.includes(row.result))
			)
		)
			return undefined;
		return row;
	} catch {
		// Missing, corrupt or untrusted history must be checked again.
		return undefined;
	}
}

const active = ["reserved", "accepted", "unknown", "paused"];
const legacyClosed = [
	"pass",
	"passed",
	"fail",
	"failed",
	"failed-transferred",
	"not-ready",
	"not-deployed",
	"waiting-user",
];

function collectHolds(days) {
	const holds = [];
	for (const [date, day] of days) {
		for (const field of [
			"activeVerifications",
			"unconfirmedRequestsToday",
			"priorUnconfirmedRequestsToday",
		]) {
			const values = day[field];
			if (values === undefined) continue;
			requireValue(
				field === "activeVerifications"
					? record(values)
					: Array.isArray(values),
				"Invalid Daily in-flight record",
			);
			for (const [key, value] of Object.entries(values)) {
				requireValue(record(value), "Invalid Daily in-flight entry");
				const modern = value.reservationVersion === 1;
				const smoke =
					!modern &&
					field === "activeVerifications" &&
					key === "productionSmoke";
				if (
					!modern &&
					field === "activeVerifications" &&
					key === "externalAcceptReadback" &&
					value.readbackOnly === true
				)
					continue;
				if (smoke && value.state === "completed" && value.terminal === true)
					continue;
				if (modern && ["completed", "not-started"].includes(value.state))
					continue;
				if (
					!modern &&
					["completed", "not-started"].includes(
						value.acceptanceReconciliation?.state,
					) &&
					filled(value.acceptanceReconciliation.reference)
				)
					continue;
				if (
					!modern &&
					field === "activeVerifications" &&
					value.state === "completed" &&
					legacyClosed.includes(value.result)
				)
					continue;
				const environment =
					smoke || value.type === "production-accept"
						? "production"
						: (value.environment ?? null);
				if (environment && !environments.includes(environment)) continue;
				const otherType = [
					"production-deploy",
					"production-rollback",
					"p1-deploy",
				].includes(value.type);
				if (
					field !== "activeVerifications" &&
					otherType &&
					!value.issue &&
					!value.acs
				)
					continue;
				if (field !== "activeVerifications" && value.replayAllowed === true)
					continue;
				const candidateIssue =
					value.issue ??
					(field === "activeVerifications" && /^[1-9]\d*$/.test(key)
						? Number(key)
						: null);
				const issue =
					Number.isSafeInteger(candidateIssue) && candidateIssue > 0
						? candidateIssue
						: null;
				const acs =
					Array.isArray(value.acs) &&
					value.acs.length > 0 &&
					value.acs.every((ac) => Number.isSafeInteger(ac) && ac > 0)
						? value.acs
						: null;
				holds.push({
					date,
					field,
					key,
					token: fingerprint(value),
					issue,
					acs,
					environment,
					state: value.state ?? value.status ?? "unknown",
					slot: modern ? value.slot : null,
					evidenceDir: modern ? value.evidenceDir : null,
					sent: modern && value.sent === true,
					signatures: modern ? value.signatures : null,
				});
			}
		}
	}
	return holds;
}

function matches(item, hold) {
	return (
		(!hold.environment || item.environment === hold.environment) &&
		(!hold.issue || item.issue === hold.issue) &&
		(!hold.acs || hold.acs.includes(item.ac))
	);
}

function recordDispatch(root, directory, days, id, input) {
	requireValue(
		record(input) &&
			filled(input.reference) &&
			[...active.slice(1), "completed", "not-started"].includes(input.state),
		"Expected a recorded dispatch outcome and proof reference",
	);
	const match = [...days].find(
		([, day]) => day.activeVerifications?.[id]?.reservationVersion === 1,
	);
	requireValue(match, "Unknown dispatch reservation");
	const [date, day] = match;
	const request = day.activeVerifications[id];
	const receipt = fingerprint(input);
	if (request.receipt === receipt) return { state: request.state, id };
	requireValue(active.includes(request.state), "Dispatch already reconciled");
	const files = openSlot(root, request.slot, request.evidenceDir);
	const signatures = request.signatures;
	const originalRows = files.rows.filter(
		(row) =>
			row?.selection?.requestId === id &&
			row.issue === request.issue &&
			row.environment === request.environment &&
			row.selection.signature === signatures[row.ac],
	);
	const currentItems = day.acceptanceSelection?.items ?? {};
	const newRows = [];
	if (input.state === "completed") {
		requireValue(
			Array.isArray(input.results) &&
				input.results.length === request.acs.length &&
				request.acs.every(
					(ac) => input.results.filter((row) => row?.ac === ac).length === 1,
				),
			"Completed verifier report must include every reserved AC exactly once",
		);
		for (const outcome of input.results) {
			requireValue(
				terminal.includes(outcome.result) &&
					filled(outcome.evidenceSource) &&
					outcome.sourceSha === request.sourceSha &&
					outcome.revision === request.revision &&
					outcome.version === request.version &&
					outcome.source === request.source &&
					(!outcome.validUntil || Number.isFinite(instant(outcome.validUntil))),
				"Unverified or mismatched verifier result; reconcile the actual run before retrying",
			);
			const original = originalRows.find((row) => row.ac === outcome.ac);
			if (!original) continue;
			const signature = signatures[outcome.ac];
			const originId = `${receipt}/${outcome.ac}`;
			const result = {
				...original,
				sourceSha: request.sourceSha,
				revision: request.revision,
				source: request.source,
				version: request.version,
				result: outcome.result,
				evidenceSource: outcome.evidenceSource,
				validUntil: outcome.validUntil ?? null,
				reusedFrom: null,
				verifiedThisWake: ["pass", "fail"].includes(outcome.result),
				verificationDispatched: true,
				selection: { id: originId, requestId: id, signature },
			};
			newRows.push(result);
			const item = currentItems[keyOf(original)];
			if (item?.signature === signature) {
				item.origin = {
					slot: request.slot,
					directory: files.name,
					id: originId,
					proof: evidenceFingerprint(result),
				};
			}
		}
	} else {
		const accepted = request.sent || input.state === "accepted";
		for (const row of originalRows) {
			newRows.push({
				...row,
				result: input.state === "not-started" ? "pending" : "in-flight",
				verificationDispatched: Boolean(accepted),
			});
		}
	}
	// A crash after writing the result cannot release the reservation. A matching
	// reconciliation can be retried without issuing a second dispatch.
	if (newRows.length)
		saveSlot(files, request.slot, newRows, { replaceInventory: false });
	Object.assign(request, {
		state: input.state,
		reference: input.reference,
		receipt,
		sent:
			request.sent === true || ["accepted", "completed"].includes(input.state),
	});
	putJson(join(directory, `${date}.json`), day);
	return { state: request.state, id };
}

function reconcileLegacy(directory, days, date, input) {
	const day = days.get(date);
	const hold = collectHolds(days).find(
		(row) =>
			row.date === date &&
			row.field === input.field &&
			row.key === String(input.key) &&
			row.token === input.token,
	);
	requireValue(
		day &&
			hold &&
			!hold.slot &&
			filled(input.reference) &&
			["not-started", "completed"].includes(input.state),
		"Legacy request or reconciliation proof does not match",
	);
	day[hold.field][hold.key].acceptanceReconciliation = {
		state: input.state,
		reference: input.reference,
	};
	putJson(join(directory, `${date}.json`), day);
	return { state: input.state, date, field: hold.field, key: hold.key };
}

function select(root, directory, days, slot, snapshot) {
	requireValue(record(snapshot), "Invalid Daily snapshot");
	const observedAt = instant(snapshot.observedAt);
	const localHour = Number.isFinite(observedAt)
		? new Date(observedAt + 8 * 3600_000)
				.toISOString()
				.slice(0, 13)
				.replace("T", "-")
		: null;
	requireValue(
		slotPattern.test(slot) && localHour === slot,
		"Expected the Beijing hour of the observation",
	);
	validateItems(snapshot.items);
	const day = dateOf(slot);
	const data = days.get(day) ?? { date: day };
	const selection =
		data.acceptanceSelection?.version === 1
			? data.acceptanceSelection
			: undefined;
	const previous = selection?.items ?? {};
	const holds = collectHolds(days);
	if (
		snapshot.complete !== true ||
		[...days].some(([other]) => other > day) ||
		observedAt < (selection?.observedAt ?? 0)
	) {
		const known = new Map(
			[...Object.values(previous), ...snapshot.items].map((item) => [
				keyOf(item),
				identity(item),
			]),
		);
		return {
			status: "incomplete",
			dispatch: [],
			holds,
			results: [...known.values()].map((item) => ({
				...item,
				slot,
				result: "unknown",
				verifiedThisWake: false,
				verificationDispatched: false,
			})),
		};
	}
	const files = openSlot(root, slot, snapshot.evidenceDir);
	const items = {};
	const dispatch = [];
	const results = [];
	const requests = { ...data.activeVerifications };
	const eligible = new Map();
	for (const item of snapshot.items) {
		const key = keyOf(item);
		const current = readiness(snapshot, item, observedAt);
		const { state, signature, deployment, evidence } = current;
		const entry = { ...identity(item), signature };
		const base = {
			...identity(item),
			slot,
			...deployment,
			result: state,
			evidenceSource: null,
			validUntil: null,
			reusedFrom: null,
			verifiedThisWake: false,
			verificationDispatched: false,
			selection: null,
		};
		items[key] = entry;
		const hold = holds.find((value) => matches(item, value));
		const origin = readOrigin(root, previous[key], item, signature, observedAt);
		if (hold) {
			const sameWake = hold.slot === slot && hold.evidenceDir === files.name;
			const selection =
				sameWake && signature && hold.signatures?.[item.ac] === signature
					? { requestId: hold.key, signature }
					: null;
			results.push({
				...base,
				result: "in-flight",
				verificationDispatched: sameWake && hold.sent,
				selection,
			});
		} else if (origin) {
			entry.origin = previous[key].origin;
			const sameWake =
				entry.origin.slot === slot && entry.origin.directory === files.name;
			results.push(
				sameWake
					? origin
					: {
							...base,
							result: origin.result,
							evidenceSource: origin.evidenceSource,
							validUntil: origin.validUntil,
							reusedFrom: {
								slot: origin.slot,
								directory: entry.origin.directory,
							},
						},
			);
		} else if (observations.includes(state)) {
			const id = randomUUID();
			const result = {
				...base,
				evidenceSource: evidence.map(({ reference }) => reference).join(", "),
				selection: { id, signature },
			};
			entry.origin = {
				slot,
				directory: files.name,
				id,
				proof: evidenceFingerprint(result),
			};
			results.push(result);
		} else if (state === "ready") {
			const group = `${item.environment}/${item.issue}`;
			if (!eligible.has(group)) eligible.set(group, []);
			const row = { ...base, result: "pending" };
			eligible.get(group).push(row);
			results.push(row);
		} else {
			results.push(base);
		}
	}
	let productionBusy = holds.some(
		({ environment, issue }) =>
			environment === "production" || (!environment && !issue),
	);
	for (const rows of eligible.values()) {
		const [{ issue, environment, sourceSha, revision, version, source }] = rows;
		if (environment === "production" && productionBusy) continue;
		if (environment === "production") productionBusy = true;
		const id = randomUUID();
		const request = {
			id,
			issue,
			environment,
			sourceSha,
			revision,
			version,
			source,
			slot,
			evidenceDir: files.name,
			reservationVersion: 1,
			acs: rows.map(({ ac }) => ac).sort((a, b) => a - b),
			signatures: Object.fromEntries(
				rows.map((row) => [row.ac, items[keyOf(row)].signature]),
			),
			role: "verifier",
			state: "reserved",
		};
		for (const row of rows) {
			row.result = "in-flight";
			row.selection = { requestId: id, signature: items[keyOf(row)].signature };
		}
		requests[id] = request;
		dispatch.push(request);
	}
	// The reservation survives even if writing evidence or delivering stdout is interrupted.
	putJson(join(directory, `${day}.json`), {
		...data,
		activeVerifications: requests,
		acceptanceSelection: { version: 1, observedAt, items },
	});
	saveSlot(files, slot, results, { replaceInventory: true });
	return { status: "selected", dispatch, holds, results };
}

try {
	const [command, target, inputFile, ...extra] = process.argv.slice(2);
	requireValue(
		["select", "record", "reconcile"].includes(command) &&
			target &&
			inputFile &&
			!extra.length,
		"Usage: daily-acceptance.mjs select <Beijing slot> | record <reservation ID> | reconcile <day> <input.json>",
	);
	const root = resolve(stateDir());
	const directory = join(root, "daily", "orca");
	const input = readFileSync(inputFile, "utf8");
	assertRedacted(input);
	let payload;
	try {
		payload = JSON.parse(input);
	} catch {
		throw new Error("Invalid Daily command input JSON");
	}
	mkdirSync(directory, { recursive: true, mode: 0o700 });
	const result = withDailyLock(directory, () => {
		const days = readDays(directory);
		if (command === "record")
			return recordDispatch(root, directory, days, target, payload);
		if (command === "reconcile")
			return reconcileLegacy(directory, days, target, payload);
		return select(root, directory, days, target, payload);
	});
	console.log(JSON.stringify(result));
} catch (error) {
	console.error(`Daily acceptance: ${error.message}`);
	process.exitCode = 1;
}
