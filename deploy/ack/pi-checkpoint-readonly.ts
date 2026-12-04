import { X509Certificate } from "node:crypto";

export const piCheckpointSqlKey = "pi-checkpoint-readonly.json";
export const piCheckpointSqlPath = ".secrets/p1/material/" + piCheckpointSqlKey;

type Profile = {
	schemaVersion: 1;
	host: string;
	port: 5432;
	database: string;
	user: string;
	password: string;
	caCertificate: string;
};

function badMaterial(): never {
	throw new Error("PI_CHECKPOINT_POD_LOSS_READ_ONLY_SERVICE_REQUIRED");
}

export function previewPiCheckpointSqlProfile(bytes: Buffer): Profile {
	if (bytes.length > 64 * 1024) badMaterial();
	try {
		const value = JSON.parse(
			new TextDecoder("utf-8", { fatal: true }).decode(bytes),
		) as Profile;
		if (
			!value ||
			typeof value !== "object" ||
			Object.keys(value).length !== 7 ||
			value.schemaVersion !== 1 ||
			(value.host !== "agent-infra-postgres.agent-infra-preview-p1.svc" &&
				value.host !==
					"agent-infra-postgres.agent-infra-preview-p1.svc.cluster.local") ||
			value.port !== 5432 ||
			typeof value.database !== "string" ||
			!/^[a-zA-Z0-9_.-]{1,63}$/u.test(value.database) ||
			typeof value.user !== "string" ||
			!/^[a-zA-Z0-9_.-]{1,63}$/u.test(value.user) ||
			typeof value.password !== "string" ||
			!/^[^\p{C}]{1,512}$/u.test(value.password) ||
			typeof value.caCertificate !== "string"
		)
			badMaterial();
		const chain = value.caCertificate
			.trim()
			.split(
				/(?<=-----END CERTIFICATE-----)\s*(?=-----BEGIN CERTIFICATE-----)/u,
			);
		if (
			!chain.every(
				(block) =>
					/^-----BEGIN CERTIFICATE-----\s+[A-Za-z0-9+/=\s]+-----END CERTIFICATE-----$/u.test(
						block,
					) && new X509Certificate(block).ca,
			)
		)
			badMaterial();
		return value;
	} catch {
		badMaterial();
	}
}

const namespace = "agent-infra-preview-p1";
const controller = "agent-infra-postgres";
const podName = controller + "-0";

type Kube = (args: string[], input?: string, timeoutMs?: number) => string;

function requireDatabaseTarget(ok: unknown): asserts ok {
	if (!ok) throw new Error("PI_CHECKPOINT_POD_LOSS_DATABASE_TARGET_MISMATCH");
}

function digest(ref: unknown) {
	return typeof ref === "string"
		? /^(?:[^@\s]+@)?(sha256:[a-f0-9]{64})$/u.exec(ref)?.[1]
		: undefined;
}

// hostaddr fixes the loopback transport while verify-full authenticates the Service DNS.
const queryScript = String.raw`
umask 077
work=$(mktemp -d /tmp/pi-checkpoint-readonly.XXXXXX)
cleanup() {
	unlink "$work/pgpass" 2>/dev/null || :
	unlink "$work/ca.pem" 2>/dev/null || :
	rmdir "$work" 2>/dev/null || :
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM
IFS= read -r pgpass
IFS= read -r trust
printf '%s' "$pgpass" | base64 -d > "$work/pgpass"
printf '%s' "$trust" | base64 -d > "$work/ca.pem"
unset pgpass trust
connection="host=$1 hostaddr=127.0.0.1 port=5432 dbname=$2 user=$3 sslmode=verify-full gssencmode=disable require_auth=scram-sha-256 connect_timeout=3"
shift 3
PGPASSFILE="$work/pgpass" PGSSLROOTCERT="$work/ca.pem" \
	psql -X -w -qAt --dbname "$connection" "$@" -f -
`;

export function previewPiCheckpointSqlReader(kube: Kube, bytes: Buffer) {
	const { host, port, database, user, password, caCertificate } =
		previewPiCheckpointSqlProfile(bytes);
	const sts = JSON.parse(
		kube(["get", "statefulset", controller, "-n", namespace, "-o", "json"]),
	);
	const template = sts.spec?.template?.spec?.containers;
	const image = digest(
		template?.length === 1 && template[0]?.name === "postgres"
			? template[0].image
			: undefined,
	);
	requireDatabaseTarget(
		sts.kind === "StatefulSet" &&
			sts.metadata?.namespace === namespace &&
			sts.metadata.name === controller &&
			!sts.metadata.deletionTimestamp &&
			typeof sts.metadata.uid === "string" &&
			sts.metadata.uid &&
			sts.spec?.replicas === 1 &&
			sts.status?.observedGeneration === sts.metadata.generation &&
			sts.status?.readyReplicas === 1 &&
			image,
	);
	function observe() {
		const pod = JSON.parse(
			kube(["get", "pod", podName, "-n", namespace, "-o", "json"]),
		);
		const owners = pod.metadata?.ownerReferences?.filter(
			(owner: { controller?: boolean }) => owner.controller === true,
		);
		const containers = pod.status?.containerStatuses;
		const actual =
			containers?.length === 1 && containers[0]?.name === "postgres"
				? containers[0]
				: undefined;
		requireDatabaseTarget(
			pod.kind === "Pod" &&
				pod.metadata?.namespace === namespace &&
				pod.metadata.name === podName &&
				!pod.metadata.deletionTimestamp &&
				typeof pod.metadata.uid === "string" &&
				pod.metadata.uid &&
				owners?.length === 1 &&
				owners[0].apiVersion === "apps/v1" &&
				owners[0].kind === "StatefulSet" &&
				owners[0].name === controller &&
				owners[0].uid === sts.metadata.uid &&
				pod.status?.phase === "Running" &&
				actual?.ready === true &&
				actual.state?.running &&
				digest(actual.imageID) === image &&
				typeof actual.containerID === "string" &&
				actual.containerID,
		);
		return {
			uid: pod.metadata.uid as string,
			containerID: actual.containerID as string,
		};
	}
	const original = observe();
	const passwordField = password
		.replaceAll("\\", "\\\\")
		.replaceAll(":", "\\:");
	const pgpass = [host, port, database, user, passwordField].join(":") + "\n";
	const sensitiveLines = [pgpass, caCertificate]
		.map((value) => Buffer.from(value).toString("base64"))
		.join("\n");
	return (query: string, values: Record<string, string | number>) => {
		const current = observe();
		requireDatabaseTarget(
			current.uid === original.uid &&
				current.containerID === original.containerID,
		);
		let result: string;
		try {
			result = kube(
				[
					"exec",
					"-i",
					"-n",
					namespace,
					podName,
					"-c",
					"postgres",
					"--",
					"/usr/bin/env",
					"-i",
					"PATH=/usr/local/bin:/usr/bin:/bin",
					"/bin/sh",
					"-ceu",
					queryScript,
					"pi-checkpoint-readonly",
					host,
					database,
					user,
					"-v",
					"ON_ERROR_STOP=1",
					...Object.entries(values).flatMap(([name, value]) => [
						"-v",
						name + "=" + value,
					]),
				],
				sensitiveLines + "\n" + query,
			);
		} catch {
			throw new Error("PI_CHECKPOINT_POD_LOSS_STORE_READ_FAILED");
		}
		const final = observe();
		requireDatabaseTarget(final.uid === current.uid && final.containerID === current.containerID);
		return result;
	};
}
