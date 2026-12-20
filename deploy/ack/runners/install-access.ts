import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";

type Lane = { cluster: { kubeSystemUid: string } };

/** The caller binds kubectl to the approved deployment API endpoint and existing installer identity. */
type AccessInstaller = {
	kubectl(args: string[], input?: string): Promise<{ status: number; stdout: string; stderr: string }>;
};

const control = "agent-infra-preview-control";
const backup = "p1-certificate-backup";
// Compare field values before formatting so annotation whitespace cannot become a valid marker.
const certificateOwner = 'go-template={{if and (eq .kind "Secret") (eq .type "Opaque") ' +
	'(eq .metadata.name "' + backup + '") (eq .metadata.namespace "' + control + '") .metadata.annotations ' +
	'(eq (index .metadata.annotations "agent-infra.agora.io/certificate-backup") "p1")}}owned{{else}}foreign{{end}}';
const clusterError = "RUNNER_ACCESS_CLUSTER_UID_INVALID";
const draftError = "RUNNER_ACCESS_NAMESPACE_DRAFT_INVALID";

const manifests = {
	productionRead: ["agent-infra-production-read", "production-workload-read.yaml"],
	previewStatus: ["agent-infra-preview-status", "preview-status-namespace.yaml"],
	previewLogs: ["preview-logs-installer", "preview-log-access.yaml"],
	previewCertificate: ["preview-certificate-installer", "preview-certificate.yaml"],
} as const;

function manifest(filename: string) {
	try {
		return readFileSync(new URL("./access/" + filename, import.meta.url), "utf8");
	} catch {
		throw new Error("RUNNER_ACCESS_MANIFEST_INVALID");
	}
}

async function command(io: AccessInstaller, args: string[], failure: string, input?: string) {
	try {
		const result = await io.kubectl(["--request-timeout=30s", ...args], input);
		if (result.status === 0 && typeof result.stdout === "string") return result.stdout;
	} catch {
		// The adapter can embed private command output in transport errors.
	}
	throw new Error(failure);
}

async function requireCluster(lane: Lane, io: AccessInstaller) {
	const expected = lane?.cluster?.kubeSystemUid;
	if (typeof expected !== "string" || !expected || expected.trim() !== expected) throw new Error(clusterError);
	const actual = await command(io, ["get", "namespace", "kube-system", "-o", "jsonpath={.metadata.uid}"], clusterError);
	if (actual.replace(/\n+$/u, "") !== expected) throw new Error(clusterError);
}

async function apply(io: AccessInstaller, [manager, filename]: (typeof manifests)[keyof typeof manifests]) {
	await command(io, ["apply", "--server-side", "--field-manager=" + manager, "-f", "-"],
		"RUNNER_ACCESS_APPLY_FAILED", manifest(filename));
}

export async function installProductionRead(lane: Lane, io: AccessInstaller) {
	await requireCluster(lane, io);
	await apply(io, manifests.productionRead);
}

export async function installPreviewStatus(lane: Lane, io: AccessInstaller) {
	await requireCluster(lane, io);
	await apply(io, manifests.previewStatus);
}

export async function installPreviewLogs(lane: Lane, io: AccessInstaller) {
	await requireCluster(lane, io);
	await apply(io, manifests.previewLogs);
}

export async function installPreviewCertificate(lane: Lane, io: AccessInstaller) {
	await requireCluster(lane, io);
	const draft = await command(io, ["create", "namespace", control, "--dry-run=client", "-o", "json"], draftError);
	const namespace = { apiVersion: "v1", kind: "Namespace", metadata: { name: control } };
	try {
		const { metadata, spec = {}, status = {}, ...identity } = JSON.parse(draft);
		const { creationTimestamp = null, ...draftName } = metadata;
		if (!isDeepStrictEqual(identity, { apiVersion: namespace.apiVersion, kind: namespace.kind }) ||
			!isDeepStrictEqual(draftName, namespace.metadata) || creationTimestamp !== null ||
			!isDeepStrictEqual(spec, {}) || !isDeepStrictEqual(status, {})) throw new Error();
	} catch {
		throw new Error(draftError);
	}
	await command(io, ["apply", "--server-side", "-f", "-"], "RUNNER_ACCESS_NAMESPACE_APPLY_FAILED", JSON.stringify(namespace));

	const readOwner = () => command(io, ["-n", control, "get", "secret", backup, "--ignore-not-found", "-o", certificateOwner],
		"RUNNER_ACCESS_CERTIFICATE_READ_FAILED");
	let identity = await readOwner();
	if (identity === "") {
		const failure = "RUNNER_ACCESS_CERTIFICATE_CREATE_FAILED";
		const created = await command(io, ["create", "-f", "-", "-o", "name"], failure, manifest("preview-certificate-slot.yaml"));
		if (created.replace(/\n+$/u, "") !== "secret/" + backup) throw new Error(failure);
		identity = await readOwner();
	}
	if (identity !== "owned") throw new Error("RUNNER_ACCESS_CERTIFICATE_OWNER_INVALID");

	await apply(io, manifests.previewCertificate);
}
