import { createHash, randomUUID } from "node:crypto";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmdirSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
	managedCache,
	syncSource,
	workspaceCommand,
	workspaceToolchain,
} from "./workspace-source.mjs";

const [action, ...args] = process.argv.slice(2);
const configDir = join(homedir(), ".config/agent-infra");
const ownerLabel = "org.agora.agent-infra.orca.workspace";
const roleLabel = "org.agora.agent-infra.orca.role";
const toolchainLabel = "org.agora.agent-infra.orca.toolchain";
const database = "agent_infra";
const databaseUrl = `postgresql://${database}@postgres:5432/${database}`;
const ports = { api: 3000, web: 3001 };
const terminal = { stdio: "inherit" };
const gatewayOption = "com.docker.network.bridge.gateway_mode_ipv4";
const workspaceGatewayModes = { db: "isolated", services: "nat" };

function configuredDocker(temp) {
	const config = JSON.parse(
		readFileSync(join(configDir, "orca-docker.json"), "utf8"),
	);
	const context = config?.context;
	if (
		typeof context !== "string" ||
		!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(context) ||
		context === "default"
	) {
		throw new Error(
			"orca-docker.json must select a named, dedicated Docker context",
		);
	}
	const env = { HOME: homedir(), PATH: process.env.PATH };
	const inspect = (name) =>
		workspaceCommand(
			"docker",
			["context", "inspect", name, "--format", "{{.Endpoints.docker.Host}}"],
			{ env },
		);
	const endpoint = inspect(context);
	const socket = endpoint.startsWith("unix://") ? endpoint.slice(7) : "";
	if (
		!isAbsolute(socket) ||
		!lstatSync(socket, { throwIfNoEntry: false })?.isSocket()
	) {
		throw new Error(
			"The selected Docker context must use an available local Unix socket",
		);
	}
	const defaultEndpoint = inspect("default");
	const defaultSocket = defaultEndpoint.startsWith("unix://")
		? defaultEndpoint.slice(7)
		: "";
	if (
		defaultSocket &&
		existsSync(defaultSocket) &&
		realpathSync(socket) === realpathSync(defaultSocket)
	) {
		throw new Error("The selected Docker context points to the default daemon");
	}

	// Resolve the explicit context once. A clean client configuration prevents
	// Docker from injecting host proxy settings into containers and builds.
	const clientConfig = join(temp, "docker");
	mkdirSync(clientConfig);
	const docker = (argv, options) =>
		workspaceCommand(
			"docker",
			["--config", clientConfig, "--host", endpoint, ...argv],
			{ env, ...options },
		);
	const {
		ID: daemon,
		ServerVersion: version,
		OSType: os,
	} = JSON.parse(docker(["info", "--format", "{{json .}}"]));
	if (
		os !== "linux" ||
		Number(version?.split(".")[0]) < 28 ||
		!/^[0-9]+\./.test(version ?? "") ||
		!daemon
	) {
		throw new Error(
			"The selected context requires Docker Engine 28 or later on Linux",
		);
	}
	return { docker, daemon, env };
}

