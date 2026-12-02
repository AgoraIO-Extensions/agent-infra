import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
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

async function signedPhase(
	cluster: ReturnType<typeof publicationCluster>,
	release: ReturnType<ReturnType<typeof publicationCluster>["readRelease"]>,
	phase: string,
	items: PublicationPlanItem[],
) {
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
	const results = await runPublicationPhase(phase, items.map((item) => ({ ...item, origin: deployerOrigin })), request);
	return JSON.stringify(results);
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
