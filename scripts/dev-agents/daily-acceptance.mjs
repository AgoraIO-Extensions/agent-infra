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

const reservationMarker = "<!-- daily-ac-reservations: ";
const summaryHeading =
	"Daily 现场 AC 见 [all-results.json](all-results.json)。";

const requestRecordType = "daily-verifier-reservation";
const recoveredRecordType = "daily-verifier-recovered-result";
const retainedRecordType = "daily-verifier-retained-result";
const archived = (row) =>
	[recoveredRecordType, retainedRecordType].includes(row?.recordType);
const closed = (state) => ["completed", "not-started"].includes(state);
const hasTerminalProof = (request) =>
	closed(request.state) &&
	request.terminalProof?.state === request.state &&
	filled(request.reference) &&
	request.terminalProof.reference === request.reference &&
	filled(request.receipt) &&
	request.terminalProof.receipt === request.receipt &&
	(request.state === "not-started" ||
		(Array.isArray(request.outcomes) &&
			request.outcomes.length === request.acs?.length));

function requestConflict(day, slot) {
	return (
		day &&
		slot &&
		(requestIdentity(day) !== requestIdentity(slot) ||
			(closed(day.state) &&
				(!hasTerminalProof(day) ||
					!hasTerminalProof(slot) ||
					day.receipt !== slot.receipt)))
	);
}

