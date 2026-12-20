import assert from "node:assert/strict";
import { randomInt, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { setTimeout } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { parseDocument } from "yaml";
import type { prepareSelectedProductionWorkloadAdoption } from "../production-workload-adoption.ts";
import { kinds, policies } from "./production-workload-policy.ts";
import { renderRunnerAdmission } from "./render-admission.ts";

const namespace = "agent-infra";
const roleName = "production-deployer-release-workloads";
const roleMarker = "production-release-workloads";
const marker = "agent-infra.agora.io/role";
const grantAttempt = "agent-infra.agora.io/workload-grant-attempt";
const manager = "agent-infra-production-workloads";
const rbac = "rbac.authorization.k8s.io";
const ownerInvalid = "RUNNER_WORKLOAD_BINDING_OWNER_INVALID";
const roleInvalid = "RUNNER_WORKLOAD_ROLE_INVALID";
const grantInvalid = "RUNNER_WORKLOAD_GRANT_INVALID";

type Result = { status: number; stdout: string; stderr: string };
type SelectedInput = Parameters<typeof prepareSelectedProductionWorkloadAdoption>[0];
type AdoptionInput = Omit<SelectedInput, "installer">;
type WorkloadSource = Omit<AdoptionInput, "serverVersion" | "namespaceUid"> & {
	installer: Pick<SelectedInput["installer"], "chart" | "requireUnchanged">;
	workload: { prepareSelectedProductionWorkloadAdoption(input: AdoptionInput): ReturnType<typeof prepareSelectedProductionWorkloadAdoption> };
};
type Installer = {
	/** Load through the existing protected installer after binding the deployment identity and API endpoint. */
	prepare(): Promise<WorkloadSource>;
	kubectl(args: string[], input?: string): Promise<Result>;
	delay?(ms: number): Promise<void>;
};
type Binding = {
	apiVersion?: string;
	kind?: string;
	metadata?: {
		name?: string;
		namespace?: string;
		uid?: string;
		resourceVersion?: string;
		annotations?: Record<string, string>;
		ownerReferences?: unknown[];
	};
	roleRef?: unknown;
	subjects?: unknown;
};

function readJson<T>(text: string, error: string): T {
	try { return JSON.parse(text) as T; } catch { throw new Error(error); }
}

function workloadProbe(kind: keyof typeof kinds, name: string) {
	const labels = { app: name };
	const pod = {
		restartPolicy: kind === "Job" ? "Never" : "Always",
		containers: [{ name: "probe", image: "registry.invalid/probe" }],
	};
	const controller = kind === "Deployment" || kind === "StatefulSet";
	return {
		apiVersion: kind === "Pod" ? "v1" : kind === "Job" ? "batch/v1" : "apps/v1",
		kind,
		metadata: { name, namespace },
		spec: kind === "Pod" ? pod : {
			template: { metadata: { labels }, spec: pod },
			...(controller ? { selector: { matchLabels: labels } } : {}),
			...(kind === "StatefulSet" ? { serviceName: name } : {}),
		},
	};
}

async function confirmDenial(io: Installer, input: string, resource: string, name: string, policy: string, code: string) {
	// kubectl renders the APIStatus Invalid cause for a CEL rejection as one diagnostic.
	const expected = "The " + resource + " " + JSON.stringify(name) + " is invalid: : " +
		"ValidatingAdmissionPolicy '" + policy + "' with binding '" + policy + "' denied request: " + code;
	for (let attempt = 0; attempt < 15; attempt += 1) {
		const response = await io.kubectl(["create", "--dry-run=server", "-f", "-", "-o", "name"], input).catch(() => undefined);
		if (response?.status !== 0) {
			const diagnostics = (response?.stderr ?? "").trimEnd().split(/\r?\n/u)
				.filter(line => line && !line.startsWith("Warning: "));
			assert(diagnostics.length === 1 && diagnostics[0] === expected, "RUNNER_WORKLOAD_ADMISSION_PROBE_FAILED");
			return;
		}
		await (io.delay ?? setTimeout)(1000);
	}
	throw new Error("RUNNER_WORKLOAD_ADMISSION_INACTIVE");
}

/** Install the existing workload and publication guards before exposing the fixed workload Role. */
export async function installProductionWorkloads(io: Installer): Promise<void> {
	const { workload, installer, ...source } = await io.prepare();
	installer.requireUnchanged();
	const kubectl = async (args: string[], input?: string, error = "RUNNER_WORKLOAD_KUBECTL_FAILED") => {
		const response = await io.kubectl(args, input).catch(() => undefined);
		assert(response?.status === 0, error);
		return response.stdout.trim();
	};
	const namespaceUid = () => kubectl(["get", "namespace", namespace, "-o", "jsonpath={.metadata.uid}"]);
	const uid = await namespaceUid();
	assert(uid, "RUNNER_WORKLOAD_NAMESPACE_UNAVAILABLE");
	const serverVersion = readJson<{ serverVersion?: { gitVersion?: string } }>(
		await kubectl(["version", "-o", "json"]), "RUNNER_WORKLOAD_SERVER_VERSION_INVALID",
	)?.serverVersion?.gitVersion;
	assert(typeof serverVersion === "string" && /^v?\d+\.\d+\.\d+(?:[-+][a-zA-Z0-9._+-]+)?$/u.test(serverVersion),
		"RUNNER_WORKLOAD_SERVER_VERSION_INVALID");

	const adoption = await workload.prepareSelectedProductionWorkloadAdoption({ ...source, namespaceUid: uid, serverVersion });
	const admission = policies(adoption.objects, adoption.workerAnnotationExpression, adoption.workerAnnotationVariable);
	const combined = { ...admission, items: [...admission.items, ...renderRunnerAdmission("production-publication-service-admission")] };

	const owners = [{ apiVersion: "v1", kind: "Namespace", name: namespace, uid }];
	const roleRef = { apiGroup: rbac, kind: "Role", name: roleName };
	const subjects = [{ kind: "ServiceAccount", name: "production-deployer", namespace: "agent-infra-deployer" }];
	const readBinding = async () => {
		const raw = await kubectl(["-n", namespace, "get", "rolebinding", roleName, "--ignore-not-found", "-o", "json"]);
		return raw ? readJson<Binding>(raw, ownerInvalid) : undefined;
	};
	const owns = (binding: Binding | undefined) =>
		binding?.apiVersion === `${rbac}/v1` && binding.kind === "RoleBinding" &&
		binding.metadata?.name === roleName && binding.metadata.namespace === namespace &&
		isDeepStrictEqual(binding.metadata.ownerReferences, owners);
	const preconditions = (binding: Binding) => {
		assert(owns(binding), ownerInvalid);
		const { uid, resourceVersion } = binding.metadata!;
		assert(typeof uid === "string" && uid && typeof resourceVersion === "string" && resourceVersion, ownerInvalid);
		return { uid, resourceVersion };
	};
	const withdraw = (binding: Binding) => kubectl([
		"delete", "--raw", `/apis/${rbac}/v1/namespaces/${namespace}/rolebindings/${roleName}`, "-f", "-",
	], JSON.stringify({ apiVersion: "v1", kind: "DeleteOptions", preconditions: preconditions(binding) }));
	const stable = async () => {
		assert(await namespaceUid() === uid, "RUNNER_WORKLOAD_NAMESPACE_CHANGED");
		adoption.requireUnchanged();
	};

	await stable();
	const previous = await readBinding();
	if (previous) await withdraw(previous);

	const installedRole = await kubectl([
		"-n", namespace, "get", "role", roleName, "--ignore-not-found", "-o",
		'go-template={{.metadata.name}}/{{if .metadata.labels}}{{index .metadata.labels "agent-infra.agora.io/role"}}{{end}}',
	]);
	assert(!installedRole || installedRole === `${roleName}/${roleMarker}`, roleInvalid);
	const apply = (body: unknown) => kubectl(["apply", "--server-side", `--field-manager=${manager}`, "-f", "-"], JSON.stringify(body));
	await apply(combined);

	for (const kind of ["Pod", "Job", "Deployment", "StatefulSet"] as const) {
		const name = `production-rbac-probe-${randomInt(32768)}`;
		await confirmDenial(io, JSON.stringify(workloadProbe(kind, name)), kinds[kind].resource, name,
			`agent-infra-production-release-${kinds[kind].resource}`, "PRODUCTION_RELEASE_WORKLOAD_NAME");
	}

	const probe = `production-rbac-probe-${randomInt(32768)}`;
	const draft = await kubectl([
		"-n", namespace, "create", "service", "clusterip", probe, "--tcp=443:8443", "--dry-run=client", "-o", "json",
	]);
	const service = readJson<{ kind?: string; metadata?: { name?: string; namespace?: string } }>(draft, "RUNNER_WORKLOAD_SERVICE_PROBE_INVALID");
	assert(service?.kind === "Service" && service.metadata?.name === probe && service.metadata.namespace === namespace,
		"RUNNER_WORKLOAD_SERVICE_PROBE_INVALID");
	await confirmDenial(io, draft, "services", probe, "agent-infra-production-publication-service", "PRODUCTION_PUBLICATION_SERVICE_NAME");

	const role = parseDocument(readFileSync(new URL("./workload/production-workload-role.yaml", import.meta.url), "utf8"));
	assert(role.errors.length === 0, roleInvalid);
	const expected = role.toJS() as { rules: unknown };
	await apply(expected);
	const installed = readJson<{ metadata?: { name?: string; namespace?: string; labels?: Record<string, string> }; rules?: unknown }>(
		await kubectl(["-n", namespace, "get", "role", roleName, "-o", "json"]), roleInvalid,
	);
	assert(installed?.metadata?.name === roleName && installed.metadata.namespace === namespace &&
		installed.metadata.labels?.[marker] === roleMarker && isDeepStrictEqual(installed.rules, expected.rules), roleInvalid);
	await stable();

	const attempt = randomUUID();
	const request = {
		apiVersion: `${rbac}/v1`,
		kind: "RoleBinding",
		metadata: { name: roleName, namespace, ownerReferences: owners, annotations: { [grantAttempt]: attempt } },
		roleRef,
		subjects,
	};
	const matchesAttempt = (binding: Binding | undefined): binding is Binding =>
		owns(binding) && binding?.metadata?.annotations?.[grantAttempt] === attempt &&
		isDeepStrictEqual(binding.roleRef, roleRef) && isDeepStrictEqual(binding.subjects, subjects);
	let created: Binding | undefined;
	try {
		const response = readJson<Binding>(await kubectl(["create", "-f", "-", "-o", "json"], JSON.stringify(request)), grantInvalid);
		assert(matchesAttempt(response), grantInvalid);
		preconditions(response);
		created = response;
		await stable();
	} catch (cause) {
		// Recover an uncertain create only when the named read identifies this attempt.
		if (created) {
			await withdraw(created);
		} else {
			const observed = await readBinding();
			if (matchesAttempt(observed)) {
				try {
					await stable();
				} finally {
					await withdraw(observed);
				}
			}
		}
		throw cause;
	}
}
