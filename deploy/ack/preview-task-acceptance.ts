import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { loadPreviewLane } from "./preview-installation.ts";
import { previewImagePullContext, readPreviewInput } from "./preview-render-values.ts";
import { previewSlot } from "./preview-slot.ts";
import { hostedWriter } from "./preview-slot-writer.ts";
import {
	acceptanceRunKey, parsePreviewTaskInput, previewNewAgent, previewOidcEvidence, previewOriginalTaskHandles, previewTaskCheckpoint, previewTaskTemplates,
} from "./preview-task-evidence.ts";
import { runTaskJourney, safeId, sha256 } from "./preview-task-journey.ts";
import { acceptanceAgentBinding, provisionAcceptanceAgents } from "./task-acceptance-provision.ts";
import { agentTemplateImageMatches, taskAcceptanceReadback } from "./task-acceptance-readback.ts";
import { privateJson } from "./private-input.ts";

const repository = "AgoraIO-Extensions/agent-infra";
type AcceptResult = Awaited<ReturnType<typeof runTaskJourney>> | { passed: false; stage?: string };
type PreparationStage =
	| "INSTALLATION_BINDING"
	| "RECEIPT_PREPARATION"
	| "OIDC_EVIDENCE"
	| "ACCEPTANCE_INPUT"
	| "OWNER_READBACK"
	| "TEMPLATE_IMAGES"
	| "ORIGINAL_TASK_READBACK"
	| "ADMISSION_PREPARATION";

export function runPreviewTaskJourney(
	inputs: Omit<Parameters<typeof runTaskJourney>[0], "reportAdmissionError">,
) {
	return runTaskJourney({
		...inputs,
		reportAdmissionError: code => console.error(code),
	});
}

