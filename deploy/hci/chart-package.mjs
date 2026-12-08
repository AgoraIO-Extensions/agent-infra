import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { basename, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parse } from "yaml";

const repository = "AgoraIO-Extensions/agent-infra";
const branch = "main";
const chartPath = "deploy/hci/chart";
const name = "agents-anywhere";
const version = "0.2.8";
const reference = "ghcr.io/agoraio-extensions/agent-infra/charts/agents-anywhere";
const tagged = `${reference}:${version}`;
const workflow = `${repository}/.github/workflows/publish-hci-chart.yml@refs/heads/${branch}`;
const configType = "application/vnd.cncf.helm.config.v1+json";
const packageType = "application/vnd.cncf.helm.chart.content.v1.tar+gzip";
const runIdKey = "io.agora.agent-infra.chart.run-id";
const runAttemptKey = "io.agora.agent-infra.chart.run-attempt";
const numericId = /^[1-9][0-9]*$/;
const sha256 = (bytes) => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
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

function helmPullDigest(args) {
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
		env.GITHUB_WORKFLOW_REF === workflow &&
		/^[0-9a-f]{40}$/.test(source), "Chart release requires the protected main workflow");
	assert.equal(run("git", ["rev-parse", "HEAD"]).toString().trim(), source);
	run("git", ["merge-base", "--is-ancestor", source, "origin/main"]);
	run("git", ["diff", "--exit-code", source, "--", chartPath]);
	return source;
}

function publishChart(outputDirectory, env) {
	const destination = resolve(outputDirectory);
	const commit = verifyReleaseSource(env);
	const runId = env.GITHUB_RUN_ID;
	const runAttempt = env.GITHUB_RUN_ATTEMPT;
	assert(numericId.test(runId) && numericId.test(runAttempt) && env.HELM_REGISTRY_CONFIG,
		"Chart publication requires a workflow run and registry session");
	const source = {
		"org.opencontainers.image.source": `https://github.com/${repository}`,
		"org.opencontainers.image.revision": commit,
		"org.opencontainers.image.version": version,
		"io.agora.agent-infra.chart.branch": branch,
		"io.agora.agent-infra.chart.path": chartPath,
		"io.agora.agent-infra.chart.workflow": workflow,
		"io.agora.agent-infra.chart.reference": tagged,
	};
	verifySource(chartPath);
	mkdirSync(destination, { recursive: true });
	const config = Buffer.from(JSON.stringify(parse(readFileSync(join(chartPath, "Chart.yaml"), "utf8"))));
	const lookup = spawnSync("helm", ["show", "chart", `oci://${reference}`, "--version", version], { encoding: "utf8" });
	const exists = lookup.status === 0;
	const absent = lookup.status === 1 && lookup.stderr.trim() ===
		`Error: failed to perform "FetchReference" on source: ${tagged}: not found`;
	assert(exists || absent, "Chart version presence could not be verified");

	// The source marker and Chart layer are committed by a single manifest write.
	// Recovery never modifies a version tag.
	const registrySession = ["--registry-config", env.HELM_REGISTRY_CONFIG];
	let pushedManifest;
	let pushedPackageDigest;
	if (absent) {
		const archive = packageChart(chartPath, destination);
		pushedPackageDigest = sha256(readFileSync(archive));
		const configPath = join(destination, "helm-config.json");
		writeFileSync(configPath, config);
		const exported = join(destination, "pushed-manifest.json");
		const annotations = { ...source, [runIdKey]: runId, [runAttemptKey]: runAttempt };
		run("oras", ["push", ...registrySession, "--image-spec", "v1.0",
			"--config", `${basename(configPath)}:${configType}`, "--export-manifest", exported,
			...Object.entries(annotations).flatMap(([key, value]) => ["--annotation", `${key}=${value}`]),
			tagged, `${basename(archive)}:${packageType}`], { cwd: destination });
		pushedManifest = readFileSync(exported);
	}

	const readbackManifest = join(destination, "oci-manifest.json");
	run("oras", ["manifest", "fetch", ...registrySession, "--output", readbackManifest, tagged]);
	const bytes = readFileSync(readbackManifest);
	const manifestDigest = sha256(bytes);
	if (pushedManifest) assert(bytes.equals(pushedManifest), "OCI Chart manifest changed on readback");
	const manifest = JSON.parse(bytes.toString("utf8"));
	const annotations = manifest.annotations;
	assert(annotations && Object.entries(source).every(([key, value]) => annotations[key] === value) &&
		[runIdKey, runAttemptKey].every((key) => typeof annotations[key] === "string" && numericId.test(annotations[key])),
		"OCI Chart publication source differs or is incomplete");
	if (pushedManifest) {
		assert.equal(annotations[runIdKey], runId, "OCI Chart publication run changed");
		assert.equal(annotations[runAttemptKey], runAttempt, "OCI Chart publication attempt changed");
	}
	assert(manifest.schemaVersion === 2 && manifest.mediaType === "application/vnd.oci.image.manifest.v1+json" &&
		manifest.config?.mediaType === configType && manifest.config.digest === sha256(config) &&
		manifest.config.size === config.length && manifest.layers?.length === 1,
		"OCI Chart manifest does not describe the approved Helm package");
	const [layer] = manifest.layers;
	assert(layer.mediaType === packageType && /^sha256:[0-9a-f]{64}$/.test(layer.digest) &&
		Number.isSafeInteger(layer.size) && layer.size > 0, "OCI Chart layer is invalid");
	if (pushedPackageDigest) assert.equal(layer.digest, pushedPackageDigest, "Pushed Chart package digest changed");

	const readback = join(destination, "readback");
	mkdirSync(readback);
	const oci = `oci://${reference}@${manifestDigest}`;
	assert.equal(helmPullDigest(["pull", oci, "--destination", readback]), manifestDigest,
		"OCI Chart manifest changed on digest readback");
	const archive = join(readback, `${name}@${manifestDigest.replace(":", "-")}.tgz`);
	const packageBytes = readFileSync(archive);
	const packageDigest = sha256(packageBytes);
	assert(packageDigest === layer.digest && packageBytes.length === layer.size, "OCI Chart package changed on readback");
	verifyPackage(chartPath, archive);
	writeFileSync(join(destination, "release.json"), JSON.stringify({
		repository, branch, commit, chartPath, version, oci, manifestDigest, packageDigest,
		operation: absent ? "published" : "recovered",
		publishedRunId: annotations[runIdKey], publishedRunAttempt: annotations[runAttemptKey],
		receiptRunId: runId, receiptRunAttempt: runAttempt,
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
