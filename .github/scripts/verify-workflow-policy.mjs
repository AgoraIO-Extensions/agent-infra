import { isDeepStrictEqual } from "node:util";
import { readFileSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import YAML from "yaml";
import { receiverEnvironment, receiverWorkflow, validReceiverWorkflow } from "./ack-4438-receiver-policy.mjs";
import { directoryTlsWorkflow, validateDirectoryTlsWorkflow } from "./ack-directory-tls-policy.mjs";
import { pilotWorkflow, validatePilotWorkflow } from "./pilot-deploy-policy.mjs";
import { agentVolumeWorkflow, validateAgentVolumeWorkflow } from "./agent-volume-maintenance-policy.mjs";

import { mirrorMinutes, previewPrepareMinutes } from "../../deploy/release/image-mirror-budgets.ts";

import { assemblyEnvironment, assemblyWorkflow, validAssemblyWorkflow } from "./ack-publication-assembly-policy.mjs";

const PR_AGENT_RUN_NAME = `\${{
  github.event_name == 'workflow_dispatch' && 'PR-Agent Review | Verify isolated containers' ||
  github.event_name == 'issue_comment' &&
  format('PR #{0} | pr-agent-review | created | comment:{1}', github.event.issue.number, github.event.comment.id) ||
  format('PR #{0} | pr-agent-review | {1} | head:{2}', github.event.pull_request.number, github.event.action, github.event.pull_request.head.sha)
}}`;
const REQUIRED_WORKFLOWS = ["acceptance-expiry.yml", "ack-image-cache.yml", assemblyWorkflow, "auto-merge.yml", "check-mirror-sources.yml", "ci-runner-image.yml", "ci-runner.yml", "ci-waiver.yml", "ci.yml", "connection-github-e2e.yml", "daily-gate.yml", pilotWorkflow, "deploy-preview.yml", "deploy-production.yml", "maintain-ack-4405.yml", agentVolumeWorkflow, "mirror-images.yml", "pr-agent-review.yml", "pr-gate-refresh.yml", "pr-gates.yml", "prepare-preview-images.yml", "preview-writer.yml", "production-ops.yml", "publish-images.yml", "publish-signed-own-entry.yml", "qualify-runtime-file-bridge.yml", "release-admission.yml", directoryTlsWorkflow, receiverWorkflow, "secret-scan.yml"];

// Label events must never start a CI run: a newer run without the required CI
// check hides the passing one and leaves the PR BLOCKED (#3935). ci:skip
// changes rerun the head's latest CI run through ci-waiver.yml instead. Body
// edits rerun only PR Gate through pr-gate-refresh.yml, and no CI job depends
// on Draft state, so neither event restarts the whole validation (#4934).
const CI_PULL_REQUEST_TYPES = ["opened", "synchronize", "reopened"];
const CI_NOT_WAIVED = "needs.ci-exemption.result != 'success' || needs.ci-exemption.outputs.skip != 'true'";
const CI_JOB_CONDITIONS = {
  "ci-exemption": undefined,
  "pr-gate": "${{ always() && github.event_name == 'pull_request' && github.base_ref == 'main' }}",
  "secret-scan": "github.event_name == 'push' || github.base_ref == 'main'",
  "changes": "${{ always() && !cancelled() }}",
  "prepare-web-browser": "${{ !cancelled() && needs.ci-exemption.result == 'success' && needs.ci-exemption.outputs.skip != 'true' && needs.changes.result == 'success' && needs.changes.outputs.source == 'true' && needs.changes.outputs.web == 'true' && needs.ci-exemption.outputs.linux == 'ack-eci' }}",
  "web-tests": "${{ !cancelled() && needs.ci-exemption.result == 'success' && needs.ci-exemption.outputs.skip != 'true' && needs.changes.result == 'success' && needs.changes.outputs.source == 'true' && needs.changes.outputs.web == 'true' && (needs.ci-exemption.outputs.linux != 'ack-eci' || needs.prepare-web-browser.result == 'success') }}",
  "backend-tests": "${{ !cancelled() && needs.ci-exemption.result == 'success' && needs.ci-exemption.outputs.skip != 'true' && needs.changes.result == 'success' && needs.changes.outputs.source == 'true' }}",
  "backend-package-tests": "${{ !cancelled() && needs.ci-exemption.result == 'success' && needs.ci-exemption.outputs.skip != 'true' && needs.changes.result == 'success' && needs.changes.outputs.source == 'true' }}",
  "backend-contracts-tests": "${{ !cancelled() && needs.ci-exemption.result == 'success' && needs.ci-exemption.outputs.skip != 'true' && needs.changes.result == 'success' && needs.changes.outputs.source == 'true' }}",
  "repository-meta": `\${{ always() && !cancelled() && (${CI_NOT_WAIVED}) && needs.changes.outputs.source == 'true' }}`,
  "ci_heavy": `\${{ always() && !cancelled() && (${CI_NOT_WAIVED}) }}`,
  "workload-kind": `\${{ !cancelled() && (${CI_NOT_WAIVED}) && (needs.changes.result != 'success' || github.event_name == 'push' || needs.changes.outputs.workload == 'true') }}`,
};

const FULL_SHA_ACTION = /^[^@]+@[0-9a-f]{40}$/;

const RUNNER_IMAGE = "ghcr.io/agoraio-extensions/agent-infra/ci-runner";
const DEPLOY_RUNNER_DOCKERFILE = new URL("../../deploy/deploy-runner/Dockerfile", import.meta.url);
const DEPLOY_TOOL_INSTALLER = new URL("../../deploy/ack/install-deploy-tools.sh", import.meta.url);
const MIRROR_TOOL_INSTALLER = new URL("./install-mirror-tools.sh", import.meta.url);
const DEPLOY_TOOL_ARCHIVES = [
  ["gh_sha", "https://github.com/cli/cli/releases/download/v2.103.3/gh_2.103.3_linux_amd64.tar.gz", "gh.tgz"],
  ["helm_diff_sha", "https://github.com/databus23/helm-diff/releases/download/v3.15.15/helm-diff-linux-amd64.tgz", "helm-diff.tgz"],
];
const MIRROR_TOOL_ARCHIVES = [
  ["crane_sha", "https://github.com/google/go-containerregistry/releases/download/v0.22.1/go-containerregistry_Linux_x86_64.tar.gz", "mirror-crane.tgz"],
  ["gh_sha", "https://github.com/cli/cli/releases/download/v2.105.0/gh_2.105.0_linux_amd64.tar.gz", "mirror-gh.tgz"],
];
const RUNNER_IMAGE_PATHS = ["deploy/ci-runner/**", "deploy/deploy-runner/**", ".github/workflows/ci-runner-image.yml"];
const RUNNER_IMAGE_STEPS = [
  {
    name: "Checkout repository",
    uses: "actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1",
    with: {"persist-credentials": false},
  },
  {
    name: "Log in to GHCR",
    env: {GITHUB_TOKEN: "${{ github.token }}"},
    run: 'echo "$GITHUB_TOKEN" | docker login ghcr.io --username "$GITHUB_ACTOR" --password-stdin',
  },
  {
    name: "Build and push the image",
    env: {IMAGE: RUNNER_IMAGE},
    run: [
      'set -euo pipefail',
      'docker buildx build --platform linux/amd64 --provenance=false --push \\',
      '  --label "org.opencontainers.image.revision=$GITHUB_SHA" \\',
      '  --metadata-file "$RUNNER_TEMP/metadata.json" \\',
      '  --tag "$IMAGE:$GITHUB_SHA" deploy/ci-runner',
      'digest=$(jq -er \'."containerimage.digest"\' "$RUNNER_TEMP/metadata.json")',
      '[[ "$digest" =~ ^sha256:[0-9a-f]{64}$ ]]',
      'node_version=$(docker run --rm --entrypoint bash "$IMAGE@$digest" -c \'"$RUNNER_TOOL_CACHE"/node/*/x64/bin/node --version\')',
      'echo "Published \\`$IMAGE@$digest\\` (Node.js $node_version in the tool cache)." >> "$GITHUB_STEP_SUMMARY"',
      '',
    ].join("\n"),
  },
  {
    name: "Test and publish the deployment runner image",
    env: {IMAGE: RUNNER_IMAGE},
    run: [
      'set -euo pipefail',
      'tag="deploy-$GITHUB_SHA"',
      'image="$IMAGE:$tag"',
      'docker buildx build --platform linux/amd64 --provenance=false --load \\',
      '  --label "org.opencontainers.image.revision=$GITHUB_SHA" \\',
      '  --tag "$image" deploy/deploy-runner',
      'docker run --rm --platform linux/amd64 --network none --entrypoint bash -i "$image" -es \\',
      '  < deploy/deploy-runner/check-archive.sh',
      'docker push "$image" | tee "$RUNNER_TEMP/deploy-runner-push.log"',
      'digest=$(awk -v tag="$tag:" \'$1 == tag && $2 == "digest:" {print $3}\' "$RUNNER_TEMP/deploy-runner-push.log")',
      '[[ "$digest" =~ ^sha256:[0-9a-f]{64}$ ]]',
      'printf "Published deployment runner \\`%s@%s\\` (tag \\`%s\\`).\\n" "$IMAGE" "$digest" "$tag" >> "$GITHUB_STEP_SUMMARY"',
      '',
    ].join("\n"),
  },
];

function validateDeployRunnerArchive(errors, workflows, dockerfile, installer, mirrorInstaller) {
  const cache = "/opt/runner-action-archives";
  const repository = `${cache}/actions_upload-artifact`;
  const toolCache = "/opt/deploy-tool-archives";
  const instructions = dockerfile.replaceAll(/\\\r?\n[ \t]*/gu, " ").split(/\r?\n/u)
    .map((line) => line.trim().replaceAll(/[ \t]+/gu, " "))
    .filter((line) => line && (!line.startsWith("#") || /^#\s*[\w-]+\s*=/u.test(line)));
  const add = instructions[4];
  const source = add?.match(/^ADD --checksum=sha256:[0-9a-f]{64} --chown=0:0 --chmod=0444 https:\/\/codeload\.github\.com\/actions\/upload-artifact\/tar\.gz\/([0-9a-f]{40}) (\S+)$/u);
  const archiveInstructions = (archives, install) => archives.map(([pin, url, name]) => {
    const digest = install.match(new RegExp(`^${pin}=([0-9a-f]{64})$`, "mu"))?.[1];
    return digest && `ADD --checksum=sha256:${digest} --chown=0:0 --chmod=0444 ${url} ${toolCache}/${name}`;
  });
  if (!source || source[2] !== `${repository}/${source[1]}.tar.gz` ||
      !isDeepStrictEqual(instructions, [
        "FROM ghcr.io/actions/actions-runner:2.338.2@sha256:4037925f16bd0626196684aff1853dabd242675c82efe08f0a2d376694738d19",
        `ENV ACTIONS_RUNNER_ACTION_ARCHIVE_CACHE=${cache}`,
        "USER root",
        `RUN install -d -o root -g root -m 0555 ${cache} ${repository} ${toolCache}`,
        add,
        ...archiveInstructions(DEPLOY_TOOL_ARCHIVES, installer),
        ...archiveInstructions(MIRROR_TOOL_ARCHIVES, mirrorInstaller),
        "USER runner",
      ])) {
    errors.push("Deploy runner image must add only the official checksum-pinned action and tool archives in their root-owned read-only caches");
    return;
  }
  for (const [workflow, job] of [["deploy-production.yml", "plan"], ["deploy-production.yml", "apply"], ["mirror-images.yml", "mirror"]]) {
    const uploads = (workflows[workflow]?.jobs?.[job]?.steps ?? [])
      .filter((step) => step.uses?.startsWith("actions/upload-artifact@"));
    if (!uploads.length || uploads.some((step) => step.uses !== `actions/upload-artifact@${source[1]}`)) {
      errors.push(`Deploy runner archive pin must match ${workflow}/${job} upload-artifact`);
    }
  }
}

const PR_AGENT_ACTION =
  "docker://pragent/pr-agent@sha256:31b9aac6ab067bada9a0c1b001d30ebc500ea4487e00a93c18c59b9ef5fa66db";

const PR_AGENT_SECRETS = [
  "PR_AGENT_API_KEY",
  "PR_AGENT_API_BASE",
  "PR_AGENT_MODEL",
];

const PR_AGENT_GROUP = "agent-infra-pr-review";
const PR_AGENT_RUNNER = { group: PR_AGENT_GROUP };
const PR_AGENT_CONTAINER = { image: PR_AGENT_ACTION.slice("docker://".length) };
const PR_AGENT_TRUSTED_REF = [
  "github.event.sender.type == 'User'",
  "github.ref_protected == true",
  "github.ref == 'refs/heads/main'",
  "github.workflow_ref == 'AgoraIO-Extensions/agent-infra/.github/workflows/pr-agent-review.yml@refs/heads/main'",
];
const PR_AGENT_ISOLATED_ROUTE = [
  "vars.PR_AGENT_ISOLATED_RUNNER == '1'",
  ...PR_AGENT_TRUSTED_REF,
  "(github.event_name != 'pull_request_target' || github.event.pull_request.base.ref == 'main')",
];
const PR_AGENT_REVIEW_EVENT = `github.event.sender.type != 'Bot' &&
((github.event_name == 'pull_request_target' &&
  github.event.pull_request.draft == false &&
  github.event.pull_request.state == 'open' &&
  github.event.pull_request.head.repo.full_name == github.repository) ||
 (github.event_name == 'issue_comment' &&
  github.event.issue.pull_request &&
  github.event.issue.state == 'open' &&
  contains(fromJSON('["OWNER", "MEMBER", "COLLABORATOR"]'), github.event.comment.author_association) &&
  (github.event.comment.body == '/review' || github.event.comment.body == '/improve')))`;
const PR_AGENT_REVIEW_PERMISSIONS = { contents: "read", issues: "write", "pull-requests": "write" };
const PR_AGENT_REVIEW_ENV = {
  GITHUB_TOKEN: "${{ github.token }}",
  OPENAI_KEY: "${{ secrets.PR_AGENT_API_KEY }}",
  OPENAI__API_BASE: "${{ secrets.PR_AGENT_API_BASE }}",
  CONFIG__MODEL: "${{ secrets.PR_AGENT_MODEL }}",
  CONFIG__NO_TEMPERATURE_MODELS: "${{ format('[{0}]', toJSON(secrets.PR_AGENT_MODEL)) }}",
  CONFIG__FALLBACK_MODELS: "[]",
  CONFIG__AI_TIMEOUT: "${{ vars.PR_AGENT_AI_TIMEOUT_SECONDS || '120' }}",
  CONFIG__CUSTOM_MODEL_MAX_TOKENS: "${{ vars.PR_AGENT_MODEL_MAX_TOKENS || '128000' }}",
  CONFIG__MAX_MODEL_TOKENS: "${{ vars.PR_AGENT_MODEL_MAX_TOKENS || '128000' }}",
  CONFIG__RESTRICTED_MODE: "true",
  CONFIG__USE_REPO_SETTINGS_FILE: "false",
  CONFIG__USE_WIKI_SETTINGS_FILE: "false",
  PR_REVIEWER__ENABLE_REVIEW_LABELS_EFFORT: "false",
  PR_REVIEWER__ENABLE_REVIEW_LABELS_SECURITY: "false",
  PR_CODE_SUGGESTIONS__COMMITABLE_CODE_SUGGESTIONS: "true",
  LITELLM_ROUTE_ALL_CHAT_OPENAI_TO_RESPONSES: "true",
  LITELLM__CUSTOM_LLM_PROVIDER: "openai",
  LITELLM__FORCE_STREAMING_CUSTOM_LLM_PROVIDER: "openai",
  LITELLM__FORCE_STREAMING_API_BASE_SUBSTRINGS: "[\"https://\"]",
  GITHUB_ACTION_CONFIG__AUTO_REVIEW: "true",
  GITHUB_ACTION_CONFIG__AUTO_DESCRIBE: "false",
  GITHUB_ACTION_CONFIG__AUTO_IMPROVE: "true",
  GITHUB_ACTION_CONFIG__FAIL_ON_TOOL_ERRORS: "false",
  GITHUB_ACTION_CONFIG__PR_ACTIONS: "[\"opened\", \"reopened\", \"ready_for_review\"]",
};
const PR_AGENT_REVIEW_STEP = {
  name: "Review and suggest with PR-Agent",
  uses: PR_AGENT_ACTION,
  env: PR_AGENT_REVIEW_ENV,
};
const PR_AGENT_HOSTED_REVIEW_JOB = {
  if: `${PR_AGENT_REVIEW_EVENT} && !( ${PR_AGENT_ISOLATED_ROUTE.join(" && ")} )`,
  "runs-on": "ubuntu-24.04",
  "timeout-minutes": 15,
  permissions: PR_AGENT_REVIEW_PERMISSIONS,
  steps: [PR_AGENT_REVIEW_STEP],
};
const PR_AGENT_JOB_EVENT_STEP = {
  name: "Verify GitHub event in job container",
  run: 'test -x /entrypoint.sh && test -s "$RUNNER_TEMP/_github_workflow/event.json"',
};
const PR_AGENT_ISOLATED_REVIEW_JOB = {
  if: [PR_AGENT_REVIEW_EVENT, ...PR_AGENT_ISOLATED_ROUTE].join(" && "),
  "runs-on": PR_AGENT_RUNNER,
  container: PR_AGENT_CONTAINER,
  "timeout-minutes": 15,
  permissions: PR_AGENT_REVIEW_PERMISSIONS,
  env: {
    TIKTOKEN_CACHE_DIR: "/app/.venv/lib/python3.14/site-packages/litellm/litellm_core_utils/tokenizers",
  },
  steps: [
    PR_AGENT_JOB_EVENT_STEP,
    { ...PR_AGENT_REVIEW_STEP, with: { entrypoint: "/entrypoint.sh" } },
  ],
};
const PR_AGENT_VERIFICATION_JOB = {
  if: [
    "github.event_name == 'workflow_dispatch'",
    "vars.PR_AGENT_ISOLATED_RUNNER == '2'",
    ...PR_AGENT_TRUSTED_REF,
  ].join(" && "),
  "runs-on": PR_AGENT_RUNNER,
  container: PR_AGENT_CONTAINER,
  "timeout-minutes": 5,
  permissions: {},
  steps: [
    PR_AGENT_JOB_EVENT_STEP,
    {
      name: "Verify pinned Docker Action container",
      uses: PR_AGENT_ACTION,
      with: { entrypoint: "/usr/bin/test", args: "-s /github/workflow/event.json" },
    },
  ],
};

const MIRROR_SECRETS = [
  "MIRROR_REPOSITORY_PREFIX",
  "MIRROR_REGISTRY_USERNAME",
  "MIRROR_REGISTRY_PASSWORD",
  "MIRROR_SOURCE_PREFIXES",
];

// The internal registry push credential is the only production-related Secret on GitHub (workflow Spec §10.4).
const MIRROR_REQUEST_ENV = {
  PUBLISH_RUN_ID: "${{ github.event.workflow_run.id || inputs.publish_run_id }}",
  PUBLISH_ATTEMPT: "${{ github.event.workflow_run.run_attempt || inputs.publish_attempt }}",
  MIRROR_REFERENCES: "${{ inputs.references }}",
  MIRROR_SOURCE_MODE: "${{ github.event_name == 'workflow_run' && 'configured' || inputs.source_mode }}",
  MIRROR_REUSE_FROM: "${{ github.event_name == 'workflow_dispatch' && inputs.reuse_from || '' }}",
  MIRROR_REUSE_LAYER: "${{ github.event_name == 'workflow_dispatch' && inputs.reuse_layer || '' }}",
};
const MIRROR_PLAN_STEP = {
  name: "Plan manifests from the exact publication", "timeout-minutes": mirrorMinutes.plan,
  env: { GH_TOKEN: "${{ github.token }}", ...MIRROR_REQUEST_ENV },
  run: 'node deploy/release/image-mirror.ts plan "$RUNNER_TEMP/mirror-plan.json"',
};
const MIRROR_CREDENTIAL_ENV = {
  GHCR_TOKEN: "${{ github.token }}",
  MIRROR_REPOSITORY_PREFIX: "${{ secrets.MIRROR_REPOSITORY_PREFIX }}",
  MIRROR_REGISTRY_USERNAME: "${{ secrets.MIRROR_REGISTRY_USERNAME }}",
  MIRROR_REGISTRY_PASSWORD: "${{ secrets.MIRROR_REGISTRY_PASSWORD }}",
  MIRROR_SOURCE_PREFIXES: "${{ secrets.MIRROR_SOURCE_PREFIXES }}",
};

function validOptionalMirrorString(input) {
  return sameObjectKeys(input, ["description", "type", "required"]) &&
    typeof input.description === "string" && input.type === "string" && input.required === false;
}

const MIRROR_COPY_STEP = {
  name: "Copy manifests to the internal registry", "timeout-minutes": mirrorMinutes.copyStep,
  run: 'node deploy/release/image-mirror.ts copy "$RUNNER_TEMP/mirror-plan.json" "$RUNNER_TEMP/mirror-receipt.json"',
  env: { ...MIRROR_CREDENTIAL_ENV, ...MIRROR_REQUEST_ENV },
};

const MIRROR_SOURCE_CHECK_STEP = {
  name: "Check source responses", id: "source_check", "timeout-minutes": 6,
  run: 'exec node deploy/release/image-mirror-source-check.ts read "$RUNNER_TEMP/mirror-source-selection.json" "$RUNNER_TEMP/mirror-source-check.json"',
  env: {
    GHCR_TOKEN: "${{ github.token }}",
    MIRROR_SOURCE_PREFIXES: "${{ secrets.MIRROR_SOURCE_PREFIXES }}",
  },
};

const PREVIEW_ENSURE_STEP = {
  name: "Ensure admitted preview images", id: "ensure", "timeout-minutes": mirrorMinutes.copyStep,
  env: {...MIRROR_CREDENTIAL_ENV, PREVIEW_RELEASE: "${{ inputs.release }}", PREVIEW_REGISTRY_BINDING: "${{ needs.publish_inputs.outputs.registry_binding }}", PREVIEW_SHA: "${{ github.event.inputs.source_sha }}", PREVIEW_SLOT: "${{ github.event.inputs.slot || 'p1' }}"},
  run: 'set -euo pipefail\nnode deploy/release/image-mirror.ts ensure-preview "$RUNNER_TEMP/mirror-receipt.json"\necho "attempt=$GITHUB_RUN_ATTEMPT" >> "$GITHUB_OUTPUT"\n',
};
const PREVIEW_CLEANUP_STEP = {
  name: "Clean destroyed preview image repositories",
  env: {
    DESTROY_ATTEMPT: "${{ needs.apply.outputs.attempt }}", MIRROR_REPOSITORY_PREFIX: MIRROR_COPY_STEP.env.MIRROR_REPOSITORY_PREFIX,
    PREVIEW_CLEANUP_IMAGES: "${{ needs.apply.outputs.cleanup_images }}", PREVIEW_SLOT: "${{ github.event.inputs.slot || 'p1' }}",
    MIRROR_REGISTRY_USERNAME: MIRROR_COPY_STEP.env.MIRROR_REGISTRY_USERNAME, MIRROR_REGISTRY_PASSWORD: MIRROR_COPY_STEP.env.MIRROR_REGISTRY_PASSWORD,
  },
  run: 'set -euo pipefail\nif [[ "$DESTROY_ATTEMPT" != "$GITHUB_RUN_ATTEMPT" ]]; then\n  echo "The destroy target must be rechecked in this writer attempt." >&2\n  exit 1\nfi\nexec node deploy/release/preview-registry-cleanup.ts\n',
};

function sameObject(actual, expected) {
  return JSON.stringify(Object.entries(actual ?? {}).sort()) ===
    JSON.stringify(Object.entries(expected).sort());
}

function validMirrorSourceModeInput(value) {
  const { description, ...input } = value ?? {};
  return typeof description === "string" &&
    sameObject(input, {type: "choice", required: false, default: "configured", options: ["configured", "ghcr", "configured-1", "configured-2", "configured-3", "configured-4"]});
}

function sameObjectKeys(value, keys) {
  return isDeepStrictEqual(Object.keys(value ?? {}).sort(), [...keys].sort());
}

function referencedSecrets(value) {
  return [...JSON.stringify(value ?? {}).matchAll(/secrets\.([A-Z0-9_]+)/gi)].map(
    (match) => match[1],
  );
}

function prAgentSecretKeys(value, condition = false) {
  if (value && typeof value === "object") {
    return Object.entries(value).flatMap(([key, entry]) => [
      ...prAgentSecretKeys(key),
      ...prAgentSecretKeys(entry, key === "if"),
    ]);
  }
  if (typeof value !== "string") return [];

  const expressions = [...value.matchAll(/\$\{\{((?:'[^']*'|[^'])*?)\}\}/g)]
    .map(([, expression]) => expression);
  if (condition && expressions.length === 0) expressions.push(value);

  return expressions.flatMap((expression) => {
    // Skip string literals and properties of other contexts. Only plain keys prove a specific Secret is read.
    const accesses = expression.replace(/\u0085/g, " ").matchAll(
      /'[^']*'|\.\s*secrets(?![\w-])|(?<![\w-])(secrets)(?![\w-])\s*(?:\.\s*([a-z_]\w*)(?![\w-])|\[\s*'([a-z_]\w*)'\s*\])?/gi,
    );
    return [...accesses].filter(([, context]) => context)
      .map(([, , property, index]) => property ?? index);
  });
}

