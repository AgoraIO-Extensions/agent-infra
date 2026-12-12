import { isDeepStrictEqual } from "node:util";

export const agentVolumeWorkflow = "maintain-agent-volumes.yml";

// Approved Agent volume batch maintenance (workflow Spec §10.3.5): protected main only, the production identity for Plan and
// Apply, production-approval before Apply, and Apply in the single production write queue.
export function validateAgentVolumeWorkflow(errors, workflow, trustedExecutorBootstrap) {
	const runner = "agent-infra-deploy";
	const lowSpeed = { GIT_HTTP_LOW_SPEED_LIMIT: "102400", GIT_HTTP_LOW_SPEED_TIME: "20" };
	const permissions = { contents: "read", actions: "read", "id-token": "write" };
	const inputEnv = {
		GH_TOKEN: "${{ github.token }}",
		AGENT_VOLUME_COMMAND: "${{ inputs.command }}",
		AGENT_VOLUME_REFERENCE: "${{ inputs.agent_volume_reference }}",
		KUBERNETES_OIDC_AUDIENCE: "${{ vars.KUBERNETES_OIDC_AUDIENCE }}",
		PRODUCTION_DEPLOY_IDENTITY: "${{ vars.PRODUCTION_DEPLOY_IDENTITY }}",
	};
	const tools = { name: "Install deploy tools", run: "bash deploy/ack/install-deploy-tools.sh" };
	const receipt = (phase) => ({
		name: `Upload ${phase} receipt`,
		if: "${{ always() }}",
		uses: "actions/upload-artifact@043fb46d1a93c77aae656e7c1c64a875d1fc6a0a",
		with: {
			name: `agent-volume-${phase}-receipt-\${{ github.run_attempt }}`,
			path: "${{ runner.temp }}/agent-volume-receipt.json",
			"if-no-files-found": "ignore",
		},
	});
	const write = "inputs.command == 'agent-volume-apply'";
	const planned = `!cancelled() && needs.plan.result == 'success' && needs.plan.outputs.apply == 'true'`;
	const expected = {
		name: "Maintain production Agent volumes",
		"run-name": "${{ github.event_name }} | maintain-agent-volumes | ${{ inputs.command }}",
		on: {
			workflow_dispatch: {
				inputs: {
					command: {
						description: "Approved Agent volume batch operation",
						required: true,
						type: "choice",
						options: ["agent-volume-status", "agent-volume-plan", "agent-volume-apply"],
						default: "agent-volume-status",
					},
					agent_volume_reference: {
						description: "batch/SHA256 for Plan or Status, batch/run/attempt/artifact/SHA256 for Apply",
						required: true,
						type: "string",
					},
				},
			},
		},
		permissions: {},
		concurrency: {
			group: `\${{ github.ref == 'refs/heads/main' && ${write} && 'deploy-production' || format('read-agent-volumes-{0}', github.run_id) }}`,
			"cancel-in-progress": false,
		},
		jobs: {
			plan: {
				name: "Plan",
				if: "github.repository == 'AgoraIO-Extensions/agent-infra' && github.event_name == 'workflow_dispatch' && github.ref == 'refs/heads/main' && github.ref_protected && github.workflow_ref == 'AgoraIO-Extensions/agent-infra/.github/workflows/maintain-agent-volumes.yml@refs/heads/main'",
				"runs-on": runner,
				environment: "production",
				"timeout-minutes": 60,
				env: lowSpeed,
				permissions,
				outputs: {
					deploy_identity: "${{ steps.plan.outputs.deploy_identity }}",
					executor_sha: "${{ steps.plan.outputs.executor_sha }}",
					apply: "${{ steps.plan.outputs.apply }}",
				},
				steps: [
					trustedExecutorBootstrap,
					tools,
					{ name: "Plan", id: "plan", env: inputEnv, run: "exec node deploy/ack/agent-volume-maintenance.ts plan" },
					receipt("plan"),
				],
			},
			approve: {
				name: "Approve",
				needs: "plan",
				if: `${planned} && ${write}`,
				"runs-on": runner,
				environment: "production-approval",
				"timeout-minutes": 5,
				permissions: {},
				steps: [{
					name: "Record approval",
					env: { PLAN_REFERENCE: "${{ inputs.agent_volume_reference }}" },
					run: 'echo "Approved the reviewed Agent volume Plan $PLAN_REFERENCE"',
				}],
			},
			apply: {
				name: "Apply",
				needs: ["plan", "approve"],
				if: `${planned} && needs.approve.result == 'success' && ${write}`,
				"runs-on": runner,
				environment: "production",
				"timeout-minutes": 300,
				env: lowSpeed,
				permissions,
				steps: [
					trustedExecutorBootstrap,
					tools,
					{
						name: "Apply",
						env: {
							...inputEnv,
							PLANNED_DEPLOY_IDENTITY: "${{ needs.plan.outputs.deploy_identity }}",
							PLANNED_EXECUTOR_SHA: "${{ needs.plan.outputs.executor_sha }}",
							APPROVAL_RESULT: "${{ needs.approve.result }}",
						},
						run: "exec node deploy/ack/agent-volume-maintenance.ts apply",
					},
					receipt("apply"),
				],
			},
		},
	};
	if (!isDeepStrictEqual(workflow, expected))
		errors.push("Agent volume maintenance requires protected main, the production Environments, the shared production write queue and the fixed executor");
}
