export type RunnerCommandResult = { status: number; stdout: string };
export type RunnerKubectl = { kubectl(args: string[], input?: string): Promise<RunnerCommandResult> };

type StatusInstaller = RunnerKubectl & {
	/** Both clients are already bound to the approved cluster and existing installer identity. */
	helm(args: string[]): Promise<RunnerCommandResult>;
};
type RunnerTarget = { kubeSystemUid: string };
type SecretState = { state: "missing" | "unknown" } | { state: "present"; keys: string[] };

const controllerNamespace = "arc-systems";
export const runnerSecretTargets = {
	app: { namespace: "agent-infra-runners", name: "arc-github-app" },
	deployer: { namespace: "agent-infra-deployer", name: "production-deployer" },
} as const;
const runnerNamespace = runnerSecretTargets.app.namespace;

export async function checkedRunnerCommand(command: () => Promise<RunnerCommandResult>, failure: string) {
	try {
		const result = await command();
		if (result.status === 0 && typeof result.stdout === "string") return result.stdout;
	} catch {
		// The command adapter can include response details in an error.
	}
	throw new Error(failure);
}

export function runnerKubectl(io: RunnerKubectl, args: string[], failure: string, input?: string) {
	return checkedRunnerCommand(() => io.kubectl(["--request-timeout=30s", ...args], input), failure);
}

export async function requireRunnerCluster(expected: string, io: RunnerKubectl) {
	const failure = "RUNNER_CLUSTER_UID_INVALID";
	if (typeof expected !== "string" || !expected || expected.trim() !== expected) throw new Error(failure);
	const actual = await runnerKubectl(io, ["get", "namespace", "kube-system", "-o", "jsonpath={.metadata.uid}"], failure);
	if (actual.replace(/\n+$/u, "") !== expected) throw new Error(failure);
}

async function secretState(io: RunnerKubectl, target: (typeof runnerSecretTargets)[keyof typeof runnerSecretTargets]): Promise<SecretState> {
	const { namespace, name } = target;
	const template = 'go-template={{if and (eq .kind "Secret") (eq .metadata.namespace "' + namespace +
		'") (eq .metadata.name "' + name + '")}}keys{{range $key, $_ := .data}}{{"\\n"}}{{$key}}{{end}}{{else}}unknown{{end}}';
	try {
		const raw = await runnerKubectl(io, ["-n", namespace, "get", "secret", name, "--ignore-not-found", "-o", template],
			"RUNNER_STATUS_SECRET_UNKNOWN");
		if (raw === "") return { state: "missing" };
		const [proof, ...keys] = raw.split("\n");
		if (proof === "keys" && keys.every(key => key.length <= 253 && /^[A-Za-z0-9._-]+$/u.test(key)) &&
			new Set(keys).size === keys.length) {
			return { state: "present", keys: keys.sort() };
		}
	} catch {
		// A failed lookup is inconclusive. In particular, do not forward Go template diagnostics.
	}
	return { state: "unknown" };
}

export async function readRunnerStatus(target: RunnerTarget, io: StatusInstaller) {
	await requireRunnerCluster(target?.kubeSystemUid, io);
	const releases = [];
	for (const namespace of [controllerNamespace, runnerNamespace]) {
		const output = await checkedRunnerCommand(() => io.helm(["list", "-n", namespace]), "RUNNER_STATUS_HELM_FAILED");
		releases.push({ namespace, output });
	}
	const objects = [];
	for (const [namespace, kinds] of [[runnerNamespace, "autoscalingrunnersets,ephemeralrunners,pods"], [controllerNamespace, "pods"]] as const) {
		const output = await runnerKubectl(io, ["-n", namespace, "get", kinds, "-o", "wide"], "RUNNER_STATUS_OBJECTS_FAILED");
		objects.push({ namespace, output });
	}
	const secrets = [];
	for (const target of Object.values(runnerSecretTargets)) {
		secrets.push({ ...target, ...await secretState(io, target) });
	}
	return { releases, objects, secrets };
}
