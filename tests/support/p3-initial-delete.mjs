import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
	cpSync,
	existsSync,
	mkdirSync,
	readFileSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { main as probe } from "../../deploy/ack/networkpolicy-probe.mjs";

const namespace = "agent-infra-preview-p3";
const resources = {
	deployment: ["apis/apps/v1", "deployments"],
	networkpolicy: ["apis/networking.k8s.io/v1", "networkpolicies"],
	pod: ["api/v1", "pods"],
};
const replacement = "55555555-0000-4000-8000-000000000005";

// Apply the preconditions at API acceptance, after the last client GET.
export function initialApi({ objects, state, kubectl }) {
	state.deletes = [];
	return (args, body) => {
		const [verb, kind, name] = args;
		if (verb === "delete") {
			state.deletes.push({ args, body });
			assert.deepEqual(args, ["delete", "--raw", name, "-f", "-"]);
			const target = [...objects].find(([key, item]) => {
				const [base, plural] = resources[key.split("/")[0]] ?? [];
				return (
					name ===
					"/" +
						base +
						"/namespaces/" +
						namespace +
						"/" +
						plural +
						"/" +
						item.metadata.name
				);
			});
			assert(target);
			const [key, item] = target;
			const { uid } = item.metadata;
			assert.deepEqual(JSON.parse(body), {
				apiVersion: "v1",
				kind: "DeleteOptions",
				propagationPolicy: "Foreground",
				preconditions: { uid, resourceVersion: "41" },
			});
			state.beforeAccept?.(item);
			if (item.metadata.uid !== uid) throw Error("Conflict");
			kubectl(["delete", ...key.split("/")]);
			state.afterAccept?.();
			return JSON.stringify({ kind: "Status", status: "Success" });
		}
		if (
			verb === "get" &&
			kind === "replicasets" &&
			name === "--field-selector"
		) {
			const match = /^metadata\.name=([a-z0-9-]+)$/u.exec(args[3]);
			assert(match);
			assert.deepEqual(args.slice(4), ["--chunk-size=0", "-o", "json"]);
			const item = objects.get("replicaset/" + match[1]);
			if (item) assert.equal(item.metadata.namespace, namespace);
			return JSON.stringify({
				apiVersion: "v1",
				kind: "List",
				metadata: {},
				items: item ? [item] : [],
			});
		}
		if (args.includes("--ignore-not-found") && resources[kind]) {
			if (!objects.has(kind + "/" + name)) return "";
			const live = JSON.parse(kubectl(args));
			live.metadata.resourceVersion = "41";
			return JSON.stringify(live);
		}
		return kubectl(args);
	};
}

