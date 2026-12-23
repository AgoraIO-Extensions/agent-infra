import { isDeepStrictEqual } from "node:util";

export const pilotWorkflow = "deploy-pilot.yml";
const checkout = "actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1";

// Only the protected executor can select the publication or run Helm. The application
// checkout is built separately and never supplies the deploy entry or its image guard.
const launch = (program, extra) => {
  const names = ["HOME", "RUNNER_TEMP", "GITHUB_WORKSPACE", "GITHUB_EVENT_NAME", "GITHUB_REPOSITORY", "GITHUB_REF",
    "GITHUB_REF_PROTECTED", "GITHUB_WORKFLOW_REF", "GITHUB_WORKFLOW_SHA", "GITHUB_JOB", "GITHUB_SHA",
    "GITHUB_RUN_ID", "GITHUB_RUN_ATTEMPT", "PILOT_TAG", ...extra];
  return [
    'while IFS= read -r key; do',
    '  case "$key" in',
    '    ' + names.join("|") + ') ;;',
    '    *) export -n "$key" ;;',
    '  esac',
    'done < <(compgen -e)',
    'export PATH="/home/runner/externals/node24/bin:$RUNNER_TEMP/deploy-tools/bin:/usr/local/bin:/usr/bin:/bin"',
    'exec /home/runner/externals/node24/bin/node deploy/ack/' + program,
    "",
  ].join("\n");
};

export function validatePilotWorkflow(errors, workflow) {
  const expected = {
    name: "Deploy pilot",
    "run-name": "${{ github.event_name }} | deploy-pilot | ${{ inputs.tag }}",
    on: {workflow_dispatch: {inputs: {tag: {description: "Published version tag", type: "string", required: true}}}},
    permissions: {},
    concurrency: {group: "deploy-production", queue: "max", "cancel-in-progress": false},
    jobs: {
      deploy: {
        if: "github.repository == 'AgoraIO-Extensions/agent-infra' && github.event_name == 'workflow_dispatch' && github.ref == 'refs/heads/main' && github.ref_protected && github.workflow_ref == 'AgoraIO-Extensions/agent-infra/.github/workflows/deploy-pilot.yml@refs/heads/main'",
        "runs-on": "agent-infra-pilot",
        environment: "production",
        "timeout-minutes": 120,
        permissions: {contents: "read", actions: "read", "id-token": "write"},
        steps: [
          {name: "Checkout protected deployment code", uses: checkout, with: {ref: "${{ github.sha }}", "persist-credentials": false}},
          {name: "Install pinned clients", run: 'echo /home/runner/externals/node24/bin >> "$GITHUB_PATH"\nbash deploy/ack/install-deploy-tools.sh pilot\n'},
          {name: "Resolve tag and amd64 publication", id: "release",
            env: {PILOT_TAG: "${{ inputs.tag }}", GH_TOKEN: "${{ github.token }}"}, shell: "bash", run: launch("pilot-release.ts", ["GH_TOKEN", "GITHUB_OUTPUT"])},
          {name: "Checkout published application", uses: checkout,
            with: {path: "app", ref: "${{ steps.release.outputs.sha }}", "persist-credentials": false}},
          {name: "Build template preflight dependencies", env: {pnpm_config_registry: "https://registry.npmmirror.com"},
            run: "for root in . app; do\n" +
              '  pnpm -C "$root" install --frozen-lockfile --ignore-scripts --filter agent-infra --filter @agent-infra/platform-worker... --filter @agent-infra/image-registry...\n' +
              '  pnpm -C "$root" --filter @agent-infra/model-catalog... --filter @agent-infra/image-registry... --filter @agent-infra/agent-runtime... --filter @agent-infra/platform-core... run build\ndone\n'},
          {name: "Deploy digest-pinned images and publish Codex",
            env: {PILOT_TAG: "${{ inputs.tag }}",
              PILOT_JOB_ID: "${{ steps.release.outputs.job }}",
              PILOT_PUBLICATION_SHA256: "${{ steps.release.outputs.publication }}", KUBERNETES_OIDC_AUDIENCE: "${{ vars.KUBERNETES_OIDC_AUDIENCE }}",
              PRODUCTION_DEPLOY_IDENTITY: "${{ vars.PRODUCTION_DEPLOY_IDENTITY }}"},
            shell: "bash", run: launch("pilot-handoff.ts", ["PILOT_RUNNER_POD", "PILOT_RUNNER_UID", "PILOT_JOB_ID", "PILOT_PUBLICATION_SHA256", "ACTIONS_ID_TOKEN_REQUEST_TOKEN", "ACTIONS_ID_TOKEN_REQUEST_URL", "KUBERNETES_OIDC_AUDIENCE", "PRODUCTION_DEPLOY_IDENTITY"])},
        ],
      },
    },
  };
  if (!isDeepStrictEqual(workflow, expected))
    errors.push("Deploy pilot requires a protected main dispatch, one tag, serialized OIDC deployment and the fixed digest-checking executor");
}
