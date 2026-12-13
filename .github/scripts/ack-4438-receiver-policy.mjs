import { isDeepStrictEqual } from "node:util";

export const receiverEnvironment = "ack-4438-receivers";
export const receiverWorkflow = "restore-ack-4438-receivers.yml";
const repository = "AgoraIO-Extensions/agent-infra";
const jobGuard = `github.repository == '${repository}' && github.event_name == 'workflow_dispatch' && github.ref == 'refs/heads/main' && github.ref_protected && github.workflow_ref == '${repository}/.github/workflows/${receiverWorkflow}@refs/heads/main'`;
const entry = "deploy/ack/external-service-acceptance/executor.ts";
const githubToken = { GITHUB_TOKEN: "${{ github.token }}" };

export function validReceiverWorkflow(workflow, bootstrap) {
  return isDeepStrictEqual(workflow, {
    name: "Restore isolated ACK external-service receivers",
    "run-name": "${{ github.event_name }} | ack-4438-receivers | ${{ inputs.operation }}",
    on: { workflow_dispatch: { inputs: {
      operation: { description: "Fixed receiver operation", required: true, type: "choice", options: ["status", "restore", "cleanup"], default: "status" },
      "original-run-id": { description: "Original restore run for status correlation, resume or cleanup", type: "string", required: false },
      "original-attempt": { description: "Attempt that produced the original restore receipt", type: "string", required: false },
      "pull-isolation-checkpoint": { description: "Status only; SHA256 of the installer isolation snapshot", type: "string", required: false },
    } } },
    permissions: {},
    concurrency: {
      group: "${{ github.ref == 'refs/heads/main' && github.ref_protected && inputs.operation != 'status' && 'ack-4438-receivers-write' || format('ack-4438-receivers-read-{0}', github.run_id) }}",
      "cancel-in-progress": false,
    },
    jobs: {
      receiver: {
        if: jobGuard,
        "runs-on": "agent-infra-deploy",
        environment: receiverEnvironment,
        "timeout-minutes": 20,
        permissions: { actions: "read", "id-token": "write" },
        env: {
          ACK_4438_ISOLATION_CHECKPOINT: "${{ inputs.pull-isolation-checkpoint }}",
          ACK_4438_OPERATION: "${{ inputs.operation }}",
          ACK_4438_ORIGINAL_RUN: "${{ inputs.original-run-id }}",
          ACK_4438_ORIGINAL_ATTEMPT: "${{ inputs.original-attempt }}",
        },
        steps: [
          { ...bootstrap, run: bootstrap.run + 'echo "ACK_4438_SOURCE_TREE=$expected_tree" >> "$GITHUB_ENV"\n' },
          { name: "Verify operation and original run", env: githubToken, run: `node ${entry} authorize-original` },
          {
            name: "Download the exact original receipt", if: "inputs.original-run-id != ''",
            uses: "actions/download-artifact@d3f86a106a0bac45b974a628896c90dbdf5c8093",
            with: {
              name: "receiver-receipt-${{ inputs.original-run-id }}-${{ inputs.original-attempt }}",
              path: "${{ runner.temp }}/ack4438-original",
              "github-token": "${{ github.token }}",
              "run-id": "${{ inputs.original-run-id }}",
              repository,
            },
          },
          { name: "Install pinned receiver tools", run: "bash deploy/ack/install-deploy-tools.sh receiver" },
          {
            name: "Apply fixed receiver operation",
            env: { ...githubToken, KUBERNETES_OIDC_AUDIENCE: "${{ vars.KUBERNETES_OIDC_AUDIENCE }}",
              ACK_4438_INSTALLATION: "${{ vars.ACK_4438_INSTALLATION }}", ACK_4438_RUNTIME: "${{ vars.ACK_4438_RUNTIME }}",
              ACK_4438_RUNTIME_PREFIX: "${{ secrets.ACK_4438_RUNTIME_PREFIX }}" },
            run: `exec node ${entry}`,
          },
          {
            name: "Preserve the write and readback receipt", if: "always()",
            uses: "actions/upload-artifact@043fb46d1a93c77aae656e7c1c64a875d1fc6a0a",
            with: {
              name: "receiver-receipt-${{ github.run_id }}-${{ github.run_attempt }}",
              path: "${{ runner.temp }}/ack4438-${{ github.run_id }}-${{ github.run_attempt }}/receipt/receiver.json",
              "if-no-files-found": "ignore",
              "retention-days": 90,
            },
          },
          {
            name: "Preserve the runtime verification receipt", if: "always()",
            uses: "actions/upload-artifact@043fb46d1a93c77aae656e7c1c64a875d1fc6a0a",
            with: {
              name: "receiver-runtime-${{ github.run_id }}-${{ github.run_attempt }}",
              path: "${{ runner.temp }}/ack4438-${{ github.run_id }}-${{ github.run_attempt }}/receipt/runtime.json",
              "if-no-files-found": "ignore",
              "retention-days": 90,
            },
          },
        ],
      },
    },
  });
}
