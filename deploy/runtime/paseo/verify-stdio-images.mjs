import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { runCommand } from "../../release/run-command.mjs";
import { verifyCodexProductSession } from "./codex-product-probe.mjs";

export const paseoStdioImageTargets = Object.freeze(["codex", "claude", "opencode", "pi"]);
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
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

function runLinuxTests(context, args, readReceipt) {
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
	const passed = passedStdioTests(result.stdout);
	readReceipt?.(result.stdout);
	return passed;
}

export function verifyPaseoStdioImages(context, sourceRevision, imageIds) {
	assert.ok(context && /^[a-f0-9]{40}$/.test(sourceRevision) && imageIds.length === paseoStdioImageTargets.length,
		"usage: verify-stdio-images.mjs <docker-context> <source-sha> <codex-iid> <claude-iid> <opencode-iid> <pi-iid>");
	assert.ok(imageIds.every((imageId) => digestPattern.test(imageId)) &&
		new Set(imageIds).size === imageIds.length, "expected four distinct immutable image IDs");

	const docker = (args, timeoutMs = 10_000) => runCommand("docker", ["--context", context, ...args], {
		name: "verify Paseo stdio installation",
		timeoutMs,
	});
	const isolatedRun = [
		"run", "--rm", "--pull=never", "--network=none",
		"--cap-drop=ALL", "--security-opt=no-new-privileges",
		"--entrypoint", "/usr/local/bin/node",
	];
	const run = [
		...isolatedRun, "--read-only",
		"--tmpfs", "/run/paseo-stdio:rw,uid=1000,gid=1000,mode=0700",
	];
	const skillManifest = readFileSync(new URL(
		"../../../packages/agent-runtime/src/paseo-fixed-skill.manifest.json", import.meta.url,
	));
	const skill = JSON.parse(skillManifest);
	const skillEntry = readFileSync(new URL("../skills/connection-result/SKILL.md", import.meta.url));
	const tests = ["stdio-peer.linux.mjs", "stdio-relay.linux.mjs"];
	const mounts = tests.flatMap((file) => [
		"--mount", `type=bind,src=${join(import.meta.dirname, file)},dst=/tmp/${file},readonly`,
	]);
	let relayDigest;
	let protectionDigest;
	let p3RelayDigest;
	let p3LauncherDigest;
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
				`import { verifyPaseoP3StdioRelay, verifyPaseoStdioRelay } from "/opt/paseo/stdio/verify.mjs";
				import { readFile } from "node:fs/promises";
				await verifyPaseoStdioRelay(process.argv[1]);
				await verifyPaseoP3StdioRelay(process.argv[1]);
				const old = JSON.parse(await readFile("/opt/paseo/stdio/build.json"));
				const p3 = JSON.parse(await readFile("/opt/paseo/stdio/p3-build.json"));
				process.stdout.write(JSON.stringify({ ...old, p3RelaySha256: p3.relaySha256, p3LauncherSha256: p3.launcherSha256 }));`,
				sourceRevision,
			]));
			assert.match(receipt.sha256, /^[a-f0-9]{64}$/);
			assert.match(receipt.protectionSha256, /^[a-f0-9]{64}$/);
			assert.match(receipt.p3RelaySha256, /^[a-f0-9]{64}$/);
			assert.match(receipt.p3LauncherSha256, /^[a-f0-9]{64}$/);
			relayDigest ??= receipt.sha256;
			protectionDigest ??= receipt.protectionSha256;
			assert.equal(receipt.sha256, relayDigest);
			assert.equal(receipt.protectionSha256, protectionDigest);
			proof.relaySha256 = receipt.sha256;
			proof.protectionSha256 = receipt.protectionSha256;
			p3RelayDigest ??= receipt.p3RelaySha256;
			p3LauncherDigest ??= receipt.p3LauncherSha256;
			assert.equal(receipt.p3RelaySha256, p3RelayDigest);
			assert.equal(receipt.p3LauncherSha256, p3LauncherDigest);
			proof.p3RelaySha256 = receipt.p3RelaySha256;
			proof.p3LauncherSha256 = receipt.p3LauncherSha256;

			// Use the image's ordinary writable layer to verify that UID/GID 1000
			// cannot alter the fixed tree even without a read-only mount.
			const installedSkill = JSON.parse(docker([
				...isolatedRun, imageId, "--input-type=module", "-e",
				`import assert from "node:assert/strict";
				import { access, lstat, readdir, realpath } from "node:fs/promises";
				import { constants } from "node:fs";
				import {
					verifyPaseoFixedSkill, verifyCodexPilotInstallation, verifyClaudeInstallation,
					verifyOpenCodeInstallation, verifyPiInstallation,
				} from "@agent-infra/agent-runtime";
				const [template, revision] = process.argv.slice(1);
				const descriptor = await verifyPaseoFixedSkill(template, revision);
				const readNativeVersion = {
					codex: async () => (await verifyCodexPilotInstallation("workspace-summary-v1")).codexVersion,
					claude: async () => (await verifyClaudeInstallation()).nativeVersion,
					opencode: async () => (await verifyOpenCodeInstallation("/opt/opencode/bin/opencode")).nativeVersion,
					pi: async () => (await verifyPiInstallation()).nativeVersion,
				};
				assert.equal(await readNativeVersion[template](), descriptor.nativeVersion);
				if (template === "claude") {
					const workspace = "/opt/paseo/claude-skill-workspace";
					const project = "/opt/paseo/claude-fixed-skill";
					const directory = project + "/.claude/skills";
					assert.deepEqual(await readdir(workspace), []);
					assert.deepEqual(await readdir(project), [".claude"]);
					assert.deepEqual(await readdir(project + "/.claude"), ["skills"]);
					assert.deepEqual(await readdir(directory), [descriptor.name]);
					assert.equal(await realpath(directory + "/" + descriptor.name + "/SKILL.md"), descriptor.entryPath);
					for (const path of [workspace, project, project + "/.claude", directory]) {
						const stat = await lstat(path);
						assert.ok(stat.isDirectory() && stat.uid === 0 && stat.gid === 0);
						await assert.rejects(access(path, constants.W_OK), { code: "EACCES" });
					}
				}
				process.stdout.write(JSON.stringify(descriptor));`,
				target, sourceRevision,
			]));
			const packageRoot = "/opt/agent-infra-paseo-skills/connection-result";
			assert.deepEqual(installedSkill, {
				schemaVersion: 1,
				source: skill.source,
				sourceRevision,
				template: target,
				nativeVersion: skill.runtimes[target],
				name: skill.name,
				version: skill.version,
				parameter: skill.parameter,
				packageRoot,
				entryPath: `${packageRoot}/SKILL.md`,
				files: [{ path: "SKILL.md", sizeBytes: skillEntry.length, sha256: sha256(skillEntry) }],
				manifestSha256: sha256(skillManifest),
				packageSha256: skill.packageSha256,
			});
			proof.fixedSkillInstallation = { ...installedSkill, status: "passed_installation_only" };

			proof.passedTests = runLinuxTests(context, [
				...run, ...mounts, imageId, "--test", "--test-concurrency=1", "--test-reporter=tap",
				...tests.map((file) => `/tmp/${file}`),
			]);
			if (target !== "pi") {
				const file = `${target}-candidate.linux.mjs`;
				const flags = target === "opencode" ? [] : ["--disable-sigusr1"];
				proof.passedTests += runLinuxTests(context, [
					...paseoDaemonRunArgs(run),
					"--mount", `type=bind,src=${join(import.meta.dirname, file)},dst=/tmp/${file},readonly`,
					imageId, ...flags, "--test", "--test-reporter=tap", `/tmp/${file}`,
				]);
			}
			const p3Tests = ["p3-launch.linux.mjs", "p3-candidate.linux.mjs"];
			proof.passedTests += runLinuxTests(context, [
				...paseoDaemonRunArgs(run), "--tmpfs", "/tmp:rw,mode=1777",
				"-e", `PASEO_P3_TEST_TARGET=${target}`, "-e", `PASEO_P3_TEST_REVISION=${sourceRevision}`,
				...p3Tests.flatMap((file) => ["--mount", `type=bind,src=${join(import.meta.dirname, file)},dst=/opt/paseo/${file},readonly`]),
				imageId, "--disable-sigusr1", "--test", "--test-concurrency=1", "--test-reporter=tap",
				...p3Tests.map((file) => `/opt/paseo/${file}`),
			], (output) => {
				const receipts = [...output.matchAll(/^# PASEO_P3_NATIVE (\{[^\n]+\})$/gm)];
				assert.equal(receipts.length, 1, "missing p3 native round-trip receipt");
				proof.p3Native = JSON.parse(receipts[0][1]);
				assert.equal(proof.p3Native.target, target);
				assert.equal(proof.p3Native.initialized, 1);
				assert.equal(proof.p3Native.called, 1);
				assert.equal(proof.p3Native.received, 1);
				assert.equal(proof.p3Native.cleaned, true);
			});
			if (target === "codex") {
				proof.codexProductSession = verifyCodexProductSession(docker, imageId, sourceRevision);
				assert.equal(proof.codexProductSession.status, "passed", "Codex product session did not pass");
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
