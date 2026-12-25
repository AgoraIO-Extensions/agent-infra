import assert from "node:assert/strict";
import child from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import test from "node:test";
import { gzipSync } from "node:zlib";
import { parse } from "yaml";
import { main as probe } from "../deploy/ack/networkpolicy-probe.mjs";
import {
	decodePreviewConfigurationPackage,
	encodePreviewConfigurationPackage,
	packageSha256,
} from "../deploy/ack/preview-configuration-package.ts";
import { deployPreview } from "../deploy/ack/preview-deploy.ts";
import {
	checkBrowserSiteBeforeImages,
	publishInputs,
	readInputs,
} from "../deploy/ack/preview-deployment-inputs.ts";
import { checkInitialApply } from "../deploy/ack/preview-initial-evidence.ts";
import {
	currentP3Scope,
	p3NamespaceUidSha256,
	readReviewedP3Scope,
	reviewedP3Window,
} from "../deploy/ack/preview-p3-scope.ts";
import { p3Deadline } from "../deploy/ack/preview-p3-sequence.ts";
import { measureInitialPackage } from "./support/p3-initial-network.mjs";
import { p3Release } from "./support/p3-preview-release.mjs";
import { reviewedP3Fixture } from "./support/p3-reviewed-scope.mjs";
import {
	fixtureClusterUid,
	fixtureNamespaceUid,
	publisher,
} from "./support/preview-input-publisher.mjs";

const invalid = /PREVIEW_P3_SCOPE_UNVERIFIED/;
const parent = "51381248650";

// Intercept only at the filesystem and transport edges of the real executor.
// No authority, origin, or test selector is passed to the reader.
function protectedTree(t, f, local, lost) {
	t.mock.timers.enable({ apis: ["Date"], now: f.now });
	const read = fs.readFileSync;
	const tree = new URL("../.github/p3-remaining-6045.json", import.meta.url);
	t.mock.method(fs, "readFileSync", (path, ...args) =>
		path?.href === tree.href ? Buffer.from(f.bytes) : read(path, ...args),
	);
	const execute = child.execFileSync;
	t.mock.method(child, "execFileSync", (bin, args, options) => {
		if (bin === "kubectl" && lost && options.env.PATH === lost.env.PATH) {
			const result = execute(bin, args, options);
			if (args.includes("patch")) throw new Error("response lost");
			return result;
		}
		if (
			local &&
			((bin === "git" && ["rev-parse", "archive"].includes(args[0])) ||
				(bin === "tar" && args[0] === "-xf") ||
				(bin === "helm" && args[0] === "template") ||
				(bin === process.execPath &&
					["--permission", "--check"].includes(args[0])) ||
				(bin === "kubectl" &&
					options.env.PATH.startsWith(join(local.dir, "fake-bin") + ":")))
		)
			return execute(bin, args, options);
		assert.equal(bin, "/usr/bin/curl");
		assert.deepEqual(options.env, {});
		const origin =
			"https://api.github.com/repos/AgoraIO-Extensions/agent-infra/";
		assert(args.at(-1).startsWith(origin));
		return JSON.stringify(f.get(args.at(-1).slice(origin.length))) + "\n200";
	});
	syncBuiltinESMExports();
	t.after(() => {
		t.mock.restoreAll();
		syncBuiltinESMExports();
	});
}

