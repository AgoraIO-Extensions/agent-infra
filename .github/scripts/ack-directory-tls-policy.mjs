import { isDeepStrictEqual } from "node:util";

export const directoryTlsWorkflow = "renew-ack-4405-directory-tls.yml";

export function validateDirectoryTlsWorkflow(errors, workflow, trustedExecutorBootstrap) {
	const expected = {
		name: "Renew isolated ACK Directory TLS",
		"run-name": "${{ github.event_name }} | renew-ack-4405-directory-tls",
		on: { workflow_dispatch: {} },
		permissions: {},
		concurrency: {
			group:
				"${{ github.ref == 'refs/heads/main' && github.ref_protected && 'maintain-ack-4405' || format('untrusted-4405-{0}', github.run_id) }}",
			"cancel-in-progress": false,
		},
		jobs: {
			renew: {
				if: "github.repository == 'AgoraIO-Extensions/agent-infra' && github.event_name == 'workflow_dispatch' && github.ref == 'refs/heads/main' && github.ref_protected && github.workflow_ref == 'AgoraIO-Extensions/agent-infra/.github/workflows/renew-ack-4405-directory-tls.yml@refs/heads/main'",
				"runs-on": "agent-infra-deploy",
				environment: "ack-4405-maintenance",
				"timeout-minutes": 15,
				permissions: { "id-token": "write" },
				steps: [
					{ ...trustedExecutorBootstrap, "timeout-minutes": 3 },
					{
						name: "Install Directory TLS tools",
						"timeout-minutes": 3,
						run: "bash deploy/ack/install-deploy-tools.sh directory-tls",
					},
					{
						name: "Install executor dependencies",
						"timeout-minutes": 3,
						run: "pnpm install --frozen-lockfile --ignore-scripts",
					},
					{
						name: "Renew the original Directory leaf and verify adoption",
						env: {
							KUBERNETES_OIDC_AUDIENCE: "${{ vars.KUBERNETES_OIDC_AUDIENCE }}",
						},
						run: "exec node deploy/ack/isolated-directory-tls.ts",
					},
				],
			},
		},
	};
	if (!isDeepStrictEqual(workflow, expected)) {
		errors.push(
			"Isolated Directory TLS renewal requires the fixed 4405 queue, protected executor and bounded operation",
		);
	}
}
