import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	lstatSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { gunzipSync, gzipSync } from "node:zlib";
import { bootstrapPilot } from "../deploy/ack/pilot-bootstrap.ts";
import {
	pilotActive,
	pilotDigest,
	pilotKey,
	pilotMaxBytes,
	pilotMaxExpandedBytes,
	pilotOidcUser,
} from "../deploy/ack/pilot-input.ts";
import { installPilotInput } from "../deploy/ack/runners/pilot-input-installation.ts";
import {
	changeObject,
	fixture,
	namespace,
	simulatedDelivery,
	size,
	who,
} from "./support/pilot-input-fixture.mjs";

const b64 = (bytes) => Buffer.from(bytes).toString("base64");
const keyOf = (f) => pilotKey(f.binding.tag);
const payload = (f) => Buffer.from(f.secret.data[keyOf(f)], "base64");
const current = (f) =>
	Buffer.from(f.secret.data[pilotActive], "base64").toString();
function consume(f, overrides = {}) {
	const work = mkdtempSync(join(f.dir, "read-"));
	const release = {
		version: f.binding.tag,
		source: {
			repository: "AgoraIO-Extensions/agent-infra",
			sha: f.binding.sourceSha,
		},
	};
	const kube = (args, timeout) => {
		assert(timeout > 0 && timeout <= 120000);
		if (args[0] === "auth")
			return JSON.stringify(who(overrides.reader ?? pilotOidcUser));
		assert.equal(args[0], "get");
		if (args[1] === "namespace")
			return args[2] === "kube-system"
				? "cluster"
				: JSON.stringify(overrides.namespace ?? namespace);
		if (args[2] === "production-deployer") {
			assert.doesNotMatch(args.at(-1), /pilot-|helm-deploy-key|known-hosts/);
			return [
				f.shared.data["helm-repository"],
				f.shared.data["acceptance.json"],
			].join("\n");
		}
		assert.fail("unexpected client request");
	};
	return bootstrapPilot(
		work,
		overrides.release ?? release,
		overrides.commit ?? f.binding.helmCommit,
		simulatedDelivery(
			{
				...f.approval("read"),
				expectedSha256: overrides.expected ?? f.digest(),
				...overrides.proof,
			},
			f.secret,
			overrides.dispatch,
		),
		overrides.identity,
		() => overrides.head ?? release.source.sha,
		kube,
	);
}
function success(f, action, scenario) {
	const result = f.cli(action, scenario);
	assert.equal(result.status, 0, result.stderr);
	assert.equal(
		result.stdout,
		action === "prepare" ? "PILOT_INPUT_PREPARED\n" : "PILOT_INPUT_CONFIRMED\n",
	);
	assert.equal(result.stderr, "");
}
test("the bound installer resolves only the pinned 112 files, commits once and recovers a lost reply", (t) => {
	const f = fixture(t);
	success(f, "prepare");
	success(f, "submit", "lost");
	success(f, "status");
	const { chart, relayFile, inputs } = consume(f);
	assert.equal(inputs.context.sourceCommit, f.binding.sourceSha);
	assert.equal(inputs.codex.modelId, "model");
	assert.equal(lstatSync(relayFile).mode & 0o777, 0o600);
	assert.equal(
		readdirSync(chart, { recursive: true, withFileTypes: true }).filter(
			(file) => file.isFile(),
		).length,
		112,
	);
	for (const [path, bytes] of f.expanded) {
		const entry = join(chart, path);
		assert.ok(lstatSync(entry).isFile());
		assert.equal(lstatSync(entry).mode & 0o777, 0o600);
		assert.ok(readFileSync(entry).equals(bytes));
	}
	for (const path of f.plan.aliasTargets)
		assert.equal(
			lstatSync(join(chart, path), { throwIfNoEntry: false }),
			undefined,
		);
	assert.equal(f.cli("submit").status, 1);
	assert.equal(readFileSync(join(f.dir, "trace"), "utf8"), "switch\n");
});