function publisherBatch(t, lost) {
	const x = p3Release(t);
	const local = publisher(t, "p3", "deploy");
	const commit = local.commit();
	const source = JSON.parse(fs.readFileSync(local.sourceFile));
	const { package: previous } = decodePreviewConfigurationPackage(
		source.data["configuration-package"],
	);
	const f = reviewedP3Fixture({
		namespaceUid: fixtureNamespaceUid,
		installationId: previous.installationId,
		clusterUid: fixtureClusterUid,
		materialVersion: "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb",
		configurationVersion: "44444444-4444-4444-8444-444444444444",
	});
	const env = {
		...local.env,
		GITHUB_RUN_ATTEMPT: "1",
		GITHUB_RUN_ID: parent,
		GITHUB_SHA: f.executorSha,
		PREVIEW_PRIVATE_SHA: commit,
		PREVIEW_CONFIGURATION_VERSION: f.record.configurationVersion,
	};
	fs.writeFileSync(local.event, JSON.stringify({ inputs: x.inputs }));
	// An existing two-file protected target, not another prepare-namespace.
	const target = JSON.parse(fs.readFileSync(local.secretFile));
	const names = [
		"environments/p3/lane.json",
		".secrets/p3/material/installation.json",
	];
	const bytes = gzipSync(
		JSON.stringify(
			Object.fromEntries(names.map((name) => [name, previous.files[name]])),
		),
	);
	target.metadata.uid = "target-uid";
	target.data = {
		"inputs.gz": bytes.toString("base64"),
		"binding.json": Buffer.from(
			JSON.stringify({
				run: String(f.record.prepared.run),
				attempt: "1",
				slot: "p3",
				commit,
				sha256: packageSha256(bytes),
				configurationVersion: previous.version,
			}),
		).toString("base64"),
	};
	fs.writeFileSync(local.secretFile, JSON.stringify(target));
	protectedTree(t, f, local, lost);
	return { x, f, local, env, previous };
}

// Branch from the real pre-delete state, before the production one-shot
// intent exists. No synthetic retirement or replacement receipt is supplied.
function captureSwitches(t, local) {
	const snapshots = [];
	const root = fs.realpathSync(local.dir);
	const dir = join(root, "probe");
	const write = fs.writeFileSync;
	const capture = t.mock.method(fs, "writeFileSync", (file, data, options) => {
		if (
			typeof file === "string" &&
			file.startsWith(dir + "/delete-") &&
			snapshots.length < 2
		) {
			const copy = join(root, "switch-" + snapshots.length);
			fs.cpSync(dir, copy, { recursive: true });
			// measureInitialPackage has installed only the synthetic probe environment.
			const environment = Object.fromEntries(
				Object.entries(process.env).filter(([key]) =>
					/^(ACK_|NP_PROBE_|HOME$|PATH$)/u.test(key),
				),
			);
			snapshots.push({ copy, environment, ...JSON.parse(data) });
		}
		return write(file, data, options);
	});
	syncBuiltinESMExports();
	return () => {
		capture.mock.restore();
		syncBuiltinESMExports();
		assert.equal(snapshots.length, 2);
		return snapshots;
	};
}

async function checkSwitch(t, f, { world, chart, kubectl }, snapshot, step) {
	const { copy, path, preconditions, environment } = snapshot;
	const file = step === "deny" ? "policy-original.yaml" : "policy-deny.yaml";
	const policy = parse(
		fs.readFileSync(join(copy, "manifests/n0", file), "utf8"),
	);
	const name = policy.metadata.name;
	assert(path.endsWith("/networkpolicies/" + name));
	policy.metadata.uid = preconditions.uid;
	const key = "networkpolicy/" + name;
	const { deadline } = readReviewedP3Scope(
		f.get,
		f.executorSha,
		"retire-" + step,
		f.now,
	);
	const previous = process.env;
	const home = previous.HOME;
	const now = Date.now();
	try {
		previous.HOME = environment.HOME;
		process.env = environment;
		for (const outcome of ["at-deadline", "response-lost"]) {
			const dir = copy + "-" + outcome;
			fs.cpSync(copy, dir, { recursive: true });
			world.objects.set(key, structuredClone(policy));
			const sent = world.state.deletes.length;
			const intent = join(dir, "delete-" + name + ".json");
			let at = now;
			const clock = t.mock.method(Date, "now", () => at);
			const io = {
				readChart: () => chart,
				kubectl(args, input) {
					const raw = kubectl(args, input);
					if (
						args[1] === "networkpolicy" &&
						args[2] === name &&
						outcome === "at-deadline"
					)
						at = deadline;
					return raw;
				},
			};
			if (outcome === "response-lost")
				world.state.afterAccept = () => {
					throw Error("lost reply");
				};
			try {
				await assert.rejects(
					probe(
						["retire-policy", "--dir", dir, "--node", "0", "--step", step],
						io,
					),
					outcome === "at-deadline"
						? /PREVIEW_INITIAL_NETWORK_INVALID/
						: /PROBE_DELETE_UNCONFIRMED/,
				);
				assert(
					!JSON.parse(fs.readFileSync(join(dir, "results/n0.json"))).retired?.[
						step
					],
				);
				if (outcome === "at-deadline") {
					assert.equal(at, deadline);
					assert.equal(world.state.deletes.length, sent);
					assert(!fs.existsSync(intent));
					const reads = f.reads.length;
					const abort = await probe(["cleanup", "--dir", dir], io);
					assert.equal(abort.deleted.length, 1);
					assert.equal(f.reads.length, reads);
				} else {
					assert.deepEqual(
						JSON.parse(fs.readFileSync(intent)).preconditions,
						preconditions,
					);
				}
				assert.equal(world.state.deletes.length, sent + 1);
				assert.equal(world.objects.has(key), false);
				assert.deepEqual(
					JSON.parse(world.state.deletes.at(-1).body).preconditions,
					preconditions,
				);
			} finally {
				delete world.state.afterAccept;
				clock.mock.restore();
			}
		}
	} finally {
		process.env = previous;
		process.env.HOME = home;
	}
}

