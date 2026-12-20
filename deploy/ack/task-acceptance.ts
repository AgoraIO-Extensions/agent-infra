import { isDeepStrictEqual } from "node:util";
import {
	acceptanceRunKey, deployedOidcEvidence, originalAdmissions, originalRunReceipt, previewNewAgent, productionTemplateImages,
	sessionImageMatches, sourceTaskRun, taskReceiptKind, taskTemplates, type TaskLogStorage, type TaskRun, type TaskTemplate,
} from "./task-acceptance-evidence.ts";
import { runTaskJourney, safeId, sha256, type AdmissionProof, type TaskHandle } from "./preview-task-journey.ts";
import { acceptanceAgentBinding, provisionAcceptanceAgents } from "./task-acceptance-provision.ts";
import { agentTemplateImageMatches, taskAcceptanceReadback } from "./task-acceptance-readback.ts";

type Agent = { agentId: string; submitAs: string };
type Application = { id: string; credential: string; bodies: Partial<Record<TaskTemplate, unknown>> };
type MatrixInput = {
	owner: string;
	agents?: Partial<Record<TaskTemplate, Agent>>;
	application?: Omit<Application, "bodies">;
	previewSample?: Agent & { template: TaskTemplate };
};
type MatrixOptions = {
	input: MatrixInput;
	origin: string;
	runKey: string;
	ownsAgent?: (agentId: string, template: TaskTemplate) => Promise<boolean>;
	verifyBusinessPrincipal?: (agentId: string) => Promise<boolean>;
	adoptedImage?: (template: TaskTemplate, agentId: string) => boolean | Promise<boolean>;
	failedProvisions?: ReadonlySet<TaskTemplate>;
	provisionPreviewAgent?: () => Promise<string | undefined>;
	inspect: (template: TaskTemplate, agentId: string, conversationId: string, executionId: string) =>
		Promise<{ imageMatches: boolean; primarySubject?: boolean; primaryOwner?: boolean }>;
	signal?: AbortSignal;
	priorTasks?: Readonly<Record<string, TaskHandle>>;
	verifyCurrentOwnerOnRecheck?: boolean;
	allowPartialRecheck?: boolean;
	retainAdmission?: (id: string, task: TaskHandle, proof: AdmissionProof & { template?: TaskTemplate }) => void;
	journey?: typeof runTaskJourney;
};
type MatrixResult = Awaited<ReturnType<typeof runTaskJourney>> | { passed: false; stage?: string };
const credential = /^papi_[A-Za-z0-9_-]{43}$/u;

