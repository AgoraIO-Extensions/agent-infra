import assert from "node:assert/strict";
import { execFile, execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import YAML from "yaml";

import {
  validateWorkflowDocuments,
} from "./verify-workflow-policy.mjs";

const workflowDirectory = path.resolve(".github/workflows");

async function actualWorkflows() {
  const names = (await fs.readdir(workflowDirectory)).filter((name) => /\.ya?ml$/.test(name));
  return Object.fromEntries(
    await Promise.all(
      names.map(async (name) => [
        name,
        YAML.parse(await fs.readFile(path.join(workflowDirectory, name), "utf8")),
      ]),
    ),
  );
}

test("accepts the complete trusted workflow set", async () => {
  assert.deepEqual(validateWorkflowDocuments(await actualWorkflows()), []);
});

test("production baseline confirmation is opt-in and bound to the same protected Plan and Apply inputs", async () => {
  const source = await actualWorkflows();
  for (const mutate of [
    (workflow) => { workflow.on.workflow_dispatch.inputs.baseline_confirmation.default = "observe"; },
    (workflow) => { workflow.jobs.plan.steps.find((step) => step.name === "Plan").env.DEPLOY_BASELINE_CONFIRMATION = "${{ inputs.version }}"; },
    (workflow) => { delete workflow.jobs.apply.steps.find((step) => step.name === "Apply").env.DEPLOY_BASELINE_CONFIRMATION; },
  ]) {
    const workflows = structuredClone(source);
    mutate(workflows["deploy-production.yml"]);
    assert.ok(validateWorkflowDocuments(workflows).some((error) => error.startsWith("Deploy production")));
  }
});

test("preview builds require main admission, verified SHA, and isolated permissions", async () => {
  const original = await actualWorkflows();
  for (const mutate of [
    (w) => { w.on.push = {}; },
    (w) => { w.jobs.plan.steps[1].with.ref = "${{ inputs.source_sha }}"; },
    (w) => { w.jobs.plan.steps[0]["continue-on-error"] = true; },
    (w) => { w.on.workflow_dispatch.inputs.parent_run_id.required = true; },
    (w) => { w.on.workflow_dispatch.inputs.parent_attempt.default = "1"; },
    (w) => { w.jobs.plan.permissions.actions = "write"; },
    (w) => { w.jobs.plan.steps[0].env = w.jobs.plan.steps[3].env; },
    (w) => { delete w.jobs.plan.steps[3].env; },
    (w) => { delete w.jobs.build.needs; },
    (w) => { w.jobs.build.steps[3].run = "true"; },
    (w) => { delete w.jobs.build.steps[6].env.STANDARD_BROWSER_DECLARATION; },
    (w) => { w.jobs.build.steps[6].env.PREVIEW_SHA = "${{ inputs.source_sha }}"; },
    (w) => { w.jobs.build.steps[6]["working-directory"] = "candidate"; },
    (w) => { w.jobs.build.permissions["id-token"] = "write"; },
    (w) => { w.jobs.build.environment = "production"; },
    (w) => { w.jobs.build["runs-on"] = "agent-infra-deploy"; },
  ]) {
    const workflows = structuredClone(original);
    mutate(workflows["prepare-preview-images.yml"]);
    assert.ok(validateWorkflowDocuments(workflows).some((error) => error.startsWith("Preview ")));
  }
});

test("preview image builds serialize on source and image and retain pending slots", async () => {
  const workflows = await actualWorkflows();
  const concurrency = workflows["prepare-preview-images.yml"].jobs.build.concurrency;
  assert.deepEqual(concurrency, {
    group: "preview-image-${{ needs.plan.outputs.source_sha }}-${{ matrix.image }}",
    queue: "max",
    "cancel-in-progress": false,
  });
  delete concurrency.queue;
  assert(validateWorkflowDocuments(workflows).some((error) => error.startsWith("Preview ")));
});

test("native gates reject dispatch, extra jobs, and expanded permissions", async () => {
  for (const mutate of [
    (workflow) => { workflow.on.repository_dispatch = { types: ["pr-gates"] }; },
    (workflow) => { workflow.jobs.publisher = { steps: [] }; },
    (workflow) => { workflow.jobs.issue.permissions.checks = "write"; },
  ]) {
    const workflows = await actualWorkflows();
    mutate(workflows["pr-gates.yml"]);
    assert.ok(validateWorkflowDocuments(workflows).some((error) => error.includes("Issue Gate job only")));
  }
});

test("publishes repository validation through the CI workflow and check", async () => {
  const workflows = await actualWorkflows();
  assert.equal(workflows["ci.yml"]?.name, "CI");
  assert.deepEqual(validateWorkflowDocuments(workflows), []);
  assert.equal(workflows["docs-ci.yml"], undefined);

  workflows["ci.yml"].jobs.ci.name = "Docs CI";
  assert.ok(
    validateWorkflowDocuments(workflows).some((error) =>
      error.includes("CI workflow and required check"),
    ),
  );
});

test("requires safe machine-parseable run names for every workflow", async () => {
  const workflows = await actualWorkflows();
  assert.ok(Object.hasOwn(workflows, "deploy-preview.yml"));
  assert.deepEqual(validateWorkflowDocuments(workflows), []);
  assert.ok(
    Object.values(workflows).every(
      (workflow) =>
        typeof workflow["run-name"] === "string" &&
        workflow["run-name"].length > 0,
    ),
  );

  delete workflows["ci.yml"]["run-name"];
  assert.ok(
    validateWorkflowDocuments(workflows).some((error) =>
      error.includes("safe run-name"),
    ),
  );
});

test("rejects untrusted text and Secrets in workflow run names", async () => {
  for (const unsafe of [
    "${{ github.event.issue.title }}",
    "${{ github.event.issue.body }}",
    "${{ github.event.comment.body }}",
    "${{ github.event.head_commit.message }}",
    "${{ secrets.WECOM_BOT_WEBHOOK_URL }}",
  ]) {
    const workflows = await actualWorkflows();
    workflows["ci.yml"]["run-name"] = unsafe;
    assert.ok(
      validateWorkflowDocuments(workflows).some((error) =>
        error.includes("safe run-name"),
      ),
      unsafe,
    );
  }
});

test("keeps the Connection E2E token only in its fixed conformance step", async () => {
	const workflows = await actualWorkflows();
	workflows["ci.yml"].jobs.ci.steps[0].env = {
		CONNECTION_E2E_TOKEN: "${{ secrets.CONNECTION_E2E_TOKEN }}",
	};
	assert.ok(
		validateWorkflowDocuments(workflows).some((error) =>
			error.includes("CONNECTION_E2E_TOKEN"),
		),
	);
});

test("rejects floating third-party Action references", async () => {
  const workflows = await actualWorkflows();
  workflows["ci.yml"].jobs.ci.steps[0].uses = "actions/checkout@main";
  assert.ok(
    validateWorkflowDocuments(workflows).some((error) => error.includes("full commit SHA")),
  );
});


test("requires the isolated PR-Agent jobs alongside the hosted default", async () => {
  const workflows = await actualWorkflows();
  const { jobs } = workflows["pr-agent-review.yml"];
  assert.equal(jobs.review["runs-on"], "ubuntu-24.04");
  assert.equal(typeof jobs["review-isolated"]?.["runs-on"]?.group, "string");
  assert.deepEqual(jobs["verify-isolated"]?.permissions, {});
  delete jobs["review-isolated"];
  delete jobs["verify-isolated"];
  assert.ok(validateWorkflowDocuments(workflows).some((error) => error.startsWith("PR-Agent workflow")));
});

test("rejects unauthorized PR-Agent runner selectors", async () => {
  const source = await actualWorkflows();
  for (const [workflowName, jobName, runsOn, expected] of [
    ["pr-agent-review.yml", "review", "self-hosted", "PR-Agent workflow/review:"],
    ["pr-agent-review.yml", "review-isolated", "agent-infra-pr-review", "PR-Agent workflow/review-isolated:"],
    ["pr-agent-review.yml", "review-isolated", {group: "ack-eci"}, "PR-Agent workflow/review-isolated:"],
    ["pr-agent-review.yml", "review-isolated", {group: "${{ vars.RUNNER_GROUP }}"}, "PR-Agent workflow/review-isolated:"],
    ["pr-gates.yml", "issue", "ack-eci", "must run on GitHub-hosted"],
    ["pr-gate-refresh.yml", "refresh", {group: "agent-infra-pr-review"}, "only the fixed PR-Agent jobs"],
    ["ci.yml", "ci", {group: "${{ vars.RUNNER_GROUP }}"}, "only the fixed PR-Agent jobs"],
    ["ci.yml", "ci", {group: "unapproved-ci-group", labels: "ubuntu-24.04"}, "only the fixed PR-Agent jobs"],
    ["ci.yml", "ci", "${{ vars.ENABLED && 'AGENT-INFRA-PR-REVIEW' || 'ubuntu-24.04' }}", "only the fixed PR-Agent jobs"],
  ]) {
    const workflows = structuredClone(source);
    workflows[workflowName].jobs[jobName]["runs-on"] = runsOn;
    assert.ok(validateWorkflowDocuments(workflows).some((error) => error.includes(expected)), workflowName + "/" + jobName);
  }
});

test("keeps privileged PR jobs hosted with shorthand event declarations", async () => {
  const workflows = await actualWorkflows();
  workflows["ci-waiver.yml"].on = ["pull_request_target"];
  workflows["ci-waiver.yml"].jobs.rerun["runs-on"] = "ack-eci";
  assert.ok(validateWorkflowDocuments(workflows).some((error) =>
    error.startsWith("ci-waiver.yml/rerun: privileged PR jobs must run on GitHub-hosted"),
  ));
});

test("rejects changes to PR-Agent source, event and credential boundaries", async () => {
  const source = await actualWorkflows();
  for (const [name, mutate] of [
    ["broader triggers", (w) => { w.on.pull_request_target.types.push("synchronize"); }],
    ["dispatch inputs", (w) => { w.on.workflow_dispatch = { inputs: { ref: { type: "string" } } }; }],
    ["enable by default", (w) => { w.jobs["review-isolated"].if = w.jobs["review-isolated"].if.replace("== '1'", "!= '0'"); }],
    ["untrusted workflow ref", (w) => { w.jobs["review-isolated"].if = w.jobs["review-isolated"].if.replace("pr-agent-review.yml@refs/heads/main", "pr-agent-review.yml@refs/heads/other"); }],
    ["unprotected ref", (w) => { w.jobs["verify-isolated"].if = w.jobs["verify-isolated"].if.replace("github.ref_protected == true && ", ""); }],
    ["new review sender", (w) => { w.jobs["review-isolated"].if = w.jobs["review-isolated"].if.replace('"COLLABORATOR"', '"CONTRIBUTOR"'); }],
    ["new review command", (w) => { w.jobs["review-isolated"].if = w.jobs["review-isolated"].if.replace("'/review'", "'/review all'"); }],
    ["double review", (w) => { w.jobs.review.if = w.jobs.review.if.replace(/&&\s*!\(/, "&& ("); }],
    ["PR checkout", (w) => { w.jobs["review-isolated"].steps.push({ uses: "actions/checkout@0000000000000000000000000000000000000000" }); }],
    ["PR settings", (w) => { w.jobs.review.steps[0].env.CONFIG__USE_REPO_SETTINGS_FILE = "true"; }],
    ["unpinned job container", (w) => { w.jobs["review-isolated"].container.image = "pragent/pr-agent:github_action"; }],
    ["review skips event sync", (w) => { w.jobs["review-isolated"].steps.shift(); }],
    ["probe checks before event sync", (w) => { w.jobs["verify-isolated"].steps.reverse(); }],
    ["ignorable event check", (w) => { w.jobs["review-isolated"].steps[0]["continue-on-error"] = true; }],
    ["probe checks only the entrypoint", (w) => { w.jobs["verify-isolated"].steps.at(-1).with.args = "-x /entrypoint.sh"; }],
    ["unexpected Docker entrypoint", (w) => { w.jobs["review-isolated"].steps.at(-1).with.entrypoint = "/bin/bash"; }],
    ["expanded review token", (w) => { w.jobs["review-isolated"].permissions.actions = "write"; }],
    ["probe write access", (w) => { w.jobs["verify-isolated"].permissions["pull-requests"] = "write"; }],
    ["probe Secret", (w) => { w.jobs["verify-isolated"].steps[1].env = { OPENAI_KEY: "${{ secrets.PR_AGENT_API_KEY }}" }; }],
    ["probe review entrypoint", (w) => { w.jobs["verify-isolated"].steps[1].with.entrypoint = "/entrypoint.sh"; }],
  ]) {
    const workflows = structuredClone(source);
    mutate(workflows["pr-agent-review.yml"]);
    assert.ok(validateWorkflowDocuments(workflows).some((error) => error.startsWith("PR-Agent workflow")), name);
  }
});

test("pins the image tokenizer cache to the isolated PR-Agent review job", async () => {
  const source = await actualWorkflows();
  const name = "pr-agent-review.yml";
  const cache = {
    TIKTOKEN_CACHE_DIR: "/app/.venv/lib/python3.14/site-packages/litellm/litellm_core_utils/tokenizers",
  };
  assert.deepEqual(source[name].jobs["review-isolated"].env, cache);
  assert.deepEqual(validateWorkflowDocuments(source), []);

  for (const [scenario, mutate] of [
    ["missing cache", (workflow) => { delete workflow.jobs["review-isolated"].env; }],
    ["different directory", (workflow) => {
      workflow.jobs["review-isolated"].env.TIKTOKEN_CACHE_DIR = "/tmp/tokenizers";
    }],
    ["expression", (workflow) => {
      workflow.jobs["review-isolated"].env.TIKTOKEN_CACHE_DIR = "${{ vars.TIKTOKEN_CACHE_DIR }}";
    }],
    ["extra job environment", (workflow) => {
      workflow.jobs["review-isolated"].env.OPENAI_KEY = "${{ secrets.PR_AGENT_API_KEY }}";
    }],
    ["hosted review", (workflow) => { workflow.jobs.review.env = cache; }],
    ["manual probe", (workflow) => { workflow.jobs["verify-isolated"].env = cache; }],
    ["workflow-wide cache", (workflow) => { workflow.env = cache; }],
    ["Action override", (workflow) => {
      const action = workflow.jobs["review-isolated"].steps.at(-1);
      action.env = { ...action.env, TIKTOKEN_CACHE_DIR: "/tmp/tokenizers" };
    }],
  ]) {
    const workflows = structuredClone(source);
    mutate(workflows[name]);
    assert.ok(validateWorkflowDocuments(workflows).some((error) => error.startsWith("PR-Agent workflow")), scenario);
  }
});

test("reserves the pinned PR-Agent Docker Action for the approved workflow", async () => {
  const workflows = await actualWorkflows();
  const uses = workflows["pr-agent-review.yml"].jobs.review.steps[0].uses;
  workflows["ci.yml"].jobs.ci.steps.push({ uses });
  assert.ok(validateWorkflowDocuments(workflows).some((error) => error.includes("only the fixed PR-Agent jobs may use the pinned PR-Agent Action")));
});

test("the isolated Docker Action probe fails when the event file is absent or empty", async (t) => {
  const workflows = await actualWorkflows();
  const { entrypoint, args } = workflows["pr-agent-review.yml"].jobs["verify-isolated"].steps.at(-1).with;
  const container = await fs.mkdtemp(path.join(os.tmpdir(), "pr-agent-event-"));
  t.after(() => fs.rm(container, { recursive: true, force: true }));
  await fs.writeFile(path.join(container, "entrypoint.sh"), "#!/bin/sh\n", { mode: 0o700 });
  const events = path.join(container, "github/workflow");
  await fs.mkdir(events, { recursive: true });

  const [operator, file] = args.split(" ");
  const probe = () => {
    const result = spawnSync(path.basename(entrypoint), [operator, path.join(container, file)]);
    assert.ifError(result.error);
    return result.status;
  };
  assert.equal(probe(), 1, "missing event even though the PR-Agent entrypoint exists");
  await fs.writeFile(path.join(events, "event.json"), "");
  assert.equal(probe(), 1, "empty event file");
  await fs.writeFile(path.join(events, "event.json"), '{"action":"opened"}');
  assert.equal(probe(), 0, "event file delivered into the Action container");
});

test("keeps PR-Agent Secrets only in the pinned review Action", async () => {
  const workflows = await actualWorkflows();
  workflows["ci.yml"].jobs.ci.steps[0].env = {
    BAD: "${{ secrets.PR_AGENT_API_KEY }}",
  };

  assert.ok(
    validateWorkflowDocuments(workflows).some((error) =>
      error.includes("PR_AGENT_API_KEY is allowed only in the pinned PR-Agent Action"),
    ),
  );
});

test("requires the two approved PR-Agent model Secret bindings per review job", async () => {
  const workflows = await actualWorkflows();
  for (const [name, mutate] of [
    ["missing list", (env) => { delete env.CONFIG__NO_TEMPERATURE_MODELS; }],
    ["missing both bindings", (env) => {
      delete env.CONFIG__MODEL;
      delete env.CONFIG__NO_TEMPERATURE_MODELS;
    }],
    ["different list expression", (env) => {
      env.CONFIG__NO_TEMPERATURE_MODELS = "${{ secrets.PR_AGENT_MODEL }}";
    }],
    ["additional reference", (env) => { env.EXTRA_MODEL = "${{ secrets.PR_AGENT_MODEL }}"; }],
  ]) {
    const modified = structuredClone(workflows);
    mutate(modified["pr-agent-review.yml"].jobs.review.steps[0].env);
    assert.ok(
      validateWorkflowDocuments(modified).some((error) =>
        error.includes("PR_AGENT_MODEL") || error.startsWith("PR-Agent workflow/"),
      ),
      name,
    );
  }
});

test("rejects extra PR-Agent model Secret references in bracket notation", async () => {
  const workflows = await actualWorkflows();
  for (const [workflowName, jobName, reference] of [
    ["pr-agent-review.yml", "review", "${{ secrets['PR_AGENT_MODEL'] }}"],
    ["ci.yml", "ci", "${{ secrets\n [ 'pr_agent_model' ] }}"],
  ]) {
    const modified = structuredClone(workflows);
    const step = modified[workflowName].jobs[jobName].steps[0];
    step.env = { ...step.env, EXTRA_MODEL: reference };
    const errors = validateWorkflowDocuments(modified);
    assert.ok(errors.includes("PR_AGENT_MODEL must have exactly 4 references across workflows"), workflowName);
  }
});

test("rejects Secret access that cannot be ruled out of the PR-Agent model bindings", async (t) => {
  const workflows = await actualWorkflows();
  for (const [name, reference] of [
    ["grouped key", "${{ secrets[('FIXTURE_KEY')] }}"],
    ["computed key", "${{ secrets[inputs.fixture_key] }}"],
    ["whole context", "${{ secrets }}"],
  ]) {
    await t.test(name, () => {
      const modified = structuredClone(workflows);
      const step = modified["ci.yml"].jobs.ci.steps[0];
      step.env = { ...step.env, FIXTURE: reference };
      assert.ok(validateWorkflowDocuments(modified).includes(
        "Secret access must use a static key to verify PR-Agent Secret bindings",
      ));
    });
  }
});

test("rejects a duplicate pinned PR-Agent review Action", async () => {
  const workflows = await actualWorkflows();
  const steps = workflows["pr-agent-review.yml"].jobs.review.steps;
  steps.push(structuredClone(steps[0]));

  assert.ok(
    validateWorkflowDocuments(workflows).some((error) => error.startsWith("PR-Agent workflow/review:")),
  );
});

test("rejects an untrusted PR checkout in PR Gates", async () => {
  const workflows = await actualWorkflows();
  const checkout = workflows["pr-gates.yml"].jobs.issue.steps.find((step) => step.uses);
  checkout.with.ref = "${{ github.event.pull_request.head.sha }}";
  assert.ok(
    validateWorkflowDocuments(workflows).some((error) => error.includes("default branch")),
  );
});

test("defines the minimal native auto-merge cancellation workflow", async () => {
  const workflows = await actualWorkflows();
  const workflow = workflows["auto-merge.yml"];
  assert.deepEqual(workflow.on.pull_request_target.types, ["synchronize"]);
  assert.deepEqual(workflow.on.pull_request_review.types, [
    "submitted",
    "edited",
    "dismissed",
  ]);
  assert.deepEqual(workflow.on.pull_request_review_comment.types, [
    "created",
    "edited",
    "deleted",
  ]);
  assert.deepEqual(workflow.concurrency, {
    group: "auto-merge-${{ github.event.pull_request.number }}",
    "cancel-in-progress": true,
  });
  assert.deepEqual(workflow.jobs.cancel.permissions, {
    contents: "read",
  });
  const cancellation = workflow.jobs.cancel.steps.find(
    (step) => step.name === "Cancel native auto-merge",
  );
  assert.equal(cancellation.env.GITHUB_TOKEN, "${{ secrets.GH_TOKEN }}");
  assert.match(workflow.jobs.cancel.if, /head\.repo\.full_name/);
  assert.match(workflow.jobs.cancel.if, /repository\.default_branch/);
});

test("allows the organization token only in auto-merge cancellation", async () => {
  const workflows = await actualWorkflows();
  const setup = workflows["auto-merge.yml"].jobs.cancel.steps.find(
    (step) => step.name === "Set up Node.js",
  );
  setup.env = { GH_TOKEN: "${{ secrets.GH_TOKEN }}" };
  assert.ok(
    validateWorkflowDocuments(workflows).some((error) =>
      error.includes("fixed Auto-merge Protection step"),
    ),
  );
});

test("rejects the default workflow token for auto-merge cancellation", async () => {
  const workflows = await actualWorkflows();
  const cancellation = workflows["auto-merge.yml"].jobs.cancel.steps.find(
    (step) => step.name === "Cancel native auto-merge",
  );
  cancellation.env.GITHUB_TOKEN = "${{ github.token }}";
  assert.ok(
    validateWorkflowDocuments(workflows).some((error) =>
      error.includes("must use the fixed repository Secret"),
    ),
  );
});

test("rejects PR-head execution in every pull-request-target workflow", async () => {
  const workflows = await actualWorkflows();
  const checkout = workflows["auto-merge.yml"].jobs.cancel.steps.find((step) =>
    step.uses?.startsWith("actions/checkout@"),
  );
  checkout.with.ref = "${{ github.event.pull_request.head.sha }}";
  assert.ok(
    validateWorkflowDocuments(workflows).some((error) =>
      error.includes("pull_request_target jobs must not execute PR head"),
    ),
  );
});

test("rejects expanded auto-merge permissions", async () => {
  const workflows = await actualWorkflows();
  workflows["auto-merge.yml"].jobs.cancel.permissions.checks = "write";
  assert.ok(
    validateWorkflowDocuments(workflows).some((error) =>
      error.includes("Auto-merge Protection permissions"),
    ),
  );
});

test("rejects auto-merge enrollment and administrative bypass commands", async () => {
  for (const command of ["gh pr merge --admin", "gh pr merge --auto", "gh api graphql -f query=enablePullRequestAutoMerge"]) {
    const workflows = await actualWorkflows();
    const run = workflows["auto-merge.yml"].jobs.cancel.steps.find((step) => step.run);
    run.run = command;
    assert.ok(
      validateWorkflowDocuments(workflows).some((error) =>
        error.includes("must only cancel native auto-merge"),
      ),
    );
  }
});

test("main image publication rejects business images, ambiguous tags and invalid setup-node pins", async () => {
  for (const mutate of [
    (workflow) => { workflow.env.IMAGE_TAG = "sha-${{ github.sha }}"; },
    (workflow) => { workflow.env.IMAGE_TAG = "${{ github.ref == 'refs/heads/main' && 'latest' || github.ref_name }}"; },
    (workflow) => {
      workflow.jobs.infrastructure.steps.find((step) => step.run?.includes("--images="))
        .run = "node deploy/release/build-images.mjs receipt.json --images=platformWorker,runtimeHost";
    },
    (workflow) => {
      workflow.jobs.infrastructure.steps.find((step) => step.uses?.startsWith("actions/setup-node@"))
        .uses = "actions/setup-node@820762786026740c76f36085b0efc47a31fe5028";
    },
    (workflow) => { workflow.jobs.infrastructure["runs-on"] = "ubuntu-24.04-arm"; },
  ]) {
    const workflows = await actualWorkflows();
    mutate(workflows["publish-images.yml"]);
    assert.ok(validateWorkflowDocuments(workflows).some((error) =>
      error.includes("standard templates") || error.includes("source-bound full release"),
    ));
  }
});

test("Publish images builds only linux/amd64 on every release route", async () => {
  const source = await actualWorkflows();
  for (const name of ["platform", "infrastructure", "own-entry-fixture"]) {
    const job = source["publish-images.yml"].jobs[name];
    assert.equal(job.strategy, undefined);
    assert.equal(job.steps.find(step => step.run?.includes("build-images.mjs")).env.PLATFORM, "linux/amd64");
    for (const change of [
      job => { job.strategy = {matrix: {platform: ["linux/amd64", "linux/arm64"]}}; },
      job => { job.steps.find(step => step.env?.PLATFORM).env.PLATFORM = "linux/arm64"; },
      job => { job.steps.find(step => step.env?.PLATFORM).run += "PLATFORM=linux/s390x node deploy/release/build-images.mjs other.json\n"; },
      job => { job["runs-on"] = "ubuntu-24.04-arm"; },
    ]) {
      const workflows = structuredClone(source);
      change(workflows["publish-images.yml"].jobs[name]);
      assert.ok(validateWorkflowDocuments(workflows).some(error => error.includes("linux/amd64")));
    }
  }
  for (const mutate of [
    jobs => { jobs.infrastructure.steps.find(step => step.uses?.startsWith("actions/upload-artifact@")).with.name = "template-images"; },
    jobs => { jobs["infrastructure-index"].steps.find(step => step.uses?.startsWith("actions/download-artifact@")).with.pattern = "template-images-*"; },
    jobs => { jobs["infrastructure-index"].steps.find(step => step.uses?.startsWith("actions/upload-artifact@")).with.name = "published-indexes"; },
  ]) {
    const workflows = structuredClone(source);
    mutate(workflows["publish-images.yml"].jobs);
    assert.ok(validateWorkflowDocuments(workflows).some(error => error.includes("Template receipts")));
  }
});

test("full release is one exact-source dispatch and keeps tag and smoke routes explicit", async () => {
  const workflows = await actualWorkflows();
  const publish = workflows["publish-images.yml"];
  assert.deepEqual(publish.on.push, { tags: ["v*"] });
  assert.deepEqual(publish.concurrency, {
    group: "publish-images-${{ github.event_name == 'workflow_dispatch' && inputs.full_release && inputs.source_sha || github.sha }}",
    "cancel-in-progress": false,
  });
  assert.deepEqual(publish.on.workflow_dispatch.inputs.full_release, {
    description: "Build Platform, standard and runtime images from one exact source commit",
    required: false,
    type: "boolean",
    default: false,
  });
  assert.deepEqual(publish.on.workflow_dispatch.inputs.source_sha, {
    description: "Exact 40-hex commit to publish when full_release is enabled",
    required: false,
    type: "string",
    default: "",
  });
  assert.equal(publish.on.workflow_dispatch.inputs.publish_platform, undefined);
  for (const job of Object.values(publish.jobs)) {
    const checkout = job.steps?.find((step) => step.uses?.startsWith("actions/checkout@"));
    if (checkout) {
      assert.equal(
        checkout.with.ref,
        "${{ github.event_name == 'workflow_dispatch' && inputs.full_release && inputs.source_sha || github.sha }}",
      );
    }
  }
  assert.match(publish.jobs.infrastructure.if, /inputs.full_release == true/);
  assert.match(publish.jobs.platform.if, /inputs.full_release == true/);

  const concurrencyDrift = await actualWorkflows();
  concurrencyDrift["publish-images.yml"].concurrency = {
    group: "publish-images-${{ github.ref }}",
    "cancel-in-progress": false,
  };
  assert.ok(
    validateWorkflowDocuments(concurrencyDrift).some((error) =>
      error.includes("one source-bound full release dispatch"),
    ),
  );

  const invalid = await actualWorkflows();
  invalid["publish-images.yml"].on.push.branches = ["main"];
  assert.ok(
    validateWorkflowDocuments(invalid).some((error) =>
      error.includes("one source-bound full release dispatch"),
    ),
  );
  const sourceDrift = await actualWorkflows();
  sourceDrift["publish-images.yml"].jobs.infrastructure.steps.find((step) =>
    step.uses?.startsWith("actions/checkout@"),
  ).with.ref = "${{ github.sha }}";
  assert.ok(
    validateWorkflowDocuments(sourceDrift).some((error) =>
      error.includes("one source-bound full release dispatch"),
    ),
  );
});

test("requires an isolated release smoke input and index receipt artifact", async () => {
  const workflows = await actualWorkflows();
  const publish = workflows["publish-images.yml"];
  publish.on.workflow_dispatch.inputs.smoke = { type: "string", default: false };
  assert.ok(validateWorkflowDocuments(workflows).some((error) => error.includes("standard templates")));
  const restored = await actualWorkflows();
  restored["publish-images.yml"].jobs["infrastructure-index"].steps =
    restored["publish-images.yml"].jobs["infrastructure-index"].steps.filter(
      (step) => !step.run?.includes("published-indexes.jsonl"),
    );
  assert.ok(validateWorkflowDocuments(restored).some((error) => error.includes("standard templates")));
});

test("requires the adapter in the source-bound infrastructure publication", async () => {
  const missingBuild = await actualWorkflows();
  const build = missingBuild["publish-images.yml"].jobs.infrastructure.steps.find((step) =>
    step.run?.includes("--images=agentsAnywhereAdapter"),
  );
  build.run = build.run.replace("agentsAnywhereAdapter", "runtimeHost");
  assert.ok(validateWorkflowDocuments(missingBuild).some((error) =>
    error.includes("source-bound Infrastructure publication"),
  ));

  const missingIndex = await actualWorkflows();
  const index = missingIndex["publish-images.yml"].jobs["infrastructure-index"].steps.find((step) =>
    step.run?.includes("agents-anywhere-adapter"),
  );
  index.run = index.run.replace(",agents-anywhere-adapter", "");
  assert.ok(validateWorkflowDocuments(missingIndex).some((error) =>
    error.includes("source-bound Infrastructure publication"),
  ));
});

test("release jobs reject invalid raw source input before checkout and accept a separately pinned source", async () => {
  const publish = (await actualWorkflows())["publish-images.yml"];
  const dispatchSha = "a".repeat(40);
  const selectedSha = "b".repeat(40);
  for (const jobName of ["infrastructure", "platform"]) {
    const steps = publish.jobs[jobName].steps;
    const validation = steps.find((step) => step.name === "Validate release source");
    assert.ok(validation, `${jobName} has no source validation before checkout`);
    assert.equal(steps[0], validation);
    assert.deepEqual(validation.env, {
      FULL_RELEASE: "${{ inputs.full_release }}",
      INPUT_SOURCE_SHA: "${{ inputs.source_sha }}",
    });
    for (const raw of ["", "main", "b".repeat(7), "b".repeat(40) + "\n", "x\n" + selectedSha]) {
      const result = spawnSync("bash", ["-e", "-o", "pipefail", "-c", validation.run], {
        encoding: "utf8",
        env: { ...process.env, FULL_RELEASE: "true", INPUT_SOURCE_SHA: raw,
          GITHUB_SHA: dispatchSha, RELEASE_SOURCE_SHA: raw || dispatchSha },
      });
      assert.notEqual(result.status, 0, `${jobName} accepted invalid raw input`);
      assert.doesNotMatch(result.stderr, /x\n/);
    }
    for (const [fullRelease, raw, resolved] of [
      ["true", dispatchSha, dispatchSha],
      ["true", selectedSha, selectedSha],
      ["false", "", dispatchSha],
    ]) {
      const result = spawnSync("bash", ["-e", "-o", "pipefail", "-c", validation.run], {
        encoding: "utf8",
        env: { ...process.env, FULL_RELEASE: fullRelease, INPUT_SOURCE_SHA: raw,
          GITHUB_SHA: dispatchSha, RELEASE_SOURCE_SHA: resolved },
      });
      assert.equal(result.status, 0, result.stderr);
    }
  }
});

test("Platform index publication retains JSONL and propagates publisher failure through tee", async () => {
  const publish = (await actualWorkflows())["publish-images.yml"];
  const steps = publish.jobs["platform-index"].steps;
  const publication = steps.find((step) => step.name === "Publish amd64 Platform indexes");
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), "platform-index-workflow-"));
  try {
    const source = "b".repeat(40);
    const receipt = JSON.stringify({ commitSha: source, digest: `sha256:${"c".repeat(64)}` });
    await fs.writeFile(path.join(temp, "node"), '#!/bin/bash\ntest "$GITHUB_SHA" = "$EXPECTED_SOURCE" || exit 92\nprintf "%s\\n" "$PUBLISHER_RECEIPT"\nexit "$PUBLISHER_EXIT"\n', { mode: 0o700 });
    for (const status of [0, 23]) {
      const result = spawnSync("bash", ["-e", "-c", publication.run], {
        encoding: "utf8",
        env: { ...process.env, PATH: `${temp}:${process.env.PATH}`, RUNNER_TEMP: temp,
          GITHUB_SHA: "a".repeat(40), RELEASE_SOURCE_SHA: source, IMAGE_TAG: `release-${source}`,
          EXPECTED_SOURCE: source, PUBLISHER_EXIT: String(status), PUBLISHER_RECEIPT: receipt },
      });
      assert.equal(result.status, status, result.stderr);
      assert.equal(await fs.readFile(path.join(temp, "published-platform-indexes.jsonl"), "utf8"), `${receipt}\n`);
    }
    const upload = steps.find((step) => step.uses?.startsWith("actions/upload-artifact@"));
    assert.ok(steps.indexOf(upload) > steps.indexOf(publication));
    assert.equal(upload.if, undefined, "failed index publication must not upload a success artifact");
    assert.equal(upload.with["if-no-files-found"], "error");
    assert.equal(upload.with.path, "${{ runner.temp }}/published-platform-indexes.jsonl");
    assert.equal(upload.with.name, "published-platform-indexes-${{ env.RELEASE_SOURCE_SHA }}-${{ github.run_attempt }}");
    const architectureUpload = publish.jobs.platform.steps.find((step) => step.uses?.startsWith("actions/upload-artifact@"));
    const download = steps.find((step) => step.uses?.startsWith("actions/download-artifact@"));
    assert.equal(architectureUpload.with.name, "platform-images-amd64-${{ env.RELEASE_SOURCE_SHA }}-${{ github.run_attempt }}");
    assert.equal(download.with.pattern, "platform-images-amd64-${{ env.RELEASE_SOURCE_SHA }}-${{ github.run_attempt }}");
    assert.equal(download.with["run-id"], undefined, "receipts must come from this run");
  } finally {
    await fs.rm(temp, { recursive: true, force: true });
  }
});

