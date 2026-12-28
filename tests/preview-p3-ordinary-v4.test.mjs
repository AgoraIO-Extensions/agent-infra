import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { unpack } from "../deploy/ack/preflight-results.ts";
import { projectPreviewDeployMaterials } from "../deploy/ack/preview-deploy-materials.ts";
import {
	initialPreflightWindow,
	initialTrialBeforeBootstrap,
	verifyInitialTrialTransport,
} from "../deploy/ack/preview-initial-evidence.ts";
import { initialTrialBatch } from "../deploy/ack/preview-initial-measurement.ts";
import { p3Application } from "../deploy/ack/preview-p3-sequence.ts";
import { isolate, trialScope } from "./support/p3-initial-results.mjs";
import { fixedP3App, p3AppSource } from "./support/p3-model-egress.mjs";
import { reviewedInstall } from "./support/p3-reviewed-preflight.mjs";
import { trialSource } from "./support/p3-trial-source.mjs";

const preload = new URL("./support/p3-apply-budget-child.mjs", import.meta.url);
const hash = (value) => createHash("sha256").update(value).digest("hex");
const kinds = [
	"Pod",
	"Secret",
	"PersistentVolumeClaim",
	"NetworkPolicy",
	"ServiceAccount",
];
const ids = ["codex", "claude", "opencode", "pi"];
const read = (file) => JSON.parse(fs.readFileSync(file, "utf8"));
const lines = (file) =>
	fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim().split("\n") : [];
const steps = (rows, step) => rows.filter((row) => row.step === step);
// Give the original projection the same synthetic files as reviewedInstall.
// The only cluster reads here are the namespace and the two-key Secret.
async function project(input, counts, differentKey, supply, window) {
	const { slot, env } = input;
	const directory = join(slot.laneRoot, ".secrets/p3");
	const { files, ...registration } = read(
		join(slot.laneRoot, "environments/p3/deploy-materials.json"),
	);
	const cluster = read(
		join(slot.laneRoot, "environments/p3/lane.json"),
	).cluster;
	const encoded = (value) => Buffer.from(value).toString("base64");
	const data = {};
	for (const [file, type] of Object.entries(files)) {
		if (type === "pem") {
			data[file] = encoded(
				"-----BEGIN TEST-----\nfixture\n-----END TEST-----\n",
			);
			continue;
		}
		assert.match(file, /^material\/[\w.-]+$/);
		const path = join(directory, file);
		const bytes = fs.readFileSync(path);
		fs.unlinkSync(path);
		data[file] =
			file === "material/relay-key"
				? encoded(" " + bytes + (differentKey ? "x" : "") + "\n")
				: encoded(bytes);
	}
	if (supply) return supply.project(input, counts, data, window);
	const binding = {
		...registration,
		clusterUid: cluster.kubeSystemUid,
		configSha256: hash(
			JSON.stringify({
				files: Object.keys(files)
					.sort()
					.map((key) => [key, files[key]]),
				keys: [
					["application-reader", "credentials.json", "material/app.json"],
					["oidc", "secret", "material/oidc-client-secret"],
					["registry-reader", ".dockerconfigjson", "material/node.json"],
				].map((key) => JSON.stringify(key)),
			}),
		),
	};
	const name = "p3-deploy-material-source";
	const namespace = "agent-infra-preview-control";
	return projectPreviewDeployMaterials(slot, env, (args) => {
		if (args[1] === "namespace")
			return args[2] === "kube-system"
				? cluster.kubeSystemUid
				: binding.namespaceUid;
		assert.deepEqual(args, [
			"get",
			"secret",
			name,
			"-n",
			namespace,
			"-o",
			"json",
		]);
		counts.get++;
		return JSON.stringify({
			apiVersion: "v1",
			kind: "Secret",
			type: "Opaque",
			metadata: {
				name,
				namespace,
				uid: "source",
				resourceVersion: "1",
				annotations: {
					"agent-infra.agora.io/preview-deploy-material-source": "p3",
				},
			},
			data: {
				"binding.json": encoded(JSON.stringify(binding)),
				"material.json": encoded(JSON.stringify(data)),
			},
		});
	});
}

function watchTrial(t, counts) {
	const trial = (file) =>
		typeof file === "string" && file.endsWith("/material/relay-key");
	const open = fs.promises.open;
	t.mock.method(fs.promises, "open", async (file, ...args) => {
		const handle = await open(file, ...args);
		if (trial(file)) {
			counts.prepare++;
			const read = handle.read.bind(handle);
			handle.read = (...args) => {
				counts.read++;
				return read(...args);
			};
		}
		return handle;
	});
	let relay;
	const openSync = fs.openSync;
	t.mock.method(fs, "openSync", (file, ...args) => {
		const fd = openSync(file, ...args);
		if (trial(file)) {
			counts.current++;
			relay = fd;
		}
		return fd;
	});
	const readSync = fs.readSync;
	t.mock.method(fs, "readSync", (fd, ...args) => {
		if (fd === relay) counts.syncRead++;
		return readSync(fd, ...args);
	});
	const closeSync = fs.closeSync;
	t.mock.method(fs, "closeSync", (fd) => {
		if (fd === relay) relay = undefined;
		return closeSync(fd);
	});
	syncBuiltinESMExports();
}

