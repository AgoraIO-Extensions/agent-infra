import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

const UUID_PATTERN =
	"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const UUID = new RegExp(`^${UUID_PATTERN}$`, "i");
const PROVIDER_ID = new RegExp(
	`^(${UUID_PATTERN}) is the agent's own conversation id, not its Orca session ID\\. Address it as orca_session_id:(${UUID_PATTERN})\\.$`,
	"i",
);
const MAC_CLI = "/Applications/Orca.app/Contents/Resources/bin/orca";
const nonempty = (value) => typeof value === "string" && value.length > 0;

// Orca's provider-id alias includes old conversations. Check the current
// provider handle in its local domain store, without reading its journal.
function currentBinding(database, thread, sessionId) {
	const sqlite = process.getBuiltinModule?.("node:sqlite");
	if (!sqlite || !existsSync(database)) return false;
	let db;
	try {
		db = new sqlite.DatabaseSync(database, { readOnly: true, timeout: 250 });
		const rows = db
			.prepare(`SELECT session_id,
				json_extract(record_json, '$.provider') AS provider,
				json_type(record_json, '$.location.workspaceId') AS workspace,
				json_extract(record_json, '$.location.connectionId') AS connection,
				json_extract(record_json, '$.location.wslDistro') AS wsl,
				json_extract(record_json, '$.conversationCommand') AS command
				FROM agent_session_records WHERE adopted_native_id = ?`)
			.all(thread);
		const [row] = rows;
		return (
			rows.length === 1 &&
			row.session_id === sessionId &&
			row.provider === "codex" &&
			row.workspace === "text" &&
			row.connection === null &&
			row.wsl === null &&
			row.command === null
		);
	} catch {
		// No store, busy runtime or a schema we do not know.
		return false;
	} finally {
		db?.close();
	}
}

export function orcaWake({
	bin = process.platform === "darwin" ? MAC_CLI : null,
	database = join(
		homedir(),
		"Library",
		"Application Support",
		"orca",
		"agent-session-domain.db",
	),
	timeout = 5_000,
	spawn = spawnSync,
} = {}) {
	// Use the bundled CLI's local defaults, including when patrol runs outside
	// Orca. In particular, the launcher can delegate via ORCA_CLI_COMMAND.
	const env = {
		HOME: homedir(),
		TMPDIR: tmpdir(),
		PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
	};
	const run = (method, address, ...args) => {
		const result = spawn(
			bin,
			["agent", method, address, ...args, "--environment", "local", "--json"],
			{
				encoding: "utf8",
				env,
				timeout,
				killSignal: "SIGKILL",
				maxBuffer: 512 * 1024,
			},
		);
		if (result.error || result.signal) return {};
		try {
			return { output: JSON.parse(result.stdout), status: result.status };
		} catch {
			return {};
		}
	};
	return {
		stillBound(thread, { chatId }) {
			return currentBinding(database, thread, chatId);
		},
		locate(thread) {
			if (!bin || !existsSync(bin) || !existsSync(database)) return null;
			const lookup = run("show", thread);
			const error = lookup.output?.error;
			const runtime = lookup.output?._meta?.runtimeId;
			if (
				lookup.status !== 1 ||
				lookup.output?.ok !== false ||
				error?.code !== "agent_provider_id" ||
				error.data?.effectsApplied !== false ||
				!UUID.test(runtime)
			)
				return null;
			const address = PROVIDER_ID.exec(error.message);
			if (address?.[1] !== thread) return null;
			const chatId = address[2];
			const shown = run("show", `orca_session_id:${chatId}`);
			const chat = shown.output?.result;
			if (
				shown.status !== 0 ||
				shown.output?.ok !== true ||
				shown.output._meta?.runtimeId !== runtime ||
				chat?.kind !== "chat" ||
				chat.orcaSessionId !== chatId ||
				!Array.isArray(chat.places) ||
				chat.places.length !== 1
			)
				return null;
			const [place] = chat.places;
			if (
				place?.orcaSessionId !== chatId ||
				place.kind !== "chat" ||
				place.hostId !== "local" ||
				place.agent !== "codex" ||
				typeof place.paneKey !== "string" ||
				!place.paneKey.startsWith(`structured-agent-session-${chatId}:`) ||
				!currentBinding(database, thread, chatId)
			)
				return null;
			return ["idle", "done", "working"].includes(place.state)
				? { chatId, runtime, thread, working: place.state === "working" }
				: null;
		},
		send({ chatId, runtime, thread }, message) {
			// The caller has reserved the Orca attempt. Until the CLI starts,
			// a failed binding check can still hand that reservation to Codex.
			if (!currentBinding(database, thread, chatId))
				return { state: "not-started" };
			const { status, output } = run(
				"send",
				`orca_session_id:${chatId}`,
				message,
			);
			const receipt = output?.result?.receipt;
			const sameRuntime = output?._meta?.runtimeId === runtime;
			if (
				status === 0 &&
				sameRuntime &&
				output.ok === true &&
				output.result?.status === "accepted" &&
				receipt?.v === 1 &&
				receipt.kind === "chat" &&
				receipt.orcaSessionId === chatId &&
				receipt.chat?.sessionId === chatId &&
				nonempty(receipt.chat.operationId) &&
				nonempty(receipt.chat.fingerprint) &&
				nonempty(receipt.chat.epoch) &&
				Number.isSafeInteger(receipt.chat.fence) &&
				UUID.test(receipt.requestId) &&
				["admitted_queued", "admitted_submitted"].includes(receipt.delivery)
			)
				return { state: "accepted", requestId: receipt.requestId };
			const error = output?.error;
			if (
				status === 1 &&
				sameRuntime &&
				output.ok === false &&
				error?.data?.effectsApplied === false
			)
				return { state: "refused" };
			const requestId =
				error?.data?.orchestrationRequestId ?? error?.data?.requestId;
			const localFailure =
				output?._meta?.runtimeId === null &&
				[
					"operation_unknown",
					"runtime_timeout",
					"runtime_unavailable",
				].includes(error?.code);
			return {
				state: "unconfirmed",
				...((sameRuntime || localFailure) && UUID.test(requestId)
					? { requestId }
					: {}),
			};
		},
	};
}