test("release policy rejects missing input validation and unbound Platform artifacts", async () => {
  for (const mutate of [
    (workflow) => { workflow.jobs.infrastructure.steps.shift(); },
    (workflow) => { workflow.jobs.platform.steps[0].env.INPUT_SOURCE_SHA = "${{ env.RELEASE_SOURCE_SHA }}"; },
    (workflow) => {
      workflow.jobs.platform.steps.find((step) => step.uses?.startsWith("actions/upload-artifact@"))
        .with.name = "platform-images-amd64-${{ env.RELEASE_SOURCE_SHA }}";
    },
    (workflow) => {
      workflow.jobs["platform-index"].steps.find((step) => step.uses?.startsWith("actions/download-artifact@"))
        .with.pattern = "platform-images-amd64-${{ env.RELEASE_SOURCE_SHA }}";
    },
    (workflow) => { workflow.jobs["platform-index"].steps.pop(); },
  ]) {
    const workflows = await actualWorkflows();
    mutate(workflows["publish-images.yml"]);
    assert.ok(validateWorkflowDocuments(workflows).some((error) => error.includes("raw source validation and attempt-bound")));
  }
});

test("CI policy rejects label triggers, dynamic names and weakened guards", async () => {
  for (const mutate of [
    (workflow) => { workflow.on.pull_request.paths = ["apps/**"]; },
    (workflow) => { workflow.on.push["paths-ignore"] = ["docs/**"]; },
    (workflow) => { workflow.on.pull_request.types.push("labeled"); },
    (workflow) => { workflow.on.pull_request.types.push("unlabeled"); },
    (workflow) => { workflow.on.pull_request.types.push("edited"); },
    (workflow) => { workflow.on.pull_request.types.push("ready_for_review"); },
    (workflow) => { workflow.on.pull_request_target = { types: ["labeled"] }; },
    (workflow) => { workflow.jobs.ci.name = "${{ github.event.label.name != 'ci:skip' && 'CI metadata event ignored' || 'CI' }}"; },
    (workflow) => { workflow.concurrency.group = "ci-${{ github.run_id }}"; },
    (workflow) => { workflow.concurrency["cancel-in-progress"] = false; },
    (workflow) => { workflow.jobs["ci-exemption"].if = "${{ true }}"; },
    (workflow) => { workflow.jobs.changes.if = "${{ !cancelled() }}"; },
    (workflow) => { workflow.jobs.ci_heavy.if = "${{ always() }}"; },
    (workflow) => { workflow.jobs.ci.if = "${{ false }}"; },
    (workflow) => { workflow.jobs.ci.if = workflow.jobs.ci_heavy.if; },
    (workflow) => { workflow.jobs.ci.steps.find((step) => step.name === "Report CI waiver").if = "${{ true }}"; },
    (workflow) => { workflow.jobs.ci.steps.find((step) => step.name === "Require CI lanes").if = "${{ false }}"; },
    (workflow) => {
      const required = workflow.jobs.ci.steps.find((step) => step.name === "Require CI lanes");
      required.if = required.if.replace("needs.repository-meta.result", "needs.changes.outputs.source == 'true' && needs.repository-meta.result");
    },
    (workflow) => { workflow.jobs.ci.steps[0] = workflow.jobs.ci.steps[1]; },
  ]) {
    const workflows = await actualWorkflows();
    mutate(workflows["ci.yml"]);
    assert(validateWorkflowDocuments(workflows).some((error) => error.startsWith("CI")));
  }
});

