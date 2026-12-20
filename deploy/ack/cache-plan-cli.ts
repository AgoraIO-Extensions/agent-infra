import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { parseAllDocuments } from "yaml";
import { cachePlanInputs, check, contentHash, renderCacheInputs } from "./cache-plan-input.ts";
import {
	chartEvidence, configurationDataHash, liveRows, type ManifestObject, renderedConfigurationHash,
	workerConfiguration, workerConfigurationSecret, workloadKinds,
} from "./cache-plan-inventory.ts";
import { withCollector } from "./consumption-collector.ts";
import { parseInventoryDetail } from "./consumption-diagnostics.ts";
import { projectLiveConsumers } from "./consumption-live.ts";
import { planHash, produceConsumptionPlan, type ConsumptionContext, type ConsumptionRow } from "./consumption-plan.ts";
import { normalProgramLoader, prepareConsumptionProducer } from "./consumption-producer.ts";
import type { SchedulingNode } from "./consumption-scheduling.ts";
import { isPreviewSlot } from "./preview-slot.ts";

type Normal = {
	kind: string; status: string; enumerationComplete: boolean; truncated: boolean;
	context: ConsumptionContext; workerConfigurationHash: string; consumers: ConsumptionRow[];
	scope: { kind: string; status: string; evidenceHash: string; enabled?: boolean }[];
	coverage: { controllerUids: string[]; podUids: string[] };
};
type Node = SchedulingNode & { metadata: { name: string; uid: string; labels?: Record<string, string> } };

const toolsRoot = fileURLToPath(new URL("../../", import.meta.url));
const resourceKinds = "deployments,statefulsets,daemonsets,jobs,cronjobs,replicasets,pods";

function outputLocation(path: string, sourceRoots: readonly string[]) {
	let parent = dirname(path);
	while (!existsSync(parent)) parent = dirname(parent);
	const candidate = resolve(realpathSync(parent), path.slice(parent === "/" ? 1 : parent.length + 1));
	check(sourceRoots.every(root => candidate !== resolve(root) && !candidate.startsWith(resolve(root) + sep)), "CACHE_OUTPUT_IN_CHECKOUT");
	check(!existsSync(path), "CACHE_OUTPUT_EXISTS");
}

function publish(path: string, plan: Awaited<ReturnType<typeof produceConsumptionPlan>>, sourceRoots: readonly string[]) {
	outputLocation(path, sourceRoots);
	mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
	outputLocation(path, sourceRoots);
	const parent = realpathSync(dirname(path));
	const publication = mkdtempSync(join(parent, ".cache-plan-"));
	try {
		const file = join(publication, "plan.json");
		writeFileSync(file, JSON.stringify(plan, null, 2) + "\n", { mode: 0o600, flag: "wx" });
		try { linkSync(file, join(parent, path.slice(path.lastIndexOf("/") + 1))); }
		catch (error) {
			if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new Error("CACHE_OUTPUT_EXISTS");
			throw error;
		}
	} finally { rmSync(publication, { recursive: true, force: true }); }
}

function normalizedPlacement(spec: ManifestObject["spec"]) {
	const result = structuredClone(spec) as Record<string, any>;
	for (const field of ["matchConstraints", "matchResources"]) {
		if (result[field]?.matchPolicy === "Equivalent") delete result[field].matchPolicy;
		for (const rule of result[field]?.resourceRules ?? []) if (rule.scope === "*") delete rule.scope;
	}
	return result;
}

function diagnostic(stderr: string, enabled: boolean) {
	const lines = stderr.split(/\r?\n/u);
	if (enabled) {
		const category = lines.find(line => /^CACHE_NORMAL_DIAGNOSTIC_(INPUT|MODULE_IMPORT|MODULE_EVALUATION|INVENTORY)_(UNKNOWN|MODULE_RESOLUTION|DATABASE_PERMISSION|DATABASE_SCHEMA|DATABASE_CONNECTION|FILESYSTEM)$/u.test(line));
		const detail = lines.map(parseInventoryDetail).find(Boolean);
		for (const value of [category, detail]) if (value) process.stderr.write(value + "\n");
	}
	return lines.find(line => /^CACHE_NORMAL_(?!DIAGNOSTIC_)[A-Z_]{1,80}$/u.test(line)) ?? "CACHE_NORMAL_ENUMERATION_UNAVAILABLE";
}

