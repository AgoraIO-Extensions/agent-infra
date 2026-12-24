import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
	appendFileSync,
	closeSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { gunzipSync } from "node:zlib";
import { appSourceModules } from "../deploy/ack/app-executor.ts";
import {
	loggedChild,
	networkPolicyEnvironment,
	openPreviewLog,
	previewCommand,
	previewFailureCode,
	previewStepErrorCodes,
	reclaimPreviewOrdinaryDiff,
	savePreviewLog,
	selectPreviewAppSource,
	writeRelease,
} from "../deploy/ack/preview-deploy.ts";
import { previewOrdinaryReclaimAnnotation } from "../deploy/ack/preview-ordinary-diff.ts";
import { p3Deadline } from "../deploy/ack/preview-p3-sequence.ts";

function fixture(t) {
	const dir = mkdtempSync(join(tmpdir(), "preview-apply-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const repository = "AgoraIO-Extensions/agent-infra";
	const event = join(dir, "event.json");
	const env = {
		GITHUB_REPOSITORY: repository,
		GITHUB_REF: "refs/heads/main",
		GITHUB_REF_PROTECTED: "true",
		GITHUB_WORKFLOW_REF:
			repository + "/.github/workflows/deploy-preview.yml@refs/heads/main",
		GITHUB_EVENT_NAME: "workflow_dispatch",
		GITHUB_SHA: "a".repeat(40),
		PREVIEW_PRIVATE_SHA: "b".repeat(40),
		GITHUB_RUN_ID: "99",
		GITHUB_RUN_ATTEMPT: "2",
		GITHUB_EVENT_PATH: event,
		RUNNER_TEMP: dir,
	};
	return { dir, repository, env, event };
}

test("ordinary reclaim writes one mode with a resourceVersion CAS and rejects the opposite mode", (t) => {
	t.mock.timers.enable({ apis: ["Date"], now: p3Deadline - 120_000 });
	const uid = "11111111-1111-4111-8111-111111111111";
	const descriptor = {
		schemaVersion: 1,
		kind: "p3-ordinary-diff",
		previousApply: {
			run: 42,
			attempt: 1,
			creator: { run: 42, attempt: 1 },
			source: { uid, resourceVersion: "7" },
			snapshot: {
				namespace: "agent-infra-preview-p3",
				installationId: "22222222-2222-4222-8222-222222222222",
				namespaceUid: "33333333-3333-4333-8333-333333333333",
				revision: 9,
				applicationSha: "a".repeat(40),
				ordinaryPackageSha256: "b".repeat(64),
				materialsSha256: "c".repeat(64),
				manifestSha256: "d".repeat(64),
			},
		},
		diffDigest: "e".repeat(64),
		purpose: "reclaim test",
		startsAt: Date.now() - 1000,
		expiresAt: Date.now() + 60_000,
	};
	let source = {
		metadata: { uid, resourceVersion: "8", annotations: {} },
	};
	let replaces = 0;
	const kube = (args, input) => {
		if (args[0] === "get") return JSON.stringify({ ...source });
		assert.equal(args[0], "replace");
		replaces++;
		const object = JSON.parse(input);
		assert.equal(object.metadata.uid, uid);
		assert.equal(object.metadata.resourceVersion, "8");
		source = {
			...object,
			metadata: { ...object.metadata, resourceVersion: "9" },
		};
		return "secret/p3-input-source";
	};
	const normal = reclaimPreviewOrdinaryDiff(
		kube,
		descriptor,
		{ uid, resourceVersion: "8" },
		"normal",
	);
	assert.equal(normal.complete, true);
	assert.equal(
		JSON.parse(source.metadata.annotations[previewOrdinaryReclaimAnnotation])
			.mode,
		"normal",
	);
	assert.throws(
		() =>
			reclaimPreviewOrdinaryDiff(
				kube,
				descriptor,
				{ uid, resourceVersion: "9" },
				"abort",
			),
		/PREVIEW_ORDINARY_RECLAIM_CONFLICT/,
	);
	assert.equal(replaces, 1);
	source = { metadata: { uid, resourceVersion: "8", annotations: {} } };
	const abort = reclaimPreviewOrdinaryDiff(
		kube,
		descriptor,
		{ uid, resourceVersion: "8" },
		"abort",
	);
	assert.equal(abort.complete, true);
	assert.throws(
		() =>
			reclaimPreviewOrdinaryDiff(
				kube,
				descriptor,
				{ uid, resourceVersion: "9" },
				"normal",
			),
		/PREVIEW_ORDINARY_RECLAIM_CONFLICT/,
	);
});

test("a preview failure prints only its code and its child-process output error codes", () => {
	const failed = Object.assign(
		new Error(
			"Command failed: helm --kubeconfig /tmp/k upgrade --install agent-infra /chart",
		),
		{
			status: 1,
			stdout: "",
			stderr:
				"Error: UPGRADE FAILED: PREVIEW_CHART_HOST_INVALID: preview.internal.example 10.1.2.3 password=SECRET_X",
		},
	);
	assert.equal(previewFailureCode(failed), "PREVIEW_DEPLOYMENT_FAILED");
	assert.deepEqual(previewStepErrorCodes(failed), [
		"PREVIEW_CHART_HOST_INVALID",
	]);
	assert.deepEqual(
		previewStepErrorCodes(
			Object.assign(new Error("Command failed"), {
				status: 1,
				stdout: null,
				stderr: null,
			}),
		),
		[],
	);
	assert.equal(
		previewStepErrorCodes(new Error("PREVIEW_HELM_TARGET_CHANGED")),
		undefined,
	);
	assert.equal(
		previewFailureCode(
			new Error("PREVIEW_RENDER_CACHE_LIMIT: 9 groups exceed the limit 8"),
		),
		"PREVIEW_RENDER_CACHE_LIMIT",
	);
	assert.equal(
		previewFailureCode(new Error("PREVIEW_HELM_TARGET_CHANGED")),
		"PREVIEW_HELM_TARGET_CHANGED",
	);
	assert.equal(
		previewFailureCode(new Error("PREVIEW_X detail")),
		"PREVIEW_DEPLOYMENT_FAILED",
	);
});

test("a dependency step writing to the private log keeps its own error codes for the result", (t) => {
	const { dir } = fixture(t);
	const log = join(dir, "command.log");
	const fd = openPreviewLog(log);
	t.after(() => closeSync(fd));
	appendFileSync(fd, "Error: EARLIER_STEP_FAILED\n");
	const failure =
		"Error: PNPM_BUILD_FAILED: preview.internal.example password=SECRET_X";
	assert.throws(
		() =>
			loggedChild(
				log,
				fd,
				process.execPath,
				[
					"-e",
					`console.log("building"); console.error(${JSON.stringify(failure)}); process.exit(1);`,
				],
				{},
			),
		(error) => {
			assert.deepEqual(previewStepErrorCodes(error), ["PNPM_BUILD_FAILED"]);
			return true;
		},
	);
	assert.ok(readFileSync(log, "utf8").includes(failure));
});

test("only the protected workflow and exact slot confirmation can select destroy", (t) => {
	const { env, event } = fixture(t);
	for (const name of ["", "p2", "prod"]) {
		writeFileSync(
			event,
			JSON.stringify({ inputs: { command: "destroy", confirm_slot: name } }),
		);
		assert.throws(
			() => previewCommand(env),
			/PREVIEW_DESTROY_CONFIRMATION_REQUIRED/u,
		);
	}
	writeFileSync(
		event,
		JSON.stringify({ inputs: { command: "destroy", confirm_slot: "p1" } }),
	);
	assert.deepEqual(previewCommand(env), { slot: "p1", command: "destroy" });
	assert.throws(
		() => previewCommand({ ...env, GITHUB_REF_PROTECTED: "false" }),
		/PREVIEW_EXECUTOR_UNTRUSTED/u,
	);
});

test("all five slots select the same public command and reject foreign or unconfirmed inputs", (t) => {
	const { env, event } = fixture(t);
	for (const slot of ["p1", "p2", "p3", "p4", "p5", "prod"]) {
		for (const command of ["deploy", "accept", "destroy"]) {
			writeFileSync(
				event,
				JSON.stringify({
					inputs: {
						slot,
						command,
						branch: "main",
						source_sha: env.GITHUB_SHA,
						confirm_slot: slot,
					},
				}),
			);
			if (slot === "prod")
				assert.throws(() => previewCommand(env), /PREVIEW_SLOT_INVALID/u);
			else {
				assert.deepEqual(previewCommand(env), {
					slot,
					command,
					...(command === "deploy" && {
						branch: "main",
						sourceSha: env.GITHUB_SHA,
						replace: false,
					}),
				});
				assert.throws(
					() =>
						previewCommand({ ...env, GITHUB_REPOSITORY: "fork/agent-infra" }),
					/PREVIEW_EXECUTOR_UNTRUSTED/u,
				);
			}
		}
	}
});

test("namespace preparation uses the protected selected-slot writer and rejects replace", (t) => {
	const { env, event } = fixture(t);
	const request = {
		command: "prepare-namespace",
		slot: "p2",
		branch: "main",
		source_sha: env.GITHUB_SHA,
	};
	writeFileSync(event, JSON.stringify({ inputs: request }));
	assert.deepEqual(previewCommand(env), {
		command: "prepare-namespace",
		slot: "p2",
		branch: "main",
		sourceSha: env.GITHUB_SHA,
	});
	for (const input of [
		{ ...request, replace: true },
		{ ...request, confirm_slot: "p2" },
	]) {
		writeFileSync(event, JSON.stringify({ inputs: input }));
		assert.throws(
			() => previewCommand(env),
			/PREVIEW_NAMESPACE_PREPARE_INVALID/,
		);
	}
});

test("empty first-install recovery requires a protected dispatch with a pinned target", (t) => {
	const { env, event } = fixture(t);
	const namespaceUid = "9fc8decb-2c40-45b7-9cf0-4150ca102907";
	const markerUid = "6fc8decb-2c40-45b7-9cf0-4150ca102907";
	const request = {
		command: "deploy",
		slot: "p2",
		branch: "work/preview",
		source_sha: env.GITHUB_SHA,
		recovery_target: `${namespaceUid}/${markerUid}/1234`,
	};
	const select = (inputs, executor = env) => {
		writeFileSync(event, JSON.stringify({ inputs }));
		return previewCommand(executor);
	};
	assert.deepEqual(select(request), {
		command: request.command,
		slot: "p2",
		branch: request.branch,
		sourceSha: request.source_sha,
		replace: false,
		recovery: { namespaceUid, markerUid, resourceVersion: "1234" },
	});
	for (const overrides of [
		{ slot: "prod" },
		{ slot: "" },
		{ replace: "true" },
		{ confirm_slot: "p2" },
		{ command: "destroy" },
		{ command: "accept" },
		{ command: "prepare-namespace" },
		{ recovery_target: `${namespaceUid}/${markerUid}` },
		{ source_sha: "main" },
	])
		assert.throws(() => select({ ...request, ...overrides }), /PREVIEW_/u);
	for (const overrides of [
		{ GITHUB_EVENT_NAME: "pull_request" },
		{ GITHUB_REF: "refs/heads/feature" },
		{ GITHUB_REF_PROTECTED: "false" },
		{ GITHUB_REPOSITORY: "fork/agent-infra" },
		{ GITHUB_WORKFLOW_REF: "another-workflow" },
	])
		assert.throws(
			() => select(request, { ...env, ...overrides }),
			/PREVIEW_EXECUTOR_UNTRUSTED/u,
		);
});

test("the private release reconstructs the event branch after checking the approved source and branch hash", (t) => {
	const { dir, repository, env, event } = fixture(t);
	const branch = "work/preview";
	const hash = createHash("sha256").update(branch).digest("hex");
	const file = join(dir, "release.json");
	writeFileSync(
		event,
		JSON.stringify({
			inputs: { command: "deploy", branch, source_sha: env.GITHUB_SHA },
		}),
	);
	assert.deepEqual(previewCommand(env), {
		slot: "p1",
		command: "deploy",
		replace: false,
		branch,
		sourceSha: env.GITHUB_SHA,
	});
	for (const value of [true, "true", false, "false", "yes"]) {
		writeFileSync(
			event,
			JSON.stringify({
				inputs: {
					command: "deploy",
					branch,
					source_sha: env.GITHUB_SHA,
					replace: value,
				},
			}),
		);
		if (value === "yes")
			assert.throws(() => previewCommand(env), /PREVIEW_REPLACE_INPUT_INVALID/);
		else
			assert.equal(
				previewCommand(env).replace,
				value === true || value === "true",
			);
	}
	const encode = (source) =>
		Buffer.from(JSON.stringify({ source, manifests: {} })).toString("base64");
	const profile = {
		pullPrefix: "registry.test/server/apps",
		releasePullPrefix: "registry.test/server/apps/preview/p1",
	};
	const source = {
		previewSlot: "p1",
		repository,
		sha: env.GITHUB_SHA,
		branchSha256: hash,
	};
	for (const change of [
		{ sha: "c".repeat(40) },
		{ repository: "fork/agent-infra" },
		{ branchSha256: "0".repeat(64) },
		{ branch: "other" },
	]) {
		assert.throws(
			() =>
				writeRelease(
					file,
					encode({ ...source, ...change }),
					branch,
					env.GITHUB_SHA,
					profile,
				),
			/PREVIEW_RELEASE_INVALID/u,
		);
		assert.ok(!existsSync(file));
	}
	for (const images of [
		undefined,
		{},
		{ pullPrefix: profile.pullPrefix },
		{ ...profile, releasePullPrefix: profile.pullPrefix + "/preview/p2" },
	]) {
		assert.throws(
			() => writeRelease(file, encode(source), branch, env.GITHUB_SHA, images),
			/PREVIEW_RELEASE_REPOSITORY_INVALID/,
		);
		assert.ok(!existsSync(file));
	}
	assert.throws(
		() =>
			writeRelease(
				file,
				encode({ ...source, previewSlot: undefined }),
				branch,
				env.GITHUB_SHA,
				profile,
			),
		/PREVIEW_RELEASE_REPOSITORY_INVALID/,
	);
	writeRelease(file, encode(source), branch, env.GITHUB_SHA, profile);
	assert.equal(JSON.parse(readFileSync(file)).source.branch, branch);
});

test("preflight output survives later deploy and verify writes through the original descriptor", (t) => {
	const { dir } = fixture(t);
	const path = join(dir, "command.log");
	const fd = openPreviewLog(path);
	try {
		assert.throws(() => openPreviewLog(path), { code: "EEXIST" });
		const command = (name) =>
			execFileSync(
				process.execPath,
				["-e", "console.log(process.argv[1])", name],
				{ stdio: ["ignore", fd, fd] },
			);
		command("bootstrap");
		appendFileSync(path, "preflight\n");
		command("deploy");
		command("verify");
	} finally {
		closeSync(fd);
	}
	const chunks = [];
	savePreviewLog(path, "99", "2", (body) =>
		chunks.push(
			gunzipSync(Buffer.from(JSON.parse(body).data["output.log.gz"], "base64")),
		),
	);
	assert.equal(
		Buffer.concat(chunks).toString(),
		"bootstrap\npreflight\ndeploy\nverify\n",
	);
});

test("all command output is retained in immutable slot-only log chunks", (t) => {
	const { dir } = fixture(t);
	const data = randomBytes(1100000);
	const path = join(dir, "private.log");
	writeFileSync(path, data);
	const bodies = [];
	assert.equal(
		savePreviewLog(path, "99", "2", (body) => bodies.push(JSON.parse(body))),
		3,
	);
	const recovered = bodies.map((secret, i) => {
		assert.equal(secret.metadata.namespace, "agent-infra-preview-p1-logs");
		assert.equal(secret.metadata.name, "preview-log-99-2-" + (i + 1));
		assert.equal(secret.immutable, true);
		assert.deepEqual(Object.keys(secret.data), ["output.log.gz"]);
		return gunzipSync(Buffer.from(secret.data["output.log.gz"], "base64"));
	});
	assert.deepEqual(Buffer.concat(recovered), data);
});

test("standalone accept selects the deployed p1 without a new branch or build", (t) => {
	const { env, event } = fixture(t);
	writeFileSync(event, JSON.stringify({ inputs: { command: "accept" } }));
	assert.deepEqual(previewCommand(env), { slot: "p1", command: "accept" });
});

test("deploy binds the required evidence and optional private config", (t) => {
	const { dir } = fixture(t);
	const laneRoot = join(dir, "lane");
	const privateDirectory = join(laneRoot, ".secrets", "p1");
	mkdirSync(privateDirectory, { recursive: true, mode: 0o700 });
	const canonicalLaneRoot = realpathSync(laneRoot);
	assert.throws(
		() => networkPolicyEnvironment(canonicalLaneRoot),
		/PREVIEW_NETWORKPOLICY_INPUT_(?:PATH_)?INVALID/u,
	);
	const evidence = join(privateDirectory, "evidence.json");
	const config = join(privateDirectory, "networkpolicy-config.json");
	writeFileSync(evidence, "fixture-evidence", { mode: 0o600 });
	const evidenceOnly = networkPolicyEnvironment(canonicalLaneRoot);
	assert.deepEqual(evidenceOnly, {
		AGENT_INFRA_NETWORKPOLICY_EVIDENCE_FILE: realpathSync(evidence),
	});
	writeFileSync(config, "fixture-config", { mode: 0o600 });
	const environment = networkPolicyEnvironment(canonicalLaneRoot);
	assert.equal(
		environment.AGENT_INFRA_NETWORKPOLICY_EVIDENCE_FILE,
		realpathSync(evidence),
	);
	assert.equal(
		environment.AGENT_INFRA_NETWORKPOLICY_ENFORCER_CONFIG_FILE,
		realpathSync(config),
	);
	rmSync(config);
	assert.deepEqual(networkPolicyEnvironment(canonicalLaneRoot), evidenceOnly);
	writeFileSync(config, "fixture-config", { mode: 0o666 });
	assert.throws(
		() => networkPolicyEnvironment(canonicalLaneRoot),
		/PREVIEW_NETWORKPOLICY_INPUT_INVALID/u,
	);
	rmSync(config);
	rmSync(evidence);
	assert.throws(
		() => networkPolicyEnvironment(canonicalLaneRoot),
		/PREVIEW_NETWORKPOLICY_INPUT_INVALID/u,
	);
});

const appSource = "c".repeat(40);

// A fake App source checkout with every App source module, minus `omit`, then changed by `change`.
function appSourceIo({ onMain = true, checkout, omit = [], change } = {}) {
	const calls = { checkout: [], onMain: [] };
	const io = {
		checkout(sha, directory) {
			calls.checkout.push({ sha, directory });
			if (checkout) return checkout();
			writeAppSource(directory, omit);
			change?.(directory);
		},
		onMain(sha) {
			calls.onMain.push(sha);
			return onMain;
		},
	};
	return { io, calls };
}

function writeAppSource(root, omit = []) {
	mkdirSync(join(root, "deploy/ack/chart"), { recursive: true });
	writeFileSync(join(root, "deploy/ack/chart/Chart.yaml"), "app-chart\n");
	for (const module of [
		"template-model-preflight.mjs",
		"template-validation.mjs",
	])
		writeFileSync(join(root, "deploy/ack", module), "");
	// A legacy App source executor is never run by the dispatch executor.
	writeFileSync(
		join(root, "deploy/ack/app-executor.json"),
		'{"schemaVersion":1,"production":1,"preview":1}',
	);
	writeFileSync(
		join(root, "deploy/ack/preview-deploy.ts"),
		`require("node:fs").writeFileSync(${JSON.stringify(join(root, "legacy-executor-ran"))}, "");\n`,
	);
	for (const module of omit) rmSync(join(root, module), { recursive: true });
}

test("#5506 a preview deploy takes only the chart of its selected source at selection", (t) => {
	const { dir, env } = fixture(t);
	const work = join(dir, "work");
	const dispatchRoot = join(dir, "main");
	mkdirSync(work);
	writeAppSource(dispatchRoot);
	const app = appSourceIo();
	const selected = selectPreviewAppSource(
		appSource,
		dispatchRoot,
		work,
		env,
		app.io,
	);
	// The scripts load only after the selected source's dependencies are installed.
	assert.deepEqual(selected, {
		root: join(work, "app"),
		modules: [appSourceModules[0]],
	});
	assert.deepEqual(app.calls.onMain, [appSource]);
	assert.deepEqual(app.calls.checkout, [
		{ sha: appSource, directory: join(work, "app") },
	]);
	assert.equal(existsSync(join(work, "app", "legacy-executor-ran")), false);

	// The dispatch commit as the selected source reuses the dispatch checkout.
	const same = appSourceIo();
	assert.deepEqual(
		selectPreviewAppSource(env.GITHUB_SHA, dispatchRoot, work, env, same.io),
		{ root: dispatchRoot, modules: [appSourceModules[0]] },
	);
	assert.deepEqual(same.calls, { checkout: [], onMain: [] });
});

test("#5506 a preview App source off main, unverified or with a missing or linked chart is refused", (t) => {
	const { dir, env } = fixture(t);
	const dispatchRoot = join(dir, "main");
	writeAppSource(dispatchRoot);
	let round = 0;
	const work = () => {
		const directory = join(dir, `work-${round++}`);
		mkdirSync(directory);
		return directory;
	};
	const offMain = appSourceIo({ onMain: false });
	assert.throws(
		() =>
			selectPreviewAppSource(appSource, dispatchRoot, work(), env, offMain.io),
		/PREVIEW_SOURCE_NOT_ON_MAIN/u,
	);
	assert.deepEqual(offMain.calls.onMain, [appSource]);
	assert.deepEqual(offMain.calls.checkout, []);

	const mismatch = appSourceIo({
		checkout() {
			throw new Error("SOURCE_COMMIT_MISMATCH");
		},
	});
	assert.throws(
		() =>
			selectPreviewAppSource(appSource, dispatchRoot, work(), env, mismatch.io),
		/SOURCE_COMMIT_MISMATCH/u,
	);
	assert.deepEqual(mismatch.calls.onMain, [appSource]);

	const outside = join(dir, "outside.yaml");
	writeFileSync(outside, "outside\n");
	for (const [label, options] of Object.entries({
		"no chart": { omit: ["deploy/ack/chart"] },
		"no Chart.yaml": { omit: ["deploy/ack/chart/Chart.yaml"] },
		"a linked chart file": {
			change: (root) =>
				symlinkSync(outside, join(root, "deploy/ack/chart/outside.yaml")),
		},
	})) {
		const refused = appSourceIo(options);
		assert.throws(
			() =>
				selectPreviewAppSource(
					appSource,
					dispatchRoot,
					work(),
					env,
					refused.io,
				),
			{ message: "PREVIEW_APP_SOURCE_UNSUPPORTED" },
			label,
		);
	}
});
