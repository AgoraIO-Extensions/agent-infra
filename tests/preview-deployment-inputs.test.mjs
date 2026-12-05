import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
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
import { test } from "node:test";
import { rootCertificates } from "node:tls";
import { fileURLToPath } from "node:url";
import { gunzipSync, gzipSync } from "node:zlib";
import { previewPiCheckpointSampleSha256 } from "../deploy/ack/pi-checkpoint-pod-loss.ts";
import {
	piCheckpointSqlKey,
	piCheckpointSqlPath,
} from "../deploy/ack/pi-checkpoint-readonly.ts";
import {
	packInputs,
	publishInputs,
	readInputs,
} from "../deploy/ack/preview-deployment-inputs.ts";
import { resolvePreviewRegistryTarget } from "../deploy/ack/preview-registry-target.ts";

const repository = "AgoraIO-Extensions/agent-infra";
const b64 = (value) => Buffer.from(value).toString("base64");
const cli = fileURLToPath(
	new URL("../deploy/ack/preview-deployment-inputs.ts", import.meta.url),
);
function inputs(t, slots = ["p1"]) {
	const dir = mkdtempSync(join(tmpdir(), "preview-package-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const git = (...args) =>
		execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" }).trim();
	git("init", "-q", "-b", "main");
	const file = (path) => join(dir, "agent-infra", path);
	for (const path of [
		"deploy.sh",
		"values.schema.json",
		".secrets/prod/material/example",
		...slots.flatMap((slot) => [
			`values-${slot}.yaml`,
			`values-generic-chart-${slot}.yaml`,
			`environments/${slot}/lane.json`,
			`.secrets/${slot}/secrets.json`,
			`.secrets/${slot}/material/example`,
		]),
	]) {
		mkdirSync(dirname(file(path)), { recursive: true });
		const lane = /^environments\/(p[1-5])\/lane\.json$/.exec(path);
		writeFileSync(
			file(path),
			lane
				? JSON.stringify({
						environment: lane[1],
						namespace: "agent-infra-preview-" + lane[1],
						images: {
							pullPrefix: "registry.example/project/agent-infra",
							releasePullPrefix:
								"registry.example/project/agent-infra/preview/" + lane[1],
						},
					})
				: path,
		);
	}
	for (const slot of slots)
		symlinkSync("material/example", file(`.secrets/${slot}/same-material`));
	const commit = () => {
		git("add", "-f", "agent-infra");
		git(
			"-c",
			"user.name=Fixture",
			"-c",
			"user.email=f@example.invalid",
			"commit",
			"-qm",
			"fixture",
		);
		return git("rev-parse", "HEAD");
	};
	return { dir, file, commit };
}

function publisher(t, slot, command) {
	const fixture = inputs(t, [...new Set(["p1", "p2", slot])]);
	const { dir } = fixture;
	const bin = join(dir, "fake-bin");
	mkdirSync(bin);
	const git = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
	const remote = "ssh://git@example.invalid/project/config.git";
	writeFileSync(
		join(bin, "git"),
		"#!" +
			process.execPath +
			"\n" +
			`
		const {spawnSync}=require("node:child_process");
		const args=process.argv.slice(2).map(arg=>arg===${JSON.stringify(remote)}?${JSON.stringify("file://" + dir)}:arg);
		const r=spawnSync(${JSON.stringify(git)},args,{stdio:"inherit"});process.exit(r.status ?? 1);
	`,
		{ mode: 0o700 },
	);
	const secretFile = join(dir, "target.json");
	const obj = (name, data) => ({
		type: "Opaque",
		metadata: {
			name,
			namespace: "agent-infra-preview-control",
			resourceVersion: "7",
		},
		data,
	});
	const sourceFile = join(dir, "source.json");
	const sqlName = "p1-pi-checkpoint-readonly";
	const sqlFile = join(dir, "checkpoint-sql.json");
	const reads = join(dir, "secret-reads");
	const writeDedicatedSql = (profile) =>
		writeFileSync(
			sqlFile,
			JSON.stringify(
				obj(sqlName, {
					[piCheckpointSqlKey]: b64(profile),
				}),
			),
		);
	const writeSource = (extra = {}) =>
		writeFileSync(
			sourceFile,
			JSON.stringify(
				obj(`${slot}-input-source`, {
					"helm-repository": b64(remote),
					"helm-deploy-key": b64("fixture"),
					"known-hosts": b64("fixture"),
					...extra,
				}),
			),
		);
	writeSource();
	writeFileSync(secretFile, JSON.stringify(obj(`${slot}-deploy-input`, {})));
	writeFileSync(
		join(bin, "kubectl"),
		"#!" +
			process.execPath +
			"\n" +
			`
		const fs=require("node:fs"),args=process.argv.slice(2), target=${JSON.stringify(secretFile)};
		if(args.includes("get"))fs.appendFileSync(${JSON.stringify(reads)},args[args.indexOf("secret")+1]+"\\n");
		if(args.includes("patch")){
			if(!args.includes(${JSON.stringify(`${slot}-deploy-input`)}))process.exit(1);
			const patch=args[args.indexOf("--patch-file")+1],s=fs.lstatSync(patch);
			if(!s.isFile()||(s.mode&0o777)!==0o600)process.exit(1);
			const v=JSON.parse(fs.readFileSync(patch)),t=JSON.parse(fs.readFileSync(target));
			if(v.metadata.resourceVersion!==t.metadata.resourceVersion)process.exit(1);
			t.data=v.data;fs.writeFileSync(target,JSON.stringify(t));console.log("secret");
		}else if(args.includes(${JSON.stringify(`${slot}-input-source`)})){process.stdout.write(fs.readFileSync(${JSON.stringify(sourceFile)}));}
		else if(args.includes(${JSON.stringify(`${slot}-deploy-input`)})){process.stdout.write(fs.readFileSync(target));}
		else if(args.includes(${JSON.stringify(sqlName)})){process.stdout.write(fs.readFileSync(${JSON.stringify(sqlFile)}));}
		else process.exit(1);
	`,
		{ mode: 0o700 },
	);
	const event = join(dir, "event.json");
	writeFileSync(event, JSON.stringify({ inputs: { command, slot } }));
	const env = {
		PATH: bin + ":" + process.env.PATH,
		RUNNER_TEMP: dir,
		GITHUB_EVENT_PATH: event,
		GITHUB_EVENT_NAME: "workflow_dispatch",
		GITHUB_REPOSITORY: repository,
		GITHUB_REF: "refs/heads/main",
		GITHUB_REF_PROTECTED: "true",
		GITHUB_WORKFLOW_REF:
			repository + "/.github/workflows/deploy-preview.yml@refs/heads/main",
		GITHUB_RUN_ID: "42",
		GITHUB_RUN_ATTEMPT: "2",
		KUBERNETES_OIDC_AUDIENCE: "test",
	};
	return {
		...fixture,
		env,
		event,
		secretFile,
		writeSource,
		writeDedicatedSql,
		reads,
	};
}

test("publisher and consumer use the selected p2 inputs, binding and control Secret", (t) => {
	const { dir, commit, env, event, secretFile, writeSource } = publisher(
		t,
		"p2",
		"deploy",
	);
	const sha = commit();
	writeSource({ "task-acceptance.json": "p2-must-ignore-this" });
	assert.equal(publishInputs(env).commit, sha);
	const saved = readFileSync(secretFile);
	const target = JSON.parse(saved);
	const binding = JSON.parse(
		Buffer.from(target.data["binding.json"], "base64"),
	);
	assert.equal(binding.slot, "p2");
	const consumer = join(dir, "consumer");
	mkdirSync(consumer);
	assert.throws(
		() => readInputs(consumer, "fake", sha, env),
		/PREVIEW_DEPLOY_INPUT_INVALID/u,
	);
	for (const previousSlot of [undefined, "p1", "p3", "prod"]) {
		target.data["binding.json"] = b64(
			JSON.stringify({ ...binding, slot: previousSlot }),
		);
		writeFileSync(secretFile, JSON.stringify(target));
		const error =
			previousSlot === "prod"
				? /PREVIEW_SLOT_INVALID/u
				: /PREVIEW_DEPLOY_INPUT_INVALID/u;
		assert.throws(() => readInputs(consumer, "fake", sha, env, "p2"), error);
		assert.throws(() => publishInputs(env), error);
	}
	writeFileSync(secretFile, saved);
	const unpacked = readInputs(consumer, "fake", sha, env, "p2");
	assert.equal(
		readFileSync(join(unpacked, ".secrets/p2/same-material"), "utf8"),
		".secrets/p2/material/example",
	);
	assert.ok(!existsSync(join(unpacked, ".secrets/p1")));
	assert.ok(!existsSync(join(unpacked, ".secrets/prod")));
	assert.throws(
		() => publishInputs({ ...env, GITHUB_RUN_ATTEMPT: "1" }),
		/PREVIEW_DEPLOY_INPUT_INVALID/u,
	);
	for (const confirmation of ["P2", "p1", ""]) {
		writeFileSync(
			event,
			JSON.stringify({
				inputs: { command: "destroy", slot: "p2", confirm_slot: confirmation },
			}),
		);
		assert.throws(
			() => publishInputs(env),
			/PREVIEW_DESTROY_CONFIRMATION_REQUIRED/u,
		);
	}
	writeFileSync(
		event,
		JSON.stringify({ inputs: { command: "deploy", slot: "prod" } }),
	);
	assert.throws(() => publishInputs(env), /PREVIEW_SLOT_INVALID/u);
	assert.throws(
		() => readInputs(consumer, "fake", sha, env, "p2"),
		/PREVIEW_SLOT_INVALID/u,
	);
	assert.deepEqual(readFileSync(secretFile), saved);
});

test("the protected Prepare resolver hashes the selected lane and rejects a foreign prefix", (t) => {
	const { env, event, secretFile, commit, file } = publisher(t, "p2", "deploy");
	const runner = {
		...env,
		GITHUB_WORKFLOW_REF:
			repository +
			"/.github/workflows/prepare-preview-images.yml@refs/heads/main",
		PREVIEW_SHA: "a".repeat(40),
	};
	writeFileSync(
		event,
		JSON.stringify({
			inputs: { command: "deploy", slot: "p2", source_sha: runner.PREVIEW_SHA },
		}),
	);
	assert.throws(
		() =>
			resolvePreviewRegistryTarget({ ...runner, PREVIEW_SHA: "b".repeat(40) }),
		/PREVIEW_REGISTRY_ORIGIN_INVALID/,
	);
	assert.throws(
		() => resolvePreviewRegistryTarget(env),
		/PREVIEW_REGISTRY_ORIGIN_INVALID/,
	);
	const saved = readFileSync(secretFile);
	commit();
	const binding = resolvePreviewRegistryTarget(runner);
	assert.deepEqual(binding, {
		run: "42",
		attempt: "2",
		slot: "p2",
		sourceSha: runner.PREVIEW_SHA,
		prefixSha256: createHash("sha256")
			.update("registry.example/project/agent-infra/preview/p2")
			.digest("hex"),
	});
	const lanePath = file("environments/p2/lane.json");
	const lane = JSON.parse(readFileSync(lanePath));
	for (const prefix of [
		undefined,
		lane.images.pullPrefix,
		lane.images.pullPrefix + "/preview/p1",
	]) {
		writeFileSync(
			lanePath,
			JSON.stringify({
				...lane,
				images: { ...lane.images, releasePullPrefix: prefix },
			}),
		);
		commit();
		assert.throws(
			() => resolvePreviewRegistryTarget(runner),
			/PREVIEW_SLOT_REGISTRY_NOT_CONFIGURED/,
		);
		assert.throws(
			() => publishInputs(env),
			/PREVIEW_SLOT_REGISTRY_NOT_CONFIGURED/,
		);
		assert.deepEqual(readFileSync(secretFile), saved);
	}
});

function checkSelectedAcceptanceInputs(slot, t) {
	const { dir, file, commit, env, event, secretFile, writeSource } = publisher(
		t,
		slot,
		"accept",
	);
	const oidcKey = "oidc-acceptance.json";
	const taskKey = "task-acceptance.json";
	const oidcPath = `environments/${slot}/${oidcKey}`;
	const taskPath = `.secrets/${slot}/material/${taskKey}`;
	const gitTask = JSON.stringify({ fixture: "git-task" });
	const oidc = JSON.stringify({ fixture: "secret-oidc" });
	const task = JSON.stringify({ fixture: "secret-task" });
	writeFileSync(file(taskPath), gitTask);
	const source = commit();
	const gitFiles = JSON.parse(gunzipSync(packInputs(dir, source, slot)));
	writeSource({
		[oidcKey]: b64(oidc),
		[taskKey]: b64(task),
		[`environments/${slot}/lane.json`]: b64("must-not-override-lane"),
	});
	const cli = fileURLToPath(
		new URL("../deploy/ack/preview-deployment-inputs.ts", import.meta.url),
	);
	const output = join(dir, "github-output");
	assert.equal(
		execFileSync(process.execPath, [cli], {
			env: { ...env, GITHUB_OUTPUT: output },
			encoding: "utf8",
		}),
		"",
	);
	assert.equal(readFileSync(output, "utf8"), `private_sha=${source}\n`);
	const saved = readFileSync(secretFile);
	const target = JSON.parse(saved);
	const packed = Buffer.from(target.data["inputs.gz"], "base64");
	assert.deepEqual(
		JSON.parse(Buffer.from(target.data["binding.json"], "base64")),
		{
			run: env.GITHUB_RUN_ID,
			attempt: env.GITHUB_RUN_ATTEMPT,
			slot,
			commit: source,
			sha256: createHash("sha256").update(packed).digest("hex"),
		},
	);
	assert.deepEqual(JSON.parse(gunzipSync(packed)), {
		...gitFiles,
		[oidcPath]: b64(oidc),
		[taskPath]: b64(task),
	});
	const unpack = (path, runEnv) => {
		const work = join(dir, path);
		mkdirSync(work);
		return readInputs(work, "fake", source, runEnv, slot);
	};
	const root = unpack("accept", env);
	assert.equal(readFileSync(join(root, oidcPath), "utf8"), oidc);
	assert.equal(readFileSync(join(root, taskPath), "utf8"), task);
	assert.throws(
		() => unpack("wrong-attempt", { ...env, GITHUB_RUN_ATTEMPT: "3" }),
		/PREVIEW_DEPLOY_INPUT_INVALID/u,
	);
	assert.deepEqual(readFileSync(secretFile), saved);

	writeSource({ [oidcKey]: b64(oidc) });
	const fallbackEnv = { ...env, GITHUB_RUN_ID: "43" };
	assert.equal(publishInputs(fallbackEnv).commit, source);
	const fallback = unpack("fallback", fallbackEnv);
	assert.equal(readFileSync(join(fallback, oidcPath), "utf8"), oidc);
	assert.equal(readFileSync(join(fallback, taskPath), "utf8"), gitTask);

	writeSource({ [oidcKey]: "not-base64!" });
	writeFileSync(event, JSON.stringify({ inputs: { command: "deploy", slot } }));
	const deployEnv = { ...env, GITHUB_RUN_ID: "44" };
	assert.equal(publishInputs(deployEnv).commit, source);
	const deploy = unpack("deploy", deployEnv);
	assert.equal(readFileSync(join(deploy, taskPath), "utf8"), gitTask);
	assert.equal(existsSync(join(deploy, oidcPath)), false);
}

for (const slot of ["p1", "p2", "p3", "p4", "p5"]) {
	test(`${slot} accept binds both selected Secret inputs and preserves selected Git fallback`, (t) =>
		checkSelectedAcceptanceInputs(slot, t));
}

test("#5013 invalid or oversized p1 accept material is never published or logged", (t) => {
	const { dir, file, commit, env, secretFile, writeSource } = publisher(
		t,
		"p1",
		"accept",
	);
	const marker = "synthetic-private-marker";
	writeFileSync(file(".secrets/p1/material/example"), randomBytes(600 * 1024));
	commit();
	const previous = readFileSync(secretFile);
	const output = join(dir, "github-output");
	for (const extra of [
		{ "oidc-acceptance.json": `!${marker}` },
		{ "task-acceptance.json": b64(`{"${marker}"`) },
		{ "task-acceptance.json": b64("[]") },
		{ "oidc-acceptance.json": b64(Buffer.from([0xff])) },
		{
			"task-acceptance.json": b64(
				JSON.stringify({
					fixture: marker.repeat(300 * 1024),
				}),
			),
		},
		{
			"task-acceptance.json": b64(
				JSON.stringify({
					fixture: b64(randomBytes(490 * 1024)),
				}),
			),
		},
	]) {
		writeSource(extra);
		const result = spawnSync(process.execPath, [cli], {
			env: { ...env, GITHUB_OUTPUT: output },
			encoding: "utf8",
		});
		assert.deepEqual(
			[result.status, result.stdout, result.stderr],
			[1, "", "PREVIEW_INPUT_PUBLICATION_FAILED\n"],
		);
		assert.equal(existsSync(output), false);
		assert.deepEqual(readFileSync(secretFile), previous);
	}

	const conflicting = file("environments/p1/oidc-acceptance.json/existing");
	mkdirSync(dirname(conflicting), { recursive: true });
	writeFileSync(conflicting, "preexisting Git material");
	commit();
	writeSource({ "oidc-acceptance.json": b64("{}") });
	assert.throws(() => publishInputs(env), /PREVIEW_DEPLOY_INPUT_INVALID/u);
	assert.deepEqual(readFileSync(secretFile), previous);
});

test("the consumer receives only p1 files from the bound commit, including schema and in-slot aliases", (t) => {
	const { dir, file, commit } = inputs(t, ["p1", "p2"]);
	const source = commit();
	writeFileSync(file(".secrets/p1/material/example"), "uncommitted");
	const bytes = packInputs(dir, source);
	const files = JSON.parse(gunzipSync(bytes));
	assert.ok(files["values.schema.json"]);
	assert.equal(
		files[".secrets/p1/same-material"],
		files[".secrets/p1/material/example"],
	);
	assert.equal(
		Buffer.from(files[".secrets/p1/same-material"], "base64").toString(),
		".secrets/p1/material/example",
	);
	assert.ok(
		Object.keys(files).every(
			(key) => !key.includes("/prod/") && !key.includes("/p2/"),
		),
	);
	const command = join(dir, "kubectl");
	writeFileSync(command, '#!/bin/sh\ncat "$FAKE_SECRET"\n', { mode: 0o700 });
	const env = {
		PATH: dir + ":" + process.env.PATH,
		FAKE_SECRET: join(dir, "secret.json"),
		GITHUB_EVENT_PATH: join(dir, "event.json"),
		GITHUB_EVENT_NAME: "workflow_dispatch",
		GITHUB_REPOSITORY: repository,
		GITHUB_REF: "refs/heads/main",
		GITHUB_REF_PROTECTED: "true",
		GITHUB_WORKFLOW_REF:
			repository + "/.github/workflows/deploy-preview.yml@refs/heads/main",
		GITHUB_RUN_ID: "42",
		GITHUB_RUN_ATTEMPT: "2",
	};
	writeFileSync(
		env.GITHUB_EVENT_PATH,
		JSON.stringify({ inputs: { command: "deploy" } }),
	);
	const secret = (packed, extra = {}) => {
		const binding = {
			commit: source,
			run: "42",
			attempt: "2",
			sha256: createHash("sha256").update(packed).digest("hex"),
			...extra,
		};
		writeFileSync(
			env.FAKE_SECRET,
			JSON.stringify({
				type: "Opaque",
				metadata: {
					namespace: "agent-infra-preview-control",
					name: "p1-deploy-input",
					resourceVersion: "1",
				},
				data: {
					"inputs.gz": packed.toString("base64"),
					"binding.json": Buffer.from(JSON.stringify(binding)).toString(
						"base64",
					),
				},
			}),
		);
	};
	const work = join(dir, "consumer");
	mkdirSync(work);
	for (const invalid of [
		{ slot: "p2" },
		{ attempt: "1" },
		{ run: "41" },
		{ sha256: "0".repeat(64) },
		{ commit: "f".repeat(40) },
	]) {
		secret(bytes, invalid);
		assert.throws(
			() => readInputs(work, "fake", source, env),
			/PREVIEW_DEPLOY_INPUT_INVALID/u,
		);
		assert.ok(!existsSync(join(work, "agent-infra")));
	}
	secret(bytes);
	const root = readInputs(work, "fake", source, env);
	assert.equal(
		readFileSync(join(root, ".secrets/p1/same-material"), "utf8"),
		".secrets/p1/material/example",
	);
	const invalidWork = join(dir, "invalid");
	mkdirSync(invalidWork);
	for (const path of [
		"../outside",
		".secrets/prod/material/example",
		"environments/p2/lane.json",
	]) {
		secret(gzipSync(JSON.stringify({ ...files, [path]: files["deploy.sh"] })));
		assert.throws(
			() => readInputs(invalidWork, "fake", source, env),
			/PREVIEW_DEPLOY_INPUT_INVALID/u,
		);
		assert.ok(!existsSync(join(invalidWork, "agent-infra")));
	}
	assert.ok(!existsSync(join(invalidWork, "outside")));
});

test("a p1 alias pointing outside the slot fails before publication", (t) => {
	const { dir, file, commit } = inputs(t);
	symlinkSync("../prod/material/example", file(".secrets/p1/outside"));
	assert.throws(
		() => packInputs(dir, commit()),
		/PREVIEW_DEPLOY_INPUT_INVALID/u,
	);
});

test("each configured slot packs its own values and material and rejects absent inputs", (t) => {
	const slots = ["p1", "p2", "p3", "p4", "p5"];
	const { dir, file, commit } = inputs(t, slots);
	const source = commit();
	for (const slot of slots) {
		const files = JSON.parse(gunzipSync(packInputs(dir, source, slot)));
		assert.deepEqual(
			Object.keys(files).sort(),
			[
				"deploy.sh",
				"values.schema.json",
				`values-${slot}.yaml`,
				`values-generic-chart-${slot}.yaml`,
				`environments/${slot}/lane.json`,
				`.secrets/${slot}/secrets.json`,
				`.secrets/${slot}/material/example`,
				`.secrets/${slot}/same-material`,
			].sort(),
		);
	}
	rmSync(file("values-generic-chart-p3.yaml"));
	assert.throws(
		() => packInputs(dir, commit(), "p3"),
		/PREVIEW_DEPLOY_INPUT_INVALID/u,
	);
});

test("p1 publishing and Registry setup only read shared objects even when dedicated SQL credentials exist", (t) => {
	const {
		dir,
		commit,
		env,
		event,
		secretFile,
		writeSource,
		writeDedicatedSql,
		reads,
	} = publisher(t, "p1", "accept");
	const source = commit();
	const applicationId = "acceptance-app";
	const uid = (suffix) => "00000000-0000-4000-8000-00000000000" + suffix;
	const material = {
		piCheckpointPodLoss: {
			applicationId,
			expiresAt: Date.now() + 5 * 60_000,
			databaseSecret: { uid: uid("5"), resourceVersion: "7" },
			binding: {
				namespaceUid: uid("1"),
				sessionId: uid("2"),
				podUid: uid("3"),
				sandboxId: uid("4"),
				agentId: "fixture-pi",
				actorId: applicationId,
				executionId: "fixture-execution",
				sessionGeneration: 1,
				resourceFence: 1,
				sourceSha: "a".repeat(40),
				revision: 1,
				hostImageDigest: "sha256:" + "b".repeat(64),
				sequence: 3,
				baseSequence: 1,
				boundary: "midturn",
			},
		},
	};
	const profile = JSON.stringify({
		schemaVersion: 1,
		host: "agent-infra-postgres.agent-infra-preview-p1.svc",
		port: 5432,
		database: "platform",
		user: "readonly_fixture",
		password: "synthetic-fixture",
		caCertificate: rootCertificates[0],
	});
	const digest = previewPiCheckpointSampleSha256(material);
	const checkpointEnv = {
		...env,
		GITHUB_RUN_ID: "46",
		GITHUB_RUN_ATTEMPT: "1",
	};
	const trusted = {
		command: "accept",
		slot: "p1",
		pi_checkpoint_sample_sha256: digest,
	};
	const sampleInput = { "task-acceptance.json": b64(JSON.stringify(material)) };
	const select = (inputs) => writeFileSync(event, JSON.stringify({ inputs }));
	const setSource = (extra = {}) => writeSource({ ...sampleInput, ...extra });
	const archiveFiles = () =>
		JSON.parse(
			gunzipSync(
				Buffer.from(
					JSON.parse(readFileSync(secretFile)).data["inputs.gz"],
					"base64",
				),
			),
		);
	const unpack = (label, runEnv) => {
		const work = join(dir, label);
		mkdirSync(work);
		return readInputs(work, "fake", source, runEnv);
	};
	writeDedicatedSql(profile);
	setSource();
	assert.equal(publishInputs(env).commit, source);
	assert.equal(archiveFiles()[piCheckpointSqlPath], undefined);
	assert.equal(
		existsSync(join(unpack("ordinary", env), piCheckpointSqlPath)),
		false,
	);
	select({ command: "accept", slot: "p1" });
	writeSource({
		"task-acceptance.json": b64(
			JSON.stringify({ ...material, recheck: { run: "40", attempt: "1" } }),
		),
	});
	assert.equal(publishInputs({ ...env, GITHUB_RUN_ID: "43" }).commit, source);
	select({ command: "destroy", slot: "p1", confirm_slot: "p1" });
	assert.equal(publishInputs({ ...env, GITHUB_RUN_ID: "44" }).commit, source);
	setSource();
	select({ command: "deploy", slot: "p1", source_sha: source });
	const deploy = { ...env, GITHUB_RUN_ID: "45" };
	assert.equal(publishInputs(deploy).commit, source);
	assert.equal(
		resolvePreviewRegistryTarget({
			...deploy,
			PREVIEW_SHA: source,
			GITHUB_WORKFLOW_REF:
				repository +
				"/.github/workflows/prepare-preview-images.yml@refs/heads/main",
		}).sourceSha,
		source,
	);
	const original = readFileSync(secretFile);
	select({ ...trusted, pi_checkpoint_sample_sha256: "f".repeat(64) });
	assert.throws(
		() => publishInputs(checkpointEnv),
		/ACCEPTANCE_SAMPLE_MISMATCH/,
	);
	assert.deepEqual(readFileSync(secretFile), original);
	select(trusted);
	assert.equal(publishInputs(checkpointEnv).commit, source);
	const root = unpack("selected", checkpointEnv);
	assert.equal(existsSync(join(root, piCheckpointSqlPath)), false);
	assert.deepEqual(
		JSON.parse(
			readFileSync(
				join(root, ".secrets/p1/material/task-acceptance.json"),
				"utf8",
			),
		),
		material,
	);
	assert.equal(archiveFiles()[piCheckpointSqlPath], undefined);
	assert.deepEqual(
		new Set(readFileSync(reads, "utf8").trim().split("\n")),
		new Set(["p1-input-source", "p1-deploy-input"]),
	);
	const selected = readFileSync(secretFile);
	assert.throws(
		() => publishInputs({ ...checkpointEnv, GITHUB_RUN_ATTEMPT: "2" }),
		/DISPATCH_SELECTION_INVALID/,
	);
	select({ command: "accept", slot: "p1" });
	assert.throws(
		() => unpack("no-selection", checkpointEnv),
		/PREVIEW_DEPLOY_INPUT_INVALID/,
	);
	assert.deepEqual(readFileSync(secretFile), selected);
	select(trusted);
	const old = JSON.parse(selected);
	const formerArchive = gzipSync(
		JSON.stringify({ ...archiveFiles(), [piCheckpointSqlPath]: b64(profile) }),
	);
	const binding = JSON.parse(Buffer.from(old.data["binding.json"], "base64"));
	old.data["inputs.gz"] = b64(formerArchive);
	old.data["binding.json"] = b64(
		JSON.stringify({
			...binding,
			sha256: createHash("sha256").update(formerArchive).digest("hex"),
		}),
	);
	writeFileSync(secretFile, JSON.stringify(old));
	assert.throws(
		() => unpack("old-shared-archive", checkpointEnv),
		/PREVIEW_DEPLOY_INPUT_INVALID/,
	);
});
