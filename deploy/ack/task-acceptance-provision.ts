import { createRequire } from "node:module";
import { isAbsolute } from "node:path";
import { agentApiCreationIdsV1 } from "../../packages/platform-core/src/agent-api-creation-ids.ts";
import { provisionAgents } from "./provision-agents.ts";
import { taskAcceptanceReadback } from "./task-acceptance-readback.ts";

const templates = ["opencode", "codex", "claude", "pi"] as const;
type TemplateId = (typeof templates)[number];
type ProvisionInput = Parameters<typeof taskAcceptanceReadback>[0] & {
	inputFile: string;
	bodies: Partial<Record<TemplateId, unknown>>;
	previewRunKey?: string;
};

export function acceptanceAgentBinding({
	templateId,
	principalId,
	previewRunKey,
}: {
	templateId: TemplateId;
	principalId: string;
	previewRunKey?: string;
}) {
	if (
		!templates.includes(templateId) ||
		typeof principalId !== "string" ||
		!principalId.trim() ||
		(previewRunKey !== undefined &&
			(typeof previewRunKey !== "string" ||
				!/^accept-[a-f0-9]{32}$/u.test(previewRunKey)))
	)
		throw new Error("TASK_ACCEPTANCE_PROVISION_INPUT_INVALID");
	const kind = previewRunKey === undefined ? "application" : "user";
	const idempotencyKey =
		previewRunKey === undefined
			? `acceptance-prod-${templateId}-v1`
			: `acceptance-p1-${previewRunKey}-${templateId}`;
	const { agentId } = agentApiCreationIdsV1(
		{ kind, id: principalId },
		idempotencyKey,
	);
	return { agentId, idempotencyKey };
}

function requireAcceptanceAgentBody(
	templateId: TemplateId,
	value: unknown,
	invalid = "TASK_ACCEPTANCE_PROVISION_INPUT_INVALID",
) {
	const body = value as {
		schemaVersion?: number;
		source?: { kind?: string; templateId?: string };
	};
	if (
		body?.schemaVersion !== 3 ||
		body.source?.kind !== "standard" ||
		body.source.templateId !== templateId
	)
		throw new Error(invalid);
	return body;
}

export function requirePreviewAcceptanceAgentBody(templateId: TemplateId, value: unknown, invalid: string, prepare?: () => void) {
	const body = requireAcceptanceAgentBody(templateId, value, invalid);
	try {
		prepare?.();
		const require = createRequire(import.meta.url);
		const { AgentApiCreationRequestV1Schema }: typeof import("../../packages/contracts/src/pilot/browser.ts") =
			require("../../packages/contracts/src/pilot/browser.ts");
		if (AgentApiCreationRequestV1Schema.safeParse(body).success) return body;
	} catch {
		// Runner dependency and schema errors must not include the protected input.
	}
	throw new Error(invalid);
}

/** Provision only the deployment-selected acceptance Agents. Rechecks call readback only. */
export async function provisionAcceptanceAgents({
	inputFile,
	bodies,
	previewRunKey,
	...options
}: ProvisionInput) {
	const readback = taskAcceptanceReadback(options);
	const { application, credential, ownerId, origin, request, signal } = options;
	const selected = templates.filter((template) =>
		Object.hasOwn(bodies ?? {}, template),
	);
	if (
		typeof inputFile !== "string" ||
		!isAbsolute(inputFile) ||
		(application ? previewRunKey !== undefined : previewRunKey === undefined) ||
		selected.length !== (application ? templates.length : 1) ||
		Object.keys(bodies).length !== selected.length
	)
		throw new Error("TASK_ACCEPTANCE_PROVISION_INPUT_INVALID");

	const token = application?.credential ?? credential;
	const requests = selected.map((templateId) => {
		const body = requireAcceptanceAgentBody(templateId, structuredClone(bodies[templateId]));
		const binding = acceptanceAgentBinding({
			templateId,
			principalId: application?.id ?? ownerId,
			previewRunKey,
		});
		return { templateId, body, ...binding };
	});
	if (
		!(await readback.verifyOwner()) ||
		(application && !(await readback.verifyBusinessPrincipal()))
	)
		throw new Error("TASK_ACCEPTANCE_PROVISION_PRINCIPAL_UNVERIFIED");

	const ready: Partial<Record<TemplateId, string>> = {};
	for (const { templateId, body, agentId, idempotencyKey } of requests) {
		if (signal?.aborted) break;
		let creationBound = false;
		const result = await provisionAgents(
			{
				schemaVersion: 1,
				origin,
				requests: [
					{
						name: templateId,
						idempotencyKey,
						credentialFile: inputFile,
						bodyFile: inputFile,
					},
				],
			},
			{
				request,
				signal,
				materials: { [templateId]: { token, body } },
				onBinding: async (binding) => {
					if (binding.agentId !== agentId)
						throw new Error("TASK_ACCEPTANCE_PROVISION_BINDING_MISMATCH");
					creationBound = true;
				},
			},
		);
		// A failed create can leave the application's credential locked by the original request.
		if (!creationBound) break;
		// The p1 path requires evidence of an original creation.
		if (
			result.pass &&
			(previewRunKey === undefined || result.results[0]?.status === 201)
		)
			ready[templateId] = agentId;
	}
	return ready;
}
