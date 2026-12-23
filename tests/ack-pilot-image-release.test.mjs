import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { mount } from "./support/pilot-control-boundary.mjs";
import { fixture } from "./support/pilot-control-fixture.mjs";
import { simulateImageClients } from "./support/pilot-image-boundary.mjs";
import { pilotPublication } from "./support/pilot-publication.mjs";

const { runImageAction } = await import(
	"../deploy/ack/runners/pilot-image-release.ts"
);
const { pilotDigest } = await import("../deploy/ack/pilot-version.ts");
const { resolvePilotRelease } = await import("../deploy/ack/pilot-release.ts");
const { approvalName, journalName } = await import(
	"../deploy/ack/runners/pilot-control.ts"
);
const { requirePublishedImage } = await import(
	"../deploy/ack/runners/pilot-image-binding.ts"
);
const hash = (x) => pilotDigest(JSON.stringify(x));
const encoded = (x) => Buffer.from(JSON.stringify(x)).toString("base64");
const operation = "aaaaaaaa-0000-4000-8000-111111111111";
const original = "77777777-1111-4111-8111-111111111111";
const name = `pilot-image-${operation}`;
function setup(t) {
	const { state, control, objects, journal, approval } = fixture(t);
	state.role = "writer";
	const home = process.env.HOME;
	const repo = join(home, "public");
	const assets = join(home, "assets");
	const directory = join(home, "receipts");
	for (const dir of [repo, assets, directory]) mkdirSync(dir, { mode: 0o700 });
	const write = (key, value) => writeFileSync(join(repo, key), value);
	const git = (...args) =>
		execFileSync("/usr/bin/git", args, {
			cwd: repo,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
			env: {
				PATH: "/usr/bin:/bin",
				GIT_CONFIG_GLOBAL: "/dev/null",
				GIT_CONFIG_NOSYSTEM: "1",
				GIT_ALLOW_PROTOCOL: "",
			},
		}).trim();
	git("init", "-q", "-b", "main", "--template=");
	git(
		"remote",
		"add",
		"origin",
		"https://github.com/AgoraIO-Extensions/agent-infra.git",
	);
	git("config", "user.name", "synthetic");
	git("config", "user.email", "fixture@example.invalid");
	mkdirSync(join(repo, "deploy/ack/runners"), { recursive: true });
	for (const folder of ["apps", "migrations", "scripts", "packages"]) {
		mkdirSync(join(repo, folder));
		write(`${folder}/file`, "source");
	}
	for (const file of [
		"package.json",
		"pnpm-workspace.yaml",
		"tsconfig.json",
		"turbo.json",
		".node-version",
	])
		write(file, "fixture");
	const selection = {
		version: `pv1-${"9".repeat(32)}`,
		sha256: "c".repeat(64),
	};
	write("deploy/ack/pilot-selection.json", JSON.stringify(selection));
	write("pnpm-lock.yaml", "app-lock");
	git("add", ".");
	git("commit", "-qm", "published application");
	const source = git("rev-parse", "HEAD");
	write("pnpm-lock.yaml", "program-lock");
	write("deploy/ack/pilot-deploy.ts", "actual program");
	write("deploy/ack/runners/pilot-execution.Dockerfile", "candidate recipe");
	git("add", ".");
	git("commit", "-qm", "reviewed application ancestor");
	const main = git("rev-parse", "HEAD");
	write("deploy/ack/pilot-deploy.ts", "untrusted local edit");
	write("synthetic-private", "never include");
	const tag = "v1.2.3";
	const { api, receipt } = pilotPublication(source, main, tag);
	const releaseSha256 = hash(resolvePilotRelease(tag, main, api));
	const base = `images.invalid/base@sha256:${"f".repeat(64)}`;
	const repository = "images.invalid/approved/pilot-execution";
	const client = {
		api,
		main,
		source,
		selection,
		base,
		repository,
		builds: 0,
		probes: 0,
		pushes: 0,
		reads: 0,
		mode: "ok",
	};
	simulateImageClients(client);
	const notBefore = Date.now() - 5000;
	const expires = Date.now() + 600000;
	const item = {
		version: selection.version,
		operation: original,
		state: "approved",
		notBefore,
		expires,
		permissions: [],
		content: {
			prefixSha256: "5".repeat(64),
			sha256: selection.sha256,
			scopeSha256: "4".repeat(64),
			planSha256: "5".repeat(64),
			installer: control.subjects.writer,
			scope: { sourceSha: source },
		},
	};
	objects[approvalName].data.record = encoded({
		...approval,
		approvals: [item],
	});
	const owner = { version: selection.version, operation: original };
	const intent = "0".repeat(64);
	for (const event of [
		{ ...owner, state: "reserved" },
		{ ...owner, state: "submitted", intent },
		{ ...owner, state: "observed", intent, uid: "object" },
		{ ...owner, state: "confirmed", intent, uid: "object" },
	]) {
		const text = JSON.stringify({
			sequence: ++journal.sequence,
			sha256: journal.sha256,
			event,
		});
		journal.events.push(text);
		journal.sha256 = pilotDigest(text);
	}
	objects[journalName].data.record = encoded(journal);
	const store = join(assets, "store.tar");
	for (const key of ["kubectl", "helm", "pnpm.tgz", "store.tar"])
		writeFileSync(join(assets, key), key);
	writeFileSync(join(home, "independent", "ca.crt"), "synthetic ca", {
		mode: 0o600,
	});
	mount("github", "synthetic-only");
	for (const role of ["pull", "publish"])
		mount(`pilot-image-${role}.json`, {
			auths: { "images.invalid": { auth: "synthetic-private" } },
		});
	const plan = {
		purpose: "pilot-execution-v1",
		writer: control.subjects.writer,
		writerUid: process.getuid(),
		builderUid: process.getuid(),
		controlSha256: hash(control),
		storeSha256: pilotDigest("store.tar"),
		notBefore,
		expires,
		readUntil: expires + 10000,
		approvalHash: hash(item),
		source: {
			operation,
			original,
			installation: control.installation,
			workflowSha: main,
			sourceSha: source,
			releaseSha256,
			mirrorRun: 321,
			mirrorAttempt: 3,
			mirrorSha256: hash(receipt),
			tag,
			...selection,
		},
		inputs: {
			base,
			repository,
			context: "test-context",
			builder: "isolated",
			checkout: repo,
			assets,
			store,
			directory,
			dockerSha256: pilotDigest("docker"),
			skopeoSha256: pilotDigest("skopeo"),
			kubectlSha256: pilotDigest("kubectl"),
			helmSha256: pilotDigest("helm"),
			pnpmSha256: pilotDigest("pnpm.tgz"),
		},
	};
	mount("publication.json", {
		tag,
		workflowSha: main,
		sourceSha: source,
		original,
		notBefore,
		expires,
		mirrorRun: 321,
		mirrorAttempt: 3,
		directory,
	});
	const save = () => mount(`${name}.json`, plan);
	save();
	const file = (key) => join(directory, operation, key);
	const run = (action) => runImageAction(action, operation);
	const accept = () => {
		const build = JSON.parse(readFileSync(file("built.json")));
		mount(`${name}.transfer.json`, { operation, buildSha256: hash(build) });
		return build;
	};
	return { run, file, client, control, plan, state, save, accept, git };
}

