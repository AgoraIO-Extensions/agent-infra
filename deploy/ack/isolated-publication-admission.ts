import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";

const namespace = "ack-community-m1-4405";
const release = "ack4519-d215";
const revision = "30";
const history = `sh.helm.release.v1.${release}.v${revision}`;
const apiVersion = "admissionregistration.k8s.io/v1";
const name = "ack4405-publication-assembly-create";
const subject = /^github:repo:AgoraIO-Extensions@[1-9]\d{0,19}\/agent-infra@[1-9]\d{0,19}:environment:ack-4405-publication-assembly$/u;
const denial = "ACK_4405_PUBLICATION_CREATE_OUTSIDE_APPROVED_PLAN";
const kinds = { secrets: "Secret", configmaps: "ConfigMap", services: "Service" } as const;

type CreateResource = keyof typeof kinds;
type Write = { verb: string; namespace?: string; group: string; resource: string; name: string };
type Receipt = { status: string; executorSource: string; plan: string; writes: Write[];
	createGuard: { actor: string; namespaceUid: string } };

function requireGuard(value: unknown, code: string): asserts value {
	if (!value) throw new Error("ACK_4405_PUBLICATION_CREATE_GUARD_" + code);
}

export function assemblyWriter(env: NodeJS.ProcessEnv) {
	const actor = `github:repo:AgoraIO-Extensions@${env.GITHUB_REPOSITORY_OWNER_ID}/agent-infra@${env.GITHUB_REPOSITORY_ID}:environment:ack-4405-publication-assembly`;
	requireGuard(subject.test(actor), "INVALID");
	return actor;
}

export function assemblyCreateGuard(receipt: Receipt) {
	const { executorSource, plan, writes, createGuard } = receipt;
	requireGuard(receipt.status === "planned" && /^[a-f0-9]{40}$/u.test(executorSource) && /^[a-f0-9]{64}$/u.test(plan) &&
		subject.test(createGuard?.actor) && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u.test(createGuard?.namespaceUid) && Array.isArray(writes), "INVALID");
	const creates = writes.filter(({ verb }) => verb === "create");
	requireGuard(creates.length === 6 && creates.every((entry) => entry.namespace === namespace && entry.group === "" && Object.hasOwn(kinds, entry.resource)), "INVALID");
	const targets = (resource: CreateResource) => creates.filter((row) => row.resource === resource).map((row) => row.name).sort();
	const configuration = targets("secrets").filter((entry) => entry !== history);
	const maps = targets("configmaps");
	requireGuard(targets("secrets").includes(history) && configuration.length === 2 &&
		/^ack4519-api-configuration-[a-z0-9-]+-[a-f0-9]{10}$/u.test(configuration[0]!) &&
		/^ack4519-worker-configuration-[a-z0-9-]+-[a-f0-9]{10}$/u.test(configuration[1]!) &&
		maps.length === 2 && /^agent-infra-publication-admin-[a-f0-9]{12}$/u.test(maps[0]!) && maps[1] === "agent-infra-publication-proxy" &&
		isDeepStrictEqual(targets("services"), ["agent-infra-template-publication"]), "INVALID");

	const metadata = { name, annotations: {
		"agent-infra.agora.io/assembly-source": executorSource,
		"agent-infra.agora.io/assembly-plan": plan,
	} };
	const expectedSecret = `request.resource.resource == "secrets" && (object.metadata.name in ${JSON.stringify(configuration)} ? dyn(object).immutable == true && dyn(object).type == "Opaque" : ` +
		`object.metadata.name == ${JSON.stringify(history)} && dyn(object).type == "helm.sh/release.v1" && has(object.metadata.labels) && ` +
		`object.metadata.labels["owner"] == "helm" && object.metadata.labels["name"] == ${JSON.stringify(release)} && ` +
		`object.metadata.labels["version"] == ${JSON.stringify(revision)} && object.metadata.labels["status"] == "pending-upgrade")`;
	return { apiVersion: "v1", kind: "List", items: [
		{ apiVersion, kind: "ValidatingAdmissionPolicy", metadata, spec: {
			failurePolicy: "Fail",
			matchConstraints: { matchPolicy: "Exact", namespaceSelector: {}, objectSelector: {}, resourceRules: [
				{ apiGroups: [""], apiVersions: ["v1"], operations: ["CREATE"], resources: Object.keys(kinds), scope: "Namespaced" },
			] },
			matchConditions: [{ name: "assembly-writer", expression: `request.userInfo.username == ${JSON.stringify(createGuard.actor)}` }],
			validations: [
				{ expression: `request.namespace == ${JSON.stringify(namespace)} && dyn(namespaceObject.metadata).uid == ${JSON.stringify(createGuard.namespaceUid)}`, message: denial, reason: "Forbidden" },
				{ expression: `(${expectedSecret}) || (request.resource.resource == "configmaps" && object.metadata.name in ${JSON.stringify(maps)}) || ` +
					`(request.resource.resource == "services" && object.metadata.name == "agent-infra-template-publication")`, message: denial, reason: "Forbidden" },
			],
		} },
		{ apiVersion, kind: "ValidatingAdmissionPolicyBinding", metadata, spec: { policyName: name, validationActions: ["Deny"] } },
	] };
}

