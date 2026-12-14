import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	chmodSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { main } from "../deploy/ack/preview-status.ts";

const ns = "agent-infra-preview-p1";
const sha = "a".repeat(40);
const createdAt = "2026-11-28T01:02:03Z";
const namespace = {
	metadata: {
		name: ns,
		uid: "ns-id",
		creationTimestamp: createdAt,
		labels: {
			"agent-infra.agora.io/environment": "p1",
			"agent-infra.agora.io/preview-status": "ready",
		},
	},
};
const field = (v) => Buffer.from(v).toString("base64");
const secret = {
	metadata: {
		name: "preview-slot-status",
		namespace: ns,
		resourceVersion: "3",
	},
	data: {
		state: field("deployed"),
		branch: field("codex/topic"),
		sourceSha: field(sha),
		revision: field("6"),
		other: field("PRIVATE-CANARY"),
		runId: field("43"),
		attempt: field("2"),
	},
};
const names = [
	"agent-infra-api",
	"agent-infra-worker",
	"agent-infra-web",
	"agent-infra-directory",
	"agent-infra-postgres",
];
function run(t, state, cli = false, slot = undefined) {
	const target = slot ? "agent-infra-preview-" + slot : ns;
	const dir = mkdtempSync(join(tmpdir(), "preview-status-test-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const bin = join(dir, "kubectl");
	writeFileSync(join(dir, "state.json"), JSON.stringify(state));
	writeFileSync(
		bin,
		`#!/usr/bin/env node
const fs = require("node:fs");
const file = process.env.RUNNER_TEMP + "/state.json";
const state = JSON.parse(fs.readFileSync(file));
const args = process.argv.slice(2);
const cfg = JSON.parse(fs.readFileSync(args[args.indexOf("--kubeconfig")+1]));
if (cfg.users[0].user.as || !cfg.users[0].user.exec.args[0].endsWith("github-oidc-credential.ts") || cfg.users[0].user.exec.args[1] !== "test-audience") process.exit(7);
const req=args.slice(args.indexOf("get")+1).join(" ");
fs.appendFileSync(process.env.RUNNER_TEMP + "/calls", req + "\\n");
let data;
if (req.startsWith("namespace ${target} ")) {
  data=state.namespace; if (Object.hasOwn(state, "nextNamespace")) {state.namespace=state.nextNamespace; delete state.nextNamespace;fs.writeFileSync(file, JSON.stringify(state));}
}
else if (req.includes("secret preview-slot-status")) {
  data=state.secret; if (Object.hasOwn(state, "nextSecret")) {state.secret=state.nextSecret; delete state.nextSecret;fs.writeFileSync(file, JSON.stringify(state));}
} else if (req.startsWith("--raw /apis/apps/v1/namespaces/${target}/")) {
 const [,kind,name]=req.match(/(deployments|statefulsets)\\/([^/]+)\\/status$/) || [];
 if (!state.names.includes(name) || state.workloadError) process.exit(8);
 data={metadata:{name,namespace:"${target}",generation:2},spec:{replicas:2},status:{observedGeneration:state.stale ? 1 : 2,readyReplicas:1},internal:"PRIVATE-CANARY"};
} else process.exit(9);
if (data === "forbidden") {console.error("PRIVATE-CANARY"); process.exit(1);}
if (data) console.log(JSON.stringify(data));
`,
	);
	chmodSync(bin, 0o755);
	const env = {
		...process.env,
		PATH: `${dir}:${process.env.PATH}`,
		RUNNER_TEMP: dir,
		KUBERNETES_OIDC_AUDIENCE: "test-audience",
		...(slot ? { PREVIEW_SLOT: slot } : {}),
		GITHUB_STEP_SUMMARY: join(dir, "summary"),
	};
	if (cli) {
		const command = spawnSync(
			process.execPath,
			[
				fileURLToPath(
					new URL("../deploy/ack/preview-status.ts", import.meta.url),
				),
				"status",
			],
			{ env, encoding: "utf8" },
		);
		assert.equal(command.status, 0, command.stderr);
		return {
			stdout: command.stdout,
			stderr: command.stderr,
			summary: readFileSync(env.GITHUB_STEP_SUMMARY, "utf8"),
		};
	}
	const result = main("status", env);
	return {
		result,
		calls: readFileSync(join(dir, "calls"), "utf8").trim().split("\n"),
	};
}
test("a missing p1 namespace is the only empty slot and needs one named read", (t) => {
	const { result, calls } = run(t, {});
	assert.deepEqual(result, { slot: "p1", state: "empty" });
	assert.equal(calls.length, 1);
});
test("status reads only the selected slot and rejects a differently labelled namespace", (t) => {
	for (const slot of ["p2", "p3", "p4", "p5"]) {
		const target = "agent-infra-preview-" + slot;
		const live = structuredClone(namespace);
		live.metadata.name = target;
		live.metadata.labels["agent-infra.agora.io/environment"] = slot;
		const marker = structuredClone(secret);
		marker.metadata.namespace = target;
		marker.data.slot = field(slot);
		marker.data.namespaceUid = field(live.metadata.uid);
		const { result, calls } = run(
			t,
			{ namespace: live, secret: marker, names },
			false,
			slot,
		);
		assert.equal(result.slot, slot);
		assert.equal(result.state, "deployed");
		assert.equal(result.revision, 6);
		assert(calls.every((call) => call.includes(target)));
	}
	assert.throws(
		() => run(t, { namespace, secret, names }, false, "p2"),
		/STATUS_UNAVAILABLE/,
	);
	assert.throws(() => run(t, {}, false, "prod"), /PREVIEW_SLOT_INVALID/);
});
test("a p2 status marker rejects another slot and stale installation UID", (t) => {
	const live = structuredClone(namespace);
	live.metadata.name = "agent-infra-preview-p2";
	live.metadata.labels["agent-infra.agora.io/environment"] = "p2";
	const marker = structuredClone(secret);
	marker.metadata.namespace = live.metadata.name;
	marker.data.slot = field("p2");
	marker.data.namespaceUid = field("old-installation");
	assert.throws(
		() => run(t, { namespace: live, secret: marker, names }, false, "p2"),
		/STATUS_UNAVAILABLE/,
	);
	marker.data.namespaceUid = field(live.metadata.uid);
	marker.data.slot = field("p3");
	assert.throws(
		() => run(t, { namespace: live, secret: marker, names }, false, "p2"),
		/STATUS_UNAVAILABLE/,
	);
});

test("status reports the deployed source, active revision and live ready replica counts without raw data", (t) => {
	const { result, calls } = run(t, { namespace, secret, names });
	assert.deepEqual(result, {
		slot: "p1",
		state: "deployed",
		branchSha256: createHash("sha256").update("codex/topic").digest("hex"),
		sourceRun:
			"https://github.com/AgoraIO-Extensions/agent-infra/actions/runs/43/attempts/2",
		commit: `https://github.com/AgoraIO-Extensions/agent-infra/commit/${sha}`,
		sourceSha: sha,
		revision: 6,
		createdAt,
		workloads: Object.fromEntries(
			names.map((name) => [name, { ready: 1, desired: 2 }]),
		),
	});
	assert.equal(calls.filter((c) => c.includes("/status")).length, 5);
	assert.doesNotMatch(JSON.stringify(result), /PRIVATE-CANARY|ns-id/);
});
test("status publishes the installed run independently of the later verifier", (t) => {
	const data = {
		...secret.data,
		installedRunId: field("42"),
		installedAttempt: field("3"),
	};
	const recovered = run(t, {
		namespace,
		secret: { ...secret, data },
		names,
	}).result;
	assert.match(recovered.sourceRun, /runs\/42\/attempts\/3$/u);
	assert.match(recovered.verificationRun, /runs\/43\/attempts\/2$/u);
});

test("missing or pending state and terminating namespaces do not advertise availability", (t) => {
	for (const record of [
		undefined,
		{ ...secret, data: { state: field("changing") } },
	])
		assert.deepEqual(run(t, { namespace, secret: record }).result, {
			slot: "p1",
			state: "incomplete",
		});
	assert.deepEqual(
		run(t, {
			namespace: {
				metadata: { ...namespace.metadata, deletionTimestamp: createdAt },
			},
		}).result,
		{ slot: "p1", state: "terminating" },
	);
});
test("only a ready namespace can publish a deployed marker on either read", (t) => {
	for (const stage of [undefined, "unknown", "initializing"]) {
		const pending = {
			metadata: {
				...namespace.metadata,
				labels: {
					...namespace.metadata.labels,
					"agent-infra.agora.io/preview-status": stage,
				},
			},
		};
		const first = run(t, { namespace: pending, secret, names });
		assert.deepEqual(first.result, { slot: "p1", state: "incomplete" });
		assert.equal(first.calls.length, 1);
		const last = run(t, { namespace, secret, names, nextNamespace: pending });
		assert.deepEqual(last.result, { slot: "p1", state: "incomplete" });
		assert.equal(
			last.calls.filter((call) => call.includes("/status")).length,
			5,
		);
	}
});
test("authorization errors, foreign namespaces, malformed identities and races fail closed without leaking raw stderr", (t) => {
	for (const state of [
		{ namespace: {} },
		{ namespace: "forbidden" },
		{ namespace, secret: "forbidden" },
		{ namespace: { metadata: { ...namespace.metadata, labels: {} } } },
		{
			namespace,
			secret: {
				...secret,
				data: { ...secret.data, branch: field("codex/topic\nPRIVATE-CANARY") },
			},
		},
		{
			namespace,
			secret,
			names,
			nextSecret: {
				...secret,
				metadata: { ...secret.metadata, resourceVersion: "4" },
			},
		},
	])
		assert.throws(
			() => run(t, state),
			(error) => error.message === "PREVIEW_STATUS_UNAVAILABLE",
		);
});

test("the real CLI and Step Summary expose verified source links and a branch fingerprint without exposing free-form branch text", (t) => {
	const branch =
		"topic/10.23.91.13/private-host.corp.example/synthetic-PRIVATE-CANARY";
	const output = run(
		t,
		{
			namespace,
			names,
			secret: { ...secret, data: { ...secret.data, branch: field(branch) } },
		},
		true,
	);
	for (const channel of [output.stdout, output.summary]) {
		assert.doesNotMatch(channel, /10\.23\.91\.13|private-host|PRIVATE-CANARY/);
		assert.ok(
			channel.includes(createHash("sha256").update(branch).digest("hex")),
		);
		assert.ok(channel.includes("/actions/runs/43/attempts/2"));
		assert.ok(channel.includes(`/commit/${sha}`));
	}
	assert.equal(output.stderr, "");
});

test("the final read reports a confirmed in-flight transition in the same slot", (t) => {
	const nextSecret = {
		...secret,
		metadata: { ...secret.metadata, resourceVersion: "4" },
		data: { state: field("changing") },
	};
	assert.deepEqual(run(t, { namespace, secret, names, nextSecret }).result, {
		slot: "p1",
		state: "incomplete",
	});
	const nextNamespace = {
		metadata: { ...namespace.metadata, deletionTimestamp: createdAt },
	};
	assert.deepEqual(run(t, { namespace, secret, names, nextNamespace }).result, {
		slot: "p1",
		state: "terminating",
	});
	nextNamespace.metadata.uid = "replacement";
	assert.throws(
		() => run(t, { namespace, secret, names, nextNamespace }),
		/PREVIEW_STATUS_UNAVAILABLE/,
	);
});

test("an unavailable or stale workload can still confirm a same-UID transition", (t) => {
	const changed = {
		...secret,
		metadata: { ...secret.metadata, resourceVersion: "5" },
		data: { state: field("changing") },
	};
	const deleting = {
		metadata: { ...namespace.metadata, deletionTimestamp: createdAt },
	};
	for (const failure of [{ workloadError: true }, { stale: true }]) {
		assert.deepEqual(
			run(t, { namespace, secret, names, nextSecret: changed, ...failure })
				.result,
			{ slot: "p1", state: "incomplete" },
		);
		assert.deepEqual(
			run(t, { namespace, secret, names, nextNamespace: deleting, ...failure })
				.result,
			{ slot: "p1", state: "terminating" },
		);
		assert.throws(
			() => run(t, { namespace, secret, names, ...failure }),
			/PREVIEW_STATUS_UNAVAILABLE/,
		);
	}
});

test("missing or unreadable marker rechecks the named namespace when a destroy removes its binding", (t) => {
	const terminating = {
		metadata: { ...namespace.metadata, deletionTimestamp: createdAt },
	};
	for (const [nextNamespace, state] of [
		[terminating, "terminating"],
		[null, "empty"],
	]) {
		for (const marker of [null, "forbidden"]) {
			for (const sequence of [
				{ secret: marker },
				{ secret, names, nextSecret: marker },
			]) {
				assert.deepEqual(
					run(t, { namespace, nextNamespace, ...sequence }).result,
					{ slot: "p1", state },
				);
			}
		}
	}
	assert.deepEqual(
		run(t, { namespace, secret, names, nextNamespace: null }).result,
		{ slot: "p1", state: "empty" },
	);
	assert.throws(
		() =>
			run(t, {
				namespace,
				secret: "forbidden",
				nextNamespace: { metadata: { ...terminating.metadata, uid: "other" } },
			}),
		/PREVIEW_STATUS_UNAVAILABLE/,
	);
});

test("a compound Unicode Git branch can be read from the private slot and identified by its public fingerprint", (t) => {
	const branch = "feature/👩‍💻";
	const state = run(t, {
		namespace,
		names,
		secret: { ...secret, data: { ...secret.data, branch: field(branch) } },
	}).result;
	assert.equal(
		state.branchSha256,
		createHash("sha256").update(branch).digest("hex"),
	);
	assert.equal(state.sourceSha, sha);
});