function matchesPrAgentJob(actual, expected) {
  return isDeepStrictEqual(
    { ...actual, if: typeof actual?.if === "string" ? actual.if.replaceAll(/\s+/g, " ") : actual?.if },
    { ...expected, if: expected.if.replaceAll(/\s+/g, " ") },
  );
}

function validatePrAgentWorkflow(errors, workflows) {
  const review = workflows["pr-agent-review.yml"];
  const { jobs, ...workflow } = review ?? {};
  if (!isDeepStrictEqual(workflow, {
    name: "PR-Agent Review",
    "run-name": PR_AGENT_RUN_NAME,
    on: {
      pull_request_target: { types: ["opened", "reopened", "ready_for_review"] },
      issue_comment: { types: ["created"] },
      workflow_dispatch: null,
    },
    permissions: {},
  }) || !sameObjectKeys(jobs, ["review", "review-isolated", "verify-isolated"])) {
    errors.push("PR-Agent workflow must keep the fixed review triggers and protected container verification entry");
  }

  const authorizedGroupJobs = new Set();
  for (const [name, contract] of [
    ["review", PR_AGENT_HOSTED_REVIEW_JOB],
    ["review-isolated", PR_AGENT_ISOLATED_REVIEW_JOB],
    ["verify-isolated", PR_AGENT_VERIFICATION_JOB],
  ]) {
    if (!matchesPrAgentJob(jobs?.[name], contract)) {
      errors.push(`PR-Agent workflow/${name}: expected the fixed runner, event guard, permissions, environment and container steps`);
    } else if (contract["runs-on"] === PR_AGENT_RUNNER) {
      authorizedGroupJobs.add(name);
    }
  }

  const keys = prAgentSecretKeys(workflows);
  if (keys.includes(undefined)) {
    errors.push("Secret access must use a static key to verify PR-Agent Secret bindings");
  }
  for (const [key, count] of [["PR_AGENT_API_KEY", 2], ["PR_AGENT_API_BASE", 2], ["PR_AGENT_MODEL", 4]]) {
    if (keys.filter((reference) => reference?.toUpperCase() === key).length !== count) {
      errors.push(`${key} must have exactly ${count} references across workflows`);
    }
  }
  return authorizedGroupJobs;
}

function validateStepSecrets(errors, workflowName, jobName, step) {
  const secrets = referencedSecrets(step);
  const isPrAgentReviewStep =
    workflowName === "pr-agent-review.yml" &&
    ["review", "review-isolated"].includes(jobName) &&
    step.uses === PR_AGENT_ACTION;
  for (const secret of secrets) {
    const occurrences = secrets.filter(
      (reference) => reference === secret,
    ).length;
    if (secret === "CONNECTION_E2E_TOKEN") {
      if (
        workflowName !== "connection-github-e2e.yml" ||
        jobName !== "conformance" ||
        step.name !== "Run deterministic Connection GitHub conformance" ||
        step.run !==
          'set -o pipefail\nnode tests/github-connection-e2e.mjs \\\n  "$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT" 2>&1 | tee connection-github-e2e-result.json\n' ||
        step.env?.CONNECTION_E2E_TOKEN !==
          "${{ secrets.CONNECTION_E2E_TOKEN }}" ||
        occurrences !== 1
      ) {
        errors.push(
          `${workflowName}/${jobName}: CONNECTION_E2E_TOKEN is allowed only in the fixed GitHub conformance step`,
        );
      }
      continue;
    }
    if (secret === "GH_TOKEN") {
      if (
        workflowName !== "auto-merge.yml" ||
        jobName !== "cancel" ||
        step.name !== "Cancel native auto-merge" ||
        step.run !== "node .github/scripts/auto-merge.mjs" ||
        step.env?.GITHUB_TOKEN !== "${{ secrets.GH_TOKEN }}" ||
        occurrences !== 1
      ) {
        errors.push(
          `${workflowName}/${jobName}: GH_TOKEN is allowed only in the fixed Auto-merge Protection step`,
        );
      }
      continue;
    }
    if (PR_AGENT_SECRETS.includes(secret)) {
      const reference = `\${{ secrets.${secret} }}`;
      const envName = {
        PR_AGENT_API_KEY: "OPENAI_KEY",
        PR_AGENT_API_BASE: "OPENAI__API_BASE",
        PR_AGENT_MODEL: "CONFIG__MODEL",
      }[secret];
      if (
        !isPrAgentReviewStep ||
        step.env?.[envName] !== reference ||
        (secret !== "PR_AGENT_MODEL" && occurrences !== 1)
      ) {
        errors.push(
          `${workflowName}/${jobName}: ${secret} is allowed only in the pinned PR-Agent Action`,
        );
      }
      continue;
    }
    if (secret === "ACK_4438_RUNTIME_PREFIX") {
      if (workflowName !== receiverWorkflow || jobName !== "receiver" ||
          step.name !== "Apply fixed receiver operation" ||
          step.env?.ACK_4438_RUNTIME_PREFIX !== "${{ secrets.ACK_4438_RUNTIME_PREFIX }}" || occurrences !== 1) {
        errors.push(`${workflowName}/${jobName}: ACK_4438_RUNTIME_PREFIX is allowed only in the fixed receiver executor`);
      }
      continue;
    }
    if (MIRROR_SECRETS.includes(secret)) {
      const fixedStep = workflowName === "mirror-images.yml" && jobName === "mirror" ? MIRROR_COPY_STEP
        : workflowName === "preview-writer.yml" && jobName === "ensure_images" ? PREVIEW_ENSURE_STEP
        : workflowName === "preview-writer.yml" && jobName === "cleanup_images" ? PREVIEW_CLEANUP_STEP
        : workflowName === "check-mirror-sources.yml" && jobName === "check" && secret === "MIRROR_SOURCE_PREFIXES" ? MIRROR_SOURCE_CHECK_STEP : undefined;
      if (!fixedStep || !isDeepStrictEqual(step, fixedStep) || occurrences !== 1) {
        errors.push(
          `${workflowName}/${jobName}: ${secret} is allowed only in fixed registry steps`,
        );
      }
      continue;
    }
    errors.push(`${workflowName}/${jobName}: Secret ${secret} is not allowlisted`);
  }
}

