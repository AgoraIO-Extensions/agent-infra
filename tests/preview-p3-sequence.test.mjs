import assert from "node:assert/strict";
import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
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
import { installedPreviewRelease } from "../deploy/ack/preview-release.ts";
import {
	mirrorImages,
	planFromAdmittedPreview,
} from "../deploy/release/image-mirror.ts";
import {
	requireDaily,
	reuseP3Admission,
} from "../deploy/release/release-candidate.mjs";
import {
	checkInitialCandidates,
	measureInitialNetwork,
} from "./support/p3-initial-network.mjs";
import { p3Release } from "./support/p3-preview-release.mjs";
import { publisher } from "./support/preview-input-publisher.mjs";
import { main, repository } from "./support/preview-release-fixture.mjs";

const start = Date.parse("2026-12-23T15:00:00Z");

async function followOn(t) {
	t.mock.timers.enable({ apis: ["Date"], now: start });
	const x = p3Release(t);
	x.prior.push(x.prepare);
	await x.execute();
	const parent = JSON.parse(readFileSync(x.parentFile));
	const release = JSON.parse(readFileSync(x.output));
	const workflow = {
		id: 60,
		name: "Deploy preview",
		path: ".github/workflows/deploy-preview.yml",
	};
	x.replies.set("actions/workflows/deploy-preview.yml", workflow);
	const prior = x.run(
		51,
		workflow,
		"workflow_dispatch",
		"deploy-preview | p3 | deploy",
		4,
	);
	x.replies.set("actions/runs/51", prior);
	x.replies.set("actions/runs/51/attempts/1", structuredClone(prior));
	const uploaded = {
		name: "Upload resolved preview release",
		status: "completed",
		conclusion: "success",
	};
	x.replies.set(
		"actions/runs/51/attempts/1/jobs?per_page=100",
		x.jobs([x.job(prior, "prepare", 1, 4, [uploaded])]),
	);
	x.artifacts(prior, [
		["preview-parent-source-1", "preview-parent-source.json", parent],
		["preview-release-1", "preview-release.json", release],
	]);
	unlinkSync(x.parentFile);
	unlinkSync(x.output);
	x.env.GITHUB_RUN_ID = "52";
	x.env.PREVIEW_SITE_PRECHECK = x.env.PREVIEW_SITE_PRECHECK.replace(
		"51/1/none/install/50/",
		"52/1/none/codex/51/",
	);
	t.after(() => {
		assert.deepEqual(x.dispatches, []);
		assert.deepEqual(x.mirrorDispatches, []);
	});
	return { x, parent, release, prior };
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
		"only the old head has a matching Prepare",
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
		env.PREVIEW_SITE_PRECHECK = select(value);
		const before = readFileSync(f.secretFile);
		assert.throws(
			() => publishInputs({ ...env, GITHUB_SHA: "9".repeat(40) }),
			/PREVIEW_DEPLOY_INPUT_INVALID/,
		);
		assert.deepEqual(readFileSync(f.secretFile), before);
		assert.equal(publishInputs(env).registryBinding.p3Stage, stage);
		let recorded;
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
		assert(!Object.hasOwn(recorded, "initialWindow"));
		t.mock.timers.setTime(until);
		env.GITHUB_RUN_ID = "45";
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

test("reading the installed parent across a main advance cannot select it for a new deploy", async (t) => {
	const { x, release } = await followOn(t);
	const tip = "e".repeat(40);
	const path = join(x.env.RUNNER_TEMP, "installed.json");
	const state = {
		sourceRun: `https://github.com/${repository}/actions/runs/51/attempts/1`,
		sourceSha: release.source.sha,
		branchSha256: release.source.branchSha256,
	};
	x.env.GITHUB_SHA = tip;
	x.replies.set(`compare/${main}...${tip}`, { status: "diverged" });
	assert.throws(() => installedPreviewRelease(path, state, x.env, x.actions));
	x.replies.set(`compare/${main}...${tip}`, { status: "ahead" });
	installedPreviewRelease(path, state, x.env, x.actions);
	assert.deepEqual(JSON.parse(readFileSync(path)), release);
	x.replies.get("git/ref/heads/main").object.sha = tip;
	// The real selector looks at the new tip, even with all original images.
	const git = join(x.env.RUNNER_TEMP, "git");
	writeFileSync(git, readFileSync(git, "utf8").replaceAll(main, tip));
	await assert.rejects(x.select(), /PREVIEW_P3_SEQUENCE_UNVERIFIED/u);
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
