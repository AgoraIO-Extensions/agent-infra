import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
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
	allowEciToAcsPlacement?: true;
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

// This is the exact expression emitted by session-networkpolicy-compute.yaml.
const sessionComputeExpression =
	'(("alibabacloud.com/acs" in object.metadata.labels && object.metadata.labels["alibabacloud.com/acs"] == "true") ? "acs" : "eci") in ';

function eciOnlySpec(current: unknown) {
	const expected = structuredClone(current) as {
		validations?: { expression?: string }[];
	};
	const validation = expected.validations?.[0];
	if (validation?.expression !== sessionComputeExpression + '["eci","acs"]')
		return undefined;
	validation.expression = sessionComputeExpression + '["eci"]';
	return expected;
}

// Confirm the exact API-defaulted specs before omitting platform-owned declarations.
function platformPlacement(kubectl: Kubectl, target: Target) {
	const specs = new Map<string, unknown>();
	const stamps = new Map<string, string>();
	const liveSpecs = new Map<string, { uid: string; spec: unknown }>();
	if (target.platformSessionPlacement)
		requireValue(
			target.release === "agent-infra" &&
				target.workloadNamespace === "agent-infra" &&
				target.historyNamespace === "agent-infra-helm-history",
			"PLACEMENT_TARGET_INVALID",
		);
	return {
		stamps,
		liveSpecs,
		omit(
			doc: ReturnType<typeof parseAllDocuments>[number],
			seen: Set<string>,
			hook: boolean,
		) {
			const version = "admissionregistration.k8s.io/v1";
			const kind = doc.get("kind");
			const name =
				typeof kind === "string" ? sessionPlacementNames.get(kind) : undefined;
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
					isDeepStrictEqual(specs.get(kind), declared) ||
						(target.allowEciToAcsPlacement &&
							kind === "ValidatingAdmissionPolicy" &&
							isDeepStrictEqual(eciOnlySpec(specs.get(kind)), declared)),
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
			const stamp = (value: unknown) =>
				metadata.uid + ":" + digest(JSON.stringify(value));
			stamps.set(kind, stamp(live.spec));
			liveSpecs.set(kind, { uid: metadata.uid, spec: live.spec });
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
				seen.has("ValidatingAdmissionPolicy") ===
					seen.has("ValidatingAdmissionPolicyBinding") &&
				(!target.allowEciToAcsPlacement ||
					status !== "deployed" ||
					seen.has("ValidatingAdmissionPolicy")),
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

function copyPlanDigest(
	target: Target,
	sourceUid: string,
	targetUid: string,
	placementFields: string[][][],
	records: (number | string | string[][])[][],
) {
	return digest(
		JSON.stringify([target, sourceUid, targetUid, ...placementFields, records]),
	);
}

function historyAccess(kubectl: Kubectl, target: Target) {
	const { release, workloadNamespace, historyNamespace } = target;
	const dnsLabel = /^[a-z0-9](?:[-a-z0-9]*[a-z0-9])?$/;
	requireValue(
		[workloadNamespace, historyNamespace].every(
			(n) => dnsLabel.test(n) && n.length <= 63,
		) &&
			workloadNamespace !== historyNamespace &&
			(!target.allowEciToAcsPlacement || target.platformSessionPlacement) &&
			release.length <= 53 &&
			release.split(".").every((n) => dnsLabel.test(n)),
		"INVALID_TARGET",
	);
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
	function sourceSnapshot(visit?: VisitObject) {
		const sourceUid = namespaceUid(workloadNamespace);
		const targetUid = namespaceUid(historyNamespace);
		const prefix = `sh.helm.release.v1.${release}.v`;
		const scope = discoverScopes(kubectl);
		const placement = platformPlacement(kubectl, target);
		const sources = names(workloadNamespace)
			.filter(
				(n) => n.startsWith(prefix) && /^\d+$/.test(n.slice(prefix.length)),
			)
			.map((n) => read(workloadNamespace, n));
		if (target.allowEciToAcsPlacement) {
			const deployed = sources.filter(
				(source) => source.metadata.labels?.status === "deployed",
			);
			requireValue(deployed.length === 1, "PLACEMENT_DEPLOYED_REQUIRED");
			// Anchor all four live comparisons to the sole deployed archive.
			sources.splice(sources.indexOf(deployed[0]), 1);
			sources.unshift(deployed[0]);
		}
		const records = sources
			.map((source) => targetRecord(source, target, scope, placement, visit))
			.sort((a, b) => a.revision - b.revision);
		requireValue(records.length, "SOURCE_HISTORY_EMPTY");
		const planSha256 = copyPlanDigest(
			target,
			sourceUid,
			targetUid,
			target.platformSessionPlacement ? [[...placement.stamps].sort()] : [],
			records.map((row) => [
				row.revision,
				row.uid,
				row.resourceVersion,
				row.sourceDigest,
				labels(row.secret.metadata),
				digest(row.secret.data.release),
			]),
		);
		return {
			planSha256,
			records,
			sourceUid,
			targetUid,
			placement,
			revisions: records.map(({ revision, status }) => ({ revision, status })),
		};
	}
	return { sourceSnapshot, read, names, namespaceUid };
}

const marker = "agent-infra.agora.io/helm-history-copy";
function isReservation(
	record: Secret,
	name: string,
	plan: string,
	historyNamespace: string,
) {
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
function copyMatches(
	expected: Secret,
	found: Secret,
	historyNamespace: string,
) {
	return (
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
		found.data.release === expected.data.release
	);
}

function reserveRecord(
	kubectl: Kubectl,
	namespace: string,
	name: string,
	approved: string,
): Secret {
	return JSON.parse(
		kubectl(
			["-n", namespace, "create", "-f", "-", "-o", "json"],
			JSON.stringify({
				apiVersion: "v1",
				kind: "Secret",
				type: helmType,
				metadata: { name, namespace, annotations: { [marker]: approved } },
			}),
		),
	);
}

export function copyHistory(
	kubectl: Kubectl,
	target: Target,
	approved?: string,
	visit?: VisitObject,
) {
	const { historyNamespace } = target;
	const { sourceSnapshot, read, names, namespaceUid } = historyAccess(
		kubectl,
		target,
	);
	if (approved !== undefined)
		requireValue(/^[a-f0-9]{64}$/.test(approved), "INVALID_PLAN_DIGEST");
	function inspect() {
		const { planSha256, records, targetUid, revisions } = sourceSnapshot(visit);
		const pending = new Map(
			records.map((row) => [row.secret.metadata.name, row.secret]),
		);
		const reserved = new Map<string, Secret>();
		for (const name of names(historyNamespace)) {
			const wanted = pending.get(name);
			requireValue(wanted, "UNEXPECTED_TARGET_SECRET");
			const found = read(historyNamespace, name);
			if (isReservation(found, name, planSha256, historyNamespace))
				reserved.set(name, found);
			else {
				requireValue(
					copyMatches(wanted, found, historyNamespace),
					"TARGET_RECORD_CONFLICT",
				);
				pending.delete(name);
			}
		}
		return {
			planSha256,
			pending,
			reserved,
			targetUid,
			revisions,
		};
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
			reserveRecord(kubectl, historyNamespace, name, approved);
		requireValue(
			isReservation(markerRecord, name, approved, historyNamespace),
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
		requireValue(
			copyMatches(secret, read(historyNamespace, name), historyNamespace),
			"TARGET_RECORD_CONFLICT",
		);
	}
	const final = inspect();
	requireValue(
		final.planSha256 === approved && !final.pending.size,
		"HISTORY_READBACK_CHANGED",
	);
	return { planSha256, revisions, created: pending.size, remaining: 0 };
}

type FrozenSource = {
	revision: number;
	status: string;
	uid: string;
	resourceVersion: string;
	payloadSha256: string;
};
type FrozenCopy = {
	sourceUid: string;
	targetUid: string;
	sourceBefore: FrozenSource[];
	platformBefore?: {
		kind: string;
		name: string;
		uid: string;
		resourceVersion: string;
		canonicalSpecSha256: string;
	}[];
};
type RecordStamp = {
	status: string;
	uid: string;
	resourceVersion: string;
	payloadSha256: string;
	labelsSha256: string;
};
type RevisionAction = {
	revision: number;
	status: string;
	action: "create" | "keep" | "replace" | "retire";
	previous?: RecordStamp;
	desired?: {
		sourceUid: string;
		sourceResourceVersion: string;
		sourcePayloadSha256: string;
		payloadSha256: string;
	};
};
type ReleaseObject = Pick<RetainedObject, "resource" | "namespace" | "name">;
type RefreshObject = ReleaseObject & { activeManifest: boolean };
type RefreshPlan = {
	target: Target;
	originalPlanSha256: string;
	sourcePlanSha256: string;
	targetUid: string;
	actions: RevisionAction[];
	objects: RefreshObject[];
};
const sha256 = /^[a-f0-9]{64}$/;
const refreshedBy = "agent-infra.agora.io/helm-history-refresh";
const historyName = (target: Target, revision: number) =>
	"sh.helm.release.v1." + target.release + ".v" + revision;

function recordStamp(record: Secret): RecordStamp {
	requireValue(
		record.apiVersion === "v1" &&
			record.kind === "Secret" &&
			record.type === helmType &&
			!record.immutable &&
			!record.metadata.deletionTimestamp &&
			record.metadata.uid &&
			record.metadata.resourceVersion &&
			typeof record.metadata.labels?.status === "string" &&
			Object.keys(record.data ?? {}).length === 1 &&
			typeof record.data.release === "string",
		"TARGET_RECORD_CONFLICT",
	);
	return {
		status: record.metadata.labels.status,
		uid: record.metadata.uid,
		resourceVersion: record.metadata.resourceVersion,
		payloadSha256: digest(record.data.release),
		labelsSha256: digest(JSON.stringify(labels(record.metadata))),
	};
}

/** Project ownership without reading the values of live workloads or Secrets. */
export function readHelmOwnership(kubectl: Kubectl, object: ReleaseObject) {
	const fields = [
		"{{.metadata.uid}}",
		"{{.metadata.resourceVersion}}",
		'{{with .metadata.labels}}{{or (index . "app.kubernetes.io/managed-by") ""}}{{end}}',
		'{{with .metadata.annotations}}{{or (index . "meta.helm.sh/release-name") ""}}{{end}}',
		'{{with .metadata.annotations}}{{or (index . "meta.helm.sh/release-namespace") ""}}{{end}}',
		"{{if .metadata.deletionTimestamp}}deleting{{end}}",
	];
	const result = kubectl([
		...(object.namespace ? ["-n", object.namespace] : []),
		"get",
		object.resource + "/" + object.name,
		"--ignore-not-found",
		"-o",
		"go-template=" + fields.join("|"),
	]);
	if (!result) return undefined;
	const [uid, rv, manager, release, owner, deleting, extra] = result.split("|");
	if (!uid || !rv || deleting !== "" || extra !== undefined) return null;
	return { uid, rv, manager, release, owner };
}

function requireOriginalOwner(
	kubectl: Kubectl,
	target: Target,
	objects: RefreshObject[],
) {
	for (const object of objects) {
		const current = readHelmOwnership(kubectl, object);
		requireValue(current !== null, "OBJECT_UNAVAILABLE");
		if (!current) continue;
		// A partial transfer may already have moved an object that left current history.
		requireValue(
			current.owner !== target.historyNamespace,
			"TARGET_ALREADY_ADOPTED",
		);
		if (object.activeManifest || current.release === target.release)
			requireValue(
				current.manager === "Helm" &&
					current.release === target.release &&
					current.owner === target.workloadNamespace,
				"ACTIVE_OBJECT_OWNERSHIP_CONFLICT",
			);
	}
}

// The independent frozen platform receipt used Python's json.dumps(sort_keys=True).
function canonicalSpec(spec: unknown): string {
	if (Array.isArray(spec))
		return "[" + spec.map(canonicalSpec).join(", ") + "]";
	if (spec !== null && typeof spec === "object") {
		const entries = Object.entries(spec).sort(([a], [b]) =>
			a < b ? -1 : a > b ? 1 : 0,
		);
		return (
			"{" +
			entries
				.map(([key, value]) => canonicalSpec(key) + ": " + canonicalSpec(value))
				.join(", ") +
			"}"
		);
	}
	return JSON.stringify(spec).replace(
		/[^\x00-\x7f]/g,
		(character) =>
			"\\u" + character.charCodeAt(0).toString(16).padStart(4, "0"),
	);
}

function frozenPlacementStamps(
	target: Target,
	placement: ReturnType<typeof platformPlacement>,
	proof: FrozenCopy["platformBefore"],
) {
	if (!target.platformSessionPlacement) return [];
	requireValue(
		Array.isArray(proof) && proof.length === placement.liveSpecs.size,
		"ORIGINAL_PLACEMENT_UNVERIFIED",
	);
	const unique = new Set<string>();
	const stamps = proof.map(
		({ kind, name, uid, resourceVersion, canonicalSpecSha256 }) => {
			const live = placement.liveSpecs.get(kind);
			requireValue(
				!unique.has(kind) &&
					name === sessionPlacementNames.get(kind) &&
					live?.uid === uid &&
					resourceVersion &&
					sha256.test(canonicalSpecSha256),
				"ORIGINAL_PLACEMENT_UNVERIFIED",
			);
			unique.add(kind);
			const specs = [live.spec];
			if (
				target.allowEciToAcsPlacement &&
				kind === "ValidatingAdmissionPolicy"
			) {
				const eci = eciOnlySpec(live.spec);
				if (eci) specs.push(eci);
			}
			const previous = specs.find(
				(spec) => digest(canonicalSpec(spec)) === canonicalSpecSha256,
			);
			requireValue(previous, "ORIGINAL_PLACEMENT_UNVERIFIED");
			return [kind, uid + ":" + digest(JSON.stringify(previous))];
		},
	);
	return [stamps.sort()];
}

function desiredRecord(row: ReturnType<typeof targetRecord>) {
	return {
		sourceUid: row.uid,
		sourceResourceVersion: row.resourceVersion,
		sourcePayloadSha256: row.sourceDigest,
		payloadSha256: digest(row.secret.data.release),
	};
}

export function prepareHistoryRefresh(
	kubectl: Kubectl,
	target: Target,
	original: FrozenCopy,
	originalPlanSha256: string,
) {
	requireValue(sha256.test(originalPlanSha256), "INVALID_PLAN_DIGEST");
	const access = historyAccess(kubectl, target);
	const objects = new Map<string, RefreshObject>();
	const collect = (
		{ resource, namespace, name }: ReleaseObject,
		active = false,
	) => {
		const key = JSON.stringify([resource, namespace, name]);
		objects.set(key, {
			resource,
			namespace,
			name,
			activeManifest: active || objects.get(key)?.activeManifest === true,
		});
	};
	const source = access.sourceSnapshot((object) =>
		collect(object, !object.hook && object.deployed),
	);
	requireValue(
		original.sourceUid === source.sourceUid &&
			original.targetUid === source.targetUid &&
			Array.isArray(original.sourceBefore) &&
			original.sourceBefore.length,
		"ORIGINAL_COPY_UNVERIFIED",
	);
	requireValue(
		source.revisions.filter((row) => row.status === "deployed").length === 1,
		"AUTHORITATIVE_RELEASE_REQUIRED",
	);
	const prior = [...original.sourceBefore].sort(
		(a, b) => a.revision - b.revision,
	);
	requireValue(
		prior.filter((row) => row.status === "deployed").length === 1,
		"ORIGINAL_COPY_UNVERIFIED",
	);
	const knownNames = new Set(
		prior.map((row) => historyName(target, row.revision)),
	);
	const actualNames = access.names(target.historyNamespace);
	requireValue(
		actualNames.length === knownNames.size &&
			actualNames.every((name) => knownNames.has(name)),
		"UNEXPECTED_TARGET_SECRET",
	);
	const previous = new Map<number, Secret>();
	const oldFields = prior.map(
		({ revision, uid, resourceVersion, status, payloadSha256 }) => {
			requireValue(
				Number.isSafeInteger(revision) &&
					revision > 0 &&
					uid &&
					resourceVersion &&
					sha256.test(payloadSha256) &&
					!previous.has(revision),
				"ORIGINAL_COPY_UNVERIFIED",
			);
			const name = historyName(target, revision);
			const record = access.read(target.historyNamespace, name);
			recordStamp(record);
			requireValue(
				record.metadata.name === name &&
					record.metadata.namespace === target.historyNamespace &&
					record.metadata.labels.owner === "helm" &&
					record.metadata.labels.name === target.release &&
					record.metadata.labels.version === String(revision) &&
					record.metadata.labels.status === status,
				"ORIGINAL_COPY_UNVERIFIED",
			);
			previous.set(revision, record);
			return [
				revision,
				uid,
				resourceVersion,
				payloadSha256,
				labels(record.metadata),
				digest(record.data.release),
			];
		},
	);
	// The already-approved digest commits the transformed bytes as well as the old
	// source UID, RV and bytes. Untrusted current copies only supply candidate inputs.
	const { allowEciToAcsPlacement: _evolution, ...legacyTarget } = target;
	const stamps = frozenPlacementStamps(
		target,
		source.placement,
		original.platformBefore,
	);
	requireValue(
		[target, legacyTarget].some(
			(initialTarget) =>
				copyPlanDigest(
					initialTarget,
					source.sourceUid,
					source.targetUid,
					stamps,
					oldFields,
				) === originalPlanSha256,
		),
		"ORIGINAL_COPY_UNVERIFIED",
	);

	// Helm prunes old revisions and resets revision numbers on a fresh install.
	// Keep at least one original Secret UID as a link to the staged installation.
	const priorByRevision = new Map(prior.map((row) => [row.revision, row]));
	const overlap = source.records.filter((row) =>
		priorByRevision.has(row.revision),
	);
	requireValue(overlap.length, "SOURCE_INSTALLATION_UNVERIFIED");
	requireValue(
		overlap.every((row) => priorByRevision.get(row.revision)?.uid === row.uid),
		"SOURCE_RECORD_REPLACED",
	);

	const scope = discoverScopes(kubectl);
	// The old copy had platform-owned declarations removed. Visit its remaining
	// objects too, in case an interrupted transfer marked a since-pruned object.
	const noOmission = platformPlacement(kubectl, {
		...target,
		platformSessionPlacement: undefined,
	});
	for (const record of previous.values()) {
		const release = decodeHelmRelease(record.data.release);
		manifest(
			release.manifest,
			target,
			scope,
			noOmission,
			new Set(),
			false,
			collect,
		);
		for (const hook of release.hooks ?? [])
			manifest(
				hook.manifest,
				target,
				scope,
				noOmission,
				new Set(),
				true,
				collect,
			);
	}
	const inventory = [...objects.values()];
	requireOriginalOwner(kubectl, target, inventory);
	const actions: RevisionAction[] = [];
	for (const row of source.records) {
		const staged = previous.get(row.revision);
		if (!staged) {
			actions.push({
				revision: row.revision,
				status: row.status,
				action: "create",
				desired: desiredRecord(row),
			});
			continue;
		}
		actions.push({
			revision: row.revision,
			status: row.status,
			action: copyMatches(row.secret, staged, target.historyNamespace)
				? "keep"
				: "replace",
			previous: recordStamp(staged),
			desired: desiredRecord(row),
		});
		previous.delete(row.revision);
	}
	for (const [revision, record] of previous) {
		const previousStamp = recordStamp(record);
		actions.push({
			revision,
			status: previousStamp.status,
			action: "retire",
			previous: previousStamp,
		});
	}
	actions.sort((a, b) => a.revision - b.revision);
	const plan: RefreshPlan = {
		target,
		originalPlanSha256,
		sourcePlanSha256: source.planSha256,
		targetUid: source.targetUid,
		actions,
		objects: inventory,
	};
	return { planSha256: digest(JSON.stringify(plan)), plan };
}

export function applyHistoryRefresh(
	kubectl: Kubectl,
	target: Target,
	plan: RefreshPlan,
	approved: string,
) {
	requireValue(
		sha256.test(approved) &&
			digest(JSON.stringify(plan)) === approved &&
			isDeepStrictEqual(plan.target, target),
		"PLAN_CHANGED",
	);
	const ns = target.historyNamespace;
	const access = historyAccess(kubectl, target);
	// Once read back during this invocation, a record must keep that exact identity.
	const confirmed = new Map<string, RecordStamp>();
	function reconcile() {
		const source = access.sourceSnapshot();
		requireValue(
			source.planSha256 === plan.sourcePlanSha256 &&
				source.targetUid === plan.targetUid,
			"SOURCE_HISTORY_CHANGED",
		);
		requireOriginalOwner(kubectl, target, plan.objects);
		const current = new Map(
			access.names(ns).map((name) => [name, access.read(ns, name)]),
		);
		const needed = new Map(source.records.map((row) => [row.revision, row]));
		const pending: { name: string; secret: Secret; existing?: Secret }[] = [];
		let waitingForRetirement = false;
		for (const step of plan.actions) {
			const name = historyName(target, step.revision);
			const found = current.get(name);
			const row = needed.get(step.revision);
			const expected = row?.secret;
			current.delete(name);
			needed.delete(step.revision);
			if (step.action === "retire") {
				requireValue(
					!expected &&
						(!found || isDeepStrictEqual(recordStamp(found), step.previous)),
					"TARGET_RECORD_CONFLICT",
				);
				waitingForRetirement ||= !!found;
				continue;
			}
			requireValue(
				row &&
					expected &&
					row.status === step.status &&
					isDeepStrictEqual(desiredRecord(row), step.desired),
				"PLAN_CHANGED",
			);
			const confirmedStamp = confirmed.get(name);
			if (confirmedStamp)
				requireValue(
					found?.metadata.annotations?.[refreshedBy] === approved &&
						isDeepStrictEqual(recordStamp(found), confirmedStamp),
					"TARGET_RECORD_CONFLICT",
				);
			if (step.action === "keep") {
				requireValue(
					found &&
						isDeepStrictEqual(recordStamp(found), step.previous) &&
						copyMatches(expected, found, ns),
					"TARGET_RECORD_CONFLICT",
				);
				continue;
			}
			if (
				found?.metadata.annotations?.[refreshedBy] === approved &&
				copyMatches(expected, found, ns)
			) {
				requireValue(
					found.metadata.resourceVersion &&
						(!step.previous || found.metadata.uid === step.previous.uid),
					"TARGET_RECORD_CONFLICT",
				);
				confirmed.set(name, recordStamp(found));
				continue;
			}
			requireValue(
				step.action === "create"
					? !found || isReservation(found, name, approved, ns)
					: step.action === "replace" &&
							found &&
							isDeepStrictEqual(recordStamp(found), step.previous),
				"TARGET_RECORD_CONFLICT",
			);
			pending.push({ name, secret: expected, existing: found });
		}
		requireValue(!current.size && !needed.size, "UNEXPECTED_TARGET_SECRET");
		requireValue(
			!waitingForRetirement,
			"RETIREMENT_REQUIRES_SEPARATE_AUTHORIZATION",
		);
		return pending;
	}
	let changed = 0;
	while (true) {
		const [next] = reconcile();
		if (!next) return { planSha256: approved, changed, remaining: 0 };
		const { name, secret, existing } = next;
		const reserved = existing ?? reserveRecord(kubectl, ns, name, approved);
		if (!existing) {
			requireValue(
				isReservation(reserved, name, approved, ns),
				"TARGET_RECORD_CONFLICT",
			);
			const [checked] = reconcile();
			requireValue(
				checked?.name === name &&
					checked.existing &&
					checked.existing.metadata.uid === reserved.metadata.uid &&
					checked.existing.metadata.resourceVersion ===
						reserved.metadata.resourceVersion,
				"TARGET_RECORD_CONFLICT",
			);
		}
		requireValue(
			access.namespaceUid(ns) === plan.targetUid,
			"TARGET_NAMESPACE_CHANGED",
		);
		const metadata = {
			...secret.metadata,
			uid: reserved.metadata.uid,
			resourceVersion: reserved.metadata.resourceVersion,
			annotations: { [refreshedBy]: approved },
		};
		kubectl(
			["-n", ns, "replace", "-f", "-", "-o", "name"],
			JSON.stringify({ ...secret, metadata }),
		);
		const updated = access.read(ns, name);
		requireValue(
			updated.metadata.uid === reserved.metadata.uid &&
				updated.metadata.annotations?.[refreshedBy] === approved &&
				copyMatches(secret, updated, ns),
			"HISTORY_READBACK_CHANGED",
		);
		confirmed.set(name, recordStamp(updated));
		changed++;
	}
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
				"allow-eci-to-acs-placement": { type: "boolean" },
				apply: { type: "string" },
				"refresh-from": { type: "string" },
				"refresh-proof": { type: "string" },
				"refresh-plan": { type: "string" },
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
		const target: Target = {
			release,
			workloadNamespace,
			historyNamespace,
			...(values["platform-session-placement"]
				? { platformSessionPlacement: true }
				: {}),
			...(values["allow-eci-to-acs-placement"]
				? { allowEciToAcsPlacement: true }
				: {}),
		};
		const {
			"refresh-plan": refreshPlan,
			"refresh-proof": proof,
			"refresh-from": from,
			apply,
		} = values;
		if (refreshPlan && apply !== undefined) {
			requireValue(
				proof === undefined && from === undefined,
				"INVALID_ARGUMENTS",
			);
			console.log(
				JSON.stringify(
					applyHistoryRefresh(
						kubectl,
						target,
						JSON.parse(readFileSync(refreshPlan, "utf8")),
						apply,
					),
				),
			);
		} else if (refreshPlan) {
			requireValue(proof && from, "INVALID_ARGUMENTS");
			const prepared = prepareHistoryRefresh(
				kubectl,
				target,
				JSON.parse(readFileSync(proof, "utf8")),
				from,
			);
			writeFileSync(refreshPlan, JSON.stringify(prepared.plan) + "\n", {
				mode: 0o600,
				flag: "wx",
			});
			console.log(
				JSON.stringify({
					planSha256: prepared.planSha256,
					actions: prepared.plan.actions,
				}),
			);
		} else {
			requireValue(
				from === undefined && proof === undefined && refreshPlan === undefined,
				"INVALID_ARGUMENTS",
			);
			console.log(JSON.stringify(copyHistory(kubectl, target, apply)));
		}
	} catch (error) {
		console.error(
			error instanceof CopyError ? error.message : "HELM_HISTORY_INVALID",
		);
		process.exitCode = 1;
	}
}