export async function runMatrix({
	input, origin, runKey, ownsAgent, verifyBusinessPrincipal, adoptedImage, failedProvisions,
	provisionPreviewAgent, inspect, signal, priorTasks, verifyCurrentOwnerOnRecheck = false,
	allowPartialRecheck = false, retainAdmission, journey = runTaskJourney,
}: MatrixOptions) {
	const application = input?.application;
	const submitter = application ? "application" : "owner";
	const preview = input?.previewSample;
	const checks = taskTemplates.map(template => ({ id: template as string, template, agent: input?.agents?.[template] }));
	if (preview) checks.push({ id: previewNewAgent, template: preview.template, agent: preview });
	if (!credential.test(input?.owner) ||
		(application && (!safeId(application.id) || !credential.test(application.credential) || application.credential === input.owner)) ||
		(preview && (application || !taskTemplates.includes(preview.template) || preview.submitAs !== "owner" ||
			(!priorTasks && !provisionPreviewAgent))) ||
		checks.some(({ agent }) => !safeId(agent?.agentId) ||
			(agent.submitAs !== submitter && !(priorTasks && !application && agent.submitAs === "other"))) ||
		(priorTasks && checks.some(({ id }) => !(allowPartialRecheck && !Object.hasOwn(priorTasks, id)) &&
			(!safeId(priorTasks[id]?.conversationId) || !safeId(priorTasks[id]?.executionId)))) ||
		new Set(checks.map(({ agent }) => agent?.agentId)).size !== checks.length)
		throw new Error("TASK_ACCEPTANCE_INPUT_INVALID");

	let control: (() => Promise<boolean>) | undefined;
	const results: Record<string, MatrixResult> = {};
	for (const { id, template, agent } of checks) {
		if (signal?.aborted) break;
		const { agentId, submitAs } = agent!;
		if (failedProvisions?.has(template) && id !== previewNewAgent) {
			results[id] = { passed: false, stage: "agent-provision" };
			continue;
		}
		if (priorTasks && !Object.hasOwn(priorTasks, id)) {
			results[id] = { passed: false, stage: "original-admission-unavailable" };
			continue;
		}
		if (submitAs !== submitter) {
			results[id] = { passed: false, stage: "original-task-owned-by-other" };
			continue;
		}
		if (id === previewNewAgent && !priorTasks) {
			const provisioned = await provisionPreviewAgent!().catch(() => undefined);
			if (provisioned !== agentId) {
				results[id] = { passed: false, stage: "agent-provision" };
				continue;
			}
			if (signal?.aborted) break;
		}
		try {
			if ((!priorTasks || application || verifyCurrentOwnerOnRecheck || preview) && await ownsAgent?.(agentId, template) !== true) {
				results[id] = { passed: false, stage: "agent-owner" };
				continue;
			}
			if ((application && await verifyBusinessPrincipal?.(agentId) !== true) ||
				(!priorTasks && (application || id === previewNewAgent) && await adoptedImage?.(template, agentId) !== true)) {
				results[id] = { passed: false, stage: application ? "application-or-adoption" : "agent-adoption" };
				continue;
			}
			let taskControl: (() => Promise<boolean>) | undefined;
			let subjectVerified = false;
			const result = await journey({
				origin, agentId, owner: application?.credential ?? input.owner, key: runKey + "-" + id,
				priorTask: priorTasks?.[id], signal,
				retainAdmission: !priorTasks && retainAdmission ? (task, proof) =>
					retainAdmission(id, task, id === previewNewAgent ? { ...proof, template } : proof) : undefined,
				retainControl: check => { taskControl = check; },
				verifyImage: async (conversationId, executionId) => {
					const observed = await inspect(template, agentId, conversationId, executionId);
					subjectVerified = application ? observed.primarySubject === true : (observed.primarySubject ?? observed.primaryOwner) === true;
					return observed.imageMatches;
				},
			});
			if (result.passed && !subjectVerified) {
				results[id] = { ...result, passed: false, stage: application ? "primary-application" : "primary-owner" };
				continue;
			}
			if (result.passed) control = taskControl;
			results[id] = result;
		} catch {
			results[id] = { passed: false };
		}
	}
	const { [previewNewAgent]: previewResult, ...templates } = results;
	const primarySubjectVerified = !signal?.aborted && !!control && await control().catch(() => false);
	return {
		templates, ...(preview && { previewNewAgent: { template: preview.template, ...previewResult ?? { passed: false } } }),
		subjectCount: primarySubjectVerified ? 1 : 0,
		primarySubjectVerified,
		passed: !signal?.aborted && primarySubjectVerified && checks.every(({ id }) => results[id]?.passed),
	};
}

type ProductionTaskOptions = {
	run: TaskRun;
	revision: number;
	release: { sourceSha: string; version: string | null; templates: Record<string, { repository: string; digest: string }> };
	selectedPublication?: unknown;
	lane: {
		namespace: string; release: string; helmHistoryNamespace: string; images?: { pullPrefix?: string };
		publishedPrefix: string; logStorage: TaskLogStorage;
	};
	input?: {
		owner: string; application?: Application; agents?: MatrixInput["agents"];
		recheck?: TaskRun & { tasks: Record<string, TaskHandle> };
	};
	inputFile: string;
	attestation: unknown;
	deployCommand: string;
	kubeconfig: string;
	identity?: string;
	helm: (args: string[]) => string;
	kubectl: (args: string[]) => string;
	request?: typeof fetch;
	signal?: AbortSignal;
	writeReceipt: (receipt: ProductionTaskReceipt) => void;
};

type ProductionTaskReceipt = Omit<Awaited<ReturnType<typeof runMatrix>>, "previewNewAgent"> & TaskRun & {
	kind: typeof taskReceiptKind; revision: number; sourceSha: string; version: string | null;
	oidcReceiptSha256?: string; originalAdmission?: TaskRun;
};