test("ordinary V4 writer checks the full trial scope on each read", async (t) => {
	const root = fs.mkdtempSync(join(tmpdir(), "trial-scope-"));
	const now = Date.now;
	const hooks = isolate(root);
	t.after(() => {
		hooks.deregister();
		Date.now = now;
		fs.rmSync(root, { recursive: true, force: true });
	});
	const supply = (issues) =>
		fs.writeFileSync(join(root, "scene"), JSON.stringify({ issues }));
	const [pi, codex, claude, opencode] = trialScope();
	const { clusterUid, namespaceUid, installationId, keySha256 } = codex;
	const jobs = new Map(
		ids.map((templateId) => [
			templateId,
			{
				templateId,
				modelId: "test-model",
				modelOptionId: "test:model",
				reasoningLevel: "high",
				runtimeConfigVersion: "v1",
				validationContext: { clusterUid, namespaceUid, installationId },
			},
		]),
	);
	const batch = () =>
		initialTrialBatch(root, jobs, {
			action: "model",
			configurationVersion: codex.configurationVersion,
			materialVersion: codex.materialVersion,
		});
	const denied = { message: "PREVIEW_MODEL_AUTHORIZATION_UNAVAILABLE" };
	codex.expiresAt = Date.now() + 1;
	supply([pi, codex, claude, opencode]);
	const check = await batch();
	const launch = (id) => check(jobs.get(id), { keySha256 });
	const extra = { ...pi, templateId: "unknown" };
	for (const [name, others] of [
		["missing", [pi]],
		["changed", [pi, { ...opencode, keyVersion: "fixture-43" }]],
		["repeated", [pi, opencode, { ...opencode }]],
		["replaced", [pi, { ...pi }]],
		["unknown", [pi, opencode, extra]],
	]) {
		await t.test(name, () => {
			supply([codex, claude, ...others]);
			assert.throws(() => launch("codex"), denied);
		});
	}
	await t.test("extra issuance before preparation", async () => {
		supply([pi, codex, claude, opencode, extra]);
		await assert.rejects(batch(), denied);
	});
	await t.test(
		"same issuances reordered, only the current expiry applies",
		() => {
			supply([claude, opencode, codex, pi]);
			launch("codex");
			Date.now = () => codex.expiresAt;
			assert.throws(() => launch("codex"), denied);
			launch("claude");
			supply([claude, opencode, { ...codex, payer: "other" }, pi]);
			assert.throws(() => launch("claude"), denied);
		},
	);
});