type Guard = ReturnType<typeof assemblyCreateGuard>;
// The API must reject the synthetic dry-run through this binding under the current identity.
export function assertAssemblyCreateGuard(expected: Guard, get: (kind: string) => Record<string, any>,
	probe: (path: string, object: object) => { status: number | null; stdout: string; stderr: string }) {
	const check = `ValidatingAdmissionPolicy '${name}' with binding '${name}' denied request: ${denial}`;
	try {
		for (const desired of expected.items) {
			const observed = get(desired.kind);
			requireGuard(observed?.apiVersion === apiVersion && observed?.kind === desired.kind && observed.metadata?.name === name &&
				Object.entries(desired.metadata.annotations).every(([key, value]) => observed.metadata.annotations?.[key] === value) &&
				isDeepStrictEqual(observed.spec, desired.spec), "UNVERIFIED");
			if (desired.kind === "ValidatingAdmissionPolicy") requireGuard(Number.isInteger(observed.metadata.generation) && observed.metadata.generation > 0 &&
				observed.status?.observedGeneration === observed.metadata.generation &&
				observed.status?.typeChecking && !observed.status.typeChecking.expressionWarnings?.length, "UNVERIFIED");
		}
		for (const [resource, kind] of Object.entries(kinds)) {
			const spec = kind === "Service" ? { spec: { ports: [{ port: 443 }] } } : {};
			const object = { apiVersion: "v1", kind, metadata: { name: "ack4405-publication-assembly-create-probe", namespace }, ...spec };
			const response = probe(`/api/v1/namespaces/${namespace}/${resource}?dryRun=All`, object);
			requireGuard(response.status === 1 && response.stderr.startsWith("Error from server (Forbidden):") && response.stderr.includes(check), "UNVERIFIED");
		}
		// An allowed dry-run also detects a policy that rejects everything, including the initial history write.
		const labels = { owner: "helm", name: release, version: revision, status: "pending-upgrade" };
		const allowed = probe(`/api/v1/namespaces/${namespace}/secrets?dryRun=All`, {
			apiVersion: "v1", kind: "Secret", type: "helm.sh/release.v1", metadata: { name: history, namespace, labels },
		});
		requireGuard(allowed.status === 0, "UNVERIFIED");
		const confirmed = JSON.parse(allowed.stdout);
		requireGuard(confirmed?.apiVersion === "v1" && confirmed.kind === "Secret" && confirmed.type === "helm.sh/release.v1" &&
			confirmed.metadata?.namespace === namespace && confirmed.metadata.name === history &&
			isDeepStrictEqual(confirmed.metadata.labels, labels), "UNVERIFIED");
	} catch {
		throw new Error("ACK_4405_PUBLICATION_CREATE_GUARD_UNVERIFIED");
	}
}

export const assemblyCreateGuardName = name;

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	try {
		const [, , receiptPath, approved] = process.argv;
		requireGuard(process.argv.length === 4 && /^[a-f0-9]{64}$/u.test(approved ?? ""), "INVALID");
		const receipt = JSON.parse(readFileSync(receiptPath!, "utf8"));
		const head = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
		requireGuard(receipt.plan === approved && receipt.executorSource === head, "INVALID");
		console.log(JSON.stringify(assemblyCreateGuard(receipt)));
	} catch {
		console.error("ACK_4405_PUBLICATION_CREATE_GUARD_INVALID");
		process.exitCode = 1;
	}
}
