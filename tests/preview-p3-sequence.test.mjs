import assert from "node:assert/strict";
import {
	existsSync,
	mkdirSync,
	readFileSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import test from "node:test";
import {
	decodePreviewConfigurationPackage,
	encodePreviewConfigurationPackage,
	previewConfigurationPackageBinding,
	provisionPreviewConfigurationPackage,
} from "../deploy/ack/preview-configuration-package.ts";
import {
	checkBrowserSiteBeforeImages,
	publishInputs,
	readInputs,
} from "../deploy/ack/preview-deployment-inputs.ts";
import {
	p3Application,
	p3Deadline,
	p3RecoveryWindow,
	p3SequenceError,
} from "../deploy/ack/preview-p3-sequence.ts";
import {
	existingP3Release,
	installedPreviewRelease,
} from "../deploy/ack/preview-release.ts";
import {
	mirrorImages,
	planFromAdmittedPreview,
} from "../deploy/release/image-mirror.ts";
import {
	requireDaily,
	reuseP3Admission,
} from "../deploy/release/release-candidate.mjs";
import "./support/p3-initial-derived-cleanup.mjs";
import {
	checkInitialCandidates,
	measureInitialNetwork,
} from "./support/p3-initial-network.mjs";
import { p3Release } from "./support/p3-preview-release.mjs";
import { mockMeasurementCheckout } from "./support/p3-reviewed-scope.mjs";
import { publisher } from "./support/preview-input-publisher.mjs";
import {
	at,
	digestOf,
	main,
	repository,
} from "./support/preview-release-fixture.mjs";

const start = Date.parse("2026-12-23T15:00:00Z");

function saveDeployment(x, applied = true) {
	const parent = JSON.parse(readFileSync(x.parentFile));
	const release = JSON.parse(readFileSync(x.output));
	const workflow = {
		id: 60,
		name: "Deploy preview",
		path: ".github/workflows/deploy-preview.yml",
	};
	x.replies.set("actions/workflows/deploy-preview.yml", workflow);
	const prior = x.run(
		parent.parentRunId,
		workflow,
		"workflow_dispatch",
		"deploy-preview | p3 | deploy",
		4,
	);
	prior.head_sha = x.env.GITHUB_SHA;
	const route = `actions/runs/${prior.id}`;
	x.replies.set(route, prior);
	x.replies.set(`${route}/attempts/1`, structuredClone(prior));
	const uploaded = {
		name: "Upload resolved preview release",
		status: "completed",
		conclusion: "success",
	};
	const jobs = [x.job(prior, "prepare", 1, 4, [uploaded])];
	if (applied) {
		jobs.push(
			x.job(prior, "write / apply", 2, 5, [
				{
					name: "Apply preview command",
					status: "completed",
					conclusion: "success",
				},
			]),
		);
	}
	x.replies.set(`${route}/attempts/1/jobs?per_page=100`, x.jobs(jobs));
	for (const artifact of x.artifacts(prior, [
		["preview-parent-source-1", "preview-parent-source.json", parent],
		["preview-release-1", "preview-release.json", release],
	]))
		artifact.workflow_run.head_sha = prior.head_sha;
	unlinkSync(x.parentFile);
	unlinkSync(x.output);
	return { x, parent, release, prior, jobs };
}

async function followOn(t, { applied = true, prepareHead = main } = {}) {
	t.mock.timers.enable({ apis: ["Date"], now: start });
	const x = p3Release(t);
	if (prepareHead !== main) {
		x.replies.get("git/ref/heads/main").object.sha = prepareHead;
		x.replies.set(`compare/${main}...${prepareHead}`, { status: "ahead" });
		x.replies.set(`compare/${prepareHead}...${prepareHead}`, {
			status: "identical",
		});
		x.files.get(x.prepareArtifacts[0].id).value.mainSha = prepareHead;
		x.prepare.head_sha = prepareHead;
		for (const artifact of x.prepareArtifacts)
			artifact.workflow_run.head_sha = prepareHead;
		for (const job of x.replies.get(
			"actions/runs/71/attempts/1/jobs?per_page=100",
		)[0].jobs)
			job.head_sha = prepareHead;
	}
	x.prior.push(x.prepare);
	await x.execute();
	const prior = saveDeployment(x, applied);
	x.env.GITHUB_RUN_ID = "52";
	x.env.PREVIEW_SITE_PRECHECK = x.env.PREVIEW_SITE_PRECHECK.replace(
		"51/1/none/install/50/",
		"52/1/none/codex/51/",
	);
	t.after(() => {
		assert.deepEqual(x.dispatches, []);
		assert.deepEqual(x.mirrorDispatches, []);
	});
	return prior;
}

test("a later p3 release reuses the selected parent, all twelve receipts and the automatic mirror without waiting", async (t) => {
	const { x, release, parent } = await followOn(t);
	const reader = { read: () => JSON.stringify(parent) };
	assert.equal(
		reuseP3Admission(release, { ...x.env, GITHUB_RUN_ID: "51" }, reader),
		false,
	);
	await x.execute();
	assert.deepEqual(JSON.parse(readFileSync(x.output)), release);
	const current = JSON.parse(readFileSync(x.parentFile));
	assert.equal(current.previousRun, 51);
	assert.equal(current.p3Stage, "codex");
	assert.equal(
		reuseP3Admission(release, x.env, { read: () => JSON.stringify(current) }),
		true,
	);
	assert.equal(
		reuseP3Admission(release, x.env, {
			read: () => JSON.stringify({ ...current, p3Stage: "ordinary" }),
		}),
		true,
	);
	assert.throws(() => reuseP3Admission(release, x.env, reader));
});

for (const [reason, change] of [
	[
		"the listing disagrees with the frozen Prepare head",
		({ x }) => {
			x.prepare.head_sha = "1".repeat(40);
		},
	],
	[
		"the selected attempt changed",
		({ x }) => {
			x.prepare.run_attempt = 2;
		},
	],
	[
		"the previous deploy failed",
		({ prior }) => {
			prior.conclusion = "failure";
		},
	],
	[
		"another release is the first match",
		({ x }) => {
			const cloned = x.previousPrepare();
			x.files.get(cloned.at(-1).id).value.run = "70";
			x.prior.reverse();
		},
	],
	[
		"the previous stage was not installation",
		({ parent }) => {
			parent.p3Stage = "withdraw-codex";
		},
	],
	[
		"a registry receipt is missing",
		({ x }) => {
			x.prepareArtifacts.pop();
		},
	],
	[
		"a mirror digest changed",
		({ x }) => {
			x.receipt.images[2].digest = "sha256:" + "1".repeat(64);
		},
	],
	[
		"the automatic Mirror is still running",
		({ x }) => {
			x.mirror.status = "in_progress";
			x.mirror.conclusion = null;
		},
	],
	[
		"no automatic Mirror",
		({ x }) => {
			x.mirrors.pop();
		},
	],
	[
		"the previous release was mutated",
		({ release }) => {
			release.manifests["templates-amd64"].images.pi.digest =
				"sha256:" + "3".repeat(64);
		},
	],
	[
		"protected main moves during the wait for withdrawal",
		({ x, parent }) => {
			parent.p3Stage = "codex";
			x.env.PREVIEW_SITE_PRECHECK = x.env.PREVIEW_SITE_PRECHECK.replace(
				"/codex/",
				"/withdraw-codex/",
			);
			x.replies.get("git/ref/heads/main").object.sha = "f".repeat(40);
		},
	],
	["the outer window closes", (_, t) => t.mock.timers.setTime(p3Deadline)],
])
	test("no p3 rebuild or wait when " + reason, async (t) => {
		const f = await followOn(t);
		change(f, t);
		await assert.rejects(f.x.execute(), /PREVIEW_|MIRROR_/u);
	});

test("the existing precheck derives initial p3 installation from protected namespace inputs and rechecks them before patch", async (t) => {
	t.mock.timers.enable({ apis: ["Date"], now: start });
	const x = p3Release(t);
	const f = publisher(t, "p3", "prepare-namespace");
	f.commit();
	const env = { ...f.env, GITHUB_RUN_ATTEMPT: "1", GITHUB_SHA: main };
	writeFileSync(
		f.event,
		JSON.stringify({
			inputs: {
				slot: "p3",
				command: "prepare-namespace",
				branch: "main",
				source_sha: p3Application,
			},
		}),
	);
	publishInputs(env);
	const target = JSON.parse(readFileSync(f.secretFile));
	target.metadata.uid = "target-uid";
	writeFileSync(f.secretFile, JSON.stringify(target));
	writeFileSync(f.event, JSON.stringify({ inputs: x.inputs }));
	env.GITHUB_RUN_ID = "43";
	assert.throws(
		() => checkBrowserSiteBeforeImages(env),
		/PREVIEW_INITIAL_NETWORK_INVALID/,
	);
	mockMeasurementCheckout(t);
	const network = await measureInitialNetwork(t, f, env);
	assert.deepEqual(x.dispatches, []);
	assert.deepEqual(x.prior, []);
	env.PREVIEW_SITE_PRECHECK = checkBrowserSiteBeforeImages(env);
	assert.match(env.PREVIEW_SITE_PRECHECK, /^43\/1\/none\/install\/42\//u);
	writeFileSync(
		f.secretFile,
		JSON.stringify({
			...target,
			metadata: { ...target.metadata, resourceVersion: "8" },
		}),
	);
	assert.throws(() => publishInputs(env));
	assert.deepEqual(JSON.parse(readFileSync(f.secretFile)).data, target.data);
	env.PREVIEW_SITE_PRECHECK = checkBrowserSiteBeforeImages(env);
	x.env.GITHUB_RUN_ID = env.GITHUB_RUN_ID;
	x.env.PREVIEW_SITE_PRECHECK = env.PREVIEW_SITE_PRECHECK;
	const registry = x.prepareArtifacts.find(
		(item) => item.name === "preview-registry-target-1",
	);
	x.files.get(registry.id).value.prefixSha256 =
		env.PREVIEW_SITE_PRECHECK.split("/")[5];
	await x.execute();
	assert.equal(x.dispatches.length, 1);
	assert.deepEqual(x.mirrorDispatches, []);
	// The final protected-source GET can cross the boundary even though the
	// package passed selection. Neither precheck nor publish may proceed.
	for (const operation of [checkBrowserSiteBeforeImages, publishInputs]) {
		const offset = readFileSync(f.reads, "utf8").length;
		const before = readFileSync(f.secretFile);
		const clock = t.mock.method(Date, "now", () => {
			const reads = readFileSync(f.reads, "utf8").slice(offset);
			return reads.split("p3-input-source").length >= 3
				? p3Deadline
				: p3Deadline - 1;
		});
		try {
			assert.throws(() => operation(env), /PREVIEW_INITIAL_NETWORK_INVALID/);
			assert.deepEqual(readFileSync(f.secretFile), before);
		} finally {
			clock.mock.restore();
		}
	}
	assert.equal(publishInputs(env).registryBinding.p3Stage, "install");
	await checkInitialCandidates(f, env, x, network, t);
	env.GITHUB_RUN_ID = "44";
	assert.throws(
		() => checkBrowserSiteBeforeImages(env),
		new RegExp(p3SequenceError),
	);
	checkFollowOnInputs(f, env, t);
});

function checkFollowOnInputs(f, env, t) {
	const source = JSON.parse(readFileSync(f.sourceFile));
	const ordinary = decodePreviewConfigurationPackage(
		source.data["configuration-package"],
	).package;
	const until = Date.now() + 60_000;
	const active = structuredClone(ordinary);
	active.version = "55555555-5555-4555-8555-555555555555";
	active.files["environments/p3/operator/paseo-stdio-candidate.json"] =
		Buffer.from(
			JSON.stringify({
				target: {
					templateId: "codex",
					provider: "codex",
					slot: "p3",
					namespaceUid: active.namespaceUid,
					installationId: active.installationId,
					clusterUid: JSON.parse(
						Buffer.from(active.files["environments/p3/lane.json"], "base64"),
					).cluster.kubeSystemUid,
				},
				scope: {
					source: p3Application,
					namespace: active.namespace,
					userIds: ["fixture"],
					validUntil: until,
				},
			}),
		).toString("base64");
	// A hypothetical input is not evidence of actual recovery coverage.
	assert.throws(
		() =>
			provisionPreviewConfigurationPackage(active, () =>
				assert.fail("no write"),
			),
		/PREVIEW_P3_RECOVERY_UNPROVEN/,
	);
	const select = (value) => {
		source.metadata.resourceVersion = String(
			Number(source.metadata.resourceVersion) + 1,
		);
		source.data["configuration-package"] =
			encodePreviewConfigurationPackage(value).toString("base64");
		source.data["configuration-binding.json"] = Buffer.from(
			JSON.stringify(previewConfigurationPackageBinding(value)),
		).toString("base64");
		writeFileSync(f.sourceFile, JSON.stringify(source));
		return checkBrowserSiteBeforeImages(env);
	};
	const changed = structuredClone(active);
	changed.files[".secrets/p3/evidence.json"] = Buffer.from(
		Buffer.from(changed.files[".secrets/p3/evidence.json"], "base64") + " ",
	).toString("base64");
	assert.throws(() => select(changed), new RegExp(p3SequenceError));
	for (const [stage, value] of [
		["codex", active],
		[
			"withdraw-codex",
			{ ...ordinary, version: "66666666-6666-4666-8666-666666666666" },
		],
	]) {
		const precheck = inputCalls(f);
		env.PREVIEW_SITE_PRECHECK = select(value);
		assert.deepEqual(precheck(), [sourceRead, targetRead, sourceRead]);
		const before = readFileSync(f.secretFile);
		const previous = JSON.parse(before);
		const original = JSON.parse(
			Buffer.from(previous.data["binding.json"], "base64"),
		);
		for (const change of [
			{ previousAttempt: 2 },
			{ previousVersion: original.configurationVersion },
			{ sourceIdentity: { ...original.sourceIdentity, uid: "other" } },
		]) {
			previous.data["binding.json"] = Buffer.from(
				JSON.stringify({ ...original, ...change }),
			).toString("base64");
			writeFileSync(f.secretFile, JSON.stringify(previous));
			const calls = inputCalls(f);
			assert.throws(
				() => checkBrowserSiteBeforeImages(env),
				/PREVIEW_DEPLOY_INPUT_INVALID/,
			);
			assert.deepEqual(calls(), [sourceRead, targetRead]);
		}
		writeFileSync(f.secretFile, before);
		// Only the last source GET crosses the bound. The earlier projection
		// is still correct and must not authorize a late write.
		for (const call of [checkBrowserSiteBeforeImages, publishInputs]) {
			const calls = inputCalls(f);
			const offset = readFileSync(f.reads, "utf8").length;
			const now = Date.now();
			const clock = t.mock.method(Date, "now", () => {
				const reads = readFileSync(f.reads, "utf8").slice(offset);
				return reads.split("p3-input-source").length < 3
					? now
					: stage === "codex"
						? until
						: p3Deadline;
			});
			try {
				assert.throws(() => call(env), new RegExp(p3SequenceError));
				assert.deepEqual(calls(), [sourceRead, targetRead, sourceRead]);
				assert.deepEqual(readFileSync(f.secretFile), before);
			} finally {
				clock.mock.restore();
			}
		}
		assert.throws(
			() => publishInputs({ ...env, GITHUB_SHA: "9".repeat(40) }),
			/PREVIEW_DEPLOY_INPUT_INVALID/,
		);
		assert.deepEqual(readFileSync(f.secretFile), before);
		// A fresh source RV cannot inherit the old precheck even if the
		// package still has exactly the same version and content.
		const moved = structuredClone(source);
		moved.metadata.resourceVersion += "0";
		writeFileSync(f.sourceFile, JSON.stringify(moved));
		const changedSource = inputCalls(f);
		assert.throws(() => publishInputs(env), /PREVIEW_DEPLOY_INPUT_INVALID/);
		assert.deepEqual(changedSource(), [sourceRead, targetRead]);
		writeFileSync(f.sourceFile, JSON.stringify(source));
		if (stage === "withdraw-codex") checkWithdrawalReadback(f, env, before);
		const publication = inputCalls(f);
		assert.equal(publishInputs(env).registryBinding.p3Stage, stage);
		assert.deepEqual(publication(), [
			sourceRead,
			targetRead,
			sourceRead,
			targetPatch,
			targetRead,
		]);
		let recorded;
		const apply = inputCalls(f);
		mkdirSync(join(f.dir, stage));
		readInputs(
			join(f.dir, stage),
			"fixture",
			value.sourceSha,
			{ ...env, PREVIEW_CONFIGURATION_VERSION: value.version },
			"p3",
			(input) => {
				recorded = input;
			},
		);
		assert.equal(recorded.stage, stage);
		assert.deepEqual(apply(), [targetRead]);
		assert(!Object.hasOwn(recorded, "initialWindow"));
		t.mock.timers.setTime(until);
		env.GITHUB_RUN_ID = "45";
	}
}

const sourceRead = "get p3-input-source";
const targetRead = "get p3-deploy-input";
const targetPatch = "patch p3-deploy-input";
function inputCalls(f) {
	const from = readFileSync(f.kubeRequests, "utf8").length;
	return () =>
		readFileSync(f.kubeRequests, "utf8")
			.slice(from)
			.split("\n")
			.filter(Boolean)
			.map(JSON.parse)
			.map((args) => args[5] + " " + args[7]);
}

function checkWithdrawalReadback(f, env, before) {
	const client = join(f.dir, "fake-bin", "kubectl");
	const original = readFileSync(client, "utf8");
	// Extend only the isolated transport, after its real CAS and journal.
	writeFileSync(
		client,
		original +
			`
if (args.includes("patch")) {
	const outcome = process.env.FIXTURE_REPLY;
	if (outcome === "lost" || outcome === "identity-changed") process.exit(1);
	if (outcome === "denied") {
		console.error("Error from server (Forbidden): denied");
		process.exit(1);
	}
	const saved = JSON.parse(fs.readFileSync(target));
	if (outcome === "replaced") saved.metadata.uid = "replacement";
	if (outcome === "deleting") saved.metadata.deletionTimestamp = "pending";
	if (outcome === "bytes") saved.data["inputs.gz"] = "YQ==";
	if (outcome === "attempt") {
		const binding = JSON.parse(Buffer.from(saved.data["binding.json"], "base64"));
		binding.attempt = "2";
		saved.data["binding.json"] = Buffer.from(JSON.stringify(binding)).toString("base64");
	}
	fs.writeFileSync(target, JSON.stringify(saved));
}
`,
	);
	try {
		for (const outcome of [
			"lost",
			"denied",
			"identity-changed",
			"replaced",
			"deleting",
			"bytes",
			"attempt",
		]) {
			const calls = inputCalls(f);
			writeFileSync(f.secretFile, before);
			const current = { ...env, FIXTURE_REPLY: outcome };
			if (outcome === "identity-changed") {
				Object.defineProperty(current, "GITHUB_RUN_ID", {
					get: () =>
						readFileSync(f.secretFile).equals(before)
							? env.GITHUB_RUN_ID
							: "46",
				});
			}
			assert.throws(
				() => publishInputs(current),
				/PREVIEW_P3_PUBLICATION_UNCONFIRMED/,
				outcome,
			);
			const expected = [sourceRead, targetRead, sourceRead, targetPatch];
			if (outcome !== "denied" && outcome !== "identity-changed")
				expected.push(targetRead);
			assert.deepEqual(calls(), expected, outcome);
			if (outcome === "lost") {
				const reentry = inputCalls(f);
				const written = readFileSync(f.secretFile);
				const binding = JSON.parse(
					Buffer.from(JSON.parse(written).data["binding.json"], "base64"),
				);
				assert.equal(binding.run, env.GITHUB_RUN_ID);
				assert.equal(binding.attempt, env.GITHUB_RUN_ATTEMPT);
				assert.equal(binding.p3Stage, "withdraw-codex");
				assert.throws(() => publishInputs(env), new RegExp(p3SequenceError));
				assert.deepEqual(reentry(), [sourceRead, targetRead]);
				assert.deepEqual(readFileSync(f.secretFile), written);
			}
		}
	} finally {
		writeFileSync(client, original);
		writeFileSync(f.secretFile, before);
	}
}

test("p3 Daily verifies the exact successful attempt and never watches or dispatches a replacement", () => {
	const definition = { id: 61, path: ".github/workflows/daily-gate.yml" };
	const run = {
		id: 42,
		workflow_id: 61,
		path: definition.path,
		event: "workflow_dispatch",
		repository: { full_name: repository },
		head_repository: { full_name: repository },
		head_branch: "main",
		head_sha: main,
		display_title: "main | daily-gate | " + p3Application,
		status: "completed",
		conclusion: "success",
		run_attempt: 1,
	};
	const artifact = {
		id: 7,
		digest: "sha256:" + "a".repeat(64),
		name: `daily-gate-${p3Application}-1`,
		expired: false,
	};
	const receipt = {
		sourceSha: p3Application,
		validatorSha: main,
		result: "success",
		run: "42",
		attempt: "1",
	};
	let current = run;
	const unrelated = { ...run, display_title: "other application" };
	const page = [...Array(99).fill(unrelated), run];
	const forbidden = [];
	const check = () =>
		requireDaily(p3Application, repository, {
			reuseOnly: true,
			api(path) {
				if (path === "actions/workflows/daily-gate.yml") return definition;
				if (path === "actions/workflows/61/runs?branch=main&per_page=100")
					return { workflow_runs: page.slice(0, 100) };
				if (path.startsWith("actions/runs/42/artifacts?"))
					return { artifacts: [artifact] };
				if (path === "actions/runs/42") return current;
				forbidden.push(path);
				throw Error(path);
			},
			reader: {
				readVerified: () => ({ ...artifact, text: JSON.stringify(receipt) }),
			},
			sleep: () => forbidden.push("sleep"),
			watch: () => forbidden.push("watch"),
		});
	assert.equal(check().run, 42);
	page.unshift(unrelated);
	assert.throws(check);
	page.shift();
	current = { ...run, head_sha: "c".repeat(40) };
	assert.throws(check);
	current = { ...run, conclusion: "cancelled" };
	assert.throws(check);
	run.conclusion = "cancelled";
	assert.throws(check);
	run.conclusion = "success";
	current = { ...run, run_attempt: 2 };
	assert.throws(check);
	current = run;
	receipt.validatorSha = "c".repeat(40);
	assert.throws(check);
	receipt.validatorSha = main;
	artifact.expired = true;
	assert.throws(check);
	run.status = "in_progress";
	run.conclusion = null;
	assert.throws(check);
	assert.deepEqual(forbidden, []);
});

test("p3 destination-only ensure checks all ten target digests and platforms and never copies a missing image", async (t) => {
	const { release } = await followOn(t);
	const plan = planFromAdmittedPreview(
		Buffer.from(JSON.stringify(release)).toString("base64"),
		p3Application,
		"p3",
	);
	const registry = {
		manifest: (ref) => ref.split("/").at(-1).split("@")[0],
		platform: () => ({
			mediaType: "application/vnd.oci.image.manifest.v1+json",
			os: "linux",
			architecture: "amd64",
		}),
		copy: () => assert.fail("unexpected copy"),
		mount: () => assert.fail("unexpected mount"),
	};
	const ensure = () =>
		mirrorImages(
			plan,
			"registry.example/project/agent-infra",
			registry,
			Date.now,
			[],
		);
	const receipt = await ensure();
	assert.equal(receipt.images.length, 10);
	assert(receipt.images.every((row) => row.status === "present"));
	registry.platform = () => ({ os: "linux", architecture: "arm64" });
	assert.equal((await ensure()).status, "failed");
	registry.manifest = () => undefined;
	assert.equal((await ensure()).status, "failed");
});

function advanceMain(x, tip) {
	const before = x.env.GITHUB_SHA;
	x.env.GITHUB_SHA = tip;
	x.replies.set(`compare/${main}...${tip}`, { status: "ahead" });
	x.replies.set(`compare/${before}...${tip}`, { status: "ahead" });
	x.replies.get("git/ref/heads/main").object.sha = tip;
	const git = join(x.env.RUNNER_TEMP, "git");
	writeFileSync(git, readFileSync(git, "utf8").replaceAll(before, tip));
}

function uploadFrozenParent(x) {
	const frozen = JSON.parse(readFileSync(x.parentFile));
	const [artifact] = x.artifacts({ id: frozen.parentRunId }, [
		["preview-parent-source-1", "preview-parent-source.json", frozen],
	]);
	artifact.workflow_run.head_sha = frozen.mainSha;
	return frozen;
}

test("p3 continuity cannot use an installed parent without its successful Apply after main advances", async (t) => {
	const { x, release } = await followOn(t, { applied: false });
	const tip = "e".repeat(40);
	const path = join(x.env.RUNNER_TEMP, "installed.json");
	const state = {
		sourceRun: `https://github.com/${repository}/actions/runs/51/attempts/1`,
		sourceSha: release.source.sha,
		branchSha256: release.source.branchSha256,
	};
	advanceMain(x, tip);
	x.replies.set(`compare/${main}...${tip}`, { status: "diverged" });
	assert.throws(() => installedPreviewRelease(path, state, x.env, x.actions));
	x.replies.set(`compare/${main}...${tip}`, { status: "ahead" });
	installedPreviewRelease(path, state, x.env, x.actions);
	assert.deepEqual(JSON.parse(readFileSync(path)), release);
	await assert.rejects(x.select(), /PREVIEW_P3_SEQUENCE_UNVERIFIED/u);
	assert.equal(existsSync(x.parentFile), false);
});

test("p3 continuity retains the actual Prepare executor when it differed from the first parent", async (t) => {
	const prepareHead = "c".repeat(40);
	const { x, parent } = await followOn(t, { prepareHead });
	assert.equal(parent.mainSha, main);
	assert.equal(parent.prepareHeadSha, prepareHead);
	const tip = "f".repeat(40);
	advanceMain(x, tip);
	x.replies.set(`compare/${prepareHead}...${tip}`, { status: "ahead" });
	x.replies.set(`compare/${main}...${prepareHead}`, { status: "diverged" });
	await assert.rejects(x.select(), /PREVIEW_P3_SEQUENCE_UNVERIFIED/u);
	x.replies.set(`compare/${main}...${prepareHead}`, { status: "ahead" });
	await x.execute();
	assert.equal(
		JSON.parse(readFileSync(x.parentFile)).prepareHeadSha,
		prepareHead,
	);
});

test("p3 continuity freezes the original Prepare across two main advances and checks the automatic Mirror again", async (t) => {
	const { x, release } = await followOn(t);
	const tip = "e".repeat(40);
	advanceMain(x, tip);
	const ordinary = digestOf("synthetic ordinary projection").slice(7);
	x.env.PREVIEW_SITE_PRECHECK = x.env.PREVIEW_SITE_PRECHECK.replace(
		"/codex/",
		"/ordinary/",
	).replace("~", `/${ordinary}~`);
	const calls = t.mock.method(x.actions, "api");
	// An unrelated, newer Prepare cannot replace this installation's producer.
	const newer = {
		...x.prepare,
		id: 72,
		head_sha: tip,
		status: "in_progress",
		conclusion: null,
	};
	x.prior.unshift(newer);
	const [source] = x.artifacts(newer, [
		[
			"preview-source-1",
			"preview-source.json",
			{
				...x.files.get(x.prepareArtifacts[0].id).value,
				mainSha: tip,
				branchTipSha: tip,
			},
		],
	]);
	source.workflow_run.head_sha = tip;
	await x.select();
	const frozen = uploadFrozenParent(x);
	assert.equal(frozen.p3Stage, "ordinary");
	assert.equal(frozen.ordinaryDiffDigest, ordinary);
	assert.equal(frozen.mainSha, tip);
	assert.equal(frozen.prepareRunId, 71);
	assert.equal(frozen.prepareAttempt, 1);
	assert.equal(frozen.prepareHeadSha, main);
	assert.equal(frozen.prepareOrigin, "reused");
	assert.equal(frozen.mirrorRun, 81);
	assert.equal(frozen.mirrorAttempt, 1);
	t.mock.timers.setTime(Date.parse("2026-12-24T00:00:01Z"));
	await x.execute();
	assert.deepEqual(JSON.parse(readFileSync(x.output)), release);
	const { parent } = saveDeployment(x);
	advanceMain(x, "f".repeat(40));
	x.env.GITHUB_RUN_ID = "53";
	x.env.PREVIEW_SITE_PRECHECK = x.env.PREVIEW_SITE_PRECHECK.replace(
		"52/1/none/ordinary/51/",
		"53/1/none/codex/52/",
	);
	const projection = x.env.PREVIEW_SITE_PRECHECK;
	x.env.PREVIEW_SITE_PRECHECK = projection.replace(`/${ordinary}~`, "~");
	await assert.rejects(x.select(), /PREVIEW_P3_SEQUENCE_UNVERIFIED/u);
	x.env.PREVIEW_SITE_PRECHECK = projection.replace(ordinary, "0".repeat(64));
	await assert.rejects(x.select(), /PREVIEW_P3_SEQUENCE_UNVERIFIED/u);
	x.env.PREVIEW_SITE_PRECHECK = projection;
	await x.execute();
	assert.deepEqual(JSON.parse(readFileSync(x.output)), release);
	const next = JSON.parse(readFileSync(x.parentFile));
	assert.equal(next.p3Stage, "codex");
	assert.equal(next.ordinaryDiffDigest, ordinary);
	assert.equal(next.prepareHeadSha, main);
	assert.equal(next.previousRun, 52);
	assert.equal(next.mainSha, x.env.GITHUB_SHA);
	const paths = calls.mock.calls.map((call) => call.arguments[0]);
	const lists = paths.filter((path) =>
		path.startsWith("actions/workflows/61/runs?"),
	);
	assert.equal(lists.length, 4);
	assert(lists.every((path) => path.includes(`head_sha=${main}&`)));
	assert.equal(
		paths.filter((path) =>
			path.startsWith("actions/workflows/62/runs?event=workflow_run"),
		).length,
		4,
	);
	assert.equal(
		paths.filter(
			(path) => path === "actions/runs/51/attempts/1/jobs?per_page=100",
		).length,
		2,
	);
	assert(!paths.some((path) => path.startsWith("actions/runs/72")));
	assert(!calls.mock.calls.some((call) => call.arguments[2]));

	// The local read has no caller-supplied choice of Prepare or Mirror.
	const reuse = (stage) =>
		existingP3Release(x.actions, x.env.GITHUB_SHA, { previous: 52, stage });
	assert.deepEqual((await reuse("codex")).release, release);
	await assert.rejects(reuse("claude"), /PREVIEW_P3_SEQUENCE_UNVERIFIED/u);
	parent.mirrorRun++;
	await assert.rejects(reuse("codex"), /PREVIEW_P3_SEQUENCE_UNVERIFIED/u);
	parent.mirrorRun--;

	saveDeployment(x);
	x.env.GITHUB_RUN_ID = "54";
	x.env.PREVIEW_SITE_PRECHECK = projection.replace(
		"53/1/none/codex/52/",
		"54/1/none/withdraw-codex/53/",
	);
	await x.execute();
	const withdrawal = JSON.parse(readFileSync(x.parentFile));
	assert.equal(withdrawal.p3Stage, "withdraw-codex");
	assert.equal(withdrawal.prepareHeadSha, main);
	assert.equal(withdrawal.mirrorRun, 81);
	assert.deepEqual(JSON.parse(readFileSync(x.output)), release);
});

test("p3 continuity requires the actual Apply job and step in the same successful deploy attempt", async (t) => {
	const { x, jobs } = await followOn(t);
	const [prepare, apply] = jobs;
	advanceMain(x, "e".repeat(40));
	const check = () =>
		existingP3Release(x.actions, x.env.GITHUB_SHA, {
			previous: 51,
			stage: "codex",
		});
	for (const invalid of [
		{ id: prepare.id },
		{ run_id: 52 },
		{ run_attempt: 2 },
		{ head_sha: x.env.GITHUB_SHA },
		{ started_at: prepare.started_at },
		{ status: "in_progress" },
		{ conclusion: "skipped" },
		{ steps: [] },
		{ steps: [...apply.steps, ...apply.steps] },
		{ steps: [{ ...apply.steps[0], conclusion: "failure" }] },
	]) {
		jobs[1] = { ...apply, ...invalid };
		await assert.rejects(
			check(),
			/PREVIEW_P3_SEQUENCE_UNVERIFIED|MIRROR_PREVIEW_JOB_INVALID/u,
		);
	}
	x.replies.set(
		"actions/runs/51/attempts/1/jobs?per_page=100",
		x.jobs([prepare, apply, { ...apply, id: apply.id + 1 }]),
	);
	await assert.rejects(check(), /PREVIEW_P3_SEQUENCE_UNVERIFIED/u);
	assert.equal(existsSync(x.parentFile), false);
});

for (const [field, changed] of [
	["created_at", at(3, 59)],
	["run_started_at", at(4, 1)],
]) {
	test(`p3 prior Apply: reuse rejects a different ${field} on attempt one before reading any receipts`, async (t) => {
		const { x } = await followOn(t);
		const attempt = "actions/runs/51/attempts/1";
		x.replies.get(attempt)[field] = changed;
		const calls = t.mock.method(x.actions, "api");
		const reads = t.mock.method(x.actions, "read");
		await assert.rejects(
			existingP3Release(x.actions, main, { previous: 51, stage: "codex" }),
			/PREVIEW_P3_SEQUENCE_UNVERIFIED/u,
		);
		assert.equal(calls.mock.calls.at(-1).arguments[0], attempt);
		assert.equal(reads.mock.callCount(), 0);
	});

	test(`p3 prior Apply: Resolve pins ${field} through the final run read without replacing Freeze`, async (t) => {
		const { x, prior } = await followOn(t);
		advanceMain(x, "e".repeat(40));
		await x.select();
		uploadFrozenParent(x);
		const frozen = readFileSync(x.parentFile);
		const read = x.actions.read;
		x.actions.read = (artifact, file) => {
			const text = read(artifact, file);
			if (file === "mirror-receipt.json") prior[field] = changed;
			return text;
		};
		const calls = t.mock.method(x.actions, "api");
		await assert.rejects(x.execute(), /PREVIEW_P3_SEQUENCE_UNVERIFIED/u);
		const paths = calls.mock.calls.map((call) => call.arguments[0]);
		assert.equal(paths.at(-1), "actions/runs/51");
		assert.equal(paths.filter((path) => path === "actions/runs/51").length, 2);
		assert.deepEqual(readFileSync(x.parentFile), frozen);
		assert.equal(existsSync(x.output), false);
	});
}

test("p3 prior Apply: matching copies still require a real creation before or at the start", async (t) => {
	const { x, prior } = await followOn(t);
	const attempt = x.replies.get("actions/runs/51/attempts/1");
	for (const value of [undefined, "invalid", at(4, 1)]) {
		prior.created_at = value;
		attempt.created_at = value;
		await assert.rejects(x.select(), /PREVIEW_P3_SEQUENCE_UNVERIFIED/u);
		assert.equal(existsSync(x.parentFile), false);
	}
});

test("p3 prior Apply: an install cannot already carry the ordinary digest being introduced", async (t) => {
	const { x, parent } = await followOn(t);
	const digest = digestOf("ordinary change").slice(7);
	x.env.PREVIEW_SITE_PRECHECK = x.env.PREVIEW_SITE_PRECHECK.replace(
		"/codex/",
		"/ordinary/",
	).replace("~", `/${digest}~`);
	parent.ordinaryDiffDigest = digest;
	await assert.rejects(x.select(), /PREVIEW_P3_SEQUENCE_UNVERIFIED/u);
	assert.equal(existsSync(x.parentFile), false);
	delete parent.ordinaryDiffDigest;
	await x.select();
	assert.equal(
		JSON.parse(readFileSync(x.parentFile)).ordinaryDiffDigest,
		digest,
	);
});

for (const [field, value] of [
	["branchTipSha", "f".repeat(40)],
	["ordinaryDiffDigest", "invalid"],
])
	test(`p3 prior Apply: withdrawal rejects inconsistent ${field} on the original direct adoption`, async (t) => {
		const { x, parent: install } = await followOn(t);
		// Install records the actual branch tip. A later Freeze requires the
		// tip to match that deployment's executor, not today's main.
		install.branchTipSha = "c".repeat(40);
		const adopted = "e".repeat(40);
		advanceMain(x, adopted);
		await x.execute();
		const { parent } = saveDeployment(x);
		advanceMain(x, "f".repeat(40));
		const reuse = () =>
			existingP3Release(x.actions, x.env.GITHUB_SHA, {
				previous: 52,
				stage: "withdraw-codex",
			});
		assert.equal(parent.branchTipSha, adopted);
		assert.equal(parent.ordinaryDiffDigest, undefined);
		assert.equal((await reuse()).id, 71);
		parent[field] = value;
		await assert.rejects(reuse(), /PREVIEW_P3_SEQUENCE_UNVERIFIED/u);
	});

test("p3 continuity cannot infer a producer from ancestry, a different attempt or incomplete pages", async (t) => {
	const { x, parent } = await followOn(t);
	const tip = "e".repeat(40);
	advanceMain(x, tip);
	const check = () =>
		existingP3Release(x.actions, tip, { previous: 51, stage: "codex" });
	for (const field of ["prepareAttempt", "prepareHeadSha", "prepareOrigin"]) {
		const saved = parent[field];
		delete parent[field];
		await assert.rejects(check(), /PREVIEW_P3_SEQUENCE_UNVERIFIED/u);
		parent[field] = saved;
	}
	parent.prepareHeadSha = tip;
	await assert.rejects(check(), /PREVIEW_P3_SEQUENCE_UNVERIFIED/u);
	parent.prepareHeadSha = main;
	x.replies.set("actions/runs/71", { ...x.prepare, run_attempt: 2 });
	await assert.rejects(check(), /PREVIEW_P3_SEQUENCE_UNVERIFIED/u);
	x.replies.set("actions/runs/71", x.prepare);
	x.prior.pop();
	await assert.rejects(check(), /PREVIEW_P3_SEQUENCE_UNVERIFIED/u);
	x.prior.push(x.prepare);
	x.mirrors.push({ ...x.mirror, id: 82 });
	await assert.rejects(check(), /PREVIEW_P3_SEQUENCE_UNVERIFIED/u);
	x.mirrors.pop();
	const api = x.actions.api;
	for (const id of [61, 62]) {
		x.actions.api = (path, ...args) => {
			const pages = api(path, ...args);
			if (path.startsWith(`actions/workflows/${id}/runs?`))
				pages[0].total_count = 2;
			return pages;
		};
		await assert.rejects(
			check(),
			/PREVIEW_PREPARE_LOOKUP_FAILED|PREVIEW_P3_SEQUENCE_UNVERIFIED/u,
		);
	}
});

test("p3 continuity checks the uploaded Freeze and the original selection independently on resume", async (t) => {
	const { x } = await followOn(t);
	advanceMain(x, "e".repeat(40));
	await x.select();
	x.replies.set("actions/runs/52/artifacts?per_page=100", [
		{ artifacts: [], total_count: 0 },
	]);
	await assert.rejects(x.execute(), /PREVIEW_ARTIFACT_INVALID/u);
	const frozen = uploadFrozenParent(x);
	const original = readFileSync(x.parentFile, "utf8");
	const corrupt = { ...frozen, mirrorAttempt: 2 };
	writeFileSync(x.parentFile, JSON.stringify(corrupt));
	await assert.rejects(x.execute(), /PREVIEW_PARENT_SOURCE_INVALID/u);
	uploadFrozenParent(x);
	await assert.rejects(x.execute(), /PREVIEW_P3_SEQUENCE_UNVERIFIED/u);
	await assert.rejects(x.select(), /PREVIEW_PARENT_SOURCE_INVALID/u);
	assert.deepEqual(JSON.parse(readFileSync(x.parentFile)), corrupt);
	assert.equal(existsSync(x.output), false);
	writeFileSync(x.parentFile, original);
	uploadFrozenParent(x);
	await x.execute();
	assert.equal(JSON.parse(readFileSync(x.output)).source.releaseRun, 71);
});

test("p3 continuity rejects an expired, mismatched or superseded admission even with a successful Apply", async (t) => {
	const { x } = await followOn(t);
	const tip = "e".repeat(40);
	advanceMain(x, tip);
	const precheck = x.env.PREVIEW_SITE_PRECHECK;
	x.env.GITHUB_REF_PROTECTED = "false";
	await assert.rejects(x.select(), /PREVIEW_EXECUTOR_UNTRUSTED/u);
	x.env.GITHUB_REF_PROTECTED = "true";
	x.env.PREVIEW_SITE_PRECHECK = "";
	await assert.rejects(x.select(), /PREVIEW_BROWSER_SITE_INVALID/u);
	x.env.PREVIEW_SITE_PRECHECK = `${precheck}~${p3Deadline}.${"a".repeat(64)}`;
	await assert.rejects(x.select(), /PREVIEW_BROWSER_SITE_INVALID/u);
	x.env.PREVIEW_SITE_PRECHECK = precheck;
	const read = x.actions.read;
	const afterMirrorRead = (change) => {
		x.actions.read = (artifact, file) => {
			const text = read(artifact, file);
			if (file === "mirror-receipt.json") change();
			return text;
		};
	};
	for (const id of [51, 71, 81]) {
		const route = `actions/runs/${id}`;
		const run = x.replies.get(route);
		afterMirrorRead(() => x.replies.set(route, { ...run, run_attempt: 2 }));
		await assert.rejects(x.select(), /PREVIEW_P3_SEQUENCE_UNVERIFIED/u);
		x.replies.set(route, run);
	}
	const ref = x.replies.get("git/ref/heads/main").object;
	afterMirrorRead(() => {
		ref.sha = "f".repeat(40);
	});
	await assert.rejects(x.select(), /PREVIEW_P3_SEQUENCE_UNVERIFIED/u);
	ref.sha = tip;
	t.mock.timers.setTime(p3Deadline - 1);
	afterMirrorRead(() => t.mock.timers.setTime(p3Deadline));
	await assert.rejects(x.select(), /PREVIEW_P3_SEQUENCE_UNVERIFIED/u);
	assert.equal(existsSync(x.parentFile), false);
});

test("p3 continuity cannot cross the admission deadline while resolving a frozen selection", async (t) => {
	const { x } = await followOn(t);
	advanceMain(x, "e".repeat(40));
	t.mock.timers.setTime(p3Deadline - 1);
	await x.select();
	uploadFrozenParent(x);
	const read = x.actions.read;
	x.actions.read = (artifact, file) => {
		if (file === "mirror-receipt.json") t.mock.timers.setTime(p3Deadline);
		return read(artifact, file);
	};
	await assert.rejects(x.execute(), /PREVIEW_P3_SEQUENCE_UNVERIFIED/u);
	assert.equal(existsSync(x.output), false);
});

test("business stop, not-before expiry and every independent close-out deadline are strict", () => {
	const plan = {
		start,
		adopt: 10,
		verify: 10,
		stop: start + 21,
		settle: 3,
		expires: start + 25,
		close: [
			{ elapsed: 10, deadline: start + 36 },
			{ elapsed: 30, deadline: start + 80 },
		],
	};
	const result = p3RecoveryWindow(plan);
	assert.deepEqual(result, { earliest: start + 25, latest: start + 26 });
	for (const overrides of [
		{ expires: start + 26 },
		{ settle: 5 },
		{ stop: start + 20 },
		{ adopt: undefined },
		{ verify: 0 },
		{ settle: Number.NaN },
		{ close: [] },
		{ close: [{ elapsed: undefined, deadline: start + 80 }] },
		{ close: [...plan.close, { elapsed: 35, deadline: start + 60 }] },
		{ expires: p3Deadline },
	])
		assert.throws(() => p3RecoveryWindow({ ...plan, ...overrides }));
});
