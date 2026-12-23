import assert from "node:assert/strict";
import {
	lstatSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import test from "node:test";
import {
	beginRead,
	consume,
	publish,
	run,
	witness,
} from "./support/pilot-delivery.mjs";

const { pilotOperation } = await import("../deploy/ack/pilot-access.ts");

import {
	encodePilotPackage,
	pilotDigest,
	pilotKey,
	pilotMaxBytes,
	pilotScopeDigest,
	readPilotInput,
	reviewedMaterials,
} from "../deploy/ack/pilot-version.ts";

const { installPilotInput } = await import(
	"../deploy/ack/runners/pilot-input-installation.ts"
);

import { buildPilotInput } from "../deploy/ack/runners/pilot-version-source.ts";

const { fixture, privateScope } = await import(
	"./support/pilot-input-fixture.mjs"
);
const { issuedGrant, readAuthority, service } = await import(
	"./support/pilot-service.mjs"
);

const keyOf = (f) => pilotKey(f.binding.version);
const object = (f) => f.state.objects[keyOf(f)];
const bytes = (f) => Buffer.from(object(f).data.package, "base64");
const receipt = (f, suffix) => join(f.store, f.binding.version + suffix);
const invalid = /RUNNER_INSTALL_PILOT_INPUT_INVALID/;
const unknown = /RUNNER_INSTALL_PILOT_RESULT_UNKNOWN/;
const refused = /PILOT_HELM_INPUTS_INVALID/;
const direct = (f) =>
	buildPilotInput(
		f.root,
		f.plan.binding,
		f.plan.helmMain,
		f.plan.files,
		f.plan.aliasTargets,
		f.plan.references,
		{ sha256: f.plan.sha256, scopeSha256: privateScope(f.plan) },
	);

test("create the approved fixed version once, retain its predecessor, verify all 112 regular files and exclude seven source-only entries", async (t) => {
	const f = fixture(t);
	assert.notEqual(f.plan.helmMain, f.binding.helmCommit);
	const previous = pilotKey(`pv1-${"9".repeat(32)}`);
	f.state.objects[previous] = {
		data: { package: Buffer.alloc(800000, 7).toString("base64") },
		immutable: true,
	};
	const before = structuredClone(f.state.objects[previous]);
	await publish(f);
	assert.equal(await run(f, "status"), "PILOT_INPUT_CONFIRMED\n");
	assert.deepEqual(f.state.objects[previous], before);
	assert.deepEqual(f.state.trace, [
		"attempt",
		"created",
		"verify",
		"verify",
		"verify",
	]);
	assert.ok(bytes(f).equals(f.bytes));
	const { chart, inputs, relayFile } = consume(f);
	assert.equal(inputs.context.sourceCommit, f.sourceSha);
	assert.equal(inputs.codex.modelId, "model");
	assert.equal(lstatSync(relayFile).mode & 0o777, 0o600);
	assert.equal(
		readdirSync(chart, { recursive: true, withFileTypes: true }).filter((x) =>
			x.isFile(),
		).length,
		112,
	);
	let total = 0;
	for (const [path, expected] of f.expanded) {
		const file = join(chart, path);
		assert.ok(lstatSync(file).isFile());
		assert.equal(lstatSync(file).mode & 0o777, 0o600);
		const actual = readFileSync(file);
		total += actual.length;
		assert.ok(actual.equals(expected));
	}
	// Everything available to Helm under its chart root was individually
	// approved. No Secret envelope, read credential, operation or raw grant.
	const forbidden = [
		object(f).data.package,
		f.plan.operation,
		f.plan.scopeSha256,
		"/etc/agent-infra/pilot-reader",
	];
	for (const path of f.expanded.keys()) {
		const data = readFileSync(join(chart, path));
		for (const value of forbidden) assert.equal(data.includes(value), false);
	}
	assert.equal(total, 708755);
	assert.equal(f.plan.aliasTargets.length, 7);
	for (const path of f.plan.aliasTargets)
		assert.equal(
			lstatSync(join(chart, path), { throwIfNoEntry: false }),
			undefined,
		);
	const decoded = bytes(f).length;
	t.diagnostic(
		JSON.stringify({
			synthetic: true,
			expanded: total,
			decoded,
			framing: decoded - total,
			base64: object(f).data.package.length,
			headroom: pilotMaxBytes - decoded,
		}),
	);
	await assert.rejects(run(f, "submit"), invalid);
	assert.equal(f.state.trace.filter((row) => row === "attempt").length, 1);
});

test("low compressibility is immaterial, exact per-version capacity fits, one byte over is never attempted", async (t) => {
	const f = fixture(t, true);
	assert.equal(f.bytes.length, fixture(t).bytes.length);
	const extra = pilotMaxBytes - f.bytes.length;
	const file = "files/asset";
	f.expanded.set(
		file,
		Buffer.concat([f.expanded.get(file), Buffer.alloc(extra, 3)]),
	);
	writeFileSync(f.file(file), f.expanded.get(file));
	f.git(
		"restore",
		`--source=${f.binding.helmCommit}`,
		"--worktree",
		"--",
		"agent-infra/Chart.yaml",
		"agent-infra/values-prod.yaml",
		`agent-infra/${f.plan.aliasTargets[0]}`,
	);
	f.binding.helmCommit = f.plan.helmMain = f.commit("exactly full");
	f.state.authority.binding = structuredClone(f.binding);
	f.state.authority.selection.sha256 = f.plan.sha256 = pilotDigest(
		f.reference(),
	);
	f.state.authority.scopeSha256 = f.plan.scopeSha256 = privateScope(f.plan);
	f.state.authority.approvedAppSha = f.publish(
		JSON.stringify(f.state.authority.selection),
	);
	f.git(
		"-C",
		f.app,
		"update-ref",
		"refs/remotes/origin/main",
		f.state.authority.approvedAppSha,
	);
	f.state.authority.planSha256 = pilotDigest(JSON.stringify(f.plan));
	const { pilotAdmission } = await import(
		"../deploy/ack/runners/pilot-input-policy.ts"
	);
	f.state.authority.policies = pilotAdmission(
		f.binding.version,
		f.plan.installer,
		f.plan.operation,
		f.state.authority.planSha256,
	);
	await publish(f);
	assert.equal(bytes(f).length, pilotMaxBytes);
	assert.equal(object(f).data.package.length, 1398104);
	const before = structuredClone(object(f));
	writeFileSync(
		f.file(file),
		Buffer.concat([f.expanded.get(file), Buffer.of(1)]),
	);
	f.binding.helmCommit = f.plan.helmMain = f.commit("one byte over");
	assert.throws(() => direct(f));
	await assert.rejects(run(f, "prepare"), invalid);
	assert.deepEqual(object(f), before);
	assert.equal(f.state.trace.filter((row) => row === "attempt").length, 1);
});

test("one CREATE on response loss never replays and only independent audit can supply the lost original UID", async (t) => {
	const f = fixture(t);
	await run(f, "prepare");
	await run(f, "intent");
	witness(f, 2);
	await assert.rejects(run(f, "submit", "lost"), unknown);
	assert.equal(
		lstatSync(receipt(f, ".created"), { throwIfNoEntry: false }),
		undefined,
	);
	await assert.rejects(run(f, "submit"), invalid);
	const uid = f.state.audit[f.plan.operation];
	delete f.state.audit[f.plan.operation];
	await assert.rejects(run(f, "status"), unknown);
	f.state.audit[f.plan.operation] = uid;
	t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
	t.mock.timers.tick(86400000);
	await assert.rejects(run(f, "status"), unknown);
	f.state.authority.notBefore = Date.now();
	f.state.authority.expires = Date.now() + 10000;
	assert.equal(await run(f, "status"), "PILOT_INPUT_CONFIRMED\n");
	object(f).metadata.uid = "recreated";
	await assert.rejects(run(f, "status"), unknown);
	assert.equal(f.state.trace.filter((row) => row === "attempt").length, 1);
});

test("same version conflicts, simultaneous submits and pre-existing objects cannot be overwritten", async (t) => {
	const f = fixture(t);
	await run(f, "prepare");
	await run(f, "intent");
	witness(f, 2);
	const name = keyOf(f);
	f.state.objects[name] = { immutable: true, data: { package: "YQ==" } };
	await assert.rejects(run(f, "submit"), invalid);
	assert.equal(f.state.objects[name].data.package, "YQ==");
	delete f.state.objects[name];
	assert.ok(!f.state.trace.includes("attempt"));
	await assert.rejects(run(f, "submit", "race"), unknown);
	await assert.rejects(run(f, "status"), unknown);
	await assert.rejects(run(f, "submit"), invalid);
	assert.equal(f.state.trace.filter((v) => v === "attempt").length, 1);
	const g = fixture(t);
	await run(g, "prepare");
	await run(g, "intent");
	witness(g, 2);
	g.state.role = "pilot-create";
	const io = {
		readAuthority: (name) => readAuthority(g.state, name),
		kubectl: async (args, input) => service(g.state, "writer", args, input),
	};
	const submit = () =>
		installPilotInput({ ...g.selection, action: "pilot-submit" }, io);
	const results = await Promise.allSettled([submit(), submit()]);
	assert.equal(
		results.filter((result) => result.status === "fulfilled").length,
		1,
	);
	assert.equal(g.state.trace.filter((row) => row === "attempt").length, 1);
});

test("known UID and original create record, complete immutable content and independent approval are all necessary", async (t) => {
	const f = fixture(t);
	await publish(f);
	const original = structuredClone(f.state);
	for (const mutate of [
		(o) => {
			o.metadata.uid = "replacement";
			f.state.audit[f.plan.operation] = "replacement";
		},
		(o) => {
			o.metadata.name = "production-deployer";
		},
		(o) => {
			o.metadata.namespace = "another";
		},
		(o) => {
			o.metadata.annotations[pilotOperation] = "other";
		},
		(o) => {
			o.metadata.labels = { approved: "true" };
		},
		(o) => {
			o.metadata.deletionTimestamp = "now";
		},
		(o) => {
			o.immutable = false;
		},
		(o) => {
			o.type = "other";
		},
		(o) => {
			o.data.unknown = "YQ==";
		},
		(o) => {
			o.data.package = o.data.package.slice(0, -4);
		},
		(o) => {
			o.data.package = "!";
		},
		() => {
			f.plan.sha256 = "b".repeat(64);
		},
	]) {
		mutate(object(f));
		await assert.rejects(run(f, "status"), unknown);
		Object.assign(f.state, structuredClone(original));
		f.plan.sha256 = original.authority.selection.sha256;
	}
	writeFileSync(join(f.records, "pilot-history-000000000004.json"), "partial");
	await assert.rejects(run(f, "status"), unknown);
	await assert.rejects(run(f, "submit"), invalid);
	assert.equal(f.state.trace.filter((row) => row === "attempt").length, 1);
});

test("same identity without the authorized channel, shared privileges, indirect access, bad windows and unknown authorization refuse creation", async (t) => {
	const f = fixture(t);
	await run(f, "prepare");
	await run(f, "intent");
	witness(f, 2);
	const original = structuredClone(f.state.authority);
	const originalPlan = structuredClone(f.plan);
	for (const scenario of [
		"other-program",
		"same-job",
		"broad",
		"indirect",
		"impersonate",
		"installer-read",
		"uncertain",
		"missing-fence",
		"no-owner",
		"approval-revoked",
	]) {
		await assert.rejects(run(f, "submit", scenario), invalid, scenario);
	}
	for (const mutate of [
		(a) => {
			a.installer = "other";
		},
		(_a) => {
			f.plan.binding.helmCommit = f.plan.helmMain;
		},
		(_a) => {
			f.plan.binding.namespaceUid = "other";
		},
		(_a) => {
			f.plan.sha256 = "0".repeat(64);
		},
		(a) => {
			a.policies[0].spec.validations[0].expression = "true";
		},
		(a) => {
			a.expires = 0;
		},
		(a) => {
			a.notBefore = Date.now() + 500000;
		},
		(a) => {
			a.policies[0].spec.failurePolicy = "Ignore";
		},
		(a) => {
			a.policies[1].spec.validationActions = ["Audit"];
		},
		(a) => {
			a.policies.pop();
		},
	]) {
		mutate(f.state.authority);
		await assert.rejects(run(f, "submit"), invalid);
		f.state.authority = structuredClone(original);
		Object.assign(f.plan, structuredClone(originalPlan));
	}
	assert.deepEqual(f.state.trace, []);
	assert.equal(await run(f, "revoked"), "PILOT_UNBOUND_ACCESS_DENIED\n");
	await assert.rejects(run(f, "revoked", "broad"), invalid);
});

test("same version cannot be used by another program, job, attempt, app or publication, and no partial read reaches Helm", async (t) => {
	const f = fixture(t);
	await publish(f);
	for (const change of [
		{ job: "78" },
		{ workflowSha: "c".repeat(40) },
		{ attempt: "1" },
		{ run: "112" },
		{ tag: "v1.2.4" },
		{ sourceSha: "e".repeat(40) },
		{ releaseSha256: "f".repeat(64) },
	]) {
		assert.throws(() => consume(f, change), refused);
	}
	for (const scenario of [
		"other-program",
		"broad",
		"uncertain",
		"foreign-launch",
		"reader-can-deploy",
		"no-owner",
		"approval-revoked",
		"normal-runner",
		"old-attempt",
		"other-job",
		"wrong-runner",
		"list-truncated",
		"other-pod",
		"shared-reader",
		"shared-directory",
		"preflight-reader",
		"cancelled",
		"image-drift",
		"expired-session",
		"lost-session",
	])
		assert.throws(() => consume(f, {}, scenario), refused);
	assert.equal(f.state.trace.filter((s) => s === "consume").length, 0);
	for (const scenario of ["cut", "not-withdrawn", "replaced-after-get"]) {
		delete f.state.claimed;
		assert.throws(() => consume(f, {}, scenario), refused);
		assert.throws(() => consume(f), refused);
	}
	const original = structuredClone(object(f));
	for (const mutate of [
		(o) => {
			o.metadata.uid = "replaced";
		},
		(o) => {
			o.immutable = false;
		},
		(o) => {
			o.data.package = "!";
		},
		(o) => {
			o.data.package = o.data.package.slice(0, -8);
		},
		(o) => {
			o.data.package = Buffer.from("unapproved").toString("base64");
		},
	]) {
		delete f.state.claimed;
		mutate(object(f));
		assert.throws(() => consume(f), refused);
		f.state.objects[keyOf(f)] = structuredClone(original);
	}
	f.state.authority.expires = 0;
	assert.throws(() => consume(f), refused);
});

function restorePin(f) {
	f.git(
		"restore",
		`--source=${f.binding.helmCommit}`,
		"--staged",
		"--worktree",
		"--",
		"agent-infra",
	);
}
function selectCommit(f, id) {
	f.plan.binding = { ...f.binding, helmCommit: id };
	f.plan.helmMain = id;
}

test("both layers require the same independently reviewed 16+3 inventory and all 21 uses", async (t) => {
	const f = fixture(t);
	const { references, files, sha256 } = f.plan;
	const review = { sha256, scopeSha256: privateScope(f.plan) };
	assert.equal(
		pilotScopeDigest(f.binding, sha256, files, references),
		review.scopeSha256,
	);
	const extras = reviewedMaterials(f.binding, files, references, review);
	assert.equal(extras.size, 3);
	assert.equal(
		[...extras].reduce((n, path) => n + f.expanded.get(path).length, 0),
		333,
	);
	assert.equal(references.length, 21);
	assert.equal(new Set(references.map((x) => x[2])).size, 19);
	await publish(f);
	const delivery = consume(f);
	for (const name of extras)
		assert.ok(
			readFileSync(join(delivery.chart, name)).equals(f.expanded.get(name)),
		);
	assert.equal(
		[...f.expanded.values()].filter((data) => data.at(-1) !== 10).length,
		15,
	);
	for (const change of [
		(p) => p.references.pop(),
		(p) => (p.references[16][2] = "vault/fourth"),
		(p) => p.files.push(".secrets/prod/vault/unreferenced"),
		(p) => p.files.splice(p.files.indexOf(".secrets/prod/vault/x1.txt"), 1),
		(p) => (p.binding.helmCommit = p.helmMain),
		(p) => (p.binding.version = `pv1-${"2".repeat(32)}`),
		(p) => (p.references[16][1] = "substitute"),
		(p) => (p.sha256 = "a".repeat(64)),
	]) {
		const p = structuredClone(f.plan);
		change(p);
		assert.throws(() =>
			reviewedMaterials(p.binding, p.files, p.references, {
				...review,
				sha256: p.sha256,
			}),
		);
	}
	const fourth = structuredClone(f.plan);
	fourth.references.push(["sample", "another", "vault/x3.txt"]);
	fourth.files.push(".secrets/prod/vault/x3.txt");
	assert.throws(() =>
		reviewedMaterials(f.binding, fourth.files, fourth.references, {
			sha256,
			scopeSha256: privateScope(fourth),
		}),
	);
	const wrongReview = { ...review, scopeSha256: "0".repeat(64) };
	assert.throws(() =>
		readPilotInput(f.bytes, { version: f.binding.version, ...wrongReview }),
	);
	const filesByName = Object.fromEntries(f.expanded);
	const doc = JSON.parse(filesByName[".secrets/prod/secrets.json"]);
	doc.items.sample.keys[".fixture-key"] = "vault/replaced";
	delete filesByName[".secrets/prod/vault/x0.txt"];
	filesByName[".secrets/prod/vault/replaced"] = Buffer.from("other");
	filesByName[".secrets/prod/secrets.json"] = Buffer.from(JSON.stringify(doc));
	const altered = encodePilotPackage(f.binding, filesByName, new Map());
	assert.throws(() =>
		readPilotInput(altered, {
			version: f.binding.version,
			sha256: pilotDigest(altered),
			scopeSha256: review.scopeSha256,
		}),
	);
	f.state.authority.scopeSha256 = "0".repeat(64);
	assert.throws(() => consume(f), refused);
});

test("writer denies a same-size content substitution and a changed plan approved only by the caller", async (t) => {
	const f = fixture(t);
	await run(f, "prepare");
	await run(f, "intent");
	witness(f, 2);
	const approved = readFileSync(receipt(f, ".sha256"), "utf8");
	assert.equal(approved, f.approved.sha256);
	writeFileSync(receipt(f, ".sha256"), "0".repeat(64));
	await assert.rejects(run(f, "submit"), invalid);
	writeFileSync(receipt(f, ".sha256"), approved);
	f.plan.capacityBytes = f.bytes.length - 1;
	await assert.rejects(run(f, "submit"), invalid);
	assert.deepEqual(f.state.trace, []);
});

test("unapproved private scope, executable, symlink, alias target and a fourth reference never authorize the three reviewed files", async (t) => {
	const f = fixture(t);
	const path = ".secrets/prod/vault/x0.txt";
	const approved = f.state.authority.scopeSha256;
	delete f.plan.scopeSha256;
	await assert.rejects(run(f, "prepare"), invalid);
	f.plan.scopeSha256 = approved;
	assert.throws(() =>
		direct({
			...f,
			plan: { ...f.plan, references: f.plan.references.slice(0, 16) },
		}),
	);
	const { chmodSync } = await import("node:fs");
	for (const mutation of [
		() => chmodSync(f.file(path), 0o755),
		() => {
			rmSync(f.file(path));
			symlinkSync("../material/key0.txt", f.file(path));
		},
		() => {
			const use = f.file(".secrets/prod/config/worker/alias0");
			rmSync(use);
			symlinkSync("../../vault/x0.txt", use);
		},
	]) {
		restorePin(f);
		mutation();
		selectCommit(f, f.commit("changed material mode or use"));
		assert.throws(() => direct(f));
	}
	const alias = new Map([[path, Buffer.alloc(32, 1)]]);
	const body = encodePilotPackage(
		f.binding,
		Object.fromEntries(f.expanded),
		alias,
	);
	const sha256 = pilotDigest(body);
	assert.throws(() =>
		readPilotInput(body, {
			version: f.binding.version,
			sha256,
			scopeSha256: privateScope({ ...f.plan, binding: f.binding, sha256 }),
		}),
	);
	assert.deepEqual(f.state.trace, []);
});

test("the authorization decision closes on expiry, cancellation, completion, revocation, process loss and replacement", async (t) => {
	const { authorizePilotRequest } = await import(
		"../deploy/ack/runners/pilot-input-policy.ts"
	);
	const f = fixture(t);
	await publish(f);
	consume(f);
	const user = JSON.parse(service(f.state, "reader", ["auth", "whoami"]).stdout)
		.status.userInfo;
	const grant = issuedGrant(f.state);
	const window = {
		subject: user.username,
		selection: f.approved,
		channel: "original",
		leaseUid: "grant-1",
		grant,
	};
	const session = {
		leaseUid: "grant-1",
		operation: f.plan.operation,
		namespaceUid: "materials-uid",
		channel: "original",
		state: "running",
	};
	const request = {
		namespace: "agent-infra-deployer",
		resource: "secrets",
		name: keyOf(f),
		verb: "get",
	};
	const allowed = (current, access = request) =>
		authorizePilotRequest(window, user, current, access);
	assert.equal(allowed(session), true);
	for (const state of ["completed", "cancelled", "exited", "revoked"])
		assert.equal(allowed({ ...session, state }), false);
	assert.equal(allowed(undefined), false);
	for (const change of [
		{ channel: "other" },
		{ operation: "other" },
		{ leaseUid: "new" },
		{ namespaceUid: "another" },
	]) {
		assert.equal(allowed({ ...session, ...change }), false);
	}
	for (const verb of ["update", "delete", "patch", "list", "watch", "create"]) {
		assert.equal(allowed(session, { ...request, verb }), false);
	}
	assert.equal(
		allowed(session, { ...request, name: "production-deployer" }),
		false,
	);
	assert.equal(
		allowed(session, { ...request, name: pilotKey(`pv1-${"2".repeat(32)}`) }),
		false,
	);
	assert.equal(authorizePilotRequest(undefined, user, session, request), false);
	const replacement = structuredClone(session);
	replacement.leaseUid = "replacement";
	assert.equal(allowed(replacement), false);
	assert.equal(replacement.leaseUid, "replacement");
	t.mock.timers.enable({ apis: ["Date"], now: grant.expires });
	assert.equal(allowed(session), false);
});

test("owner verifies named reader access, removes by UID and resourceVersion and reconciles a lost reply without touching a replacement", async (t) => {
	const { pilotReaderAccess, pilotReaderLease } = await import(
		"../deploy/ack/runners/pilot-reader-access.ts"
	);
	const f = fixture(t);
	await publish(f);
	beginRead(f);
	const grant = issuedGrant(f.state);
	const { role, binding } = pilotReaderAccess(grant);
	assert.deepEqual(role.rules, [
		{
			apiGroups: [""],
			resources: ["secrets"],
			resourceNames: [keyOf(f)],
			verbs: ["get"],
		},
	]);
	const receipt = {
		uid: "binding-uid",
		owner: "synthetic-owner",
		resourceVersion: "7",
		marker: Object.values(binding.metadata.annotations)[0],
	};
	f.state.leaseReceipt = structuredClone(receipt);
	let live = {
		...binding,
		metadata: {
			...binding.metadata,
			uid: receipt.uid,
			resourceVersion: receipt.resourceVersion,
		},
	};
	let removed = 0;
	let competing = false;
	let leftover = false;
	const io = {
		async kubectl(args, input) {
			const json = (value) => ({
				status: 0,
				stdout: value ? JSON.stringify(value) : "",
			});
			if (args[0] === "get")
				return json(
					args[1] === "Role"
						? {
								...role,
								metadata: {
									...role.metadata,
									uid: "role",
									resourceVersion: "9",
								},
							}
						: live,
				);
			if (args[0] === "create") {
				const review = JSON.parse(input);
				assert.equal(review.spec.user, binding.subjects[0].name);
				assert.equal(review.spec.resourceAttributes.name, keyOf(f));
				return json({ ...review, status: { allowed: !!live || leftover } });
			}
			assert.equal(args[0], "delete");
			assert.equal(
				args[2],
				`/apis/rbac.authorization.k8s.io/v1/namespaces/agent-infra-deployer/rolebindings/${binding.metadata.name}`,
			);
			assert.deepEqual(JSON.parse(input).preconditions, {
				uid: "binding-uid",
				resourceVersion: "7",
			});
			removed++;
			live = competing
				? {
						...live,
						metadata: {
							...live.metadata,
							uid: "replacement",
							resourceVersion: "8",
						},
					}
				: undefined;
			throw new Error("synthetic-private");
		},
	};
	const check = (action, record = receipt) =>
		pilotReaderLease(action, grant, record, f.store, io);
	assert.equal(await check("verify"), "PILOT_READER_BOUND");
	consume(f);
	await assert.rejects(check("verify"), /UNCONFIRMED/);
	f.state.scenario = "no-owner";
	await assert.rejects(check("withdraw"), /UNCONFIRMED/);
	f.state.scenario = "normal";
	for (const change of [
		{ uid: "other" },
		{ resourceVersion: "8" },
		{ marker: "other" },
	]) {
		await assert.rejects(
			check("withdraw", { ...receipt, ...change }),
			/UNCONFIRMED/,
		);
	}
	assert.equal(removed, 0);
	competing = true;
	await assert.rejects(check("withdraw"), /UNCONFIRMED/);
	await assert.rejects(check("reconcile"), /UNCONFIRMED/);
	assert.equal(live.metadata.uid, "replacement");
	await assert.rejects(check("withdraw"), /UNCONFIRMED/);
	assert.equal(removed, 1);
	live = undefined;
	leftover = true;
	await assert.rejects(check("reconcile"), /UNCONFIRMED/);
	leftover = false;
	assert.equal(await check("reconcile"), "PILOT_READER_WITHDRAWN");
	assert.equal(removed, 1);
});

test("a sensitive source value or ambiguous spelling never appears in the public failure", async (t) => {
	const f = fixture(t);
	const canary = "synthetic-private";
	for (const source of [
		`ssh://git@${canary}.invalid/ai/helm.git`,
		"git@fixture.invalid:ai/helm.git\n",
		`https://${canary}.invalid`,
	]) {
		const selected = { ...f.selection, repository: source };
		f.save();
		await assert.rejects(
			installPilotInput(
				{ ...selected, action: "pilot-prepare" },
				{
					readAuthority: (name) => readAuthority(f.state, name),
					kubectl: async (args, input) =>
						service(f.state, "writer", args, input),
				},
			),
			(error) =>
				error.message === "RUNNER_INSTALL_PILOT_INPUT_INVALID" &&
				!error.stack.includes(canary),
		);
	}
	await publish(f);
	f.state.shared.data["helm-repository"] = Buffer.from(
		"git@fixture.invalid:ai/helm.git",
	).toString("base64");
	assert.equal(consume(f).inputs.context.clusterUid, "cluster");
	delete f.state.claimed;
	f.state.shared.data["helm-repository"] = Buffer.from(
		`ssh://git@${canary}.invalid/ai/helm.git`,
	).toString("base64");
	assert.throws(
		() => consume(f),
		(error) => refused.test(error.message) && !error.stack.includes(canary),
	);
});

test("a second protected application needs reusable version scope, a fresh attempt and proof of both expiry and removal", async (t) => {
	const f = fixture(t);
	await publish(f);
	const a = f.state.authority;
	const original = a.useOperation;
	const scope = {
		repository: "AgoraIO-Extensions/agent-infra",
		ref: "refs/heads/main",
		version: f.binding.version,
	};
	a.scope = scope;
	consume(f);
	assert.throws(() => consume(f), refused);
	f.state.previous = [
		{
			operation: original,
			run: "111",
			attempt: "2",
			leaseUid: "grant-1",
			podUid: "pod-1",
			authorization: "expired",
			expires: Date.now() - 1,
		},
	];
	delete f.state.claimed;
	f.state.nextUnit = true;
	f.git(
		"-C",
		f.app,
		"commit",
		"-q",
		"--allow-empty",
		"-m",
		"a new application approved on main",
	);
	f.sourceSha = f.git("-C", f.app, "rev-parse", "HEAD");
	f.git("-C", f.app, "update-ref", "refs/remotes/origin/main", f.sourceSha);
	f.state.nextExecution = {
		run: "112",
		attempt: "1",
		job: "81",
		tag: "v1.2.4",
		releaseSha256: "c".repeat(64),
	};
	a.useOperation = "33333333-1111-4111-8111-111111111111";
	assert.throws(() => consume(f), refused);
	f.state.previous[0].removedPodUid = "pod-1";
	assert.throws(() => consume(f), refused);
	f.state.previous[0].removedLeaseUid = "grant-1";
	f.state.previous[0].authorization = "unknown";
	assert.throws(() => consume(f), refused);
	f.state.previous[0].authorization = "expired";
	const next = a.useOperation;
	a.useOperation = original;
	assert.throws(() => consume(f), refused);
	a.useOperation = next;
	a.versionDecision = "revoked";
	assert.throws(() => consume(f), refused);
	a.versionDecision = "approved";
	a.scope = { sourceSha: a.approvedAppSha };
	assert.throws(() => consume(f), refused);
	assert.equal(f.state.trace.filter((x) => x === "consume").length, 1);
	a.scope = scope;
	assert.equal(consume(f).inputs.context.sourceCommit, f.sourceSha);
	assert.equal(f.state.trace.filter((x) => x === "consume").length, 2);
	assert.equal(f.state.trace.filter((x) => x === "attempt").length, 1);
});

test("a witnessed intent can continue exactly once after restart, but neither a stale witness nor an uncertain attempt can submit", async (t) => {
	const f = fixture(t);
	await run(f, "prepare");
	assert.equal(await run(f, "intent"), "PILOT_INPUT_AWAITING_WITNESS\n");
	for (let i = 0; i < 2; i++) await assert.rejects(run(f, "submit"), invalid);
	assert.deepEqual(f.state.trace, []);
	assert.equal(f.state.witness.sequence, 1);
	witness(f, 2);
	assert.equal(await run(f, "submit"), "PILOT_INPUT_AWAITING_AUDIT\n");
	assert.equal(f.state.witness.sequence, 2);
	await assert.rejects(run(f, "submit"), invalid);
	const audit = structuredClone(f.state.creation);
	for (const bad of [
		{ uid: "another" },
		{ operation: "wrong" },
		{ verb: "get" },
		{ code: 200 },
		{ name: "other" },
		{ createdAt: 1 },
		{ user: "other" },
	]) {
		f.state.creation = { ...audit, ...bad };
		await assert.rejects(run(f, "observe"), unknown);
	}
	f.state.creation = audit;
	assert.equal(await run(f, "observe"), "PILOT_INPUT_AWAITING_WITNESS\n");
	await assert.rejects(run(f, "confirm"), unknown);
	witness(f, 3);
	assert.equal(await run(f, "confirm"), "PILOT_INPUT_AWAITING_WITNESS\n");
	await assert.rejects(run(f, "status"), unknown);
	witness(f, 4);
	assert.equal(await run(f, "status"), "PILOT_INPUT_CONFIRMED\n");
	assert.equal(f.state.trace.filter((x) => x === "attempt").length, 1);
});

test("writer policy is a private proposal and uses a reserved-name fence independently of the writer", async (t) => {
	const f = fixture(t);
	await assert.rejects(run(f, "policy", "no-owner"), invalid);
	assert.equal(await run(f, "policy"), "PILOT_POLICY_PROPOSED\n");
	const { items } = JSON.parse(
		readFileSync(receipt(f, ".policy.json"), "utf8"),
	);
	assert.deepEqual(items, f.state.authority.policies);
	assert.equal(items.length, 6);
	assert.deepEqual(items[0].spec.matchConstraints.resourceRules[0].operations, [
		"CREATE",
		"UPDATE",
		"DELETE",
	]);
	assert.match(
		items[0].spec.matchConditions[1].expression,
		/request.userInfo.username/,
	);
	assert.match(items[0].spec.validations[0].expression, /object.immutable/);
	assert.match(
		items[2].spec.validations.map((v) => v.expression).join(" "),
		/secretKeyRef/,
	);
	await assert.rejects(run(f, "policy"), invalid);
	assert.deepEqual(f.state.trace, []);
});

test("named GET access reviews agree for the same writer and deny each other role before creation", (t) => {
	const f = fixture(t);
	const control = readAuthority(f.state, "control.json");
	const review = (user) => {
		const kind = user ? "SubjectAccessReview" : "SelfSubjectAccessReview";
		const spec = {
			resourceAttributes: {
				resource: "secrets",
				name: keyOf(f),
				namespace: "agent-infra-deployer",
				verb: "get",
			},
			...(user && { user, groups: ["system:authenticated"] }),
		};
		const result = service(
			f.state,
			"writer",
			[
				"create",
				"--raw",
				"/apis/authorization.k8s.io/v1/" + kind.toLowerCase() + "s",
			],
			JSON.stringify({ kind, spec }),
		);
		return JSON.parse(result.stdout).status.allowed;
	};
	assert.equal(review(), true);
	assert.equal(review(control.subjects.writer), true);
	for (const role of ["installer", "observer", "custodian"])
		assert.equal(review(control.subjects[role]), false);
	f.state.scenario = "installer-read";
	assert.equal(review(control.subjects.installer), true);
	assert.deepEqual(f.state.trace, []);
});

test("the restricted OIDC mapping deploys through the existing account while only the independent reader consumes", async (t) => {
	const f = fixture(t);
	await publish(f);
	const { pilotIdentity } = await import("../deploy/ack/pilot-bootstrap.ts");
	f.state.selectedIdentity = pilotIdentity("service-account");
	assert.throws(() => consume(f), refused);
	assert.equal(f.state.claimed, undefined);
	f.state.deployer = f.state.selectedIdentity;
	assert.equal(consume(f).inputs.context.clusterUid, "cluster");
	assert.equal(f.state.trace.filter((x) => x === "consume").length, 1);
	assert.notEqual(f.state.claimed, f.state.deployer);
});