test("missing review stops precheck, publish and Apply before any protected read, auth or log write", async (t) => {
	const { f, local, env } = publisherBatch(t);
	f.responses.clear();
	const kube = t.mock.fn(() => "");
	assert.throws(() => checkBrowserSiteBeforeImages(env), invalid);
	assert.throws(() => publishInputs(env), invalid);
	await assert.rejects(deployPreview(env, { kube }), invalid);
	assert.equal(kube.mock.callCount(), 0);
	assert.equal(fs.existsSync(local.kubeRequests), false);
});

// Stop the real Apply at its first access review. Nothing beyond this boundary
// (not even the source checkout) is available to this isolated case.
async function checkApplyAdmission(env, meta) {
	for (const condition of [
		"wrong UID",
		"changed preparation",
		"missing source",
		"same preparation",
	]) {
		const writes = [];
		let reads = 0;
		function kube(args) {
			if (args[0] === "get" && args[1] === "namespace") {
				if (args[2] === "kube-system") return fixtureClusterUid;
				const metadata = structuredClone(meta);
				metadata.resourceVersion = "41";
				metadata.creationTimestamp = "2026-12-23T15:00:00Z";
				if (condition === "wrong UID") metadata.uid = fixtureClusterUid;
				if (condition === "missing source")
					delete metadata.annotations[
						"agent-infra.agora.io/p3-prepared-source"
					];
				if (++reads === 2 && condition === "changed preparation")
					metadata.resourceVersion = "42";
				return JSON.stringify({
					apiVersion: "v1",
					kind: "Namespace",
					metadata,
				});
			}
			writes.push(args[0]);
			return "no";
		}
		const same = condition === "same preparation";
		await assert.rejects(
			deployPreview(env, { kube }),
			same
				? /PREVIEW_LOG_STORAGE_UNAVAILABLE/
				: /PREVIEW_NAMESPACE_PREPARE_INVALID/,
			condition,
		);
		assert.deepEqual(writes, same ? ["auth"] : [], condition);
	}
}