async function run(
	t,
	sdk,
	fault,
	id = "codex",
	{ supply, delayed, poll, apply } = {},
) {
	const completedReply = delayed && id;
	const root = fs.mkdtempSync(join(fs.realpathSync(tmpdir()), "ordinary-"));
	const log = join(root, "command.log");
	const fd = fs.openSync(log, "ax", 0o600);
	const now = Date.now;
	const mask = process.umask(0o077);
	const fetch = globalThis.fetch;
	globalThis.fetch = () => assert.fail("unexpected request");
	const hooks = isolate(root);
	t.after(() => {
		hooks.deregister();
		t.mock.restoreAll();
		syncBuiltinESMExports();
		globalThis.fetch = fetch;
		Date.now = now;
		process.umask(mask);
		fs.closeSync(fd);
		fs.rmSync(root, { recursive: true, force: true });
	});
	const app = await fixedP3App(root);
	if (!app) return t.skip("fixed p3 App source absent from shallow checkout");
	const { measurePreviewTemplatePreflight } = await import(
		"../deploy/ack/preview-template-preflight.ts"
	);
	const scene = {
		ordinary: { sdk, completedReply, poll: poll && { id, mode: poll } },
		id,
		fault,
		budget: { balance: fault === "unavailable" ? 60 : 48 },
	};
	fs.writeFileSync(join(root, "scene"), JSON.stringify(scene), { mode: 0o600 });
	const state = await reviewedInstall(t, root, app, scene, supply);
	const beforePrepare = [
		"projection",
		"missing-in-batch",
		"duplicate-in-batch",
		"wrong-in-batch",
		"expired-scope",
		"wrong-selection",
		"outside-native",
	].includes(fault);
	const beforeLaunch = [
		"extra-after-batch",
		"rotated-after-batch",
		"other-key",
		"raw-drift",
		"changed-supply",
	].includes(fault);
	const counts = { get: 0, prepare: 0, read: 0, current: 0, syncRead: 0 };
	scene.trial = supply ? "projection" : fault;
	if (!supply) scene.issues = trialScope();
	if (poll) {
		const current = scene.issues.find((row) => row.templateId === id);
		current.expiresAt =
			state.now +
			(poll === "trial-ended"
				? 17_000
				: poll === "short-trial"
					? 46_999
					: 47_000);
	}
	if (fault === "missing-in-batch") scene.issues.shift();
	if (fault === "duplicate-in-batch") scene.issues.push({ ...scene.issues[0] });
	if (fault === "wrong-in-batch") scene.issues[0].reasoningLevel = "other";
	const update = () =>
		fs.writeFileSync(join(root, "scene"), JSON.stringify(scene));
	update();
	const stage = join(root, "preview-template-preflight-p3");
	const trace = () => lines(join(root, "trace")).map((row) => JSON.parse(row));
	const logs = () => lines(log);
	let measure;
	let activated = 0;
	let error;
	const original =
		supply &&
		(await project(state.materials, counts, false, supply, state.window));
	if (
		["wrong-installation", "ambiguous-template", "static-admission"].includes(
			fault,
		)
	) {
		assert.equal(original, undefined);
		assert.equal(counts.get, 0);
		assert.equal(state.requests.length, 0);
		assert.deepEqual(trace(), []);
		return;
	}
	if (supply) assert.equal(counts.get, 2);
	if (apply) {
		const { slot, env } = state.materials;
		const directory = join(slot.laneRoot, ".secrets/p3");
		const release = read(env.AGENT_INFRA_RELEASE_FILE);
		let installs = 0;
		watchTrial(t, counts);
		const compare = async () => {
			await verifyInitialTrialTransport(
				state.window,
				directory,
				release,
				p3AppSource,
				() => {
					installs++;
					if (fault === "install-expired") Date.now = () => state.now + 30_000;
				},
			);
		};
		if (fault === "native") {
			const denied = { message: "PREVIEW_MODEL_AUTHORIZATION_UNAVAILABLE" };
			const early = (root) =>
				initialTrialBeforeBootstrap(state.window, env.GITHUB_SHA, root);
			await assert.rejects(early(directory), denied);
			await compare();
			await assert.rejects(early(join(directory, "other")), denied);
			const check = await early(directory);
			check();
			const clock = Date.now;
			try {
				Date.now = () => state.now + 30_000;
				assert.throws(check, denied);
			} finally {
				Date.now = clock;
			}
		} else
			await assert.rejects(compare(), {
				message: [
					"api-sdk",
					"worker-sdk",
					"declared-sdk",
					"configuration-change",
				].includes(fault)
					? "PREVIEW_PREFLIGHT_TEMPLATE_BINDING_INVALID"
					: "PREVIEW_MODEL_AUTHORIZATION_UNAVAILABLE",
			});
		assert.equal(
			installs,
			Number(
				[
					"native",
					"api-sdk",
					"configuration-change",
					"install-expired",
				].includes(fault),
			),
		);
		assert.deepEqual(counts, {
			get: 2,
			prepare: 0,
			read: 0,
			current: 0,
			syncRead: 0,
		});
		assert.deepEqual(state.requests, []);
		assert.deepEqual(trace(), []);
		return;
	}
	try {
		await state.apply(async (input) => {
			const check =
				original ?? (await project(input, counts, fault === "other-key"));
			if (supply) {
				assert.equal(input.assertMaterialsCurrent, original);
				assert.equal(counts.get, 5);
			}
			watchTrial(t, counts);
			if (fault === "four-bindings") {
				// Exercise every writer check independently of live admission.
				const {
					slot: { laneRoot },
					initialRelay,
					initialDeadline,
					env,
				} = input;
				const directory = join(laneRoot, ".secrets/p3");
				const { templates } = read(
					join(laneRoot, "environments/p3/template-preflight.json"),
				);
				const { reviewed } = initialPreflightWindow(
					{ namespace: "agent-infra-preview-p3", sourceCommit: p3Application },
					String(initialDeadline),
					initialRelay,
					env,
					{ point: "batch" },
				);
				const jobs = new Map(
					ids.map((templateId) => [
						templateId,
						{
							...templates[templateId],
							templateId,
							validationContext: state.context,
						},
					]),
				);
				const each = await initialTrialBatch(directory, jobs, reviewed);
				for (const job of jobs.values())
					each(job, check(join(directory, "material/relay-key")));
				throw state.stop;
			}
			measure = () =>
				measurePreviewTemplatePreflight({
					...input,
					log: fd,
					assertMaterialsCurrent(file) {
						activated++;
						assert(file.endsWith("/.secrets/p3/material/relay-key"));
						if (fault === "changed-supply")
							fs.appendFileSync(
								join(
									input.slot.laneRoot,
									".secrets/p3/material/.initial-trial",
								),
								"\n",
							);
						if (fault === "raw-drift") fs.appendFileSync(file, "\n");
						if (fault === "extra-after-batch" && activated === 1) {
							scene.issues.push({ ...scene.issues[0], templateId: "extra" });
							update();
						}
						if (fault === "rotated-after-batch" && activated === 2) {
							scene.issues[2].keyVersion = "fixture-43";
							update();
						}
						return check(file);
					},
					env: {
						...input.env,
						GITHUB_WORKSPACE: p3AppSource,
						AGENT_INFRA_SOURCE_WORKTREE: app,
						AGENT_INFRA_PREVIEW_LOG_FILE: log,
						AGENT_INFRA_PREFLIGHT_PORT: "35009",
						NODE_OPTIONS: "--import=" + preload.href,
						TMPDIR: root,
						PATH: join(root, "bin") + ":" + process.env.PATH,
					},
				});
			return measure();
		}, original);
	} catch (cause) {
		error = cause;
	}
	const rows = trace();
	if (fault === "four-bindings") {
		assert.equal(error, state.stop);
		assert.deepEqual(counts, {
			get: 9,
			prepare: 0,
			read: 0,
			current: 4,
			syncRead: 4,
		});
		assert.deepEqual(rows, []);
		return;
	}
	if (completedReply) {
		assert.deepEqual(
			steps(rows, "completed-answer").map((row) => row.id),
			[completedReply],
		);
		assert.equal(steps(rows, "renew").length, 0);
	}
	if (poll) {
		const own = rows.filter((row) => row.id === id);
		assert.equal(steps(own, "running-answer").length, 1);
		const pages = steps(own, "read");
		const renewals = steps(own, "renew").map((row) => row.reads);
		if (poll === "short-page" || poll === "empty-snapshot") {
			assert.deepEqual(renewals, []);
			assert.equal(pages[0]?.count, poll === "short-page" ? 8 : 0);
			assert.equal(pages.length, 2);
			assert(pages[1].count > 0);
		} else {
			assert.equal(
				steps(own, "renew-boundary").length,
				Number(fault === "renew-expired"),
			);
			const limited = ["trial-ended", "short-trial"].includes(poll);
			assert.deepEqual(
				renewals,
				limited || fault === "renew-expired" ? [] : [2],
			);
			if (limited) assert(pages.length >= 3);
			assert.deepEqual(
				pages.slice(0, 2).map((row) => row.count),
				poll === "progress" ? [1, 1] : poll === "alternating" ? [0, 1] : [0, 0],
			);
		}
	}
	if (!fault && error !== state.stop)
		t.diagnostic(
			JSON.stringify({
				failures: logs().flatMap(
					(line) => line.match(/stage=[a-z-]+ code=[A-Z_]+/g) ?? [],
				),
				observed: rows.map(({ step }) => step),
			}),
		);
	if (!fault) assert.equal(error, state.stop);
	else if (fault === "raw-drift")
		assert.equal(error?.message, "PREVIEW_DEPLOY_MATERIAL_UNAVAILABLE");
	else if (beforePrepare || beforeLaunch)
		assert.equal(error?.message, "PREVIEW_MODEL_AUTHORIZATION_UNAVAILABLE");
	else assert.equal(error?.message, "PREVIEW_PREFLIGHT_MEASUREMENT_FAILED");
	const archive = join(stage, "preflight-results");
	const launched = beforePrepare
		? []
		: fault
			? ids.slice(0, ids.indexOf(id) + Number(!beforeLaunch))
			: ids;
	assert.equal(activated, launched.length + Number(beforeLaunch));
	assert.deepEqual(counts, {
		get: (supply ? 5 : 2) + activated,
		prepare: beforePrepare ? 0 : 4,
		read: beforePrepare ? 0 : 4,
		current: activated,
		syncRead: activated,
	});
	assert.equal(steps(rows, "async-read").length, 0);
	assert.equal(steps(rows, "async-open").length, 0);
	assert.equal(steps(rows, "create").length, launched.length * 5);
	for (const file of ["grant.pem", "service-token"])
		assert.equal(fs.existsSync(join(stage, file)), false);
	if (beforePrepare || beforeLaunch)
		assert.equal(fs.existsSync(join(stage, id + "-r1.json")), false);
	t.diagnostic(
		JSON.stringify({
			fault,
			...counts,
			launched,
			runner: steps(rows, "sync-open").length,
		}),
	);
	for (const step of [
		"outer",
		"inner",
		"forward",
		"intent",
		supply ? "issuer-open" : "material",
	])
		assert.deepEqual(
			steps(rows, step).map((row) => row.id),
			launched,
		);
	assert.equal(
		new Set(steps(rows, "intent").map((row) => row.executionId)).size,
		launched.length,
	);
	assert.equal(steps(rows, "retired").length, launched.length * 5);
	assert.equal(fs.existsSync(archive), !fault);
	const snapshot = !fault && unpack(fs.readFileSync(archive, "utf8"))[0];
	assert.equal(state.requests.length, fault ? 21 : 42);
	assert.equal(
		lines(join(root, "scope-reads")).length,
		fault ? 9 + 9 * launched.length + (beforeLaunch ? 3 : 0) : 48,
	);
	const text = logs().join("\n");
	assert.doesNotMatch(
		text,
		/privateKeyField|model-credential|synthetic-relay|hostSessionRef"|operationRef"|attemptRef"|initialTrialSha256|keySha256|"payer"|\.initial-trial/,
	);
	const records = (label) =>
		logs()
			.filter((line) => line.startsWith(label + " "))
			.map((line) => JSON.parse(line.slice(label.length + 1)));
	const submissions = records("initial-model-egress");
	assert.equal(submissions.length, launched.length);
	const observed = [
		"test-model",
		"test-model",
		"anthropic_test-model",
		"configured_test-model",
	];
	for (const [i, name] of launched.entries()) {
		const own = rows.filter((row) => row.id === name);
		const on = (step) => steps(own, step);
		const { executionId, intentSha256 } = on("intent")[0];
		const { outputDirectory } = read(join(stage, name + "-r1.json"));
		const file = (name) => fs.readFileSync(join(outputDirectory, name));
		assert.equal(hash(file("submit-intent.json")), intentSha256);
		const { frozen } = JSON.parse(file("submit-intent.json"));
		assert.equal(frozen.executionId, executionId);
		assert.equal(frozen.executionSource, "eval");
		assert.equal(frozen.channelId, "isolated-template-validation");
		const transport =
			(i === 0 && !supply) || (sdk && i >= 2) ? "paseo-sdk-pod" : undefined;
		assert.equal(on("inner")[0].transport, transport);
		assert.equal(on("outer")[0].transport, transport);
		assert.notEqual(on("inner")[0].pid, on("outer")[0].pid);
		assert.notEqual(on("outer")[0].pid, process.pid);
		if (!transport && scene.issues && (!fault || fault === "revoked")) {
			assert.deepEqual(
				own
					.filter(({ step }) =>
						["intent", "connected", "current", "key", "host"].includes(step),
					)
					.map(({ step }) => step),
				fault === "revoked" && name === id
					? ["intent", "connected", "current"]
					: ["intent", "connected", "current", "key", "host"],
			);
			assert.equal(on("connected")[0].pid, on("inner")[0].pid);
		}
		for (const row of own)
			if (row.executionId) assert.equal(row.executionId, executionId);
		for (const step of ["delete", "retired"])
			assert.deepEqual(
				on(step).map((row) => row.kind),
				kinds,
			);
		assert.equal(submissions[i].scope.intentSha256, intentSha256);
		const accounts = steps(rows, "account").filter(
			(row) => row.executionId === executionId,
		);
		const reports = records("initial-account").filter(
			(row) => row.intentSha256 === intentSha256,
		);
		const failure = Boolean(fault) && name === id;
		const delivered =
			!failure ||
			fault === "expired-read" ||
			Boolean(poll) ||
			fault === "lost-terminal" ||
			fault === "wrong-model" ||
			fault === "unsettled-pi" ||
			fault === "deny-second" ||
			fault === "upstream-failed";
		if (supply) {
			// Observe the real projection, not the fixture's admission callbacks.
			for (const step of ["connected", "current", "key", "material"])
				assert.equal(on(step).length, 0);
			const sequence = ["intent", "issuer-open", "sync-open", "host"];
			const actual = own.filter(({ step }) => sequence.includes(step));
			assert.deepEqual(
				actual.map(({ step }) => step),
				sequence.slice(0, delivered ? 4 : fault === "expiry-at-key" ? 3 : 2),
			);
			for (const row of actual) assert.equal(row.pid, on("inner")[0].pid);
		} else {
			assert.equal(
				on("key").length,
				Number(delivered || fault === "wrong-key"),
			);
			assert.deepEqual(
				on("sync-open").map((row) => row.pid),
				on("key").map((row) => row.pid),
			);
		}
		for (const current of on("current")) assert.equal(current.template, name);
		assert.equal(
			on("late-refused").length,
			Number(failure && fault === "no-admission"),
		);
		assert.equal(
			on("duplicate-refused").length,
			Number(!supply && delivered && name === "codex"),
		);
		assert.equal(on("host").length, Number(delivered));
		const deniedRead = failure && fault === "expired-read";
		assert.deepEqual(
			on("host-error").map((row) => row.status),
			deniedRead || (failure && fault === "renew-denied") ? [403] : [],
		);
		assert.equal(submissions[i].submitted, failure ? "unknown" : "accepted");
		const runtime = logs()
			.filter((line) =>
				line.startsWith(
					"initial-preflight executionSha256=" +
						hash(executionId) +
						" runtime ",
				),
			)
			.map((line) => JSON.parse(line.split(" runtime ")[1]));
		assert.equal(
			runtime.filter((row) => row.accepted).length,
			Number(delivered),
		);
		if (delivered) {
			assert.equal(runtime[0].hostSessionRefSha256, on("host")[0].session);
			const reads = on("read");
			if (deniedRead) assert.equal(reads.length, 0);
			else assert(reads.length >= 1);
			for (const [j, page] of reads.entries())
				assert.equal(page.afterCursor, j ? reads[j - 1].cursor : null);
		}
		const counts = [
			"current",
			"sync-open",
			"authorize",
			"upstream",
			"host",
			"read",
			"phase",
			"model",
			"journal",
			"retired",
		].map((step) => on(step).length);
		t.diagnostic(
			JSON.stringify([
				fault || "ok",
				name,
				counts,
				accounts.length,
				on("model").map((m) => m.usage),
			]),
		);
		if (failure) {
			assert.equal(accounts.length, 0);
			assert.equal(reports.length, 0);
			for (const step of ["inner-result", "outer-result", "journal"])
				assert.equal(on(step).length, 0);
			if (!delivered) {
				for (const step of [
					"authorize",
					"upstream",
					"read",
					"phase",
					"model",
					"terminal",
				])
					assert.equal(on(step).length, 0);
				assert.match(
					text,
					/TEMPLATE_PREFLIGHT_FAILED stage=runtime-submit code=PREVIEW_MODEL_AUTHORIZATION_UNAVAILABLE/,
				);
				assert.equal(
					on("current").length,
					Number(
						!supply &&
							![
								"unavailable",
								"no-receiver",
								"different-model",
								"expired",
								"duplicate-at-intent",
							].includes(fault),
					),
				);
			} else if (poll) {
				assert.equal(on("read").length, 2);
				assert.equal(on("terminal").length, 0);
				assert.equal(on("model").length, 0);
			} else if (deniedRead) {
				assert.equal(on("terminal").length, 0);
				assert.equal(on("model").length, 0);
				assert.match(
					text,
					/stage=terminal-evidence code=TEMPLATE_PREFLIGHT_EVENTS_READ_FAILED/,
				);
			} else if (fault === "lost-terminal") {
				assert.equal(on("terminal")[0].status, "completed");
				assert.equal(on("model").length, 1);
			} else if (fault === "deny-second") {
				assert.equal(on("authorize").length, 2);
				assert.deepEqual(
					on("upstream").map((row) => row.status),
					[200, 403],
				);
				assert.deepEqual(
					on("model").map((m) => m.usage),
					[{ inputTokens: 10, outputTokens: 2 }],
				);
				assert.deepEqual(
					on("phase").map((row) => row.phase),
					["intent", "started", "completed", "intent", "started", "failed"],
				);
				for (const field of ["operation", "attempt"]) {
					const observed = on("phase").map((row) => row[field]);
					const [first, , , second] = observed;
					assert.notEqual(first, second);
					assert.deepEqual(observed, [
						first,
						first,
						first,
						second,
						second,
						second,
					]);
				}
				assert.match(text, /code=TEMPLATE_PREFLIGHT_MODEL_FACT_FAILED/);
			} else if (fault === "upstream-failed") {
				assert.equal(on("upstream").length, 1);
				assert.equal(on("model").length, 0);
				assert.deepEqual(
					on("phase").map((row) => row.phase),
					["intent", "started", "failed"],
				);
				assert.match(
					text,
					/TEMPLATE_PREFLIGHT_FAILED stage=terminal-evidence code=TEMPLATE_PREFLIGHT_MODEL_FACT_FAILED/,
				);
			} else if (fault === "wrong-model") {
				assert.equal(on("phase")[0].model.modelId, observed[i] + "_other");
				assert.match(
					text,
					/TEMPLATE_PREFLIGHT_FAILED stage=terminal-evidence code=TEMPLATE_PREFLIGHT_BINDING_INVALID/,
				);
			} else {
				assert.equal(on("model").length, 1);
				assert.deepEqual(
					on("terminal").map((r) => r.status),
					["unknown"],
				);
				assert.match(
					text,
					/TEMPLATE_PREFLIGHT_FAILED stage=terminal-evidence code=TEMPLATE_PREFLIGHT_RUNTIME_UNKNOWN/,
				);
			}
			continue;
		}
		const count = i === 0 ? 2 : 1;
		assert.equal(on("current").length, Number(!supply));
		for (const step of ["inner-result", "outer-result", "terminal"])
			assert.equal(on(step).length, 1);
		for (const step of ["authorize", "upstream", "model"])
			assert.equal(on(step).length, count);
		assert.equal(on("terminal")[0].status, "completed");
		assert.deepEqual(
			on("journal").map((row) => row.count),
			transport ? [3 * count] : [],
		);
		const turn = on("inner-result")[0].value;
		const returned = on("outer-result")[0].value;
		assert.deepEqual(returned.turn, turn);
		assert.equal(turn.intentSha256, intentSha256);
		assert.equal(turn.hostSessionRefSha256, on("host")[0].session);
		assert.equal(hash(file("in-flight.json")), turn.checkpointSha256);
		assert.equal(
			hash(file("owned-resource-identities.json")),
			returned.cleanup.sha256,
		);
		assert.deepEqual(
			returned.cleanup.states,
			Object.fromEntries(kinds.map((k) => [k, "deleted"])),
		);
		const expected = on("model").map(({ operationSha256, attemptSha256 }) => ({
			operationSha256,
			attemptSha256,
			usage:
				i === 2 && !sdk ? "unreported" : { inputTokens: 10, outputTokens: 2 },
		}));
		assert.deepEqual(turn.operations, expected);
		assert.deepEqual(
			on("phase").map((row) => [row.operation, row.attempt, row.phase]),
			expected.flatMap((op) =>
				["intent", "started", "completed"].map((phase) => [
					op.operationSha256,
					op.attemptSha256,
					phase,
				]),
			),
		);
		for (const { model } of on("phase")) {
			assert.equal(model.modelId, observed[i]);
			assert.equal(model.modelOptionId, "test:model");
			assert.equal(model.configVersion, "v1");
			assert.equal(model.reasoningLevel, "high");
		}
		assert.deepEqual(
			accounts.map((row) => [row.operation, row.attempt]),
			expected.map((op) => [op.operationSha256, op.attemptSha256]),
		);
		assert.deepEqual(
			reports,
			expected.map((op) => ({
				intentSha256,
				...op,
				result: "completed",
				fee: "pending",
			})),
		);
		const bytes = file("template-model-preflight.receipt.json");
		assert.equal(hash(bytes), turn.rawSha256);
		const raw = JSON.parse(bytes);
		assert.equal(raw.modelId, "test-model");
		assert.equal(raw.modelFactSource, "protected-driver-journal");
		assert.equal(raw.modelFactsInV4EventStream, true);
		assert.deepEqual(raw.nativeTelemetryModelIds, [observed[i]]);
		assert.equal(raw.initialResultHashes.length, count);
		if (snapshot) {
			for (const [type, digest] of [
				["candidate", turn.candidateSha256],
				["preflight", returned.preflightSha256],
			]) {
				const item = Buffer.from(
					snapshot.files[
						"evidence/template-validation/" + name + "/" + type + ".json"
					],
					"base64",
				);
				assert.equal(hash(item), digest);
				assert.equal(JSON.parse(item).executionId, executionId);
				assert.equal(JSON.parse(item).modelId, "test-model");
			}
		}
	}
	if (fault) {
		// A new batch needs its own 42 reads before even opening the
		// original stage. With enough left, the exclusive directory
		// creation is the next stop. Neither path reissues a Turn.
		const directoryCheck = fault === "unavailable";
		const reads = lines(join(root, "scope-reads")).length;
		await assert.rejects(
			measure(),
			directoryCheck
				? { code: "EEXIST" }
				: { message: "PREVIEW_P3_SCOPE_UNVERIFIED" },
		);
		assert.equal(
			lines(join(root, "scope-reads")).length,
			reads + (directoryCheck ? 3 : 1),
		);
		assert.deepEqual(trace(), rows);
		assert.equal(logs().join("\n"), text);
		assert.equal(activated, launched.length + Number(beforeLaunch));
	}
}
test("ordinary V4 protected supply: issuer-only, four Native Turns", (t) =>
	run(t, false, undefined, "codex", { supply: trialSource() }));