test("PR Gate policy rejects accepting a skipped Workload kind based on paths", async () => {
  const workflows = await actualWorkflows();
  const gate = workflows["ci.yml"].jobs["pr-gate"].steps.find((step) => step.env?.WORKLOAD_RESULT);
  gate.env.WORKLOAD_REQUIRED = "${{ needs.changes.outputs.workload }}";
  gate.run = gate.run.replace("const expected = ", "const expected = env.WORKLOAD_REQUIRED === 'false' || ");
  assert(validateWorkflowDocuments(workflows).some((error) => error.startsWith("PR and Daily Gates")));
});

test("CI policy binds change selection to the shared preflight module and requires its checks", async () => {
  const source = await actualWorkflows();
  const preflight = await fs.readFile("scripts/dev-preflight.mjs", "utf8");
  for (const changed of [preflight.replace("./validation-scope.mjs", "./another.mjs"),
    preflight.replace("scope = validationScope(", "scope = localRules(")]) {
    assert(validateWorkflowDocuments(source, undefined, undefined, undefined, changed)
      .some((error) => error.startsWith("CI impact")));
  }
  for (const mutate of [
    (job, scope) => { scope.run = "node other.mjs"; },
    (job, scope) => { scope.run += '\ncase "$file" in *.md) exit 0;; esac'; },
    (job, scope) => { scope.env.BASE_SHA = "${{ github.sha }}"; },
    (job, scope) => { scope.env.EVENT_NAME = "pull_request"; },
    (job, scope) => { scope.if = "false"; },
    (job) => { job.steps.push({ run: "echo source=false >> $GITHUB_OUTPUT" }); },
    (job) => { job.outputs.source = "false"; },
    (job) => { delete job.outputs.tests; },
    (job) => { job.steps[0].with.ref = "${{ github.sha }}"; },
    (job, scope, steps) => { steps.find((step) => step.name === "Run affected delivery tests")["continue-on-error"] = true; },
    (job, scope, steps) => { steps.find((step) => step.name === "Verify workflow policy").if = "false"; },
    (job, scope, steps) => { steps.find((step) => step.name === "Lint workflows").run = "true"; },
  ]) {
    const workflows = structuredClone(source);
    const jobs = workflows["ci.yml"].jobs;
    mutate(jobs.changes, jobs.changes.steps.find((step) => step.id === "scope"), jobs.ci_heavy.steps);
    assert(validateWorkflowDocuments(workflows).some((error) => error.startsWith("CI impact")), String(mutate));
  }
});

test("CI policy requires all repository meta shards to finish and failures to count", async () => {
  const source = await actualWorkflows();
  for (const mutate of [
    (job) => { delete job.strategy["fail-fast"]; },
    (job) => { job.strategy["fail-fast"] = true; },
    (job) => { job.strategy["fail-fast"] = "false"; },
    (job) => { job["continue-on-error"] = true; },
    (job) => { job.steps.find((step) => step.run?.startsWith("pnpm test:meta"))["continue-on-error"] = true; },
  ]) {
    const workflows = structuredClone(source);
    mutate(workflows["ci.yml"].jobs["repository-meta"]);
    assert(validateWorkflowDocuments(workflows).some((error) => error.startsWith("CI repository meta")), String(mutate));
  }
});

test("CI policy rejects coupled, unpinned, and unreported repository meta tests", async () => {
  for (const mutate of [
    (jobs) => { jobs["repository-meta"].needs.push("ci_heavy"); },
    (jobs) => { jobs.ci_heavy.needs.push("repository-meta"); },
    (jobs) => { jobs["repository-meta"]["runs-on"] = "ack-eci"; },
    (jobs) => { jobs["repository-meta"].steps[0].with.ref = "${{ github.sha }}"; },
    (jobs) => { jobs.ci_heavy.steps[1].with["persist-credentials"] = true; },
    (jobs) => { jobs["repository-meta"].steps.find((step) => step.run === "pnpm build").if = "false"; },
    (jobs) => { jobs["repository-meta"].strategy.matrix.shard = [1, 2]; },
    (jobs) => { jobs["repository-meta"]["timeout-minutes"] = 46; },
    (jobs) => { jobs["repository-meta"].steps.find((step) => step.run?.includes("pnpm test:meta")).run = "pnpm test:meta"; },
    (jobs) => { jobs.ci_heavy.steps.push({ run: "pnpm test:meta" }); },
    (jobs) => { jobs.ci.needs = jobs.ci.needs.filter((id) => id !== "repository-meta"); },
  ]) {
    const workflows = await actualWorkflows();
    mutate(workflows["ci.yml"].jobs);
    assert(validateWorkflowDocuments(workflows).some((error) => error.startsWith("CI repository meta")));
  }
});

