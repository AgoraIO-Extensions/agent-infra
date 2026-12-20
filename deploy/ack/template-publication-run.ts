import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { parseAllDocuments } from "yaml";
import {
	matchesDeploymentTemplate,
	deployerOrigin,
	publicationChannel,
	publicationCluster,
	publicationMaterial,
	recoverPublicationChannel,
} from "./publication-channel.ts";
import {
	type PublicationDeployment,
	type PublicationPlanItem,
	publicationPhaseRequest,
	renderedPolicy,
	runPublicationPhase,
} from "./template-publication-deploy.ts";

import { inspectPublicationResume, resumePublicationPhase, type PublicationObservation } from "./production-publication-resume.ts";

const mountedEntry = new URL("./template-publication-deploy.ts", import.meta.url);

export async function main(args: string[], env = process.env) {
	const [phase, kubeconfig, history, value, candidatePath] = args;
	if (!kubeconfig || !history || !value || !["check", "status", "activate", "recover", "rollback-target"].includes(phase)) throw new Error();
	const cluster = publicationCluster(kubeconfig, history);
	if (phase === "rollback-target") {
		if (!/^[1-9]\d*$/u.test(value)) throw new Error();
		const read = spawnSync("helm", ["--kubeconfig", kubeconfig, "-n", history, "get", "manifest", "agent-infra", "--revision", value], {
			encoding: "utf8", timeout: 30_000, maxBuffer: 32 * 1024 * 1024,
		});
		if (read.status !== 0) throw new Error();
		const target = renderedPolicy(read.stdout);
		if (target.clusterTLS?.deployerPort) return "declared";
		const current = cluster.readRelease();
		const direct = env.AGENT_INFRA_PRODUCTION_IDENTITY === "direct-oidc";
		if (!current.policy.clusterTLS?.deployerPort && direct) return "declared";
		return "legacy";
	}
	if (phase === "recover") {
		if (!/^[1-9]\d*$/u.test(value)) throw new Error();
		recoverPublicationChannel(cluster, Number(value));
		return "publication channel ready for verification";
	}
	const items: PublicationPlanItem[] = JSON.parse(value);
	if (!Array.isArray(items)) throw new Error();
	if (phase === "activate" && env.AGENT_INFRA_PRODUCTION_PHASE === "plan") throw new Error();
	if (!items.length) return "[]";
	const release = cluster.readRelease();
	const direct = env.AGENT_INFRA_PRODUCTION_IDENTITY === "direct-oidc";
	const legacy = direct && phase === "check" && candidatePath !== undefined &&
		renderedPolicy(readFileSync(candidatePath, "utf8")).clusterTLS?.deployerPort === true &&
		items.every((item) => !item.change && !item.retiring && !item.replacing);
	if (publicationChannel(cluster, release, legacy) === "legacy") {
		const result = spawnSync("kubectl", ["--kubeconfig", kubeconfig, "--request-timeout=5m", "-n", "agent-infra",
			"exec", "-i", "deployment/agent-infra-api", "-c", "platform-api", "--",
			"node", "--input-type=module-typescript", "-", phase, value], {
			input: readFileSync(fileURLToPath(mountedEntry)), encoding: "utf8", timeout: 310_000,
		});
		if (result.status !== 0) throw new Error();
		return result.stdout.trim();
	}
	return signedPhase(cluster, release, phase, items, publicationDeployment(env.AGENT_INFRA_PUBLICATION_DEPLOYMENT));
}

/** The production executor's public run facts; their presence makes the deploy authorize its catalog (workflow Spec §10.3.3). */
export function publicationDeployment(raw: string | undefined): PublicationDeployment | undefined {
	if (raw === undefined) return undefined;
	const value = JSON.parse(raw);
	const keys = ["approval", "attempt", "run", "version"];
	if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).sort().join() !== keys.join() ||
		keys.some((key) => typeof value[key] !== "string")) throw new Error();
	return { run: value.run, attempt: value.attempt, approval: value.approval, version: value.version };
}

type Cluster = ReturnType<typeof publicationCluster>;
type Release = ReturnType<Cluster["readRelease"]>;

export async function manualPublicationPhase(
	phase: "status" | "activate",
	kubeconfig: string,
	history: string,
	expected: { revision: number; values: unknown },
	items: PublicationPlanItem[],
) {
	if (phase === "activate" && process.env.AGENT_INFRA_PRODUCTION_PHASE === "plan") throw new Error();
	const cluster = publicationCluster(kubeconfig, history);
	const release = cluster.readRelease();
	if (release.version !== expected.revision || release.info.status !== "deployed" ||
		!isDeepStrictEqual(release.values, expected.values)) throw new Error();
	publicationChannel(cluster, release, false);
	return signedPhase(cluster, release, phase, items);
}

