// Executed in the final filesystem as the deployment user. Never dispatch a
// job, request credentials, or contact the API to check the image.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { accessSync, constants, readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

async function verify() {
	assert(process.platform === "linux" && process.arch === "x64" && process.versions.node.startsWith("24.") &&
		process.getuid?.() === 1002 && process.getgid?.() === 1002 && process.cwd() === "/opt/pilot");
	const run = (cmd: string, args: string[]) => execFileSync(cmd, args, {
		env: { HOME: "/tmp", PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
			GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "", GIT_TERMINAL_PROMPT: "0" },
		stdio: ["ignore", "pipe", "pipe"], encoding: "utf8", timeout: 15000,
	});
	const { installation, requireTool, controlRoot } = await import("./pilot-control.ts");
	const { readPilotAuthority } = await import("../pilot-authority.ts");
	const { pilotDigest, pilotSelection } = await import("../pilot-version.ts");
	const config = installation();
	const client = readPilotAuthority("client.json", controlRoot);
	assert(client.users?.length === 1 && client.clusters?.length === 1);
	const target = client.clusters[0].cluster;
	assert(target.server === config.server &&
		pilotDigest(Buffer.from(target["certificate-authority-data"], "base64")) === config.caSha256);
	assert.deepEqual(client.users[0].user, { tokenFile: "/run/pilot-observation/token" });
	assert(pilotDigest(readFileSync("/etc/agent-infra/kube-ca/ca.crt")) === config.caSha256);
	const kubectl = requireTool("kubectl", config.kubectlSha256);
	assert(JSON.parse(run(kubectl, ["version", "--client", "-o", "json"])).clientVersion.gitVersion === "v1.36.6");
	assert(run("/usr/local/bin/helm", ["version", "--short"]).startsWith("v3.18.5+"));
	run("/usr/bin/openssl", ["version"]);
	const app = join(process.cwd(), "app");
	pilotSelection(app, run("/usr/bin/git", ["-C", app, "rev-parse", "HEAD"]).trim());
	for (const store of ["platform", "enterprise-directory"])
		accessSync(join(app, "migrations", store, "meta", "_journal.json"), constants.R_OK);
	accessSync("deploy/ack/pilot-images.ts", constants.X_OK);
	await import("../pilot-deploy.ts");
	await import("../pilot-projection.ts");
	await import("../template-model-preflight.mjs");
	const catalog = await import(pathToFileURL(join(app, "packages/model-catalog/dist/index.mjs")).href);
	assert(typeof catalog.parseAdoptedTemplateValidationV2 === "function");
}

// This file is a command only. An unsupported runtime must fail explicitly,
// even when it does not expose import.meta.main.
try {
	assert(import.meta.main === true && process.argv.length === 2 && process.execArgv.length === 0 &&
		process.execPath === "/home/runner/externals/node24/bin/node" &&
		process.argv[1] === "/opt/pilot/deploy/ack/runners/pilot-image-check.ts" &&
		pathToFileURL(process.argv[1]).href === import.meta.url &&
		Number(process.versions.node.split(".")[1]) >= 2);
	await verify();
	console.info("PILOT_IMAGE_CHECKED");
} catch {
	console.error("PILOT_IMAGE_INVALID");
	process.exitCode = 1;
}
