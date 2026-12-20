// Generate fixed release policy from the protected chart's production Pod and Hook shapes.
import type { prepareProductionWorkloadAdoption } from "../production-workload-adoption.ts";

type Workload = ReturnType<typeof prepareProductionWorkloadAdoption>["objects"][number];
type Container = { name: string; image: string; env?: EnvInput[] };
type EnvInput = { name: string; value?: string; valueFrom?: { secretKeyRef?: object } };
type Volume = { name: string; secret?: { secretName: string }; projected?: { sources: { secret?: { name: string } }[] } };
type PodSpec = Record<string, unknown> & {
  containers: Container[];
  initContainers?: Container[];
  volumes?: Volume[];
  automountServiceAccountToken?: boolean;
};
type JobSpec = Record<string, unknown> & {
  template: { spec: PodSpec; metadata?: { labels?: Record<string, string> } };
};
type Relation = (path: string, previous: string, value: unknown) => string;
type Changes = { [key: string]: Changes | Relation };
type CelVariable = { name: string; expression: string };

export const kinds = {
  Deployment: {
    group: "apps",
    resource: "deployments",
    names: [
      "agent-infra-api",
      "agent-infra-directory",
      "agent-infra-minio",
      "agent-infra-web",
      "agent-infra-worker",
    ],
  },
  StatefulSet: { group: "apps", resource: "statefulsets", names: ["agent-infra-postgres"] },
  Job: {
    group: "batch",
    resource: "jobs",
    names: ["agent-infra-platform-migration", "agent-infra-directory-migration", "agent-infra-minio-bucket"],
  },
  Pod: { group: "", resource: "pods", names: ["agent-infra-smoke"] },
};
const executor = "system:serviceaccount:agent-infra-deployer:production-deployer";
const imagePattern = /^[^@\s]+@sha256:[a-f0-9]{64}$/;
const hashPattern = /^(agent-infra-(?:api|worker|operations)-configuration-)[0-9a-f]{10}$/;
const q = JSON.stringify;
function literal(value: unknown): string {
  if (Array.isArray(value)) return "[" + value.map((item) => "dyn(" + literal(item) + ")").join(",") + "]";
  if (value && typeof value === "object")
    return (
      "{" +
      Object.entries(value)
        .map(([k, v]) => q(k) + ":dyn(" + literal(v) + ")")
        .join(",") +
      "}"
    );
  return q(value);
}
// Compare both directions so newly introduced fields are covered by default.
function sameExcept(a: string, b: string, keys: string[]) {
  const match = (x: string, y: string) => `dyn(${x}).all(k,k in ${q(keys)} || (k in dyn(${y}) && dyn(${x})[k] == dyn(${y})[k]))`;
  return "(" + match(a, b) + " && " + match(b, a) + ")";
}
const fields = (path: string, names: string[]) => `dyn(${path}).all(k,k in ${q(names)})`;
const matches = (path: string, regex: string) => `${path}.matches(${q(regex)})`;
const optEq = (a: string, b: string, k: string) => `(has(${a}.${k}) == has(${b}.${k}) && (!has(${a}.${k}) || ${a}.${k} == ${b}.${k}))`;
const envPatterns: Record<string, string> = {
  AGENT_INFRA_AGENT_VERSION: "^[A-Za-z0-9_.+-]{1,64}$",
  AGENT_INFRA_RUNTIME_IMAGE_DIGEST: "^sha256:[0-9a-f]{64}$",
};
function authorizedImage(path: string, image: unknown) {
  if (typeof image !== "string" || !imagePattern.test(image)) throw Error("release requires digest-pinned images");
  return `(${matches(path, "^[^@ ]+@sha256:[0-9a-f]{64}$")} && ${path}.split('@')[0] == ${q(image.split("@")[0])})`;
}
// Limit resource tuning to scheduler quantities already used by the chart.
function resources(path: string) {
  return `(!has(${path}) || (${fields(path, ["requests", "limits"])} &&
    (!has(${path}.requests) || ${fields(path + ".requests", ["cpu", "memory", "ephemeral-storage"])}) &&
    (!has(${path}.limits) || ${fields(path + ".limits", ["cpu", "memory", "ephemeral-storage"])})))`;
}
// Compare only the paths authorized to vary. All sibling fields retain their live values.
function relatives(a: string, b: string, value: unknown, changes: Changes | Relation): string {
  if (typeof changes === "function") return changes(a, b, value);
  if (!Object.keys(changes).length) return `${a} == ${b}`;
  const array = Array.isArray(value);
  const tests = [
    array
      ? `size(${a}) == ${value.length} && size(${b}) == ${value.length}`
      : sameExcept(a, b, Object.keys(changes)),
  ];
  const members = value as Record<string | number, unknown>;
  for (const k of array ? value.keys() : Object.keys(changes)) {
    const suffix = array ? `[${k}]` : "." + k;
    tests.push(relatives(a + suffix, b + suffix, members[k], changes[k] ?? {}));
  }
  return "(" + tests.join(" && ") + ")";
}
function containerChanges(c: Container): Changes {
  const changes: Changes = { name: (p) => p + "==" + q(c.name), image: (p) => authorizedImage(p, c.image), resources };
  if (c.env?.some((e) => e.name in envPatterns || e.name === "PLATFORM_WORKER_SKILL_INIT_IMAGE")) {
    const env: Changes = {};
    for (const [i, e] of c.env.entries()) {
      if (e.name in envPatterns)
        env[i] = { name: (p) => p + "==" + q(e.name), value: (p) => matches(p, envPatterns[e.name]) };
      if (e.name === "PLATFORM_WORKER_SKILL_INIT_IMAGE")
        env[i] = { name: (p) => p + "==" + q(e.name), value: (p) => authorizedImage(p, e.value) };
    }
    changes.env = env;
  }
  return changes;
}
function volumeChanges(volumes: Volume[]): Changes {
  const changes: Changes = {};
  for (const [index, v] of volumes.entries()) {
    const name = v.secret?.secretName;
    if (name && hashPattern.test(name))
      changes[index] = {
        name: (p) => p + "==" + q(v.name),
        secret: { secretName: (p) => matches(p, "^" + name.match(hashPattern)![1] + "[0-9a-f]{10}$") },
      };
    if (v.name === "operations-configuration" && v.projected) {
      const sources: Changes = {};
      for (const [i, s] of v.projected.sources.entries()) {
        const n = s.secret?.name;
        if (n && hashPattern.test(n))
          sources[i] = { secret: { name: (p) => matches(p, "^" + n.match(hashPattern)![1] + "[0-9a-f]{10}$") } };
      }
      if (Object.keys(sources).length)
        changes[index] = { name: (p) => p + "==" + q(v.name), projected: { sources } };
    }
  }
  return changes;
}
function controller(object: Workload) {
  const pod = (object.spec as JobSpec).template.spec;
  const changes: Changes = {};
  for (const f of ["containers", "initContainers"] as const) {
    const containers = pod[f];
    if (containers) changes[f] = Object.fromEntries(containers.map((c, i) => [i, containerChanges(c)]));
  }
  if (Array.isArray(pod.volumes)) changes.volumes = volumeChanges(pod.volumes as Volume[]);
  return relatives("variables.p", "variables.old", pod, changes);
}
const owner = "meta.helm.sh/release-name",
  namespaceKey = "meta.helm.sh/release-namespace";
