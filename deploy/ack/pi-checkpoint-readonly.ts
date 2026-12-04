import { spawn, spawnSync } from "node:child_process";
import { X509Certificate } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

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

type Kube = (args: string[]) => string;

function requireDatabaseTarget(ok: unknown): asserts ok {
	if (!ok) throw new Error("PI_CHECKPOINT_POD_LOSS_DATABASE_TARGET_MISMATCH");
}

function digest(ref: unknown) {
	return typeof ref === "string"
		? /^(?:[^@\s]+@)?(sha256:[a-f0-9]{64})$/u.exec(ref)?.[1]
		: undefined;
}

export type PiCheckpointSqlReference = { uid: string; resourceVersion: string };

export function readPreviewPiCheckpointSqlMaterial(
	kube: Kube,
	reference: PiCheckpointSqlReference,
) {
	const controlNamespace = "agent-infra-preview-control";
	const name = "p1-pi-checkpoint-readonly";
	try {
		const secret = JSON.parse(
			kube(["get", "secret", name, "-n", controlNamespace, "-o", "json"]),
		);
		const bytes = secret.data?.[piCheckpointSqlKey];
		if (
			secret.apiVersion !== "v1" ||
			secret.kind !== "Secret" ||
			secret.type !== "Opaque" ||
			secret.metadata?.namespace !== controlNamespace ||
			secret.metadata.name !== name ||
			secret.metadata.labels?.["agent-infra.agora.io/preview-input"] !== name ||
			secret.metadata.deletionTimestamp ||
			secret.metadata.uid !== reference.uid ||
			secret.metadata.resourceVersion !== reference.resourceVersion ||
			typeof bytes !== "string" ||
			Object.keys(secret.data).length !== 1 ||
			bytes.length > 90_000
		)
			badMaterial();
		const material = Buffer.from(bytes, "base64");
		if (material.toString("base64") !== bytes) badMaterial();
		return material;
	} catch {
		badMaterial();
	}
}

export function installPreviewPiCheckpointSqlClient(
	work: string,
	env: NodeJS.ProcessEnv,
) {
	const tools = join(work, "postgres-client");
	const script = fileURLToPath(
		new URL("./install-preview-postgres-client.sh", import.meta.url),
	);
	const result = spawnSync("bash", [script, tools], {
		env,
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
		timeout: 100_000,
	});
	if (
		result.status !== 0 ||
		!/^psql \(PostgreSQL\) 16\.15\b/u.test(result.stdout)
	)
		throw new Error("PI_CHECKPOINT_POD_LOSS_DATABASE_CLIENT_UNAVAILABLE");
	return {
		executable: join(tools, "usr/lib/postgresql/16/bin/psql"),
		libraryPath: join(tools, "usr/lib/x86_64-linux-gnu"),
	};
}

type Client = { executable: string; libraryPath: string };
type ReadSql = (
	query: string,
	values: Record<string, string | number>,
) => string;

function openDatabaseTunnel(kubeconfig: string, env: NodeJS.ProcessEnv) {
	const tunnel = spawn(
		"kubectl",
		[
			"--kubeconfig",
			kubeconfig,
			"-n",
			namespace,
			"port-forward",
			"--address=127.0.0.1",
			"pod/" + podName,
			":5432",
		],
		{ env, stdio: ["ignore", "pipe", "ignore"] },
	);
	const lines = createInterface({ input: tunnel.stdout });
	const closed = new Promise<void>((resolve) =>
		tunnel.once("close", () => resolve()),
	);
	let limit: NodeJS.Timeout;
	const port = new Promise<number>((resolve, reject) => {
		const fail = () =>
			reject(new Error("PI_CHECKPOINT_POD_LOSS_DATABASE_TUNNEL_UNAVAILABLE"));
		limit = setTimeout(fail, 8000);
		tunnel.once("error", fail);
		tunnel.once("close", fail);
		lines.on("line", (line) => {
			const match =
				/^Forwarding from 127\.0\.0\.1:([1-9]\d{0,4}) -> 5432$/u.exec(line);
			if (match && Number(match[1]) <= 65535) resolve(Number(match[1]));
		});
	}).finally(() => {
		clearTimeout(limit);
		lines.close();
		tunnel.stdout.resume();
	});
	return { tunnel, port, closed };
}

export async function previewPiCheckpointSqlReader<T>(
	kube: Kube,
	bytes: Buffer,
	{
		work,
		kubeconfig,
		env,
		client,
	}: {
		work: string;
		kubeconfig: string;
		env: NodeJS.ProcessEnv;
		client: Client;
	},
	use: (read: ReadSql) => T | Promise<T>,
) {
	const { host, database, user, password, caCertificate } =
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
	const { tunnel, port, closed } = openDatabaseTunnel(kubeconfig, env);
	const verifyTarget = () => {
		const current = observe();
		requireDatabaseTarget(
			current.uid === original.uid &&
				current.containerID === original.containerID &&
				tunnel.exitCode === null &&
				tunnel.signalCode === null,
		);
	};
	try {
		const localPort = await port;
		verifyTarget();
		const auth = mkdtempSync(join(work, "pi-checkpoint-sql-"));
		try {
			const pgpass = join(auth, "pgpass");
			const ca = join(auth, "ca.pem");
			const passwordField = password
				.replaceAll("\\", "\\\\")
				.replaceAll(":", "\\:");
			writeFileSync(
				pgpass,
				[host, localPort, database, user, passwordField].join(":") + "\n",
				{ flag: "wx", mode: 0o600 },
			);
			writeFileSync(ca, caCertificate, { flag: "wx", mode: 0o600 });
			// libpq authenticates the service DNS before SCRAM on the same TLS connection.
			const connection = `host=${host} hostaddr=127.0.0.1 port=${localPort} dbname=${database} user=${user} sslmode=verify-full gssencmode=disable require_auth=scram-sha-256 connect_timeout=3`;
			return await use((query, values) => {
				verifyTarget();
				const result = spawnSync(
					client.executable,
					[
						"-X",
						"-w",
						"-qAt",
						"--dbname",
						connection,
						"-v",
						"ON_ERROR_STOP=1",
						...Object.entries(values).flatMap(([name, value]) => [
							"-v",
							name + "=" + value,
						]),
						"-f",
						"-",
					],
					{
						env: {
							PGPASSFILE: pgpass,
							PGSSLROOTCERT: ca,
							LD_LIBRARY_PATH: client.libraryPath,
						},
						input: query,
						encoding: "utf8",
						timeout: 4000,
						maxBuffer: 512 * 1024,
					},
				);
				if (result.status !== 0)
					throw new Error("PI_CHECKPOINT_POD_LOSS_STORE_READ_FAILED");
				verifyTarget();
				return result.stdout.trim();
			});
		} finally {
			rmSync(auth, { recursive: true, force: true });
		}
	} finally {
		tunnel.kill("SIGKILL");
		await closed;
	}
}