test("the same reviewed installation and measured bytes reach precheck, Prepare, publication and the Apply read", async (t) => {
	const lost = publisher(t, "p3", "deploy");
	const { x, f, local, env, previous } = publisherBatch(t, lost);
	const switches = captureSwitches(t, local);
	const network = await measureInitialPackage(
		t,
		local.dir,
		env,
		{
			...previous,
			namespaceUid: f.namespaceUid,
			version: f.record.configurationVersion,
		},
		"51381248649/1",
	);
	const { complete, binding, world } = network;
	assert.equal(world.state.deletes.length, 12);
	const [deny, recovery] = switches();
	await checkSwitch(t, f, network, deny, "deny");
	await checkSwitch(t, f, network, recovery, "recovery");
	local.writeSource({
		"configuration-package":
			encodePreviewConfigurationPackage(complete).toString("base64"),
		"configuration-binding.json": Buffer.from(JSON.stringify(binding)).toString(
			"base64",
		),
	});
	env.PREVIEW_SITE_PRECHECK = checkBrowserSiteBeforeImages(env);
	assert.match(env.PREVIEW_SITE_PRECHECK, /~[1-9]\d{12}\.[a-f0-9]{64}$/);
	const original = { ...f };
	for (const change of [
		(row) => (row.namespaceUidSha256 = "4".repeat(64)),
		(row) => (row.installationSha256 = "3".repeat(64)),
		(row) => (row.configurationVersion = row.materialVersion),
		(row) => (row.materialVersion = row.configurationVersion),
	]) {
		Object.assign(
			f,
			reviewedP3Fixture({
				namespaceUid: original.namespaceUid,
				clusterUid: original.clusterUid,
				installationId: original.installationId,
				configurationVersion: original.record.configurationVersion,
				materialVersion: original.record.materialVersion,
				change,
			}),
		);
		assert.throws(
			() => checkBrowserSiteBeforeImages(env),
			/PREVIEW_(?:P3_SCOPE_UNVERIFIED|INITIAL_NETWORK_INVALID)/,
		);
		assert.throws(() => publishInputs(env), /PREVIEW_DEPLOY_INPUT_INVALID/);
	}
	Object.assign(f, original);
	assert(!fs.readFileSync(local.kubeRequests, "utf8").includes('"patch"'));
	x.env.PREVIEW_SITE_PRECHECK = env.PREVIEW_SITE_PRECHECK;
	x.env.GITHUB_RUN_ID = env.GITHUB_RUN_ID;
	const registry = x.prepareArtifacts.find(
		(row) => row.name === "preview-registry-target-1",
	);
	x.files.get(registry.id).value.prefixSha256 =
		env.PREVIEW_SITE_PRECHECK.split("/")[5];
	const selected = await x.select();
	x.artifacts({ id: Number(parent) }, [
		["preview-parent-source-1", "preview-parent-source.json", selected],
	]);
	await x.execute();
	assert.equal(JSON.parse(fs.readFileSync(x.output)).source.releaseRun, 71);
	assert.equal(x.dispatches.length, 1);
	assert.equal(x.mirrorDispatches.length, 0);
	// Fork from the pre-PATCH bytes. The lost-reply branch has its own
	// target and ends after one readback, without entering Apply.
	fs.copyFileSync(local.secretFile, lost.secretFile);
	fs.copyFileSync(local.sourceFile, lost.sourceFile);
	assert.throws(
		() => publishInputs({ ...env, PATH: lost.env.PATH, RUNNER_TEMP: lost.dir }),
		/PREVIEW_P3_PUBLICATION_UNCONFIRMED/,
	);
	const requests = fs
		.readFileSync(lost.kubeRequests, "utf8")
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line));
	assert.deepEqual(
		requests
			.filter((args) => args.includes("p3-deploy-input"))
			.map((args) => (args.includes("patch") ? "patch" : "get")),
		["get", "patch", "get"],
	);
	const retained = JSON.parse(fs.readFileSync(lost.secretFile));
	assert.equal(
		JSON.parse(Buffer.from(retained.data["binding.json"], "base64")).run,
		parent,
	);
	const published = publishInputs(env);
	assert.equal(published.registryBinding.p3Stage, "install");
	const work = join(local.dir, "apply");
	fs.mkdirSync(work);
	let received;
	readInputs(work, "fixture", binding.sourceSha, env, "p3", (record) => {
		received = record;
	});
	assert.equal(received.configuration, binding.packageSha256);
	assert.equal(received.previousRun, f.record.prepared.run);
	assert.equal(received.previousAttempt, 1);
	assert.equal(
		received.initialWindow.reviewId,
		env.PREVIEW_SITE_PRECHECK.split(".").at(-1),
	);
	assert.equal(
		received.initialWindow.deadline,
		f.record.expiresAt - 4 * 30_000 - f.record.closeoutMs,
	);
	const check = (window, head = f.executorSha, uid = f.namespaceUid) =>
		checkInitialApply(window, head, f.clusterUid, uid, f.installationId);
	check(received.initialWindow);
	assert.throws(
		() => check({ ...received.initialWindow }),
		/PREVIEW_INITIAL_NETWORK_INVALID/,
	);
	assert.throws(
		() => check(received.initialWindow, f.reviewedHead),
		/PREVIEW_INITIAL_NETWORK_INVALID/,
	);
	assert.throws(
		() => check(received.initialWindow, f.executorSha, f.clusterUid),
		invalid,
	);
	assert.throws(
		() => check(reviewedP3Window(currentP3Scope(f.executorSha, "publish"))),
		/PREVIEW_INITIAL_NETWORK_INVALID/,
	);
	await checkApplyAdmission(env, network.meta);
	// A new current check cannot consume the existing protected target under
	// a different original, even with the same deadline and configuration.
	const gate = [...f.responses].find(([key]) => key.includes("check-runs"))[1]
		.check_runs[0];
	gate.id++;
	assert.throws(
		() => readInputs(work, "fixture", binding.sourceSha, env, "p3"),
		/PREVIEW_DEPLOY_INPUT_INVALID/,
	);
	assert.throws(() => publishInputs(env), /PREVIEW_DEPLOY_INPUT_INVALID/);
	assert.equal(
		fs.readFileSync(local.kubeRequests, "utf8").split('"patch"').length - 1,
		1,
	);
	t.mock.timers.setTime(received.initialWindow.deadline);
	assert.throws(() => check(received.initialWindow), invalid);
});

