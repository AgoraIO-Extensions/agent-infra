import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import {
	copyHistory,
	type Kubectl,
	type RetainedObject,
	type Target,
} from "./copy-helm-history.ts";

class OwnershipError extends Error {}
function check(value: unknown, message: string): asserts value {
	if (!value) throw new OwnershipError(message);
}
type Resource = Pick<RetainedObject, "resource" | "namespace" | "name">;
type Entry = Resource & { uid: string; owner: string };
type Plan = { target: Target; historySha256: string; objects: Entry[] };
const sha = (plan: Plan) =>
	createHash("sha256").update(JSON.stringify(plan)).digest("hex");
const key = (item: Resource) =>
	JSON.stringify([item.resource, item.namespace, item.name]);
const args = (object: Resource) =>
	object.namespace ? ["-n", object.namespace] : [];
const helmNamespace = "/metadata/annotations/meta.helm.sh~1release-namespace";

function metadata(kubectl: Kubectl, object: Resource) {
	// Project just ownership and preconditions, including when the object is a Secret.
	const fields = [
		"{{.metadata.uid}}",
		"{{.metadata.resourceVersion}}",
		'{{with .metadata.labels}}{{or (index . "app.kubernetes.io/managed-by") ""}}{{end}}',
		'{{with .metadata.annotations}}{{or (index . "meta.helm.sh/release-name") ""}}{{end}}',
		'{{with .metadata.annotations}}{{or (index . "meta.helm.sh/release-namespace") ""}}{{end}}',
		"{{if .metadata.deletionTimestamp}}deleting{{end}}",
	];
	const format = fields.join("|");
	const text = kubectl([
		...args(object),
		"get",
		object.resource + "/" + object.name,
		"--ignore-not-found",
		"-o",
		"go-template=" + format,
	]);
	if (!text) return undefined;
	const parts = text.split("|");
	check(
		parts.length === 6 && parts[0] && parts[1] && !parts[5],
		"OBJECT_UNAVAILABLE",
	);
	return {
		uid: parts[0],
		rv: parts[1],
		manager: parts[2],
		release: parts[3],
		owner: parts[4] ?? "",
	};
}

export function planOwnership(kubectl: Kubectl, target: Target): Plan {
	const resources = new Map<
		string,
		{ resource: Resource; activeManifest: boolean }
	>();
	const copied = copyHistory(
		kubectl,
		target,
		undefined,
		({ hook, deployed, ...resource }) => {
			const id = key(resource);
			resources.set(id, {
				resource,
				activeManifest:
					(!hook && deployed) || resources.get(id)?.activeManifest === true,
			});
		},
	);
	check(
		copied.remaining === 0 &&
			copied.revisions.some((r) => r.status === "deployed"),
		"COPY_HISTORY_FIRST",
	);
	const objects: Entry[] = [];
	for (const [, { resource, activeManifest }] of [...resources.entries()].sort(
		([a], [b]) => a.localeCompare(b),
	)) {
		check(
			!resource.namespace || resource.namespace === target.workloadNamespace,
			"UNEXPECTED_OBJECT_NAMESPACE",
		);
		const meta = metadata(kubectl, resource);
		if (!meta) continue;
		const owned =
			meta.manager === "Helm" &&
			meta.release === target.release &&
			(meta.owner === target.workloadNamespace ||
				meta.owner === target.historyNamespace);
		if (owned) objects.push({ ...resource, uid: meta.uid, owner: meta.owner });
		else check(!activeManifest, "ACTIVE_OBJECT_OWNERSHIP_CONFLICT");
	}
	return { target, historySha256: copied.planSha256, objects };
}