// Same installer as the CLI. Replace only the authenticated external API to
// inject response loss, competing resourceVersions and exact byte budgets.
function client(f) {
	const { secret } = f;
	const io = {
		calls: 0,
		async kubectl(args) {
			assert.equal(args[0], "get");
			return {
				status: 0,
				stdout: JSON.stringify(args[1] === "namespace" ? namespace : secret),
			};
		},
		async readCurrent(name, operation) {
			assert.equal(name, secret.metadata.name);
			assert.equal(operation, f.plan.binding.operation);
			return { ...secret.metadata, data: structuredClone(secret.data) };
		},
		async compareAndSwitch(change) {
			io.calls++;
			changeObject(secret, change);
		},
	};
	function invoke(action) {
		f.save();
		let approval;
		try {
			approval = f.approval(action);
		} catch {
			approval = undefined;
		}
		return installPilotInput(
			{ ...f.selection, approval, action: `pilot-${action}` },
			io,
		);
	}
	async function publish() {
		await invoke("prepare");
		await invoke("submit");
	}
	function advance() {
		f.binding.previous = current(f);
		f.binding.operation = "12345678-1234-4567-89ab-123456789abd";
		f.binding.tag = "v1.2.4";
		f.plan.resourceVersion = secret.metadata.resourceVersion;
	}
	return { io, invoke, publish, advance };
}

test("Secret counts decoded bytes, preserves the confirmed payload at the limit and refuses one extra byte", async (t) => {
	const f = fixture(t);
	const { io, invoke, publish, advance } = client(f);
	function pad(count) {
		f.secret.data.occupied = b64(Buffer.alloc(count));
	}
	pad(32768 - size(f.secret.data));
	await publish();
	const old = payload(f);
	const previous = keyOf(f);
	const occupancy = size(f.secret.data);
	advance();
	await invoke("prepare");
	const snapshot = structuredClone(f.secret);
	await invoke("submit");
	const candidate = payload(f);
	const limit = f.plan.capacityBytes;
	const headroom = limit - size(f.secret.data);
	assert.equal(size(f.secret.data), 32768 + old.length + 64 + candidate.length);
	t.diagnostic(
		JSON.stringify({
			synthetic: true,
			raw: 708755,
			encodedEnvelope: gunzipSync(candidate).length,
			gzip: candidate.length,
			base64: candidate.toString("base64").length,
			encodedData: Buffer.byteLength(JSON.stringify(f.secret.data)),
			object: size(f.secret.data),
			existing: 32768,
			retained: old.length,
			active: 64,
			maximum: limit - occupancy,
			headroom,
		}),
	);
	assert.ok(headroom > 0);
	assert.equal(consume(f).inputs.context.clusterUid, "cluster");
	assert.equal(f.secret.data[previous], old.toString("base64"));
	// Recreate the exact same pre-state in a different simulated installation.
	const g = fixture(t);
	g.secret.data = structuredClone(snapshot.data);
	g.secret.metadata.resourceVersion = snapshot.metadata.resourceVersion;
	const second = client(g);
	second.advance();
	const additional =
		Buffer.byteLength(g.secret.data.occupied, "base64") + headroom;
	g.secret.data.occupied = b64(Buffer.alloc(additional + 1));
	const before = structuredClone(g.secret);
	await assert.rejects(second.invoke("prepare"), /PILOT_INPUT_INVALID/);
	await assert.rejects(second.invoke("submit"), /PILOT_INPUT_INVALID/);
	assert.equal(second.io.calls, 0);
	assert.deepEqual(g.secret, before);
	g.secret.data.occupied = b64(Buffer.alloc(additional));
	await second.publish();
	assert.equal(size(g.secret.data), limit);
	assert.equal(g.secret.data[previous], old.toString("base64"));
	assert.equal(second.io.calls, 1);
	assert.equal(io.calls, 2);
});

