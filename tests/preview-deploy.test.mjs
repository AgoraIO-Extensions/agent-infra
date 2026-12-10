import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
	appendFileSync,
	closeSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import {
	loggedChild,
	networkPolicyEnvironment,
	openPreviewLog,
	previewCommand,
	previewFailureCode,
	previewStepErrorCodes,
	savePreviewLog,
	selectPreviewExecutor,
	writeRelease,
} from "../deploy/ack/preview-deploy.ts";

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

const committedMarker = fileURLToPath(
	new URL("../deploy/ack/app-executor.json", import.meta.url),
);
const appSource = "c".repeat(40);
const deployedSource = "d".repeat(40);
const deployInputs = (sourceSha = appSource) => ({
	slot: "p2",
	command: "deploy",
	branch: "topic/app",
	sourceSha,
	replace: false,
});

// A fake App source: checkout writes the committed marker, other marker bytes, or none (null).
function executorIo({
	marker = readFileSync(committedMarker, "utf8"),
	status = { slot: "p2", state: "empty" },
	onMain = true,
	checkout,
} = {}) {
	const calls = { status: [], checkout: [], onMain: [], run: [] };
	const io = {
		status(env) {
			calls.status.push(env.PREVIEW_SLOT);
			return status;
		},
		checkout(sha, directory) {
			calls.checkout.push({ sha, directory });
			if (checkout) return checkout();
			mkdirSync(join(directory, "deploy", "ack"), { recursive: true });
			if (marker !== null)
				writeFileSync(join(directory, "deploy/ack/app-executor.json"), marker);
		},
		onMain(sha) {
			calls.onMain.push(sha);
			return onMain;
		},
		async run(entry, env, cwd) {
			calls.run.push({ entry, env, cwd });
			return 7;
		},
	};
	return { io, calls };
}

const appExecutorDirectories = (dir) =>
	readdirSync(dir).filter((name) => name.startsWith("preview-app-executor-"));

test("#5442 preview deploy and accept hand off to the App source executor", async (t) => {
	const { dir, env } = fixture(t);
	const dispatch = env.GITHUB_SHA;
	const deploy = executorIo();
	assert.deepEqual(
		await selectPreviewExecutor(deployInputs(), env, deploy.io),
		{ status: 7 },
	);
	assert.equal(deploy.calls.checkout.length, 1);
	const [{ sha, directory }] = deploy.calls.checkout;
	assert.equal(sha, appSource);
	assert.equal(dirname(dirname(directory)), dir);
	assert.match(directory, /\/preview-app-executor-[^/]+\/workspace$/u);
	const workspace = realpathSync(directory);
	assert.deepEqual(deploy.calls.onMain, [appSource]);
	assert.deepEqual(deploy.calls.status, []);
	assert.deepEqual(deploy.calls.run, [
		{
			entry: join(workspace, "deploy", "ack", "preview-deploy.ts"),
			env: {
				...env,
				GITHUB_SHA: appSource,
				GITHUB_WORKSPACE: workspace,
				AGENT_INFRA_DISPATCH_SHA: dispatch,
			},
			cwd: workspace,
		},
	]);

	const accept = executorIo({
		status: { slot: "p2", state: "deployed", sourceSha: deployedSource },
	});
	assert.deepEqual(
		await selectPreviewExecutor(
			{ slot: "p2", command: "accept" },
			env,
			accept.io,
		),
		{ status: 7 },
	);
	assert.deepEqual(accept.calls.status, ["p2"]);
	assert.deepEqual(
		accept.calls.checkout.map((call) => call.sha),
		[deployedSource],
	);
	assert.deepEqual(accept.calls.onMain, [deployedSource]);
	assert.equal(accept.calls.run.length, 1);
	const [run] = accept.calls.run;
	assert.equal(run.env.GITHUB_SHA, deployedSource);
	assert.equal(run.env.GITHUB_WORKSPACE, run.cwd);
	assert.equal(run.env.AGENT_INFRA_DISPATCH_SHA, dispatch);
	assert.equal(run.entry, join(run.cwd, "deploy", "ack", "preview-deploy.ts"));
});