test("ordinary V4 protected supply: lost terminal stops the batch", (t) =>
	run(t, false, "lost-terminal", "claude", { supply: trialSource() }));
for (const fault of [
	"four-bindings",
	"deny-second",
	"expiry-at-issuer",
	"expiry-at-key",
	"expired-scope",
	"wrong-selection",
	"outside-native",
	"changed-supply",
	"wrong-installation",
	"ambiguous-template",
	"static-admission",
])
	test("ordinary V4 protected supply: " + fault, (t) =>
		run(t, fault === "outside-native", fault, "codex", {
			supply: trialSource(fault),
		}),
	);

for (const [fault, id] of [
	["projection", "codex"],
	["missing-in-batch", "pi"],
	["duplicate-in-batch", "pi"],
	["wrong-in-batch", "pi"],
	["extra-after-batch", "codex"],
	["raw-drift", "codex"],
	["other-key", "codex"],
	["rotated-after-batch", "claude"],
	["duplicate-at-intent", "pi"],
	["lost-terminal", "opencode"],
])
	test("ordinary V4 trial scope: " + fault, (t) => run(t, false, fault, id));

for (const fault of [
	"native",
	"expired-scope",
	"wrong-selection",
	"preflight-sdk",
	"api-sdk",
	"worker-sdk",
	"declared-sdk",
	"configuration-change",
	"install-expired",
])
	test("ordinary V4 sealed Apply declarations: " + fault, (t) =>
		run(t, false, fault, "codex", { supply: trialSource(fault), apply: true }),
	);