test("incompressible inputs at the same expanded size leave the first confirmed version intact", async (t) => {
	const f = fixture(t, true);
	const { io, publish, advance, invoke } = client(f);
	await publish();
	const first = payload(f);
	const before = structuredClone(f.secret);
	advance();
	await assert.rejects(invoke("prepare"), /PILOT_INPUT_INVALID/);
	await assert.rejects(invoke("submit"), /PILOT_INPUT_INVALID/);
	assert.equal(io.calls, 1);
	assert.deepEqual(f.secret, before);
	assert.ok(first.length > 524288);
	t.diagnostic(
		JSON.stringify({
			synthetic: true,
			raw: 708755,
			lowCompression: first.length,
			base64: first.toString("base64").length,
			occupied: size(f.secret.data),
			maximum: 1048576 - size(f.secret.data),
		}),
	);
});

test("an unknown result or a race never repeats a conditional write and status can reconcile later", (t) => {
	for (const scenario of ["unavailable", "race"]) {
		const f = fixture(t);
		success(f, "prepare");
		const baseline = structuredClone(f.secret);
		const result = f.cli("submit", scenario);
		assert.equal(result.status, 1);
		assert.match(result.stderr, /PILOT_RESULT_UNKNOWN/);
		assert.equal(f.cli("submit").status, 1);
		if (scenario === "unavailable") success(f, "status");
		else {
			assert.deepEqual(f.secret, baseline);
			assert.equal(f.cli("status").status, 1);
		}
		assert.equal(readFileSync(join(f.dir, "trace"), "utf8"), "switch\n");
	}
});

test("version, identity, target, digest, malformed or unapproved content stop bootstrap", async (t) => {
	const f = fixture(t);
	const { publish } = client(f);
	await publish();
	const release = {
		version: f.binding.tag,
		source: {
			repository: "AgoraIO-Extensions/agent-infra",
			sha: f.binding.sourceSha,
		},
	};
	for (const change of [
		{ dispatch: { program: "deploy/ack/another.ts" } },
		{ dispatch: { workflowSha: "f".repeat(40) } },
		{ dispatch: { runId: "112" } },
		{ dispatch: { attempt: "3" } },
		{ dispatch: { processId: "3".repeat(64) } },
		{ identity: "other" },
		{ reader: "other" },
		{ commit: f.binding.helmMain },
		{ commit: "main" },
		{ head: "b".repeat(40) },
		{ release: { ...release, version: "v1.2.2" } },
		{ proof: { capacityBytes: size(f.secret.data) - 1 } },
		{ expected: "" },
		{ expected: "0".repeat(64) },
		{ namespace: { metadata: { ...namespace.metadata, uid: "replaced" } } },
	]) {
		assert.throws(() => consume(f, change), /^PilotFailure: PILOT_/);
	}
	const bytes = payload(f);
	const pristine = structuredClone(f.secret);
	const shared = structuredClone(f.shared);
	const invalid = () =>
		assert.throws(
			() => consume(f),
			/^PilotFailure: PILOT_HELM_INPUTS_INVALID stage=helm-input-validation duration_ms=\d+ category=\w+$/,
		);
	for (const mutate of [
		(s) => {
			s.metadata.name = "foreign";
		},
		(s) => {
			s.metadata.namespace = "other";
		},
		(s) => {
			s.metadata.uid = "other";
		},
		(s) => {
			s.metadata.deletionTimestamp = "now";
		},
		(s) => {
			delete s.data[pilotActive];
		},
		(s) => {
			delete s.data[keyOf(f)];
		},
		(_s) => {
			f.shared.data["helm-repository"] = b64("wrong");
		},
		(_s) => {
			f.shared.data["acceptance.json"] = b64("synthetic-private");
		},
		(s) => {
			s.data[keyOf(f)] = "!invalid";
		},
		(s) => {
			s.data[keyOf(f)] = b64(bytes.subarray(0, -1));
		},
		(s) => {
			s.data[keyOf(f)] = b64("altered");
			s.data[pilotActive] = b64(pilotDigest("altered"));
		},
	]) {
		mutate(f.secret);
		invalid();
		Object.assign(f.secret, structuredClone(pristine));
		Object.assign(f.shared, structuredClone(shared));
	}
	// Exercise structural validation even when the outer checksum is consistent.
	function reject(input) {
		const digest = pilotDigest(input);
		f.secret.data[keyOf(f)] = b64(input);
		f.secret.data[pilotActive] = b64(digest);
		assert.throws(
			() => consume(f, { expected: digest }),
			/^PilotFailure: PILOT_HELM_INPUTS_INVALID/,
		);
	}
	reject(bytes.subarray(0, -2));
	reject(Buffer.from("invalid gzip"));
	reject(gzipSync(Buffer.alloc(pilotMaxBytes + 1)));
	for (const mutate of [
		(p) => {
			p.binding.sourceSha = "b".repeat(40);
		},
		(p) => {
			p.binding.tag = "v1.2.2";
		},
		(p) => {
			p.binding.namespaceUid = "other";
		},
		(p) => {
			delete p.files["Chart.yaml"];
		},
		(p) => {
			delete p.files[".secrets/prod/material/key0.txt"];
		},
		(p) => {
			p.files["scripts/../../escape"] = b64("escape");
		},
		(p) => {
			p.files["values-dev.yaml"] = b64("dev");
		},
		(p) => {
			p.files[".secrets/prod/config/api/template-validation-codex.json"] =
				b64("old");
		},
		(p) => {
			p.files["templates/link"] = { type: "symlink", to: "file" };
		},
		(p) => {
			p.files["templates/not-base64"] = "bad";
		},
		(p) => {
			p.files["files/limit"] = b64(
				Buffer.alloc(pilotMaxExpandedBytes - 708755 + 1),
			);
		},
		(p) => {
			for (let i = 0; i < 913; i++) p.files[`files/z${i}`] = b64("x");
		},
	]) {
		const parsed = JSON.parse(gunzipSync(bytes));
		mutate(parsed);
		reject(gzipSync(JSON.stringify(parsed)));
	}
});