function commonControllers(workerAnnotationExpression?: string) {
  const a = "object.spec.template.metadata",
    b = "oldObject.spec.template.metadata";
  const hashes = ["agent-infra.agora.io/secrets-checksum", "agent-infra.agora.io/source-checksum"];
  return [
    `object.metadata.labels['app.kubernetes.io/managed-by']=='Helm' && object.metadata.annotations[${q(owner)}]=='agent-infra' &&
      object.metadata.annotations[${q(namespaceKey)}] in ['agent-infra','agent-infra-helm-history']`,
    ...["labels", "annotations", "finalizers", "ownerReferences"].map((k) =>
      k === "annotations" && workerAnnotationExpression
        ? workerAnnotationExpression
        : optEq("object.metadata", "oldObject.metadata", k),
    ),
    sameExcept("object.spec", "oldObject.spec", ["template", "replicas"]),
    sameExcept(a, b, ["annotations"]),
    `has(${a}.annotations)==has(${b}.annotations) && (!has(${a}.annotations) ||
      (${sameExcept(a + ".annotations", b + ".annotations", hashes)} &&
      ${a}.annotations.all(k,!(k in ${q(hashes)}) || ${a}.annotations[k].matches('^[0-9a-f]{16}$'))))`,
  ];
}
function hook(object: Workload) {
  const spec = object.spec as PodSpec & JobSpec;
  const pod = object.kind === "Pod" ? spec : spec.template.spec;
  if (pod.containers.length !== 1 || pod.automountServiceAccountToken !== false)
    throw Error("unexpected production Hook");
  const c = pod.containers[0];
  // Never copy an unrecognized literal environment variable into a cluster-discoverable policy.
  for (const e of c.env ?? []) {
    if (e.valueFrom?.secretKeyRef && !("value" in e)) continue;
    if (
      !["DIRECTORY_RUNTIME_DATABASE_ROLE", "MINIO_BUCKET"].includes(e.name) ||
      typeof e.value !== "string" ||
      !/^[a-zA-Z0-9._-]{1,128}$/.test(e.value)
    )
      throw Error("unrecognized production Hook input");
  }
  const defaults = {
    dnsPolicy: "ClusterFirst",
    schedulerName: "default-scheduler",
    terminationGracePeriodSeconds: 30,
    serviceAccountName: "default",
    serviceAccount: "default",
    enableServiceLinks: true,
    preemptionPolicy: "PreemptLowerPriority",
    priority: 0,
  };
  const tests = [
    "!has(object.metadata.ownerReferences) && !has(object.metadata.finalizers)",
    "dyn(object.metadata.annotations) == " + literal(object.metadata.annotations),
    object.metadata.labels
      ? "dyn(object.metadata.labels) == " + literal(object.metadata.labels)
      : "!has(object.metadata.labels)",
    fields("variables.p", [...Object.keys(pod), ...Object.keys(defaults), "tolerations"]),
    ...Object.entries(defaults).map(([k, v]) => `(!has(variables.p.${k}) || variables.p.${k} == ${literal(v)})`),
    ...Object.entries(pod)
      .filter(([k]) => !["containers", "tolerations"].includes(k))
      .map(([k, v]) => `dyn(variables.p.${k}) == ${literal(v)}`),
    `(!has(variables.p.tolerations) || variables.p.tolerations.all(t, dyn(t) in ${literal(pod.tolerations ?? [])} ||
      (t.key in ['node.kubernetes.io/not-ready','node.kubernetes.io/unreachable'] && t.operator=='Exists' && t.effect=='NoExecute' && t.tolerationSeconds==300)))`,
    "size(variables.p.containers)==1",
    fields("variables.c", [
      ...Object.keys(c),
      "terminationMessagePath",
      "terminationMessagePolicy",
      "imagePullPolicy",
    ]),
    resources("variables.c.resources"),
    ...Object.entries(c)
      .filter(([k]) => !["image", "resources"].includes(k))
      .map(([k, v]) => `dyn(variables.c.${k}) == ${literal(v)}`),
    authorizedImage("variables.c.image", c.image),
    "(!has(variables.c.terminationMessagePath) || variables.c.terminationMessagePath=='/dev/termination-log') && (!has(variables.c.terminationMessagePolicy) || variables.c.terminationMessagePolicy=='File')",
  ];
  if (object.kind === "Job") {
    const meta = "object.spec.template.metadata",
      expected = spec.template.metadata?.labels ?? {};
    const controllerLabels = [
      "controller-uid",
      "batch.kubernetes.io/controller-uid",
      "job-name",
      "batch.kubernetes.io/job-name",
    ];
    tests.push(
      "!has(" + meta + ".annotations) && !has(" + meta + ".ownerReferences) && !has(" + meta + ".finalizers)",
      meta + ".labels.all(k, k in " + q([...Object.keys(expected), ...controllerLabels]) + ")",
      ...Object.entries(expected).map(([k, v]) => meta + ".labels[" + q(k) + "]==" + q(v)),
      "(!has(object.spec.managedBy) || object.spec.managedBy=='kubernetes.io/job-controller')",
      "!has(object.spec.successPolicy) && !has(object.spec.podFailurePolicy) && (!has(object.spec.suspend) || !object.spec.suspend)",
      ...(["completionMode", "completions", "parallelism", "backoffLimit", "activeDeadlineSeconds"] as const).map((key) => {
        const defaults: Record<string, string | number> = { completions: 1, parallelism: 1, completionMode: "NonIndexed" };
        const desired = spec[key] ?? defaults[key];
        return desired === undefined
          ? "!has(object.spec." + key + ")"
          : "object.spec." + key + "==" + literal(desired);
      }),
    );
  }
  return "(" + tests.join(" && ") + ")";
}
export function policies(objects: ReadonlyArray<Workload | null | undefined>, workerAnnotationExpression?: string,
  workerAnnotationVariable?: CelVariable) {
  if (
    Boolean(workerAnnotationExpression) !== Boolean(workerAnnotationVariable) ||
    (workerAnnotationVariable && workerAnnotationVariable.name !== "ordinaryReadbackSources")
  )
    throw Error("incomplete production Worker annotation policy");
  const out = [];
  for (const [kind, { group, resource, names }] of Object.entries(kinds)) {
    const isHook = kind === "Pod" || kind === "Job",
      pod = kind === "Pod" ? "object.spec" : "object.spec.template.spec";
    const variables = [
      { name: "p", expression: pod },
      isHook
        ? { name: "c", expression: "variables.p.containers[0]" }
        : { name: "old", expression: "oldObject.spec.template.spec" },
    ];
    if (kind === "Deployment" && workerAnnotationVariable) variables.push(workerAnnotationVariable);
    const tests = isHook ? [] : commonControllers(kind === "Deployment" ? workerAnnotationExpression : undefined);
    const ownershipByName = [];
    for (const name of names) {
      const selected = objects.filter(
        (o) => o?.kind === kind && o.metadata.name === name && o.metadata.namespace === "agent-infra",
      );
      const object = selected[0];
      if (selected.length !== 1 || !object) throw Error("missing or duplicate release object " + name);
      if (isHook) {
        const annotations = object.metadata.annotations;
        if (!annotations) throw Error("unexpected production Hook");
        ownershipByName.push(`(oldObject.metadata.name==${q(name)} && has(oldObject.metadata.annotations) &&
          oldObject.metadata.annotations['helm.sh/hook']==${q(annotations["helm.sh/hook"])} &&
          oldObject.metadata.annotations['helm.sh/hook-delete-policy']==${q(annotations["helm.sh/hook-delete-policy"])})`);
      }
      tests.push(`object.metadata.name != ${q(name)} || ${isHook ? hook(object) : controller(object)}`);
    }
    const name = "agent-infra-production-release-" + resource,
      apiVersion = "admissionregistration.k8s.io/v1";
    out.push(
      {
        apiVersion,
        kind: "ValidatingAdmissionPolicy",
        metadata: { name },
        spec: {
          failurePolicy: "Fail",
          matchConstraints: {
            resourceRules: [
              {
                apiGroups: [group],
                apiVersions: ["v1"],
                resources: [resource],
                operations: isHook ? ["CREATE", "UPDATE", "DELETE"] : ["CREATE", "UPDATE"],
              },
            ],
          },
          matchConditions: [
            {
              name: "executor",
              expression: `request.namespace=='agent-infra' && (request.userInfo.username==${q(executor)} || (request.dryRun==true && object!=null && object.metadata.name.startsWith('production-rbac-probe-')))`,
            },
          ],
          variables,
          validations: [
            {
              expression: `(request.operation=='DELETE'?oldObject:object).metadata.name in ${q(names)}`,
              message: "PRODUCTION_RELEASE_WORKLOAD_NAME",
            },
            ...(isHook
              ? [
                  {
                    expression: `request.operation!='DELETE' || (${ownershipByName.join(" || ")})`,
                    message: "PRODUCTION_RELEASE_HOOK_OWNERSHIP",
                  },
                ]
              : []),
            ...tests.map((expression, index) => ({
              expression: `request.operation != '${isHook ? "CREATE" : "UPDATE"}' || (${expression})`,
              message: "PRODUCTION_RELEASE_WORKLOAD_PROFILE_" + (index + 1),
            })),
          ],
        },
      },
      {
        apiVersion,
        kind: "ValidatingAdmissionPolicyBinding",
        metadata: { name },
        spec: { policyName: name, validationActions: ["Deny"] },
      },
    );
  }
  return { apiVersion: "v1", kind: "List", items: out };
}