test("CI waiver only reruns CI for ci:skip changes with minimal permissions", async () => {
  for (const mutate of [
    (workflow) => { workflow.on.pull_request_target.types.push("opened"); },
    (workflow) => { workflow.on.pull_request = { types: ["labeled"] }; },
    (workflow) => { workflow.permissions = { actions: "write" }; },
    (workflow) => { workflow.concurrency["cancel-in-progress"] = false; },
    (workflow) => { workflow.jobs.rerun.if = "github.event.pull_request.head.repo.full_name == github.repository"; },
    (workflow) => { workflow.jobs.rerun.if = "github.event.label.name == 'ci:skip'"; },
    (workflow) => { workflow.jobs.rerun.permissions["pull-requests"] = "write"; },
    (workflow) => { workflow.jobs.rerun.steps.at(-1).run = "gh run rerun --failed"; },
    (workflow) => { workflow.jobs.rerun.steps.at(-1).env.GITHUB_TOKEN = "${{ secrets.GH_TOKEN }}"; },
    (workflow) => { workflow.jobs.extra = { "runs-on": "ubuntu-24.04", steps: [] }; },
  ]) {
    const workflows = await actualWorkflows();
    mutate(workflows["ci-waiver.yml"]);
    assert(validateWorkflowDocuments(workflows).some((error) => error.startsWith("CI waiver")));
  }
  const workflows = await actualWorkflows();
  workflows["ci-waiver.yml"].jobs.rerun.steps[0].with.ref = "${{ github.event.pull_request.head.sha }}";
  assert(validateWorkflowDocuments(workflows).some((error) => error.includes("must not execute PR head")));
});

test("PR Gate refresh only reruns PR Gate for body edits with minimal permissions", async () => {
  for (const mutate of [
    (workflow) => { workflow.on.pull_request_target.types.push("ready_for_review"); },
    (workflow) => { workflow.on.pull_request = { types: ["edited"] }; },
    (workflow) => { workflow.permissions = { actions: "write" }; },
    (workflow) => { workflow.concurrency.group = "pr-gate-refresh-${{ github.run_id }}"; },
    (workflow) => { workflow.jobs.refresh.if = "true"; },
    (workflow) => { workflow.jobs.refresh.permissions["pull-requests"] = "write"; },
    (workflow) => { workflow.jobs.refresh.steps.at(-1).run = "gh run rerun"; },
    (workflow) => { workflow.jobs.refresh.steps.at(-1).env.GITHUB_TOKEN = "${{ secrets.GH_TOKEN }}"; },
    (workflow) => { workflow.jobs.extra = { "runs-on": "ubuntu-24.04", steps: [] }; },
  ]) {
    const workflows = await actualWorkflows();
    mutate(workflows["pr-gate-refresh.yml"]);
    assert(validateWorkflowDocuments(workflows).some((error) => error.startsWith("PR Gate refresh")));
  }
  const workflows = await actualWorkflows();
  workflows["pr-gate-refresh.yml"].jobs.refresh.steps[0].with.ref = "${{ github.event.pull_request.head.sha }}";
  assert(validateWorkflowDocuments(workflows).some((error) => error.includes("must not execute PR head")));
});

test("CI runner image builds only main on a hosted runner without Secrets", async () => {
  for (const mutate of [
    (workflow) => { workflow.on.pull_request = { types: ["opened"] }; },
    (workflow) => { workflow.on.push.branches.push("release/*"); },
    (workflow) => { workflow.permissions = { packages: "write" }; },
    (workflow) => { workflow.jobs.publish.if = "true"; },
    (workflow) => { workflow.jobs.publish["runs-on"] = "ack-eci"; },
    (workflow) => { workflow.jobs.publish.permissions["id-token"] = "write"; },
    (workflow) => { workflow.jobs.publish.steps[0].with.ref = "${{ inputs.ref }}"; },
    (workflow) => { workflow.jobs.publish.steps.push({ run: "docker push other-image" }); },
    (workflow) => { workflow.defaults = { run: { shell: "bash -e {0}" } }; },
    (workflow) => { workflow.jobs.publish.steps[1].env.GITHUB_TOKEN = "${{ secrets.GHCR_TOKEN }}"; },
  ]) {
    const workflows = await actualWorkflows();
    mutate(workflows["ci-runner-image.yml"]);
    assert(validateWorkflowDocuments(workflows).some((error) => error.startsWith("CI runner image")));
  }
});

test("deploy runner publication must test offline before pushing its own commit tag", async () => {
  const original = await actualWorkflows();
  for (const [from, to] of [
    ["deploy-$GITHUB_SHA", "$GITHUB_SHA"],
    ["--network none", "--network host"],
    ["< deploy/deploy-runner/check-archive.sh", "< /dev/null"],
    ['docker push "$image"', 'docker push "$image" || true'],
    ["[[ \"$digest\" =~ ^sha256:[0-9a-f]{64}$ ]]", "true"],
  ]) {
    const workflows = structuredClone(original);
    const publish = workflows["ci-runner-image.yml"].jobs.publish.steps.at(-1);
    assert(publish.run.includes(from), from);
    publish.run = publish.run.replace(from, to);
    assert(validateWorkflowDocuments(workflows).some((error) => error.startsWith("CI runner image")), from);
  }
});

