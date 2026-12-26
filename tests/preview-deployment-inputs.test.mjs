import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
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
import { parse, parseAllDocuments } from "yaml";
import { appSourceExports } from "../deploy/ack/app-executor.ts";
import { previewPiCheckpointSampleSha256 } from "../deploy/ack/pi-checkpoint-pod-loss.ts";
import { piCheckpointSqlPath } from "../deploy/ack/pi-checkpoint-readonly.ts";
import { browserSiteAdmissionName } from "../deploy/ack/preview-browser-acceptance-site.ts";
import { browserOperatorKeyIdentity } from "../deploy/ack/preview-browser-operator.ts";
import {
	configurationArchiveBytes,
	configurationVersionBytes,
	decodePreviewConfigurationPackage,
	encodePreviewConfigurationPackage,
	previewConfigurationArchivePath,
	previewConfigurationPackageBinding,
	previewConfigurationVersionPath,
} from "../deploy/ack/preview-configuration-package.ts";
import {
	networkPolicyEnvironment,
	verifyPreviewEvidenceNamespace,
} from "../deploy/ack/preview-deploy.ts";
import {
	projectPreviewDeployMaterials,
	provisionPreviewDeployMaterials,
} from "../deploy/ack/preview-deploy-materials.ts";
import {
	checkBrowserSiteBeforeImages,
	packInputs,
	publishInputs,
	readInputs,
	readPreviewRegistryBinding,
} from "../deploy/ack/preview-deployment-inputs.ts";
import {
	verifyPreviewMaterialProjection,
	verifyPreviewSlotMaterial,
} from "../deploy/ack/preview-material.ts";
import {
	createPreviewOrdinaryDiff,
	ordinaryPackageSnapshot,
	previewOrdinaryDiffPath,
	previewOrdinaryReclaimAnnotation,
} from "../deploy/ack/preview-ordinary-diff.ts";
import {
	p3Application,
	p3Deadline,
} from "../deploy/ack/preview-p3-sequence.ts";
import { resolvePreviewRegistryTarget } from "../deploy/ack/preview-registry-target.ts";
import { renderPreviewValues } from "../deploy/ack/preview-render-values.ts";
import { previewOidcEvidence } from "../deploy/ack/preview-task-evidence.ts";
import { networkPolicyDeploymentConfig } from "./support/networkpolicy-evidence.mjs";
import { approvedBytes } from "./support/p3-preview-release.mjs";
import {
	fixtureClusterUid,
	fixtureNamespaceUid,
	inputs,
	publisher,
} from "./support/preview-input-publisher.mjs";