/** Exercise the current deployment's bound business principal and four templates. The caller owns transport and storage. */
export async function runProductionTaskAcceptance(options: ProductionTaskOptions) {
	const { run, release, selectedPublication, revision, lane, input, inputFile, attestation, deployCommand,
		kubeconfig, identity, helm, kubectl, request, signal, writeReceipt } = options;
	if (!sourceTaskRun(run) || !Number.isSafeInteger(revision) || revision < 1 || !/^[a-f0-9]{40}$/u.test(release.sourceSha))
		throw new Error("TASK_ACCEPTANCE_RELEASE_INVALID");
	const receipt: ProductionTaskReceipt = {
		kind: taskReceiptKind, run: run.run, attempt: run.attempt, revision, sourceSha: release.sourceSha, version: release.version,
		templates: {}, subjectCount: 0, primarySubjectVerified: false, passed: false,
	};
	const kube = (args: string[]) => kubectl(["--kubeconfig", kubeconfig, "--request-timeout=20s", ...args]);
	const pods = (selector: string) => JSON.parse(kube(["-n", lane.namespace, "get", "pods", "-l", selector, "-o", "json"])).items;
	try {
		let live: any;
		try {
			live = JSON.parse(helm(["--kubeconfig", kubeconfig, "get", "values", lane.release, "-n", lane.helmHistoryNamespace,
				"--revision", String(revision), "-o", "json"]));
		} catch { throw new Error("TASK_ACCEPTANCE_RELEASE_UNAVAILABLE"); }
		if (live?.deploymentRelease?.source?.sha !== release.sourceSha ||
			(live.deploymentRelease.version ?? null) !== release.version ||
			(selectedPublication !== undefined && !isDeepStrictEqual(live.deploymentRelease, selectedPublication)))
			throw new Error("TASK_ACCEPTANCE_RELEASE_MISMATCH");
		const { origin, ownerId, oidcReceiptSha256 } = deployedOidcEvidence(live, attestation);
		receipt.oidcReceiptSha256 = oidcReceiptSha256;
		if (!input || Object.hasOwn(input, "previewSample") || Object.hasOwn(input, "previewCreate"))
			throw new Error("TASK_ACCEPTANCE_INPUT_INVALID");
		const { owner, application, recheck } = input;
		if (run.attempt !== "1" && !recheck) throw new Error("TASK_ACCEPTANCE_ORIGINAL_RECEIPT_REQUIRED");
		if (recheck && (deployCommand !== "accept" || !sourceTaskRun(recheck)))
			throw new Error("TASK_ACCEPTANCE_ORIGINAL_COMMAND_INVALID");
		if (!application && !recheck) throw new Error("TASK_ACCEPTANCE_INPUT_INVALID");
		const readOptions = { origin, credential: owner, ownerId, application, signal, request };
		const readback = taskAcceptanceReadback(readOptions);
		const images = productionTemplateImages(lane, release.templates, live, lane.publishedPrefix);
		if (await readback.verifyOwner() !== true) throw new Error("TASK_ACCEPTANCE_OWNER_UNAVAILABLE");
		const agents = application ? Object.fromEntries(taskTemplates.map(templateId => [templateId, {
			agentId: acceptanceAgentBinding({ templateId, principalId: application.id }).agentId, submitAs: "application",
		}])) : input.agents;
		const failedProvisions = new Set<TaskTemplate>();
		if (application && !recheck) {
			const provisioned = await provisionAcceptanceAgents({ ...readOptions, bodies: application.bodies, inputFile });
			for (const id of taskTemplates) if (provisioned[id] !== agents?.[id]?.agentId) failedProvisions.add(id);
		}
		const prior = recheck && originalAdmissions(recheck,
			originalRunReceipt(recheck, { identity, location: lane.logStorage, kubectl: kube }),
			{ revision, sourceSha: release.sourceSha, version: release.version, oidcReceiptSha256 }, agents ?? {});
		if (recheck) receipt.originalAdmission = { run: recheck.run, attempt: recheck.attempt };
		const imageFor = (id: TaskTemplate) => images[id].repository + "@" + images[id].digest;
		Object.assign(receipt, await runMatrix({
			input: { owner, agents, application }, origin, signal, failedProvisions, priorTasks: prior?.tasks,
			runKey: prior?.runKey ?? acceptanceRunKey(run.run, run.attempt, revision, release.sourceSha),
			...readback,
			journey: args => runTaskJourney({ ...args, request }),
			adoptedImage: (template, agentId) => agentTemplateImageMatches(
				pods("agent-infra.agora.io/agent=agent-" + sha256(agentId).slice(0, 32)), agentId, imageFor(template)),
			inspect: async (template, agentId, conversationId, executionId) => {
				const prefix = "agent-infra.agora.io/";
				const selector = [prefix + "managed=session-sandbox-v1", prefix + "agent-ref=agent-" + sha256(agentId).slice(0, 32),
					prefix + "session-ref=session-" + sha256(conversationId).slice(0, 32)].join(",");
				const imageMatches = sessionImageMatches(pods(selector), agentId, conversationId, imageFor(template));
				return { imageMatches, primarySubject: await readback.completedBySubject(agentId, conversationId, executionId) };
			},
		}));
		return receipt;
	} finally {
		writeReceipt(receipt);
	}
}
