import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { isAbsolute } from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { gunzipSync, gzipSync } from "node:zlib";
import { isMap, isScalar, parseAllDocuments } from "yaml";

class CopyError extends Error {}

function requireValue(value: unknown, code: string): asserts value {
	if (!value) throw new CopyError(code);
}

interface Secret {
	apiVersion: string;
	kind: string;
	type: string;
	immutable?: boolean;
	metadata: {
		name: string;
		namespace: string;
		labels: Record<string, string>;
		annotations?: Record<string, string>;
		uid?: string;
		resourceVersion?: string;
		deletionTimestamp?: string;
	};
	data: { release: string };
}

export type Kubectl = (args: string[], input?: string) => string;

export type Target = {
	release: string;
	workloadNamespace: string;
	historyNamespace: string;
	platformSessionPlacement?: true;
};

export type RetainedObject = {
	resource: string;
	namespace: string;
	name: string;
	hook: boolean;
	deployed: boolean;
};

type VisitObject = (object: RetainedObject) => void;

const digest = (value: string) =>
	createHash("sha256").update(value).digest("hex");
const helmType = "helm.sh/release.v1";
const ownership = "meta.helm.sh/release-namespace";

export function decodeHelmRelease(encoded: string) {
	const packed = Buffer.from(
		Buffer.from(encoded, "base64").toString("ascii"),
		"base64",
	);
	const json =
		packed[0] === 0x1f && packed[1] === 0x8b ? gunzipSync(packed) : packed;
	// Node 24 provides the original token. Preserve numeric values outside JS precision
	// in stored chart values and other opaque release fields.
	return JSON.parse(
		json.toString("utf8"),
		(_key, value, context?: { source: string }) => {
			if (typeof value !== "number") return value;
			requireValue(context, "NODE_24_REQUIRED");
			if (Number.isSafeInteger(value) && String(value) === context.source)
				return value;
			return (JSON as JSON & { rawJSON(source: string): object }).rawJSON(
				context.source,
			);
		},
	);
}

function labels(metadata: Secret["metadata"]) {
	return Object.entries(metadata.labels ?? {}).sort(([a], [b]) =>
		a.localeCompare(b),
	);
}

// Use API discovery for the kinds actually stored, including installed CRDs.
function discoverScopes(kubectl: Kubectl) {
	const cache = new Map<
		string,
		Map<string, { namespaced: boolean; resource: string }>
	>();
	return (version: string, kind: string) => {
		requireValue(
			typeof version === "string" &&
				/^[a-z0-9.-]+(?:\/[a-z0-9]+)?$/.test(version),
			"RESOURCE_INVALID",
		);
		let kinds = cache.get(version);
		if (!kinds) {
			const path = version.includes("/") ? "/apis/" : "/api/";
			const list = JSON.parse(kubectl(["get", `--raw=${path}${version}`]));
			requireValue(
				list.groupVersion === version && Array.isArray(list.resources),
				"DISCOVERY_INVALID",
			);
			kinds = new Map();
			for (const resource of list.resources) {
				if (
					!resource.name.includes("/") &&
					typeof resource.namespaced === "boolean"
				) {
					const group = version.includes("/")
						? "." + version.split("/")[0]
						: "";
					kinds.set(resource.kind, {
						namespaced: resource.namespaced,
						resource: resource.name + group,
					});
				}
			}
			cache.set(version, kinds);
		}
		const scoped = kinds.get(kind);
		requireValue(scoped !== undefined, "RESOURCE_SCOPE_UNKNOWN");
		return scoped;
	};
}

const sessionPlacementNames = new Map([
	["MutatingAdmissionPolicy", "agent-infra-session-eci"],
	["MutatingAdmissionPolicyBinding", "agent-infra-session-eci"],
	["ValidatingAdmissionPolicy", "agent-infra-session-network-compute"],
	["ValidatingAdmissionPolicyBinding", "agent-infra-session-network-compute"],
]);