/** Resume either direction against the same pre-cutover inventory and original UID/ownership. */
export function setOwnership(
	kubectl: Kubectl,
	target: Target,
	plan: Plan,
	digest: string,
	restore: boolean,
) {
	check(
		sha(plan) === digest &&
			JSON.stringify(plan.target) === JSON.stringify(target),
		"PLAN_CHANGED",
	);
	check(
		Array.isArray(plan.objects) &&
			plan.objects.every(
				(obj) =>
					obj.owner === target.workloadNamespace ||
					obj.owner === target.historyNamespace,
			),
		"INVALID_ORIGINAL_OWNER",
	);
	function inventory() {
		const live = planOwnership(kubectl, target);
		check(
			live.historySha256 === plan.historySha256 &&
				live.objects.length === plan.objects.length,
			"INVENTORY_CHANGED",
		);
		for (const [i, object] of plan.objects.entries()) {
			const now = live.objects[i];
			check(
				now &&
					key(object) === key(now) &&
					now.uid === object.uid &&
					(now.owner === object.owner || now.owner === target.historyNamespace),
				"OBJECT_CHANGED",
			);
		}
		return live.objects;
	}
	const before = inventory();
	let changed = 0;
	for (const [i, object] of plan.objects.entries()) {
		const desired = restore ? object.owner : target.historyNamespace;
		if (before[i]?.owner === desired) continue;
		const current = metadata(kubectl, object);
		check(
			current?.uid === object.uid &&
				current.manager === "Helm" &&
				current.release === target.release &&
				(current.owner === object.owner ||
					current.owner === target.historyNamespace),
			"OBJECT_CHANGED",
		);
		if (current.owner === desired) continue;
		const patch = [
			{ op: "test", path: "/metadata/uid", value: current.uid },
			{ op: "test", path: "/metadata/resourceVersion", value: current.rv },
			{ op: "test", path: helmNamespace, value: current.owner },
			{ op: "replace", path: helmNamespace, value: desired },
		];
		kubectl([
			...args(object),
			"patch",
			object.resource + "/" + object.name,
			"--type=json",
			"-p",
			JSON.stringify(patch),
			"-o",
			"name",
		]);
		const updated = metadata(kubectl, object);
		check(
			updated?.uid === current.uid && updated.owner === desired,
			"OBJECT_READBACK_CHANGED",
		);
		changed++;
	}
	const final = inventory();
	check(
		final.every(
			(obj, i) =>
				obj.owner ===
				(restore ? plan.objects[i]?.owner : target.historyNamespace),
		),
		"OWNERSHIP_READBACK_CHANGED",
	);
	return { planSha256: digest, objects: final.length, changed };
}

if (
	process.argv[1] &&
	import.meta.url === pathToFileURL(process.argv[1]).href
) {
	try {
		const { values } = parseArgs({
			options: {
				kubeconfig: { type: "string" },
				release: { type: "string" },
				"workload-namespace": { type: "string" },
				"history-namespace": { type: "string" },
				"platform-session-placement": { type: "boolean" },
				plan: { type: "string" },
				apply: { type: "string" },
				restore: { type: "string" },
			},
		});
		const {
			kubeconfig,
			release,
			"workload-namespace": workloadNamespace,
			"history-namespace": historyNamespace,
			plan: file,
			apply,
			restore,
		} = values;
		check(
			kubeconfig &&
				isAbsolute(kubeconfig) &&
				release &&
				workloadNamespace &&
				historyNamespace &&
				file &&
				!(apply !== undefined && restore !== undefined),
			"INVALID_ARGUMENTS",
		);
		const target: Target = {
			release,
			workloadNamespace,
			historyNamespace,
			...(values["platform-session-placement"]
				? { platformSessionPlacement: true }
				: {}),
		};
		const kubectl: Kubectl = (argv, input) => {
			const result = spawnSync(
				"kubectl",
				["--kubeconfig", kubeconfig, "--request-timeout=30s", ...argv],
				{ input, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
			);
			check(result.status === 0, "KUBECTL_REQUEST_FAILED");
			return result.stdout;
		};
		const digest = apply ?? restore;
		if (digest === undefined) {
			const plan = planOwnership(kubectl, target);
			writeFileSync(file, JSON.stringify(plan) + "\n", {
				mode: 0o600,
				flag: "wx",
			});
			console.log(
				JSON.stringify({ planSha256: sha(plan), objects: plan.objects.length }),
			);
		} else {
			check(/^[a-f0-9]{64}$/.test(digest), "INVALID_PLAN_DIGEST");
			console.log(
				JSON.stringify(
					setOwnership(
						kubectl,
						target,
						JSON.parse(readFileSync(file, "utf8")),
						digest,
						restore !== undefined,
					),
				),
			);
		}
	} catch (error) {
		console.error(
			error instanceof OwnershipError
				? error.message
				: "HELM_OWNERSHIP_INSPECTION_FAILED",
		);
		process.exitCode = 1;
	}
}
