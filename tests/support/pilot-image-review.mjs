// Disposable public build contexts for image review. No host checkout,
// local .git directory, workstation dependencies or live control input is copied.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";

const kubectlSha256 =
	"29818b6729dc9262b692307470d0558d027725e738be5dd47c760261868a2634";
const helmArchive =
	"9879bf9c471cdecbbee5ee17cf1de1849b0ffd12871ea01f17ede6861d7134f5";
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const run = (cwd, command, args, input) =>
	execFileSync(command, args, {
		cwd,
		input,
		stdio: ["pipe", "pipe", "pipe"],
		maxBuffer: 160 * 1024 * 1024,
		timeout: 120000,
		env: {
			PATH: process.env.PATH,
			HOME: cwd,
			GIT_CONFIG_GLOBAL: "/dev/null",
			GIT_CONFIG_NOSYSTEM: "1",
			GIT_NO_LAZY_FETCH: "1",
			GIT_ALLOW_PROTOCOL: "",
			GIT_TERMINAL_PROMPT: "0",
		},
	});
function write(path, data, mode = 0o644) {
	writeFileSync(path, data, { flag: "wx", mode });
}

function prepare(stage, source) {
	const root = resolve(import.meta.dirname, "../..");
	assert(
		/^[a-f0-9]{40}$/u.test(source) &&
			run(root, "git", ["rev-parse", "HEAD"]).toString().trim() === source,
	);
	process.umask(0o022);
	const archive = run(root, "git", [
		"archive",
		"--format=tar",
		source,
		"--",
		"apps",
		"packages",
		"deploy",
		"migrations",
		"scripts",
		"package.json",
		"pnpm-workspace.yaml",
		"pnpm-lock.yaml",
		"tsconfig.json",
		"turbo.json",
		".node-version",
	]);
	mkdirSync(stage, { mode: 0o700 });
	for (const name of ["pilot-code", "pilot-app", "empty"]) {
		const path = join(stage, name);
		mkdirSync(path, { mode: 0o755 });
		if (name !== "empty") run(path, "tar", ["-xf", "-"], archive);
	}
	const app = join(stage, "pilot-app");
	// No published application or real version is used for this review.
	write(
		join(app, "deploy/ack/pilot-selection.json"),
		JSON.stringify({
			version: `pv1-${"0".repeat(32)}`,
			sha256: hash("synthetic-image-review"),
		}),
	);
	run(app, "git", ["init", "-q", "--template=", "-b", "main"]);
	run(app, "git", ["add", "-f", "--", "."]);
	run(app, "git", [
		"-c",
		"user.name=fixture",
		"-c",
		"user.email=fixture@example.invalid",
		"commit",
		"-qm",
		"synthetic application",
	]);
}

function tools(stage, cache) {
	// Same Linux/amd64 checksums as deploy/ack/install-deploy-tools.sh.
	const kubectl = readFileSync(join(cache, "kubectl"));
	const helm = readFileSync(join(cache, "helm-v3.18.5-linux-amd64.tar.gz"));
	assert(hash(kubectl) === kubectlSha256 && hash(helm) === helmArchive);
	const binary = run(stage, "tar", ["-xzOf", "-", "linux-amd64/helm"], helm);
	const dir = join(stage, "pilot-tools");
	mkdirSync(dir, { mode: 0o755 });
	const ca = run(stage, "openssl", [
		"req",
		"-x509",
		"-newkey",
		"ec",
		"-pkeyopt",
		"ec_paramgen_curve:prime256v1",
		"-nodes",
		"-keyout",
		"/dev/null",
		"-subj",
		"/CN=synthetic-review.invalid",
		"-days",
		"1",
	]);
	const server = "https://synthetic-review.invalid";
	const subjects = {
		custodian: "review",
		installer: "install",
		writer: "writer",
		observer: "observer",
	};
	const groups = Object.fromEntries(
		Object.keys(subjects).map((key) => [key, ["system:authenticated"]]),
	);
	write(join(dir, "kubectl"), kubectl, 0o755);
	write(join(dir, "helm"), binary, 0o755);
	write(join(dir, "ca.crt"), ca);
	write(
		join(dir, "control.json"),
		JSON.stringify({
			clusterUid: "cluster",
			namespaceUid: "materials",
			approvalUid: "approval",
			journalUid: "journal",
			initialTip: {
				sequence: 2,
				sha256: hash("synthetic-initial"),
				originSha256: hash("synthetic-origin"),
			},
			installation: "review",
			server,
			caSha256: hash(ca),
			kubectlSha256,
			subjects,
			groups,
		}),
	);
	write(
		join(dir, "client.json"),
		JSON.stringify({
			apiVersion: "v1",
			kind: "Config",
			"current-context": "control",
			clusters: [
				{
					name: "control",
					cluster: {
						server,
						"certificate-authority-data": ca.toString("base64"),
					},
				},
			],
			contexts: [
				{ name: "control", context: { cluster: "control", user: "control" } },
			],
			users: [
				{
					name: "control",
					user: { tokenFile: "/run/pilot-observation/token" },
				},
			],
		}),
	);
}

if (import.meta.main) {
	try {
		const [action, stage, arg] = process.argv.slice(2);
		assert(
			process.argv.length === 5 &&
				isAbsolute(stage) &&
				realpathSync(dirname(stage)) === dirname(stage) &&
				!stage.startsWith(`${resolve(import.meta.dirname, "../..")}/`),
		);
		if (action === "prepare") prepare(stage, arg);
		else {
			assert(
				action === "tools" && isAbsolute(arg) && realpathSync(stage) === stage,
			);
			tools(stage, arg);
		}
		console.info("PILOT_REVIEW_CONTEXT_READY");
	} catch {
		console.error("PILOT_REVIEW_CONTEXT_INVALID");
		process.exitCode = 1;
	}
}
