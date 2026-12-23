import { existsSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function checkBinding(row, session) {
	if (
		!row ||
		row.provider !== session.agent ||
		row.workspace !== session.worktreeId ||
		row.host !== "local" ||
		!Number.isSafeInteger(row.createdAt) ||
		row.createdAt <= 0 ||
		(session.agent === "codex" && !UUID.test(row.thread))
	)
		throw new Error("binding-unreadable");
	return row;
}

export function readBinding(home, session) {
	const desktop = join(
		home,
		"Library",
		"Application Support",
		"orca",
		"agent-session-domain.db",
	);
	const path = existsSync(desktop)
		? desktop
		: join(home, ".orca", "agent-session-domain.db");
	const db = new DatabaseSync(path, { readOnly: true, timeout: 250 });
	try {
		const rows = db
			.prepare(`SELECT adopted_native_id AS thread,
			json_extract(record_json,'$.provider') AS provider,
			json_extract(record_json,'$.location.workspaceId') AS workspace,
			json_extract(record_json,'$.location.executionHostId') AS host,
			json_extract(record_json,'$.createdAt') AS createdAt
			FROM agent_session_records WHERE session_id=?`)
			.all(session.orcaSessionId);
		if (rows.length !== 1) throw new Error("binding-unreadable");
		return checkBinding(rows[0], session);
	} finally {
		db.close();
	}
}

export function readRemoteBinding(run, session, host) {
	const request = Buffer.from(
		JSON.stringify({
			sessionId: session.orcaSessionId,
			agent: session.agent,
			worktreeId: session.worktreeId,
		}),
	).toString("base64url");
	const source = `
import { DatabaseSync } from "node:sqlite";
const req = JSON.parse(Buffer.from(process.argv[1], "base64url"));
const db = new DatabaseSync(process.env.HOME + "/.orca/agent-session-domain.db", { readOnly: true });
try {
  const rows = db.prepare("SELECT adopted_native_id AS thread, json_extract(record_json,'$.provider') AS provider, json_extract(record_json,'$.location.workspaceId') AS workspace, json_extract(record_json,'$.location.executionHostId') AS host, json_extract(record_json,'$.createdAt') AS createdAt FROM agent_session_records WHERE session_id=?").all(req.sessionId);
  process.stdout.write(JSON.stringify({ rows }));
} finally { db.close(); }
`;
	const output = run(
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
			host,
			"node",
			"--input-type=module",
			"-",
			request,
		],
		source,
	);
	const result = JSON.parse(output);
	if (!Array.isArray(result.rows) || result.rows.length !== 1)
		throw new Error("binding-unreadable");
	return checkBinding(result.rows[0], session);
}