test("only approved, complete Git dependencies and one-hop relative aliases may be delivered", async (t) => {
	const f = fixture(t);
	const { io, invoke } = client(f);
	const initial = structuredClone(f.plan);
	const restore = () => {
		Object.assign(f.plan, structuredClone(initial));
	};
	for (const mutate of [
		(p) => {
			p.binding.helmMain = p.binding.helmCommit;
		},
		(p) => {
			p.binding.helmCommit = "1".repeat(40);
		},
		(p) => {
			p.binding.reader = "foreign";
		},
		(p) => {
			p.installer = "other";
		},
		(p) => {
			p.binding.clusterUid = "foreign";
		},
		(p) => {
			p.binding.secretUid = "other";
		},
		(p) => {
			p.binding.repositorySha256 = "0".repeat(64);
		},
		(p) => {
			p.binding.previous = "b".repeat(64);
		},
		(p) => {
			p.files.splice(p.files.indexOf("templates/t1.txt"), 1);
		},
		(p) => {
			p.files.push("scripts/not-present");
		},
		(p) => {
			p.files.push("files/foo", "files/foo/bar");
		},
		(p) => {
			p.files.push("values-prod.yaml");
		},
		(p) => {
			p.files.push(".secrets/prod/material/unused");
		},
		(p) => {
			p.aliasTargets.pop();
		},
		(p) => {
			p.files.push(
				".secrets/prod/config/worker/execution-capacity-profiles.json",
			);
		},
	]) {
		mutate(f.plan);
		await assert.rejects(invoke("prepare"), /PILOT_INPUT_INVALID/);
		restore();
	}
	// The fixture's newer commit is not reachable from the selected main.
	f.git("update-ref", "refs/remotes/origin/main", initial.binding.helmCommit);
	f.plan.binding.helmCommit = initial.binding.helmMain;
	f.plan.binding.helmMain = initial.binding.helmCommit;
	await assert.rejects(invoke("prepare"), /PILOT_INPUT_INVALID/);
	restore();
	// Start each link mutation with otherwise valid pinned contents.
	f.git(
		"restore",
		`--source=${initial.binding.helmCommit}`,
		"--worktree",
		"--",
		"agent-infra",
	);
	const expandedTarget = f.file(".secrets/prod/material/key0.txt");
	writeFileSync(expandedTarget, Buffer.alloc(1200000));
	const amplified = f.commit("aliases exceed expanded limit");
	f.plan.binding.helmCommit = amplified;
	f.plan.binding.helmMain = amplified;
	await assert.rejects(invoke("prepare"), /PILOT_INPUT_INVALID/);
	writeFileSync(
		expandedTarget,
		f.expanded.get(".secrets/prod/material/key0.txt"),
	);
	const alias = f.file(".secrets/prod/config/api/alias0");
	for (const target of [
		"/outside",
		"../../../prod/material/source0",
		"../../material/unused",
		"../../material/missing",
		"alias1",
		"alias0",
		"../../material/source0/../source0",
		"../../material/source0/",
	]) {
		rmSync(alias);
		symlinkSync(target, alias);
		const id = f.commit("invalid alias");
		f.plan.binding.helmCommit = id;
		f.plan.binding.helmMain = id;
		await assert.rejects(invoke("prepare"), /PILOT_INPUT_INVALID/);
	}
	// A gitlink is not a regular file even when its path is approved.
	f.git(
		"restore",
		`--source=${initial.binding.helmCommit}`,
		"--staged",
		"--worktree",
		"--",
		"agent-infra",
	);
	f.git(
		"update-index",
		"--add",
		"--cacheinfo",
		`160000,${initial.binding.helmCommit},agent-infra/Chart.yaml`,
	);
	f.git("commit", "-qm", "gitlink");
	const gitlink = f.git("rev-parse", "HEAD");
	f.git("update-ref", "refs/remotes/origin/main", gitlink);
	f.plan.binding.helmCommit = gitlink;
	f.plan.binding.helmMain = gitlink;
	await assert.rejects(invoke("prepare"), /PILOT_INPUT_INVALID/);
	assert.equal(io.calls, 0);
});

