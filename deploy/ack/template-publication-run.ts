import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { parseAllDocuments } from "yaml";
import {
	closeToManifest,
	deployerOrigin,
	publicationChannel,
	publicationCluster,
	publicationMaterial,
	recoverPublicationChannel,
} from "./publication-channel.ts";
import {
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
	return signedPhase(cluster, release, phase, items);
}

type Cluster = ReturnType<typeof publicationCluster>;
type Release = ReturnType<Cluster["readRelease"]>;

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
	verifyRecoveryWorkloads(cluster, release.manifest);
	const { request, targets } = await signedRequest(cluster, release, items);
	if (apply) await resumePublicationPhase(targets, request, observe);
	else for (const status of await inspectPublicationResume(targets, request)) observe({ ...status, action: "observed" });
}

function verifyRecoveryWorkloads(cluster: Cluster, manifest: string) {
	const definitions = parseAllDocuments(manifest, { logLevel: "silent" }).map(document => document.toJSON());
	for (const name of ["agent-infra-api", "agent-infra-worker", "agent-infra-web"]) {
		const expected = definitions.filter(resource => resource?.kind === "Deployment" && resource.metadata?.name === name);
		const [target] = expected;
		const live = cluster.get("Deployment", name);
		const replicas = target?.spec?.replicas;
		if (expected.length !== 1 || !Number.isSafeInteger(replicas) || replicas < 1 ||
			live.metadata?.namespace !== "agent-infra" || live.metadata?.deletionTimestamp ||
			live.status?.observedGeneration !== live.metadata?.generation || live.status?.updatedReplicas !== replicas ||
			live.status?.readyReplicas !== replicas || live.status?.replicas !== replicas ||
			!closeToManifest(live.spec?.template, target.spec.template) ||
			!isDeepStrictEqual(live.spec?.template?.spec?.nodeSelector, target.spec.template.spec?.nodeSelector))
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
	}
}

async function signedPhase(cluster: Cluster, release: Release, phase: string, items: PublicationPlanItem[]) {
	const { request, targets } = await signedRequest(cluster, release, items);
	return JSON.stringify(await runPublicationPhase(phase, targets, request));
}

async function signedRequest(cluster: Cluster, release: Release, items: PublicationPlanItem[]) {
	if (publicationChannel(cluster, release, false) !== "tls") throw new Error();
	const material = publicationMaterial(cluster, release);
	const [{ createApiPublicationConfiguration, publicationFetchWithCa }, { createTemplatePublicationServiceTransportV1 }, { TemplatePublicationStatusV1Schema }] =
		await Promise.all([
			import("./chart/files/template-publication.mjs"),
			import("@agent-infra/platform-core"),
			import("@agent-infra/contracts/pilot"),
		]);
	const fetch = await publicationFetchWithCa(deployerOrigin, material.ca);
	const request = publicationPhaseRequest({
		config: createApiPublicationConfiguration(undefined, material.readAuthority),
		publicationFetch: async () => fetch,
		createTransport: createTemplatePublicationServiceTransportV1,
		parseStatus: (payload: unknown) => TemplatePublicationStatusV1Schema.parse(payload),
	});
	if (items.some((item) => item.origin !== release.policy.origin)) throw new Error();
	return { request, targets: items.map((item) => ({ ...item, origin: deployerOrigin })) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	try {
		const output = await main(process.argv.slice(2));
		process.stdout.write(output + "\n");
	} catch {
		process.stderr.write("PRODUCTION_PUBLICATION_CHANNEL_UNAVAILABLE\n");
		process.exitCode = 1;
	}
}