test("#5442 namespace, destroy, empty accept, the running commit and older sources need no preview handoff", async (t) => {
	const { dir, env } = fixture(t);
	const dispatch = env.GITHUB_SHA;
	const executor = (relation, sha = dispatch) => ({
		executor: { dispatchSha: dispatch, sha, relation },
	});
	for (const inputs of [
		{
			slot: "p2",
			command: "prepare-namespace",
			branch: "topic/app",
			sourceSha: appSource,
		},
		{ slot: "p2", command: "destroy" },
	]) {
		const { io, calls } = executorIo();
		assert.deepEqual(
			await selectPreviewExecutor(inputs, env, io),
			executor("dispatch"),
			inputs.command,
		);
		assert.deepEqual(calls, { status: [], checkout: [], onMain: [], run: [] });
	}
	const empty = executorIo();
	assert.deepEqual(
		await selectPreviewExecutor(
			{ slot: "p2", command: "accept" },
			env,
			empty.io,
		),
		executor("dispatch"),
	);
	assert.deepEqual(empty.calls.status, ["p2"]);
	assert.deepEqual(empty.calls.checkout, []);

	const same = executorIo({
		status: { slot: "p2", state: "deployed", sourceSha: dispatch },
	});
	assert.deepEqual(
		await selectPreviewExecutor(deployInputs(dispatch), env, same.io),
		executor("app-source"),
	);
	assert.deepEqual(
		await selectPreviewExecutor(
			{ slot: "p2", command: "accept" },
			env,
			same.io,
		),
		executor("app-source"),
	);
	assert.deepEqual(same.calls.checkout, []);
	assert.deepEqual(same.calls.run, []);

	for (const marker of [null, '{"schemaVersion": 1, "production": 1}']) {
		const older = executorIo({ marker });
		assert.deepEqual(
			await selectPreviewExecutor(deployInputs(), env, older.io),
			executor("dispatch-transition"),
			String(marker),
		);
		assert.equal(older.calls.checkout.length, 1);
		assert.deepEqual(older.calls.onMain, [appSource]);
		assert.deepEqual(older.calls.run, []);
		assert.deepEqual(appExecutorDirectories(dir), []);
	}
});

test("#5442 a preview App source that is unknown, off main or unverified never runs its executor", async (t) => {
	const { dir, env } = fixture(t);
	// An off-main source is refused before checkout, with or without the marker.
	for (const marker of [undefined, null]) {
		const offMain = executorIo({ marker, onMain: false });
		await assert.rejects(
			selectPreviewExecutor(deployInputs(), env, offMain.io),
			/PREVIEW_SOURCE_NOT_ON_MAIN/u,
			String(marker),
		);
		assert.deepEqual(offMain.calls.onMain, [appSource]);
		assert.deepEqual(offMain.calls.checkout, []);
		assert.deepEqual(offMain.calls.run, []);
	}
	const offMainAccept = executorIo({
		marker: null,
		onMain: false,
		status: { slot: "p2", state: "deployed", sourceSha: deployedSource },
	});
	await assert.rejects(
		selectPreviewExecutor(
			{ slot: "p2", command: "accept" },
			env,
			offMainAccept.io,
		),
		/PREVIEW_SOURCE_NOT_ON_MAIN/u,
	);
	assert.deepEqual(offMainAccept.calls.onMain, [deployedSource]);
	assert.deepEqual(offMainAccept.calls.checkout, []);
	assert.deepEqual(offMainAccept.calls.run, []);
	assert.deepEqual(appExecutorDirectories(dir), []);

	const unknown = executorIo({
		marker: '{"schemaVersion": 1, "production": 1, "preview": 2}',
	});
	await assert.rejects(
		selectPreviewExecutor(deployInputs(), env, unknown.io),
		/PREVIEW_EXECUTOR_UNSUPPORTED/u,
	);
	assert.deepEqual(unknown.calls.onMain, [appSource]);
	assert.deepEqual(unknown.calls.run, []);

	const mismatch = executorIo({
		checkout() {
			throw new Error("SOURCE_COMMIT_MISMATCH");
		},
	});
	await assert.rejects(
		selectPreviewExecutor(deployInputs(), env, mismatch.io),
		/SOURCE_COMMIT_MISMATCH/u,
	);
	assert.deepEqual(mismatch.calls.onMain, [appSource]);
	assert.deepEqual(mismatch.calls.run, []);
});

test("#5442 a delegated preview executor runs only the App source command it was handed", async (t) => {
	const { env } = fixture(t);
	const dispatch = env.GITHUB_SHA;
	const child = {
		...env,
		GITHUB_SHA: appSource,
		AGENT_INFRA_DISPATCH_SHA: dispatch,
	};
	const handed = {
		executor: { dispatchSha: dispatch, sha: appSource, relation: "app-source" },
	};
	const deployed = executorIo({
		status: { slot: "p2", state: "deployed", sourceSha: appSource },
	});
	assert.deepEqual(
		await selectPreviewExecutor(deployInputs(), child, deployed.io),
		handed,
	);
	assert.deepEqual(
		await selectPreviewExecutor(
			{ slot: "p2", command: "accept" },
			child,
			deployed.io,
		),
		handed,
	);
	assert.deepEqual(deployed.calls.checkout, []);
	assert.deepEqual(deployed.calls.run, []);
	for (const [inputs, override, io] of [
		[{ slot: "p2", command: "destroy" }, {}, deployed.io],
		[
			{
				slot: "p2",
				command: "prepare-namespace",
				branch: "topic/app",
				sourceSha: appSource,
			},
			{},
			deployed.io,
		],
		[deployInputs("e".repeat(40)), {}, deployed.io],
		[{ slot: "p2", command: "accept" }, {}, executorIo().io],
		[deployInputs(), { AGENT_INFRA_DISPATCH_SHA: "" }, deployed.io],
	]) {
		await assert.rejects(
			selectPreviewExecutor(inputs, { ...child, ...override }, io),
			/PREVIEW_EXECUTOR_UNTRUSTED/u,
			inputs.command,
		);
	}
});