function installParent(t, f) {
	const x = p3Release(t);
	const { reviewId } = readReviewedP3Scope(
		f.get,
		f.executorSha,
		"precheck",
		f.now,
	);
	x.env.GITHUB_RUN_ID = parent;
	x.env.PREVIEW_SITE_PRECHECK =
		x.env.PREVIEW_SITE_PRECHECK.replace("51/1/", parent + "/1/").replace(
			"install/50/",
			"install/51381248649/",
		) +
		"~" +
		(f.now + 120_000) +
		"." +
		reviewId;
	return x;
}

test("reviewed install reaches the original Prepare selection only with the protected precheck", async (t) => {
	const f = reviewedP3Fixture();
	const x = installParent(t, f);
	protectedTree(t, f);
	const selection = await x.select();
	assert.equal(selection.prepareRunId, 71);
	assert.equal(selection.prepareOrigin, "dispatched");
	assert.equal(x.dispatches.length, 1);
	assert.equal(x.dispatches[0].inputs.parent_run_id, parent);
	assert.equal(x.mirrorDispatches.length, 0);
	assert.equal(f.reads.filter((path) => path === "branches/main").length, 1);
});

test("a historical read, a copied scope or an expired final read cannot open an active window", (t) => {
	const f = reviewedP3Fixture();
	protectedTree(t, f);
	const historical = readReviewedP3Scope(f.get, f.executorSha, "apply", f.now);
	assert.throws(() => reviewedP3Window(historical), invalid);
	const scope = currentP3Scope(f.executorSha, "apply");
	assert.throws(() => reviewedP3Window({ ...scope }), invalid);
	const until = f.now + 1500;
	const current = reviewedP3Window(scope, until);
	assert.equal(current.deadline, until);
	t.mock.timers.setTime(until);
	assert.throws(current.check, invalid);
	const get = f.get;
	f.get = (path) => {
		const result = get(path);
		if (path === "branches/main") t.mock.timers.setTime(scope.deadline);
		return result;
	};
	assert.throws(() => currentP3Scope(f.executorSha, "apply"), invalid);
	assert.equal(
		readReviewedP3Scope(get, f.executorSha, "apply", f.now).reviewId,
		scope.reviewId,
	);
});

const checkpoint = (x) =>
	join(x.env.RUNNER_TEMP, "preview-prepare-" + parent + "-1.json");