// The production deploy executor (workflow Spec §10.3): only main, credential-free in-cluster
// runners, GitHub OIDC as the only cluster identity, and a separate approval Environment.
const DEPLOY_RUNNER = "agent-infra-deploy";
const DEPLOY_JOB_PERMISSIONS = {contents: "read", actions: "read", "id-token": "write"};
const DEPLOY_ADMISSION = "github.repository == 'AgoraIO-Extensions/agent-infra' && github.ref == 'refs/heads/main'";
const DEPLOY_CANDIDATE_ADMISSION = "inputs.command == 'deploy' && inputs.resume == ''";
const DEPLOY_PLAN_HANDOFF = `((${DEPLOY_CANDIDATE_ADMISSION} && needs.candidate.result == 'success') || ((inputs.command == 'rollback' || (inputs.command == 'deploy' && inputs.resume != '' && needs.plan.outputs.publication_resume != '')) && needs.candidate.result == 'skipped'))`;
const DEPLOY_APPLY_ADMISSION = `!cancelled() && needs.plan.result == 'success' && needs.plan.outputs.apply == 'true' && ${DEPLOY_PLAN_HANDOFF} && (needs.approve.result == 'success' || (needs.approve.result == 'skipped' && needs.plan.outputs.approval_required == 'false'))`;
const DEPLOY_INPUT_ENV = {
  GH_TOKEN: "${{ github.token }}",
  DEPLOY_VERSION: "${{ inputs.version }}",
  DEPLOY_SDK_SESSION_WRITE_PHASE: "${{ inputs.sdk_session_write_phase }}",
  DEPLOY_COMMAND: "${{ inputs.command }}",
  DEPLOY_HELM_COMMIT: "${{ inputs.helm_commit }}",
  DEPLOY_REVISION: "${{ inputs.revision }}",
  DEPLOY_RESUME: "${{ inputs.resume }}",
  DEPLOY_BASELINE_CONFIRMATION: "${{ inputs.baseline_confirmation }}",
  KUBERNETES_OIDC_AUDIENCE: "${{ vars.KUBERNETES_OIDC_AUDIENCE }}",
  PRODUCTION_DEPLOY_IDENTITY: "${{ vars.PRODUCTION_DEPLOY_IDENTITY }}",
};
const TRUSTED_EXECUTOR_BOOTSTRAP = {name: "Download trusted executor code", env: {EXECUTOR_SOURCE_SHA: "${{ github.sha }}"}, run: "set -euo pipefail\n[[ \"$EXECUTOR_SOURCE_SHA\" =~ ^[a-f0-9]{40}$ ]]\narchive=\"$RUNNER_TEMP/executor.tar.gz\"\ncurl --fail --location --proto '=https' --tlsv1.2 --silent --show-error \\\n  --connect-timeout 10 --max-time 60 --retry 3 --retry-all-errors \\\n  \"https://codeload.github.com/AgoraIO-Extensions/agent-infra/tar.gz/$EXECUTOR_SOURCE_SHA\" --output \"$archive\"\nmetadata=\"$RUNNER_TEMP/executor-commit.json\"\ncurl --fail --location --proto '=https' --tlsv1.2 --silent --show-error \\\n  --connect-timeout 10 --max-time 20 --retry 3 --retry-all-errors \\\n  \"https://api.github.com/repos/AgoraIO-Extensions/agent-infra/git/commits/$EXECUTOR_SOURCE_SHA\" --output \"$metadata\"\nexpected_tree=$(/home/runner/externals/node24/bin/node -e '\n  const m=JSON.parse(require(\"node:fs\").readFileSync(process.argv[1],\"utf8\"));\n  if(m.sha!==process.env.EXECUTOR_SOURCE_SHA||!/^[a-f0-9]{40}$/.test(m.tree?.sha??\"\"))throw new Error(\"EXECUTOR_SOURCE_COMMIT_MISMATCH\");\n  process.stdout.write(m.tree.sha);' \"$metadata\")\ntar -xzf \"$archive\" --strip-components=1 -C \"$GITHUB_WORKSPACE\"\ngit -C \"$GITHUB_WORKSPACE\" init --quiet\ngit -C \"$GITHUB_WORKSPACE\" -c core.autocrlf=false -c core.filemode=true add --force --all\nif [[ \"$(git -C \"$GITHUB_WORKSPACE\" write-tree)\" != \"$expected_tree\" ]]; then\n  echo \"EXECUTOR_SOURCE_TREE_MISMATCH\" >&2\n  exit 1\nfi\nrunner_node=/home/runner/externals/node24/bin\n\"$runner_node/node\" -e 'if(process.versions.node.split(\".\")[0]!==\"24\")process.exit(1)'\necho \"$runner_node\" >> \"$GITHUB_PATH\"\n"};
const deploySetupSteps = [
  TRUSTED_EXECUTOR_BOOTSTRAP,
  {name: "Install deploy tools", run: "bash deploy/ack/install-deploy-tools.sh"},
];
// Use the same sustained low-speed detection as production (#5590).
const SLOW_EXECUTOR_ARCHIVE_OPTIONS = "--connect-timeout 10 --speed-limit 4096 --speed-time 60";
// The shortest shared preview bootstrap has seven minutes, including the
// independent metadata fetch, unpacking and verification of the whole tree.
const p3Release = "github.event.inputs.slot == 'p3' && github.event.inputs.branch == 'main' && github.event.inputs.source_sha == '510c6e9f731700ef4689ea7ead376f42ce6974b6' && github.run_attempt == 1";
function previewBootstrap(condition) {
  return {
    ...TRUSTED_EXECUTOR_BOOTSTRAP,
    env: {...TRUSTED_EXECUTOR_BOOTSTRAP.env, P3_ARCHIVE_BUDGET: "${{ " + p3Release + " && " + condition + " }}"},
    run: TRUSTED_EXECUTOR_BOOTSTRAP.run
      .replace('archive="$RUNNER_TEMP/executor.tar.gz"', [
        "archive_options=(--max-time 60)",
        "metadata_options=(--max-time 20)",
        'if [[ "$P3_ARCHIVE_BUDGET" == true ]]; then',
        "  archive_options=(--speed-limit 4096 --speed-time 60 --max-time 180 --retry-max-time 120)",
        "  metadata_options+=(--retry-max-time 65)",
        "fi",
        'archive="$RUNNER_TEMP/executor.tar.gz"',
      ].join("\n"))
      .replace("--max-time 60 --retry", '"${archive_options[@]}" --retry')
      .replace("--max-time 20 --retry", '"${metadata_options[@]}" --retry'),
  };
}
const previewExecutor = previewBootstrap("(github.event.inputs.command == 'check-input-source' || github.event.inputs.command == 'prepare-namespace' || github.event.inputs.command == 'deploy')");
const previewRegistryExecutor = previewBootstrap("github.event.inputs.parent_run_id != '' && github.event.inputs.parent_attempt == '1'");
const DEPLOY_EXECUTOR_BOOTSTRAP = {...TRUSTED_EXECUTOR_BOOTSTRAP, run: TRUSTED_EXECUTOR_BOOTSTRAP.run.replace(
  "--connect-timeout 10 --max-time 60 --retry 3", `${SLOW_EXECUTOR_ARCHIVE_OPTIONS} --max-time 1800 --retry 3`)};
const MAINTENANCE_EXECUTOR_BOOTSTRAP = {
  ...TRUSTED_EXECUTOR_BOOTSTRAP,
  "timeout-minutes": 15,
  run: TRUSTED_EXECUTOR_BOOTSTRAP.run.replace(
    "--connect-timeout 10 --max-time 60 --retry 3",
    `${SLOW_EXECUTOR_ARCHIVE_OPTIONS} \\\n  --max-time 480 --retry 3 --retry-max-time 300`,
  ),
};
const RECEIVER_EXECUTOR_BOOTSTRAP = {
  ...TRUSTED_EXECUTOR_BOOTSTRAP,
  "timeout-minutes": 8,
  run: TRUSTED_EXECUTOR_BOOTSTRAP.run
    .replace("^[a-f0-9]{40}$ ]]", "^[a-f0-9]{40}$ ]] || { echo EXECUTOR_SOURCE_SHA_INVALID >&2; exit 1; }")
    .replaceAll("curl --fail", "curl --disable --fail")
    .replace(
      "--connect-timeout 10 --max-time 60 --retry 3",
      `${SLOW_EXECUTOR_ARCHIVE_OPTIONS} --max-time 180 --retry 1 --retry-delay 2`,
    )
    .replace("--max-time 20 --retry 3", "--max-time 20 --retry 1 --retry-delay 2"),
};
const deployReceiptStep = (phase) => ({
  name: `Upload ${phase} receipt`,
  ...(phase === "plan" && {id: "plan_receipt"}),
  if: "${{ always() }}",
  uses: "actions/upload-artifact@043fb46d1a93c77aae656e7c1c64a875d1fc6a0a",
  with: {name: `deploy-${phase}-receipt-\${{ github.run_attempt }}`, path: "${{ runner.temp }}/deploy-receipt.json", "if-no-files-found": "ignore"},
});
const DEPLOY_STEPS = {
  plan: [
    DEPLOY_EXECUTOR_BOOTSTRAP,
    {
      name: "Install production status tools", if: "inputs.command == 'status'",
      run: "bash deploy/ack/install-deploy-tools.sh production-status",
    },
    {
      name: "Install production accept tools", if: "inputs.command == 'accept'",
      run: "bash deploy/ack/install-deploy-tools.sh production-accept",
    },
    {
      ...deploySetupSteps[1], id: "install_tools",
      if: "inputs.command != 'receiver-permission-check' && inputs.command != 'status' && inputs.command != 'accept'",
      env: {DEPLOY_TOOL_PUBLISH_ARCHIVES: "${{ inputs.command == 'deploy' && inputs.resume == '' && '1' || '' }}"},
    },
    {
      name: "Upload verified deploy tool archives", id: "tool_archives",
      if: DEPLOY_CANDIDATE_ADMISSION + " && steps.install_tools.outputs.directory != ''",
      "continue-on-error": true, "timeout-minutes": 1,
      uses: "actions/upload-artifact@043fb46d1a93c77aae656e7c1c64a875d1fc6a0a",
      with: {
        name: "deploy-tool-archives-${{ github.run_attempt }}",
        path: "${{ steps.install_tools.outputs.directory }}/gh.tgz\n${{ steps.install_tools.outputs.directory }}/helm-diff.tgz\n",
        "if-no-files-found": "error", "retention-days": 1, "compression-level": 0,
      },
    },
    {name: "Plan", id: "plan", uses: "./deploy/ack/production-action", with: {phase: "plan"}, env: {...DEPLOY_INPUT_ENV, ACK_4438_ISOLATION_CHECKPOINT: "${{ inputs.receiver_isolation_checkpoint }}"}},
    deployReceiptStep("plan"),
  ],
  apply: [DEPLOY_EXECUTOR_BOOTSTRAP, {
    name: "Read verified deploy tool archives", id: "read_tool_archives",
    if: DEPLOY_CANDIDATE_ADMISSION, "continue-on-error": true, "timeout-minutes": 1,
    env: {
      DEPLOY_TOOL_ARTIFACT_ID: "${{ needs.plan.outputs.tool_artifact_id }}",
      DEPLOY_TOOL_ARTIFACT_DIGEST: "${{ needs.plan.outputs.tool_artifact_digest }}",
      DEPLOY_TOOL_ARTIFACT_TOKEN: "${{ github.token }}",
    },
    run: "bash deploy/ack/install-deploy-tools.sh read-plan-archives",
  }, {
    ...deploySetupSteps[1], env: {DEPLOY_TOOL_RESTORE_DIR: "${{ steps.read_tool_archives.outputs.directory }}"},
  }, {
    name: "Apply",
    uses: "./deploy/ack/production-action",
    with: {phase: "apply"},
    env: {
      ...DEPLOY_INPUT_ENV,
      PLANNED_DEPLOY_IDENTITY: "${{ needs.plan.outputs.deploy_identity }}",
      PLANNED_RELEASE: "${{ needs.plan.outputs.release_identity }}",
      PLANNED_SESSION_RECOVERY: "${{ needs.plan.outputs.session_recovery }}",
      PLANNED_PUBLICATION_RESUME: "${{ needs.plan.outputs.publication_resume }}",
      PLANNED_ARTIFACT_ID: "${{ needs.plan.outputs.plan_artifact_id }}",
      PLANNED_ARTIFACT_DIGEST: "${{ needs.plan.outputs.plan_artifact_digest }}",
      PLANNED_HISTORY_RECEIPT: "${{ needs.plan.outputs.history_receipt_plan }}",
      PLANNED_HELM_COMMIT: "${{ needs.plan.outputs.helm_commit }}",
      PLANNED_EXECUTOR_SHA: "${{ needs.plan.outputs.executor_sha }}",
      PLANNED_REASONS: "${{ needs.plan.outputs.approval_reasons }}",
      APPROVAL_RESULT: "${{ needs.approve.result }}",
    },
  }, deployReceiptStep("apply")],
};
const DEPLOY_PLAN_OUTPUTS = Object.fromEntries([
  ...["helm_commit", "deploy_identity", "executor_sha", "release_identity", "session_recovery",
    "history_receipt_plan", "publication_resume", "release", "apply", "approval_required", "approval_reasons"]
    .map(name => [name, "${{ steps.plan.outputs." + name + " }}"]),
  ["plan_artifact_id", "${{ steps.plan_receipt.outputs.artifact-id }}"],
  ["plan_artifact_digest", "${{ steps.plan_receipt.outputs.artifact-digest }}"],
  ["tool_artifact_id", "${{ steps.tool_archives.outputs.artifact-id }}"],
  ["tool_artifact_digest", "${{ steps.tool_archives.outputs.artifact-digest }}"],
]);