test("ordinary V4 original signed Turn via three Native drivers", (t) =>
	run(t, false));
test("ordinary V4 confirms a completed Native reply after renewal becomes due", (t) =>
	run(t, false, undefined, "claude", { delayed: true }));
test("ordinary V4 a completed reply cannot replace a lost signed terminal page", (t) =>
	run(t, false, "lost-terminal", "claude", { delayed: true }));
test("ordinary V4 a completed reply cannot renew expired read authority", (t) =>
	run(t, false, "expired-read", "claude", { delayed: true }));
for (const poll of [
	"short-page",
	"empty-snapshot",
	"progress",
	"empty",
	"alternating",
	"trial-ended",
	"short-trial",
]) {
	test("ordinary V4 running reply: " + poll, (t) =>
		run(t, false, undefined, "claude", { poll }),
	);
}
for (const fault of ["lost-renewal", "renew-denied", "renew-expired"]) {
	test("ordinary V4 running reply: " + fault, (t) =>
		run(t, false, fault, "claude", { poll: "empty" }),
	);
}
test("ordinary V4 original signed Turn via three SDK drivers", (t) =>
	run(t, true));
for (const fault of [
	"unavailable",
	"no-receiver",
	"no-admission",
	"wrong-principal",
	"wrong-subject",
	"different-model",
	"expired",
	"payer",
	"wrong-key",
	"wrong-version",
]) {
	test("ordinary V4 blocks before delivery: " + fault, (t) =>
		run(t, false, fault),
	);
}
test("ordinary V4 revoked before Claude", (t) =>
	run(t, false, "revoked", "claude"));
