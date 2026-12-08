import assert from "node:assert/strict";
import {
	appendFileSync,
	mkdirSync,
	readFileSync,
	writeFileSync,
} from "node:fs";
import { registerHooks, syncBuiltinESMExports } from "node:module";
import { join } from "node:path";

export function servePreviewRecovery(path) {
	const fixture = JSON.parse(readFileSync(path));
	const {
		live,
		marker,
		installation,
		input,
		github,
		mode,
		listKinds,
		branch,
		candidate,
		principal,
	} = fixture;
	const trace = (value) =>
		appendFileSync(path + ".trace", JSON.stringify(value) + "\n");
	const ns = live.metadata.name;
	const key = "agent-infra.agora.io/";
	const namespacePath = "/api/v1/namespaces/" + ns;
	let admissions = 0;
	let uncertain = false;

	function kubectl(args, stdin) {
		const flags = new Set(["--kubeconfig", "-n"]);
		const position = args.findIndex(
			(arg, index) => !arg.startsWith("-") && !flags.has(args[index - 1]),
		);
		const [operation, kind, name] = args.slice(position);
		trace({ operation, kind, name });
		if (operation === "auth") {
			return kind === "whoami"
				? { status: { userInfo: { username: principal } } }
				: "yes";
		}
		if (operation === "get" && kind === "--raw") {
			if (name === "/api/v1/namespaces/kube-system") {
				admissions++;
				if (admissions === 2 && mode === "late-marker")
					marker.metadata.resourceVersion = "124";
				return {
					kind: "Namespace",
					metadata: { name: "kube-system", uid: fixture.clusterUid },
				};
			}
			if (name === namespacePath) return live;
			if (name === namespacePath + "/secrets/preview-slot-status")
				return marker;
			if (name.endsWith("/status")) {
				return {
					metadata: {
						name: name.split("/").at(-2),
						namespace: ns,
						generation: 1,
					},
					spec: { replicas: 1 },
					status: { readyReplicas: 1, observedGeneration: 1 },
				};
			}
			const resource = name.split("/").at(-1);
			assert(listKinds[resource]);
			const items = resource === "secrets" ? [marker, installation] : [];
			if (
				resource === "persistentvolumeclaims" &&
				(mode === "occupied" || (mode === "late-pvc" && admissions === 2))
			) {
				items.push({ metadata: { name: "held", namespace: ns } });
			}
			return {
				kind: listKinds[resource] + "List",
				metadata: { resourceVersion: "1000" },
				items,
			};
		}
		if (operation === "get") {
			const output = args[args.indexOf("-o") + 1];
			if (kind === "namespace" && name === "kube-system") {
				return output.startsWith("jsonpath")
					? fixture.clusterUid
					: { metadata: { uid: fixture.clusterUid } };
			}
			if (kind === "namespace" && name === ns) {
				if (uncertain && mode === "lost-unreadable")
					throw new Error("read failed");
				return output.startsWith("jsonpath") ? live.metadata.uid : live;
			}
			if (name === "p2-deploy-input") return input;
			if (name === "preview-slot-status") return marker;
			if (name === "preview-installation-material") return installation;
			if (args.includes("--ignore-not-found") || kind === "secrets") return "";
		}
		if (operation === "patch" && kind === "namespace") {
			assert.equal(name, ns);
			const patch = JSON.parse(args[args.indexOf("-p") + 1]);
			const metadata = live.metadata;
			assert.deepEqual(patch.slice(0, 2), [
				{ op: "test", path: "/metadata/uid", value: metadata.uid },
				{
					op: "test",
					path: "/metadata/resourceVersion",
					value: metadata.resourceVersion,
				},
			]);
			const hold = !patch.some((change) =>
				change.path.startsWith("/metadata/labels/"),
			);
			trace({
				fence: hold ? "hold" : "ready",
				uid: metadata.uid,
				version: metadata.resourceVersion,
			});
			for (const change of patch.slice(2)) {
				const [field, label] = change.path
					.slice("/metadata/".length)
					.split("/");
				if (label) metadata[field][label.replace("~1", "/")] = change.value;
				else metadata[field] = change.value;
			}
			metadata.resourceVersion = String(Number(metadata.resourceVersion) + 1);
			if (hold && mode.startsWith("lost-")) {
				if (mode === "lost-mismatch")
					metadata.annotations[key + "unexpected"] = "stale";
				uncertain = true;
				throw new Error("response lost");
			}
			return "namespace/" + ns;
		}
		if (operation === "create" && args.includes("--dry-run=client"))
			return JSON.parse(stdin);
		if (operation === "apply") return "applied";
		if (operation === "create" && args.includes(ns + "-logs"))
			return "log-secret";
		throw new Error("Unexpected kubectl " + args.join(" "));
	}

	const child = process.getBuiltinModule("node:child_process");
	const { execFileSync, spawnSync } = child;
	function run(tool, args, options, fallback) {
		let value;
		if (tool === "kubectl") value = kubectl(args, options.input);
		else if (tool === "helm") {
			assert(args.includes("list"));
			value = [];
		} else if (tool === "gh") {
			const route = args.at(-1).split("/agent-infra/").at(-1);
			trace({ github: route });
			assert(Object.hasOwn(github, route), route);
			value = route.endsWith("/zip")
				? Buffer.from(github[route], "base64")
				: github[route];
		} else if (tool === "pnpm") value = "";
		else {
			assert(
				tool === "unzip" || (tool === "git" && args[0] === "check-ref-format"),
				tool + " " + args.join(" "),
			);
			return fallback();
		}
		const buffer = Buffer.isBuffer(value)
			? value
			: Buffer.from(typeof value === "string" ? value : JSON.stringify(value));
		return options.encoding ? buffer.toString(options.encoding) : buffer;
	}
	child.execFileSync = (tool, args, options = {}) =>
		run(tool, args, options, () => execFileSync(tool, args, options));
	child.spawnSync = (tool, args, options = {}) => {
		try {
			const result = run(tool, args, options, () =>
				spawnSync(tool, args, options),
			);
			return result?.status !== undefined
				? result
				: { stdout: result, status: 0 };
		} catch (error) {
			trace({ toolError: error.message });
			return { stdout: "", stderr: error.message, status: 1 };
		}
	};
	syncBuiltinESMExports();

	const stubs = {
		"./source-checkout.ts": `export { checkoutSource } from "${import.meta.url}";`,
		"./preview-deploy-materials.ts":
			"export const projectPreviewDeployMaterials = () => () => {};",
		"./preview-platform-access.ts":
			"export const verifyPreviewPlatformAccess = () => false;",
		"./preview-certificate.ts":
			"export const runPreviewCertificate = () => {};",
	};
	registerHooks({
		resolve(specifier, context, next) {
			return Object.hasOwn(stubs, specifier)
				? next(
						"data:text/javascript," + encodeURIComponent(stubs[specifier]),
						context,
					)
				: next(specifier, context);
		},
	});

	return {
		checkout(dir) {
			const ack = join(dir, "deploy", "ack");
			mkdirSync(ack, { recursive: true });
			writeFileSync(
				join(ack, "preview-material.ts"),
				"export const verifyPreviewSlotMaterial = () => {}, verifyPreviewMaterialProjection = () => ({});",
			);
			writeFileSync(
				join(ack, "preview-registry-pull.ts"),
				"export const verifyPreviewPullImages = () => {};",
			);
			writeFileSync(
				join(ack, "preview-helm-write.ts"),
				`export { applyPreviewHelm } from "${import.meta.url}";`,
			);
		},
		helm({ recovery, namespaceUid, env }) {
			trace({ helm: recovery, namespaceUid, marker: marker.data });
			assert.equal(namespaceUid, live.metadata.uid);
			marker.metadata.resourceVersion = "125";
			const published = {
				state: "deployed",
				revision: "1",
				slot: "p2",
				namespaceUid,
				branch,
				sourceSha: candidate,
				runId: env.GITHUB_RUN_ID,
				attempt: env.GITHUB_RUN_ATTEMPT,
			};
			marker.data = Object.fromEntries(
				Object.entries(published).map(([name, val]) => [
					name,
					Buffer.from(val).toString("base64"),
				]),
			);
			return { revision: 1 };
		},
	};
}

let tools;
export function installPreviewRecoveryFixture(path) {
	tools = servePreviewRecovery(path);
}
export function checkoutSource(_sha, dir) {
	tools.checkout(dir);
}
export function applyPreviewHelm(options) {
	return tools.helm(options);
}
