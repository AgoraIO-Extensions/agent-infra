import assert from "node:assert/strict";
import { join } from "node:path";
import { runCommand } from "../../release/run-command.mjs";

const [context, sourceRevision, ...imageIds] = process.argv.slice(2);
const templates = ["codex", "claude", "opencode", "pi"];
assert.ok(context && /^[a-f0-9]{40}$/.test(sourceRevision) && imageIds.length === templates.length,
	"usage: verify-stdio-images.mjs <docker-context> <source-sha> <codex-iid> <claude-iid> <opencode-iid> <pi-iid>");

function docker(args, timeoutMs = 10000) {
	return runCommand("docker", ["--context", context, ...args], {
		name: "verify Paseo stdio installation",
		timeoutMs,
	});
}

let relayDigest;
let protectionDigest;
let architecture;
for (const [index, imageId] of imageIds.entries()) {
	assert.match(imageId, /^sha256:[a-f0-9]{64}$/);
	const target = templates[index];
	const [image] = JSON.parse(docker(["image", "inspect", imageId]));
	assert.equal(image.Id, imageId);
	assert.equal(image.Os, "linux");
	architecture ??= image.Architecture;
	assert.equal(image.Architecture, architecture);
	assert.equal(image.Config.User, "1000:1000");
	assert.equal(image.Config.Labels["io.agora.agent.standard-template"], target);
	assert.equal(image.Config.Labels["org.opencontainers.image.revision"], sourceRevision);

	const run = [
		"run", "--rm", "--pull=never", "--network=none", "--read-only",
		"--cap-drop=ALL", "--security-opt=no-new-privileges",
		"--tmpfs", "/run/paseo-stdio:rw,uid=1000,gid=1000,mode=0700",
		"--entrypoint", "/usr/local/bin/node",
	];
	const receipt = JSON.parse(docker([
		...run, imageId, "--input-type=module", "-e",
		`import { verifyPaseoStdioRelay } from "/opt/paseo/stdio/verify.mjs";
		import { readFile } from "node:fs/promises";
		await verifyPaseoStdioRelay(process.argv[1]);
		process.stdout.write(await readFile("/opt/paseo/stdio/build.json"));`,
		sourceRevision,
	]));
	assert.match(receipt.sha256, /^[a-f0-9]{64}$/);
	relayDigest ??= receipt.sha256;
	assert.equal(receipt.sha256, relayDigest);
	assert.match(receipt.protectionSha256, /^[a-f0-9]{64}$/);
	protectionDigest ??= receipt.protectionSha256;
	assert.equal(receipt.protectionSha256, protectionDigest);

	const tests = ["stdio-peer.linux.mjs", "stdio-relay.linux.mjs"];
	const mounts = tests.flatMap((file) => [
		"--mount", `type=bind,src=${join(import.meta.dirname, file)},dst=/tmp/${file},readonly`,
	]);
	process.stdout.write(`${target} ${imageId}\n`);
	process.stdout.write(docker([
		...run, ...mounts, imageId, "--test", "--test-concurrency=1",
		...tests.map((file) => `/tmp/${file}`),
	], 60000) + "\n");
}
