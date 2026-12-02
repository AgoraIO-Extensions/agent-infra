import { createFileRoute } from "@tanstack/react-router";
import { useState } from "react";
import { connectionEntryUrl } from "../../features/connection-entry.js";
import {
	AgentApplicationSubmissionScreen,
	createApplicationHeading,
} from "../../features/my-agents/agent-application-submission-screen.js";
import { projectDeploymentConfiguration } from "../../features/my-agents/deployment-configuration.js";
import { useAgentApplicationSubmission } from "../../features/my-agents/use-agent-application-submission.js";
import { loadApplicationModelCandidates } from "../../features/my-agents/use-application-model-candidates.js";
import { useShownDeploymentConfiguration } from "../../features/my-agents/use-deployment-configuration.js";
import { PageLoadingState } from "../../features/page-loading-state.js";
import { useBrowserSession } from "../../features/use-browser-session.js";

export const Route = createFileRoute("/my-agents/new")({
	component: NewAgentApplicationRoute,
});

function NewAgentApplicationRoute() {
	const session = useBrowserSession();
	const submission = useAgentApplicationSubmission();
	const [applicationIdempotencyKey] = useState(() => crypto.randomUUID());
	// 提交按当前读取结果校验（N12-01）；已选模板与模型的显示名可沿用上次读到的目录。
	const {
		query: deployment,
		shown: shownDeployment,
		current: currentDeployment,
	} = useShownDeploymentConfiguration(3);
	if (deployment.isPending) {
		return (
			<main className="platform-content management-content">
				<PageLoadingState
					title={createApplicationHeading}
					message="正在读取部署选项…"
				/>
			</main>
		);
	}
	const {
		configuration: deploymentConfiguration,
		retryable: deploymentConfigurationRetryable,
	} = projectDeploymentConfiguration(currentDeployment);
	const lastRead =
		shownDeployment?.kind === "ready"
			? shownDeployment.configuration
			: undefined;
	const error =
		submission.isError && submission.error instanceof Error
			? submission.error
			: null;

	return (
		<main className="platform-content management-content">
			<AgentApplicationSubmissionScreen
				identityKey={
					session.state.kind === "ready"
						? session.state.session.user.userId
						: undefined
				}
				connectionUrl={
					session.state.kind === "ready"
						? connectionEntryUrl(session.state.connection)
						: undefined
				}
				error={error}
				mode="create"
				onCheckApplicationModels={(templateId, keyValue) =>
					loadApplicationModelCandidates(
						templateId,
						keyValue,
						applicationIdempotencyKey,
					)
				}
				onSubmit={(body) =>
					submission.create(
						body,
						body.source.kind === "standard"
							? applicationIdempotencyKey
							: undefined,
					)
				}
				result={submission.data}
				submitting={submission.isPending}
				deploymentConfiguration={deploymentConfiguration}
				deploymentConfigurationRetryable={deploymentConfigurationRetryable}
				lastReadTemplates={lastRead?.templates}
				lastReadModelEndpoints={lastRead?.modelCatalog.endpoints}
				onRefreshDeploymentConfiguration={() => void deployment.refetch()}
				refreshingDeploymentConfiguration={deployment.isFetching}
			/>
		</main>
	);
}
