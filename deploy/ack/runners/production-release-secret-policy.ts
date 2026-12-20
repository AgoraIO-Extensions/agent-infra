export const namespace = "agent-infra";
export const history = "agent-infra-helm-history";
export const release = "agent-infra";
export const name = "agent-infra-production-release-secrets";
export const owner = "agent-infra.agora.io/role";
export const rbac = "rbac.authorization.k8s.io/v1";
const admission = "admissionregistration.k8s.io/v1";
const account = "system:serviceaccount:agent-infra-deployer:production-deployer";
export const knownTypes = ["Opaque", "kubernetes.io/dockerconfigjson", "kubernetes.io/tls"] as const;
export type ReleaseSecretContract = {
  key: string;
  type: typeof knownTypes[number];
  immutable: boolean;
  keep: boolean;
};

export function releaseSecretAuthorization(contracts: ReleaseSecretContract[], external: string) {
  const keys = contracts.map((c) => c.key);
  const rules = [
    {
      apiGroups: [""],
      resources: ["secrets"],
      verbs: ["get", "patch"],
      resourceNames: keys,
    },
    {
      apiGroups: [""],
      resources: ["secrets"],
      verbs: ["delete"],
      resourceNames: contracts.filter((c) => !c.keep).map((c) => c.key),
    },
    { apiGroups: [""], resources: ["secrets"], verbs: ["create"] },
    {
      apiGroups: [""],
      resources: ["secrets"],
      verbs: ["get"],
      resourceNames: [external],
    },
  ];
  const q = JSON.stringify;
  const namesByType = Object.fromEntries(
    [...knownTypes].map((t) => [t, contracts.filter((c) => c.type === t).map((c) => c.key)]),
  );
  const exactOwner =
    "object.metadata.labels['app.kubernetes.io/managed-by']=='Helm' && object.metadata.annotations['meta.helm.sh/release-name']=='agent-infra' && object.metadata.annotations['meta.helm.sh/release-namespace'] in ['agent-infra','agent-infra-helm-history']";
  const validations = [
    {
      expression: "object.metadata.name in " + q(keys),
      message: "PRODUCTION_RELEASE_SECRET_NAME",
    },
    {
      expression:
        "object.type in " +
        q([...knownTypes]) +
        " && object.metadata.name in " +
        q(namesByType) +
        "[object.type] && " +
        exactOwner,
      message: "PRODUCTION_RELEASE_SECRET_OWNER",
    },
    {
      expression:
        "(has(object.immutable) && object.immutable) == (object.metadata.name in " +
        q(contracts.filter((c) => c.immutable).map((c) => c.key)) +
        ")",
      message: "PRODUCTION_RELEASE_SECRET_IMMUTABLE",
    },
  ];
  const policy = {
    apiVersion: admission,
    kind: "ValidatingAdmissionPolicy",
    metadata: { name, labels: { [owner]: name } },
    spec: {
      failurePolicy: "Fail",
      matchConstraints: {
        matchPolicy: "Equivalent",
        namespaceSelector: {},
        objectSelector: {},
        resourceRules: [
          {
            apiGroups: [""],
            apiVersions: ["v1"],
            resources: ["secrets"],
            scope: "Namespaced",
            operations: ["CREATE", "UPDATE"],
          },
        ],
      },
      matchConditions: [
        {
          name: "release-secrets",
          expression:
            "request.namespace=='agent-infra' && (request.userInfo.username==" +
            q(account) +
            " || object.metadata.name in " +
            q(keys) +
            " || (request.dryRun==true && object.metadata.name=='agent-infra-release-secret-admission-probe'))",
        },
      ],
      validations,
    },
  };
  return {
    role: {
      apiVersion: rbac,
      kind: "Role",
      metadata: { name, namespace, labels: { [owner]: name } },
      rules,
    },
    policy,
    binding: {
      apiVersion: admission,
      kind: "ValidatingAdmissionPolicyBinding",
      metadata: { name, labels: { [owner]: name } },
      spec: { policyName: name, validationActions: ["Deny"] },
    },
  };
}