test("ordinary V4 wrong SDK name", (t) =>
	run(t, true, "wrong-model", "opencode"));
test("ordinary V4 Pi missing settled", (t) =>
	run(t, false, "unsettled-pi", "pi"));
test("ordinary V4 upstream failure after original Host acceptance", (t) =>
	run(t, false, "upstream-failed"));

test("ordinary V4 independent trial receiver", async (t) => {
	const { fork } = await import("node:child_process");
	const { once } = await import("node:events");
	const file = new URL("./support/p3-trial-admission.mjs", import.meta.url);
	const check = (id, mode) =>
		t.test(id + " " + mode, async () => {
			const child = fork(file, [id, mode], {
				env: { TMPDIR: tmpdir() },
				execArgv: [],
				timeout: 15000,
			});
			assert.deepEqual(await once(child, "close"), [0, null]);
		});
	for (const id of ids) await check(id, "accepted");
	for (const mode of [
		"absent",
		"another execution",
		"another signer",
		"SDK",
		"duplicate source",
		"not connected",
		"another journal",
		"late connection",
		"duplicate connection",
		"revoked",
		"expiry",
		"expired grant",
		"missing evidence",
		"expired window",
		"grant expired during admission",
		"async receiver",
		"deferred delivery",
		"rejection before delivery",
		"rejection after delivery",
		"rejection after lost response",
		"late registration",
		"late",
		"disconnected",
		"disconnect before send",
		"lost decision",
		"installationId",
		"configurationVersion",
		"materialVersion",
		"modelId",
		"templateId",
		"namespaceUid",
		"payer",
		"keyVersion",
		"principalId",
		"agentId",
		"executionId",
		"intentSha256",
		"lost response",
	])
		await check("codex", mode);
});