test("deploy runner image rejects unsafe archive locations and download instructions", async () => {
  const workflows = await actualWorkflows();
  const dockerfile = await fs.readFile("deploy/deploy-runner/Dockerfile", "utf8");
  for (const [from, to] of [
    ["-m 0555", "-m 0777"],
    ["--chmod=0444", "--chmod=0644"],
    ["--chown=0:0", "--chown=runner:runner"],
    [/--checksum=sha256:[0-9a-f]{64} /u, ""],
    ["https://codeload.github.com", "https://downloads.example.com"],
    [/^( +)\/opt\/runner-action-archives\/actions_upload-artifact\//mu, "$1/tmp/actions_upload-artifact/"],
    ["USER runner", "VOLUME /opt/runner-action-archives\nUSER runner"],
    ["USER runner", "USER root"],
  ]) {
    const mutated = dockerfile.replace(from, to);
    assert.notEqual(mutated, dockerfile, String(from));
    assert(validateWorkflowDocuments(workflows, mutated).some((error) => error.startsWith("Deploy runner image")), String(from));
  }
});

test("deploy runner archive pin must match Plan, Apply and mirror uploads", async () => {
  const original = await actualWorkflows();
  for (const [workflow, job] of [
    ["deploy-production.yml", "plan"], ["deploy-production.yml", "apply"], ["mirror-images.yml", "mirror"],
  ]) {
    const workflows = structuredClone(original);
    const upload = workflows[workflow].jobs[job].steps.find((step) => step.uses?.startsWith("actions/upload-artifact@"));
    upload.uses = "actions/upload-artifact@" + "a".repeat(40);
    assert(validateWorkflowDocuments(workflows).some((error) => error.startsWith("Deploy runner archive pin")), job);
  }
});

test("deploy runner tool archives use the official releases, fixed paths, and installer digests", async () => {
  const workflows = await actualWorkflows();
  const dockerfile = await fs.readFile("deploy/deploy-runner/Dockerfile", "utf8");
  const installer = await fs.readFile("deploy/ack/install-deploy-tools.sh", "utf8");
  for (const [name, source] of [
    ["gh.tgz", "https://github.com/cli/cli/releases/download/v2.103.3/gh_2.103.3_linux_amd64.tar.gz"],
    ["helm-diff.tgz", "https://github.com/databus23/helm-diff/releases/download/v3.15.15/helm-diff-linux-amd64.tgz"],
    ["mirror-crane.tgz", "https://github.com/google/go-containerregistry/releases/download/v0.22.1/go-containerregistry_Linux_x86_64.tar.gz"],
    ["mirror-gh.tgz", "https://github.com/cli/cli/releases/download/v2.105.0/gh_2.105.0_linux_amd64.tar.gz"],
  ]) {
    const destination = `/opt/deploy-tool-archives/${name}`;
    const add = dockerfile.split("\n").find((line, index, lines) => lines[index + 1]?.trim() === `${source} \\`);
    assert.ok(add, source);
    for (const [from, to] of [
      [source, source.replace("github.com", "downloads.example.com")],
      [source, source.replace(/amd64|x86_64/u, "arm64")],
      [destination, `/tmp/${name}`],
      [add, add.replace(/(--checksum=sha256:)[0-9a-f]{64}/u, "$1" + "f".repeat(64))],
      [add, add.replace("--chmod=0444", "--chmod=0644")],
      [add, add.replace("--chown=0:0", "--chown=1001:1001")],
    ]) {
      const mutated = dockerfile.replace(from, to);
      assert.notEqual(mutated, dockerfile, String(from));
      assert(validateWorkflowDocuments(workflows, mutated).some((error) => error.startsWith("Deploy runner image")), String(from));
    }
  }
  const driftedInstaller = installer.replace(/^(gh_sha=)[0-9a-f]{64}$/mu, "$1" + "e".repeat(64));
  assert.notEqual(driftedInstaller, installer);
  assert(validateWorkflowDocuments(workflows, dockerfile, driftedInstaller).some((error) => error.startsWith("Deploy runner image")));
  const mirror = await fs.readFile(".github/scripts/install-mirror-tools.sh", "utf8");
  for (const pin of ["crane_sha", "gh_sha"]) {
    const driftedMirror = mirror.replace(new RegExp(`^${pin}=[0-9a-f]{64}$`, "mu"), `${pin}=${"e".repeat(64)}`);
    assert.notEqual(driftedMirror, mirror);
    assert(validateWorkflowDocuments(workflows, dockerfile, installer, driftedMirror)
      .some((error) => error.startsWith("Deploy runner image")), pin);
  }
});

test("privileged pull_request_target jobs never run on the shared ECI pool", async () => {
  for (const [name, job] of [["pr-gate-refresh.yml", "refresh"], ["ci-waiver.yml", "rerun"], ["pr-gates.yml", "issue"], ["auto-merge.yml", "cancel"]]) {
    const workflows = await actualWorkflows();
    workflows[name].jobs[job]["runs-on"] = "ack-eci";
    assert(validateWorkflowDocuments(workflows).some((error) => error === `${name}/${job}: privileged PR jobs must run on GitHub-hosted ubuntu-24.04`), name);
  }
});

test("image mirror rejects an input-selected or unverified startup source", async () => {
  const workflows = await actualWorkflows();
  workflows["mirror-images.yml"].jobs.mirror.steps[0] = {
    name: "Download trusted mirror code", env: { EXECUTOR_SOURCE_SHA: "${{ inputs.publish_run_id }}" }, run: "echo unverified",
  };
  assert(validateWorkflowDocuments(workflows).some(error => error.includes("verified main archive")));
});

test("image mirror requires the pinned tool installer before copying", async () => {
  const workflows = await actualWorkflows();
  workflows["mirror-images.yml"].jobs.mirror.steps.splice(1, 0, {name:"Install mirror tools",run:"echo skip-checksums"});
  assert(validateWorkflowDocuments(workflows).some(error => error.includes("verified main archive")));
});

test("image mirror can pass only if the attempt receipt is uploaded", async () => {
  const workflows = await actualWorkflows();
  const upload = workflows["mirror-images.yml"].jobs.mirror.steps.find(step => step.name === "Upload mirror receipt");
  upload.with["if-no-files-found"] = "ignore";
  assert(validateWorkflowDocuments(workflows).some(error => error.startsWith("Mirror images")));
});

test("preview Registry authorization is produced by protected Prepare rather than the Mirror workflow", async () => {
  const original = await actualWorkflows();
  for (const mutate of [
    w => { w["mirror-images.yml"].jobs.registry_target = w["prepare-preview-images.yml"].jobs.registry_target; },
    w => { delete w["prepare-preview-images.yml"].jobs.registry_target.permissions["id-token"]; },
    w => { w["prepare-preview-images.yml"].jobs.registry_target.if += " || true"; },
    w => { w["prepare-preview-images.yml"].jobs.registry_target.steps[2].env.PREVIEW_SHA = "${{ inputs.source_sha }}"; },
    w => { w["prepare-preview-images.yml"].jobs.build.needs = ["plan"]; },
  ]) {
    const workflows = structuredClone(original);
    mutate(workflows);
    assert(validateWorkflowDocuments(workflows).some(error => /Preview (Registry|image builds)|Mirror images must/.test(error)));
  }
});

test("image mirror keeps registry credentials in the fixed copy step of trusted runs", async () => {
  const copy = w => w.jobs.mirror.steps.find(step => step.name === "Copy manifests to the internal registry");
  for (const mutate of [
    w => { w.on.workflow_dispatch.inputs.source_mode.options.push("configured-5"); },
    w => { w.on.workflow_dispatch.inputs.source_mode.options.pop(); },
    w => { w.on.workflow_dispatch.inputs.source_mode.default = "ghcr"; },
    w => { w.jobs.mirror.steps[2].env.MIRROR_SOURCE_MODE = "ghcr"; },
    w => { delete w.on.workflow_dispatch.inputs.reuse_from; },
    w => { w.on.workflow_dispatch.inputs.reuse_layer.default = "sha256:layer"; },
    w => { w.on.workflow_dispatch.inputs.reuse_from.required = true; },
    w => { w.jobs.mirror.steps[2].env.MIRROR_REUSE_FROM = "${{ inputs.reuse_from }}"; },
    w => { delete copy(w).env.MIRROR_REUSE_LAYER; },
    w => { copy(w).env.MIRROR_REFERENCES = "${{ inputs.reuse_from }}"; },
    w => { w.jobs.mirror.if += " || true"; },
    w => { w.concurrency.group = "mirror-images"; },
    w => { w.concurrency.group = w.concurrency.group.replace("workflow.path", "workflow_run.name"); },
    w => { w.jobs.mirror.if = w.jobs.mirror.if.replaceAll("workflow.path", "workflow_run.name"); },
    w => { w.on.pull_request = {}; },
    w => { w.permissions.packages = "write"; },
    w => { w.jobs.mirror.permissions["id-token"] = "write"; },
    w => { w.jobs.mirror.environment = "unprotected"; },
    w => { w.jobs.mirror.concurrency.group = "${{ github.run_id }}"; },
    w => { delete w.jobs.mirror.concurrency.queue; },
    w => { w.jobs.mirror["runs-on"] = "ack-eci"; },
    w => { w.jobs.mirror["runs-on"] = "ubuntu-24.04"; },
    w => { w.jobs.mirror.steps[0].env.EXECUTOR_SOURCE_SHA = "${{ github.event.workflow_run.head_sha }}"; },
    w => { copy(w).run += " --verbose"; },
    w => { copy(w).env.MIRROR_REGISTRY_TOKEN = "${{ secrets.MIRROR_REGISTRY_PASSWORD }}"; },
    w => { w.jobs.mirror.steps.find(step => step.name.startsWith("Plan")).env.MIRROR_REGISTRY_PASSWORD = "${{ secrets.MIRROR_REGISTRY_PASSWORD }}"; },
    w => { w.jobs.mirror.steps.push({run: "kubectl get secret registry-pull"}); },
    w => { w.jobs.copy = { "runs-on": "ubuntu-24.04", steps: [] }; },
  ]) {
    const workflows = await actualWorkflows();
    mutate(workflows["mirror-images.yml"]);
    assert(validateWorkflowDocuments(workflows).some(error => error.startsWith("Mirror images") || error.startsWith("mirror-images.yml")));
  }
  const workflows = await actualWorkflows();
  workflows["ci.yml"].jobs.ci.steps.push({run: "true", env: {PASSWORD: "${{ secrets.MIRROR_REGISTRY_PASSWORD }}"}});
  assert(validateWorkflowDocuments(workflows).some(error => error.includes("MIRROR_REGISTRY_PASSWORD is allowed only")));
});

test("cache deployment rejects widened event, code and cloud identity boundaries", async () => {
  for (const mutate of [
    w => { w.jobs.prepare.if += " || true"; },
    w => { w.jobs.prepare.permissions["id-token"] = "write"; },
    w => { w.jobs.prepare.steps.push({uses: "aliyun/configure-aliyun-credentials-action@1e5248c8d5d93a8781ac344a68e19a43341e79e6"}); },
    w => { w.on.pull_request = {}; },
    w => { w.jobs.prepare.steps[0].with.ref = "${{ github.event.workflow_run.head_sha }}"; },
    w => { w.jobs.prepare.steps.at(-1).with.path = "${{ runner.temp }}"; },
    w => { w.jobs.prepare.steps.find(step => step.run).env.GH_TOKEN = "${{ secrets.CLOUD_TOKEN }}"; },
    w => { w.jobs.prepare.environment = "unprotected"; },
    w => { w.jobs.execute = { "runs-on": "ubuntu-24.04", steps: [{run: "kubectl get secret registry-pull"}] }; },
    w => { w.jobs.prepare.steps.push({run: "kubectl get secret registry-pull", env: {ACK_KUBECONFIG_B64: "${{ secrets.ACK_KUBECONFIG_B64 }}"}}); },
  ]) {
    const workflows = await actualWorkflows();
    mutate(workflows["ack-image-cache.yml"]);
    assert(validateWorkflowDocuments(workflows).some(error => error.startsWith("ACK cache") || error.startsWith("ack-image-cache.yml")));
  }
});


test("signed entry dispatch rejects publication scope and source guard mutations", async () => {
  const mutations = [
    ["missing main ref guard", (workflow) => { delete workflow.jobs["own-entry-fixture"].if; }],
    ["non-main ref guard", (workflow) => { workflow.jobs["own-entry-fixture"].if = "github.ref == 'refs/heads/feature'"; }],
    ["promotion enabled by default", (workflow) => { workflow.on.workflow_dispatch.inputs.promote_existing.default = true; }],
    ["promotion missing main guard", (workflow) => { delete workflow.jobs["promote-existing"].if; }],
    ["build executes during promotion", (workflow) => { workflow.jobs["own-entry-fixture"].if = "github.ref == 'refs/heads/main'"; }],
    ["promotion extra permissions", (workflow) => { workflow.jobs["promote-existing"].permissions.contents = "write"; }],
    ["unbound origin artifact", (workflow) => { workflow.jobs["promote-existing"].steps[5].run = "echo bypass"; }],
    ["origin run validation omitted", (workflow) => {
      const step = workflow.jobs["promote-existing"].steps[5];
      step.run = step.run.replace("validateOriginRun(metadata, process.env.ORIGIN_RUN_ID, attempt);", "");
    }],
    ["promotion selectable target", (workflow) => { workflow.on.workflow_dispatch.inputs.target = {type: "string"}; }],
    ["promotion source from caller checkout", (workflow) => { workflow.jobs["promote-existing"].steps[1].with.ref = "${{ inputs.source_sha }}"; }],
    ["extra publish job", (workflow) => { workflow.jobs.platform = structuredClone(workflow.jobs["own-entry-fixture"]); }],
    ["automatic trigger", (workflow) => { workflow.on.push = { branches: ["main"] }; }],
    ["optional source", (workflow) => { workflow.on.workflow_dispatch.inputs.source_sha.required = false; }],
    ["expanded permissions", (workflow) => { workflow.permissions.actions = "write"; }],
    ["job permissions", (workflow) => { workflow.jobs["own-entry-fixture"].permissions = { contents: "write" }; }],
    ["expanded platform", (workflow) => { workflow.jobs["own-entry-fixture"].steps.find(step => step.name === "Build and publish the signed entry").env.PLATFORM = "linux/arm64"; }],
    ["broader images", (workflow) => { workflow.jobs["own-entry-fixture"].steps.find(step => step.name === "Build and publish the signed entry").run += "node deploy/release/build-images.mjs other.json --images=web\n"; }],
    ["missing SHA guard", (workflow) => { workflow.jobs["own-entry-fixture"].steps.shift(); }],
    ["late SHA guard", (workflow) => { const steps = workflow.jobs["own-entry-fixture"].steps; [steps[0], steps[1]] = [steps[1], steps[0]]; }],
    ["missing ancestor guard", (workflow) => { workflow.jobs["own-entry-fixture"].steps[2].run = 'test "$(git rev-parse HEAD)" = "$RELEASE_SOURCE_SHA"\n'; }],
    ["floating checkout", (workflow) => { workflow.jobs["own-entry-fixture"].steps[1].with.ref = "main"; }],
    ["custom registry", (workflow) => { workflow.env.IMAGE_REPOSITORY_PREFIX = "ghcr.io/example/agent-infra"; }],
    ["full release input", (workflow) => { workflow.on.workflow_dispatch.inputs.full_release = { type: "boolean" }; }],
    ["skipped fixture tests", (workflow) => { workflow.jobs["own-entry-fixture"].steps.find(step => step.name === "Verify snapshot business fixture").if = "false"; }],
    ["unfrozen fixture dependencies", (workflow) => { workflow.jobs["own-entry-fixture"].steps.find(step => step.name === "Install fixture build and test dependencies").run = "pnpm install"; }],
    ["fixture dependency scripts enabled", (workflow) => { const step = workflow.jobs["own-entry-fixture"].steps.find(step => step.name === "Install fixture build and test dependencies"); step.run = step.run.replace(" --ignore-scripts", ""); }],
    ["protocol fixture tests omitted", (workflow) => { const step = workflow.jobs["own-entry-fixture"].steps.find(step => step.name === "Verify snapshot business fixture"); step.run = step.run.replace(" tests/signed-own-entry-protocols.test.mjs", ""); }],
    ["cancel active publication", (workflow) => { workflow.concurrency["cancel-in-progress"] = true; }],
  ];
  for (const [name, mutate] of mutations) {
    const workflows = await actualWorkflows();
    mutate(workflows["publish-signed-own-entry.yml"]);
    assert.ok(
      validateWorkflowDocuments(workflows).some((error) => error.includes("Signed own entry")),
      name,
    );
  }
});

test("production deploy runs only trusted main code with OIDC on the deploy runner and separate approval", async () => {
  const plan = (w) => w.jobs.plan.steps.find((step) => step.name === "Plan");
  const install = (w) => w.jobs.plan.steps.find((step) => step.id === "install_tools");
  const installStatus = (w) => w.jobs.plan.steps.find((step) => step.name === "Install production status tools");
  const installAccept = (w) => w.jobs.plan.steps.find((step) => step.name === "Install production accept tools");
  const upload = (w) => w.jobs.plan.steps.find((step) => step.id === "tool_archives");
  const restore = (w) => w.jobs.apply.steps.find((step) => step.id === "read_tool_archives");
  for (const [name, mutate] of [
    ["any ref", (w) => { w.jobs.plan.if = "github.repository == 'AgoraIO-Extensions/agent-infra'"; }],
    ["push trigger", (w) => { w.on.push = {branches: ["main"]}; }],
    ["workflow token write", (w) => { w.permissions = {contents: "write"}; }],
    ["plan permissions", (w) => { w.jobs.plan.permissions.packages = "read"; }],
    ["hosted plan", (w) => { w.jobs.plan["runs-on"] = "ubuntu-24.04"; }],
    ["plan environment", (w) => { w.jobs.plan.environment = "production-approval"; }],
    ["caller checkout", (w) => { w.jobs.plan.steps[0].env.EXECUTOR_SOURCE_SHA = "${{ inputs.helm_commit }}"; }],
    ["persisted token", (w) => { w.jobs.plan.steps[0].run += "\ngit config credential.helper store"; }],
    ["extra plan step", (w) => { w.jobs.plan.steps.splice(w.jobs.plan.steps.indexOf(plan(w)), 0, {run: "env"}); }],
    ["changed plan command", (w) => { plan(w).run += " --verbose"; }],
    ["GitHub Secret", (w) => { plan(w).env.KUBECONFIG_DATA = "${{ secrets.KUBECONFIG }}"; }],
    ["new command", (w) => { w.on.workflow_dispatch.inputs.command.options.push("destroy"); }],
    ["permission check missing from fixed commands", (w) => { w.on.workflow_dispatch.inputs.command.options = w.on.workflow_dispatch.inputs.command.options.filter(command => command !== "receiver-permission-check"); }],
    ["permission check installs deploy tools", (w) => { delete install(w).if; }],
    ["status also installs the full tool set", (w) => { install(w).if = install(w).if.replace(" && inputs.command != 'status'", ""); }],
    ["accept also installs the full tool set", (w) => { install(w).if = install(w).if.replace(" && inputs.command != 'accept'", ""); }],
    ["status or accept can use the other command's tools", (w) => {
      [installStatus(w).run, installAccept(w).run] = [installAccept(w).run, installStatus(w).run];
    }],
    ["accept installer runs for another command", (w) => { installAccept(w).if += " || inputs.command == 'deploy'"; }],
    ["dispatch input is interpolated by the installer shell", (w) => {
      installStatus(w).run = "bash deploy/ack/install-deploy-tools.sh ${{ inputs.command }}";
    }],
    ["tool install failures are ignored", (w) => { installAccept(w)["continue-on-error"] = true; }],
    ["Apply uses the reduced tool set", (w) => {
      w.jobs.apply.steps.find(step => step.name === "Install deploy tools").run = installAccept(w).run;
    }],
    ["permission check enters Apply", (w) => { w.jobs.apply.if = "inputs.command == 'receiver-permission-check' || (" + w.jobs.apply.if + ")"; }],
    ["administrator preparation input in the deploy workflow", (w) => { w.on.workflow_dispatch.inputs.publication_prepare = {type: "boolean", required: false, default: false}; }],
    ["forward publication input in the deploy workflow", (w) => { w.on.workflow_dispatch.inputs.publication_forward = {type: "boolean", required: false, default: false}; }],
    ["agent volume command in the deploy workflow", (w) => { w.on.workflow_dispatch.inputs.command.options.push("agent-volume-apply"); }],
    ["retirement command in the deploy workflow", (w) => { w.on.workflow_dispatch.inputs.command.options.push("retirement-apply"); }],
    ["agent volume input in the deploy workflow", (w) => { w.on.workflow_dispatch.inputs.agent_volume_reference = {type: "string", required: false, default: ""}; }],
    ["changed production queue", (w) => { w.concurrency.group = "production-other"; }],
    ["cancel an active deployment", (w) => { w.concurrency["cancel-in-progress"] = true; }],
    ["apply waits for its own workflow", (w) => { w.jobs.apply.concurrency = {group: "deploy-production"}; }],
    ["read job waits for its own workflow", (w) => { w.jobs.plan.concurrency = w.concurrency; }],
    ["hosted approval", (w) => { w.jobs.approve["runs-on"] = "ubuntu-24.04"; }],
    ["approval without review environment", (w) => { delete w.jobs.approve.environment; }],
    ["approval in production Environment", (w) => { w.jobs.approve.environment = "production"; }],
    ["approval with OIDC", (w) => { w.jobs.approve.permissions = {"id-token": "write"}; }],
    ["extra approval shell step", (w) => { w.jobs.approve.steps.push({run: "echo unexpected"}); }],
    ["approval with an Action step", (w) => { w.jobs.approve.steps.push(w.jobs.plan.steps.at(-1)); }],
    ["approval without candidate dependency", (w) => { w.jobs.approve.needs.pop(); }],
    ["approval without successful Plan condition", (w) => { w.jobs.approve.if = "needs.plan.outputs.approval_required == 'true'"; }],
    ["unapproved apply", (w) => { w.jobs.apply.if = "needs.plan.result == 'success'"; }],
    ["apply without approval result", (w) => { delete w.jobs.apply.steps.find(step => step.name === "Apply").env.APPROVAL_RESULT; }],
    ["apply without the Plan executor binding", (w) => { delete w.jobs.apply.steps.find(step => step.name === "Apply").env.PLANNED_EXECUTOR_SHA; }],
    ["executor binding from a dispatch input", (w) => { w.jobs.apply.steps.find(step => step.name === "Apply").env.PLANNED_EXECUTOR_SHA = "${{ inputs.version }}"; }],
    ["plan without executor output", (w) => { delete w.jobs.plan.outputs.executor_sha; }],
    ["tool upload on resume", (w) => { upload(w).if = "inputs.command == 'deploy'"; }],
    ["required tool upload", (w) => { upload(w)["continue-on-error"] = false; }],
    ["unbounded tool upload", (w) => { delete upload(w)["timeout-minutes"]; }],
    ["tool upload includes workspace", (w) => { upload(w).with.path = "${{ github.workspace }}"; }],
    ["tool upload after Plan", (w) => { const i = w.jobs.plan.steps.indexOf(upload(w)); w.jobs.plan.steps.splice(i, 2, plan(w), upload(w)); }],
    ["tool upload uses shared name", (w) => { upload(w).with.name = "deploy-tool-archives"; }],
    ["tool upload retains artifacts past one day", (w) => { upload(w).with["retention-days"] = 90; }],
    ["required tool download", (w) => { restore(w)["continue-on-error"] = false; }],
    ["tool download on rollback", (w) => { restore(w).if += " || inputs.command == 'rollback'"; }],
    ["tool download reads another artifact", (w) => { restore(w).env.DEPLOY_TOOL_ARTIFACT_ID = "${{ needs.plan.outputs.plan_artifact_id }}"; }],
    ["tool download token reaches the installer", (w) => { w.jobs.apply.steps.find(step => step.name === "Install deploy tools").env.DEPLOY_TOOL_ARTIFACT_TOKEN = "${{ github.token }}"; }],
    ["tool upload replaces deployed receipt output", (w) => { w.jobs.plan.outputs.plan_artifact_digest = w.jobs.plan.outputs.tool_artifact_digest; }],
    ["tool archive omits digest output", (w) => { delete w.jobs.plan.outputs.tool_artifact_digest; }],
    ["apply bootstrap from the Plan executor", (w) => { w.jobs.apply.steps[0].env.EXECUTOR_SOURCE_SHA = "${{ needs.plan.outputs.executor_sha }}"; }],
    ["apply after cancel", (w) => { w.jobs.apply.if = w.jobs.apply.if.replace("!cancelled()", "always()"); }],
    ["extra job", (w) => { w.jobs.cutover = structuredClone(w.jobs.apply); }],
  ]) {
    const workflows = await actualWorkflows();
    mutate(workflows["deploy-production.yml"]);
    assert.ok(validateWorkflowDocuments(workflows).some((error) => error.includes("Deploy production") || error.includes("deploy-production")), name);
  }
  for (const [name, mutate] of [
    ["deploy runner elsewhere", (w) => { w.jobs.ci["runs-on"] = "agent-infra-deploy"; }],
    ["production Environment elsewhere", (w) => { w.jobs.ci.environment = "production"; }],
  ]) {
    const workflows = await actualWorkflows();
    mutate(workflows["ci.yml"]);
    assert.ok(validateWorkflowDocuments(workflows).some((error) => error.includes("only protected production, preview, pilot, isolated maintenance and isolated publication assembly jobs") ||
      error.includes("may use the production Environment")), name);
  }
});

test("keeps isolated maintenance on protected main and the original 4405 queue", async () => {
  for (const mutate of [
    workflow => { workflow.jobs.maintain.if = "true"; },
    workflow => { workflow.jobs.maintain.environment = "preview"; },
    workflow => { workflow.jobs.maintain["runs-on"] = "ubuntu-24.04"; },
    workflow => { workflow.jobs.maintain.env = { NODE_OPTIONS: "--inspect" }; },
    workflow => { workflow.jobs.maintain.steps.push({ run: "env" }); },
    workflow => { workflow.on.workflow_dispatch.inputs.namespace = { type: "string" }; },
    workflow => { workflow.on.workflow_dispatch.inputs.command.options.push("adopt-any-target"); },
    workflow => { workflow.on.workflow_dispatch.inputs.command.options = workflow.on.workflow_dispatch.inputs.command.options.filter(command => command !== "plan-codex-recovery"); },
    workflow => { workflow.concurrency.group = "deploy-production"; },
  ]) {
    const workflows = await actualWorkflows();
    mutate(workflows["maintain-ack-4405.yml"]);
    assert.ok(validateWorkflowDocuments(workflows).some(error => error.startsWith("Isolated ACK maintenance")));
  }
  const workflows = await actualWorkflows();
  workflows["ci.yml"].jobs.ci.environment = "ack-4405-maintenance";
  assert.ok(validateWorkflowDocuments(workflows).some(error => error.includes("4405 Environment")));
});

test("isolated maintenance bounds download and retry time and requires trusted code before setup", async () => {
  const original = await actualWorkflows();
  const maintenance = original["maintain-ack-4405.yml"].jobs.maintain;
  const bootstrap = maintenance.steps[0];
  const archive = bootstrap.run.split("\nmetadata=")[0];
  const option = (name) => Number(archive.match(new RegExp("--" + name + " (\\d+)"))?.[1]);
  assert.equal(maintenance["timeout-minutes"], 90);
  assert.equal(bootstrap["timeout-minutes"], 15);
  assert.equal(option("speed-limit"), 4096);
  assert.equal(option("speed-time"), 60);
  assert.ok(option("max-time") > option("speed-time"));
  assert.ok(option("connect-timeout") > 0 && option("connect-timeout") < option("speed-time"));
  assert.ok(option("retry") > 0 && option("retry") <= 3);
  assert.ok(option("retry-max-time") > 0);
  // A retry started inside the window can still use the entire per-transfer limit.
  assert.ok(option("retry-max-time") + option("max-time") + 4 * 20 + 7 < bootstrap["timeout-minutes"] * 60);

  const changeRun = (before, after) => (_, step) => {
    assert.ok(step.run.includes(before), before);
    step.run = step.run.replace(before, after);
  };
  for (const [name, mutate] of [
    ["longer job", (job) => { job["timeout-minutes"] = 120; }],
    ["default job timeout", (job) => { delete job["timeout-minutes"]; }],
    ["longer bootstrap", (_, step) => { step["timeout-minutes"] = 45; }],
    ["default step timeout", (_, step) => { delete step["timeout-minutes"]; }],
    ["no connection timeout", changeRun("--connect-timeout 10 ", "")],
    ["no per-transfer cap", changeRun("--max-time 480 ", "")],
    ["30-minute attempt", changeRun("--max-time 480", "--max-time 1800")],
    ["uncapped retry window", changeRun("--retry-max-time 300 ", "")],
    ["unbounded retry window", changeRun("--retry-max-time 300", "--retry-max-time 0")],
    ["longer retry window", changeRun("--retry-max-time 300", "--retry-max-time 1800")],
    ["no low-speed detection", changeRun("--speed-limit 4096 --speed-time 60 ", "")],
    ["retry count increased", changeRun("--retry 3", "--retry 9")],
    ["continue on download failure", (_, step) => { step["continue-on-error"] = true; }],
    ["install tools after failure", (job) => { job.steps[1].if = "always()"; }],
    ["skip TLS verification", changeRun("--tlsv1.2", "--tlsv1.2 --insecure")],
    ["permit HTTP redirects", changeRun("--proto '=https'", "--proto '=http,https'")],
    ["unprotected main", (job) => { job.if = job.if.replace(" && github.ref_protected", ""); }],
    ["input source reference", (_, step) => { step.env.EXECUTOR_SOURCE_SHA = "${{ inputs.command }}"; }],
    ["short source SHA", changeRun("^[a-f0-9]{40}$", "^[a-f0-9]{7,40}$")],
    ["source ref instead of commit SHA", changeRun("/tar.gz/$EXECUTOR_SOURCE_SHA", "/tar.gz/main")],
    ["unverified commit identity", changeRun("m.sha!==process.env.EXECUTOR_SOURCE_SHA||", "")],
    ["no independent commit metadata", changeRun("https://api.github.com/", "https://codeload.github.com/")],
    ["no tree verification", changeRun('!= "$expected_tree"', '!= "$(git -C "$GITHUB_WORKSPACE" write-tree)"')],
    ["different maintenance Environment", (job) => { job.environment = "production"; }],
    ["additional contents permission", (job) => { job.permissions.contents = "write"; }],
    ["different OIDC audience", (job) => { job.steps.at(-1).env.KUBERNETES_OIDC_AUDIENCE = "other"; }],
    ["change namespace through env", (job) => { job.steps.at(-1).env.ACK_4405_NAMESPACE = "other"; }],
  ]) {
    const workflows = structuredClone(original);
    const job = workflows["maintain-ack-4405.yml"].jobs.maintain;
    mutate(job, job.steps[0]);
    assert.ok(validateWorkflowDocuments(workflows).some(error => error.startsWith("Isolated ACK maintenance")), name);
  }
});

test("isolated bootstrap downloads a progressing archive and fails closed on stalled or untrusted source", async (t) => {
  const workflow = YAML.parse(await fs.readFile(path.join(workflowDirectory, "maintain-ack-4405.yml"), "utf8"));
  await exerciseBootstrap(t, workflow.jobs.maintain.steps[0].run);
});

test("p3 executor gives progressing downloads time without exceeding the shortest bootstrap budget", async (t) => {
  const workflows = await actualWorkflows();
  const writer = workflows["preview-writer.yml"].jobs;
  const script = writer.publish_inputs.steps[0].run;
  const sites = [writer.publish_inputs, writer.apply, writer.ensure_images,
    workflows["deploy-preview.yml"].jobs.precheck_browser_site, workflows["prepare-preview-images.yml"].jobs.registry_target];
  const [archive, metadata] = script.split("\nmetadata=");
  const duration = (part, key) => Number(part.match(new RegExp("--" + key + " (\\d+)"))?.[1]);
  const maximum = duration(archive.split("then\n")[1], "max-time");
  const estimate = 60 * 17076994 / 12139733;
  assert.ok(estimate > 60 && maximum > estimate);
  assert.match(archive, /--speed-limit 4096 --speed-time 60/);
  assert.match(archive, /archive_options=\(--max-time 60\)/);
  assert.match(archive, /metadata_options=\(--max-time 20\)/);
  assert.match(metadata, /"\$\{metadata_options\[@\]\}" --retry 3 --retry-all-errors/);
  // A transfer may start just before curl's retry window closes.
  const transfer = maximum + duration(archive, "retry-max-time");
  const metadataFetch = duration(archive.split("metadata_options=(")[1], "max-time") +
    duration(archive.split("metadata_options+=")[1], "retry-max-time");
  assert.equal(transfer + metadataFetch, 385);
  for (const job of sites) {
    const step = job.steps[0];
    assert.equal(step.run, script);
    assert.equal(step.env.EXECUTOR_SOURCE_SHA, "${{ github.sha }}");
    assert.match(step.env.P3_ARCHIVE_BUDGET, /slot == 'p3'.*branch == 'main'.*source_sha == '510c6e9f731700ef4689ea7ead376f42ce6974b6'.*github.run_attempt == 1/);
    assert.ok(transfer + metadataFetch + 30 < (step["timeout-minutes"] ?? job["timeout-minutes"]) * 60);
  }
  for (const mutate of [
    step => { step.env.P3_ARCHIVE_BUDGET = "true"; },
    step => { step.run = step.run.replace("--retry-max-time 120", "--retry-max-time 600"); },
    step => { step.run = step.run.replace("--max-time 180", "--max-time 60"); },
    step => { step.run = step.run.replace("--retry-max-time 65", "--retry-max-time 0"); },
    step => { step.run = step.run.replace("--proto '=https'", "--insecure"); },
    step => { step.run = step.run.replace("m.sha!==process.env.EXECUTOR_SOURCE_SHA||", ""); },
    step => { step.run = step.run.replace('!= "$expected_tree"', '!= "$expected_tree" && false'); },
  ]) {
    const changed = structuredClone(workflows);
    mutate(changed["preview-writer.yml"].jobs.publish_inputs.steps[0]);
    assert.ok(validateWorkflowDocuments(changed).some(error => error.startsWith("Preview ")));
  }
  await exerciseBootstrap(t, script, true);
});

async function exerciseBootstrap(t, bootstrap, preview = false) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "maintenance-bootstrap-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const fixture = path.join(root, "fixture");
  const env = {
    PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", LANG: "C",
  };
  await fs.mkdir(fixture);
  await fs.writeFile(path.join(fixture, "executor"), "isolated maintenance fixture\n");
  execFileSync("git", ["-C", fixture, "init", "--quiet"], { env });
  execFileSync("git", ["-C", fixture, "add", "executor"], { env });
  const tree = execFileSync("git", ["-C", fixture, "write-tree"], { env, encoding: "utf8" }).trim();
  const content = execFileSync("git", ["-C", fixture, "archive", "--format=tar.gz", "--prefix=fixture/", tree], { env });
  const source = "a".repeat(40);
  const mismatch = "b".repeat(40);
  const download = "/AgoraIO-Extensions/agent-infra/tar.gz/" + source;
  const metadata = "/repos/AgoraIO-Extensions/agent-infra/git/commits/" + source;
  for (const [name, failure, fetchedMetadata] of [
    ["progress", undefined, true],
    ["stall", /curl: \(28\).*Operation too slow/, false],
    ["http-error", /curl: \(22\)/, false],
    ["bad-commit", /EXECUTOR_SOURCE_COMMIT_MISMATCH/, true],
    ["bad-archive", /tar:/, true],
    ["bad-tree", /EXECUTOR_SOURCE_TREE_MISMATCH/, true],
    ...(preview ? [
      ["total-timeout", /curl: \(28\).*timed out/i, false],
      ["truncated", /curl: \(18\)/, false],
      ["metadata-truncated", /curl: \(18\)/, true],
      ["truncated-retry", undefined, true],
      ["wrong-retry-tree", /EXECUTOR_SOURCE_TREE_MISMATCH/, true],
    ] : []),
  ]) {
    await t.test(name, async () => {
      const workspace = await fs.mkdtemp(path.join(root, "workspace-"));
      const runnerTemp = await fs.mkdtemp(path.join(root, "runner-"));
      const receipt = path.join(runnerTemp, "github-path");
      const requests = [];
      const server = createServer((request, response) => {
        requests.push(request.url);
        if (request.url === metadata) {
          if (name === "metadata-truncated") {
            response.writeHead(200, { "Content-Length": 100, Connection: "close" });
            response.end("{");
            return;
          }
          response.end(JSON.stringify({
            sha: name === "bad-commit" ? mismatch : source,
            tree: { sha: name === "bad-tree" || name === "wrong-retry-tree" ? mismatch : tree },
          }));
        } else if (request.url === download && name !== "http-error") {
          if ((name === "truncated" || name.includes("retry")) && requests.length === 1) {
            response.writeHead(200, { "Content-Length": content.length, Connection: "close" });
            response.end(content.subarray(0, content.length / 2));
          } else if (name === "progress" || name === "stall" || name === "total-timeout") {
            response.setHeader("Content-Length", content.length);
            response.write(content.subarray(0, 1));
            if (name === "progress") {
              let offset = 1;
              const interval = setInterval(() => {
                if (offset === 8) {
                  response.end(content.subarray(offset));
                } else {
                  response.write(content.subarray(offset, offset + 1));
                  offset += 1;
                }
              }, 200);
              response.once("close", () => clearInterval(interval));
            }
          } else {
            response.end(name === "bad-archive" ? "invalid archive" : content);
          }
        } else {
          response.writeHead(503).end();
        }
      });
      await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
      try {
        const origin = "http://127.0.0.1:" + server.address().port;
        // Keep the two curl deadlines independent in the loopback fixture.
        // For a stall keep the real speed threshold and allow multiple curl
        // sampling ticks. For a total timeout keep the 60 s low-speed window.
        // The policy tests above pin the unscaled production arguments.
        const stall = preview && name === "stall";
        const timeout = name === "total-timeout";
        const script = bootstrap
          .replaceAll(/https:\/\/(?:codeload|api)\.github\.com/g, origin)
          .replaceAll("--proto '=https'", "--proto '=http'")
          .replace(/--max-time (60|180|480)\b/g, (_, seconds) => "--max-time " + (stall ? 8 : timeout ? 1 : Number(seconds) / 60))
          .replace("--speed-time 60", timeout ? "--speed-time 60" : "--speed-time 1")
          .replace("--speed-limit 4096", stall || timeout ? "--speed-limit 4096" : "--speed-limit 1")
          .replaceAll("--retry 3", name.includes("retry") ? "--retry 1" : "--retry 0")
          .replaceAll("/home/runner/externals/node24/bin", path.dirname(process.execPath));
        const result = promisify(execFile)("bash", ["--noprofile", "--norc", "-c", script], {
          env: {
            ...env, P3_ARCHIVE_BUDGET: String(preview), RUNNER_TEMP: runnerTemp, GITHUB_WORKSPACE: workspace,
            GITHUB_PATH: receipt, EXECUTOR_SOURCE_SHA: source,
          },
          timeout: 12_000,
        });
        if (failure) {
          await assert.rejects(result, { stderr: failure });
          await assert.rejects(fs.access(receipt), { code: "ENOENT" });
        } else {
          await result;
          assert.equal((await fs.readFile(receipt, "utf8")).trim(), path.dirname(process.execPath));
        }
        assert.deepEqual(requests, [download, ...(name.includes("retry") ? [download] : []), ...(fetchedMetadata ? [metadata] : [])]);
      } finally {
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
      }
    });
  }
}

