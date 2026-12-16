import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const host = homedir();
const path = join(host, "engine.json");
const args = process.argv.slice(2);
for (const name of [
	"DOCKER_HOST",
	"DOCKER_CONTEXT",
	"DOCKER_CONFIG",
	"SSH_AUTH_SOCK",
	"GH_TOKEN",
]) {
	assert.equal(process.env[name], undefined);
}

if (args[0] === "context") {
	const endpoint = {
		dedicated: `unix://${join(host, "engine.sock")}`,
		default: "unix:///path/to/default.sock",
	}[args[2]];
	if (!endpoint) {
		console.error("context unavailable");
		process.exit(1);
	}
	console.log(endpoint);
	process.exit(0);
}

assert.equal(args[0], "--config");
assert.deepEqual(readdirSync(args[1]), []);
assert.deepEqual(args.slice(2, 4), [
	"--host",
	`unix://${join(host, "engine.sock")}`,
]);
const command = args.slice(4);
const [group, operation, ...operands] = command;
const state = existsSync(path)
	? JSON.parse(readFileSync(path, "utf8"))
	: {
			container: {},
			network: {},
			volume: {},
			daemon: "dedicated",
			commands: [],
			uploads: [],
			nextPort: 40000,
		};
state.commands.push(command);
function save() {
	writeFileSync(path, JSON.stringify(state));
}
const option = (name) => command[command.indexOf(name) + 1];
const values = (name) =>
	command.flatMap((value, index) =>
		value === name ? [command[index + 1]] : [],
	);
const labels = () =>
	Object.fromEntries(values("--label").map((label) => label.split("=")));
const find = (kind, identifier) =>
	Object.values(state[kind]).find(
		(resource) => resource.Id === identifier || resource.Name === identifier,
	);

if (group === "info") {
	console.log(
		JSON.stringify({
			ID: state.daemon,
			ServerVersion: "29.1.0",
			OSType: "linux",
		}),
	);
} else if (group === "build") {
	const dockerfile = readFileSync(0, "utf8");
	assert.match(dockerfile, /^ARG NODE_VERSION/);
	assert.doesNotMatch(dockerfile, /COPY|ADD/);
	assert.equal(command.at(-1), "-");
	writeFileSync(option("--iidfile"), `sha256:${"a".repeat(64)}\n`);
} else if (group === "create") {
	const name = option("--name");
	const db = name.endsWith("-postgres");
	if (db && state.failPostgres) {
		state.failPostgres = false;
		save();
		console.error("injected creation failure");
		process.exit(1);
	}
	assert.equal(command.includes("--privileged"), false);
	assert.equal(command.includes("--volume"), false);
	const networks = values("--network");
	assert.equal(networks.length, db ? 1 : 2);
	for (const network of networks) assert.ok(state.network[network]);
	const ports = {};
	const addresses = {};
	for (const binding of values("--publish")) {
		assert.match(binding, /^127\.0\.0\.1::300[01]$/);
		const port = binding.split(":").at(-1);
		ports[`${port}/tcp`] = [{ HostIp: "127.0.0.1", HostPort: "" }];
		addresses[`${port}/tcp`] = `127.0.0.1:${state.nextPort++}`;
	}
	assert.equal(Object.keys(ports).length, db ? 0 : 2);
	const mounts = values("--mount").map((mount) => {
		const spec = Object.fromEntries(
			mount.split(",").map((pair) => pair.split("=")),
		);
		assert.equal(spec.type, "volume");
		assert.ok(state.volume[spec.source]);
		return { Type: spec.type, Name: spec.source, Destination: spec.target };
	});
	assert.equal(mounts.length, db ? 1 : 0);
	assert.ok(
		values("--env").every((value) =>
			/^(?:PLATFORM_DATABASE_URL|POSTGRES_DB|POSTGRES_USER|POSTGRES_HOST_AUTH_METHOD)=/.test(
				value,
			),
		),
	);
	state.container[name] = {
		Id: `id-${name}`,
		Name: `/${name}`,
		Config: { Labels: labels() },
		Mounts: mounts,
		NetworkSettings: {
			Networks: Object.fromEntries(networks.map((network) => [network, {}])),
		},
		HostConfig: { PortBindings: ports },
		State: { Running: false, Status: "created" },
		addresses,
	};
} else if (
	(group === "network" || group === "volume") &&
	operation === "create"
) {
	const Name = command.at(-1);
	assert.equal(state[group][Name], undefined);
	state[group][Name] = {
		Name,
		Id: `id-${Name}`,
		Labels: labels(),
		Driver: group === "volume" ? "local" : "bridge",
		Internal: command.includes("--internal"),
		Options: Object.fromEntries(
			values("--opt").map((value) => value.split("=")),
		),
	};
} else if (["container", "network", "volume"].includes(group)) {
	if (operation === "ls") {
		const pattern = new RegExp(option("--filter").slice("name=".length));
		console.log(
			Object.values(state[group])
				.filter(({ Name }) => pattern.test(Name))
				.map((resource) => (group === "volume" ? resource.Name : resource.Id))
				.join("\n"),
		);
	} else {
		const resource = find(group, operands.at(-1));
		assert.ok(resource);
		if (operation === "inspect") {
			if (group === "network") {
				resource.Containers = Object.fromEntries(
					Object.values(state.container)
						.filter(
							(box) =>
								box.State.Running &&
								resource.Name in box.NetworkSettings.Networks,
						)
						.map((box) => [box.Id, { Name: box.Name }]),
				);
			}
			console.log(JSON.stringify([resource]));
		} else if (operation === "rm") {
			if (group === "volume") {
				assert.equal(
					Object.values(state.container).some((box) =>
						box.Mounts.some((mount) => mount.Name === resource.Name),
					),
					false,
				);
			}
			delete state[group][resource.Name.replace(/^\//, "")];
		} else throw new Error(`Unhandled ${group} ${operation}`);
	}
} else if (["start", "stop", "port"].includes(group)) {
	const box = find("container", operation);
	assert.ok(box);
	if (group === "port") console.log(box.addresses[operands[0]]);
	else
		box.State = {
			Running: group === "start",
			Status: group === "start" ? "running" : "exited",
		};
} else if (group === "exec") {
	if (operation === "-i" && operands[1] === "sh") {
		const file = readFileSync(0);
		const list = spawnSync("tar", ["-tf", "-"], {
			input: file,
			encoding: "utf8",
		});
		assert.equal(list.status, 0, list.stderr);
		state.uploads.push(
			Object.fromEntries(
				list.stdout
					.replace(/\n$/, "")
					.split("\n")
					.map((name) => [
						name,
						spawnSync("tar", ["-xOf", "-", name], {
							input: file,
							encoding: "utf8",
						}).stdout,
					]),
			),
		);
	}
} else throw new Error(`Unhandled command ${group}`);
save();
