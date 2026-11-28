import assert from "node:assert/strict";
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
import { main } from "../deploy/ack/preview-status.ts";

const ns = "agent-infra-preview-p1";
const sha = "a".repeat(40);
const createdAt = "2026-11-28T01:02:03Z";
const namespace = {
	metadata: {
		name: ns,
		uid: "ns-id",
		creationTimestamp: createdAt,
		labels: { "agent-infra.agora.io/environment": "p1" },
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
	},
};
const names = [
	"agent-infra-api",
	"agent-infra-worker",
	"agent-infra-web",
	"agent-infra-directory",
	"agent-infra-postgres",
];
function run(t, state) {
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
if (req.startsWith("namespace ${ns} ")) data=state.namespace;
else if (req.includes("secret preview-slot-status")) {
  data=state.secret; if (state.nextSecret) {state.secret=state.nextSecret; delete state.nextSecret;fs.writeFileSync(file, JSON.stringify(state));}
} else if (req.startsWith("--raw /apis/apps/v1/namespaces/${ns}/")) {
 const [,kind,name]=req.match(/(deployments|statefulsets)\\/([^/]+)\\/status$/) || [];
 if (!state.names.includes(name)) process.exit(8);
 data={metadata:{name,namespace:"${ns}",generation:2},spec:{replicas:2},status:{observedGeneration:2,readyReplicas:1},internal:"PRIVATE-CANARY"};
} else process.exit(9);
if (data === "forbidden") {console.error("PRIVATE-CANARY"); process.exit(1);}
if (data) console.log(JSON.stringify(data));
`,
	);
	chmodSync(bin, 0o755);
	const result = main("status", {
		...process.env,
		PATH: dir + ":" + process.env.PATH,
		RUNNER_TEMP: dir,
		KUBERNETES_OIDC_AUDIENCE: "test-audience",
	});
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
test("status reports the deployed source, active revision and live ready replica counts without raw data", (t) => {
	const { result, calls } = run(t, { namespace, secret, names });
	assert.deepEqual(result, {
		slot: "p1",
		state: "deployed",
		branch: "codex/topic",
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