test("a changed approval, stale or duplicate operation never overwrites a confirmed version", async (t) => {
	const f = fixture(t);
	const { io, invoke, publish, advance } = client(f);
	await publish();
	const baseline = structuredClone(f.secret);
	advance();
	f.binding.tag = "v1.2.3";
	f.binding.sourceSha = "b".repeat(40);
	await assert.rejects(invoke("prepare"), /PILOT_INPUT_INVALID/);
	f.binding.tag = "v1.2.4";
	await invoke("prepare");
	f.binding.sourceSha = "a".repeat(40);
	await assert.rejects(invoke("submit"), /PILOT_INPUT_INVALID/);
	assert.deepEqual(f.secret, baseline);
	f.binding.sourceSha = "b".repeat(40);
	f.secret.metadata.resourceVersion = "22";
	await assert.rejects(invoke("submit"), /PILOT_INPUT_INVALID/);
	f.secret.metadata.resourceVersion = "21";
	f.secret.data["pilot-v1-orphan"] = b64("broken");
	await assert.rejects(invoke("submit"), /PILOT_INPUT_INVALID/);
	assert.equal(io.calls, 1);
});

test("both input boundaries refuse shared storage, missing grants and incomplete approval", async (t) => {
	const f = fixture(t);
	const { io, publish } = client(f);
	await publish();
	const baseline = structuredClone(f.secret);
	for (const proof of [
		{ fullReaders: ["installer", pilotOidcUser, "status", "other-supplier"] },
		{ fullReaders: [pilotOidcUser] },
		{ fullReaders: undefined },
		{ writers: ["other"] },
		{ purpose: "another-operation" },
		{ binding: { ...f.binding, objectName: "production-deployer" } },
		{ binding: { ...f.binding, objectName: undefined } },
		{ binding: { ...f.binding, tag: undefined } },
		{ expectedSha256: undefined },
		{ capacityBytes: undefined },
		{ capacityBytes: 0 },
		{ planSha256: undefined },
	]) {
		assert.throws(
			() => consume(f, { proof }),
			/PILOT_INPUT_AUTHORIZATION_REQUIRED/,
		);
		await assert.rejects(
			installPilotInput(
				{
					...f.selection,
					action: "pilot-submit",
					approval: { ...f.approval("submit"), ...proof },
				},
				io,
			),
			/PILOT_INPUT_INVALID/,
		);
	}
	assert.equal(io.calls, 1);
	assert.deepEqual(f.secret, baseline);
});