test("a changed execution tree, branch, original or earlier bound stops before Prepare's intent", async (t) => {
	const f = reviewedP3Fixture();
	const x = installParent(t, f);
	protectedTree(t, f);
	const precheck = x.env.PREVIEW_SITE_PRECHECK;
	const reject = async () => {
		await assert.rejects(x.select(), /PREVIEW_(?:P3_|BROWSER_SITE_)/);
		assert.equal(x.dispatches.length, 0);
		assert(!fs.existsSync(checkpoint(x)) && !fs.existsSync(x.parentFile));
	};
	for (const changed of [
		precheck.split("~").slice(0, 3).join("~"),
		precheck.replace("51381248649", "51377977567"),
		precheck.replace(f.record.configurationVersion, f.record.materialVersion),
		precheck.replace(/\.[a-f0-9]{64}$/, "." + "6".repeat(64)),
		precheck.replace(String(f.now + 120_000), String(f.now)),
	]) {
		x.env.PREVIEW_SITE_PRECHECK = changed;
		await reject();
	}
	x.env.PREVIEW_SITE_PRECHECK = precheck;
	const bytes = f.bytes;
	f.bytes = Buffer.from("{}");
	await reject();
	f.bytes = bytes;
	const main = f.responses.get("branches/main");
	f.responses.delete("branches/main");
	await reject();
	f.responses.set("branches/main", { ...main, protected: false });
	await reject();
	f.responses.set("branches/main", {
		...main,
		commit: { sha: f.reviewedHead },
	});
	await reject();
	f.responses.set("branches/main", main);
	const api = x.actions.api;
	let lastRead = 0;
	x.actions.api = (...args) => {
		const result = api(...args);
		if (args[0] === "git/ref/heads/main" && ++lastRead === 2)
			return { ...result, object: { ...result.object, sha: f.reviewedHead } };
		return result;
	};
	await reject();
	assert.equal(lastRead, 2);
	x.actions.api = (...args) => {
		const result = api(...args);
		if (args[0].startsWith("actions/workflows/61/runs?"))
			t.mock.timers.setTime(f.now + 120_000);
		return result;
	};
	await reject();
});

for (const mode of ["lost reply", "changed head", "late acceptance", "reuse"]) {
	test("reviewed Prepare keeps its original intent on " + mode, async (t) => {
		const f = reviewedP3Fixture();
		const x = installParent(t, f);
		protectedTree(t, f);
		if (mode === "reuse") {
			x.prior.push(x.prepare);
			const selection = await x.select();
			assert.equal(selection.prepareOrigin, "reused");
			assert.equal(selection.prepareRunId, 71);
			await x.select();
			assert.deepEqual(JSON.parse(fs.readFileSync(x.parentFile)), selection);
			assert.equal(x.dispatches.length, 0);
			return;
		}
		const api = x.actions.api;
		x.actions.api = (...args) => {
			const result = api(...args);
			if (args[0] === "actions/workflows/61/dispatches") {
				if (mode === "lost reply") throw new Error("response lost");
				if (mode === "changed head") {
					x.prepare.head_sha = f.reviewedHead;
					x.replies.set(`compare/${f.executorSha}...${f.reviewedHead}`, {
						status: "ahead",
					});
				} else t.mock.timers.setTime(f.now + 120_000);
			}
			return result;
		};
		await assert.rejects(
			x.select(),
			/PREVIEW_(?:DISPATCH_UNCONFIRMED|P3_|PREPARE_UNTRUSTED)/,
		);
		const saved = fs.readFileSync(checkpoint(x), "utf8");
		if (mode === "lost reply") assert.equal(saved, "");
		else assert.equal(JSON.parse(saved).workflow_run_id, 71);
		await assert.rejects(x.select(), /PREVIEW_/);
		assert.equal(fs.readFileSync(checkpoint(x), "utf8"), saved);
		assert(!fs.existsSync(x.parentFile));
		assert.equal(x.dispatches.length, 1);
		assert.equal(x.mirrorDispatches.length, 0);
	});
}