function validatePreviewDeployment(errors, preview, writer) {
  const guarded = DEPLOY_ADMISSION + " && github.ref_protected";
  const sourceCheck = "inputs.command == 'check-input-source' && inputs.slot == 'p3'";
  const namespaceSource = "(inputs.command == 'prepare-namespace' || (" + sourceCheck + "))";
  const preparedCommand = "(((inputs.command == 'deploy' || inputs.command == 'sample-browser-source') && needs.prepare.result == 'success' && needs.candidate.result == 'success' && needs.namespace_source.result == 'skipped') || " +
    "(" + namespaceSource + " && needs.namespace_source.result == 'success' && needs.prepare.result == 'skipped' && needs.candidate.result == 'skipped') || " +
    "((inputs.command == 'destroy' || inputs.command == 'accept' || inputs.command == 'cleanup-browser-source') && needs.prepare.result == 'skipped' && needs.candidate.result == 'skipped' && needs.namespace_source.result == 'skipped'))";
  const enabled = "contains(fromJSON('[\"p1\",\"p2\",\"p3\",\"p4\",\"p5\"]'), inputs.slot || 'p1')";
  const canWrite = "!cancelled() && " + guarded + " && " + enabled + " && ";
  const oidcEnv = {KUBERNETES_OIDC_AUDIENCE: DEPLOY_INPUT_ENV.KUBERNETES_OIDC_AUDIENCE};
  const oidcOnly = {"id-token": "write"};
  const sitePrecheckEnv = {GH_TOKEN: DEPLOY_INPUT_ENV.GH_TOKEN, PREVIEW_SITE_PRECHECK: "${{ needs.precheck_browser_site.outputs.site_precheck }}"};
  const deployGuard = guarded + " && " + enabled + " && (inputs.command == 'deploy' || inputs.command == 'sample-browser-source')";
  const kubectlSetup = [previewExecutor, {name: "Install kubectl", run: "bash deploy/ack/install-deploy-tools.sh kubectl"}];
  const statusStep = {name: "Read preview slot status or check access", env: {...oidcEnv, PREVIEW_SLOT: "${{ inputs.slot || 'p1' }}", PREVIEW_QUERY: "${{ inputs.check_access && 'access' || 'status' }}"}, run: 'exec node deploy/ack/preview-status.ts "$PREVIEW_QUERY"'};
  const inputs = {
    slot: {description: "Preview slot", type: "choice", options: ["p1","p2","p3","p4","p5"], default: "p1"},
    command: {description: "Preview action", type: "choice", options: ["status", "check-input-source", "prepare-namespace", "deploy", "sample-browser-source", "cleanup-browser-source", "accept", "destroy"], default: "status", required: true},
    original_sampling_attempt: {description: "Completed source sampling run/attempt for cleanup only", type: "string"},
    pi_checkpoint_sample_sha256: {description: "Approved p1 Pi checkpoint sample SHA-256 for a first accept attempt", type: "string"},
    browser_declaration: {description: "Optional browser capability JSON for the selected slot's Pi, Claude and OpenCode runtime images", type: "string"},
    branch: {description: "Repository branch for deploy, namespace preparation or p3 input source check", type: "string"},
    source_sha: {description: "Exact commit for deploy, namespace preparation or p3 input source check", type: "string"},
    confirm_slot: {description: "Type the selected slot to confirm destruction", type: "string"},
    recovery_target: {description: "Empty first install recovery for deploy only (namespace UID/marker UID/resourceVersion)", type: "string"},
    replace: {description: "Clear the selected slot's data before deploying a different branch", type: "boolean", default: false},
    check_access: {description: "Check the preview identity's slot and isolation permissions", type: "boolean", default: false},
  };
  const {jobs, ...schedule} = preview ?? {};
  if (!isDeepStrictEqual(schedule, {name: "Deploy preview", "run-name": "deploy-preview | ${{ inputs.slot || 'p1' }} | ${{ inputs.command }}",
    on: {workflow_dispatch: {inputs}}, permissions: {}, concurrency: {
      group: "${{ github.ref == 'refs/heads/main' && inputs.command != 'status' && format('deploy-preview-{0}', inputs.slot || 'p1') || format('status-preview-{0}', github.run_id) }}",
      queue: "max", "cancel-in-progress": false,
    }}) ||
    Object.keys(jobs ?? {}).sort().join() !== "candidate,invalid_slot,namespace_source,precheck_browser_site,prepare,status,write" ||
    !isDeepStrictEqual(jobs?.write, {
      needs: ["prepare", "candidate", "namespace_source"], if: canWrite + preparedCommand,
      uses: "./.github/workflows/preview-writer.yml", with: {release: "${{ needs.prepare.outputs.release }}", site_precheck: "${{ needs.prepare.outputs.site_precheck }}", source_check: "${{ needs.namespace_source.outputs.source_check }}"}, secrets: "inherit", permissions: {...DEPLOY_JOB_PERMISSIONS, packages: "read"},
    }) || !isDeepStrictEqual(writer?.on, {workflow_call: {inputs: {release: {type: "string", required: true}, site_precheck: {type: "string", required: true}, source_check: {type: "string"}}}}) ||
    !isDeepStrictEqual(writer?.permissions, {}) || Object.keys(writer?.jobs ?? {}).sort().join() !== "apply,cleanup_images,ensure_images,publish_inputs")
    errors.push("Preview status needs an independent read queue and writes to the same slot must share one queue");
  if (!isDeepStrictEqual(jobs?.invalid_slot, {
    if: guarded + " && (!" + enabled + " || (inputs.command == 'check-input-source' && inputs.slot != 'p3'))", "runs-on": "ubuntu-24.04", permissions: {},
    steps: [{name: "Reject invalid preview slot", run: "echo 'PREVIEW_SLOT_INVALID' >&2\nexit 1\n"}],
  })) errors.push("Preview rejects an invalid slot before starting a job with deployment credentials");
  if (!isDeepStrictEqual(jobs?.status, {
    if: guarded + " && " + enabled + " && inputs.command == 'status'", "runs-on": DEPLOY_RUNNER, environment: "preview", "timeout-minutes": 10,
    permissions: oidcOnly, steps: [...kubectlSetup, statusStep],
  })) errors.push("Preview status must use the fixed read-only entry from trusted protected main");
  if (!isDeepStrictEqual(jobs?.precheck_browser_site, {
    if: deployGuard, "runs-on": DEPLOY_RUNNER, environment: "preview-inputs", "timeout-minutes": 10,
    permissions: oidcOnly, outputs: {site_precheck: "${{ steps.site.outputs.site_precheck }}"},
    steps: [previewExecutor, {name: "Install kubectl and pnpm", run: "bash deploy/ack/install-deploy-tools.sh kubectl-pnpm"}, {name: "Check the selected browser site before preparing images", id: "site", env: oidcEnv, run: "exec node deploy/ack/preview-deployment-inputs.ts precheck"}],
  })) errors.push("Preview browser site must be checked read-only from trusted main before preview image writes");
  if (!isDeepStrictEqual(jobs?.namespace_source, {
    if: guarded + " && " + enabled + " && " + namespaceSource, "runs-on": "ubuntu-24.04", "timeout-minutes": 10,
    permissions: {contents: "read"}, outputs: {source_check: "${{ steps.source.outputs.source_check }}"}, steps: [
      {uses: "actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1", with: {ref: "${{ github.sha }}", "fetch-depth": 0, "persist-credentials": false}},
      {uses: "actions/setup-node@820762786026740c76f36085b0efc47a31fe5020", with: {"node-version": 24, "package-manager-cache": false}},
      {name: "Verify the namespace preparation or p3 input check source", id: "source", run: "node deploy/ack/preview-source.ts plan"},
    ],
  })) errors.push("Preview namespace preparation requires admitted source on trusted main before protected writes");
  if (!isDeepStrictEqual(jobs?.prepare, {
    needs: "precheck_browser_site", if: deployGuard, "runs-on": "ubuntu-24.04", "timeout-minutes": previewPrepareMinutes.job,
    permissions: {contents: "read", actions: "write"}, outputs: {release: "${{ steps.images.outputs.release }}", first_daily: "${{ steps.images.outputs.first_daily }}", site_precheck: "${{ needs.precheck_browser_site.outputs.site_precheck }}"},
    steps: [
      {"timeout-minutes": previewPrepareMinutes.checkout, uses: "actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1", with: {ref: "${{ github.sha }}", "fetch-depth": 0, "persist-credentials": false}},
      {"timeout-minutes": previewPrepareMinutes.node, uses: "actions/setup-node@820762786026740c76f36085b0efc47a31fe5020", with: {"node-version": 24, "package-manager-cache": false}},
      {name: "Freeze parent source", "timeout-minutes": previewPrepareMinutes.freeze, env: sitePrecheckEnv, run: 'node deploy/ack/preview-release.ts prepare "$RUNNER_TEMP/preview-parent-source.json"'},
      {name: "Upload parent source receipt", "timeout-minutes": previewPrepareMinutes.upload, uses: "actions/upload-artifact@043fb46d1a93c77aae656e7c1c64a875d1fc6a0a",
        with: {name: "preview-parent-source-${{ github.run_attempt }}", path: "${{ runner.temp }}/preview-parent-source.json", "if-no-files-found": "error"}},
      {name: "Resolve preview images", "timeout-minutes": previewPrepareMinutes.resolve, id: "images", env: sitePrecheckEnv, run: [
        "set -euo pipefail", 'node deploy/ack/preview-release.ts "$RUNNER_TEMP/preview-release.json"',
        `node -e 'const fs=require("node:fs");fs.appendFileSync(process.env.GITHUB_OUTPUT,"release="+fs.readFileSync(process.argv[1],"base64")+"\\n")' "$RUNNER_TEMP/preview-release.json"`, "",
      ].join("\n")},
      {name: "Upload resolved preview release", "timeout-minutes": previewPrepareMinutes.upload, uses: "actions/upload-artifact@043fb46d1a93c77aae656e7c1c64a875d1fc6a0a",
        with: {name: "preview-release-${{ github.run_attempt }}", path: "${{ runner.temp }}/preview-release.json", "if-no-files-found": "error"}},
    ],
  })) errors.push("Preview preparation must resolve the verified release from trusted main on the hosted runner");
  if (!isDeepStrictEqual(writer?.jobs?.publish_inputs, {
    if: guarded + " && github.workflow_ref == 'AgoraIO-Extensions/agent-infra/.github/workflows/deploy-preview.yml@refs/heads/main'" + " && " + "contains(fromJSON('[\"p1\",\"p2\",\"p3\",\"p4\",\"p5\"]'), github.event.inputs.slot || 'p1')", "runs-on": DEPLOY_RUNNER, environment: "preview-inputs", "timeout-minutes": 15,
    permissions: oidcOnly, outputs: {private_sha: "${{ steps.publish.outputs.private_sha }}", configuration_version: "${{ steps.publish.outputs.configuration_version }}", registry_binding: "${{ steps.publish.outputs.registry_binding }}"},
    steps: [
      previewExecutor,
      {name: "Install kubectl and pnpm", run: "bash deploy/ack/install-deploy-tools.sh kubectl-pnpm"},
      {name: "Publish selected preview inputs", if: "github.event.inputs.command != 'check-input-source'", id: "publish", env: {...oidcEnv, PREVIEW_SITE_PRECHECK: "${{ inputs.site_precheck }}"}, run: "exec node deploy/ack/preview-deployment-inputs.ts"},
      {name: "Check the p3 private main reference", if: "github.event.inputs.command == 'check-input-source'", env: {...oidcEnv, EXECUTOR_SOURCE_SHA: "${{ github.sha }}", PREVIEW_INPUT_SOURCE_CHECK: "${{ inputs.source_check }}"}, run: "exec node deploy/ack/preview-deployment-inputs.ts check-input-source"},
    ],
  })) errors.push("Preview input publication and the p3 source check must use mutually exclusive steps under the protected publisher identity");
  const writerGuard = guarded + " && github.workflow_ref == 'AgoraIO-Extensions/agent-infra/.github/workflows/deploy-preview.yml@refs/heads/main'" + " && " + "contains(fromJSON('[\"p1\",\"p2\",\"p3\",\"p4\",\"p5\"]'), github.event.inputs.slot || 'p1')";
  const registryJob = {"runs-on": "agent-infra-mirror", environment: "internal-registry-mirror", concurrency: {group: "registry-preview-p1", queue: "max", "cancel-in-progress": false}};
  if (!isDeepStrictEqual(writer?.jobs?.ensure_images, {
    ...registryJob, needs: "publish_inputs", if: writerGuard + " && (github.event.inputs.command == 'deploy' || github.event.inputs.command == 'sample-browser-source')", "timeout-minutes": mirrorMinutes.ensureJob, permissions: {packages: "read"},
    outputs: {attempt: "${{ steps.ensure.outputs.attempt }}"}, steps: [{...previewExecutor, "timeout-minutes": mirrorMinutes.source}, {name: "Install mirror tools", "timeout-minutes": mirrorMinutes.tools, run: "bash .github/scripts/install-mirror-tools.sh"}, PREVIEW_ENSURE_STEP],
  }) || !isDeepStrictEqual(writer?.jobs?.cleanup_images, {
    ...registryJob, needs: "apply", if: writerGuard + " && github.event.inputs.command == 'destroy' && github.event.inputs.confirm_slot == (github.event.inputs.slot || 'p1') && !cancelled() && needs.apply.result == 'success'",
    "timeout-minutes": 30, permissions: {}, steps: [previewExecutor, PREVIEW_CLEANUP_STEP],
  })) errors.push("Preview registry jobs must use the shared preview Registry queue, admitted images and the confirmed destroy result");
  if (!isDeepStrictEqual(writer?.jobs?.apply, {
    needs: ["publish_inputs", "ensure_images"], if: "!cancelled() && needs.publish_inputs.result == 'success' && (((github.event.inputs.command == 'deploy' || github.event.inputs.command == 'sample-browser-source') && needs.ensure_images.result == 'success') || github.event.inputs.command == 'prepare-namespace' || github.event.inputs.command == 'accept' || github.event.inputs.command == 'cleanup-browser-source' || (github.event.inputs.command == 'destroy' && github.event.inputs.confirm_slot == (github.event.inputs.slot || 'p1')))",
    "runs-on": DEPLOY_RUNNER, environment: "preview", "timeout-minutes": 120, permissions: DEPLOY_JOB_PERMISSIONS,
    outputs: {attempt: "${{ steps.apply.outputs.attempt }}", cleanup_images: "${{ steps.apply.outputs.cleanup_images }}"},
    steps: [previewExecutor, deploySetupSteps[1], {
      name: "Record preview destroy target", if: "github.event.inputs.command == 'destroy' && github.run_attempt == 1",
      env: {GH_TOKEN: DEPLOY_INPUT_ENV.GH_TOKEN, ...oidcEnv, PREVIEW_PRIVATE_SHA: "${{ needs.publish_inputs.outputs.private_sha }}", PREVIEW_CONFIGURATION_VERSION: "${{ needs.publish_inputs.outputs.configuration_version }}"},
      run: "exec node deploy/ack/preview-deploy.ts plan-destroy",
    }, {
      name: "Upload preview destroy target", if: "github.event.inputs.command == 'destroy' && github.run_attempt == 1",
      uses: "actions/upload-artifact@043fb46d1a93c77aae656e7c1c64a875d1fc6a0a",
      with: {name: "preview-destroy-target", path: "${{ runner.temp }}/preview-destroy-target.json", "if-no-files-found": "error"},
    }, {name: "Apply preview command", id: "apply", env: {
      ENSURED_ATTEMPT: "${{ needs.ensure_images.outputs.attempt }}",
      GH_TOKEN: DEPLOY_INPUT_ENV.GH_TOKEN, ...oidcEnv, PREVIEW_PRIVATE_SHA: "${{ needs.publish_inputs.outputs.private_sha }}", PREVIEW_CONFIGURATION_VERSION: "${{ needs.publish_inputs.outputs.configuration_version }}",
      PREVIEW_RELEASE: "${{ inputs.release }}",
    }, run: [
      "set -euo pipefail", `if [[ "\${{ (github.event.inputs.command == 'deploy' || github.event.inputs.command == 'sample-browser-source') }}" == true && "$ENSURED_ATTEMPT" != "$GITHUB_RUN_ATTEMPT" ]]; then`,
      '  echo "Rerun all jobs to ensure preview images in this writer attempt." >&2', "  exit 1", "fi", "node deploy/ack/preview-deploy.ts",
      'echo "attempt=$GITHUB_RUN_ATTEMPT" >> "$GITHUB_OUTPUT"', "",
    ].join("\n")}],
  })) errors.push("Preview apply requires trusted inputs, explicit destroy confirmation and the preview identity");
}

