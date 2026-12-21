import { browserJourneys } from "./acceptance-browser-journeys.ts";
import { reject as rejectFeature } from "./acceptance-features-protocol.ts";
import { createAcceptanceFeatures } from "./acceptance-features.ts";
import { createAcceptanceHttpTransport } from "./acceptance-http.ts";
import type { AcceptanceCancellation } from "./acceptance-lifecycle.ts";
import { acceptanceP3FailureMessage, type P3Applications } from "./acceptance-p3-applications.ts";
import type { createAcceptanceOwner } from "./acceptance-owner.ts";
import type { runAcceptance } from "./acceptance-run.ts";
import { createAcceptanceSessionFlow } from "./acceptance-session.ts";
import { createAcceptanceApplication, createAcceptanceTemplateAgent, waitAcceptanceAgentReady } from "./acceptance-template-agent.ts";

type OwnerAdapter = ReturnType<typeof createAcceptanceOwner>;
type Owner = Parameters<OwnerAdapter["authenticatedHeaders"]>[0];
type Run = Parameters<typeof runAcceptance<Owner>>[0];
type Journey = NonNullable<Run["templateJourney"]>;
type JourneyInput = Parameters<Journey>[1];
type Template = Parameters<Journey>[0];
type Model = Parameters<ReturnType<typeof createAcceptanceSessionFlow<Owner>>["runTemplateJourney"]>[1]["settings"];
type Features = Parameters<typeof createAcceptanceFeatures<Owner>>[0];
type Browser = Parameters<typeof browserJourneys>[0];
type BrowserRow = Browser["results"][string];
type Options = Pick<Run, "origin" | "env" | "templates" | "features" | "now"> & {
	boundOwnerId: string;
	cancellation: AcceptanceCancellation;
	access: Pick<OwnerAdapter, "request" | "openEvents" | "authenticatedHeaders" | "ownedHeaders">;
	models: Partial<Record<Template, Model>>;
	p3Applications?: P3Applications;
	browser?: Pick<Browser, "worktree" | "evidence" | "playwright">;
	filesForAgent?(input: { environment: string; agentId: string; signal: AbortSignal }): Features["files"];
};
type Journeys = Pick<Run, "templateJourney" | "browserJourneys" | "featureJourneys">;
type FeatureResult = Awaited<ReturnType<NonNullable<NonNullable<Run["featureJourneys"]>["files"]>>>;

const defaultTemplates = ["codex", "claude", "opencode", "pi"] as const satisfies readonly Template[];
const invalidRun = "ACCEPTANCE_JOURNEY_SCOPE_MISMATCH";
const unavailableModel = "ACCEPTANCE_JOURNEY_MODEL_UNAVAILABLE";
const unavailableFiles = "ACCEPTANCE_JOURNEY_FILES_UNAVAILABLE";

function refuse(message: string): never {
	throw new Error(message);
}