export async function productionPublicationResume(
	kubeconfig: string,
	history: string,
	expectedRevision: number,
	expectedManifestSha256: string,
	items: PublicationPlanItem[],
	observe: (status: PublicationObservation) => void,
	apply: boolean,
) {
	const cluster = publicationCluster(kubeconfig, history);
	const release = cluster.readRelease();
	if (release.version !== expectedRevision ||
		createHash("sha256").update(release.manifest).digest("hex") !== expectedManifestSha256) throw new Error("deployed revision changed before publication");
	const api = verifyRecoveryWorkloads(cluster, release.manifest);
	const catalog = readRecoveryCatalog(cluster, api, items);
	const candidates = items.map(item => ({
		...item,
		validationRef: catalog.get(item.publicationId)!.validationRef,
		...(item.change && { expectedPreviousPublicationId: item.expectedPreviousPublicationId ?? null }),
	}));
	const { request, targets } = await signedRequest(cluster, release, candidates, { derive: true });
	const verifyStatus = (item: PublicationPlanItem, result: Pick<PublicationObservation, "status">) => {
		const expected = result.status === "prepared" ? item.expectedPreviousPublicationId ?? null : item.publicationId;
		if (catalog.get(item.publicationId)?.catalogId !== expected)
			throw new Error("deployed catalog differs from the original publication predecessor");
	};
	if (apply) await resumePublicationPhase(targets, request, observe, verifyStatus);
	else await inspectPublicationResume(targets, request, observe, verifyStatus);
}

type ApiDeployment = {
	replicas: number;
	image: string;
	catalogEnv: unknown[];
	mount: { name: string; mountPath: string };
	configuration: string;
};

const catalogEnvironment = (container: { env?: Array<{ name: string }> }) =>
	(container.env ?? []).filter(entry => ["PLATFORM_DATABASE_URL", "PLATFORM_API_CONFIGURATION_MODULE"].includes(entry.name));

export function verifyRecoveryWorkloads(cluster: Cluster, manifest: string): ApiDeployment {
	const definitions = parseAllDocuments(manifest, { logLevel: "silent" }).map(document => document.toJSON());
	let api: ApiDeployment | undefined;
	for (const name of ["agent-infra-api", "agent-infra-worker", "agent-infra-web"]) {
		const expected = definitions.filter(resource => resource?.kind === "Deployment" && resource.metadata?.name === name);
		const [target] = expected;
		const live = cluster.get("Deployment", name);
		const replicas = target?.spec?.replicas;
		if (expected.length !== 1 || !Number.isSafeInteger(replicas) || replicas < 1 ||
			live.metadata?.namespace !== "agent-infra" || live.metadata?.deletionTimestamp ||
			!Number.isSafeInteger(live.metadata.generation) || live.status?.observedGeneration !== live.metadata?.generation || live.status?.updatedReplicas !== replicas ||
			live.status?.readyReplicas !== replicas || live.status?.replicas !== replicas ||
			!matchesDeploymentTemplate(live, target))
			throw new Error("production workload differs from the original Helm revision");
		const component = name === "agent-infra-api" ? "api" : name === "agent-infra-worker" ? "worker" : undefined;
		if (!component) continue;
		const configuration = target.spec.template.spec.volumes?.find((volume: { name: string }) => volume.name === `${component}-configuration`)?.secret?.secretName;
		const secrets = definitions.filter(resource => resource?.kind === "Secret" && resource.metadata?.name === configuration);
		const [secret] = secrets;
		if (secrets.length !== 1 || !configuration || secret.immutable !== true)
			throw new Error("original Helm revision lacks immutable workload configuration");
		const installed = cluster.get("Secret", configuration);
		if (installed.immutable !== true || !isDeepStrictEqual(installed.data, secret.data))
			throw new Error("production configuration differs from the original Helm revision");
		if (component === "api") {
			const container = target.spec.template.spec.containers.find((container: { name: string }) => container.name === "platform-api");
			const mount = container?.volumeMounts?.find((mount: { name: string }) => mount.name === "api-configuration");
			if (!mount || mount.mountPath !== "/app/deployment" || mount.readOnly !== true || typeof container.image !== "string")
				throw new Error("original API mount is unverified");
			const catalogEnv = catalogEnvironment(container);
			if (catalogEnv.length !== 2 || new Set(catalogEnv.map(entry => entry.name)).size !== 2)
				throw new Error("original API database and configuration sources are unverified");
			api = { replicas, image: container.image, catalogEnv, mount, configuration };
		}
	}
	if (!api) throw new Error("original API is unverified");
	return api;
}

