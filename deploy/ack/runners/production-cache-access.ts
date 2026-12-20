// Platform-owned contract for Helm's production ImageCaches. No release manifest is logged.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

export const release = "agent-infra";
export const roleName = "agent-infra-production-release-caches";
export const runnerNamespace = "agent-infra-deployer";
export const account = "production-deployer";
export const subject = "system:serviceaccount:" + runnerNamespace + ":" + account;
export const marker = "agent-infra.agora.io/role";
const owner = "agent-infra.agora.io/cache-owner";
const labels = { "app.kubernetes.io/name": release, "app.kubernetes.io/managed-by": "Helm", [owner]: release };
const annotations = { "k8s.aliyun.com/imc-enable-reuse": "true", "k8s.aliyun.com/imc-enable-flash": "true" };
const group = "eci.alibabacloud.com";
const admission = "admissionregistration.k8s.io";
const rbac = "rbac.authorization.k8s.io";
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const admissionNames = new Set([
  "agent-infra-session-eci",
  "agent-infra-session-image-cache",
  "agent-infra-agent-workload-eci",
]);
const readKinds = {
  ClusterRole: [rbac, "clusterroles"],
  ClusterRoleBinding: [rbac, "clusterrolebindings"],
  MutatingAdmissionPolicy: [admission, "mutatingadmissionpolicies"],
  MutatingAdmissionPolicyBinding: [admission, "mutatingadmissionpolicybindings"],
  ValidatingAdmissionPolicy: [admission, "validatingadmissionpolicies"],
  ValidatingAdmissionPolicyBinding: [admission, "validatingadmissionpolicybindings"],
};

export type CacheManifestObject = {
  apiVersion?: string;
  kind: string;
  metadata?: {
    name?: string;
    namespace?: string;
    labels?: Record<string, string>;
    annotations?: Record<string, string>;
  };
  spec?: Record<string, unknown>;
};
type NamedRead = { apiGroups: string[]; resources: string[]; verbs: string[]; resourceNames: string[] };
type CacheContract = { caches: Record<string, string>; namedReads: NamedRead[] };

export function cacheContract(manifests: ReadonlyArray<ReadonlyArray<CacheManifestObject | null | undefined>>): CacheContract {
  const caches = new Map<string, string>();
  const reads = new Map<string, Omit<NamedRead, "resourceNames"> & { names: Set<string> }>();
  for (const objects of manifests) {
    for (const item of objects) {
      if (!item) continue;
      const { apiVersion, kind, metadata, spec } = item;
      const name = metadata?.name;
      if (kind === "ImageCache") {
        const images = spec?.images,
          pulls = spec?.imagePullSecrets;
        assert(
          apiVersion === group + "/v1" &&
            typeof name === "string" && metadata && !metadata.namespace &&
            isDeepStrictEqual(metadata.labels, labels) &&
            isDeepStrictEqual(metadata.annotations, annotations),
          "unexpected chart cache owner or annotations",
        );
        assert(
          spec && isDeepStrictEqual(Object.keys(spec).sort(), ["imageCacheSize", "imagePullSecrets", "images"]) &&
            typeof spec.imageCacheSize === "number" && Number.isSafeInteger(spec.imageCacheSize) &&
            spec.imageCacheSize > 0 &&
            Array.isArray(pulls) &&
            pulls.length === 1 &&
            typeof pulls[0] === "string" && /^agent-infra:[a-z0-9][a-z0-9.-]*$/u.test(pulls[0]) &&
            Array.isArray(images) &&
            images.length &&
            new Set(images).size === images.length &&
            images.every((image) => typeof image === "string" && /^[a-z0-9./_-]+@sha256:[a-f0-9]{64}$/u.test(image)) &&
            name === release + "-cache-" + hash(images.join(",")).slice(0, 20),
          "unexpected chart cache declaration",
        );
        const value = [spec.imageCacheSize, pulls[0], ...images].join("|");
        assert(!caches.has(name) || caches.get(name) === value, "conflicting declarations for a retained cache name");
        caches.set(name, value);
      } else if (Object.hasOwn(readKinds, kind)) {
        const [apiGroup, plural] = readKinds[kind as keyof typeof readKinds];
        assert(
          apiVersion === apiGroup + "/v1" &&
            typeof name === "string" && metadata && !metadata.namespace &&
            (apiGroup === rbac ? /^agent-infra-operations-[0-9a-f]{12}$/u.test(name) : admissionNames.has(name)),
          "unrecognized release cluster resource",
        );
        if (!reads.has(plural))
          reads.set(plural, { apiGroups: [apiGroup], resources: [plural], verbs: ["get"], names: new Set() });
        reads.get(plural)!.names.add(name);
      }
    }
  }
  assert(caches.size, "the reviewed release declares no ImageCaches");
  const namedReads = [...reads.values()].map(({ names, ...rule }) => ({ ...rule, resourceNames: [...names].sort() }));
  return { caches: Object.fromEntries([...caches].sort(([a], [b]) => a.localeCompare(b))), namedReads };
}

