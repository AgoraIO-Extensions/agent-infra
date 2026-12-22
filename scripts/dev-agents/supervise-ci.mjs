// Only one literal, read-only command for this repository and this run can
// be a scheduled check. Never exempt pipelines, writes, watch or batch polls.
import { lex } from "./shell.mjs";

const repo = "AgoraIO-Extensions/agent-infra";
const minute = 60_000;

function checkedRun(input) {
	const tokens = lex(input.trim());
	if (tokens.some((t) => t.op) || /\$\(|`/.test(input)) return;
	const args = tokens.map((t) => t.word);
	if (args.shift()?.split("/").at(-1) !== "gh") return;
	const words = [];
	let attempt;
	while (args.length) {
		const arg = args.shift();
		if (!arg.startsWith("-")) {
			words.push(arg);
			continue;
		}
		if (
			[
				"--paginate",
				"--slurp",
				"--exit-status",
				"--verbose",
				"--log",
				"--log-failed",
			].includes(arg)
		)
			continue;
		const [flag, inline] = arg.split(/=(.*)/s);
		const value = inline ?? args.shift();
		if (!value) return;
		if (
			flag === "--attempt" &&
			attempt === undefined &&
			/^[1-9]\d*$/.test(value)
		)
			attempt = Number(value);
		else if (["-R", "--repo"].includes(flag) && value === repo) continue;
		else if (flag === "--hostname" && value === "github.com") continue;
		else if (["-X", "--method"].includes(flag) && value === "GET") continue;
		else if (
			!["--json", "--jq", "-q", "--cache", "-t", "--template"].includes(flag)
		)
			return;
	}
	if (
		words.length === 3 &&
		words[0] === "run" &&
		words[1] === "view" &&
		/^[1-9]\d*$/.test(words[2])
	)
		return { id: Number(words[2]), attempt };
	if (words.length !== 2 || words[0] !== "api" || attempt !== undefined) return;
	const match =
		/^\/?repos\/AgoraIO-Extensions\/agent-infra\/actions\/runs\/([1-9]\d*)(?:\/attempts\/([1-9]\d*))?(?:\/jobs)?(?:\?(?:per_page=\d+|filter=latest))?$/.exec(
			words[1],
		);
	if (match)
		return {
			id: Number(match[1]),
			attempt: match[2] ? Number(match[2]) : undefined,
		};
}

// The first check is due six minutes after the request and subsequent
// checks ten minutes apart. A burst is not an on-schedule observation.
export function ciWait(commands, runs, now, incomplete) {
	if (!runs.length && !incomplete) return { counted: commands, waiting: false };
	const exempt = new Set();
	const checks = new Map();
	for (const command of commands) {
		// Remote sessions cannot use gh. Their redacted command groups
		// still participate in ordinary repetition and inactivity checks.
		if (command.group !== undefined) continue;
		const query = checkedRun(command.input);
		if (!query) continue;
		const run = runs.find((r) => r.id === query.id);
		// A held PR cannot establish that a scheduled read is a loop.
		// Keep counting other commands and bursts even in that case.
		if (!run && !incomplete) continue;
		if (run && query.attempt !== undefined && query.attempt !== run.attempt)
			continue;
		const at =
			typeof command.timestamp === "number"
				? command.timestamp
				: Date.parse(command.timestamp);
		if (!Number.isSafeInteger(at) || (run && at < run.requestedAt) || at > now)
			continue;
		const previous = checks.get(query.id);
		if (previous && at - previous.at < 10 * minute)
			exempt.delete(previous.command);
		else if (!run || at >= run.requestedAt + 6 * minute) exempt.add(command);
		checks.set(query.id, { at, command });
	}
	const counted = commands.filter((c) => !exempt.has(c));
	const waiting = runs.some((run) =>
		counted.every((c) => {
			const at =
				typeof c.timestamp === "number" ? c.timestamp : Date.parse(c.timestamp);
			return at < run.requestedAt;
		}),
	);
	return { counted, waiting };
}