type CatalogRow = { publicationId: string; validationRef: string; catalogId: string | null };
function readRecoveryCatalog(cluster: Cluster, api: ApiDeployment, items: PublicationPlanItem[]) {
	const pins = JSON.stringify(items.map(({ publicationId, templateId, imageDigest, catalogRevision, deploymentRef }) =>
		({ publicationId, templateId, imageDigest, catalogRevision, deploymentRef })));
	const pods = cluster.readyApiPods();
	if (pods.length !== api.replicas || new Set(pods.map(pod => pod.metadata.name)).size !== pods.length)
		throw new Error("active API replicas differ from the original Helm revision");
	let reference: CatalogRow[] | undefined;
	for (const pod of pods) {
		const container = pod.spec.containers.find(container => container.name === "platform-api");
		const mounted = container?.volumeMounts?.find(mount => mount.name === api.mount.name);
		const volume = pod.spec.volumes?.find(volume => volume.name === api.mount.name);
		if (pod.metadata.namespace !== "agent-infra" || container?.image !== api.image ||
			!isDeepStrictEqual(catalogEnvironment(container), api.catalogEnv) || !isDeepStrictEqual(mounted, api.mount) || volume?.secret?.secretName !== api.configuration)
			throw new Error("active API replica image or mounted validation differs from the original Helm revision");
		const rows = cluster.readPublicationCatalog(pod.metadata.name, pins) as CatalogRow[];
		if (!Array.isArray(rows) || rows.length !== items.length || !items.every((item, index) =>
			rows[index]?.publicationId === item.publicationId && /^template-[a-f0-9]{64}$/u.test(rows[index]!.validationRef) &&
			(rows[index]!.catalogId === null || typeof rows[index]!.catalogId === "string")) ||
			(reference && !isDeepStrictEqual(reference, rows)))
			throw new Error("active API replicas disagree on current publication validation or catalog");
		reference = rows;
	}
	return new Map(reference!.map(row => [row.publicationId, row]));
}

async function signedPhase(cluster: Cluster, release: Release, phase: string, items: PublicationPlanItem[], deployment?: PublicationDeployment) {
	const { request, targets } = await signedRequest(cluster, release, items, { deployment, derive: deployment !== undefined });
	return JSON.stringify(await runPublicationPhase(phase, targets, request, undefined, deployment !== undefined));
}

// With `derive`, IDs of this catalog without their own row are bound by the deployment's standing identity.
export async function signedRequest(cluster: Cluster, release: Release, items: PublicationPlanItem[],
	{ deployment, derive = false }: { deployment?: PublicationDeployment; derive?: boolean } = {}) {
	if (publicationChannel(cluster, release, false) !== "tls") throw new Error();
	const material = publicationMaterial(cluster, release);
	const [{ createApiPublicationConfiguration, publicationFetchWithCa }, { createTemplatePublicationServiceTransportV1 }, { TemplatePublicationStatusV1Schema }] =
		await Promise.all([
			import("./chart/files/template-publication.mjs"),
			import("@agent-infra/platform-core"),
			import("@agent-infra/contracts/pilot"),
		]);
	const fetch = await publicationFetchWithCa(deployerOrigin, material.ca);
	// The pinned publication module reads the mounted authority as UTF-8.
	const configure = createApiPublicationConfiguration as unknown as (
		file: undefined,
		read: () => Promise<string>,
		catalog: unknown[],
	) => ReturnType<typeof createApiPublicationConfiguration>;
	const catalog = derive ? items.map(({ templateId, publicationId, imageDigest, catalogRevision, deploymentRef }) =>
		({ templateId, publicationId, targetImageDigest: imageDigest, catalogRevision, deploymentRef })) : [];
	// The authority stays in this process's memory; nothing is written to disk.
	const config = configure(undefined, () => material.readAuthority(), catalog);
	const request = publicationPhaseRequest({
		config,
		deployment,
		publicationFetch: async () => fetch,
		createTransport: createTemplatePublicationServiceTransportV1,
		parseStatus: (payload: unknown) => TemplatePublicationStatusV1Schema.parse(payload),
	});
	if (items.some((item) => item.origin !== release.policy.origin)) throw new Error();
	return { request, targets: items.map((item) => ({ ...item, origin: deployerOrigin })) };
}

// The private entry starts this file through the link beside the composed App chart (ADR-0069).
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
	try {
		const output = await main(process.argv.slice(2));
		process.stdout.write(output + "\n");
	} catch (error) {
		// Only the fixed wait codes leave the process; other errors may name protected material.
		const code = error instanceof Error && ["PRODUCTION_PUBLICATION_AUTHORITY_UNAVAILABLE", "PRODUCTION_PUBLICATION_PREPARE_UNCONFIRMED"].includes(error.message)
			? error.message : "PRODUCTION_PUBLICATION_CHANNEL_UNAVAILABLE";
		process.stderr.write(`${code}\n`);
		process.exitCode = 1;
	}
}