export async function main(argv = process.argv.slice(2)) {
	const { values: args } = parseArgs({ args: argv, options: {
		"deployment-root": { type: "string" }, "deployment-commit": { type: "string" }, env: { type: "string" },
		output: { type: "string" }, help: { type: "boolean" }, diagnostics: { type: "boolean", default: false },
	} });
	if (args.help) {
		console.log("cache-plan-cli --deployment-root PATH --deployment-commit SHA --env ENV --output /private/plan.json [--diagnostics]");
		return;
	}
	const environment = args.env;
	const committed = args["deployment-commit"] ?? process.env.DEPLOY_HELM_COMMIT;
	const kubeconfig = process.env.AGENT_INFRA_KUBECONFIG;
	check(args["deployment-root"] && args.output && isAbsolute(args.output) && resolve(args.output) === args.output &&
		(environment === "prod" || isPreviewSlot(environment)) &&
		committed && /^[a-f0-9]{40}$/u.test(committed) &&
		(!process.env.DEPLOY_HELM_COMMIT || process.env.DEPLOY_HELM_COMMIT === committed), "CACHE_INPUT_INVALID");
	check(kubeconfig && isAbsolute(kubeconfig), "CACHE_INPUT_REQUIRED");
	const root = realpathSync(args["deployment-root"]);
	const environmentVars = { ...process.env };
	for (const name of ["ACTIONS_RUNTIME_TOKEN", "ACTIONS_RUNTIME_URL", "ACTIONS_RESULTS_URL", "AGENT_INFRA_PUBLICATION_DEPLOYMENT", "AGENT_INFRA_PRODUCTION_IDENTITY"])
		delete environmentVars[name];
	const app = environmentVars.AGENT_INFRA_SOURCE_WORKTREE;
	const sourceRoots = [toolsRoot, root, ...(app && isAbsolute(app) ? [realpathSync(app)] : [])];
	outputLocation(args.output, sourceRoots);
	const selected = await cachePlanInputs(root, environment, committed, kubeconfig, environmentVars);
	sourceRoots.push(selected.deploymentCheckout);
	outputLocation(args.output, sourceRoots);
	const producer = await prepareConsumptionProducer(environment, selected.release.source, environmentVars);

	let interruption: "SIGINT" | "SIGTERM" | undefined;
	const interrupt = (signal: "SIGINT" | "SIGTERM") => { interruption = signal; };
	process.once("SIGINT", interrupt);
	process.once("SIGTERM", interrupt);
	const active = () => check(!interruption, "CACHE_INTERRUPTED");
	const command = (program: string, options: string[], input?: string, env = environmentVars) => {
		if (program !== "kubectl" || !options.includes("delete")) active();
		const result = spawnSync(program, options, {
			env, input, encoding: "utf8", timeout: 60_000, maxBuffer: 32 * 1024 * 1024,
			stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
		});
		if (result.status !== 0 || result.error) {
			throw new Error(program === "kubectl" && options.includes("exec") ?
				diagnostic(result.stderr ?? "", args.diagnostics) : "CACHE_COMMAND_FAILED");
		}
		return result.stdout;
	};
	const kc = (values: string[], input?: string) => command("kubectl", ["--kubeconfig", kubeconfig, "--request-timeout=30s", ...values], input);
	const get = <T>(values: string[]) => JSON.parse(kc([...values, "-o", "json"])) as T;
	const target = () => {
		const system = get<{ metadata: { uid: string } }>(["get", "namespace", "kube-system"]);
		check(system.metadata.uid === selected.clusterUid, "CACHE_TARGET_MISMATCH");
		const { metadata } = get<{ metadata: { uid: string; labels?: Record<string, string> } }>(["get", "namespace", selected.namespace]);
		check(metadata.uid === selected.namespaceUid && metadata.labels?.["agent-infra.agora.io/environment"] === environment &&
			metadata.labels?.["agent-infra.agora.io/bootstrap-id"] === selected.installationId, "CACHE_TARGET_MISMATCH");
		return metadata;
	};
	const helmRevision = () => {
		if (selected.history === selected.namespace) return;
		const entries: Array<{ revision: number; status: string }> = JSON.parse(command("helm", [
			"--kubeconfig", kubeconfig, "history", selected.name, "-n", selected.history, "--max", "10", "-o", "json",
		]));
		const deployed = entries.filter(entry => entry.status === "deployed" && Number.isSafeInteger(entry.revision) && entry.revision > 0);
		check(deployed.length === 1, "CACHE_HELM_HISTORY_UNAVAILABLE");
		return deployed[0]?.revision;
	};
	const temporary = mkdtempSync(join(tmpdir(), "cache-plan-"));
	try {
		chmodSync(temporary, 0o700);
		target();
		const revision = helmRevision();
		const version = JSON.parse(kc(["version", "-o", "json"])).serverVersion?.gitVersion;
		check(typeof version === "string" && /^v?\d+\.\d+\.\d+(?:[-+][a-zA-Z0-9.+-]+)?$/u.test(version), "CACHE_KUBE_VERSION_UNAVAILABLE");
		const render = await renderCacheInputs(root, environment, selected, realpathSync(temporary), environmentVars, command);
		const flags = ["--namespace", selected.history, "--kube-version", version, ...render.layers];
		command("helm", ["lint", render.renderChart, "--strict", ...flags]);
		const rendered = command("helm", ["template", selected.name, render.renderChart, ...flags]);
		render.requireUnchanged();
		const documents = parseAllDocuments(rendered, { uniqueKeys: true }).flatMap(document => {
			check(!document.errors.length, "CACHE_RENDER_INVALID");
			const parsed: ManifestObject | null = document.toJSON();
			return parsed ? [parsed] : [];
		});
		for (const resource of documents) {
			if (!workloadKinds.has(resource.kind) && resource.kind !== "Ingress") continue;
			check((resource.metadata.namespace ?? (selected.history === selected.namespace ? selected.namespace : undefined)) === selected.namespace,
				"CACHE_TARGET_MISMATCH");
		}
		const ingressTemplates = documents.filter(resource => resource.kind === "Ingress");
		const hosts = [...new Set(ingressTemplates.flatMap(resource => (resource.spec.rules ?? []).map(rule => rule.host)))].sort();
		check(hosts.length && hosts.every(host => selected.hosts.includes(host)), "CACHE_HOST_MISMATCH");
		const ingressProof = () => ingressTemplates.map(expected => {
			const live = get<ManifestObject>(["-n", selected.namespace, "get", "ingress", expected.metadata.name]);
			const actual = (live.spec.rules ?? []).map(rule => rule.host).sort();
			const wanted = (expected.spec.rules ?? []).map(rule => rule.host).sort();
			check(live.metadata.uid && live.metadata.resourceVersion && live.metadata.name === expected.metadata.name &&
				(live.metadata.namespace ?? selected.namespace) === selected.namespace &&
				live.metadata.annotations?.["meta.helm.sh/release-name"] === selected.name &&
				(live.metadata.annotations?.["meta.helm.sh/release-namespace"] ?? selected.history) === selected.history &&
				planHash(actual) === planHash(wanted), "CACHE_HOST_CHANGED");
			return { uid: live.metadata.uid, version: live.metadata.resourceVersion, hosts: actual };
		});
		const ingresses = ingressProof();
		const readNodes = () => get<{ items: Node[] }>(["get", "nodes"]).items.map(node => ({
			metadata: { name: node.metadata.name, uid: node.metadata.uid, labels: node.metadata.labels },
			spec: { taints: node.spec?.taints, unschedulable: node.spec?.unschedulable },
		})).sort((a, b) => a.metadata.name.localeCompare(b.metadata.name));
		const nodes = readNodes();
		check(nodes.every(node => node.metadata.uid), "CACHE_NODE_IDENTITY_INVALID");
		const renderHash = contentHash(rendered);
		const valuesHash = contentHash(render.generated);
		const producerHash = planHash(producer.program);
		const context: ConsumptionContext = {
			publication: selected.publication, sourceSha: selected.release.source.sha, helmCommit: committed,
			producerHash, renderHash, valuesHash, configHash: planHash({ helmHead: committed, generatedHash: valuesHash, renderHash, producerHash }),
			namespace: selected.namespace, namespaceUid: selected.namespaceUid, clusterUid: selected.clusterUid,
			release: selected.name, hosts, nodeInventoryHash: planHash(nodes),
		};
		const chart = chartEvidence(documents, context, nodes);
		const policies = documents.filter(item => ["MutatingAdmissionPolicy", "MutatingAdmissionPolicyBinding"].includes(item.kind) &&
			item.metadata.name === `${selected.namespace}-session-eci`);
		const placementProof = () => policies.map(expected => {
			const ns = target();
			check(ns.labels?.["kubernetes.io/metadata.name"] === selected.namespace, "CACHE_TARGET_MISMATCH");
			const live = get<ManifestObject>(["get", expected.kind, expected.metadata.name]);
			const specHash = planHash(normalizedPlacement(live.spec));
			check(live.metadata.uid && live.metadata.resourceVersion && specHash === planHash(normalizedPlacement(expected.spec)),
				"CACHE_SESSION_PLACEMENT_CHANGED");
			return { kind: live.kind, name: live.metadata.name, uid: live.metadata.uid, rv: live.metadata.resourceVersion, specHash };
		});
		check(!policies.length || (policies.length === 2 && new Set(policies.map(policy => policy.kind)).size === 2),
			"CACHE_SESSION_PLACEMENT_CHANGED");
		const placement = placementProof();
		const policy = policies.find(item => item.kind === "MutatingAdmissionPolicy");
		const sessionPlacement = placement.length === 2 && policy?.spec.mutations?.some(mutation =>
			mutation.jsonPatch?.expression?.includes('path:"/spec/nodeSelector/type",value:"virtual-kubelet"'))
			? { mode: "eci", evidenceHash: planHash(placement) } : null;
		const deployments = documents.filter(item => item.kind === "Deployment" && item.metadata.name === "agent-infra-worker");
		const workerTemplate = deployments[0]?.spec.template;
		check(deployments.length === 1 && workerTemplate, "CACHE_WORKER_MISSING");
		const expectedContainer = workerTemplate.spec.containers.find(item => item.name === "platform-worker");
		const worker = selected.manifests.platform.images.platformWorker;
		check(worker && expectedContainer?.image === `${worker.repository}@${worker.digest}`, "CACHE_WORKER_SOURCE_MISMATCH");
		const mount = workerConfigurationSecret(workerTemplate.spec);
		const expectedConfig = renderedConfigurationHash(documents, mount, selected.namespace, selected.history, render.legacyConfiguration);
		const companion = render.installer?.cachePlanWorkerConfiguration(
			documents as Parameters<NonNullable<typeof render.installer>["cachePlanWorkerConfiguration"]>[0], deployments[0], selected.namespace,
		);
		const workerConfigurationHash = expectedConfig.hash.visible;
		check(!companion || configurationDataHash(companion, true).complete === expectedConfig.hash.complete, "CACHE_WORKER_CONFIGURATION_CHANGED");
		const workers = get<{ items: ManifestObject[] }>(["-n", selected.namespace, "get", "pods", "-l", "app.kubernetes.io/component=platform-worker"]).items
			.filter(pod => !pod.metadata.deletionTimestamp && pod.status?.phase === "Running" &&
				pod.spec.containers.some(container => container.name === expectedContainer.name && container.image === expectedContainer.image));
		const running = workers[0];
		check(workers.length === 1 && running?.metadata.uid && running.metadata.resourceVersion &&
			running.metadata.namespace === selected.namespace, "CACHE_WORKER_IDENTITY_UNAVAILABLE");
		const liveContainer = running.spec.containers.find(container => container.name === expectedContainer.name);
		check(liveContainer && running.spec.serviceAccountName === workerTemplate.spec.serviceAccountName &&
			workerConfigurationSecret(running.spec).name === mount.name &&
			planHash(workerConfiguration(liveContainer, running.spec, workerTemplate.spec)) ===
				planHash(workerConfiguration(expectedContainer, workerTemplate.spec, workerTemplate.spec)),
			"CACHE_WORKER_CONFIGURATION_CHANGED");
		const status = running.status?.containerStatuses?.find(container => container.name === expectedContainer.name);
		check(status?.ready && status.imageID?.endsWith("@" + worker.digest), "CACHE_WORKER_SOURCE_MISMATCH");
		const preparation = documents.filter(item => item.kind === "ImageCache").map(item => {
			check(Array.isArray(item.spec.images) && item.spec.images.every(image => typeof image === "string"), "CACHE_RENDER_INVALID");
			return item.spec.images;
		});
		const preparedCount = new Set(preparation.map(group => planHash([...new Set(group)].sort()))).size;
		if (preparedCount > 48) throw Object.assign(new Error("CACHE_GROUP_BUDGET_EXCEEDED"), { requiredGroups: preparedCount, limit: 48 });
		const readConfiguration = () => {
			try {
				const secret = get<ManifestObject>(["-n", selected.namespace, "get", "secret", mount.name]);
				const { metadata } = secret;
				check(secret.apiVersion === "v1" && secret.kind === "Secret" && secret.type === "Opaque" &&
					(!expectedConfig.immutable || secret.immutable === true) && secret.stringData === undefined &&
					metadata.name === mount.name && metadata.namespace === selected.namespace && metadata.uid && metadata.resourceVersion &&
					configurationDataHash(secret.data, mount.requiresCompanion).complete === expectedConfig.hash.complete, "CACHE_WORKER_CONFIGURATION_CHANGED");
				return { uid: metadata.uid, version: metadata.resourceVersion };
			} catch {
				throw new Error("CACHE_WORKER_CONFIGURATION_CHANGED");
			}
		};
		const configuration = readConfiguration();
		const verifyWorker = () => {
			const current = get<ManifestObject>(["-n", selected.namespace, "get", "pod", running.metadata.name]);
			check(current.metadata.name === running.metadata.name && current.metadata.uid === running.metadata.uid &&
				current.metadata.namespace === selected.namespace &&
				current.metadata.resourceVersion === running.metadata.resourceVersion, "CACHE_WORKER_CHANGED");
			const currentMount = workerConfigurationSecret(current.spec);
			check(currentMount.name === mount.name && currentMount.requiresCompanion === mount.requiresCompanion, "CACHE_WORKER_CONFIGURATION_CHANGED");
			const observed = readConfiguration();
			check(observed.uid === configuration.uid && observed.version === configuration.version, "CACHE_WORKER_CONFIGURATION_CHANGED");
		};
		render.requireUnchanged();
		producer.requireUnchanged();
		const plan = await withCollector({ kc, template: workerTemplate, namespace: selected.namespace }, identity =>
			produceConsumptionPlan({
				context, manifests: selected.manifests, preparation, nodeInventory: nodes,
				read: () => {
					verifyWorker();
					const items = get<{ items: ManifestObject[] }>(["-n", selected.namespace, "get", resourceKinds]).items;
					const live = liveRows(items.filter(item => item.metadata.uid !== identity.uid), selected.namespace);
					check(live.some(item => item.kind === "Pod" && item.uid === running.metadata.uid), "CACHE_WORKER_CHANGED");
					const request = { schemaVersion: 1, context, workerConfigurationHash, nodes, sessionPlacement,
						controllers: live.filter(item => item.kind !== "Pod"), livePods: live.filter(item => item.kind === "Pod") };
					const envelope = JSON.stringify({ program: producer.program, request });
					const normal = JSON.parse(kc(["-n", selected.namespace, "exec", "-i", identity.name, "-c", identity.container,
						"--", "node", "--max-old-space-size=768", "--input-type=module", "--eval", normalProgramLoader("/app/package.json", args.diagnostics)], envelope)) as Normal;
					check(normal.kind === "normal-consumption-inventory-v1" && normal.status === "complete" &&
						normal.workerConfigurationHash === workerConfigurationHash && Array.isArray(normal.scope) &&
						!normal.scope.some(scope => scope.kind === "worker") && Array.isArray(normal.consumers),
						"CACHE_NORMAL_PRODUCER_INCOMPLETE");
					const current = projectLiveConsumers({ live, declarations: chart.declarations, coverage: normal.coverage,
						normalConsumers: normal.consumers, context, nodes, preparation });
					const workers = [...chart.consumers, ...current];
					return { ...normal, consumers: [...workers, ...normal.consumers],
						scope: [{ kind: "worker", status: "enumerated", evidenceHash: planHash(workers) }, ...normal.scope] };
				},
			}));
		target();
		check(helmRevision() === revision, "CACHE_TARGET_CHANGED");
		verifyWorker();
		check(planHash(ingressProof()) === planHash(ingresses), "CACHE_HOST_CHANGED");
		check(planHash(placementProof()) === planHash(placement), "CACHE_SESSION_PLACEMENT_CHANGED");
		check(planHash(readNodes()) === context.nodeInventoryHash, "CACHE_NODE_IDENTITY_CHANGED");
		render.requireUnchanged();
		producer.requireUnchanged();
		active();
		publish(args.output, plan, sourceRoots);
		console.log(JSON.stringify({ status: "planned", planHash: plan.planHash, ecsImages: plan.ecs.images.length, eciGroups: plan.eci.groups.length }));
	} finally {
		rmSync(temporary, { recursive: true, force: true });
		process.removeListener("SIGINT", interrupt);
		process.removeListener("SIGTERM", interrupt);
		if (interruption) process.exitCode = interruption === "SIGINT" ? 130 : 143;
	}
}

if (import.meta.main) main().catch((error: unknown) => {
	const failure = error as { message?: string; requiredGroups?: number; limit?: number };
	const code = failure?.message ?? "";
	if (code === "CACHE_GROUP_BUDGET_EXCEEDED" && Number.isSafeInteger(failure.requiredGroups) && Number.isSafeInteger(failure.limit))
		console.log(JSON.stringify({ status: "unavailable", reason: code, requiredGroups: failure.requiredGroups, limit: failure.limit }));
	console.error(/^(?:CACHE|DEPLOY_EVALUATION)_[A-Z_]+$/u.test(code) ? code : "CACHE_PLAN_UNAVAILABLE");
	process.exitCode ??= 1;
});
