import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { runCommand } from "../../release/run-command.mjs";

export const paseoStdioImageTargets = Object.freeze(["codex", "claude", "opencode", "pi"]);
const digestPattern = /^sha256:(?!0{64}$)[a-f0-9]{64}$/;

export function passedStdioTests(output) {
	const summary = [...output.matchAll(/^# (tests|pass|fail|cancelled|skipped|todo) (\d+)$/gm)];
	const counts = Object.fromEntries(summary.map(([, key, count]) => [key, Number(count)]));
	assert.ok(summary.length === 6 && counts.tests > 0 && counts.tests === counts.pass &&
		[counts.fail, counts.cancelled, counts.skipped, counts.todo].every((count) => count === 0),
	"incomplete Linux test result");
	return counts.pass;
}

export function paseoDaemonRunArgs(run) {
	const entrypoint = run.indexOf("--entrypoint");
	assert.ok(entrypoint >= 0 && run[entrypoint + 1] === "/usr/local/bin/node");
	const args = [...run];
	args[entrypoint + 1] = "/opt/paseo/bin/node";
	return args;
}

function runLinuxTests(context, args) {
	const result = spawnSync("docker", ["--context", context, ...args], {
		encoding: "utf8",
		timeout: 60_000,
		killSignal: "SIGKILL",
		stdio: ["ignore", "pipe", "pipe"],
	});
	process.stdout.write(result.stdout ?? "");
	process.stderr.write(result.stderr ?? "");
	if (result.error || result.signal || result.status !== 0) {
		throw new Error(`Linux component tests did not complete (exit ${result.status ?? "unavailable"})`);
	}
	return passedStdioTests(result.stdout);
}

export function verifyPaseoStdioImages(context, sourceRevision, imageIds) {
	assert.ok(context && /^[a-f0-9]{40}$/.test(sourceRevision) && imageIds.length === paseoStdioImageTargets.length,
		"usage: verify-stdio-images.mjs <docker-context> <source-sha> <codex-iid> <claude-iid> <opencode-iid> <pi-iid>");
	assert.ok(imageIds.every((imageId) => digestPattern.test(imageId)) &&
		new Set(imageIds).size === imageIds.length, "expected four distinct immutable image IDs");

	const docker = (args) => runCommand("docker", ["--context", context, ...args], {
		name: "verify Paseo stdio installation",
		timeoutMs: 10000,
	});
	const run = [
		"run", "--rm", "--pull=never", "--network=none", "--read-only",
		"--cap-drop=ALL", "--security-opt=no-new-privileges",
		"--tmpfs", "/run/paseo-stdio:rw,uid=1000,gid=1000,mode=0700",
		"--entrypoint", "/usr/local/bin/node",
	];
	const tests = ["stdio-peer.linux.mjs", "stdio-relay.linux.mjs"];
	const mounts = tests.flatMap((file) => [
		"--mount", `type=bind,src=${join(import.meta.dirname, file)},dst=/tmp/${file},readonly`,
	]);
	let relayDigest;
	let protectionDigest;
	let architecture;

	return imageIds.map((imageId, index) => {
		const target = paseoStdioImageTargets[index];
		const proof = { target, imageId, status: "failed" };
		process.stdout.write(`${target} ${imageId}\n`);
		try {
			const [image] = JSON.parse(docker(["image", "inspect", imageId]));
			assert.equal(image.Id, imageId);
			assert.equal(image.Os, "linux");
			architecture ??= image.Architecture;
			assert.equal(image.Architecture, architecture);
			assert.equal(image.Config.User, "1000:1000");
			assert.equal(image.Config.Labels["io.agora.agent.standard-template"], target);
			assert.equal(image.Config.Labels["org.opencontainers.image.revision"], sourceRevision);
			proof.architecture = image.Architecture;

			const receipt = JSON.parse(docker([
				...run, imageId, "--input-type=module", "-e",
				`import { verifyPaseoStdioRelay } from "/opt/paseo/stdio/verify.mjs";
				import { readFile } from "node:fs/promises";
				await verifyPaseoStdioRelay(process.argv[1]);
				process.stdout.write(await readFile("/opt/paseo/stdio/build.json"));`,
				sourceRevision,
			]));
			assert.match(receipt.sha256, /^[a-f0-9]{64}$/);
			assert.match(receipt.protectionSha256, /^[a-f0-9]{64}$/);
			relayDigest ??= receipt.sha256;
			protectionDigest ??= receipt.protectionSha256;
			assert.equal(receipt.sha256, relayDigest);
			assert.equal(receipt.protectionSha256, protectionDigest);
			proof.relaySha256 = receipt.sha256;
			proof.protectionSha256 = receipt.protectionSha256;

			proof.passedTests = runLinuxTests(context, [
				...run, ...mounts, imageId, "--test", "--test-concurrency=1", "--test-reporter=tap",
				...tests.map((file) => `/tmp/${file}`),
			]);
			if (target === "codex" || target === "opencode") {
				const file = `${target}-candidate.linux.mjs`;
				const flags = target === "codex" ? ["--disable-sigusr1"] : [];
				proof.passedTests += runLinuxTests(context, [
					...paseoDaemonRunArgs(run),
					"--mount", `type=bind,src=${join(import.meta.dirname, file)},dst=/tmp/${file},readonly`,
					imageId, ...flags, "--test", "--test-reporter=tap", `/tmp/${file}`,
				]);
			}
			proof.status = "passed";
		} catch (error) {
			console.error(`Paseo stdio image (${target}) failed: ${error.message}`);
		}
		return proof;
	});
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
	const [context, sourceRevision, ...imageIds] = process.argv.slice(2);
	const results = verifyPaseoStdioImages(context, sourceRevision, imageIds);
	if (results.some(({ status }) => status !== "passed")) process.exitCode = 1;
}
