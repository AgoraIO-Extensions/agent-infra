export {
	allowsSdkSessionWriteV1,
	isCodexSdkSessionBindingV1,
	readSdkSessionWriteApprovalsV1,
	type SdkSessionWriteApprovalV1,
} from "./sdk-session-write-approvals.js";

import {
	createResponsesModelAccessValidatorV1,
	type ModelAccessValidatorV1,
} from "./access.js";
import { createMessagesModelAccessValidatorV1 } from "./messages-access.js";

export function createModelAccessValidatorV1(
	options: { readonly fetch?: typeof fetch } = {},
): ModelAccessValidatorV1 {
	const responses = createResponsesModelAccessValidatorV1(options);
	const messages = createMessagesModelAccessValidatorV1(options);
	return {
		validate: (input, context) =>
			(input.endpoint.protocol === "anthropic-messages-v1"
				? messages
				: responses
			).validate(input, context),
	};
}

export {
	createFakeModelAccessValidatorV1,
	createResponsesModelAccessValidatorV1,
	type ModelAccessValidatorV1,
	probeResponsesModelV1,
	type ResponsesModelProbeOutcomeV1,
} from "./access.js";
export {
	type AgentDefaultRelayKeyCandidateV1,
	type AgentDefaultRelayKeyEndpointPolicyV1,
	type AgentDefaultRelayKeyModelComboV1,
	type AgentDefaultRelayKeyVerificationV1,
	createAgentDefaultRelayKeyCandidateReaderV1,
	createAgentDefaultRelayKeyModelVerifierV1,
	standardTemplateReasoningLevelsV1,
} from "./agent-default-candidates.js";
export * from "./browser-release-adoption.js";
export * from "./catalog.js";
export * from "./claude-paseo-candidate.js";
export * from "./codex-workspace-summary.js";
export {
	type EvaluationModelScoreV1,
	EvaluationModelScoringErrorV1,
	type EvaluationModelScoringInputV1,
	scoreEvaluationModelV1,
} from "./evaluation-scoring.js";
export { createMessagesModelAccessValidatorV1 } from "./messages-access.js";
export {
	createDeploymentModelDisplayNamesV1,
	type ModelDisplayNameLookupV1,
} from "./model-display-names.js";
export * from "./paseo-stdio-candidate.js";
export * from "./preview-candidate-adoption.js";
export {
	consumesMaintenanceViewV1,
	maintenanceConsumerDigestsV1,
	projectRuntimeModelConfigurationV1,
	projectRuntimeModelConfigurationV4,
	type RuntimeModelProjectionV1,
	type RuntimeModelProjectionV4,
	revalidateRuntimeModelCatalogV1,
	revalidateRuntimeModelCatalogV4,
	runtimeModelInjectionV1,
	runtimeModelInjectionV4,
	type StandardTemplateModelBindingV1,
	standardTemplateModelBindingV1,
	standardTemplateModelProtocolV1,
	validateRuntimeModelProjectionV1,
	validateRuntimeModelProjectionV4,
	validateStandardTemplateModelBindingsV1,
} from "./projection.js";
export {
	createPersonalRelayKeyValidatorV1,
	createSub2ApiManualRelayKeyConfirmationV1,
} from "./relay-key-validation.js";
export type { RelayStageObservationV1 } from "./relay-stage.js";
export { standardTemplateDefinitionsV1 } from "./standard-templates.js";
export {
	type AdoptedTemplateValidationV2,
	adoptTemplateValidationV2,
	parseAdoptedTemplateValidationV2,
	standardTemplateReadinessV1,
	type TemplateValidationContextV1,
	templateValidationCandidateV1Schema,
	templateValidationContextV1Schema,
	templateValidationPayloadHashV1,
	templateValidationWindowCoversV1,
} from "./template-readiness.js";