/** Assemble one selected accept run from the existing Owner, session, browser and feature adapters. */
export function createAcceptanceJourneys({
	origin, env, boundOwnerId, cancellation, access, models, templates = defaultTemplates, features = [], browser, filesForAgent, now, p3Applications,
}: Options): Journeys {
	const http = createAcceptanceHttpTransport(origin, { cancellation });
	const session = createAcceptanceSessionFlow<Owner>({ ...access, cancellation, now });
	const selectedTemplates = new Set(templates);
	const selectedFeatures = new Set(features);
	const templateResults = new Map<Template, BrowserRow | undefined>();
	let run: JourneyInput | undefined;
	let browserStarted = false;
	let featureStarted = false;
	let featureAgent: string | undefined;
	let featureFlow: ReturnType<typeof createAcceptanceFeatures<Owner>> | undefined;
	const startedFeatures = new Set<"files" | "skills">();
	let attachmentAgent: string | undefined;
	let attachmentFiles: Features["files"] | undefined;

	function verifyOwner(owner: Owner, active: AcceptanceCancellation) {
		cancellation.signal.throwIfAborted();
		if (active !== cancellation || owner?.name !== "owner" || owner.userId !== boundOwnerId) refuse(invalidRun);
		try {
			if (access.ownedHeaders(owner).origin === origin) return;
		} catch { /* The Owner adapter only accepts its original login object. */ }
		refuse(invalidRun);
	}

	function admit(input: JourneyInput) {
		verifyOwner(input.owner, input.cancellation);
		if (run && (run.owner !== input.owner || run.token !== input.token ||
			run.stamp !== input.stamp || run.relayKey !== input.relayKey)) refuse(invalidRun);
		run ??= { ...input };
	}

	function model(template: Template) {
		return models[template] ?? refuse(unavailableModel);
	}

	function featureFiles() {
		cancellation.signal.throwIfAborted();
		if (!attachmentAgent || !filesForAgent) return refuse(unavailableFiles);
		return attachmentFiles ??= filesForAgent({ environment: env, agentId: attachmentAgent, signal: cancellation.signal });
	}

	async function templateJourney(template: Template, input: JourneyInput) {
		if (!selectedTemplates.has(template) || templateResults.has(template)) return refuse(invalidRun);
		admit(input);
		templateResults.set(template, undefined);
		const { owner, stamp, relayKey } = input;
		const settings = model(template);
		const provisioning = {
			templateId: template, relayKey, request: access.request, cancellation, now,
			ownerId: owner.userId, ownedHeaders: access.ownedHeaders(owner), authenticatedHeaders: access.authenticatedHeaders(owner),
		};
		const planned = p3Applications?.applications.find(row => row.templateId === template);
		const agent = planned && p3Applications
			? createAcceptanceApplication({ ...provisioning, name: planned.name, description: "agent-infra p3 acceptance",
				planned: { ...planned, attempted: () => p3Applications.attempted(template),
					beforeSubmit: () => p3Applications.beforeSubmit(template),
					recordExisting: () => p3Applications.recordExisting(template) } })
			: createAcceptanceTemplateAgent({ ...provisioning, environment: env, stamp });
		const result = await session.runTemplateJourney(owner, { ...agent, templateId: template, relayKey, settings, business: p3Applications?.business(template) });
		templateResults.set(template, { passed: result.passed, agentId: result.agentId });
		return result;
	}

	const runBrowser: Journeys["browserJourneys"] = browser && (async (results, owner, active) => {
		verifyOwner(owner, active);
		if (!run || run.owner !== owner || browserStarted || Object.keys(results).length !== selectedTemplates.size) refuse(invalidRun);
		const rows: Record<string, BrowserRow> = {};
		for (const template of selectedTemplates) {
			const original = templateResults.get(template);
			const row = results[template];
			if (!original || !row || row.agentId !== original.agentId || row.passed !== original.passed) return refuse(invalidRun);
			rows[template] = { ...original };
		}
		browserStarted = true;
		const business = p3Applications?.business("browser");
		if (business && Object.values(rows).some(row => !row.passed)) return;
		if (business?.completed()) {
			for (const row of Object.values(results)) row.browser = { stage: "passed", passed: true, resumed: true };
			return;
		}
		business?.start();
		const browserOwner: Browser["owner"] = "raw" in owner
			? { raw: owner.raw, address: Object.values(rows).some(row => row.passed) ? (await http.resolveHost())[0] ?? "" : "" }
			: { employee: owner };
		await browserJourneys({ ...browser, results: rows, owner: browserOwner, origin, cancellation });
		cancellation.signal.throwIfAborted();
		for (const template of selectedTemplates) {
			const row = rows[template]!;
			const output = results[template];
			if (!output || output.passed !== row.passed || output.agentId !== row.agentId) return refuse(invalidRun);
		}
		if (Object.values(rows).every(row => row.browser?.passed)) business?.complete();
		for (const template of selectedTemplates) {
			const journey = rows[template]!.browser;
			if (journey) results[template]!.browser = journey;
		}
	});

	function checkFeature(input: JourneyInput & { agentId: string }, feature: "files" | "skills") {
		admit(input);
		if (!selectedFeatures.has(feature) || !featureAgent || input.agentId !== featureAgent ||
			!featureFlow || startedFeatures.has(feature)) return refuse(invalidRun);
		startedFeatures.add(feature);
		return featureFlow;
	}

	async function runFeature(feature: "files" | "skills", execute: () => Promise<FeatureResult>) {
		try {
			const business = p3Applications?.business(feature);
			if (business?.completed()) return { stage: "passed", passed: true, resumed: true };
			business?.start();
			const result = await execute();
			cancellation.signal.throwIfAborted();
			if (result.passed) business?.complete();
			return result;
		} catch (error) {
			cancellation.signal.throwIfAborted();
			const known = acceptanceP3FailureMessage(error);
			if (!known) throw error;
			return { stage: "pending", passed: false, error: known };
		}
	}

	const featureJourneys: Journeys["featureJourneys"] = selectedFeatures.size ? {
		async ensureAgent(input) {
			admit(input);
			if (featureStarted) return refuse(invalidRun);
			featureStarted = true;
			const useTemplateAgent = env === "p3" && defaultTemplates.every(template => selectedTemplates.has(template));
			const codex = templateResults.get("codex");
			if (useTemplateAgent && (!codex?.passed || !codex.agentId)) rejectFeature("ACCEPTANCE_FEATURE_REQUIRES_APPROVED_CODEX");
			const selectedAgent = useTemplateAgent && codex?.agentId
				? { name: p3Applications?.applications.find(row => row.templateId === "codex")?.name ??
					`acceptance-${env}-codex-${input.stamp}`, agentId: codex.agentId } : undefined;
			featureFlow = createAcceptanceFeatures<Owner>({
				...access, session, cancellation, now, environment: env, codex: model("codex"), selectedAgent,
				waitAgentReady: (agentId, user, name) => waitAcceptanceAgentReady({
					agentId, name, ownerId: user.userId, templateId: "codex", request: access.request, cancellation, now,
					authenticatedHeaders: access.authenticatedHeaders(user),
				}),
				files: {
					readDeployment: () => featureFiles().readDeployment(),
					readLimits: () => featureFiles().readLimits(),
					writeDeployment: (configuration, mode) => featureFiles().writeDeployment(configuration, mode),
				},
			});
			return featureAgent = await featureFlow.ensureFeatureAgent(input.owner, input.relayKey);
		},
		async files(input) {
			const flow = checkFeature(input, "files");
			attachmentAgent = input.agentId;
			try {
				return await runFeature("files", () => flow.filesJourney(input.agentId, input.owner));
			} finally {
				attachmentAgent = undefined;
				attachmentFiles = undefined;
			}
		},
		skills(input) {
			const flow = checkFeature(input, "skills");
			return runFeature("skills", () => flow.skillsJourney(input.agentId, input.owner, input.stamp));
		},
	} : undefined;

	return { templateJourney, browserJourneys: runBrowser, featureJourneys };
}