test("Agent volume maintenance runs only from protected main, keeps its Environments and shares the production write queue", async () => {
  const original = await actualWorkflows();
  const step = (w, job, name) => w.jobs[job].steps.find((entry) => entry.name === name);
  for (const [name, mutate] of [
    ["any ref", (w) => { w.jobs.plan.if = "true"; }],
    ["push trigger", (w) => { w.on.push = {}; }],
    ["new command", (w) => { w.on.workflow_dispatch.inputs.command.options.push("agent-volume-delete"); }],
    ["unbounded reference", (w) => { w.on.workflow_dispatch.inputs.agent_volume_reference.type = "choice"; }],
    ["apply leaves the production queue", (w) => { w.concurrency.group = "${{ format('read-agent-volumes-{0}', github.run_id) }}"; }],
    ["plan enters the production queue", (w) => { w.concurrency.group = w.concurrency.group.replace("inputs.command == 'agent-volume-apply'", "inputs.command != 'agent-volume-status'"); }],
    ["separate write queue", (w) => { w.concurrency.group = "deploy-production-volumes"; }],
    ["cancel an active write", (w) => { w.concurrency["cancel-in-progress"] = true; }],
    ["apply in the approval Environment", (w) => { w.jobs.apply.environment = "production-approval"; }],
    ["approval in the production Environment", (w) => { w.jobs.approve.environment = "production"; }],
    ["approval without review Environment", (w) => { delete w.jobs.approve.environment; }],
    ["apply without approval", (w) => { w.jobs.apply.if = w.jobs.apply.if.replace("needs.approve.result == 'success' && ", ""); }],
    ["apply without approval result", (w) => { delete step(w, "apply", "Apply").env.APPROVAL_RESULT; }],
    ["executor binding from a dispatch input", (w) => { step(w, "apply", "Apply").env.PLANNED_EXECUTOR_SHA = "${{ inputs.agent_volume_reference }}"; }],
    ["hosted plan", (w) => { w.jobs.plan["runs-on"] = "ubuntu-24.04"; }],
    ["GitHub Secret", (w) => { step(w, "plan", "Plan").env.KUBECONFIG_DATA = "${{ secrets.KUBECONFIG }}"; }],
    ["extra step", (w) => { w.jobs.plan.steps.push({run: "env"}); }],
  ]) {
    const workflows = structuredClone(original);
    mutate(workflows["maintain-agent-volumes.yml"]);
    assert.ok(validateWorkflowDocuments(workflows).some((error) => error.startsWith("Agent volume maintenance")), name);
  }
  // GitHub compares Environment names case-insensitively, in the string and the object form.
  for (const [environment, message] of [
    ["production-approval", "may use the production-approval Environment"],
    ["production", "may use the production Environment"],
    ["Production-Approval", "may use the production-approval Environment"],
    ["PRODUCTION", "may use the production Environment"],
    [{name: "production-approval"}, "may use the production-approval Environment"],
    [{name: "Production", url: "https://example.com"}, "may use the production Environment"],
    [{name: "PRODUCTION-APPROVAL"}, "may use the production-approval Environment"],
  ]) {
    const workflows = structuredClone(original);
    workflows["ci.yml"].jobs.ci.environment = environment;
    assert.ok(validateWorkflowDocuments(workflows).some((error) => error.startsWith("ci.yml/ci:") && error.includes(message)), JSON.stringify(environment));
  }
});