test("reviewed scope uses the merged addition, reviewed bytes and a single remaining-work budget", async () => {
	const f = reviewedP3Fixture();
	const scope = readReviewedP3Scope(f.get, f.executorSha, "deploy", f.now);
	assert(Object.isFrozen(scope));
	assert.equal(scope.start, f.mergedAt);
	assert.equal(scope.blob, f.blob);
	assert.equal(scope.reviewedHead, f.reviewedHead);
	assert.equal(scope.executorSha, scope.merge);
	assert.equal(scope.merge, f.executorSha);
	assert.equal(scope.namespaceUidSha256, p3NamespaceUidSha256(f.namespaceUid));
	assert.equal(scope.bindingSha256, f.record.bindingSha256);
	assert.equal(scope.sourceSha, f.record.sourceSha);
	assert.equal(scope.deadline, scope.expiresAt - 8 * 30_000 - scope.closeoutMs);
	assert.equal(
		readReviewedP3Scope(f.get, f.executorSha, "reserve", f.now).deadline,
		scope.deadline - 30_000,
	);
	assert.equal(
		readReviewedP3Scope(f.get, f.executorSha, "acquire", f.now).deadline,
		scope.expiresAt - 16 * 30_000 - scope.closeoutMs,
	);
	for (const at of [
		scope.start - 1,
		scope.deadline,
		scope.expiresAt,
		scope.expiresAt + 1,
	]) {
		assert.throws(
			() => readReviewedP3Scope(f.get, f.executorSha, "deploy", at),
			invalid,
		);
	}
	for (const step of [
		"check-input-source",
		"prepare-namespace",
		"ordinary",
		"codex",
		"cancel",
		"toString",
	]) {
		assert.throws(
			() => readReviewedP3Scope(f.get, f.executorSha, step, f.now),
			invalid,
		);
	}
});

test("public evidence must be unique, complete, available on the reviewed head before merge and identical in both trees", async () => {
	const deny = (f) =>
		assert.throws(
			() => readReviewedP3Scope(f.get, f.executorSha, "deploy", f.now),
			invalid,
		);
	for (const key of reviewedP3Fixture().responses.keys()) {
		if (key === "branches/main") continue;
		const f = reviewedP3Fixture();
		f.responses.delete(key);
		deny(f);
	}
	for (const [pattern, mutate] of [
		[/path=.github\/p3-remaining/, (rows) => rows.push(rows[0])],
		[/path=.github\/p3-release/, (rows) => rows.push(rows[0])],
		[/path=.github\/p3-remaining/, (rows) => (rows[0].sha = "1".repeat(40))],
		[/\/pulls\?/, (rows) => rows.push(rows[0])],
		[/\/pulls\?/, (rows) => (rows[0].base.ref = "feature")],
		[/\/pulls\?/, (rows) => (rows[0].head.repo.full_name = "fork/fork")],
		[/\/pulls\?/, (rows) => (rows[0].merge_commit_sha = "8".repeat(40))],
		[/check-runs/, (checks) => (checks.total_count = 2)],
		[/check-runs/, (checks) => (checks.check_runs[0].conclusion = "failure")],
		[
			/check-runs/,
			(checks) => (checks.check_runs[0].head_sha = "a".repeat(40)),
		],
		[
			/check-runs/,
			(checks) => (checks.check_runs[0].completed_at = "2026-12-25T03:00:00Z"),
		],
		[/files\?/, (rows) => (rows[0].status = "modified")],
		[/files\?/, (rows) => rows.push(rows[0])],
		[/ref=aaa/, (row) => (row.content = "e30=")],
		[/ref=ddd/, (row) => (row.content = "e30=")],
	]) {
		const f = reviewedP3Fixture();
		mutate([...f.responses].find(([key]) => pattern.test(key))[1]);
		deny(f);
	}
});

test("reviewing different bytes cannot authorize a different target, a past step or an overlapping window", async () => {
	for (const change of [
		(r) => (r.start = p3Deadline - 1),
		(r) => (r.start = r.expiresAt - 1000),
		(r) => (r.expiresAt = r.start),
		(r) => (r.sourceSha = "c".repeat(40)),
		(r) => (r.prepared.attempt = 2),
		(r) => (r.compute.session = "acs"),
		(r) => (r.slot = "p2"),
		(r) => (r.bindingSha256 = ""),
		(r) => (r.materialVersion = "missing"),
		(r) => (r.workMs.acquire = 0),
		(r) => (r.closeoutMs = 0),
		(r) => (r.workMs["prepare-namespace"] = 1000),
		(r) => delete r.workMs.pending,
		(r) => (r.executorSha = "a".repeat(40)),
	]) {
		const f = reviewedP3Fixture({ change });
		assert.throws(
			() => readReviewedP3Scope(f.get, f.executorSha, "deploy", f.now),
			invalid,
		);
	}
});
