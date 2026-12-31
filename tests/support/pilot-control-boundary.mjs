// Replace OS and API calls only. All authorization, framing, comparison,
// action selection and error handling run in the installed software.
import assert from "node:assert/strict";
import cp from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { openedRoot } from "./pilot-authority-fs.mjs";

let context;
const realpath = fs.realpathSync;
const stat = fs.lstatSync;
const read = fs.readFileSync;
const execute = cp.execFileSync;
const tool = "/usr/local/bin/kubectl";
const brew = "/opt/homebrew/bin/kubectl";
const cellar = "/opt/homebrew/Cellar/kubernetes-cli/1.33.4/bin/kubectl";
fs.realpathSync = Object.assign(
	(file, ...args) =>
		file === brew ? cellar : file === tool ? file : realpath(file, ...args),
	{ native: realpath.native },
);
fs.lstatSync = (file, ...args) =>
	file === tool || file === cellar
		? { uid: 0, isFile: () => true, mode: 0o755 }
		: stat(file, ...args);
fs.readFileSync = (file, ...args) =>
	file === tool || file === cellar
		? context?.native
			? read(context.native)
			: Buffer.from("synthetic kubectl")
		: read(file, ...args);
cp.execFileSync = (bin, inputArgs, opts) => {
	let args = inputArgs;
	if (bin !== tool && bin !== cellar) return execute(bin, args, opts);
	if (args[2] === "--context") {
		assert.equal(args[1], process.env.AGENT_INFRA_KUBECONFIG);
		if (context.brew) assert.equal(bin, cellar);
		assert.equal(args[4], "--request-timeout=15s");
		if (context.native) return execute(context.native, args, opts);
		if (context.toolError)
			throw Object.assign(Error("launch"), { code: context.toolError });
		if (args[5] === "version")
			return JSON.stringify({
				clientVersion: { gitVersion: context.gitVersion ?? "v1.33.4" },
			});
		args = args.slice(2);
	} else
		assert.deepEqual(
			[bin, ...args.slice(0, 3)],
			[
				tool,
				"--kubeconfig",
				join(openedRoot(), "client.json"),
				"--request-timeout=15s",
			],
		);
	const state = context;
	const [command, resource, name] = args.slice(3);
	const { role, control, objects } = state;
	if (command === "auth")
		return JSON.stringify({
			apiVersion: "authentication.k8s.io/v1",
			kind: "SelfSubjectReview",
			status: {
				userInfo: state.manager ?? {
					username: control.subjects[role],
					groups: control.groups[role],
				},
			},
		});
	if (state.override) {
		const result = state.override(
			command,
			resource,
			name,
			args.slice(3),
			opts.input,
		);
		if (result !== undefined)
			return typeof result === "string" ? result : JSON.stringify(result);
	}
	if (command === "get" && resource === "namespace")
		return JSON.stringify({
			metadata: {
				name,
				uid: name === "kube-system" ? control.clusterUid : control.namespaceUid,
			},
		});
	if (
		command === "create" &&
		resource === "--raw" &&
		name.endsWith("selfsubjectaccessreviews")
	) {
		const review = JSON.parse(opts.input);
		const a = review.spec.resourceAttributes;
		const allowed =
			state.wide ||
			(a.resource === "secrets" &&
				(a.verb === "get" || (role === "custodian" && a.verb === "update"))) ||
			(a.resource === "leases" && role === "installer" && a.verb === "update");
		return JSON.stringify({ ...review, status: { allowed } });
	}
	if (command === "get" && resource === "secret") {
		if (state.down || !objects[name]) throw Error("synthetic-private");
		return JSON.stringify(objects[name]);
	}
	if (command === "replace") {
		const incoming = JSON.parse(opts.input);
		const { metadata } = incoming;
		const existing = objects[metadata.name];
		assert.equal(role, "custodian");
		assert.deepEqual(metadata, existing.metadata);
		state.attempts++;
		if (state.mode === "before") throw Error("synthetic-private");
		incoming.metadata.resourceVersion = String(
			Number(existing.metadata.resourceVersion) + 1,
		);
		objects[metadata.name] = incoming;
		if (state.mode === "lost") throw Error("synthetic-private");
		return JSON.stringify(incoming);
	}
	return JSON.stringify(
		state.api(command, resource, name, args.slice(3), opts.input),
	);
};
syncBuiltinESMExports();
export function attach(state) {
	context = state;
}
export function mount(name, value) {
	fs.writeFileSync(
		join(process.env.HOME, "independent", name),
		JSON.stringify(value),
		{ mode: 0o600 },
	);
}