export async function runPreviewTaskAcceptance(
	laneRoot: string,
	env: NodeJS.ProcessEnv,
	markStage?: (stage: PreparationStage | undefined) => void,
) {
	const { runId: run, attempt } = hostedWriter(env);
	const invalid = "PREVIEW_TASK_ACCEPTANCE_INVALID";
	markStage?.("ACCEPTANCE_INPUT");
	const { inputs } = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH ?? "", "utf8"));
	const selected = previewSlot(inputs?.slot);
	const { AGENT_INFRA_KUBECONFIG: kubeconfig, AGENT_INFRA_STATE_DIR: state, AGENT_INFRA_RELEASE_FILE: releaseFile,
		AGENT_INFRA_PREVIEW_NAMESPACE_UID: namespaceUid, AGENT_INFRA_TASK_ACCEPTANCE_FILE: inputFile } = env;
	assert(inputs?.command === "accept" && env.DEPLOY_COMMAND === "accept" &&
		kubeconfig && state && releaseFile && safeId(namespaceUid) && inputFile, invalid);
	const revision = Number(env.AGENT_INFRA_ACCEPTANCE_REVISION);
	assert(Number.isSafeInteger(revision) && revision > 0, invalid);
	markStage?.("INSTALLATION_BINDING");
	const slot = { id: selected, laneRoot: realpathSync(laneRoot), kubeconfig };
	const { namespace, release: name, productionHosts } = loadPreviewLane(slot);
	const release = await privateJson(releaseFile);
	const { sourceSha, reference, environment } = await previewImagePullContext(slot, release);
	markStage?.("RECEIPT_PREPARATION");
	const directory = join(state, "acceptance");
	mkdirSync(directory, { recursive: true, mode: 0o700 });
	const receiptFile = join(mkdtempSync(join(directory, selected + "-task-")), "receipt.json");
	const binding = { kind: "agent-infra-hosted-task-accept", version: null, slot: selected, namespace,
		sourceSha, revision, run, attempt } as const;
	const receipt: Record<string, unknown> = { ...binding, templates: {}, subjectCount: 0, primarySubjectVerified: false, passed: false };
	const client = (tool: string, args: string[], input?: string) => {
		try {
			return execFileSync(tool, ["--kubeconfig", kubeconfig, ...args], {
				env, input, encoding: "utf8", timeout: 35_000, maxBuffer: 32 * 1024 * 1024, stdio: ["pipe", "pipe", "pipe"],
			}).trim();
		} catch { throw new Error(invalid); }
	};
	const kube = (args: string[], input?: string) => client("kubectl", ["--request-timeout=30s", ...args], input);
	const helm = (args: string[]) => client("helm", args);
	const checkState = () => {
		const metadata = JSON.parse(kube(["get", "namespace", namespace, "-o", "json"])).metadata;
		assert(metadata.uid === namespaceUid && metadata.name === namespace && !metadata.deletionTimestamp &&
			metadata.labels?.["agent-infra.agora.io/environment"] === selected, invalid);
		const helmStatus = JSON.parse(helm(["status", name, "-n", namespace, "-o", "json"]));
		assert(helmStatus.version === revision && helmStatus.info?.status === "deployed" &&
			helmStatus.name === name && helmStatus.namespace === namespace, invalid);
	};
	const controller = new AbortController();
	const stop = () => controller.abort();
	process.on("SIGINT", stop);
	process.on("SIGTERM", stop);
	try {
		markStage?.("INSTALLATION_BINDING");
		checkState();
		const live = JSON.parse(helm(["get", "values", name, "-n", namespace, "--revision", String(revision), "--all", "-o", "json"]));
		const installed = live.deploymentRelease;
		assert(installed?.source?.repository === repository && installed.source.sha === sourceSha &&
			installed.source.previewSlot === release.source.previewSlot &&
			installed.source.releaseRun === release.source.releaseRun && installed.source.attempt === release.source.attempt &&
			isDeepStrictEqual(installed.manifests, release.manifests), invalid);
		markStage?.("OIDC_EVIDENCE");
		const attestation = JSON.parse((await readPreviewInput(environment, "oidc-acceptance.json")).toString("utf8"));
		const certificate = JSON.parse((await readPreviewInput(environment, "certificate.json")).toString("utf8"));
		assert(Array.isArray(productionHosts) && !productionHosts.includes(certificate.ingress?.host), invalid);
		const { origin, ownerId, oidcReceiptSha256, issuerSha256 } = previewOidcEvidence(selected, live, attestation, certificate);
		receipt.oidcReceiptSha256 = oidcReceiptSha256;
		const record = { ...binding, oidcReceiptSha256, issuerSha256 };
		markStage?.("ACCEPTANCE_INPUT");
		const { owner, recheck, previewCreate, checks } = parsePreviewTaskInput(await privateJson(inputFile), invalid);
		markStage?.("OWNER_READBACK");
		const options = { origin, credential: owner, ownerId, signal: controller.signal };
		const readback = taskAcceptanceReadback(options);
		assert(await readback.verifyOwner() === true, invalid);
		if (previewCreate) {
			markStage?.("ACCEPTANCE_INPUT");
			const { template } = previewCreate;
			const { agentId } = acceptanceAgentBinding({ templateId: template, principalId: ownerId, previewRunKey: previewCreate.key });
			assert(safeId(agentId) && !checks.some(check => check.agent.agentId === agentId), invalid);
			checks.push({ id: previewNewAgent, template, agent: { agentId, submitAs: "owner" } });
		}
		markStage?.("TEMPLATE_IMAGES");
		const refs = Object.fromEntries(previewTaskTemplates.map(template => [template, reference("agent-runtime-" + template)]));
		assert(Object.values(refs).every(pin => live.imageCaches?.images?.includes(pin)), invalid);
		markStage?.(recheck ? "ORIGINAL_TASK_READBACK" : "ADMISSION_PREPARATION");
		const agents = Object.fromEntries(checks.map(check => [check.id, { ...check.agent, template: check.template }]));
		const prior = recheck ? previewOriginalTaskHandles(recheck, record, namespaceUid, agents, kube) : undefined;
		if (recheck) receipt.originalAdmission = { run: recheck.run, attempt: recheck.attempt };
		const checkpoint = recheck ? undefined : previewTaskCheckpoint(record, namespaceUid,
			env.AGENT_INFRA_PREVIEW_ADMISSION_SECRET_UID ?? "", env.AGENT_INFRA_PREVIEW_ADMISSIONS_FILE ?? "", kube);
		markStage?.(undefined);
		const key = acceptanceRunKey(recheck?.run ?? run, recheck?.attempt ?? attempt, revision, sourceSha);
		const results: Record<string, AcceptResult> = {};
		let control: (() => Promise<boolean>) | undefined;
		const podItems = (selector: string) => JSON.parse(kube(["get", "pods", "-n", namespace, "-l", selector, "-o", "json"])).items;
		for (const { id, template, agent } of checks) {
			if (controller.signal.aborted) break;
			if (prior && !Object.hasOwn(prior, id)) { results[id] = { passed: false, stage: "original-admission-unavailable" }; continue; }
			if (agent.submitAs !== "owner") { results[id] = { passed: false, stage: "original-task-owned-by-other" }; continue; }
			try {
				checkState();
				if (id === previewNewAgent && previewCreate && !prior) {
					const provisioned = await provisionAcceptanceAgents({ ...options, bodies: { [template]: previewCreate.body }, inputFile, previewRunKey: previewCreate.key });
					const selector = "agent-infra.agora.io/agent=agent-" + sha256(agent.agentId).slice(0, 32);
					if (provisioned[template] !== agent.agentId || !agentTemplateImageMatches(podItems(selector), agent.agentId, refs[template]!)) {
						results[id] = { passed: false, stage: "agent-adoption" };
						continue;
					}
				}
				if (await readback.ownsAgent(agent.agentId, template) !== true) {
					results[id] = { passed: false, stage: "agent-owner" };
					continue;
				}
				let observedSubject = false;
				let verifyControl: (() => Promise<boolean>) | undefined;
				const result = await runPreviewTaskJourney({
					origin, agentId: agent.agentId, owner, key: key + "-" + id, priorTask: prior?.[id],
					signal: controller.signal,
					retainAdmission: checkpoint && ((task, proof) => {
						try { checkpoint(id, task, id === previewNewAgent ? { ...proof, template } : proof); }
						catch (error) { controller.abort(); throw error; }
					}),
					retainControl: read => { verifyControl = read; },
					verifyImage: async (conversationId, executionId) => {
						const prefix = "agent-infra.agora.io/";
						const labels = prefix + "managed=session-sandbox-v1," +
							prefix + "agent-ref=agent-" + sha256(agent.agentId).slice(0, 32) + "," +
							prefix + "session-ref=session-" + sha256(conversationId).slice(0, 32);
						const running = podItems(labels).filter((pod: any) => pod.metadata.namespace === namespace && !pod.metadata.deletionTimestamp &&
							pod.metadata.annotations?.[prefix + "agent-id"] === agent.agentId &&
							pod.metadata.annotations?.[prefix + "session-id"] === conversationId);
						if (running.length !== 1) return false;
						const [pod] = running;
						const expected = refs[template]!;
						const runtime = pod.spec?.containers?.find((item: any) => item.name === "runtime");
						const status = pod.status?.containerStatuses?.find((item: any) => item.name === "runtime");
						const image = status?.imageID?.replace(/^[a-z][a-z0-9+.-]*:\/\//u, "");
						if (runtime?.image !== expected || status?.ready !== true || (image !== expected && image !== expected.split("@")[1])) return false;
						observedSubject = await readback.completedBySubject(agent.agentId, conversationId, executionId);
						return true;
					},
				});
				if (result.passed && !observedSubject) Object.assign(result, { passed: false, stage: "primary-owner" });
				if (result.passed) control = verifyControl;
				results[id] = result;
			} catch { results[id] = { passed: false }; }
		}
		checkState();
		const verified = !controller.signal.aborted && !!control && await control().catch(() => false);
		const { [previewNewAgent]: preview, ...templates } = results;
		Object.assign(receipt, { templates, subjectCount: verified ? 1 : 0, primarySubjectVerified: verified,
			passed: verified && checks.every(({ id }) => results[id]?.passed),
			...(previewCreate && { previewNewAgent: { template: previewCreate.template, ...preview ?? { passed: false } } }),
		});
	} finally {
		process.off("SIGINT", stop);
		process.off("SIGTERM", stop);
		writeFileSync(receiptFile, JSON.stringify(receipt) + "\n", { flag: "wx", mode: 0o600 });
	}
	assert(receipt.passed, "PREVIEW_TASK_ACCEPTANCE_FAILED");
}

if (import.meta.main) {
	// Keep the active check across receipt cleanup. Thrown values can contain private material.
	let stage: PreparationStage | undefined;
	try {
		assert(process.argv.length === 3 && process.argv[2], "PREVIEW_TASK_ACCEPTANCE_INVALID");
		await runPreviewTaskAcceptance(process.argv[2], process.env, current => { stage = current; });
	} catch {
		// Public error extraction only recognizes standalone error codes.
		if (stage) console.error("preview-task-acceptance stage=" + stage);
		console.error("PREVIEW_TASK_ACCEPTANCE_FAILED");
		process.exitCode = 1;
	}
}
