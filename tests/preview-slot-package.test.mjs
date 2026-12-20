import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { gunzipSync } from "node:zlib";
import { deploymentRepositoryLayout } from "../deploy/ack/deployment-repository-layout.ts";
import {
	packInputs,
	publishInputs,
	readInputs,
} from "../deploy/ack/preview-deployment-inputs.ts";
import { publisher } from "./support/preview-input-publisher.mjs";

const slots = ["p1", "p2", "p3", "p4", "p5"];
const invalid = { message: "PREVIEW_DEPLOY_INPUT_INVALID" };

function fixture(t) {
	const dir = mkdtempSync(join(tmpdir(), "preview-slot-package-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const repo = join(dir, "checkout");
	const root = join(repo, "agent-infra");
	mkdirSync(root, { recursive: true });
	const git = (...args) =>
		execFileSync(
			"git",
			[
				"-C",
				repo,
				"-c",
				"user.name=Fixture",
				"-c",
				"user.email=fixture@example.invalid",
				"-c",
				"core.hooksPath=/dev/null",
				"-c",
				"core.filemode=true",
				...args,
			],
			{ encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
		).trim();
	git("init", "-q");
	const file = (path) => {
		const full = join(root, path);
		mkdirSync(dirname(full), { recursive: true });
		return full;
	};
	const put = (path, text = "{}\n", mode = 0o600) => {
		const full = file(path);
		writeFileSync(full, text);
		chmodSync(full, mode);
	};
	const alias = (path, target) => symlinkSync(target, file(path));
	const snapshot = () => {
		git("add", "-f", ".");
		git("commit", "-qm", "synthetic deployment input");
		return git("rev-parse", "HEAD");
	};
	const declared = new Map();
	for (const slot of slots) {
		const secrets = `.secrets/${slot}`;
		const environment = `environments/${slot}`;
		declared.set(slot, [
			`values-${slot}.yaml`,
			`values-generic-chart-${slot}.yaml`,
			`${environment}/lane.json`,
			`${secrets}/secrets.json`,
			`${environment}/certificate.yaml`,
			`${environment}/directory-source/lib/index.ts`,
			`${environment}/directory-source/fixture-tool`,
			`${secrets}/material/client.pem`,
			`${secrets}/material/credential`,
			`${secrets}/config/api/configuration.mjs`,
			`${secrets}/config/api/helper.ts`,
			`${secrets}/config/worker/configuration.mjs`,
		]);
		for (const path of declared.get(slot))
			put(
				path,
				`fixture:${path}\n`,
				path.endsWith("fixture-tool") || path.endsWith("helper.ts")
					? 0o700
					: 0o600,
			);
		alias(`${secrets}/material/alias.pem`, "client.pem");
		alias(`${secrets}/configured-material`, "material/alias.pem");
		declared
			.get(slot)
			.push(`${secrets}/material/alias.pem`, `${secrets}/configured-material`);
	}
	put("environments/prod/lane.json");
	put("deploy.sh", "ignored root script");
	put("templates/old.yaml", "ignored root template");
	const unpack = (commit, slot) =>
		JSON.parse(gunzipSync(packInputs(repo, commit, slot)));
	return { dir, repo, git, put, file, alias, snapshot, declared, unpack };
}

test("packs five isolated slots with existing inputs, both adapters and in-slot aliases", (t) => {
	const f = fixture(t);
	const commit = f.snapshot();
	const extras = [
		"environments/p1/migrate.sh",
		"environments/p1/commands/admin",
		"environments/p1/templates/chart.yaml",
		"environments/p1/directory-source/templates/old.yml",
		".secrets/p1/material/notes.PY",
		".secrets/p1/material/more/templates/archive/doc.json",
		".secrets/p1/config/api/deeper/helper.mjs",
	];
	for (const path of extras)
		f.put(path, `excluded:${path}\n`, path.endsWith("admin") ? 0o700 : 0o600);
	const noisy = f.snapshot();
	f.put(".secrets/p1/material/client.pem", "uncommitted");
	assert.match(
		f.git("ls-tree", noisy, "--", "agent-infra/environments/p1/commands/admin"),
		/^100755 blob/u,
	);

	const trace = join(f.dir, "git-trace");
	const previous = process.env.GIT_TRACE;
	let files;
	try {
		process.env.GIT_TRACE = trace;
		files = f.unpack(noisy, "p1");
	} finally {
		if (previous === undefined) delete process.env.GIT_TRACE;
		else process.env.GIT_TRACE = previous;
	}
	for (const slot of slots) {
		assert.deepEqual(
			Object.keys(f.unpack(commit, slot)).sort(),
			f.declared.get(slot).sort(),
		);
		assert.deepEqual(
			Object.keys(f.unpack(noisy, slot)).sort(),
			f.declared.get(slot),
		);
	}
	assert.equal(
		Buffer.from(files[".secrets/p1/configured-material"], "base64").toString(),
		"fixture:.secrets/p1/material/client.pem\n",
	);
	const receipt = deploymentRepositoryLayout(f.repo);
	const calls = readFileSync(trace, "utf8");
	for (const path of extras) {
		const object = f.git("rev-parse", `${noisy}:agent-infra/${path}`);
		assert.ok(!calls.includes("cat-file blob " + object), path);
		const templateIndex = path.indexOf("/templates/");
		const reported =
			templateIndex === -1
				? path
				: path.slice(0, templateIndex + "/templates/".length);
		assert.ok(receipt.includes("agent-infra/" + reported), reported);
	}
});

test("material aliases cannot admit excluded paths, including via another link", async (t) => {
	for (const [name, target] of [
		["script", "material/old.sh"],
		["executable", "material/command"],
		["template", "material/templates/archive.json"],
		["through excluded alias", "material/step.py"],
		["through allowed alias", "material/next"],
		["outside slot", "../p2/material/credential"],
		["cycle", "material/cycle"],
	]) {
		await t.test(name, (t) => {
			const f = fixture(t);
			f.put(".secrets/p1/material/old.sh", "synthetic script");
			f.put(".secrets/p1/material/command", "synthetic command", 0o700);
			f.put(".secrets/p1/material/templates/archive.json");
			f.alias(".secrets/p1/material/step.py", "credential");
			f.alias(".secrets/p1/material/next", "command");
			f.alias(".secrets/p1/material/cycle", "../extra");
			f.alias(".secrets/p1/extra", target);
			assert.throws(() => f.unpack(f.snapshot(), "p1"), invalid);
		});
	}
});

test("required files removed by Git mode remain required", (t) => {
	const f = fixture(t);
	f.snapshot();
	f.git("update-index", "--chmod=+x", "agent-infra/environments/p1/lane.json");
	f.git("commit", "-qm", "mode changed only in Git");
	const commit = f.git("rev-parse", "HEAD");
	assert.match(
		f.git("ls-tree", commit, "--", "agent-infra/environments/p1/lane.json"),
		/^100755 blob/u,
	);
	assert.throws(() => f.unpack(commit, "p1"), {
		message: "PREVIEW_SLOT_CONFIGURATION_NOT_READY",
	});
	assert.deepEqual(
		Object.keys(f.unpack(commit, "p2")).sort(),
		f.declared.get("p2").sort(),
	);
});

test("descriptor conflicts are checked against Git names even for excluded files", (t) => {
	const f = fixture(t);
	const reference = "environments/p1/deploy-materials.json";
	f.put(reference, JSON.stringify({ files: { "material/alternate": "text" } }));
	const clean = f.snapshot();
	assert.ok(f.unpack(clean, "p1")[reference]);
	f.put(".secrets/p1/material/alternate", "synthetic conflict", 0o700);
	assert.throws(() => f.unpack(f.snapshot(), "p1"), invalid);
	rmSync(f.file(".secrets/p1/material/alternate"));
	f.put(
		".secrets/p1/material/alternate/script.sh",
		"synthetic conflicting subtree",
	);
	assert.throws(() => f.unpack(f.snapshot(), "p1"), invalid);
});

test("normal p1 publication and consumption omit excluded Git files", (t) => {
	const f = publisher(t, "p1", "deploy");
	const omitted = [
		"environments/p1/old.ts",
		"environments/p1/templates/deployment.yaml",
		".secrets/p1/material/command",
	];
	for (const path of omitted) {
		mkdirSync(dirname(f.file(path)), { recursive: true });
		writeFileSync(f.file(path), "synthetic excluded content");
		if (path.endsWith("/command")) chmodSync(f.file(path), 0o700);
	}
	const commit = f.commit();
	assert.equal(publishInputs(f.env).commit, commit);
	const work = join(f.dir, "consumer");
	mkdirSync(work);
	const installed = readInputs(work, "unused-synthetic-config", commit, f.env);
	for (const path of omitted)
		assert.ok(!existsSync(join(installed, path)), path);
	assert.equal(
		readFileSync(join(installed, ".secrets/p1/same-material"), "utf8"),
		".secrets/p1/material/example",
	);
});
