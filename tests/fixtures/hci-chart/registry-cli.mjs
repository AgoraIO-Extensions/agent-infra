import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	appendFileSync,
	copyFileSync,
	existsSync,
	readFileSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";

const [command, ...args] = process.argv.slice(2);
const registry = process.env.FIXTURE_REGISTRY;
const manifestPath = join(registry, "manifest.json");
const packagePath = join(registry, "chart.tgz");
const manifestBytes = () => readFileSync(manifestPath);
const digest = (bytes) =>
	`sha256:${createHash("sha256").update(bytes).digest("hex")}`;
const commit = process.env.GITHUB_SHA;
const target =
	"ghcr.io/agoraio-extensions/agent-infra/charts/agents-anywhere:0.2.8";
const value = (flag) => args[args.indexOf(flag) + 1];

function published(bytes, archive) {
	assert(!existsSync(manifestPath), "Test observed an overwrite attempt");
	appendFileSync(join(registry, "writes"), "push\n");
	copyFileSync(archive, packagePath);
	writeFileSync(manifestPath, bytes);
	if (process.env.FIXTURE_FAILURE === "push-response") process.exit(1);
}

if (command === "git") {
	if (args[0] === "rev-parse") console.log(commit);
	process.exit(0);
}

if (command === "helm" && args[0] === "package") {
	const result = spawnSync(process.env.FIXTURE_REAL_HELM, args, {
		stdio: "inherit",
	});
	process.exit(result.status ?? 1);
}

if (command === "helm" && args[0] === "show") {
	assert.equal(args[2] + ":" + value("--version"), `oci://${target}`);
	if (!existsSync(manifestPath)) {
		console.error(
			`Error: failed to perform "FetchReference" on source: ${target}: not found`,
		);
		process.exit(1);
	}
	process.exit(0);
}

if (command === "helm" && args[0] === "pull") {
	if (process.env.FIXTURE_FAILURE === "package-read") process.exit(1);
	const manifest = digest(manifestBytes());
	assert.equal(args[1], `oci://${target.split(":")[0]}@${manifest}`);
	const filename = join(
		value("--destination"),
		`agents-anywhere@${manifest.replace(":", "-")}.tgz`,
	);
	copyFileSync(packagePath, filename);
	if (process.env.FIXTURE_FAILURE === "package-validation")
		appendFileSync(filename, "corrupt bytes");
	console.error(`Digest: ${manifest}`);
	process.exit(0);
}

if (command === "oras" && args[0] === "push") {
	assert(args.includes(target));
	const [config, configType] = value("--config").split(":");
	const [archive, layerType] = args.at(-1).split(":");
	const annotations = Object.fromEntries(
		args.flatMap((arg, index) =>
			arg === "--annotation" ? [args[index + 1].split("=")] : [],
		),
	);
	const descriptor = (file, mediaType) => {
		const bytes = readFileSync(file);
		return { mediaType, digest: digest(bytes), size: bytes.length };
	};
	const bytes = Buffer.from(
		JSON.stringify({
			schemaVersion: 2,
			mediaType: "application/vnd.oci.image.manifest.v1+json",
			config: descriptor(config, configType),
			layers: [descriptor(archive, layerType)],
			annotations,
		}),
	);
	published(bytes, archive);
	writeFileSync(value("--export-manifest"), bytes);
	process.exit(0);
}

if (command === "oras" && args[0] === "manifest" && args[1] === "fetch") {
	assert(args.includes(target));
	if (process.env.FIXTURE_FAILURE === "manifest-read") process.exit(1);
	writeFileSync(value("--output"), manifestBytes());
	process.exit(0);
}

assert.fail(`Unexpected fixture command: ${command} ${args[0]}`);