test("isolated receivers cannot widen their operations, source, material access or write queue", async () => {
  const original = await actualWorkflows();
  for (const mutate of [
    (workflow) => { workflow.on.push = {}; },
    (workflow) => { workflow.on.workflow_dispatch.inputs.namespace = { type: "string" }; },
    (workflow) => { workflow.jobs.receiver.if = workflow.jobs.receiver.if.replace(" && github.ref_protected", ""); },
    (workflow) => { workflow.jobs.receiver.permissions.actions = "write"; },
    (workflow) => { workflow.jobs.receiver.steps[2].with.repository = "fork/agent-infra"; },
    (workflow) => { workflow.jobs.receiver.steps[4].env.KUBECONFIG = "${{ secrets.PRODUCTION_KUBECONFIG }}"; },
    (workflow) => { workflow.concurrency["cancel-in-progress"] = true; },
    (workflow) => { workflow.concurrency.group = "${{ github.run_id }}"; },
  ]) {
    const workflows = structuredClone(original);
    mutate(workflows["restore-ack-4438-receivers.yml"]);
    assert.ok(validateWorkflowDocuments(workflows).some((error) => error.includes("Isolated ACK receivers")));
  }
  original["ci.yml"].jobs.ci.environment = "ack-4438-receivers";
  assert.ok(validateWorkflowDocuments(original).some((error) => error.includes("receiver Environment")));
});

test("isolated receiver source bootstrap requires bounded transfer and exact source verification", async () => {
  const original = await actualWorkflows();
  for (const [name, mutate] of [
    ["missing step deadline", (job) => { delete job.steps[0]["timeout-minutes"]; }],
    ["expanded step deadline", (job) => { job.steps[0]["timeout-minutes"] = 9; }],
    ["expanded job deadline", (job) => { job["timeout-minutes"] = 30; }],
    ["ignored failure", (job) => { job.steps[0]["continue-on-error"] = true; }],
    ["dispatch SHA", (job) => { job.steps[0].env.EXECUTOR_SOURCE_SHA = "${{ inputs.sha }}"; }],
  ]) {
    const workflows = structuredClone(original);
    mutate(workflows["restore-ack-4438-receivers.yml"].jobs.receiver);
    assert.ok(validateWorkflowDocuments(workflows).some((error) => error.includes("Isolated ACK receivers")), name);
  }

  for (const [expected, weakened] of [
    ["--speed-limit 4096 --speed-time 60 ", ""],
    ["--max-time 180", "--max-time 1800"],
    ["--max-time 20 ", "--max-time 200 "],
    ["--retry 1 --retry-delay 2", "--retry 3 --retry-delay 2"],
    ["--retry-delay 2", "--retry-delay 0"],
    ["--proto '=https' --tlsv1.2", "--insecure"],
    ["https://codeload.github.com/AgoraIO-Extensions/agent-infra", "https://codeload.github.com/fork/agent-infra"],
    ["/git/commits/$EXECUTOR_SOURCE_SHA", "/git/commits/main"],
    ["^[a-f0-9]{40}$", "^[a-f0-9]{12,40}$"],
    ["m.sha!==process.env.EXECUTOR_SOURCE_SHA||", ""],
    ['!= "$expected_tree"', '!= "$expected_tree" && false'],
  ]) {
    const workflows = structuredClone(original);
    const step = workflows["restore-ack-4438-receivers.yml"].jobs.receiver.steps[0];
    assert.ok(step.run.includes(expected), expected);
    step.run = step.run.replace(expected, weakened);
    assert.ok(validateWorkflowDocuments(workflows).some((error) => error.includes("Isolated ACK receivers")), weakened);
  }
});

test("p1 status accepts only trusted protected main and a read-only executor on the preview identity", async () => {
  for (const mutate of [
    workflow => { workflow.on.push = {}; },
    workflow => { workflow.jobs.status.if = "true"; },
    workflow => { workflow.jobs.status.environment = "production"; },
    workflow => { workflow.jobs.status.permissions.contents = "write"; },
    workflow => { workflow.jobs.status.steps[0].env.EXECUTOR_SOURCE_SHA = "${{ inputs.sha }}"; },
    workflow => { workflow.jobs.status.env = {NODE_OPTIONS: "--inspect"}; },
    workflow => { workflow.jobs.status.steps.at(-1).run += " --verbose"; },
    workflow => { workflow.jobs.status.steps.push({run: "env"}); },
  ]) {
    const workflows = await actualWorkflows();
    mutate(workflows["deploy-preview.yml"]);
    assert.ok(validateWorkflowDocuments(workflows).some(error => error.startsWith("Preview ")));
  }
  const workflows = await actualWorkflows();
  workflows["ci.yml"].jobs.ci.environment = {name: "preview"};
  assert.ok(validateWorkflowDocuments(workflows).some(error => error.includes("preview Environment")));
});

test("production and preview writes share target queues while reads stay run-scoped", async () => {
  const workflows = await actualWorkflows();
  assert.deepEqual(workflows["deploy-production.yml"].concurrency, {
    group: "${{ github.ref == 'refs/heads/main' && (inputs.command == 'deploy' || inputs.command == 'rollback' || inputs.command == 'accept') && 'deploy-production' || format('read-production-{0}', github.run_id) }}",
    "cancel-in-progress": false,
  });
  // #5508 AC-4: Agent volume Apply joins the same production write queue; Plan and Status stay run-scoped.
  assert.deepEqual(workflows["maintain-agent-volumes.yml"].concurrency, {
    group: "${{ github.ref == 'refs/heads/main' && inputs.command == 'agent-volume-apply' && 'deploy-production' || format('read-agent-volumes-{0}', github.run_id) }}",
    "cancel-in-progress": false,
  });
  assert.deepEqual(workflows["deploy-preview.yml"].concurrency, {
    group: "${{ github.ref == 'refs/heads/main' && inputs.command != 'status' && format('deploy-preview-{0}', inputs.slot || 'p1') || format('status-preview-{0}', github.run_id) }}",
    queue: "max",
    "cancel-in-progress": false,
  });
});


