import { isDeepStrictEqual } from "node:util";

export const assemblyWorkflow = "assemble-ack-4405-publication.yml";
export const assemblyEnvironment = "ack-4405-publication-assembly";

export function validAssemblyWorkflow(workflow, deploySetupSteps) {
	return isDeepStrictEqual(workflow, {
		name: "Assemble isolated ACK publication channel",
		"run-name": "ack-4405-publication | ${{ inputs.command }}",
		on: { workflow_dispatch: { inputs: {
			command: {
				description: "Plan assembly or apply the approved plan",
				required: true,
				type: "choice",
				options: ["plan", "apply"],
				default: "plan",
			},
			plan_sha256: {
				description: "Exact SHA-256 from the approved plan receipt (apply only)",
				type: "string",
			},
			plan_run: {
				description: "Original successful plan run ID/attempt (apply only, required across sources)",
				type: "string",
			},
		} } },
		permissions: {},
		concurrency: {
			group: "${{ github.ref == 'refs/heads/main' && github.ref_protected && 'maintain-ack-4405' || format('untrusted-4405-{0}', github.run_id) }}",
			"cancel-in-progress": false,
		},
		jobs: { assemble: {
			if: "github.repository == 'AgoraIO-Extensions/agent-infra' && github.event_name == 'workflow_dispatch' && github.ref == 'refs/heads/main' && github.ref_protected && github.workflow_ref == 'AgoraIO-Extensions/agent-infra/.github/workflows/" + assemblyWorkflow + "@refs/heads/main'",
			"runs-on": "agent-infra-deploy",
			environment: assemblyEnvironment,
			"timeout-minutes": 25,
			permissions: { actions: "read", checks: "read", contents: "read", "id-token": "write" },
			steps: [
				...deploySetupSteps,
				{ name: "Install executor dependencies", run: "pnpm install --frozen-lockfile --ignore-scripts" },
				{ name: "Build publication dependencies", run: "pnpm build" },
				{
					name: "Assemble original ACK publication channel",
					env: {
						GH_TOKEN: "${{ github.token }}",
						KUBERNETES_OIDC_AUDIENCE: "${{ vars.KUBERNETES_OIDC_AUDIENCE }}",
						ACK_4405_PUBLICATION_COMMAND: "${{ inputs.command }}",
						ACK_4405_PUBLICATION_PLAN: "${{ inputs.plan_sha256 }}",
						ACK_4405_PUBLICATION_PLAN_RUN: "${{ inputs.plan_run }}",
					},
					run: "exec node deploy/ack/isolated-publication-assembly.ts",
				},
			],
		} },
	});
}
