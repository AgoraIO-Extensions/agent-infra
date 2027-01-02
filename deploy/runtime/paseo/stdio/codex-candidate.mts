import type {
	ChildProcessWithoutNullStreams,
	SpawnOptions,
} from "node:child_process";
import { randomUUID } from "node:crypto";
import { createCodexCompactionObserver } from "./codex-compaction.mjs";

const executable = "/opt/codex/bin/codex";
const unavailable = () => new Error("RUNTIME_PASEO_CODEX_COMPACTION_UNPROVEN");
const maximumEvidenceFrame = 4 * 1024 * 1024;

type Observer = ReturnType<typeof createCodexCompactionObserver>;
type Settings = { command: { mode: string; argv: readonly string[] } };
type AppServerSpawn = {
	command: string;
	args: string[];
	options: SpawnOptions;
};

function observeAppServer(
	child: ChildProcessWithoutNullStreams,
	witness: ReturnType<Observer["openProcess"]>,
) {
	const nativeWrite = child.stdin.write.bind(child.stdin);
	// The pinned client writes one complete JSONL request per write. Reject a
	// compaction before the original write unless this process owns its permit.
	child.stdin.write = (
		bytes: string | Buffer,
		encoding?: BufferEncoding | ((error?: Error | null) => void),
		done?: (error?: Error | null) => void,
	) => {
		if (Buffer.byteLength(bytes) <= maximumEvidenceFrame) {
			try {
				witness.sent(JSON.parse(String(bytes)));
			} catch (error) {
				witness.close();
				throw error;
			}
		} else witness.oversizedWrite();
		return typeof encoding === "string"
			? nativeWrite(bytes, encoding, done)
			: nativeWrite(bytes, encoding);
	};
	let pending: Buffer[] = [];
	let pendingBytes = 0;
	const read = (bytes: Buffer | string) => {
		let remaining = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
		while (remaining.length) {
			const newline = remaining.indexOf(10);
			const size = newline < 0 ? remaining.length : newline;
			pendingBytes += size;
			if (pendingBytes > maximumEvidenceFrame) {
				witness.close();
				child.stdout.off("data", read);
				pending = [];
				return;
			}
			if (size) pending.push(remaining.subarray(0, size));
			if (newline === -1) return;
			try {
				witness.received(
					JSON.parse(Buffer.concat(pending, pendingBytes).toString("utf8")),
				);
			} catch {
				witness.close();
			}
			pending = [];
			pendingBytes = 0;
			remaining = remaining.subarray(newline + 1);
		}
	};
	child.stdout.on("data", read);
	child.once("exit", () => {
		child.stdout.off("data", read);
		witness.close();
	});
	return child;
}

export async function installCodexCandidate(
	config: {
		agentProviderSettings: { codex: Settings };
		agentClients: Record<string, unknown>;
	},
	logger: unknown,
	publish: Parameters<typeof createCodexCompactionObserver>[0],
	cwd?: string,
	pilotSkill?: "workspace-summary" | "none",
) {
	const server = new URL("./", import.meta.resolve("@getpaseo/server"));
	const [{ CodexAppServerAgentClient }, workerProcess] = await Promise.all([
		import(new URL("agent/providers/codex-app-server-agent.js", server).href),
		import(import.meta.resolve("@getpaseo/server/process")),
	]);
	const spawnProcess: (
		command: string,
		args: string[],
		options: SpawnOptions,
	) => ChildProcessWithoutNullStreams = workerProcess.spawnProcess;
	const settings = config.agentProviderSettings.codex;
	if (
		settings.command.mode !== "replace" ||
		settings.command.argv.length !== 1 ||
		settings.command.argv[0] !== executable
	)
		throw unavailable();
	const observer = createCodexCompactionObserver(publish, cwd, pilotSkill);
	config.agentClients.codex = new CodexAppServerAgentClient(logger, settings, {
		appServerProcess: {
			async resolvePrefix({ runtimeSettings }: { runtimeSettings: unknown }) {
				if (runtimeSettings !== settings) throw unavailable();
				return { command: executable, args: [] };
			},
			spawn({ command, args, options }: AppServerSpawn) {
				if (
					command !== executable ||
					args[0] !== "app-server" ||
					!(
						args.length === 1 ||
						(args.length === 3 && args[1] === "--enable" && args[2] === "goals")
					) ||
					!Array.isArray(options.stdio) ||
					options.stdio.join(",") !== "pipe,pipe,pipe"
				)
					throw unavailable();
				// Keep the trusted native child in the companion's daemon process group.
				const child = spawnProcess(command, args, {
					...options,
					detached: false,
				});
				return observeAppServer(child, observer.openProcess(randomUUID()));
			},
		},
	});
	return observer;
}