export function accessObjects(contract: CacheContract, uid: string) {
  const { caches, namedReads } = contract;
  const cacheRevision = hash(JSON.stringify(caches));
  const meta = {
    name: roleName,
    labels: { [marker]: "production-release-caches" },
    ownerReferences: [{ apiVersion: "v1", kind: "Namespace", name: release, uid }],
  };
  const names = Object.keys(caches);
  const config = {
    apiVersion: "v1",
    kind: "ConfigMap",
    metadata: { ...meta, namespace: runnerNamespace },
    data: { ...caches, revision: cacheRevision },
  };
  const qualified = (k: string, v: string) => "variables.cache.metadata." + k + "[" + JSON.stringify(v) + "]";
  const helmOwner = [
    qualified("annotations", "meta.helm.sh/release-name") + " == 'agent-infra'",
    qualified("annotations", "meta.helm.sh/release-namespace") + " == 'agent-infra-helm-history'",
    ...Object.entries(labels).map(([k, v]) => qualified("labels", k) + " == " + JSON.stringify(v)),
  ].join(" && ");
  const cacheRule = {
    apiGroups: [group],
    apiVersions: ["v1"],
    resources: ["imagecaches"],
    operations: ["CREATE", "DELETE"],
    scope: "Cluster",
  };
  const spec = "variables.cache.spec";
  const probe =
    "request.dryRun == true && request.operation == 'CREATE' && has(object.metadata.labels) && 'agent-infra.agora.io/cache-access-probe' in object.metadata.labels";
  const policy = {
    apiVersion: admission + "/v1",
    kind: "ValidatingAdmissionPolicy",
    metadata: meta,
    spec: {
      failurePolicy: "Fail",
      paramKind: { apiVersion: "v1", kind: "ConfigMap" },
      matchConstraints: { matchPolicy: "Equivalent", namespaceSelector: {}, objectSelector: {}, resourceRules: [cacheRule] },
      matchConditions: [
        {
          name: "executor-or-operator-dry-run",
          expression: "request.userInfo.username == " + JSON.stringify(subject) + " || (" + probe + ")",
        },
      ],
      variables: [{ name: "cache", expression: "request.operation == 'DELETE' ? oldObject : object" }],
      validations: [
        {
          expression: "params != null && params.data.revision == " + JSON.stringify(cacheRevision),
          message: "PRODUCTION_CACHE_INPUTS_UNAVAILABLE",
        },
        {
          expression: "variables.cache.metadata.name in params.data && variables.cache.metadata.name != 'revision'",
          message: "PRODUCTION_CACHE_NAME",
        },
        { expression: helmOwner, message: "PRODUCTION_CACHE_HELM_OWNER" },
        {
          expression: `variables.cache.metadata.name in params.data &&
            size(${spec}.imagePullSecrets) == 1 &&
            ${spec}.imagePullSecrets[0].matches('^agent-infra:[a-z0-9][a-z0-9.-]*$') &&
            ${spec}.images.all(i,i.matches('^[a-z0-9./_-]+@sha256:[a-f0-9]{64}$')) &&
            params.data[variables.cache.metadata.name] == string(${spec}.imageCacheSize) + '|' +
              ${spec}.imagePullSecrets[0] + '|' + ${spec}.images.join('|')`,
          message: "PRODUCTION_CACHE_SPEC",
        },
        {
          expression:
            "request.operation != 'CREATE' || (" +
            "dyn(" +
            spec +
            ").all(k,k in ['imageCacheSize','imagePullSecrets','images']) && " +
            "!has(object.metadata.ownerReferences) && !has(object.metadata.finalizers) && " +
            "object.metadata.labels.size() == 3 && object.metadata.annotations.size() == 4 && " +
            Object.keys(annotations)
              .map((k) => qualified("annotations", k) + " == 'true'")
              .join(" && ") +
            ")",
          message: "PRODUCTION_CACHE_CREATE_SHAPE",
        },
      ],
    },
  };
  const binding = {
    apiVersion: admission + "/v1",
    kind: "ValidatingAdmissionPolicyBinding",
    metadata: meta,
    spec: {
      policyName: roleName,
      paramRef: { name: roleName, namespace: runnerNamespace, parameterNotFoundAction: "Deny" },
      validationActions: ["Deny"],
    },
  };
  const revision = hash(JSON.stringify([policy.spec, binding.spec]));
  policy.spec.validations[1].message += "_" + revision;
  const role = {
    apiVersion: rbac + "/v1",
    kind: "ClusterRole",
    metadata: meta,
    rules: [
      { apiGroups: [group], resources: ["imagecaches"], verbs: ["list", "create"] },
      { apiGroups: [group], resources: ["imagecaches"], resourceNames: names, verbs: ["get", "delete"] },
      ...namedReads,
    ],
  };
  const grant = {
    apiVersion: rbac + "/v1",
    kind: "ClusterRoleBinding",
    metadata: meta,
    roleRef: { apiGroup: rbac, kind: "ClusterRole", name: roleName },
    subjects: [{ kind: "ServiceAccount", name: account, namespace: runnerNamespace }],
  };
  return { config, policy, binding, role, grant, revision };
}
