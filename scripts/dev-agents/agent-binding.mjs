// One read-only lookup per execution host. The remote program runs from stdin
// with just a list of session IDs. Neither it nor its caller trusts row order.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { UUID } from "./state.mjs";

export const remote = "10.90.0.129";

export function execute(bin, args, input) {
	return execFileSync(bin, args, {
		cwd: join(import.meta.dirname, "../.."),
		encoding: "utf8",
		input,
		stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
		timeout: 20_000,
		killSignal: "SIGKILL",
		maxBuffer: 32 * 1024 * 1024,
	});
}

export function remoteNode(run, request, source) {
	return JSON.parse(
		run(
			"ssh",
			[
				"-o",
				"BatchMode=yes",
				"-o",
				"ConnectTimeout=10",
				"-o",
				"StrictHostKeyChecking=yes",
				"-o",
				"UpdateHostKeys=no",
				remote,
				'PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH" node --input-type=module -',
				Buffer.from(JSON.stringify(request)).toString("base64url"),
			],
			source,
		),
	);
}

export function identityKey(value) {
	return typeof value === "string" && value
		? createHash("sha256").update(value).digest("hex")
		: null;
}

// Keep self-contained: the exact same query and projection run on both hosts.
// Guard json_extract so one malformed record cannot poison the entire batch.
function query(path, ids) {
	// A JSON number such as 123.0 may be an exact millisecond timestamp.
	// Keep the JSON token until validation. SQLite would return true as 1
	// and a large integer can abort the entire batch on conversion to JS.
	function timestamp(token) {
		if (typeof token !== "string") return null;
		const value = JSON.parse(token);
		if (!Number.isSafeInteger(value) || value <= 0) return null;
		// Reject fractions that would round to an integer in binary64. The
		// significands must match exactly, allowing only trailing zeroes.
		const digits = token
			.split(/[eE]/, 1)[0]
			.replace(".", "")
			.replace(/^0+/, "");
		const exact = String(value);
		return digits.padEnd(exact.length, "0") === exact.padEnd(digits.length, "0")
			? value
			: null;
	}
	const db = new DatabaseSync(path, { readOnly: true, timeout: 250 });
	try {
		const rows = db
			.prepare(`SELECT session_id AS id, adopted_native_id AS thread,
			json_extract(data,'$.provider') AS provider,
			json_extract(data,'$.location.workspaceId') AS workspace,
			json_extract(data,'$.location.executionHostId') AS host,
			CASE WHEN json_type(data,'$.createdAt') IN ('integer', 'real')
				THEN data -> '$.createdAt' END AS createdAt
			FROM (SELECT session_id, adopted_native_id,
				CASE WHEN json_valid(record_json) THEN record_json END AS data
				FROM agent_session_records WHERE session_id IN (SELECT value FROM json_each(?)))`)
			.all(JSON.stringify(ids));
		return rows.map(({ id, thread, provider, host, workspace, createdAt }) => ({
			id,
			thread: typeof thread === "string" && UUID.test(thread) ? thread : null,
			provider: provider === "codex" ? provider : null,
			host: host === "local" ? host : null,
			workspaceKey: identityKey(workspace),
			createdAt: timestamp(createdAt),
		}));
	} finally {
		db.close();
	}
}

const program = `
import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
const UUID = ${UUID};
${identityKey}
${query}
const ids = JSON.parse(Buffer.from(process.argv[2], "base64url"));
const rows = query(process.env.HOME + "/.orca/agent-session-domain.db", ids);
process.stdout.write(JSON.stringify({ ids, rows }));
`;

function batch(host, home, run, ids) {
	if (host === remote) {
		const result = remoteNode(run, ids, program);
		if (
			JSON.stringify(result.ids) !== JSON.stringify(ids) ||
			!Array.isArray(result.rows)
		)
			throw new Error("wrong batch");
		return result.rows;
	}
	if (host !== "local") throw new Error("unknown host");
	const desktop = join(
		home,
		"Library/Application Support/orca/agent-session-domain.db",
	);
	return query(
		existsSync(desktop) ? desktop : join(home, ".orca/agent-session-domain.db"),
		ids,
	);
}

export function bindSessions(host, sessions, run, home = homedir()) {
	const required = new Map(
		sessions
			.filter((s) => s.agent === "codex" && s.inScope && !s.ambiguous)
			.map((s) => [s.orcaSessionId, s]),
	);
	if (!required.size) return;
	const found = new Map();
	try {
		for (const row of batch(host, home, run, [...required.keys()])) {
			if (!required.has(row?.id)) throw new Error("unexpected session");
			found.set(row.id, found.has(row.id) ? null : row);
		}
	} catch {
		for (const session of required.values()) session.bindingError = "orca-db";
		return;
	}
	for (const [id, session] of required) {
		const row = found.get(id);
		if (
			!row ||
			row.provider !== session.agent ||
			row.workspaceKey !== session.workspaceKey ||
			row.host !== session.hostId ||
			!Number.isSafeInteger(row.createdAt) ||
			row.createdAt <= 0 ||
			typeof row.thread !== "string" ||
			!UUID.test(row.thread)
		) {
			session.bindingError = "orca-binding";
			continue;
		}
		session.thread = row.thread;
		session.createdAt = row.createdAt;
	}
}