// Confirm the exact API-defaulted specs before omitting platform-owned declarations.
function platformPlacement(kubectl: Kubectl, target: Target) {
	const specs = new Map<string, unknown>();
	const stamps = new Map<string, string>();
	if (target.platformSessionPlacement)
		requireValue(
			target.release === "agent-infra" &&
				target.workloadNamespace === "agent-infra" &&
				target.historyNamespace === "agent-infra-helm-history",
			"PLACEMENT_TARGET_INVALID",
		);
	return {
		stamps,
		omit(
			doc: ReturnType<typeof parseAllDocuments>[number],
			seen: Set<string>,
			hook: boolean,
		) {
			const version = "admissionregistration.k8s.io/v1";
			const kind = doc.get("kind");
			const name = typeof kind === "string" ? sessionPlacementNames.get(kind) : undefined;
			if (
				!target.platformSessionPlacement ||
				typeof kind !== "string" ||
				!name ||
				doc.getIn(["metadata", "name"]) !== name
			)
				return false;
			requireValue(
				doc.get("apiVersion") === version &&
					!hook &&
					!seen.has(kind) &&
					!doc.hasIn(["metadata", "namespace"]) &&
					!doc.hasIn(["metadata", "annotations", "helm.sh/hook"]),
				"PLACEMENT_DECLARATION_INVALID",
			);
			seen.add(kind);
			const spec = doc.get("spec", true);
			requireValue(isMap(spec), "PLACEMENT_DECLARATION_INVALID");
			const declared = spec.toJSON();
			if (specs.has(kind)) {
				requireValue(
					isDeepStrictEqual(specs.get(kind), declared),
					"RETAINED_PLACEMENT_DIFFERS",
				);
				return true;
			}
			const live = JSON.parse(kubectl(["get", kind, name, "-o", "json"]));
			const metadata = live.metadata;
			requireValue(
				live.apiVersion === version &&
					live.kind === kind &&
					metadata?.name === name &&
					metadata.uid &&
					metadata.resourceVersion &&
					!metadata.deletionTimestamp &&
					metadata.labels?.["app.kubernetes.io/managed-by"] === "Helm" &&
					metadata.annotations?.["meta.helm.sh/release-name"] ===
						target.release &&
					metadata.annotations?.[ownership] === target.workloadNamespace,
				"PLACEMENT_OWNER_INVALID",
			);
			const candidate = { apiVersion: version, kind, metadata, spec: declared };
			const checked = JSON.parse(
				kubectl(
					["replace", "--dry-run=server", "-f", "-", "-o", "json"],
					JSON.stringify(candidate),
				),
			);
			requireValue(
				checked.metadata?.uid === metadata.uid &&
					isDeepStrictEqual(checked.spec, live.spec),
				"PLACEMENT_LIVE_DIFFERS",
			);
			specs.set(kind, declared);
			stamps.set(kind, metadata.uid + ":" + digest(JSON.stringify(live.spec)));
			return true;
		},
	};
}