test("real Git exports and a double OCI build bind a single manifest to the release and installer", (t) => {
	const { run, client, file, plan, accept, control } = setup(t);
	assert.equal(run("check"), "PILOT_IMAGE_SOURCE_CONFIRMED");
	assert.equal(run("build"), "PILOT_IMAGE_BUILT");
	assert.equal(client.builds, 2);
	assert.equal(client.probes, 2);
	assert.throws(() => run("build"), /REJECTED/);
	assert.throws(() => run("publish"), /UNCONFIRMED/);
	assert.equal(client.pushes, 0);
	const { artifact } = accept();
	assert.equal(artifact.programSha256, pilotDigest("actual program"));
	assert.equal(
		artifact.workerImage,
		`${client.repository}@sha256:${pilotDigest(client.local["manifest.json"])}`,
	);
	assert.notEqual(artifact.workerImage.split("@")[1], artifact.configDigest);
	client.mode = "lost";
	assert.equal(run("publish"), "PILOT_IMAGE_AVAILABLE");
	assert.throws(() => run("publish"), /UNCONFIRMED/);
	assert.equal(run("reconcile"), "PILOT_IMAGE_CONTENT_PRESENT");
	assert.equal(run("verify"), "PILOT_IMAGE_AVAILABLE");
	assert.equal(client.pushes, 1);
	const receipt = JSON.parse(readFileSync(file(`${name}.verified.json`)));
	const runtime = {
		workerImage: artifact.workerImage,
		programSha256: artifact.programSha256,
		imageOperation: operation,
	};
	const { operation: op, ...source } = plan.source;
	assert.equal(op, operation);
	assert.throws(() => requirePublishedImage(runtime, source, control));
	mount(`${name}.verified.json`, receipt);
	requirePublishedImage(runtime, source, control);
	assert.throws(() =>
		requirePublishedImage(
			runtime,
			{ ...source, sourceSha: client.main },
			control,
		),
	);
	client.mode = "damaged";
	assert.throws(() => run("verify"), /UNCONFIRMED/);
	assert.equal(client.pushes, 1);
});