test("one concurrent submit wins, interrupted status uses its original durable operation only", async (t) => {
	const f = fixture(t);
	const { io, invoke } = client(f);
	await invoke("prepare");
	const approval = f.approval("submit");
	const submit = () =>
		installPilotInput({ ...f.selection, action: "pilot-submit", approval }, io);
	const outcomes = await Promise.allSettled([submit(), submit()]);
	assert.equal(outcomes.filter((row) => row.status === "fulfilled").length, 1);
	assert.equal(io.calls, 1);
	assert.equal(await invoke("status"), "PILOT_INPUT_CONFIRMED\n");
	const marker = join(f.dir, "protected", `${f.binding.operation}.submitted`);
	writeFileSync(marker, "partial");
	await assert.rejects(invoke("status"), /PILOT_RESULT_UNKNOWN/);
	await assert.rejects(submit(), /PILOT_INPUT_INVALID/);
	assert.equal(io.calls, 1);
});

test("later status rejects a different operation, attempt, plan, independent digest or partial record, without reissuing", async (t) => {
	const f = fixture(t);
	const { io, publish, invoke } = client(f);
	await publish();
	const original = structuredClone(f.plan);
	const originalState = structuredClone(f.secret);
	t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
	t.mock.timers.tick(24 * 60 * 60 * 1000);
	const approval = f.approval("status");
	const status = (proof) =>
		installPilotInput(
			{ ...f.selection, approval: proof, action: "pilot-status" },
			io,
		);
	await assert.rejects(
		status({ ...approval, expectedSha256: "b".repeat(64) }),
		/PILOT_RESULT_UNKNOWN/,
	);
	for (const edit of [
		(plan) => {
			plan.binding.operation = "12345678-1234-4567-89ab-123456789abd";
		},
		(plan) => {
			plan.binding.attempt = "3";
		},
		(plan) => {
			plan.binding.processId = "4".repeat(64);
		},
		(plan) => {
			plan.resourceVersion = "19";
		},
		(plan) => {
			plan.binding.namespaceUid = "rebound";
		},
		(plan) => {
			plan.binding.sourceSha = "d".repeat(40);
		},
		(plan) => {
			plan.binding.helmCommit = plan.binding.helmMain;
		},
	]) {
		edit(f.plan);
		f.save();
		await assert.rejects(
			status({
				...approval,
				binding: f.plan.binding,
				planSha256: pilotDigest(JSON.stringify(f.plan)),
			}),
			/PILOT_RESULT_UNKNOWN/,
		);
		Object.assign(f.plan, structuredClone(original));
	}
	for (const edit of [
		(obj) => {
			obj.metadata.uid = "replaced";
		},
		(obj) => {
			obj.metadata.resourceVersion = original.resourceVersion;
		},
		(obj) => {
			delete obj.data[pilotActive];
		},
		(obj) => {
			delete obj.data[keyOf(f)];
		},
		(obj) => {
			obj.data[keyOf(f)] = obj.data[keyOf(f)].slice(0, -4);
		},
	]) {
		edit(f.secret);
		await assert.rejects(invoke("status"), /PILOT_RESULT_UNKNOWN/);
		Object.assign(f.secret, structuredClone(originalState));
	}
	assert.equal(await invoke("status"), "PILOT_INPUT_CONFIRMED\n");
	assert.equal(io.calls, 1);
});

test("the live installer cannot select a transport or grant access from the environment", () => {
	for (const action of ["prepare", "submit", "status"]) {
		const result = spawnSync(
			process.execPath,
			["deploy/ack/runners/install.ts", `pilot-${action}`],
			{
				env: {
					PATH: "",
					PILOT_INPUT_PLAN: "untrusted",
					PILOT_INPUT_SHA256: "1".repeat(64),
				},
				encoding: "utf8",
			},
		);
		assert.equal(result.status, 1);
		assert.equal(
			result.stderr,
			"RUNNER_INSTALL_PILOT_AUTHORIZATION_REQUIRED\n",
		);
		assert.equal(result.stdout, "");
	}
});