function manifest(
	text: string,
	target: Target,
	scope: ReturnType<typeof discoverScopes>,
	placement: ReturnType<typeof platformPlacement>,
	seen: Set<string>,
	hook: boolean,
	onObject?: (
		identity: Pick<RetainedObject, "resource" | "namespace" | "name">,
	) => void,
) {
	requireValue(typeof text === "string", "MANIFEST_INVALID");
	// Keep untouched documents verbatim. Use the Helm/Kubernetes YAML document separator.
	return text
		.split(/^(?=---(?:[ \t]*(?:#.*)?)?\r?$)/m)
		.map((part) => {
			const [doc, extra] = parseAllDocuments(part, { uniqueKeys: true });
			if (!doc || (!doc.contents && !doc.errors.length)) return part;
			requireValue(
				!extra &&
					!doc.errors.length &&
					!doc.warnings.length &&
					isMap(doc.contents),
				"MANIFEST_INVALID",
			);
			const meta = doc.get("metadata", true);
			requireValue(isMap(meta) && meta.get("name"), "RESOURCE_INVALID");
			const { namespaced: scoped, resource } = scope(
				String(doc.get("apiVersion")),
				String(doc.get("kind")),
			);
			if (placement.omit(doc, seen, hook)) return "";
			const namespace = meta.get("namespace");
			requireValue(
				namespace === undefined ||
					(typeof namespace === "string" && namespace.length > 0 && scoped),
				"RESOURCE_NAMESPACE_INVALID",
			);
			if (onObject) {
				const name = meta.get("name");
				requireValue(
					typeof name === "string" && name.length,
					"RESOURCE_INVALID",
				);
				onObject({
					resource,
					namespace: scoped
						? String(namespace ?? target.workloadNamespace)
						: "",
					name,
				});
			}
			// Edit only the namespace scalar and insertion point. Release manifests may contain
			// large integers, Secrets and literal blocks that must survive byte-for-byte.
			let output = part;
			const annotations = meta.get("annotations", true);
			const owner = isMap(annotations) && annotations.get(ownership, true);
			if (
				isMap(annotations) &&
				isScalar(owner) &&
				owner.value === target.workloadNamespace &&
				annotations.get("meta.helm.sh/release-name") === target.release
			) {
				requireValue(
					owner.range && !owner.anchor && !annotations.anchor,
					"OWNERSHIP_INVALID",
				);
				const [start, end] = owner.range;
				// A block scalar owns its terminal newline, unlike a quoted or plain scalar.
				const ending = part.slice(start, end).match(/(?:\r?\n)+$/)?.[0] ?? "";
				output =
					output.slice(0, start) +
					JSON.stringify(target.historyNamespace) +
					ending +
					output.slice(end);
			}
			if (scoped && namespace === undefined) {
				requireValue(meta.range && !meta.anchor, "METADATA_INVALID");
				const start = meta.range[0];
				const field = `"namespace": ${JSON.stringify(target.workloadNamespace)}`;
				if (meta.flow) {
					requireValue(part[start] === "{", "METADATA_INVALID");
					return (
						output.slice(0, start + 1) + field + ", " + output.slice(start + 1)
					);
				}
				const indent = part.slice(part.lastIndexOf("\n", start - 1) + 1, start);
				requireValue(/^ *$/.test(indent), "METADATA_INVALID");
				output =
					output.slice(0, start) + field + "\n" + indent + output.slice(start);
			}
			return output;
		})
		.join("");
}

function targetRecord(
	source: Secret,
	target: Target,
	scope: ReturnType<typeof discoverScopes>,
	placement: ReturnType<typeof platformPlacement>,
	visit?: VisitObject,
) {
	const { name, namespace, labels: tags } = source.metadata;
	const revision = Number(tags?.version);
	const status = tags?.status;
	requireValue(
		source.type === helmType &&
			source.kind === "Secret" &&
			source.metadata.uid &&
			source.metadata.resourceVersion &&
			!source.metadata.deletionTimestamp &&
			Object.keys(source.data).length === 1 &&
			typeof source.data.release === "string" &&
			namespace === target.workloadNamespace &&
			tags?.owner === "helm" &&
			tags.name === target.release &&
			Number.isSafeInteger(revision) &&
			revision > 0 &&
			tags.version === String(revision) &&
			name === `sh.helm.release.v1.${target.release}.v${revision}`,
		"SOURCE_RECORD_INVALID",
	);
	requireValue(
		typeof status === "string" &&
			["deployed", "failed", "superseded", "uninstalled"].includes(status),
		"SOURCE_REVISION_NOT_SETTLED",
	);
	const release = decodeHelmRelease(source.data.release);
	requireValue(
		release.name === target.release &&
			release.version === revision &&
			release.namespace === namespace &&
			release.info?.status === status &&
			release.chart,
		"RELEASE_IDENTITY_INVALID",
	);
	release.namespace = target.historyNamespace;
	const collect = (hook: boolean) =>
		visit &&
		((identity: Pick<RetainedObject, "resource" | "namespace" | "name">) =>
			visit({ ...identity, hook, deployed: status === "deployed" }));
	const seen = new Set<string>();
	release.manifest = manifest(
		release.manifest,
		target,
		scope,
		placement,
		seen,
		false,
		collect(false),
	);
	if (target.platformSessionPlacement)
		requireValue(
			seen.has("MutatingAdmissionPolicy") &&
				seen.has("MutatingAdmissionPolicyBinding") &&
				seen.has("ValidatingAdmissionPolicy") === seen.has("ValidatingAdmissionPolicyBinding"),
			"RETAINED_PLACEMENT_PAIR_MISSING",
		);
	for (const hook of release.hooks ?? [])
		hook.manifest = manifest(
			hook.manifest,
			target,
			scope,
			placement,
			seen,
			true,
			collect(true),
		);
	const encoded = gzipSync(JSON.stringify(release)).toString("base64");
	requireValue(
		Buffer.byteLength(encoded) <= 1024 * 1024,
		"TARGET_RECORD_TOO_LARGE",
	);
	const secret: Secret = {
		apiVersion: "v1",
		kind: "Secret",
		type: helmType,
		metadata: { name, namespace: target.historyNamespace, labels: tags },
		data: { release: Buffer.from(encoded).toString("base64") },
	};
	return {
		revision,
		status,
		secret,
		sourceDigest: digest(source.data.release),
		uid: source.metadata.uid,
		resourceVersion: source.metadata.resourceVersion,
	};
}

export function copyHistory(
	kubectl: Kubectl,
	target: Target,
	approved?: string,
	visit?: VisitObject,
) {
	const { release, workloadNamespace, historyNamespace } = target;
	const dnsLabel = /^[a-z0-9](?:[-a-z0-9]*[a-z0-9])?$/;
	requireValue(
		[workloadNamespace, historyNamespace].every(
			(n) => dnsLabel.test(n) && n.length <= 63,
		) &&
			workloadNamespace !== historyNamespace &&
			release.length <= 53 &&
			release.split(".").every((n) => dnsLabel.test(n)),
		"INVALID_TARGET",
	);
	if (approved !== undefined)
		requireValue(/^[a-f0-9]{64}$/.test(approved), "INVALID_PLAN_DIGEST");
	const read = (ns: string, name: string): Secret =>
		JSON.parse(kubectl(["-n", ns, "get", "secret", name, "-o", "json"]));
	const names = (ns: string) =>
		kubectl(["-n", ns, "get", "secrets", "-o", "name"])
			.trim()
			.split(/\s+/)
			.filter(Boolean)
			.map((line) => line.replace(/^secret\//, ""));
	const namespaceUid = (ns: string): string => {
		const obj = JSON.parse(kubectl(["get", "namespace", ns, "-o", "json"]));
		requireValue(
			obj.metadata?.name === ns &&
				obj.metadata.uid &&
				!obj.metadata.deletionTimestamp,
			"NAMESPACE_UNAVAILABLE",
		);
		return obj.metadata.uid;
	};
	function inspect() {
		const sourceUid = namespaceUid(workloadNamespace);
		const targetUid = namespaceUid(historyNamespace);
		const prefix = `sh.helm.release.v1.${release}.v`;
		const scope = discoverScopes(kubectl);
		const placement = platformPlacement(kubectl, target);
		const records = names(workloadNamespace)
			.filter(
				(n) => n.startsWith(prefix) && /^\d+$/.test(n.slice(prefix.length)),
			)
			.map((n) =>
				targetRecord(
					read(workloadNamespace, n),
					target,
					scope,
					placement,
					visit,
				),
			)
			.sort((a, b) => a.revision - b.revision);
		requireValue(records.length, "SOURCE_HISTORY_EMPTY");
		const pending = new Map(
			records.map((row) => [row.secret.metadata.name, row.secret]),
		);
		const planSha256 = digest(
			JSON.stringify([
				target,
				sourceUid,
				targetUid,
				...(target.platformSessionPlacement
					? [[...placement.stamps].sort()]
					: []),
				records.map((row) => [
					row.revision,
					row.uid,
					row.resourceVersion,
					row.sourceDigest,
					labels(row.secret.metadata),
					digest(row.secret.data.release),
				]),
			]),
		);
		const reserved = new Map<string, Secret>();
		for (const name of names(historyNamespace)) {
			const wanted = pending.get(name);
			requireValue(wanted, "UNEXPECTED_TARGET_SECRET");
			const found = read(historyNamespace, name);
			if (isReservation(found, name, planSha256)) reserved.set(name, found);
			else {
				verify(wanted, found);
				pending.delete(name);
			}
		}
		return {
			planSha256,
			pending,
			reserved,
			targetUid,
			revisions: records.map(({ revision, status }) => ({ revision, status })),
		};
	}
	const marker = "agent-infra.agora.io/helm-history-copy";
	function isReservation(record: Secret, name: string, plan: string) {
		return (
			record.kind === "Secret" &&
			record.type === helmType &&
			!record.immutable &&
			record.metadata.name === name &&
			record.metadata.namespace === historyNamespace &&
			record.metadata.uid &&
			record.metadata.resourceVersion &&
			!record.metadata.deletionTimestamp &&
			record.metadata.annotations?.[marker] === plan &&
			!Object.keys(record.data ?? {}).length &&
			!labels(record.metadata).length
		);
	}
	function verify(expected: Secret, found: Secret) {
		requireValue(
			found.kind === expected.kind &&
				found.type === expected.type &&
				!found.immutable &&
				found.metadata.name === expected.metadata.name &&
				found.metadata.namespace === historyNamespace &&
				found.metadata.uid &&
				!found.metadata.deletionTimestamp &&
				JSON.stringify(labels(found.metadata)) ===
					JSON.stringify(labels(expected.metadata)) &&
				Object.keys(found.data ?? {}).length === 1 &&
				found.data.release === expected.data.release,
			"TARGET_RECORD_CONFLICT",
		);
	}
	const { planSha256, pending, reserved, targetUid, revisions } = inspect();
	if (approved === undefined)
		return { planSha256, revisions, remaining: pending.size };
	requireValue(planSha256 === approved, "PLAN_CHANGED");
	for (const [name, secret] of pending) {
		// Kubernetes cannot guard a Secret POST by namespace UID. Reserve the name
		// without data, then bind the sensitive PUT to the verified object's UID/RV.
		const markerRecord =
			reserved.get(name) ??
			JSON.parse(
				kubectl(
					["-n", historyNamespace, "create", "-f", "-", "-o", "json"],
					JSON.stringify({
						apiVersion: "v1",
						kind: "Secret",
						type: helmType,
						metadata: {
							name,
							namespace: historyNamespace,
							annotations: { [marker]: approved },
						},
					}),
				),
			);
		requireValue(
			isReservation(markerRecord, name, approved),
			"TARGET_RECORD_CONFLICT",
		);
		requireValue(
			namespaceUid(historyNamespace) === targetUid,
			"TARGET_NAMESPACE_CHANGED",
		);
		const metadata = {
			...secret.metadata,
			uid: markerRecord.metadata.uid,
			resourceVersion: markerRecord.metadata.resourceVersion,
		};
		kubectl(
			["-n", historyNamespace, "replace", "-f", "-", "-o", "name"],
			JSON.stringify({ ...secret, metadata }),
		);
		verify(secret, read(historyNamespace, name));
	}
	const final = inspect();
	requireValue(
		final.planSha256 === approved && !final.pending.size,
		"HISTORY_READBACK_CHANGED",
	);
	return { planSha256, revisions, created: pending.size, remaining: 0 };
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
				apply: { type: "string" },
			},
		});
		const {
			kubeconfig,
			release,
			"workload-namespace": workloadNamespace,
			"history-namespace": historyNamespace,
		} = values;
		requireValue(
			kubeconfig &&
				isAbsolute(kubeconfig) &&
				release &&
				workloadNamespace &&
				historyNamespace,
			"INVALID_ARGUMENTS",
		);
		const kubectl: Kubectl = (args, input) => {
			const result = spawnSync(
				"kubectl",
				["--kubeconfig", kubeconfig, "--request-timeout=30s", ...args],
				{ input, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
			);
			requireValue(result.status === 0, "KUBECTL_REQUEST_FAILED");
			return result.stdout;
		};
		console.log(
			JSON.stringify(
				copyHistory(
					kubectl,
					{
						release,
						workloadNamespace,
						historyNamespace,
						...(values["platform-session-placement"]
							? { platformSessionPlacement: true as const }
							: {}),
					},
					values.apply,
				),
			),
		);
	} catch (error) {
		console.error(
			error instanceof CopyError ? error.message : "HELM_HISTORY_INVALID",
		);
		process.exitCode = 1;
	}
}
