import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

export const postgresHbaName = "agent-infra-postgres-hba";
const volumeName = "postgres-hba";
const mountPath = "/var/run/agent-infra/postgres-hba";
const tlsPath = "/var/run/agent-infra/postgres-tls";
const postgresArgs = [
	"-c", "ssl=on",
	"-c", `ssl_cert_file=${tlsPath}/tls.crt`,
	"-c", `ssl_key_file=${tlsPath}/tls.key`,
	"-c", `hba_file=${mountPath}/pg_hba.conf`,
];

export function postgresHbaVolume(configMap: any, statefulSet: any) {
	const contents = configMap?.data?.["pg_hba.conf"];
	const reader =
		typeof contents === "string" &&
		/^hostssl "([a-z_][a-z0-9_]{0,62})" "([a-z_][a-z0-9_]{0,62})" 127\.0\.0\.1\/32 scram-sha-256$/mu.exec(contents);
	const template = statefulSet?.spec?.template;
	const pod = template?.spec;
	const pg = pod?.containers?.[0];
	if (
		configMap?.apiVersion !== "v1" ||
		configMap.kind !== "ConfigMap" ||
		configMap.metadata?.name !== postgresHbaName ||
		configMap.binaryData !== undefined ||
		!reader ||
		Object.keys(configMap.data).length !== 1 ||
		statefulSet?.apiVersion !== "apps/v1" ||
		statefulSet.kind !== "StatefulSet" ||
		statefulSet.metadata?.name !== "agent-infra-postgres" ||
		pod?.containers?.length !== 1 ||
		pg.name !== "postgres" ||
		pg.env?.find((entry: any) => entry.name === "POSTGRES_USER")?.value === reader[2] ||
		pg.command ||
		pg.args?.length !== postgresArgs.length ||
		!postgresArgs.every((arg, index) => pg.args[index] === arg) ||
		!pg.volumeMounts?.some((mount: any) =>
			mount.name === volumeName && mount.mountPath === mountPath &&
			mount.readOnly === true && Object.keys(mount).length === 3) ||
		pod.initContainers?.some((container: any) =>
			container.volumeMounts?.some((mount: any) => mount.name === volumeName))
	)
		return undefined;
	const volume = pod.volumes?.filter((entry: any) => entry.name === volumeName);
	if (
		volume?.length !== 1 ||
		volume[0].configMap?.name !== postgresHbaName ||
		Object.keys(volume[0]).length !== 2 ||
		Object.keys(volume[0].configMap).length !== 1
	)
		return undefined;
	const expected = readFileSync(
		new URL("./chart/files/postgres-tls-readonly.hba", import.meta.url),
		"utf8",
	)
		.replaceAll("PLATFORM_DATABASE", JSON.stringify(reader[1]))
		.replaceAll("OBSERVER_USER", JSON.stringify(reader[2]));
	if (
		contents === expected &&
		template.metadata?.annotations?.["checksum/postgres-hba"] ===
			createHash("sha256").update(expected).digest("hex")
	)
		return volume[0];
}