function validateDeployProduction(errors, workflows) {
  for (const [name, workflow] of Object.entries(workflows)) {
    for (const [jobName, job] of Object.entries(workflow.jobs ?? {})) {
      const onDeployRunner = JSON.stringify(job["runs-on"] ?? "").includes(DEPLOY_RUNNER);
      const pilotJob = name === pilotWorkflow && jobName === "deploy";
      if (JSON.stringify(job["runs-on"] ?? "").toLowerCase().includes("agent-infra-pilot") && !pilotJob)
        errors.push(`${name}/${jobName}: the temporary pilot runner is restricted to Deploy pilot`);
      const deployJob = name === "deploy-production.yml" && (jobName === "plan" || jobName === "apply");
      const approvalJob = name === "deploy-production.yml" && jobName === "approve";
      const volumeJob = name === agentVolumeWorkflow && (jobName === "plan" || jobName === "apply");
      const volumeApprovalJob = name === agentVolumeWorkflow && jobName === "approve";
      // One-off production operations (deploy/ack/production-ops.ts) on the same OIDC identity as the deploy jobs.
      const opsJob = name === "production-ops.yml" && jobName === "ops";
      const previewWorkflow = name === "deploy-preview.yml";
      const writer = name === "preview-writer.yml";
      const registryTarget = name === "prepare-preview-images.yml" && jobName === "registry_target";
      const sitePrecheck = previewWorkflow && jobName === "precheck_browser_site";
      const previewJob = (previewWorkflow && jobName === "status") || (writer && ["publish_inputs", "apply"].includes(jobName)) || registryTarget || sitePrecheck;

      const maintenanceJob = (name === "maintain-ack-4405.yml" && jobName === "maintain") ||
        (name === directoryTlsWorkflow && jobName === "renew");
      const assemblyJob = name === assemblyWorkflow && jobName === "assemble";
      const receiverJob = name === receiverWorkflow && jobName === "receiver";
      const environment = job.environment?.name ?? job.environment;
      if (environment === receiverEnvironment && !receiverJob)
        errors.push(`${name}/${jobName}: only the isolated receiver workflow may use the receiver Environment`);
      if (environment === assemblyEnvironment && !assemblyJob)
        errors.push(`${name}/${jobName}: only isolated publication assembly may use its Environment`);
      if (environment === "ack-4405-maintenance" && !maintenanceJob)
        errors.push(`${name}/${jobName}: only isolated maintenance may use the 4405 Environment`);
      if (environment === "preview" && !((previewWorkflow && jobName === "status") || (writer && jobName === "apply")))
        errors.push(`${name}/${jobName}: only preview status and apply may use the preview Environment`);
      if (environment === "preview-inputs" && !(writer && jobName === "publish_inputs") && !registryTarget && !sitePrecheck)
        errors.push(`${name}/${jobName}: only protected preview inputs and Registry target jobs may use the preview-inputs Environment`);
      if (typeof environment === "string" && environment.includes("${{"))
        errors.push(`${name}/${jobName}: protected deployment Environments require static names`);
      if (onDeployRunner && !pilotJob && !deployJob && !approvalJob && !volumeJob && !volumeApprovalJob && !opsJob && !previewJob && !maintenanceJob && !assemblyJob && !receiverJob)
        errors.push(`${name}/${jobName}: only protected production, preview, pilot, isolated maintenance and isolated publication assembly jobs or the isolated receiver job may use the ${DEPLOY_RUNNER} runner`);
      // GitHub Environment names are case-insensitive, so "Production" is the same protected Environment.
      const environmentName = typeof environment === "string" ? environment.toLowerCase() : environment;
      if (environmentName === "pilot")
        errors.push(`${name}/${jobName}: do not create a pilot Environment, the pilot deploys to production`);
      if (environmentName === "production" && !pilotJob && !deployJob && !volumeJob && !opsJob)
        errors.push(`${name}/${jobName}: only the fixed production deployment, operations and volume maintenance jobs may use the production Environment`);
      if (environmentName === "production-approval" && !approvalJob && !volumeApprovalJob)
        errors.push(`${name}/${jobName}: only the deploy-production and Agent volume maintenance approve jobs may use the production-approval Environment`);
    }
  }
  const maintenance = workflows["maintain-ack-4405.yml"];
  const maintenanceInputs = maintenance?.on?.workflow_dispatch?.inputs;
  const maintenanceJob = maintenance?.jobs?.maintain;
  const maintenanceConcurrency = {
    group: "${{ github.ref == 'refs/heads/main' && github.ref_protected && 'maintain-ack-4405' || format('untrusted-4405-{0}', github.run_id) }}",
    "cancel-in-progress": false,
  };
  if (!sameObjectKeys(maintenance?.on, ["workflow_dispatch"]) || !sameObjectKeys(maintenanceInputs, ["command"]) ||
      !isDeepStrictEqual(maintenanceInputs?.command?.options, ["status", "repair-runtime-host", "qualify-codex", "qualify-codex-recovery", "plan-codex-recovery", "adopt-codex-recovery", "codex-recovery-status", "plan-core-drain", "drain-core", "core-drain-status"]) ||
      maintenanceInputs?.command?.type !== "choice" || maintenanceInputs?.command?.required !== true ||
      maintenanceInputs?.command?.default !== "status" || !sameObjectKeys(maintenance?.jobs, ["maintain"]) ||
      !sameObject(maintenance?.permissions, {}) || !sameObject(maintenance?.concurrency, maintenanceConcurrency) ||
      maintenance?.env !== undefined || maintenance?.defaults !== undefined ||
      maintenanceJob?.env !== undefined || maintenanceJob?.defaults !== undefined || maintenanceJob?.concurrency !== undefined ||
      maintenanceJob?.if !== "github.repository == 'AgoraIO-Extensions/agent-infra' && github.event_name == 'workflow_dispatch' && github.ref == 'refs/heads/main' && github.ref_protected && github.workflow_ref == 'AgoraIO-Extensions/agent-infra/.github/workflows/maintain-ack-4405.yml@refs/heads/main'" ||
      maintenanceJob?.["runs-on"] !== DEPLOY_RUNNER || maintenanceJob?.environment !== "ack-4405-maintenance" ||
      maintenanceJob?.["timeout-minutes"] !== 90 ||
      !sameObject(maintenanceJob?.permissions, DEPLOY_JOB_PERMISSIONS) || !isDeepStrictEqual(maintenanceJob?.steps, [
        MAINTENANCE_EXECUTOR_BOOTSTRAP,
        deploySetupSteps[1],
        {name: "Install executor dependencies", run: "pnpm install --frozen-lockfile --ignore-scripts"},
        {name: "Build qualification dependencies", run: "pnpm build"},
        {name: "Maintain original ACK installation", env: {
          GH_TOKEN: "${{ github.token }}",
          KUBERNETES_OIDC_AUDIENCE: "${{ vars.KUBERNETES_OIDC_AUDIENCE }}",
          ACK_4405_COMMAND: "${{ inputs.command }}",
        }, run: "exec node deploy/ack/isolated-maintenance.ts"},
      ])) errors.push("Isolated ACK maintenance requires the fixed 4405 queue, protected identity and bounded command");
  if (!validAssemblyWorkflow(workflows[assemblyWorkflow], deploySetupSteps))
    errors.push("Isolated ACK publication assembly requires its fixed queue, protected identity and bounded command");
  validateDirectoryTlsWorkflow(errors, workflows[directoryTlsWorkflow], TRUSTED_EXECUTOR_BOOTSTRAP);
  validateAgentVolumeWorkflow(errors, workflows[agentVolumeWorkflow], TRUSTED_EXECUTOR_BOOTSTRAP);
  if (!validReceiverWorkflow(workflows[receiverWorkflow], RECEIVER_EXECUTOR_BOOTSTRAP))
    errors.push("Isolated ACK receivers require the fixed operations, protected identity, source, receipt and write queue");
  validatePreviewDeployment(errors, workflows["deploy-preview.yml"], workflows["preview-writer.yml"]);
  const deploy = workflows["deploy-production.yml"];
  const jobs = deploy?.jobs ?? {};
  const inputs = deploy?.on?.workflow_dispatch?.inputs ?? {};
  const deployJobValid = (job, phase) =>
    job?.["runs-on"] === DEPLOY_RUNNER &&
    sameObject(job?.env, {GIT_HTTP_LOW_SPEED_LIMIT: "102400", GIT_HTTP_LOW_SPEED_TIME: "20"}) &&
    job?.environment === "production" &&
    sameObject(job?.permissions, DEPLOY_JOB_PERMISSIONS) &&
    isDeepStrictEqual(job?.steps, DEPLOY_STEPS[phase]);
  if (deploy?.name !== "Deploy production" ||
      Object.keys(deploy?.on ?? {}).join() !== "workflow_dispatch" ||
      Object.keys(inputs).sort().join() !== "baseline_confirmation,command,helm_commit,receiver_isolation_checkpoint,resume,revision,sdk_session_write_phase,version" ||
      !(inputs.baseline_confirmation?.type === "string" && inputs.baseline_confirmation.required === false && inputs.baseline_confirmation.default === "") ||
      !(inputs.receiver_isolation_checkpoint?.type === "string" && inputs.receiver_isolation_checkpoint.required === false && inputs.receiver_isolation_checkpoint.default === "") ||
      !(inputs.sdk_session_write_phase?.type === "choice" && inputs.sdk_session_write_phase.required === false &&
        inputs.sdk_session_write_phase.default === "unchanged" &&
        isDeepStrictEqual(inputs.sdk_session_write_phase.options, ["unchanged", "compatibility", "enabled"])) ||
      JSON.stringify(inputs.command?.options) !== JSON.stringify(["status", "diff", "deploy", "verify", "accept", "rollback", "receiver-permission-check"]) ||
      !sameObject(deploy?.permissions, {}) ||
      !sameObject(deploy?.concurrency, {
        group: "${{ github.ref == 'refs/heads/main' && (inputs.command == 'deploy' || inputs.command == 'rollback' || inputs.command == 'accept') && 'deploy-production' || format('read-production-{0}', github.run_id) }}",
        "cancel-in-progress": false,
      }) ||
      Object.values(jobs).some(job => job.concurrency !== undefined) ||
      Object.keys(jobs).sort().join() !== "apply,approve,candidate,plan" ||
      jobs.plan?.if !== DEPLOY_ADMISSION + " && github.ref_protected" ||
      !sameObject(jobs.plan?.outputs, DEPLOY_PLAN_OUTPUTS) ||
      jobs.candidate?.if !== DEPLOY_CANDIDATE_ADMISSION ||
      !deployJobValid(jobs.plan, "plan") ||
      !isDeepStrictEqual(jobs.approve, {
        name: "Approve",
        needs: ["plan", "candidate"],
        if: `!cancelled() && needs.plan.result == 'success' && ${DEPLOY_PLAN_HANDOFF} && needs.plan.outputs.approval_required == 'true'`,
        "runs-on": DEPLOY_RUNNER,
        environment: "production-approval",
        "timeout-minutes": 5,
        permissions: {},
        steps: [{
          name: "Record approval",
          env: {
            HELM_COMMIT: "${{ needs.plan.outputs.helm_commit }}",
            REASONS: "${{ needs.plan.outputs.approval_reasons }}",
          },
          run: 'echo "Approved Helm deployment repository commit $HELM_COMMIT for $REASONS"',
        }],
      }) ||
      JSON.stringify(jobs.apply?.needs) !== JSON.stringify(["plan", "candidate", "approve"]) ||
      jobs.apply?.if?.replace(/\s+/gu, " ").trim() !== DEPLOY_APPLY_ADMISSION ||
      !deployJobValid(jobs.apply, "apply"))
    errors.push("Deploy production must run only trusted main code on the credential-free deploy runner with OIDC and separate approval");
}

const DEV_PREFLIGHT = new URL("../../scripts/dev-preflight.mjs", import.meta.url);

function validateImpactSelection(ci, errors, preflight) {
  const changes = ci?.jobs?.changes;
  const [checkout, setup, baseline, scope] = changes?.steps ?? [];
  const outputs = Object.fromEntries(["source", "web", "runtime", "workload", "images", "markdown", "tests"]
    .map((name) => [name, "${{ steps.scope.outputs." + name + " }}"]));
  const heavy = ci?.jobs?.ci_heavy?.steps ?? [];
  const required = [
    {name: "Verify workflow policy", run: "node .github/scripts/verify-workflow-policy.mjs"},
    {name: "Lint workflows", run: ".github/scripts/run-actionlint.sh"},
    {
      name: "Run affected delivery tests",
      if: "${{ needs.changes.outputs.tests != '' }}",
      env: {TEST_FILES: "${{ needs.changes.outputs.tests }}"},
      shell: "bash",
      run: 'read -r -a files <<< "$TEST_FILES"\nnode --test "${files[@]}"\n',
    },
  ];
  if (!preflight.includes('import { validationScope } from "./validation-scope.mjs";') ||
      !preflight.includes("const scope = validationScope({ files, ...options });") ||
      !sameObjectKeys(ci?.on?.pull_request, ["types"]) || !sameObjectKeys(ci?.on?.push, ["branches"]) ||
      changes?.name !== "Classify changes" || changes?.steps?.length !== 4 ||
      !sameObject(changes?.outputs, outputs) ||
      !checkout?.uses?.startsWith("actions/checkout@") || checkout.if !== undefined ||
      checkout.with?.ref !== "${{ github.event.pull_request.head.sha || github.sha }}" ||
      checkout.with?.["persist-credentials"] !== false ||
      !setup?.uses?.startsWith("actions/setup-node@") || setup.with?.["node-version"] !== 24 ||
      baseline?.name !== "Check stacked PR baseline" || baseline?.run?.includes("GITHUB_OUTPUT") ||
      !isDeepStrictEqual(scope, {
        name: "Classify changed paths", id: "scope",
        env: {
          EVENT_NAME: "${{ github.event_name }}",
          BASE_SHA: "${{ github.event.pull_request.base.sha || github.event.before }}",
          HEAD_SHA: "${{ github.event.pull_request.head.sha || github.sha }}",
        },
        run: "node scripts/validation-scope.mjs",
      }) ||
      required.some((expected) => !isDeepStrictEqual(heavy.find((step) => step.name === expected.name), expected)))
    errors.push("CI impact selection must use the shared preflight entry on the event head, run the selected tests, policy and actionlint");
}