function ownedResources(docker, owner) {
	const names = Object.fromEntries(
		["dev", "postgres", "db", "services", "data"].map((role) => [
			role,
			`agent-infra-orca-${owner}-${role}`,
		]),
	);
	const labels = (role) => [
		"--label",
		`${ownerLabel}=${owner}`,
		"--label",
		`${roleLabel}=${role}`,
	];
	function inspect(kind, role) {
		const name = names[role];
		const format = kind === "volume" ? "{{.Name}}" : "{{.ID}}";
		const all = kind === "container" ? ["--all"] : [];
		const ids = docker([
			kind,
			"ls",
			...all,
			"--filter",
			`name=^${kind === "container" ? "/" : ""}${name}$`,
			"--format",
			format,
		]);
		if (!ids) return null;
		const [resource] = JSON.parse(docker([kind, "inspect", ids]));
		const resourceLabels =
			kind === "container" ? resource.Config.Labels : resource.Labels;
		if (
			resource.Name.replace(/^\//, "") !== name ||
			resourceLabels?.[ownerLabel] !== owner ||
			resourceLabels?.[roleLabel] !== role
		) {
			throw new Error(`Unexpected ownership for ${kind} ${name}`);
		}
		return resource;
	}

	function read() {
		const dev = inspect("container", "dev");
		const postgres = inspect("container", "postgres");
		const db = inspect("network", "db");
		const services = inspect("network", "services");
		const data = inspect("volume", "data");
		const devNetworks = Object.keys(dev?.NetworkSettings.Networks ?? {}).sort();
		const dbNetworks = Object.keys(postgres?.NetworkSettings.Networks ?? {});
		const dbBindings = Object.keys(postgres?.HostConfig.PortBindings ?? {});
		const mounts = postgres?.Mounts ?? [];
		if (
			(dev &&
				(!db ||
					!services ||
					dev.Mounts.length !== 0 ||
					devNetworks.join(",") !== [names.db, names.services].join(","))) ||
			(postgres &&
				(!db ||
					!data ||
					dbNetworks.join(",") !== names.db ||
					dbBindings.length !== 0 ||
					mounts.length !== 1 ||
					mounts[0].Type !== "volume" ||
					mounts[0].Name !== names.data ||
					mounts[0].Destination !== "/var/lib/postgresql/data"))
		) {
			throw new Error(
				"Unexpected container network, mount or port configuration",
			);
		}
		for (const [role, network, permitted] of [
			["db", db, [dev?.Id, postgres?.Id]],
			["services", services, [dev?.Id]],
		]) {
			if (
				network &&
				(network.Driver !== "bridge" ||
					network.Internal !== (role === "db") ||
					network.Options?.[gatewayOption] !== workspaceGatewayModes[role] ||
					Object.keys(network.Containers ?? {}).some(
						(id) => !permitted.includes(id),
					))
			) {
				throw new Error(
					"Unexpected network configuration or attached container",
				);
			}
		}
		const devBindings = dev?.HostConfig.PortBindings ?? {};
		if (
			dev &&
			(Object.keys(devBindings).length !== Object.keys(ports).length ||
				Object.values(ports).some((port) => {
					const binding = devBindings[`${port}/tcp`];
					return (
						binding?.length !== 1 ||
						binding[0].HostIp !== "127.0.0.1" ||
						!["", "0"].includes(binding[0].HostPort)
					);
				}))
		) {
			throw new Error("Unexpected development port configuration");
		}
		if (
			data &&
			(data.Driver !== "local" || Object.keys(data.Options ?? {}).length !== 0)
		) {
			throw new Error("Unexpected database volume configuration");
		}
		return { dev, postgres, db, services, data };
	}
	return { names, labels, read };
}

function describe(docker, dev, postgres) {
	const addresses = {};
	if (dev?.State.Running) {
		for (const [name, port] of Object.entries(ports)) {
			const address = docker(["port", dev.Id, `${port}/tcp`]);
			if (!/^127\.0\.0\.1:[1-9][0-9]{0,4}$/.test(address)) {
				throw new Error("Unexpected published address");
			}
			addresses[name] = `http://${address}`;
		}
	}
	console.log(
		JSON.stringify(
			{
				dev: dev?.State.Status ?? "absent",
				postgres: postgres?.State.Status ?? "absent",
				addresses,
			},
			null,
			2,
		),
	);
}

async function start(docker, resources, owner, root, temp, env) {
	let { dev, postgres, db, services, data } = resources.read();
	const { names, labels } = resources;
	const { node, pnpm } = workspaceToolchain(root);
	const dockerfile = readFileSync(
		new URL("./workspace.Dockerfile", import.meta.url),
		"utf8",
	);
	const toolchain = createHash("sha256")
		.update(JSON.stringify([node, pnpm, dockerfile]))
		.digest("hex");

	if (!dev || dev.Config.Labels[toolchainLabel] !== toolchain) {
		const imageFile = join(temp, "image");
		docker(
			[
				"build",
				"--iidfile",
				imageFile,
				"--build-arg",
				`NODE_VERSION=${node}`,
				"--build-arg",
				`PNPM_VERSION=${pnpm}`,
				"-",
			],
			{ input: dockerfile, stdio: ["pipe", "inherit", "inherit"] },
		);
		const image = readFileSync(imageFile, "utf8").trim();
		if (!/^sha256:[a-f0-9]{64}$/.test(image))
			throw new Error("Docker build returned an invalid image ID");
		if (dev) docker(["container", "rm", "--force", dev.Id]);
		if (!db)
			docker([
				"network",
				"create",
				"--driver",
				"bridge",
				"--internal",
				"--opt",
				`${gatewayOption}=${workspaceGatewayModes.db}`,
				...labels("db"),
				names.db,
			]);
		if (!services)
			docker([
				"network",
				"create",
				"--driver",
				"bridge",
				"--opt",
				`${gatewayOption}=${workspaceGatewayModes.services}`,
				...labels("services"),
				names.services,
			]);
		docker([
			"create",
			"--name",
			names.dev,
			...labels("dev"),
			"--label",
			`${toolchainLabel}=${toolchain}`,
			"--init",
			"--network",
			names.services,
			"--network",
			names.db,
			...Object.values(ports).flatMap((port) => [
				"--publish",
				`127.0.0.1::${port}`,
			]),
			"--env",
			`PLATFORM_DATABASE_URL=${databaseUrl}`,
			image,
		]);
	}
	if (!data) docker(["volume", "create", ...labels("data"), names.data]);
	if (!postgres) {
		docker([
			"create",
			"--name",
			names.postgres,
			...labels("postgres"),
			"--init",
			"--network",
			names.db,
			"--network-alias",
			"postgres",
			"--mount",
			`type=volume,source=${names.data},target=/var/lib/postgresql/data`,
			"--env",
			`POSTGRES_DB=${database}`,
			"--env",
			`POSTGRES_USER=${database}`,
			"--env",
			"POSTGRES_HOST_AUTH_METHOD=trust",
			"postgres:16-alpine",
		]);
	}

	({ dev, postgres } = resources.read());
	if (!postgres.State.Running) docker(["start", postgres.Id]);
	if (!dev.State.Running) docker(["start", dev.Id]);
	for (let attempt = 0; attempt < 60; attempt += 1) {
		try {
			// Check TCP from the workspace, after the image's temporary init
			// server has stopped and the final PostgreSQL server is listening.
			docker([
				"exec",
				dev.Id,
				"pg_isready",
				"-h",
				"postgres",
				"-U",
				database,
				"-d",
				database,
				"-t",
				"1",
			]);
			break;
		} catch {
			if (attempt === 59)
				throw new Error(`PostgreSQL is unavailable for workspace ${owner}`);
			await delay(1000);
		}
	}
	syncSource(root, temp, dev.Id, docker, env);
	docker(["exec", dev.Id, "pnpm", "install", "--frozen-lockfile"], terminal);
	({ dev, postgres } = resources.read());
	describe(docker, dev, postgres);
}

async function main() {
	const usage =
		"Usage: node scripts/orca-vm/workspace.mjs setup|up|status|down|clean --volumes|sync|exec -- <command>";
	if (action === "--help") return console.log(usage);
	if (
		action === "clean"
			? args.join(" ") !== "--volumes"
			: action === "exec"
				? args[0] !== "--" || args.length < 2
				: !["setup", "up", "status", "down", "sync"].includes(action) ||
					args.length > 0
	) {
		throw new Error(usage);
	}
	const root = realpathSync(
		workspaceCommand("git", ["rev-parse", "--show-toplevel"]),
	);
	const gitDir = workspaceCommand("git", ["rev-parse", "--absolute-git-dir"], {
		cwd: root,
	});
	const cache = managedCache(configDir);
	const temp = mkdtempSync(join(cache, "orca-workspace-"));
	const lock = join(gitDir, "orca-workspace.lock");
	let acquired = false;
	try {
		try {
			mkdirSync(lock, { mode: 0o700 });
		} catch (error) {
			if (error.code === "EEXIST")
				throw new Error("A workspace operation holds orca-workspace.lock");
			throw error;
		}
		acquired = true;
		const { docker, daemon, env } = configuredDocker(temp);
		const identityFile = join(gitDir, "orca-workspace.json");
		const starting = action === "up" || action === "setup";
		if (!existsSync(identityFile)) {
			if (!starting) {
				if (action === "sync" || action === "exec")
					throw new Error("Start the workspace with up first");
				return describe(docker, null, null);
			}
			writeFileSync(
				identityFile,
				JSON.stringify({ owner: randomUUID(), daemon, root }),
				{ flag: "wx", mode: 0o600 },
			);
		}
		const {
			owner,
			daemon: recordedDaemon,
			root: recordedRoot,
		} = JSON.parse(readFileSync(identityFile, "utf8"));
		if (
			!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(owner) ||
			daemon !== recordedDaemon ||
			root !== recordedRoot
		) {
			throw new Error(
				"Workspace identity does not match this checkout and daemon",
			);
		}

		const resources = ownedResources(docker, owner);
		if (starting) return await start(docker, resources, owner, root, temp, env);
		const { dev, postgres, db, services, data } = resources.read();
		if (action === "status") return describe(docker, dev, postgres);
		if (action === "down") {
			for (const container of [dev, postgres]) {
				if (container?.State.Running) docker(["stop", container.Id]);
			}
		} else if (action === "clean") {
			for (const container of [dev, postgres]) {
				if (container) docker(["container", "rm", "--force", container.Id]);
			}
			for (const network of [services, db]) {
				if (network) docker(["network", "rm", network.Id]);
			}
			if (data) docker(["volume", "rm", data.Name]);
		} else {
			if (!dev?.State.Running)
				throw new Error("Start the workspace with up first");
			if (action === "sync") {
				syncSource(root, temp, dev.Id, docker, env);
			} else {
				// Long-running development commands must not block status, sync
				// or stop. The immutable container ID was checked under the lock.
				rmdirSync(lock);
				acquired = false;
				docker(
					[
						"exec",
						"-i",
						...(process.stdin.isTTY && process.stdout.isTTY ? ["-t"] : []),
						dev.Id,
						...args.slice(1),
					],
					terminal,
				);
			}
		}
	} finally {
		if (acquired) rmdirSync(lock);
		rmSync(temp, { recursive: true, force: true });
	}
}

try {
	await main();
} catch (error) {
	console.error(`Orca workspace: ${error.message}`);
	process.exitCode = 1;
}