test("preview protects source preparation, input publisher, cluster writes and explicit destroy confirmation", async () => {
  const original = await actualWorkflows();
  for (const [label, change] of [
    ["extra workflow input", w => { w.on.workflow_dispatch.inputs.lane = {type: "string"}; }],
    ["destructive default", w => { w.on.workflow_dispatch.inputs.command.default = "destroy"; }],
    ["replace requires explicit consent", w => { w.on.workflow_dispatch.inputs.replace.default = true; }],
    ["recovery requires an explicit target", w => { w.on.workflow_dispatch.inputs.recovery_target.default = "p2"; }],
    ["source cleanup requires an explicit original attempt", w => { w.on.workflow_dispatch.inputs.original_sampling_attempt.default = "41/1"; }],
    ["source cleanup stays out of Prepare", w => { w.jobs.prepare.if += " || inputs.command == 'cleanup-browser-source'"; }],
    ["source cleanup stays out of Mirror", (_, writer) => { writer.jobs.ensure_images.if += " || github.event.inputs.command == 'cleanup-browser-source'"; }],
    ["writer waits for its own workflow", w => { w.jobs.write.concurrency = w.concurrency; }],
    ["writer passes registry secrets", w => { delete w.jobs.write.secrets; }],
    ["writers wait for verified admission", w => { w.jobs.write.if = "always()"; }],
    ["destructive changes use separate queues", w => { w.concurrency.group = "${{ inputs.command }}"; }],
    ["concurrent writes", w => { w.concurrency.group = "${{ github.run_id }}"; }],
    ["pending writes displace callers", w => { delete w.concurrency.queue; }],
    ["invalid slot is silently skipped", w => { delete w.jobs.invalid_slot; }],
    ["unknown slot can reach publisher", w => { w.jobs.write.if = w.jobs.write.if.replace("contains(fromJSON('[\"p1\",\"p2\",\"p3\",\"p4\",\"p5\"]'), inputs.slot || 'p1')", "true"); }],
    ["unknown slot starts the protected status runner", w => { w.jobs.status.if = w.jobs.status.if.replace(` && contains(fromJSON('["p1","p2","p3","p4","p5"]'), inputs.slot || 'p1')`, ""); }],
    ["namespace preparation bypasses admitted source", w => { w.jobs.write.if = w.jobs.write.if.replace("needs.namespace_source.result == 'success'", "true"); }],
    ["namespace source obtains a cluster token", w => { w.jobs.namespace_source.permissions["id-token"] = "write"; }],
    ["namespace source executes candidate checkout", w => { w.jobs.namespace_source.steps[0].with.ref = "${{ inputs.source_sha }}"; }],
    ["status reads another slot", w => { w.jobs.status.steps.at(-1).env.PREVIEW_SLOT = "p1"; }],
    ["status becomes apply", w => { w.jobs.status.steps.at(-1).run = "node deploy/ack/preview-deploy.ts"; }],
    ["candidate controls checkout", w => { w.jobs.prepare.steps[0].with.ref = "${{ inputs.source_sha }}"; }],
    ["prepare bypasses the browser site precheck", w => { delete w.jobs.prepare.needs; }],
    ["the clean site precheck skips pnpm installation", w => { w.jobs.precheck_browser_site.steps[1].run = "bash deploy/ack/install-deploy-tools.sh kubectl"; }],
    ["site precheck obtains the writer identity", w => { w.jobs.precheck_browser_site.environment = "preview"; }],
    ["image resolution drops the same-attempt browser precheck", w => { delete w.jobs.prepare.steps[4].env.PREVIEW_SITE_PRECHECK; }],
    ["publisher loses the selected browser configuration binding", (_, w) => { delete w.jobs.publish_inputs.steps[2].env.PREVIEW_SITE_PRECHECK; }],
    ["p3 source check starts on another slot", w => { w.jobs.write.if = w.jobs.write.if.replace("inputs.command == 'check-input-source' && inputs.slot == 'p3'", "inputs.command == 'check-input-source'"); }],
    ["p3 source check bypasses the source job output", w => { w.jobs.write.with.source_check = "${{ inputs.source_sha }}"; }],
    ["p3 source check also publishes", (_, w) => { delete w.jobs.publish_inputs.steps[2].if; }],
    ["p3 source check reports a private SHA", (_, w) => { w.jobs.publish_inputs.steps.at(-1).id = "publish"; }],
    ["p3 source check may mirror images", (_, w) => { w.jobs.ensure_images.if += " || github.event.inputs.command == 'check-input-source'"; }],
    ["p3 source check may apply", (_, w) => { w.jobs.apply.if += " || github.event.inputs.command == 'check-input-source'"; }],
    ["input from arbitrary branch", w => { w.jobs.prepare.if = "inputs.command == 'deploy'"; }],
    ["image job cluster token", w => { w.jobs.prepare.permissions["id-token"] = "write"; }],
    ["fabricated release output", w => { w.jobs.prepare.outputs.release = "${{ inputs.source_sha }}"; }],
    ["missing parent source freeze", w => { w.jobs.prepare.steps.splice(2,1); }],
    ["image resolution precedes source receipt", w => { const steps = w.jobs.prepare.steps; [steps[3],steps[4]] = [steps[4],steps[3]]; }],
    ["untrusted parent source reader", w => { w.jobs.prepare.steps[2].run = "node deploy/ack/preview-source.ts ${{ inputs.branch }}"; }],
    ["parent receipt lacks child run binding", w => { w.jobs.prepare.steps[2].run = "node deploy/ack/preview-source.ts plan"; }],
    ["parent preparation uses custom token", w => { w.jobs.prepare.steps[2].env.GH_TOKEN = "${{ secrets.CUSTOM_TOKEN }}"; }],
    ["unbound parent source receipt", w => { w.jobs.prepare.steps[3].with.name = "preview-parent-source"; }],
    ["missing parent source receipt ignored", w => { w.jobs.prepare.steps[3].with["if-no-files-found"] = "ignore"; }],
    ["parent receipt includes private files", w => { w.jobs.prepare.steps[3].with.path = "${{ runner.temp }}"; }],
    ["source upload action changed", w => { w.jobs.prepare.steps[3].uses = "actions/upload-artifact@" + "1".repeat(40); }],
    ["prepare prints raw release", w => { w.jobs.prepare.steps.at(-1).run += "cat preview-release.json"; }],
    ["a default fault sample would change ordinary p1 accept", w => { w.on.workflow_dispatch.inputs.pi_checkpoint_sample_sha256.default = "a".repeat(64); }],
    ["publisher obtains apply identity", (_, writer) => { writer.jobs.publish_inputs.environment = "preview"; }],
    ["publisher silently skips invalid confirmations", w => { w.jobs.write.if = w.jobs.write.if.replace("inputs.command == 'destroy'", "inputs.command == 'destroy' && inputs.confirm_slot == 'p1'"); }],
    ["publisher skips image result", w => { w.jobs.write.if = w.jobs.write.if.replace("needs.prepare.result == 'success'", "true"); }],
    ["publisher injects credential", (_, writer) => { writer.jobs.publish_inputs.steps[2].env.GH_TOKEN = "${{ github.token }}"; }],
    ["publisher runs candidate code", (_, writer) => { writer.jobs.publish_inputs.steps[0].env.EXECUTOR_SOURCE_SHA = "${{ inputs.source_sha }}"; }],
    ["preview writer drops inherited registry secrets", (w) => { delete w.jobs.write.secrets; }],
    ["apply skips publisher", (_, writer) => { writer.jobs.apply.needs = ["prepare"]; }],
    ["apply accepts failed publisher", (_, writer) => { writer.jobs.apply.if = writer.jobs.apply.if.replace("needs.publish_inputs.result == 'success'", "true"); }],
    ["apply skips confirmation", (_, writer) => { writer.jobs.apply.if = writer.jobs.apply.if.replace("github.event.inputs.confirm_slot == (github.event.inputs.slot || 'p1')", "true"); }],
    ["standalone cleanup lacks slot confirmation", (_, w) => { w.jobs.cleanup_images.if = w.jobs.cleanup_images.if.replace("github.event.inputs.confirm_slot == (github.event.inputs.slot || 'p1')", "true"); }],
    ["replace deletes preview images", (_, w) => { w.jobs.cleanup_images.if = w.jobs.cleanup_images.if.replace("github.event.inputs.command == 'destroy'", "true"); }],
    ["cleanup skips successful Apply", (_, w) => { delete w.jobs.cleanup_images.needs; }],
    ["cleanup trusts a previous attempt", (_, w) => { w.jobs.cleanup_images.steps.at(-1).env.DESTROY_ATTEMPT = "${{ github.run_attempt }}"; }],
    ["cleanup runs outside the registry queue", (_, w) => { delete w.jobs.cleanup_images.concurrency; }],
    ["cleanup drops pending registry writes", (_, w) => { delete w.jobs.cleanup_images.concurrency.queue; }],
    ["ensure drops pending registry writes", (_, w) => { w.jobs.ensure_images.concurrency.queue = "single"; }],
    ["ensure uses an unadmitted source", (_, w) => { w.jobs.ensure_images.steps.at(-1).env.PREVIEW_RELEASE = "${{ github.event.inputs.branch }}"; }],
    ["ensure uses the cluster identity", (_, w) => { w.jobs.ensure_images.permissions = {"id-token": "write"}; }],
    ["cleanup candidates from unbound inputs", (_, w) => { w.jobs.cleanup_images.steps.at(-1).env.PREVIEW_CLEANUP_IMAGES = "${{ inputs.release }}"; }],
    ["destroy target can be replaced on rerun", (_, w) => { delete w.jobs.apply.steps.find(step => step.name === "Upload preview destroy target").if; }],
    ["wrong private commit", (_, writer) => { writer.jobs.apply.steps.at(-1).env.PREVIEW_PRIVATE_SHA = "${{ github.sha }}"; }],
    ["unverified release", (_, writer) => { writer.jobs.apply.steps.at(-1).env.PREVIEW_RELEASE = "${{ inputs.branch }}"; }],
    ["apply can edit actions", (_, writer) => { writer.jobs.apply.permissions.actions = "write"; }],
    ["apply changes shell env", (_, writer) => { writer.jobs.apply.env = {NODE_OPTIONS: "--inspect"}; }],
    ["extra p1 job", w => { w.jobs.foreign = structuredClone(w.jobs.write); }],
  ]) {
    const workflows = structuredClone(original);
    change(workflows["deploy-preview.yml"], workflows["preview-writer.yml"]);
    assert.ok(validateWorkflowDocuments(workflows).some(error => error.startsWith("Preview ")), label);
  }
  for (const identity of ["preview", "preview-inputs"]) {
    const workflows = structuredClone(original);
    workflows["ci.yml"].jobs.ci.environment = {name: identity};
    assert.ok(validateWorkflowDocuments(workflows).some(error => error.includes(identity + " Environment")));
  }
});

test("p1 access checking uses the existing preview status identity and only a boolean opt-in", async () => {
  const workflows = await actualWorkflows();
  assert.deepEqual(validateWorkflowDocuments(workflows), []);
  for (const change of [
    w => { w.on.workflow_dispatch.inputs.check_access.type = "string"; },
    w => { w.on.workflow_dispatch.inputs.check_access.default = true; },
    w => { w.jobs.status.steps.at(-1).env.PREVIEW_QUERY = "${{ inputs.branch }}"; },
    w => { w.jobs.status.permissions.actions = "read"; },
    w => {
      delete w.on.workflow_dispatch.inputs.check_access;
      const step = w.jobs.status.steps.at(-1);
      step.name = "Read p1 status";
      delete step.env.PREVIEW_QUERY;
      step.run = "exec node deploy/ack/preview-status.ts status";
    },
  ]) {
    const changed = structuredClone(workflows);
    change(changed["deploy-preview.yml"]);
    assert.ok(validateWorkflowDocuments(changed).some(error => error.startsWith("Preview ")));
  }
});

test("only the fixed protected source probe receives the source configuration", async () => {
  for (const mutate of [
    workflow => { workflow.on.workflow_dispatch.inputs.source_mode.type = "string"; },
    workflow => { workflow.on.workflow_dispatch.inputs.source_mode.options.push("configured-5"); },
    workflow => { workflow.on.workflow_dispatch.inputs.source_mode.options.pop(); },
    workflow => { workflow.jobs.check.steps[2].env.MIRROR_SOURCE_MODE = "ghcr"; },
    workflow => { workflow.jobs.check.if += " || true"; },
    workflow => { workflow.jobs.check.steps[0].env.EXECUTOR_SOURCE_SHA = "${{ inputs.image }}"; },
    workflow => { workflow.jobs.check.permissions["id-token"] = "write"; },
    workflow => { workflow.jobs.check.steps[3].env.MIRROR_REGISTRY_PASSWORD = "${{ secrets.MIRROR_REGISTRY_PASSWORD }}"; },
    workflow => { workflow.jobs.check.steps[4].with.name = "mirror-receipt-${{ github.run_attempt }}"; },
  ]) {
    const workflows = await actualWorkflows();
    mutate(workflows["check-mirror-sources.yml"]);
    assert.ok(validateWorkflowDocuments(workflows).some(error => error.includes("Mirror source checks require protected main")));
  }
});

test("pilot uses the existing production Environment, identity and write queue for one protected tag dispatch", async () => {
  const source = await actualWorkflows();
  const pilot = source["deploy-pilot.yml"];
  assert.ok(pilot);
  const job = pilot.jobs.deploy;
  assert.equal(job["runs-on"], "agent-infra-pilot");
  assert.match(job.steps.at(-1).run, /unset -v "\$key"/);
  assert.ok(!job.steps.some(step => step.with?.path === "app" || step.run?.includes("run build")));
  assert.doesNotMatch(job.steps.at(-1).run, /NODE_OPTIONS|NODE_PATH|--import|--loader/);
  assert.equal(job.environment, "production");
  assert.equal(job.permissions["id-token"], "write");
  assert.equal(job.steps.at(-1).env.PRODUCTION_DEPLOY_IDENTITY, "${{ vars.PRODUCTION_DEPLOY_IDENTITY }}");
  assert.deepEqual(pilot.concurrency, {group: "deploy-production", queue: "max", "cancel-in-progress": false});
  assert.deepEqual(Object.keys(pilot.on.workflow_dispatch.inputs), ["tag"]);
  const changes = [
    workflow => { workflow.jobs.deploy["runs-on"] = "agent-infra-deploy"; },
    workflow => { workflow.jobs.deploy.steps.at(-1).run += " --import malicious.mjs"; },
    workflow => { workflow.on.push = {branches: ["main"]}; },
    workflow => { workflow.on.workflow_dispatch.inputs.sha = {type: "string"}; },
    workflow => { workflow.on.workflow_dispatch.inputs.tag.required = false; },
    workflow => { workflow.jobs.deploy.if = workflow.jobs.deploy.if.split(" && github.workflow_ref")[0]; },
    workflow => { workflow.jobs.deploy.if = "github.ref == 'refs/heads/main'"; },
    workflow => { workflow.jobs.deploy.if = "github.ref_protected"; },
    workflow => { workflow.jobs.deploy.environment = "pilot"; },
    workflow => { workflow.jobs.deploy.environment = "production-approval"; },
    workflow => { workflow.jobs.deploy["runs-on"] = "ubuntu-24.04"; },
    workflow => { delete workflow.jobs.deploy.permissions["id-token"]; },
    workflow => { workflow.jobs.deploy.steps[0].with.ref = "main"; },
    workflow => { workflow.jobs.deploy.steps.find(step => step.id === "release").env.PILOT_TAG = "v1.2.3"; },
    workflow => { workflow.jobs.deploy.steps.push({run: "pnpm -C app run build"}); },
    workflow => { workflow.jobs.deploy.steps.at(-1).env.PILOT_HELM_COMMIT = "main"; },
    workflow => { delete workflow.jobs.deploy.steps.at(-1).env.PILOT_JOB_ID; },
    workflow => { workflow.jobs.deploy.steps.at(-1).env.PILOT_PUBLICATION_SHA256 = "self-reported"; },
    workflow => { workflow.jobs.deploy.steps.at(-1).env.PILOT_TAG = "latest"; },
    workflow => { workflow.jobs.deploy.steps.at(-1).env.PRODUCTION_DEPLOY_IDENTITY = "service-account"; },
    workflow => { delete workflow.jobs.deploy.steps.at(-1).env.KUBERNETES_OIDC_AUDIENCE; },
    workflow => { workflow.jobs.deploy.steps.at(-1).run = "helm upgrade --install --atomic --wait"; },
    workflow => { workflow.jobs.deploy.steps.at(-1)["continue-on-error"] = true; },
    workflow => { workflow.jobs.deploy.steps.push({run: "echo untrusted"}); },
    workflow => { workflow.concurrency.group = "pilot-${{ inputs.tag }}"; },
    workflow => { workflow.concurrency.group = "deploy-pilot"; },
    workflow => { workflow.concurrency["cancel-in-progress"] = true; },
    workflow => { delete workflow.concurrency.queue; },
  ];
  for (const change of changes) {
    const workflows = structuredClone(source);
    change(workflows["deploy-pilot.yml"]);
    assert.ok(validateWorkflowDocuments(workflows).some(error => error.startsWith("Deploy pilot")), String(change));
  }
  for (const environment of ["PILOT", "PRODUCTION"]) {
    const other = structuredClone(source);
    other["ci.yml"].jobs.ci.environment = environment;
    assert.ok(validateWorkflowDocuments(other).some(error => error.includes(environment.toLowerCase() + " Environment")));
  }
});
