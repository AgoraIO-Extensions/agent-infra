export type BrowserConfig = { image: string; nodeImage: string };
export const acceptanceAppLabel = "agent-infra-acceptance";
const noPrivileges = { allowPrivilegeEscalation: false, capabilities: { drop: ["ALL"] } };

export function browserPolicy(namespace: string) {
  return {
    apiVersion: "networking.k8s.io/v1",
    kind: "NetworkPolicy",
    metadata: { name: "acceptance", namespace },
    spec: {
      podSelector: {},
      policyTypes: ["Ingress", "Egress"],
      ingress: [],
      egress: [
        {
          to: [
            {
              namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": "kube-system" } },
              podSelector: { matchLabels: { "k8s-app": "kube-dns" } },
            },
          ],
          ports: [
            { protocol: "UDP", port: 53 },
            { protocol: "TCP", port: 53 },
          ],
        },
        {
          to: [
            {
              ipBlock: {
                cidr: "0.0.0.0/0",
                except: [
                  "10.0.0.0/8",
                  "172.16.0.0/12",
                  "192.168.0.0/16",
                  "100.64.0.0/10",
                  "169.254.0.0/16",
                  "127.0.0.0/8",
                  "0.0.0.0/8",
                  "224.0.0.0/4",
                  "240.0.0.0/4",
                ],
              },
            },
          ],
          ports: [{ protocol: "TCP", port: 443 }],
        },
      ],
    },
  };
}

export function browserPod({ namespace, role, config }: { namespace: string; role: string; config: BrowserConfig }) {
  if (role !== "owner") throw Error("Invalid acceptance role");
  for (const ref of [config.image, config.nodeImage]) {
    if (typeof ref !== "string" || !/^[a-z0-9][a-z0-9.\-/]*(?::[\w.-]+)?@sha256:[0-9a-f]{64}$/.test(ref))
      throw Error("Acceptance browser images must be pinned by digest");
  }
  return {
    apiVersion: "v1",
    kind: "Pod",
    metadata: {
      name: role,
      namespace,
      labels: { "app.kubernetes.io/name": acceptanceAppLabel, "alibabacloud.com/eci": "true" },
      annotations: { "k8s.aliyun.com/eci-auto-imc": "false" },
    },
    spec: {
      automountServiceAccountToken: false,
      enableServiceLinks: false,
      restartPolicy: "Never",
      activeDeadlineSeconds: 14_400,
      terminationGracePeriodSeconds: 3,
      securityContext: { runAsNonRoot: true, runAsUser: 1001, runAsGroup: 1001, fsGroup: 1001 },
      imagePullSecrets: [{ name: "browser-pull" }],
      volumes: [
        { name: "work", emptyDir: {} },
        { name: "shm", emptyDir: { medium: "Memory", sizeLimit: "512Mi" } },
      ],
      initContainers: [
        {
          name: "node",
          image: config.nodeImage,
          securityContext: noPrivileges,
          command: [
            "/bin/sh",
            "-ec",
            "mkdir -p /workspace/x11 /workspace/inputs && chmod 1777 /workspace/x11 && cp /home/runner/externals/node24/bin/node /workspace/node && chmod 0555 /workspace/node",
          ],
          resources: { requests: { cpu: "250m", memory: "256Mi" }, limits: { cpu: "250m", memory: "256Mi" } },
          volumeMounts: [{ name: "work", mountPath: "/workspace" }],
        },
      ],
      containers: [
        {
          name: "browser",
          image: config.image,
          securityContext: noPrivileges,
          command: [
            "/bin/sh",
            "-ec",
            "while [ ! -f /workspace/inputs/ready ]; do sleep 1; done; exec /bin/bash /workspace/acceptance-display.sh",
          ],
          resources: { requests: { cpu: "1", memory: "2Gi" }, limits: { cpu: "1", memory: "2Gi" } },
          volumeMounts: [
            { name: "work", mountPath: "/workspace" },
            { name: "work", subPath: "x11", mountPath: "/tmp/.X11-unix" },
            { name: "shm", mountPath: "/dev/shm" },
          ],
        },
      ],
    },
  };
}
