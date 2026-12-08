import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { pathToFileURL } from "node:url";
import { parse } from "yaml";

const repository = "AgoraIO-Extensions/agent-infra";
const branch = "main";
const chartPath = "deploy/hci/chart";
const name = "agents-anywhere";
const version = "0.2.8";
const registry = "oci://ghcr.io/agoraio-extensions/agent-infra/charts";
const files = [
	"Chart.yaml", "values.yaml", "templates/NOTES.txt", "templates/_helpers.tpl",
	"templates/adapter.yaml", "templates/configmap.yaml", "templates/deployment.yaml",
	"templates/hci-auth.yaml", "templates/ingress.yaml", "templates/kongingress.yaml",
	"templates/pdb.yaml", "templates/postgresql.yaml", "templates/pvc.yaml",
	"templates/redis.yaml", "templates/secret.yaml", "templates/service.yaml",
].sort();
const secretKeys = ["postgresPassword", "redisPassword", "s3AccessKey", "s3SecretKey", "serverSecret"];

function run(command, args, options) {
	return execFileSync(command, args, { ...options, stdio: ["pipe", "pipe", "pipe"] });
}

function verifySource(directory) {
	assert(lstatSync(directory).isDirectory(), "Chart source must be a real directory");
	const entries = readdirSync(directory, { recursive: true, withFileTypes: true });
	const paths = entries.map((entry) => {
		const path = relative(directory, join(entry.parentPath, entry.name));
		assert(entry.isFile() || (entry.isDirectory() && path === "templates"), "Unexpected Chart source entry");
		return path;
	});
	assert.deepEqual(paths.sort(), [...files, "templates"].sort(), "Unexpected Chart source file list");
	const metadata = parse(readFileSync(join(directory, "Chart.yaml"), "utf8"));
	assert.equal(metadata.name, name);
	assert.equal(metadata.version, version);
	assert.equal(metadata.dependencies, undefined, "Chart must be self-contained");
	const { adapter, secrets } = parse(readFileSync(join(directory, "values.yaml"), "utf8"));
	assert.deepEqual(Object.keys(secrets).sort(), secretKeys);
	assert(Object.values(secrets).every((value) => value === ""), "Secret defaults must be empty");
	assert(!adapter.enabled && !adapter.image && !adapter.accountsSecret && !adapter.operationClaim,
		"Adapter configuration must come from the approved candidate");
}

export function verifyPackage(directory, archive) {
	const paths = run("tar", ["-tzf", archive]).toString().trim().split("\n");
	assert.deepEqual(paths.sort(), files.map((file) => `${name}/${file}`).sort(), "Unexpected Chart package file list");
	for (const file of files) {
		const expected = readFileSync(join(directory, file));
		const packaged = run("tar", ["-xOzf", archive, `${name}/${file}`]);
		if (file === "Chart.yaml") assert.deepEqual(parse(packaged.toString()), parse(expected.toString()));
		else assert(expected.equals(packaged), `Chart package differs at ${file}`);
	}
}

export function packageChart(directory, destination) {
	verifySource(directory);
	mkdirSync(destination, { recursive: true });
	run("helm", ["package", directory, "--destination", destination]);
	const archive = join(destination, `${name}-${version}.tgz`);
	verifyPackage(directory, archive);
	return archive;
}

function registryDigest(args) {
	const result = spawnSync("helm", args, { encoding: "utf8" });
	assert.equal(result.status, 0, "Chart OCI operation failed");
	const output = `${result.stdout}\n${result.stderr}`;
	const matches = [...output.matchAll(/^Digest: (sha256:[0-9a-f]{64})$/gm)];
	assert.equal(matches.length, 1, "Helm did not report one OCI manifest digest");
	return matches[0][1];
}

function verifyReleaseSource(env) {
	const source = env.GITHUB_SHA;
	assert(env.GITHUB_REPOSITORY === repository && env.GITHUB_EVENT_NAME === "workflow_dispatch" &&
		env.GITHUB_REF === `refs/heads/${branch}` && env.GITHUB_REF_PROTECTED === "true" &&
		env.GITHUB_WORKFLOW_REF === `${repository}/.github/workflows/publish-hci-chart.yml@refs/heads/${branch}` &&
		/^[0-9a-f]{40}$/.test(source), "Chart release requires the protected main workflow");
	assert.equal(run("git", ["rev-parse", "HEAD"]).toString().trim(), source);
	run("git", ["merge-base", "--is-ancestor", source, "origin/main"]);
	run("git", ["diff", "--exit-code", source, "--", chartPath]);
	return source;
}

function publishChart(destination, env) {
	const commit = verifyReleaseSource(env);
	const archive = packageChart(chartPath, destination);
	const reference = `${registry}/${name}`;
	const tagged = `${reference.slice("oci://".length)}:${version}`;
	const lookup = spawnSync("helm", ["show", "chart", reference, "--version", version], { encoding: "utf8" });
	assert(lookup.status === 1 && lookup.stderr.trim() ===
		`Error: failed to perform "FetchReference" on source: ${tagged}: not found`,
		"Chart version already exists or its absence could not be verified");

	const manifestDigest = registryDigest(["push", archive, registry]);
	mkdirSync(join(destination, "readback"));
	const oci = `${reference}@${manifestDigest}`;
	const readbackDigest = registryDigest(["pull", oci, "--destination", join(destination, "readback")]);
	assert.equal(readbackDigest, manifestDigest, "OCI Chart manifest changed on readback");
	const packaged = readFileSync(archive);
	const published = readFileSync(join(destination, "readback", `${name}@${manifestDigest.replace(":", "-")}.tgz`));
	assert(packaged.equals(published), "OCI Chart package changed on readback");
	writeFileSync(join(destination, "release.json"), JSON.stringify({
		repository, branch, commit, chartPath, version, oci, manifestDigest,
		packageDigest: `sha256:${createHash("sha256").update(packaged).digest("hex")}`,
	}, null, 2) + "\n", { flag: "wx" });
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
	try {
		const [, , destination, command] = process.argv;
		assert(destination && (command === undefined || command === "--publish"),
			"Usage: node deploy/hci/chart-package.mjs <output-directory> [--publish]");
		if (command === "--publish") publishChart(destination, process.env);
		else packageChart(chartPath, destination);
	} catch (error) {
		console.error(error.code === "ERR_ASSERTION" ? error.message : "Chart packaging or publication failed");
		process.exitCode = 1;
	}
}