export async function checkInitialDeletes({
	root,
	dir,
	world,
	io,
	step,
	args,
	name,
}) {
	const switching = step !== "cleanup";
	const run = JSON.parse(readFileSync(join(dir, "run.json")));
	const target = name ?? run.nodes[0].names.target;
	const key = (switching ? "networkpolicy/" : "deployment/") + target;
	const snapshot = structuredClone(world.objects);
	const state = world.state;
	const count = state.deletes.length;
	const branch = (mode) => {
		const copy = join(root, step + "-" + mode);
		// Recursive copies can otherwise create a 0755 root on macOS.
		mkdirSync(copy, { mode: 0o700 });
		cpSync(dir, copy, { recursive: true });
		return copy;
	};
	for (const mode of ["conflict", "disconnected", "lost-response"]) {
		const copy = branch(mode);
		const issue = () =>
			probe(
				[
					switching ? "retire-policy" : "cleanup",
					"--dir",
					copy,
					...(args ?? []),
				],
				io,
			);
		state.beforeAccept = (item) => {
			assert.equal(item.metadata.name, target);
			if (mode === "conflict") item.metadata.uid = replacement;
			if (mode === "disconnected") throw Error("transport unavailable");
		};
		if (mode === "lost-response")
			state.afterAccept = () => {
				throw Error("response lost");
			};
		try {
			await assert.rejects(
				issue,
				mode === "conflict"
					? /CLEANUP_UID_CHANGED/
					: /PROBE_DELETE_UNCONFIRMED/,
			);
			assert.equal(
				world.objects.get(key)?.metadata.uid,
				mode === "conflict"
					? replacement
					: mode === "lost-response"
						? undefined
						: snapshot.get(key).metadata.uid,
			);
			assert(!existsSync(join(copy, "cleanup-receipt.json")));
			assert.equal(state.deletes.length, count + 1);
			// Even on re-entry with the same labels and name the replacement
			// must not receive a second request.
			if (mode === "lost-response") {
				const next = structuredClone(snapshot.get(key));
				next.metadata.uid = replacement;
				world.objects.set(key, next);
			}
			await assert.rejects(
				issue,
				/CLEANUP_UID_CHANGED|PROBE_DELETE_UNCONFIRMED/,
			);
			assert.equal(state.deletes.length, count + 1);
		} finally {
			delete state.beforeAccept;
			delete state.afterAccept;
			state.deletes.length = count;
			for (const [id, value] of structuredClone(snapshot))
				world.objects.set(id, value);
		}
	}
	if (switching) return;
	// The CLI must pass DeleteOptions to the executable's stdin. Exercise
	// interrupted cleanup without completed samples or an available draft.
	const copy = join(root, "abort-transport");
	cpSync(join(dir, "run.json"), join(copy, "run.json"));
	const bin = join(root, "receive-kubectl");
	const pod = world.objects.get("pod/" + run.nodes[0].names.sourceOther);
	const file = join(root, "transport.json");
	writeFileSync(file, JSON.stringify({ pod, deletes: [] }));
	writeFileSync(
		bin,
		"#!" +
			process.execPath +
			"\n" +
			`
		const fs = require("node:fs"), path = process.env.STATE;
		const state = JSON.parse(fs.readFileSync(path));
		const [timeout, flag, ns, verb, resource, name, ...rest] = process.argv.slice(2);
		if (flag !== "--namespace" || ns !== ${JSON.stringify(namespace)}) process.exit(1);
		if (verb === "delete") {
			state.deletes.push({ resource, name, rest, body: JSON.parse(fs.readFileSync(0)) });
			if (process.env.MODE === "conflict") state.pod.metadata.uid = ${JSON.stringify(replacement)};
			else state.pod = null;
			fs.writeFileSync(path, JSON.stringify(state));
			process.exit(1); // committed before loss of acknowledgement
		}
		if (verb !== "get") process.exit(1);
		if (resource === "namespace") console.log(JSON.stringify({metadata:{name,uid:name === "kube-system" ? ${JSON.stringify(run.initialTarget.clusterUid)} : ${JSON.stringify(run.initialTarget.namespace.uid)}}}));
		else if (name === "-l") console.log(JSON.stringify({items: resource === "pods" && state.pod ? [state.pod] : []}));
		else if (state.pod) {
			state.pod.metadata.resourceVersion = "73";
			console.log(JSON.stringify(state.pod));
		} else {
			state.readback = name;
			fs.writeFileSync(path, JSON.stringify(state));
		}
	`,
		{ mode: 0o700 },
	);
	const cli = (mode, from = copy) =>
		execFileSync(
			process.execPath,
			["deploy/ack/networkpolicy-probe.mjs", "cleanup", "--dir", from],
			{
				env: {
					ACK_NAMESPACE: namespace,
					KUBECTL_BIN: bin,
					STATE: file,
					MODE: mode,
				},
				stdio: "pipe",
			},
		);
	assert.throws(
		() => cli("lost-response"),
		(error) => JSON.parse(error.stderr).code === "PROBE_DELETE_UNCONFIRMED",
	);
	assert(!existsSync(join(copy, "cleanup-receipt.json")));
	const { deletes, readback } = JSON.parse(readFileSync(file));
	assert.equal(readback, pod.metadata.name);
	assert.deepEqual(deletes, [
		{
			resource: "--raw",
			name: "/api/v1/namespaces/" + namespace + "/pods/" + pod.metadata.name,
			rest: ["-f", "-"],
			body: {
				apiVersion: "v1",
				kind: "DeleteOptions",
				propagationPolicy: "Foreground",
				preconditions: { uid: pod.metadata.uid, resourceVersion: "73" },
			},
		},
	]);
	// An unmeasured Pod in an aborted run is pinned by the original list
	// and protected by the same one-shot intent even without a results file.
	writeFileSync(
		file,
		JSON.stringify({
			pod: { ...pod, metadata: { ...pod.metadata, uid: replacement } },
			deletes,
		}),
	);
	assert.throws(
		() => cli("conflict"),
		(error) => JSON.parse(error.stderr).code === "PROBE_DELETE_UNCONFIRMED",
	);
	assert.deepEqual(JSON.parse(readFileSync(file)).deletes, deletes);
	const race = join(root, "abort-conflict");
	cpSync(join(dir, "run.json"), join(race, "run.json"));
	writeFileSync(file, JSON.stringify({ pod, deletes: [] }));
	assert.throws(
		() => cli("conflict", race),
		(error) => JSON.parse(error.stderr).code === "CLEANUP_UID_CHANGED",
	);
	const refused = JSON.parse(readFileSync(file));
	assert.equal(refused.pod.metadata.uid, replacement);
	assert.deepEqual(refused.deletes, deletes);
	assert(!existsSync(join(race, "cleanup-receipt.json")));
}