test("lost, late and incomplete registry results never reissue the original copy", (t) => {
	const { run, client, accept, file } = setup(t);
	run("build");
	accept();
	client.mode = "before";
	assert.throws(() => run("publish"), /UNCONFIRMED/);
	assert.equal(existsSync(file(`${name}.verified.json`)), false);
	assert.throws(() => run("publish"));
	assert.throws(() => run("reconcile"));
	client.remote = client.local;
	assert.equal(run("reconcile"), "PILOT_IMAGE_CONTENT_PRESENT");
	assert.equal(existsSync(file(`${name}.verified.json`)), false);
	assert.equal(client.pushes, 1);
});

test("wrong architecture, index, labels, program, damaged bytes, failed probe and build drift have no publication intent", (t) => {
	for (const mode of [
		"wrong-base",
		"missing-dependency",
		"source-drift",
		"arm",
		"entry",
		"index",
		"damaged",
		"probe",
		"labels",
		"nondeterministic",
	]) {
		const { run, client, file } = setup(t);
		client.mode = mode;
		assert.throws(
			() => run("build"),
			(e) =>
				e.message === "PILOT_IMAGE_REJECTED" &&
				!e.stack.includes("synthetic-private"),
			mode,
		);
		assert.equal(existsSync(file("built.json")), false);
		assert.equal(existsSync(file("publish-intent.json")), false);
		assert.equal(client.pushes, 0);
	}
});

test("forged sources and wrong roles cannot authorize production output", (t) => {
	const { run, plan, state, client, save, git } = setup(t);
	state.role = "installer";
	assert.throws(() => run("check"));
	state.role = "writer";
	client.mode = "unprotected";
	assert.throws(() => run("check"));
	client.mode = "ok";
	for (const value of ["sha256:latest", "images.invalid/base:latest"]) {
		plan.inputs.base = value;
		save();
		assert.throws(() => run("build"));
	}
	plan.inputs.base = client.base;
	plan.inputs.repository = "images.invalid/shared/ci-runner";
	save();
	assert.throws(() => run("build"));
	plan.inputs.repository = client.repository;
	plan.inputs.helmSha256 = "0".repeat(64);
	save();
	assert.throws(() => run("build"));
	git("remote", "set-url", "origin", "https://synthetic-private.invalid/a.git");
	assert.throws(() => run("build"), /REJECTED/);
	assert.equal(client.pushes, 0);
});

test("changed archive, absent pull authority and synthetic review profile stop before a distribution intent", (t) => {
	const { run, client, plan, file, accept, save } = setup(t);
	plan.purpose = "synthetic-image-review";
	save();
	assert.throws(() => run("build"), /REJECTED/);
	plan.purpose = "pilot-execution-v1";
	save();
	run("build");
	accept();
	mount("pilot-image-pull.json", {
		auths: { "another.invalid": { auth: "synthetic-private" } },
	});
	assert.throws(() => run("publish"), /UNCONFIRMED/);
	mount("pilot-image-pull.json", {
		auths: { "images.invalid": { auth: "synthetic-private" } },
	});
	writeFileSync(file("delivery.oci.tar"), "synthetic-private");
	assert.throws(() => run("publish"), /UNCONFIRMED/);
	assert.equal(existsSync(file("publish-intent.json")), false);
	assert.equal(client.pushes, 0);
});
