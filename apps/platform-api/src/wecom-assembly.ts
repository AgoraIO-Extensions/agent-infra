import type { WorkspaceCheckpointPodProfileV1 } from "@agent-infra/contracts/files";
import type { SessionSandboxReserveConfigurationV1 } from "@agent-infra/platform-core";
import {
	createWecomAuthorizationV1,
	createWecomChannelV1,
	createWecomReceiptAccessV1,
	createWecomSupplementaryInstructionReaderV1,
	type TaskUserDirectoryV1,
	type WecomConnectionAuthorizationPortV1,
	type WecomIdentityPortV1,
	type WecomSendPortV1,
} from "@agent-infra/platform-core";
import {
	type ConfirmSavedPersonalRelayKeyV1,
	PostgresAgentConfigurationQueryV1,
	PostgresWecomChannelV1,
} from "@agent-infra/platform-store";
import {
	createWecomActiveResultEvidenceReaderV1,
	createWecomAdapterV1,
	createWecomReplyEncryptorV1,
	readWecomActiveResultLimitsV1,
	type WecomConfigurationV1,
} from "@agent-infra/wecom";
import type { WecomRoutesDependenciesV1 } from "./http/wecom-routes.js";
export interface WecomApiDeploymentV1 {
	readonly candidateAgentId?: string;
	/** Current target receipts mounted by the deployment, shared with the Worker. */
	readonly activeResultEvidenceFile?: string;
	readonly maximumWaitingTasksPerAgent?: number;
	readonly workspaceCheckpointProfile?: WorkspaceCheckpointPodProfileV1;
	readonly sessionSandboxReserves?: SessionSandboxReserveConfigurationV1;
	readonly sdkSessionWriteApprovals?: readonly import("@agent-infra/model-catalog").SdkSessionWriteApprovalV1[];
	readonly identity: WecomIdentityPortV1;
	readonly connectionAuthorization?: WecomConnectionAuthorizationPortV1;
	readonly userDirectory?: TaskUserDirectoryV1;
	readonly confirmSavedPersonalRelayKey?: ConfirmSavedPersonalRelayKeyV1;
	readonly verifyCallback?: (reference: string) => Promise<boolean>;
	readonly acceptMessages?: (reference: string) => Promise<boolean>;
	readonly resolveBinding: (
		reference: string,
	) => Promise<WecomConfigurationV1 | null>;
	readonly replyEncryptionPublicKeyPem: string;
	readonly observe: WecomRoutesDependenciesV1["observe"];
}
export function assembleWecomApiV1(
	databaseUrl: string,
	deployment: WecomApiDeploymentV1,
) {
	if (typeof deployment.userDirectory?.resolveUser !== "function")
		throw new Error(
			"WeCom message admission requires a trusted user directory",
		);
	const protectReply = createWecomReplyEncryptorV1(
		deployment.replyEncryptionPublicKeyPem,
	);
	const readEvidence = deployment.activeResultEvidenceFile
		? createWecomActiveResultEvidenceReaderV1(
				deployment.activeResultEvidenceFile,
			)
		: undefined;
	const activeCapability: NonNullable<
		WecomSendPortV1["resolveActiveCapability"]
	> = async ({ scope, channelRevision, kind }) => {
		if (
			!readEvidence ||
			scope.kind !== "wecom_app" ||
			scope.conversationType !== "single" ||
			kind !== "text"
		)
			return false;
		const config = await deployment.resolveBinding(scope.bindingReference);
		if (
			config?.kind !== "wecom_app" ||
			config.agentId !== scope.agentId ||
			config.bindingReference !== scope.bindingReference ||
			!config.applicationId ||
			!/^[1-9][0-9]{0,14}$/.test(config.applicationId)
		)
			return false;
		return Boolean(
			await readWecomActiveResultLimitsV1(
				readEvidence,
				{
					scope,
					channelRevision,
					kind,
					credentialVersion: config.credentialVersion,
					protocol: "wecom/cgi-bin/message/send",
				},
				() => new Date(),
			),
		);
	};
	const receipts = assembleWecomReceiptApiV1(
		databaseUrl,
		deployment.identity,
		deployment,
	);
	const { store, authorization } = receipts;
	// #3375：与 Web 读取同一 Runtime 展示投影中的补充指令能力。
	const runtimePresentation = new PostgresAgentConfigurationQueryV1({
		databaseUrl,
	});
	return {
		dependencies: {
			resolveBinding: deployment.resolveBinding,
			...(deployment.verifyCallback
				? { verifyCallback: deployment.verifyCallback }
				: {}),
			...(deployment.acceptMessages
				? { acceptMessages: deployment.acceptMessages }
				: {}),
			adapter: createWecomAdapterV1({ protectReply }),
			channel: createWecomChannelV1({
				activeCapability,
				authorization,
				store,
				supplementaryInstruction: createWecomSupplementaryInstructionReaderV1({
					runtime: runtimePresentation,
					identity: deployment.identity,
					state: store,
				}),
			}),
			observe: deployment.observe,
			receipts: receipts.dependencies.receipts,
		} satisfies WecomRoutesDependenciesV1,
		store,
		close: async () => {
			try {
				await store.close();
			} finally {
				await runtimePresentation.close();
			}
		},
	};
}

export function assembleWecomReceiptApiV1(
	databaseUrl: string,
	identity: WecomIdentityPortV1,
	options: Partial<
		Pick<
			WecomApiDeploymentV1,
			| "candidateAgentId"
			| "sessionSandboxReserves"
			| "sdkSessionWriteApprovals"
			| "workspaceCheckpointProfile"
			| "userDirectory"
			| "connectionAuthorization"
			| "maximumWaitingTasksPerAgent"
			| "confirmSavedPersonalRelayKey"
		>
	> = {},
) {
	const {
		candidateAgentId,
		sessionSandboxReserves,
		sdkSessionWriteApprovals,
		workspaceCheckpointProfile,
		userDirectory,
		connectionAuthorization,
		maximumWaitingTasksPerAgent,
		confirmSavedPersonalRelayKey,
	} = options;
	const store = new PostgresWecomChannelV1({
		candidateAgentId,
		sessionSandboxReserves,
		sdkSessionWriteApprovals,
		workspaceCheckpointProfile,
		databaseUrl,
		userDirectory,
		identity,
		connectionAuthorization,
		maximumWaitingTasksPerAgent,
		confirmSavedPersonalRelayKey,
	});
	const authorization = createWecomAuthorizationV1({
		identity,
		state: store,
		connectionAuthorization,
	});
	return {
		store,
		authorization,
		dependencies: {
			receipts: createWecomReceiptAccessV1({ store, authorization }),
		},
		close: () => store.close(),
	};
}