function saveSlot(
	files,
	slot,
	rows,
	{ replaceInventory, reservations = [], recovered = [] },
) {
	const updatedRecovered = new Set(recovered.map((row) => row.selection.id));
	const next = new Map(rows.map((row) => [keyOf(row), row]));
	const prior = new Map(
		files.rows
			.filter((row) => managed(row) && !archived(row))
			.map((row) => [keyOf(row), row]),
	);
	const output = files.rows.filter(
		(row) =>
			!(
				row?.recordType === requestRecordType &&
				record(row.request) &&
				reservations.some((request) => coversRequestScope(request, row.request))
			) &&
			(!managed(row) ||
				archived(row) ||
				(!replaceInventory && !next.has(keyOf(row)))) &&
			!updatedRecovered.has(row?.selection?.id),
	);
	const retained = new Set(
		output.filter(archived).map((row) => row.selection?.id),
	);
	for (const row of prior.values()) {
		const id = row.selection?.id;
		const replacement = next.get(keyOf(row));
		if (
			(!replacement && !replaceInventory) ||
			!filled(id) ||
			!filled(row.evidenceSource) ||
			retained.has(id) ||
			replacement?.selection?.id === id
		)
			continue;
		retained.add(id);
		output.push({ ...row, recordType: retainedRecordType });
	}
	for (const row of next.values()) {
		output.push({ ...prior.get(keyOf(row)), ...row });
	}
	output.push(
		...reservations.map((request) => ({
			recordType: requestRecordType,
			request,
		})),
	);
	output.push(...recovered);
	const counts = {};
	for (const row of output.filter((row) => managed(row) && !archived(row))) {
		const status = row.reusedFrom ? "reused" : row.result;
		counts[status] = (counts[status] ?? 0) + 1;
	}
	const boundary = marker(slot);
	const parts = files.summary.split(boundary);
	requireValue(
		parts.length === 1 || parts.length === 3,
		"Incomplete Daily summary section",
	);
	const scopes = readSlotGaps(files.summary, slot, files.name, files.rows);
	requireValue(
		scopes.every((scope) => scope.id),
		"Reconcile the incomplete original slot scope before writing results",
	);
	const requests = output
		.filter(
			(row) => row?.recordType === requestRecordType && record(row.request),
		)
		.map(({ request }) => request);
	const terminalRequests = requests.filter(hasTerminalProof);
	const outstanding = new Map(
		scopes
			.filter(
				(scope) =>
					!terminalRequests.some((request) => accountsForGap(request, scope)),
			)
			.map((scope) => [scope.identity, scope]),
	);
	for (const request of requests) {
		if (hasTerminalProof(request)) continue;
		const identity = requestIdentity(request);
		if (!request.partial || outstanding.get(identity)?.partial !== false) {
			outstanding.set(identity, {
				...request,
				identity,
				partial: request.partial === true,
			});
		}
	}
	const declarations = Array.from(
		outstanding.values(),
		({ id, issue, environment, acs, identity, partial }) => ({
			id,
			issue,
			environment,
			acs,
			identity,
			partial: partial === true,
		}),
	);
	const section = [
		boundary,
		`${reservationMarker}${JSON.stringify(declarations)} -->`,
		summaryHeading,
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

function deploymentFacts({
	sourceSha,
	revision,
	version,
	versionFromSha,
	source,
}) {
	return { sourceSha, revision, version, versionFromSha, source };
}

function reservationFacts(request) {
	const {
		id,
		issue,
		acs,
		environment,
		slot,
		evidenceDir,
		observedAt,
		signatures,
	} = request;
	return {
		id,
		issue,
		acs,
		environment,
		slot,
		evidenceDir,
		observedAt,
		signatures,
		...deploymentFacts(request),
	};
}

function requestIdentity(request) {
	return fingerprint(reservationFacts(request));
}

function coversRequestScope(original, copy) {
	return (
		original.id === copy.id &&
		original.issue === copy.issue &&
		original.environment === copy.environment &&
		Array.isArray(copy.acs) &&
		copy.acs.every((ac) => original.acs.includes(ac)) &&
		(Number.isFinite(original.observedAt) && Number.isFinite(copy.observedAt)
			? original.observedAt === copy.observedAt
			: original.slot === copy.slot)
	);
}

function reservationSubset(residual, complete) {
	const { acs } = residual;
	const subset = {
		...complete,
		observedAt:
			residual.observedAt === undefined ? undefined : complete.observedAt,
		acs,
		signatures: Object.fromEntries(
			acs.map((ac) => [ac, complete.signatures?.[ac]]),
		),
	};
	return (
		coversRequestScope(complete, residual) &&
		requestIdentity(residual) === requestIdentity(subset)
	);
}

const summaryCount = /^- [a-z-]+ — [1-9]\d*$/;
const inFlightCount = /^- in-flight — ([1-9]\d*)$/;

function summarySections(summary, slot) {
	const boundary = marker(slot);
	const parts = [[]];
	for (const line of summary.split(/\r?\n/)) {
		if (line.trim() === boundary) parts.push([]);
		else if (filled(line)) parts.at(-1).push(line);
	}
	const [before, ...after] = parts;
	if (after.length === 2 && after[0].length) return [after[0]];
	if (!after.length) {
		return before.flatMap((line, i) =>
			before[i + 1] === summaryHeading && parseScopeDeclaration(line)
				? [[line]]
				: [],
		);
	}
	const heading = before.lastIndexOf(summaryHeading);
	const declaration = before[heading - 1];
	const nativeEnding =
		heading >= 0 &&
		before.slice(heading + 1).every((line) => summaryCount.test(line));
	// A damaged boundary still anchors the adjacent native declaration or
	// heading. Read only the generated lines until the next boundary or prose.
	const sections = after.flatMap((content, index) => {
		const first = content[0];
		if (first?.startsWith(reservationMarker)) {
			const end = content.findIndex(
				(line) => !line.startsWith(reservationMarker),
			);
			return [end === -1 ? content : content.slice(0, end)];
		}
		if (first === summaryHeading) {
			const end = content.findIndex(
				(line, i) => i > 0 && !summaryCount.test(line),
			);
			return [end === -1 ? content : content.slice(0, end)];
		}
		return index < after.length - 1 &&
			content.length &&
			content.every((line) => summaryCount.test(line))
			? [content]
			: [];
	});
	if (after.length === 1 && nativeEnding) {
		const start = declaration?.startsWith(reservationMarker)
			? heading - 1
			: heading;
		sections.push(before.slice(start));
	}
	return sections;
}

function parseScopeDeclaration(declaration) {
	if (
		!declaration?.startsWith(reservationMarker) ||
		!declaration.endsWith(" -->")
	)
		return undefined;
	try {
		const scopes = JSON.parse(declaration.slice(reservationMarker.length, -4));
		if (
			Array.isArray(scopes) &&
			scopes.every(
				(scope) =>
					filled(scope?.id) &&
					/^[a-f0-9]{64}$/.test(scope.identity) &&
					Array.isArray(scope.acs) &&
					scope.acs.length > 0 &&
					scope.acs.every((ac) => managed({ ...scope, ac })),
			)
		)
			return scopes;
	} catch {
		// The generated declaration is present, but its scope cannot be read.
	}
	return undefined;
}

function readScopeDeclaration(declaration, gap) {
	const scopes = parseScopeDeclaration(declaration);
	return scopes
		? scopes.map(({ id, issue, environment, acs, identity, partial }) => ({
				...gap,
				id,
				issue,
				environment,
				acs,
				identity,
				partial: partial === true,
			}))
		: [gap];
}

function inFlightRow(row, slot) {
	return (
		managed(row) &&
		!archived(row) &&
		row.slot === slot &&
		row.result === "in-flight"
	);
}

function readSlotGaps(summary, slot, evidenceDir, rows) {
	const sections = summarySections(summary, slot);
	if (!sections.length) return [];
	const gap = { slot, evidenceDir, reason: "Incomplete original slot results" };
	const readable = new Set(
		rows
			.filter(
				(row) =>
					inFlightRow(row, slot) &&
					(filled(row.selection?.requestId) ||
						row.verificationDispatched === true ||
						(row.selection === null && row.verificationDispatched === false)),
			)
			.map(keyOf),
	);
	return sections.flatMap((lines) => {
		const declarations = lines.filter((line) =>
			line.startsWith(reservationMarker),
		);
		if (declarations.length)
			return declarations.flatMap((declaration) =>
				readScopeDeclaration(declaration, gap),
			);
		return lines.some(
			(line) => Number(inFlightCount.exec(line)?.[1]) > readable.size,
		)
			? [gap]
			: [];
	});
}

function readSlotRequests(directory) {
	const receipts = new Map();
	const residuals = new Map();
	const gaps = [];
	const dispatchedRows = [];
	const confirmedScopes = new Set();
	const append = (map, key, value) => {
		if (!map.has(key)) map.set(key, []);
		map.get(key).push(value);
	};
	for (const entry of readdirSync(directory, { withFileTypes: true })) {
		const slot = entry.name.slice(0, 13);
		if (
			!entry.isDirectory() ||
			!slotPattern.test(slot) ||
			entry.name[13] !== "-"
		)
			continue;
		const evidenceDir = `daily/orca/${entry.name}`;
		let rows;
		try {
			rows = readJson(join(directory, entry.name, "all-results.json"), []);
		} catch {
			rows = [];
		}
		if (!Array.isArray(rows)) rows = [];
		const summary = readText(join(directory, entry.name, "summary.md"), "");
		const slotGaps = readSlotGaps(summary, slot, evidenceDir, rows);
		gaps.push(...slotGaps);
		for (const [position, row] of rows.entries()) {
			if (row?.recordType === requestRecordType) {
				const request = row.request;
				if (
					!record(request) ||
					request.reservationVersion !== 1 ||
					!Array.isArray(request.acs) ||
					!request.acs.length ||
					!request.acs.every((ac) => managed({ ...request, ac })) ||
					!filled(request.id)
				) {
					if (!slotGaps.some((gap) => !gap.id || gap.id === request?.id)) {
						gaps.push({
							slot,
							evidenceDir,
							reason: "Invalid slot reservation",
						});
					}
					continue;
				}
				// A copied slot can still prove the summary's original directory before
				// the receipt is assigned to the copy for conflict reconciliation.
				if (request.slot === slot && filled(request.evidenceDir)) {
					for (const gap of slotGaps) {
						if (
							accountsForGap(request, {
								...gap,
								evidenceDir: request.evidenceDir,
							})
						)
							confirmedScopes.add(gap);
					}
				}
				append(receipts, request.id, { ...request, slot, evidenceDir });
			} else if (
				managed(row) &&
				row.result === "in-flight" &&
				filled(row.selection?.requestId)
			) {
				const id = row.selection.requestId;
				append(residuals, id, {
					id,
					issue: row.issue,
					environment: row.environment,
					...deploymentFacts(row),
					slot,
					evidenceDir,
					reservationVersion: 1,
					acs: [row.ac],
					signatures: { [row.ac]: row.selection.signature },
					state: "unknown",
					observedAt: row.selection.observedAt,
					partial: true,
					sent: row.verificationDispatched === true,
				});
			} else if (
				inFlightRow(row, slot) &&
				row.verificationDispatched === true
			) {
				const { issue, environment, ac } = row;
				dispatchedRows.push({
					issue,
					environment,
					acs: [ac],
					slot,
					evidenceDir,
					reason: "Dispatched original slot result has no reservation ID",
					// Recovery appends the original result after the unresolved row.
					recovered: rows
						.slice(position + 1)
						.filter(
							(result) =>
								result?.recordType === recoveredRecordType &&
								result.slot === slot &&
								keyOf(result) === keyOf(row),
						),
				});
			}
		}
	}
	for (const [id, rows] of residuals) {
		const mirrors = receipts.get(id) ?? [];
		const scopes = new Map();
		for (const row of rows) {
			const key = fingerprint({
				issue: row.issue,
				environment: row.environment,
				slot: row.slot,
				evidenceDir: row.evidenceDir,
				observedAt: row.observedAt,
				...deploymentFacts(row),
			});
			const scope = scopes.get(key);
			if (!scope) {
				scopes.set(key, row);
			} else {
				scope.acs = [...new Set([...scope.acs, ...row.acs])].sort(
					(a, b) => a - b,
				);
				Object.assign(scope.signatures, row.signatures);
				scope.sent ||= row.sent;
			}
		}
		const uncovered = [...scopes.values()].filter(
			(scope) => !mirrors.some((copy) => reservationSubset(scope, copy)),
		);
		receipts.set(id, [...mirrors, ...uncovered]);
	}
	return {
		receipts,
		gaps: gaps.filter((gap) => !confirmedScopes.has(gap)),
		dispatchedRows,
	};
}

function requestHold(request, extras = {}) {
	return {
		date: dateOf(request.slot),
		field: "activeVerifications",
		key: request.id,
		issue: request.issue,
		acs: request.partial ? null : request.acs,
		environment: request.environment,
		state: request.state,
		slot: request.slot,
		evidenceDir: request.evidenceDir,
		sent: request.sent === true,
		signatures: request.signatures,
		observedAt: request.observedAt,
		deployment: deploymentFacts(request),
		...extras,
	};
}

function unsettledCopies(original, copies) {
	const settled = hasTerminalProof(original ?? {})
		? new Set(original.terminalProof.copies ?? [])
		: new Set();
	return copies.filter((copy) => !settled.has(fingerprint(copy)));
}

function dayReceipts(days) {
	const receipts = new Map();
	for (const [date, day] of days) {
		for (const [id, request] of Object.entries(day.activeVerifications ?? {})) {
			if (request?.reservationVersion !== 1) continue;
			if (!receipts.has(id)) receipts.set(id, []);
			receipts.get(id).push({ date, request });
		}
	}
	return receipts;
}

function originalDayReceipt(copies) {
	return (
		copies.find(({ date, request }) => date === dateOf(request.slot)) ??
		copies[0]
	);
}

function coversDispatchedRow(request, row) {
	return (
		request?.slot === row.slot &&
		request.evidenceDir === row.evidenceDir &&
		request.issue === row.issue &&
		request.environment === row.environment &&
		Array.isArray(request.acs) &&
		request.acs.includes(row.acs[0])
	);
}

function completedDispatchedRow(request, row) {
	if (
		request.state !== "completed" ||
		!hasTerminalProof(request) ||
		!reportMatches(request, request.outcomes)
	)
		return false;
	const ac = row.acs[0];
	const outcome = request.outcomes.find((result) => result.ac === ac);
	return row.recovered.some(
		(result) =>
			result.selection?.requestId === request.id &&
			result.selection.id === `${request.id}/${request.receipt}/${ac}` &&
			result.selection.signature === request.signatures?.[ac] &&
			result.result === outcome.result &&
			result.evidenceSource === outcome.evidenceSource &&
			(result.validUntil ?? null) === (outcome.validUntil ?? null) &&
			fingerprint(deploymentFacts(result)) ===
				fingerprint(deploymentFacts(request)),
	);
}

function unresolvedSlotGaps(days, { receipts, gaps, dispatchedRows }) {
	const unaccounted = gaps.filter((gap) => {
		if (!gap.id) return true;
		const original = days.get(dateOf(gap.slot))?.activeVerifications?.[gap.id];
		return ![original, ...(receipts.get(gap.id) ?? [])].some((request) =>
			accountsForGap(request, gap),
		);
	});
	const slotRequests = [...receipts.values()].flat();
	for (const row of dispatchedRows) {
		const original = Object.values(
			days.get(dateOf(row.slot))?.activeVerifications ?? {},
		);
		const accounted = [...original, ...slotRequests].some(
			(request) =>
				coversDispatchedRow(request, row) &&
				request.reservationVersion === 1 &&
				filled(request.id) &&
				(active.includes(request.state) ||
					completedDispatchedRow(request, row)),
		);
		if (
			!accounted &&
			!unaccounted.some((gap) => gap.id && coversDispatchedRow(gap, row))
		)
			unaccounted.push(row);
	}
	return unaccounted;
}

function accountsForGap(request, gap) {
	return (
		request &&
		(!request.partial || gap.partial) &&
		(active.includes(request.state) || hasTerminalProof(request)) &&
		matchesGap(request, gap)
	);
}

function matchesGap(request, gap) {
	if (
		request.id !== gap.id ||
		request.issue !== gap.issue ||
		request.environment !== gap.environment ||
		request.slot !== gap.slot ||
		request.evidenceDir !== gap.evidenceDir ||
		!Array.isArray(request.acs) ||
		!gap.acs.every((ac) => request.acs.includes(ac))
	)
		return false;
	if (!gap.partial)
		return (
			request.acs.length === gap.acs.length &&
			requestIdentity(request) === gap.identity
		);
	return (
		requestIdentity({
			...request,
			acs: gap.acs,
			signatures: Object.fromEntries(
				gap.acs.map((ac) => [ac, request.signatures?.[ac]]),
			),
		}) === gap.identity
	);
}

function slotGapHold(gap) {
	return {
		date: dateOf(gap.slot),
		field: "slotResults",
		key: gap.id ?? gap.evidenceDir,
		state: "unknown",
		slot: gap.slot,
		evidenceDir: gap.evidenceDir,
		issue: gap.issue ?? null,
		acs: gap.partial ? null : (gap.acs ?? null),
		environment: gap.environment ?? null,
		reason: gap.reason,
	};
}

function slotHolds(days, requests, gaps) {
	const daily = dayReceipts(days);
	return [...requests].flatMap(([id, copies]) => {
		const original = originalDayReceipt(daily.get(id) ?? [])?.request;
		const outstanding = unsettledCopies(original, copies);
		return outstanding.flatMap((request) => {
			const conflict =
				requestConflict(original, request) ||
				outstanding.some(
					(other) => requestIdentity(other) !== requestIdentity(request),
				);
			if (!requestConflict(original, request) && hasTerminalProof(request))
				return [];
			if (!conflict && original) return [];
			const extras = {
				state: "unknown",
				orphan: !original,
				conflict: Boolean(conflict),
			};
			const scope =
				request.partial &&
				gaps.find(
					(gap) =>
						gap.id &&
						!gap.partial &&
						gap.evidenceDir === request.evidenceDir &&
						coversRequestScope(gap, request),
				);
			const slotHold = requestHold(
				request,
				scope ? { ...extras, acs: scope.acs } : extras,
			);
			if (!conflict || !original || hasTerminalProof(original))
				return [slotHold];
			return [requestHold(original, extras), slotHold];
		});
	});
}

function helmRevision(value) {
	if (typeof value !== "number" && typeof value !== "string") return null;
	const revision = String(value);
	return /^[1-9]\d*$/.test(revision) && Number.isSafeInteger(Number(revision))
		? revision
		: null;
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
	const revision = helmRevision(env?.revision);
	const versionFromSha = item.environment === "p1" && env?.version == null;
	const version = versionFromSha ? env?.sourceSha : env?.version;
	if (
		!record(env) ||
		!filled(version) ||
		!filled(env.source) ||
		!revision ||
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
		version,
		versionFromSha,
		source: env.source,
		sourceSha: env.sourceSha,
		revision,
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
		versionFromSha: row.versionFromSha,
		source: row.source,
		sourceSha: row.sourceSha,
		revision: row.revision,
		evidenceSource: row.evidenceSource,
		validUntil: row.validUntil,
		verifiedThisWake: row.verifiedThisWake,
		verificationDispatched: row.verificationDispatched,
	});
}

function readOrigin(root, prior, item, signature, observedAt, day) {
	if (!signature || prior?.signature !== signature || !prior.origin)
		return undefined;
	const { slot, directory, id, proof } = prior.origin;
	if (typeof slot !== "string" || dateOf(slot) !== day) return undefined;
	try {
		const files = openSlot(root, slot, directory);
		if (files.summary.split(marker(slot)).length !== 3) return undefined;
		const rows = files.rows.filter(
			(row) =>
				managed(row) &&
				keyOf(row) === keyOf(item) &&
				row.selection?.id === id &&
				(!row.recordType || archived(row)),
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

function legacyRequestToken({ acceptanceReconciliation, ...value }) {
	return fingerprint(value);
}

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
				if (
					smoke &&
					value.state === "completed" &&
					(value.terminal === true ||
						(record(value.terminal) &&
							(value.noRepeat === true || value.allAccepted === true)))
				)
					continue;
				if (
					modern &&
					(hasTerminalProof(value) ||
						unsettledCopies(
							days.get(dateOf(value.slot))?.activeVerifications?.[key],
							[value],
						).length === 0)
				)
					continue;
				if (
					!modern &&
					["completed", "not-started"].includes(
						value.acceptanceReconciliation?.state,
					) &&
					filled(value.acceptanceReconciliation.reference) &&
					value.acceptanceReconciliation.requestToken ===
						legacyRequestToken(value)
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
					token: modern ? fingerprint(value) : legacyRequestToken(value),
					issue,
					acs: value.partial ? null : acs,
					environment,
					state: value.state ?? value.status ?? "unknown",
					slot: modern ? value.slot : null,
					evidenceDir: modern ? value.evidenceDir : null,
					sent: modern && value.sent === true,
					signatures: modern ? value.signatures : null,
					observedAt: modern ? value.observedAt : undefined,
					deployment: modern ? deploymentFacts(value) : undefined,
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

function reportMatches(request, results) {
	return (
		Array.isArray(results) &&
		results.length === request.acs.length &&
		request.acs.every(
			(ac) => results.filter((row) => row?.ac === ac).length === 1,
		) &&
		results.every(
			(outcome) =>
				terminal.includes(outcome.result) &&
				filled(outcome.evidenceSource) &&
				outcome.sourceSha === request.sourceSha &&
				helmRevision(outcome.revision) === helmRevision(request.revision) &&
				(outcome.version === request.version ||
					(request.versionFromSha === true && outcome.version === null)) &&
				outcome.source === request.source &&
				(!outcome.validUntil || Number.isFinite(instant(outcome.validUntil))),
		)
	);
}

function receiptForRecovery(copies, supplied) {
	if (
		!record(supplied) ||
		!Array.isArray(supplied.acs) ||
		!record(supplied.signatures) ||
		new Set(supplied.acs).size !== supplied.acs.length ||
		!supplied.acs.every(
			(ac) => managed({ ...supplied, ac }) && filled(supplied.signatures[ac]),
		)
	)
		return undefined;
	const full = copies.find(
		(copy) =>
			!copy.partial && requestIdentity(copy) === requestIdentity(supplied),
	);
	const related = copies.filter(
		(copy) =>
			copy.partial &&
			copy.issue === supplied.issue &&
			copy.environment === supplied.environment &&
			copy.slot === supplied.slot &&
			copy.evidenceDir === supplied.evidenceDir,
	);
	if (
		(full || related.length > 0) &&
		related.every((copy) => reservationSubset(copy, supplied))
	) {
		return full ?? related[0];
	}
	return undefined;
}

function observationFloor(request) {
	return instant(
		`${dateOf(request.slot)}T${request.slot.slice(-2)}:00:00+08:00`,
	);
}

function normalizeAcceptanceIndex(value) {
	const {
		version,
		items,
		recoveredOnly,
		observedAt,
		incompleteItems,
		...fields
	} = record(value) ? value : {};
	const indexedItems = version === 1 && record(items) ? items : undefined;
	return {
		...fields,
		version: 1,
		...(indexedItems ? { items: indexedItems } : {}),
		...(!indexedItems || recoveredOnly === true ? { recoveredOnly: true } : {}),
		...(Number.isFinite(observedAt) ? { observedAt } : {}),
		...(record(incompleteItems) ? { incompleteItems } : {}),
	};
}

function acceptanceIndex(day, observedAt) {
	const prior = normalizeAcceptanceIndex(day.acceptanceSelection);
	const index = {
		...prior,
		items: prior.items ?? {},
		observedAt: Math.max(prior.observedAt ?? 0, observedAt),
	};
	day.acceptanceSelection = index;
	return index;
}

function recordDispatch(root, directory, days, slotRequests, id, input, gaps) {
	requireValue(
		record(input) &&
			filled(input.reference) &&
			[...active.slice(1), "completed", "not-started"].includes(input.state),
		"Expected a recorded dispatch outcome and proof reference",
	);
	const copiesByDay = dayReceipts(days).get(id) ?? [];
	const match = originalDayReceipt(copiesByDay);
	const dayRequest = match?.request;
	const slotGaps = gaps.filter((gap) => gap.id === id);
	const supplied = input.reservation;
	const recoverable =
		input.reconcile === true &&
		slotGaps.length &&
		record(supplied) &&
		supplied.reservationVersion === 1 &&
		supplied.id === id &&
		slotGaps.some((gap) => !gap.partial) &&
		slotGaps.every((gap) => matchesGap(supplied, gap));
	const recoveredRequest = recoverable
		? {
				...reservationFacts(supplied),
				reservationVersion: 1,
				state: "unknown",
				role: "verifier",
			}
		: undefined;
	const allCopies = [
		...(slotRequests.get(id) ?? []),
		...[recoveredRequest].filter(Boolean),
		...copiesByDay
			.filter((copy) => copy !== match)
			.map(({ request }) => request),
	];
	const copies = unsettledCopies(dayRequest, allCopies);
	const slotRequest = copies[0];
	requireValue(
		match || (slotRequest && input.reconcile === true),
		"Unknown dispatch reservation; reconcile the surviving original slot receipt",
	);
	const receipt = fingerprint(input);
	const unique = [
		...new Map(
			[
				...copies.filter((copy) => copy.partial),
				...copies.filter((copy) => !copy.partial),
				dayRequest,
			]
				.filter(Boolean)
				.map((request) => [requestIdentity(request), request]),
		).values(),
	];
	const incompatible = unique.length > 1;
	const conflict = copies.some((copy) => requestConflict(dayRequest, copy));
	const conflictingNewReceipt =
		dayRequest &&
		!closed(dayRequest.state) &&
		copies.some((copy) => hasTerminalProof(copy) && copy.receipt !== receipt);
	const needsReconciliation =
		incompatible ||
		conflict ||
		conflictingNewReceipt ||
		!dayRequest ||
		match.date !== dateOf(dayRequest.slot) ||
		(closed(dayRequest.state) && !hasTerminalProof(dayRequest));
	requireValue(
		!needsReconciliation || input.reconcile === true,
		"Reconcile the original reservation receipts before release",
	);
	let request =
		!incompatible && conflict && !closed(slotRequest.state)
			? slotRequest
			: (dayRequest ?? slotRequest);
	if (incompatible || (request.partial && input.state === "completed")) {
		const bound = receiptForRecovery(unique, input.reservation);
		const reported =
			incompatible && input.state === "completed" && !input.reservation
				? unique.filter(
						(copy) => !copy.partial && reportMatches(copy, input.results),
					)
				: [];
		requireValue(
			bound || reported.length === 1,
			"Reconcile using the complete original reservation scope and verifier proof",
		);
		request = bound?.partial
			? {
					...bound,
					observedAt: input.reservation.observedAt,
					acs: input.reservation.acs,
					signatures: input.reservation.signatures,
				}
			: (bound ?? reported[0]);
	}
	const closedProofRequired = closed(input.state);
	requireValue(
		!request.partial ||
			!closedProofRequired ||
			input.state === "not-started" ||
			Boolean(input.reservation),
		"The original complete reservation is required for this reconciliation",
	);
	// Resolving a smaller copy must never replace a wider day or slot receipt.
	// The proof for every surviving scope is required before updating the shared ID.
	const observations = [dayRequest, ...allCopies].filter(Boolean);
	requireValue(
		observations.every((copy) => coversRequestScope(request, copy)) &&
			slotGaps.every((gap) => matchesGap(request, gap)),
		"Reconcile the complete reservation scope before updating this request",
	);
	const date = dateOf(request.slot);
	const day = days.get(date) ?? { date };
	const coveredCopies = [
		...new Set([
			...(dayRequest?.terminalProof?.copies ?? []),
			...observations.map((copy) => fingerprint(copy)),
		]),
	];
	day.activeVerifications ??= {};
	day.activeVerifications[id] = request;
	if (
		request.receipt === receipt &&
		request.state === input.state &&
		!needsReconciliation
	)
		return { state: request.state, id };
	requireValue(
		active.includes(request.state) || needsReconciliation,
		"Dispatch already reconciled",
	);
	const files = openSlot(root, request.slot, request.evidenceDir);
	const signatures = request.signatures;
	const originalRows = files.rows.filter(
		(row) =>
			!archived(row) &&
			row?.selection?.requestId === id &&
			(input.state !== "completed" || !row.selection.observedChange) &&
			row.issue === request.issue &&
			row.environment === request.environment &&
			row.slot === request.slot &&
			row.sourceSha === request.sourceSha &&
			row.revision === request.revision &&
			row.source === request.source &&
			row.version === request.version &&
			request.acs.includes(row.ac) &&
			row.selection.signature === signatures[row.ac] &&
			(row.selection.observedAt === undefined ||
				row.selection.observedAt === request.observedAt),
	);
	const newRows = [];
	const recovered = [];
	const floor = observationFloor(request);
	const reservedAt = request.observedAt ?? floor;
	requireValue(
		Number.isFinite(reservedAt) &&
			reservedAt >= floor &&
			reservedAt < floor + 3600_000,
		"Reconcile the observation time with the original reservation slot",
	);
	const index = acceptanceIndex(day, reservedAt);
	if (input.state === "completed") {
		const exactRows = request.acs.every(
			(ac) => originalRows.filter((row) => row.ac === ac).length === 1,
		);
		requireValue(
			exactRows || input.reconcile === true,
			"Original slot rows do not match the reservation; reconcile with the original verifier report",
		);
		requireValue(
			reportMatches(request, input.results),
			"Unverified or mismatched verifier result; reconcile the actual run before retrying",
		);

		for (const outcome of input.results) {
			requireValue(
				!outcome.validUntil || instant(outcome.validUntil) > reservedAt,
				"Verifier evidence expired before this reservation; reconcile the actual run",
			);
			const original =
				exactRows && originalRows.find((row) => row.ac === outcome.ac);
			const signature = signatures[outcome.ac];
			const originId = `${id}/${receipt}/${outcome.ac}`;
			const result = {
				...original,
				issue: request.issue,
				environment: request.environment,
				ac: outcome.ac,
				slot: request.slot,
				...deploymentFacts(request),
				result: outcome.result,
				evidenceSource: outcome.evidenceSource,
				validUntil: outcome.validUntil ?? null,
				reusedFrom: null,
				verifiedThisWake: ["pass", "fail"].includes(outcome.result),
				verificationDispatched: true,
				selection: { id: originId, requestId: id, signature },
			};
			if (original) newRows.push(result);
			else recovered.push({ ...result, recordType: recoveredRecordType });
			const key = keyOf(result);
			const item = index.items[key];
			const prior = item?.origin;
			const sameRequest =
				prior?.requestId === id || prior?.id?.startsWith(`${id}/`);
			const newer =
				!prior ||
				prior.slot < request.slot ||
				(prior.slot === request.slot &&
					(sameRequest ||
						(Number.isFinite(prior.observedAt) &&
							prior.observedAt < reservedAt)));
			const eligible = index.recoveredOnly || item?.signature === signature;
			if (newer && eligible && filled(signature)) {
				index.items[key] = {
					...identity(result),
					signature,
					origin: {
						slot: request.slot,
						directory: files.name,
						id: originId,
						requestId: id,
						observedAt: reservedAt,
						proof: evidenceFingerprint(result),
						recovered: !original,
					},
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
	if (input.state === "completed") {
		request.outcomes = input.results.map(
			({
				ac,
				result,
				sourceSha,
				revision,
				version,
				source,
				evidenceSource,
				validUntil,
			}) => ({
				ac,
				result,
				sourceSha,
				revision,
				version,
				source,
				evidenceSource,
				validUntil,
			}),
		);
	}
	Object.assign(request, {
		state: input.state,
		partial: request.partial && !closed(input.state),
		reference: input.reference,
		receipt,
		terminalProof: closed(input.state)
			? {
					state: input.state,
					reference: input.reference,
					receipt,
					copies: input.reconcile === true ? coveredCopies : [],
				}
			: null,
		sent:
			request.sent === true || ["accepted", "completed"].includes(input.state),
	});
	// If the slot write succeeds but the day write is interrupted, the active
	// day copy still guards the request until a matching receipt is replayed.
	saveSlot(files, request.slot, newRows, {
		replaceInventory: false,
		reservations: [request],
		recovered,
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
		requestToken: hold.token,
	};
	putJson(join(directory, `${date}.json`), day);
	return { state: input.state, date, field: hold.field, key: hold.key };
}

function select(root, directory, days, slotRequests, slot, snapshot, gaps) {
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
	const selection = normalizeAcceptanceIndex(data.acceptanceSelection);
	const previous = selection.items ?? {};
	const holds = [
		...new Map(
			[
				...collectHolds(days),
				...slotHolds(days, slotRequests, gaps),
				...gaps.map(slotGapHold),
			].map((hold) => [
				`${hold.date}/${hold.field}/${hold.key}/${hold.environment}/${hold.issue}/${hold.acs}`,
				hold,
			]),
		).values(),
	];
	const newerDay = [...days].some(([other]) => other > day);
	const staleSnapshot = newerDay || observedAt < (selection.observedAt ?? 0);
	const currentDirectory =
		filled(snapshot.evidenceDir) &&
		relative(root, resolve(root, snapshot.evidenceDir));
	const unreadable = gaps.some(
		(gap) => !gap.acs || gap.evidenceDir === currentDirectory,
	);
	if (snapshot.complete !== true || staleSnapshot || unreadable) {
		const previousDay = selection.recoveredOnly
			? [...days]
					.filter(([other]) => other < day)
					.map(([, data]) => normalizeAcceptanceIndex(data.acceptanceSelection))
					.findLast(({ items, incompleteItems }) => items || incompleteItems)
			: undefined;
		const known = new Map(
			[
				...Object.values(previousDay?.items ?? {}),
				...Object.values(previousDay?.incompleteItems ?? {}),
				...Object.values(selection.incompleteItems ?? {}),
				...Object.values(previous),
				...snapshot.items,
			]
				.filter(managed)
				.map((item) => [keyOf(item), identity(item)]),
		);
		if (!staleSnapshot) {
			putJson(join(directory, `${day}.json`), {
				...data,
				acceptanceSelection: {
					...selection,
					observedAt,
					incompleteItems: Object.fromEntries(known),
				},
			});
		}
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
		const original = readOrigin(
			root,
			previous[key],
			item,
			signature,
			observedAt,
			day,
		);
		const matching = holds.filter((hold) => matches(item, hold));
		const scoped = matching.find(
			(hold) => hold.issue || hold.key === original?.selection?.requestId,
		);
		const hold = scoped ?? matching[0];
		const origin = scoped ? undefined : original;
		if (scoped && original) entry.origin = previous[key].origin;
		if (hold && !observations.includes(state) && !origin) {
			const sameWake = hold.slot === slot && hold.evidenceDir === files.name;
			const reservedSignature = sameWake && hold.signatures?.[item.ac];
			const selection = filled(reservedSignature)
				? {
						requestId: hold.key,
						signature: reservedSignature,
						observedAt: hold.observedAt,
						...(signature !== reservedSignature
							? { observedChange: true }
							: {}),
					}
				: null;
			results.push({
				...base,
				// The in-flight row still describes the original request, even
				// when this wake observed a different signature or deployment.
				...(selection ? hold.deployment : {}),
				result: "in-flight",
				verificationDispatched: sameWake && hold.sent,
				selection,
			});
		} else if (origin) {
			entry.origin = previous[key].origin;
			const sameWake =
				!archived(origin) &&
				entry.origin.slot === slot &&
				entry.origin.directory === files.name;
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
	let productionBusy = holds.some((hold) => {
		if (hold.environment) return hold.environment === "production";
		const possible = snapshot.items.filter((item) => matches(item, hold));
		return (
			!hold.issue ||
			!hold.acs ||
			hold.acs.some((ac) => !possible.some((item) => item.ac === ac)) ||
			possible.some((item) => item.environment === "production")
		);
	});
	for (const rows of eligible.values()) {
		const [{ issue, environment }] = rows;
		if (environment === "production" && productionBusy) continue;
		if (environment === "production") productionBusy = true;
		const id = randomUUID();
		const request = {
			id,
			issue,
			environment,
			...deploymentFacts(rows[0]),
			slot,
			observedAt,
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
			row.selection = {
				requestId: id,
				signature: items[keyOf(row)].signature,
				observedAt,
			};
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
	saveSlot(files, slot, results, {
		replaceInventory: true,
		reservations: [
			...[...slotRequests.values()]
				.flat()
				.filter((copy) => copy.partial && copy.evidenceDir === files.name),
			...dispatch,
		],
	});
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
		if (command === "reconcile")
			return reconcileLegacy(directory, days, target, payload);
		const slotState = readSlotRequests(directory);
		const gaps = unresolvedSlotGaps(days, slotState);
		const { receipts: slotRequests } = slotState;
		if (command === "record")
			return recordDispatch(
				root,
				directory,
				days,
				slotRequests,
				target,
				payload,
				gaps,
			);
		return select(root, directory, days, slotRequests, target, payload, gaps);
	});
	console.log(JSON.stringify(result));
} catch (error) {
	console.error(`Daily acceptance: ${error.message}`);
	process.exitCode = 1;
}