export function validateWorkflowDocuments(workflows, deployRunnerDockerfile = readFileSync(DEPLOY_RUNNER_DOCKERFILE, "utf8"), deployToolInstaller = readFileSync(DEPLOY_TOOL_INSTALLER, "utf8"), mirrorToolInstaller = readFileSync(MIRROR_TOOL_INSTALLER, "utf8"), preflight = readFileSync(DEV_PREFLIGHT, "utf8")) {
  const errors = [];
  if (Object.keys(workflows).sort().join("\0") !== REQUIRED_WORKFLOWS.join("\0")) {
    errors.push(`Expected workflows: ${REQUIRED_WORKFLOWS.join(", ")}`);
  }
  const prAgentGroupJobs = validatePrAgentWorkflow(errors, workflows);
  const ci = workflows["ci.yml"];
  validateImpactSelection(ci, errors, preflight);
  if (ci?.name !== "CI" || ci.jobs?.ci?.name !== "CI") {
    errors.push("CI workflow and required check must keep the fixed CI name");
  }
  if (Object.keys(ci?.on ?? {}).sort().join() !== "pull_request,push" ||
      JSON.stringify(ci?.on?.pull_request?.types) !== JSON.stringify(CI_PULL_REQUEST_TYPES) ||
      JSON.stringify(ci?.on?.push?.branches) !== JSON.stringify(["main"])) {
    errors.push("CI must run only for PR source events and main pushes, never label events");
  }
  if (!sameObject(ci?.concurrency, {
    group: "ci-${{ github.event.pull_request.number || github.ref }}",
    "cancel-in-progress": "${{ github.event_name == 'pull_request' }}",
  })) errors.push("CI must keep one validation concurrency group per PR or ref");
  if (Object.keys(ci?.jobs ?? {}).sort().join() !== [...Object.keys(CI_JOB_CONDITIONS), "ci"].sort().join())
    errors.push("CI jobs must retain the guarded validation lanes");
  for (const [name, condition] of Object.entries(CI_JOB_CONDITIONS)) {
    if (ci?.jobs?.[name]?.if !== condition)
      errors.push(`CI/${name}: job admission must retain the exact validation condition`);
  }
  if (ci?.jobs?.ci?.if !== "${{ always() && !cancelled() }}")
    errors.push("CI aggregate must always run to report waivers and failed lanes");
  const aggregateConditions = {
    "Require CI lanes": `\${{ (${CI_NOT_WAIVED}) && (needs.ci-exemption.result != 'success' || needs.changes.result != 'success' || needs.ci_heavy.result != 'success' || needs.repository-meta.result != 'success' || needs.web-tests.result != 'success' || needs.backend-tests.result != 'success' || needs.backend-package-tests.result != 'success' || needs.backend-contracts-tests.result != 'success') }}`,
    "Report completed CI lanes": `\${{ ${CI_NOT_WAIVED} }}`,
    "Report CI waiver": "${{ needs.ci-exemption.result == 'success' && needs.ci-exemption.outputs.skip == 'true' }}",
  };
  const aggregateSteps = ci?.jobs?.ci?.steps ?? [];
  if (aggregateSteps.map((step) => step.name).sort().join() !== Object.keys(aggregateConditions).sort().join() ||
      aggregateSteps.some((step) => !Object.hasOwn(aggregateConditions, step.name) || step.if !== aggregateConditions[step.name]))
    errors.push("CI aggregate must separate validation and live-waiver reporting");
  const meta = ci?.jobs?.["repository-meta"];
  const heavy = ci?.jobs?.ci_heavy;
  const metaSteps = meta?.steps ?? [];
  const metaCommands = metaSteps.filter((step) => step.if === undefined && step["continue-on-error"] === undefined)
    .map((step) => step.run);
  const install = metaCommands.indexOf("pnpm install --frozen-lockfile");
  const build = metaCommands.indexOf("pnpm build");
  const tests = metaCommands.indexOf("pnpm test:meta -- --test-shard=${{ matrix.shard }}/3");
  const metaRuns = Object.values(ci?.jobs ?? {}).flatMap((job) => job.steps ?? [])
    .filter((step) => typeof step.run === "string" && /^pnpm test:meta(?:\s|$)/u.test(step.run));
  const metaShards = meta?.strategy?.matrix?.shard;
  if (!sameObject(ci?.permissions, {contents: "read", "pull-requests": "read"}) ||
      [meta, heavy].some((job) =>
        !isDeepStrictEqual(job?.needs, ["ci-exemption", "changes"]) ||
        job?.["runs-on"] !== "ubuntu-24.04" ||
        !Number.isInteger(job?.["timeout-minutes"]) || job["timeout-minutes"] <= 0 || job["timeout-minutes"] > 90 ||
        job.permissions !== undefined || job["continue-on-error"] !== undefined ||
        !job.steps?.some((step) => step.uses?.startsWith("actions/checkout@") &&
          step.if === undefined && step.with?.ref === "${{ github.event.pull_request.head.sha || github.sha }}" &&
          step.with?.["persist-credentials"] === false)) ||
      !isDeepStrictEqual(ci?.jobs?.ci?.needs, ["ci-exemption", "changes", "web-tests", "backend-tests",
        "backend-package-tests", "backend-contracts-tests", "repository-meta", "ci_heavy"]) ||
      install < 0 || build <= install || tests <= build ||
      metaRuns.length !== 1 ||
      metaRuns[0]?.run !== "pnpm test:meta -- --test-shard=${{ matrix.shard }}/3" ||
      metaRuns[0]?.env?.PLATFORM_LOCAL_DOCKER_CONTEXT !== "default" ||
      meta?.["timeout-minutes"] > 45 ||
      meta?.strategy?.["fail-fast"] !== false ||
      !isDeepStrictEqual(metaShards, [1, 2, 3])) {
    errors.push("CI repository meta tests and image validation must run independently on hosted runners and use the same event source. Meta tests must set fail-fast: false, build and run once per shard, and report all three results");
  }
  const waiver = workflows["ci-waiver.yml"];
  const waiverJob = waiver?.jobs?.rerun;
  const waiverStep = waiverJob?.steps?.find((step) => step.name === "Rerun the latest CI run of the current head");
  if (waiver?.name !== "CI waiver" ||
      Object.keys(waiver?.on ?? {}).join() !== "pull_request_target" ||
      JSON.stringify(waiver?.on?.pull_request_target?.types) !== JSON.stringify(["labeled", "unlabeled"]) ||
      JSON.stringify(waiver?.permissions) !== "{}" ||
      !sameObject(waiver?.concurrency, {group: "ci-waiver-${{ (github.event.label.name == 'ci:skip' || github.event.label.name == 'ci:self-hosted') && github.event.pull_request.number || github.run_id }}", "cancel-in-progress": true}) ||
      Object.keys(waiver?.jobs ?? {}).join() !== "rerun" ||
      waiverJob?.name !== "Re-evaluate CI exemption" ||
      waiverJob?.if !== "(github.event.label.name == 'ci:skip' || github.event.label.name == 'ci:self-hosted') && github.event.pull_request.head.repo.full_name == github.repository" ||
      !sameObject(waiverJob?.permissions, {actions: "write", contents: "read"}) ||
      waiverStep?.run !== "node .github/scripts/ci-waiver.mjs" ||
      !sameObject(waiverStep?.env, {GITHUB_TOKEN: "${{ github.token }}"})) {
    errors.push("CI waiver must only rerun CI for ci:skip changes with minimal permissions");
  }
  const runnerImage = workflows["ci-runner-image.yml"];
  const runnerImageJob = runnerImage?.jobs?.publish;
  if (!sameObjectKeys(runnerImage, ["name", "run-name", "on", "permissions", "concurrency", "jobs"]) ||
      runnerImage?.name !== "CI runner image" ||
      runnerImage?.["run-name"] !== "${{ github.event_name }} | ci-runner-image | ${{ github.sha }}" ||
      !isDeepStrictEqual(runnerImage?.on, {push: {branches: ["main"], paths: RUNNER_IMAGE_PATHS}, workflow_dispatch: null}) ||
      JSON.stringify(runnerImage?.permissions) !== "{}" ||
      !sameObject(runnerImage?.concurrency, {group: "ci-runner-image", "cancel-in-progress": false}) ||
      Object.keys(runnerImage?.jobs ?? {}).join() !== "publish" ||
      !sameObjectKeys(runnerImageJob, ["if", "name", "runs-on", "timeout-minutes", "permissions", "steps"]) ||
      runnerImageJob?.if !== "github.repository == 'AgoraIO-Extensions/agent-infra' && github.ref == 'refs/heads/main'" ||
      runnerImageJob?.name !== "Publish CI runner image" ||
      runnerImageJob?.["runs-on"] !== "ubuntu-24.04" ||
      runnerImageJob?.["timeout-minutes"] !== 20 ||
      !sameObject(runnerImageJob?.permissions, {contents: "read", packages: "write"}) ||
      !isDeepStrictEqual(runnerImageJob?.steps, RUNNER_IMAGE_STEPS) ||
      referencedSecrets(JSON.stringify(runnerImageJob)).length)
    errors.push("CI runner image must publish only trusted main on a hosted runner, retain CI verification, and test the separate deployment image before push");
  validateDeployRunnerArchive(errors, workflows, deployRunnerDockerfile, deployToolInstaller, mirrorToolInstaller);
  const refresh = workflows["pr-gate-refresh.yml"];
  const refreshJob = refresh?.jobs?.refresh;
  const refreshStep = refreshJob?.steps?.find((step) => step.name === "Rerun PR Gate of the current head");
  if (refresh?.name !== "PR Gate refresh" ||
      Object.keys(refresh?.on ?? {}).join() !== "pull_request_target" ||
      JSON.stringify(refresh?.on?.pull_request_target?.types) !== JSON.stringify(["edited"]) ||
      JSON.stringify(refresh?.permissions) !== "{}" ||
      !sameObject(refresh?.concurrency, {group: "pr-gate-refresh-${{ github.event.pull_request.number }}", "cancel-in-progress": true}) ||
      Object.keys(refresh?.jobs ?? {}).join() !== "refresh" ||
      refreshJob?.if !== "github.event.changes.body" ||
      !sameObject(refreshJob?.permissions, {actions: "write", contents: "read"}) ||
      refreshStep?.run !== "node .github/scripts/pr-gate-refresh.mjs" ||
      !sameObject(refreshStep?.env, {GITHUB_TOKEN: "${{ github.token }}"})) {
    errors.push("PR Gate refresh must only rerun PR Gate for body edits with minimal permissions");
  }
  for (const [name, workflow] of Object.entries(workflows)) {
    const runName = workflow["run-name"];
    // The one fixed PR-Agent name may interpolate only the numeric comment ID.
    const safeReviewName = name === "pr-agent-review.yml" && runName === PR_AGENT_RUN_NAME;
    if (typeof runName !== "string" || !runName.includes(" | ") ||
        (!safeReviewName && /\b(?:title|body|comment|message|prompt|transcript|model_output)\b/i.test(runName)) ||
        referencedSecrets(runName).length) {
      errors.push(`${name} must use a fixed safe run-name`);
    }
    if (referencedSecrets(workflow.env).length) {
      errors.push(`${name}: Secrets require step scope`);
    }
    const events = Array.isArray(workflow.on) ? workflow.on
      : typeof workflow.on === "string" ? [workflow.on]
      : Object.keys(workflow.on ?? {});
    const privilegedPrEvents = events.includes("pull_request_target") || events.includes("issue_comment");
    for (const [jobName, job] of Object.entries(workflow.jobs ?? {})) {
      if (referencedSecrets(job.env).length) {
        errors.push(`${name}/${jobName}: Secrets require step scope`);
      }
      if (events.includes("pull_request_target") && /pull_request\.head\.(?:ref|sha)/.test(JSON.stringify(job))) {
        errors.push(`${name}/${jobName}: pull_request_target jobs must not execute PR head`);
      }
      const authorizedPrAgentGroup = name === "pr-agent-review.yml" && prAgentGroupJobs.has(jobName);
      const runnerSelector = job["runs-on"];
      const selectsGroup = Object.keys(runnerSelector ?? {}).some((key) => key.toLowerCase() === "group");
      if (!authorizedPrAgentGroup &&
          (selectsGroup || JSON.stringify(runnerSelector ?? "").toLowerCase().includes(PR_AGENT_GROUP))) {
        errors.push(`${name}/${jobName}: only the fixed PR-Agent jobs may use group selectors or target the isolated runner`);
      }
      // PR code can run on the shared ECI pool. Privileged PR jobs use fresh hosted runners
      // except for the two checked jobs explicitly bound to the isolated PR-Agent group.
      if (privilegedPrEvents && job["runs-on"] !== "ubuntu-24.04" && !authorizedPrAgentGroup) {
        errors.push(`${name}/${jobName}: privileged PR jobs must run on GitHub-hosted ubuntu-24.04`);
      }
      for (const step of job.steps ?? []) {
        if (step.uses === PR_AGENT_ACTION && !authorizedPrAgentGroup &&
            !(name === "pr-agent-review.yml" && jobName === "review")) {
          errors.push(`${name}/${jobName}: only the fixed PR-Agent jobs may use the pinned PR-Agent Action`);
        }
        const trustedProductionAction = name === "deploy-production.yml" &&
          ["plan", "apply"].includes(jobName) && step.uses === "./deploy/ack/production-action";
        const sealedLogAction = name === "production-ops.yml" && jobName === "ops" &&
          step.if === "inputs.task == 'read-log'" && step.uses === "./deploy/ack/production-action/read-log";
        if (step.uses && !FULL_SHA_ACTION.test(step.uses) && step.uses !== PR_AGENT_ACTION && !trustedProductionAction && !sealedLogAction) {
          errors.push(`${name}: third-party Actions must use a full commit SHA`);
        }
        validateStepSecrets(errors, name, jobName, step);
        if (events.includes("pull_request_target") && step.uses?.startsWith("actions/checkout@") &&
            (step.with?.ref !== "${{ github.event.repository.default_branch }}" || step.with?.["persist-credentials"] !== false)) {
          errors.push(`${name}/${jobName}: checkout must use the trusted default branch without credentials`);
        }
      }
    }
  }
  const gates = workflows["pr-gates.yml"];
  const issue = gates?.jobs?.issue;
  if (Object.keys(gates?.jobs ?? {}).join() !== "issue" ||
      Object.keys(gates?.on ?? {}).join() !== "pull_request_target" ||
      JSON.stringify(gates?.on?.pull_request_target?.types) !== JSON.stringify([
        "opened", "reopened", "synchronize", "edited", "ready_for_review",
      ]) ||
      !sameObject(gates?.concurrency, {group: "pr-gates-${{ github.event.pull_request.number }}", "cancel-in-progress": true}) ||
      issue?.name !== "Issue Gate" ||
      !sameObject(issue?.permissions, {contents: "read", issues: "read", "pull-requests": "read"}) ||
      !issue?.steps?.some((step) => step.run === "node .github/scripts/pr-gates.mjs issue" &&
        sameObject(step.env, {GITHUB_TOKEN: "${{ github.token }}"}))) {
    errors.push("PR Gates must use the Issue Gate job only");
  }
  const summary = ci?.jobs?.["pr-gate"];
  const daily = workflows["daily-gate.yml"];
  const candidate = workflows["release-admission.yml"]?.jobs?.candidate;
  const firstInstall = "${{ inputs.command == 'deploy' && inputs.slot == 'p3' && inputs.branch == 'main' && inputs.source_sha == '510c6e9f731700ef4689ea7ead376f42ce6974b6' && startsWith(needs.prepare.outputs.site_precheck, format('{0}/1/none/install/51381248649/', github.run_id)) }}";
  const uploadWhen = "${{ always() && ((inputs.first_install && success() && steps.window.outcome == 'success') || (!inputs.first_install && (inputs.target != 'p3' || steps.admit.outputs.ordinary == 'true'))) }}";
  const handoff = {CANDIDATE_RELEASE: "${{ inputs.release }}", RELEASE_TARGET: "${{ inputs.target }}",
    FIRST_INSTALL: "${{ inputs.first_install }}", FIRST_DAILY: "${{ inputs.first_daily }}"};
  const admissionEnv = {GH_TOKEN: "${{ github.token }}", ...handoff};
  if (!isDeepStrictEqual(workflows["release-admission.yml"]?.on?.workflow_call?.inputs, {
        target: {type: "string", required: true}, release: {type: "string", required: true},
        first_daily: {type: "string", default: ""}, first_install: {type: "boolean", default: false},
      }) ||
      Object.keys(candidate ?? {}).sort().join() !== "if,permissions,runs-on,steps,timeout-minutes" ||
      candidate.if !== DEPLOY_ADMISSION + " && github.ref_protected" ||
      candidate["runs-on"] !== "ubuntu-24.04" ||
      candidate["timeout-minutes"] !== "${{ inputs.first_install && 30 || 240 }}" ||
      !isDeepStrictEqual(candidate?.steps, [
        {uses: "actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1", with: {ref: "${{ github.sha }}", "persist-credentials": false}},
        {name: "Admit release from its verified manifests", id: "admit", env: admissionEnv, run: "node deploy/release/release-candidate.mjs"},
        {name: "Check first p3 upload window", id: "window", if: "success() && inputs.first_install",
          env: {...handoff, FIRST_UPLOAD_BEFORE: "${{ steps.admit.outputs.first_upload_before }}"},
          run: "node deploy/release/release-candidate.mjs upload"},
        {name: "Upload Release Candidate", id: "uploaded", if: uploadWhen, uses: "actions/upload-artifact@043fb46d1a93c77aae656e7c1c64a875d1fc6a0a",
          with: {name: "release-candidate-${{ inputs.target }}-${{ github.run_attempt }}", path: "${{ runner.temp }}/release-candidate.json", "if-no-files-found": "error"}},
        {name: "Confirm first p3 Daily ${{ inputs.first_daily }}", if: "success() && inputs.first_install",
          env: {...admissionEnv, UPLOADED_CANDIDATE_ID: "${{ steps.uploaded.outputs.artifact-id }}",
            UPLOADED_CANDIDATE_DIGEST: "${{ steps.uploaded.outputs.artifact-digest }}"},
          run: "node deploy/release/release-candidate.mjs confirm"},
      ])) errors.push("First p3 admission must retain the protected Daily binding, upload and independent readback");
  if (summary?.name !== "PR Gate" || !isDeepStrictEqual(summary?.needs, ["ci", "workload-kind", "changes", "ci-exemption", "secret-scan"]) ||
      ci?.jobs?.["secret-scan"]?.uses !== "./.github/workflows/secret-scan.yml" ||
      !sameObject(summary?.permissions, {contents: "read", issues: "read", "pull-requests": "read"}) ||
      summary?.steps[0]?.with?.ref !== "${{ github.event.repository.default_branch }}" ||
      !summary?.steps?.some((step) => step.env?.CI_RESULT === "${{ needs.ci.result }}" &&
        step.env.WORKLOAD_RESULT === "${{ needs.workload-kind.result }}" &&
        step.env.WAIVED === "${{ needs.ci-exemption.outputs.skip }}" &&
        step.run?.includes("const expected = env.WAIVED === 'true' ? 'skipped' : 'success';") &&
        step.run.includes("env.CI_RESULT !== 'success'") && step.run.includes("env.WORKLOAD_RESULT !== expected")) ||
      !daily?.on?.schedule || !daily?.on?.workflow_dispatch ||
      daily?.jobs?.gate?.permissions || !sameObject(daily?.permissions, {contents: "read"}) ||
      !daily?.jobs?.gate?.steps?.some(step => step.run?.includes('git merge-base --is-ancestor "$SOURCE_SHA" "$GITHUB_SHA"')) ||
      candidate?.steps?.[0]?.with?.ref !== "${{ github.sha }}" ||
      candidate?.steps?.[0]?.with?.["persist-credentials"] !== false ||
      !sameObject(candidate?.permissions, {actions: "write", contents: "read", "pull-requests": "read", checks: "read"}) ||
      !candidate?.steps?.some(step => step.run === "node deploy/release/release-candidate.mjs"))
    errors.push("PR and Daily Gates and release admission must validate the selected source from trusted main");
  for (const [name, origin, target] of [["deploy-production.yml", "plan", "production"], ["deploy-preview.yml", "prepare", "${{ inputs.slot || 'p1' }}"]]) {
    const gate = workflows[name]?.jobs?.candidate;
    if (gate?.uses !== "./.github/workflows/release-admission.yml" || gate?.needs !== origin ||
        (origin === "prepare" && Object.keys(gate).sort().join() !== "needs,permissions,uses,with") ||
        !isDeepStrictEqual(gate?.with, {target, release: "${{ needs." + origin + ".outputs.release }}",
          ...(origin === "prepare" && {first_daily: "${{ needs.prepare.outputs.first_daily }}", first_install: firstInstall})}))
      errors.push(name + ": release writes require admission for the resolved release");
  }
  const autoMerge = workflows["auto-merge.yml"];
  const cancellation = autoMerge?.jobs?.cancel;
  if (Object.keys(autoMerge?.jobs ?? {}).join() !== "cancel" ||
      Object.keys(autoMerge?.on ?? {}).sort().join() !== "pull_request_review,pull_request_review_comment,pull_request_target" ||
      JSON.stringify(autoMerge?.on?.pull_request_target?.types) !== JSON.stringify(["synchronize"]) ||
      JSON.stringify(autoMerge?.on?.pull_request_review?.types) !== JSON.stringify(["submitted", "edited", "dismissed"]) ||
      JSON.stringify(autoMerge?.on?.pull_request_review_comment?.types) !== JSON.stringify(["created", "edited", "deleted"]) ||
      !sameObject(autoMerge?.concurrency, {group: "auto-merge-${{ github.event.pull_request.number }}", "cancel-in-progress": true})) {
    errors.push("Auto-merge Protection events and concurrency must stay fixed");
  }
  if (!sameObject(cancellation?.permissions, {contents: "read"})) {
    errors.push("Auto-merge Protection permissions must stay minimal");
  }
  const cancellationText = JSON.stringify(cancellation ?? {});
  if (/\bgh pr merge\b|\b(?:mergePullRequest|enablePullRequestAutoMerge)\b|--admin/.test(cancellationText)) {
    errors.push("Auto-merge Protection must only cancel native auto-merge");
  }
  if (!cancellationText.includes("head.repo.full_name") || !cancellationText.includes("repository.default_branch")) {
    errors.push("Auto-merge Protection must restrict cancellation to eligible pull requests");
  }
  const cancellationStep = cancellation?.steps?.find((step) => step.name === "Cancel native auto-merge");
  if (cancellationStep?.run !== "node .github/scripts/auto-merge.mjs" ||
      !sameObject(cancellationStep?.env, {GITHUB_TOKEN: "${{ secrets.GH_TOKEN }}"})) {
    errors.push("Auto-merge Protection must use the fixed repository Secret");
  }
  const preview = workflows["prepare-preview-images.yml"];
  const sourcePlan = preview?.jobs?.plan;
  const previewBuild = preview?.jobs?.build;
  const planStepsPreview = sourcePlan?.steps ?? [];
  const buildStepsPreview = previewBuild?.steps ?? [];
  const trustedCheckout = (step) => step?.uses?.startsWith("actions/checkout@") &&
    sameObject(step.with, {ref: "${{ github.sha }}", "persist-credentials": false});
  const safeNode = (step) => step?.uses?.startsWith("actions/setup-node@") &&
    sameObject(step.with, {"node-version": 24, "package-manager-cache": false});
  const safeUpload = (step, name, path) => step?.uses?.startsWith("actions/upload-artifact@") &&
    sameObject(step.with, {name, path, "if-no-files-found": "error"});
  const browserSchemaCondition = "inputs.browser_declaration != '' && startsWith(matrix.image, 'agent-runtime-') && matrix.image != 'agent-runtime-host' && matrix.image != 'agent-runtime-codex'";
  const planInputs = preview?.on?.workflow_dispatch?.inputs ?? {};
  if (Object.keys(preview?.on ?? {}).join() !== "workflow_dispatch" ||
      preview["run-name"] !== "preview-images | ${{ inputs.slot || 'p1' }}" ||
      Object.keys(planInputs).sort().join() !== "branch,browser_declaration,parent_attempt,parent_run_id,slot,source_sha" ||
      !sameObject(planInputs.slot && { type: planInputs.slot.type, required: planInputs.slot.required, default: planInputs.slot.default, options: planInputs.slot.options },
        { type: "choice", required: true, default: "p1", options: ["p1", "p2", "p3", "p4", "p5"] }) ||
      ["branch", "source_sha"].some((name) => planInputs[name]?.type !== "string" || planInputs[name]?.required !== true) ||
      ["parent_run_id", "parent_attempt", "browser_declaration"].some((name) => planInputs[name]?.type !== "string" || (planInputs[name]?.required ?? false) !== false || planInputs[name]?.default !== undefined) ||
      !sameObject(preview?.permissions, {contents: "read"}) ||
      Object.keys(preview?.jobs ?? {}).sort().join() !== "build,plan,registry_target" ||
      [preview, sourcePlan, previewBuild].some((part) => part?.env || part?.environment || part?.defaults || part?.container || part?.services || part?.["continue-on-error"]) ||
      sourcePlan?.["runs-on"] !== "ubuntu-24.04" || !sameObject(sourcePlan?.permissions, {contents: "read", actions: "read"}) || sourcePlan?.if ||
      !sameObject(sourcePlan?.outputs, {source_sha: "${{ steps.plan.outputs.source_sha }}"}) ||
      planStepsPreview.length !== 5 || planStepsPreview[0]?.run !==
        'test "$GITHUB_REPOSITORY" = AgoraIO-Extensions/agent-infra\ntest "$GITHUB_REF" = refs/heads/main\ntest "$GITHUB_REF_PROTECTED" = true\n' ||
      !trustedCheckout(planStepsPreview[1]) || !safeNode(planStepsPreview[2]) ||
      planStepsPreview[3]?.id !== "plan" || planStepsPreview[3]?.run !== "node deploy/ack/preview-source.ts plan" ||
      !sameObject(planStepsPreview[3]?.env, {GH_TOKEN: "${{ github.token }}"}) ||
      !safeUpload(planStepsPreview[4], "preview-source-${{ github.run_attempt }}", "${{ runner.temp }}/preview-source.json") ||
      planStepsPreview.some((step, index) => (step.env && index !== 3) || step.if || step.shell || step["working-directory"] || step["continue-on-error"])) {
    errors.push("Preview source must run read-only on protected main and freeze the canonical branch source");
  }
  const registryTarget = preview?.jobs?.registry_target;
  if (!isDeepStrictEqual(registryTarget, {
    needs: "plan",
    if: "github.repository == 'AgoraIO-Extensions/agent-infra' && github.ref == 'refs/heads/main' && github.ref_protected",
    "runs-on": DEPLOY_RUNNER, environment: "preview-inputs", "timeout-minutes": 10, permissions: {"id-token": "write"},
    steps: [previewRegistryExecutor, {name: "Install kubectl", run: "bash deploy/ack/install-deploy-tools.sh kubectl"},
      {name: "Read the protected preview Registry binding", env: {
        KUBERNETES_OIDC_AUDIENCE: "${{ vars.KUBERNETES_OIDC_AUDIENCE }}",
        PREVIEW_SHA: "${{ needs.plan.outputs.source_sha }}",
      }, run: "exec node deploy/ack/preview-registry-target.ts"},
      {name: "Upload Registry target binding", uses: "actions/upload-artifact@043fb46d1a93c77aae656e7c1c64a875d1fc6a0a",
        with: {name: "preview-registry-target-${{ github.run_attempt }}", path: "${{ runner.temp }}/preview-registry-target.json", "if-no-files-found": "error"}}],
  })) errors.push("Preview Registry target authorization requires the protected source plan and inputs identity");
  if (!isDeepStrictEqual(previewBuild?.needs, ["plan", "registry_target"]) || previewBuild?.if || previewBuild?.["runs-on"] !== "ubuntu-24.04" ||
      !sameObject(previewBuild?.permissions, {contents: "read", actions: "read", packages: "write"}) ||
      !isDeepStrictEqual(previewBuild?.strategy?.matrix, {image: ["web", "platform-api", "platform-worker", "enterprise-directory-sync", "agent-runtime-host", "agent-runtime-codex", "agent-runtime-claude", "agent-runtime-opencode", "agent-runtime-pi", "custom-agent-base"]}) ||
      !sameObject(previewBuild?.concurrency, {group: "preview-image-${{ needs.plan.outputs.source_sha }}-${{ matrix.image }}", queue: "max", "cancel-in-progress": false}) ||
      buildStepsPreview.length !== 8 || !trustedCheckout(buildStepsPreview[0]) || !safeNode(buildStepsPreview[1]) ||
      !sameObject(buildStepsPreview[2], {name:"Set up pnpm for browser manifest validation", if:browserSchemaCondition, uses:"pnpm/action-setup@a7487c7e89a18df4991f7f222e4898a00d66ddda", with:{version:"11.20.0"}}) ||
      !sameObject(buildStepsPreview[3], {name:"Install trusted browser manifest schema dependencies", if:browserSchemaCondition, run:"pnpm --filter @agent-infra/contracts install --prod --frozen-lockfile --ignore-scripts"}) ||
      !buildStepsPreview[4]?.uses?.startsWith("docker/setup-buildx-action@") ||
      !sameObject(buildStepsPreview[4]?.with, {"buildkitd-flags": "--debug=false"}) ||
      buildStepsPreview[5]?.run !== "command -v skopeo >/dev/null || (sudo apt-get update -qq && sudo apt-get install -y -qq skopeo)" ||
      buildStepsPreview[6]?.run !== "node deploy/release/preview-image.ts" ||
      !sameObject(buildStepsPreview[6]?.env, {STANDARD_BROWSER_DECLARATION: "${{ inputs.browser_declaration }}", PREVIEW_IMAGE: "${{ matrix.image }}", PREVIEW_SHA: "${{ needs.plan.outputs.source_sha }}", GHCR_TOKEN: "${{ github.token }}"}) ||
      !safeUpload(buildStepsPreview[7], "preview-${{ matrix.image }}-${{ needs.plan.outputs.source_sha }}-${{ github.run_attempt }}", "${{ runner.temp }}/preview-image.json") ||
      buildStepsPreview.some((step, index) => (step.env && index !== 6) || (step.if && index !== 2 && index !== 3) || step.shell || step["working-directory"] || step["continue-on-error"])) {
    errors.push("Preview image builds must consume the verified source in isolated hosted jobs without deployment authority");
  }
  const cacheAdmission = "github.repository == 'AgoraIO-Extensions/agent-infra' && github.ref == 'refs/heads/main' && (github.event_name == 'workflow_dispatch' || (github.event.workflow_run.conclusion == 'success' && github.event.workflow_run.head_repository.full_name == github.repository))";
  const cache = workflows["ack-image-cache.yml"];
  const cacheJobs = cache?.jobs ?? {};
  if (cache?.name !== "ACK image cache plan" ||
      Object.keys(cache.on ?? {}).sort().join() !== "workflow_dispatch,workflow_run" ||
      JSON.stringify(cache.on?.workflow_run) !== JSON.stringify({workflows: ["Publish images"], types: ["completed"]}) ||
      !sameObject(cache.permissions, {contents: "read"}) ||
      Object.keys(cacheJobs).join() !== "prepare" ||
      cacheJobs.prepare?.if !== cacheAdmission ||
      cacheJobs.prepare?.environment !== "ack-image-cache" ||
      Object.keys(cache.on?.workflow_dispatch?.inputs ?? {}).sort().join() !== "publish_attempt,publish_run_id" ||
      !sameObject(cacheJobs.prepare?.permissions, {contents: "read", actions: "read"}) ||
      !sameObject(cache.concurrency, {group: "ack-image-cache-cn-hangzhou", "cancel-in-progress": false}))
    errors.push("ACK cache plan must use trusted publication validation without cloud identity");
  for (const job of Object.values(cacheJobs)) {
    for (const step of job.steps ?? []) {
      if (step.uses?.startsWith("actions/checkout@") &&
          (step.with?.ref !== "${{ github.sha }}" || step.with?.["persist-credentials"] !== false))
        errors.push("ACK cache must execute only the trusted default-branch workflow SHA");
      if (step.uses?.startsWith("aliyun/configure-aliyun-credentials-action@"))
        errors.push("ACK cache plan workflow must not acquire cloud identity");
    }
  }
  const planSteps = cacheJobs.prepare?.steps ?? [];
  const planRun = planSteps.find(step => step.run);
  const planUpload = planSteps.find(step => step.uses?.startsWith("actions/upload-artifact@"));
  if (planSteps.length !== 4 || planSteps.filter(step => step.run).length !== 1 ||
      planRun?.run !== 'node deploy/ack/image-cache-release.ts "$PUBLISH_RUN_ID" "$PUBLISH_ATTEMPT" "$RUNNER_TEMP/cache-plan.json"' ||
      !sameObject(planRun?.env, {GH_TOKEN: "${{ github.token }}", PUBLISH_RUN_ID: "${{ github.event.workflow_run.id || inputs.publish_run_id }}", PUBLISH_ATTEMPT: "${{ github.event.workflow_run.run_attempt || inputs.publish_attempt }}"}) ||
      !sameObject(planUpload?.with, {name: "ack-cache-plan-${{ github.run_attempt }}", path: "${{ runner.temp }}/cache-plan.json", "if-no-files-found": "error"}))
    errors.push("ACK cache plan must validate the publication and upload only the immutable plan");
  const mirror = workflows["mirror-images.yml"];
  const mirrorJobs = mirror?.jobs ?? {};
  const mirrorSteps = mirrorJobs.mirror?.steps ?? [];
  const mirrorPlan = mirrorSteps.find((step) => step.name === "Plan manifests from the exact publication");
  const mirrorCopy = mirrorSteps.find((step) => step.name === MIRROR_COPY_STEP.name);
  const mirrorSetup = [
    {...TRUSTED_EXECUTOR_BOOTSTRAP, name: "Download trusted mirror code", "timeout-minutes": mirrorMinutes.source, run: TRUSTED_EXECUTOR_BOOTSTRAP.run.replace("set -euo pipefail\n", "set -euo pipefail\ntrap 'echo MIRROR_SOURCE_DOWNLOAD_FAILED >&2' ERR\n")},
    {name: "Install mirror tools", "timeout-minutes": mirrorMinutes.tools, run: "bash .github/scripts/install-mirror-tools.sh"},
  ];
  if (!isDeepStrictEqual(mirrorSteps, [...mirrorSetup, MIRROR_PLAN_STEP, MIRROR_COPY_STEP,
    {"name":"Upload mirror receipt","timeout-minutes":mirrorMinutes.upload,"if":"${{ always() }}","uses":"actions/upload-artifact@043fb46d1a93c77aae656e7c1c64a875d1fc6a0a","with":{"name":"mirror-receipt-${{ github.run_attempt }}","path":"${{ runner.temp }}/mirror-receipt.json","if-no-files-found":"error"}}]))
    errors.push("Mirror images must use the verified main archive and pinned tool installer and upload the attempt receipt");
  if (mirror?.name !== "Mirror images" ||
      Object.keys(mirror.on ?? {}).sort().join() !== "workflow_dispatch,workflow_run" ||
      JSON.stringify(mirror.on?.workflow_run) !== JSON.stringify({workflows: ["Publish images", "Prepare preview images"], types: ["completed"]}) ||
      Object.keys(mirror.on?.workflow_dispatch?.inputs ?? {}).sort().join() !== "publish_attempt,publish_run_id,references,reuse_from,reuse_layer,source_mode" ||
      !["reuse_from", "reuse_layer"].every(name => validOptionalMirrorString(mirror.on?.workflow_dispatch?.inputs?.[name])) ||
      !validMirrorSourceModeInput(mirror.on?.workflow_dispatch?.inputs?.source_mode) ||
      !sameObject(mirror.permissions, {contents: "read"}) ||
      !sameObject(mirror.concurrency, {group: "${{ github.event_name == 'workflow_dispatch' && format('mirror-manual-{0}', github.run_id) || github.event.workflow.path == '.github/workflows/publish-images.yml' && 'mirror-images' || format('mirror-preview-{0}', github.event.workflow_run.id) }}", "cancel-in-progress": false}) ||
      Object.keys(mirrorJobs).join() !== "mirror" || mirrorJobs.mirror?.needs ||
      mirrorJobs.mirror?.if !== "github.repository == 'AgoraIO-Extensions/agent-infra' && github.ref == 'refs/heads/main' && (github.event_name == 'workflow_dispatch' || (github.event.workflow_run.conclusion == 'success' && github.event.workflow_run.head_repository.full_name == github.repository && github.event.workflow.id == github.event.workflow_run.workflow_id && (github.event.workflow.path == '.github/workflows/publish-images.yml' || (github.event.workflow.path == '.github/workflows/prepare-preview-images.yml' && github.event.workflow_run.event == 'workflow_dispatch' && github.event.workflow_run.head_branch == 'main'))))" ||
      mirrorJobs.mirror?.["runs-on"] !== "agent-infra-mirror" || mirrorJobs.mirror?.["timeout-minutes"] !== mirrorMinutes.job ||
      mirrorJobs.mirror?.environment !== "internal-registry-mirror" ||
      !sameObject(mirrorJobs.mirror?.concurrency, {group: "${{ (github.event.workflow.path == '.github/workflows/prepare-preview-images.yml' || inputs.publish_run_id != '') && 'registry-preview-p1' || format('registry-publication-{0}', github.run_id) }}", queue: "max", "cancel-in-progress": false}) ||
      !sameObject(mirrorJobs.mirror?.permissions, {contents: "read", actions: "read", packages: "read"}) ||
      mirrorPlan?.run !== 'node deploy/release/image-mirror.ts plan "$RUNNER_TEMP/mirror-plan.json"' ||
      referencedSecrets(mirrorPlan).length ||
      mirrorCopy?.run !== MIRROR_COPY_STEP.run ||
      mirrorSteps.filter((step) => referencedSecrets(step).length).length !== 1)
    errors.push("Mirror images must copy only trusted publications with step-scoped registry credentials");
  for (const step of mirrorSteps) {
    if (step.uses?.startsWith("actions/checkout@") &&
        (step.with?.ref !== "${{ github.sha }}" || step.with?.["persist-credentials"] !== false))
      errors.push("Mirror images must execute only the trusted default-branch workflow SHA");
    if (/kubeconfig|aliyun|kubectl/iu.test(JSON.stringify(step)))
      errors.push("Mirror images must not acquire cluster or cloud identity");
  }
  const sourceCheck = workflows["check-mirror-sources.yml"];
  const sourceInputs = sourceCheck?.on?.workflow_dispatch?.inputs;
  const sourceCheckSteps = [
    ...mirrorSetup,
    {
      name: "Verify producer and select approved image", "timeout-minutes": mirrorMinutes.plan,
      env: {
        GH_TOKEN: "${{ github.token }}",
        PUBLISH_RUN_ID: "${{ inputs.publish_run_id }}",
        PUBLISH_ATTEMPT: "${{ inputs.publish_attempt }}",
        SOURCE_CHECK_IMAGE: "${{ inputs.image }}",
        SOURCE_CHECK_OBJECTS: "${{ inputs.objects }}",
        MIRROR_SOURCE_MODE: "${{ inputs.source_mode }}",
      },
      run: 'node deploy/release/image-mirror-source-check.ts admit "$RUNNER_TEMP/mirror-source-selection.json"',
    },
    MIRROR_SOURCE_CHECK_STEP,
    {
      name: "Upload source check result", "timeout-minutes": mirrorMinutes.upload,
      if: "${{ always() && (steps.source_check.outcome == 'success' || steps.source_check.outcome == 'failure' || steps.source_check.outcome == 'cancelled') }}",
      uses: "actions/upload-artifact@043fb46d1a93c77aae656e7c1c64a875d1fc6a0a",
      with: {
        name: "mirror-source-check-${{ github.run_attempt }}",
        path: "${{ runner.temp }}/mirror-source-check.json",
        "if-no-files-found": "error",
      },
    },
  ];
  if (!sameObjectKeys(sourceCheck, ["name", "run-name", "on", "permissions", "jobs"]) ||
      sourceCheck?.name !== "Check approved mirror sources" || sourceCheck?.["run-name"] !== "main | check-mirror-sources" ||
      !sameObjectKeys(sourceCheck?.on, ["workflow_dispatch"]) ||
      !sameObjectKeys(sourceCheck?.on?.workflow_dispatch, ["inputs"]) ||
      !sameObjectKeys(sourceInputs, ["publish_run_id", "publish_attempt", "image", "objects", "source_mode"]) ||
      !Object.entries(sourceInputs).every(([name, value]) => name === "source_mode"
        ? validMirrorSourceModeInput(value)
        : value.type === "string" && value.required === (name !== "objects")) ||
      !sameObject(sourceCheck?.permissions, {contents: "read"}) ||
      !isDeepStrictEqual(sourceCheck?.jobs, { check: {
        if: "github.repository == 'AgoraIO-Extensions/agent-infra' && github.event_name == 'workflow_dispatch' && github.ref == 'refs/heads/main' && github.ref_protected && github.workflow_ref == 'AgoraIO-Extensions/agent-infra/.github/workflows/check-mirror-sources.yml@refs/heads/main'",
        "runs-on": "agent-infra-mirror", environment: "internal-registry-mirror", "timeout-minutes": 90,
        permissions: {contents: "read", actions: "read", packages: "read"}, steps: sourceCheckSteps,
      }}))
    errors.push("Mirror source checks require protected main, the fixed read-only entry, and their own result artifact");
  validatePilotWorkflow(errors, workflows[pilotWorkflow]);
  validateDeployProduction(errors, workflows);
  const publish = workflows["publish-images.yml"];
  if (publish?.name !== "Publish images" ||
      !sameObject(publish?.permissions, { contents: "read", packages: "write" }) ||
      !publish?.jobs?.infrastructure || !publish?.jobs?.["infrastructure-index"] ||
      !publish?.jobs?.platform || !publish?.jobs?.["platform-index"]) {
    errors.push("Publish images must keep the GHCR jobs and minimal package permissions");
  }
  const templates = publish?.jobs?.infrastructure;
  const templateBuild = templates?.steps?.find((step) => step.run?.includes("--images="));
  const builders = ["infrastructure", "platform", "own-entry-fixture"];
  if (!sameObjectKeys(publish?.jobs, [...builders, "infrastructure-index", "platform-index"]) ||
      builders.some(name => {
        const job = publish?.jobs?.[name];
        const steps = job?.steps?.filter(step => step.run?.includes("build-images.mjs"));
        return job?.["runs-on"] !== "ubuntu-24.04" || job.strategy !== undefined ||
          steps?.length !== 1 || steps[0].env?.PLATFORM !== "linux/amd64" ||
          /\bPLATFORM=|--platform\b/u.test(steps[0].run);
      }))
    errors.push("Publish images must build standard templates and all other images only for linux/amd64");
  const templateReceipts = "template-images-amd64-${{ env.RELEASE_SOURCE_SHA }}-${{ github.run_attempt }}";
  const templateIndexSteps = publish?.jobs?.["infrastructure-index"]?.steps ?? [];
  const templateDownload = templateIndexSteps.find(step => step.uses?.startsWith("actions/download-artifact@"));
  const templateUpload = templateIndexSteps.find(step => step.uses?.startsWith("actions/upload-artifact@"));
  if (templates?.steps?.find(step => step.uses?.startsWith("actions/upload-artifact@"))?.with?.name !== templateReceipts ||
      templateDownload?.with?.pattern !== templateReceipts || templateDownload?.with?.["run-id"] !== undefined ||
      templateUpload?.with?.name !== "published-indexes-${{ env.RELEASE_SOURCE_SHA }}-${{ github.run_attempt }}" ||
      templateUpload?.with?.path !== "${{ runner.temp }}/published-indexes.jsonl" ||
      templateUpload?.with?.["if-no-files-found"] !== "error" || templateUpload?.if !== undefined)
    errors.push("Publish images must retain attempt-bound amd64 Template receipts");
  const dispatchInputs = publish?.on?.workflow_dispatch?.inputs;
  const smokeInput = dispatchInputs?.smoke;
  const fullReleaseInput = dispatchInputs?.full_release;
  const sourceShaInput = dispatchInputs?.source_sha;
  const sourceRef = "${{ github.event_name == 'workflow_dispatch' && inputs.full_release && inputs.source_sha || github.sha }}";
  const sourceSha = "${{ github.event_name == 'workflow_dispatch' && inputs.full_release && inputs.source_sha || github.sha }}";
  const sourceCheckouts = Object.values(publish?.jobs ?? {})
    .flatMap((job) => (job.steps ?? []).filter((step) => step.uses?.startsWith("actions/checkout@")));
  if (publish?.on?.push?.branches ||
      publish?.env?.RELEASE_SOURCE_SHA !== sourceSha ||
      publish?.env?.IMAGE_TAG !== "${{ github.event_name == 'workflow_dispatch' && (inputs.smoke || inputs.browser_declaration != '') && format('smoke-{0}-{1}', github.run_id, github.run_attempt) || github.event_name == 'workflow_dispatch' && inputs.full_release && format('release-{0}', inputs.source_sha) || github.ref_name }}" ||
      fullReleaseInput?.type !== "boolean" ||
      fullReleaseInput?.default !== false ||
      sourceShaInput?.type !== "string" ||
      sourceShaInput?.default !== "" ||
      Object.hasOwn(dispatchInputs ?? {}, "publish_platform") ||
      !String(templates?.if ?? "").includes("inputs.full_release == true") ||
      !String(publish?.jobs?.platform?.if ?? "").includes("inputs.full_release == true") ||
      !sameObject(publish?.concurrency, {group: "publish-images-${{ github.event_name == 'workflow_dispatch' && inputs.full_release && inputs.source_sha || github.sha }}", "cancel-in-progress": false}) ||
      sourceCheckouts.some((step) => step.with?.ref !== sourceRef) ||
      !JSON.stringify(publish?.jobs?.["infrastructure-index"] ?? {}).includes("$RELEASE_SOURCE_SHA") ||
      !JSON.stringify(publish?.jobs?.["platform-index"] ?? {}).includes("$RELEASE_SOURCE_SHA")) {
    errors.push("Publish images must use one source-bound full release dispatch");
  }
  if (!templateBuild?.run?.includes("--images=codex,claude,opencode,pi") ||
      !templateBuild?.run?.includes("--custom-base-image") ||
      smokeInput?.type !== "boolean" ||
      smokeInput?.default !== false ||
      !publish?.jobs?.["infrastructure-index"]?.steps?.some((step) => step.run?.includes("published-indexes.jsonl")) ||
      Object.values(publish?.jobs ?? {}).some((job) => (job.steps ?? []).some((step) =>
        step.uses?.startsWith("actions/setup-node@") &&
        step.uses !== "actions/setup-node@820762786026740c76f36085b0efc47a31fe5020"))) {
    errors.push("Publish images must publish standard templates with stable main tags and valid native build setup");
  }
  const adapterBuild = templates?.steps?.find((step) => step.run?.includes("--images=agentsAnywhereAdapter"));
  const adapterIndexBuild = publish?.jobs?.["infrastructure-index"]?.steps?.find((step) => step.run?.includes("agents-anywhere-adapter"));
  if (!adapterBuild || !adapterIndexBuild)
    errors.push("Publish images must include the Agents Anywhere Adapter in the source-bound Infrastructure publication");
  const receiverIndex = publish?.jobs?.["infrastructure-index"]?.steps?.find((step) => step.run?.includes("ack-4438-receiver"));
  if (!templateBuild?.run?.includes("--images=ack4438Receiver") || !receiverIndex?.run?.includes("ack-4438-receiver.json"))
    errors.push("Publish images must include the fixed ACK receiver in source-bound Infrastructure publication");
  const platformUpload = publish?.jobs?.platform?.steps?.find((step) => step.uses?.startsWith("actions/upload-artifact@"));
  const platformIndexSteps = publish?.jobs?.["platform-index"]?.steps ?? [];
  const platformDownload = platformIndexSteps.find((step) => step.uses?.startsWith("actions/download-artifact@"));
  const platformIndexUpload = platformIndexSteps.find((step) => step.uses?.startsWith("actions/upload-artifact@"));
  if ([templates, publish?.jobs?.platform].some((job) =>
      job?.steps?.[0]?.name !== "Validate release source" ||
      !sameObject(job?.steps?.[0]?.env, {
        FULL_RELEASE: "${{ inputs.full_release }}", INPUT_SOURCE_SHA: "${{ inputs.source_sha }}",
      })) ||
      platformUpload?.with?.name !== "platform-images-amd64-${{ env.RELEASE_SOURCE_SHA }}-${{ github.run_attempt }}" ||
      platformDownload?.with?.pattern !== "platform-images-amd64-${{ env.RELEASE_SOURCE_SHA }}-${{ github.run_attempt }}" ||
      platformDownload?.with?.["run-id"] !== undefined ||
      platformIndexUpload?.with?.name !== "published-platform-indexes-${{ env.RELEASE_SOURCE_SHA }}-${{ github.run_attempt }}" ||
      platformIndexUpload?.with?.path !== "${{ runner.temp }}/published-platform-indexes.jsonl" ||
      platformIndexUpload?.with?.["if-no-files-found"] !== "error" ||
      platformIndexUpload?.if !== undefined) {
    errors.push("Publish images must retain raw source validation and attempt-bound Platform receipts");
  }
  // This dispatch grants package write authority to exactly one source-bound producer.
  const signedEntry = workflows["publish-signed-own-entry.yml"];
  const signedJob = signedEntry?.jobs?.["own-entry-fixture"];
  const promotionJob = signedEntry?.jobs?.["promote-existing"];
  const promotionSteps = promotionJob?.steps ?? [];
  const promotionStepNames = promotionSteps.map((step) => step.name).join(",");
  const promotionRunText = JSON.stringify(promotionJob ?? {});
  const promotionCheckout = promotionSteps[1];
  const promotionSourceGuard = promotionSteps[2];
  const promotionOriginEvidence = promotionSteps[5];
  const promotionJobValid =
    promotionJob?.if === "github.ref == 'refs/heads/main' && inputs.promote_existing" &&
    promotionJob?.name === "Promote verified signed entry (linux/amd64)" &&
    promotionJob?.["runs-on"] === "ubuntu-24.04" &&
    promotionJob?.["timeout-minutes"] === 15 &&
    sameObject(promotionJob?.permissions, {contents: "read", packages: "write", actions: "read"}) &&
    promotionCheckout?.with?.ref === "${{ github.sha }}" &&
    String(promotionSourceGuard?.run ?? "").includes('git merge-base --is-ancestor "$RELEASE_SOURCE_SHA" origin/main') &&
    String(promotionOriginEvidence?.run ?? "").includes("gh run view") &&
    String(promotionOriginEvidence?.run ?? "").includes("validateOriginRun(metadata, process.env.ORIGIN_RUN_ID, attempt)") &&
    String(promotionOriginEvidence?.run ?? "").includes("gh run download") &&
    promotionStepNames === "Validate promotion inputs,Checkout workflow source,Verify merged workflow and fixture sources,Set up Node.js,Verify promotion guards,Read official origin evidence,Set up Buildx,Log in to GHCR,Promote unchanged artifact,Preserve promotion receipt or unknown-copy intent" &&
    promotionRunText.includes("origin_run_id") &&
    promotionRunText.includes("signed-own-entry-amd64-${RELEASE_SOURCE_SHA}-${ORIGIN_ATTEMPT}") &&
    promotionRunText.includes("PROMOTION_ORIGIN_RUN_ID") &&
    promotionRunText.includes("PROMOTION_ORIGIN_ATTEMPT_FILE");
  const signedSteps = [
    {"name":"Validate release source","env":{"INPUT_SOURCE_SHA":"${{ inputs.source_sha }}"},"run":"if [[ ! \"$INPUT_SOURCE_SHA\" =~ ^[0-9a-f]{40}$ ]]; then\n  echo \"own-entry fixture requires a 40-hex source_sha\" >&2\n  exit 1\nfi\n"},
    {"name":"Checkout source","uses":"actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1","with":{"fetch-depth":0,"persist-credentials":false,"ref":"${{ inputs.source_sha }}"}},
    {"name":"Verify merged source","run":"test \"$(git rev-parse HEAD)\" = \"$RELEASE_SOURCE_SHA\"\ngit merge-base --is-ancestor \"$RELEASE_SOURCE_SHA\" origin/main\n"},
    {"name":"Set up Node.js","uses":"actions/setup-node@820762786026740c76f36085b0efc47a31fe5020","with":{"node-version":24}},
    {"name":"Set up fixture package manager","uses":"pnpm/action-setup@a7487c7e89a18df4991f7f222e4898a00d66ddda","with":{"version":"11.20.0"}},
    {"name":"Install fixture build and test dependencies","run":"pnpm install --filter agent-infra... --frozen-lockfile --ignore-scripts"},
    {"name":"Verify snapshot business fixture","run":"node --test tests/signed-own-entry.test.mjs tests/signed-own-entry-protocols.test.mjs tests/snapshot-business.test.mjs"},
    {"name":"Set up Docker OCI image store","uses":"docker/setup-docker-action@7ec28a010822b4626af4874f9448a4b05ac6f3e5","with":{"daemon-config":"{\"features\":{\"containerd-snapshotter\":true,\"cdi\":false}}\n"}},
    {"name":"Set up Buildx","uses":"docker/setup-buildx-action@8d2750c68a42422c14e847fe6c8ac0403b4cbd6f","with":{"driver":"docker"}},
    {"name":"Log in to GHCR","env":{"GHCR_TOKEN":"${{ github.token }}"},"run":"echo \"$GHCR_TOKEN\" | docker login ghcr.io --username github-actions --password-stdin"},
    {"name":"Build and publish the signed entry","env":{"PLATFORM":"linux/amd64"},"run":"test \"$(git rev-parse HEAD)\" = \"$RELEASE_SOURCE_SHA\"\nnode deploy/release/build-images.mjs \"$RUNNER_TEMP/signed-own-entry.json\" --images=signedOwnEntry\n"},
    {"name":"Upload signed entry receipt","uses":"actions/upload-artifact@043fb46d1a93c77aae656e7c1c64a875d1fc6a0a","with":{"if-no-files-found":"error","name":"signed-own-entry-amd64-${{ env.RELEASE_SOURCE_SHA }}-${{ github.run_attempt }}","path":"${{ runner.temp }}/signed-own-entry.json"}},
  ];
  if (Object.keys(signedEntry ?? {}).sort().join() !== "concurrency,env,jobs,name,on,permissions,run-name" ||
      signedEntry?.name !== "Publish signed own entry" ||
      signedEntry?.["run-name"] !== "${{ github.event_name }} | publish-signed-own-entry | ${{ inputs.source_sha }}" ||
      Object.keys(signedEntry?.on ?? {}).join() !== "workflow_dispatch" ||
      Object.keys(signedEntry?.on?.workflow_dispatch ?? {}).join() !== "inputs" ||
      Object.keys(signedEntry?.on?.workflow_dispatch?.inputs ?? {}).sort().join() !== "origin_run_id,promote_existing,source_sha" ||
      !sameObject(signedEntry?.on?.workflow_dispatch?.inputs?.source_sha, {
        description: "Exact merged 40-hex commit to publish", required: true, type: "string",
      }) ||
      !sameObject(signedEntry?.on?.workflow_dispatch?.inputs?.promote_existing, {description: "Promote the verified fixture from this workflow to the admitted repository", required: false, type: "boolean", default: false}) ||
      !promotionJobValid ||
      !sameObject(signedEntry?.permissions, {contents: "read", packages: "write"}) ||
      !sameObject(signedEntry?.concurrency, {group: "publish-images-${{ inputs.source_sha }}", "cancel-in-progress": false}) ||
      !sameObject(signedEntry?.env, {
        IMAGE_REPOSITORY_PREFIX: "ghcr.io/agoraio-extensions/agent-infra",
        RELEASE_SOURCE_SHA: "${{ inputs.source_sha }}",
        IMAGE_TAG: "${{ format('release-{0}', inputs.source_sha) }}",
      }) ||
      Object.keys(signedEntry?.jobs ?? {}).sort().join() !== "own-entry-fixture,promote-existing" ||
      !sameObject(signedJob, {
        name: "Signed own-entry fixture (linux/amd64)",
        if: "github.ref == 'refs/heads/main' && !inputs.promote_existing",
        "runs-on": "ubuntu-24.04", "timeout-minutes": 30, steps: signedSteps,
      })) {
    errors.push("Signed own entry must retain the single-image source-guarded dispatch and minimal permissions");
  }
  return errors;
}

async function main() {
  const directory = path.resolve(".github/workflows");
  const names = (await fs.readdir(directory)).filter((name) => /\.ya?ml$/.test(name));
  const workflows = Object.fromEntries(await Promise.all(names.map(async (name) => [
    name, YAML.parse(await fs.readFile(path.join(directory, name), "utf8")),
  ])));
  const errors = validateWorkflowDocuments(workflows);
  if (errors.length) throw new Error(errors.join("\n"));
  console.log(`Workflow policy: ${names.length} files valid`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
