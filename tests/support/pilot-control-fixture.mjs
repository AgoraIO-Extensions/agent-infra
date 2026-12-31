import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { attach, mount } from "./pilot-control-boundary.mjs";
import { oldBoundary, originFor } from "./pilot-cutover-fixture.mjs";

const { pilotDigest, pilotNamespace } = await import(
	"../../deploy/ack/pilot-version.ts"
);
const { approvalName, journalName } = await import(
	"../../deploy/ack/runners/pilot-control.ts"
);

const operation = "11111111-1111-4111-8111-111111111111";
const change = "22222222-1111-4111-8111-111111111111";
const version = `pv1-${"2".repeat(32)}`;
const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64");
export function fixture(t) {
	// Only the synthetic control client gets an isolated process environment.
	// The CI harness may set either key. The production guard is tested below
	// with each key deliberately reintroduced.
	const inherited = process.env;
	process.env = { PATH: inherited.PATH };
	t.after(() => {
		process.env = inherited;
	});

	const directory = realpathSync(mkdtempSync(join(tmpdir(), "pilot-owner-")));
	process.env.HOME = directory;
	t.after(() => {
		rmSync(directory, { recursive: true, force: true });
	});
	mkdirSync(join(directory, "independent"));
	const subjects = {
		custodian: "reviewer",
		installer: "executor",
		writer: "maintainer",
		observer: "temporary",
	};
	const groups = Object.fromEntries(
		Object.keys(subjects).map((key) => [key, ["system:authenticated"]]),
	);
	const control = {
		subjects,
		groups,
		clusterUid: "cluster",
		namespaceUid: "material",
		installation: "install",
		server: "https://control.invalid",
		caSha256: pilotDigest("synthetic ca"),
		kubectlSha256: pilotDigest("synthetic kubectl"),
		approvalUid: "approval",
		journalUid: "journal",
	};
	mount("control.json", control);
	mount("token", "synthetic-control");
	mount("client.json", {
		apiVersion: "v1",
		kind: "Config",
		"current-context": "control",
		clusters: [
			{
				name: "control",
				cluster: {
					server: control.server,
					"certificate-authority-data":
						Buffer.from("synthetic ca").toString("base64"),
				},
			},
		],
		contexts: [
			{ name: "control", context: { cluster: "control", user: "control" } },
		],
		users: [
			{
				name: "control",
				user: { tokenFile: "/etc/agent-infra/pilot-control/token" },
			},
		],
	});
	mount("custody.json", { directory });
	const base = {
		clusterUid: "cluster",
		namespaceUid: "material",
		installation: "install",
		custodian: "reviewer",
	};
	const obj = (name, uid, doc) => ({
		apiVersion: "v1",
		kind: "Secret",
		metadata: { namespace: pilotNamespace, name, uid, resourceVersion: "10" },
		type: "Opaque",
		data: { record: encode(doc) },
	});
	const approval = { ...base, approvals: [] };
	const old = {
		version: `pv1-${"1".repeat(32)}`,
		operation: "33333333-1111-4111-8111-111111111111",
	};
	const one = JSON.stringify({
		sequence: 1,
		sha256: "0".repeat(64),
		event: { ...old, state: "reserved" },
	});
	const two = JSON.stringify({
		sequence: 2,
		sha256: pilotDigest(one),
		event: { ...old, state: "void" },
	});
	const tip = { sequence: 2, sha256: pilotDigest(two) };
	const boundary = oldBoundary(control);
	const origin = originFor(control, boundary, tip);
	const journal = { ...base, ...tip, origin, events: [one, two] };
	mount("control.json", control);
	const objects = {
		[approvalName]: obj(approvalName, "approval", approval),
		[journalName]: obj(journalName, "journal", journal),
	};
	const state = { objects, role: "custodian", attempts: 0, control };
	attach(state);
	const window = { notBefore: Date.now() - 10000, expires: Date.now() + 60000 };
	const item = {
		operation,
		version,
		...window,
		state: "reserved",
		permissions: [
			{ action: "reserved", role: "writer", records: {} },
			{ action: "status", role: "writer", records: {} },
		],
	};
	const proposal = {
		kind: "reserve",
		operation,
		change,
		installation: "install",
		...window,
		uid: "approval",
		resourceVersion: "10",
		previousSha256: pilotDigest(JSON.stringify(approval)),
		nextSha256: pilotDigest(JSON.stringify({ ...approval, approvals: [item] })),
		approval: item,
	};
	mount(`${change}.change.json`, proposal);
	return {
		state,
		item,
		objects,
		tip,
		proposal,
		control,
		journal,
		approval,
		boundary,
	};
}