const repository = "AgoraIO-Extensions/agent-infra";
const b64 = (value) => Buffer.from(value).toString("base64");
const cli = fileURLToPath(
	new URL("../deploy/ack/preview-deployment-inputs.ts", import.meta.url),
);
const writer = fileURLToPath(
	new URL("../deploy/ack/preview-deploy.ts", import.meta.url),
);
// #5506: App source scripts that export every function the dispatch commit calls (one line each).
const appScriptBodies = Object.fromEntries(
	Object.entries(appSourceExports).map(([script, names]) => [
		script,
		names.map((name) => `export function ${name}() {}`).join(" "),
	]),
);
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
	assert.equal(existsSync(join(unpacked, ".secrets/p2/same-material")), false);
	assert.equal(
		existsSync(join(unpacked, "environments/p2/deploy-materials.json")),
		true,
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

test("publisher and consumer bind recovery to its exact dispatch, target and public source", (t) => {
	const { dir, commit, env, event } = publisher(t, "p2", "deploy");
	const privateSha = commit();
	const executor = { ...env, GITHUB_SHA: "a".repeat(40) };
	const inputs = {
		command: "deploy",
		slot: "p2",
		branch: "topic/recovery",
		source_sha: "b".repeat(40),
		recovery_target: `${fixtureNamespaceUid}/${fixtureClusterUid}/1234`,
	};
	const dispatch = (values) =>
		writeFileSync(event, JSON.stringify({ inputs: values }));
	dispatch(inputs);
	assert.equal(publishInputs(executor).commit, privateSha);
	const unpack = () =>
		readInputs(
			mkdtempSync(join(dir, "consumer-")),
			"fake",
			privateSha,
			executor,
			"p2",
		);
	assert.doesNotThrow(unpack);
	for (const change of [
		{ recovery_target: undefined },
		{ recovery_target: `${fixtureNamespaceUid}/${fixtureClusterUid}/1235` },
		{ branch: "topic/other" },
		{ source_sha: "c".repeat(40) },
	]) {
		dispatch({ ...inputs, ...change });
		assert.throws(unpack, /PREVIEW_DEPLOY_INPUT_INVALID/u);
		assert.throws(
			() => publishInputs(executor),
			/PREVIEW_DEPLOY_INPUT_INVALID/u,
		);
	}
});

test("#5506 recovery inputs bind to the running dispatch commit, not an inherited dispatch SHA", (t) => {
	const { dir, commit, env, event } = publisher(t, "p2", "deploy");
	const privateSha = commit();
	const dispatch = "a".repeat(40);
	writeFileSync(
		event,
		JSON.stringify({
			inputs: {
				command: "deploy",
				slot: "p2",
				branch: "topic/recovery",
				source_sha: "b".repeat(40),
				recovery_target: `${fixtureNamespaceUid}/${fixtureClusterUid}/1234`,
			},
		}),
	);
	assert.equal(
		publishInputs({ ...env, GITHUB_SHA: dispatch }).commit,
		privateSha,
	);
	const unpack = (executor) =>
		readInputs(
			mkdtempSync(join(dir, "consumer-")),
			"fake",
			privateSha,
			executor,
			"p2",
		);
	assert.doesNotThrow(() => unpack({ ...env, GITHUB_SHA: dispatch }));
	const appSource = { ...env, GITHUB_SHA: "f".repeat(40) };
	assert.throws(
		() => unpack({ ...appSource, AGENT_INFRA_DISPATCH_SHA: dispatch }),
		/PREVIEW_DEPLOY_INPUT_INVALID/u,
	);
	assert.throws(() => unpack(appSource), /PREVIEW_DEPLOY_INPUT_INVALID/u);
});

const diagnosticMarker = "synthetic-private-registry-diagnostic";

function assertCliFailure(result, diagnostic) {
	assert.equal(result.error, undefined);
	assert.equal(result.signal, null);
	assert.equal(result.status, 1);
	assert.equal(result.stdout, "");
	assert.equal(result.stderr, diagnostic + "\n");
}

for (const [name, stderr, expected] of [
	[
		"denied input",
		"Error from server (Forbidden):",
		"stage=input reason=KUBERNETES_READ_DENIED",
	],
	[
		"OIDC failure",
		"github-oidc-credential: OIDC token request failed",
		"stage=identity reason=KUBERNETES_AUTHENTICATION_FAILED",
	],
	[
		"OIDC timeout",
		"github-oidc-credential: The operation was aborted due to timeout",
		"stage=identity reason=OIDC_CREDENTIAL_TIMEOUT",
	],
	[
		"API authentication",
		"Error from server (Unauthorized):",
		"stage=identity reason=KUBERNETES_AUTHENTICATION_FAILED",
	],
	[
		"input timeout",
		"Unable to connect to the server: context deadline exceeded",
		"stage=input reason=KUBERNETES_READ_TIMEOUT",
	],
	[
		"unrecognized input failure",
		"PREVIEW_SYNTHETIC_STDERR",
		"stage=input reason=KUBERNETES_INPUT_READ_FAILED",
	],
]) {
	test(`the Registry target CLI reports ${name} without leaking process output`, (t) => {
		const fixture = registryTargetFixture(t);
		writeFileSync(
			join(fixture.dir, "fake-bin", "kubectl"),
			`#!/bin/sh
printf '%s\\n' '${diagnosticMarker}'
printf '%s\\n' '${stderr} ${diagnosticMarker}' >&2
exit 1
`,
		);
		assertCliFailure(
			fixture.invoke(),
			"PREVIEW_REGISTRY_TARGET_FAILED " + expected,
		);
		fixture.assertCleanFailure();
	});
}

test("the Registry target CLI classifies invalid Secret responses after a successful read", (t) => {
	const fixture = registryTargetFixture(t);
	const kubectl = join(fixture.dir, "fake-bin", "kubectl");
	for (const output of [
		`{ "${diagnosticMarker}"`,
		"null",
		JSON.stringify({
			type: "Opaque",
			metadata: {
				namespace: "agent-infra-preview-control",
				name: diagnosticMarker,
				resourceVersion: "7",
			},
			data: {},
		}),
	]) {
		writeFileSync(
			kubectl,
			`#!/bin/sh
printf '%s\\n' '${output}'
printf '%s\\n' '${diagnosticMarker}' >&2
`,
		);
		assertCliFailure(
			fixture.invoke(),
			"PREVIEW_REGISTRY_TARGET_FAILED stage=input reason=KUBERNETES_INPUT_INVALID",
		);
		assert.equal(existsSync(fixture.requests), false);
		fixture.assertCleanFailure();
	}
});

test("the Registry target CLI reports kubeconfig preparation and rejects malformed protected provenance", (t) => {
	const fixture = registryTargetFixture(t);
	assertCliFailure(
		fixture.invoke({ KUBERNETES_OIDC_AUDIENCE: "!" + diagnosticMarker }),
		"PREVIEW_REGISTRY_TARGET_FAILED stage=identity reason=KUBECONFIG_PREPARATION_FAILED",
	);
	assertCliFailure(
		fixture.invoke({ PREVIEW_SHA: "b".repeat(40) }),
		"PREVIEW_REGISTRY_TARGET_FAILED stage=source reason=PREVIEW_REGISTRY_ORIGIN_INVALID",
	);
	writeFileSync(fixture.event, `{ "${diagnosticMarker}"`);
	assertCliFailure(fixture.invoke(), "PREVIEW_REGISTRY_TARGET_UNAVAILABLE");
	assert.equal(existsSync(fixture.kubeRequests), false);
	fixture.assertCleanFailure();
});

for (const [command, reason] of [
	["ls-remote", "PRIVATE_MAIN_READ_FAILED"],
	["archive", "PRIVATE_ARCHIVE_READ_FAILED"],
]) {
	test(`the Registry target CLI diagnoses failed private Git ${command} and removes temporary SSH material`, (t) => {
		const fixture = registryTargetFixture(t);
		const git = join(fixture.dir, "fake-bin", "git");
		renameSync(git, git + "-fixture");
		writeFileSync(
			git,
			`#!/bin/sh
if [ "$1" = "${command}" ]; then
	printf '%s\\n' '${diagnosticMarker}'
	printf '%s\\n' '${diagnosticMarker}' >&2
	exit 128
fi
exec "$0-fixture" "$@"
`,
			{ mode: 0o700 },
		);
		assertCliFailure(
			fixture.invoke(),
			"PREVIEW_REGISTRY_TARGET_FAILED stage=private_git reason=" + reason,
		);
		fixture.assertCleanFailure();
	});
}

test("the Registry target CLI rejects a malformed lane and detects private main drift", (t) => {
	const fixture = registryTargetFixture(t);
	const lane = fixture.file("environments/p2/lane.json");
	const original = readFileSync(lane);
	writeFileSync(lane, `{ "${diagnosticMarker}"`);
	fixture.commit();
	assertCliFailure(
		fixture.invoke(),
		"PREVIEW_REGISTRY_TARGET_FAILED stage=binding reason=PREVIEW_SLOT_REGISTRY_NOT_CONFIGURED",
	);
	fixture.assertCleanFailure();
	writeFileSync(lane, original);
	fixture.commit();
	privateMainMove(fixture, {
		on: "ls-remote",
		at: 2,
		path: "environments/p2/notes.txt",
	});
	assertCliFailure(
		fixture.invoke(),
		"PREVIEW_REGISTRY_TARGET_FAILED stage=source reason=PREVIEW_PRIVATE_MAIN_MOVED",
	);
	fixture.assertCleanFailure();
});

test("the Registry target CLI keeps the artifact contract and removes temporary SSH material on success", (t) => {
	const fixture = registryTargetFixture(t);
	const result = fixture.invoke();
	assert.equal(result.status, 0, result.stderr);
	assert.equal(result.stdout, "");
	assert.equal(result.stderr, "");
	assert.deepEqual(JSON.parse(readFileSync(fixture.artifact, "utf8")), {
		run: "42",
		attempt: "2",
		slot: "p2",
		sourceSha: fixture.env.PREVIEW_SHA,
		prefixSha256: createHash("sha256")
			.update("registry.example/project/agent-infra/preview/p2")
			.digest("hex"),
	});
	fixture.assertCleanWork();
});

function registryTargetFixture(t) {
	const fixture = publisher(t, "p2", "deploy");
	fixture.commit();
	const env = {
		...fixture.env,
		GITHUB_WORKFLOW_REF:
			repository +
			"/.github/workflows/prepare-preview-images.yml@refs/heads/main",
		PREVIEW_SHA: "a".repeat(40),
	};
	writeFileSync(
		fixture.event,
		JSON.stringify({
			inputs: { slot: "p2", source_sha: env.PREVIEW_SHA },
		}),
	);
	const artifact = join(fixture.dir, "preview-registry-target.json");
	const cli = new URL(
		"../deploy/ack/preview-registry-target.ts",
		import.meta.url,
	);
	return {
		...fixture,
		env,
		artifact,
		invoke: (overrides = {}) =>
			spawnSync(process.execPath, [fileURLToPath(cli)], {
				env: { ...env, ...overrides },
				encoding: "utf8",
				timeout: 20_000,
			}),
		assertCleanFailure() {
			assert.equal(existsSync(artifact), false);
			this.assertCleanWork();
		},
		assertCleanWork() {
			assert.equal(
				readdirSync(fixture.dir).some((name) =>
					name.startsWith("preview-registry-target-"),
				),
				false,
			);
		},
	};
}

test("the protected Prepare resolver hashes the selected lane and rejects a foreign prefix", (t) => {
	const { env, event, secretFile, commit, file, requests } = publisher(
		t,
		"p2",
		"deploy",
	);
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
	const calls = readFileSync(requests, "utf8")
		.trim()
		.split("\n")
		.map(JSON.parse);
	assert.equal(
		calls.some((args) => args[0] === "clone"),
		false,
	);
	assert.deepEqual(
		calls.filter((args) => args[0] === "archive").map((args) => args.at(-1)),
		[":(literal)agent-infra/environments/p2/lane.json"],
	);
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
	if (slot !== "p1") {
		delete gitFiles[taskPath];
		delete gitFiles[`environments/${slot}/deploy-materials.json`];
		delete gitFiles[`.secrets/${slot}/evidence.json`];
		delete gitFiles[`.secrets/${slot}/material/example`];
		delete gitFiles[`.secrets/${slot}/same-material`];
	}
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
	assert.match(
		readFileSync(output, "utf8"),
		slot === "p3"
			? new RegExp(
					`^private_sha=${source}\\nconfiguration_version=[a-f0-9-]+\\n$`,
				)
			: new RegExp(`^private_sha=${source}\\n$`),
	);
	const saved = readFileSync(secretFile);
	const target = JSON.parse(saved);
	const packed = Buffer.from(target.data["inputs.gz"], "base64");
	const binding = JSON.parse(
		Buffer.from(target.data["binding.json"], "base64"),
	);
	assert.deepEqual(binding, {
		run: env.GITHUB_RUN_ID,
		attempt: env.GITHUB_RUN_ATTEMPT,
		slot,
		commit: source,
		sha256: createHash("sha256").update(packed).digest("hex"),
		...(slot === "p3"
			? {
					configurationVersion: binding.configurationVersion,
					configurationSha256: binding.configurationSha256,
				}
			: {}),
	});
	const unpackedFiles = JSON.parse(gunzipSync(packed));
	if (slot === "p3") {
		for (const path of Object.keys(gitFiles))
			if (!path.includes("lane.json"))
				assert.equal(unpackedFiles[path], gitFiles[path], path);
		assert.match(
			unpackedFiles["environments/p3/configuration-version.json"],
			/^[A-Za-z0-9+/=]+$/u,
		);
		assert.match(
			unpackedFiles["environments/p3/configuration-package.json"],
			/^[A-Za-z0-9+/=]+$/u,
		);
	} else
		assert.deepEqual(unpackedFiles, {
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
	if (slot === "p1") {
		assert.equal(publishInputs(fallbackEnv).commit, source);
		const fallback = unpack("fallback", fallbackEnv);
		assert.equal(readFileSync(join(fallback, oidcPath), "utf8"), oidc);
		assert.equal(readFileSync(join(fallback, taskPath), "utf8"), gitTask);
	} else {
		assert.throws(
			() => publishInputs(fallbackEnv),
			/PREVIEW_SLOT_CONFIGURATION_NOT_READY/,
		);
		assert.deepEqual(readFileSync(secretFile), saved);
		const cert = JSON.parse(
			readFileSync(join(root, `environments/${slot}/certificate.json`)),
		);
		assert.equal(cert.publicOrigin, `https://${slot}.example.test`);
	}

	writeSource({ [oidcKey]: "not-base64!" });
	writeFileSync(event, JSON.stringify({ inputs: { command: "deploy", slot } }));
	const deployEnv = { ...env, GITHUB_RUN_ID: "44" };
	if (slot === "p3")
		deployEnv.PREVIEW_SITE_PRECHECK = checkBrowserSiteBeforeImages(deployEnv);
	assert.equal(publishInputs(deployEnv).commit, source);
	const deploy = unpack("deploy", deployEnv);
	if (slot === "p1")
		assert.equal(readFileSync(join(deploy, taskPath), "utf8"), gitTask);
	else assert.equal(existsSync(join(deploy, taskPath)), false);
	assert.equal(existsSync(join(deploy, oidcPath)), false);
	if (slot === "p3") {
		const evidencePath = file(`.secrets/${slot}/evidence.json`);
		const evidence = JSON.parse(readFileSync(evidencePath, "utf8"));
		delete evidence.namespace.platformAgentAdmissionSha256;
		writeFileSync(evidencePath, JSON.stringify(evidence));
		commit();
		const deployed = readFileSync(secretFile);
		const after = { ...deployEnv, GITHUB_RUN_ID: "45" };
		after.PREVIEW_SITE_PRECHECK = checkBrowserSiteBeforeImages(after);
		assert.throws(() => publishInputs(after), {
			code: "EVIDENCE_INVALID",
		});
		assert.deepEqual(readFileSync(secretFile), deployed);
	}
}

for (const slot of ["p1", "p2", "p3", "p4", "p5"]) {
	test(`${slot} accept binds both selected Secret inputs and keeps historical p1 Git fallback`, (t) =>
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

test("the consumer receives only protected p1 values and in-slot material aliases from the bound commit", (t) => {
	const { dir, file, commit } = inputs(t, ["p1", "p2"]);
	const source = commit();
	writeFileSync(file(".secrets/p1/material/example"), "uncommitted");
	const bytes = packInputs(dir, source);
	const files = JSON.parse(gunzipSync(bytes));
	assert.equal(files["deploy.sh"], undefined);
	assert.equal(files["values.schema.json"], undefined);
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
		secret(
			gzipSync(JSON.stringify({ ...files, [path]: files["values-p1.yaml"] })),
		);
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
		/PREVIEW_SLOT_CONFIGURATION_NOT_READY/u,
	);
});

for (const scenario of ["missing", "omitted", "committed"]) {
	test(`p2 publication rejects ${scenario} protected material before reading its bytes or touching the delivery Secret`, (t) => {
		const f = publisher(t, "p2", "deploy");
		const descriptor = f.file("environments/p2/deploy-materials.json");
		const material = ".secrets/p2/material/oidc-client-secret";
		writeFileSync(f.file(material), "synthetic confidential canary");
		if (scenario === "missing") rmSync(descriptor);
		if (scenario === "omitted") {
			const approved = JSON.parse(readFileSync(descriptor));
			delete approved.files["material/oidc-client-secret"];
			writeFileSync(descriptor, JSON.stringify(approved));
		}
		f.commit();
		const saved = readFileSync(f.secretFile);
		assert.throws(
			() => publishInputs(f.env),
			/PREVIEW_(DEPLOY_INPUT_INVALID|SLOT_CONFIGURATION_NOT_READY)/,
		);
		const calls = readFileSync(f.requests, "utf8")
			.trim()
			.split("\n")
			.map(JSON.parse);
		assert.equal(
			calls.some((args) => args[0] === "clone"),
			false,
		);
		const probe = calls.filter(
			(args) =>
				args[0] === "archive" &&
				args.includes(":(literal)agent-infra/" + material),
		);
		assert.equal(probe.length, scenario === "committed" ? 1 : 0);
		assert.ok(
			probe.every((args) =>
				args.includes(":(exclude,literal)agent-infra/" + material),
			),
		);
		assert.ok(
			readFileSync(f.kubeRequests, "utf8")
				.split("\n")
				.every(
					(line) =>
						!line.includes("p2-deploy-input") &&
						!line.includes("p2-deploy-material-source"),
				),
		);
		assert.deepEqual(readFileSync(f.secretFile), saved);
	});
}

function namespacePublisherCli(t, slot = "p3") {
	const fixture = publisher(t, slot, "prepare-namespace");
	const lane = fixture.file(`environments/${slot}/lane.json`);
	writeFileSync(
		lane,
		JSON.stringify({
			...JSON.parse(readFileSync(lane)),
			release: "agent-infra",
		}),
	);
	const commit = fixture.commit();
	const output = join(fixture.dir, "github-output");
	const invoke = (extra = {}) =>
		spawnSync(process.execPath, [cli], {
			env: { ...fixture.env, GITHUB_OUTPUT: output, ...extra },
			encoding: "utf8",
		});
	const assertClean = () => {
		assert.ok(
			!readdirSync(fixture.dir).some((file) =>
				file.startsWith("preview-inputs-"),
			),
		);
		assert.equal(existsSync(fixture.namespaceFile), false);
	};
	const assertFailure = (result, diagnostic = "") => {
		assertCliFailure(result, "PREVIEW_INPUT_PUBLICATION_FAILED" + diagnostic);
		assert.equal(existsSync(output), false);
		assertClean();
	};
	return {
		...fixture,
		privateSha: commit,
		invoke,
		output,
		assertClean,
		assertFailure,
	};
}

function p3SourceCheck(t) {
	const f = namespacePublisherCli(t);
	const output = join(f.dir, "source-check-output");
	const executor = "a".repeat(40);
	const source = "b".repeat(40);
	const inputs = {
		command: "check-input-source",
		slot: "p3",
		branch: "main",
		source_sha: source,
	};
	const binding = createHash("sha256")
		.update(
			JSON.stringify([
				"42",
				"1",
				executor,
				"check-input-source",
				"p3",
				"main",
				source,
			]),
		)
		.digest("hex");
	const env = {
		...f.env,
		GITHUB_SHA: executor,
		EXECUTOR_SOURCE_SHA: executor,
		GITHUB_RUN_ATTEMPT: "1",
		GITHUB_OUTPUT: output,
		PREVIEW_INPUT_SOURCE_CHECK: binding,
	};
	const invoke = (
		inputOverrides = {},
		envOverrides = {},
		args = ["check-input-source"],
		preload = [],
		launch = spawnSync,
	) => {
		writeFileSync(
			f.event,
			JSON.stringify({ inputs: { ...inputs, ...inputOverrides } }),
		);
		return launch(process.execPath, [...preload, cli, ...args], {
			env: { ...env, ...envOverrides },
			encoding: "utf8",
			cwd: f.dir,
		});
	};
	return { ...f, output, invoke, env };
}

test("p3 binds the pre-image check to the version and package even when there is no browser site", (t) => {
	const f = publisher(t, "p3", "deploy");
	f.commit();
	const check = checkBrowserSiteBeforeImages(f.env);
	const identity = { run: "42", attempt: "2" };
	const registry = () => readPreviewRegistryBinding("p3", f.env, identity);
	const first = registry();
	assert.equal(
		check,
		`42/2/none~${first.configurationVersion}~${first.configurationSha256}`,
	);
	assert.throws(() => publishInputs(f.env), /PREVIEW_BROWSER_SITE_INVALID/u);
	assert.throws(
		() => publishInputs({ ...f.env, PREVIEW_SITE_PRECHECK: "42/2/none" }),
		/PREVIEW_BROWSER_SITE_INVALID/u,
	);
	tamperSource(f, (source) => {
		alterPackage(source, (v) => {
			v.files["values-p3.yaml"] = b64("site: changed");
		});
	});
	const next = registry();
	assert.equal(next.prefixSha256, first.prefixSha256);
	assert.equal(next.configurationVersion, first.configurationVersion);
	assert.notEqual(next.configurationSha256, first.configurationSha256);
	assert.throws(
		() => publishInputs({ ...f.env, PREVIEW_SITE_PRECHECK: check }),
		/PREVIEW_BROWSER_SITE_INVALID/u,
	);
	assert.deepEqual(JSON.parse(readFileSync(f.secretFile)).data, {});
	assert.equal(existsSync(f.requests), false);
});

function ordinaryInputs(t, now = p3Deadline - 120_000) {
	t.mock.timers.enable({ apis: ["Date"], now });
	const f = publisher(t, "p3", "deploy");
	f.commit();
	const source = JSON.parse(readFileSync(f.sourceFile));
	const before = decodePreviewConfigurationPackage(
		source.data["configuration-package"],
	).package;
	before.sourceSha = p3Application;
	before.namespaceUid = fixtureNamespaceUid;
	for (const path of [
		".secrets/p3/material/installation.json",
		"environments/p3/deploy-materials.json",
		".secrets/p3/evidence.json",
	]) {
		const item = JSON.parse(Buffer.from(before.files[path], "base64"));
		if (path.endsWith("evidence.json"))
			item.namespace.uid = fixtureNamespaceUid;
		else item.namespaceUid = fixtureNamespaceUid;
		before.files[path] = b64(JSON.stringify(item));
	}
	const after = {
		...before,
		version: "55555555-5555-4555-8555-555555555555",
		files: { ...before.files, "values-p3.yaml": b64("ordinary-change") },
	};
	const previousApply = {
		run: 42,
		attempt: 1,
		creator: { run: 42, attempt: 1 },
		source: { uid: source.metadata.uid, resourceVersion: "7" },
		snapshot: ordinaryPackageSnapshot(before, 9),
	};
	const descriptor = createPreviewOrdinaryDiff({
		before,
		after,
		previousApply,
		purpose: "readInputs integration",
		startsAt: Date.now() - 1000,
		expiresAt: Date.now() + 60_000,
	});
	after.files[previewOrdinaryDiffPath] = b64(JSON.stringify(descriptor));
	// Install 42, ordinary 43 and adoption 44 use three different versions.
	const ordinaryVersion = after.version;
	after.version = "66666666-6666-4666-8666-666666666666";
	after.files["environments/p3/operator/paseo-stdio-candidate.json"] = b64(
		JSON.stringify({
			target: {
				templateId: "codex",
				provider: "codex",
				slot: "p3",
				namespaceUid: after.namespaceUid,
				installationId: after.installationId,
				clusterUid: fixtureClusterUid,
			},
			scope: {
				source: p3Application,
				namespace: after.namespace,
				userIds: ["fixture"],
				validUntil: Date.now() + 45_000,
			},
		}),
	);
	writeFileSync(
		f.event,
		JSON.stringify({
			inputs: {
				command: "deploy",
				slot: "p3",
				branch: "main",
				source_sha: p3Application,
				browser_declaration: approvedBytes(),
			},
		}),
	);
	return {
		f,
		source,
		before,
		after,
		ordinaryVersion,
		previousApply,
		descriptor,
	};
}

// Start with a synthetic install. Drive the ordinary transition through
// the publisher and writer so the next checks use its actual binding.
function ordinaryHandoff(t, now) {
	const { f, source, before, after, ordinaryVersion, previousApply } =
		ordinaryInputs(t, now);
	const env = { ...f.env, GITHUB_SHA: "c".repeat(40), GITHUB_RUN_ATTEMPT: "1" };
	const selection = "environments/p3/operator/paseo-stdio-candidate.json";
	const ordinary = structuredClone(after);
	delete ordinary.files[selection];
	ordinary.version = ordinaryVersion;
	const bytes = encodePreviewConfigurationPackage(before);
	const packed = gzipSync(
		JSON.stringify({
			...before.files,
			[previewConfigurationArchivePath]: b64(
				configurationArchiveBytes(before, bytes),
			),
			[previewConfigurationVersionPath]: b64(
				configurationVersionBytes(before, bytes),
			),
		}),
	);
	const target = JSON.parse(readFileSync(f.secretFile));
	target.metadata.uid = "target-uid";
	target.data = {
		"inputs.gz": b64(packed),
		"binding.json": b64(
			JSON.stringify({
				slot: "p3",
				run: "42",
				attempt: "1",
				commit: p3Application,
				p3Stage: "install",
				previousRun: 41,
				previousAttempt: 1,
				previousVersion: "44444444-4444-4444-8444-444444444444",
				sourceIdentity: previousApply.source,
				configurationVersion: before.version,
				configurationSha256: previewConfigurationPackageBinding(before, bytes)
					.packageSha256,
				sha256: createHash("sha256").update(packed).digest("hex"),
			}),
		),
	};
	writeFileSync(f.secretFile, JSON.stringify(target));
	function select(run, pkg, rv, record) {
		const encoded = encodePreviewConfigurationPackage(pkg);
		source.data["configuration-package"] = b64(encoded);
		source.data["configuration-binding.json"] = b64(
			JSON.stringify(previewConfigurationPackageBinding(pkg, encoded)),
		);
		source.metadata.resourceVersion = rv;
		source.metadata.annotations[previewOrdinaryReclaimAnnotation] =
			JSON.stringify(record);
		writeFileSync(f.sourceFile, JSON.stringify(source));
		env.GITHUB_RUN_ID = String(run);
		env.PREVIEW_CONFIGURATION_VERSION = pkg.version;
	}
	function changeBinding(patch) {
		const current = JSON.parse(readFileSync(f.secretFile));
		current.data["binding.json"] = b64(
			JSON.stringify({ ...bindingOf(f), ...patch }),
		);
		writeFileSync(f.secretFile, JSON.stringify(current));
	}
	function calls() {
		return existsSync(f.kubeRequests)
			? readFileSync(f.kubeRequests, "utf8")
					.trim()
					.split("\n")
					.map((line) => {
						const args = JSON.parse(line);
						const at = args.indexOf("secret");
						return args[at - 1] + " " + args[at + 1];
					})
			: [];
	}
	function consume(onSequence) {
		return readInputs(
			mkdtempSync(join(f.dir, "consume-")),
			"fake",
			p3Application,
			env,
			"p3",
			onSequence,
		);
	}
	const reads = ["get p3-input-source", "get p3-deploy-input"];
	function refuse() {
		const previous = readFileSync(f.secretFile);
		for (const operation of [checkBrowserSiteBeforeImages, publishInputs]) {
			const start = calls().length;
			assert.throws(() => operation(env), /PREVIEW_DEPLOY_INPUT_INVALID/);
			assert.deepEqual(calls().slice(start), reads);
			assert.deepEqual(readFileSync(f.secretFile), previous);
		}
	}
	function deliver(stage) {
		const start = calls().length;
		env.PREVIEW_SITE_PRECHECK = checkBrowserSiteBeforeImages(env);
		assert.equal(publishInputs(env).registryBinding.p3Stage, stage);
		let received;
		consume((value) => {
			received = value;
		});
		assert.equal(received.stage, stage);
		const beforeWrite = [...reads, reads[0]];
		assert.deepEqual(calls().slice(start), [
			...beforeWrite,
			...beforeWrite,
			"patch p3-deploy-input",
			reads[1],
			reads[1],
		]);
		return received;
	}
	function publishOrdinary() {
		select(43, ordinary, "8");
		const received = deliver("ordinary");
		assert.equal(received.previousRun, 42);
		assert(!Object.hasOwn(bindingOf(f), "ordinaryReclaim"));
		// Synthetic comparison input only. Publication cannot certify Apply
		// success, authority to proceed, or actual recovery.
		return {
			schemaVersion: 1,
			mode: "normal",
			...received.sourceIdentity,
			creator: previousApply.creator,
			complete: true,
		};
	}
	return {
		f,
		env,
		before,
		ordinary,
		codex: after,
		selection,
		select,
		changeBinding,
		calls,
		consume,
		refuse,
		deliver,
		publishOrdinary,
	};
}

test("p3 ordinary handoff checks the previous installation and rejects a prefilled result", (t) => {
	const {
		f,
		env,
		ordinary,
		select,
		changeBinding,
		refuse,
		publishOrdinary,
		consume,
	} = ordinaryHandoff(t);
	select(43, ordinary, "8");
	env.PREVIEW_SITE_PRECHECK = checkBrowserSiteBeforeImages(env);
	const { sourceIdentity } = bindingOf(f);
	changeBinding({
		sourceIdentity: { ...sourceIdentity, resourceVersion: "6" },
	});
	refuse();
	changeBinding({ sourceIdentity });
	select(43, ordinary, "8", { mode: "normal" });
	refuse();
	const receipt = publishOrdinary();
	changeBinding({ ordinaryReclaim: JSON.stringify(receipt) });
	assert.throws(
		() => consume(() => assert.fail("premature result")),
		/PREVIEW_DEPLOY_INPUT_INVALID/,
	);
});

test("p3 ordinary handoff rejects abort and misbound receipts before the first adoption patch", (t) => {
	const {
		f,
		env,
		codex,
		select,
		changeBinding,
		calls,
		refuse,
		publishOrdinary,
	} = ordinaryHandoff(t);
	const record = publishOrdinary();
	select(44, codex, "10", record);
	env.PREVIEW_SITE_PRECHECK = checkBrowserSiteBeforeImages(env);
	for (const change of [
		{ mode: "abort" },
		{ resourceVersion: "9" },
		{ resourceVersion: "7" },
		{ resourceVersion: "10" },
		{ uid: "other" },
		{ complete: false },
		{ creator: { ...record.creator, attempt: 2 } },
		{ schemaVersion: 2 },
		null,
	]) {
		select(44, codex, "10", change ? { ...record, ...change } : undefined);
		refuse();
	}
	select(44, codex, "10", record);
	const previous = bindingOf(f);
	for (const patch of [
		{ previousRun: 41 },
		{ ordinaryDiffDigest: "0".repeat(64) },
		{ ordinarySource: { ...previous.ordinarySource, resourceVersion: "6" } },
		{ ordinaryReclaim: JSON.stringify(record) },
	]) {
		changeBinding(patch);
		refuse();
		changeBinding({ ...previous, ordinaryReclaim: undefined });
	}
	const rewritten = structuredClone(codex);
	const bytes = Buffer.from(codex.files[previewOrdinaryDiffPath], "base64");
	rewritten.files[previewOrdinaryDiffPath] = b64(bytes.toString() + "\n");
	select(44, rewritten, "10", record);
	// The previous precheck binds the old package digest. Publication rejects
	// the changed package before reading the target, even if JSON is equal.
	const start = calls().length;
	assert.throws(
		() => checkBrowserSiteBeforeImages(env),
		/PREVIEW_DEPLOY_INPUT_INVALID/,
	);
	assert.throws(() => publishInputs(env), /PREVIEW_BROWSER_SITE_INVALID/);
	assert.deepEqual(calls().slice(start), [
		"get p3-input-source",
		"get p3-deploy-input",
		"get p3-input-source",
	]);
	assert.deepEqual(bindingOf(f), previous);
});

test("p3 ordinary handoff rechecks the exact record at the final source read", (t) => {
	const { f, env, codex, select, calls, publishOrdinary } = ordinaryHandoff(t);
	const record = publishOrdinary();
	select(44, codex, "10", record);
	env.PREVIEW_SITE_PRECHECK = checkBrowserSiteBeforeImages(env);
	const before = readFileSync(f.secretFile);
	const start = calls().length;
	const now = Date.now();
	let changed = false;
	t.mock.method(Date, "now", () => {
		if (!changed && calls().length === start + 2) {
			changed = true;
			select(44, codex, "10", { ...record, mode: "abort" });
		}
		return now;
	});
	assert.throws(() => publishInputs(env), /PREVIEW_DEPLOY_INPUT_INVALID/);
	assert(changed);
	assert.deepEqual(calls().slice(start), [
		"get p3-input-source",
		"get p3-deploy-input",
		"get p3-input-source",
	]);
	assert.deepEqual(readFileSync(f.secretFile), before);
});

test("p3 ordinary handoff checks abort independently at the writer and preserves paired withdrawal", (t) => {
	const {
		f,
		env,
		ordinary,
		codex,
		select,
		changeBinding,
		calls,
		consume,
		deliver,
		publishOrdinary,
	} = ordinaryHandoff(t);
	const record = publishOrdinary();
	select(44, codex, "10", record);
	deliver("codex");
	// Model an already published adoption carrying an abort. It must not
	// start new work, but the paired cleanup must still be deliverable.
	const abort = { ...record, mode: "abort" };
	changeBinding({ ordinaryReclaim: JSON.stringify(abort) });
	const read = calls().length;
	assert.throws(
		() => consume(() => assert.fail("abort reached adoption")),
		/PREVIEW_DEPLOY_INPUT_INVALID/,
	);
	assert.deepEqual(calls().slice(read), ["get p3-deploy-input"]);
	t.mock.timers.tick(45_000);
	const withdrawal = {
		...ordinary,
		version: "77777777-7777-4777-8777-777777777777",
	};
	select(45, withdrawal, "11", abort);
	env.PREVIEW_SITE_PRECHECK = checkBrowserSiteBeforeImages(env);
	for (const replacement of [record, { ...abort, resourceVersion: "9" }]) {
		select(45, withdrawal, "11", replacement);
		const start = calls().length;
		assert.throws(() => publishInputs(env), /PREVIEW_DEPLOY_INPUT_INVALID/);
		assert.deepEqual(calls().slice(start), [
			"get p3-input-source",
			"get p3-deploy-input",
		]);
	}
	select(45, withdrawal, "11", abort);
	deliver("withdraw-codex");
	assert.equal(bindingOf(f).ordinaryReclaim, JSON.stringify(abort));
});

test("p3 ordinary handoff retains the original withdrawal on a lost reply across midnight", (t) => {
	const midnight = Math.floor(p3Deadline / 86_400_000) * 86_400_000;
	const { f, env, ordinary, codex, select, calls, deliver, publishOrdinary } =
		ordinaryHandoff(t, midnight - 30_000);
	const record = publishOrdinary();
	select(44, codex, "10", record);
	deliver("codex");
	select(
		45,
		{ ...ordinary, version: "77777777-7777-4777-8777-777777777777" },
		"11",
		record,
	);
	t.mock.timers.tick(44_999);
	assert.throws(
		() => checkBrowserSiteBeforeImages(env),
		/PREVIEW_P3_SEQUENCE_UNVERIFIED/,
	);
	t.mock.timers.tick(1);
	env.PREVIEW_SITE_PRECHECK = checkBrowserSiteBeforeImages(env);
	// The isolated client completes its own CAS before losing the reply.
	const client = join(f.dir, "fake-bin", "kubectl");
	writeFileSync(
		client,
		readFileSync(client, "utf8") +
			'\nif (args.includes("patch")) process.exit(1);\n',
	);
	const start = calls().length;
	assert.throws(() => publishInputs(env), /PREVIEW_P3_PUBLICATION_UNCONFIRMED/);
	const saved = readFileSync(f.secretFile);
	const binding = bindingOf(f);
	assert.equal(binding.run, "45");
	assert.equal(binding.attempt, "1");
	assert.equal(binding.p3Stage, "withdraw-codex");
	assert.equal(binding.ordinaryReclaim, JSON.stringify(record));
	assert.throws(() => publishInputs(env), /PREVIEW_P3_SEQUENCE_UNVERIFIED/);
	assert.deepEqual(readFileSync(f.secretFile), saved);
	assert.deepEqual(calls().slice(start), [
		"get p3-input-source",
		"get p3-deploy-input",
		"get p3-input-source",
		"patch p3-deploy-input",
		"get p3-deploy-input",
		"get p3-input-source",
		"get p3-deploy-input",
	]);
});

test("p3 ordinary handoff stops the next provider after abort even with a switched source", (t) => {
	const {
		env,
		codex,
		selection,
		select,
		changeBinding,
		refuse,
		publishOrdinary,
	} = ordinaryHandoff(t);
	const record = publishOrdinary();
	const choice = JSON.parse(Buffer.from(codex.files[selection], "base64"));
	choice.target.templateId = choice.target.provider = "pi";
	codex.files[selection] = b64(JSON.stringify(choice));
	// A previous withdrawal carries the original receipt, not a new one
	// made from the withdrawn configuration's own resource version.
	changeBinding({
		run: "47",
		previousRun: 46,
		p3Stage: "withdraw-claude",
		sourceIdentity: { uid: record.uid, resourceVersion: "13" },
		ordinaryReclaim: JSON.stringify(record),
	});
	select(48, codex, "14", record);
	env.PREVIEW_SITE_PRECHECK = checkBrowserSiteBeforeImages(env);
	assert.match(env.PREVIEW_SITE_PRECHECK, /\/pi\/47\//);
	const abort = { ...record, mode: "abort" };
	changeBinding({ ordinaryReclaim: JSON.stringify(abort) });
	for (const current of [abort, record]) {
		select(48, codex, "14", current);
		refuse();
	}
});

test("p3 ordinary handoff keeps a direct adoption without descriptor or reclaim", (t) => {
	const { f, env, before, codex, selection, select, refuse, deliver } =
		ordinaryHandoff(t);
	codex.files = { ...before.files, [selection]: codex.files[selection] };
	select(43, codex, "8");
	env.PREVIEW_SITE_PRECHECK = checkBrowserSiteBeforeImages(env);
	select(43, codex, "8", { mode: "abort" });
	refuse();
	select(43, codex, "8");
	assert(!deliver("codex").ordinary);
	assert(!Object.hasOwn(bindingOf(f), "ordinaryReclaim"));
});

test("p3 readInputs takes ordinary reclaim only from the projected input binding", (t) => {
	const { f, source, after, ordinaryVersion, previousApply, descriptor } =
		ordinaryInputs(t);
	const packageBytes = encodePreviewConfigurationPackage(after);
	const packageBinding = previewConfigurationPackageBinding(
		after,
		packageBytes,
	);
	source.metadata.resourceVersion = "10";
	source.metadata.annotations["agent-infra.agora.io/p3-ordinary-reclaim"] =
		JSON.stringify({
			schemaVersion: 1,
			mode: "normal",
			uid: source.metadata.uid,
			resourceVersion: "8",
			creator: previousApply.creator,
			complete: true,
		});
	source.data["configuration-package"] = packageBytes.toString("base64");
	source.data["configuration-binding.json"] = b64(
		JSON.stringify(packageBinding),
	);
	writeFileSync(f.sourceFile, JSON.stringify(source));
	const archive = configurationArchiveBytes(after, packageBytes);
	const version = configurationVersionBytes(after, packageBytes);
	const files = {
		...after.files,
		[previewConfigurationArchivePath]: archive.toString("base64"),
		[previewConfigurationVersionPath]: version.toString("base64"),
	};
	const packed = gzipSync(JSON.stringify(files));
	const binding = {
		slot: "p3",
		commit: p3Application,
		run: "44",
		attempt: "1",
		sha256: createHash("sha256").update(packed).digest("hex"),
		p3Stage: "codex",
		previousRun: 43,
		previousAttempt: 1,
		previousVersion: ordinaryVersion,
		ordinaryDiffDigest: descriptor.diffDigest,
		ordinarySource: { uid: source.metadata.uid, resourceVersion: "7" },
		sourceIdentity: { uid: source.metadata.uid, resourceVersion: "10" },
		ordinaryReclaim:
			source.metadata.annotations["agent-infra.agora.io/p3-ordinary-reclaim"],
		configurationVersion: after.version,
		configurationSha256: packageBinding.packageSha256,
	};
	const target = JSON.parse(readFileSync(f.secretFile));
	target.metadata = {
		name: "p3-deploy-input",
		namespace: "agent-infra-preview-control",
		uid: "44444444-4444-4444-8444-444444444444",
		resourceVersion: "9",
		annotations: {
			"agent-infra.agora.io/p3-ordinary-reclaim":
				source.metadata.annotations["agent-infra.agora.io/p3-ordinary-reclaim"],
		},
	};
	target.data = {
		"inputs.gz": packed.toString("base64"),
		"binding.json": b64(JSON.stringify(binding)),
	};
	writeFileSync(f.secretFile, JSON.stringify(target));
	const env = {
		...f.env,
		GITHUB_RUN_ID: "44",
		GITHUB_RUN_ATTEMPT: "1",
		PREVIEW_CONFIGURATION_VERSION: after.version,
	};
	const wrongTarget = structuredClone(target);
	const wrongBinding = JSON.parse(
		Buffer.from(wrongTarget.data["binding.json"], "base64"),
	);
	delete wrongBinding.ordinaryReclaim;
	wrongTarget.data["binding.json"] = b64(JSON.stringify(wrongBinding));
	writeFileSync(f.secretFile, JSON.stringify(wrongTarget));
	mkdirSync(join(f.dir, "wrong-source"));
	assert.throws(
		() =>
			readInputs(join(f.dir, "wrong-source"), "fake", p3Application, env, "p3"),
		/PREVIEW_(?:ORDINARY_DIFF_UNAVAILABLE|DEPLOY_INPUT_INVALID)/u,
	);
	for (const [name, change] of Object.entries({
		"install-as-predecessor": {
			previousRun: 42,
			previousVersion: after.version,
		},
		"wrong-run": { previousRun: 42 },
		"wrong-attempt": { previousAttempt: 2 },
		"same-version": { previousVersion: after.version },
		"empty-digest": { ordinaryDiffDigest: "" },
		"other-source": {
			ordinaryReclaim: JSON.stringify({
				...JSON.parse(binding.ordinaryReclaim),
				uid: "replacement",
			}),
		},
		"reclaim-from-current-write": {
			ordinaryReclaim: JSON.stringify({
				...JSON.parse(binding.ordinaryReclaim),
				resourceVersion: binding.sourceIdentity.resourceVersion,
			}),
		},
		"wrong-creator": {
			ordinaryReclaim: JSON.stringify({
				...JSON.parse(binding.ordinaryReclaim),
				creator: { run: 43, attempt: 1 },
			}),
		},
		"other-provider": { p3Stage: "pi" },
		"not-a-withdrawal": { p3Stage: "withdraw-codex" },
	})) {
		const path = join(f.dir, name);
		mkdirSync(path);
		wrongTarget.data["binding.json"] = b64(
			JSON.stringify({ ...binding, ...change }),
		);
		writeFileSync(f.secretFile, JSON.stringify(wrongTarget));
		let delivered = false;
		assert.throws(
			() =>
				readInputs(path, "fake", p3Application, env, "p3", () => {
					delivered = true;
				}),
			name === "wrong-creator"
				? /PREVIEW_ORDINARY_DIFF_UNAVAILABLE/u
				: name === "wrong-attempt"
					? /PREVIEW_P3_SEQUENCE_UNVERIFIED/u
					: /PREVIEW_DEPLOY_INPUT_INVALID/u,
			name,
		);
		assert.equal(delivered, false, name);
		assert.equal(existsSync(join(path, "agent-infra")), false, name);
	}
	// Re-hashing a tampered projection does not change the archived package.
	const projection = { ...files };
	delete projection["environments/p3/operator/paseo-stdio-candidate.json"];
	const altered = gzipSync(JSON.stringify(projection));
	wrongTarget.data["inputs.gz"] = altered.toString("base64");
	wrongTarget.data["binding.json"] = b64(
		JSON.stringify({
			...binding,
			sha256: createHash("sha256").update(altered).digest("hex"),
		}),
	);
	writeFileSync(f.secretFile, JSON.stringify(wrongTarget));
	const missing = join(f.dir, "missing-selection");
	mkdirSync(missing);
	assert.throws(
		() => readInputs(missing, "fake", p3Application, env, "p3"),
		/PREVIEW_DEPLOY_INPUT_INVALID/,
	);
	assert.equal(existsSync(join(missing, "agent-infra")), false);
	writeFileSync(f.secretFile, JSON.stringify(target));
	mkdirSync(join(f.dir, "current-source"));
	let sequence;
	const root = readInputs(
		join(f.dir, "current-source"),
		"fake",
		p3Application,
		env,
		"p3",
		(value) => {
			sequence = value;
		},
	);
	assert.equal(sequence.previousAttempt, 1);
	assert.equal(sequence.previousRun, 43);
	assert.equal(sequence.ordinary.previousApply.run, 42);
	assert.equal(sequence.previousVersion, ordinaryVersion);
	assert.equal(
		existsSync(join(root, "environments/p3/ordinary-diff.json")),
		true,
	);
	t.mock.timers.reset();
});

test("p3 source check validates only the current named package and performs no private Git operations", (t) => {
	const f = p3SourceCheck(t);
	const result = f.invoke();
	assert.equal(result.status, 0, result.stderr);
	assert.equal(
		result.stdout,
		"PREVIEW_INPUT_SOURCE_CHECK_OK slot=p3 run=42 attempt=1\n",
	);
	assert.equal(result.stderr, "");
	assert.equal(existsSync(f.output), false);
	assert.equal(readFileSync(f.reads, "utf8"), "p3-input-source\n");
	assert.equal(existsSync(f.requests), false);
	assert.deepEqual(JSON.parse(readFileSync(f.secretFile)).data, {});
	f.assertClean();
});

function tamperSource(f, change) {
	const source = JSON.parse(readFileSync(f.sourceFile));
	change(source);
	writeFileSync(f.sourceFile, JSON.stringify(source));
}
function alterPackage(source, change) {
	const value = JSON.parse(
		gunzipSync(Buffer.from(source.data["configuration-package"], "base64")),
	);
	change(value);
	const bytes = gzipSync(JSON.stringify(value));
	source.data["configuration-package"] = bytes.toString("base64");
	const binding = JSON.parse(
		Buffer.from(source.data["configuration-binding.json"], "base64"),
	);
	binding.packageSha256 = createHash("sha256").update(bytes).digest("hex");
	source.data["configuration-binding.json"] = Buffer.from(
		JSON.stringify(binding),
	).toString("base64");
}

for (const [defect, change] of [
	[
		"unmigrated source",
		(s) => {
			s.data = {
				"helm-repository": b64("ssh://git@example.invalid/project/config.git"),
				"helm-deploy-key": b64(diagnosticMarker),
				"known-hosts": b64(diagnosticMarker),
			};
		},
	],
	["missing package", (s) => delete s.data["configuration-package"]],
	["missing binding", (s) => delete s.data["configuration-binding.json"]],
	[
		"corrupt package",
		(s) => {
			s.data["configuration-package"] = b64(diagnosticMarker);
		},
	],
	[
		"mixed source",
		(s) => {
			s.data["helm-deploy-key"] = b64(diagnosticMarker);
		},
	],
	[
		"wrong installation",
		(s) => {
			s.metadata.annotations[
				"agent-infra.agora.io/preview-input-installation"
			] = "dddddddd-dddd-dddd-dddd-dddddddddddd";
		},
	],
	[
		"edited binding",
		(s) => {
			const b = JSON.parse(
				Buffer.from(s.data["configuration-binding.json"], "base64"),
			);
			b.sourceSha = "a".repeat(40);
			s.data["configuration-binding.json"] = b64(JSON.stringify(b));
		},
	],
	[
		"wrong slot",
		(s) =>
			alterPackage(s, (v) => {
				v.slot = "p4";
			}),
	],
	[
		"unbound application material",
		(s) =>
			alterPackage(s, (v) => {
				v.files[".secrets/p3/material/extra"] = b64(diagnosticMarker);
			}),
	],
	[
		"path traversal",
		(s) =>
			alterPackage(s, (v) => {
				v.files["environments/p3/../prod/unexpected"] = b64(diagnosticMarker);
			}),
	],
]) {
	test(`p3 source check rejects ${defect} before private Git or a write`, (t) => {
		const f = p3SourceCheck(t);
		tamperSource(f, change);
		assertCliFailure(
			f.invoke(),
			"PREVIEW_INPUT_SOURCE_CHECK_FAILED stage=input reason=KUBERNETES_INPUT_INVALID",
		);
		assert.equal(readFileSync(f.reads, "utf8"), "p3-input-source\n");
		assert.equal(existsSync(f.requests), false);
		assert.equal(existsSync(f.output), false);
		assert.deepEqual(JSON.parse(readFileSync(f.secretFile)).data, {});
		f.assertClean();
	});
}

test("p3 source check rejects mixed, wrong-slot, unadmitted and replayed dispatches before reading", (t) => {
	const f = p3SourceCheck(t);
	for (const inputs of [
		{ slot: "p2" },
		{ slot: undefined },
		{ command: "prepare-namespace" },
		{ replace: "true" },
		{ check_access: true },
		{ confirm_slot: "p3" },
		{ original_sampling_attempt: "42/1" },
		{ pi_checkpoint_sample_sha256: "a".repeat(64) },
		{ browser_declaration: "{}" },
		{ recovery_target: "unexpected" },
		{ parent_run_id: "123" },
		{ branch: "other" },
		{ source_sha: "c".repeat(40) },
	])
		assertCliFailure(
			f.invoke(inputs),
			"PREVIEW_INPUT_SOURCE_CHECK_FAILED stage=identity reason=PREVIEW_INPUT_SOURCE_CHECK_DISPATCH_INVALID",
		);
	for (const env of [
		{ GITHUB_REPOSITORY: "external/test" },
		{ GITHUB_EVENT_NAME: "push" },
		{ GITHUB_REF_PROTECTED: "false" },
		{ GITHUB_REF: "refs/heads/other" },
		{ GITHUB_WORKFLOW_REF: "unexpected" },
		{ GITHUB_RUN_ID: "43" },
		{ GITHUB_RUN_ATTEMPT: "2" },
		{ PREVIEW_INPUT_SOURCE_CHECK: "" },
		{ EXECUTOR_SOURCE_SHA: "c".repeat(40) },
	])
		assertCliFailure(
			f.invoke({}, env),
			"PREVIEW_INPUT_SOURCE_CHECK_FAILED stage=identity reason=PREVIEW_INPUT_SOURCE_CHECK_DISPATCH_INVALID",
		);
	assertCliFailure(f.invoke({}, {}, []), "PREVIEW_INPUT_PUBLICATION_FAILED");
	assert.equal(existsSync(f.kubeRequests), false);
	assert.equal(existsSync(f.requests), false);
	assert.equal(existsSync(f.output), false);
	f.assertClean();
});

for (const [name, stderr, expected] of [
	[
		"denied named source read",
		"Error from server (Forbidden):",
		"stage=input reason=KUBERNETES_READ_DENIED",
	],
	[
		"credential failure",
		"github-oidc-credential: OIDC token request failed",
		"stage=identity reason=KUBERNETES_AUTHENTICATION_FAILED",
	],
	[
		"credential timeout",
		"github-oidc-credential: The operation was aborted due to timeout",
		"stage=identity reason=OIDC_CREDENTIAL_TIMEOUT",
	],
	[
		"unidentified input failure",
		"",
		"stage=input reason=KUBERNETES_INPUT_READ_FAILED",
	],
]) {
	test(`the namespace publisher CLI reports ${name} with a fixed diagnostic`, (t) => {
		const f = namespacePublisherCli(t);
		writeFileSync(
			join(f.dir, "fake-bin", "kubectl"),
			`#!/bin/sh
printf '%s\\n' '${diagnosticMarker}'
printf '%s\\n' '${stderr} ${diagnosticMarker}' >&2
exit 1
`,
		);
		f.assertFailure(f.invoke(), " " + expected);
		assert.equal(existsSync(f.requests), false);

		// The other publication commands still use the generic fallback.
		writeFileSync(
			f.event,
			JSON.stringify({ inputs: { command: "deploy", slot: "p3" } }),
		);
		f.assertFailure(f.invoke());
	});
}

test("the namespace publisher CLI distinguishes identity preparation, invalid provenance and invalid source data", (t) => {
	const f = namespacePublisherCli(t);
	f.assertFailure(
		f.invoke({ KUBERNETES_OIDC_AUDIENCE: "!" + diagnosticMarker }),
		" stage=identity reason=KUBECONFIG_PREPARATION_FAILED",
	);
	f.assertFailure(f.invoke({ GITHUB_REF_PROTECTED: "false" }));
	assert.equal(existsSync(f.kubeRequests), false);

	f.writeSource({ "helm-repository": b64(diagnosticMarker) });
	f.assertFailure(f.invoke(), " stage=input reason=KUBERNETES_INPUT_INVALID");
	assert.equal(existsSync(f.requests), false);
	assert.equal(readFileSync(f.reads, "utf8"), "p3-input-source\n");
});

for (const [command, expected] of [
	["ls-remote", "PRIVATE_MAIN_READ_FAILED"],
	["archive", "PRIVATE_ARCHIVE_READ_FAILED"],
]) {
	test(`the namespace publisher CLI retains p2 private Git ${command} diagnostics`, (t) => {
		const f = namespacePublisherCli(t, "p2");
		const git = join(f.dir, "fake-bin", "git");
		renameSync(git, git + "-fixture");
		writeFileSync(
			git,
			`#!/bin/sh
if [ "$1" = "${command}" ];then
 printf '%s\\n' '${diagnosticMarker}' >&2
 exit 128
fi
exec "$0-fixture" "$@"
`,
			{ mode: 0o700 },
		);
		f.assertFailure(f.invoke(), " stage=private_git reason=" + expected);
		assert.equal(readFileSync(f.reads, "utf8"), "p2-input-source\n");
		assert.deepEqual(JSON.parse(readFileSync(f.secretFile)).data, {});
	});
}

test("p3 prepare checks the same source again before patching even when the private base is unchanged", (t) => {
	const f = namespacePublisherCli(t);
	const kube = join(f.dir, "fake-bin", "kubectl");
	renameSync(kube, kube + "-fixture");
	writeFileSync(
		kube,
		`#!${process.execPath}
const fs=require('node:fs'), src=${JSON.stringify(f.sourceFile)}, args=process.argv.slice(2);
if(args[5]==='get'&&args[7]==='p3-deploy-input'){
 const s=JSON.parse(fs.readFileSync(src));s.metadata.resourceVersion='8';fs.writeFileSync(src,JSON.stringify(s));
}
const r=require('node:child_process').spawnSync(process.argv[1]+'-fixture',args,{stdio:'inherit'});process.exit(r.status??1);
`,
		{ mode: 0o700 },
	);
	f.assertFailure(f.invoke());
	assert.equal(
		readFileSync(f.reads, "utf8"),
		"p3-input-source\np3-deploy-input\np3-input-source\n",
	);
	assert.deepEqual(JSON.parse(readFileSync(f.secretFile)).data, {});
	assert.equal(existsSync(f.requests), false);
});

for (const [problem, mutate] of [
	["missing", (v) => delete v.files["environments/p3/lane.json"]],
	[
		"malformed",
		(v) => {
			v.files["environments/p3/lane.json"] = b64("{" + diagnosticMarker);
		},
	],
	[
		"wrong namespace",
		(v) => {
			v.namespace = "agent-infra-preview-p2";
		},
	],
]) {
	test(`the namespace publisher CLI rejects ${problem} p3 inputs before reaching the writer`, (t) => {
		const f = namespacePublisherCli(t);
		tamperSource(f, (s) => alterPackage(s, mutate));
		f.assertFailure(f.invoke(), " stage=input reason=KUBERNETES_INPUT_INVALID");
		assert.equal(readFileSync(f.reads, "utf8"), "p3-input-source\n");
		assert.equal(existsSync(f.requests), false);
		assert.deepEqual(JSON.parse(readFileSync(f.secretFile)).data, {});
	});
}

test("the namespace publisher CLI publishes only the selected inputs with the current run binding", (t) => {
	const f = namespacePublisherCli(t);
	const result = f.invoke();
	assert.equal(result.error, undefined);
	assert.equal(result.status, 0, result.stderr);
	assert.equal(result.stderr, "");
	assert.equal(result.stdout, "");
	const conf = JSON.parse(
		Buffer.from(
			JSON.parse(readFileSync(f.sourceFile)).data["configuration-binding.json"],
			"base64",
		),
	);
	assert.equal(
		readFileSync(f.output, "utf8"),
		`private_sha=${f.privateSha}\nconfiguration_version=${conf.version}\n`,
	);

	f.assertClean();
	const saved = readFileSync(f.secretFile);
	const { data } = JSON.parse(saved);
	const bytes = Buffer.from(data["inputs.gz"], "base64");
	assert.deepEqual(bindingOf(f), {
		slot: "p3",
		commit: f.privateSha,
		configurationVersion: conf.version,
		configurationSha256: conf.packageSha256,
		run: "42",
		attempt: "2",
		sha256: createHash("sha256").update(bytes).digest("hex"),
	});
	const inputs = [
		".secrets/p3/material/installation.json",
		"environments/p3/lane.json",
	];
	assert.deepEqual(Object.keys(JSON.parse(gunzipSync(bytes))).sort(), inputs);
	assert.equal(existsSync(f.requests), false);
	const kube = () =>
		readFileSync(f.kubeRequests, "utf8").trim().split("\n").map(JSON.parse);
	assert.ok(
		kube().every(
			(args) => args[3] === "-n" && args[4] === "agent-infra-preview-control",
		),
	);
	assert.deepEqual(
		kube().map((args) => args.slice(5, 8)),
		[
			["get", "secret", "p3-input-source"],
			["get", "secret", "p3-deploy-input"],
			["get", "secret", "p3-input-source"],
			["patch", "secret", "p3-deploy-input"],
			["get", "secret", "p3-deploy-input"],
		],
	);

	rmSync(f.output);
	f.assertFailure(
		f.invoke({ GITHUB_RUN_ATTEMPT: "1" }),
		" stage=binding reason=PREVIEW_TARGET_BINDING_INVALID",
	);
	f.assertFailure(
		f.invoke({ GITHUB_RUN_ID: "41" }),
		" stage=binding reason=PREVIEW_TARGET_BINDING_INVALID",
	);
	assert.equal(kube().filter((args) => args[5] === "patch").length, 1);
	assert.deepEqual(readFileSync(f.secretFile), saved);
});

const publicationAuthenticationFailures = [
	[
		"OIDC timeout",
		"github-oidc-credential: The operation was aborted due to timeout",
		"OIDC_CREDENTIAL_TIMEOUT",
	],
	[
		"credential request failure",
		"github-oidc-credential: OIDC token request failed",
		"KUBERNETES_AUTHENTICATION_FAILED",
	],
	[
		"API authentication failure",
		"Error from server (Unauthorized):",
		"KUBERNETES_AUTHENTICATION_FAILED",
	],
];

const kubectlAuthenticationCases = ["target", "write", "readback"].flatMap(
	(stage) =>
		publicationAuthenticationFailures.map(([name, stderr, reason]) => [
			`${stage} ${name}`,
			`stage=${stage} reason=${reason}${stage === "write" ? " outcome=unknown" : ""}`,
			stage !== "target",
			stage === "readback" ? 2 : 1,
			{ stage, stderr },
		]),
);

for (const [scenario, diagnostic, written, targetReads, authFailure] of [
	...kubectlAuthenticationCases,
	[
		"target read failed",
		"stage=target reason=KUBERNETES_TARGET_READ_FAILED",
		false,
		1,
	],
	[
		"patch rejected",
		"stage=write reason=KUBERNETES_WRITE_OUTCOME_UNKNOWN",
		false,
		1,
	],
	[
		"patch response lost",
		"stage=write reason=KUBERNETES_WRITE_OUTCOME_UNKNOWN",
		true,
		1,
	],
	[
		"readback failed",
		"stage=readback reason=KUBERNETES_READBACK_FAILED",
		true,
		2,
	],
	[
		"readback malformed",
		"stage=readback reason=KUBERNETES_READBACK_INVALID",
		true,
		2,
	],
	[
		"readback mismatch",
		"stage=readback reason=KUBERNETES_READBACK_MISMATCH",
		true,
		2,
	],
]) {
	test(`the namespace publisher CLI diagnoses ${scenario} without repeating the patch`, (t) => {
		const f = namespacePublisherCli(t);
		const kubectl = join(f.dir, "fake-bin", "kubectl");
		const calls = join(f.dir, "attempts.jsonl");
		renameSync(kubectl, kubectl + "-fixture");
		writeFileSync(
			kubectl,
			`#!${process.execPath}
const fs = require("node:fs");
const { spawnSync } = require("node:child_process");
const args = process.argv.slice(2);
const scenario = ${JSON.stringify(scenario)};
const marker = ${JSON.stringify(diagnosticMarker)};
const target = ${JSON.stringify(f.secretFile)};
const auth = ${JSON.stringify(authFailure ?? null)};
fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify(args) + "\\n");
const fail = (stderr = "") => { console.log(marker); console.error(stderr, marker); process.exit(1); };
const patch = args.includes("patch");
if (patch && scenario === "patch rejected") fail();
if (args.includes("get") && args.includes("p3-deploy-input")) {
	const saved = JSON.parse(fs.readFileSync(target));
	if (!saved.data["binding.json"] && auth?.stage === "target") fail(auth.stderr);
	if (!saved.data["binding.json"] && scenario === "target read failed") fail();
	if (saved.data["binding.json"]) {
		if (auth?.stage === "readback") fail(auth.stderr);
		if (scenario === "readback failed") fail();
		if (scenario === "readback malformed") { console.log("{ " + marker); process.exit(0); }
		if (scenario === "readback mismatch") {
			saved.data["binding.json"] = Buffer.from(marker).toString("base64");
			console.log(JSON.stringify(saved)); process.exit(0);
		}
	}
}
const result = spawnSync(process.argv[1] + "-fixture", args, { stdio: "inherit" });
if (patch && auth?.stage === "write") fail(auth.stderr);
if (patch && scenario === "patch response lost") fail();
process.exit(result.status ?? 1);
`,
			{ mode: 0o700 },
		);
		f.assertFailure(f.invoke(), " " + diagnostic);
		const commands = readFileSync(calls, "utf8")
			.trim()
			.split("\n")
			.map(JSON.parse);
		assert.deepEqual(
			commands.map((args) => args.slice(5, 8)),
			[
				["get", "secret", "p3-input-source"],
				["get", "secret", "p3-deploy-input"],
				...(scenario === "target read failed" || authFailure?.stage === "target"
					? []
					: [
							["get", "secret", "p3-input-source"],
							["patch", "secret", "p3-deploy-input"],
						]),
				...(targetReads === 2 ? [["get", "secret", "p3-deploy-input"]] : []),
			],
		);
		assert.equal(
			Boolean(JSON.parse(readFileSync(f.secretFile)).data["binding.json"]),
			written,
		);
	});
}

test("the protected namespace command enables fresh evidence for a previously empty p2", (t) => {
	const f = publisher(t, "p2", "prepare-namespace");
	const namespace = "agent-infra-preview-p2";
	const lane = f.file("environments/p2/lane.json");
	writeFileSync(
		lane,
		JSON.stringify({
			...JSON.parse(readFileSync(lane)),
			release: "agent-infra",
		}),
	);
	const evidencePath = f.file(".secrets/p2/evidence.json");
	const evidence = JSON.parse(readFileSync(evidencePath));
	rmSync(evidencePath);
	const source = "a".repeat(40);
	const prepare = {
		command: "prepare-namespace",
		slot: "p2",
		branch: "main",
		source_sha: source,
	};
	writeFileSync(f.event, JSON.stringify({ inputs: prepare }));
	const sha = f.commit();
	assert.equal(publishInputs(f.env).commit, sha);
	const packed = JSON.parse(
		gunzipSync(
			Buffer.from(
				JSON.parse(readFileSync(f.secretFile)).data["inputs.gz"],
				"base64",
			),
		),
	);
	assert.deepEqual(Object.keys(packed).sort(), [
		".secrets/p2/material/installation.json",
		"environments/p2/lane.json",
	]);
	const gh = join(f.dir, "fake-bin", "gh");
	writeFileSync(
		gh,
		`#!${process.execPath}\nconst request=process.argv.at(-1);if(request.endsWith("/git/ref/heads/main")) console.log(JSON.stringify({ref:"refs/heads/main",object:{sha:${JSON.stringify(source)},type:"commit"}}));else process.exit(1);\n`,
		{ mode: 0o700 },
	);
	const env = {
		...f.env,
		GH_TOKEN: "fixture",
		GITHUB_SHA: source,
		PREVIEW_PRIVATE_SHA: sha,
	};
	const call = (override = {}) =>
		spawnSync(process.execPath, [writer], {
			env: { ...env, ...override },
			encoding: "utf8",
		});
	const before = readFileSync(f.kubeRequests, "utf8");
	const fork = call({ GITHUB_REPOSITORY: "fork/agent-infra" });
	assert.match(fork.stderr, /PREVIEW_EXECUTOR_UNTRUSTED/);
	const foreign = call({ GITHUB_SHA: "b".repeat(40) });
	assert.notEqual(foreign.status, 0);
	assert.equal(readFileSync(f.kubeRequests, "utf8"), before);
	for (const run of [env.GITHUB_RUN_ID, "43"]) {
		const current = { ...env, GITHUB_RUN_ID: run };
		assert.equal(publishInputs(current).commit, sha);
		const applied = call(current);
		assert.equal(applied.status, 0, applied.stderr);
		assert.deepEqual(JSON.parse(applied.stdout), {
			slot: "p2",
			command: "prepare-namespace",
			passed: true,
			executor: { dispatchSha: source, sha: source, relation: "dispatch" },
			state: "namespace-prepared",
			namespace,
			namespaceUid: fixtureNamespaceUid,
			sourceSha: source,
		});
	}
	const commands = readFileSync(f.kubeRequests, "utf8")
		.slice(before.length)
		.trim()
		.split("\n")
		.map(JSON.parse);
	const mutations = commands.filter(
		(args) =>
			args.some((arg) =>
				["create", "apply", "patch", "replace", "delete"].includes(arg),
			) && !args.includes("p2-deploy-input"),
	);
	assert.equal(mutations.length, 1);
	assert.ok(mutations[0].includes("create"));
	const ns = JSON.parse(readFileSync(f.namespaceFile));
	assert.equal(
		ns.metadata.labels["agent-infra.agora.io/preview-status"],
		"initializing",
	);
	assert.equal(
		ns.metadata.annotations["agent-infra.agora.io/p2-prepared-source"],
		source,
	);
	const status = spawnSync(
		process.execPath,
		[
			fileURLToPath(
				new URL("../deploy/ack/preview-status.ts", import.meta.url),
			),
			"status",
		],
		{ env: { ...env, PREVIEW_SLOT: "p2" }, encoding: "utf8" },
	);
	assert.equal(
		status.status,
		0,
		`${status.stderr} ${readFileSync(f.kubeRequests, "utf8").trim().split("\n").at(-1)}`,
	);
	assert.deepEqual(JSON.parse(status.stdout), {
		slot: "p2",
		state: "incomplete",
		namespacePrepared: true,
	});

	writeFileSync(
		f.event,
		JSON.stringify({ inputs: { ...prepare, command: "deploy" } }),
	);
	const deployEnv = { ...env, GITHUB_RUN_ID: "44" };
	assert.throws(
		() => publishInputs(deployEnv),
		/PREVIEW_SLOT_CONFIGURATION_NOT_READY/,
	);
	const now = Date.now();
	evidence.namespace.uid = fixtureNamespaceUid;
	evidence.observedAt = new Date(now - 10_000).toISOString();
	evidence.expiresAt = new Date(now + 60_000).toISOString();
	writeFileSync(evidencePath, JSON.stringify(evidence));
	const next = f.commit();
	assert.equal(publishInputs(deployEnv).commit, next);
	const work = join(f.dir, "deployment-evidence");
	mkdirSync(work, { mode: 0o700 });
	const unpack = readInputs(realpathSync(work), "fake", next, deployEnv, "p2");
	const packedEvidence = networkPolicyEnvironment(
		unpack,
		"p2",
	).AGENT_INFRA_NETWORKPOLICY_EVIDENCE_FILE;
	const verify = (uid, when, cluster = fixtureClusterUid) =>
		verifyPreviewEvidenceNamespace(packedEvidence, "p2", cluster, uid, when);
	assert.doesNotThrow(() => verify(fixtureNamespaceUid, now));
	assert.throws(
		() => verify(fixtureClusterUid, now),
		/PREVIEW_NETWORKPOLICY_INPUT_INVALID/,
	);
	assert.throws(
		() => verify(fixtureNamespaceUid, now + 60_000),
		/PREVIEW_NETWORKPOLICY_INPUT_INVALID/,
	);
	assert.throws(
		() => verify(fixtureNamespaceUid, now, fixtureNamespaceUid),
		/PREVIEW_NETWORKPOLICY_INPUT_INVALID/,
	);
	const records = readFileSync(f.kubeRequests, "utf8");
	ns.metadata.uid = fixtureClusterUid;
	writeFileSync(f.namespaceFile, JSON.stringify(ns));
	const rejected = call({
		...deployEnv,
		PREVIEW_PRIVATE_SHA: next,
		PREVIEW_TEST_ALLOW_LOGS: "1",
	});
	assert.equal(rejected.status, 1);
	assert.match(rejected.stderr, /PREVIEW_NETWORKPOLICY_INPUT_INVALID/);
	const newRequests = readFileSync(f.kubeRequests, "utf8")
		.slice(records.length)
		.trim()
		.split("\n")
		.map(JSON.parse);
	assert.equal(
		newRequests.some((args) =>
			args.some((arg) => ["apply", "replace", "delete", "patch"].includes(arg)),
		),
		false,
	);
	assert.equal(
		newRequests
			.filter(
				(args) => args.includes("create") && !args.includes("p2-deploy-input"),
			)
			.every((args) => args.includes("agent-infra-preview-p2-logs")),
		true,
	);
});

test("the selected publisher archives the NetworkPolicy evidence opened by the deploy writer", (t) => {
	const f = publisher(t, "p5", "deploy");
	const evidencePath = f.file(".secrets/p5/evidence.json");
	const evidence = readFileSync(evidencePath);
	rmSync(evidencePath);
	f.commit();
	assert.throws(
		() => publishInputs(f.env),
		/PREVIEW_SLOT_CONFIGURATION_NOT_READY/,
	);
	assert.ok(!readFileSync(f.kubeRequests, "utf8").includes("p5-deploy-input"));
	writeFileSync(evidencePath, evidence);
	const config = networkPolicyDeploymentConfig();
	writeFileSync(
		f.file(".secrets/p5/networkpolicy-config.json"),
		JSON.stringify(config),
	);
	const source = f.commit();
	assert.equal(publishInputs(f.env).commit, source);
	const work = join(f.dir, "writer-work");
	mkdirSync(work, { mode: 0o700 });
	const root = readInputs(realpathSync(work), "fake", source, f.env, "p5");
	const inputs = networkPolicyEnvironment(root, "p5");
	assert.equal(
		JSON.parse(readFileSync(inputs.AGENT_INFRA_NETWORKPOLICY_EVIDENCE_FILE))
			.namespace.name,
		"agent-infra-preview-p5",
	);
	assert.deepEqual(
		JSON.parse(
			readFileSync(inputs.AGENT_INFRA_NETWORKPOLICY_ENFORCER_CONFIG_FILE),
		),
		config,
	);
});

test("new slot acceptance rejects a missing selected certificate before touching the delivery Secret", (t) => {
	const f = publisher(t, "p5", "accept");
	rmSync(f.file("environments/p5/certificate.json"));
	f.writeSource({
		"task-acceptance.json": b64("{}"),
		"oidc-acceptance.json": b64("{}"),
	});
	f.commit();
	assert.throws(
		() => publishInputs(f.env),
		/PREVIEW_SLOT_CONFIGURATION_NOT_READY/,
	);
	assert.ok(!readFileSync(f.kubeRequests, "utf8").includes("p5-deploy-input"));
});

test("a Web-only p2 publishes, projects and validates without optional signing material", async (t) => {
	const f = publisher(t, "p2", "deploy");
	const base = ".secrets/p2/";
	const put = (path, content) => {
		const file = f.file(path);
		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(
			file,
			typeof content === "string" ? content : JSON.stringify(content),
		);
	};
	const descriptorPath = "environments/p2/deploy-materials.json";
	const approved = JSON.parse(readFileSync(f.file(descriptorPath)));
	const runtime = generateKeyPairSync("ed25519");
	const material = {
		"material/relay-key": b64("fixture-relay-key-" + "x".repeat(32)),
		"material/oidc-client-secret": b64("fixture-oidc-secret"),
		"material/base-secret": b64("fixture-base-secret"),
		"material/runtime-grant.pem": b64(
			runtime.privateKey.export({ type: "pkcs8", format: "pem" }),
		),
	};
	approved.files = {
		"material/relay-key": "text",
		"material/oidc-client-secret": "text",
		"material/base-secret": "text",
		"material/runtime-grant.pem": "pem",
	};
	put(descriptorPath, approved);
	const lanePath = "environments/p2/lane.json";
	put(lanePath, {
		...JSON.parse(readFileSync(f.file(lanePath))),
		release: "agent-infra",
		productionHosts: ["prod.example.test"],
	});
	const baseKeys = [
		"password",
		"01-roles.sql",
		"url",
		"token",
		"public.pem",
		"service-token",
		"keyring.pem",
		"read-token",
		"ca.crt",
		"tls.crt",
		"tls.key",
		"corp-secret",
	];
	put(base + "secrets.json", {
		items: {
			oidc: { keys: { secret: "material/oidc-client-secret" } },
			base: {
				keys: {
					...Object.fromEntries(
						baseKeys.map((key) => [key, "material/base-secret"]),
					),
					"runtime-grant.pem": "material/runtime-grant.pem",
				},
			},
		},
	});
	const baseSecrets = [
		"database",
		"directoryDatabase",
		"directoryMigrationDatabase",
		"apiProxyToken",
		"encryptionPublicKey",
		"workerRuntimeAuth",
		"workerKeyring",
		"workerDirectoryRead",
		"workerCa",
		"directoryCa",
		"directoryRuntime",
	];
	put("values-generic-chart-p2.yaml", {});
	put("values-p2.yaml", {
		chartSecrets: { enabled: true },
		configuration: { enabled: true },
		ingress: { enabled: true, className: "new-magic-nginx" },
		platformWeb: { loginMode: "oidc" },
		platformApi: {
			oidcClientSecretRef: { name: "oidc", key: "secret" },
			connectionSystemAccess: { enabled: false },
		},
		directory: { sourceModule: "" },
		postgres: { adminSecret: "base", initializationSecret: "base" },
		secrets: Object.fromEntries(baseSecrets.map((key) => [key, "base"])),
		files: { enabled: false },
		skillHub: { enabled: false, objectStorage: { enabled: false } },
	});
	put("environments/p2/template-preflight.json", {
		approvedRelayOrigin: "https://relay.example.test",
	});
	put(
		base + "material/runtime-grant-public.pem",
		runtime.publicKey.export({ type: "spki", format: "pem" }),
	);
	put(base + "material/encryption-public.json", {
		publicKey: "fixture-encryption-key",
	});
	for (const role of ["api", "worker"]) {
		put(
			base + `config/${role}/configuration.mjs`,
			"export const deployment = {};",
		);
		put(base + `config/${role}/oidc.json`, {
			issuer: "https://identity.example.test",
			clientId: "fixture-client",
			corporationId: "fixture-corp",
			directorySource: "enterprise-tools",
		});
	}
	put(base + "config/worker/session-capacity.json", {
		schemaVersion: 1,
		resourceProfileRef: "fixture",
		storageSize: "2Gi",
		storageClassName: "preview-storage",
		resources: {
			requests: { cpu: "500m", memory: "1Gi" },
			limits: { cpu: "1", memory: "2Gi" },
		},
		modelEgress: [{ port: 443, destination: { ip: "192.0.2.1" } }],
		dnsEgress: [{ ip: "192.0.2.2" }],
	});
	const source = f.commit();
	assert.equal(publishInputs(f.env).commit, source);
	const work = join(f.dir, "web-material");
	mkdirSync(work, { mode: 0o700 });
	const root = readInputs(work, "fake", source, f.env, "p2");
	const slot = { id: "p2", laneRoot: root, kubeconfig: "unused" };
	const objects = new Map();
	const kube = (args, input) => {
		if (args[0] === "get") {
			if (args[1] === "namespace") {
				assert.equal(args[2], "kube-system");
				return fixtureClusterUid;
			}
			if (args[1] === "secret")
				assert.equal(args[2], "p2-deploy-material-source");
			const object = objects.get(args[1]);
			return object ? JSON.stringify(object) : "";
		}
		assert.equal(args[0], "create");
		const object = JSON.parse(input);
		Object.assign(object.metadata, {
			uid: "fixture-uid",
			resourceVersion: "1",
		});
		objects.set(object.kind.toLowerCase(), object);
		return object.metadata.name;
	};
	await provisionPreviewDeployMaterials(slot, source, material, kube);
	await projectPreviewDeployMaterials(
		slot,
		{ ...f.env, PREVIEW_PRIVATE_SHA: source },
		kube,
	);
	assert.ok(!existsSync(join(root, base + "material/skill-signer.pem")));
	assert.ok(!existsSync(join(root, base + "material/file-signing.pem")));
	const chart = fileURLToPath(new URL("../deploy/ack/chart", import.meta.url));
	const helm = (args) =>
		execFileSync("helm", args, {
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
		});
	const project = () =>
		verifyPreviewMaterialProjection(slot, chart, work, helm);
	await verifyPreviewSlotMaterial(slot, (await project()).messagingEnabled);
	rmSync(join(root, base + "material/runtime-grant-public.pem"));
	await assert.rejects(
		() => verifyPreviewSlotMaterial(slot),
		/PREVIEW_SLOT_CONFIGURATION_NOT_READY/,
	);
	rmSync(join(root, base + "material/runtime-grant.pem"));
	await assert.rejects(project, /PREVIEW_SLOT_CONFIGURATION_NOT_READY/);
});

test("non-p1 publication archives structured database input and refuses a Git SQL initializer", (t) => {
	const f = publisher(t, "p2", "deploy");
	const directory = "environments/p2/";
	const inputPath = directory + "postgres-initialization.json";
	const oldPath = directory + "postgres-initialization.sql";
	const descriptor = f.file(directory + "deploy-materials.json");
	const declared = JSON.parse(readFileSync(descriptor));
	const input = {
		adminRole: "agent_infra",
		platform: { role: "platform_user", database: "platform_db" },
		directoryMigration: { role: "migration_user", database: "directory_db" },
		directoryRuntime: { role: "runtime_user", database: "directory_db" },
	};
	declared.files["material/postgres-initialization.sql"] = "role-passwords";
	writeFileSync(descriptor, JSON.stringify(declared));
	writeFileSync(f.file(inputPath), JSON.stringify(input));
	writeFileSync(f.file(oldPath), "synthetic legacy SQL file");
	f.commit();
	const previous = readFileSync(f.secretFile);
	assert.throws(() => publishInputs(f.env), /PREVIEW_DEPLOY_INPUT_INVALID/);
	assert.deepEqual(readFileSync(f.secretFile), previous);
	rmSync(f.file(oldPath));
	const source = f.commit();
	assert.equal(publishInputs(f.env).commit, source);
	const files = JSON.parse(
		gunzipSync(
			Buffer.from(
				JSON.parse(readFileSync(f.secretFile)).data["inputs.gz"],
				"base64",
			),
		),
	);
	assert.deepEqual(JSON.parse(Buffer.from(files[inputPath], "base64")), input);
	assert.equal(files[oldPath], undefined);
	assert.equal(
		files[".secrets/p2/material/postgres-initialization.sql"],
		undefined,
	);
});

for (const slot of ["p2", "p3"]) {
	test(
		slot +
			" custom File Exchange public keys are delivered without fetching checkpoint credential bytes",
		(t) => {
			const f = publisher(t, slot, "deploy");
			const config = ".secrets/" + slot + "/config/api/";
			const publicName = "file-runtime-custom.pub";
			const credentialName = "checkpoint-identity.conf";
			mkdirSync(f.file(config), { recursive: true });
			const publicKey = generateKeyPairSync("ed25519").publicKey.export({
				type: "spki",
				format: "pem",
			});
			writeFileSync(f.file(config + publicName), publicKey);
			writeFileSync(
				f.file(config + "file-deployment.json"),
				JSON.stringify({
					storage: {},
					checkpoints: { credentialsFile: "/app/deployment/" + credentialName },
					signing: {
						publicKeys: [{ publicKeyFile: "/app/deployment/" + publicName }],
					},
				}),
			);
			const descriptor = f.file(
				"environments/" + slot + "/deploy-materials.json",
			);
			const before = readFileSync(f.secretFile);
			const approved = JSON.parse(readFileSync(descriptor));
			f.commit();
			if (slot === "p3") {
				assert.throws(
					() => checkBrowserSiteBeforeImages(f.env),
					/PREVIEW_DEPLOY_INPUT_INVALID/,
				);
			} else {
				assert.throws(
					() => publishInputs(f.env),
					/PREVIEW_DEPLOY_INPUT_INVALID/,
				);
			}
			assert.deepEqual(readFileSync(f.secretFile), before);
			approved.files["config/api/" + credentialName] = "json";
			writeFileSync(descriptor, JSON.stringify(approved));
			const source = f.commit();
			if (slot === "p3")
				f.env.PREVIEW_SITE_PRECHECK = checkBrowserSiteBeforeImages(f.env);
			assert.equal(publishInputs(f.env).commit, source);
			const archived = JSON.parse(
				gunzipSync(
					Buffer.from(
						JSON.parse(readFileSync(f.secretFile)).data["inputs.gz"],
						"base64",
					),
				),
			);
			assert.equal(archived[config + publicName], b64(publicKey));
			assert.equal(archived[config + credentialName], undefined);
			if (slot === "p3") {
				assert.equal(existsSync(f.requests), false);
				return;
			}
			const credential = "agent-infra/" + config + credentialName;
			const requests = readFileSync(f.requests, "utf8")
				.trim()
				.split("\n")
				.map(JSON.parse);
			assert.ok(
				requests.some((args) =>
					args.includes(":(exclude,literal)" + credential),
				),
			);
			assert.ok(
				requests
					.filter((args) => args.includes(":(literal)" + credential))
					.every((args) => args.includes(":(exclude,literal)" + credential)),
			);
		},
	);
}

test("published fixture inputs require approved host registration and reject a fixed-UID replacement before Secret access", (t) => {
	const f = publisher(t, "p2", "deploy");
	const namespace = "agent-infra-preview-p2";
	const uid = "aaaaaaaa-bbbb-cccc-dddd-ffffffffffff";
	const host = "approved-browser.example.test";
	const laneFile = f.file("environments/p2/lane.json");
	const lane = JSON.parse(readFileSync(laneFile));
	const site = {
		origin: "https://" + host,
		accessRule: "controlled-fixture",
		issuer: "letsencrypt-http01",
		controllerNamespace: "ingress-system",
		sandboxCidrs: ["192.0.2.1/32"],
		operatorCidrs: ["192.0.2.2/32"],
		operatorUser: "browser-receipt-operator",
	};
	writeFileSync(
		laneFile,
		JSON.stringify({
			...lane,
			productionHosts: ["production.example.test"],
			browserAcceptanceSite: site,
		}),
	);
	writeFileSync(
		f.file("environments/p2/browser-acceptance-site.json"),
		JSON.stringify({
			schemaVersion: 1,
			slot: "p2",
			origin: site.origin,
			accessRule: site.accessRule,
			expiresAt: new Date(Date.now() + 30 * 60_000)
				.toISOString()
				.replace(/\.\d+Z$/, "Z"),
			runs: ["claude", "opencode"].map((template, i) => ({
				template,
				id: uid.slice(0, -1) + i,
				readDelayMs: 0,
			})),
		}),
	);
	const source = f.commit();
	const request = (branch) =>
		writeFileSync(
			f.event,
			JSON.stringify({
				inputs: { command: "deploy", slot: "p2", branch, replace: true },
			}),
		);
	const branch = "feature/approved";
	request(branch);
	const registered = {
		apiVersion: "v1",
		kind: "ConfigMap",
		immutable: true,
		metadata: {
			name: browserSiteAdmissionName(host),
			namespace: "agent-infra-preview-control",
			uid: "trusted-registration",
		},
		data: {
			"registration.json": JSON.stringify({
				schemaVersion: 1,
				slot: "p2",
				namespace,
				namespaceUid: uid,
				clusterUid: lane.cluster.kubeSystemUid,
				...site,
			}),
		},
	};
	const live = {
		clusterUid: lane.cluster.kubeSystemUid,
		namespace: {
			metadata: {
				uid,
				name: namespace,
				labels: { "agent-infra.agora.io/environment": "p2" },
				annotations: {
					"agent-infra.agora.io/p2-created-branch-sha256": createHash("sha256")
						.update(branch)
						.digest("hex"),
				},
			},
		},
	};
	const workflow = parse(
		readFileSync(".github/workflows/deploy-preview.yml", "utf8"),
	);
	assert.deepEqual(workflow.jobs.prepare.needs, "precheck_browser_site");
	const required = workflow.jobs.precheck_browser_site;
	assert.deepEqual(required.permissions, { "id-token": "write" });
	const step = required.steps.at(-1);
	assert.equal(
		step.run,
		"exec node deploy/ack/preview-deployment-inputs.ts precheck",
	);
	const output = join(f.dir, "precheck-output");
	const precheck = () =>
		spawnSync(process.execPath, [cli, "precheck"], {
			env: { ...f.env, GITHUB_OUTPUT: output },
			encoding: "utf8",
		});
	const saved = readFileSync(f.secretFile);
	writeFileSync(f.browserControl, JSON.stringify(live));
	assert.equal(precheck().status, 1);
	assert.equal(existsSync(output), false);
	assert.throws(() => publishInputs(f.env));
	writeFileSync(
		f.browserControl,
		JSON.stringify({ ...live, registration: registered }),
	);
	request("feature/other");
	assert.equal(precheck().status, 1);
	assert.equal(existsSync(output), false);
	assert.throws(() => publishInputs(f.env), /PREVIEW_BROWSER_SITE_INVALID/);
	assert.deepEqual(readFileSync(f.secretFile), saved);
	assert.ok(!readFileSync(f.kubeRequests, "utf8").includes("p2-deploy-input"));
	request(branch);
	const checked = precheck();
	assert.equal(checked.status, 0, checked.stderr);
	assert.equal(readFileSync(output, "utf8"), `site_precheck=42/2/${source}\n`);
	assert.ok(!readFileSync(f.kubeRequests, "utf8").includes("p2-deploy-input"));
	assert.throws(
		() => publishInputs({ ...f.env, PREVIEW_SITE_PRECHECK: `42/1/${source}` }),
		/PREVIEW_BROWSER_SITE_INVALID/,
	);
	assert.equal(
		publishInputs({ ...f.env, PREVIEW_SITE_PRECHECK: `42/2/${source}` }).commit,
		source,
	);
	assert.ok(readFileSync(f.kubeRequests, "utf8").includes("p2-deploy-input"));
	writeFileSync(f.file("values-prod.yaml"), "moved\n");
	const moved = f.commit();
	assert.equal(
		publishInputs({
			...f.env,
			GITHUB_RUN_ATTEMPT: "3",
			PREVIEW_SITE_PRECHECK: `42/3/${source}`,
		}).commit,
		moved,
	);
	writeFileSync(f.file("environments/p2/notes.txt"), "moved\n");
	f.commit();
	const published = readFileSync(f.secretFile);
	assert.throws(
		() =>
			publishInputs({
				...f.env,
				GITHUB_RUN_ATTEMPT: "4",
				PREVIEW_SITE_PRECHECK: `42/4/${source}`,
			}),
		/PREVIEW_PRIVATE_MAIN_MOVED/,
	);
	assert.deepEqual(readFileSync(f.secretFile), published);
});

const privateMainMove = (f, move) =>
	writeFileSync(join(f.dir, "move.json"), JSON.stringify(move));
const bindingOf = (f) =>
	JSON.parse(
		Buffer.from(
			JSON.parse(readFileSync(f.secretFile)).data["binding.json"],
			"base64",
		),
	);

test("preview delivery keeps its first commit when private main moves outside the slot during publication", (t) => {
	for (const [slot, on, at] of [
		["p2", "archive", 2],
		["p1", "clone", 1],
	]) {
		const f = publisher(t, slot, "deploy");
		const sha = f.commit();
		privateMainMove(f, { on, at, path: "values-prod.yaml" });
		assert.equal(publishInputs(f.env).commit, sha, slot);
		assert.equal(bindingOf(f).commit, sha, slot);
		assert.notEqual(
			execFileSync("git", ["-C", f.dir, "rev-parse", "HEAD"], {
				encoding: "utf8",
			}).trim(),
			sha,
		);
		const requests = readFileSync(f.requests, "utf8")
			.trim()
			.split("\n")
			.map(JSON.parse);
		assert.ok(
			requests.some(
				(args) => args[2] === "fetch" && args.includes("--filter=blob:none"),
			),
			slot,
		);
	}
});

test("preview delivery refuses when private main changes the slot or shared inputs during publication", (t) => {
	for (const move of [
		{ on: "archive", at: 2, path: "values-p2.yaml" },
		{ on: "archive", at: 2, path: "scripts/x.mjs" },
		{ on: "ls-remote", at: 2, path: "environments/p2/notes.txt" },
	]) {
		const f = publisher(t, "p2", "deploy");
		f.commit();
		const saved = readFileSync(f.secretFile);
		privateMainMove(f, move);
		assert.throws(
			() => publishInputs(f.env),
			/PREVIEW_PRIVATE_MAIN_MOVED/,
			move.path,
		);
		assert.deepEqual(readFileSync(f.secretFile), saved);
	}
});

test("a moved private main is not evaluated without a blob filter", (t) => {
	const f = publisher(t, "p2", "deploy");
	execFileSync("git", [
		"-C",
		f.dir,
		"config",
		"--unset",
		"uploadpack.allowFilter",
	]);
	f.commit();
	const saved = readFileSync(f.secretFile);
	privateMainMove(f, { on: "archive", at: 3, path: "values-prod.yaml" });
	assert.throws(() => publishInputs(f.env), /PREVIEW_DEPLOY_INPUT_INVALID/);
	assert.deepEqual(readFileSync(f.secretFile), saved);
});

test("the source sampling publisher verifies the candidate and omits all site and runtime credentials", (t) => {
	const fixture = publisher(t, "p2", "sample-browser-source");
	const source = "c".repeat(40);
	writeFileSync(
		fixture.event,
		JSON.stringify({
			inputs: {
				command: "sample-browser-source",
				slot: "p2",
				source_sha: source,
				branch: "main",
			},
		}),
	);
	const scope = {
		schemaVersion: 1,
		namespace: "agent-infra-preview-p2",
		source,
		releaseRun: 98,
		attempt: 2,
		validUntil: Date.now() + 30 * 60_000,
		userIds: ["authorized-tester"],
	};
	const scopePath =
		".secrets/p2/config/worker/browser-conformance-candidate.json";
	const configPath = "environments/p2/operator/preview-source-sampling.json";
	const operatorPublicKey = generateKeyPairSync("rsa", {
		modulusLength: 2048,
	}).publicKey.export({ type: "spki", format: "pem" });
	const settings = {
		operator: "authorized-tester",
		operatorPublicKey,
		operatorUser: browserOperatorKeyIdentity("p2", operatorPublicKey),
		controllerNamespace: "ingress-namespace",
		templates: ["claude"],
	};
	const lane = fixture.file("environments/p2/lane.json");
	writeFileSync(
		lane,
		JSON.stringify({
			...JSON.parse(readFileSync(lane)),
			release: "agent-infra",
		}),
	);
	const identity = fixture.file(".secrets/p2/material/installation.json");
	writeFileSync(
		identity,
		JSON.stringify({
			...JSON.parse(readFileSync(identity)),
			namespaceUid: "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb",
		}),
	);
	for (const [path, content] of [
		[scopePath, JSON.stringify(scope)],
		[configPath, JSON.stringify(settings)],
		["environments/p2/template-preflight.json", "{}"],
		[".secrets/p2/config/api/configuration.mjs", "export const apiInput = {};"],
		[
			".secrets/p2/config/worker/configuration.mjs",
			"const templateModelBindings=[];",
		],
		[".secrets/p2/config/worker/session-capacity.json", "{}"],
		[".secrets/p2/networkpolicy-config.json", "{}"],
		[
			".secrets/p2/config/worker/worker-network.mjs",
			"export const workloadInput={};",
		],
	]) {
		mkdirSync(dirname(fixture.file(path)), { recursive: true });
		writeFileSync(fixture.file(path), content);
	}
	const sha = fixture.commit();
	const output = join(fixture.dir, "sampling-precheck-output");
	const precheck = spawnSync(
		process.execPath,
		["deploy/ack/preview-deployment-inputs.ts", "precheck"],
		{
			env: { ...fixture.env, GITHUB_OUTPUT: output },
			encoding: "utf8",
		},
	);
	assert.equal(precheck.status, 0, precheck.stderr);
	const selection = `42/2/sample/${sha}/${scope.releaseRun}/${scope.attempt}`;
	assert.equal(readFileSync(output, "utf8"), `site_precheck=${selection}\n`);
	const environment = { ...fixture.env, PREVIEW_SITE_PRECHECK: selection };
	assert.throws(
		() =>
			publishInputs({
				...environment,
				PREVIEW_SITE_PRECHECK: `42/2/sample/${sha}/99/2`,
			}),
		/PREVIEW_DEPLOY_INPUT_INVALID/u,
	);
	assert.equal(publishInputs(environment).commit, sha);
	const unpack = join(fixture.dir, "source-sampling-inputs");
	mkdirSync(unpack);
	const root = readInputs(unpack, "fake", sha, environment, "p2");
	assert.deepEqual(JSON.parse(readFileSync(join(root, configPath))), {
		...settings,
		scopeExpiresAt: scope.validUntil,
		scopeReleaseRun: scope.releaseRun,
		scopeReleaseAttempt: scope.attempt,
	});
	for (const path of [
		scopePath,
		".secrets/p2/material/relay-key",
		"environments/p2/browser-acceptance-site.json",
	]) {
		assert.equal(existsSync(join(root, path)), false);
	}

	writeFileSync(
		fixture.file(configPath),
		JSON.stringify({ ...settings, operator: "unauthorized" }),
	);
	const rejectedCommit = fixture.commit();
	assert.throws(
		() =>
			publishInputs({
				...environment,
				GITHUB_RUN_ID: "43",
				PREVIEW_SITE_PRECHECK: `43/2/sample/${rejectedCommit}/${scope.releaseRun}/${scope.attempt}`,
			}),
		/PREVIEW_DEPLOY_INPUT_INVALID/u,
	);
});

test("only the selected Worker candidate Scope can reach the deploy archive", (t) => {
	const f = publisher(t, "p2", "deploy");
	const path = ".secrets/p2/config/worker/browser-conformance-candidate.json";
	const installationPath = f.file(".secrets/p2/material/installation.json");
	const materialsPath = f.file("environments/p2/deploy-materials.json");
	const installation = JSON.parse(readFileSync(installationPath));
	const namespaceUid = installation.installationId;
	writeFileSync(
		installationPath,
		JSON.stringify({ ...installation, namespaceUid }),
	);
	writeFileSync(
		materialsPath,
		JSON.stringify({
			...JSON.parse(readFileSync(materialsPath)),
			namespaceUid,
		}),
	);
	const source = "c".repeat(40);
	writeFileSync(
		f.event,
		JSON.stringify({
			inputs: { command: "deploy", slot: "p2", source_sha: source },
		}),
	);
	const scope = {
		schemaVersion: 1,
		namespace: "agent-infra-preview-p2",
		source,
		releaseRun: 98,
		attempt: 2,
		validUntil: Date.now() + 30 * 60_000,
		userIds: ["fixture-owner"],
	};
	mkdirSync(dirname(f.file(path)), { recursive: true });
	const initial = f.commit();
	assert.equal(publishInputs(f.env).commit, initial);
	const withoutScope = readFileSync(f.secretFile);
	const next = { ...f.env, GITHUB_RUN_ID: "43" };
	for (const override of [
		{ namespace: "agent-infra-preview-p1" },
		{ source: "b".repeat(40) },
		{ validUntil: 1 },
		{ userIds: [] },
		{ schemaVersion: 2 },
	]) {
		writeFileSync(f.file(path), JSON.stringify({ ...scope, ...override }));
		f.commit();
		assert.throws(() => publishInputs(next), /PREVIEW_DEPLOY_INPUT_INVALID/);
		assert.deepEqual(readFileSync(f.secretFile), withoutScope);
	}
	rmSync(f.file(path));
	for (const wrongPath of [
		path.replace("/worker/", "/api/"),
		path.replace("browser-conformance-candidate", "browser-deployment-release"),
	]) {
		mkdirSync(dirname(f.file(wrongPath)), { recursive: true });
		writeFileSync(f.file(wrongPath), JSON.stringify(scope));
		f.commit();
		assert.throws(() => publishInputs(next), /PREVIEW_DEPLOY_INPUT_INVALID/);
		assert.deepEqual(readFileSync(f.secretFile), withoutScope);
		rmSync(f.file(wrongPath));
	}
	const lane = JSON.parse(readFileSync(f.file("environments/p2/lane.json")));
	const claudePaseo = {
		slot: "p2",
		clusterUid: lane.cluster.kubeSystemUid,
		namespaceUid,
		installationId: installation.installationId,
		agentId: "named-claude",
		configurationRevision: 1,
		templateId: "claude",
		transport: "paseo-sdk-pod",
		imageDigest: `sha256:${"c".repeat(64)}`,
		browserDeclarationSha256: "b".repeat(64),
	};
	writeFileSync(
		f.file(path),
		JSON.stringify({ ...scope, claudePaseo: { ...claudePaseo, slot: "p3" } }),
	);
	f.commit();
	assert.throws(() => publishInputs(next), /PREVIEW_DEPLOY_INPUT_INVALID/);
	assert.deepEqual(readFileSync(f.secretFile), withoutScope);
	const namedScope = { ...scope, claudePaseo };
	writeFileSync(f.file(path), JSON.stringify(namedScope));
	const sha = f.commit();
	assert.equal(publishInputs(next).commit, sha);
	const unpack = join(f.dir, "candidate-projection");
	mkdirSync(unpack);
	const root = readInputs(unpack, "fake", sha, next, "p2");
	assert.deepEqual(JSON.parse(readFileSync(join(root, path))), namedScope);
	assert.equal(
		existsSync(join(root, path.replace("/worker/", "/api/"))),
		false,
	);

	const advance = Date.now();
	t.mock.method(Date, "now", () => advance + 31 * 60_000);
	const expiredRun = { ...next, GITHUB_RUN_ID: "44" };
	assert.equal(publishInputs(expiredRun).commit, sha);
	const withdrawnProjection = join(f.dir, "withdrawal-projection");
	mkdirSync(withdrawnProjection);
	const withdrawalRoot = readInputs(
		withdrawnProjection,
		"fake",
		sha,
		expiredRun,
		"p2",
	);
	assert.deepEqual(
		JSON.parse(readFileSync(join(withdrawalRoot, path))),
		namedScope,
	);
	writeFileSync(
		f.event,
		JSON.stringify({
			inputs: {
				command: "deploy",
				slot: "p2",
				source_sha: source,
				replace: true,
			},
		}),
	);
	assert.throws(
		() => publishInputs({ ...expiredRun, GITHUB_RUN_ID: "45" }),
		/PREVIEW_DEPLOY_INPUT_INVALID/,
	);
});

test("the approved Git Owner identity survives publication and Helm projection without permitting material overrides", async (t) => {
	const f = publisher(t, "p5", "deploy");
	const environment = "environments/p5/";
	const base = ".secrets/p5/";
	const scope = "config/api/deployment-identities.json";
	const owner = { subjects: { owner: { userId: "fixture-owner" } } };
	const uid = "abcdef12-1111-1111-1111-111111111111";
	const digest = "sha256:" + "a".repeat(64);
	const sourceSha = "c".repeat(40);
	const templates = ["claude", "codex", "opencode", "pi"];
	const browserCandidate = {
		schemaVersion: 1,
		namespace: "agent-infra-preview-p5",
		source: sourceSha,
		releaseRun: 120,
		attempt: 2,
		validUntil: Date.now() + 30 * 60_000,
		userIds: ["fixture-owner"],
	};
	writeFileSync(
		f.event,
		JSON.stringify({
			inputs: { command: "deploy", slot: "p5", source_sha: sourceSha },
		}),
	);
	const lanePath = f.file(environment + "lane.json");
	const lane = JSON.parse(readFileSync(lanePath));
	const pull = lane.images.pullPrefix;
	writeFileSync(
		lanePath,
		JSON.stringify({
			...lane,
			release: "agent-infra",
			images: {
				...lane.images,
				pullSecret: "preview-pull",
				retainedTemplateReleases: [],
			},
			standardTemplateRegistry: {
				endpoint: "https://registry.example",
				imageReferencePrefix: "registry.example",
				authentication: {
					realm: "https://registry.example/service/token",
					service: "fixture",
				},
				credentialsSecretRef: {
					name: "standard-registry",
					key: "credentials.json",
				},
				repositories: templates.map(
					(template) => "project/agent-infra/agent-runtime-" + template,
				),
			},
		}),
	);
	const install = f.file(base + "material/installation.json");
	writeFileSync(
		install,
		JSON.stringify({ ...JSON.parse(readFileSync(install)), namespaceUid: uid }),
	);
	const evidencePath = f.file(base + "evidence.json");
	const evidence = JSON.parse(readFileSync(evidencePath));
	evidence.namespace.uid = uid;
	writeFileSync(evidencePath, JSON.stringify(evidence));
	const descriptor = f.file(environment + "deploy-materials.json");
	const approved = {
		...JSON.parse(readFileSync(descriptor)),
		namespaceUid: uid,
	};
	writeFileSync(descriptor, JSON.stringify(approved));
	writeFileSync(f.file(base + "secrets.json"), JSON.stringify({ items: {} }));
	for (const role of ["api", "worker"]) {
		const directory = f.file(base + "config/" + role);
		mkdirSync(directory, { recursive: true });
		writeFileSync(
			join(directory, "oidc.json"),
			JSON.stringify({
				corporationId: "fixture",
				issuer: "https://oidc.example.test",
			}),
		);
		writeFileSync(
			join(directory, "configuration.mjs"),
			[
				`const digest = ${JSON.stringify(digest)};`,
				"const templateModelBindings=[];",
				"const config = {skillDeliveryImage:" +
					JSON.stringify(pull + "/preview/p5/platform-worker@" + digest) +
					"};",
			].join("\n"),
		);
	}
	writeFileSync(f.file(base + scope), JSON.stringify(owner));
	writeFileSync(
		f.file(base + "config/worker/browser-conformance-candidate.json"),
		JSON.stringify(browserCandidate),
	);
	const original = f.commit();
	assert.equal(publishInputs(f.env).commit, original);
	const work = join(realpathSync(f.dir), "issuer-projection");
	mkdirSync(work, { mode: 0o700 });
	const root = readInputs(work, "fake", original, f.env, "p5");
	const familyImages = {
		"platform-amd64": {
			web: "web",
			platformApi: "platform-api",
			platformWorker: "platform-worker",
			enterpriseDirectorySync: "enterprise-directory-sync",
		},
		"runtime-host": {
			runtimeHost: "agent-runtime-host",
			customBase: "custom-agent-base",
		},
		"templates-amd64": Object.fromEntries(
			templates.map((template) => [template, "agent-runtime-" + template]),
		),
	};
	const release = {
		source: {
			repository,
			sha: sourceSha,
			previewSlot: "p5",
			releaseRun: browserCandidate.releaseRun,
			attempt: browserCandidate.attempt,
		},
		manifests: Object.fromEntries(
			Object.entries(familyImages).map(([family, entries]) => [
				family,
				{
					schemaVersion: 1,
					commitSha: sourceSha,
					platform: "linux/amd64",
					images: Object.fromEntries(
						Object.entries(entries).map(([role, name]) => [
							role,
							{
								repository: "ghcr.io/agoraio-extensions/agent-infra/" + name,
								digest,
							},
						]),
					),
				},
			]),
		),
	};
	const chart = fileURLToPath(new URL("../deploy/ack/chart", import.meta.url));
	const rendered = await renderPreviewValues(
		{ id: "p5", laneRoot: root, kubeconfig: "unused" },
		release,
		{ expectedUid: uid },
	);
	assert.deepEqual(
		JSON.parse(
			Buffer.from(
				rendered.values.configuration.api["deployment-identities.json"],
				"base64",
			),
		),
		owner,
	);
	const helmValues = join(work, "rendered-values.json");
	writeFileSync(helmValues, JSON.stringify(rendered.values));
	const helm = execFileSync(
		"helm",
		[
			"template",
			"agent-infra",
			chart,
			"-n",
			"agent-infra-preview-p5",
			"-f",
			helmValues,
			"--set",
			"configuration.enabled=true",
			"--show-only",
			"templates/configuration-secrets.yaml",
		],
		{ encoding: "utf8" },
	);
	const byRole = Object.fromEntries(
		parseAllDocuments(helm).map((document) => {
			const secret = document.toJSON();
			return [
				secret.metadata.labels["app.kubernetes.io/component"],
				secret.data,
			];
		}),
	);
	const readRoleJson = (role, name) =>
		JSON.parse(Buffer.from(byRole[role][name], "base64"));
	assert.deepEqual(
		readRoleJson("platform-worker", "browser-conformance-candidate.json"),
		browserCandidate,
	);
	assert.equal(
		byRole["platform-api"]["browser-conformance-candidate.json"],
		undefined,
	);
	assert.deepEqual(
		readRoleJson("platform-worker", "browser-deployment-release.json").source,
		release.source,
	);
	const certificate = JSON.parse(
		readFileSync(join(root, environment, "certificate.json")),
	);
	const origin = certificate.publicOrigin;
	const sha = createHash("sha256")
		.update(owner.subjects.owner.userId)
		.digest("hex");
	assert.equal(
		previewOidcEvidence(
			"p5",
			{
				...rendered.values,
				publicOrigin: origin,
				platformWeb: { loginMode: "oidc" },
				previewSlot: { slot: "p5" },
			},
			{
				origin,
				users: { owner: sha.slice(0, 16), boundInDeploymentIdentities: true },
				receiptSha256: "1".repeat(64),
			},
			certificate,
		).ownerId,
		owner.subjects.owner.userId,
	);
	const previousRequests = readFileSync(f.kubeRequests, "utf8");
	writeFileSync(
		descriptor,
		JSON.stringify({
			...approved,
			files: { ...approved.files, [scope]: "json" },
		}),
	);
	f.commit();
	assert.throws(() => publishInputs(f.env), /PREVIEW_DEPLOY_INPUT_INVALID/);
	assert.ok(
		!readFileSync(f.kubeRequests, "utf8")
			.slice(previousRequests.length)
			.includes("p5-deploy-input"),
	);
});

for (const oldPhase of ["deployed", "prepared", "database-only"]) {
	test(`replacement of a ${oldPhase} preview waits for evidence and resumes on the new UID`, (t) => {
		const f = publisher(t, "p2", "deploy");
		const namespace = "agent-infra-preview-p2";
		const beforeBranch = "old-branch";
		const branch = "replacement-branch";
		const source = "c".repeat(40);
		const oldSource = "a".repeat(40);
		const newUid = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";
		const installed = JSON.parse(
			readFileSync(f.file(".secrets/p2/material/installation.json")),
		);
		const mark = "agent-infra.agora.io/";
		const epoch = Date.now();
		const sha = (value) => createHash("sha256").update(value).digest("hex");
		const lanePath = f.file("environments/p2/lane.json");
		const lane = {
			...JSON.parse(readFileSync(lanePath)),
			release: "agent-infra",
			productionHosts: [],
		};
		writeFileSync(lanePath, JSON.stringify(lane));
		const roleBinding = (kind, name) => ({
			apiVersion: "rbac.authorization.k8s.io/v1",
			kind: "RoleBinding",
			metadata: { namespace, name },
			roleRef: { apiGroup: "rbac.authorization.k8s.io", kind, name },
			...(kind === "ClusterRole"
				? {
						subjects: [
							{
								apiGroup: "rbac.authorization.k8s.io",
								kind: "User",
								name: "github:repo:AgoraIO-Extensions@110235789/agent-infra@1316991471:environment:preview",
							},
						],
					}
				: {}),
		});
		writeFileSync(
			f.file("environments/p2/deploy-access.yaml"),
			JSON.stringify(roleBinding("ClusterRole", namespace + "-deployer")),
		);
		writeFileSync(
			f.file("environments/p2/status-access.yaml"),
			[
				{
					apiVersion: "rbac.authorization.k8s.io/v1",
					kind: "Role",
					metadata: { namespace, name: "reader" },
				},
				roleBinding("Role", "reader"),
			]
				.map((object) => JSON.stringify(object))
				.join("\n---\n"),
		);
		const evidencePath = f.file(".secrets/p2/evidence.json");
		const evidence = JSON.parse(readFileSync(evidencePath));
		const writeEvidence = (namespaceUid, expiresAt = epoch + 60 * 60_000) => {
			evidence.namespace.uid = namespaceUid;
			evidence.observedAt = new Date(epoch - 60_000).toISOString();
			evidence.expiresAt = new Date(expiresAt).toISOString();
			writeFileSync(evidencePath, JSON.stringify(evidence));
		};
		writeEvidence(fixtureNamespaceUid);
		const oldNamespace = {
			metadata: {
				name: namespace,
				uid: fixtureNamespaceUid,
				resourceVersion: "1",
				creationTimestamp: new Date(epoch).toISOString(),
				labels: {
					[mark + "environment"]: "p2",
					[mark + "bootstrap-id"]: installed.installationId,
					[mark + "preview-status"]:
						oldPhase === "prepared" ? "initializing" : "ready",
				},
				annotations: {
					[mark + "p2-created-attempt"]: "39/1",
					[mark + "p2-created-branch-sha256"]: sha(beforeBranch),
					...(oldPhase === "prepared"
						? { [mark + "p2-prepared-source"]: oldSource }
						: {}),
				},
				finalizers: oldPhase === "prepared" ? [mark + "p2-bootstrap"] : [],
			},
		};
		const previous =
			oldPhase !== "prepared"
				? {
						branch: beforeBranch,
						sourceSha: oldSource,
						recordRun: "39",
						recordAttempt: "1",
					}
				: undefined;
		const state = join(f.dir, "replace-state.json");
		writeFileSync(
			state,
			JSON.stringify({
				live: oldNamespace,
				deployed: previous,
				databaseOnly: oldPhase === "database-only",
				checkedBindings: [],
				deletes: [],
				business: [],
				backup: {
					apiVersion: "v1",
					kind: "Secret",
					type: "Opaque",
					metadata: {
						name: "p2-certificate-backup",
						namespace: "agent-infra-preview-control",
						uid: "33333333-3333-3333-3333-333333333333",
						resourceVersion: "2",
						annotations: { [mark + "certificate-backup"]: "p2" },
					},
					data: {},
				},
			}),
		);
		const bin = join(f.dir, "fake-bin");
		const script = (name, code) =>
			writeFileSync(join(bin, name), `#!${process.execPath}\n${code}\n`, {
				mode: 0o700,
			});
		const kubectl = join(bin, "kubectl");
		writeFileSync(join(bin, "publisher-kubectl"), readFileSync(kubectl), {
			mode: 0o700,
		});
		const toolGlobals = `const fs=require('node:fs');const path=${JSON.stringify(state)};const s=JSON.parse(fs.readFileSync(path));const a=process.argv.slice(2);const has=x=>a.includes(x);const print=o=>process.stdout.write(typeof o==='string'?o:JSON.stringify(o));const save=()=>fs.writeFileSync(path,JSON.stringify(s));`;
		script(
			"kubectl",
			toolGlobals +
				`
			const mark=${JSON.stringify(mark)}, ns=${JSON.stringify(namespace)};
			const output=a[a.indexOf('-o')+1]??'';
			const data=(fields)=>Object.fromEntries(Object.entries(fields).map(([k,v])=>[k,Buffer.from(v).toString('base64')]));
			if(has('p2-input-source')||has('p2-deploy-input'))process.exit(require('node:child_process').spawnSync(${JSON.stringify(join(bin, "publisher-kubectl"))},a,{stdio:'inherit'}).status??1);
			if(has('auth')) print('yes');
			else if(has('get')&&has('p2-certificate-backup')) {
				const m=s.backup.metadata;
				if(output.startsWith('go-template='))print(['Secret','Opaque',m.uid,m.resourceVersion,'','p2',m.annotations[mark+'p2-replacement']??''].join('|'));
				else print(s.backup);
			}else if(has('replace')){
				const object=JSON.parse(fs.readFileSync(0,'utf8'));
				if(object.metadata.name!=='p2-certificate-backup'||object.metadata.uid!==s.backup.metadata.uid||object.metadata.resourceVersion!==s.backup.metadata.resourceVersion)process.exit(1);
				object.metadata.resourceVersion=String(Number(object.metadata.resourceVersion)+1);s.backup=object;save();print('secret/p2-certificate-backup');
			}else if(has('patch')&&has('namespace')){
				const object=s.live;
				const changes=JSON.parse(a[a.indexOf('-p')+1]);
				if(changes[0].value!==object.metadata.uid||changes[1].value!==object.metadata.resourceVersion)process.exit(1);
				for(const row of changes.slice(2)){
					const [field,key]=row.path.slice('/metadata/'.length).split('/');
					if(key)object.metadata[field][key.replace('~1','/')]=row.value;
					else object.metadata[field]=row.value;
				}
				object.metadata.resourceVersion=String(Number(object.metadata.resourceVersion)+1);save();print(object);
			}else if(has('get')&&has('kube-system')) print(output.startsWith('jsonpath')?${JSON.stringify(fixtureClusterUid)}:{metadata:{uid:${JSON.stringify(fixtureClusterUid)}}});
			else if(has('get')&&has('namespace')) { if(s.live)print(output.startsWith('jsonpath')?s.live.metadata.uid:s.live); }
			else if(has('get')&&has('secrets')&&has('type=helm.sh/release.v1')) { if(s.deployed)print('sh.helm.release.v1.agent-infra.v1|'+s.live.metadata.uid+'|1|1|deployed'); }
			else if(has('get')&&has('preview-slot-status')){
				if(s.deployed&&s.databaseOnly)print({metadata:{name:'preview-slot-status',namespace:ns,uid:'11111111-1111-1111-1111-111111111111',resourceVersion:'2'},data:data({state:'changing',slot:'p2',namespaceUid:s.live.metadata.uid,runId:s.deployed.recordRun,attempt:s.deployed.recordAttempt})});
				else if(s.deployed)print({metadata:{name:'preview-slot-status',namespace:ns,resourceVersion:'2'},data:data({state:'deployed',slot:'p2',namespaceUid:s.live.metadata.uid,revision:'1',branch:s.deployed.branch,sourceSha:s.deployed.sourceSha,runId:s.deployed.recordRun,attempt:s.deployed.recordAttempt})});
				else if(s.marker)print(s.marker);
			}else if(has('get')&&has('preview-installation-material')){if(s.material)print(s.material);else if(s.databaseOnly)print({type:'Opaque',immutable:true,metadata:{namespace:ns,name:'preview-installation-material',annotations:{[mark+'namespace-uid']:s.live.metadata.uid,[mark+'bootstrap-id']:s.live.metadata.labels[mark+'bootstrap-id']},ownerReferences:[{kind:'Namespace',apiVersion:'v1',name:ns,uid:s.live.metadata.uid}]},data:{}});}
			else if(has('get')&&has('--raw'))print({metadata:{name:a[a.indexOf('--raw')+1].split('/').at(-2),namespace:ns,generation:1},spec:{replicas:1},status:{readyReplicas:1,observedGeneration:1}});
			else if(has('get')&&has('--ignore-not-found')){}
			else if(has('apply')) { s.access=(s.access??0)+1;save();print('rolebinding/fixture'); }
			else if(has('create')){
				const obj=JSON.parse(fs.readFileSync(0,'utf8'));
				if(has('--dry-run=client'))print(obj);
				else if(obj.kind==='Namespace'){if(s.live)process.exit(1);obj.metadata.uid=${JSON.stringify(newUid)};obj.metadata.creationTimestamp=new Date().toISOString();obj.metadata.resourceVersion='1';s.live=obj;save();print(obj);}
				else if(obj.metadata.name==='preview-slot-status'){s.marker={metadata:{...obj.metadata,uid:${JSON.stringify(newUid)},resourceVersion:'1'},data:data(obj.stringData)};save();print(s.marker);}
				else if(obj.metadata.name==='preview-installation-material'){s.material=obj;save();print(obj);}
			}else process.exit(1);
		`,
		);
		script(
			"helm",
			toolGlobals +
				`if(has('list')&&has('--short')){if(s.deployed)print('agent-infra');}else if(has('list'))print(s.deployed?[{name:'agent-infra',namespace:${JSON.stringify(namespace)},revision:'1',status:'deployed'}]:[]);else if(has('history'))print([{revision:1,status:'deployed'}]);else if(has('get')&&has('values'))print({previewSlot:{slot:'p2',branch:s.deployed.branch,sourceSha:s.deployed.sourceSha,runId:s.deployed.recordRun,attempt:s.deployed.recordAttempt},...(s.databaseOnly?{configuration:{api:{'standard-template-target.json':'fixture'}},bootstrap:{databaseOnly:true}}:{})});else process.exit(1);`,
		);
		script(
			"gh",
			toolGlobals +
				`const request=a.at(-1);if(/\\/compare\\/[0-9a-f]{40}\\.\\.\\.main$/.test(request)){print({status:'ahead'});process.exit(0);}const [,id,attempt]=/runs\\/(\\d+)\\/attempts\\/(\\d+)$/.exec(request)??[];if(!id)process.exit(1);print({id,run_attempt:attempt,status:'completed',repository:{full_name:${JSON.stringify(repository)}},head_repository:{full_name:${JSON.stringify(repository)}},path:'.github/workflows/deploy-preview.yml',event:'workflow_dispatch',head_branch:'main',display_title:'deploy-preview | p2 | '+(id==='39'&&${JSON.stringify(oldPhase)}==='prepared'?'prepare-namespace':'deploy'),conclusion:'success'});`,
		);
		script("pnpm", "process.exit(0);");
		const singleAgentModule = new URL(
			"../deploy/ack/preview-single-agent.ts",
			import.meta.url,
		).href;
		const ownershipFixture = `import fs from "node:fs";
			export function renderPreviewChart({slot,options}) {
				const state = JSON.parse(fs.readFileSync(${JSON.stringify(state)}));
				const path = slot.laneRoot + "/.secrets/p2/material/installation.json";
				const material = JSON.parse(fs.readFileSync(path));
				state.checkedBindings.push({ namespaceUid: material.namespaceUid, expectedUid: options.expectedUid });
				fs.writeFileSync(${JSON.stringify(state)}, JSON.stringify(state));
				return {};
			}`;
		const bindingFixtures = {
			"preview-chart.ts": ownershipFixture,
			"preview-single-agent.ts": `export { hasPreviewSingleAgentInput, readInstalledPreviewSingleAgentRelease } from "${singleAgentModule}";
				export async function previewSingleAgentRelease() {}`,
		};
		const bindingFixturesFile = join(f.dir, "replacement-bindings.json");
		writeFileSync(bindingFixturesFile, JSON.stringify(bindingFixtures));
		const hooks = join(f.dir, "replacement-fixture.mjs");
		writeFileSync(
			hooks,
			`import { registerHooks } from 'node:module';
		const state=${JSON.stringify(state)};
		const fake={
			'./source-checkout.ts':\`import fs from 'node:fs';import {join} from 'node:path';export function checkoutSource(sha,dir){const root=join(dir,'deploy/ack');fs.mkdirSync(join(root,'chart'),{recursive:true});fs.writeFileSync(join(root,'chart/Chart.yaml'),'');for(const [m,body] of Object.entries(JSON.parse(fs.readFileSync(${JSON.stringify(bindingFixturesFile)}))))fs.writeFileSync(join(root,m),body);for(const [m,body] of Object.entries(${JSON.stringify(appScriptBodies)}))fs.writeFileSync(join(dir,m),body);fs.writeFileSync(join(root,'preview-material.ts'),'export const verifyPreviewSlotMaterial=()=>{}, verifyPreviewMaterialProjection=()=>({messagingEnabled:false});');fs.writeFileSync(join(root,'preview-registry-pull.ts'),'export const verifyPreviewPullImages=()=>{};');fs.writeFileSync(join(root,'preview-claude-paseo-withdrawal.ts'),'export const readPendingClaudePaseoWithdrawal=()=>undefined;');fs.writeFileSync(join(root,'preview-helm-write.ts'),\\\`import fs from 'node:fs';export async function applyPreviewHelm({env,namespaceUid}){const path=\${JSON.stringify(state)};const s=JSON.parse(fs.readFileSync(path));const release=JSON.parse(fs.readFileSync(env.AGENT_INFRA_RELEASE_FILE));s.business.push(namespaceUid);s.databaseOnly=false;s.deployed={branch:release.source.branch,sourceSha:release.source.sha,recordRun:env.GITHUB_RUN_ID,recordAttempt:env.GITHUB_RUN_ATTEMPT};fs.writeFileSync(path,JSON.stringify(s));return {revision:1};}\\\`);}\`,
			'./preview-deploy-materials.ts':'export const projectPreviewDeployMaterials=()=>()=>{};',
			'./preview-platform-access.ts':'export const verifyPreviewPlatformAccess=()=>{};',
			'./preview-certificate.ts':'export const runPreviewCertificate=()=>{};',
			'./preview-destroy.ts':\`import fs from 'node:fs';import {createHash} from 'node:crypto';export function destroyPreviewInstallation(slot,uid,work,env){const s=JSON.parse(fs.readFileSync(\${JSON.stringify(state)}));if(uid!==s.live.metadata.uid||env.CONFIRM_DESTROY!==${JSON.stringify(namespace)}+'/'+uid)throw Error('wrong cleanup target');s.deletes.push(uid);delete s.live;delete s.deployed;delete s.marker;s.databaseOnly=false;const p='agent-infra.agora.io/p2-';Object.assign(s.backup.metadata.annotations,{[p+'destroy-uid']:uid,[p+'destroy-certificate']:'never-issued',[p+'destroy-certificate-sha256']:createHash('sha256').update('').digest('hex')});fs.writeFileSync(\${JSON.stringify(state)},JSON.stringify(s));if(env.FIXTURE_INTERRUPT_REPLACE==='1')throw Error('PREVIEW_DESTROY_INCOMPLETE');}\`,
		};
		registerHooks({resolve(s,c,n){return Object.hasOwn(fake,s)?n('data:text/javascript,'+encodeURIComponent(fake[s]),c):n(s,c);}});
		`,
		);
		const release = Buffer.from(
			JSON.stringify({
				source: {
					repository,
					sha: source,
					branchSha256: sha(branch),
					previewSlot: "p2",
				},
			}),
		).toString("base64");
		const current = () => JSON.parse(readFileSync(state));
		const run = (
			id,
			commit,
			replace,
			attempt = "1",
			selectedSource = source,
			interrupt = false,
			requestedBranch = branch,
		) => {
			writeFileSync(
				f.event,
				JSON.stringify({
					inputs: {
						command: "deploy",
						slot: "p2",
						branch: requestedBranch,
						source_sha: selectedSource,
						replace,
					},
				}),
			);
			const env = {
				...f.env,
				GITHUB_RUN_ID: id,
				GITHUB_RUN_ATTEMPT: attempt,
				GITHUB_SHA: source,
				GH_TOKEN: "fixture",
				PREVIEW_PRIVATE_SHA: commit,
				PREVIEW_TEST_ALLOW_LOGS: "1",
				PREVIEW_RELEASE:
					requestedBranch === branch
						? release
						: Buffer.from(
								JSON.stringify({
									source: {
										repository,
										sha: source,
										branchSha256: sha(requestedBranch),
										previewSlot: "p2",
									},
								}),
							).toString("base64"),
				FIXTURE_INTERRUPT_REPLACE: interrupt ? "1" : "0",
			};
			assert.equal(publishInputs(env).commit, commit);
			return spawnSync(process.execPath, ["--import", hooks, writer], {
				env,
				encoding: "utf8",
			});
		};
		if (oldPhase === "prepared") rmSync(evidencePath);
		const firstCommit = f.commit();
		if (oldPhase === "database-only") {
			const initial = current();
			const continued = run(
				"40",
				firstCommit,
				false,
				"1",
				source,
				false,
				beforeBranch,
			);
			assert.equal(continued.status, 0, continued.stderr);
			assert.deepEqual(current().business, [fixtureNamespaceUid]);
			assert.deepEqual(current().deletes, []);
			assert.deepEqual(current().checkedBindings, [
				{ namespaceUid: fixtureNamespaceUid, expectedUid: fixtureNamespaceUid },
			]);
			writeFileSync(state, JSON.stringify(initial));
		}
		let preparationAttempt = 1;
		let retryCommit = firstCommit;
		if (oldPhase === "prepared") {
			const interrupted = run("42", firstCommit, true, "1", source, true);
			assert.match(interrupted.stderr, /PREVIEW_DESTROY_INCOMPLETE/);
			assert.equal(current().live, undefined);
			assert.deepEqual(current().deletes, [fixtureNamespaceUid]);
			assert.deepEqual(current().business, []);
			writeEvidence(fixtureNamespaceUid, epoch - 1);
			retryCommit = f.commit();
			preparationAttempt++;
		}
		const prepared = run("42", retryCommit, true, String(preparationAttempt));
		assert.equal(prepared.status, 0, prepared.stderr);
		assert.equal(JSON.parse(prepared.stdout).state, "replacement-prepared");
		if (oldPhase === "database-only")
			assert.deepEqual(current().checkedBindings, [{}]);
		assert.equal(JSON.parse(prepared.stdout).namespaceUid, newUid);
		assert.equal(
			JSON.parse(current().backup.metadata.annotations[mark + "p2-replacement"])
				.newUid,
			newUid,
		);
		assert.deepEqual(current().deletes, [fixtureNamespaceUid]);
		assert.deepEqual(current().business, []);
		assert.equal(
			current().live.metadata.labels[mark + "preview-status"],
			"initializing",
		);
		const waiting = run(
			"42",
			retryCommit,
			true,
			String(preparationAttempt + 1),
		);
		assert.equal(waiting.status, 0, waiting.stderr);
		assert.equal(JSON.parse(waiting.stdout).state, "replacement-prepared");
		assert.deepEqual(current().deletes, [fixtureNamespaceUid]);
		writeEvidence(fixtureNamespaceUid);
		const staleCommit = oldPhase === "prepared" ? f.commit() : firstCommit;
		const stale = run("43", staleCommit, false);
		assert.match(stale.stderr, /PREVIEW_NETWORKPOLICY_INPUT_INVALID/);
		assert.deepEqual(current().business, []);
		writeEvidence(newUid, epoch - 1);
		const expiredCommit = f.commit();
		assert.throws(() => run("44", expiredCommit, false), /EVIDENCE_EXPIRED/);
		assert.deepEqual(current().business, []);
		writeEvidence(newUid);
		const nextCommit = f.commit();
		assert.notEqual(nextCommit, firstCommit);
		const successor = current();
		const laterUid = "dddddddd-dddd-dddd-dddd-dddddddddddd";
		writeFileSync(
			state,
			JSON.stringify({
				...successor,
				live: { metadata: { ...successor.live.metadata, uid: laterUid } },
			}),
		);
		writeEvidence(laterUid);
		const displacedCommit = f.commit();
		assert.match(
			run("44", displacedCommit, false).stderr,
			/PREVIEW_REPLACE_TARGET_CHANGED/,
		);
		assert.deepEqual(current().business, []);
		writeFileSync(state, JSON.stringify(successor));
		writeEvidence(newUid);
		const restoredCommit = f.commit();
		const wrongSource = run("45", restoredCommit, false, "1", "b".repeat(40));
		assert.match(wrongSource.stderr, /PREVIEW_REPLACE_TARGET_CHANGED/);
		assert.deepEqual(current().business, []);
		const continued = run("46", restoredCommit, false);
		assert.equal(continued.status, 0, continued.stderr);
		assert.equal(JSON.parse(continued.stdout).revision, 1);
		assert.deepEqual(current().business, [newUid]);
		assert.deepEqual(current().deletes, [fixtureNamespaceUid]);
	});
}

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
