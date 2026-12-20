import type { ChildProcess, SpawnOptions } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readdir, readFile, readlink } from "node:fs/promises";
import { findPackageJSON } from "node:module";
import { isAbsolute } from "node:path";
import { pathToFileURL } from "node:url";
import { openCodeNativeSkills } from "./opencode-native-skill.mjs";

type ServerOptions = SpawnOptions & { baseEnv?: NodeJS.ProcessEnv };
type Listener = { child: ChildProcess; port: number; authorization: string };
type Settings = { env: NodeJS.ProcessEnv & { HOME: string } };

const executable = "/opt/opencode/bin/opencode";
const unavailable = () => new Error("RUNTIME_OPENCODE_CANDIDATE_UNAVAILABLE");
const live = (child: ChildProcess) =>
	child.pid && child.exitCode === null && child.signalCode === null;

async function assertListener(child: ChildProcess, port: number) {
	if (!live(child)) throw unavailable();
	const proc = `/proc/${child.pid}`;
	const [binary, sockets] = await Promise.all([
		readlink(proc + "/exe"),
		readFile(proc + "/net/tcp", "utf8"),
	]);
	const address =
		"0100007F:" + port.toString(16).toUpperCase().padStart(4, "0");
	const listeners = sockets
		.split("\n")
		.slice(1)
		.map((line) => line.trim().split(/\s+/))
		.filter((row) => row[1] === address && row[3] === "0A");
	if (binary !== executable || listeners.length !== 1) throw unavailable();
	// Validate the listener belongs to this exact process before sending its credential.
	const expected = `socket:[${listeners[0]?.[9]}]`;
	const descriptors = await readdir(proc + "/fd");
	for (const fd of descriptors) {
		const descriptor = await readlink(`${proc}/fd/${fd}`).catch(
			() => undefined,
		);
		if (descriptor === expected && live(child)) return;
	}
	throw unavailable();
}

export async function openCodeCandidate(
	config: {
		agentProviderSettings: { opencode: Settings };
		agentClients: Record<string, unknown>;
	},
	workspace: string,
	logger: unknown,
	fixedSkill?: Parameters<typeof openCodeNativeSkills>[0],
	publish?: Parameters<typeof openCodeNativeSkills>[1],
) {
	if (process.platform !== "linux" || !isAbsolute(workspace))
		throw unavailable();
	const server = new URL("./", import.meta.resolve("@getpaseo/server"));
	const providers = new URL("agent/providers/", server);
	const manifestPath = findPackageJSON("@opencode-ai/sdk", server);
	if (!manifestPath) throw unavailable();
	const sdkManifest = pathToFileURL(manifestPath);
	const manifest = JSON.parse(await readFile(sdkManifest, "utf8"));
	if (manifest.version !== "1.14.46") throw unavailable();
	const sdk = new URL("./dist/v2/client.js", sdkManifest);
	// Use the implementation from the immutable 0.17.4 distribution and its own
	// owned-server manager. The daemon's agentClients hook keeps the registry definition.
	const [
		{ OpenCodeRuntimeClient },
		{ OpenCodeAgentClient },
		{ OpenCodeServerManager },
		{ OpenCodeEventConsumer },
		{ createOpencodeClient },
		workerProcess,
	] = await Promise.all([
		import(new URL("opencode/runtime-client.js", providers).href),
		import(new URL("opencode-agent.js", providers).href),
		import(new URL("opencode/server-manager.js", providers).href),
		import(new URL("opencode/event-consumer.js", providers).href),
		import(sdk.href),
		import(import.meta.resolve("@getpaseo/server/process")),
	]);
	const execCommand: (
		command: string,
		args: string[],
		options: {
			env: NodeJS.ProcessEnv;
			cwd: string;
			timeout: number;
		},
	) => Promise<{ stdout: string }> = workerProcess.execCommand;
	const spawnProcess: (
		command: string,
		args: string[],
		options: ServerOptions,
	) => ChildProcess = workerProcess.spawnProcess;
	const settings = config.agentProviderSettings.opencode;
	const version = await execCommand(executable, ["--pure", "--version"], {
		env: settings.env,
		cwd: settings.env.HOME,
		timeout: 5000,
	});
	if (version.stdout.trim() !== "1.19.6") throw unavailable();

	const listeners = new Map<string, Listener>();
	const skill =
		fixedSkill && publish
			? openCodeNativeSkills(fixedSkill, publish)
			: undefined;
	const ownedFetch =
		(baseUrl: string, listener = listeners.get(baseUrl)) =>
		async (request: Request, beforeFetch?: () => void) => {
			const origin = new URL(request.url).origin;
			if (!listener || origin !== baseUrl) throw unavailable();
			await assertListener(listener.child, listener.port);
			if (listeners.get(origin) !== listener || !live(listener.child))
				throw unavailable();
			const headers = new Headers(request.headers);
			headers.set("Authorization", listener.authorization);
			beforeFetch?.();
			return fetch(new Request(request, { headers, redirect: "error" }));
		};
	const createClient = ({
		baseUrl,
		directory,
	}: {
		baseUrl: string;
		directory?: string;
	}) => {
		if (directory && directory !== workspace && directory !== settings.env.HOME)
			throw unavailable();
		return createOpencodeClient({
			baseUrl,
			directory,
			fetch: (request: Request) =>
				skill
					? skill.request(request, directory, ownedFetch(baseUrl))
					: ownedFetch(baseUrl)(request),
		});
	};
	const manager = new OpenCodeServerManager({
		logger,
		runtimeSettings: settings,
		resolveHomeDir: () => settings.env.HOME,
		spawnServerProcess(
			command: string,
			args: string[],
			options: ServerOptions,
		) {
			const port = Number(args[3]);
			if (
				command !== executable ||
				args.length !== 4 ||
				args[0] !== "--pure" ||
				args[1] !== "serve" ||
				args[2] !== "--port" ||
				!Number.isInteger(port) ||
				port < 1024 ||
				port > 65535 ||
				String(port) !== args[3]
			)
				throw unavailable();
			const origin = "http://127.0.0.1:" + port;
			if (listeners.has(origin)) throw unavailable();
			const password = randomBytes(32).toString("base64url");
			const child = spawnProcess(
				command,
				[...args, "--hostname", "127.0.0.1", "--no-mdns"],
				{
					...options,
					// The companion retires the entire daemon process group after abrupt exits.
					detached: false,
					baseEnv: {
						...options.baseEnv,
						OPENCODE_SERVER_USERNAME: "opencode",
						OPENCODE_SERVER_PASSWORD: password,
					},
				},
			);
			const listener = {
				child,
				port,
				authorization:
					"Basic " + Buffer.from("opencode:" + password).toString("base64"),
			};
			listeners.set(origin, listener);
			child.once("close", () => listeners.delete(origin));
			return child;
		},
		createEventSource: (options: object) =>
			new OpenCodeEventConsumer({
				...options,
				createClient: (baseUrl: string) => createClient({ baseUrl }),
			}),
	});
	const provider = new OpenCodeRuntimeClient(logger, settings, {
		serverManager: manager,
		createClient,
		resolveHomeDir: () => settings.env.HOME,
	});
	if ((await provider.selectService()).kind !== "owned") throw unavailable();
	const client = await provider.client();
	if (
		!(client instanceof OpenCodeAgentClient) ||
		client.provider !== "opencode" ||
		client.serverManager !== manager
	)
		throw unavailable();
	config.agentClients.opencode = provider;
	return { retire: () => manager.shutdown(), skill };
}
