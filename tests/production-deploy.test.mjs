import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import {
	createHash,
	generateKeyPairSync,
	randomBytes,
	sign,
} from "node:crypto";
import { once } from "node:events";
import {
	appendFileSync,
	chmodSync,
	copyFileSync,
	cpSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { brotliCompressSync, gunzipSync, gzipSync } from "node:zlib";
import { parseAllDocuments, parse as parseYaml } from "yaml";
import { appSourceExports } from "../deploy/ack/app-executor.ts";
import { readCodexWorkerTemplateBindings } from "../deploy/ack/configuration-source-preflight.ts";
import { execCredential } from "../deploy/ack/github-oidc-credential.ts";
import {
	measurementAttemptLimit,
	measurementTupleKey,
	productionPreflightCutoverBoundary,
} from "../deploy/ack/preflight-attempts.ts";
import {
	preflightCapacityInputSha256,
	unpack,
} from "../deploy/ack/preflight-results.ts";
import {
	acceptOutcome,
	admissionError,
	commands,
	deploymentRepositoryLayout,
	diffChanges,
	failClosedReasons,
	gateSummary,
	historySummary,
	imageCacheSummary,
	imageSummary,
	kubeconfig,
	parseInputs,
	planApproval,
	sourceCheckoutSha,
	sourceNeeds,
	summaryMarkdown,
	usesAppSource,
	usesProductionWriteQueue,
} from "../deploy/ack/production-deploy.ts";
import { templatePreflightExpectedReply } from "../deploy/ack/production-template-measurement.ts";
import {
	assertRetainedSdkCapacityMount,
	readRetainedSdkOriginals,
	retainedSdkCapacityPlan,
} from "../deploy/ack/retained-sdk-capacity.ts";
import { templateReleaseBytes } from "../deploy/ack/retained-template-releases.ts";
import {
	baselineFiles,
	restoreSecretBaseline,
	syncSecretBaseline,
} from "../deploy/ack/secret-baseline.ts";
import {
	sdkSessionRecoveryMeasurement,
	sdkSessionWritePhase,
} from "../deploy/ack/session-compute-recovery.ts";
import { acceptanceAgentBinding } from "../deploy/ack/task-acceptance-provision.ts";
import { capacityLayoutSha256 } from "../deploy/ack/template-preflight-capacity.ts";
import { readProductionRelease } from "../deploy/release/production-release.ts";
import { releaseInputs } from "../deploy/release/release-candidate.mjs";
import { adoptTemplateValidationV2 } from "../packages/model-catalog/dist/index.mjs";
import {
	parseWorkloadExecutionCapacityV1,
	piContainerResources,
	workloadResourceConfigurationHashV1,
} from "../packages/platform-core/src/workload-resource-configuration.ts";
import { productionChartValues } from "./fixtures/ack-chart-values.ts";
import { renderAckChart } from "./support/ack-chart.ts";
import { actionsFixture } from "./support/production-baseline-actions.mjs";
import {
	evidence as baselineEvidence,
	originalLogs,
	restoredPublication,
} from "./support/production-baseline-evidence.mjs";
import {
	addVerifyToExistingGate,
	historicalRedemptionFixture,
	syntheticHistoricalScopes,
} from "./support/production-baseline-redemptions.mjs";
import {
	createRecoveryFixture,
	recoveryReference,
} from "./support/production-publication-recovery.mjs";
import {
	createReleaseHistory,
	productionReleaseFixture,
	productionVerifyAttemptJobs,
} from "./support/production-release-fixture.mjs";

const deployScript = fileURLToPath(
	new URL("../deploy/ack/production-deploy.ts", import.meta.url),
);
const registryEntry = "deploy/ack/production-template-registry.ts";
const cacheStatusEntry = "deploy/ack/template-preflight-cache-status.ts";
const measureEntry = "deploy/ack/production-template-preflight.ts";
function writeDispatchFixture(workspace, path, contents) {
	writeFileSync(join(workspace, path), contents);
	writeFileSync(join(workspace, "..", basename(path) + ".pinned"), contents);
}
const registrySources = [
	registryEntry,
	"deploy/ack/production-preflight-source.ts",
	"deploy/ack/app-executor.ts",
];
const registryValidator = "deploy/ack/standard-template-registry-preflight.ts";
const rollbackAgentSources = [
	"production-single-agent.ts",
	"production-evaluation-input.ts",
	"single-agent-input.ts",
	"single-agent-release-deploy.ts",
	"database-initialization.ts",
	"operator/single-agent-release-compat.sql",
];
const rollbackDatabaseUrl =
	"postgresql://fixture_api:synthetic-rollback-password@agent-infra-postgres.agent-infra.svc:5432/fixture_platform";
const rollbackManagedValues = JSON.stringify({
	configuration: { api: { "standard-template-target.json": "fixture" } },
	postgres: { enabled: true },
	chartSecrets: {
		enabled: true,
		items: {
			db: {
				data: { url: Buffer.from(rollbackDatabaseUrl).toString("base64") },
			},
		},
	},
	secrets: { database: "db" },
});
const rollbackDualBindingValues = JSON.stringify({
	...JSON.parse(rollbackManagedValues),
	configuration: {
		api: {
			"standard-template-target.json": "fixture",
			"standard-template-release.json": "legacy",
		},
	},
});
function registryAdapter(body = "", imports = "") {
	return `${imports}\nif (import.meta.main) process.exit(97);\nexport function registryAdmissionInputs(root, env) {\n${body}\n}`;
}
const helmSha = "a".repeat(40);
const baselineDigest = (files) =>
	createHash("sha256")
		.update(
			JSON.stringify(
				Object.keys(files)
					.sort()
					.map((path) => [path, files[path]]),
			),
		)
		.digest("hex");
const otherSha = "b".repeat(40);
const sourceSha = "c".repeat(40);
const defaultSourceSha = sourceSha;
const fixtureMeasurementTuple = {
	schemaVersion: 1,
	clusterUid: "fixture-cluster",
	namespaceUid: "fixture-namespace",
	installationId: "fixture",
	templateId: "codex",
	purpose: "capacity-and-model",
	appSource: sourceSha,
	imageDigest: `sha256:${"b".repeat(64)}`,
	driver: "codex",
	protocol: "openai-responses-v1",
	transport: "paseo-sdk-pod",
	agentCompute: "eci",
	sessionCompute: "eci",
	resourceHash: "c".repeat(64),
	budgetHash: "d".repeat(64),
	configurationHash: "e".repeat(64),
};
const fixtureLegacyEligibility = (...tuples) =>
	gzipSync(
		JSON.stringify({
			schemaVersion: 1,
			records: Object.fromEntries(
				tuples.map((tuple) => [
					measurementTupleKey(tuple),
					{
						legacy: {
							boundaryRef: productionPreflightCutoverBoundary,
							evidenceSha256: "3".repeat(64),
							outcome: "no-prior-attempt",
						},
					},
				]),
			),
		}),
	).toString("base64");
const projectionGroups = {
	current: ["codex", "claude", "opencode", "pi"].map((templateId) => ({
		...fixtureMeasurementTuple,
		templateId,
		driver: templateId,
	})),
	retained: ["a", "f"].map((digest) => ({
		...fixtureMeasurementTuple,
		imageDigest: `sha256:${digest.repeat(64)}`,
	})),
};
const executorSha = "d".repeat(40);
const executorTree = "e".repeat(40);
const executorChart = fileURLToPath(
	new URL("../deploy/ack/chart", import.meta.url),
);

test("log pruning eligibility follows the hosted production workflow queue", () => {
	const workflow = parseAllDocuments(
		readFileSync(
			new URL("../.github/workflows/deploy-production.yml", import.meta.url),
			"utf8",
		),
	)[0].toJSON();
	// #5508 AC-1: the executor accepts exactly the commands the deploy workflow offers.
	assert.deepEqual(workflow.on.workflow_dispatch.inputs.command.options, [
		...commands,
	]);
	const group = workflow.concurrency.group;
	assert.match(group, /github\.ref == 'refs\/heads\/main'/u);
	const exclusive = [...group.matchAll(/inputs\.command == '([^']+)'/gu)]
		.map((match) => match[1])
		.sort();
	assert.deepEqual(
		commands
			.filter((command) => usesProductionWriteQueue(command, "refs/heads/main"))
			.sort(),
		exclusive,
	);
	assert.equal(
		commands.some((command) =>
			usesProductionWriteQueue(command, "refs/heads/other"),
		),
		false,
	);
	assert.equal(
		commands.some((command) => usesProductionWriteQueue(command, undefined)),
		false,
	);
});

test("inputs accept only known commands, a full main commit and a rollback revision", () => {
	assert.deepEqual(parseInputs({ DEPLOY_COMMAND: "status" }), {
		command: "status",
	});
	assert.deepEqual(
		parseInputs({ DEPLOY_COMMAND: "deploy", DEPLOY_HELM_COMMIT: helmSha }),
		{ command: "deploy", helmCommit: helmSha },
	);
	assert.deepEqual(
		parseInputs({ DEPLOY_COMMAND: "rollback", DEPLOY_REVISION: "111" }),
		{ command: "rollback", revision: 111 },
	);
	assert.deepEqual(
		parseInputs({ DEPLOY_COMMAND: "verify", DEPLOY_VERSION: "v1.2.3" }),
		{ command: "verify", version: "v1.2.3" },
	);
	assert.deepEqual(
		parseInputs({
			DEPLOY_COMMAND: "deploy",
			DEPLOY_SDK_SESSION_WRITE_PHASE: "compatibility",
		}),
		{ command: "deploy", sdkWritePhase: "compatibility" },
	);
	// #5509: the two publication purposes are gone; the workflow no longer passes them.
	assert.deepEqual(
		parseInputs({
			DEPLOY_COMMAND: "deploy",
			DEPLOY_PUBLICATION_PREPARE: "true",
			DEPLOY_PUBLICATION_FORWARD: "true",
		}),
		{ command: "deploy" },
	);
	for (const env of [
		{ DEPLOY_COMMAND: "cutover" },
		// #5508: retirement is gone and Agent volumes have their own maintenance workflow.
		...[
			"retirement-plan",
			"retirement-apply",
			"agent-volume-plan",
			"agent-volume-apply",
			"agent-volume-status",
		].map((command) => ({ DEPLOY_COMMAND: command })),
		...["status", "accept"].map((command) => ({
			DEPLOY_COMMAND: command,
			DEPLOY_VERSION: "v1.2.3",
		})),
		{ DEPLOY_COMMAND: "destroy" },
		{ DEPLOY_COMMAND: "deploy", DEPLOY_HELM_COMMIT: "main" },
		{ DEPLOY_COMMAND: "deploy", DEPLOY_HELM_COMMIT: "A".repeat(40) },
		{ DEPLOY_COMMAND: "deploy", DEPLOY_HELM_COMMIT: helmSha.slice(0, 12) },
		{ DEPLOY_COMMAND: "rollback" },
		{ DEPLOY_COMMAND: "rollback", DEPLOY_REVISION: "0" },
		{ DEPLOY_COMMAND: "rollback", DEPLOY_REVISION: "1; true" },
		{ DEPLOY_COMMAND: "deploy", DEPLOY_REVISION: "3" },
		{ DEPLOY_COMMAND: "verify", DEPLOY_SDK_SESSION_WRITE_PHASE: "enabled" },
		{ DEPLOY_COMMAND: "deploy", DEPLOY_SDK_SESSION_WRITE_PHASE: "infer" },
		{
			DEPLOY_COMMAND: "deploy",
			DEPLOY_SDK_SESSION_WRITE_PHASE: "enabled",
			DEPLOY_RESUME: "47475325383/1",
		},
		...["latest", "v1.2", "v1.2.3-rc1", "1.2.3", "v1.2.3;true"].map(
			(version) => ({ DEPLOY_COMMAND: "deploy", DEPLOY_VERSION: version }),
		),
		{
			DEPLOY_COMMAND: "rollback",
			DEPLOY_REVISION: "111",
			DEPLOY_VERSION: "v1.2.3",
		},
	])
		assert.throws(
			() => parseInputs(env),
			/DEPLOY_INPUT_INVALID/u,
			JSON.stringify(env),
		);
});

test("a deployment recovery selects only the original native run and attempt", () => {
	assert.deepEqual(
		parseInputs({ DEPLOY_COMMAND: "deploy", DEPLOY_RESUME: "47475325383/1" }),
		{ command: "deploy", resume: { run: 47475325383, attempt: 1 } },
	);
	for (const env of [
		{ DEPLOY_COMMAND: "status", DEPLOY_RESUME: "47475325383/1" },
		{ DEPLOY_COMMAND: "verify", DEPLOY_RESUME: "47475325383/1" },
		{ DEPLOY_COMMAND: "deploy", DEPLOY_RESUME: "47475325383" },
		{ DEPLOY_COMMAND: "deploy", DEPLOY_RESUME: "47475325383/0" },
		{
			DEPLOY_COMMAND: "deploy",
			DEPLOY_RESUME: "47475325383/1",
			DEPLOY_VERSION: "v1.2.3",
		},
		{
			DEPLOY_COMMAND: "deploy",
			DEPLOY_RESUME: "47475325383/1",
			DEPLOY_HELM_COMMIT: helmSha,
		},
	])
		assert.throws(() => parseInputs(env), /DEPLOY_INPUT_INVALID/u);
});

test("source checkout and build cover the cache evaluator in plan and apply", () => {
	assert.deepEqual(sourceNeeds("status"), {
		checkout: false,
		build: false,
	});
	assert.deepEqual(sourceNeeds("diff"), {
		checkout: true,
		build: true,
	});
	assert.deepEqual(sourceNeeds("deploy"), {
		checkout: true,
		build: true,
	});
	assert.deepEqual(sourceNeeds("verify"), {
		checkout: true,
		build: true,
	});
	assert.deepEqual(sourceNeeds("accept"), {
		checkout: true,
		build: false,
	});
	assert.deepEqual(sourceNeeds("rollback"), {
		checkout: true,
		build: true,
	});
});

test("rollback uses the trusted public source when the release source predates the gate", () => {
	const publicSha = "d".repeat(40);
	assert.equal(sourceCheckoutSha("rollback", sourceSha, publicSha), publicSha);
	assert.equal(sourceCheckoutSha("deploy", sourceSha, publicSha), sourceSha);
	assert.equal(sourceCheckoutSha("rollback", sourceSha), sourceSha);
});

test("approval: rollback always, deploy on gate reasons, re-checked at apply", () => {
	assert.deepEqual(planApproval("rollback"), {
		required: true,
		reasons: ["rollback"],
	});
	assert.deepEqual(planApproval("deploy", []), {
		required: false,
		reasons: [],
	});
	assert.deepEqual(planApproval("deploy", ["migrations-pending"]), {
		required: true,
		reasons: ["migrations-pending"],
	});
	assert.deepEqual(planApproval("diff", ["migrations-pending"]), {
		required: false,
		reasons: [],
	});
	const base = {
		command: "deploy",
		approved: false,
		plannedReasons: [],
		currentReasons: [],
	};
	assert.equal(admissionError(base), undefined);
	assert.match(
		admissionError({ ...base, currentReasons: ["active-executions"] }),
		/not approved/u,
	);
	assert.equal(
		admissionError({
			...base,
			approved: true,
			plannedReasons: ["migrations-pending"],
			currentReasons: ["migrations-pending"],
		}),
		undefined,
	);
	assert.match(
		admissionError({
			...base,
			approved: true,
			plannedReasons: ["migrations-pending"],
			currentReasons: ["migrations-pending", "active-executions"],
		}),
		/new approval reasons since the plan: active-executions/u,
	);
	assert.match(
		admissionError({ ...base, command: "rollback" }),
		/rollback needs approval/u,
	);
	assert.equal(
		admissionError({ ...base, command: "rollback", approved: true }),
		undefined,
	);
});

test("the kubeconfig carries no token, only the OIDC exec plugin", () => {
	const config = JSON.parse(
		kubeconfig(
			"audience-1",
			"/x/github-oidc-credential.ts",
			"/ca.crt",
			"/usr/bin/node",
		),
	);
	assert.equal(
		config.clusters[0].cluster.server,
		"https://kubernetes.default.svc",
	);
	assert.equal(config.clusters[0].cluster["certificate-authority"], "/ca.crt");
	assert.deepEqual(config.users[0].user, {
		exec: {
			apiVersion: "client.authentication.k8s.io/v1",
			command: "/usr/bin/node",
			args: ["/x/github-oidc-credential.ts", "audience-1"],
			interactiveMode: "Never",
		},
	});
});

test("the protected job selects only the dedicated production ServiceAccount", () => {
	const config = (mode) =>
		JSON.parse(kubeconfig("ack", "/credential", "/ca", "/node", mode));
	const credentials = config("service-account").users[0].user;
	assert.equal(
		credentials.as,
		"system:serviceaccount:agent-infra-deployer:production-deployer",
	);
	assert.deepEqual(credentials.exec, config("").users[0].user.exec);
	assert.throws(() => config("other"), /DEPLOY_CONFIGURATION_INVALID/);
});

test("the exec credential renews a minute before the token expires", () => {
	const now = Date.UTC(2026, 10, 25, 0, 0, 0);
	const jwt = (claims) =>
		`h.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.s`;
	const credential = JSON.parse(
		execCredential(jwt({ exp: now / 1000 + 600 }), now),
	);
	assert.equal(credential.kind, "ExecCredential");
	assert.equal(credential.status.expirationTimestamp, "2026-11-25T00:09:00Z");
	assert.equal(
		JSON.parse(execCredential(jwt({ exp: now / 1000 }), now)).status
			.expirationTimestamp,
		"2026-11-25T00:00:01Z",
	);
	assert.throws(() => execCredential(jwt({}), now), /no expiry/u);
	assert.throws(() => execCredential("opaque", now), /not a JWT/u);
});

test("public receipt fields keep counts, names and booleans only", () => {
	const { reasons, summary } = gateSummary({
		kind: "agent-infra-deploy-gate",
		approvalReasons: ["active-executions"],
		rolls: ["worker"],
		activeExecutions: 2,
		migrations: {
			platform: { pending: 0, databaseAhead: false },
			directory: { error: "psql: connection to 10.0.0.5 failed" },
		},
	});
	assert.deepEqual(reasons, ["active-executions"]);
	assert.deepEqual(summary, {
		rolls: ["worker"],
		activeExecutions: 2,
		migrations: {
			platform: { pending: 0, databaseAhead: false },
			directory: { unreadable: true },
		},
	});
	assert.throws(
		() =>
			gateSummary({
				kind: "agent-infra-deploy-gate",
				approvalReasons: ["x; rm"],
				rolls: [],
			}),
		/DEPLOY_GATE_INVALID/u,
	);
	assert.deepEqual(
		diffChanges(
			"agent-infra, agent-infra-api, Deployment (apps) has changed:\n-  image: a\n+  image: b\nagent-infra, x, Secret () has been added:\n",
		),
		["Deployment/agent-infra-api changed", "Secret/x added"],
	);
	assert.deepEqual(
		historySummary([
			{
				revision: 112,
				status: "deployed",
				updated: "2026-11-25T11:09:19.293766+08:00",
				description: "Upgrade complete",
			},
		]),
		[
			{
				revision: 112,
				status: "deployed",
				updated: "2026-11-25T11:09:19.293766+08:00",
			},
		],
	);
	const markdown = summaryMarkdown({
		schemaVersion: 1,
		kind: "agent-infra-production-deploy",
		phase: "plan",
		command: "deploy",
		helmCommit: helmSha,
		sourceSha,
		revisionBefore: 112,
		approval: { required: true, reasons: ["active-executions"] },
		gate: summary,
		steps: [{ name: "gate", exitCode: 0, seconds: 3 }],
		passed: true,
		log: "deploy-log-1-1-plan",
	});
	assert.match(markdown, /required: active-executions/u);
	assert.match(markdown, /directory unreadable/u);
	assert.doesNotMatch(markdown, /10\.0\.0\.5|psql/u);
});

// End to end through main() with stub kubectl, git, helm, pnpm and a stub deploy.sh that records calls.
const internalPrefix = "registry.internal.invalid/team/agent-infra";
const imageCheck = (missing) => ({
	schemaVersion: 1,
	kind: "agent-infra-image-registry-check",
	prefix: internalPrefix,
	passed: !missing,
	checked: 2,
	images: [
		{
			repository: `${internalPrefix}/platform-api`,
			digest: `sha256:${"1".repeat(64)}`,
			status: "present",
		},
		{
			repository: `${internalPrefix}/agent-runtime-codex`,
			digest: `sha256:${"2".repeat(64)}`,
			status: missing ? "missing" : "present",
		},
	],
});

const syntheticSecret = Buffer.concat([
	Buffer.from("test-only-baseline-marker"),
	Buffer.from([0, 255, 10]),
]);

const materialManifest = JSON.stringify({
	items: { example: { keys: { key: "material/key" } } },
});
const manifestReceipt = {
	path: "secrets.json",
	sha256: createHash("sha256").update(materialManifest).digest("hex"),
};
const encodedManifest = Buffer.from(materialManifest).toString("base64");

const bindingTemplates = ["claude", "codex", "opencode", "pi"];
const bindingDigest = (char) => `sha256:${char.repeat(64)}`;
// Names in the order the executor writes them; one character per digest.
const bindingDigests = (chars) =>
	Object.fromEntries(
		["CLAUDE", "CODEX", "OPENCODE", "PI", "RUNTIME_HOST", "WORKER"].map(
			(name, index) => [name, bindingDigest(chars[index])],
		),
	);
// The harness release: codex 6, claude 7, opencode 8, pi 9, RuntimeHost 5, Worker 3.
const releaseBindingDigests = bindingDigests("768953");
function syntheticImageBindings(currentDigests, retainedChar = "e") {
	const row = (role, id, imageDigest) => ({
		templateId: id,
		imageDigest,
		...(role === "worker"
			? { imageRepository: `bindings-marker.invalid/agent-runtime-${id}` }
			: {}),
		driver: `${id}-driver`,
		protocol: "fixture-protocol",
		...(role === "api" ? { reasoningLevels: [] } : {}),
		...(id === "codex" ? { transport: "paseo-sdk-pod" } : {}),
	});
	const rows = (role) =>
		bindingTemplates.flatMap((id) => [
			row(role, id, bindingDigest(retainedChar)),
			row(role, id, currentDigests[id.toUpperCase()]),
		]);
	return Buffer.from(
		`${JSON.stringify(
			{
				registry: {
					endpoint: "https://bindings-marker.invalid",
					imageReferencePrefix: "bindings-marker.invalid",
				},
				digests: currentDigests,
				bindings: { api: rows("api"), worker: rows("worker") },
			},
			null,
			2,
		)}\n`,
	);
}
const bindingsPath = `release-config/${sourceSha}/image-bindings.json`;
// The harness checkout's bindings file, as an unchanged cluster baseline stores it.
const unchangedBindings = syntheticImageBindings(
	releaseBindingDigests,
).toString("base64");
const bindingsReceipt = {
	path: bindingsPath,
	sha256: createHash("sha256")
		.update(syntheticImageBindings(releaseBindingDigests))
		.digest("hex"),
};

function taskAcceptanceFixture(
	root,
	lane,
	manifests,
	{ acceptExit, acceptRevision, acceptFields },
) {
	const trace = join(root, "task-calls");
	writeFileSync(trace, "");
	const origin = "https://task-fixture.invalid";
	const ownerId = "task-owner-fixture";
	const pullPrefix = "mirror.invalid/task/image";
	const owner = `papi_${"T".repeat(43)}`;
	const application = {
		id: "task-application-fixture",
		credential: `papi_${"U".repeat(43)}`,
		bodies: Object.fromEntries(
			Object.keys(manifests["templates-amd64"].images).map((templateId) => [
				templateId,
				{
					schemaVersion: 3,
					source: { kind: "standard", templateId },
				},
			]),
		),
	};
	const agents = Object.fromEntries(
		Object.entries(manifests["templates-amd64"].images).map(([id, image]) => {
			const { agentId } = acceptanceAgentBinding({
				templateId: id,
				principalId: application.id,
			});
			const name =
				"agent-" +
				createHash("sha256").update(agentId).digest("hex").slice(0, 32);
			return [
				id,
				{
					agentId,
					name,
					conversationId: `task-conversation-${id}`,
					executionId: `task-execution-${id}`,
					image: `${pullPrefix}/agent-runtime-${id}@${image.digest}`,
				},
			];
		}),
	);
	const laneFile = join(lane, "environments/prod/lane.json");
	const laneValues = JSON.parse(readFileSync(laneFile, "utf8"));
	const taskLane = join(root, "task-lane.json");
	writeFileSync(
		taskLane,
		JSON.stringify({
			...laneValues,
			images: { ...laneValues.images, pullPrefix },
		}),
	);
	const installation = join(root, "task-installation.json");
	writeFileSync(
		installation,
		JSON.stringify({
			namespaceUid: "11111111-1111-4111-8111-111111111111",
			installationId: "fixture",
		}),
	);
	writeFileSync(
		join(lane, "environments/prod/oidc-acceptance.json"),
		JSON.stringify({
			origin,
			receiptSha256: "a".repeat(64),
			users: {
				boundInDeploymentIdentities: true,
				owner: createHash("sha256").update(ownerId).digest("hex").slice(0, 16),
			},
		}),
	);
	const fixture = join(root, "task-agents.json");
	writeFileSync(fixture, JSON.stringify(agents));
	const signalMarker = join(root, "accept-receipt.json");
	const preload = join(root, "task-command-fixture.mjs");
	writeFileSync(
		preload,
		`
import fs, { appendFileSync, lstatSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
if (process.argv[1]?.endsWith("/production-task-acceptance-command.ts")) {
	const env = process.env;
	const trace = ${JSON.stringify(trace)};
	const agents = ${JSON.stringify(agents)};
	const owner = ${JSON.stringify(owner)};
	const application = ${JSON.stringify(application)};
	const ownerId = ${JSON.stringify(ownerId)};
	const log = (...event) => appendFileSync(trace, JSON.stringify(event) + "\\n");
	log("command", ...process.argv.slice(1), env.GITHUB_RUN_ID, env.GITHUB_RUN_ATTEMPT, env.AGENT_INFRA_ACCEPTANCE_REVISION);
	if (lstatSync(env.AGENT_INFRA_TASK_ACCEPTANCE_FILE).mode & 0o077) throw Error("fixture input is public");
	if (env.ACTIONS_RESULTS_URL || env.ACTIONS_RUNTIME_TOKEN || env.ACTIONS_RUNTIME_URL) throw Error("fixture artifact environment crossed into acceptance");
	if (env.FAIL_PRIVATE_STAGE === "accept") {
		process.stderr.write("TASK_ACCEPTANCE_FAILED: private-session-5510 https://private-5510.invalid token=private-key-5510\\n");
		process.exit(1);
	}
	const write = fs.writeFileSync;
	fs.writeFileSync = (file, text, options) => {
		if (typeof file === "string" && /\\/prod-task-[A-Za-z0-9]+\\/receipt\\.json$/u.test(file)) {
			log("receipt", file);
			write(${JSON.stringify(signalMarker)}, "done");
			if (env.TASK_FIXTURE_FAILURE === "receipt-symlink") {
				const target = ${JSON.stringify(join(root, "outside-task-receipt.json"))};
				write(target, text, { mode: 0o600 });
				return fs.symlinkSync(target, file);
			}
			const overrides = ${JSON.stringify(acceptFields)};
			if (${acceptRevision} !== 112 || Object.keys(overrides).length) text = JSON.stringify({ ...JSON.parse(text), revision: ${acceptRevision}, ...overrides });
		}
		return write(file, text, options);
	};
	syncBuiltinESMExports();
	if (${acceptExit} !== 0) process.once("beforeExit", () => { process.exitCode = ${acceptExit}; });
	globalThis.fetch = async (input, init) => {
		const url = new URL(input);
		const path = url.pathname;
		const method = init?.method ?? "GET";
		const auth = new Headers(init.headers).get("authorization");
		log("fetch", method, path, auth === "Bearer " + owner ? "owner" : auth === "Bearer " + application.credential ? "application" : "unverified");
		if (url.origin !== ${JSON.stringify(origin)}) throw Error("unexpected fixture origin");
		if (path === "/api/v2/me/api-identity" && auth === "Bearer " + owner)
			return Response.json({ schemaVersion: 1, credentialId: "fixture-credential", principal: { kind: "user", id: env.TASK_FIXTURE_FAILURE === "owner" ? "other-owner" : ownerId } });
		if (path === "/api/v2/agents" && method === "POST" && auth === "Bearer " + application.credential) {
			const { agentId } = agents[JSON.parse(init.body).source.templateId];
			return Response.json({ schemaVersion: 1, agentId, replayed: false }, { status: 201 });
		}
		const [id, agent] = Object.entries(agents).find(([, item]) => path.includes(item.agentId) || path.includes(item.executionId) || url.searchParams.get("executionId") === item.executionId) ?? [];
		if (path === "/api/v1/audit" && auth === "Bearer " + application.credential) {
			if (!agent) return Response.json({ nextCursor: null, items: [] });
			const { agentId, conversationId, executionId } = agent;
			return Response.json({ nextCursor: null, items: [{ schemaVersion: 1, auditId: "fixture-audit", result: "accepted",
				action: "task.authorization.accepted", agentId, conversationId, executionId,
				subject: { kind: "execution", subjectId: executionId }, actor: { kind: "application", actorId: application.id },
				authorizationRecordId: "fixture-authorization", originalPrincipal: { kind: "application", id: application.id } }] });
		}
		if (!agent) throw Error("private task fixture response");
		const { agentId, conversationId, executionId } = agent;
		if (path === "/api/v2/agents/" + agentId && auth === "Bearer " + owner)
			return Response.json({ schemaVersion: 2, agentId, source: { kind: "standard", templateId: id }, configuration: { owners: [{ userId: ownerId }] } });
		if (auth !== "Bearer " + application.credential) throw Error("wrong task principal");
		if (path.endsWith("/state")) return Response.json({ schemaVersion: 1, agentId, status: "available", serviceAvailability: "ready" });
		if (path.endsWith("/cancel")) {
			if (env.SIGNAL_TEST_MARKER) write(env.SIGNAL_TEST_MARKER + ".received", "cleaned");
			return Response.json({}, { status: 202 });
		}
		if (method === "POST") {
			if (env.TASK_FIXTURE_FAILURE === "unknown") throw Error("private task fixture response");
			return Response.json({ schemaVersion: 1, status: "accepted", conversationId, executionId, messageId: "fixture-message" }, { status: 202 });
		}
		if (env.SIGNAL_TEST_MARKER) {
			write(env.SIGNAL_TEST_MARKER, "ready");
			await new Promise((_, reject) => {
				const timer = setTimeout(() => reject(Error("fixture signal missing")), 5_000);
				init.signal.addEventListener("abort", () => { clearTimeout(timer); reject(init.signal.reason); }, { once: true });
			});
		}
		const base = { kind: "event", conversationId, executionId };
		return Response.json({ schemaVersion: 1, status: "completed", output: "READY", conversationId, executionId, events: [
			{ ...base, type: "execution.operation", payload: { kind: "model", phase: "completed", operationRef: "op", attemptRef: "attempt", model: { modelId: "fixture-model" } } },
			{ ...base, type: "text.delta", payload: { text: "READY" } },
		] });
	};
}
`,
	);
	return {
		trace,
		preload,
		fixture,
		taskLane,
		installation,
		input: { owner, application },
		values: {
			publicOrigin: origin,
			platformWeb: { loginMode: "oidc" },
			imageCaches: { images: Object.values(agents).map(({ image }) => image) },
			configuration: {
				api: {
					"deployment-identities.json": Buffer.from(
						JSON.stringify({ subjects: { owner: { userId: ownerId } } }),
					).toString("base64"),
				},
			},
		},
	};
}

function harness({
	main: remoteMain = helmSha,
	gateReasons = [],
	missingImage = false,
	publication = true,
	settled = true,
	liveVersion,
	staleApi = false,
	legacy = false,
	invalidRelease = false,
	migrationReceipt = false,
	historyReadable = true,
	helmHistoryNamespace,
	statusCluster = { kubeSystemUid: "test-cluster" },
	ordinaryReadback = false,
	adoptionReadback = false,
	verifyInstallation = false,
	baselineFixture = false,
	installed = true,
	contract = true,
	promotionTag,
	acceptance = false,
	acceptExit = 0,
	acceptRevision = 112,
	acceptFields = {},
	postAcceptRevision,
	standardTemplateRegistry = false,
	liveCodexDigest,
	networkEvidence,
	rollbackEvidence,
	rollbackHistory,
	rollbackReadback,
	platformSessionAdmission = [],
	bridgeMeasurement,
	recoveryMeasurement,
	sdkRolloutReadback = false,
	sessionRecoveryManifest,
	networkConfig,
	capacity = "{}",
	acsSession = false,
	preflightArchiveCompute,
	preflightReady = true,
	retainedReady = true,
	projectionRetainedMisses,
	measuredValidation,
	measurementFails = false,
	sameInstallation = true,
	revisionChangesDuringMeasurement = false,
	livePreflightMismatch = false,
	logStorage = false,
	racedLog = false,
	historyInput,
	historyManifest,
	formalHelm,
	cachePreparation,
	outsideLayout = [],
	publicationRecovery = false,
	templatePublication = false,
	evaluationStaged = false,
	imageBindings = true,
	omitPublishedImage,
	appSource = {},
	selectedRelease,
	sourceAncestry = "ahead",
} = {}) {
	const sourceSha = selectedRelease?.source.sha ?? defaultSourceSha;
	const selectedVersion = selectedRelease?.version ?? "v1.2.3";
	const publish = () => publicationRun(selectedRelease);
	const root = realpathSync(mkdtempSync(join(tmpdir(), "production-deploy-")));
	const bin = join(root, "bin");
	const temp = join(root, "temp");
	const fixture = join(root, "fixture");
	mkdirSync(bin);
	mkdirSync(temp);
	const workspace = join(root, "executor-source");
	mkdirSync(join(workspace, "deploy", "ack"), { recursive: true });
	mkdirSync(join(workspace, ".git"));
	const yaml = join(root, "package");
	const yamlPackage = dirname(
		fileURLToPath(import.meta.resolve("yaml/package.json")),
	);
	mkdirSync(yaml);
	if (ordinaryReadback) {
		cpSync(yamlPackage, yaml, { recursive: true });
		const ack = fileURLToPath(new URL("../deploy/ack/", import.meta.url));
		for (const name of readdirSync(ack).filter((name) =>
			/\.(?:mjs|ts)$/u.test(name),
		))
			copyFileSync(join(ack, name), join(workspace, "deploy/ack", name));
		cpSync(
			join(ack, "chart/files"),
			join(workspace, "deploy/ack/chart/files"),
			{ recursive: true },
		);
		for (const relative of [
			"deploy/ack/production-action",
			"packages/platform-core/src",
			"packages/contracts/src",
		]) {
			const source = fileURLToPath(new URL(`../${relative}`, import.meta.url));
			cpSync(source, join(workspace, relative), {
				recursive: true,
				filter: (path) => !path.split("/").includes("node_modules"),
			});
		}
	} else {
		writeFileSync(
			join(yaml, "package.json"),
			'{"name":"yaml","version":"2.8.3"}',
		);
	}
	writeFileSync(
		join(workspace, "deploy", "ack", "fetch-deploy-tool.sh"),
		[
			"fetch() {",
			'  [[ "$1" == https://registry.npmmirror.com/yaml/-/yaml-2.8.3.tgz ]] || return 1',
			'  tar -czf "$3" -C "$GITHUB_WORKSPACE/.." package',
			"}",
		].join("\n"),
	);
	writeFileSync(
		join(temp, "executor-commit.json"),
		JSON.stringify({ sha: executorSha, tree: { sha: executorTree } }),
	);
	for (const file of rollbackAgentSources) {
		const path = join(workspace, "deploy/ack", file);
		mkdirSync(dirname(path), { recursive: true });
		copyFileSync(join(dirname(deployScript), file), path);
	}
	const verifier = join(root, "executor-preflight-verify.ts");
	writeFileSync(
		verifier,
		`
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, fstatSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { parse } from "yaml";
import typescript from "typescript";
const args = process.argv.slice(2);
  const [rootFlag, deploymentRoot, envFlag, environment, operation, renderedFlag, manifest, capacityFlag, capacity] = args;
  if (rootFlag !== "--deployment-root" || realpathSync(deploymentRoot) !== realpathSync(process.cwd() + "/agent-infra") ||
      parse("schemaVersion: 1").schemaVersion !== 1 || typescript.version !== "6.0.3" ||
      JSON.parse(readFileSync(process.env.GITHUB_WORKSPACE + "/node_modules/yaml/package.json", "utf8")).version !== "2.8.3") process.exit(6);
  if (envFlag !== "--env" || environment !== "prod" || !["--verify-live", "--verify-capacity-mount"].includes(operation) ||
      renderedFlag !== "--rendered" || !readFileSync(manifest, "utf8") ||
      (capacityFlag && capacityFlag !== "--ordinary-readback-input")) process.exit(7);
  const tree = process.env.AGENT_INFRA_NETWORKPOLICY_SOURCE_TREE;
  if ((operation === "--verify-capacity-mount" || capacityFlag) ? tree !== "${executorTree}" :
      (tree && tree !== "${executorTree}")) process.exit(6);
  const inheritedArtifact = (() => { try { return fstatSync(3).isFile(); } catch { return false; } })();
  if (inheritedArtifact || process.env.ACTIONS_RUNTIME_TOKEN) process.exit(8);
  if ((statSync(manifest).mode & 0o777) !== 0o600) process.exit(8);
  if (operation === "--verify-capacity-mount") {
    if (capacityFlag || !manifest.endsWith("/rendered.yaml")) process.exit(7);
    const archive = process.env.AGENT_INFRA_PREFLIGHT_ARCHIVE_FILE;
    if (archive && ((statSync(archive).mode & 0o777) !== 0o600 || !readFileSync(archive, "utf8"))) process.exit(8);
    const trace = ${JSON.stringify(join(root, "ordinary-read-events"))};
    if (existsSync(trace)) appendFileSync(trace, "capacity before write\\n");
    if (process.env.VERIFY_MOUNT_FAILURE === "1") {
      console.error("RETAINED_SDK_CAPACITY_MISSING");
      process.exit(2);
    }
    process.exit(0);
  }
  appendFileSync(${JSON.stringify(join(root, "verify-reads"))}, "capacity" + (capacity ? " scoped" : "") + "\\n");
  if (process.env.CHECK_ADOPTED_KEY === "1") {
    const key = readFileSync(deploymentRoot + "/.secrets/prod/material/key");
    if (createHash("sha256").update(key).digest("hex") !== ${JSON.stringify(createHash("sha256").update(syntheticSecret).digest("hex"))} ||
      existsSync(deploymentRoot + "/.secrets/prod/material/checkout-only")) process.exit(9);
  }
  if (process.env.LOSE_HISTORY_AFTER_VERIFY === "1" || process.env.LOSE_FINAL_HISTORY === "1")
    writeFileSync(process.env.RUNNER_TEMP + "/verify-failed", "");
  if (process.env.VERIFY_FAILURE === "capacity" || process.env.LOSE_FINAL_HISTORY === "1") {
    console.error("PREFLIGHT_CAPACITY_WORKER_FIXTURE: private-verify-fixture.invalid");
    process.exit(19);
  }
  if (capacity) writeFileSync(capacity, JSON.stringify({ policy: {}, profiles: [] }), { mode: 0o600 });
  process.exit(0);
`,
	);
	copyFileSync(
		verifier,
		join(workspace, "deploy/ack/template-preflight-verify.ts"),
	);
	const pinnedRegistry = join(root, "production-template-registry.ts");
	copyFileSync(
		join(dirname(deployScript), "production-template-registry.ts"),
		pinnedRegistry,
	);
	for (const path of registrySources)
		copyFileSync(
			fileURLToPath(new URL(`../${path}`, import.meta.url)),
			join(workspace, path),
		);
	writeFileSync(
		join(workspace, registryValidator),
		"// unconfigured fixture\n",
	);
	copyFileSync(
		join(workspace, registryValidator),
		join(root, "registry-validator.ts"),
	);
	const liveClusterUid = adoptionReadback
		? "22222222-2222-4222-8222-222222222222"
		: "test-cluster";
	mkdirSync(join(fixture, "agent-infra", "environments", "prod"), {
		recursive: true,
	});
	writeFileSync(
		join(fixture, "agent-infra", "environments", "prod", "lane.json"),
		JSON.stringify({
			release: "agent-infra",
			namespace: "agent-infra",
			helmHistoryNamespace,
			...(ordinaryReadback && { ordinaryProductionReadback: 1 }),
			source: { sha: sourceSha },
			productionHosts: [],
			cluster: adoptionReadback
				? { kubeSystemUid: liveClusterUid }
				: statusCluster,
			...(formalHelm && {
				cluster: { kubeSystemUid: "test-cluster" },
				images: { pullPrefix: "registry.invalid/test" },
				productionHosts: [],
			}),
			...(standardTemplateRegistry ? { standardTemplateRegistry: {} } : {}),
		}),
	);
	if (contract) {
		mkdirSync(join(fixture, "agent-infra/scripts"), { recursive: true });
		writeFileSync(
			join(fixture, "agent-infra/scripts/deployment-release.mjs"),
			"export const fixture=true;",
		);
		writeFileSync(
			join(fixture, "agent-infra/scripts/standard-template-registry-gate.mjs"),
			registryAdapter(),
		);
	}
	const baseline = join(fixture, "agent-infra/.secrets/prod");
	mkdirSync(join(baseline, "material"), { recursive: true });
	writeFileSync(join(baseline, "material/key"), syntheticSecret);
	if (verifyInstallation)
		writeFileSync(
			join(baseline, "material/installation.json"),
			JSON.stringify({
				installationId: appSource.productionRenderer
					? "33333333-3333-4333-8333-333333333333"
					: "fixture",
				namespaceUid: "11111111-1111-4111-8111-111111111111",
			}),
		);
	writeFileSync(join(baseline, "secrets.json"), materialManifest);
	mkdirSync(join(baseline, "config/api"), { recursive: true });
	symlinkSync("../../material/key", join(baseline, "config/api/key"));
	writeFileSync(
		join(baseline, "config/api/template-validation-codex.json"),
		"synthetic preflight",
	);
	const releaseConfig = join(baseline, "release-config", sourceSha);
	if (imageBindings) {
		mkdirSync(releaseConfig, { recursive: true });
		writeFileSync(
			join(releaseConfig, "image-bindings.json"),
			syntheticImageBindings(releaseBindingDigests),
		);
	}
	for (const result of [
		"evidence/run",
		"worker/execution-capacity-profiles.json",
	]) {
		const dest = join(releaseConfig, result);
		mkdirSync(dirname(dest), { recursive: true });
		writeFileSync(dest, "synthetic preflight");
	}
	const clusterBaseline = join(root, "cluster-baseline.json");
	const adoptedClusterBaseline = join(root, "adopted-cluster-baseline.json");
	const settings = join(
		fixture,
		"agent-infra/environments/prod/template-preflight.json",
	);
	writeFileSync(settings, "adopted settings");
	const lane = join(fixture, "agent-infra");
	for (const file of ["values-prod.yaml", "values-generic-chart-prod.yaml"])
		writeFileSync(join(lane, file), "{}\n");
	// #5509: hand-written IDs the executor must ignore; JSON is YAML.
	if (templatePublication)
		writeFileSync(
			join(lane, "values-prod.yaml"),
			JSON.stringify({
				automaticTemplatePublication: {
					enabled: true,
					origin: "https://publication.test",
					publicationIds: Object.fromEntries(
						["claude", "codex", "opencode", "pi"].map((id) => [
							id,
							`old-${id}`,
						]),
					),
				},
				publicationAdminIngress: {
					publicationIds: ["old-codex"],
					sourceNetwork: { address: "127.0.0.1", prefixLength: 32 },
				},
			}),
		);
	const files = {
		"worker/execution-capacity-profiles.json":
			"config/worker/execution-capacity-profiles.json",
	};
	const proof = `evidence/capacity/${createHash("sha256").update("{}").digest("hex")}.json`;
	files[proof] = proof;
	for (const id of ["codex", "claude", "opencode", "pi"]) {
		const config = `api/template-validation-${id}.json`;
		files[config] = `config/${config}`;
		for (const kind of ["candidate", "preflight"]) {
			const path = `evidence/template-validation/${id}/${kind}.json`;
			files[path] = path;
		}
	}
	for (const path of Object.values(files)) {
		const file = join(lane, ".secrets", "prod", path);
		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(file, "{}");
	}
	const bridgeSource = join(root, "bridge-measurement");
	const bridgeMeasured =
		bridgeMeasurement &&
		JSON.parse(
			gunzipSync(
				Buffer.from(
					bridgeMeasurement.values.deploymentPreflightResults,
					"base64",
				),
			),
		)[0];
	const bridgeSelectsAcs =
		bridgeMeasurement?.values.sessionRuntimeScheduling.compute === "acs";
	const bridgeCapacity =
		bridgeMeasured &&
		Object.entries(bridgeMeasured.files)
			.filter(([key]) => key.startsWith("evidence/capacity/"))
			.map(([, encoded]) => ({
				encoded,
				receipt: JSON.parse(Buffer.from(encoded, "base64").toString("utf8")),
			}))
			.find(
				({ receipt }) => receipt.sessionRuntimePlacement?.compute === "acs",
			);
	const freshMeasurement = bridgeCapacity
		? {
				...fixtureMeasurementTuple,
				appSource: sourceSha,
				imageDigest: bridgeCapacity.receipt.imageDigest,
				sessionCompute: "acs",
				resourceHash: bridgeCapacity.receipt.resourceConfigurationHash,
			}
		: fixtureMeasurementTuple;
	const bridgeFiles =
		bridgeMeasured &&
		Object.fromEntries(
			Object.keys(bridgeMeasured.files).map((key) => [
				key,
				key.startsWith("evidence/") ? key : `config/${key}`,
			]),
		);
	if (bridgeMeasured) {
		for (const [key, name] of Object.entries(bridgeFiles)) {
			const file = join(bridgeSource, name);
			mkdirSync(dirname(file), { recursive: true });
			writeFileSync(file, Buffer.from(bridgeMeasured.files[key], "base64"));
		}
	}
	const recoverySnapshot =
		recoveryMeasurement &&
		unpack(recoveryMeasurement.values.deploymentPreflightResults)[0];
	const recoverySource = join(root, "recovery-measurement");
	const recoveryTuple = { ...fixtureMeasurementTuple, appSource: sourceSha };
	const recoveryFiles =
		recoverySnapshot &&
		Object.fromEntries(
			Object.keys(recoverySnapshot.files).map((key) => [
				key,
				key.startsWith("evidence/") ? key : "config/" + key,
			]),
		);
	for (const [key, name] of Object.entries(recoveryFiles || {})) {
		const file = join(recoverySource, name);
		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(file, Buffer.from(recoverySnapshot.files[key], "base64"));
	}
	const recoveryCapacity =
		recoverySnapshot &&
		Object.entries(recoverySnapshot.files).find(([key]) =>
			key.startsWith("evidence/capacity/"),
		)?.[1];
	mkdirSync(join(lane, "scripts"), { recursive: true });
	writeDispatchFixture(
		workspace,
		cacheStatusEntry,
		`
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, fstatSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
const [rootFlag, deploymentRoot, ...args] = process.argv.slice(2);
const cwd = process.cwd();
const expectedRoot = realpathSync(join(process.env.RUNNER_TEMP, "deploy-executor/helm/agent-infra"));
const [envFlag, lane, operation, renderedFlag, rendered] = args;
if (rootFlag !== "--deployment-root" || deploymentRoot !== expectedRoot || cwd !== join(expectedRoot, "..") ||
  envFlag !== "--env" || lane !== "prod" || operation !== "--cache-status" || renderedFlag !== "--rendered" ||
  args.length !== 5 || (statSync(rendered).mode & 0o777) !== 0o600 ||
  process.env.AGENT_INFRA_KUBECONFIG !== process.env.KUBECONFIG || process.env.ACTIONS_RUNTIME_TOKEN ||
  (() => { try { return fstatSync(3).isFile(); } catch { return false; } })()) process.exit(95);
appendFileSync(${JSON.stringify(join(root, "protected-cache-calls"))}, process.env.AGENT_INFRA_PRODUCTION_PHASE + "\\n");
const drift = process.env.TEST_CACHE_TOOL_DRIFT;
if (drift) {
  const file = drift === "manifest" ? rendered : drift === "release" ? process.env.AGENT_INFRA_RELEASE_FILE : import.meta.filename;
  const replacement = file + ".replacement";
  writeFileSync(replacement, readFileSync(file), { mode: 0o600, flag: "wx" });
  renameSync(replacement, file);
}
const deploymentUrl = pathToFileURL(deploymentRoot + "/scripts/");
const files = ${JSON.stringify(files)};
if (process.env.FAIL_CACHE_STATUS === "yes") process.exit(8);
if (process.env.REQUIRE_RETAINED_SDK_ORIGINALS === "1" &&
    !existsSync(process.env.AGENT_INFRA_RETAINED_SDK_ORIGINALS_FILE ?? "")) process.exit(9);
if (process.env.CHECK_SESSION_RECOVERY_VERIFY === "1" &&
    (process.env.AGENT_INFRA_NETWORKPOLICY_SOURCE_TREE !== "${executorTree}" ||
     !existsSync(process.env.GITHUB_WORKSPACE + "/node_modules/yaml/package.json"))) process.exit(7);
if (process.env.CHECK_ACS_PREFLIGHT_RUNTIME === "1" &&
    !existsSync(process.env.AGENT_INFRA_SOURCE_WORKTREE + "/packages/agent-runtime/dist/index.mjs")) process.exit(8);
if (${Boolean(bridgeMeasured)}) {
  if (process.env.BASELINE_TEST_MEASUREMENT_BUDGET) {
    console.log(JSON.stringify({sameInstallation:true, current:false, retained:false,
      capacityInputSha256:${JSON.stringify(bridgeMeasured?.capacity ?? "")}, codexOnly:true, releaseScoped:false,
      files:${JSON.stringify(bridgeFiles)}, protectedToolProtocolVersion:1,
      measurementTuples:[{...${JSON.stringify(fixtureMeasurementTuple)}, appSource:${JSON.stringify(sourceSha)},
        budgetHash:process.env.BASELINE_TEST_MEASUREMENT_BUDGET}]}));
    process.exit(0);
  }
  if (${Boolean(recoverySnapshot)} && ((process.env.DEPLOY_COMMAND === "deploy" && process.env.DEPLOY_BASELINE_CONFIRMATION) || existsSync(${JSON.stringify(join(root, "candidate-adopted"))}))) {
    const files = ${JSON.stringify(recoveryFiles || {})};
    const values = ${JSON.stringify(recoverySnapshot?.files ?? {})};
    const root = new URL("../.secrets/prod/", deploymentUrl);
    const valid = key => existsSync(new URL(files[key], root)) &&
      readFileSync(new URL(files[key], root)).toString("base64") === values[key];
    const current = valid("api/template-validation-codex.json");
    const retained = valid("worker/execution-capacity-profiles.json");
    const pending = !current || !retained || process.env.AGENT_INFRA_PREFLIGHT_FORCE_RETAINED === "1"
      || process.env.AGENT_INFRA_PREFLIGHT_FORCE_CURRENT === "1";
    console.log(JSON.stringify({sameInstallation:true,current,retained,
      capacityInputSha256:${JSON.stringify(recoverySnapshot?.capacity ?? "")}, codexOnly:true, releaseScoped:false,
      files, protectedToolProtocolVersion:1, measurementTuples: pending ? [${JSON.stringify(recoveryTuple)}] : []}));
    process.exit(0);
  }
  const bridgeFiles = ${JSON.stringify(bridgeFiles || {})};
  const root = new URL("../.secrets/prod/", deploymentUrl);
  const measured = ${JSON.stringify(bridgeMeasured?.files ?? {})};
  const matches = name => existsSync(new URL(bridgeFiles[name], root)) &&
    readFileSync(new URL(bridgeFiles[name], root)).toString("base64") === measured[name];
  const current = matches("api/template-validation-codex.json");
  const retained = matches("worker/execution-capacity-profiles.json");
  console.log(JSON.stringify({sameInstallation:true,current,
    retained, capacityInputSha256:${JSON.stringify(bridgeMeasured?.capacity ?? "")},
    codexOnly:true, releaseScoped:false, files:bridgeFiles, protectedToolProtocolVersion:1,
    measurementTuples: (${bridgeSelectsAcs} ? current : retained) &&
      !(${Boolean(selectedRelease)} && process.env.AGENT_INFRA_PREFLIGHT_FORCE_RETAINED === "1")
      ? [] : [${JSON.stringify(freshMeasurement)}]}));
  process.exit(0);
}
if (process.env.CHECK_HISTORIC_SETTINGS === "1") {
	if (readFileSync(new URL("../environments/prod/template-preflight.json",deploymentUrl),"utf8") !== "adopted settings") process.exit(6);
	JSON.parse(readFileSync(new URL("../.secrets/prod/config/worker/execution-capacity-profiles.json",deploymentUrl),"utf8"));
}
if (process.env.CHECK_INSTALLATION_JSON === "1") JSON.parse(readFileSync(new URL("../.secrets/prod/material/installation.json",deploymentUrl), "utf8"));
const currentTargets = ${JSON.stringify(projectionGroups.current)};
const retainedTargets = ${JSON.stringify(projectionGroups.retained)};
const modelFixture = ${projectionRetainedMisses !== undefined};
const root = new URL("../", deploymentUrl);
const retainedMissingCount = existsSync(new URL(".retained", root)) ? 0 : ${projectionRetainedMisses ?? 0};
const forceCurrent = process.env.AGENT_INFRA_PREFLIGHT_FORCE_CURRENT ?? "";
const forceRetained = process.env.AGENT_INFRA_PREFLIGHT_FORCE_RETAINED ?? "";
const complete = Object.values(files).every(file => existsSync(new URL("../.secrets/prod/"+file,deploymentUrl)));
const validation = complete && readFileSync(new URL("../.secrets/prod/config/api/template-validation-codex.json",deploymentUrl),"utf8");
const current = process.env.RECOVERY_FIXTURE ? complete && Boolean(JSON.parse(validation).candidate) : ${measuredValidation ? `validation === ${JSON.stringify(measuredValidation)}` : `(${preflightReady} || existsSync(new URL("../.current", deploymentUrl))) && validation === "{}"`};
const retained = modelFixture ? retainedMissingCount === 0 : ${
			measuredValidation
				? `complete && readFileSync(new URL("../.secrets/prod/config/worker/execution-capacity-profiles.json",deploymentUrl),"utf8") === ${JSON.stringify(measuredValidation)}`
				: `${retainedReady} || existsSync(new URL("../.retained", deploymentUrl))`
		};
const measurementTuples = modelFixture ? [
  ...(current && forceCurrent !== "1" ? [] : currentTargets),
  ...(forceRetained === "1" ? retainedTargets : retainedTargets.slice(retainedTargets.length - retainedMissingCount)),
] : ${JSON.stringify([fixtureMeasurementTuple])};
const status = { sameInstallation: ${sameInstallation} || existsSync(new URL(".current", root)), current, retained,
  capacityInputSha256: "${preflightCapacityInputSha256(Buffer.from(capacity), acsSession ? { agent: "eci", session: "acs" } : undefined)}", ...(${acsSession} && {codexOnly:true}), releaseScoped: false, files,
  protectedToolProtocolVersion: 1, measurementTuples };
if (modelFixture) {
  if (forceCurrent === "1" || forceRetained === "1") {
    if (process.env.PROJECTION_DRIFT === "capacity") status.capacityInputSha256 = "f".repeat(64);
    if (process.env.PROJECTION_DRIFT === "protocol") delete status.protectedToolProtocolVersion;
    if (process.env.PROJECTION_DRIFT === "source") status.measurementTuples[0].appSource = "f".repeat(40);
    if (process.env.PROJECTION_DRIFT === "target") status.measurementTuples[0].budgetHash = "f".repeat(64);
  }
  appendFileSync(${JSON.stringify(join(root, "projection-events"))}, JSON.stringify({
    command: "cache-status", forceCurrent, forceRetained, status,
  }) + "\\n");
}
console.log(JSON.stringify(status));
`,
	);
	writeFileSync(
		join(lane, "scripts", "template-preflight.mjs"),
		`import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(join(root, "old-preflight-calls"))}, "old preflight\\n"); process.exit(97);`,
	);

	const liveConfiguration = {
		worker: {
			"session-capacity.json": Buffer.from("{}").toString("base64"),
			"execution-capacity-profiles.json": Buffer.from("{}").toString("base64"),
		},
		api: Object.fromEntries(
			["claude", "codex", "opencode", "pi"].map((id) => [
				`template-validation-${id}.json`,
				Buffer.from(
					livePreflightMismatch && id === "codex" ? "other" : "{}",
				).toString("base64"),
			]),
		),
	};
	const manifests = selectedRelease?.manifests ?? releaseManifests();
	const current = {
		source: {
			sha: sourceSha,
			repository: "AgoraIO-Extensions/agent-infra",
			releaseRun: baselineFixture ? 49096863855 : 123,
			attempt: 1,
		},
		manifests,
		...(liveVersion ? { version: liveVersion } : {}),
	};
	const taskFixture =
		acceptance === true
			? taskAcceptanceFixture(root, lane, manifests, {
					acceptExit,
					acceptRevision,
					acceptFields,
				})
			: undefined;
	const taskValues = join(root, "task-live-values.json");
	if (taskFixture)
		writeFileSync(taskValues, JSON.stringify(taskFixture.values));
	const recovery = publicationRecovery
		? createRecoveryFixture({
				root,
				baseline,
				current,
				liveConfiguration,
				clusterBaseline,
				helmCommit: remoteMain,
				executor: executorSha,
			})
		: undefined;
	mkdirSync(join(fixture, "agent-infra", "releases"), { recursive: true });
	for (const [name, manifest] of Object.entries(manifests))
		writeFileSync(
			join(fixture, "agent-infra", "releases", `${name}.json`),
			JSON.stringify(manifest),
		);
	if (migrationReceipt)
		writeFileSync(
			join(fixture, "agent-infra/environments/prod/release-migration.json"),
			JSON.stringify(current),
		);
	for (const path of outsideLayout) {
		mkdirSync(join(fixture, path), { recursive: true });
		writeFileSync(join(fixture, path, "README.md"), "fixture\n");
	}
	const historyMaterial = join(root, "history-material");
	const historyConfigMap = join(root, "history-configmap.json");
	if (historyInput !== undefined) writeFileSync(historyMaterial, historyInput);
	const evaluationInputFile = join(root, "evaluation-input");
	writeFileSync(
		join(lane, "scripts", "render-evaluation.mjs"),
		`
import { readFileSync, writeFileSync } from "node:fs";
const { renderProductionEvaluationStorage } = await import(process.env.AGENT_INFRA_EVALUATION_RENDERER_MODULE);
const manifest = JSON.parse(readFileSync(new URL("../.secrets/prod/secrets.json", import.meta.url)));
const values = { chartSecrets: {items: {}}, configuration: {api: {}, worker: {}} };
renderProductionEvaluationStorage(values, manifest, "agent-infra", {executorStdin:true});
const base = {apiVersion:"v1",kind:"Secret",type:"Opaque"};
const secrets = Object.entries(values.chartSecrets.items).map(([name, item]) => ({
	...base, metadata:{name,namespace:"agent-infra",annotations:{"helm.sh/resource-policy":item.keep?"keep":null}}, data:item.data,
}));
for (const [role,data] of Object.entries(values.configuration)) {
	secrets.push({...base, metadata:{name:role,namespace:"agent-infra",labels:{"app.kubernetes.io/component":"platform-"+role}}, data});
}
if (process.argv[2] && process.argv[2] !== "-") writeFileSync(process.argv[2], "---\\n" + secrets.map(s=>JSON.stringify(s)).join("\\n---\\n"));
`,
	);
	const renderedHistory = join(root, "history-manifest");
	if (sessionRecoveryManifest)
		writeFileSync(
			join(root, "session-recovery-manifest"),
			sessionRecoveryManifest,
		);
	const storedHistory =
		rollbackHistory &&
		Object.entries(rollbackHistory).map(([revision, entry]) => ({
			revision: Number(revision),
			status: entry.status ?? (revision === "112" ? "deployed" : "superseded"),
			...(baselineFixture && { updated: "2026-12-14T17:20:01Z" }),
		}));
	const rollbackFrom = storedHistory?.at(-1)?.revision ?? 112;
	const restoredRevision = rollbackFrom + 1;
	if (rollbackHistory)
		for (const [revision, { values, manifest }] of Object.entries(
			rollbackHistory,
		)) {
			writeFileSync(
				join(root, `values-${revision}.json`),
				JSON.stringify(values),
			);
			writeFileSync(join(root, `manifest-${revision}.yaml`), manifest);
		}
	const restored = join(root, "restored");
	for (const object of platformSessionAdmission) {
		const resource =
			object.kind.toLowerCase().replace(/policy$/u, "policie") + "s";
		writeFileSync(
			join(root, `platform-${resource}-${object.metadata.name}.json`),
			JSON.stringify(object),
		);
	}
	function writeRecoveryReadback(manifest, prefix = "") {
		for (const doc of parseAllDocuments(manifest)) {
			const resource = doc.toJSON();
			if (
				!resource ||
				![
					"Deployment",
					"Secret",
					"ValidatingAdmissionPolicy",
					"ValidatingAdmissionPolicyBinding",
				].includes(resource.kind)
			)
				continue;
			if (resource.metadata.name === "agent-infra-worker") {
				const spec = resource.spec.template.spec;
				const worker = spec.containers.find(
					(container) => container.name === "platform-worker",
				);
				const capacityMount = worker.volumeMounts.find(
					(mount) => mount.mountPath === "/var/run/agent-infra/deployment",
				);
				if (rollbackReadback === "missing-capacity-mount") {
					worker.volumeMounts = worker.volumeMounts.filter(
						(mount) => mount.mountPath !== "/var/run/agent-infra/deployment",
					);
				} else if (rollbackReadback === "wrong-capacity-secret") {
					capacityMount.name = "wrong-capacity";
					spec.volumes.push({
						name: capacityMount.name,
						secret: { secretName: "wrong-capacity" },
					});
				}
			}
			if (
				sdkRolloutReadback &&
				resource.kind === "Deployment" &&
				["agent-infra-api", "agent-infra-worker"].includes(
					resource.metadata.name,
				)
			) {
				const { name } = resource.metadata;
				const component = name.replace("agent-infra-", "platform-");
				const uid = (suffix) =>
					`00000000-0000-4000-8000-${name.endsWith("-api") ? "1" : "2"}${String(suffix).padStart(11, "0")}`;
				const spec = resource.spec.template.spec;
				for (const { secret } of spec.volumes ?? []) {
					if (secret && secret.defaultMode === undefined)
						secret.defaultMode = 420;
				}
				const desired = resource.spec.replicas;
				const container = spec.containers.find((row) => row.name === component);
				Object.assign(resource.metadata, {
					namespace: "agent-infra",
					uid: uid(1),
					generation: 1,
				});
				resource.status = {
					observedGeneration: 1,
					replicas: desired,
					readyReplicas: desired,
					availableReplicas: desired,
					updatedReplicas: desired,
				};
				const controller = {
					name: name + "-replicaset",
					uid: uid(2),
					kind: "ReplicaSet",
					controller: true,
				};
				const pods = Array.from({ length: desired }, (_, index) => ({
					metadata: {
						namespace: "agent-infra",
						uid: uid(index + 3),
						ownerReferences: [controller],
					},
					spec,
					status: {
						...(baselineFixture && { podIP: `10.0.0.${index + 1}` }),
						conditions: [{ type: "Ready", status: "True" }],
						containerStatuses: [
							{
								name: component,
								imageID: container.image,
								ready: true,
								state: {
									running: baselineFixture
										? { startedAt: "2026-12-14T17:20:01Z" }
										: {},
								},
								...(baselineFixture && {
									containerID: `containerd://${component}${index}`,
									restartCount: 0,
								}),
							},
						],
					},
				}));
				writeFileSync(
					join(root, `${prefix}pods-${component}.json`),
					JSON.stringify({ items: pods }),
				);
				writeFileSync(
					join(root, `${prefix}replicaset-${controller.name}.json`),
					JSON.stringify({
						metadata: {
							...controller,
							namespace: "agent-infra",
							ownerReferences: [
								{
									kind: "Deployment",
									name,
									uid: resource.metadata.uid,
									controller: true,
								},
							],
						},
					}),
				);
			}
			writeFileSync(
				join(
					root,
					`${prefix}${resource.kind.toLowerCase()}-${resource.metadata.name}.json`,
				),
				JSON.stringify(resource),
			);
		}
	}
	if (rollbackReadback) writeRecoveryReadback(rollbackHistory[111].manifest);
	if (sdkRolloutReadback) {
		const revision =
			storedHistory.findLast((row) => row.status === "deployed")?.revision ??
			112;
		const manifest = rollbackHistory[revision].manifest;
		writeRecoveryReadback(manifest);
		writeRecoveryReadback(manifest, "active-");
	}
	const candidateAdopted = join(root, "candidate-adopted");
	if (selectedRelease && bridgeMeasurement) {
		writeRecoveryReadback(
			(recoveryMeasurement ?? bridgeMeasurement).manifest,
			"candidate-",
		);
		writeFileSync(
			join(root, "candidate-values.json"),
			JSON.stringify((recoveryMeasurement ?? bridgeMeasurement).values),
		);
	}
	let executable = deployScript;
	if (formalHelm) {
		const ack = join(workspace, "deploy/ack");
		mkdirSync(join(ack, "production-action"), { recursive: true });
		copyFileSync(
			join(dirname(deployScript), "production-action/artifact-environment.ts"),
			join(ack, "production-action/artifact-environment.ts"),
		);
		for (const file of readdirSync(dirname(deployScript)).filter((file) =>
			file.endsWith(".ts"),
		)) {
			if (
				file === "template-preflight-verify.ts" ||
				cacheStatusEntry === `deploy/ack/${file}` ||
				measureEntry === `deploy/ack/${file}` ||
				rollbackAgentSources.includes(file) ||
				registryValidator.endsWith(`/${file}`) ||
				registrySources.some((path) => path.endsWith(`/${file}`))
			)
				continue;
			const original = join(dirname(deployScript), file);
			if (
				[
					"production-deploy.ts",
					"source-checkout.ts",
					"github-oidc-credential.ts",
				].includes(file)
			)
				copyFileSync(original, join(ack, file));
			else symlinkSync(original, join(ack, file));
		}
		symlinkSync(
			join(dirname(deployScript), "external-service-acceptance"),
			join(ack, "external-service-acceptance"),
		);
		symlinkSync(
			join(dirname(deployScript), "../release"),
			join(workspace, "deploy/release"),
		);
		executable = realpathSync(join(ack, "production-deploy.ts"));
		const chart = join(workspace, "deploy/ack/chart");
		mkdirSync(join(chart, "templates"), { recursive: true });
		writeFileSync(
			join(chart, "Chart.yaml"),
			"apiVersion: v2\nname: history-test\nversion: 0.0.1\n",
		);
		writeFileSync(
			join(chart, "values.yaml"),
			"publicationAdminIngress: true\n",
		);
		const api = JSON.parse(historyManifest);
		api.spec.selector = { matchLabels: { app: "api" } };
		api.spec.template.metadata = { labels: { app: "api" } };
		api.spec.template.spec.containers = [
			{ name: "api", image: "fixture.invalid/api:1" },
		];
		api.spec.template.spec.initContainers[0].image = "fixture.invalid/init:1";
		const volumes = api.spec.template.spec.volumes;
		volumes.push({ name: "formal-input" });
		const app = JSON.stringify(api).replace(
			'{"name":"formal-input"}',
			`{{ if .Values.publicationAdminIngress }}${JSON.stringify(formalHelm.volume)}{{ else }}{"name":"pending","emptyDir":{}}{{ end }}`,
		);
		writeFileSync(join(chart, "templates/api.yaml"), app);
		if (formalHelm.privateRenderer) {
			// An optional pinned private deploy.sh runs entirely against these synthetic inputs.
			const renderer = join(lane, "render-deploy.sh");
			writeFileSync(renderer, readFileSync(formalHelm.privateRenderer), {
				mode: 0o755,
			});
			for (const file of ["values-prod.yaml", "values-generic-chart-prod.yaml"])
				writeFileSync(join(lane, file), "{}\n");
			writeFileSync(
				join(baseline, "material/installation.json"),
				JSON.stringify({
					installationId: "fixture",
					namespaceUid: "11111111-1111-4111-8111-111111111111",
				}),
			);
			for (const [name, source] of Object.entries({
				"deployment-release":
					"export const helmHistoryNamespace = lane => lane.namespace;",
				"render-values": 'console.log("{}");',
				"standard-template-registry-gate": registryAdapter(),
				"image-registry": `import {writeFileSync} from "node:fs"; writeFileSync(process.env.AGENT_INFRA_IMAGE_CHECK_OUTPUT, ${JSON.stringify(JSON.stringify(imageCheck(missingImage)))});`,
			}))
				writeFileSync(join(lane, "scripts", `${name}.mjs`), source);
		}
	}
	// #5506: the selected App source supplies only its chart and template preflight modules.
	// The git stub copies it into the App checkout of deploy, diff, verify and accept.
	const appFixture = join(root, "app-source-fixture");
	const appAck = join(appFixture, "deploy", "ack");
	cpSync(join(dirname(executable), "chart"), join(appAck, "chart"), {
		recursive: true,
	});
	writeFileSync(join(appFixture, "package.json"), '{"type":"module"}');
	mkdirSync(join(appFixture, "node_modules"));
	symlinkSync(yamlPackage, join(appFixture, "node_modules/yaml"));
	const appChart = join(appAck, "chart", "Chart.yaml");
	if (appSource.productionRenderer) {
		writeFileSync(
			join(appAck, "chart/files/template-publication.mjs"),
			"export const appPublication = true;\n",
		);
	}
	if (!appSource.productionRenderer) {
		writeFileSync(
			appChart,
			readFileSync(appChart, "utf8").replace(
				/annotations:\n {2}agent-infra\.agora\.io\/production-values-renderer: "1"\n/u,
				"",
			),
		);
	}
	appendFileSync(appChart, "# app-source-fixture\n");
	if (cachePreparation?.legacyChart) {
		const schemaPath = join(appAck, "chart", "values.schema.json");
		const schema = JSON.parse(readFileSync(schemaPath, "utf8"));
		delete schema.properties.imageCaches.properties.productionPrewarm;
		writeFileSync(schemaPath, JSON.stringify(schema));
	}
	for (const [module, names] of Object.entries(appSourceExports))
		writeFileSync(
			join(appFixture, module),
			{
				// A script that loads but provides nothing the dispatch commit calls.
				"zero-exports": "// app-source-fixture\n",
				"import-failure": 'import "./app-source-absent-dependency.mjs";\n',
			}[appSource.scripts] ??
				[
					...names,
					...(appSource.sdkWriteApproval &&
					module === "deploy/ack/template-validation.mjs"
						? ["readSdkSessionWriteApprovalsV1"]
						: []),
				]
					.map((name) => `export function ${name}() {}\n`)
					.join(""),
		);
	for (const module of appSource.omit ?? [])
		rmSync(join(appFixture, module), { recursive: true });
	if (appSource.chartSymlink) {
		const chart = join(root, "app-source-chart");
		renameSync(join(appAck, "chart"), chart);
		symlinkSync(chart, join(appAck, "chart"));
	}
	// A chart file that leads outside the App checkout.
	if (appSource.chartInnerSymlink)
		symlinkSync(join(root, "helm-head"), join(appAck, "chart", "outside.yaml"));
	if (appSource.legacyExecutor) {
		writeFileSync(
			join(appAck, "app-executor.json"),
			'{"schemaVersion":1,"production":1,"preview":1}',
		);
		writeFileSync(
			join(appAck, "production-deploy.ts"),
			`import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(join(root, "legacy-executor-ran"))}, "");
process.exit(3);
`,
		);
	}
	if (historyManifest !== undefined)
		writeFileSync(renderedHistory, historyManifest);
	const calls = join(root, "calls");
	writeFileSync(calls, "");
	const cacheInventory = join(root, "imagecache-inventory.json");
	const cacheBaseline = join(root, "imagecache-baseline.yaml");
	const cacheCandidate = join(root, "imagecache-candidate.json");
	const realHelm =
		cachePreparation &&
		execFileSync("/bin/sh", ["-c", "command -v helm"], {
			encoding: "utf8",
		}).trim();
	if (cachePreparation) {
		writeFileSync(cacheInventory, JSON.stringify(cachePreparation.inventory));
		writeFileSync(cacheBaseline, cachePreparation.baseline);
		writeFileSync(cacheCandidate, JSON.stringify(cachePreparation.candidate));
	}
	const measurementFixture = `
if [[ "$2" == preflight || "$2" == preflight-retained ]]; then
  test -s "$AGENT_INFRA_RELAY_KEY_FILE" || exit 9
  test ! -L "$(dirname "$0")/.secrets/prod/config/api/key" || exit 7
  if [[ "$2" == preflight && -n "\${PREFLIGHT_DIAGNOSTIC:-}" ]]; then printf '%s\n' "$PREFLIGHT_DIAGNOSTIC" >&2; exit 2; fi
  ${measurementFails ? "exit 8" : ":"}
  if [[ "$2" == preflight && "\${LIMIT_AT_REGISTRATION:-}" == 1 ]]; then
    printf '%s\n' "template-preflight: PREFLIGHT_ATTEMPT_LIMIT_REACHED: codex preflight failed; see the private log" >&2
    exit 2
  fi
  ${revisionChangesDuringMeasurement ? `touch ${JSON.stringify(join(root, "revision-moved"))}` : ":"}
  if [[ "$2" == preflight && "\${EXECUTION_DURING_MEASUREMENT:-}" == 1 ]]; then touch ${JSON.stringify(join(root, "new-execution"))}; fi
  if [[ "$2" == preflight ]]; then
    if [[ "${Boolean(recoverySnapshot)}" == true && -n "$DEPLOY_BASELINE_CONFIRMATION" ]]; then
      cp -R ${JSON.stringify(recoverySource)}/. "$(dirname "$0")/.secrets/prod/"
    fi
    if [[ "${bridgeSelectsAcs}" == true ]]; then cp -R ${JSON.stringify(bridgeSource)}/. "$(dirname "$0")/.secrets/prod/"; fi
    ${measuredValidation ? `printf '%s' '${measuredValidation}' > "$(dirname "$0")/.secrets/prod/config/api/template-validation-codex.json"` : ":"}
    touch "$(dirname "$0")/.current"
  else
    if [[ "${bridgeSelectsAcs}" == true ]]; then
      if [[ "\${AGENT_INFRA_PREFLIGHT_FORCE_RETAINED:-}" == 1 ]]; then
        printf '%s\n' PREFLIGHT_PROTECTED_PLAN_DRIFT >&2
        exit 2
      fi
      exit 0
    fi
    if [[ "${Boolean(bridgeMeasured && !recoverySnapshot)}" == true ]]; then cp -R ${JSON.stringify(bridgeSource)}/. "$(dirname "$0")/.secrets/prod/"; fi
    ${measuredValidation ? `printf '%s' '${measuredValidation}' > "$(dirname "$0")/.secrets/prod/config/worker/execution-capacity-profiles.json"` : ":"}
    touch "$(dirname "$0")/.retained"
  fi
  node --input-type=module -e 'import {readFileSync,writeFileSync,mkdirSync,existsSync} from "node:fs";
    import {createHash,randomUUID} from "node:crypto";
    import {dirname,join} from "node:path"; import {gzipSync} from "node:zlib";
    import {measurementTupleKey} from ${JSON.stringify(new URL("../deploy/ack/preflight-attempts.ts", import.meta.url).href)};
    import {readProductionPreflightProtection} from ${JSON.stringify(new URL("../deploy/ack/production-template-measurement.ts", import.meta.url).href)};
    const [path,cache,command]=process.argv.slice(1);const {proof}=await readProductionPreflightProtection();
    const retained=${JSON.stringify(projectionGroups.retained)};
    const tuples=${projectionRetainedMisses !== undefined} ? command === "preflight" ? ${JSON.stringify(projectionGroups.current)}
      : process.env.AGENT_INFRA_PREFLIGHT_FORCE_RETAINED === "1" ? retained : retained.slice(retained.length - ${projectionRetainedMisses ?? 0})
      : [${JSON.stringify(recoverySnapshot ? recoveryTuple : freshMeasurement)}];
    const keys=tuples.map(measurementTupleKey);
    if (keys.some(key=>!proof.measurementKeys.includes(key))) {
      console.error("PREFLIGHT_PROTECTED_PLAN_DRIFT"); process.exit(2);
    }
    if (${projectionRetainedMisses !== undefined}) {
      const {appendFileSync}=await import("node:fs");
      appendFileSync(${JSON.stringify(join(root, "projection-events"))}, JSON.stringify({command:"synthetic-measurement",keys})+"\\n");
    }
    const {gunzipSync}=await import("node:zlib");
    const secret=existsSync(cache)?JSON.parse(readFileSync(cache,"utf8")):{metadata:{name:"production-preflight-results",uid:"fixture-results",resourceVersion:"1"},data:{}};
    const previous=secret.data["measurement-attempts.v1.gz"];
    const records=previous ? JSON.parse(gunzipSync(Buffer.from(previous,"base64"))).records : {};
    const notes=join(dirname(path),"preflight-adoptions");mkdirSync(notes,{recursive:true});
    const value=Buffer.from("{}").toString("base64");
    const capacity=${JSON.stringify(recoveryCapacity ?? bridgeCapacity?.encoded ?? null)} ?? value;
    const capacitySha256=createHash("sha256").update(Buffer.from(capacity,"base64")).digest("hex");
    for (const [index,tuple] of tuples.entries()) {
    const key=keys[index];
    const attempt={attemptId:randomUUID(),startedAt:Date.now(),origin:{run:proof.run,attempt:proof.attempt,planSha256:proof.planSha256,tool:proof.tool,
      approvalRef:proof.approvalRef,principalRef:"production-direct-oidc",authorizationRevision:proof.authorizationRevision,validationId:"template-validation-"+randomUUID(),evidenceRef:"run-"+proof.run+"-attempt-"+proof.attempt+":ack-preflight-fixture-"+index},
      terminal:{outcome:"passed",candidateSha256:"4".repeat(64),capacitySha256}};
    if (process.env.BASELINE_TEST_MEASUREMENT_ORIGIN_DRIFT === "1") {
      attempt.origin.approvalRef=null;attempt.origin.principalRef="foreign-principal";attempt.origin.authorizationRevision="replaced";
    }
    records[key]={...records[key],attempts:[...records[key]?.attempts ?? [],attempt]};
    writeFileSync(join(notes,key+".json"),JSON.stringify({tuple,attemptId:attempt.attemptId}));
    }
    secret.data["measurement-attempts.v1.gz"]=gzipSync(JSON.stringify({schemaVersion:2,records})).toString("base64");
    if(${Boolean(recoverySnapshot)})secret.metadata.resourceVersion=String(1+Number(secret.metadata.resourceVersion));
    writeFileSync(cache,JSON.stringify(secret));' "$AGENT_INFRA_PREFLIGHT_PROTECTION_FILE" ${JSON.stringify(join(root, "cache.json"))} "$2" || exit 9
fi
`;
	writeDispatchFixture(
		workspace,
		measureEntry,
		`
import { appendFileSync, existsSync, fstatSync, realpathSync, statSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
const [rootFlag, deploymentRoot, envFlag, lane, ...options] = process.argv.slice(2);
const retained = options[0] === "--retained";
const [renderedFlag, manifest, ...tail] = options.slice(Number(retained));
const e = process.env;
if (rootFlag !== "--deployment-root" || deploymentRoot !== realpathSync(join(e.RUNNER_TEMP, "deploy-executor/helm/agent-infra")) ||
  process.cwd() !== join(deploymentRoot, "..") || envFlag !== "--env" || lane !== "prod" ||
  renderedFlag !== "--rendered" || tail.length || (statSync(manifest).mode & 0o777) !== 0o600 ||
  e.AGENT_INFRA_PRODUCTION_PHASE !== "apply" || e.AGENT_INFRA_KUBECONFIG !== e.KUBECONFIG ||
  !existsSync(e.AGENT_INFRA_PREFLIGHT_PROTECTION_FILE) || e.ACTIONS_RUNTIME_TOKEN ||
  (() => { try { return fstatSync(3).isFile(); } catch { return false; } })()) process.exit(95);
const command = retained ? "preflight-retained" : "preflight";
appendFileSync(${JSON.stringify(calls)}, "dispatch " + command + "\\n");
const result = spawnSync("/bin/bash", ["-c", ${JSON.stringify("set -e\n" + measurementFixture)},
  join(deploymentRoot, "synthetic-measurement"), "prod", command], { stdio: "inherit" });
process.exitCode = result.status ?? 1;
`,
	);
	const executorCalls = join(root, "executor-calls");
	writeFileSync(executorCalls, "");
	writeFileSync(
		join(fixture, "agent-infra", "deploy.sh"),
		`#!/usr/bin/env bash
set -e
printf '%s %s %s %s\\n' "$2" "$GITHUB_SHA" "$GITHUB_WORKSPACE" "$AGENT_INFRA_CHART_DIR" >> ${JSON.stringify(executorCalls)}
if [[ "$2" == preflight-manifest && -n "$EXPECT_PRODUCTION_PENDING_RENDER" ]]; then
  [[ "$AGENT_INFRA_PRODUCTION_PENDING_RENDER" == "$EXPECT_PRODUCTION_PENDING_RENDER" ]] || exit 14
fi
if [[ -n "$AGENT_INFRA_EVALUATION_RENDERER_MODULE" && "$EVAL_IGNORE_RENDERER" != 1 ]]; then
  case "$2" in
    preflight-manifest) node "$(dirname "$0")/scripts/render-evaluation.mjs" "$3"; exit ;;
    diff|deploy|gate|preflight|preflight-retained) node "$(dirname "$0")/scripts/render-evaluation.mjs" - ;;
  esac
fi
if [[ "$2" == preflight-manifest || "$2" == diff ]] && [[ -x "$(dirname "$0")/render-deploy.sh" ]]; then
  exec "$(dirname "$0")/render-deploy.sh" "$@"
fi
if [[ "$2" == preflight-manifest && "${Boolean(cachePreparation)}" == true ]]; then
  args=(-f ${JSON.stringify(cacheCandidate)})
  if [[ -n "$AGENT_INFRA_PUBLICATION_WORKER_VALUES_FILE" ]]; then args+=(-f "$AGENT_INFRA_PUBLICATION_WORKER_VALUES_FILE"); fi
  ${JSON.stringify(realHelm ?? "helm")} template agent-infra "$AGENT_INFRA_CHART_DIR" -n "$AGENT_INFRA_HELM_HISTORY_NAMESPACE" "\${args[@]}" > "$3"
  exit 0
fi
if [[ "$2" == preflight-manifest && -n "$MANIFEST_DIAGNOSTIC" ]]; then echo "$MANIFEST_DIAGNOSTIC" >&2; exit 8; fi
if [[ "$2" == preflight-manifest ]]; then
  if [[ "$BLOCK_RETAINED_SDK_ORIGINALS" == 1 ]]; then mkdir "$RUNNER_TEMP/deploy-executor/retained-sdk-originals.json"; fi
  ${
		formalHelm
			? `helm template agent-infra "$AGENT_INFRA_CHART_DIR" -n "$AGENT_INFRA_HELM_HISTORY_NAMESPACE" --set-json 'publicationAdminIngress=null' > "$3"`
			: `if [[ -f ${JSON.stringify(renderedHistory)} ]]; then cat ${JSON.stringify(renderedHistory)} > "$3"; else echo 'fixture worker manifest' > "$3"; fi`
	}
  exit 0
fi
if [[ "$2" == deploy && "${Boolean(bridgeMeasured)}" == false && -f ${JSON.stringify(renderedHistory)} && ! -f ${JSON.stringify(historyConfigMap)} ]]; then exit 13; fi
echo "deploy.sh $*" >> ${JSON.stringify(calls)}
if [[ "$2" == "$FAIL_PRIVATE_STAGE" ]]; then
  echo 'TASK_ACCEPTANCE_FAILED: private-session-5510 https://private-5510.invalid token=private-key-5510' >&2
  exit 19
fi
if [[ "$2" == gate && "$EVAL_DRIFT_AT_GATE" == 1 ]]; then touch ${JSON.stringify(join(root, "evaluation-drift"))}; fi
if [[ "${projectionRetainedMisses !== undefined}" == true ]]; then
  node -e 'const fs=require("node:fs"),[path,command]=process.argv.slice(1);
    fs.appendFileSync(path, JSON.stringify({command,forceCurrent:process.env.AGENT_INFRA_PREFLIGHT_FORCE_CURRENT??"",
      forceRetained:process.env.AGENT_INFRA_PREFLIGHT_FORCE_RETAINED??""})+"\\n");' ${JSON.stringify(join(root, "projection-events"))} "$2"
fi
if [[ "$2" == gate || "$2" == deploy ]]; then
  node -e 'const fs=require("node:fs"),e=process.env;
    const receipt=p=>p && {bytes:fs.readFileSync(p,"utf8"),mode:fs.statSync(p).mode & 0o777,path:p};
    fs.appendFileSync(process.argv[1], JSON.stringify({command:process.argv[2],tree:e.AGENT_INFRA_NETWORKPOLICY_SOURCE_TREE,
      chartDir:e.AGENT_INFRA_CHART_DIR,releaseFile:e.AGENT_INFRA_RELEASE_FILE,
      publicationWorkerValues:receipt(e.AGENT_INFRA_PUBLICATION_WORKER_VALUES_FILE),publicationDeployment:e.AGENT_INFRA_PUBLICATION_DEPLOYMENT,
      workspace:e.GITHUB_WORKSPACE,revisions:receipt(e.AGENT_INFRA_NETWORKPOLICY_RELEASE_REVISIONS),evidence:receipt(e.AGENT_INFRA_NETWORKPOLICY_EVIDENCE_FILE),
      rollbackEvidence:receipt(e.AGENT_INFRA_NETWORKPOLICY_ROLLBACK_EVIDENCE_FILE),enforcerConfig:receipt(e.AGENT_INFRA_NETWORKPOLICY_ENFORCER_CONFIG_FILE)})+"\\n");' ${JSON.stringify(join(root, "network-inputs"))} "$2"
fi
if [[ -n "\${EXPECT_HISTORY_NAMESPACE:-}" ]]; then
  [[ "\${AGENT_INFRA_HELM_HISTORY_NAMESPACE:-}" == "$EXPECT_HISTORY_NAMESPACE" ]] || exit 15
fi
echo "pod agent-infra-api-1 10.0.1.2 cn-hangzhou.10.0.1.219"
if [[ "$2" == rollback ]]; then echo legacy-rollback-forbidden >&2; exit 97; fi
if [[ "$2" == gate ]]; then
  if [[ -n "\${GATE_FAILURE_OUTPUT:-}" ]]; then printf '%s\n' "$GATE_FAILURE_OUTPUT" >&2; exit 1; fi
  if [[ "$REMOVE_HELM_DURING_GATE" == 1 ]]; then rm -f ${JSON.stringify(join(bin, "helm"))}; fi
  if [[ "$3" != --preflight-pending && "\${FULL_GATE_FAILURE:-}" == 1 ]]; then
    echo 'PRODUCTION_PUBLICATION_AUTHORITY_UNAVAILABLE' >&2; exit 1
  fi
  printf '%s' '${JSON.stringify({ kind: "agent-infra-deploy-gate", currentRevision: installed ? (settled ? (storedHistory?.findLast((row) => row.status === "deployed")?.revision ?? 112) : 113) : null, approvalReasons: gateReasons, rolls: ["api"], activeExecutions: 0, migrations: { platform: { pending: 0, databaseAhead: false }, directory: { pending: 0, databaseAhead: false } } })}' > "\${@: -1}"
  if [[ "${installed}" == false && -f ${JSON.stringify(join(root, "applied-release.json"))} ]]; then
    node -e 'const fs=require("node:fs"),p=process.argv[1],r=JSON.parse(fs.readFileSync(p));r.currentRevision=1;fs.writeFileSync(p,JSON.stringify(r));' "\${@: -1}"
  fi
  if [[ "\${MOVE_AFTER_GATE_HISTORY:-}" == 1 ]]; then touch ${JSON.stringify(join(root, "revision-moved"))}; fi
  if [[ "\${REMOVE_BASELINE_DURING_GATE:-}" == 1 ]]; then rm -f ${JSON.stringify(clusterBaseline)}; fi
  if [[ "\${REVISION_DURING_GATE:-}" == 1 ]]; then
    node -e 'const f=require("node:fs"),p=process.argv[1],r=JSON.parse(f.readFileSync(p));r.currentRevision=113; f.writeFileSync(p,JSON.stringify(r));' "\${@: -1}"
  fi
  if [[ -f ${JSON.stringify(join(root, "new-execution"))} ]]; then
    node -e 'const fs=require("node:fs"),p=process.argv[1],r=JSON.parse(fs.readFileSync(p));r.activeExecutions=1;r.approvalReasons.push("active-executions");fs.writeFileSync(p,JSON.stringify(r));' "\${@: -1}"
  fi
fi
if [[ "$2" == gate && "${ordinaryReadback}" == true ]]; then
  test -f "$AGENT_INFRA_ORDINARY_READBACK_ENTRY" || exit 17
  if [[ "$OMIT_ORDINARY_READBACK_PROOF" != 1 ]]; then
    node -e 'const f=require("node:fs"),p=process.argv[1],r=JSON.parse(f.readFileSync(p));r.ordinaryReadback=1;r.activeExecutions=3;r.approvalReasons.push("active-executions");f.writeFileSync(p,JSON.stringify(r))' "\${@: -1}"
  fi
fi
if [[ "$2" == verify && "${ordinaryReadback}" == true ]]; then
  test -f "$AGENT_INFRA_ORDINARY_READBACK_VERIFY_ENTRY" || exit 18
  if [[ "$CHECK_CLEAN_ORDINARY_VERIFY" == 1 ]]; then
    node --input-type=module -e 'import {pathToFileURL} from "node:url"; await import(pathToFileURL(process.argv[1]));' "$GITHUB_WORKSPACE/deploy/ack/ordinary-production-readback.ts" || exit 19
  fi
  if [[ "$OMIT_ORDINARY_READBACK_PROOF" != 1 ]]; then
    printf '{"revision":112,"readyWorkers":2}' > "$AGENT_INFRA_ORDINARY_READBACK_VERIFY_OUTPUT"
  fi
fi
${measurementFixture}
if [[ "$2" == diff && "\${EXECUTION_DURING_DIFF:-}" == 1 ]]; then touch ${JSON.stringify(join(root, "new-execution"))}; fi
if [[ "$2" == diff && -f "$(dirname "$0")/.current" ]]; then
  case "\${CHANGE_AFTER_MEASUREMENT:-}" in
    main) touch ${JSON.stringify(join(root, "main-moved"))} ;;
    baseline) rm -f ${JSON.stringify(clusterBaseline)} ;;
    evidence) rm -f "$(dirname "$0")/.secrets/prod/config/api/template-validation-codex.json" ;;
    image) printf '%s' '${JSON.stringify(imageCheck(true))}' > "$AGENT_INFRA_IMAGE_CHECK_OUTPUT"; exit 2 ;;
  esac
fi
if [[ "$2" == diff || "$2" == deploy || "$3" == --preflight-pending ]]; then
  printf '%s' '${JSON.stringify(imageCheck(missingImage))}' > "$AGENT_INFRA_IMAGE_CHECK_OUTPUT"
  ${missingImage ? 'echo "missing: registry.internal.invalid/team/agent-infra/agent-runtime-codex"; exit 2' : ":"}
fi
if [[ "$2" == deploy ]]; then
  test -f "$AGENT_INFRA_DEPLOY_APPROVAL_FILE" || exit 7
  if [[ "$FAIL_ATOMIC_SESSION_UPGRADE" == 1 ]]; then
    cp ${JSON.stringify(root)}/manifest-${rollbackFrom}.yaml ${JSON.stringify(root)}/manifest-${restoredRevision}.yaml
    cp ${JSON.stringify(root)}/values-${rollbackFrom}.json ${JSON.stringify(root)}/values-${restoredRevision}.json
    touch ${JSON.stringify(restored)}
    exit 7
  fi
  if [[ "$NESTED_MAIN_MOVE" == 1 ]]; then
    # Advance main only after the executor's last admission check. Keep the checkout pinned.
    printf '%s\\n' "$PLANNED_HELM_COMMIT" > ${JSON.stringify(join(root, "helm-head"))}
    touch ${JSON.stringify(join(root, "main-moved"))}
    node "$GITHUB_WORKSPACE/deploy/ack/production-deployment-inputs.ts"
  fi
  cp "$(dirname "$0")/environments/prod/lane.json" ${JSON.stringify(join(root, "deployed-lane"))}
  cp "$(dirname "$0")/environments/prod/template-preflight.json" ${JSON.stringify(join(root, "deployed-settings"))}
  cat "$AGENT_INFRA_DEPLOY_APPROVAL_FILE" > ${JSON.stringify(join(root, "private-approval.json"))}
  test ! -L "$(dirname "$0")/.secrets/prod/config/api/key" || exit 7; cp "$AGENT_INFRA_PREFLIGHT_ARCHIVE_FILE" ${JSON.stringify(join(root, "current-archive"))}; cp "$AGENT_INFRA_RELEASE_FILE" ${JSON.stringify(join(root, "applied-release.json"))}; fi
if [[ "$2" == deploy && "${Boolean(selectedRelease && bridgeMeasurement)}" == true ]]; then touch ${JSON.stringify(candidateAdopted)}; fi
if [[ "$2" == diff ]]; then
  if [[ -f ${JSON.stringify(renderedHistory)} ]]; then
    helm template agent-infra "$AGENT_INFRA_CHART_DIR" -n "$AGENT_INFRA_HELM_HISTORY_NAMESPACE" >/dev/null
  fi
  echo "agent-infra, agent-infra-api, Deployment (apps) has changed:"
fi
if [[ "$2" == verify && "$LOSE_HISTORY_AFTER_VERIFY" == 1 ]]; then touch "$RUNNER_TEMP/verify-failed"; fi
if [[ "$2" == verify && "$LOSE_FINAL_HISTORY" == 1 ]]; then touch "$RUNNER_TEMP/verify-failed"; exit 1; fi
if [[ "$2" == verify && "${Boolean(bridgeMeasured)}" == true && "$CHECK_ACS_PREFLIGHT_RUNTIME" == 1 ]]; then
  test -f "$AGENT_INFRA_SOURCE_WORKTREE/packages/agent-runtime/dist/index.mjs" || exit 8
fi
if [[ "$2" == verify && "\${CHECK_ADOPTED_KEY:-}" == 1 ]]; then
  node -e 'const f=require("node:fs"),c=require("node:crypto");process.exit(c.createHash("sha256").update(f.readFileSync(process.argv[1])).digest("hex")===process.argv[2]?0:1)' "$(dirname "$0")/.secrets/prod/material/key" "${createHash("sha256").update(syntheticSecret).digest("hex")}"
  test ! -e "$(dirname "$0")/.secrets/prod/material/checkout-only" || exit 1
fi
if [[ "$2" == accept ]]; then
  echo 'legacy accept must not be used' >&2
  exit 9
fi
`,
	);
	chmodSync(join(fixture, "agent-infra", "deploy.sh"), 0o755);
	const rollbackEvents = join(root, "rollback-events");
	writeFileSync(rollbackEvents, "");
	const rollbackAgentTransport = join(root, "rollback-agent-transport");
	writeFileSync(rollbackAgentTransport, "");
	if (contract) {
		const scripts = join(root, "rollback-scripts");
		mkdirSync(scripts);
		writeFileSync(
			join(scripts, "networkpolicy-gate.mjs"),
			`
import assert from "node:assert/strict";
import { appendFileSync, fstatSync, readFileSync, statSync, writeFileSync } from "node:fs";
const e = process.env;
assert.equal(e.DEPLOY_COMMAND, "rollback");
const args = process.argv.slice(2);
const value = name => args[args.indexOf(name) + 1];
assert.equal(value("--env"), "prod");
assert.equal(value("--rollout"), "rollback");
assert.equal(value("--kubeconfig"), e.KUBECONFIG);
assert.equal(e.ACK_NETWORK_MOUNTS_DIRECTION, "rollback");
assert.equal(e.AGENT_INFRA_NETWORKPOLICY_SOURCE_TREE, ${JSON.stringify(executorTree)});
assert.equal(statSync(e.AGENT_INFRA_SOURCE_WORKTREE).isDirectory(), true);
for (const name of ["--rendered", "--atomic-peer"]) assert.equal(statSync(value(name)).mode & 0o777, 0o600);
if (e.ROLLBACK_CASE === "artifact") {
  assert.equal(fstatSync(3).nlink, 0);
  assert.equal(JSON.parse(readFileSync(3)).ACTIONS_RUNTIME_TOKEN, "synthetic-rollback-artifact");
  assert.equal(e.ACTIONS_RUNTIME_TOKEN, undefined);
}
appendFileSync(${JSON.stringify(rollbackEvents)}, "network\\n");
if (e.ROLLBACK_CASE === "network") { console.error("FIXTURE_NETWORK_REJECTED: private-network-fixture"); process.exit(6); }
if (e.ROLLBACK_CASE === "late-main") writeFileSync(${JSON.stringify(join(root, "main-moved"))}, "");
const receipt = p => p && {bytes:readFileSync(p,"utf8"),mode:statSync(p).mode & 0o777,path:p};
appendFileSync(${JSON.stringify(join(root, "network-inputs"))}, JSON.stringify({
  command:"rollback",tree:e.AGENT_INFRA_NETWORKPOLICY_SOURCE_TREE,chartDir:e.AGENT_INFRA_CHART_DIR,
  releaseFile:e.AGENT_INFRA_RELEASE_FILE,publicationWorkerValues:receipt(e.AGENT_INFRA_PUBLICATION_WORKER_VALUES_FILE),
  publicationDeployment:e.AGENT_INFRA_PUBLICATION_DEPLOYMENT,workspace:e.GITHUB_WORKSPACE,
  revisions:receipt(e.AGENT_INFRA_NETWORKPOLICY_RELEASE_REVISIONS),evidence:receipt(e.AGENT_INFRA_NETWORKPOLICY_EVIDENCE_FILE),
  rollbackEvidence:receipt(e.AGENT_INFRA_NETWORKPOLICY_ROLLBACK_EVIDENCE_FILE),
  enforcerConfig:receipt(e.AGENT_INFRA_NETWORKPOLICY_ENFORCER_CONFIG_FILE),
})+"\\n");
if (e.INPUT_PHASE === "plan") appendFileSync(${JSON.stringify(calls)}, "managed rollback check "+e.DEPLOY_REVISION+"\\n");
`,
		);
		writeFileSync(
			join(scripts, "single-agent-release-deploy.mjs"),
			`
import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(rollbackEvents)}, "old-single-agent\\n");
process.exit(97);
`,
		);
		writeFileSync(
			join(scripts, "deploy-gate.mjs"),
			`
import assert from "node:assert/strict";
import { appendFileSync, fstatSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
assert.deepEqual(process.argv.slice(2), ["--env", "prod", "--rollback-from", "${rollbackFrom}"]);
assert.equal(process.env.PLANNED_HELM_COMMIT, "${helmSha}");
if (process.env.ROLLBACK_CASE === "artifact") {
  const inherited = (() => { try { return fstatSync(3).isFile(); } catch { return false; } })();
  assert.equal(inherited, false);
  assert.equal(process.env.ACTIONS_RUNTIME_TOKEN, undefined);
}
appendFileSync(${JSON.stringify(rollbackEvents)}, "approval "+process.argv[5]+"\\n");
const main = execFileSync("git", ["ls-remote", "origin", "refs/heads/main"], {encoding:"utf8"}).split(/\\s/u)[0];
if (main !== process.env.PLANNED_HELM_COMMIT || process.env.ROLLBACK_CASE === "approval") {
  console.error("FIXTURE_APPROVAL_CHANGED"); process.exit(7);
}
const mode = process.env.ROLLBACK_CASE;
const replace = file => {
  const bytes = readFileSync(file);
  writeFileSync(file + ".fixture-replacement", bytes, { mode: 0o600, flag: "wx" });
  renameSync(file + ".fixture-replacement", file);
  assert.deepEqual(readFileSync(file), bytes);
};
if (mode === "agent-kube-edited") appendFileSync(process.env.AGENT_INFRA_KUBECONFIG, " ");
if (mode === "agent-kube-replaced") replace(process.env.AGENT_INFRA_KUBECONFIG);
if (mode === "agent-source-replaced") replace(process.env.GITHUB_WORKSPACE + "/deploy/ack/production-single-agent.ts");
if (mode === "agent-sql-edited") appendFileSync(process.env.GITHUB_WORKSPACE + "/deploy/ack/operator/single-agent-release-compat.sql", " ");
if (mode === "agent-material-replaced") replace(new URL("../.secrets/prod/material/platform-database-url", import.meta.url).pathname);
if (mode === "agent-values-replaced") replace(new URL("../values-generic-chart-prod.yaml", import.meta.url).pathname);
if (mode === "agent-joint-source") {
  const path = process.env.RUNNER_TEMP + "/executor-commit.json";
  const metadata = JSON.parse(readFileSync(path, "utf8"));
  metadata.tree.sha = "a".repeat(40);
  writeFileSync(path, JSON.stringify(metadata));
  writeFileSync(process.env.RUNNER_TEMP + "/executor-index-changed", "");
}
if (mode?.startsWith("agent-") && !["agent-unknown", "agent-legacy"].includes(mode))
  appendFileSync(${JSON.stringify(rollbackEvents)}, mode + "\\n");
`,
		);
	}
	const secret = {
		data: Object.fromEntries(
			Object.entries({
				"helm-repository": "ssh://git@deploy.invalid/ai/helm.git",
				"helm-deploy-key": "KEY",
				"known-hosts": "deploy.invalid ssh-ed25519 AAAA",
				...(historyInput && {
					"connection-historical-revocation-receipt-bundle-v1": historyInput,
				}),
				...(networkEvidence && { "evidence.json": networkEvidence }),
				...(rollbackEvidence && { "rollback-evidence.json": rollbackEvidence }),
				...(networkConfig && { "networkpolicy-config.json": networkConfig }),
				...(acceptance
					? {
							"acceptance.json": JSON.stringify({
								owner: {},
								other: {},
								relayKey: "fixture",
								...(acceptance === "legacy"
									? {}
									: { taskApi: taskFixture?.input }),
							}),
						}
					: {}),
			}).map(([key, value]) => [key, Buffer.from(value).toString("base64")]),
		),
	};
	const readProjectedMaterial = String.raw`
const prefix = "jsonpath=";
const fileField = "{.data.";
const [output, raw] = process.argv.slice(1);
if (!output.startsWith(prefix)) process.exit(1);
const { data } = JSON.parse(raw);
const fields = output.slice(prefix.length).split("{" + JSON.stringify("\n") + "}");
process.stdout.write(fields.map(field => {
	if (!field.startsWith(fileField) || !field.endsWith("}")) process.exit(1);
	return data[field.slice(fileField.length, -1).replaceAll("\\.", ".")] ?? "";
}).join("\n"));
`;
	const logState = join(root, "log-state");
	writeFileSync(logState, logStorage ? "ready" : "absent");
	const logCalls = join(root, "log-calls");
	writeFileSync(logCalls, "");
	const verifyReads = join(root, "verify-reads");
	writeFileSync(verifyReads, "");
	const statusReads = join(root, "status-reads");
	writeFileSync(statusReads, "");
	const kubeCalls = join(root, "kube-calls");
	writeFileSync(kubeCalls, "");
	const stub = (name, body) => {
		writeFileSync(
			join(bin, name),
			`#!/usr/bin/env bash\n${recovery?.wrap(name, body) ?? body}\n`,
		);
		chmodSync(join(bin, name), 0o755);
	};
	if (ordinaryReadback)
		stub(
			"node",
			`
if [[ "$1" == */ordinary-production-readback.ts && "$2" == verify ]]; then
  [[ "$5" == */ordinary-capacity.json && -s "$3" && -s "$5" ]] || exit 18
  echo "worker proof $4" >> ${JSON.stringify(verifyReads)}
  if [[ "$VERIFY_CHECK_ARTIFACT" == 1 ]]; then
    ${JSON.stringify(process.execPath)} -e 'const fs=require("node:fs"),info=fs.fstatSync(3); if (info.nlink!==0 || !info.isFile() ||
      JSON.parse(fs.readFileSync(3)).ACTIONS_RUNTIME_TOKEN!=="synthetic-verify-artifact" || process.env.ACTIONS_RUNTIME_TOKEN) process.exit(1);' || exit 20
  fi
  if [[ "$CHECK_CLEAN_ORDINARY_VERIFY" == 1 ]]; then
    ${JSON.stringify(process.execPath)} --input-type=module -e 'import {pathToFileURL} from "node:url"; await import(pathToFileURL(process.argv[1]));' "$GITHUB_WORKSPACE/deploy/ack/ordinary-production-readback.ts" || exit 19
  fi
  if [[ "$OMIT_ORDINARY_READBACK_PROOF" != 1 ]]; then
    printf '{"revision":%s,"readyWorkers":2}' "$4" > "$AGENT_INFRA_ORDINARY_READBACK_VERIFY_OUTPUT"
  fi
  exit 0
fi
exec ${JSON.stringify(process.execPath)} "$@"
`,
		);
	stub(
		"kubectl",
		`echo "$*" >> ${JSON.stringify(kubeCalls)}
if [[ "$DEPLOY_COMMAND" == accept && "$TASK_FIXTURE_FAILURE" == installation && "$1" == --kubeconfig && "$*" == *"get namespace agent-infra -o json" ]]; then
  printf '%s' '{"metadata":{"uid":"different-installation"}}'
  exit 0
fi
${
	taskFixture
		? `if [[ "$DEPLOY_COMMAND" == accept && "$*" == *"get pods -l "* ]]; then
  exec node -e 'const file=require("node:fs"), rows=JSON.parse(file.readFileSync(process.argv[1],"utf8")), selector=process.argv[2];
    const agent=Object.values(rows).find(row=>selector.includes(row.name)); if(!agent) process.exit(9);
    const {name,agentId,conversationId,image}=agent;
    const container=selector.startsWith("agent-infra.agora.io/agent=")?"agent":"runtime";
    console.log(JSON.stringify({items:[{metadata:{name:name+"-0",labels:{"agent-infra.agora.io/agent":name},
      ownerReferences:[{controller:true,kind:"StatefulSet",apiVersion:"apps/v1",name,uid:"fixture-sts"}],
      annotations:{"agent-infra.agora.io/agent-id":agentId,"agent-infra.agora.io/session-id":conversationId}},
      spec:{serviceAccountName:name,containers:[{name:container,image}]},status:{phase:"Running",containerStatuses:[{name:container,imageID:image,ready:true}]}}]}));' ${JSON.stringify(taskFixture.fixture)} "\${@: -3:1}"
fi`
		: ""
}
if [[ "$1" == --kubeconfig && ( "$*" == *"get namespace kube-system"* || "$*" == *"get pods -o wide"* ) && "$DEPLOY_COMMAND" == status ]]; then
  [[ "$2" == "$KUBECONFIG" ]] || exit 7
  shift 2
  identity=$(node -e 'const c=JSON.parse(require("node:fs").readFileSync(process.env.KUBECONFIG,"utf8")); console.log(c.users[0].user.as ?? "direct-oidc")')
  echo "kubectl $identity $*" >> ${JSON.stringify(statusReads)}
  statusFailure() { echo "SYNTHETIC_PRIVATE_STATUS: status-fixture.invalid" >&2; exit 7; }
  case "$*" in
    "--request-timeout=30s get namespace kube-system -o jsonpath={.metadata.uid}")
      case "$STATUS_FAILURE" in
        uid-read) printf '%s' 'test-cluster'; statusFailure ;;
        uid-mismatch) echo status-other-cluster ;;
        *) printf '%s' '${liveClusterUid}' ;;
      esac ;;
    "--request-timeout=30s -n agent-infra get pods -o wide")
      [[ "$STATUS_FAILURE" != pods ]] || statusFailure
      echo 'status-fixture-pod 10.0.1.7 status-fixture-node.invalid' ;;
    *) exit 7 ;;
  esac
  exit 0
fi
if [[ "$1" == --kubeconfig && "$DEPLOY_COMMAND" == rollback ]]; then
  [[ "$2" == "$KUBECONFIG" ]] || exit 7
  if [[ "$*" == *"exec -i agent-infra-postgres-0"* ]]; then
    [[ "$3" == --request-timeout=30s && "$*" == *"-n agent-infra exec -i agent-infra-postgres-0 -c postgres -- psql -XqAt -U fixture_admin -d fixture_platform "* && "$*" == *" release_record=null "* && "$*" != *"next_release_record="* && "$*" == *" -f -" ]] || exit 91
    ${JSON.stringify(process.execPath)} -e 'const fs=require("node:fs"); const bytes=fs.readFileSync(0); console.log("sql " + bytes.length + " " + require("node:crypto").createHash("sha256").update(bytes).digest("hex"));' >> ${JSON.stringify(rollbackAgentTransport)} || exit 92
    echo revoke >> ${JSON.stringify(rollbackEvents)}
    echo 'rollback-agent-private-stdout'; echo 'rollback-agent-private-stderr' >&2
    if [[ "$ROLLBACK_CASE" == agent-unknown ]]; then kill -TERM "$$"; fi
    exit 0
  fi
  case "$*" in
    *"get namespace kube-system"*)
      if [[ "$ROLLBACK_CASE" == uid-exit ]]; then printf '%s' '${liveClusterUid}'; exit 17; fi
      if [[ "$ROLLBACK_CASE" == uid-mismatch ]]; then echo wrong-uid; exit 0; fi ;;
    *"get namespace agent-infra -o json")
      if [[ "$ROLLBACK_CASE" == namespace-mismatch ]]; then echo '{"metadata":{"uid":"unbound-namespace"}}'; exit 0; fi ;;
    *"get ingress -o json")
      if [[ "$ROLLBACK_CASE" == protected-host ]]; then
        echo '{"items":[{"metadata":{"annotations":{"meta.helm.sh/release-name":"agent-infra"}},"spec":{"rules":[{"host":"protected.example.invalid"}]}}]}'
      else echo '{"items":[]}'; fi
      exit 0 ;;
  esac
fi
if [[ "$1" == --kubeconfig && "$DEPLOY_COMMAND" == verify ]]; then
  [[ "$2" == "$KUBECONFIG" ]] || exit 7
  shift 2
  identity=$(node -e 'const c=JSON.parse(require("node:fs").readFileSync(process.env.KUBECONFIG,"utf8")); console.log(c.users[0].user.as ?? "direct-oidc")')
  echo "kubectl $identity $*" >> ${JSON.stringify(verifyReads)}
  if [[ "$*" == *"get namespace kube-system"* ]]; then
    if [[ "$VERIFY_FAILURE" == uid-mismatch ]]; then echo wrong-cluster; exit 0; fi
    if [[ "$VERIFY_FAILURE" == uid-exit ]]; then printf '%s' test-cluster; exit 7; fi
    if [[ "$VERIFY_FAILURE" == uid-empty ]]; then exit 0; fi
  fi
  if [[ "$*" == *"get namespace agent-infra -o json"* && "$VERIFY_FAILURE" == namespace ]]; then
    echo '{"metadata":{"uid":"private-namespace-uid"}}'; exit 0
  fi
fi
if [[ "$1 $2 $3 $4" == "--request-timeout=30s -n agent-infra get" ]]; then
  resource="$5"
  case "$resource" in
    validatingadmissionpolicy) resource=validatingadmissionpolicies ;;
    validatingadmissionpolicybinding) resource=validatingadmissionpolicybindings ;;
  esac
  object=${JSON.stringify(root)}/platform-"$resource-$6.json"
  if [[ -f "$object" && -f ${JSON.stringify(restored)} &&
    "$5" == "$ROLLBACK_REPLACE_PLATFORM_ADMISSION" && "$6" == agent-infra-session-network-compute ]]; then
    node -e 'const object = require(process.argv[1]); object.metadata.uid = "22222222-2222-4222-8222-222222222222"; process.stdout.write(JSON.stringify(object))' "$object"
    exit $?
  fi
  if [[ -f "$object" ]]; then cat "$object"; exit 0; fi
fi
if [[ "${sdkRolloutReadback}" == true && "$1 $2 $3 $4" == "--request-timeout=30s -n agent-infra get" ]]; then
  source=active-
  if [[ -f ${JSON.stringify(candidateAdopted)} ]]; then source=candidate-; fi
  if [[ -f ${JSON.stringify(restored)} ]]; then source=; fi
  if [[ "$5" == pods ]]; then
    component="${"$"}{7##*=}"
    object=${JSON.stringify(root)}/"$source$5-$component.json"
  else
    object=${JSON.stringify(root)}/"$source$5-$6.json"
  fi
  if [[ -f "$object" ]]; then cat "$object"; exit 0; fi
fi
if [[ -f ${JSON.stringify(candidateAdopted)} && "$1 $2 $3 $4" == "--request-timeout=30s -n agent-infra get" ]]; then
  object=${JSON.stringify(root)}/"candidate-$5-$6.json"
  if [[ -f "$object" ]]; then cat "$object"; exit 0; fi
fi
if [[ -f ${JSON.stringify(restored)} && "$1 $2 $3 $4" == "--request-timeout=30s -n agent-infra get" ]]; then
  object=${JSON.stringify(root)}/"$5-$6.json"
  if [[ -f "$object" ]]; then cat "$object"; exit 0; fi
fi
case "$*" in
  *"get --raw /apis/eci.alibabacloud.com/v1/imagecaches"*)
    if [[ "$CACHE_INVENTORY_UNREADABLE" == 1 ]]; then echo rejected-private-registry-host >&2; exit 8; fi
    cat ${JSON.stringify(cacheInventory)} ;;
  *"get validatingadmissionpolicy agent-infra-session-image-cache --ignore-not-found"*) ;;
  *"get namespace kube-system"*) printf '%s' '${liveClusterUid}' ;;
  *"get secret sh.helm.release.v1.agent-infra.v112"*)
    if [[ "${adoptionReadback}" != true ]]; then exit 1; fi
    printf '%s\\t%s\\t%s\\t%s\\t%s' helm.sh/release.v1 33333333-3333-4333-8333-333333333333 12345 2026-12-16T12:00:01.000Z deployed ;;
  *"get namespace agent-infra -o json") printf '%s' '{"metadata":{"uid":"11111111-1111-4111-8111-111111111111","labels":{"agent-infra.agora.io/environment":"prod","agent-infra.agora.io/bootstrap-id":"${appSource.productionRenderer ? "33333333-3333-4333-8333-333333333333" : "fixture"}"}}}' ;;
  *"version -o json"*) printf '%s' '{"serverVersion":{"gitVersion":"v1.36.0"}}' ;;
  *"get Secret publication-tls"*) printf '%s\n' Secret agent-infra publication-tls
    if [[ "$HISTORY_NO_TLS_CERT" != 1 ]]; then echo tls.crt; fi
    if [[ "$HISTORY_NO_TLS_KEY" != 1 ]]; then echo tls.key; fi ;;
  *"get secret production-secret-baseline"*) if [[ -f ${JSON.stringify(clusterBaseline)} ]]; then
    if [[ "\${FAIL_BASELINE_READBACK:-}" == 1 ]]; then exit 1; fi
    cat ${JSON.stringify(clusterBaseline)}
    if [[ -n "\${REMOVE_AFTER_BASELINE_READ:-}" ]]; then
      reads=$(( $(cat ${JSON.stringify(join(root, "baseline-reads"))} 2>/dev/null || echo 0) + 1 ))
      echo "$reads" > ${JSON.stringify(join(root, "baseline-reads"))}
      if [[ "$reads" == "$REMOVE_AFTER_BASELINE_READ" ]]; then rm -f ${JSON.stringify(clusterBaseline)} ${JSON.stringify(adoptedClusterBaseline)}; fi
    fi
  elif [[ -f ${JSON.stringify(adoptedClusterBaseline)} ]]; then
    cat ${JSON.stringify(adoptedClusterBaseline)}
  fi ;;
  *"--field-manager=secret-baseline"*) if [[ "\${FAIL_BASELINE_WRITE:-}" == 1 ]]; then echo "test-only-baseline-marker" >&2; exit 1; fi
    cat > ${JSON.stringify(clusterBaseline)}
    if [[ "\${PATCH_ONLY:-}" == 1 ]]; then node -e 'if (!require(process.argv[1]).metadata.resourceVersion) process.exit(1)' ${JSON.stringify(clusterBaseline)} || exit 1; fi
    node -e 'const fs=require("node:fs"),f=process.argv[1],s=JSON.parse(fs.readFileSync(f)); s.metadata.resourceVersion=String(1+Number(s.metadata.resourceVersion??0)); fs.writeFileSync(f,JSON.stringify(s));' ${JSON.stringify(clusterBaseline)};
    if [[ "\${LOSE_WRITE_RESPONSE:-}" == 1 ]]; then exit 1; fi
    if [[ "\${EXECUTION_AFTER_PATCH:-}" == 1 ]]; then touch ${JSON.stringify(join(root, "new-execution"))}; fi
    if [[ "\${FAIL_MATERIALIZE:-}" == 1 ]]; then rm "$RUNNER_TEMP/deploy-executor/helm/agent-infra/.secrets/prod/config/api/key"; fi
    if [[ "\${CORRUPT_BASELINE_READBACK:-}" == 1 ]]; then node -e 'const fs=require("node:fs"), f=process.argv[1], s=JSON.parse(fs.readFileSync(f)); s.data["files.gz"]=require("node:zlib").gzipSync("{}").toString("base64"); fs.writeFileSync(f,JSON.stringify(s));' ${JSON.stringify(clusterBaseline)}; fi ;;

  *"auth whoami -o json"*) printf '%s' '{"status":{"userInfo":{"username":"fixture-deployer","groups":["fixture-deploy"]}}}' ;;
  *"-n agent-infra get pods -l agent-infra.validation-scope=isolated-template-real-model -o json")
    if [[ "\${PREFLIGHT_POD_LIST_UNAVAILABLE:-}" == 1 ]]; then exit 1; fi
    if [[ -f ${JSON.stringify(join(root, "preflight-pods.json"))} ]]; then cat ${JSON.stringify(join(root, "preflight-pods.json"))}; else printf '%s' '{"kind":"List","items":[]}'; fi ;;
  *"-n agent-infra delete --raw /api/v1/namespaces/agent-infra/pods/"*) { cat; echo; } >> ${JSON.stringify(join(root, "preflight-pod-deletes"))}
    grep -c "prod preflight" ${JSON.stringify(calls)} >> ${JSON.stringify(join(root, "preflight-pod-deletes"))} || true ;;
  *"get secret production-preflight-results"*)
    node -e 'const fs=require("node:fs"),file=process.argv[1];
    const s=fs.existsSync(file)?JSON.parse(fs.readFileSync(file)):{metadata:{resourceVersion:"1"}};
    s.metadata.name="production-preflight-results";s.metadata.uid??="fixture-results";s.data??={};
    if(process.env.RESULT_CAS_CONFLICT!=="1" || !s.metadata.annotations?.writer)s.data["measurement-attempts.v1.gz"]??="${fixtureLegacyEligibility(
			...(projectionRetainedMisses === undefined
				? [freshMeasurement]
				: [...projectionGroups.current, ...projectionGroups.retained]),
		)}";
    process.stdout.write(JSON.stringify(s))' ${JSON.stringify(join(root, "cache.json"))} || exit 1 ;;
  *"patch secret production-preflight-results"*"--type=json"*)
    while [[ "$1" != "--patch-file" ]]; do shift; done
    node -e 'const fs=require("node:fs"),[patch,file]=process.argv.slice(1);const changes=JSON.parse(fs.readFileSync(patch));const current=JSON.parse(fs.readFileSync(file));
      if(changes[0].value!==(current.metadata.uid??"fixture-results") || changes[1].value!==current.metadata.resourceVersion)process.exit(1);
      current.metadata.resourceVersion=String(1+Number(current.metadata.resourceVersion));
      if(process.env.RESULT_CAS_CONFLICT==="1") {
        current.metadata.annotations={writer:"concurrent"};delete current.data["measurement-attempts.v1.gz"];fs.writeFileSync(file,JSON.stringify(current));process.exit(1);
      }
      current.metadata.name="production-preflight-results";current.metadata.uid??="fixture-results";
      for(const change of changes.slice(2)){
        if(change.path==="/data")current.data=change.value;
        else if(change.path==="/metadata/annotations")current.metadata.annotations=change.value;
        else process.exit(1);
      }
      fs.writeFileSync(file,JSON.stringify(current));if(process.argv[3]==="json")process.stdout.write(JSON.stringify(current));' "$2" ${JSON.stringify(join(root, "cache.json"))} "$4" || exit 1
    if [[ "\${EXECUTION_AFTER_RESULTS:-}" == 1 ]]; then touch ${JSON.stringify(join(root, "new-execution"))}; fi ;;
  *"patch secret production-preflight-results"*)
    [[ "$FAIL_RESULT_PUBLISH" != yes ]] || exit 8;
    while [[ "$1" != "--patch-file" ]]; do shift; done
    node -e 'const fs=require("node:fs"),[patch,file]=process.argv.slice(1);
      const update=JSON.parse(fs.readFileSync(patch));
      if (process.env.RESULT_CAS_CONFLICT==="1") {
        fs.writeFileSync(file,JSON.stringify({...update,metadata:{resourceVersion:"2",annotations:{writer:"concurrent"}}}));
      }
      const current=fs.existsSync(file)?JSON.parse(fs.readFileSync(file)):{metadata:{resourceVersion:"1"}};
      if (update.metadata.resourceVersion!==current.metadata.resourceVersion) process.exit(1);
      update.metadata.resourceVersion=String(1+Number(current.metadata.resourceVersion));
      fs.writeFileSync(file,JSON.stringify(update));' "$2" ${JSON.stringify(join(root, "cache.json"))} || exit 1
    if [[ "\${EXECUTION_AFTER_RESULTS:-}" == 1 ]]; then touch ${JSON.stringify(join(root, "new-execution"))}; fi ;;
  *"get namespace agent-infra -o jsonpath="*) printf '%s' "11111111-1111-4111-8111-111111111111" ;;
  *"auth can-i create configmaps"*) if [[ "$HISTORY_CREATE_DENIED" == 1 ]]; then echo no; else echo yes; fi ;;
  *"get configmap fixture-history"*) if [[ -f ${JSON.stringify(historyConfigMap)} ]]; then cat ${JSON.stringify(historyConfigMap)}; fi ;;
  *"get Secret ordinary-settings"*) if [[ "$HISTORY_ORDINARY_MISSING" == 1 ]]; then exit 1; fi
    printf '%s\n' Secret agent-infra ordinary-settings
    if [[ "$HISTORY_ORDINARY_NO_KEY" != 1 ]]; then echo settings; fi ;;
  *"get ConfigMap ordinary-settings"*) if [[ "$HISTORY_ORDINARY_MISSING" == 1 ]]; then exit 1; fi
    printf '%s\n' ConfigMap agent-infra ordinary-settings
    if [[ "$HISTORY_ORDINARY_NO_KEY" != 1 ]]; then echo settings; fi ;;
  *"create -f - -o name"*) if [[ -f ${JSON.stringify(historyConfigMap)} ]]; then exit 1; fi
    cat > ${JSON.stringify(historyConfigMap)}
    if [[ "\${HISTORY_CREATE_RESPONSE_LOST:-}" == 1 ]]; then exit 1; fi
    echo configmap/fixture-history ;;
  *"get secret production-deployer"*"evaluation-storage-runtime-v1"*)
    if [[ "$EVAL_DENIED" == 1 ]]; then echo "sensitive-kubectl-diagnostic" >&2; exit 1; fi
    source_uid=${evaluationSourceUid}
    if [[ "$EVAL_DRIFT_AT_GATE" == 1 && -f ${JSON.stringify(join(root, "evaluation-drift"))} ]]; then source_uid="12345678-1234-4234-8234-123456789015"; fi
    printf '%s\\n' "$source_uid"
    if [[ -f ${JSON.stringify(evaluationInputFile)} ]]; then
      node -e 'const fs=require("node:fs"); process.stdout.write(fs.readFileSync(process.argv[1]).toString("base64"))' ${JSON.stringify(evaluationInputFile)}
    fi ;;
  *"get secret production-deployer"*"connection-historical-revocation-receipt-bundle-v1"*)
    if [[ -f ${JSON.stringify(historyMaterial)} ]]; then
      node -e 'process.stdout.write(require("node:fs").readFileSync(process.argv[1]).toString("base64"))' ${JSON.stringify(historyMaterial)}
    fi ;;
  *"get secret production-deployer"*) if [[ "$QUARANTINE_AFTER_INPUT" == yes ]]; then echo quarantine > ${JSON.stringify(logState)}; fi
    node -e '${readProjectedMaterial}' "\${@: -1}" '${JSON.stringify(secret)}' ;;
  *"get namespace agent-infra-deploy-logs"*) case "$(cat ${JSON.stringify(logState)})" in
    ready) echo agent-infra-deploy-logs/production-deployer/deploy-executor-logs ;;
    quarantine) echo agent-infra-deploy-logs/production-deployer/ ;;
    foreign) echo agent-infra-deploy-logs/other/deploy-executor-logs ;;
    absent) true ;;
    esac ;;
  *"auth can-i list secrets -n agent-infra-deploy-logs"*) [[ "$LOG_LIST_ALLOWED" == yes || "$(cat ${JSON.stringify(logState)})" == ready ]] && echo yes || exit 1 ;;
  *"get secrets -l"*) echo "$*" >> ${JSON.stringify(logCalls)}
    case "$*" in
    *"-n agent-infra-deploy-logs "*) printf '%s' '${Array.from({ length: 30 }, (_, i) => `2026-11-02T00:00:00Z deploy-log-${i + 1}-1-plan test-uid 1`).join("\n")}' ;;
    *"-n agent-infra-deployer "*) printf '%s\n' '2026-11-01T00:00:00Z deploy-log-42-2-plan test-uid-42 77' '2026-11-01T00:00:00Z unrelated test-uid-x 88' ${racedLog ? "'2026-10-01T00:00:00Z deploy-log-41-2-plan test-uid-41 3'" : ""} ;;
    esac ;;
  *"delete --raw"*) echo "$*" >> ${JSON.stringify(logCalls)}; cat >> ${JSON.stringify(logCalls)}
    ${racedLog ? '[[ "$*" != *"/deploy-log-42-2-plan "* ]]' : "true"} ;;
  *"get imagecaches"*) printf '%s' '{"items":[{"status":{"phase":"Ready"}},{"status":{"phase":"Creating"}},{}]}' ;;
  *apply*) [[ "$FAIL_LOG_SAVE" != yes ]] || exit 1; cat > ${JSON.stringify(join(root, "log-secret.json"))} ;;
esac`,
	);
	// Deployed revisions adopted the fixture's baseline, as Apply records it. Until a test writes
	// the cluster Secret, it holds that baseline only as retained history, so the first Apply
	// still writes every file.
	const adoptedFiles = baselineFiles(baseline);
	writeFileSync(
		adoptedClusterBaseline,
		JSON.stringify({
			type: "Opaque",
			metadata: { resourceVersion: "1" },
			data: {
				"files.gz": gzipSync("{}").toString("base64"),
				"history.gz": gzipSync(
					JSON.stringify({ [baselineDigest(adoptedFiles)]: adoptedFiles }),
				).toString("base64"),
			},
		}),
	);
	const adopting = (release, files = adoptedFiles) => ({
		...release,
		secretBaselineSha256: baselineDigest(files),
		secretBaselineReleaseScoped: true,
		environmentCommit: helmSha,
	});
	if (rollbackHistory)
		for (const [revision, { values }] of Object.entries(rollbackHistory))
			if (
				values.deploymentRelease &&
				!values.deploymentRelease.secretBaselineSha256
			)
				writeFileSync(
					join(root, `values-${revision}.json`),
					JSON.stringify({
						...values,
						deploymentRelease: adopting(values.deploymentRelease),
					}),
				);
	writeFileSync(
		join(root, "initial-values.json"),
		JSON.stringify({
			// #5509: liveCodexDigest makes the deployed Codex image differ from the release's.
			...(legacy
				? {}
				: {
						deploymentRelease: adopting(
							liveCodexDigest
								? {
										...current,
										manifests: {
											...current.manifests,
											"templates-amd64": {
												...current.manifests["templates-amd64"],
												images: {
													...current.manifests["templates-amd64"].images,
													codex: {
														...current.manifests["templates-amd64"].images
															.codex,
														digest: liveCodexDigest,
													},
												},
											},
										},
									}
								: invalidRelease
									? { ...current, manifests: {} }
									: current,
						),
					}),
			...(templatePublication && {
				automaticTemplatePublication: {
					enabled: true,
					publicationIds: Object.fromEntries(
						["claude", "codex", "opencode", "pi"].map((id) => [
							id,
							`v1-2-2-${id}`,
						]),
					),
				},
			}),
			...(ordinaryReadback && {
				ordinaryProductionReadback: { enabled: true },
			}),
			configuration: liveConfiguration,
			...(evaluationStaged && {
				evaluationStorage: { ...evaluationReference, enabled: false },
				chartSecrets: {
					items: {
						[evaluationReference.runtimeSecretName]: {
							type: "Opaque",
							keep: true,
							data: {
								"runtime.json":
									Buffer.from(evaluationRuntime).toString("base64"),
							},
						},
					},
				},
			}),
			...(preflightArchiveCompute && {
				deploymentPreflightResults: gzipSync(
					JSON.stringify([
						{
							source: sourceSha,
							codexOnly: true,
							capacity: preflightCapacityInputSha256(Buffer.from(capacity), {
								agent: "eci",
								session: preflightArchiveCompute,
							}),
							files: Object.fromEntries(
								Object.keys(files).map((key) => [
									key,
									Buffer.from("{}").toString("base64"),
								]),
							),
						},
					]),
				).toString("base64"),
			}),
			...recovery?.after,
			...(acsSession && {
				sessionRuntimeScheduling: { enabled: true, compute: "acs" },
			}),
			images: {
				web: ref(manifests["platform-amd64"].images.web),
				api: staleApi
					? `ghcr.io/agoraio-extensions/agent-infra/platform-api@sha256:${"0".repeat(64)}`
					: ref(manifests["platform-amd64"].images.platformApi),
				worker: ref(manifests["platform-amd64"].images.platformWorker),
				directory: ref(
					manifests["platform-amd64"].images.enterpriseDirectorySync,
				),
				runtimeHost: manifests["runtime-host"].images.runtimeHost,
			},
			imageCaches: {
				images: [
					...Object.values(manifests["templates-amd64"].images).map(ref),
					ref(manifests["platform-amd64"].images.platformApi),
				],
			},
			...(cachePreparation && {
				images: {
					web: ref(manifests["platform-amd64"].images.web),
					api: ref(manifests["platform-amd64"].images.platformApi),
					directory: ref(
						manifests["platform-amd64"].images.enterpriseDirectorySync,
					),
					runtimeHost: manifests["runtime-host"].images.runtimeHost,
					...cachePreparation.values.images,
				},
				imageCaches: cachePreparation.values.imageCaches,
			}),
		}),
	);
	const platformHelm =
		platformSessionAdmission.length || appSource.productionRenderer
			? execFileSync("/bin/sh", ["-c", "command -v helm"], {
					encoding: "utf8",
				}).trim()
			: undefined;
	stub(
		"helm",
		`if [[ "$1" == template ]]; then
  ${platformHelm ? `if [[ "$*" == *templates/session-eci-placement.yaml* || "${Boolean(appSource.productionRenderer)}" == true ]]; then exec ${JSON.stringify(platformHelm)} "$@"; fi` : ""}
  if [[ "$HISTORY_TEST_HELM_FAILURE" == status && "$*" != *publicationAdminIngress=null* ]]; then echo synthetic-helm-failure >&2; exit 41; fi
  if [[ "$HISTORY_TEST_HELM_FAILURE" == TERM || "$HISTORY_TEST_HELM_FAILURE" == PIPE ]] && [[ "$*" != *publicationAdminIngress=null* ]]; then
    kill -s "$HISTORY_TEST_HELM_FAILURE" "$$"
  fi
  ${formalHelm ? `exec "${formalHelm.binary}" "$@"` : `cat ${JSON.stringify(renderedHistory)} && exit 0`}
fi
if [[ "$1" == lint && -f "$2/Chart.yaml" ]]; then
  ${appSource.productionRenderer ? `"${platformHelm}" "$@" > ${JSON.stringify(join(root, "public-helm-lint"))} 2>&1; exit $?` : formalHelm ? `exec "${formalHelm.binary}" "$@"` : "exit 1"}
fi
if [[ "$1" == --kubeconfig && "$3" == plugin && "$4" == list ]]; then echo diff; exit 0; fi
if [[ "$1" == --kubeconfig && "$3" == diff ]]; then exit 0; fi
${
	taskFixture
		? `if [[ "$1" == --kubeconfig && "$DEPLOY_COMMAND" == accept ]]; then
  [[ "$2" == "$KUBECONFIG" ]] || exit 7
  shift 2
  if [[ "$1 $2" == "get values" ]]; then
    [[ " $* " == *" -n \${EXPECT_HISTORY_NAMESPACE:-agent-infra} "* ]] || exit 1
    exec node -e 'const [base,overlay]=process.argv.slice(1);const values={...require(base),...require(overlay)};
      if(process.env.TASK_FIXTURE_FAILURE==="release") values.deploymentRelease.source.sha="e".repeat(40);
      console.log(JSON.stringify(values));' ${JSON.stringify(join(root, "initial-values.json"))} ${JSON.stringify(taskValues)}
  fi
fi`
		: ""
}
if [[ "$1" == --kubeconfig && "$3" == history && "$DEPLOY_COMMAND" == status ]]; then
  [[ "$2" == "$KUBECONFIG" ]] || exit 7
  shift 2
  echo "helm $*" >> ${JSON.stringify(statusReads)}
  statusFailure() { echo "SYNTHETIC_PRIVATE_STATUS: status-fixture.invalid" >&2; exit 7; }
  case "$*" in
    "history agent-infra -n $EXPECT_HISTORY_NAMESPACE --max 10 -o json")
      case "$STATUS_FAILURE" in
        guard-read) statusFailure ;;
        guard-invalid) echo 'status-fixture-invalid-history' ;;
        guard-undeployed) echo '[{"revision":1,"status":"superseded"},{"revision":"2","status":"deployed"}]' ;;
        *) echo '[{"revision":112,"status":"deployed"}]' ;;
      esac ;;
    "history agent-infra -n \${EXPECT_HISTORY_NAMESPACE:-agent-infra} --max 10")
      [[ "$STATUS_FAILURE" != history ]] || statusFailure
      echo 'status-fixture-history' ;;
    *) exit 7 ;;
  esac
  if [[ "$STATUS_FAILURE" == revision-moved && "$*" != *"-o json"* ]]; then touch ${JSON.stringify(join(root, "revision-moved"))}; fi
  exit 0
fi
if [[ "$1" == --kubeconfig && "$DEPLOY_COMMAND" == rollback ]]; then
  [[ "$2" == "$KUBECONFIG" ]] || exit 7
  shift 2
  if [[ "$1 $2 $3 $4" == 'get values agent-infra --all' ]]; then
    [[ "$5" == --revision && "$7" == -n && "$8" == "\${EXPECT_HISTORY_NAMESPACE:-agent-infra}" && "$9 \${10}" == '-o json' ]] || exit 8
    [[ -z "$ACTIONS_RUNTIME_TOKEN" && -z "$ACTIONS_RESULTS_URL" && ! -f /dev/fd/3 ]] || exit 9
    echo "values-$6" >> ${JSON.stringify(rollbackAgentTransport)}
    if [[ "$6" == "$DEPLOY_REVISION" ]]; then
      mode=rollback-check
      if [[ "$AGENT_INFRA_PRODUCTION_PHASE" == apply ]] && grep -q '^approval ' ${JSON.stringify(rollbackEvents)}; then mode=rollback; fi
      echo "$mode" >> ${JSON.stringify(rollbackEvents)}
      if [[ "$ROLLBACK_CASE" == "$mode" ]]; then echo rollback-agent-private-stderr >&2; exit 13; fi
      if [[ "$ROLLBACK_CASE" == agent-legacy ]]; then echo '{"configuration":{"api":{"standard-template-release.json":"legacy"}}}'; exit 0; fi
      if [[ "$TEST_ROLLBACK_MANAGED_AGENT" == legacy-target ]]; then printf '%s\n' '${rollbackDualBindingValues}'; exit 0; fi
    elif [[ "$TEST_ROLLBACK_MANAGED_AGENT" == dual-current ||
      ( "$TEST_ROLLBACK_MANAGED_AGENT" == dual-prior && "$6" == 112 ) ]]; then
      printf '%s\n' '${rollbackDualBindingValues}'; exit 0
    elif [[ "$TEST_ROLLBACK_MANAGED_AGENT" == 1 ]]; then
      printf '%s\n' '${rollbackManagedValues}'; exit 0
    fi
    echo '{}'; exit 0
  fi
  if [[ "$1" == history && "$*" == *"--max 10"* ]] && grep -q '^approval ' ${JSON.stringify(rollbackEvents)}; then
    case "$ROLLBACK_CASE" in
      agent-current-failed) echo '[{"revision":111,"status":"superseded"},{"revision":112,"status":"failed"}]'; exit 0 ;;
      agent-target-failed) echo '[{"revision":111,"status":"failed"},{"revision":112,"status":"deployed"}]'; exit 0 ;;
      agent-target-lost) echo '[{"revision":112,"status":"deployed"}]'; exit 0 ;;
    esac
  fi
  if [[ "$1" == -n ]]; then
    history_namespace="$2"
    shift 2
    set -- "$@" -n "$history_namespace"
  fi
  if [[ "$1" == rollback ]]; then
    [[ "$*" == "rollback agent-infra $DEPLOY_REVISION -n \${EXPECT_HISTORY_NAMESPACE:-agent-infra} --wait --timeout 15m --history-max 10" ]] || exit 7
    echo "helm rollback $3" >> ${JSON.stringify(calls)}
    echo helm-write >> ${JSON.stringify(rollbackEvents)}
    if [[ "${Boolean(rollbackHistory)}" == true ]]; then
      cp ${JSON.stringify(root)}/manifest-"$3".yaml ${JSON.stringify(root)}/manifest-${restoredRevision}.yaml
      cp ${JSON.stringify(root)}/values-"$3".json ${JSON.stringify(root)}/values-${restoredRevision}.json
    fi
    touch ${JSON.stringify(restored)}
    if [[ "$ROLLBACK_CASE" == lost-helm-reply ]]; then echo "FIXTURE_HELM_FAILED: private-helm-fixture" >&2; exit 41; fi
    exit 0
  fi
  if [[ "$1" == test ]]; then
    [[ "$*" == "test agent-infra -n \${EXPECT_HISTORY_NAMESPACE:-agent-infra} --timeout 5m" ]] || exit 7
    echo helm-test >> ${JSON.stringify(rollbackEvents)}
    exit 0
  fi
  if [[ "$1 $2" == "get manifest" && "${Boolean(rollbackHistory)}" == false ]]; then
    echo 'kind: Ingress'; exit 0
  fi
  if [[ "$ROLLBACK_CASE" == missing-target && "$1" == history && "$*" == *"--max 10"* ]]; then
    echo '[{"revision":112,"status":"deployed"}]'; exit 0
  fi
  if [[ "$ROLLBACK_CASE" == moved-at-check && "$1" == history && "$*" == *"--max 10"* ]]; then
    echo '[{"revision":111,"status":"superseded"},{"revision":113,"status":"deployed"}]'; exit 0
  fi
fi
if [[ "$1" == --kubeconfig && "$DEPLOY_COMMAND" == verify ]]; then
  [[ "$2" == "$KUBECONFIG" ]] || exit 7
  shift 2
  echo "helm $*" >> ${JSON.stringify(verifyReads)}
  if [[ "$1" == history && "$*" == *"--max 10"* && "$VERIFY_FAILURE" == dedicated-history ]]; then
    printf '%s' '[{"revision":"112","status":"deployed"}]'; exit 0
  fi
  if [[ "$1 $2" == "get manifest" && "$VERIFY_FAILURE" == deployed-manifest ]]; then exit 18; fi
fi
[[ " $* " == *" -n \${EXPECT_HISTORY_NAMESPACE:-agent-infra} "* ]] || exit 1
if [[ "$1" == "history" && ( "$LOSE_FINAL_HISTORY" == "1" || "$LOSE_HISTORY_AFTER_VERIFY" == "1" ) && -f "$RUNNER_TEMP/verify-failed" ]]; then exit 1; fi
if [[ "$1" == "list" ]]; then printf '%s' '${JSON.stringify(installed ? [{ name: "agent-infra" }] : [])}'; exit 0; fi
if [[ "$1" == "history" && "$2" != "agent-infra" ]]; then exit 1; fi
if [[ "$1" == "history" && -f ${JSON.stringify(join(root, "revision-moved"))} ]]; then printf '%s' '[{"revision":113,"status":"deployed"}]'; exit 0; fi
if [[ "$1" == "history" && "${historyReadable}" == "false" ]]; then exit 1; fi
if [[ "$1" == "history" && "${installed}" == "false" ]]; then
  if [[ -f ${JSON.stringify(join(root, "applied-release.json"))} ]]; then printf '%s' '[{"revision":1,"status":"deployed"}]'; exit 0; fi
  exit 1
fi
if [[ "$DEPLOY_COMMAND" == rollback && "$1" == history && "${Boolean(rollbackHistory)}" == false && "${historyReadable}" == true && "${installed}" == true ]]; then
  if [[ -f ${JSON.stringify(restored)} ]]; then echo '[{"revision":113,"status":"deployed"}]';
  elif [[ "${settled}" == true && "$*" != *"--max 1 -o json"* ]]; then
    echo '[{"revision":111,"status":"superseded"},{"revision":112,"status":"deployed"}]';
  else printf '%s' '${JSON.stringify([{ revision: 112, status: "deployed" }, ...(!settled ? [{ revision: 113, status: "failed" }] : [])])}'; fi
  exit 0
fi
if [[ "$1" == history && "${Boolean(rollbackHistory)}" == true ]]; then
  if [[ -f ${JSON.stringify(restored)} || -f ${JSON.stringify(candidateAdopted)} ]]; then printf '%s' '[{"revision":${restoredRevision},"status":"deployed"}]'; exit 0; fi
  printf '%s' '${JSON.stringify(storedHistory)}'; exit 0
fi
if [[ "$1" == get && "${Boolean(rollbackHistory)}" == true ]]; then
  operation="$2"
  if [[ "$*" != *"--revision"* ]]; then
    set -- --revision ${storedHistory?.findLast((row) => row.status === "deployed")?.revision ?? 112}
    if [[ -f ${JSON.stringify(restored)} || -f ${JSON.stringify(candidateAdopted)} ]]; then
      set -- --revision ${restoredRevision}
    fi
  else
    while [[ "$1" != "--revision" ]]; do shift; done
  fi
  if [[ -f ${JSON.stringify(candidateAdopted)} && "$2" == ${restoredRevision} ]]; then
    if [[ "$operation" == manifest ]]; then cat ${JSON.stringify(renderedHistory)}; else
      node -e 'const fs=require("node:fs");const [v,r,a]=process.argv.slice(1).map(file=>fs.readFileSync(file,"utf8"));console.log(JSON.stringify({...JSON.parse(v),deploymentRelease:JSON.parse(r),deploymentPreflightResults:a}));' ${JSON.stringify(join(root, "candidate-values.json"))} ${JSON.stringify(join(root, "applied-release.json"))} ${JSON.stringify(join(root, "current-archive"))}
    fi
  elif [[ "$operation" == manifest ]]; then
    cat ${JSON.stringify(root)}/manifest-"$2".yaml
  elif [[ "${Boolean(bridgeMeasured)}" == true && -f ${JSON.stringify(join(root, "applied-release.json"))} ]]; then
    node -e 'const fs=require("node:fs");const v=JSON.parse(fs.readFileSync(process.argv[1]));v.deploymentRelease=JSON.parse(fs.readFileSync(process.argv[2]));console.log(JSON.stringify(v));' ${JSON.stringify(root)}/values-"$2".json ${JSON.stringify(join(root, "applied-release.json"))}
  else
    cat ${JSON.stringify(root)}/values-"$2".json
  fi
  exit $?
fi
if [[ "$1" == history && -f ${JSON.stringify(join(root, "accept-receipt.json"))} && "${postAcceptRevision ?? ""}" != "" ]]; then printf '%s' '${JSON.stringify([{ revision: postAcceptRevision, status: "deployed" }])}'; exit 0; fi
if [[ "$1 $2" == "get values" && "$DROP_METADATA_AFTER_SELECTION" == 1 ]]; then
  if [[ -f ${JSON.stringify(join(root, "accepted-values-read"))} ]]; then printf '{}'; exit 0; fi
  touch ${JSON.stringify(join(root, "accepted-values-read"))}
fi
if [[ "$1 $2" == "get manifest" && "${Boolean(cachePreparation)}" == true ]]; then cat ${JSON.stringify(cacheBaseline)}; exit 0; fi
if [[ "$1 $2" == "get manifest" && -n "$MANIFEST_DIAGNOSTIC" ]]; then echo "$MANIFEST_DIAGNOSTIC" >&2; exit 8; fi
if [[ "$1 $2" == "get manifest" && "${Boolean(sessionRecoveryManifest)}" == true ]]; then cat ${JSON.stringify(join(root, "session-recovery-manifest"))}; exit 0; fi
if [[ "$1 $2" == "get values" && -f ${JSON.stringify(join(root, "applied-release.json"))} ]]; then node -e 'console.log(JSON.stringify({...require(process.argv[1]),deploymentRelease:require(process.argv[2]),...(require("node:fs").existsSync(process.argv[3])?{deploymentPreflightResults:require("node:fs").readFileSync(process.argv[3],"utf8")}:{})}))' ${JSON.stringify(join(root, "initial-values.json"))} ${JSON.stringify(join(root, "applied-release.json"))} ${JSON.stringify(join(root, "current-archive"))}; exit 0; fi
if [[ "$1 $2" == "get values" ]]; then cat ${JSON.stringify(join(root, "initial-values.json"))}; else printf '%s' '${JSON.stringify([{ revision: 112, status: "deployed", updated: "2026-11-25T11:09:19+08:00" }, ...(!settled ? [{ revision: 113, status: "failed" }] : [])])}'; fi`,
	);
	const toolCalls = join(root, "tool-calls");
	writeFileSync(toolCalls, "");
	// A later network-policy bootstrap can overwrite the manifest while the package files remain installed.
	stub(
		"pnpm",
		`
echo "pnpm $*" >> ${JSON.stringify(toolCalls)}
if [[ "$PWD" == */executor-source && " $* " == *' install '* && "$*" == *'--filter @agent-infra/image-registry' ]]; then
  if [[ "$TEST_REGISTRY_CASE" == evidence ]]; then
    cp "$RUNNER_TEMP/executor-commit.json" "$RUNNER_TEMP/replacement.json" && mv "$RUNNER_TEMP/replacement.json" "$RUNNER_TEMP/executor-commit.json"
  fi
  if [[ "$TEST_REGISTRY_CASE" != missing-dependencies ]]; then
    mkdir -p node_modules packages/image-registry
    ln -sfn ${JSON.stringify(dirname(fileURLToPath(import.meta.resolve("typescript/package.json"))))} node_modules/typescript
    ln -sfn ${JSON.stringify(fileURLToPath(new URL("../packages/image-registry/node_modules", import.meta.url)))} packages/image-registry/node_modules
  fi
fi
if [[ "$PWD" == */executor-source && " $* " == *" --filter agent-infra "* && " $* " == *" install "* ]] &&
   [[ "$*" == "--filter agent-infra install --frozen-lockfile --ignore-scripts" || -f node_modules/yaml/package.json ]]; then
  if [[ ! -d node_modules/yaml/dist ]]; then
    mkdir -p node_modules/yaml
    cp -R ${JSON.stringify(yamlPackage)}/. node_modules/yaml || exit $?
  else
    cp ${JSON.stringify(join(yamlPackage, "package.json"))} node_modules/yaml/package.json || exit $?
  fi
  ln -sfn ${JSON.stringify(dirname(fileURLToPath(import.meta.resolve("typescript/package.json"))))} node_modules/typescript
fi
if [[ -n "$PNPM_SOURCE_INSTALL_EXIT" && "$PWD" == */deploy-executor/source && "$1" == install ]]; then exit "$PNPM_SOURCE_INSTALL_EXIT"; fi
if [[ "${Boolean(rollbackHistory)}" == true && "$PWD" == */deploy-executor/source ]]; then
  mkdir -p packages/model-catalog/dist
  printf '%s\n' ${JSON.stringify(`export { parseAdoptedTemplateValidationV2 } from ${JSON.stringify(new URL("../packages/model-catalog/dist/index.mjs", import.meta.url).href)};`)} > packages/model-catalog/dist/index.mjs
fi
if [[ "$CHECK_ACS_PREFLIGHT_RUNTIME" == 1 && "$PWD" == */deploy-executor/source && "$*" == *"--filter @agent-infra/agent-runtime... run build" ]]; then
  mkdir -p packages/agent-runtime/dist
  touch packages/agent-runtime/dist/index.mjs
fi
if [[ "$*" == *"@agent-infra/web..."* ]]; then exit 19; fi
if [[ -n "$PNPM_REGISTRY_PROBE_PATH" ]]; then
  registry=$(PATH="$PNPM_REGISTRY_PROBE_PATH" HOME="$RUNNER_TEMP" XDG_CONFIG_HOME="$RUNNER_TEMP" pnpm config get registry) || exit $?
  printf 'registry %s\\n' "$registry" >> ${JSON.stringify(toolCalls)}
fi
`,
	);
	const rows = Object.values(manifests)
		.flatMap((m) => Object.values(m.images))
		.filter(
			(image) =>
				image.repository !==
				`ghcr.io/agoraio-extensions/agent-infra/${omitPublishedImage}`,
		);
	rows.push({
		repository: "ghcr.io/agoraio-extensions/agent-infra/custom-agent-base",
		digest: `sha256:${"0".repeat(64)}`,
	});
	const indexes = rows.map((image) => ({
		commitSha: sourceSha,
		reference: `${image.repository}:${selectedVersion}`,
		digest: `sha256:${"a".repeat(64)}`,
		indexDigest: `sha256:${"a".repeat(64)}`,
		platformDigests: { "linux/amd64": image.digest },
	}));
	if (promotionTag)
		indexes.push({
			...indexes[0],
			sourceTag: promotionTag,
			reference: indexes[0].reference.replace(":v1.2.3", ":latest"),
		});
	for (const stem of ["published-indexes", "published-platform-indexes"])
		writeFileSync(
			join(fixture, `${stem}.jsonl`),
			indexes
				.filter((r) =>
					stem === "published-indexes"
						? /agent-runtime-|custom-agent-base/u.test(r.reference)
						: !/agent-runtime-|custom-agent-base/u.test(r.reference),
				)
				.map((r) => JSON.stringify(r))
				.join("\n"),
		);
	stub(
		"gh",
		`case "$*" in
*"/artifacts?name=deploy-plan-receipt-"*) path="\${@: -1}"; run="\${path#*actions/runs/}"; run="\${run%%/*}";
  node -e 'process.stdout.write(JSON.stringify({artifacts:[require(process.argv[1])]}))' ${JSON.stringify(root)}/plan-artifact-"$run".json ;;
*"actions/artifacts/"*"/zip") path="\${@: -1}"; id="\${path#*actions/artifacts/}"; cat ${JSON.stringify(root)}/"\${id%%/*}".zip ;;
*"run download"*) dest="\${@: -1}"; if [[ "\${EXECUTION_DURING_DOWNLOAD:-}" == 1 ]]; then touch ${JSON.stringify(join(root, "new-execution"))}; fi; while [[ "$1" != --name ]]; do shift; done; stem="\${2%-${sourceSha}-1}"; mkdir -p "$dest"; test ! -e "$dest/$stem.jsonl" || exit 1; cp ${JSON.stringify(fixture)}/"$stem.jsonl" "$dest/" ;;
*"git/ref/heads/main") printf '%s' '{"object":{"type":"commit","sha":"${executorSha}"}}' ;;
*"actions/workflows/deploy-production.yml") printf '%s' '{"id":2,"path":".github/workflows/deploy-production.yml"}' ;;
*"actions/runs/124/attempts/1") printf '%s' '${JSON.stringify({ ...publish(), id: 124, created_at: "2025-12-01T00:00:00Z" })}' ;;
*"actions/runs/41/attempts/1") printf '%s' '{"id":41,"run_attempt":1,"workflow_id":2,"head_sha":"${executorSha}","head_branch":"main","event":"workflow_dispatch","status":"completed","conclusion":"success"}' ;;
*"/artifacts"*) if [[ "\${EXECUTION_DURING_METADATA:-}" == 1 ]]; then
    if test -f ${JSON.stringify(join(root, "metadata-read"))}; then touch ${JSON.stringify(join(root, "new-execution"))}; fi
    touch ${JSON.stringify(join(root, "metadata-read"))}
  fi; printf '%s' '${JSON.stringify([{ artifacts: ["published-indexes", "published-platform-indexes"].map((stem, index) => ({ id: index + 1, name: `${stem}-${sourceSha}-1`, expired: false, size_in_bytes: 1000 })) }])}' ;;
*"per_page=1") printf '%s' '${JSON.stringify({ workflow_runs: [publish()] })}' ;;
*"git/commits/${executorSha}") printf '%s' '{"sha":"${executorSha}","tree":{"sha":"${executorTree}"},"verification":{"verified":false}}' ;;
*"git/commits/${sourceSha}") printf '%s' '{"sha":"${sourceSha}","tree":{"sha":"${sourceSha}"},"verification":{"verified":false}}' ;;
${
	baselineFixture
		? Object.values(rollbackHistory ?? {})
				.map(({ values }) => values.deploymentRelease.source.sha)
				.filter((source, index, all) => all.indexOf(source) === index)
				.map(
					(source) =>
						`*"git/commits/${source}") printf '%s' '{"sha":"${source}","tree":{"sha":"${source}"},"verification":{"verified":false}}' ;;`,
				)
				.join("\n")
		: ""
}
*"git/ref/tags/"*) printf '%s' '{"object":{"type":"commit","sha":"${sourceSha}"}}' ;;
*"compare/${executorSha}...main") printf '%s' '{"status":"ahead"}' ;;
*"compare/${sourceSha}...main") printf '%s' '{"status":"${sourceAncestry}"}' ;;
*"compare/"*) printf '%s' '{"status":"ahead"}' ;;
*"workflows/publish-images.yml/runs"*) printf '%s' '${JSON.stringify([{ workflow_runs: publication ? [publish()] : [] }])}' ;;
*) exit 1 ;;
esac`,
	);
	stub(
		"git",
		`current_main() {
  if [[ -f ${JSON.stringify(join(root, "main-moved"))} ]]; then echo "${otherSha}"
  else echo "\${LATEST_ENV_SHA:-${remoteMain}}"; fi
}
case "$1" in
  fetch) printf '%s\\n' "\${@: -1}" > ${JSON.stringify(join(root, "checked-out-source"))} ;;
  rev-parse) if [[ -n "\${TEST_SOURCE_HEAD:-}" ]]; then echo "$TEST_SOURCE_HEAD"; else cat ${JSON.stringify(join(root, "checked-out-source"))}; fi ;;
  checkout) case "$DEPLOY_COMMAND" in deploy|diff|verify|accept) cp -R ${JSON.stringify(appFixture)}/. "$PWD"/ ;; esac
    if [[ "${ordinaryReadback}" == true ]]; then mkdir -p "$PWD/deploy/ack"; touch "$PWD/deploy/ack/ordinary-production-readback.ts"; fi ;;
  ls-remote) printf '%s\\trefs/heads/main\\n' "$(current_main)" ;;
  clone) if [[ "\${MAIN_MOVES_ON_CLONE:-}" == 1 ]]; then touch ${JSON.stringify(join(root, "main-moved"))}; fi
    rm -f ${JSON.stringify(join(root, "helm-head"))}; mkdir -p "\${@: -1}" && cp -R ${JSON.stringify(fixture)}/. "\${@: -1}/" || exit 1
    ${
			taskFixture
				? `if [[ "$DEPLOY_COMMAND" == accept ]]; then
      cp ${JSON.stringify(taskFixture.taskLane)} "\${@: -1}/agent-infra/environments/prod/lane.json" &&
      cp ${JSON.stringify(taskFixture.installation)} "\${@: -1}/agent-infra/.secrets/prod/material/installation.json" || exit 1
    fi`
				: ""
		}
    if [[ "$DEPLOY_COMMAND" == rollback ]]; then
      if [[ -d ${JSON.stringify(join(root, "rollback-scripts"))} ]]; then
        cp ${JSON.stringify(join(root, "rollback-scripts"))}/*.mjs "\${@: -1}/agent-infra/scripts/" || exit 1
      fi
      file="\${@: -1}/agent-infra/.secrets/prod/material/installation.json"
      if [[ "$ROLLBACK_CASE" == protected-host ]]; then
        node -e 'const fs=require("node:fs"),p=process.argv[1],lane=JSON.parse(fs.readFileSync(p)); lane.productionHosts=["protected.example.invalid"]; fs.writeFileSync(p,JSON.stringify(lane));' "\${@: -1}/agent-infra/environments/prod/lane.json" || exit 1
      fi
      if [[ "$ROLLBACK_CASE" == invalid-installation ]]; then echo invalid > "$file";
      elif [[ ! -e "$file" ]]; then printf '%s' '{"namespaceUid":"11111111-1111-4111-8111-111111111111","installationId":"fixture"}' > "$file"; fi
    fi
    if [[ "\${MAIN_MOVES_AFTER_CLONE:-}" == 1 ]]; then
      current_main > ${JSON.stringify(join(root, "helm-head"))}; touch ${JSON.stringify(join(root, "main-moved"))}; fi ;;
  --no-replace-objects) if [[ "$2" == --no-optional-locks ]]; then
        case "\${9} \${10}" in
          'rev-parse --show-toplevel') printf '%s\\n' "$4" ;;
          'rev-parse --verify')
            if [[ "$4" == ${JSON.stringify(workspace)} ]]; then
              if [[ "\${11}" == 'HEAD^{tree}' ]]; then echo '${executorTree}';
              elif [[ -f ${JSON.stringify(join(root, "registry-head"))} ]]; then cat ${JSON.stringify(join(root, "registry-head"))}; else exit 1; fi
            else echo '${sourceSha}'; fi ;;
          'symbolic-ref --quiet') printf '%s\\n' refs/heads/main ;;
          'for-each-ref '|"diff-index --cached"|"diff-files --name-only"|"ls-files --others") ;;
          'ls-files -v')
            if [[ "$4" == ${JSON.stringify(workspace)} ]]; then
              printf 'H ${registryEntry}\\0H ${registryValidator}\\0';
            else printf 'H package.json\\0'; fi ;;
          *) exit 5 ;;
        esac
        exit $?
      fi
      case "$4" in
        rev-parse) if [[ "$5" == HEAD ]]; then
          if [[ "$3" == *source ]]; then echo ${sourceSha}; else current_main; fi
        else echo ${executorTree}; fi ;;
        cat-file) [[ "\${LEGACY_PREFLIGHT_APP:-}" != 1 ]] ;;
        status) if [[ "\${TEST_RENDER_CHART_DRIFT:-}" == 1 ]]; then printf '%s' ' M deploy/ack/chart/Chart.yaml'; fi ;;
        ls-tree) if [[ "\${TEST_APP_COMPANION_MISSING:-}" != 1 ]]; then echo tracked; fi ;;
        diff-files) [[ "$3" == "$GITHUB_WORKSPACE" ]] || exit 5 ;;
        ls-files)
          [[ "$3" == "$GITHUB_WORKSPACE" && "$5 $6" == "-v -z" ]] || exit 5
          printf 'H deploy/ack/template-preflight-verify.ts\\0H ${registryEntry}\\0' ;;
        write-tree)
          [[ "$3" == "$GITHUB_WORKSPACE" ]] || exit 5
          if [[ -f ${JSON.stringify(join(temp, "executor-index-changed"))} ]]; then echo ${"a".repeat(40)}; else echo ${executorTree}; fi ;;
        show)
              if [[ "$3" == "$GITHUB_WORKSPACE" ]]; then
                case "$5" in
                  "${executorTree}:${cacheStatusEntry}"|"${executorTree}:${measureEntry}")
                    cat ${JSON.stringify(root)}/"\${5##*/}".pinned; exit $? ;;
                  "${executorTree}:deploy/ack/template-preflight-verify.ts")
                    cat ${JSON.stringify(verifier)}; exit $? ;;
                  "${executorTree}:${registryEntry}")
                    cat ${JSON.stringify(pinnedRegistry)}; exit $? ;;
                  "${executorTree}:${registryValidator}")
                    cat ${JSON.stringify(join(root, "registry-validator.ts"))}; exit $? ;;
                  "${executorTree}:deploy/ack/prewarm-rollout-caches.ts")
                    cat ${JSON.stringify(join(dirname(executable), "prewarm-rollout-caches.ts"))}; exit $? ;;
                  "${executorTree}:deploy/ack/operator/single-agent-release-compat.sql"|"${"a".repeat(40)}:deploy/ack/operator/single-agent-release-compat.sql")
                    cat ${JSON.stringify(join(dirname(executable), "operator/single-agent-release-compat.sql"))}; exit $? ;;
                  ${rollbackAgentSources
										.filter((file) => file.endsWith(".ts"))
										.map(
											(file) =>
												`"${executorTree}:deploy/ack/${file}") cat ${JSON.stringify(join(dirname(deployScript), file))}; exit $? ;;`,
										)
										.join("\n                  ")}
                esac
              fi
              if [[ "$3" == */helm && ( "$5" == *:agent-infra/values-prod.yaml || "$5" == *:agent-infra/values-generic-chart-prod.yaml ||
                    "$5" == *:agent-infra/scripts/standard-template-registry-gate.mjs || "$5" == *:agent-infra/scripts/deployment-release.mjs ||
                    "$5" == *:agent-infra/scripts/image-registry.mjs ) ]]; then
                cat ${JSON.stringify(fixture)}/"\${5#*:}"
                exit 0
              fi
              if [[ "$3" == */helm && "$5" == *:agent-infra/deploy.sh ]]; then
                if [[ "\${TEST_RENDER_CONSUMER_DRIFT:-}" == 1 ]]; then printf '%s' 'unexpected fixture consumer'; else cat ${JSON.stringify(join(fixture, "agent-infra/deploy.sh"))}; fi
                exit 0
              fi
              if [[ "$5" == "${sourceSha}:deploy/ack/prewarm-rollout-caches.ts" ]]; then
                cat ${JSON.stringify(join(appAck, "prewarm-rollout-caches.ts"))}
                exit $?
              fi
              [[ "$5" == "${sourceSha}:deploy/ack/chart/files/template-publication.mjs" ]] || exit 5
              if [[ "\${TEST_APP_COMPANION_EMPTY:-}" == 1 ]]; then exit 0; fi
              printf '${templatePublication === true ? "export const appPublication = true;\\nexport const deploymentDerivedBindings = true;\\n" : "export const appPublication = true;\\n"}' ;;
        *) exit 5 ;;
      esac ;;
  -C) if [[ "$2" == *"/helm-history-"* ]]; then
        case "$3" in
          rev-parse) if [[ "$4" == --is-shallow-repository ]]; then echo false; else current_main; fi ;;
          rev-list) if [[ "$4" == --objects ]]; then echo "?${"0".repeat(40)}"; else current_main
              if [[ "\${HELM_OUTSIDE_MAIN:-}" != 1 ]]; then printf '%s\\n' "${helmSha}" "${remoteMain}"; fi; fi ;;
          diff-tree) if [[ "$8" != "$9" ]]; then
              for path in \${HELM_CHANGED_PATHS-agent-infra/values-prod.yaml}; do printf '%s\\0' "$path"; done; fi ;;
          *) exit 0 ;;
        esac
        exit $?
      fi
      case "$3" in
        remote) [[ "$4 $5" == "get-url origin" ]] || exit 1; echo "ssh://git@deploy.invalid/ai/helm.git" ;;
        ls-remote) printf '%s\\trefs/heads/main\\n' "$(current_main)" ;;
        rev-parse) case "$2" in *source) echo ${sourceSha} ;;
            *) if [[ -f ${JSON.stringify(join(root, "helm-head"))} ]]; then cat ${JSON.stringify(join(root, "helm-head"))}; else current_main; fi ;; esac ;;
        checkout) printf '%s\\n' "\${@: -1}" > ${JSON.stringify(join(root, "helm-head"))} ;;
        write-tree) echo ${sourceSha} ;;
        restore) test "$6" = "${remoteMain}" || exit 1; cp ${JSON.stringify(join(root, "deployed-lane"))} "$2/agent-infra/environments/prod/lane.json" && cp ${JSON.stringify(join(root, "deployed-settings"))} "$2/agent-infra/environments/prod/template-preflight.json" ;;
        *) exit 0 ;;
      esac ;;
esac`,
	);
	writeFileSync(join(root, "ca.crt"), "CA");
	const env = (extra) => ({
		PATH: `${bin}:${process.env.PATH}`,
		RUNNER_TEMP: temp,
		GITHUB_SHA: executorSha,
		GITHUB_REF: "refs/heads/main",
		GITHUB_WORKSPACE: workspace,
		...((appSource.productionRenderer || formalHelm) && {
			GITHUB_REPOSITORY: "AgoraIO-Extensions/agent-infra",
			GITHUB_REF_PROTECTED: "true",
			GITHUB_EVENT_NAME: "workflow_dispatch",
			GITHUB_WORKFLOW_REF:
				"AgoraIO-Extensions/agent-infra/.github/workflows/deploy-production.yml@refs/heads/main",
			GITHUB_WORKFLOW_SHA: extra?.GITHUB_SHA ?? executorSha,
		}),
		GITHUB_RUN_ID: "42",
		GITHUB_RUN_ATTEMPT: "1",
		GITHUB_OUTPUT: join(root, "output"),
		GITHUB_STEP_SUMMARY: join(root, "summary"),
		KUBERNETES_OIDC_AUDIENCE: "audience-1",
		PLANNED_DEPLOY_IDENTITY: "direct-oidc",
		PLANNED_EXECUTOR_SHA: executorSha,
		KUBERNETES_CA_FILE: join(root, "ca.crt"),
		PLANNED_RELEASE: createHash("sha256")
			.update(JSON.stringify({ revision: 112, release: current }))
			.digest("hex"),
		...(taskFixture && { NODE_OPTIONS: `--import=${taskFixture.preload}` }),
		...recovery?.env,
		...extra,
	});
	let stdout;
	let stderr;
	function uploadPlanArtifact(
		runId = 42,
		planPath = join(temp, "deploy-receipt.json"),
	) {
		const id = runId === 42 ? 84 : 100 + runId;
		const archive = join(root, id + ".zip");
		rmSync(archive, { force: true });
		execFileSync("zip", ["-q", "-j", archive, planPath]);
		const bytes = readFileSync(archive);
		const digest = createHash("sha256").update(bytes).digest("hex");
		writeFileSync(
			join(root, "plan-artifact-" + runId + ".json"),
			JSON.stringify({
				id,
				name: "deploy-plan-receipt-1",
				expired: false,
				size_in_bytes: bytes.length,
				digest: `sha256:${digest}`,
				workflow_run: {
					id: runId,
					repository_id: 1000,
					head_repository_id: 1000,
					head_sha: executorSha,
					head_branch: "main",
				},
			}),
		);
		return {
			PLANNED_ARTIFACT_ID: String(id),
			PLANNED_ARTIFACT_DIGEST: digest,
			GITHUB_REPOSITORY_ID: "1000",
		};
	}
	function preflightPlan(extra) {
		const directory = join(root, "ordinary-plan");
		mkdirSync(directory, { recursive: true });
		const path = join(directory, "deploy-receipt.json");
		const reasons = (extra.PLANNED_REASONS ?? "").split(",").filter(Boolean);
		writeFileSync(
			path,
			JSON.stringify({
				schemaVersion: 1,
				kind: "agent-infra-production-deploy",
				phase: "plan",
				command: "deploy",
				passed: true,
				run: { id: extra.GITHUB_RUN_ID ?? "42", attempt: "1" },
				helmCommit: extra.PLANNED_HELM_COMMIT ?? helmSha,
				sourceSha,
				preflight: "required",
				preflightTool: {
					sourceSha: executorSha,
					treeSha: executorTree,
					protocolVersion: 1,
				},
				preflightMeasurementKeys: [
					measurementTupleKey(fixtureMeasurementTuple),
				],
				approval: { required: reasons.length > 0, reasons },
			}),
		);
		return uploadPlanArtifact(Number(extra.GITHUB_RUN_ID ?? "42"), path);
	}
	return {
		env,
		root,
		recovery,
		baseline,
		currentRelease: current,
		taskCalls: () =>
			taskFixture
				? readFileSync(taskFixture.trace, "utf8")
						.split("\n")
						.filter(Boolean)
						.map(JSON.parse)
				: [],
		setCacheInventory: (value) =>
			writeFileSync(cacheInventory, JSON.stringify(value)),
		clusterBaseline,
		evaluationInputFile,
		historyConfigMap,
		historyMaterial,
		replaceSettings: () => writeFileSync(settings, "future settings"),
		deployedRelease: () =>
			readFileSync(join(root, "applied-release.json"), "utf8"),
		selectDeployedRelease: (bytes) =>
			writeFileSync(join(root, "applied-release.json"), bytes),
		// The deployed revision adopted these cluster baseline files.
		adoptBaseline: (files) =>
			writeFileSync(
				join(root, "applied-release.json"),
				JSON.stringify(adopting(current, files)),
			),
		approvalFile: () =>
			JSON.parse(readFileSync(join(root, "private-approval.json"), "utf8")),
		clearActiveExecution: () =>
			rmSync(join(root, "new-execution"), { force: true }),
		run: (phase, extra) => {
			rmSync(join(temp, "deploy-executor", "source"), {
				force: true,
				recursive: true,
			});
			const nativePlan =
				phase === "apply" &&
				extra?.DEPLOY_COMMAND === "deploy" &&
				!extra.DEPLOY_RESUME &&
				!extra.PLANNED_ARTIFACT_ID
					? preflightPlan(extra)
					: {};
			const entry =
				extra?.VERIFY_CHECK_ARTIFACT === "1" ||
				extra?.ROLLBACK_CASE === "artifact"
					? join(dirname(deployScript), "production-action/run.mjs")
					: executable;
			const result = spawnSync(process.execPath, [entry, phase], {
				env: env({ ...nativePlan, ...extra, INPUT_PHASE: phase }),
				encoding: "utf8",
			});
			stdout = result.stdout;
			stderr = result.stderr;
			return result.status;
		},
		stdout: () => stdout,
		stderr: () => stderr,
		removeRevisionArchive: () => rmSync(join(root, "current-archive")),
		reorderStoreAfterFailedUpgrade: (keepActive = true) => {
			const file = join(root, "cache.json");
			const cache = JSON.parse(readFileSync(file, "utf8"));
			const [active] = JSON.parse(
				gunzipSync(Buffer.from(cache.data["results.gz"], "base64")),
			);
			const failed = structuredClone(active);
			failed.files["api/template-validation-codex.json"] =
				Buffer.from("new measured bytes").toString("base64");
			cache.data["results.gz"] = gzipSync(
				JSON.stringify(keepActive ? [failed, active] : [failed]),
			).toString("base64");
			writeFileSync(file, JSON.stringify(cache));
		},
		removeGitResults: () =>
			rmSync(join(lane, ".secrets", "prod", "config", "api"), {
				recursive: true,
			}),
		calls: () => readFileSync(calls, "utf8").trim().split("\n").filter(Boolean),
		executorCalls: () =>
			readFileSync(executorCalls, "utf8")
				.trim()
				.split("\n")
				.filter(Boolean)
				.map((line) => {
					const [command, sha, workspace, chart] = line.split(" ");
					return { command, sha, workspace, chart };
				}),
		kubeCalls: () => readFileSync(kubeCalls, "utf8"),
		rollbackEvents: () =>
			readFileSync(rollbackEvents, "utf8").trim().split("\n").filter(Boolean),
		rollbackAgentTransport: () =>
			readFileSync(rollbackAgentTransport, "utf8")
				.trim()
				.split("\n")
				.filter(Boolean),
		verifyReads: () =>
			readFileSync(verifyReads, "utf8").trim().split("\n").filter(Boolean),
		statusReads: () =>
			readFileSync(statusReads, "utf8").trim().split("\n").filter(Boolean),
		resultSecret: () =>
			JSON.parse(readFileSync(join(root, "cache.json"), "utf8")),
		toolCalls: () => readFileSync(toolCalls, "utf8"),
		networkInputs: () =>
			readFileSync(join(root, "network-inputs"), "utf8")
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line)),
		receipt: () =>
			JSON.parse(readFileSync(join(temp, "deploy-receipt.json"), "utf8")),
		uploadAdministratorPlan: uploadPlanArtifact,
		output: () =>
			existsSync(join(root, "output"))
				? readFileSync(join(root, "output"), "utf8")
				: "",
		summary: () => readFileSync(join(root, "summary"), "utf8"),
		logCalls: () => readFileSync(logCalls, "utf8"),
		setLogState: (state) => writeFileSync(logState, state),
		logSecret: () =>
			JSON.parse(readFileSync(join(root, "log-secret.json"), "utf8")),
		cleanup: () => rmSync(root, { recursive: true, force: true }),
	};
}

const deployApply = {
	DEPLOY_COMMAND: "deploy",
	PLANNED_HELM_COMMIT: helmSha,
	APPROVAL_RESULT: "skipped",
};

test("the real deploy CLI refuses recovery with missing original evidence before any deployment steps", (t) => {
	const h = harness({ acceptance: true, liveVersion: "v1.2.3" });
	t.after(h.cleanup);
	for (const phase of ["plan", "apply"]) {
		assert.equal(h.run(phase, { ...deployApply, DEPLOY_RESUME: "7001/2" }), 1);
		assert.deepEqual(h.calls(), []);
		assert.equal(h.receipt().command, "deploy");
		assertFailureStage(h, "DEPLOY_STAGE_PUBLICATION_RESUME");
		assert.doesNotMatch(
			h.kubeCalls(),
			/patch secret production-(?:preflight-results|secret-baseline)|pods\/exec/u,
		);
		assert.doesNotMatch(h.output(), /^apply=true$/mu);
	}
});

test("the protected #5758 Plan does not reclaim Pods or change any baseline without the designated history", (t) => {
	const adopted = sessionHistorySnapshot("eci", {
		appSource: "9bd93116ca254e8368b7b343166cfc07552f4eb5",
		version: "v0.1.27",
		releaseRun: 49096863855,
		retainBoth: false,
	});
	const selectedRelease = sessionHistorySnapshot("eci", {
		version: "v1.2.3",
		retainBoth: false,
	});
	const h = harness({
		baselineFixture: true,
		bridgeMeasurement: adopted,
		recoveryMeasurement: selectedRelease,
		selectedRelease: selectedRelease.values.deploymentRelease,
		liveVersion: "v0.1.27",
		rollbackHistory: { 176: { ...adopted, status: "deployed" } },
	});
	t.after(h.cleanup);
	assert.equal(
		h.run("plan", {
			...deployApply,
			DEPLOY_COMMAND: "deploy",
			DEPLOY_VERSION: "v1.2.3",
			DEPLOY_BASELINE_CONFIRMATION: `501:c${"a".repeat(32)}:cn-hangzhou:${defaultSourceSha}`,
			PLANNED_REASONS: "production-baseline-confirmation",
			APPROVAL_RESULT: "success",
		}),
		1,
		h.receipt().error,
	);
	assert.match(h.receipt().error, /DEPLOY_BASELINE_CONFIRMATION_UNAVAILABLE/u);
	assertFailureStage(h, "DEPLOY_STAGE_RECOVERY_EVIDENCE");
	assert.equal(h.receipt().baselineConsumption, undefined);
	assert.equal(h.receipt().preflightPodReclaim, undefined);
	assert.ok(!h.calls().includes("deploy.sh prod deploy"));
	assert.doesNotMatch(
		h.kubeCalls(),
		/delete .*pod|patch secret production-preflight-results|patch secret production-secret-baseline/u,
	);
});

async function protectHistoricalBaselineThroughCli(t, options = {}) {
	const originalSource = "9bd93116ca254e8368b7b343166cfc07552f4eb5";
	const source = options.sameSource
		? originalSource
		: execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
	const candidateVersion = "v0.9.58";
	const candidateRun = 49729900001;
	const adopted = sessionHistorySnapshot("eci", {
		appSource: originalSource,
		version: "v0.1.27",
		releaseRun: 49096863855,
		retainBoth: false,
	});
	const [originalResults] = unpack(adopted.values.deploymentPreflightResults);
	adopted.values.deploymentPreflightResults =
		restoredPublication(originalResults);
	const candidate = sessionHistorySnapshot("eci", {
		appSource: source,
		version: candidateVersion,
		releaseRun: candidateRun,
		retainBoth: false,
	});
	const h = harness({
		verifyInstallation: true,
		baselineFixture: true,
		acceptance: !options.sameSource,
		logStorage: true,
		adoptionReadback: true,
		sdkRolloutReadback: true,
		selectedRelease: candidate.values.deploymentRelease,
		liveVersion: "v0.1.27",
		bridgeMeasurement: adopted,
		recoveryMeasurement: options.sameSource ? undefined : candidate,
		historyManifest: adopted.manifest,
		rollbackHistory: {
			175: { ...adopted, status: "superseded" },
			176: { ...adopted, status: "deployed" },
		},
	});
	t.after(h.cleanup);
	// The previous release published this archive before original Helm Apply.
	const [cached] = unpack(adopted.values.deploymentPreflightResults);
	const cachedArchive =
		options.resultArchiveDrift === "capacity"
			? restoredPublication({ ...cached, capacity: "f".repeat(64) })
			: options.resultArchiveDrift === "file-order"
				? gzipSync(
						JSON.stringify([
							{
								...cached,
								files: Object.fromEntries(
									Object.entries(cached.files).reverse(),
								),
							},
						]),
					).toString("base64")
				: adopted.values.deploymentPreflightResults;
	writeFileSync(
		join(h.root, "cache.json"),
		JSON.stringify({
			metadata: {
				uid: "44444444-4444-4444-8444-444444444444",
				resourceVersion: "400",
			},
			data: {
				"results.gz": cachedArchive,
				...(!options.sameSource && {
					"measurement-attempts.v1.gz": fixtureLegacyEligibility({
						...fixtureMeasurementTuple,
						appSource: source,
					}),
				}),
			},
		}),
	);
	const fixture = join(h.root, "baseline-cli");
	mkdirSync(fixture);
	const lanePath = join(h.baseline, "../../environments/prod/lane.json");
	const lane = JSON.parse(readFileSync(lanePath, "utf8"));
	lane.images = {
		...lane.images,
		retainedTemplateReleases: [`releases/templates/${originalSource}.json`],
	};
	writeFileSync(lanePath, JSON.stringify(lane));
	const candidateRepo = join(fixture, "candidate-git");
	execFileSync("git", [
		"clone",
		"--shared",
		"--no-checkout",
		"--quiet",
		process.cwd(),
		candidateRepo,
	]);
	execFileSync("git", ["-C", candidateRepo, "tag", candidateVersion, source]);
	const bin = join(h.root, "bin");
	if (options.writeBoundaryDrift) {
		renameSync(join(bin, "git"), join(bin, "git-normal"));
		writeFileSync(
			join(bin, "git"),
			`#!/bin/bash
if [[ "$1" == ls-remote && -f ${JSON.stringify(join(fixture, "winner"))} && -n "$BASELINE_TEST_DRIFT_BEFORE_DEPLOY" ]]; then
  marker=${JSON.stringify(join(fixture, "confirmed-after-claim"))}
  if [[ -f "$marker" ]]; then
    if [[ "$BASELINE_TEST_DRIFT_BEFORE_DEPLOY" == replicas ]]; then
      touch ${JSON.stringify(join(fixture, "replicas-drifted"))}
    else
      node -e 'const f=require("node:fs"),p=process.argv[1],o=JSON.parse(f.readFileSync(p));o.metadata.resourceVersion="502";f.writeFileSync(p,JSON.stringify(o));' ${JSON.stringify(join(fixture, "object.json"))}
    fi
  else touch "$marker"; fi
fi
exec ${JSON.stringify(join(bin, "git-normal"))} "$@"
`,
			{ mode: 0o755 },
		);
	}
	renameSync(join(bin, "kubectl"), join(bin, "kubectl-normal"));
	writeFileSync(
		join(bin, "kubectl"),
		`#!/bin/bash
case "$*" in
*"get namespace agent-infra -o json") echo '{"metadata":{"name":"agent-infra","uid":"11111111-1111-4111-8111-111111111111","labels":{"agent-infra.agora.io/environment":"prod","agent-infra.agora.io/bootstrap-id":"fixture"}}}' ;;
*"get secret sh.helm.release.v1.agent-infra.v176"*)
  if [[ "$*" == *jsonpath* ]]; then
    printf '%s\\t%s\\t%s\\t%s\\t%s' helm.sh/release.v1 33333333-3333-4333-8333-333333333333 12345 2026-12-14T17:20:01Z deployed
  else
    echo '{"type":"helm.sh/release.v1","metadata":{"uid":"33333333-3333-4333-8333-333333333333","resourceVersion":"12345","creationTimestamp":"2026-12-14T17:20:01Z","labels":{"status":"deployed"}},"data":{"release":"offline"}}'
  fi ;;
*"get secret production-secret-baseline"*) cat ${JSON.stringify(join(fixture, "object.json"))} ;;
*"auth whoami"*)
  if [[ "$BASELINE_TEST_DRIFT_DURING_LEDGER" == 1 ]]; then touch ${JSON.stringify(join(fixture, "ledger-check-started"))}; fi
  exec "${bin}/kubectl-normal" "$@" ;;
*"get secret production-preflight-results"*)
  "${bin}/kubectl-normal" "$@" | node -e 'const fs=require("node:fs"),o=JSON.parse(fs.readFileSync(0));o.metadata.uid="44444444-4444-4444-8444-444444444444";if(fs.existsSync(process.argv[1]))o.metadata.resourceVersion="999";process.stdout.write(JSON.stringify(o));' ${JSON.stringify(join(fixture, "ledger-check-started"))} ;;
*" get Deployment agent-infra-"*) component="${"$"}{*: -3:1}"
  file=${JSON.stringify(h.root)}/active-deployment-"$component".json
  if [[ -f ${JSON.stringify(join(fixture, "replicas-drifted"))} ]]; then
    node -e 'const o=require(process.argv[1]); o.status.readyReplicas=0; console.log(JSON.stringify(o));' "$file"
  else cat "$file"; fi ;;
*" get pods -l "*"platform-"*) selector="${"$"}{*: -3:1}"; cat ${JSON.stringify(h.root)}/active-pods-"${"$"}{selector##*=}".json ;;
*" get replicasets -l "*"platform-"*) selector="${"$"}{*: -3:1}"; node -e 'const phase=process.argv[2].replace("platform-","agent-infra-");console.log(JSON.stringify({items:[require(process.argv[1]+"/active-replicaset-"+phase+"-replicaset.json")]}))' ${JSON.stringify(h.root)} "${"$"}{selector##*=}" ;;
*) exec "${bin}/kubectl-normal" "$@" ;;
esac
`,
		{ mode: 0o755 },
	);
	const original = JSON.parse(
		readFileSync(join(h.root, "adopted-cluster-baseline.json"), "utf8"),
	);
	const archive = JSON.parse(
		gunzipSync(Buffer.from(original.data["history.gz"], "base64")).toString(),
	);
	const [bytes] = Object.values(archive);
	original.metadata = {
		uid: "83ea6d01-a9b0-4b16-bbbb-ac33927f5cb1",
		resourceVersion: "500",
		annotations: {},
	};
	original.data = {
		"files.gz": gzipSync(JSON.stringify(bytes)).toString("base64"),
	};
	const inputs = {
		DEPLOY_COMMAND: "verify",
		DEPLOY_BASELINE_CONFIRMATION: "observe",
	};
	const newer = {
		...original,
		data: {
			"files.gz": gzipSync(JSON.stringify({})).toString("base64"),
			"history.gz": gzipSync(JSON.stringify(archive)).toString("base64"),
		},
	};
	const liveBaseline = join(fixture, "object.json");
	writeFileSync(liveBaseline, JSON.stringify(newer));
	assert.equal(h.run("plan", inputs), 1);
	assert.equal(h.receipt().baselineSnapshot, undefined);
	writeFileSync(liveBaseline, JSON.stringify(original));
	assert.equal(
		h.run("plan", inputs),
		0,
		`${h.receipt().error}\n${archivedLog(h).slice(-2200)}`,
	);
	assert.equal(h.receipt().baselineSnapshot.adoption.revision, 176);
	assert.equal(
		h.receipt().baselineSnapshot.baseline.uid,
		original.metadata.uid,
	);
	const oldSnapshot = h.receipt().baselineSnapshot;
	const archives = join(fixture, "archives");
	mkdirSync(archives);
	const github = actionsFixture();
	const releaseHistory = actionsFixture();
	const pins = await syntheticHistoricalScopes(
		github.archives.values(),
		oldSnapshot,
	);
	for (const archive of github.archives.values()) {
		const scope = archive.name.startsWith("ordinary-readback-scope-");
		const member = join(fixture, scope ? "scope.txt" : "deploy-receipt.json");
		const path = join(archives, `${archive.id}.zip`);
		writeFileSync(member, archive.text);
		execFileSync("zip", ["-q", "-j", path, member]);
		const digest = `sha256:${createHash("sha256").update(readFileSync(path)).digest("hex")}`;
		pins[archive.digest] = digest;
		archive.digest = digest;
	}
	const pinPath = join(fixture, "pins.json");
	writeFileSync(pinPath, JSON.stringify(pins));
	const redemptionPath = join(fixture, "redemptions.json");
	writeFileSync(
		redemptionPath,
		JSON.stringify(
			historicalRedemptionFixture(
				github.archives.values(),
				oldSnapshot.installationId,
			),
		),
	);
	const external = join(
		process.cwd(),
		"tests/support/production-baseline-cli-external.mjs",
	);
	renameSync(join(bin, "gh"), join(bin, "gh-normal"));
	for (const name of ["gh", "aliyun"]) {
		writeFileSync(
			join(bin, name),
			`#!/bin/bash\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(external)} ${name} ${JSON.stringify(fixture)} "$@"\n`,
			{ mode: 0o755 },
		);
	}
	const cluster = `c${"a".repeat(32)}`;
	const region = "cn-hangzhou";
	const resultData = JSON.parse(
		execFileSync(
			join(bin, "kubectl"),
			[
				"-n",
				"agent-infra-deployer",
				"get",
				"secret",
				"production-preflight-results",
				"-o",
				"json",
			],
			{ encoding: "utf8" },
		),
	).data;
	const originalAudit = baselineEvidence().map((event) => {
		if (event.objectRef.name === oldSnapshot.helm.name) {
			event.objectRef.uid = oldSnapshot.helm.uid;
			if (event.verb === "patch")
				event.objectRef.resourceVersion = oldSnapshot.helm.version;
		}
		if (event.objectRef.resource === "namespaces") {
			event.objectRef.uid =
				event.objectRef.name === "kube-system"
					? oldSnapshot.clusterUid
					: oldSnapshot.namespaceUid;
			if (event.objectRef.name === "agent-infra")
				event.responseObject = {
					metadata: {
						labels: {
							"agent-infra.agora.io/bootstrap-id": oldSnapshot.installationId,
						},
					},
				};
		}
		if (event.objectResponse) {
			const result = event.objectRef.name === "production-preflight-results";
			event.responseObject = {
				kind: "Secret",
				metadata: result
					? {
							...event.objectResponse,
							uid: oldSnapshot.results.uid,
							resourceVersion: oldSnapshot.results.version,
						}
					: event.objectResponse,
			};
			if (event.resultPublication) {
				event.responseObject.data = resultData;
				event.requestObject = {
					metadata: { resourceVersion: "390" },
					data: { "results.gz": event.responseObject.data["results.gz"] },
				};
				delete event.resultPublication;
			}
			delete event.objectResponse;
		}
		return event;
	});
	writeFileSync(
		join(fixture, "cloud-audit.json"),
		JSON.stringify({ cluster, region, events: originalAudit }),
	);
	let kubectl = readFileSync(join(bin, "kubectl"), "utf8");
	const logCases = Object.entries(originalLogs)
		.map(([run, content]) => {
			const name = `deploy-log-${run}-1-apply`;
			const record = {
				metadata: {
					name,
					namespace: "agent-infra-deploy-logs",
					uid: original.metadata.uid,
				},
				data: { "output.log.gz": gzipSync(content).toString("base64") },
			};
			return `*"get secret ${name}"*) printf '%s' '${JSON.stringify(record)}' ;;`;
		})
		.join("\n");
	kubectl = kubectl.replace(
		'case "$*" in\n',
		'case "$*" in\n' + logCases + "\n",
	);
	writeFileSync(join(bin, "kubectl"), kubectl);
	const deploymentId = 49732000000;
	const firstVerify = 49730000001;
	const secondVerify = 49733000002;
	const workflow = github.runs.get(49325066018);
	const timestamps = {
		first: ["2026-12-17T06:00:00Z", "2026-12-17T06:04:00Z"],
		plan: ["2026-12-17T06:10:00Z", "2026-12-17T06:13:00Z"],
		second: ["2026-12-17T06:14:00Z", "2026-12-17T06:15:00Z"],
	};
	const entries = {};
	const format = (name, run, conclusion, times) => ({
		id:
			run +
			[
				"Plan",
				"candidate",
				"candidate / candidate",
				"Approve",
				"Apply",
			].indexOf(name) +
			100,
		name,
		run_id: run,
		run_attempt: 1,
		head_sha: executorSha,
		status: conclusion ? "completed" : "in_progress",
		conclusion,
		started_at: times[0],
		completed_at: times[1],
		steps:
			name === "candidate / candidate"
				? [
						"Admit release from its verified manifests",
						"Upload Release Candidate",
					]
						.map((step) => ({
							name: step,
							status: "completed",
							conclusion: "success",
							started_at: times[0],
							completed_at: times[1],
						}))
						.map((step, index) =>
							index ? { ...step, started_at: times[1] } : step,
						)
				: name === "Plan" || name === "Apply"
					? [
							{
								name,
								status: conclusion ? "completed" : "in_progress",
								conclusion,
								started_at: times[0],
								completed_at: times[1],
							},
							...(name === "Plan"
								? [
										{
											name: "Upload plan receipt",
											status: "completed",
											conclusion: "success",
											started_at: times[1],
											completed_at: times[1],
										},
									]
								: []),
						]
					: name === "Approve" && conclusion === "success"
						? [
								{
									name: "Record approval",
									status: "completed",
									conclusion,
									started_at: times[0],
									completed_at: times[1],
								},
							]
						: [],
	});
	const writeActions = () => {
		for (const [id, run] of github.runs) {
			entries[`actions/runs/${id}/attempts/1`] = run;
			entries[`actions/runs/${id}/attempts/1/jobs?per_page=100`] = github.api(
				`actions/runs/${id}/attempts/1/jobs?per_page=100`,
			);
			const scope = github.api(`actions/runs/${id}/artifacts?per_page=100`)[0]
				.artifacts;
			const available = scope
				.filter((archive) => existsSync(join(archives, `${archive.id}.zip`)))
				.map((archive) => ({
					id: archive.id,
					name: archive.name,
					digest: archive.digest,
					expired: false,
					workflow_run: archive.run,
					size_in_bytes: readFileSync(join(archives, `${archive.id}.zip`))
						.length,
				}));
			entries[`actions/runs/${id}/artifacts?per_page=100`] = [
				{ artifacts: available, total_count: available.length },
			];
			for (const item of available)
				entries[`actions/runs/${id}/artifacts?name=${item.name}&per_page=2`] = {
					artifacts: [item],
					total_count: 1,
				};
		}
		entries["actions/workflows/deploy-production.yml/runs?per_page=100"] =
			github.api("actions/workflows/deploy-production.yml/runs?per_page=100");
		entries["actions/workflows/maintain-agent-volumes.yml/runs?per_page=100"] =
			github.api(
				"actions/workflows/maintain-agent-volumes.yml/runs?per_page=100",
			);
		writeFileSync(join(fixture, "actions.json"), JSON.stringify(entries));
	};
	const publishCurrent = (id, command, dates) => {
		const artifact = h.uploadAdministratorPlan(
			id,
			join(h.env().RUNNER_TEMP, "deploy-receipt.json"),
		);
		const native = JSON.parse(
			readFileSync(join(h.root, `plan-artifact-${id}.json`), "utf8"),
		);
		copyFileSync(
			join(h.root, `${native.id}.zip`),
			join(archives, `${native.id}.zip`),
		);
		const run = {
			...workflow,
			id,
			head_sha: executorSha,
			display_title: `workflow_dispatch | deploy-production | ${command}`,
			run_started_at: dates[0],
			created_at: dates[0],
			updated_at: dates[1],
			status: command === "verify" ? "completed" : "in_progress",
			conclusion: command === "verify" ? "success" : null,
		};
		github.runs.set(id, run);
		github.archives.set(native.id, {
			id: native.id,
			name: native.name,
			digest: native.digest,
			text: JSON.stringify(h.receipt()),
			run: {
				...native.workflow_run,
				repository_id: 1316991471,
				head_repository_id: 1316991471,
			},
		});
		if (command === "verify")
			github.jobs.set(
				id,
				["Plan", "candidate", "Approve", "Apply"].map((name) =>
					format(name, id, name === "Plan" ? "success" : "skipped", dates),
				),
			);
		return { ...artifact, GITHUB_REPOSITORY_ID: "1316991471" };
	};
	writeActions();
	assert.equal(
		h.run("plan", { ...inputs, GITHUB_RUN_ID: String(firstVerify) }),
		0,
		h.receipt().error,
	);
	publishCurrent(firstVerify, "verify", timestamps.first);
	releaseHistory.runs.set(firstVerify, github.runs.get(firstVerify));
	releaseHistory.jobs.set(firstVerify, github.jobs.get(firstVerify));
	for (const [id, archive] of github.archives)
		if (archive.run.id === firstVerify)
			releaseHistory.archives.set(id, archive);
	const mirror = productionReleaseFixture({
		history: { cwd: candidateRepo, commits: [originalSource, source] },
		candidate: candidate.values.deploymentRelease,
		initial: h.receipt(),
	});
	const failure = releaseHistory.queue().failure;
	const release = await readProductionRelease(
		source,
		String(firstVerify),
		mirror.mirrorRun,
		{
			cwd: candidateRepo,
			api: (path, flags) => {
				if (
					path.includes("mirror-images") ||
					path.includes("/4001") ||
					path.includes(String(candidateRun)) ||
					path.includes("publish-images") ||
					path.startsWith("compare/") ||
					path === "git/ref/heads/main"
				)
					return mirror.options.api(path, flags);
				return releaseHistory.api(path, flags);
			},
			artifacts: {
				...releaseHistory.artifacts,
				read: (run, name, member, options) =>
					run === candidateRun || run === 4001
						? mirror.options.artifacts.read(run, name, member)
						: releaseHistory.artifacts.read(run, name, member, options),
			},
			logs: releaseHistory.logs,
			baselineAuthorizedSource: source,
			baselineAuditTarget: `${cluster}:${region}`,
			blockers: () => [
				{
					key: "deploy-production",
					status: "located",
					investigator: "releaser",
					failureAttempt: `${failure.run}/${failure.attempt}`,
					failureWindow: `${failure.startedAt}/${failure.endedAt}`,
					updatedAt: "2026-12-16T05:00:00Z",
					conclusion: `已修正生产 Plan ${failure.run}/${failure.attempt} ${source}。复查冻结输入。`,
				},
			],
		},
	);
	if (options.sameSource) {
		assert.equal(release.action, "complete");
		assert.equal(
			h.calls().filter((call) => call.includes("prod deploy")).length,
			0,
		);
		assert.doesNotMatch(
			h.kubeCalls(),
			/patch secret production-(?:preflight-results|secret-baseline)/u,
		);
		return;
	}
	assert.equal(release.action, "deploy", JSON.stringify(release));
	const inputsFromRelease = Object.fromEntries(
		release.command.flatMap((argument, index) =>
			release.command[index - 1] === "-f" ? [argument.split("=")] : [],
		),
	);
	assert.equal(release.sourceSha, source);
	github.runs.set(deploymentId, {
		...workflow,
		id: deploymentId,
		head_sha: executorSha,
		status: "in_progress",
		conclusion: null,
		run_started_at: timestamps.plan[0],
		created_at: timestamps.plan[0],
		updated_at: timestamps.plan[1],
	});
	github.jobs.set(deploymentId, [
		format("Plan", deploymentId, null, [timestamps.plan[0], null]),
	]);
	writeActions();
	const deploy = {
		DEPLOY_COMMAND: inputsFromRelease.command,
		DEPLOY_VERSION: inputsFromRelease.version,
		GITHUB_RUN_ID: String(deploymentId),
		DEPLOY_BASELINE_CONFIRMATION: inputsFromRelease.baseline_confirmation,
	};
	const providerEnv = {
		NODE_OPTIONS: `--import=${join(process.cwd(), "tests/support/production-baseline-pins.mjs")} --import=${join(process.cwd(), "tests/support/production-baseline-kubernetes.mjs")}`,
		BASELINE_TEST_HISTORICAL_PINS: pinPath,
		BASELINE_TEST_REDEMPTION_RECORDS: redemptionPath,
		BASELINE_TEST_CLAIM_TIMESTAMP: "2026-12-17T06:18:15Z",
		BASELINE_TEST_APIS: fixture,
		ACTIONS_ID_TOKEN_REQUEST_URL:
			"https://oidc.actions.githubusercontent.com/test",
		ACTIONS_ID_TOKEN_REQUEST_TOKEN: "synthetic",
		...((options.measurementDrift || options.ledgerDrift) && {
			BASELINE_TEST_MEASUREMENT_BUDGET: "a".repeat(64),
		}),
	};
	const pruneCount = () =>
		h
			.logCalls()
			.split("\n")
			.filter((line) => line.includes("delete --raw")).length;
	const beforePlan = pruneCount();
	if (options.resultArchiveDrift) {
		assert.equal(h.run("plan", { ...deploy, ...providerEnv }), 1);
		assert.match(
			h.receipt().error,
			/DEPLOY_BASELINE_CONFIRMATION_UNAVAILABLE/u,
		);
		assert.match(archivedLog(h), /\$ aliyun sls/u);
		assert.equal(h.receipt().baselinePlan, undefined);
		assert.equal(pruneCount(), beforePlan);
		assert.equal(existsSync(join(fixture, "patch-submissions")), false);
		assert.equal(
			h.calls().filter((call) => call === "deploy.sh prod deploy").length,
			0,
		);
		return;
	}

	assert.equal(
		h.run("plan", {
			...deploy,
			...providerEnv,
			DEPLOY_BASELINE_CONFIRMATION: "",
		}),
		1,
	);
	assert.match(h.receipt().error, /DEPLOY_BASELINE_CONFIRMATION_UNAVAILABLE/u);
	assert.ok(h.receipt().log);
	assert.equal(pruneCount(), beforePlan);
	assert.equal(
		h.run("plan", {
			...deploy,
			...providerEnv,
			BASELINE_TEST_REDEMPTION_RECORDS: "",
		}),
		1,
	);
	assert.match(h.receipt().error, /DEPLOY_BASELINE_CONFIRMATION_UNAVAILABLE/u);
	assert.match(
		archivedLog(h),
		/original receiver and downstream records unavailable/u,
	);
	assert.equal(pruneCount(), beforePlan);
	assert.equal(existsSync(join(fixture, "patch-submissions")), false);
	assert.equal(
		h.calls().filter((call) => call === "deploy.sh prod deploy").length,
		0,
	);
	const rejectedScopesPath = join(fixture, "all-rejected-redemptions.json");
	const mixedUsePath = join(fixture, "mixed-scope-redemptions.json");
	if (!Object.keys(options).length) {
		const mixed = JSON.parse(readFileSync(redemptionPath, "utf8"));
		addVerifyToExistingGate(mixed);
		writeFileSync(mixedUsePath, JSON.stringify(mixed));
		assert.equal(
			h.run("plan", {
				...deploy,
				...providerEnv,
				BASELINE_TEST_REDEMPTION_RECORDS: mixedUsePath,
			}),
			1,
		);
		assert.match(
			h.receipt().error,
			/DEPLOY_BASELINE_CONFIRMATION_UNAVAILABLE/u,
		);
		assert.equal(existsSync(join(fixture, "patch-submissions")), false);
		const records = JSON.parse(readFileSync(redemptionPath, "utf8"));
		records.operations = [];
		for (const decision of records.decisions.filter((record) =>
			record.request.startsWith("redeem-"),
		)) {
			decision.status = 403;
			decision.stage = "before-binding";
			delete decision.gate;
		}
		writeFileSync(rejectedScopesPath, JSON.stringify(records));
		assert.equal(
			h.run("plan", {
				...deploy,
				...providerEnv,
				BASELINE_TEST_REDEMPTION_RECORDS: rejectedScopesPath,
			}),
			1,
		);
		assert.match(
			h.receipt().error,
			/DEPLOY_BASELINE_CONFIRMATION_UNAVAILABLE/u,
		);
		assert.equal(existsSync(join(fixture, "patch-submissions")), false);
	}
	assert.equal(
		h.run("plan", { ...deploy, ...providerEnv }),
		0,
		`${h.receipt().error}\n${h.stderr()}\n${archivedLog(h).slice(-2400)}`,
	);
	const planOutput = h.output();
	const artifact = publishCurrent(deploymentId, "deploy", timestamps.plan);
	assert.equal(
		h.run("plan", { ...inputs, GITHUB_RUN_ID: String(secondVerify) }),
		0,
		h.receipt().error,
	);
	if (options.mismatch === "verify-revisions") {
		writeFileSync(
			join(h.env().RUNNER_TEMP, "deploy-receipt.json"),
			JSON.stringify({
				...h.receipt(),
				revisionBefore: 999,
				revisionAfter: 1001,
			}),
		);
	}
	publishCurrent(secondVerify, "verify", timestamps.second);
	github.jobs.set(deploymentId, [
		format("Plan", deploymentId, "success", timestamps.plan),
		format("candidate / candidate", deploymentId, "success", [
			"2026-12-17T06:13:01Z",
			"2026-12-17T06:16:00Z",
		]),
		format("Approve", deploymentId, "success", [
			"2026-12-17T06:16:01Z",
			"2026-12-17T06:17:00Z",
		]),
		format("Apply", deploymentId, null, ["2026-12-17T06:18:00Z", null]),
	]);
	const admissionArtifactId = deploymentId + 420;
	const admissionMember = join(fixture, "release-candidate.json");
	const admissionZip = join(archives, `${admissionArtifactId}.zip`);
	const admission = {
		target: "production",
		sourceSha: source,
		images: releaseInputs(
			candidate.values.deploymentRelease,
			"production",
			"AgoraIO-Extensions/agent-infra",
		).images,
		writerRun: deploymentId,
		writerAttempt: 1,
		status: "queued",
		prGate: { state: "success" },
		dailyGate: {
			run: 49722000001,
			attempt: 1,
			artifact: 41800001,
			validatorSha: executorSha,
		},
	};
	if (options.mismatch === "candidate-image") {
		admission.images["ghcr.io/agoraio-extensions/agent-infra/platform-worker"] =
			`sha256:${"f".repeat(64)}`;
	}
	writeFileSync(admissionMember, JSON.stringify(admission));
	execFileSync("zip", ["-q", "-j", admissionZip, admissionMember]);
	github.archives.set(admissionArtifactId, {
		id: admissionArtifactId,
		name: "release-candidate-production-1",
		digest: `sha256:${createHash("sha256").update(readFileSync(admissionZip)).digest("hex")}`,
		run: {
			id: deploymentId,
			repository_id: 1316991471,
			head_repository_id: 1316991471,
			head_branch: "main",
			head_sha: executorSha,
		},
	});
	github.runs.get(deploymentId).updated_at = "2026-12-17T06:18:01Z";
	entries[`actions/runs/${deploymentId}/approvals`] = [
		{
			state: "approved",
			user: { id: 1 },
			environments: [{ id: 19, name: "production-approval" }],
			comment: "",
		},
	];
	writeActions();
	const args = {
		...deployApply,
		...artifact,
		...deploy,
		APPROVAL_RESULT: "success",
		PLANNED_RELEASE: Array.from(
			planOutput.matchAll(/^release_identity=(.*)$/gmu),
		).at(-1)?.[1],
		PLANNED_REASONS: Array.from(
			planOutput.matchAll(/^approval_reasons=(.*)$/gmu),
		).at(-1)?.[1],
		...providerEnv,
	};
	const beforeApply = pruneCount();
	assert.equal(
		h.run("apply", { ...args, DEPLOY_BASELINE_CONFIRMATION: "" }),
		1,
	);
	assert.match(h.receipt().error, /DEPLOY_BASELINE_CONFIRMATION_UNAVAILABLE/u);
	assert.ok(h.receipt().log);
	assert.equal(pruneCount(), beforeApply);
	assert.equal(
		h.calls().filter((call) => call === "deploy.sh prod deploy").length,
		0,
	);
	if (!Object.keys(options).length) {
		const beforeEarlyFailure = h.logCalls();
		assert.equal(
			h.run("apply", {
				...args,
				DEPLOY_BASELINE_CONFIRMATION: "",
				PLANNED_EXECUTOR_SHA: "0".repeat(40),
			}),
			1,
		);
		assert.match(h.receipt().error, /DEPLOY_EXECUTOR_CHANGED/u);
		assert.ok(h.receipt().log);
		assert.equal(h.logCalls(), beforeEarlyFailure);
		assert.equal(existsSync(join(fixture, "patch-submissions")), false);
	}
	if (!Object.keys(options).length) {
		const publication = `actions/runs/${candidateRun}/artifacts?per_page=100`;
		entries[publication] = [
			{
				artifacts: ["published-indexes", "published-platform-indexes"].map(
					(stem, index) => ({
						id: index + 121,
						name: `${stem}-${source}-1`,
						expired: false,
						size_in_bytes: 1000,
					}),
				),
			},
		];
		writeActions();
		assert.equal(h.run("apply", args), 1);
		assert.match(h.receipt().error, /DEPLOY_RELEASE_MOVED/u);
		assert.equal(pruneCount(), beforeApply);
		assert.equal(existsSync(join(fixture, "patch-submissions")), false);
		delete entries[publication];
		writeActions();
	}
	if (existsSync(rejectedScopesPath)) {
		assert.equal(
			h.run("apply", {
				...args,
				BASELINE_TEST_REDEMPTION_RECORDS: rejectedScopesPath,
			}),
			1,
		);
		assert.match(
			h.receipt().error,
			/DEPLOY_BASELINE_CONFIRMATION_UNAVAILABLE/u,
		);
		assert.equal(existsSync(join(fixture, "patch-submissions")), false);
	}
	if (existsSync(mixedUsePath)) {
		assert.equal(
			h.run("apply", {
				...args,
				BASELINE_TEST_REDEMPTION_RECORDS: mixedUsePath,
			}),
			1,
		);
		assert.match(
			h.receipt().error,
			/DEPLOY_BASELINE_CONFIRMATION_UNAVAILABLE/u,
		);
		assert.equal(existsSync(join(fixture, "patch-submissions")), false);
		assert.equal(
			h.calls().filter((call) => call === "deploy.sh prod deploy").length,
			0,
		);
	}
	if (options.mismatch) {
		assert.equal(h.run("apply", args), 1);
		assert.match(
			h.receipt().error,
			/DEPLOY_BASELINE_CONFIRMATION_UNAVAILABLE/u,
		);
		assert.equal(existsSync(join(fixture, "patch-submissions")), false);
		assert.equal(
			h.calls().filter((call) => call === "deploy.sh prod deploy").length,
			0,
		);
		return;
	}
	if (options.measurementOriginDrift) {
		assert.equal(
			h.run("apply", { ...args, BASELINE_TEST_MEASUREMENT_ORIGIN_DRIFT: "1" }),
			1,
		);
		assert.equal(h.receipt().baselineConsumption?.state, "consumed");
		assert.match(
			archivedLog(h),
			/recovery measurement was not appended by the protected Plan/u,
		);
		assert.doesNotMatch(
			h.kubeCalls(),
			/patch secret production-preflight-results/u,
		);
		assert.equal(
			h.calls().filter((call) => call === "deploy.sh prod deploy").length,
			0,
		);
		return;
	}

	if (options.measurementDrift) {
		assert.equal(
			h.run("apply", {
				...args,
				BASELINE_TEST_MEASUREMENT_BUDGET: "b".repeat(64),
			}),
			1,
		);
		assert.match(h.receipt().error, /DEPLOY_PREFLIGHT_PROTECTION_UNAVAILABLE/u);
		assert.equal(h.receipt().baselineConsumption, undefined);
		assert.equal(existsSync(join(fixture, "patch-submissions")), false);
		assert.equal(
			h.calls().filter((call) => call === "deploy.sh prod deploy").length,
			0,
		);
		return;
	}
	if (options.ledgerDrift) {
		assert.equal(
			h.run("apply", { ...args, BASELINE_TEST_DRIFT_DURING_LEDGER: "1" }),
			1,
		);
		assert.match(
			h.receipt().error,
			/DEPLOY_BASELINE_CONFIRMATION_UNAVAILABLE/u,
		);
		assert.equal(h.receipt().baselineConsumption, undefined);
		assert.equal(existsSync(join(fixture, "patch-submissions")), false);
		assert.equal(
			h.calls().filter((call) => call === "deploy.sh prod deploy").length,
			0,
		);
		return;
	}
	if (options.writeBoundaryDrift) {
		assert.equal(
			h.run("apply", {
				...args,
				BASELINE_TEST_DRIFT_BEFORE_DEPLOY: options.writeBoundaryDrift,
			}),
			1,
		);
		assert.equal(
			h.receipt().baselineConsumption?.state,
			"consumed",
			h.receipt().error,
		);
		assert.equal(
			readFileSync(join(fixture, "patch-submissions"), "utf8"),
			"PATCH\n",
		);
		assert.equal(
			h.calls().filter((call) => call === "deploy.sh prod deploy").length,
			0,
		);
		return;
	}
	if (options.queuedDeployRead) {
		const read = options.queuedDeployRead;
		const conflict = {
			...github.runs.get(deploymentId),
			id: deploymentId + 99,
			...(options.maintenance && {
				display_title:
					"workflow_dispatch | maintain-agent-volumes | agent-volume-apply",
			}),
			status: "queued",
			conclusion: null,
			updated_at: "2026-12-17T06:18:03Z",
		};
		writeFileSync(
			join(fixture, "queued-deploy.json"),
			JSON.stringify({
				read,
				run: conflict,
				...(options.maintenance && { workflow: "maintain-agent-volumes" }),
			}),
		);
		assert.equal(h.run("apply", args), 1);
		assert.match(
			h.receipt().error,
			/DEPLOY_BASELINE_CONFIRMATION_UNAVAILABLE/u,
		);
		assert.equal(
			Number(readFileSync(join(fixture, "production-queue-reads"), "utf8")),
			read,
		);
		const submissions = join(fixture, "patch-submissions");
		if (read < 3) assert.equal(existsSync(submissions), false);
		else {
			assert.equal(readFileSync(submissions, "utf8"), "PATCH\n");
			assert.equal(h.receipt().baselineConsumption?.state, "consumed");
		}
		assert.equal(
			h.calls().filter((call) => call === "deploy.sh prod deploy").length,
			0,
		);
		assert.equal(pruneCount(), beforeApply);
		return;
	}
	if (["job-uri-before", "job-uri-after"].includes(options.confirmationDrift)) {
		const when = "2026-12-16T05:30:00Z";
		const job = {
			auditID: "679b0eca-075b-4ddf-8bdd-8d2209a259f9",
			stage: "ResponseComplete",
			verb: "create",
			requestURI: "/apis/batch/v1/namespaces/agent-infra/jobs",
			user: { username: "system:serviceaccount:agent-infra:another-executor" },
			requestReceivedTimestamp: when,
			stageTimestamp: when,
			responseStatus: { code: 201 },
		};
		writeFileSync(
			join(fixture, "additional-audit.json"),
			JSON.stringify([job]),
		);
		assert.equal(
			h.run("apply", {
				...args,
				BASELINE_TEST_CONFIRMATION_DRIFT: options.confirmationDrift,
			}),
			1,
		);
		assert.match(
			h.receipt().error,
			/DEPLOY_BASELINE_CONFIRMATION_UNAVAILABLE/u,
		);
		const attempts = join(fixture, "patch-submissions");
		if (options.confirmationDrift === "job-uri-before")
			assert.equal(existsSync(attempts), false);
		else {
			assert.equal(readFileSync(attempts, "utf8"), "PATCH\n");
			assert.equal(h.receipt().baselineConsumption?.state, "consumed");
		}
		assert.equal(
			h.calls().filter((call) => call === "deploy.sh prod deploy").length,
			0,
		);
		assert.equal(pruneCount(), beforeApply);
		return;
	}
	if (options.confirmationDrift) {
		const changedActions = {};
		const planKey = `actions/runs/${deploymentId}/artifacts?name=deploy-plan-receipt-1&per_page=2`;
		if (options.confirmationDrift === "plan-zip") {
			const [originalPlan] = entries[planKey].artifacts;
			const id = originalPlan.id + 5000;
			const zip = join(archives, `${id}.zip`);
			copyFileSync(join(archives, `${originalPlan.id}.zip`), zip);
			execFileSync("zip", ["-q", "-z", zip], { input: "same JSON, new ZIP\n" });
			const bytes = readFileSync(zip);
			changedActions[planKey] = {
				total_count: 1,
				artifacts: [
					{
						...originalPlan,
						id,
						size_in_bytes: bytes.length,
						digest: `sha256:${createHash("sha256").update(bytes).digest("hex")}`,
					},
				],
			};
		} else if (options.confirmationDrift === "plan-missing") {
			changedActions[planKey] = { total_count: 0, artifacts: [] };
		} else if (options.confirmationDrift === "extra-verify") {
			const listing =
				"actions/workflows/deploy-production.yml/runs?per_page=100";
			const id = secondVerify + 1;
			const run = {
				...entries[`actions/runs/${secondVerify}/attempts/1`],
				id,
				run_started_at: "2026-12-17T06:13:20Z",
				updated_at: "2026-12-17T06:13:45Z",
			};
			changedActions[listing] = entries[listing].map((page) => ({
				...page,
				workflow_runs: [...page.workflow_runs, run],
				total_count: page.total_count + 1,
			}));
			changedActions[`actions/runs/${id}/attempts/1`] = run;
			changedActions[`actions/runs/${id}/attempts/1/jobs?per_page=100`] =
				entries[
					`actions/runs/${secondVerify}/attempts/1/jobs?per_page=100`
				].map((page) => ({
					...page,
					jobs: page.jobs.map((job) => ({
						...job,
						id: job.id + 5000,
						run_id: id,
						started_at: run.run_started_at,
						completed_at: run.updated_at,
						steps: job.steps.map((step) => ({
							...step,
							started_at: run.run_started_at,
							completed_at: run.updated_at,
						})),
					})),
				}));
		}
		writeFileSync(
			join(fixture, "changed-actions.json"),
			JSON.stringify(changedActions),
		);
		assert.equal(
			h.run("apply", {
				...args,
				BASELINE_TEST_CONFIRMATION_DRIFT: options.confirmationDrift,
			}),
			1,
		);
		assert.match(
			h.receipt().error,
			/DEPLOY_BASELINE_CONFIRMATION_UNAVAILABLE/u,
		);
		assert.equal(
			readFileSync(join(fixture, "patch-submissions"), "utf8"),
			"PATCH\n",
		);
		assert.equal(
			h.calls().filter((call) => call === "deploy.sh prod deploy").length,
			0,
		);
		assert.equal(pruneCount(), beforeApply);
		const audit = readFileSync(join(fixture, "audit.jsonl"), "utf8")
			.trim()
			.split("\n")
			.map(JSON.parse);
		assert.equal(
			audit.filter(
				(event) => event.verb === "patch" && event.responseStatus.code === 200,
			).length,
			1,
		);
		return;
	}
	if (options.interruptedClaim) {
		assert.equal(
			h.run("apply", { ...args, BASELINE_TEST_REJECT_CLAIM: "1" }),
			1,
		);
		const apply = github.jobs.get(deploymentId).at(-1);
		Object.assign(
			apply,
			format("Apply", deploymentId, "failure", [
				"2026-12-17T06:18:00Z",
				"2026-12-17T06:19:00Z",
			]),
		);
		Object.assign(github.runs.get(deploymentId), {
			status: "completed",
			conclusion: "failure",
			updated_at: "2026-12-17T06:19:01Z",
		});
		entries[`actions/jobs/${apply.id}/logs`] = h.stdout();
		writeActions();
		const auditFile = join(fixture, "audit.jsonl");
		const claim = readFileSync(auditFile, "utf8")
			.trim()
			.split("\n")
			.map(JSON.parse)
			.find((event) => event.verb === "patch");
		assert.equal(claim.responseStatus.code, 409);
		const target = claim.requestURI.split("?")[0];
		const namespace = target.slice(0, target.lastIndexOf("/"));
		const pending = {
			...claim,
			auditID: "8b562f42-e9e8-4f21-8996-299127a236ec",
			stage: "RequestReceived",
			requestURI: target,
			responseStatus: undefined,
			user: { username: "another-writer" },
			stageTimestamp: "2026-12-17T06:18:14Z",
			requestReceivedTimestamp: "2026-12-17T06:18:14Z",
		};
		const other = "unrelated-secret";
		const collector = `${namespace}?fieldSelector=metadata.name%3Dproduction-secret-baseline`;
		const terminal = { ...pending, stage: "ResponseComplete" };
		for (const [events, state] of [
			[[], "rejected"],
			[[{ ...pending, objectRef: undefined }], "unknown"],
			[[{ ...pending, requestURI: `${namespace}/${other}` }], "unknown"],
			[
				[
					{
						...pending,
						requestURI: collector,
						verb: "deletecollection",
						objectRef: undefined,
					},
				],
				"unknown",
			],
			[[{ ...terminal, responseStatus: { code: 202 } }], "unknown"],
			[
				[
					{
						...terminal,
						responseStatus: { code: 200 },
						objectRef: { ...pending.objectRef, resourceVersion: "501" },
					},
				],
				"unknown",
			],
			[
				[
					{
						...pending,
						requestURI: `${namespace}/${other}`,
						objectRef: { ...pending.objectRef, name: other },
					},
				],
				"rejected",
			],
			[[{ ...pending, requestURI: `${target}?dryRun=All` }], "rejected"],
			[
				[{ ...claim, stage: "ResponseStarted", responseStatus: { code: 403 } }],
				"unknown",
			],
		]) {
			writeFileSync(
				auditFile,
				[claim, ...events].map(JSON.stringify).join("\n") + "\n",
			);
			assert.equal(
				h.run("plan", {
					DEPLOY_COMMAND: "status",
					DEPLOY_BASELINE_CONFIRMATION: `status:${deploymentId}:${cluster}:${region}`,
				}),
				0,
				h.receipt().error,
			);
			assert.equal(
				h.receipt().baselineConsumption.state,
				state,
				JSON.stringify(events),
			);
		}
		assert.equal(
			readFileSync(join(fixture, "patch-submissions"), "utf8"),
			"PATCH\n",
		);
		assert.equal(
			h.calls().filter((call) => call === "deploy.sh prod deploy").length,
			0,
		);
		return;
	}
	assert.equal(
		h.run("apply", args),
		0,
		`${h.receipt().error}\n${archivedLog(h).slice(-2600)}`,
	);
	assert.equal(h.receipt().baselineConsumption.state, "consumed");
	assert.deepEqual(h.receipt().secretBaseline.updated, []);
	assert.deepEqual(h.receipt().secretBaseline.removed, []);
	assert.equal(h.receipt().secretBaseline.readbackVerified, true);
	assert.doesNotMatch(
		h.kubeCalls(),
		/delete .*pod|patch secret production-secret-baseline/u,
	);
	assert.equal(
		h.calls().filter((call) => call === "deploy.sh prod deploy").length,
		1,
	);
	assert.ok(
		h
			.receipt()
			.steps.some((step) => step.name === "verify" && step.exitCode === 0),
	);
	const apply = github.jobs.get(deploymentId).at(-1);
	Object.assign(
		apply,
		format("Apply", deploymentId, "success", [
			"2026-12-17T06:18:00Z",
			"2026-12-17T06:19:00Z",
		]),
	);
	Object.assign(github.runs.get(deploymentId), {
		status: "completed",
		conclusion: "success",
		updated_at: "2026-12-17T06:19:01Z",
	});
	entries[`actions/jobs/${apply.id}/logs`] = h.stdout();
	writeActions();
	const beforeReadback = readFileSync(join(fixture, "audit.jsonl"), "utf8");
	assert.equal(
		h.run("plan", { DEPLOY_COMMAND: "verify", GITHUB_RUN_ID: "49734000003" }),
		0,
		h.receipt().error,
	);
	assert.equal(h.receipt().sourceSha, source);
	assert.equal(h.receipt().revisionBefore, 177);
	assert.equal(h.receipt().sdkSessionWrite.revision, 177);
	assert.equal(
		h.run("plan", {
			DEPLOY_COMMAND: "status",
			DEPLOY_BASELINE_CONFIRMATION: `status:${deploymentId}:${cluster}:${region}`,
		}),
		0,
		h.receipt().error,
	);
	assert.equal(h.receipt().baselineConsumption.state, "consumed");
	assert.equal(
		readFileSync(join(fixture, "audit.jsonl"), "utf8"),
		beforeReadback,
	);
	assert.equal(
		h.calls().filter((call) => call === "deploy.sh prod deploy").length,
		1,
	);
}

test("the protected CLI verifies the historical baseline through the actual readback", (t) =>
	protectHistoricalBaselineThroughCli(t));

test("protected CLI rejects an anchored result which differs from the adopted Helm archive", {
	concurrency: 2,
}, async (t) => {
	await Promise.all(
		["capacity", "file-order"].map((change) =>
			t.test(change, (scenario) =>
				protectHistoricalBaselineThroughCli(scenario, {
					resultArchiveDrift: change,
				}),
			),
		),
	);
});

test("protected CLI stops after one claim when the authoritative evidence changes", {
	concurrency: 2,
}, async (t) => {
	await Promise.all(
		[
			"plan-zip",
			"plan-missing",
			"extra-verify",
			"audit-split",
			"audit-vanished",
		].map((confirmationDrift) =>
			t.test(confirmationDrift, (check) =>
				protectHistoricalBaselineThroughCli(check, { confirmationDrift }),
			),
		),
	);
});

test("protected CLI stops on every observation of a competing queued deployment", {
	concurrency: 3,
}, async (t) => {
	await Promise.all([
		...[1, 2, 3].map((queuedDeployRead) =>
			t.test(`queue read ${queuedDeployRead}`, (check) =>
				protectHistoricalBaselineThroughCli(check, { queuedDeployRead }),
			),
		),
		t.test("maintenance during queue read 2", (check) =>
			protectHistoricalBaselineThroughCli(check, {
				queuedDeployRead: 2,
				maintenance: true,
			}),
		),
	]);
});

test("protected CLI stops for URI-only migration Job writes before and after consumption", {
	concurrency: 2,
}, async (t) => {
	await Promise.all(
		["job-uri-before", "job-uri-after"].map((confirmationDrift) =>
			t.test(confirmationDrift, (check) =>
				protectHistoricalBaselineThroughCli(check, { confirmationDrift }),
			),
		),
	);
});

test("protected CLI status requires one consistent settled Kubernetes claim", (t) =>
	protectHistoricalBaselineThroughCli(t, { interruptedClaim: true }));

test("verified ZIPs with contradictory Candidate images or second Verify revisions cannot admit Apply", async (t) => {
	for (const mismatch of ["candidate-image", "verify-revisions"])
		await t.test(mismatch, (check) =>
			protectHistoricalBaselineThroughCli(check, { mismatch }),
		);
});

test("the protected CLI checks a changed measurement tuple before any baseline consumption", (t) =>
	protectHistoricalBaselineThroughCli(t, { measurementDrift: true }));

test("the protected CLI checks result version drift during measurement admission before consumption", (t) =>
	protectHistoricalBaselineThroughCli(t, { ledgerDrift: true }));

test("late replica and baseline drift stop deployment after one consumption", async (t) => {
	for (const writeBoundaryDrift of ["replicas", "baseline"])
		await t.test(writeBoundaryDrift, (check) =>
			protectHistoricalBaselineThroughCli(check, { writeBoundaryDrift }),
		);
});

test("#5069 cache refuses source and selected manifest replacement in publication recovery", async (t) => {
	for (const [drift, code] of [
		["source-before", "DEPLOY_EXECUTOR_SOURCE_INVALID"],
		["source", "DEPLOY_EXECUTOR_SOURCE_INVALID"],
		["manifest", "DEPLOY_PRODUCTION_RENDER_INPUTS_CHANGED"],
		["release", "DEPLOY_PRODUCTION_RENDER_INPUTS_CHANGED"],
	]) {
		await t.test(drift, (check) => {
			const h = harness({ publicationRecovery: true, liveVersion: "v1.2.3" });
			check.after(h.cleanup);
			const entry = join(h.env().GITHUB_WORKSPACE, cacheStatusEntry);
			if (drift === "source-before")
				appendFileSync(entry, "\nprocess.exit(97);\n");
			const input = {
				DEPLOY_COMMAND: "deploy",
				DEPLOY_RESUME: recoveryReference,
				...(drift !== "source-before" && { TEST_CACHE_TOOL_DRIFT: drift }),
			};
			assert.equal(h.run("plan", input), 1, h.receipt().error);
			assert.ok(h.receipt().error?.startsWith(code + ":"), h.receipt().error);
			const calls = join(h.root, "protected-cache-calls");
			if (drift === "source-before") assert.equal(existsSync(calls), false);
			else assert.equal(readFileSync(calls, "utf8"), "plan\n");
			assert.equal(existsSync(join(h.root, "old-preflight-calls")), false);
			assert.equal(existsSync(join(h.root, "publication-http.log")), false);
			assert.doesNotMatch(h.output(), /^apply=/mu);
		});
	}
});

test("protected deploy recovery uses the real CLI and only activates original prepared IDs", (t) => {
	const h = harness({ publicationRecovery: true, liveVersion: "v1.2.3" });
	t.after(h.cleanup);
	const request = {
		DEPLOY_COMMAND: "deploy",
		DEPLOY_RESUME: recoveryReference,
	};
	const diagnostic = () => {
		try {
			const encoded = h.logSecret().data["output.log.gz"];
			return gunzipSync(Buffer.from(encoded, "base64"))
				.toString()
				.split("\n")
				.slice(-22)
				.join("\n");
		} catch {
			return h.stderr();
		}
	};
	assert.equal(h.run("plan", request), 0, diagnostic());
	assert.equal(existsSync(join(h.root, "old-preflight-calls")), false);
	assert.match(
		readFileSync(join(h.root, "protected-cache-calls"), "utf8"),
		/^plan$/mu,
	);
	const plan = h.receipt();
	const output = Object.fromEntries(
		h
			.output()
			.trim()
			.split("\n")
			.map((line) => line.split("=")),
	);
	const apply = {
		...request,
		PLANNED_HELM_COMMIT: output.helm_commit,
		PLANNED_RELEASE: output.release_identity,
		PLANNED_PUBLICATION_RESUME: output.publication_resume,
		PLANNED_REASONS: output.approval_reasons,
		APPROVAL_RESULT: "success",
	};
	assert.deepEqual(
		plan.recovery.publications.map((item) => item.action),
		["observed", "not-attempted", "not-attempted", "not-attempted"],
	);
	const onlyPosts = () =>
		h.recovery.httpCalls().filter((line) => line.startsWith("POST "));
	assert.deepEqual(onlyPosts(), []);
	assert.deepEqual(
		h.recovery.readerCalls(),
		[1, 2].flatMap((index) => {
			const pod = `agent-infra-api-fixture-${index}`;
			return [
				[pod, "begin", "isolation level repeatable read read only"],
				...["claude", "codex", "opencode", "pi"].map((template) => [
					pod,
					"read",
					`next-${template}`,
					template,
				]),
				[pod, "end"],
			];
		}),
	);
	const validationFile = h.recovery.mountedValidation(2, "pi");
	const approvedValidation = readFileSync(validationFile, "utf8");
	const changedValidation = JSON.parse(approvedValidation);
	changedValidation.adoption.provenance.preflightFileSha256 = "f".repeat(64);
	writeFileSync(validationFile, JSON.stringify(changedValidation));
	assert.equal(
		h.run("apply", apply),
		1,
		"only the second Pod reads different Pi validation bytes",
	);
	assert.deepEqual(onlyPosts(), []);
	assert.equal(h.receipt().recovery.verify, "not-run");
	writeFileSync(validationFile, approvedValidation);
	const verifyCalls = () =>
		h.calls().filter((line) => line === "deploy.sh prod verify");
	for (const drift of [
		"catalog",
		"pod-template",
		"node-selector",
		"permission",
	]) {
		assert.equal(h.run("apply", { ...apply, RECOVERY_DRIFT: drift }), 1, drift);
		assert.deepEqual(onlyPosts(), [], drift);
		assert.equal(h.receipt().recovery.verify, "not-run", drift);
	}
	assert.equal(
		h.run("apply", { ...apply, RECOVERY_LOST_REPLY: "unconfirmed" }),
		1,
		h.stderr(),
	);
	assert.deepEqual(
		h.receipt().recovery.publications.map((item) => item.action),
		["observed", "activation-unconfirmed", "not-attempted", "not-attempted"],
	);
	assert.equal(h.receipt().recovery.verify, "not-run");
	const verifiesBefore = verifyCalls().length;
	const postsBefore = onlyPosts().length;
	assert.equal(
		h.run("apply", { ...apply, RECOVERY_LOST_REPLY: "accepted" }),
		0,
		diagnostic(),
	);
	assert.deepEqual(onlyPosts().slice(postsBefore), [
		"POST next-codex",
		"POST next-opencode",
		"POST next-pi",
	]);
	assert.equal(verifyCalls().length - verifiesBefore, 2);
	assert.equal(h.receipt().recovery.verify, "passed");
	const beforeRepeat = h.recovery.httpCalls().length;
	assert.equal(h.run("apply", apply), 0, diagnostic());
	assert.deepEqual(h.recovery.httpCalls().slice(beforeRepeat), [
		"GET next-claude",
		"GET next-codex",
		"GET next-opencode",
		"GET next-pi",
	]);
	assert.deepEqual(h.calls(), verifyCalls());
	assert.doesNotMatch(
		h.kubeCalls(),
		/patch secret production-(?:preflight-results|secret-baseline)/u,
	);
});

const dedicatedHistory = "agent-infra-helm-history";

test("#5536 the dedicated identity stops ordinary gate and Verify before an old private consumer can exec", (t) => {
	for (const [phase, command] of [
		["plan", "deploy"],
		["apply", "deploy"],
		["plan", "verify"],
	]) {
		const h = harness({ logStorage: true });
		t.after(h.cleanup);
		assert.equal(
			h.run(phase, {
				...(phase === "apply" && deployApply),
				DEPLOY_COMMAND: command,
				PRODUCTION_DEPLOY_IDENTITY: "service-account",
				PLANNED_DEPLOY_IDENTITY: "service-account",
				GATE_FAILURE_OUTPUT: "Forbidden: pods/exec",
			}),
			1,
		);
		assert.match(h.receipt().error, /^DEPLOY_ORDINARY_READBACK_UNAVAILABLE:/u);
		assert.deepEqual(h.calls(), []);
		assert.doesNotMatch(h.kubeCalls(), /\bexec\b/u);
	}
});

test("#5536 real production CLI requires the scoped bridge for gate and independent Verify", (t) => {
	for (const command of ["deploy", "verify"]) {
		const h = harness({
			verifyInstallation: command === "verify",
			ordinaryReadback: true,
			logStorage: true,
		});
		t.after(h.cleanup);
		const env = {
			DEPLOY_COMMAND: command,
			PRODUCTION_DEPLOY_IDENTITY: "service-account",
			...(command === "verify" && { CHECK_CLEAN_ORDINARY_VERIFY: "1" }),
		};
		if (command === "verify") {
			const workspace = h.env().GITHUB_WORKSPACE;
			assert.equal(existsSync(join(workspace, "node_modules")), false);
			const entry = join(
				workspace,
				"deploy/ack/ordinary-production-readback.ts",
			);
			const direct = spawnSync(
				process.execPath,
				[
					"--input-type=module",
					"-e",
					'import {pathToFileURL} from "node:url"; await import(pathToFileURL(process.argv[1]));',
					entry,
				],
				{ encoding: "utf8" },
			);
			assert.match(
				direct.stderr,
				/ERR_MODULE_NOT_FOUND.*Cannot find package 'yaml'/su,
			);
		}
		const result = h.run("plan", env);
		const trace = readFileSync(
			join(h.env().RUNNER_TEMP, "deploy-executor", "output.log"),
			"utf8",
		);
		const importError = trace.match(
			/^Error \[ERR_MODULE_NOT_FOUND\]: Cannot find (?:module|package) '[^']+'/mu,
		)?.[0];
		assert.equal(result, 0, importError ?? h.receipt().error);
		if (command === "deploy") {
			assert.equal(h.receipt().gate.activeExecutions, 3);
			assert.deepEqual(h.receipt().approval.reasons, ["active-executions"]);
		}
		assert.doesNotMatch(h.kubeCalls(), /\bexec\b/u);
		rmSync(join(h.env().RUNNER_TEMP, "deploy-executor"), { recursive: true });
		assert.equal(
			h.run("plan", { ...env, OMIT_ORDINARY_READBACK_PROOF: "1" }),
			1,
		);
		assert.match(h.receipt().error, /^DEPLOY_ORDINARY_READBACK_UNAVAILABLE:/u);
	}
});

test("failed Apply and Verify produce evidence consumed by the production release entry", async (t) => {
	const history = createReleaseHistory(t, [
		{ version: "v1.2.2" },
		{ version: "v1.2.3" },
	]);
	const [from, to] = history.commits;
	const release = (sha, version, releaseRun) => ({
		version,
		source: {
			sha,
			releaseRun,
			attempt: 1,
			repository: "AgoraIO-Extensions/agent-infra",
		},
		manifests: Object.fromEntries(
			Object.entries(releaseManifests()).map(([name, manifest]) => [
				name,
				{ ...manifest, commitSha: sha },
			]),
		),
	});
	const old = release(from, "v1.2.2", 123);
	const h = harness({
		verifyInstallation: true,
		acceptance: true,
		liveVersion: old.version,
		selectedRelease: old,
		adoptionReadback: true,
		sessionRecoveryManifest: sessionHistorySnapshot("eci", {
			retainBoth: false,
		}).manifest,
	});
	t.after(h.cleanup);
	const first = { DEPLOY_COMMAND: "deploy", GITHUB_RUN_ID: "101" };
	assert.equal(h.run("plan", first), 0, h.receipt().error);
	const firstPlan = h.receipt();
	const firstArtifact = h.uploadAdministratorPlan(
		101,
		join(h.env().RUNNER_TEMP, "deploy-receipt.json"),
	);
	const firstRelease = h.output().match(/^release_identity=(.+)$/mu)?.[1];
	assert.equal(
		h.run("apply", {
			...deployApply,
			...first,
			...firstArtifact,
			...(firstRelease && { PLANNED_RELEASE: firstRelease }),
		}),
		0,
		h.receipt().error,
	);
	const deployed = h.receipt();
	assert.equal(deployed.productionAdoption?.sourceSha, from);
	const deploy = { DEPLOY_COMMAND: "deploy", GITHUB_RUN_ID: "102" };
	assert.equal(h.run("plan", deploy), 0, h.receipt().error);
	const plan = h.receipt();
	const artifact = h.uploadAdministratorPlan(
		102,
		join(h.env().RUNNER_TEMP, "deploy-receipt.json"),
	);
	const planOutput = h.output();
	const calls = h.calls().length;
	assert.equal(
		h.run("apply", {
			...deployApply,
			...deploy,
			...artifact,
			GATE_FAILURE_OUTPUT: "DEPLOY_GATE_FIXTURE_FAILURE",
			...(planOutput.match(/^release_identity=(.+)$/mu)?.[1] && {
				PLANNED_RELEASE: planOutput.match(/^release_identity=(.+)$/mu)[1],
			}),
		}),
		1,
	);
	const failed = h.receipt();
	assert.match(failed.error, /DEPLOY_STEP_FAILED: gate failed/u);
	assert.deepEqual(failed.failedApply?.before, failed.failedApply?.after);
	assert.equal(failed.failedApply?.before.sourceSha, from);
	assert.equal(failed.failedApply.effects.helm, "not-started");
	assert.equal(failed.failedApply.effects.templatePublication, "not-started");
	assert.ok(!h.calls().slice(calls).includes("deploy.sh prod deploy"));
	assert.equal(
		h.run("plan", { DEPLOY_COMMAND: "verify", GITHUB_RUN_ID: "104" }),
		0,
		h.receipt().error,
	);
	const verify = h.receipt();
	assert.deepEqual(verify.productionAdoption, failed.failedApply.before);
	const fixture = productionReleaseFixture({
		history,
		candidate: release(to, "v1.2.3", 456),
		initial: verify,
		initialWrite: deployed,
	});
	const timestamp = (second) =>
		new Date(Date.UTC(2026, 11, 16, 12, 0, second)).toISOString();
	const recent = fixture.record(failed, {
		run_started_at: timestamp(5),
		updated_at: timestamp(8),
		conclusion: "failure",
	});
	fixture.runs.find((run) => run.id === 104).run_started_at = timestamp(12);
	fixture.runs.find((run) => run.id === 104).updated_at = timestamp(13);
	const success = fixture.runs.find((run) => run.id === 101);
	const mockedApi = fixture.options.api;
	fixture.options.api = (path, args) => {
		if (path === "actions/runs/104/attempts/1/jobs?per_page=100")
			return productionVerifyAttemptJobs(
				fixture.runs.find((run) => run.id === 104),
			);
		for (const run of [success, recent]) {
			if (path === `actions/runs/${run.id}/attempts/1`) return run;
			if (path === `actions/runs/${run.id}/attempts/1/jobs?per_page=100`) {
				const jobs = ["Plan", "candidate / candidate", "Approve", "Apply"].map(
					(name, index) => ({
						id: index + 1,
						name,
						status: "completed",
						conclusion:
							name === "Approve"
								? "skipped"
								: name === "Apply"
									? run.conclusion
									: "success",
						...(name === "Apply" && {
							steps: [
								{
									name,
									status: "completed",
									conclusion: run.conclusion,
									started_at: run.run_started_at,
									completed_at: run.updated_at,
								},
							],
						}),
					}),
				);
				return [{ total_count: jobs.length, jobs }];
			}
		}
		return mockedApi(path, args);
	};
	const read = fixture.options.artifacts.read;
	fixture.options.artifacts.read = (id, name, file) => {
		if (id === 101 && name === "deploy-plan-receipt-1")
			return JSON.stringify(firstPlan);
		if (id === 102 && name === "deploy-plan-receipt-1")
			return JSON.stringify(plan);
		return read(id, name, file);
	};
	const options = { ...fixture.options, logs: () => "", blockers: () => [] };
	assert.equal(
		(await readProductionRelease(to, "104", fixture.mirrorRun, options)).action,
		"investigate",
	);
	options.blockers = () => [
		{
			key: "deploy-production",
			status: "located",
			investigator: "releaser",
			failureAttempt: "102/1",
			failureWindow: `${timestamp(5)}/${timestamp(8)}`,
			conclusion: `已修正生产 Apply 102/1 ${to}。已复核候选输入`,
			updatedAt: timestamp(9),
		},
	];
	assert.equal(
		(await readProductionRelease(to, "104", fixture.mirrorRun, options)).phase,
		"unchanged",
	);
});

test("#5536 ordinary Apply rechecks the scoped gate before requiring Verify of the installed revision", (t) => {
	const h = harness({
		acceptance: true,
		ordinaryReadback: true,
		logStorage: true,
	});
	t.after(h.cleanup);
	assert.equal(
		h.run("apply", {
			...deployApply,
			APPROVAL_RESULT: "success",
			PLANNED_REASONS: "active-executions",
			PRODUCTION_DEPLOY_IDENTITY: "service-account",
			PLANNED_DEPLOY_IDENTITY: "service-account",
		}),
		0,
		h.receipt().error,
	);
	assert.ok(h.calls().some((call) => call.startsWith("deploy.sh prod gate")));
	assert.ok(
		h.calls().indexOf("deploy.sh prod deploy") <
			h.calls().indexOf("deploy.sh prod verify"),
	);
	assert.equal(h.receipt().revisionAfter, 112);
	assert.doesNotMatch(h.kubeCalls(), /\bexec\b/u);
});

test("#4630 a migrated release deploys and verifies its configured Helm history", (t) => {
	const h = harness({
		acceptance: true,
		helmHistoryNamespace: dedicatedHistory,
	});
	t.after(h.cleanup);
	assert.equal(
		h.run("apply", {
			...deployApply,
			EXPECT_HISTORY_NAMESPACE: dedicatedHistory,
		}),
		0,
		h.receipt().error,
	);
	assert.equal(h.receipt().revisionAfter, 112);
	assert.ok(h.calls().includes("deploy.sh prod verify"));
	assert.equal(h.receipt().accept, undefined);
	assert.ok(!h.calls().includes("deploy.sh prod accept --task-api"));
	assert.doesNotMatch(h.kubeCalls(), /-n agent-infra-helm-history\b/u);
});

test("#5067 independent Verify uses the pinned reads under both production identities", (t) => {
	for (const [identity, history] of [
		["", "agent-infra"],
		["service-account", dedicatedHistory],
	]) {
		const scoped = identity === "service-account";
		const h = harness({
			verifyInstallation: true,
			helmHistoryNamespace: history,
			ordinaryReadback: scoped,
			logStorage: scoped,
		});
		t.after(h.cleanup);
		assert.equal(
			existsSync(join(h.env().GITHUB_WORKSPACE, "node_modules")),
			false,
		);
		assert.equal(
			h.run("plan", {
				DEPLOY_COMMAND: "verify",
				PRODUCTION_DEPLOY_IDENTITY: identity,
				EXPECT_HISTORY_NAMESPACE: history,
				...(scoped && {
					VERIFY_CHECK_ARTIFACT: "1",
					ACTIONS_RESULTS_URL: "https://example.test/results",
					ACTIONS_RUNTIME_TOKEN: "synthetic-verify-artifact",
				}),
			}),
			0,
			JSON.stringify(h.receipt()) +
				"\n" +
				h.stderr() +
				"\n" +
				gunzipSync(
					Buffer.from(h.logSecret().data["output.log.gz"], "base64"),
				).toString(),
		);
		assert.deepEqual(h.calls(), []);
		const installs =
			h
				.toolCalls()
				.match(
					/^pnpm --filter agent-infra install --frozen-lockfile --ignore-scripts$/gmu,
				) ?? [];
		assert.equal(installs.length, scoped ? 0 : 1);
		if (scoped)
			assert.match(
				h.toolCalls(),
				/^pnpm --filter agent-infra --filter @agent-infra\/production-action install --frozen-lockfile --ignore-scripts$/mu,
			);
		assert.equal(h.receipt().revisionBefore, 112);
		assert.equal(h.receipt().helmCommit, helmSha);
		assert.equal(h.receipt().sourceSha, sourceSha);
		assert.equal(
			h.receipt().steps.find((step) => step.name === "verify")?.exitCode,
			0,
		);
		const kube = scoped
			? "system:serviceaccount:agent-infra-deployer:production-deployer"
			: "direct-oidc";
		assert.deepEqual(h.verifyReads(), [
			`kubectl ${kube} --request-timeout=30s get namespace kube-system -o jsonpath={.metadata.uid}`,
			...(scoped
				? [`helm history agent-infra -n ${history} --max 10 -o json`]
				: []),
			`kubectl ${kube} --request-timeout=30s get namespace agent-infra -o json`,
			...(scoped
				? [`helm history agent-infra -n ${history} --max 1 -o json`]
				: []),
			`helm get manifest agent-infra -n ${history}${scoped ? " --revision 112" : ""}`,
			scoped ? "capacity scoped" : "capacity",
			...(scoped ? ["worker proof 112"] : []),
		]);
		assert.doesNotMatch(
			h.kubeCalls(),
			/(?:^| )exec |patch secret production-|create .*pod/u,
		);
	}
});

test("independent Verify refuses a modified dispatch preflight verifier before invoking it", (t) => {
	const h = harness({ verifyInstallation: true, ordinaryReadback: true });
	t.after(h.cleanup);
	const entry = join(
		h.root,
		"executor-source/deploy/ack/template-preflight-verify.ts",
	);
	const marker = join(h.root, "unapproved-verifier-ran");
	writeFileSync(
		entry,
		`import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(marker)}, "unapproved");`,
	);
	assert.equal(h.run("plan", { DEPLOY_COMMAND: "verify" }), 1);
	assert.equal(existsSync(marker), false);
	assert.equal(
		h.verifyReads().some((read) => /capacity|worker proof/u.test(read)),
		false,
	);
	assert.equal(h.receipt().steps.at(-1).name, "verify");
	assert.equal(h.receipt().steps.at(-1).exitCode, 2);
	assert.match(h.receipt().error, /^DEPLOY_STEP_FAILED: verify failed/u);
});

test("#5067 independent Verify leaves empty UIDs to the existing capacity prerequisites", (t) => {
	const h = harness({
		verifyInstallation: true,
		statusCluster: { kubeSystemUid: "" },
	});
	t.after(h.cleanup);
	assert.equal(
		h.run("plan", { DEPLOY_COMMAND: "verify", VERIFY_FAILURE: "uid-empty" }),
		0,
		h.receipt().error,
	);
	assert.equal(h.verifyReads().at(-1), "capacity");
	assert.deepEqual(h.calls(), []);
});

test("#5067 independent Verify stops on a failed UID read even when stdout matches", (t) => {
	for (const [identity, history] of [
		["", "agent-infra"],
		["service-account", dedicatedHistory],
	]) {
		const scoped = identity === "service-account";
		const h = harness({
			helmHistoryNamespace: history,
			ordinaryReadback: scoped,
			logStorage: scoped,
		});
		t.after(h.cleanup);
		assert.equal(
			h.run("plan", {
				DEPLOY_COMMAND: "verify",
				PRODUCTION_DEPLOY_IDENTITY: identity,
				EXPECT_HISTORY_NAMESPACE: history,
				VERIFY_FAILURE: "uid-exit",
			}),
			1,
		);
		assert.match(h.receipt().error, /^DEPLOY_STEP_FAILED: verify failed/u);
		assert.equal(
			h.receipt().steps.find((step) => step.name === "verify")?.exitCode,
			2,
		);
		assert.equal(h.verifyReads().length, 1);
		assert.match(h.verifyReads()[0], /get namespace kube-system -o jsonpath=/u);
		assert.deepEqual(h.calls(), []);
	}
});

test("#5067 independent Verify stops at the failing read and protects private output", (t) => {
	for (const [failure, reads] of [
		["uid-mismatch", 1],
		["dedicated-history", 2],
		["namespace", 3],
		["deployed-manifest", 5],
		["capacity", 6],
	]) {
		const h = harness({
			verifyInstallation: true,
			helmHistoryNamespace: dedicatedHistory,
			ordinaryReadback: true,
			logStorage: true,
		});
		t.after(h.cleanup);
		assert.equal(
			h.run("plan", {
				DEPLOY_COMMAND: "verify",
				PRODUCTION_DEPLOY_IDENTITY: "service-account",
				EXPECT_HISTORY_NAMESPACE: dedicatedHistory,
				VERIFY_FAILURE: failure,
			}),
			1,
			failure,
		);
		assert.match(h.receipt().error, /^DEPLOY_STEP_FAILED: verify failed/u);
		assert.equal(h.verifyReads().length, reads);
		assert.deepEqual(h.calls(), []);
		assert.doesNotMatch(
			statusPublicOutput(h),
			/private-verify-fixture|private-namespace-uid/u,
		);
		assert.doesNotMatch(
			h.kubeCalls(),
			/(?:^| )exec |patch secret production-|create .*pod/u,
		);
		if (failure === "capacity") {
			const failed = h.receipt().steps.find((step) => step.name === "verify");
			assert.deepEqual(failed.errorCodes, [
				"PREFLIGHT_CAPACITY_WORKER_FIXTURE",
			]);
			assert.match(archivedLog(h), /private-verify-fixture\.invalid/u);
		}
	}
});

test("#4630 verification keeps the current history location when restoring old environment inputs", (t) => {
	const h = harness({ verifyInstallation: true, acceptance: true });
	t.after(h.cleanup);
	assert.equal(h.run("apply", deployApply), 0, h.receipt().error);
	const file = join(h.baseline, "../../environments/prod/lane.json");
	const lane = JSON.parse(readFileSync(file, "utf8"));
	writeFileSync(
		file,
		JSON.stringify({ ...lane, helmHistoryNamespace: dedicatedHistory }),
	);
	rmSync(join(h.env().RUNNER_TEMP, "deploy-executor"), { recursive: true });
	assert.equal(
		h.run("plan", {
			DEPLOY_COMMAND: "verify",
			EXPECT_HISTORY_NAMESPACE: dedicatedHistory,
			LATEST_ENV_SHA: otherSha,
		}),
		0,
		h.receipt().error,
	);
	assert.equal(h.receipt().revisionBefore, 112);
});

test("standalone verify loads the protected Session recovery helper for a dual-compute release", (t) => {
	const h = harness({
		verifyInstallation: true,
		sessionRecoveryManifest: sessionHistorySnapshot("eci").manifest,
	});
	t.after(h.cleanup);
	assert.equal(
		h.run("plan", {
			DEPLOY_COMMAND: "verify",
			CHECK_SESSION_RECOVERY_VERIFY: "1",
			CHECK_ACS_PREFLIGHT_RUNTIME: "1",
			AGENT_INFRA_NETWORKPOLICY_SOURCE_TREE: otherSha,
		}),
		0,
		h.receipt().error,
	);
	assert.deepEqual(h.calls(), []);
	assert.ok(h.verifyReads().includes("capacity"));
	assert.doesNotMatch(
		h.kubeCalls(),
		/rollback-evidence|patch secret production-/u,
	);

	const ordinary = harness({
		verifyInstallation: true,
		sessionRecoveryManifest: sessionHistorySnapshot("eci", {
			retainBoth: false,
		}).manifest,
	});
	t.after(ordinary.cleanup);
	assert.equal(
		ordinary.run("plan", { DEPLOY_COMMAND: "verify" }),
		0,
		ordinary.receipt().error,
	);
	assert.doesNotMatch(ordinary.toolCalls(), /@agent-infra\/platform-core/u);
});

test("diff prepares the protected helper before asking for a dual-compute candidate's cache status", (t) => {
	const h = harness({
		historyManifest: sessionHistorySnapshot("eci").manifest,
		preflightReady: false,
	});
	t.after(h.cleanup);
	assert.equal(
		h.run("plan", {
			DEPLOY_COMMAND: "diff",
			CHECK_SESSION_RECOVERY_VERIFY: "1",
			AGENT_INFRA_NETWORKPOLICY_SOURCE_TREE: otherSha,
		}),
		0,
		h.receipt().error,
	);
	assert.deepEqual(h.calls(), [
		"deploy.sh prod gate --preflight-pending --output " +
			join(h.env().RUNNER_TEMP, "deploy-executor", "gate.json"),
	]);
	assert.doesNotMatch(h.kubeCalls(), /patch secret production-/u);
});

test("#4630 dedicated history must exist before status, rollback or a tagged installation", (t) => {
	for (const input of [
		{ DEPLOY_COMMAND: "status" },
		{ DEPLOY_COMMAND: "rollback", DEPLOY_REVISION: "112" },
		{ DEPLOY_COMMAND: "deploy", DEPLOY_VERSION: "v1.2.3" },
	]) {
		const h = harness({
			installed: false,
			helmHistoryNamespace: dedicatedHistory,
		});
		t.after(h.cleanup);
		assert.equal(
			h.run("plan", { ...input, EXPECT_HISTORY_NAMESPACE: dedicatedHistory }),
			1,
		);
		assert.deepEqual(h.calls(), []);
		assert.doesNotMatch(
			h.kubeCalls(),
			/patch secret production-(?:preflight-results|secret-baseline)/u,
		);
	}
});

test("#4630 rejects invalid Helm history settings before running private commands", (t) => {
	for (const helmHistoryNamespace of ["kube-system", "", null]) {
		const h = harness({ helmHistoryNamespace });
		t.after(h.cleanup);
		assert.equal(h.run("plan", { DEPLOY_COMMAND: "status" }), 1);
		assert.deepEqual(h.calls(), []);
	}
});

test("#4630 a migrated release refuses rollback to a revision missing from the selected history", (t) => {
	const h = harness({
		helmHistoryNamespace: dedicatedHistory,
		rollbackHistory: { 112: { values: {}, manifest: "" } },
	});
	t.after(h.cleanup);
	assert.equal(
		h.run("plan", {
			DEPLOY_COMMAND: "rollback",
			DEPLOY_REVISION: "111",
			EXPECT_HISTORY_NAMESPACE: dedicatedHistory,
		}),
		1,
	);
	assert.deepEqual(h.calls(), []);
});

test("verified legacy results are imported in Apply and later verify uses only the cluster copy", (t) => {
	const h = harness({ verifyInstallation: true, acceptance: true });
	t.after(h.cleanup);
	assert.equal(h.run("plan", { DEPLOY_COMMAND: "deploy" }), 0);
	assert.equal(h.receipt().preflight, "import");
	assert.doesNotMatch(
		h.kubeCalls(),
		/patch secret production-preflight-results/u,
	);
	assert.equal(h.run("apply", deployApply), 0, h.receipt().error);
	assert.equal(h.receipt().preflight, "import");
	assert.match(h.kubeCalls(), /patch secret production-preflight-results/u);
	h.removeGitResults();
	h.reorderStoreAfterFailedUpgrade();
	assert.equal(
		h.run("plan", { DEPLOY_COMMAND: "verify" }),
		0,
		h.receipt().error,
	);
	assert.equal(h.receipt().preflight, "reuse");
	assert.equal(h.verifyReads().at(-1), "capacity");
	assert.equal(
		h.calls().some((call) => call.includes(" prod preflight")),
		false,
	);
});

test("a diff with mismatched deployed preflight files passes both receipts to the protected network gate", (t) => {
	const h = harness({
		livePreflightMismatch: true,
		networkEvidence: "forward evidence",
		rollbackEvidence: "rollback evidence",
	});
	t.after(h.cleanup);
	assert.equal(h.run("plan", { DEPLOY_COMMAND: "diff" }), 0);
	assert.equal(h.receipt().preflight, "required");
	assert.ok(
		h.calls().some((call) => call.includes("gate --preflight-pending")),
	);
	const [network] = h.networkInputs();
	assert.equal(network.tree, executorTree);
	assert.equal(network.workspace, h.env().GITHUB_WORKSPACE);
	assert.deepEqual(JSON.parse(network.revisions.bytes), {
		release: "agent-infra",
		namespace: "agent-infra",
		revisions: [112],
	});
	assert.equal(network.evidence.bytes, "forward evidence");
	assert.equal(network.rollbackEvidence.bytes, "rollback evidence");
	assert.match(h.output(), /^apply=false$/mu);
	assert.doesNotMatch(
		h.kubeCalls(),
		/patch secret production-preflight-results/u,
	);
});

test("a diff with matching deployed preflight files skips the network verifier", (t) => {
	const h = harness();
	t.after(h.cleanup);
	assert.equal(h.run("plan", { DEPLOY_COMMAND: "diff" }), 0);
	assert.deepEqual(h.calls(), ["deploy.sh prod diff"]);
	assert.equal(
		existsSync(join(h.env().GITHUB_WORKSPACE, "node_modules", "yaml")),
		false,
	);
});

test("partial import compares deployed template bytes before reusing current measurements", (t) => {
	const h = harness({
		acceptance: true,
		livePreflightMismatch: true,
		retainedReady: false,
		measurementFails: true,
	});
	t.after(h.cleanup);
	assert.equal(h.run("apply", deployApply), 1);
	const calls = h.calls();
	const attempt = "deploy.sh prod preflight";
	assert.deepEqual(
		calls.filter((call) => !call.startsWith("deploy.sh prod gate ")),
		[attempt],
	);
	assert.ok(
		calls
			.slice(0, calls.indexOf(attempt))
			.some((call) =>
				call.startsWith("deploy.sh prod gate --preflight-pending "),
			),
	);
	assert.match(
		h.receipt().error,
		/DEPLOY_STEP_FAILED: template preflight failed/u,
	);
	assert.doesNotMatch(
		h.kubeCalls(),
		/patch secret production-preflight-results/u,
	);
});

test("Plan fixes the protected tool separately from a published App without an IPC runner", (t) => {
	const h = harness({ acceptance: true, preflightReady: false });
	t.after(h.cleanup);
	assert.equal(
		h.run("plan", { DEPLOY_COMMAND: "deploy" }),
		0,
		h.receipt().error,
	);
	assert.deepEqual(h.receipt().preflightMeasurementKeys, [
		measurementTupleKey(fixtureMeasurementTuple),
	]);
	assert.equal(h.receipt().sourceSha, sourceSha);
	assert.deepEqual(h.receipt().preflightTool, {
		sourceSha: executorSha,
		treeSha: executorTree,
		protocolVersion: 1,
	});
	assert.doesNotMatch(
		h.kubeCalls(),
		/patch secret production-preflight-results/u,
	);
	const artifact = h.uploadAdministratorPlan();
	assert.equal(
		h.run("apply", { ...deployApply, ...artifact, LEGACY_PREFLIGHT_APP: "1" }),
		0,
		h.receipt().error,
	);
	assert.equal(h.receipt().preflight, "measured");
	assert.ok(h.calls().includes("deploy.sh prod preflight"));
});

const evaluationReference = {
	namespace: "agent-infra",
	bindingId: "12345678-1234-4234-8234-123456789012",
	runtimeSecretName: "agent-infra-evaluation-storage",
	enabled: false,
};
const evaluationRuntime =
	JSON.stringify({
		schemaVersion: 1,
		namespace: evaluationReference.namespace,
		bindingId: evaluationReference.bindingId,
		accessKeyId: "eval-" + "0".repeat(32),
		secretAccessKey: "A".repeat(43),
	}) + "\n";
const evaluationDigest = createHash("sha256")
	.update(evaluationRuntime)
	.digest("hex");
const evaluationSourceUid = "12345678-1234-4234-8234-123456789014";

test("the production Plan refuses a declared Eval input when its protected field is missing", (t) => {
	const h = harness();
	t.after(h.cleanup);
	writeFileSync(
		join(h.baseline, "secrets.json"),
		JSON.stringify({
			...JSON.parse(materialManifest),
			evaluationStorageInput: {
				...evaluationReference,
				sha256: evaluationDigest,
			},
		}),
	);
	assert.equal(h.run("plan", { DEPLOY_COMMAND: "deploy" }), 1);
	assert.match(h.receipt().error, /DEPLOY_EVALUATION_INPUT_MISSING/u);
	assertFailureStage(h, "DEPLOY_STAGE_RENDER_INPUTS");
	assert.match(
		h.kubeCalls(),
		/get secret production-deployer -o jsonpath=\{\.metadata\.uid\}.*\{\.data\.evaluation-storage-runtime-v1\}/u,
	);
	assert.doesNotMatch(h.kubeCalls(), /--field-manager=secret-baseline/u);
});

function declareEvaluation(h, enabled = false, reference = {}) {
	writeFileSync(
		join(h.baseline, "secrets.json"),
		JSON.stringify({
			...JSON.parse(materialManifest),
			evaluationStorageInput: {
				...evaluationReference,
				sha256: evaluationDigest,
				enabled,
				...reference,
			},
		}),
	);
	writeFileSync(h.evaluationInputFile, evaluationRuntime);
}

test("production Eval deploy stages the retained Secret and then renders the same bytes for both consumers", (t) => {
	for (const enabled of [false, true]) {
		const h = harness({ evaluationStaged: enabled });
		t.after(h.cleanup);
		declareEvaluation(h, enabled);
		const pendingRender = {
			AGENT_INFRA_PRODUCTION_PENDING_RENDER:
				"/untrusted/production-pending-render.ts",
			EXPECT_PRODUCTION_PENDING_RENDER: join(
				dirname(deployScript),
				"production-pending-render.ts",
			),
		};
		assert.equal(
			h.run("plan", { DEPLOY_COMMAND: "deploy", ...pendingRender }),
			0,
			h.receipt().error,
		);
		const receipt = h.receipt().evaluationStorageInput;
		assert.deepEqual(receipt, {
			...evaluationReference,
			enabled,
			sha256: evaluationDigest,
			sourceUid: evaluationSourceUid,
		});
		const artifact = h.uploadAdministratorPlan();
		assert.equal(
			h.run("apply", { ...deployApply, ...artifact, ...pendingRender }),
			0,
			h.receipt().error,
		);
		assert.deepEqual(h.receipt().evaluationStorageInput, receipt);
		assert.ok(h.calls().includes("deploy.sh prod deploy"));
		const baseline = JSON.parse(readFileSync(h.clusterBaseline));
		const files = JSON.parse(
			gunzipSync(Buffer.from(baseline.data["files.gz"], "base64")),
		);
		assert.deepEqual(
			Object.keys(files).filter((path) => path.includes("evaluation")),
			[],
		);
		assert.doesNotMatch(
			JSON.stringify(files) +
				JSON.stringify(h.receipt()) +
				h.stdout() +
				h.stderr() +
				h.kubeCalls(),
			/AAAAAAAAAAAAAA|test-only-baseline-marker/u,
		);
		const exec = join(h.env().RUNNER_TEMP, "deploy-executor");
		for (const path of [
			join(exec, "preflight-worker.yaml"),
			join(exec, "output.log"),
		])
			assert.ok(
				!readFileSync(path, "utf8").includes(
					Buffer.from(evaluationRuntime).toString("base64"),
				),
				path,
			);
		assert.ok(
			!JSON.stringify(files).includes(
				Buffer.from(evaluationRuntime).toString("base64"),
			),
		);
	}
});

test("production Eval refuses wrong binding, digest, denied or truncated source and missing renderer before writes", (t) => {
	const bindingId = "12345678-1234-4234-8234-123456789013";
	for (const [name, reference, body, env, expected] of [
		[
			"binding",
			{
				sha256: createHash("sha256")
					.update(
						evaluationRuntime.replace(evaluationReference.bindingId, bindingId),
					)
					.digest("hex"),
			},
			evaluationRuntime.replace(evaluationReference.bindingId, bindingId),
			{},
			"INPUT_INVALID",
		],
		[
			"digest",
			{ sha256: "0".repeat(64) },
			evaluationRuntime,
			{},
			"INPUT_INVALID",
		],
		[
			"permission",
			{},
			evaluationRuntime,
			{ EVAL_DENIED: "1" },
			"INPUT_UNAVAILABLE",
		],
		["truncation", {}, evaluationRuntime.slice(0, -2), {}, "INPUT_INVALID"],
		[
			"renderer",
			{},
			evaluationRuntime,
			{ EVAL_IGNORE_RENDERER: "1" },
			"RENDER_INVALID",
		],
		[
			"no staging",
			{ enabled: true },
			evaluationRuntime,
			{},
			"STAGING_MISMATCH",
		],
	]) {
		const h = harness();
		t.after(h.cleanup);
		declareEvaluation(h, false, reference);
		writeFileSync(h.evaluationInputFile, body);
		assert.equal(h.run("plan", { DEPLOY_COMMAND: "deploy", ...env }), 1, name);
		assert.match(
			h.receipt().error,
			new RegExp("DEPLOY_EVALUATION_" + expected),
		);
		assert.doesNotMatch(
			h.stdout() + h.stderr() + JSON.stringify(h.receipt()),
			/sensitive-kubectl-diagnostic|AAAAAAAAAAAAAA/u,
		);
		assert.ok(!existsSync(h.clusterBaseline), name);
	}
});

test("production Eval Apply rejects material drift after Plan and source drift at the first write fence", (t) => {
	const h = harness();
	t.after(h.cleanup);
	declareEvaluation(h);
	assert.equal(
		h.run("plan", { DEPLOY_COMMAND: "deploy" }),
		0,
		h.receipt().error,
	);
	const artifact = h.uploadAdministratorPlan();
	writeFileSync(h.evaluationInputFile, evaluationRuntime.trimEnd());
	assert.equal(h.run("apply", { ...deployApply, ...artifact }), 1);
	assert.match(h.receipt().error, /DEPLOY_EVALUATION_INPUT_INVALID/u);
	assert.ok(!existsSync(h.clusterBaseline));
	writeFileSync(h.evaluationInputFile, evaluationRuntime);
	const planReads = h
		.kubeCalls()
		.match(/evaluation-storage-runtime-v1/gu).length;
	assert.equal(
		h.run("apply", { ...deployApply, ...artifact, EVAL_DRIFT_AT_GATE: "1" }),
		1,
	);
	assert.match(h.receipt().error, /DEPLOY_EVALUATION_INPUT_MOVED/u);
	assert.equal(
		h.kubeCalls().match(/evaluation-storage-runtime-v1/gu).length,
		planReads + 2,
	);
	assert.ok(!existsSync(h.clusterBaseline));
	assert.ok(!h.calls().includes("deploy.sh prod deploy"));
});

test("production Eval rejects both legacy role file layouts before baseline publication", (t) => {
	const h = harness();
	t.after(h.cleanup);
	const roles = ["config/api", `release-config/${sourceSha}/worker`];
	for (const prefix of roles) {
		const path = join(h.baseline, prefix, "evaluation-storage-runtime.json");
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, evaluationRuntime);
		for (const declared of [false, true]) {
			if (declared) declareEvaluation(h);
			for (const phase of ["plan", "apply"]) {
				assert.equal(h.run(phase, deployApply), 1, `${phase}: ${prefix}`);
				assert.match(h.receipt().error, /EVALUATION_LEGACY_MATERIAL/u);
				assert.ok(!existsSync(h.clusterBaseline));
			}
		}
		writeFileSync(join(h.baseline, "secrets.json"), materialManifest);
		rmSync(path);
	}
	assert.doesNotMatch(
		h.kubeCalls(),
		/evaluation-storage-runtime-v1|--field-manager=secret-baseline/u,
	);
});

test("production Eval refuses a legacy staged Secret without the protected declaration", (t) => {
	const h = harness();
	t.after(h.cleanup);
	const path = join(h.baseline, "material", "legacy-runtime");
	writeFileSync(path, evaluationRuntime);
	const original = JSON.parse(materialManifest);
	const baseline = join(h.baseline, "secrets.json");
	writeFileSync(
		baseline,
		JSON.stringify({
			items: {
				...original.items,
				"legacy-storage": {
					keys: { "runtime.json": "material/legacy-runtime" },
				},
			},
		}),
	);
	for (const phase of ["plan", "apply"]) {
		assert.equal(h.run(phase, deployApply), 1);
		assert.match(h.receipt().error, /EVALUATION_LEGACY_MATERIAL/u);
	}
	assert.ok(!existsSync(h.clusterBaseline));
	assert.doesNotMatch(
		h.kubeCalls(),
		/evaluation-storage-runtime-v1|--field-manager=secret-baseline/u,
	);

	writeFileSync(path, '{"type":"unrelated-runtime-settings"}');
	assert.equal(h.run("plan", deployApply), 0, h.receipt().error);
});

test("production Eval rejects a custom staged Secret with truncated material from the actual Helm overlays", (t) => {
	const h = harness();
	t.after(h.cleanup);
	const app = join(h.baseline, "../..");
	const name = "arbitrary-runtime-stage";
	const truncated = Buffer.from(evaluationRuntime.slice(0, -12)).toString(
		"base64",
	);
	const base = join(app, "values-prod.yaml");
	const generic = join(app, "values-generic-chart-prod.yaml");
	const generated = join(h.root, "generated.json");
	writeFileSync(
		base,
		JSON.stringify({
			evaluationStorage: {
				enabled: false,
				bindingId: evaluationReference.bindingId,
			},
		}),
	);
	writeFileSync(
		generic,
		`evaluationStorage:\n  <<: &binding { runtimeSecretName: ${name} }\n`,
	);
	writeFileSync(
		generated,
		JSON.stringify({
			chartSecrets: {
				enabled: true,
				items: { [name]: { data: { "runtime.json": truncated } } },
			},
		}),
	);
	const candidate = execFileSync(
		"helm",
		[
			"template",
			"agent-infra",
			new URL("../deploy/ack/chart", import.meta.url).pathname,
			"-n",
			"agent-infra-helm-history",
			"--kube-version",
			"v1.36.1",
			"-f",
			base,
			"-f",
			generic,
			"-f",
			generated,
			"--set-string",
			"workloadNamespace=agent-infra",
		],
		{ encoding: "utf8" },
	);
	assert.ok(
		parseAllDocuments(candidate).some((doc) => {
			const value = doc.toJS();
			return (
				value?.kind === "Secret" &&
				value.metadata?.name === name &&
				value.data?.["runtime.json"] === truncated
			);
		}),
	);
	writeFileSync(join(h.root, "history-manifest"), candidate);
	const originalBase = readFileSync(base);
	writeFileSync(base, "{}");
	assert.equal(h.run("plan", deployApply), 1);
	assert.match(h.receipt().error, /DEPLOY_EVALUATION_ENVIRONMENT_INVALID/u);
	writeFileSync(base, originalBase);
	writeFileSync(generic, "{}");
	assert.equal(h.run("apply", deployApply), 1);
	assert.match(h.receipt().error, /DEPLOY_EVALUATION_ENVIRONMENT_INVALID/u);
	assert.ok(!existsSync(h.clusterBaseline));
	assert.ok(!h.calls().includes("deploy.sh prod deploy"));
});

test("production Eval refuses an orphaned old runtime file before archiving the candidate baseline", (t) => {
	const h = harness();
	t.after(h.cleanup);
	declareEvaluation(h);
	writeFileSync(
		join(h.baseline, "material", "old-unused-name"),
		evaluationRuntime,
	);
	for (const phase of ["plan", "apply"]) {
		assert.equal(h.run(phase, deployApply), 1);
		assert.match(h.receipt().error, /DEPLOY_EVALUATION_LEGACY_MATERIAL/u);
		assert.ok(!existsSync(h.clusterBaseline));
	}
});

test("production Eval retains baseline path restrictions and rollback reads stored Helm inputs", (t) => {
	const h = harness();
	t.after(h.cleanup);
	declareEvaluation(h);
	const path = join(h.baseline, "secrets.json");
	const manifest = JSON.parse(readFileSync(path));
	manifest.items.example.keys.key = "../../../../evaluation-input";
	writeFileSync(path, JSON.stringify(manifest));
	assert.equal(h.run("plan", { DEPLOY_COMMAND: "deploy" }), 1);
	assert.doesNotMatch(h.kubeCalls(), /evaluation-storage-runtime-v1/u);
	assert.ok(!existsSync(h.clusterBaseline));

	declareEvaluation(h);
	assert.equal(
		h.run("plan", {
			DEPLOY_COMMAND: "rollback",
			DEPLOY_REVISION: "111",
			EVAL_DENIED: "1",
		}),
		0,
		h.receipt().error,
	);
	assert.doesNotMatch(h.kubeCalls(), /evaluation-storage-runtime-v1/u);
	assert.ok(h.calls().includes("managed rollback check 111"));
});

test("production Eval Apply rolls back the stored runtime bytes with the current source unavailable", (t) => {
	const runtime = Buffer.from(
		evaluationRuntime.replace("A".repeat(43), "C".repeat(42) + "A"),
	).toString("base64");
	const manifest = JSON.stringify({
		apiVersion: "v1",
		kind: "Secret",
		metadata: {
			name: evaluationReference.runtimeSecretName,
			namespace: "agent-infra",
		},
		type: "Opaque",
		data: { "runtime.json": runtime },
	});
	const target = { values: {}, manifest };
	const h = harness({
		rollbackHistory: { 111: target, 112: { values: {}, manifest: "" } },
		rollbackReadback: "verbatim",
	});
	t.after(h.cleanup);
	declareEvaluation(h);
	const inputs = {
		DEPLOY_COMMAND: "rollback",
		DEPLOY_REVISION: "111",
		PLANNED_HELM_COMMIT: helmSha,
		APPROVAL_RESULT: "success",
		EVAL_DENIED: "1",
	};
	assert.equal(h.run("plan", inputs), 0, h.receipt().error);
	const planned = h.output().match(/^release_identity=(.+)$/mu)[1];
	assert.equal(
		h.run("apply", { ...inputs, PLANNED_RELEASE: planned }),
		0,
		h.receipt().error,
	);
	assert.equal(h.receipt().revisionAfter, 113);
	assert.equal(
		JSON.parse(readFileSync(join(h.root, "manifest-113.yaml"))).data[
			"runtime.json"
		],
		runtime,
	);
	assert.doesNotMatch(h.kubeCalls(), /evaluation-storage-runtime-v1/u);
});

function cutoverBoundaryFixture(t, records) {
	const h = harness({
		acceptance: true,
		preflightReady: false,
		measurementFails: true,
	});
	t.after(h.cleanup);
	writeFileSync(
		join(h.root, "cache.json"),
		JSON.stringify({
			metadata: { resourceVersion: "1" },
			data: {
				"measurement-attempts.v1.gz": gzipSync(
					JSON.stringify({ schemaVersion: 1, records }),
				).toString("base64"),
			},
		}),
	);
	// The stale v0.1.24 declaration names another executor and tuple; the executor no longer reads it.
	writeFileSync(
		join(
			h.root,
			"fixture",
			"agent-infra",
			"environments",
			"prod",
			"template-preflight-cutover.json",
		),
		JSON.stringify({
			schemaVersion: 1,
			kind: "agent-infra-production-preflight-cutover",
			executorSha: "0".repeat(40),
			boundaryRef: productionPreflightCutoverBoundary,
			evidenceSha256: "e".repeat(64),
			legacyRuns: [],
			measurements: { ["9".repeat(64)]: "no-prior-attempt" },
			unknownRanges: [],
		}),
	);
	return h;
}
const otherRecord = (boundaryRef) => ({
	["1".repeat(64)]: {
		legacy: {
			boundaryRef,
			evidenceSha256: "e".repeat(64),
			outcome: "no-prior-attempt",
		},
	},
});

const ledgerRecords = (h) =>
	JSON.parse(
		gunzipSync(
			Buffer.from(
				h.resultSecret().data["measurement-attempts.v1.gz"],
				"base64",
			),
		),
	).records;
function seedLedger(h, records, schemaVersion = 1) {
	writeFileSync(
		join(h.root, "cache.json"),
		JSON.stringify({
			metadata: { resourceVersion: "1" },
			data: {
				"measurement-attempts.v1.gz": gzipSync(
					JSON.stringify({ schemaVersion, records }),
				).toString("base64"),
			},
		}),
	);
}
const previousAttempt = (run, startedAt, terminal) => ({
	attemptId: `previous-attempt-${run}`,
	startedAt,
	origin: {
		run: String(run),
		attempt: "1",
		planSha256: "1".repeat(64),
		approvalRef: null,
		principalRef: "production-direct-oidc",
		authorizationRevision: "2".repeat(64),
		validationId: `template-validation-previous-${run}`,
		evidenceRef: `run-${run}-attempt-1:ack-preflight-codex-previous`,
	},
	...(terminal && { terminal }),
});

test("a recorded cutover boundary admits an unrecorded measurement without the private declaration", (t) => {
	const h = cutoverBoundaryFixture(
		t,
		otherRecord(productionPreflightCutoverBoundary),
	);
	const seeded = h.resultSecret().data["measurement-attempts.v1.gz"];
	assert.equal(
		h.run("plan", { DEPLOY_COMMAND: "deploy" }),
		0,
		h.receipt().error,
	);
	assert.equal(h.receipt().preflight, "required");
	assert.ok(!("preflightCutoverSha256" in h.receipt()));
	assert.doesNotMatch(
		h.kubeCalls(),
		/patch secret production-preflight-results/u,
	);
	const artifact = h.uploadAdministratorPlan();
	assert.equal(h.run("apply", { ...deployApply, ...artifact }), 1);
	assert.match(
		h.receipt().error,
		/DEPLOY_STEP_FAILED: template preflight failed/u,
	);
	assert.ok(h.calls().includes("deploy.sh prod preflight"));
	// The executor only reads the ledger; the protected tool registers each attempt.
	assert.doesNotMatch(
		h.kubeCalls(),
		/patch secret production-preflight-results/u,
	);
	assert.equal(h.resultSecret().data["measurement-attempts.v1.gz"], seeded);
});

test("without the cutover boundary in the ledger an unrecorded measurement fails the cutover gate", (t) => {
	const h = cutoverBoundaryFixture(t, otherRecord("fixture-cutover"));
	assert.equal(h.run("plan", { DEPLOY_COMMAND: "deploy" }), 1);
	assert.match(h.receipt().error, /DEPLOY_PREFLIGHT_CUTOVER_UNCONFIRMED/u);
	assert.match(
		readFileSync(
			join(h.env().RUNNER_TEMP, "deploy-executor", "output.log"),
			"utf8",
		),
		/Preflight attempt ledger: PREFLIGHT_CUTOVER_BOUNDARY_UNRECORDED/u,
	);
	assert.doesNotMatch(
		h.kubeCalls(),
		/patch secret production-preflight-results/u,
	);
	assert.ok(!h.calls().includes("deploy.sh prod preflight"));
});

test("Apply rejects a different executor tree in the verified native Plan before preflight", (t) => {
	const h = harness({ acceptance: true, preflightReady: false });
	t.after(h.cleanup);
	assert.equal(
		h.run("plan", { DEPLOY_COMMAND: "deploy" }),
		0,
		h.receipt().error,
	);
	const receiptPath = join(h.env().RUNNER_TEMP, "deploy-receipt.json");
	const planned = h.receipt();
	writeFileSync(
		receiptPath,
		JSON.stringify({
			...planned,
			preflightTool: { ...planned.preflightTool, treeSha: "1".repeat(40) },
		}),
	);
	const artifact = h.uploadAdministratorPlan();
	assert.equal(h.run("apply", { ...deployApply, ...artifact }), 1);
	assert.match(h.receipt().error, /DEPLOY_PREFLIGHT_PROTECTION_UNAVAILABLE/u);
	assert.ok(!h.calls().includes("deploy.sh prod preflight"));
	assert.doesNotMatch(
		h.kubeCalls(),
		/patch secret production-preflight-results/u,
	);
});

test("a retained legacy unknown no longer blocks; the next deploy measures the tuple again", (t) => {
	const h = harness({ acceptance: true, preflightReady: false });
	t.after(h.cleanup);
	const key = measurementTupleKey(fixtureMeasurementTuple);
	const legacy = {
		boundaryRef: productionPreflightCutoverBoundary,
		evidenceSha256: "f".repeat(64),
		outcome: "unknown",
	};
	seedLedger(h, {
		...otherRecord(productionPreflightCutoverBoundary),
		[key]: { legacy },
	});
	assert.equal(
		h.run("plan", { DEPLOY_COMMAND: "deploy" }),
		0,
		h.receipt().error,
	);
	assert.equal(h.receipt().preflight, "required");
	const artifact = h.uploadAdministratorPlan();
	assert.equal(
		h.run("apply", { ...deployApply, ...artifact }),
		0,
		h.receipt().error,
	);
	assert.equal(h.receipt().preflight, "measured");
	const record = ledgerRecords(h)[key];
	assert.deepEqual(record.legacy, legacy);
	assert.equal(record.attempts.length, 1);
	assert.equal(record.attempts[0].origin.run, h.receipt().run.id);
	assert.match(record.attempts[0].adoptedArchiveSha256, /^[a-f0-9]{64}$/u);
});

test("earlier failed and unknown attempts are measured again and adopted by the next deploy", (t) => {
	const h = harness({ acceptance: true, preflightReady: false });
	t.after(h.cleanup);
	const key = measurementTupleKey(fixtureMeasurementTuple);
	const startedAt = Date.now() - 60 * 60 * 1000;
	const previous = [
		previousAttempt(90, startedAt, {
			outcome: "failed",
			evidenceSha256: "5".repeat(64),
		}),
		previousAttempt(91, startedAt + 1),
	];
	seedLedger(
		h,
		{
			...otherRecord(productionPreflightCutoverBoundary),
			[key]: { attempts: previous },
		},
		2,
	);
	assert.equal(
		h.run("plan", { DEPLOY_COMMAND: "deploy" }),
		0,
		h.receipt().error,
	);
	assert.equal(h.receipt().preflight, "required");
	const artifact = h.uploadAdministratorPlan();
	assert.equal(
		h.run("apply", { ...deployApply, ...artifact }),
		0,
		h.receipt().error,
	);
	assert.equal(h.receipt().preflight, "measured");
	assert.ok(h.calls().includes("deploy.sh prod deploy"));
	const { attempts } = ledgerRecords(h)[key];
	assert.deepEqual(attempts.slice(0, 2), previous);
	assert.equal(attempts.length, 3);
	assert.equal(attempts[2].terminal.outcome, "passed");
	assert.match(attempts[2].adoptedArchiveSha256, /^[a-f0-9]{64}$/u);
});

test("the attempt limit in 24 hours stops Plan and Apply with a public code until the oldest leaves the window", (t) => {
	const key = measurementTupleKey(fixtureMeasurementTuple);
	const seedAttempts = (h, startedAt, count = measurementAttemptLimit) =>
		seedLedger(
			h,
			{
				...otherRecord(productionPreflightCutoverBoundary),
				[key]: {
					attempts: Array.from({ length: count }, (_, index) =>
						previousAttempt(90 + index, startedAt + 90 + index, {
							outcome: "failed",
						}),
					),
				},
			},
			2,
		);
	const plan = harness({ acceptance: true, preflightReady: false });
	t.after(plan.cleanup);
	const recent = Date.now() - 60 * 60 * 1000;
	seedAttempts(plan, recent, measurementAttemptLimit - 1);
	assert.equal(
		plan.run("plan", { DEPLOY_COMMAND: "deploy" }),
		0,
		plan.receipt().error,
	);
	assert.equal(plan.receipt().preflight, "required");
	seedAttempts(plan, recent);
	assert.equal(plan.run("plan", { DEPLOY_COMMAND: "deploy" }), 1);
	assert.match(plan.receipt().error, /DEPLOY_PREFLIGHT_ATTEMPT_LIMIT/u);
	assertFailureStage(plan, "DEPLOY_STAGE_MEASUREMENT");
	assert.match(plan.summary(), /DEPLOY_PREFLIGHT_ATTEMPT_LIMIT/u);
	assert.doesNotMatch(
		plan.kubeCalls(),
		/patch secret production-preflight-results/u,
	);

	const apply = harness({ acceptance: true, preflightReady: false });
	t.after(apply.cleanup);
	seedAttempts(apply, Date.now() - 25 * 60 * 60 * 1000);
	assert.equal(
		apply.run("plan", { DEPLOY_COMMAND: "deploy" }),
		0,
		apply.receipt().error,
	);
	assert.equal(apply.receipt().preflight, "required");
	seedAttempts(apply, Date.now() - 60 * 60 * 1000);
	const artifact = apply.uploadAdministratorPlan();
	assert.equal(apply.run("apply", { ...deployApply, ...artifact }), 1);
	assert.match(apply.receipt().error, /DEPLOY_PREFLIGHT_ATTEMPT_LIMIT/u);
	assert.ok(!apply.calls().includes("deploy.sh prod preflight"));
	assert.equal(
		existsSync(
			join(
				apply.env().RUNNER_TEMP,
				"deploy-executor",
				"preflight-protection.json",
			),
		),
		false,
	);
});

test("measurement logs keep each named UTF-8 tail apart from the directory budget", (t) => {
	const h = harness({
		acceptance: true,
		preflightReady: false,
		logStorage: true,
	});
	t.after(h.cleanup);
	declareEvaluation(h, false);
	assert.equal(
		h.run("plan", { DEPLOY_COMMAND: "deploy" }),
		0,
		h.receipt().error,
	);
	const artifact = h.uploadAdministratorPlan();
	const root = join(h.env({}).RUNNER_TEMP, "deploy-executor", "measure");
	const nested = join(root, "nested");
	mkdirSync(nested, { recursive: true });
	const paths = [];
	function named(file, content) {
		const path = join(root, `${file}.log`);
		writeFileSync(path, content);
		paths.push(`see ${path}`);
	}
	named("short", `X${"q".repeat(65536)}`);
	named("limit", `Z${"b".repeat(131071)}`);
	named("utf8", "界".repeat(43691));
	named("masked", `${JSON.parse(evaluationRuntime).accessKeyId}tail-private`);
	for (let i = 0; i < 13; i++) named(`named-${i}`, `private-marker-${i}`);
	for (let i = 0; i < 17; i++)
		writeFileSync(join(nested, `${i}.log`), `D${"c".repeat(65536)}`);
	assert.equal(
		h.run("apply", {
			...deployApply,
			...artifact,
			PREFLIGHT_DIAGNOSTIC: [...paths, `run directory: ${root}`].join("\n"),
		}),
		1,
	);
	assert.match(h.receipt().error, /template preflight failed/u);
	const body = gunzipSync(
		Buffer.from(h.logSecret().data["output.log.gz"], "base64"),
	).toString();
	const entries = [
		...body.matchAll(
			/--- measurement log (.+?) \(last (\d+) KiB\) ---\n([\s\S]*?)\n--- end ---/gu,
		),
	];
	const files = new Map(
		entries.map(([, path, , tail]) => [path.split("/").pop(), tail]),
	);
	assert.equal(files.get("short.log")?.length, 65537);
	assert.equal(files.get("short.log")[0], "X");
	assert.equal(files.get("limit.log")?.length, 131072);
	assert.equal(files.get("limit.log")[0], "Z");
	assert.equal(Buffer.byteLength(files.get("utf8.log")), 131070);
	assert.ok(!files.get("utf8.log").includes("�"));
	assert.equal(files.get("masked.log"), "[redacted]tail-private");
	assert.equal(files.get("named-12.log"), "private-marker-12");
	assert.equal(entries.length, 33);
	assert.equal(
		entries.filter(
			([, path, kib, tail]) =>
				path.includes("/nested/") && kib === "64" && tail.length === 65536,
		).length,
		16,
	);
	assert.doesNotMatch(
		JSON.stringify([
			h.stdout(),
			h.stderr(),
			h.receipt(),
			h.output(),
			h.summary(),
		]),
		/tail-private|private-marker|short\.log|named-12\.log|q{32}|界{8}/u,
	);
});

test("measurement logs preserve the named tail when directory logs overflow the Secret budget", (t) => {
	const h = harness({
		acceptance: true,
		preflightReady: false,
		logStorage: true,
	});
	t.after(h.cleanup);
	const root = join(h.env({}).RUNNER_TEMP, "deploy-executor", "measure");
	mkdirSync(root, { recursive: true });
	const named = join(root, "codex.log");
	writeFileSync(named, "private-named-tail");
	for (let i = 0; i < 16; i++)
		writeFileSync(
			join(root, `discovered-${i}.log`),
			randomBytes(48 * 1024).toString("base64"),
		);
	assert.equal(
		h.run("apply", {
			...deployApply,
			PREFLIGHT_DIAGNOSTIC: `run directory: ${root}\nsee ${named}`,
		}),
		1,
	);
	const zipped = Buffer.from(h.logSecret().data["output.log.gz"], "base64");
	assert.ok(zipped.length <= 700 * 1024);
	const text = gunzipSync(zipped).toString();
	const retained = text.match(/discovered-\d+\.log \(last 64 KiB\)/gu) ?? [];
	assert.ok(retained.length > 0 && retained.length < 16);
	assert.equal(text.split("private-named-tail").length, 2);
	assert.doesNotMatch(
		JSON.stringify([
			h.stdout(),
			h.stderr(),
			h.receipt(),
			h.output(),
			h.summary(),
		]),
		/private-named-tail|codex\.log|discovered-/u,
	);
});

test("measurement logs stay protected when the compressed output exceeds the Secret budget", (t) => {
	const h = harness({
		acceptance: true,
		preflightReady: false,
		logStorage: true,
	});
	t.after(h.cleanup);
	const root = join(h.env({}).RUNNER_TEMP, "deploy-executor", "measure");
	mkdirSync(root, { recursive: true });
	const paths = [];
	for (let i = 0; i < 12; i++) {
		const path = join(root, `large-${i}.log`);
		writeFileSync(
			path,
			`${randomBytes(96 * 1024).toString("base64")}private-end-${i}`,
		);
		paths.push(`see ${path}`);
	}
	assert.equal(
		h.run("apply", { ...deployApply, PREFLIGHT_DIAGNOSTIC: paths.join("\n") }),
		1,
	);
	const zipped = Buffer.from(h.logSecret().data["output.log.gz"], "base64");
	assert.ok(zipped.length <= 700 * 1024);
	const text = gunzipSync(zipped).toString();
	assert.match(text, /private-end-11/u);
	assert.equal(text.includes("private-end-0"), false);
	assert.doesNotMatch(
		JSON.stringify([
			h.stdout(),
			h.stderr(),
			h.receipt(),
			h.output(),
			h.summary(),
		]),
		/private-end-|large-11\.log/u,
	);
});

test("a registration that finds the attempt cap reports the same public code as the read before measuring", (t) => {
	const h = harness({ acceptance: true, preflightReady: false });
	t.after(h.cleanup);
	assert.equal(
		h.run("apply", { ...deployApply, LIMIT_AT_REGISTRATION: "1" }),
		1,
	);
	assert.match(h.receipt().error, /^DEPLOY_PREFLIGHT_ATTEMPT_LIMIT: /u);
	assert.match(h.summary(), /DEPLOY_PREFLIGHT_ATTEMPT_LIMIT/u);
	assert.deepEqual(
		h.receipt().steps.find(({ name }) => name === "template preflight")
			.errorCodes,
		["PREFLIGHT_ATTEMPT_LIMIT_REACHED"],
	);
	assert.equal(h.calls().includes("deploy.sh prod deploy"), false);
	assert.doesNotMatch(
		h.kubeCalls(),
		/patch secret production-preflight-results/u,
	);
});

test("a registration cap after three other step codes still reports the attempt limit publicly", (t) => {
	const h = harness({ acceptance: true, preflightReady: false });
	t.after(h.cleanup);
	const earlier = [
		"PORT_FORWARD_FAILED",
		"PREFLIGHT_CLEANUP_FAILED",
		"PREFLIGHT_COMPUTE_DRIFT",
	];
	assert.equal(
		h.run("apply", {
			...deployApply,
			PREFLIGHT_DIAGNOSTIC: [...earlier, "PREFLIGHT_ATTEMPT_LIMIT_REACHED"]
				.map(
					(code) =>
						`template-preflight: ${code}: codex preflight failed; see the private log`,
				)
				.join("\n"),
		}),
		1,
	);
	assert.match(h.receipt().error, /^DEPLOY_PREFLIGHT_ATTEMPT_LIMIT: /u);
	assert.match(h.summary(), /DEPLOY_PREFLIGHT_ATTEMPT_LIMIT/u);
	assert.deepEqual(
		h.receipt().steps.find(({ name }) => name === "template preflight")
			.errorCodes,
		earlier,
	);
	assert.equal(h.calls().includes("deploy.sh prod deploy"), false);
	assert.doesNotMatch(
		h.kubeCalls(),
		/patch secret production-preflight-results/u,
	);
});

test("an Apply that reuses results rejects a ledger format this executor does not know", (t) => {
	const h = harness({ acceptance: true });
	t.after(h.cleanup);
	seedLedger(h, otherRecord(productionPreflightCutoverBoundary), 3);
	const before = h.resultSecret();
	assert.equal(h.run("apply", deployApply), 1);
	assert.match(h.receipt().error, /^DEPLOY_PREFLIGHT_STORE_INVALID: /u);
	assert.notEqual(h.receipt().preflight, "measured");
	assert.ok(!h.calls().includes("deploy.sh prod preflight"));
	assert.equal(h.calls().includes("deploy.sh prod deploy"), false);
	assert.deepEqual(h.resultSecret(), before);
	assert.match(
		readFileSync(
			join(h.env().RUNNER_TEMP, "deploy-executor", "output.log"),
			"utf8",
		),
		/Preflight attempt ledger: PREFLIGHT_ATTEMPT_STORE_INVALID/u,
	);
});

test("a candidate that expires before the first archive write is not adopted", (t) => {
	// The private adoption accepted it; the retained measurement and the full diff then outlasted its validity.
	const validatedAt = Date.now() - 2 * 60 * 60 * 1000;
	const measuredValidation = JSON.stringify({
		schemaVersion: 2,
		kind: "adopted-template-validation",
		candidate: { validatedAt, validUntil: validatedAt + 60 * 60 * 1000 },
		adoption: {
			adoptedAt: validatedAt,
			provenance: { candidateFileSha256: "4".repeat(64) },
		},
	});
	const h = harness({
		acceptance: true,
		capacity: '{"storageSize":"2Gi"}',
		measuredValidation,
	});
	t.after(h.cleanup);
	assert.equal(h.run("apply", deployApply), 1);
	assert.match(h.receipt().error, /^DEPLOY_PREFLIGHT_ADOPTION_UNCONFIRMED: /u);
	assert.equal(h.receipt().preflight, "measured");
	assert.equal(h.calls().includes("deploy.sh prod deploy"), false);
	assert.equal(h.resultSecret().data["results.gz"], undefined);
	for (const attempt of ledgerRecords(h)[
		measurementTupleKey(fixtureMeasurementTuple)
	].attempts) {
		assert.equal(attempt.terminal.outcome, "passed");
		assert.equal(attempt.adoptedArchiveSha256, undefined);
	}
	assert.match(
		readFileSync(
			join(h.env().RUNNER_TEMP, "deploy-executor", "output.log"),
			"utf8",
		),
		/Preflight result adoption: PREFLIGHT_ATTEMPT_CANDIDATE_EXPIRED/u,
	);
});

test("Apply reclaims stale preflight Pods by label before measuring", (t) => {
	const h = harness({ acceptance: true, preflightReady: false });
	t.after(h.cleanup);
	writeFileSync(
		join(h.root, "preflight-pods.json"),
		JSON.stringify({
			kind: "List",
			items: [
				{
					metadata: {
						name: "ack-preflight-codex-ea6c27f5",
						namespace: "agent-infra",
						uid: "stale-preflight-pod",
						labels: {
							"agent-infra.validation-scope": "isolated-template-real-model",
						},
					},
				},
			],
		}),
	);
	assert.equal(
		h.run("plan", { DEPLOY_COMMAND: "deploy" }),
		0,
		h.receipt().error,
	);
	assert.equal(h.receipt().preflightPodReclaim, undefined);
	assert.doesNotMatch(
		h.kubeCalls(),
		/get pods -l agent-infra\.validation-scope/u,
	);
	const artifact = h.uploadAdministratorPlan();
	assert.equal(
		h.run("apply", { ...deployApply, ...artifact }),
		0,
		h.receipt().error,
	);
	assert.deepEqual(h.receipt().preflightPodReclaim, { deleted: 1, failed: 0 });
	assert.match(
		h.summary(),
		/\| Stale preflight Pods \| deleted 1, failed 0 \|/u,
	);
	const [options, preflightCallsBefore] = readFileSync(
		join(h.root, "preflight-pod-deletes"),
		"utf8",
	)
		.trim()
		.split("\n");
	assert.deepEqual(JSON.parse(options), {
		apiVersion: "v1",
		kind: "DeleteOptions",
		preconditions: { uid: "stale-preflight-pod" },
	});
	assert.equal(preflightCallsBefore, "0");
	assert.ok(h.calls().includes("deploy.sh prod preflight"));
});

test("an unavailable stale Pod list is recorded and does not stop the measurement", (t) => {
	const h = harness({ acceptance: true, preflightReady: false });
	t.after(h.cleanup);
	assert.equal(
		h.run("plan", { DEPLOY_COMMAND: "deploy" }),
		0,
		h.receipt().error,
	);
	const artifact = h.uploadAdministratorPlan();
	assert.equal(
		h.run("apply", {
			...deployApply,
			...artifact,
			PREFLIGHT_POD_LIST_UNAVAILABLE: "1",
		}),
		0,
		h.receipt().error,
	);
	assert.equal(h.receipt().preflightPodReclaim, "unavailable");
	assert.equal(h.receipt().preflight, "measured");
	assert.match(h.summary(), /\| Stale preflight Pods \| unavailable \|/u);
	assert.equal(existsSync(join(h.root, "preflight-pod-deletes")), false);
});

test("an ACS capacity archive belongs to the same deployed placement on a later verify", (t) => {
	const manifest = sessionHistorySnapshot("acs").manifest;
	const h = harness({
		verifyInstallation: true,
		acsSession: true,
		preflightArchiveCompute: "acs",
		sessionRecoveryManifest: manifest,
	});
	t.after(h.cleanup);
	assert.equal(
		h.run("plan", {
			DEPLOY_COMMAND: "verify",
			CHECK_ACS_PREFLIGHT_RUNTIME: "1",
		}),
		0,
		h.receipt().error,
	);
	assert.equal(h.receipt().preflight, "reuse");
	const changed = harness({
		preflightArchiveCompute: "acs",
		sessionRecoveryManifest: sessionHistorySnapshot("eci").manifest,
	});
	t.after(changed.cleanup);
	assert.equal(changed.run("plan", { DEPLOY_COMMAND: "verify" }), 1);
	assert.match(changed.receipt().error, /DEPLOY_PREFLIGHT_ARCHIVE_INVALID/u);
});

test("a concurrent Helm change during measurement stops before storing results or deploying", (t) => {
	const h = harness({
		acceptance: true,
		preflightReady: false,
		revisionChangesDuringMeasurement: true,
	});
	t.after(h.cleanup);
	assert.equal(h.run("apply", deployApply), 1);
	assert.match(h.receipt().error, /DEPLOY_RELEASE_MOVED/u);
	assert.doesNotMatch(
		h.kubeCalls(),
		/patch secret production-preflight-results/u,
	);
	assert.equal(
		h.calls().some((call) => call.includes(" prod deploy")),
		false,
	);
});
test("a recreated installation measures all current and retained capacity with the same resources", (t) => {
	const h = harness({ acceptance: true, sameInstallation: false });
	t.after(h.cleanup);
	assert.equal(h.run("apply", deployApply), 0, h.receipt().error);
	assert.ok(
		h.calls().some((call) => call.includes(" prod preflight-retained")),
	);
	assert.ok(h.calls().some((call) => call.endsWith(" prod preflight")));
});

test("verify can recover a rolled-back release when only another revision is stored", (t) => {
	const h = harness({ verifyInstallation: true, acceptance: true });
	t.after(h.cleanup);
	assert.equal(h.run("apply", deployApply), 0, h.receipt().error);
	h.reorderStoreAfterFailedUpgrade(false);
	h.removeRevisionArchive();
	assert.equal(
		h.run("plan", { DEPLOY_COMMAND: "verify" }),
		0,
		h.receipt().error,
	);
	assert.equal(h.receipt().preflight, "import");
});
test("an evicted cluster-only snapshot is recovered from the rolled back Helm revision", (t) => {
	const h = harness({ verifyInstallation: true, acceptance: true });
	t.after(h.cleanup);
	assert.equal(h.run("apply", deployApply), 0, h.receipt().error);
	h.removeGitResults();
	h.reorderStoreAfterFailedUpgrade(false);
	assert.equal(
		h.run("plan", { DEPLOY_COMMAND: "verify" }),
		0,
		h.receipt().error,
	);
	assert.equal(h.receipt().preflight, "reuse");
});
test("#5509 a full gate failure after adoption keeps the adopted measurements and the rerun reuses them", (t) => {
	const capacity = '{"storageSize":"2Gi"}';
	const measuredValidation = '{"measured":"private-fixture"}';
	const h = harness({ acceptance: true, capacity, measuredValidation });
	t.after(h.cleanup);
	assert.equal(
		h.run("plan", { DEPLOY_COMMAND: "deploy" }),
		0,
		h.receipt().error,
	);
	assert.equal(h.receipt().preflight, "required");
	assert.equal(h.run("apply", { ...deployApply, FULL_GATE_FAILURE: "1" }), 1);
	assert.match(h.receipt().error, /DEPLOY_STEP_FAILED: gate failed/u);
	assert.equal(h.receipt().preflight, "measured");
	const failedGate = h
		.receipt()
		.steps.find((step) => step.name === "gate" && step.exitCode !== 0);
	assert.deepEqual(failedGate.errorCodes, [
		"PRODUCTION_PUBLICATION_AUTHORITY_UNAVAILABLE",
	]);
	assert.match(
		h.summary(),
		/\| Step gate \| exit 1, \d+s; error codes: PRODUCTION_PUBLICATION_AUTHORITY_UNAVAILABLE; stage code: DEPLOY_STAGE_GATE \|/u,
	);
	assert.ok(h.calls().includes("deploy.sh prod preflight"));
	assert.ok(h.calls().includes("deploy.sh prod preflight-retained"));
	assert.equal(h.calls().includes("deploy.sh prod deploy"), false);
	assert.match(h.kubeCalls(), /patch secret production-preflight-results/u);
	const resultSecret = h.resultSecret();
	assert.equal(resultSecret.metadata.resourceVersion, "2");
	const [snapshot] = JSON.parse(
		gunzipSync(Buffer.from(resultSecret.data["results.gz"], "base64")),
	);
	assert.equal(snapshot.source, sourceSha);
	assert.equal(
		snapshot.capacity,
		preflightCapacityInputSha256(Buffer.from(capacity)),
	);
	assert.equal(Object.keys(snapshot.files).length, 14);
	for (const key of [
		"api/template-validation-codex.json",
		"worker/execution-capacity-profiles.json",
	])
		assert.equal(
			Buffer.from(snapshot.files[key], "base64").toString(),
			measuredValidation,
		);
	for (const output of [
		h.stdout(),
		h.stderr(),
		JSON.stringify(h.receipt()),
		h.summary(),
	])
		assert.doesNotMatch(output, /private-fixture/u);

	const previousCalls = h.calls().length;
	assert.equal(
		h.run("plan", { DEPLOY_COMMAND: "deploy" }),
		0,
		h.receipt().error,
	);
	assert.equal(h.receipt().preflight, "reuse");
	assert.equal(h.run("apply", deployApply), 0, h.receipt().error);
	assert.equal(h.receipt().preflight, "reuse");
	const retry = h.calls().slice(previousCalls);
	assert.ok(
		retry.some((call) => call.startsWith("deploy.sh prod gate --output")),
	);
	assert.ok(retry.includes("deploy.sh prod diff"));
	assert.ok(retry.includes("deploy.sh prod deploy"));
	assert.ok(
		retry.every((call) => !call.startsWith("deploy.sh prod preflight")),
	);
	assert.deepEqual(h.resultSecret(), resultSecret);
});

test("#5178 a failed step lists its first three output error codes and nothing else", (t) => {
	const h = harness({ acceptance: true });
	t.after(h.cleanup);
	assert.equal(
		h.run("plan", { DEPLOY_COMMAND: "deploy" }),
		0,
		h.receipt().error,
	);
	assert.ok(h.receipt().steps.every((step) => step.exitCode === 0));
	assert.ok(h.receipt().steps.every((step) => step.errorCodes.length === 0));
	const output = [
		"file:///runner/_work/helm/agent-infra/scripts/render-values.mjs:185",
		"if (groups > limit) throw new Error(`CACHE_GROUP_LIMIT_EXCEEDED: ${groups} > ${limit}`);",
		"",
		"Error: CACHE_GROUP_LIMIT_EXCEEDED: 106 > 102 while rendering RENDER_DETAIL_TOKEN for api.internal.example:6443",
		"password=SECRET_VALUE_1 token=ghp_FAKETOKEN user:PASS_WORD@db.internal.example",
		'password="SECRET_VALUE_2" token= SECRET_VALUE_3',
		'{"apiKey": "SECRET_VALUE_4", "credentials": {"token": "SECRET_VALUE_5"}}',
		"token: SECRET_VALUE_6",
		"AGENT_INFRA_CHART_DIR=/tmp/chart CACHE_GROUP_LIMIT_EXCEEDED 10.0.0.12",
		"deploy.sh: P1_RETAINED_BINDING_UNEXPECTED: binding RETAINED_DETAIL_TOKEN on 10.0.0.13",
		"AssertionError [ERR_ASSERTION]: WORKER_NETWORK_CAPACITY_INVALID",
		"FOURTH_CODE_IS_DROPPED",
	].join("\n");
	assert.equal(
		h.run("apply", { ...deployApply, GATE_FAILURE_OUTPUT: output }),
		1,
	);
	const receipt = h.receipt();
	assert.match(
		receipt.error,
		/^DEPLOY_STEP_FAILED: gate failed; see the command output Secret$/u,
	);
	const failed = receipt.steps.find((step) => step.exitCode !== 0);
	assert.equal(failed.name, "gate");
	assert.equal(failed.exitCode, 1);
	assert.deepEqual(failed.errorCodes, [
		"CACHE_GROUP_LIMIT_EXCEEDED",
		"P1_RETAINED_BINDING_UNEXPECTED",
		"WORKER_NETWORK_CAPACITY_INVALID",
	]);
	for (const step of receipt.steps.filter((entry) => entry !== failed)) {
		assert.equal(step.exitCode, 0);
		assert.deepEqual(step.errorCodes, []);
	}
	const codes =
		"error codes: CACHE_GROUP_LIMIT_EXCEEDED, P1_RETAINED_BINDING_UNEXPECTED, WORKER_NETWORK_CAPACITY_INVALID; stage code: DEPLOY_STAGE_GATE";
	assert.match(
		h.stdout(),
		new RegExp(`gate: exit 1 after \\d+s; ${codes}`, "u"),
	);
	assert.match(
		h.summary(),
		new RegExp(`\\| Step gate \\| exit 1, \\d+s; ${codes} \\|`, "u"),
	);
	for (const text of [
		h.stdout(),
		h.stderr(),
		JSON.stringify(receipt),
		h.summary(),
	])
		for (const fragment of [
			"106 > 102",
			"api.internal",
			"RENDER_DETAIL_TOKEN",
			"RETAINED_DETAIL_TOKEN",
			"SECRET_VALUE",
			"ghp_",
			"PASS_WORD",
			"db.internal",
			"10.0.0.1",
			"AGENT_INFRA_CHART_DIR",
			"ERR_ASSERTION",
			"FOURTH",
		])
			assert.ok(!text.includes(fragment), fragment);
});

test("#5178 a failed preflight-manifest lists its error codes and keeps its diagnostic out of every log", (t) => {
	const h = harness();
	t.after(h.cleanup);
	const diagnostic = [
		"Error: CACHE_GROUP_LIMIT_EXCEEDED: 106 > 102 for api.internal.example",
		'password="SECRET_VALUE_1"',
	].join("\n");
	assert.equal(
		h.run("plan", {
			DEPLOY_COMMAND: "deploy",
			MANIFEST_DIAGNOSTIC: diagnostic,
		}),
		1,
	);
	const receipt = h.receipt();
	assert.match(receipt.error, /^DEPLOY_COMMAND_FAILED: /u);
	const failed = receipt.steps.at(-1);
	assert.equal(failed.name, "preflight-manifest");
	assert.equal(failed.stageCode, "DEPLOY_STAGE_RENDER");
	assert.equal(failed.exitCode, 8);
	assert.deepEqual(failed.errorCodes, ["CACHE_GROUP_LIMIT_EXCEEDED"]);
	assert.match(
		h.stdout(),
		/preflight-manifest: exit 8 after \d+s; error codes: CACHE_GROUP_LIMIT_EXCEEDED; stage code: DEPLOY_STAGE_RENDER\n/u,
	);
	assert.match(
		h.summary(),
		/\| Step preflight-manifest \| exit 8, \d+s; error codes: CACHE_GROUP_LIMIT_EXCEEDED; stage code: DEPLOY_STAGE_RENDER \|/u,
	);
	const log = gunzipSync(
		Buffer.from(h.logSecret().data["output.log.gz"], "base64"),
	).toString("utf8");
	for (const text of [
		h.stdout(),
		h.stderr(),
		JSON.stringify(receipt),
		h.summary(),
		log,
	])
		for (const fragment of ["106 > 102", "api.internal", "SECRET_VALUE_1"])
			assert.ok(!text.includes(fragment), fragment);
});

for (const [change, error] of [
	["main", /DEPLOY_HELM_MAIN_MOVED/u],
	["baseline", /DEPLOY_FAILED: unexpected error/u],
	["image", /^DEPLOY_IMAGE_REGISTRY_MISSING: 1 rendered digest/u],
	["evidence", /DEPLOY_PREFLIGHT_INCOMPLETE/u],
]) {
	test(`#4916 ${change} drift after measurement prevents storing results and deploying`, (t) => {
		const h = harness({ acceptance: true, preflightReady: false });
		t.after(h.cleanup);
		assert.equal(
			h.run("apply", { ...deployApply, CHANGE_AFTER_MEASUREMENT: change }),
			1,
		);
		assert.match(h.receipt().error, error);
		if (change === "baseline")
			assert.equal(h.receipt().secretBaseline.readbackVerified, false);
		assert.ok(h.calls().includes("deploy.sh prod preflight"));
		assert.doesNotMatch(
			h.kubeCalls(),
			/patch secret production-preflight-results/u,
		);
		assert.equal(h.calls().includes("deploy.sh prod deploy"), false);
		// The passed attempt stays recorded; without the full diff this run does not adopt it.
		const [attempt] =
			ledgerRecords(h)[measurementTupleKey(fixtureMeasurementTuple)].attempts;
		assert.equal(attempt.terminal.outcome, "passed");
		assert.equal(attempt.adoptedArchiveSha256, undefined);
	});
}

test("#4916 main moving outside production paths after measurement still deploys the planned commit", (t) => {
	const h = harness({ acceptance: true, preflightReady: false });
	t.after(h.cleanup);
	assert.equal(
		h.run("apply", {
			...deployApply,
			CHANGE_AFTER_MEASUREMENT: "main",
			HELM_CHANGED_PATHS: "agent-infra/environments/p3/lane.json",
		}),
		0,
		h.receipt().error,
	);
	assert.ok(h.calls().includes("deploy.sh prod preflight"));
	assert.ok(h.calls().includes("deploy.sh prod deploy"));
	assert.equal(h.receipt().helmCommit, helmSha);
});

test("#4916 a stale measurement patch preserves the concurrent result and stops Apply", (t) => {
	const h = harness({ acceptance: true, preflightReady: false });
	t.after(h.cleanup);
	assert.equal(h.run("apply", { ...deployApply, RESULT_CAS_CONFLICT: "1" }), 1);
	assert.match(h.receipt().error, /DEPLOY_PREFLIGHT_ADOPTION_UNCONFIRMED/u);
	assert.equal(h.receipt().preflight, "measured");
	assert.equal(
		h.kubeCalls().match(/patch secret production-preflight-results/gu)?.length,
		1,
	);
	assert.equal(h.resultSecret().metadata.resourceVersion, "2");
	assert.deepEqual(h.resultSecret().metadata.annotations, {
		writer: "concurrent",
	});
	assert.equal(h.calls().includes("deploy.sh prod deploy"), false);
});

function projectionEvents(h) {
	return readFileSync(join(h.root, "projection-events"), "utf8")
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line));
}

const tupleKeys = (tuples) => tuples.map(measurementTupleKey).sort();

for (const retainedMisses of [0, 1]) {
	test(`#5229 equal capacity JSON binds both groups after the ordinary projection returns ${retainedMisses}`, (t) => {
		const h = harness({
			acceptance: true,
			capacity: "{ }",
			projectionRetainedMisses: retainedMisses,
		});
		t.after(h.cleanup);
		const planExit = h.run("plan", { DEPLOY_COMMAND: "deploy" });
		const projections = projectionEvents(h).filter(
			(event) => event.command === "cache-status",
		);
		assert.equal(projections[0].status.current, true);
		assert.equal(
			projections[0].status.measurementTuples.length,
			retainedMisses,
		);
		assert.notEqual(
			projections[0].status.capacityInputSha256,
			preflightCapacityInputSha256(Buffer.from("{}")),
		);
		assert.deepEqual(JSON.parse("{ }"), JSON.parse("{}"));
		assert.doesNotMatch(
			h.kubeCalls(),
			/(?:patch|create) (?:secret production-preflight-results|job)/u,
		);
		assert.ok(
			!projectionEvents(h).some(
				(event) => event.command === "synthetic-measurement",
			),
		);
		assert.equal(planExit, 0, h.receipt().error);
		const expected = tupleKeys([
			...projectionGroups.current,
			...projectionGroups.retained,
		]);
		const planned = h.receipt();
		const artifact = h.uploadAdministratorPlan();

		const applyExit = h.run("apply", { ...deployApply, ...artifact });
		assert.equal(applyExit, 0, h.receipt().error);
		const scheduled = projectionEvents(h).filter(
			(event) => event.command === "synthetic-measurement",
		);
		assert.deepEqual(
			scheduled.map((event) => event.keys.length),
			[4, 2],
		);
		const events = projectionEvents(h);
		const reads = events.filter(({ command }) => command === "cache-status");
		assert.deepEqual(reads.map(projectionFlags), [
			["0", "0"],
			["1", "1"],
			["0", "0"],
			["1", "1"],
			["0", "0"],
			["0", "0"],
		]);
		assert.deepEqual(
			projectionFlags(events.find(({ command }) => command === "preflight")),
			["", "1"],
		);
		assert.deepEqual(
			projectionFlags(
				events.find(({ command }) => command === "preflight-retained"),
			),
			["", "1"],
		);
		assert.ok(
			events
				.filter(({ command }) =>
					["diff", "deploy", "verify", "gate"].includes(command),
				)
				.every((event) => projectionFlags(event).every((flag) => flag === "")),
		);
		assert.deepEqual(scheduled.flatMap((event) => event.keys).sort(), expected);
		assert.deepEqual(planned.preflightMeasurementKeys, expected);
		assert.deepEqual(h.receipt().preflightMeasurementKeys, expected);
		assert.equal(h.receipt().preflight, "measured");
	});
}

const inheritedProjectionFlags = {
	AGENT_INFRA_PREFLIGHT_FORCE_CURRENT: "1",
	AGENT_INFRA_PREFLIGHT_FORCE_RETAINED: "1",
};
const projectionFlags = ({ forceCurrent, forceRetained }) => [
	forceCurrent,
	forceRetained,
];

for (const { name, options, flags, ordinary, current, retained } of [
	{
		name: "an adoption mismatch with reusable profiles",
		options: { livePreflightMismatch: true, projectionRetainedMisses: 1 },
		flags: ["1", "0"],
		ordinary: 1,
		current: 4,
		retained: 1,
	},
	{
		name: "a retained miss with matching active inputs",
		options: { projectionRetainedMisses: 1 },
		flags: ["0", "0"],
		ordinary: 1,
		current: 0,
		retained: 1,
	},
	{
		name: "no valid cached evidence",
		options: { preflightReady: false, projectionRetainedMisses: 2 },
		flags: ["1", "0"],
		ordinary: 6,
		current: 4,
		retained: 2,
	},
]) {
	test(`#5229 Plan and Apply freeze the actual group for ${name}`, (t) => {
		const h = harness({ acceptance: true, ...options });
		t.after(h.cleanup);
		const tuples = [
			...projectionGroups.current.slice(0, current),
			...projectionGroups.retained.slice(
				projectionGroups.retained.length - retained,
			),
		];
		const expected = tupleKeys(tuples);
		const request = { DEPLOY_COMMAND: "deploy", ...inheritedProjectionFlags };
		assert.equal(h.run("plan", request), 0, h.receipt().error);
		assert.deepEqual(h.receipt().preflightMeasurementKeys, expected);
		const planEvents = projectionEvents(h);
		const projections = planEvents.filter(
			({ command }) => command === "cache-status",
		);
		assert.deepEqual(projections.map(projectionFlags), [["0", "0"], flags]);
		assert.equal(projections[0].status.measurementTuples.length, ordinary);
		assert.equal(
			projections[1].status.measurementTuples.length,
			current + retained,
		);
		assert.ok(
			!planEvents.some(({ command }) => command === "synthetic-measurement"),
		);
		assert.doesNotMatch(
			h.kubeCalls(),
			/(?:patch|create) (?:secret production-preflight-results|job)/u,
		);
		const artifact = h.uploadAdministratorPlan();

		assert.equal(
			h.run("apply", {
				...deployApply,
				...artifact,
				...inheritedProjectionFlags,
			}),
			0,
			h.receipt().error,
		);
		const applyEvents = projectionEvents(h).slice(planEvents.length);
		const attempts = applyEvents.filter(
			({ command }) => command === "synthetic-measurement",
		);
		assert.deepEqual(attempts.flatMap(({ keys }) => keys).sort(), expected);
		assert.deepEqual(h.receipt().preflightMeasurementKeys, expected);
		assert.deepEqual(
			projectionFlags(
				applyEvents.find(({ command }) => command === "preflight-retained"),
			),
			["", "0"],
		);
		assert.ok(
			applyEvents
				.filter(({ command }) =>
					["diff", "deploy", "verify", "gate"].includes(command),
				)
				.every((event) => projectionFlags(event).every((flag) => flag === "")),
		);
	});
}

test("#5229 reuse and verify read ordinary status without round-tripping a measurement projection", (t) => {
	const h = harness({
		verifyInstallation: true,
		acceptance: true,
		projectionRetainedMisses: 0,
	});
	t.after(h.cleanup);
	for (const command of ["deploy", "verify"]) {
		const before = command === "verify" ? projectionEvents(h).length : 0;
		assert.equal(
			h.run("plan", { DEPLOY_COMMAND: command, ...inheritedProjectionFlags }),
			0,
			h.receipt().error,
		);
		assert.equal(h.receipt().preflight, "import");
		assert.equal(h.receipt().preflightMeasurementKeys, undefined);
		const reads = projectionEvents(h)
			.slice(before)
			.filter((event) => event.command === "cache-status");
		assert.deepEqual(reads.map(projectionFlags), [["0", "0"]]);
		assert.equal(reads[0].status.measurementTuples.length, 0);
	}
	assert.ok(
		!projectionEvents(h).some(
			({ command }) => command === "synthetic-measurement",
		),
	);
	assert.doesNotMatch(
		h.kubeCalls(),
		/(?:patch|create) (?:secret production-preflight-results|job)/u,
	);
});

for (const drift of ["capacity", "protocol", "source", "target"]) {
	test(`#5229 Apply rejects projected ${drift} drift before preflight effects`, (t) => {
		const h = harness({
			acceptance: true,
			capacity: "{ }",
			projectionRetainedMisses: 0,
		});
		t.after(h.cleanup);
		assert.equal(
			h.run("plan", { DEPLOY_COMMAND: "deploy" }),
			0,
			h.receipt().error,
		);
		const artifact = h.uploadAdministratorPlan();
		assert.equal(
			h.run("apply", { ...deployApply, ...artifact, PROJECTION_DRIFT: drift }),
			1,
		);
		assert.match(h.receipt().error, /DEPLOY_PREFLIGHT_PROTECTION_UNAVAILABLE/u);
		assert.ok(
			!projectionEvents(h).some(
				({ command }) => command === "synthetic-measurement",
			),
		);
		assert.doesNotMatch(
			h.kubeCalls(),
			/(?:patch|create) (?:secret production-preflight-results|job)/u,
		);
	});
}

test("#5229 a forced retained target with a legacy unknown is measured again", (t) => {
	const h = harness({
		acceptance: true,
		capacity: "{ }",
		projectionRetainedMisses: 0,
	});
	t.after(h.cleanup);
	assert.equal(
		h.run("plan", { DEPLOY_COMMAND: "deploy" }),
		0,
		h.receipt().error,
	);
	const artifact = h.uploadAdministratorPlan();
	const eligibility = fixtureLegacyEligibility(
		...projectionGroups.current,
		...projectionGroups.retained,
	);
	const ledger = JSON.parse(gunzipSync(Buffer.from(eligibility, "base64")));
	const [key] = tupleKeys(projectionGroups.retained);
	ledger.records[key].legacy.outcome = "unknown";
	const attempts = gzipSync(JSON.stringify(ledger)).toString("base64");
	writeFileSync(
		join(h.root, "cache.json"),
		JSON.stringify({
			metadata: { resourceVersion: "1" },
			data: { "measurement-attempts.v1.gz": attempts },
		}),
	);
	assert.equal(
		h.run("apply", { ...deployApply, ...artifact }),
		0,
		h.receipt().error,
	);
	assert.equal(h.receipt().preflight, "measured");
	assert.ok(h.receipt().preflightMeasurementKeys.includes(key));
	assert.ok(
		projectionEvents(h).some(
			({ command, keys }) =>
				command === "synthetic-measurement" && keys.includes(key),
		),
	);
	const record = ledgerRecords(h)[key];
	assert.equal(record.legacy.outcome, "unknown");
	assert.match(record.attempts.at(-1).adoptedArchiveSha256, /^[a-f0-9]{64}$/u);
});

test("full capacity changes remeasure current and retained profiles before final diff and deploy", (t) => {
	const h = harness({ acceptance: true, capacity: '{"storageSize":"2Gi"}' });
	t.after(h.cleanup);
	assert.equal(h.run("plan", { DEPLOY_COMMAND: "deploy" }), 0);
	assert.equal(h.receipt().preflight, "required");
	const planCalls = h.calls().length;
	assert.equal(h.run("apply", deployApply), 0, h.receipt().error);
	const calls = h.calls().slice(planCalls);
	const effects = [
		"deploy.sh prod preflight",
		"deploy.sh prod preflight-retained",
		"deploy.sh prod diff",
		"deploy.sh prod deploy",
		"deploy.sh prod verify",
	];
	assert.deepEqual(
		calls.filter((call) => !call.startsWith("deploy.sh prod gate ")),
		effects,
	);
	const [current, retained, diff, deploy] = effects.map((effect) =>
		calls.indexOf(effect),
	);
	for (const [start, end] of [
		[0, current],
		[current + 1, retained],
		[diff + 1, deploy],
	]) {
		assert.ok(
			calls
				.slice(start, end)
				.some((call) =>
					call.startsWith("deploy.sh prod gate --preflight-pending "),
				),
		);
	}
	assert.ok(
		calls
			.slice(diff + 1, deploy)
			.some((call) => call.startsWith("deploy.sh prod gate --output ")),
	);
	assert.match(h.kubeCalls(), /patch secret production-preflight-results/u);
	assert.equal(h.receipt().preflight, "measured");
	assert.match(
		h.toolCalls(),
		/pnpm install .*--filter @agent-infra\/platform-worker\.\.\./u,
	);
	assert.match(
		h.toolCalls(),
		/^pnpm .*--filter @agent-infra\/agent-runtime\.\.\.(?: --filter [^ ]+)* run build$/mu,
	);
});

test("the production executor selects the mirror for pnpm installs and builds", (t) => {
	const h = harness({ acceptance: true, capacity: '{"storageSize":"2Gi"}' });
	t.after(h.cleanup);
	const probe = { PNPM_REGISTRY_PROBE_PATH: process.env.PATH };
	assert.equal(h.run("plan", { DEPLOY_COMMAND: "deploy", ...probe }), 0);
	assert.equal(
		h.run("apply", { ...deployApply, ...probe }),
		0,
		h.receipt().error,
	);
	const registries = h.toolCalls().match(/^registry .+$/gmu);
	// Both phases build the executor workspace and App source. Apply also builds for measurement.
	assert.deepEqual(
		registries,
		Array(10).fill("registry https://registry.npmmirror.com/"),
	);
});

test("a retained-only miss that cannot be measured stops before storing or deploying", (t) => {
	const h = harness({
		acceptance: true,
		retainedReady: false,
		measurementFails: true,
	});
	t.after(h.cleanup);
	assert.equal(h.run("apply", deployApply), 1);
	const calls = h.calls();
	const attempt = "deploy.sh prod preflight-retained";
	assert.deepEqual(
		calls.filter((call) => !call.startsWith("deploy.sh prod gate ")),
		[attempt],
	);
	assert.ok(
		calls
			.slice(0, calls.indexOf(attempt))
			.some((call) =>
				call.startsWith("deploy.sh prod gate --preflight-pending "),
			),
	);
	assert.match(
		h.receipt().error,
		/DEPLOY_STEP_FAILED: retained capacity preflight failed/u,
	);
	assert.doesNotMatch(
		h.kubeCalls(),
		/patch secret production-preflight-results/u,
	);
});

test("active executions require approval before measuring a changed image", (t) => {
	const h = harness({
		acceptance: true,
		preflightReady: false,
		gateReasons: ["active-executions"],
	});
	t.after(h.cleanup);
	assert.equal(h.run("apply", deployApply), 1);
	assert.deepEqual(
		h.calls().map((call) => call.split(" ")[2]),
		["gate"],
	);
	assert.match(h.receipt().error, /DEPLOY_APPROVAL_REQUIRED/u);
});
test("an unknown production identity fails before reading deployment inputs", (t) => {
	const h = harness();
	t.after(h.cleanup);
	assert.equal(
		h.run("plan", {
			DEPLOY_COMMAND: "status",
			PRODUCTION_DEPLOY_IDENTITY: "other",
			KUBECONFIG: "/untrusted",
		}),
		1,
	);
	assert.match(h.receipt().error, /DEPLOY_CONFIGURATION_INVALID/);
	assert.equal(h.kubeCalls(), "");
	assert.equal(h.receipt().log, undefined);
});

test("apply rejects an identity change or missing plan before contacting Kubernetes", (t) => {
	for (const [planned, current] of [
		["service-account", ""],
		["direct-oidc", "service-account"],
		["", ""],
	]) {
		const h = harness();
		t.after(h.cleanup);
		assert.equal(
			h.run("apply", {
				DEPLOY_COMMAND: "rollback",
				DEPLOY_REVISION: "111",
				PRODUCTION_DEPLOY_IDENTITY: current,
				PLANNED_DEPLOY_IDENTITY: planned,
				KUBECONFIG: "/untrusted",
			}),
			1,
		);
		assert.match(h.receipt().error, /DEPLOY_IDENTITY_CHANGED/);
		assert.equal(h.kubeCalls(), "");
	}
});

const historyLeaf = "chr-00000000-0000-4000-8000-000000000001.jws";
const historyBytes = "e30.e30.YQ";
const historyDigest = createHash("sha256")
	.update(
		`connection-historical-revocation-bundle-v1\0${historyLeaf}\0${historyBytes}\0`,
	)
	.digest("hex");
const historyEnvelope = JSON.stringify({
	schemaVersion: 1,
	files: { [historyLeaf]: historyBytes },
});

function renderHistory(digest = historyDigest) {
	return JSON.stringify({
		apiVersion: "apps/v1",
		kind: "Deployment",
		metadata: { name: "agent-infra-api", namespace: "agent-infra" },
		spec: {
			template: {
				spec: {
					initContainers: [
						{
							name: "connection-historical-receipt-bundle",
							env: [
								{ name: "HISTORICAL_RECEIPT_BUNDLE_DIGEST", value: digest },
							],
						},
					],
					volumes: [
						{
							name: "connection-historical-receipt-source",
							configMap: { name: "fixture-history" },
						},
					],
				},
			},
		},
	});
}

test("production plan binds history material and apply creates the immutable API input once", (t) => {
	const h = harness({
		historyInput: historyEnvelope,
		historyManifest: renderHistory(),
	});
	t.after(h.cleanup);
	assert.equal(
		h.run("plan", { DEPLOY_COMMAND: "deploy" }),
		0,
		h.receipt().error,
	);
	assert.equal(existsSync(h.historyConfigMap), false);
	const planned = h.output().match(/^history_receipt_plan=(.*)$/mu)?.[1];
	assert.match(planned ?? "", /^[a-f0-9]{64}:[a-f0-9]{64}$/u);
	assert.equal(
		h.run("apply", {
			...deployApply,
			PLANNED_HISTORY_RECEIPT: planned,
			HISTORY_CREATE_RESPONSE_LOST: "1",
		}),
		0,
		h.receipt().error,
	);
	assert.deepEqual(JSON.parse(readFileSync(h.historyConfigMap, "utf8")), {
		apiVersion: "v1",
		kind: "ConfigMap",
		metadata: { name: "fixture-history", namespace: "agent-infra" },
		immutable: true,
		data: { [historyLeaf]: historyBytes },
	});
	assert.equal(h.kubeCalls().match(/create -f - -o name/gu)?.length, 1);
	const privateLog = gunzipSync(
		Buffer.from(h.logSecret().data["output.log.gz"], "base64"),
	).toString();
	for (const text of [
		h.stdout(),
		h.stderr(),
		h.summary(),
		JSON.stringify(h.receipt()),
		privateLog,
	]) {
		assert(!text.includes(historyBytes));
		assert(!text.includes(Buffer.from(historyEnvelope).toString("base64")));
	}
});

test("production refuses invalid history references or ordinary inputs before any deployment write", (t) => {
	const api = JSON.parse(renderHistory());
	api.spec.template.spec.volumes.push({
		name: "ordinary",
		configMap: { name: "ordinary-settings", items: [{ key: "settings" }] },
	});
	const manifest = JSON.stringify(api);
	for (const [source, candidate, env] of [
		[undefined, manifest, {}],
		[historyEnvelope, renderHistory("0".repeat(64)), {}],
		[historyEnvelope, manifest, { HISTORY_ORDINARY_MISSING: "1" }],
		[historyEnvelope, manifest, { HISTORY_ORDINARY_NO_KEY: "1" }],
		[historyEnvelope, manifest, { HISTORY_CREATE_DENIED: "1" }],
		[
			historyEnvelope,
			manifest.replace('"namespace":"agent-infra"', '"namespace":"elsewhere"'),
			{},
		],
	]) {
		const h = harness({ historyInput: source, historyManifest: candidate });
		t.after(h.cleanup);
		assert.equal(h.run("plan", { DEPLOY_COMMAND: "deploy", ...env }), 1);
		assert.match(h.receipt().error, /DEPLOY_HISTORY_RECEIPT_INVALID/u);
		assert.doesNotMatch(
			h.kubeCalls(),
			/create -f - -o name|--field-manager=secret-baseline|patch secret production-preflight-results/u,
		);
		assert.doesNotMatch(
			`${h.stdout()}${h.stderr()}${h.summary()}`,
			/e30\.e30\.YQ/u,
		);
	}
});

const publicationTlsVolume = {
	name: "publication-tls",
	secret: {
		secretName: "publication-tls",
		items: [
			{ key: "tls.crt", path: "tls.crt" },
			{ key: "tls.key", path: "tls.key" },
		],
	},
};

test("production rejects missing ordinary keys from the full Helm render before writes", (t) => {
	const helm = spawnSync("/bin/sh", ["-c", "command -v helm"], {
		encoding: "utf8",
	});
	if (helm.status !== 0) return t.skip("requires Helm");
	const variants = [
		{
			volume: publicationTlsVolume,
			get: /get Secret publication-tls/u,
			failures: [{ HISTORY_NO_TLS_CERT: "1" }, { HISTORY_NO_TLS_KEY: "1" }],
		},
		{
			volume: {
				name: "ordinary",
				projected: {
					sources: [
						{
							secret: {
								name: "ordinary-settings",
								items: [{ key: "settings", path: "settings" }],
							},
						},
					],
				},
			},
			get: /get Secret ordinary-settings/u,
			failures: [
				{ HISTORY_ORDINARY_MISSING: "1" },
				{ HISTORY_ORDINARY_NO_KEY: "1" },
			],
		},
	];
	for (const { volume, get, failures } of variants) {
		const h = harness({
			historyInput: historyEnvelope,
			historyManifest: renderHistory(),
			formalHelm: {
				binary: helm.stdout.trim(),
				volume,
				privateRenderer: process.env.HISTORY_TEST_PRIVATE_RENDERER,
			},
		});
		t.after(h.cleanup);
		assert.equal(h.run("plan", { DEPLOY_COMMAND: "deploy" }), 0, h.stderr());
		const planned = h.output().match(/^history_receipt_plan=(.*)$/mu)?.[1];
		assert(planned);
		for (const failure of failures) {
			assert.equal(
				h.run("plan", { DEPLOY_COMMAND: "deploy", ...failure }),
				1,
				h.receipt().error,
			);
			assert.match(h.receipt().error, /DEPLOY_HISTORY_RECEIPT_INVALID/u);
			assertFailureStage(h, "DEPLOY_STAGE_RECOVERY_EVIDENCE");
			assert.equal(
				h.run("apply", {
					...deployApply,
					PLANNED_HISTORY_RECEIPT: planned,
					...failure,
				}),
				1,
				h.receipt().error,
			);
			assert.match(h.receipt().error, /DEPLOY_HISTORY_RECEIPT_INVALID/u);
		}
		assert.match(h.kubeCalls(), get);
		if (volume.name === "publication-tls") {
			for (const [failure, status] of [
				["status", 41],
				["TERM", 143],
				["PIPE", 141],
			]) {
				assert.equal(
					h.run("apply", {
						...deployApply,
						PLANNED_HISTORY_RECEIPT: planned,
						HISTORY_TEST_HELM_FAILURE: failure,
					}),
					1,
				);
				assert.match(h.receipt().error, /DEPLOY_STEP_FAILED/u);
				assert.equal(
					h.receipt().steps.at(-1).exitCode,
					process.env.HISTORY_TEST_PRIVATE_RENDERER ? 2 : status,
				);
			}
		}
		assert.doesNotMatch(
			h.kubeCalls(),
			/create -f - -o name|--field-manager=secret-baseline|patch secret production-preflight-results/u,
		);
		assert.equal(existsSync(h.historyConfigMap), false);
		assert.equal(
			h.run("apply", { ...deployApply, PLANNED_HISTORY_RECEIPT: planned }),
			0,
			h.receipt().error,
		);
		assert.equal(existsSync(h.historyConfigMap), true);
	}
});

test("production checks full Helm dependencies after pending measurements and before final writes", (t) => {
	const helm = spawnSync("/bin/sh", ["-c", "command -v helm"], {
		encoding: "utf8",
	});
	if (helm.status !== 0) return t.skip("requires Helm");
	const h = harness({
		acceptance: true,
		preflightReady: false,
		retainedReady: false,
		measuredValidation: '{"measured":"pending-history-fixture"}',
		historyInput: historyEnvelope,
		historyManifest: renderHistory(),
		formalHelm: {
			binary: helm.stdout.trim(),
			volume: publicationTlsVolume,
			privateRenderer: process.env.HISTORY_TEST_PRIVATE_RENDERER,
		},
	});
	t.after(h.cleanup);
	const missingKey = { HISTORY_NO_TLS_KEY: "1" };
	assert.equal(
		h.run("plan", { DEPLOY_COMMAND: "deploy", ...missingKey }),
		0,
		h.stderr(),
	);
	assert.equal(h.receipt().preflight, "required");
	assert.doesNotMatch(h.kubeCalls(), /get Secret publication-tls/u);
	const planned = h.output().match(/^history_receipt_plan=(.*)$/mu)?.[1];
	assert(planned);

	const apply = {
		...deployApply,
		PLANNED_HISTORY_RECEIPT: planned,
		...missingKey,
	};
	writeFileSync(h.historyMaterial, `${historyEnvelope} `);
	assert.equal(h.run("apply", apply), 1);
	assert.match(h.receipt().error, /DEPLOY_HISTORY_RECEIPT_INVALID/u);
	assert.doesNotMatch(h.kubeCalls(), /--field-manager=secret-baseline/u);
	assert.ok(!h.calls().includes("deploy.sh prod preflight"));

	writeFileSync(h.historyMaterial, historyEnvelope);
	assert.equal(h.run("apply", apply), 1);
	const receipt = h.receipt();
	assert.match(receipt.error, /DEPLOY_HISTORY_RECEIPT_INVALID/u);
	assert.equal(receipt.preflight, "measured");
	assert.equal(receipt.secretBaseline?.readbackVerified, true);
	assert.deepEqual(
		receipt.steps
			.map(({ name }) => name)
			.filter((name) => name === "diff" || name.endsWith("preflight")),
		["template preflight", "retained capacity preflight", "diff"],
	);
	assert.match(
		h.kubeCalls(),
		/--field-manager=secret-baseline[\s\S]*get Secret publication-tls/u,
	);
	assert.doesNotMatch(
		h.kubeCalls(),
		/create -f - -o name|patch secret production-preflight-results/u,
	);
	assert.equal(existsSync(h.historyConfigMap), false);
	assert.ok(!h.calls().includes("deploy.sh prod deploy"));
});

test("production rejects missing projected ordinary Secret and keys", (t) => {
	const api = JSON.parse(renderHistory());
	api.spec.template.spec.volumes.push({
		name: "ordinary",
		projected: {
			sources: [
				{ secret: { name: "ordinary-settings", items: [{ key: "settings" }] } },
			],
		},
	});
	for (const env of [
		{ HISTORY_ORDINARY_MISSING: "1" },
		{ HISTORY_ORDINARY_NO_KEY: "1" },
	]) {
		const h = harness({
			historyInput: historyEnvelope,
			historyManifest: JSON.stringify(api),
		});
		t.after(h.cleanup);
		assert.equal(h.run("plan", { DEPLOY_COMMAND: "deploy", ...env }), 1);
		assert.match(h.receipt().error, /DEPLOY_HISTORY_RECEIPT_INVALID/u);
		assert.match(h.kubeCalls(), /get Secret ordinary-settings/u);
		assert.doesNotMatch(
			h.kubeCalls(),
			/create -f - -o name|--field-manager=secret-baseline|patch secret production-preflight-results/u,
		);
	}
});

test("production apply rejects changed history bytes or moved private main before writes", (t) => {
	const h = harness({
		historyInput: historyEnvelope,
		historyManifest: renderHistory(),
	});
	t.after(h.cleanup);
	assert.equal(
		h.run("plan", { DEPLOY_COMMAND: "deploy" }),
		0,
		h.receipt().error,
	);
	const planned = h.output().match(/^history_receipt_plan=(.*)$/mu)?.[1];
	assert(planned);
	writeFileSync(h.historyMaterial, `${historyEnvelope} `);
	assert.equal(
		h.run("apply", { ...deployApply, PLANNED_HISTORY_RECEIPT: planned }),
		1,
	);
	assert.match(h.receipt().error, /DEPLOY_HISTORY_RECEIPT_INVALID/u);
	writeFileSync(h.historyMaterial, historyEnvelope);
	assert.equal(
		h.run("apply", {
			...deployApply,
			PLANNED_HISTORY_RECEIPT: planned,
			LATEST_ENV_SHA: otherSha,
		}),
		1,
	);
	assert.match(h.receipt().error, /DEPLOY_HELM_MAIN_MOVED/u);
	assert.doesNotMatch(
		h.kubeCalls(),
		/create -f - -o name|--field-manager=secret-baseline|patch secret production-preflight-results/u,
	);
	assert.equal(existsSync(h.historyConfigMap), false);
});

test("production reuses retained historical bytes without re-reading old Secret material", (t) => {
	const h = harness({ historyManifest: renderHistory() });
	t.after(h.cleanup);
	const retained = {
		apiVersion: "v1",
		kind: "ConfigMap",
		metadata: { name: "fixture-history", namespace: "agent-infra" },
		immutable: true,
		data: { [historyLeaf]: historyBytes },
	};
	writeFileSync(
		h.historyConfigMap,
		JSON.stringify({ ...retained, immutable: false }),
	);
	assert.equal(h.run("plan", { DEPLOY_COMMAND: "deploy" }), 1);
	assert.match(h.receipt().error, /DEPLOY_HISTORY_RECEIPT_INVALID/u);
	writeFileSync(h.historyConfigMap, JSON.stringify(retained));
	assert.equal(
		h.run("plan", { DEPLOY_COMMAND: "deploy" }),
		0,
		h.receipt().error,
	);
	const planned = h.output().match(/^history_receipt_plan=(.*:reuse)$/mu)?.[1];
	assert(planned);
	assert.equal(
		h.run("apply", { ...deployApply, PLANNED_HISTORY_RECEIPT: planned }),
		0,
		h.receipt().error,
	);
	assert.doesNotMatch(
		h.kubeCalls(),
		/create -f - -o name|connection-historical-revocation-receipt-bundle-v1/u,
	);
	assert.deepEqual(
		JSON.parse(readFileSync(h.historyConfigMap, "utf8")),
		retained,
	);
});

// biome-ignore lint/suspicious/noUndeclaredEnvVars: This opt-in proof runs directly with node --test outside Turborepo.
const historyReceiptTestImage = process.env.HISTORY_RECEIPT_TEST_IMAGE;
// biome-ignore lint/suspicious/noUndeclaredEnvVars: This opt-in proof runs directly with node --test outside Turborepo.
const historyReceiptTestContext =
	process.env.HISTORY_RECEIPT_TEST_DOCKER_CONTEXT;

test("the exact API image reads the signed bytes produced by protected deploy", {
	skip: !historyReceiptTestImage,
}, async (t) => {
	const image = historyReceiptTestImage;
	const context = historyReceiptTestContext;
	assert.match(image, /^sha256:[a-f0-9]{64}$/u);
	assert(context, "an isolated Docker context must be declared");
	const docker = (args, input) =>
		execFileSync("docker", ["--context", context, ...args], {
			input,
			stdio: ["pipe", "pipe", "pipe"],
			timeout: 30_000,
		});
	const run = (mounts, command, input, root = false) =>
		docker(
			[
				"run",
				"--rm",
				"--network",
				"none",
				"--read-only",
				...(input === undefined ? [] : ["-i"]),
				...(root ? ["--user", "0"] : []),
				...mounts.flatMap((mount) => ["--mount", mount]),
				"--entrypoint",
				"node",
				image,
				...command,
			],
			input,
		);

	const artifacts = [
		"connection-historical-revocation-bundle.mjs",
		"connection-historical-revocation-file.mjs",
	];
	const hashes = run(
		[],
		[
			"-e",
			`
		const fs = require("node:fs");
		const { createHash } = require("node:crypto");
		console.log(JSON.stringify(process.argv.slice(1).map(file =>
			createHash("sha256").update(fs.readFileSync("dist/" + file)).digest("hex")
		)));
	`,
			...artifacts,
		],
	);
	assert.deepEqual(
		JSON.parse(hashes),
		artifacts.map((file) =>
			createHash("sha256")
				.update(
					readFileSync(
						new URL(`../apps/platform-api/dist/${file}`, import.meta.url),
					),
				)
				.digest("hex"),
		),
	);

	const sourceReference = historyLeaf.slice(0, -4);
	const sourceContract = "connection-historical-revocation-v1";
	const publisherId = "fixture-publisher";
	const sourceEnvironment = "fixture-connection";
	const audience = "fixture-platform";
	const kid = "fixture-key";
	const target = {
		connectionAgentId: "example-agent",
		registrationKeyHash: "ab".repeat(32),
		consumerId: "original-consumer",
		clientId: "original-client",
		instanceId: "original-instance",
	};
	const payload = {
		schemaVersion: 1,
		sourceContract,
		sourceReference,
		publisherId,
		sourceEnvironment,
		audience,
		observedAt: "2026-01-01T00:00:00.000Z",
		...target,
		registrationState: "revoked",
		clientState: "revoked",
		instanceState: "revoked",
		uniqueRegistrationBinding: true,
	};
	const { publicKey, privateKey } = generateKeyPairSync("ed25519");
	const encode = (object) =>
		Buffer.from(JSON.stringify(object)).toString("base64url");
	const content = [
		encode({
			typ: "connection-historical-revocation+jws",
			alg: "Ed25519",
			kid,
		}),
		encode(payload),
	].join(".");
	const compact =
		content +
		"." +
		sign(null, Buffer.from(content), privateKey).toString("base64url");
	const digest = createHash("sha256")
		.update("connection-historical-revocation-bundle-v1\0")
		.update(historyLeaf)
		.update("\0")
		.update(compact)
		.update("\0")
		.digest("hex");

	const h = harness({
		historyManifest: renderHistory(digest),
		historyInput: JSON.stringify({
			schemaVersion: 1,
			files: { [historyLeaf]: compact },
		}),
	});
	t.after(h.cleanup);
	assert.equal(
		h.run("plan", { DEPLOY_COMMAND: "deploy" }),
		0,
		h.receipt().error,
	);
	const planned = h.output().match(/^history_receipt_plan=(.*)$/mu)?.[1];
	assert(planned);
	assert.equal(
		h.run("apply", { ...deployApply, PLANNED_HISTORY_RECEIPT: planned }),
		0,
		h.receipt().error,
	);
	const configMap = JSON.parse(readFileSync(h.historyConfigMap, "utf8"));

	const volume = () => {
		const name = `ai-5145-history-${randomBytes(8).toString("hex")}`;
		docker(["volume", "create", name]);
		t.after(() => docker(["volume", "rm", name]));
		return name;
	};
	const projection = volume();
	const output = volume();
	const sourceMount = `type=volume,source=${projection},target=/bundle-source`;
	const destinationMount = `type=volume,source=${output},target=/bundle-output`;
	run(
		[sourceMount, destinationMount],
		[
			"-e",
			`
		const fs = require("node:fs");
		const generation = "..2026_12_04_17_00_00.123456";
		fs.mkdirSync("/bundle-source/" + generation);
		fs.symlinkSync(generation, "/bundle-source/..data");
		for (const [name, body] of Object.entries(JSON.parse(fs.readFileSync(0, "utf8")))) {
			fs.writeFileSync("/bundle-source/" + generation + "/" + name, body);
			fs.symlinkSync("..data/" + name, "/bundle-source/" + name);
		}
		fs.chownSync("/bundle-output", 1000, 1000);
	`,
		],
		JSON.stringify(configMap.data),
		true,
	);
	const init = (expected) =>
		run(
			[`${sourceMount},readonly`, destinationMount],
			[
				`dist/${artifacts[0]}`,
				"materialize",
				"/bundle-source",
				"/bundle-output",
				expected,
			],
		);
	assert.throws(() => init("0".repeat(64)), { status: 1 });
	init(digest);
	const mountedDirectory = "/run/agent-infra/connections/history";
	const bytes = run(
		[
			`type=volume,source=${output},target=${mountedDirectory},volume-subpath=history,readonly`,
		],
		[`dist/${artifacts[1]}`, mountedDirectory, historyLeaf],
	);
	assert(bytes.equals(Buffer.from(compact)));

	const directory = mkdtempSync(
		join(realpathSync(tmpdir()), "ai-5145-verified-"),
	);
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	writeFileSync(join(directory, historyLeaf), bytes);
	const { createConnectionHistoricalRevocationV1 } = await import(
		"../apps/platform-api/src/connection-historical-revocation.ts"
	);
	assert.equal(
		createConnectionHistoricalRevocationV1({ directory }),
		undefined,
	);
	const trust = {
		schemaVersion: 1,
		sourceContract,
		algorithm: "Ed25519",
		approvalRevision: "fixture-approval",
		directory,
		publisherId,
		sourceEnvironment,
		audience,
		keys: [{ kid, jwk: publicKey.export({ format: "jwk" }) }],
	};
	const source = createConnectionHistoricalRevocationV1(trust);
	assert(source);
	assert.equal(
		(await source.read({ sourceReference, target })).sourceReference,
		sourceReference,
	);
	assert.equal(
		await source.read({
			sourceReference,
			target: { ...target, clientId: "other-client" },
		}),
		null,
	);
});

test("regular deployment credentials are read without projecting inactive history material", (t) => {
	const h = harness({ historyInput: "synthetic-history-value" });
	t.after(h.cleanup);
	assert.equal(
		h.run("plan", { DEPLOY_COMMAND: "status" }),
		0,
		h.receipt().error,
	);
	const calls = h
		.kubeCalls()
		.split("\n")
		.filter((line) => line.includes("get secret production-deployer"));
	assert.equal(calls.length, 1);
	assert.match(calls[0], /-o jsonpath=/u);
	for (const key of ["helm-repository", "helm-deploy-key", "known-hosts"])
		assert(calls[0].includes(`.data.${key}}`));
	assert(
		!calls[0].includes("connection-historical-revocation-receipt-bundle-v1"),
	);
});

function statusReadCommands(helmHistoryNamespace, identity) {
	const kubeUser =
		identity === "service-account"
			? "system:serviceaccount:agent-infra-deployer:production-deployer"
			: "direct-oidc";
	const history = `helm history agent-infra -n ${helmHistoryNamespace} --max 10`;
	return [
		`kubectl ${kubeUser} --request-timeout=30s get namespace kube-system -o jsonpath={.metadata.uid}`,
		...(helmHistoryNamespace === "agent-infra" ? [] : [`${history} -o json`]),
		history,
		`kubectl ${kubeUser} --request-timeout=30s -n agent-infra get pods -o wide`,
	];
}

function statusPublicOutput(h) {
	return [
		JSON.stringify(h.receipt()),
		h.summary(),
		h.output(),
		h.stdout(),
		h.stderr(),
	].join("\n");
}

const statusPrivateOutput =
	/status-fixture|SYNTHETIC_PRIVATE_STATUS|10\.0\.1|test-cluster|deploy\.invalid|KEY/u;

test("#5067 production status preserves the pinned reads and stores raw output only in the protected log", (t) => {
	for (const [identity, history] of [
		["", "agent-infra"],
		["service-account", dedicatedHistory],
	]) {
		const h = harness({
			helmHistoryNamespace: history,
			logStorage: identity === "service-account",
		});
		t.after(h.cleanup);
		assert.equal(
			h.run("plan", {
				DEPLOY_COMMAND: "status",
				EXPECT_HISTORY_NAMESPACE: history,
				PRODUCTION_DEPLOY_IDENTITY: identity,
				KUBECONFIG: "/untrusted",
			}),
			0,
			h.receipt().error,
		);
		assert.deepEqual(h.calls(), []);
		assert.deepEqual(h.statusReads(), statusReadCommands(history, identity));
		const receipt = h.receipt();
		assert.equal(receipt.helmCommit, helmSha);
		assert.equal(receipt.sourceSha, sourceSha);
		assert.equal(receipt.revisionBefore, 112);
		assert.equal(receipt.history.at(-1).revision, 112);
		assert.deepEqual(receipt.imageCaches, {
			total: 3,
			phases: { Ready: 1, Creating: 1, Pending: 1 },
		});
		assert.deepEqual(
			receipt.steps.map(({ name, exitCode, errorCodes }) => ({
				name,
				exitCode,
				errorCodes,
			})),
			[{ name: "status", exitCode: 0, errorCodes: [] }],
		);
		assert.deepEqual(receipt.executor, dispatchExecutor);
		assert.equal(receipt.appModules, undefined);
		assert.equal(existsSync(appChart(h)), false);
		assert.equal(receipt.log, "deploy-log-42-1-plan");
		assert.match(h.output(), /^apply=false$/mu);
		assert.match(
			h.output(),
			identity
				? /^deploy_identity=service-account$/mu
				: /^deploy_identity=direct-oidc$/mu,
		);
		assert.doesNotMatch(statusPublicOutput(h), statusPrivateOutput);
		const log = h.logSecret();
		assert.equal(
			log.metadata.namespace,
			identity ? "agent-infra-deploy-logs" : "agent-infra-deployer",
		);
		const protectedOutput = gunzipSync(
			Buffer.from(log.data["output.log.gz"], "base64"),
		).toString();
		assert.match(protectedOutput, /status-fixture-history/u);
		assert.match(
			protectedOutput,
			/status-fixture-pod 10\.0\.1\.7 status-fixture-node\.invalid/u,
		);
	}
});

test("#5067 production status stops at the failed read and reports only fixed failure codes", (t) => {
	const expected = statusReadCommands(dedicatedHistory, "service-account");
	for (const [failure, count, code] of [
		["uid-read", 1, "DEPLOY_STATUS_CLUSTER_UNVERIFIED"],
		["uid-mismatch", 1, "DEPLOY_STATUS_CLUSTER_UNVERIFIED"],
		["guard-read", 2, "DEPLOY_STATUS_HISTORY_UNVERIFIED"],
		["guard-invalid", 2, "DEPLOY_STATUS_HISTORY_UNVERIFIED"],
		["guard-undeployed", 2, "DEPLOY_STATUS_HISTORY_UNVERIFIED"],
		["history", 3, "DEPLOY_STATUS_HISTORY_UNREADABLE"],
		["pods", 4, "DEPLOY_STATUS_PODS_UNREADABLE"],
	]) {
		const h = harness({
			helmHistoryNamespace: dedicatedHistory,
			logStorage: true,
		});
		t.after(h.cleanup);
		assert.equal(
			h.run("plan", {
				DEPLOY_COMMAND: "status",
				PRODUCTION_DEPLOY_IDENTITY: "service-account",
				EXPECT_HISTORY_NAMESPACE: dedicatedHistory,
				STATUS_FAILURE: failure,
			}),
			1,
		);
		assert.deepEqual(h.calls(), []);
		assert.deepEqual(h.statusReads(), expected.slice(0, count), failure);
		assert.match(h.receipt().error, /DEPLOY_STEP_FAILED/u);
		assert.deepEqual(h.receipt().steps.at(-1).errorCodes, [code]);
		assert.equal(h.receipt().steps.at(-1).stageCode, undefined);
		assert.doesNotMatch(
			h.kubeCalls(),
			/get imagecaches|patch secret production-/u,
		);
		assert.doesNotMatch(statusPublicOutput(h), statusPrivateOutput);
		if (["uid-read", "guard-read", "history", "pods"].includes(failure)) {
			const protectedOutput = gunzipSync(
				Buffer.from(h.logSecret().data["output.log.gz"], "base64"),
			).toString();
			assert.match(
				protectedOutput,
				/SYNTHETIC_PRIVATE_STATUS: status-fixture\.invalid/u,
			);
		}
	}
});

test("#5067 production status refuses a missing or blank target UID before status reads", (t) => {
	for (const statusCluster of [
		null,
		{},
		{ kubeSystemUid: "" },
		{ kubeSystemUid: "  " },
		{ kubeSystemUid: 1 },
	]) {
		const h = harness({ statusCluster });
		t.after(h.cleanup);
		assert.equal(h.run("plan", { DEPLOY_COMMAND: "status" }), 1);
		assert.match(h.receipt().error, /DEPLOY_STEP_FAILED/u);
		assert.deepEqual(h.receipt().steps.at(-1).errorCodes, [
			"DEPLOY_STATUS_CLUSTER_UNVERIFIED",
		]);
		assert.deepEqual(h.statusReads(), []);
		assert.deepEqual(h.calls(), []);
	}
});

test("#5067 production status still refuses a selected revision that is no longer deployed", (t) => {
	const h = harness({ helmHistoryNamespace: dedicatedHistory });
	t.after(h.cleanup);
	assert.equal(
		h.run("plan", {
			DEPLOY_COMMAND: "status",
			EXPECT_HISTORY_NAMESPACE: dedicatedHistory,
			STATUS_FAILURE: "revision-moved",
		}),
		1,
	);
	assert.match(h.receipt().error, /DEPLOY_RELEASE_MOVED/u);
	assert.deepEqual(h.statusReads(), statusReadCommands(dedicatedHistory, ""));
	assert.deepEqual(h.calls(), []);
	assert.doesNotMatch(h.kubeCalls(), /get imagecaches/u);
});

test("#4975 the receipt reports deployment repository entries outside the agent-infra/ layout without blocking", (t) => {
	const clean = harness();
	t.after(clean.cleanup);
	const cleanLane = join(clean.root, "fixture", "agent-infra");
	rmSync(join(cleanLane, "scripts"), { recursive: true });
	rmSync(join(cleanLane, "deploy.sh"));
	rmSync(join(cleanLane, ".secrets/prod/config/api/key"));
	assert.equal(clean.run("plan", { DEPLOY_COMMAND: "status" }), 1);
	assert.match(clean.receipt().error, /DEPLOY_ENVIRONMENT_CONTRACT_REQUIRED/u);
	assert.deepEqual(clean.receipt().deploymentRepositoryLayout, []);
	assert.match(clean.summary(), /^\| Deployment repository layout \| ok \|$/mu);

	const h = harness({
		outsideLayout: [
			"agent-infra-ack",
			"agent-infra/environments/oidc-4436",
			"agent-infra/.secrets/oidc-4436",
			"agent-infra/environments/p2",
		],
	});
	t.after(h.cleanup);
	const lane = join(h.root, "fixture", "agent-infra");
	const fixtureFiles = [
		["bin/helper", 0o700],
		["environments/p2/other.ts", 0o600],
		["misc/inner/tools.py", 0o600],
		["runners/install.mjs", 0o600],
		["templates/test.yaml", 0o600],
		["environments/p2/directory-source/approved.py", 0o700],
		[".secrets/prod/config/api/settings.mjs", 0o600],
		[".secrets/prod/config/worker/store.ts", 0o600],
	];
	const marker = "SYNTHETIC_LAYOUT_FILE_CONTENT";
	for (const [name, mode] of fixtureFiles) {
		const file = join(lane, name);
		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(file, marker, { mode });
	}
	const linkTarget = join(h.root, "outside-layout");
	mkdirSync(linkTarget);
	writeFileSync(join(linkTarget, "linked-child.py"), marker);
	symlinkSync(linkTarget, join(lane, "linked"));
	assert.equal(h.run("plan", { DEPLOY_COMMAND: "status" }), 0);
	const receipt = h.receipt();
	assert.equal(receipt.passed, true);
	assert.deepEqual(h.calls(), []);
	const outside = [
		"agent-infra-ack/",
		"agent-infra/.secrets/oidc-4436",
		"agent-infra/.secrets/prod/config/api/key",
		"agent-infra/bin/helper",
		"agent-infra/deploy.sh",
		"agent-infra/environments/oidc-4436",
		"agent-infra/environments/p2/other.ts",
		"agent-infra/linked",
		"agent-infra/misc/inner/tools.py",
		"agent-infra/runners/install.mjs",
		"agent-infra/scripts/deployment-release.mjs",
		"agent-infra/scripts/render-evaluation.mjs",
		"agent-infra/scripts/standard-template-registry-gate.mjs",
		"agent-infra/scripts/template-preflight.mjs",
		"agent-infra/templates/",
	];
	assert.deepEqual(receipt.deploymentRepositoryLayout, outside);
	const summary = h.summary();
	assert.match(summary, /^## Production plan: status passed$/mu);
	const items = outside.map((path) => `<code>${path}</code>`).join("<br>");
	assert.ok(
		summary.includes(
			`| Deployment repository layout | ${outside.length} outside agent-infra/ prod and preview slots (not blocking)<br>${items} |`,
		),
	);
	assert.doesNotMatch(
		JSON.stringify(receipt) + summary,
		/SYNTHETIC_LAYOUT_FILE_CONTENT|linked-child/u,
	);
	assert.match(
		summaryMarkdown({
			schemaVersion: 1,
			kind: "agent-infra-production-deploy",
			phase: "plan",
			deploymentRepositoryLayout: ["agent-infra-a|b<i>/"],
			steps: [],
		}),
		/<code>agent-infra-a&#124;b&#60;i&#62;\/<\/code>/u,
	);
});

test("#4975 the layout check uses entry types, does not follow symlinks and never throws", (t) => {
	const root = mkdtempSync(join(tmpdir(), "deploy-layout-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const outsideCheckout = join(root, "outside");
	mkdirSync(join(outsideCheckout, "private-child"), { recursive: true });
	const repo = join(root, "repo");
	mkdirSync(join(repo, "agent-infra", "environments", "prod"), {
		recursive: true,
	});
	writeFileSync(
		join(repo, "agent-infra", "environments", "p2"),
		"not a directory\n",
	);
	symlinkSync(outsideCheckout, join(repo, "agent-infra", ".secrets"));
	writeFileSync(join(repo, "agent-infra-notes.md"), "file\n");
	const expected = [
		"agent-infra-notes.md",
		"agent-infra/.secrets",
		"agent-infra/environments/p2",
	];
	assert.deepEqual(deploymentRepositoryLayout(repo), expected);
	assert.doesNotMatch(
		JSON.stringify(deploymentRepositoryLayout(repo)),
		/private-child/u,
	);
	rmSync(join(repo, "agent-infra", ".secrets"));
	writeFileSync(join(repo, "agent-infra", ".secrets"), "file\n");
	assert.deepEqual(deploymentRepositoryLayout(repo), expected);
	assert.deepEqual(deploymentRepositoryLayout(join(root, "missing")), [
		". (unreadable)",
	]);
	const secrets = join(repo, "agent-infra", ".secrets");
	rmSync(secrets);
	mkdirSync(join(secrets, "prod"), { recursive: true });
	// Root reads a mode 000 directory, so the unreadable case only holds for other users.
	if (process.getuid?.() === 0) return;
	chmodSync(secrets, 0o000);
	try {
		assert.deepEqual(deploymentRepositoryLayout(repo), [
			"agent-infra-notes.md",
			"agent-infra/.secrets (unreadable)",
			"agent-infra/environments/p2",
		]);
	} finally {
		chmodSync(secrets, 0o700);
	}
});

test("separate log storage retains 30 across locations during the transition", (t) => {
	const h = harness({ acceptance: true, logStorage: true });
	t.after(h.cleanup);
	assert.equal(h.run("plan", { DEPLOY_COMMAND: "accept" }), 0);
	assert.equal(h.receipt().logNamespace, "agent-infra-deploy-logs");
	assert.match(
		h.summary(),
		/Secret agent-infra-deploy-logs\/deploy-log-42-1-plan/u,
	);
	assert.equal(h.logSecret().metadata.namespace, "agent-infra-deploy-logs");
	const deletes = h
		.logCalls()
		.split("\n")
		.filter((line) => line.includes("delete --raw"));
	assert.match(
		h.logCalls(),
		/"preconditions":\{"uid":"test-uid-42","resourceVersion":"77"\}/u,
	);
	assert.deepEqual(deletes, [
		"--request-timeout=30s delete --raw /api/v1/namespaces/agent-infra-deployer/secrets/deploy-log-42-2-plan -f -",
	]);
});

test("a raced log deletion keeps its preconditions and continues pruning older logs", (t) => {
	const h = harness({ acceptance: true, logStorage: true, racedLog: true });
	t.after(h.cleanup);
	assert.equal(h.run("plan", { DEPLOY_COMMAND: "accept" }), 0);
	assert.equal(h.receipt().log, "deploy-log-42-1-plan");
	assert.match(
		h.logCalls(),
		/delete --raw [^\n]*deploy-log-42-2-plan.*"test-uid-42","resourceVersion":"77".*delete --raw [^\n]*deploy-log-41-2-plan.*"test-uid-41","resourceVersion":"3"/su,
	);
	assert.match(h.stdout(), /command output stored; log retention incomplete/u);
	assert.doesNotMatch(h.stdout(), /could not be stored/u);
});

test("reinstall quarantine stops both identities before deployment and preserves earlier logs until recovery", (t) => {
	for (const identity of ["", "service-account"]) {
		const h = harness({ logStorage: true });
		t.after(h.cleanup);
		const env = {
			DEPLOY_COMMAND: "status",
			PRODUCTION_DEPLOY_IDENTITY: identity,
		};
		assert.equal(h.run("plan", env), 0);
		const logged = h.logSecret();
		const calls = h.logCalls();
		const expectedReads = statusReadCommands("agent-infra", identity);
		assert.deepEqual(h.statusReads(), expectedReads);
		h.setLogState("quarantine");
		assert.equal(h.run("plan", env), 1);
		assert.match(h.receipt().error, /DEPLOY_LOG_STORAGE_UNAVAILABLE/u);
		assert.equal(h.receipt().log, undefined);
		assert.deepEqual(h.calls(), []);
		assert.deepEqual(h.logSecret(), logged);
		assert.equal(h.logCalls(), calls);
		assert.deepEqual(h.statusReads(), expectedReads);
		h.setLogState("ready");
		assert.equal(h.run("plan", env), 0);
		assert.equal(h.receipt().logNamespace, "agent-infra-deploy-logs");
		assert.deepEqual(h.statusReads(), [...expectedReads, ...expectedReads]);
	}
});

test("quarantine after the command starts fails the receipt without writing a legacy log", (t) => {
	const h = harness({ logStorage: true });
	t.after(h.cleanup);
	assert.equal(
		h.run("plan", { DEPLOY_COMMAND: "status", QUARANTINE_AFTER_INPUT: "yes" }),
		1,
	);
	assert.match(h.receipt().error, /DEPLOY_LOG_STORAGE_UNAVAILABLE/u);
	assert.equal(h.receipt().log, undefined);
	assert.deepEqual(h.calls(), []);
	assert.deepEqual(h.statusReads(), statusReadCommands("agent-infra", ""));
	assert.throws(h.logSecret, { code: "ENOENT" });
});

test("log permissions alone do not establish ownership and readiness", (t) => {
	const h = harness({ logStorage: true });
	t.after(h.cleanup);
	for (const state of ["quarantine", "foreign", "absent"]) {
		h.setLogState(state);
		assert.equal(
			h.run("plan", {
				DEPLOY_COMMAND: "status",
				PRODUCTION_DEPLOY_IDENTITY: "service-account",
				LOG_LIST_ALLOWED: "yes",
			}),
			1,
		);
		assert.match(h.receipt().error, /DEPLOY_LOG_STORAGE_UNAVAILABLE/u);
	}
	assert.deepEqual(h.calls(), []);
	assert.deepEqual(h.statusReads(), []);
});

test("unconfirmed dedicated log writes fail the receipt after a completed command", (t) => {
	const h = harness({ logStorage: true });
	t.after(h.cleanup);
	assert.equal(
		h.run("plan", { DEPLOY_COMMAND: "status", FAIL_LOG_SAVE: "yes" }),
		1,
	);
	assert.match(h.receipt().error, /DEPLOY_LOG_STORAGE_UNAVAILABLE/u);
	assert.equal(h.receipt().log, undefined);
	assert.deepEqual(h.calls(), []);
	assert.deepEqual(h.statusReads(), statusReadCommands("agent-infra", ""));
});

test("dedicated identity enumerates log Secrets only in its log namespace", (t) => {
	const h = harness({ acceptance: true, logStorage: true });
	t.after(h.cleanup);
	assert.equal(
		h.run("plan", {
			DEPLOY_COMMAND: "accept",
			PRODUCTION_DEPLOY_IDENTITY: "service-account",
		}),
		0,
	);
	assert.equal(h.receipt().logNamespace, "agent-infra-deploy-logs");
	assert.match(h.logCalls(), /-n agent-infra-deploy-logs get secrets/u);
	assert.doesNotMatch(h.logCalls(), /-n agent-infra-deployer |delete --raw/u);
});

test("a helm_commit in main history whose later changes miss production paths is planned and checked out", (t) => {
	const h = harness();
	t.after(h.cleanup);
	assert.equal(
		h.run("plan", {
			DEPLOY_COMMAND: "deploy",
			DEPLOY_HELM_COMMIT: helmSha,
			LATEST_ENV_SHA: otherSha,
			HELM_CHANGED_PATHS:
				"agent-infra/values-p2.yaml agent-infra/runners/x.yaml",
		}),
		0,
		h.receipt().error,
	);
	assert.match(h.output(), new RegExp(`^helm_commit=${helmSha}$`, "mu"));
	assert.equal(h.receipt().helmCommit, helmSha);
});

test("a helm_commit outside main history is refused before deploy.sh runs", (t) => {
	const h = harness();
	t.after(h.cleanup);
	assert.equal(
		h.run("plan", {
			DEPLOY_COMMAND: "deploy",
			DEPLOY_HELM_COMMIT: helmSha,
			LATEST_ENV_SHA: otherSha,
			HELM_OUTSIDE_MAIN: "1",
		}),
		1,
	);
	assert.deepEqual(h.calls(), []);
	assert.match(h.receipt().error, /DEPLOY_HELM_COMMIT_NOT_MAIN/u);
	assert.equal(h.receipt().log, "deploy-log-42-1-plan");
	const output = Buffer.from(h.logSecret().data["output.log.gz"], "base64");
	assert.match(
		gunzipSync(output).toString("utf8"),
		/DEPLOY_HELM_COMMIT_NOT_MAIN/u,
	);
});

test("a helm_commit whose later main changes production paths is refused", (t) => {
	const h = harness();
	t.after(h.cleanup);
	assert.equal(
		h.run("plan", {
			DEPLOY_COMMAND: "deploy",
			DEPLOY_HELM_COMMIT: helmSha,
			LATEST_ENV_SHA: otherSha,
		}),
		1,
	);
	assert.deepEqual(h.calls(), []);
	const { error } = h.receipt();
	assert.match(
		error,
		/DEPLOY_HELM_MAIN_MOVED: main changed 1 production path/u,
	);
	assert.doesNotMatch(error, /values-prod/u);
});

test("a Plan without helm_commit keeps the main it read when main moves during the clone", (t) => {
	const moved = harness();
	t.after(moved.cleanup);
	assert.equal(
		moved.run("plan", { DEPLOY_COMMAND: "deploy", MAIN_MOVES_ON_CLONE: "1" }),
		1,
	);
	assert.deepEqual(moved.calls(), []);
	assert.match(
		moved.receipt().error,
		/DEPLOY_HELM_MAIN_MOVED: main changed 1 production path/u,
	);
	const h = harness();
	t.after(h.cleanup);
	assert.equal(
		h.run("plan", {
			DEPLOY_COMMAND: "deploy",
			MAIN_MOVES_ON_CLONE: "1",
			HELM_CHANGED_PATHS:
				"agent-infra/values-p2.yaml agent-infra/runners/x.yaml",
		}),
		0,
		h.receipt().error,
	);
	assert.match(h.output(), new RegExp(`^helm_commit=${helmSha}$`, "mu"));
	assert.equal(h.receipt().helmCommit, helmSha);
});

test("a Plan checks the commit the clone returned when main moves after the clone", (t) => {
	const moved = harness();
	t.after(moved.cleanup);
	assert.equal(
		moved.run("plan", {
			DEPLOY_COMMAND: "deploy",
			MAIN_MOVES_AFTER_CLONE: "1",
		}),
		1,
	);
	assert.deepEqual(moved.calls(), []);
	assert.match(
		moved.receipt().error,
		/DEPLOY_HELM_MAIN_MOVED: main changed 1 production path/u,
	);
	assert.doesNotMatch(moved.output(), /^helm_commit=/mu);
	const h = harness();
	t.after(h.cleanup);
	assert.equal(
		h.run("plan", {
			DEPLOY_COMMAND: "deploy",
			MAIN_MOVES_AFTER_CLONE: "1",
			HELM_CHANGED_PATHS:
				"agent-infra/values-p2.yaml agent-infra/runners/x.yaml",
		}),
		0,
		h.receipt().error,
	);
	assert.match(h.output(), new RegExp(`^helm_commit=${helmSha}$`, "mu"));
	assert.equal(h.receipt().helmCommit, helmSha);
});

test("deploy plan reports approval reasons from the gate", (t) => {
	const h = harness({ gateReasons: ["migrations-pending"] });
	t.after(h.cleanup);
	assert.equal(h.run("plan", { DEPLOY_COMMAND: "deploy" }), 0);
	assert.deepEqual(
		h.calls().map((call) => call.split(" ").slice(0, 3).join(" ")),
		["deploy.sh prod gate", "deploy.sh prod diff"],
	);
	assert.match(h.output(), /^approval_required=true$/mu);
	assert.match(h.output(), /^approval_reasons=migrations-pending$/mu);
	assert.match(h.output(), /^apply=true$/mu);
	assert.deepEqual(h.receipt().changes, ["Deployment/agent-infra-api changed"]);
});

test("apply refuses to write without the approval the gate needs", (t) => {
	const h = harness({ gateReasons: ["active-executions"] });
	t.after(h.cleanup);
	assert.equal(
		h.run("apply", {
			DEPLOY_COMMAND: "deploy",
			PLANNED_HELM_COMMIT: helmSha,
			PLANNED_REASONS: "",
			APPROVAL_RESULT: "skipped",
		}),
		1,
	);
	assert.deepEqual(
		h.calls().map((call) => call.split(" ")[2]),
		["diff", "gate"],
	);
	assert.match(h.receipt().error, /DEPLOY_APPROVAL_REQUIRED/u);
	assertFailureStage(h, "DEPLOY_STAGE_APPROVAL");
	assert.equal(existsSync(h.clusterBaseline), false);
});

test("apply refuses when main moved after the plan", (t) => {
	const h = harness({ main: otherSha });
	t.after(h.cleanup);
	assert.equal(
		h.run("apply", {
			DEPLOY_COMMAND: "deploy",
			PLANNED_HELM_COMMIT: helmSha,
			APPROVAL_RESULT: "skipped",
		}),
		1,
	);
	assert.deepEqual(h.calls(), []);
	assert.match(
		h.receipt().error,
		/DEPLOY_HELM_MAIN_MOVED: main changed 1 production path/u,
	);
});

test("apply deploys the planned commit when main moved outside production paths", (t) => {
	const h = harness({ acceptance: true });
	t.after(h.cleanup);
	assert.equal(
		h.run("apply", {
			...deployApply,
			LATEST_ENV_SHA: otherSha,
			HELM_CHANGED_PATHS:
				"agent-infra/values-p2.yaml agent-infra/runners/x.yaml",
		}),
		0,
		h.receipt().error,
	);
	assert.ok(h.calls().includes("deploy.sh prod deploy"));
	assert.equal(h.receipt().helmCommit, helmSha);
});

for (const [changed, allowed] of [
	["agent-infra/values-p2.yaml other/service.yaml", true],
	["agent-infra/values-prod.yaml", false],
]) {
	test(`nested deploy gate rechecks a late change to ${changed}`, (t) => {
		const h = harness({ acceptance: true });
		t.after(h.cleanup);
		for (const file of [
			"production-deployment-inputs.ts",
			"deployment-repository-history.ts",
		])
			copyFileSync(
				join(dirname(deployScript), file),
				join(h.env().GITHUB_WORKSPACE, "deploy/ack", file),
			);
		const status = h.run("apply", {
			...deployApply,
			GITHUB_REPOSITORY: "AgoraIO-Extensions/agent-infra",
			GITHUB_REF_PROTECTED: "true",
			NESTED_MAIN_MOVE: "1",
			HELM_CHANGED_PATHS: changed,
		});
		assert.ok(h.calls().includes("deploy.sh prod deploy"));
		assert.equal(h.receipt().helmCommit, helmSha);
		const step = h.receipt().steps.find((step) => step.name === "deploy");
		assert.deepEqual(
			step.errorCodes,
			allowed ? [] : ["DEPLOY_HELM_MAIN_MOVED"],
		);
		assert.equal(status, allowed ? 0 : 1, h.receipt().error);
		if (allowed)
			assert.equal(JSON.parse(h.deployedRelease()).environmentCommit, helmSha);
	});
}

test("rollback binds its approved starting revision and target through managed Apply", (t) => {
	const h = harness();
	t.after(h.cleanup);
	const inputs = {
		DEPLOY_COMMAND: "rollback",
		DEPLOY_REVISION: "111",
		PLANNED_HELM_COMMIT: helmSha,
	};
	assert.equal(h.run("plan", inputs), 0, JSON.stringify(h.receipt()));
	const identity = h.output().match(/^release_identity=([a-f0-9]{64})$/mu)[1];
	const planned = { ...inputs, PLANNED_RELEASE: identity };
	assert.equal(h.run("apply", { ...planned, APPROVAL_RESULT: "skipped" }), 1);
	assert.equal(
		h.run("apply", {
			...planned,
			APPROVAL_RESULT: "success",
			DEPLOY_REVISION: "110",
		}),
		1,
	);
	assert.match(h.receipt().error, /DEPLOY_RELEASE_MOVED/u);
	const moved = harness({ settled: false });
	t.after(moved.cleanup);
	assert.equal(
		moved.run("apply", { ...planned, APPROVAL_RESULT: "success" }),
		1,
	);
	assert.match(moved.receipt().error, /DEPLOY_RELEASE_MOVED/u);
	assert.deepEqual(moved.calls(), []);
	assert.deepEqual(h.calls(), ["managed rollback check 111"]);
	assert.equal(h.run("apply", { ...planned, APPROVAL_RESULT: "success" }), 0);
	assert.deepEqual(h.calls(), [
		"managed rollback check 111",
		"helm rollback 111",
	]);
	assert.match(h.summary(), /revert the deployment repository commits/u);
});

test("managed rollback Plan rejects affected targets before any write", async (t) => {
	for (const [failure, code, events] of [
		["uid-exit", "CLUSTER_UNVERIFIED", []],
		["uid-mismatch", "CLUSTER_UNVERIFIED", []],
		["namespace-mismatch", "INSTALLATION_UNVERIFIED", []],
		["invalid-installation", "INSTALLATION_UNVERIFIED", []],
		["missing-target", "TARGET_NOT_RETAINED", []],
		["protected-host", "PRODUCTION_HOST_LOST", []],
		["network", "NETWORK_REJECTED", ["network"]],
		["rollback-check", "AGENT_CHECK_FAILED", ["network", "rollback-check"]],
	]) {
		await t.test(failure, (tt) => {
			const h = harness();
			tt.after(h.cleanup);
			assert.equal(
				h.run("plan", {
					DEPLOY_COMMAND: "rollback",
					DEPLOY_REVISION: "111",
					ROLLBACK_CASE: failure,
				}),
				1,
				JSON.stringify(h.receipt()),
			);
			assert.deepEqual(h.rollbackEvents(), events);
			const step = h
				.receipt()
				.steps.find(({ name }) => name === "rollback check");
			assert.ok(
				step.errorCodes.includes(`DEPLOY_ROLLBACK_${code}`),
				JSON.stringify(step),
			);
			assert.equal(step.exitCode, failure === "rollback-check" ? 1 : 2);
			if (failure === "rollback-check")
				assert.ok(step.errorCodes.includes("SINGLE_AGENT_RELEASE_HELM_FAILED"));
			assert.doesNotMatch(
				statusPublicOutput(h),
				/private-network-fixture|unbound-namespace/u,
			);
		});
	}
});

test("managed rollback Apply rejects source and Helm drift and does not replay a lost Helm response", async (t) => {
	const request = {
		DEPLOY_COMMAND: "rollback",
		DEPLOY_REVISION: "111",
		PLANNED_HELM_COMMIT: helmSha,
	};
	const plan = harness();
	t.after(plan.cleanup);
	assert.equal(plan.run("plan", request), 0, JSON.stringify(plan.receipt()));
	assert.deepEqual(plan.rollbackEvents(), ["network", "rollback-check"]);
	const apply = {
		...request,
		APPROVAL_RESULT: "success",
		PLANNED_RELEASE: plan.output().match(/^release_identity=(.+)$/mu)[1],
	};
	const unpinned = harness();
	t.after(unpinned.cleanup);
	assert.equal(unpinned.run("apply", { ...apply, PLANNED_HELM_COMMIT: "" }), 1);
	assert.match(unpinned.receipt().error, /DEPLOY_HELM_MAIN_MOVED/u);
	assert.deepEqual(unpinned.rollbackEvents(), []);

	for (const [failure, code, events, exitCode, revision] of [
		[
			"moved-at-check",
			"APPROVED_REVISION_CHANGED",
			["network", "rollback-check"],
			2,
			112,
		],
		[
			"late-main",
			"APPROVAL_CHANGED",
			["network", "rollback-check", "approval 112"],
			2,
			112,
		],
		[
			"rollback",
			"AGENT_REVOKE_FAILED",
			["network", "rollback-check", "approval 112", "rollback"],
			1,
			112,
		],
		[
			"lost-helm-reply",
			"HELM_FAILED",
			["network", "rollback-check", "approval 112", "rollback", "helm-write"],
			41,
			113,
		],
	]) {
		await t.test(failure, (tt) => {
			const h = harness();
			tt.after(h.cleanup);
			assert.equal(
				h.run("apply", { ...apply, ROLLBACK_CASE: failure }),
				1,
				JSON.stringify(h.receipt()),
			);
			assert.deepEqual(h.rollbackEvents(), events);
			const receipt = h.receipt();
			const step = receipt.steps.find(({ name }) => name === "rollback");
			assert.ok(
				step.errorCodes.includes(`DEPLOY_ROLLBACK_${code}`),
				JSON.stringify(step),
			);
			assert.equal(step.exitCode, exitCode);
			assert.equal(receipt.revisionAfter, revision);
			assert.doesNotMatch(statusPublicOutput(h), /private-helm-fixture/u);
		});
	}
});

test("managed rollback keeps split Helm history and passes the artifact descriptor only to network checks", (t) => {
	const publication = Buffer.from(
		JSON.stringify({ enabled: false, clusterTLS: { deployerPort: true } }),
	).toString("base64");
	const target = {
		values: {},
		manifest: `kind: Deployment\nmetadata:\n  annotations:\n    agent-infra.agora.io/template-publication-config: "${publication}"\n`,
	};
	const h = harness({
		helmHistoryNamespace: dedicatedHistory,
		logStorage: true,
		rollbackHistory: { 111: target, 112: { values: {}, manifest: "" } },
	});
	t.after(h.cleanup);
	const request = {
		DEPLOY_COMMAND: "rollback",
		DEPLOY_REVISION: "111",
		PLANNED_HELM_COMMIT: helmSha,
		PRODUCTION_DEPLOY_IDENTITY: "service-account",
		PLANNED_DEPLOY_IDENTITY: "service-account",
		EXPECT_HISTORY_NAMESPACE: dedicatedHistory,
		ROLLBACK_CASE: "artifact",
		ACTIONS_RESULTS_URL: "https://artifact-fixture.invalid/",
		ACTIONS_RUNTIME_TOKEN: "synthetic-rollback-artifact",
	};
	assert.equal(h.run("plan", request), 0, JSON.stringify(h.receipt()));
	assert.deepEqual(h.rollbackEvents(), ["network", "rollback-check"]);
	const planned = h.output().match(/^release_identity=(.+)$/mu)[1];
	assert.equal(
		h.run("apply", {
			...request,
			PLANNED_RELEASE: planned,
			APPROVAL_RESULT: "success",
		}),
		0,
		JSON.stringify(h.receipt()),
	);
	assert.deepEqual(h.rollbackEvents(), [
		"network",
		"rollback-check",
		"network",
		"rollback-check",
		"approval 112",
		"rollback",
		"helm-write",
		"helm-test",
	]);
	assert.deepEqual(h.calls(), [
		"managed rollback check 111",
		"helm rollback 111",
	]);
	assert.equal(h.receipt().revisionAfter, 113);
	assert.doesNotMatch(statusPublicOutput(h), /synthetic-rollback-artifact/u);
});

test("#5068 managed rollback binds both Single Agent phases to the original target and private SQL", async (t) => {
	const sql = readFileSync(
		new URL(
			"../deploy/ack/operator/single-agent-release-compat.sql",
			import.meta.url,
		),
	);
	const sqlEvidence = `sql ${sql.length} ${createHash("sha256").update(sql).digest("hex")}`;
	for (const [failure, code] of [
		["ordinary", ""],
		["split", ""],
		["agent-unknown", "DEPLOY_ROLLBACK_AGENT_REVOKE_FAILED"],
		["agent-legacy", "DEPLOY_ROLLBACK_AGENT_CHECK_FAILED"],
		["approval", "DEPLOY_ROLLBACK_APPROVAL_CHANGED"],
		["agent-kube-edited", "DEPLOY_ROLLBACK_PRODUCTION_KUBECONFIG_UNVERIFIED"],
		["agent-kube-replaced", "DEPLOY_ROLLBACK_PRODUCTION_KUBECONFIG_UNVERIFIED"],
		["agent-source-replaced", "DEPLOY_ROLLBACK_PRODUCTION_EXECUTOR_UNVERIFIED"],
		["agent-sql-edited", "DEPLOY_ROLLBACK_PRODUCTION_EXECUTOR_UNVERIFIED"],
		["agent-joint-source", "DEPLOY_ROLLBACK_PRODUCTION_EXECUTOR_UNVERIFIED"],
		[
			"agent-material-replaced",
			"DEPLOY_ROLLBACK_PRODUCTION_EXECUTOR_UNVERIFIED",
		],
		["agent-current-failed", "DEPLOY_ROLLBACK_APPROVED_REVISION_CHANGED"],
		["agent-target-failed", "DEPLOY_ROLLBACK_TARGET_STATUS_INVALID"],
		["agent-target-lost", "DEPLOY_ROLLBACK_TARGET_NOT_RETAINED"],
	]) {
		await t.test(failure, (tt) => {
			const split = failure === "split";
			const history = split ? dedicatedHistory : "agent-infra";
			const h = harness({ helmHistoryNamespace: history, logStorage: true });
			tt.after(h.cleanup);
			const root = join(h.root, "fixture/agent-infra");
			writeFileSync(
				join(root, ".secrets/prod/material/platform-database-url"),
				`${rollbackDatabaseUrl}\n`,
				{ mode: 0o600 },
			);
			writeFileSync(
				join(root, "values-generic-chart-prod.yaml"),
				JSON.stringify({ postgres: { adminUser: "fixture_admin" } }),
			);
			const request = {
				DEPLOY_COMMAND: "rollback",
				DEPLOY_REVISION: "111",
				PLANNED_HELM_COMMIT: helmSha,
				EXPECT_HISTORY_NAMESPACE: history,
				TEST_ROLLBACK_MANAGED_AGENT: "1",
			};
			const legacy = failure === "agent-legacy";
			assert.equal(
				h.run("plan", {
					...request,
					...(legacy && { ROLLBACK_CASE: failure }),
				}),
				Number(legacy),
				h.receipt().error,
			);
			assert.deepEqual(h.rollbackEvents(), ["network", "rollback-check"]);
			assert.deepEqual(
				h.rollbackAgentTransport(),
				legacy ? ["values-111"] : ["values-111", "values-112"],
			);
			if (legacy) {
				assert.deepEqual(h.receipt().steps.at(-1).errorCodes, [
					code,
					"SINGLE_AGENT_RELEASE_LEGACY_BINDING",
				]);
				assert.doesNotMatch(h.output(), /^apply=/mu);
				return;
			}
			const planned = h.output().match(/^release_identity=(.+)$/mu)[1];
			const apply = h.run("apply", {
				...request,
				ROLLBACK_CASE: failure,
				PLANNED_RELEASE: planned,
				APPROVAL_RESULT: "success",
			});
			assert.equal(
				apply,
				Number(Boolean(code)),
				`${h.receipt().error}\n${JSON.stringify(h.receipt().steps)}`,
			);
			const events = h.rollbackEvents();
			assert.deepEqual(events.slice(0, 5), [
				"network",
				"rollback-check",
				"network",
				"rollback-check",
				"approval 112",
			]);
			assert.ok(!events.includes("old-single-agent"));
			const wrote = !code || failure === "agent-unknown";
			assert.deepEqual(
				h.rollbackAgentTransport().filter((row) => row.startsWith("sql ")),
				wrote ? [sqlEvidence] : [],
			);
			assert.equal(
				events.filter((event) => event === "revoke").length,
				Number(wrote),
			);
			if (wrote)
				assert.ok(events.indexOf("revoke") > events.indexOf("approval 112"));
			if (!code) {
				assert.deepEqual(events.slice(5), [
					"rollback",
					"revoke",
					"helm-write",
					"helm-test",
				]);
				assert.equal(h.receipt().revisionAfter, 113);
			} else {
				const step = h.receipt().steps.find(({ name }) => name === "rollback");
				assert.ok(step.errorCodes.includes(code), JSON.stringify(step));
				assert.deepEqual(
					events.filter((event) => event.startsWith("helm-")),
					[],
				);
				assert.equal(
					h.receipt().revisionAfter,
					failure.startsWith("agent-kube-") ? undefined : 112,
				);
				if (failure.startsWith("agent-") && failure !== "agent-unknown")
					assert.ok(events.includes(failure));
			}
			const log = readFileSync(
				join(h.env().RUNNER_TEMP, "deploy-executor/output.log"),
				"utf8",
			);
			assert.doesNotMatch(
				statusPublicOutput(h) + log,
				/rollback-agent-private|synthetic-rollback-password|fixture_admin|release_record=null/u,
			);
		});
	}
});

test("#5068 managed rollback seals database inputs for historical revisions with both Agent declarations", async (t) => {
	const sql = readFileSync(
		new URL(
			"../deploy/ack/operator/single-agent-release-compat.sql",
			import.meta.url,
		),
	);
	const sqlEvidence = `sql ${sql.length} ${createHash("sha256").update(sql).digest("hex")}`;
	for (const history of ["agent-infra", dedicatedHistory]) {
		for (const [binding, drift] of [
			["dual-current", ""],
			["dual-current", "agent-material-replaced"],
			["dual-current", "agent-values-replaced"],
			["dual-prior", ""],
			["dual-prior", "agent-material-replaced"],
			["dual-prior", "agent-values-replaced"],
			["legacy-target", ""],
		]) {
			await t.test(`${history} ${binding} ${drift || "stable"}`, (tt) => {
				const prior = binding === "dual-prior";
				const latest = prior ? 113 : 112;
				const release = sessionHistorySnapshot("eci", {
					retainBoth: false,
					providers: ["eci"],
				});
				const h = harness({
					helmHistoryNamespace: history,
					logStorage: true,
					...(prior && {
						rollbackReadback: "mounted",
						rollbackHistory: {
							111: release,
							112: release,
							113: { ...release, status: "failed" },
						},
					}),
				});
				tt.after(h.cleanup);
				const root = join(h.root, "fixture/agent-infra");
				writeFileSync(
					join(root, ".secrets/prod/material/platform-database-url"),
					`${rollbackDatabaseUrl}\n`,
					{ mode: 0o600 },
				);
				writeFileSync(
					join(root, "values-generic-chart-prod.yaml"),
					JSON.stringify({ postgres: { adminUser: "fixture_admin" } }),
				);
				const request = {
					DEPLOY_COMMAND: "rollback",
					DEPLOY_REVISION: "111",
					PLANNED_HELM_COMMIT: helmSha,
					EXPECT_HISTORY_NAMESPACE: history,
					TEST_ROLLBACK_MANAGED_AGENT: binding,
				};
				const legacy = binding === "legacy-target";
				assert.equal(h.run("plan", request), Number(legacy), h.receipt().error);
				assert.deepEqual(h.rollbackEvents(), ["network", "rollback-check"]);
				assert.deepEqual(
					h.rollbackAgentTransport(),
					legacy
						? ["values-111"]
						: prior
							? ["values-111", "values-113", "values-112"]
							: ["values-111", "values-112"],
				);
				if (legacy) {
					assert.deepEqual(h.receipt().steps.at(-1).errorCodes, [
						"DEPLOY_ROLLBACK_AGENT_CHECK_FAILED",
						"SINGLE_AGENT_RELEASE_LEGACY_BINDING",
					]);
					assert.doesNotMatch(h.output(), /^apply=/mu);
					return;
				}
				const planned = h.output().match(/^release_identity=(.+)$/mu)[1];
				assert.equal(
					h.run("apply", {
						...request,
						ROLLBACK_CASE: drift,
						PLANNED_RELEASE: planned,
						APPROVAL_RESULT: "success",
					}),
					Number(Boolean(drift)),
					h.receipt().error,
				);
				const approved = [
					"network",
					"rollback-check",
					"network",
					"rollback-check",
					`approval ${latest}`,
				];
				assert.deepEqual(h.rollbackEvents(), [
					...approved,
					...(drift
						? [drift]
						: ["rollback", "revoke", "helm-write", "helm-test"]),
				]);
				assert.deepEqual(
					h.rollbackAgentTransport().filter((row) => row.startsWith("sql ")),
					drift ? [] : [sqlEvidence],
				);
				assert.equal(h.receipt().revisionAfter, drift ? latest : latest + 1);
				if (drift)
					assert.deepEqual(
						h.receipt().steps.find(({ name }) => name === "rollback")
							.errorCodes,
						["DEPLOY_ROLLBACK_PRODUCTION_EXECUTOR_UNVERIFIED"],
					);
				assert.doesNotMatch(
					statusPublicOutput(h),
					/rollback-agent-private|synthetic-rollback-password|fixture_admin|release_record=null/u,
				);
			});
		}
	}
});

function sessionHistorySnapshot(
	compute,
	{
		retainBoth = true,
		manageAdmissionPolicy = true,
		agentCompute = "eci",
		providers = ["eci", "acs"],
		observedAt = 10,
		expired = false,
		appSource = sourceSha,
		version,
		releaseRun = 123,
		workerDigest,
		codexDigest,
		retained = [],
		eciOnlyRetained = [],
		retainedNative = [],
		retainedPi = [],
		carried = [],
		withRetainedMeasurements = false,
		sdkWritePhase,
		sdkWriteApprovals,
		additionalWorkerDigests = [],
		wrapCapacityReceipt = (receipt) => receipt,
	} = {},
) {
	const manifests = releaseManifests();
	for (const manifest of Object.values(manifests))
		manifest.commitSha = appSource;
	if (workerDigest)
		manifests["platform-amd64"].images.platformWorker.digest = workerDigest;
	if (codexDigest)
		manifests["templates-amd64"].images.codex.digest = codexDigest;
	const source = {
		sha: appSource,
		repository: "AgoraIO-Extensions/agent-infra",
		releaseRun,
		attempt: 1,
	};
	const deploymentRelease = { source, manifests, ...(version && { version }) };
	const imageDigest = manifests["templates-amd64"].images.codex.digest;
	const policy = {
		schemaVersion: 1,
		resourceProfileRef: "standard",
		resources: {
			requests: { cpu: "100m", memory: "128Mi" },
			limits: { cpu: "1000m", memory: "2Gi" },
		},
		storageSize: "20Gi",
		storageClassName: "test-storage",
	};
	const base64Json = (value) =>
		Buffer.from(JSON.stringify(value)).toString("base64");
	const files = {};
	const retainedSdkMeasurements = [];
	function measureProfile(provider, imageDigest, sdk = true, wrapped = false) {
		const placement =
			provider === "acs"
				? { sessionRuntimePlacement: { compute: "acs", architecture: "amd64" } }
				: {};
		const resourceConfigurationHash = workloadResourceConfigurationHashV1({
			...policy,
			...placement,
		});
		const receipt = {
			...placement,
			schemaVersion: 1,
			scope: "ack-runtime-capacity",
			sourceCommit: appSource,
			...(sdk && { transport: "paseo-sdk-pod" }),
			imageDigest,
			resourceConfigurationHash,
			computeInstanceId: `${provider}-test`,
			storageSize: policy.storageSize,
			storageClassName: policy.storageClassName,
			submittedAt: 5,
			completedAt: observedAt,
			maximumConcurrentExecutions: 1,
			terminalStatus: "completed",
			replyMatched: true,
			modelOperationCount: 1,
			observedResources: policy.resources,
			observedContainerResources: [
				{
					name: "runtime",
					resources: piContainerResources(policy.resources, "host"),
				},
				{
					name: "pi-paseo",
					resources: piContainerResources(policy.resources, "pi"),
				},
			],
		};
		const bytes = Buffer.from(
			JSON.stringify(wrapped ? { receipt } : wrapCapacityReceipt(receipt)),
		);
		const conformanceEvidenceHash = createHash("sha256")
			.update(bytes)
			.digest("hex");
		files[`evidence/capacity/${conformanceEvidenceHash}.json`] =
			bytes.toString("base64");
		return {
			schemaVersion: 1,
			imageDigest,
			resourceProfileRef: policy.resourceProfileRef,
			resourceConfigurationHash,
			conformanceEvidenceHash,
			maximumConcurrentExecutions: 1,
		};
	}
	const profiles = [imageDigest, ...retained].flatMap((digest) =>
		providers.map((provider) => measureProfile(provider, digest)),
	);
	profiles.push(
		...eciOnlyRetained.map((digest) =>
			measureProfile("eci", digest, true, true),
		),
	);
	profiles.push(
		...retainedNative.map((digest) => measureProfile("eci", digest, false)),
	);
	profiles.push(...retainedPi.map((digest) => measureProfile("eci", digest)));
	for (const original of carried) {
		const [archive] = JSON.parse(
			gunzipSync(
				Buffer.from(original.values.deploymentPreflightResults, "base64"),
			),
		);
		const approvals = JSON.parse(
			Buffer.from(
				archive.files["worker/execution-capacity-profiles.json"],
				"base64",
			),
		);
		for (const approval of approvals.profiles) {
			profiles.push(approval);
			const evidence = `evidence/capacity/${approval.conformanceEvidenceHash}.json`;
			files[evidence] = archive.files[evidence];
			if (withRetainedMeasurements) {
				const receipt = JSON.parse(Buffer.from(files[evidence], "base64"));
				const provider = receipt.sessionRuntimePlacement ? "acs" : "eci";
				const measured = measureProfile(provider, approval.imageDigest);
				retainedSdkMeasurements.push({
					originalEvidenceHash: approval.conformanceEvidenceHash,
					measurementEvidenceHash: measured.conformanceEvidenceHash,
					validationEvidenceHash: createHash("sha256")
						.update(provider)
						.digest("hex"),
				});
			}
		}
	}
	const candidate = {
		schemaVersion: 1,
		templateId: "codex",
		sourceCommit: appSource,
		imageDigest,
		driver: "codex",
		configurationRevision: "test-config",
		status: "passed",
		evidenceKind: "real-runtime-model",
		executionId: `sample-${compute}`,
		modelId: "test-model",
		validatedAt: observedAt,
		validUntil: observedAt + 60_000,
	};
	const context = {
		sourceCommit: appSource,
		clusterUid: "test-cluster",
		namespace: "agent-infra",
		namespaceUid: "11111111-1111-4111-8111-111111111111",
		installationId: "fixture",
	};
	const preflight = {
		executionId: candidate.executionId,
		terminalStatus: "completed",
		validatedAt: observedAt,
		transport: "paseo-sdk-pod",
		modelOperationCount: 1,
		validationTarget: context,
	};
	const digest = (value) =>
		createHash("sha256").update(JSON.stringify(value)).digest("hex");
	const adopted = adoptTemplateValidationV2({
		candidate,
		context,
		adoptedAt: observedAt + 10,
		candidateFileSha256: digest(candidate),
		preflightFileSha256: digest(preflight),
	});
	if (expired) adopted.adoption.adoptedAt = candidate.validUntil;
	files["api/template-validation-codex.json"] = base64Json(adopted);
	files["evidence/template-validation/codex/candidate.json"] =
		base64Json(candidate);
	files["evidence/template-validation/codex/preflight.json"] =
		base64Json(preflight);
	files["worker/execution-capacity-profiles.json"] = base64Json({
		schemaVersion: 1,
		sourceSha: appSource,
		profiles,
		...(withRetainedMeasurements && { retainedSdkMeasurements }),
	});
	const workerConfiguration = {
		"configuration.mjs": Buffer.from(
			`const templateModelBindings = ${JSON.stringify(
				[
					...new Set([
						...profiles.map((profile) => profile.imageDigest),
						...additionalWorkerDigests,
					]),
				].map((imageDigest) => ({
					templateId: retainedPi.includes(imageDigest) ? "pi" : "codex",
					imageDigest,
					imageRepository: manifests["templates-amd64"].images.codex.repository,
					driver: "codex",
					protocol: "openai-responses-v1",
					...(!retainedNative.includes(imageDigest) && {
						transport: "paseo-sdk-pod",
					}),
				})),
			)}; export const workloadInput = { templateModelBindings };`,
		).toString("base64"),
		"session-capacity.json": base64Json(policy),
		"execution-capacity-profiles.json":
			files["worker/execution-capacity-profiles.json"],
	};
	const snapshot = {
		source: appSource,
		codexOnly: true,
		capacity: preflightCapacityInputSha256(
			Buffer.from(workerConfiguration["session-capacity.json"], "base64"),
			{ agent: agentCompute, session: compute },
		),
		files,
	};
	const sdkApprovals =
		sdkWriteApprovals &&
		Buffer.from(
			JSON.stringify({ schemaVersion: 1, approvals: sdkWriteApprovals }),
		);
	if (sdkApprovals)
		workerConfiguration["sdk-session-write-approvals.json"] =
			sdkApprovals.toString("base64");
	const values = {
		deploymentRelease,
		deploymentPreflightResults: gzipSync(JSON.stringify([snapshot])).toString(
			"base64",
		),
		images: {
			worker: ref(manifests["platform-amd64"].images.platformWorker),
			web: ref(manifests["platform-amd64"].images.web),
			api: ref(manifests["platform-amd64"].images.platformApi),
			directory: ref(
				manifests["platform-amd64"].images.enterpriseDirectorySync,
			),
			runtimeHost: manifests["runtime-host"].images.runtimeHost,
		},
		imageCaches: {
			images: Object.values(manifests["templates-amd64"].images).map(ref),
		},
		agentWorkloadScheduling: { enabled: true, compute: agentCompute },
		sessionRuntimeScheduling: {
			enabled: true,
			compute,
			retainBothComputes: retainBoth,
			manageAdmissionPolicy,
			...(sdkWritePhase && { sdkWritePhase }),
			...(sdkApprovals && {
				sdkWriteApprovalsSha256: createHash("sha256")
					.update(sdkApprovals)
					.digest("hex"),
			}),
		},
		configuration: {
			enabled: true,
			api: {
				"configuration.mjs": workerConfiguration["configuration.mjs"],
				"template-validation-codex.json":
					files["api/template-validation-codex.json"],
				...(sdkApprovals && {
					"sdk-session-write-approvals.json": sdkApprovals.toString("base64"),
				}),
			},
			worker: workerConfiguration,
		},
	};
	const result = spawnSync(
		"helm",
		[
			"template",
			"agent-infra",
			executorChart,
			"--namespace",
			"agent-infra",
			"--kube-version",
			"1.36.0",
			"-f",
			"-",
		],
		{ encoding: "utf8", input: JSON.stringify(values) },
	);
	assert.equal(result.status, 0, result.stderr);
	return { values, manifest: result.stdout };
}

test("production refuses an ECI-only historical rollback while an ACS Worker can leave recoverable allocations", (t) => {
	const h = harness({
		rollbackHistory: {
			111: sessionHistorySnapshot("eci", {
				retainBoth: false,
				providers: ["eci"],
			}),
			112: sessionHistorySnapshot("acs"),
		},
	});
	t.after(h.cleanup);
	assert.equal(
		h.run("plan", { DEPLOY_COMMAND: "rollback", DEPLOY_REVISION: "111" }),
		1,
	);
	assert.match(h.receipt().error, /DEPLOY_SESSION_RECOVERY_ADMISSION_MISSING/u);
	assert.deepEqual(h.calls(), []);
});

test("production keeps an ordinary ECI rollback and refuses to narrow a recovery revision without inventory", (t) => {
	const ordinary = sessionHistorySnapshot("eci", {
		retainBoth: false,
		providers: ["eci"],
	});
	const recovery = sessionHistorySnapshot("eci");
	const request = { DEPLOY_COMMAND: "rollback", DEPLOY_REVISION: "111" };
	for (const departing of [ordinary, recovery]) {
		const h = harness({ rollbackHistory: { 111: ordinary, 112: departing } });
		t.after(h.cleanup);
		assert.equal(
			h.run("plan", request),
			departing === ordinary ? 0 : 1,
			h.receipt().error,
		);
		assert.doesNotMatch(h.kubeCalls(), /\bexec\b|patch secret production-/u);
		if (departing === ordinary) {
			assert.equal(h.receipt().sessionRecovery, undefined);
			assert.deepEqual(h.calls(), ["managed rollback check 111"]);
			const binding = h.output().match(/^release_identity=(.+)$/mu)[1];
			assert.equal(
				h.run("apply", {
					...request,
					PLANNED_HELM_COMMIT: helmSha,
					PLANNED_RELEASE: binding,
					APPROVAL_RESULT: "success",
				}),
				0,
				h.receipt().error,
			);
			assert.equal(h.calls().at(-1), "helm rollback 111");
		} else {
			assert.match(
				h.receipt().error,
				/DEPLOY_SESSION_RECOVERY_INVENTORY_UNKNOWN/u,
			);
			assert.deepEqual(h.calls(), []);
		}
	}
});

test("a failed ECI attempt cannot hide ACS allocations from protected rollback", (t) => {
	const eci = sessionHistorySnapshot("eci", {
		retainBoth: false,
		providers: ["eci"],
	});
	const acs = sessionHistorySnapshot("acs", {
		agentCompute: "acs",
		retainBoth: false,
		providers: ["acs"],
	});
	const h = harness({
		rollbackHistory: { 111: eci, 112: acs, 113: { ...eci, status: "failed" } },
	});
	t.after(h.cleanup);
	const inputs = { DEPLOY_COMMAND: "rollback", DEPLOY_REVISION: "111" };
	const planned = h.run("plan", inputs);
	const planError = h.receipt().error;
	const approval = h.output().match(/^release_identity=(.+)$/mu)[1];
	const applied = h.run("apply", {
		...inputs,
		PLANNED_HELM_COMMIT: helmSha,
		PLANNED_RELEASE: approval,
		APPROVAL_RESULT: "success",
	});
	assert.deepEqual([planned, applied], [1, 1], h.calls().join("\n"));
	assert.match(planError, /DEPLOY_SESSION_RECOVERY_INVENTORY_UNKNOWN/u);
	assert.match(h.receipt().error, /DEPLOY_SESSION_RECOVERY_INVENTORY_UNKNOWN/u);
	assert.equal(h.receipt().revisionBefore, 113);
	assert.deepEqual(h.calls(), []);
	assert.doesNotMatch(h.kubeCalls(), /\bexec\b|patch secret production-/u);
});

test("failed ECI rollback accepts verified platform-owned Session admission", (t) => {
	const eci = { retainBoth: false, providers: ["eci"] };
	const platform = sessionHistorySnapshot("eci", {
		...eci,
		manageAdmissionPolicy: false,
	});
	const managed = sessionHistorySnapshot("eci", eci);
	const live = parseAllDocuments(managed.manifest)
		.map((document) => document.toJSON())
		.filter((object) =>
			[
				"agent-infra-session-eci",
				"agent-infra-session-network-compute",
			].includes(object?.metadata?.name),
		);
	assert.equal(live.length, 4);
	for (const object of live) {
		Object.assign(object.metadata, {
			labels: { "app.kubernetes.io/managed-by": "Helm" },
			annotations: {
				"meta.helm.sh/release-name": "agent-infra",
				"meta.helm.sh/release-namespace": "agent-infra",
			},
			generation: 2,
		});
		object.status = { observedGeneration: 2 };
	}
	const inputs = { DEPLOY_COMMAND: "rollback", DEPLOY_REVISION: "111" };
	const h = harness({
		rollbackHistory: {
			111: platform,
			112: platform,
			113: { ...platform, status: "failed" },
		},
		rollbackReadback: "mounted",
		platformSessionAdmission: live,
	});
	t.after(h.cleanup);
	assert.equal(h.run("plan", inputs), 0, h.receipt().error);
	const identity = h.output().match(/^release_identity=(.+)$/mu)[1];
	const apply = {
		...inputs,
		PLANNED_HELM_COMMIT: helmSha,
		PLANNED_RELEASE: identity,
		APPROVAL_RESULT: "success",
	};
	const policyPath = join(
		h.root,
		"platform-validatingadmissionpolicies-agent-infra-session-network-compute.json",
	);
	const proof = readFileSync(policyPath, "utf8");
	rmSync(policyPath);
	assert.equal(h.run("apply", apply), 1);
	assert.match(h.receipt().error, /DEPLOY_SESSION_RECOVERY_INVENTORY_UNKNOWN/u);
	const unobserved = JSON.parse(proof);
	unobserved.status.observedGeneration = 1;
	writeFileSync(policyPath, JSON.stringify(unobserved));
	assert.equal(h.run("apply", apply), 1);
	assert.match(h.receipt().error, /DEPLOY_SESSION_RECOVERY_INVENTORY_UNKNOWN/u);
	assert.deepEqual(h.calls(), ["managed rollback check 111"]);
	writeFileSync(policyPath, proof);
	assert.equal(h.run("apply", apply), 0, h.receipt().error);
	assert.equal(h.receipt().revisionAfter, 114);
	assert.equal(h.receipt().sessionRecovery, undefined);
	assert.deepEqual(h.calls(), [
		"managed rollback check 111",
		"helm rollback 111",
	]);
	assert.doesNotMatch(h.kubeCalls(), /\bexec\b|patch secret production-/u);
});

test("failed rollback keeps the writer on latest Helm while verifying applicable recovery revisions", (t) => {
	const eci = sessionHistorySnapshot("eci", {
		retainBoth: false,
		providers: ["eci"],
	});
	const compatible = sessionHistorySnapshot("eci");
	const acs = sessionHistorySnapshot("acs");
	const inputs = { DEPLOY_COMMAND: "rollback", DEPLOY_REVISION: "111" };
	for (const history of [
		{ 111: eci, 112: eci, 113: { ...eci, status: "failed" } },
		{ 111: compatible, 112: acs, 113: { ...eci, status: "failed" } },
	]) {
		const h = harness({
			rollbackHistory: history,
			rollbackReadback: "mounted",
		});
		t.after(h.cleanup);
		assert.equal(h.run("plan", inputs), 0, h.receipt().error);
		const recovery = h.receipt().sessionRecovery;
		const approval = h.output().match(/^release_identity=(.+)$/mu)[1];
		assert.equal(h.receipt().revisionBefore, 113);
		const applyInputs = {
			...inputs,
			PLANNED_HELM_COMMIT: helmSha,
			PLANNED_RELEASE: approval,
			PLANNED_SESSION_RECOVERY: recovery?.binding ?? "",
			APPROVAL_RESULT: "success",
		};
		if (history[111] === compatible) {
			assert.ok(recovery);
			const manifest = join(h.root, "manifest-112.yaml");
			writeFileSync(
				manifest,
				history[112].manifest + "\n# changed after Plan\n",
			);
			assert.equal(h.run("apply", applyInputs), 1);
			assert.match(h.receipt().error, /DEPLOY_SESSION_RECOVERY_MOVED/u);
			assert.deepEqual(h.calls(), ["managed rollback check 111"]);
			writeFileSync(manifest, history[112].manifest);
		}
		assert.equal(h.run("apply", applyInputs), 0, h.receipt().error);
		assert.equal(h.receipt().revisionAfter, 114);
		assert.deepEqual(h.calls(), [
			"managed rollback check 111",
			"helm rollback 111",
		]);
		assert.equal(
			h.receipt().sessionRecovery?.restored,
			history[111] === compatible ? true : undefined,
		);
	}
});

test("production freezes the stored ECI recovery resources and independently verifies both approvals", (t) => {
	const inputs = { DEPLOY_COMMAND: "rollback", DEPLOY_REVISION: "111" };
	const current = sessionHistorySnapshot("acs", { observedAt: 20 });
	const compatible = sessionHistorySnapshot("eci");
	const h = harness({ rollbackHistory: { 111: compatible, 112: current } });
	t.after(h.cleanup);
	assert.equal(
		h.run("plan", inputs),
		0,
		readFileSync(
			join(h.root, "temp", "deploy-executor", "output.log"),
			"utf8",
		).slice(-2400),
	);
	const planned = h.receipt().sessionRecovery;
	assert.equal(planned.revision, 111);
	assert.equal(
		planned.manifestSha256,
		createHash("sha256").update(compatible.manifest).digest("hex"),
	);
	assert.deepEqual(planned.writes.map((write) => write.kind).sort(), [
		"Deployment",
		"Secret",
		"ValidatingAdmissionPolicy",
		"ValidatingAdmissionPolicyBinding",
	]);
	assert.doesNotMatch(JSON.stringify(planned), /execution-capacity-profiles/u);
	assert.match(
		h.output(),
		new RegExp(`^session_recovery=${planned.binding}$`, "mu"),
	);

	const missing = harness({
		rollbackHistory: {
			111: sessionHistorySnapshot("eci", { providers: ["eci"] }),
			112: current,
		},
	});
	t.after(missing.cleanup);
	assert.equal(missing.run("plan", inputs), 1);
	assert.match(
		missing.receipt().error,
		/DEPLOY_SESSION_RECOVERY_CAPACITY_UNPROVEN/u,
	);
	assert.deepEqual(missing.calls(), []);

	const expired = harness({
		rollbackHistory: {
			111: sessionHistorySnapshot("eci", { expired: true }),
			112: current,
		},
	});
	t.after(expired.cleanup);
	assert.equal(expired.run("plan", inputs), 1);
	assert.match(
		expired.receipt().error,
		/DEPLOY_SESSION_RECOVERY_CAPACITY_UNPROVEN/u,
	);
	assert.deepEqual(expired.calls(), []);

	const moved = harness({
		rollbackHistory: {
			111: sessionHistorySnapshot("eci", { observedAt: 15 }),
			112: current,
		},
	});
	t.after(moved.cleanup);
	assert.equal(
		moved.run("apply", {
			...inputs,
			PLANNED_HELM_COMMIT: helmSha,
			APPROVAL_RESULT: "success",
			PLANNED_RELEASE: h.output().match(/^release_identity=(.+)$/mu)[1],
			PLANNED_SESSION_RECOVERY: planned.binding,
		}),
		1,
	);
	assert.match(moved.receipt().error, /DEPLOY_SESSION_RECOVERY_MOVED/u);
	assert.deepEqual(moved.calls(), []);
});

test("an ACS Session upgrade binds an ECI recovery revision before protected deployment approval", (t) => {
	const original = sessionHistorySnapshot("eci", {
		retainBoth: false,
		providers: ["eci"],
	});
	const compatible = sessionHistorySnapshot("eci");
	const candidate = sessionHistorySnapshot("acs");
	for (const current of [original, compatible]) {
		const h = harness({
			rollbackHistory: { 111: original, 112: current },
			historyManifest: candidate.manifest,
			capacity: Buffer.from(
				candidate.values.configuration.worker["session-capacity.json"],
				"base64",
			).toString("utf8"),
			acsSession: true,
			preflightReady: false,
		});
		t.after(h.cleanup);
		const wanted = current === compatible;
		assert.equal(
			h.run("plan", { DEPLOY_COMMAND: "deploy" }),
			wanted ? 0 : 1,
			h.receipt().error,
		);
		if (wanted) {
			assert.equal(h.receipt().sessionRecovery.revision, 112);
			assert.match(h.output(), /^approval_required=false$/mu);
			assert.match(h.output(), /^approval_reasons=$/mu);
		} else {
			assert.match(
				h.receipt().error,
				/DEPLOY_SESSION_RECOVERY_BASELINE_MISSING/u,
				readFileSync(
					join(h.root, "temp", "deploy-executor", "output.log"),
					"utf8",
				).slice(-2400),
			);
			assert.deepEqual(h.calls(), []);
		}
	}
});

function platformAcsSessionHistory() {
	const managed = sessionHistorySnapshot("acs");
	const platform = sessionHistorySnapshot("acs", {
		manageAdmissionPolicy: false,
	});
	const live = parseAllDocuments(managed.manifest)
		.map((document) => document.toJS())
		.filter((object) =>
			[
				"agent-infra-session-eci",
				"agent-infra-session-network-compute",
			].includes(object?.metadata?.name),
		);
	assert.equal(live.length, 4);
	for (const [index, object] of live.entries()) {
		Object.assign(object.metadata, {
			labels: { "app.kubernetes.io/managed-by": "Helm" },
			annotations: {
				"meta.helm.sh/release-name": "agent-infra",
				"meta.helm.sh/release-namespace": "agent-infra",
			},
			uid: `11111111-1111-4111-8111-11111111111${index}`,
			generation: 2,
		});
		object.status = { observedGeneration: 2 };
	}
	return { platform, live };
}

test("an ACS Session config-only deploy binds capacity with platform-managed admission", (t) => {
	const { platform, live } = platformAcsSessionHistory();
	const h = harness({
		rollbackHistory: { 111: platform, 112: platform },
		historyManifest: platform.manifest,
		platformSessionAdmission: live,
		capacity: Buffer.from(
			platform.values.configuration.worker["session-capacity.json"],
			"base64",
		).toString("utf8"),
		acsSession: true,
		preflightArchiveCompute: "acs",
	});
	t.after(h.cleanup);
	assert.equal(
		h.run("plan", { DEPLOY_COMMAND: "deploy" }),
		0,
		h.receipt().error,
	);
	assert.equal(h.receipt().sessionRecovery.revision, 112);
	assert.ok(
		h
			.receipt()
			.sessionRecovery.writes.every(
				(item) => item.kind === "Secret" || item.kind === "Deployment",
			),
	);
	const apply = {
		...deployApply,
		DEPLOY_COMMAND: "deploy",
		PLANNED_SESSION_RECOVERY: h.receipt().sessionRecovery.binding,
		PLANNED_RELEASE: h.output().match(/^release_identity=(.+)$/mu)[1],
	};
	const path = join(
		h.root,
		"platform-validatingadmissionpolicies-agent-infra-session-network-compute.json",
	);
	const policy = JSON.parse(readFileSync(path, "utf8"));
	policy.metadata.uid = "22222222-2222-4222-8222-222222222222";
	writeFileSync(path, JSON.stringify(policy));
	assert.equal(h.run("apply", apply), 1);
	assert.match(h.receipt().error, /DEPLOY_SESSION_RECOVERY_MOVED/u);
	assert.ok(!h.calls().includes("deploy.sh prod deploy"));
});

test("protected rollback confirms the approved platform admission UIDs after restoring the release", async (t) => {
	const { platform, live } = platformAcsSessionHistory();
	const inputs = { DEPLOY_COMMAND: "rollback", DEPLOY_REVISION: "111" };
	const options = {
		rollbackHistory: { 111: platform, 112: platform },
		rollbackReadback: "mounted",
		platformSessionAdmission: live,
	};
	const plan = harness(options);
	t.after(plan.cleanup);
	assert.equal(plan.run("plan", inputs), 0, plan.receipt().error);
	const application = {
		...inputs,
		PLANNED_HELM_COMMIT: helmSha,
		APPROVAL_RESULT: "success",
		PLANNED_RELEASE: plan.output().match(/^release_identity=(.+)$/mu)[1],
		PLANNED_SESSION_RECOVERY: plan.receipt().sessionRecovery.binding,
	};
	assert.equal(plan.run("apply", application), 0, plan.receipt().error);
	assert.equal(plan.receipt().sessionRecovery.restored, true);
	for (const resource of [
		"validatingadmissionpolicies",
		"validatingadmissionpolicy",
		"validatingadmissionpolicybinding",
	]) {
		await t.test(resource, (scenario) => {
			const replaced = harness(options);
			scenario.after(replaced.cleanup);
			assert.equal(
				replaced.run("apply", {
					...application,
					ROLLBACK_REPLACE_PLATFORM_ADMISSION: resource,
				}),
				1,
				replaced.receipt().error ?? "unexpectedly confirmed",
			);
			assert.deepEqual(replaced.calls(), ["helm rollback 111"]);
			assert.equal(replaced.receipt().revisionAfter, 113);
			assert.equal(replaced.receipt().sessionRecovery.restored, undefined);
			assert.match(
				replaced.receipt().error,
				/DEPLOY_SESSION_RECOVERY_READBACK_UNPROVEN/u,
			);
		});
	}
});

test("protected rollback reads the restored admission and the actual Worker capacity mount", (t) => {
	const inputs = { DEPLOY_COMMAND: "rollback", DEPLOY_REVISION: "111" };
	const rollbackHistory = {
		111: sessionHistorySnapshot("eci"),
		112: sessionHistorySnapshot("acs"),
	};
	const plan = harness({ rollbackHistory });
	t.after(plan.cleanup);
	assert.equal(plan.run("plan", inputs), 0, plan.receipt().error);
	for (const rollbackReadback of [
		"mounted",
		"missing-capacity-mount",
		"wrong-capacity-secret",
	]) {
		const h = harness({ rollbackHistory, rollbackReadback });
		t.after(h.cleanup);
		const mounted = rollbackReadback === "mounted";
		assert.equal(
			h.run("apply", {
				...inputs,
				PLANNED_HELM_COMMIT: helmSha,
				APPROVAL_RESULT: "success",
				PLANNED_RELEASE: plan.output().match(/^release_identity=(.+)$/mu)[1],
				PLANNED_SESSION_RECOVERY: plan.receipt().sessionRecovery.binding,
			}),
			mounted ? 0 : 1,
			h.receipt().error,
		);
		assert.deepEqual(h.calls(), ["helm rollback 111"]);
		assert.equal(h.receipt().revisionAfter, 113);
		assert.equal(
			h.receipt().sessionRecovery.restored,
			mounted ? true : undefined,
		);
		if (!mounted)
			assert.match(
				h.receipt().error,
				/DEPLOY_SESSION_RECOVERY_READBACK_UNPROVEN/u,
			);
	}
});

const candidateRecoveryRelease = {
	version: "v0.1.28",
	appSource: "22f8c409a404e14bcf9b3402175ad35b6e3d6cbf",
	releaseRun: 49694420064,
	workerDigest:
		"sha256:567bd56fb79ecebf596f90e1d1dbbb82acc06fcd5bb2bca1c96379bcb46628d9",
	codexDigest:
		"sha256:46e01c6dcd6c55d7a3569fbe820615165776bedddca651bb75155fce151f4bb6",
};
const previousRecoveryRelease = {
	version: "v0.1.27",
	appSource: "9bd93116ca254e8368b7b343166cfc07552f4eb5",
	releaseRun: 49096863855,
	workerDigest:
		"sha256:2ebb7fd262aece04233fc156cc828b095be49a3d4470d33184d0335ef4099ba6",
	codexDigest:
		"sha256:b3a84b408b9c61fc194c3e9748901ddb19032401c12ef622da5eca8b9607c8ae",
};
const compatibleRecoveryRelease = {
	...candidateRecoveryRelease,
	version: "v0.1.999",
	appSource: "c".repeat(40),
	releaseRun: 99900000001,
};

function checkSessionRecoveryCapacityMount({ manifest, values }) {
	const release = values.deploymentRelease;
	const worker = values.configuration.worker;
	const workerBindings = readCodexWorkerTemplateBindings(
		Buffer.from(worker["configuration.mjs"], "base64").toString("utf8"),
	);
	const codex = release.manifests["templates-amd64"].images.codex;
	const releaseBinding = workerBindings.find(
		(binding) => binding.imageDigest === codex.digest,
	);
	const retainedTemplates = workerBindings.filter(
		(binding) => binding !== releaseBinding,
	);
	const plan = retainedSdkCapacityPlan({
		manifest,
		namespace: "agent-infra",
		release,
		releaseBinding,
		workerBindings,
		registry: {
			currentTemplates: { codex },
			retainedTemplates,
			requiredRetainedTemplates: retainedTemplates,
		},
		declaration: Buffer.from(worker["session-capacity.json"], "base64"),
	});
	assert.ok(plan);
	const [archive] = JSON.parse(
		gunzipSync(Buffer.from(values.deploymentPreflightResults, "base64")),
	);
	assertRetainedSdkCapacityMount(
		plan,
		manifest,
		(hash) => {
			const evidence = archive.files[`evidence/capacity/${hash}.json`];
			return evidence && Buffer.from(evidence, "base64");
		},
		Buffer.from(
			archive.files["worker/execution-capacity-profiles.json"],
			"base64",
		),
	);
}

test("the frozen releases require an archive that satisfies both production Plan and the Worker mount", async (t) => {
	const previous = sessionHistorySnapshot("acs", previousRecoveryRelease);
	const candidate = sessionHistorySnapshot("eci", candidateRecoveryRelease);
	const localCandidate = sessionHistorySnapshot("eci", {
		...candidateRecoveryRelease,
		retained: [previousRecoveryRelease.codexDigest],
	});
	const historicalWithCandidateOriginal = sessionHistorySnapshot("acs", {
		...previousRecoveryRelease,
		carried: [candidate],
	});
	for (const [name, baseline, next, planStatus, oldMount, nextMount] of [
		[
			"no historical candidate approval",
			sessionHistorySnapshot("acs", {
				...previousRecoveryRelease,
				additionalWorkerDigests: [candidateRecoveryRelease.codexDigest],
			}),
			localCandidate,
			1,
			false,
			true,
		],
		[
			"reciprocal original approvals",
			historicalWithCandidateOriginal,
			sessionHistorySnapshot("eci", {
				...candidateRecoveryRelease,
				carried: [previous],
			}),
			0,
			false,
			false,
		],
		[
			"local measurements on both releases",
			sessionHistorySnapshot("acs", {
				...previousRecoveryRelease,
				retained: [candidateRecoveryRelease.codexDigest],
			}),
			localCandidate,
			1,
			true,
			true,
		],
		[
			"original approval on only one release",
			historicalWithCandidateOriginal,
			localCandidate,
			1,
			false,
			true,
		],
	]) {
		await t.test(name, (scenario) => {
			for (const [historical, valid] of [
				[baseline, oldMount],
				[next, nextMount],
			]) {
				if (valid) checkSessionRecoveryCapacityMount(historical);
				else
					assert.throws(
						() => checkSessionRecoveryCapacityMount(historical),
						/RETAINED_SDK_CAPACITY_MISSING/u,
					);
			}
			const h = harness({
				selectedRelease: next.values.deploymentRelease,
				rollbackHistory: { 111: baseline, 112: baseline },
				historyManifest: next.manifest,
				bridgeMeasurement: next,
				acceptance: true,
			});
			scenario.after(h.cleanup);
			writeFileSync(
				join(h.root, "cache.json"),
				JSON.stringify({
					metadata: {
						name: "production-preflight-results",
						uid: "fixture-results",
						resourceVersion: "1",
					},
					data: { "results.gz": next.values.deploymentPreflightResults },
				}),
			);
			assert.equal(
				h.run("plan", {
					DEPLOY_COMMAND: "deploy",
					DEPLOY_VERSION: candidateRecoveryRelease.version,
				}),
				planStatus,
				h.receipt().error,
			);
			if (planStatus)
				assert.match(
					h.receipt().error,
					/DEPLOY_SESSION_RECOVERY_CAPACITY_UNPROVEN/u,
				);
			if (name === "reciprocal original approvals") {
				const input = readRetainedSdkOriginals(
					join(
						h.root,
						"temp",
						"deploy-executor",
						"retained-sdk-originals.json",
					),
					candidateRecoveryRelease.appSource,
					{
						namespace: "agent-infra",
						clusterUid: "test-cluster",
						namespaceUid: "11111111-1111-4111-8111-111111111111",
						installationId: "fixture",
					},
				);
				assert.equal(input.revision, 112);
				assert.equal(input.selectedSource, candidateRecoveryRelease.appSource);
				assert.equal(
					input.archiveSha256,
					createHash("sha256")
						.update(baseline.values.deploymentPreflightResults)
						.digest("hex"),
				);
				assert.equal(input.installation.installationId, "fixture");
				assert.deepEqual(
					input.originals.map(({ sourceSha, profile }) => [
						sourceSha,
						profile.imageDigest,
						profile.maximumConcurrentExecutions,
					]),
					[
						[
							previousRecoveryRelease.appSource,
							previousRecoveryRelease.codexDigest,
							1,
						],
						[
							previousRecoveryRelease.appSource,
							previousRecoveryRelease.codexDigest,
							1,
						],
					],
				);
			}
			assert.ok(h.calls().every((call) => / prod (?:gate|diff)\b/u.test(call)));
		});
	}
});

test("the first compatibility Plan starts without a candidate approval and cannot enable writes", async (t) => {
	const previous = sessionHistorySnapshot("acs", previousRecoveryRelease);
	const worker = previous.values.configuration.worker;
	const bindings = readCodexWorkerTemplateBindings(
		Buffer.from(worker["configuration.mjs"], "base64").toString("utf8"),
	);
	const { profiles } = JSON.parse(
		Buffer.from(worker["execution-capacity-profiles.json"], "base64"),
	);
	const sdkWriteApprovals = [
		{
			binding: bindings[0],
			profile: parseWorkloadExecutionCapacityV1(profiles[1]),
		},
	];
	for (const [name, sdkWritePhase, approvals, failure] of [
		["compatibility", "compatibility", sdkWriteApprovals, undefined],
		[
			"compatibility with an extra writable profile",
			"compatibility",
			[...sdkWriteApprovals, { binding: bindings[0], profile: profiles[0] }],
			/DEPLOY_SESSION_RECOVERY_WRITE_ADMISSION_UNPROVEN/u,
		],
		[
			"enabled",
			"enabled",
			undefined,
			/DEPLOY_SESSION_RECOVERY_CAPACITY_UNPROVEN/u,
		],
		[
			"missing phase",
			undefined,
			undefined,
			/DEPLOY_SESSION_RECOVERY_WRITE_ADMISSION_UNPROVEN/u,
		],
		[
			"frozen App lacks runtime support",
			"compatibility",
			sdkWriteApprovals,
			/DEPLOY_APP_SOURCE_UNSUPPORTED/u,
		],
	]) {
		await t.test(name, (scenario) => {
			const sdkWriteApproval = name !== "frozen App lacks runtime support";
			const release = sdkWriteApproval
				? compatibleRecoveryRelease
				: candidateRecoveryRelease;
			const next = sessionHistorySnapshot("acs", {
				...release,
				sdkWritePhase,
				sdkWriteApprovals: approvals,
				carried: [previous],
				withRetainedMeasurements: true,
			});
			const check = harness({
				selectedRelease: next.values.deploymentRelease,
				rollbackHistory: { 111: previous, 112: previous },
				historyManifest: next.manifest,
				bridgeMeasurement: next,
				acceptance: true,
				appSource: { sdkWriteApproval },
			});
			scenario.after(check.cleanup);
			const input = {
				DEPLOY_COMMAND: "deploy",
				DEPLOY_VERSION: release.version,
				...(sdkWritePhase && { DEPLOY_SDK_SESSION_WRITE_PHASE: sdkWritePhase }),
			};
			const status = check.run("plan", input);
			assert.equal(status, failure ? 1 : 0, check.receipt().error);
			if (failure) assert.match(check.receipt().error, failure);
			else assert.equal(check.receipt().sessionRecovery?.revision, 112);
			assert.ok(
				check.calls().every((call) => / prod (?:gate|diff)\b/u.test(call)),
			);
		});
	}
});

test("compatibility and enablement bind adoption and atomic recovery to the actual Helm revision", async (t) => {
	const releaseHistory = createReleaseHistory(t, [
		{ version: previousRecoveryRelease.version },
		{ version: "v0.1.998" },
		{ version: compatibleRecoveryRelease.version, compatible: true },
		{ version: "v0.2.0" },
	]);
	const [previousSource, unsupportedSource, compatibleSource, nextDailySource] =
		releaseHistory.commits;
	const previous = sessionHistorySnapshot("acs", {
		...previousRecoveryRelease,
		appSource: previousSource,
	});
	const worker = previous.values.configuration.worker;
	const bindings = readCodexWorkerTemplateBindings(
		Buffer.from(worker["configuration.mjs"], "base64").toString("utf8"),
	);
	const { profiles } = JSON.parse(
		Buffer.from(worker["execution-capacity-profiles.json"], "base64"),
	);
	const sdkWriteApprovals = [
		{
			binding: bindings[0],
			profile: parseWorkloadExecutionCapacityV1(profiles[1]),
		},
	];
	const compatibility = sessionHistorySnapshot("acs", {
		...compatibleRecoveryRelease,
		appSource: compatibleSource,
		sdkWritePhase: "compatibility",
		sdkWriteApprovals,
		carried: [previous],
		withRetainedMeasurements: true,
	});
	const enabled = sessionHistorySnapshot("acs", {
		...compatibleRecoveryRelease,
		appSource: compatibleSource,
		sdkWritePhase: "enabled",
		carried: [previous],
		withRetainedMeasurements: true,
	});
	let adopted;
	let releases;
	for (const [name, next, atomicFailure, unhealthy] of [
		["compatibility adopted", compatibility, false, false],
		["compatibility failed", compatibility, true, false],
		["mixed Worker rollout blocks enablement", enabled, false, "mixed-worker"],
		["API mount mode drift blocks enablement", enabled, false, "api-mode"],
		[
			"mounted Worker capacity drift blocks enablement",
			enabled,
			false,
			"capacity",
		],
		[
			"Worker Pod module drift blocks enablement",
			enabled,
			false,
			"worker-module",
		],
		[
			"Worker Pod configuration subpath drift blocks enablement",
			enabled,
			false,
			"worker-subpath",
		],
		["API Pod module drift blocks enablement", enabled, false, "api-module"],
		["enabled adopted", enabled, false, false],
		["enabled failed", enabled, true, false],
	]) {
		await t.test(name, async (scenario) => {
			const baseline = next === compatibility ? previous : adopted;
			assert.ok(baseline);
			const rollbackHistory =
				next === compatibility
					? { 111: previous, 112: baseline }
					: {
							112: { ...previous, status: "superseded" },
							113: { ...baseline, status: "deployed" },
						};
			const check = harness({
				selectedRelease: next.values.deploymentRelease,
				rollbackHistory,
				historyManifest: next.manifest,
				bridgeMeasurement: next,
				acceptance: true,
				sdkRolloutReadback: true,
				appSource: { sdkWriteApproval: true },
			});
			scenario.after(check.cleanup);
			if (next === enabled) {
				writeFileSync(
					join(check.root, "cache.json"),
					JSON.stringify({
						metadata: {
							name: "production-preflight-results",
							uid: "fixture-results",
							resourceVersion: "1",
						},
						data: { "results.gz": baseline.values.deploymentPreflightResults },
					}),
				);
			}
			let input = {
				DEPLOY_COMMAND: "deploy",
				DEPLOY_VERSION: compatibleRecoveryRelease.version,
				DEPLOY_SDK_SESSION_WRITE_PHASE:
					next.values.sessionRuntimeScheduling.sdkWritePhase,
			};
			const verifiedPath = !atomicFailure && !unhealthy;
			const deployRun = next === compatibility ? 110 : 112;
			if (verifiedPath) {
				const verify = harness({
					verifyInstallation: true,
					selectedRelease: baseline.values.deploymentRelease,
					rollbackHistory,
					historyManifest: baseline.manifest,
					bridgeMeasurement: baseline,
					sdkRolloutReadback: true,
					appSource: { sdkWriteApproval: next === enabled },
				});
				scenario.after(verify.cleanup);
				assert.equal(
					verify.run("plan", {
						DEPLOY_COMMAND: "verify",
						GITHUB_RUN_ID: String(deployRun - 1),
					}),
					0,
					verify.receipt().error,
				);
				const verified = verify.receipt();
				assert.equal(
					verified.sdkSessionWrite.phase,
					next === compatibility ? "legacy" : "compatibility",
				);
				const candidate = next.values.deploymentRelease;
				if (next === compatibility)
					releases = productionReleaseFixture({
						history: releaseHistory,
						candidate,
						initial: verified,
					});
				else releases.record(verified);
				const read = (source = compatibleSource) =>
					readProductionRelease(
						source,
						verified.run.id,
						releases.mirrorRun,
						releases.options,
					);
				const decision = await read();
				assert.equal(decision.action, "deploy");
				assert.equal(
					decision.phase,
					next.values.sessionRuntimeScheduling.sdkWritePhase,
				);
				assert.deepEqual(
					await read(),
					decision,
					"a repeated wake should use the same adopted release",
				);
				if (next === compatibility) {
					const unsupported = productionReleaseFixture({
						history: releaseHistory,
						candidate: {
							...candidate,
							version: "v0.1.998",
							source: { ...candidate.source, sha: unsupportedSource },
						},
						initial: verified,
					});
					assert.deepEqual(
						await readProductionRelease(
							unsupportedSource,
							verified.run.id,
							unsupported.mirrorRun,
							unsupported.options,
						),
						{
							action: "wait",
							reason: "app-compatibility-unproven",
						},
					);
					releases.mirrorReceipt.sourceSha = unsupportedSource;
					await assert.rejects(read(), /candidate mirror receipt mismatch/u);
					releases.mirrorReceipt.sourceSha = compatibleSource;
				}

				const { version } = candidate;
				const workflow = parseYaml(
					readFileSync(".github/workflows/deploy-production.yml", "utf8"),
				);
				const fields = Object.fromEntries(
					decision.command.flatMap((arg, index, argv) =>
						arg === "-f" ? [argv[index + 1].split("=")] : [],
					),
				);
				for (const job of ["plan", "apply"]) {
					const step = workflow.jobs[job].steps.find(
						(row) => row.with?.phase === job,
					);
					const mappings = Object.entries(step.env).flatMap(([name, value]) => {
						const match = /^\$\{\{ inputs\.(\w+) \}\}$/u.exec(value);
						if (!match) return [];
						const field = match[1];
						return [
							[
								name,
								fields[field] ??
									workflow.on.workflow_dispatch.inputs[field].default,
							],
						];
					});
					assert.deepEqual(parseInputs(Object.fromEntries(mappings)), {
						command: "deploy",
						version,
						sdkWritePhase: decision.phase,
						sdkWriteBaselineRevision: verified.sdkSessionWrite.revision,
					});
					input = Object.fromEntries(mappings);
				}
				if (next === enabled) {
					assert.deepEqual(await read(nextDailySource), {
						action: "continue",
						sourceSha: compatibleSource,
						version,
						revision: verified.sdkSessionWrite.revision,
					});
				}
				input.GITHUB_RUN_ID = String(deployRun);
			}
			if (unhealthy) {
				const moduleDrift =
					unhealthy.endsWith("-module") || unhealthy.endsWith("-subpath");
				let approvedPlan;
				if (moduleDrift) {
					assert.equal(check.run("plan", input), 0, check.receipt().error);
					approvedPlan = {
						...check.uploadAdministratorPlan(),
						PLANNED_RELEASE: releaseIdentity(check),
						PLANNED_SESSION_RECOVERY: check.receipt().sessionRecovery.binding,
						PLANNED_REASONS: check.receipt().approval.reasons.join(","),
						APPROVAL_RESULT: "success",
					};
				}
				if (unhealthy === "capacity") {
					const workerSecret = parseAllDocuments(baseline.manifest)
						.map((document) => document.toJSON())
						.find((row) => row.data?.["execution-capacity-profiles.json"]);
					const path = join(
						check.root,
						`active-secret-${workerSecret.metadata.name}.json`,
					);
					const live = JSON.parse(readFileSync(path, "utf8"));
					live.data["execution-capacity-profiles.json"] =
						Buffer.from("{}").toString("base64");
					writeFileSync(path, JSON.stringify(live));
				} else if (unhealthy === "api-mode") {
					const path = join(check.root, "active-pods-platform-api.json");
					const pods = JSON.parse(readFileSync(path, "utf8"));
					const { volumes, containers } = pods.items[0].spec;
					const mount = containers
						.find(({ name }) => name === "platform-api")
						.volumeMounts.find(
							({ mountPath }) => mountPath === "/app/deployment",
						);
					volumes.find(({ name }) => name === mount.name).secret.defaultMode =
						511;
					writeFileSync(path, JSON.stringify(pods));
				} else if (moduleDrift) {
					const role = unhealthy.startsWith("api-") ? "api" : "worker";
					const path = join(check.root, `active-pods-platform-${role}.json`);
					const pods = JSON.parse(readFileSync(path, "utf8"));
					const container = pods.items[0].spec.containers.find(
						({ name }) => name === `platform-${role}`,
					);
					if (unhealthy.endsWith("-subpath")) {
						const mount = container.volumeMounts.find(
							({ mountPath }) => mountPath === "/app/dist/configuration.mjs",
						);
						mount.subPath = "other-configuration.mjs";
					} else {
						const name =
							role === "api"
								? "PLATFORM_API_DEPLOYMENT_MODULE"
								: "PLATFORM_WORKER_DEPLOYMENT_MODULE";
						const entry = container.env.find((row) => row.name === name);
						entry.value = "file:///app/dist/other-deployment.mjs";
					}
					writeFileSync(path, JSON.stringify(pods));
				} else {
					const podFile = join(check.root, "active-pods-platform-worker.json");
					const workers = JSON.parse(readFileSync(podFile, "utf8"));
					const worker = workers.items[0].spec.containers.find(
						(row) => row.name === "platform-worker",
					);
					worker.env = worker.env.filter(
						(row) => row.name !== "AGENT_INFRA_SDK_SESSION_WRITE_PHASE",
					);
					writeFileSync(podFile, JSON.stringify(workers));
				}
				if (approvedPlan) executorCheckout(check);
				assert.equal(check.run("plan", input), 1, check.receipt().error);
				assert.match(
					check.receipt().error,
					/DEPLOY_SESSION_RECOVERY_CAPACITY_UNPROVEN/u,
				);
				if (approvedPlan) {
					executorCheckout(check);
					assert.equal(
						check.run("apply", { ...deployApply, ...input, ...approvedPlan }),
						1,
						check.receipt().error,
					);
					assert.match(
						check.receipt().error,
						/DEPLOY_SESSION_RECOVERY_CAPACITY_UNPROVEN/u,
					);
				}
				assert.ok(
					check.calls().every((call) => / prod (?:gate|diff)\b/u.test(call)),
				);
				return;
			}
			assert.equal(check.run("plan", input), 0, check.receipt().error);
			const finalOverlay = JSON.parse(
				readFileSync(
					join(
						check.root,
						"temp",
						"deploy-executor",
						"sdk-session-write-values.json",
					),
					"utf8",
				),
			);
			const expectedPhase = next.values.sessionRuntimeScheduling.sdkWritePhase;
			assert.equal(
				finalOverlay.sessionRuntimeScheduling.sdkWritePhase,
				expectedPhase,
			);
			const approvalKey = "sdk-session-write-approvals.json";
			const compatibilityValues = {
				agentVersion: "1.0.0",
				sessionRuntimeScheduling: {
					sdkWritePhase: "compatibility",
					sdkWriteApprovalsSha256:
						compatibility.values.sessionRuntimeScheduling
							.sdkWriteApprovalsSha256,
				},
				configuration: compatibility.values.configuration,
			};
			const rendered = renderAckChart(compatibilityValues, "agent-infra", [
				finalOverlay,
			]);
			assert.equal(rendered.status, 0, rendered.stderr);
			const mounted = sdkSessionWritePhase(rendered.stdout, "agent-infra");
			assert.equal(mounted?.phase, expectedPhase);
			const approvalsFile = finalOverlay.configuration.api[approvalKey];
			if (expectedPhase === "enabled") {
				assert.equal(approvalsFile, "");
				assert.equal(finalOverlay.configuration.worker[approvalKey], "");
			} else
				assert.deepEqual(mounted?.bytes, Buffer.from(approvalsFile, "base64"));
			const plannedReasons = check.receipt().approval.reasons;
			assert.ok(plannedReasons.includes(`sdk-session-write-${expectedPhase}`));
			const plan = check.uploadAdministratorPlan(
				verifiedPath ? deployRun : undefined,
			);
			const identity = releaseIdentity(check);
			const recovery = check.receipt().sessionRecovery.binding;
			executorCheckout(check);
			const result = check.run("apply", {
				...deployApply,
				...input,
				...plan,
				PLANNED_RELEASE: identity,
				PLANNED_SESSION_RECOVERY: recovery,
				PLANNED_REASONS: plannedReasons.join(","),
				APPROVAL_RESULT: "success",
				...(atomicFailure && { FAIL_ATOMIC_SESSION_UPGRADE: "1" }),
			});
			assert.equal(result, atomicFailure ? 1 : 0, check.receipt().error);
			const appliedRevision = next === compatibility ? 113 : 114;
			assert.equal(check.receipt().revisionAfter, appliedRevision);
			if (atomicFailure) {
				assert.equal(check.receipt().sessionRecovery.restored, true);
				const restored = JSON.parse(
					readFileSync(
						join(check.root, `values-${appliedRevision}.json`),
						"utf8",
					),
				);
				assert.equal(
					restored.deploymentPreflightResults,
					baseline.values.deploymentPreflightResults,
				);
				assert.equal(
					readFileSync(
						join(check.root, `manifest-${appliedRevision}.yaml`),
						"utf8",
					),
					baseline.manifest,
				);
				return;
			}
			assert.ok(check.calls().includes("deploy.sh prod verify"));
			if (verifiedPath) releases.record(check.receipt());
			const archive = readFileSync(join(check.root, "current-archive"), "utf8");
			const executorArchive = readFileSync(
				join(
					check.root,
					"temp",
					"deploy-executor",
					"revision-preflight-results",
				),
				"utf8",
			);
			const sha = (value) => createHash("sha256").update(value).digest("hex");
			assert.equal(sha(archive), sha(executorArchive));
			assert.deepEqual(
				JSON.parse(gunzipSync(Buffer.from(archive, "base64"))),
				JSON.parse(
					gunzipSync(
						Buffer.from(next.values.deploymentPreflightResults, "base64"),
					),
				),
			);
			if (next === compatibility)
				adopted = {
					...next,
					values: { ...next.values, deploymentPreflightResults: archive },
				};
			else if (verifiedPath) {
				const final = {
					...next,
					values: { ...next.values, deploymentPreflightResults: archive },
				};
				const verify = harness({
					verifyInstallation: true,
					selectedRelease: final.values.deploymentRelease,
					rollbackHistory: {
						112: { ...previous, status: "superseded" },
						113: { ...adopted, status: "superseded" },
						114: { ...final, status: "deployed" },
					},
					historyManifest: final.manifest,
					bridgeMeasurement: final,
					sdkRolloutReadback: true,
					appSource: { sdkWriteApproval: true },
				});
				scenario.after(verify.cleanup);
				assert.equal(
					verify.run("plan", {
						DEPLOY_COMMAND: "verify",
						GITHUB_RUN_ID: "113",
					}),
					0,
					verify.receipt().error,
				);
				releases.record(verify.receipt());
				for (const verifyId of ["111", "113", "113"]) {
					const outcome = await readProductionRelease(
						compatibleSource,
						verifyId,
						releases.mirrorRun,
						releases.options,
					);
					assert.equal(
						outcome.action,
						verifyId === "113" ? "complete" : "wait",
					);
					assert.equal(outcome.command, undefined);
				}
			}
		});
	}
});

test("SDK rollout readback rejects drift before writing and after atomic restoration", async (t) => {
	const original = sessionHistorySnapshot("acs", previousRecoveryRelease);
	const worker = original.values.configuration.worker;
	const [binding] = readCodexWorkerTemplateBindings(
		Buffer.from(worker["configuration.mjs"], "base64").toString("utf8"),
	);
	const { profiles } = JSON.parse(
		Buffer.from(worker["execution-capacity-profiles.json"], "base64"),
	);
	const compatibility = sessionHistorySnapshot("acs", {
		...compatibleRecoveryRelease,
		sdkWritePhase: "compatibility",
		sdkWriteApprovals: [
			{ binding, profile: parseWorkloadExecutionCapacityV1(profiles[1]) },
		],
		carried: [original],
		withRetainedMeasurements: true,
	});
	const enabled = sessionHistorySnapshot("acs", {
		...compatibleRecoveryRelease,
		sdkWritePhase: "enabled",
		carried: [original],
		withRetainedMeasurements: true,
	});
	const check = () => {
		const h = harness({
			selectedRelease: enabled.values.deploymentRelease,
			rollbackHistory: { 111: original, 112: compatibility },
			historyManifest: enabled.manifest,
			bridgeMeasurement: enabled,
			acceptance: true,
			sdkRolloutReadback: true,
			appSource: { sdkWriteApproval: true },
		});
		writeFileSync(
			join(h.root, "cache.json"),
			JSON.stringify({
				metadata: {
					name: "production-preflight-results",
					uid: "fixture-results",
					resourceVersion: "1",
				},
				data: { "results.gz": compatibility.values.deploymentPreflightResults },
			}),
		);
		return h;
	};
	const changeObject = (h, prefix, file, change) => {
		const path = join(h.root, prefix + file + ".json");
		const object = JSON.parse(readFileSync(path, "utf8"));
		change(object);
		writeFileSync(path, JSON.stringify(object));
	};
	const drifts = {
		"missing Pod UID": (h, prefix) =>
			changeObject(h, prefix, "pods-platform-api", ({ items }) => {
				delete items[1].metadata.uid;
			}),
		"mixed ReplicaSets": (h, prefix) =>
			changeObject(h, prefix, "pods-platform-api", ({ items }) => {
				const [owner] = items[1].metadata.ownerReferences;
				const template = JSON.parse(
					readFileSync(
						join(h.root, `${prefix}replicaset-${owner.name}.json`),
						"utf8",
					),
				);
				owner.name = "agent-infra-api-second";
				owner.uid = "00000000-0000-4000-8000-100000000099";
				Object.assign(template.metadata, { name: owner.name, uid: owner.uid });
				writeFileSync(
					join(h.root, `${prefix}replicaset-${owner.name}.json`),
					JSON.stringify(template),
				);
			}),
		"live Deployment args": (h, prefix) =>
			changeObject(h, prefix, "deployment-agent-infra-worker", ({ spec }) => {
				spec.template.spec.containers.find(
					({ name }) => name === "platform-worker",
				).args = ["different"];
			}),
	};
	const deployInput = {
		DEPLOY_COMMAND: "deploy",
		DEPLOY_VERSION: compatibleRecoveryRelease.version,
		DEPLOY_SDK_SESSION_WRITE_PHASE: "enabled",
	};
	const withPlan = (h) => {
		assert.equal(h.run("plan", deployInput), 0, h.receipt().error);
		const receipt = h.receipt();
		assert.ok(receipt.approval.required);
		assert.ok(receipt.approval.reasons.includes("sdk-session-write-enabled"));
		return {
			...deployApply,
			...deployInput,
			...h.uploadAdministratorPlan(),
			PLANNED_RELEASE: releaseIdentity(h),
			PLANNED_SESSION_RECOVERY: receipt.sessionRecovery.binding,
			PLANNED_REASONS: receipt.approval.reasons.join(","),
			APPROVAL_RESULT: "success",
		};
	};
	for (const [name, drift] of Object.entries(drifts)) {
		await t.test(name, (scenario) => {
			const h = check();
			scenario.after(h.cleanup);
			const apply = withPlan(h);
			drift(h, "active-");
			executorCheckout(h);
			assert.equal(h.run("plan", { DEPLOY_COMMAND: "verify" }), 1);
			assert.match(
				h.receipt().error,
				/DEPLOY_SESSION_RECOVERY_READBACK_UNPROVEN/u,
			);
			executorCheckout(h);
			assert.equal(h.run("plan", deployInput), 1);
			assert.match(
				h.receipt().error,
				/DEPLOY_SESSION_RECOVERY_CAPACITY_UNPROVEN/u,
			);
			executorCheckout(h);
			assert.equal(h.run("apply", apply), 1);
			assert.match(
				h.receipt().error,
				/DEPLOY_SESSION_RECOVERY_CAPACITY_UNPROVEN/u,
			);
			assert.ok(!h.calls().includes("deploy.sh prod deploy"));

			const failed = check();
			scenario.after(failed.cleanup);
			const failedApply = withPlan(failed);
			drift(failed, "");
			executorCheckout(failed);
			assert.equal(
				failed.run("apply", {
					...failedApply,
					FAIL_ATOMIC_SESSION_UPGRADE: "1",
				}),
				1,
			);
			assert.ok(failed.calls().includes("deploy.sh prod deploy"));
			assert.equal(failed.receipt().revisionAfter, 113);
			assert.notEqual(failed.receipt().sessionRecovery.restored, true);
		});
	}
});

test("an enabled SDK installation accepts an ordinary App upgrade with the same SDK and Worker images", (t) => {
	const original = sessionHistorySnapshot("acs", previousRecoveryRelease);
	const active = sessionHistorySnapshot("acs", {
		...compatibleRecoveryRelease,
		sdkWritePhase: "enabled",
		carried: [original],
		withRetainedMeasurements: true,
	});
	const next = sessionHistorySnapshot("acs", {
		...compatibleRecoveryRelease,
		version: "v0.2.0",
		appSource: "e".repeat(40),
		releaseRun: 90000002,
		sdkWritePhase: "enabled",
		carried: [original],
		withRetainedMeasurements: true,
	});
	const h = harness({
		selectedRelease: next.values.deploymentRelease,
		rollbackHistory: { 111: original, 112: active },
		historyManifest: next.manifest,
		bridgeMeasurement: next,
		acceptance: true,
		sdkRolloutReadback: true,
		appSource: { sdkWriteApproval: true },
	});
	t.after(h.cleanup);
	assert.equal(
		h.run("plan", { DEPLOY_COMMAND: "deploy", DEPLOY_VERSION: "v0.2.0" }),
		0,
		h.receipt().error,
	);
	assert.equal(h.receipt().sessionRecovery?.revision, 112);
	assert.ok(
		h
			.receipt()
			.approval.reasons.every(
				(reason) => !reason.startsWith("sdk-session-write-"),
			),
	);
	assert.ok(h.calls().every((call) => / prod (?:gate|diff)\b/u.test(call)));
});

test("standalone Verify checks the adopted write policy and refuses an enabled mount with a residual file", async (t) => {
	const original = sessionHistorySnapshot("acs", previousRecoveryRelease);
	const worker = original.values.configuration.worker;
	const [binding] = readCodexWorkerTemplateBindings(
		Buffer.from(worker["configuration.mjs"], "base64").toString("utf8"),
	);
	const { profiles } = JSON.parse(
		Buffer.from(worker["execution-capacity-profiles.json"], "base64"),
	);
	const approvals = [
		{ binding, profile: parseWorkloadExecutionCapacityV1(profiles[1]) },
	];
	for (const [sdkWritePhase, residual] of [
		["compatibility", false],
		["enabled", false],
		["enabled", true],
	]) {
		await t.test(
			residual ? "enabled with residual file" : sdkWritePhase,
			(scenario) => {
				const active = sessionHistorySnapshot("acs", {
					...compatibleRecoveryRelease,
					sdkWritePhase,
					sdkWriteApprovals:
						sdkWritePhase === "compatibility" || residual
							? approvals
							: undefined,
					carried: [original],
					withRetainedMeasurements: true,
				});
				if (residual) {
					delete active.values.sessionRuntimeScheduling.sdkWriteApprovalsSha256;
					active.manifest = parseAllDocuments(active.manifest)
						.map((document) => {
							const row = document.toJSON();
							for (const container of row.spec?.template?.spec?.containers ??
								[])
								if (container.env)
									container.env = container.env.filter(
										({ name }) =>
											name !== "AGENT_INFRA_SDK_SESSION_WRITE_APPROVALS_SHA256",
									);
							return JSON.stringify(row);
						})
						.join("\n---\n");
				}
				const h = harness({
					verifyInstallation: !residual,
					selectedRelease: active.values.deploymentRelease,
					rollbackHistory: { 111: original, 112: active },
					historyManifest: active.manifest,
					bridgeMeasurement: active,
					sdkRolloutReadback: true,
					appSource: { sdkWriteApproval: true },
				});
				scenario.after(h.cleanup);
				assert.equal(
					h.run("plan", { DEPLOY_COMMAND: "verify" }),
					residual ? 1 : 0,
					h.receipt().error,
				);
				if (!residual) {
					assert.equal(h.receipt().sdkSessionWrite?.phase, sdkWritePhase);
					assert.equal(h.receipt().sdkSessionWrite?.revision, 112);
					if (sdkWritePhase === "compatibility") {
						executorCheckout(h);
						assert.equal(
							h.run("plan", {
								DEPLOY_COMMAND: "deploy",
								DEPLOY_VERSION: compatibleRecoveryRelease.version,
							}),
							0,
							h.receipt().error,
						);
						const overlay = JSON.parse(
							readFileSync(
								join(
									h.root,
									"temp/deploy-executor/sdk-session-write-values.json",
								),
								"utf8",
							),
						);
						assert.equal(
							overlay.sessionRuntimeScheduling.sdkWritePhase,
							"compatibility",
						);
						assert.equal(
							overlay.sessionRuntimeScheduling.sdkWriteApprovalsSha256,
							active.values.sessionRuntimeScheduling.sdkWriteApprovalsSha256,
						);
						assert.ok(h.calls().every((call) => !/ prod deploy\b/u.test(call)));
					}
				} else
					assert.match(
						h.receipt().error,
						/DEPLOY_SESSION_RECOVERY_READBACK_UNPROVEN/u,
					);
			},
		);
	}
});

test("standalone Verify reconstructs original SDK approvals from the deployed revision and accepted Helm history", async (t) => {
	const original = sessionHistorySnapshot("acs", previousRecoveryRelease);
	const active = sessionHistorySnapshot("eci", {
		...candidateRecoveryRelease,
		carried: [original],
		withRetainedMeasurements: true,
	});
	for (const [name, historical, passes] of [
		["original release still in Helm history", original, true],
		[
			"source App remeasured the original SDK",
			sessionHistorySnapshot("acs", {
				...previousRecoveryRelease,
				observedAt: 15,
			}),
			false,
		],
		[
			"original release absent from accepted history",
			{ ...original, status: "failed" },
			false,
		],
	]) {
		await t.test(name, (scenario) => {
			const h = harness({
				verifyInstallation: passes,
				selectedRelease: active.values.deploymentRelease,
				rollbackHistory: { 111: historical, 112: active },
				historyManifest: active.manifest,
				bridgeMeasurement: active,
			});
			scenario.after(h.cleanup);
			assert.equal(
				h.run("plan", {
					DEPLOY_COMMAND: "verify",
					REQUIRE_RETAINED_SDK_ORIGINALS: "1",
				}),
				passes ? 0 : 1,
				h.receipt().error,
			);
			if (!passes) {
				assert.match(
					h.receipt().error,
					/DEPLOY_SESSION_RECOVERY_CAPACITY_UNPROVEN/u,
				);
				assert.ok(!h.calls().includes("deploy.sh prod verify"));
				return;
			}
			const authority = readRetainedSdkOriginals(
				join(h.root, "temp", "deploy-executor", "retained-sdk-originals.json"),
				candidateRecoveryRelease.appSource,
				{
					namespace: "agent-infra",
					clusterUid: "test-cluster",
					namespaceUid: "11111111-1111-4111-8111-111111111111",
					installationId: "fixture",
				},
			);
			assert.equal(authority.revision, 112);
			assert.equal(authority.originals.length, 2);
			for (const { sourceSha, profile } of authority.originals) {
				assert.equal(sourceSha, previousRecoveryRelease.appSource);
				assert.equal(profile.imageDigest, previousRecoveryRelease.codexDigest);
			}
		});
	}
});

test("cross-release Plan and Apply stop before writes if the original approval file cannot be created", (t) => {
	const old = sessionHistorySnapshot("acs", previousRecoveryRelease);
	const candidate = sessionHistorySnapshot("eci", candidateRecoveryRelease);
	const baseline = sessionHistorySnapshot("acs", {
		...previousRecoveryRelease,
		carried: [candidate],
	});
	const next = sessionHistorySnapshot("eci", {
		...candidateRecoveryRelease,
		carried: [old],
	});
	const options = {
		selectedRelease: next.values.deploymentRelease,
		rollbackHistory: { 111: baseline, 112: baseline },
		historyManifest: next.manifest,
		bridgeMeasurement: next,
		acceptance: true,
	};
	const h = harness(options);
	t.after(h.cleanup);
	const input = {
		DEPLOY_COMMAND: "deploy",
		DEPLOY_VERSION: candidateRecoveryRelease.version,
	};
	const blocksFile = { BLOCK_RETAINED_SDK_ORIGINALS: "1" };
	const refused = harness(options);
	t.after(refused.cleanup);
	assert.equal(
		refused.run("plan", { ...input, ...blocksFile }),
		1,
		refused.receipt().error,
	);
	assert.match(
		refused.receipt().error,
		/DEPLOY_SESSION_RECOVERY_CAPACITY_UNPROVEN/u,
	);
	assert.ok(
		refused.calls().every((call) => / prod (?:gate|diff)\b/u.test(call)),
	);
	assert.equal(h.run("plan", input), 0, h.receipt().error);
	const plan = h.uploadAdministratorPlan();
	const recovery = h.receipt().sessionRecovery.binding;
	const release = releaseIdentity(h);
	executorCheckout(h);
	assert.equal(
		h.run("apply", {
			...deployApply,
			...input,
			...plan,
			...blocksFile,
			PLANNED_RELEASE: release,
			PLANNED_SESSION_RECOVERY: recovery,
		}),
		1,
		h.receipt().error,
	);
	assert.match(h.receipt().error, /DEPLOY_SESSION_RECOVERY_CAPACITY_UNPROVEN/u);
	assert.ok(h.calls().every((call) => / prod (?:gate|diff)\b/u.test(call)));
});

test("production Plan and Apply require cross-release Session recovery evidence", (t) => {
	const candidateRelease = candidateRecoveryRelease;
	const previousRelease = previousRecoveryRelease;
	const candidate = sessionHistorySnapshot("eci", candidateRelease);
	const input = {
		DEPLOY_COMMAND: "deploy",
		DEPLOY_VERSION: candidateRelease.version,
	};
	const original = sessionHistorySnapshot("acs", previousRelease);
	const earlierSdk = `sha256:${"f".repeat(64)}`;
	const historicalWithEarlierSdk = sessionHistorySnapshot("acs", {
		...previousRelease,
		eciOnlyRetained: [earlierSdk],
	});
	// This historical revision represents an installed compatibility bridge
	// that already adopted the candidate SDK's protected approvals.
	const compatiblePrevious = sessionHistorySnapshot("acs", {
		...previousRelease,
		eciOnlyRetained: [earlierSdk],
		carried: [candidate],
	});
	const withUnrelatedApprovals = sessionHistorySnapshot("acs", {
		...previousRelease,
		retainedNative: [`sha256:${"e".repeat(64)}`],
		retainedPi: [`sha256:${"d".repeat(64)}`],
		carried: [candidate],
	});
	const dropsEarlierSdkFromAtomic = sessionHistorySnapshot("acs", {
		...previousRelease,
		carried: [candidate],
	});
	const compatibleCandidate = sessionHistorySnapshot("eci", {
		...candidateRelease,
		carried: [historicalWithEarlierSdk],
	});
	const dropsEarlierSdk = sessionHistorySnapshot("eci", {
		...candidateRelease,
		carried: [original],
	});
	const replacesOriginalApprovals = sessionHistorySnapshot("eci", {
		...candidateRelease,
		retained: [previousRelease.codexDigest, earlierSdk],
	});
	for (const {
		baseline,
		next,
		planPasses,
		cached,
		measureBeforeDeploy,
		atomicFailure,
		movedArchive,
	} of [
		{
			baseline: sessionHistorySnapshot("acs", candidateRelease),
			next: candidate,
			planPasses: true,
		},
		{ baseline: original, next: candidate, planPasses: false },
		{
			baseline: compatiblePrevious,
			next: dropsEarlierSdk,
			planPasses: false,
			cached: true,
		},
		{
			baseline: dropsEarlierSdkFromAtomic,
			next: compatibleCandidate,
			planPasses: false,
			cached: true,
		},
		{
			baseline: compatiblePrevious,
			next: replacesOriginalApprovals,
			planPasses: false,
			cached: true,
		},
		{
			baseline: compatiblePrevious,
			next: compatibleCandidate,
			planPasses: true,
			measureBeforeDeploy: true,
		},
		{
			baseline: compatiblePrevious,
			next: compatibleCandidate,
			planPasses: true,
			cached: true,
		},
		{
			baseline: withUnrelatedApprovals,
			next: dropsEarlierSdk,
			planPasses: true,
			cached: true,
		},
		{
			baseline: compatiblePrevious,
			next: compatibleCandidate,
			planPasses: true,
			cached: true,
			atomicFailure: true,
		},
		{
			baseline: compatiblePrevious,
			next: compatibleCandidate,
			planPasses: true,
			cached: true,
			movedArchive: true,
		},
	]) {
		const h = harness({
			selectedRelease: next.values.deploymentRelease,
			rollbackHistory: { 111: baseline, 112: baseline },
			historyManifest: next.manifest,
			bridgeMeasurement: next,
			acceptance: measureBeforeDeploy,
			rollbackReadback: "mounted",
		});
		t.after(h.cleanup);
		if (cached)
			writeFileSync(
				join(h.root, "cache.json"),
				JSON.stringify({
					metadata: {
						name: "production-preflight-results",
						uid: "fixture-results",
						resourceVersion: "1",
					},
					data: { "results.gz": next.values.deploymentPreflightResults },
				}),
			);
		const planStatus = h.run("plan", input);
		const recoveryDiagnostic = readFileSync(
			join(h.root, "temp", "deploy-executor", "output.log"),
			"utf8",
		).match(/Session recovery evidence: [A-Z_]+/gu);
		assert.equal(
			planStatus,
			planPasses ? 0 : 1,
			[h.receipt().error, recoveryDiagnostic].filter(Boolean).join("\n"),
		);
		if (planPasses) {
			assert.equal(h.receipt().preflight, cached ? "reuse" : "required");
			assert.equal(h.receipt().sessionRecovery.revision, 112);
			if (cached || measureBeforeDeploy) {
				if (measureBeforeDeploy)
					assert.ok(h.receipt().preflightMeasurementKeys.length > 0);
				const plan = h.uploadAdministratorPlan();
				const identity = releaseIdentity(h);
				const recovery = h.receipt().sessionRecovery.binding;
				executorCheckout(h);
				if (movedArchive) {
					const path = join(h.root, "values-112.json");
					const values = JSON.parse(readFileSync(path, "utf8"));
					const [snapshot] = JSON.parse(
						gunzipSync(
							Buffer.from(values.deploymentPreflightResults, "base64"),
						),
					);
					const modifiedArchive = Buffer.from(
						JSON.stringify([snapshot], null, 2),
					);
					values.deploymentPreflightResults =
						gzipSync(modifiedArchive).toString("base64");
					writeFileSync(path, JSON.stringify(values));
				}
				const callsBeforeApply = h.calls().length;
				assert.equal(
					h.run("apply", {
						...deployApply,
						...input,
						...plan,
						PLANNED_RELEASE: identity,
						PLANNED_SESSION_RECOVERY: recovery,
						...(atomicFailure && { FAIL_ATOMIC_SESSION_UPGRADE: "1" }),
					}),
					atomicFailure || movedArchive ? 1 : 0,
					h.receipt().error,
				);
				const writes = h
					.calls()
					.slice(callsBeforeApply)
					.filter((call) => / prod (?:deploy|verify)$/u.test(call));
				if (measureBeforeDeploy) {
					assert.equal(h.receipt().preflight, "measured");
					const effects = h.calls().slice(callsBeforeApply);
					const measurement = effects.findIndex((call) =>
						/ prod preflight(?:-retained)?$/u.test(call),
					);
					assert.ok(
						measurement >= 0 &&
							measurement < effects.indexOf("deploy.sh prod diff"),
					);
				}
				if (movedArchive) {
					assert.match(h.receipt().error, /DEPLOY_SESSION_RECOVERY_MOVED/u);
					assert.deepEqual(writes, []);
					continue;
				}
				assert.deepEqual(
					writes,
					atomicFailure
						? ["deploy.sh prod deploy"]
						: ["deploy.sh prod deploy", "deploy.sh prod verify"],
				);
				assert.equal(
					h.receipt().sessionRecovery.restored,
					atomicFailure ? true : undefined,
				);
				assert.equal(h.receipt().revisionAfter, 113);
			}
			continue;
		}
		assert.equal(h.receipt().preflight, cached ? "reuse" : "required");
		assertFailureStage(h, "DEPLOY_STAGE_RECOVERY_EVIDENCE");
		if (cached) {
			assert.deepEqual(recoveryDiagnostic, [
				"Session recovery evidence: MISSING_OR_CHANGED_RETAINED_APPROVAL",
			]);
		}
		assert.match(
			h.receipt().error,
			/DEPLOY_SESSION_RECOVERY_CAPACITY_UNPROVEN/u,
		);
		const identity = releaseIdentity(h);
		const recovery = h.receipt().sessionRecovery?.binding;
		executorCheckout(h);
		assert.equal(
			h.run("apply", {
				...deployApply,
				...input,
				PLANNED_RELEASE: identity,
				...(recovery && { PLANNED_SESSION_RECOVERY: recovery }),
			}),
			1,
		);
		assert.match(
			h.receipt().error,
			/DEPLOY_SESSION_RECOVERY_CAPACITY_UNPROVEN/u,
		);
		assertFailureStage(h, "DEPLOY_STAGE_RECOVERY_EVIDENCE");
		assert.ok(h.calls().every((call) => / prod (?:gate|diff)\b/u.test(call)));
	}
});

test("protected cross-release CLI rejects invalid SDK measurement clocks before writes", async (t) => {
	for (const [description, corrupt] of [
		[
			"future completion inside a receipt envelope",
			(receipt) => ({
				receipt: { ...receipt, completedAt: 4102444800000 },
				completedAt: 10,
			}),
		],
		[
			"negative submission time",
			(receipt) => ({ ...receipt, submittedAt: -1 }),
		],
	]) {
		await t.test(description, (subtest) => {
			const old = sessionHistorySnapshot("acs", previousRecoveryRelease);
			const candidate = sessionHistorySnapshot("eci", {
				...candidateRecoveryRelease,
				wrapCapacityReceipt: (receipt) =>
					receipt.sessionRuntimePlacement?.compute === "acs"
						? corrupt(receipt)
						: receipt,
			});
			const baseline = sessionHistorySnapshot("acs", {
				...previousRecoveryRelease,
				carried: [candidate],
			});
			const next = sessionHistorySnapshot("eci", {
				...candidateRecoveryRelease,
				wrapCapacityReceipt: (receipt) =>
					receipt.sessionRuntimePlacement?.compute === "acs"
						? corrupt(receipt)
						: receipt,
				carried: [old],
			});
			const h = harness({
				selectedRelease: next.values.deploymentRelease,
				rollbackHistory: { 111: baseline, 112: baseline },
				historyManifest: next.manifest,
				bridgeMeasurement: next,
				acceptance: true,
			});
			subtest.after(h.cleanup);
			const input = {
				DEPLOY_COMMAND: "deploy",
				DEPLOY_VERSION: candidateRecoveryRelease.version,
			};
			const planStatus = h.run("plan", input);
			const planError = h.receipt().error;
			const plan = planStatus === 0 ? h.uploadAdministratorPlan() : {};
			const recovery = h.receipt().sessionRecovery?.binding;
			const identity = releaseIdentity(h);
			executorCheckout(h);
			const applyStatus = h.run("apply", {
				...deployApply,
				...input,
				...plan,
				PLANNED_RELEASE: identity,
				...(recovery && { PLANNED_SESSION_RECOVERY: recovery }),
			});
			assert.deepEqual(
				[planStatus, applyStatus],
				[1, 1],
				`production steps: ${h.calls().join(", ")}`,
			);
			assert.match(planError, /DEPLOY_SESSION_RECOVERY_CAPACITY_UNPROVEN/u);
			assert.match(
				h.receipt().error,
				/DEPLOY_SESSION_RECOVERY_CAPACITY_UNPROVEN/u,
			);
			assertFailureStage(h, "DEPLOY_STAGE_RECOVERY_EVIDENCE");
			assert.ok(h.calls().every((call) => / prod (?:gate|diff)\b/u.test(call)));
		});
	}
});

test("protected Apply measures only missing ACS capacity and supports a fully cached ECI recovery revision", (t) => {
	const original = sessionHistorySnapshot("eci", {
		retainBoth: false,
		providers: ["eci"],
	});
	const compatible = sessionHistorySnapshot("eci");
	const inputs = { DEPLOY_COMMAND: "deploy", CHECK_ACS_PREFLIGHT_RUNTIME: "1" };
	for (const current of [original, compatible]) {
		const options = {
			rollbackHistory: { 111: original, 112: current },
			historyManifest: compatible.manifest,
			bridgeMeasurement: compatible,
			acceptance: true,
		};
		const plan = harness(options);
		t.after(plan.cleanup);
		assert.equal(plan.run("plan", inputs), 0, plan.receipt().error);
		assert.equal(
			plan.receipt().preflight,
			current === original ? "required" : "reuse",
		);
		assert.match(plan.output(), /^approval_required=false$/mu);
		if (current === original)
			assert.equal(plan.receipt().preflightMeasurementKeys.length, 1);
		const artifact = plan.uploadAdministratorPlan();
		const planCalls = plan.calls().length;
		assert.equal(
			plan.run("apply", {
				...deployApply,
				...artifact,
				...inputs,
				APPROVAL_RESULT: "skipped",
				PLANNED_RELEASE: plan.output().match(/^release_identity=(.+)$/mu)[1],
				PLANNED_SESSION_RECOVERY: plan
					.output()
					.match(/^session_recovery=(.+)$/mu)[1],
			}),
			0,
			plan.receipt().error,
		);
		assert.equal(
			plan.receipt().preflight,
			current === original ? "measured" : "reuse",
		);
		assert.deepEqual(
			plan
				.calls()
				.slice(planCalls)
				.filter((call) => call.includes(" preflight")),
			current === original ? ["deploy.sh prod preflight-retained"] : [],
		);
		assert.ok(plan.calls().includes("deploy.sh prod deploy"));
		assert.ok(plan.calls().includes("deploy.sh prod verify"));
		if (current === original) {
			const data = plan.resultSecret().data;
			const records = JSON.parse(
				gunzipSync(Buffer.from(data["measurement-attempts.v1.gz"], "base64")),
			).records;
			const [attempt] = Object.values(records).flatMap(
				({ attempts = [] }) => attempts,
			);
			assert.equal(attempt.terminal.outcome, "passed");
			assert.match(attempt.adoptedArchiveSha256, /^[a-f0-9]{64}$/u);
			assert.match(data["results.gz"], /^[A-Za-z0-9+/]+=*$/u);
		}
	}
});

test("ordinary redeploy of an Agent ACS and Session ACS release uses the existing deploy gate", (t) => {
	const legacy = sessionHistorySnapshot("acs", {
		agentCompute: "acs",
		retainBoth: false,
		providers: ["acs"],
	});
	const h = harness({
		rollbackHistory: { 111: legacy, 112: legacy },
		historyManifest: legacy.manifest,
		bridgeMeasurement: legacy,
		acceptance: true,
	});
	t.after(h.cleanup);
	assert.equal(
		h.run("plan", { DEPLOY_COMMAND: "deploy" }),
		0,
		h.receipt().error,
	);
	assert.equal(h.receipt().sessionRecovery, undefined);
	assert.match(h.output(), /^approval_reasons=$/mu);
	const release = h.output().match(/^release_identity=(.+)$/mu)[1];
	const plan = h.uploadAdministratorPlan();
	assert.equal(
		h.run("apply", {
			...deployApply,
			...plan,
			PLANNED_RELEASE: release,
			APPROVAL_RESULT: "skipped",
		}),
		0,
		h.receipt().error,
	);
	assert.equal(h.receipt().sessionRecovery, undefined);
	assert.equal(h.receipt().preflight, "reuse");
	assert.ok(h.calls().includes("deploy.sh prod deploy"));
	assert.ok(
		!h.calls().some((call) => / prod preflight(?:-retained)?$/u.test(call)),
	);
});

test("protected rollback and deploy refuse to remove the only admission for existing ACS Sessions", (t) => {
	const current = sessionHistorySnapshot("acs", {
		agentCompute: "acs",
		retainBoth: false,
		providers: ["acs"],
	});
	const target = sessionHistorySnapshot("eci", { retainBoth: false });
	const rollback = { DEPLOY_COMMAND: "rollback", DEPLOY_REVISION: "111" };
	const deploy = { DEPLOY_COMMAND: "deploy" };
	for (const request of [rollback, deploy]) {
		const h = harness({
			rollbackHistory: { 111: target, 112: current },
			historyManifest: target.manifest,
		});
		t.after(h.cleanup);
		assert.equal(h.run("plan", request), 1);
		assert.match(
			h.receipt().error,
			/DEPLOY_SESSION_RECOVERY_INVENTORY_UNKNOWN/u,
		);
		const planned = h.output().match(/^release_identity=(.+)$/mu)[1];
		assert.equal(
			h.run("apply", { ...deployApply, ...request, PLANNED_RELEASE: planned }),
			1,
		);
		assert.match(
			h.receipt().error,
			/DEPLOY_SESSION_RECOVERY_INVENTORY_UNKNOWN/u,
		);
		assert.doesNotMatch(h.kubeCalls(), /\bexec\b|patch secret production-/u);
		assert.ok(
			!h
				.calls()
				.some((call) =>
					/ prod (?:rollback|deploy|preflight(?:-retained)?)\b/u.test(call),
				),
		);
	}
});

test("protected Apply switches the default to ACS using the bound ACS target and the existing ECI capacity", (t) => {
	const baseline = sessionHistorySnapshot("eci");
	const candidate = sessionHistorySnapshot("acs");
	const h = harness({
		rollbackHistory: { 111: baseline, 112: baseline },
		historyManifest: candidate.manifest,
		bridgeMeasurement: candidate,
		acceptance: true,
	});
	t.after(h.cleanup);
	const inputs = { DEPLOY_COMMAND: "deploy", CHECK_ACS_PREFLIGHT_RUNTIME: "1" };
	assert.equal(h.run("plan", inputs), 0, h.receipt().error);
	assert.equal(h.receipt().preflightMeasurementKeys.length, 1);
	assert.equal(h.receipt().sessionRecovery.revision, 112);
	const plan = h.uploadAdministratorPlan();
	const binding = h.receipt().sessionRecovery.binding;
	const release = h.output().match(/^release_identity=(.+)$/mu)[1];
	const planCalls = h.calls().length;
	assert.equal(
		h.run("apply", {
			...deployApply,
			...inputs,
			...plan,
			APPROVAL_RESULT: "skipped",
			PLANNED_SESSION_RECOVERY: binding,
			PLANNED_RELEASE: release,
		}),
		0,
		readFileSync(
			join(h.root, "temp", "deploy-executor", "output.log"),
			"utf8",
		).slice(-3200),
	);
	assert.equal(h.receipt().preflight, "measured");
	const effects = h
		.calls()
		.slice(planCalls)
		.filter((call) =>
			/ prod (?:preflight(?:-retained)?|deploy|verify)$/u.test(call),
		);
	assert.deepEqual(effects, [
		"deploy.sh prod preflight",
		"deploy.sh prod deploy",
		"deploy.sh prod verify",
	]);
	const active = JSON.parse(
		gunzipSync(
			Buffer.from(baseline.values.deploymentPreflightResults, "base64"),
		),
	)[0];
	const [applied] = JSON.parse(
		gunzipSync(
			Buffer.from(
				readFileSync(join(h.root, "current-archive"), "utf8"),
				"base64",
			),
		),
	);
	const eciReceipt = Object.entries(active.files).find(
		([key, bytes]) =>
			key.startsWith("evidence/capacity/") &&
			JSON.parse(Buffer.from(bytes, "base64")).computeInstanceId === "eci-test",
	);
	assert.ok(eciReceipt);
	const [key, bytes] = eciReceipt;
	assert.equal(applied.files[key], bytes);
	assert.notEqual(applied.capacity, active.capacity);
});

test("an ECI recovery revision selects an independent ACS measurement for its exact SDK binding", () => {
	const history = {
		ordinary: sessionHistorySnapshot("eci", { retainBoth: false }),
		eci: sessionHistorySnapshot("eci"),
		acs: sessionHistorySnapshot("acs"),
	};
	const release = history.eci.values.deploymentRelease;
	const releaseBinding = {
		templateId: "codex",
		driver: "codex",
		protocol: "openai-responses-v1",
		imageDigest: release.manifests["templates-amd64"].images.codex.digest,
		transport: "paseo-sdk-pod",
	};
	const input = {
		namespace: "agent-infra",
		release,
		releaseBinding,
		workerBindings: [releaseBinding],
	};
	assert.equal(
		sdkSessionRecoveryMeasurement({
			...input,
			manifest: history.ordinary.manifest,
		}),
		undefined,
	);
	const acs = sdkSessionRecoveryMeasurement({
		...input,
		manifest: history.eci.manifest,
	});
	const eci = sdkSessionRecoveryMeasurement({
		...input,
		manifest: history.acs.manifest,
	});
	assert.deepEqual(acs.compute, { agent: "eci", session: "acs" });
	assert.deepEqual(acs.policy.sessionRuntimePlacement, {
		compute: "acs",
		architecture: "amd64",
	});
	assert.deepEqual(eci.compute, { agent: "eci", session: "eci" });
	assert.equal(eci.policy.sessionRuntimePlacement, undefined);
	assert.notEqual(acs.resourceConfigurationHash, eci.resourceConfigurationHash);
	assert.throws(
		() =>
			sdkSessionRecoveryMeasurement({
				...input,
				manifest: history.eci.manifest,
				releaseBinding: { ...input.releaseBinding, transport: undefined },
			}),
		/SESSION_RECOVERY_RELEASE_DRIFT/u,
	);
});

test("the production deploy and rollback use the protected executor tree and private evidence in both phases", (t) => {
	const evidence = '{"probe":"private-network-evidence"}\n';
	const rollback = '{"probe":"private-rollback-evidence"}\n';
	const config = '{"worker":"private-network-config"}\n';
	const h = harness({
		networkEvidence: evidence,
		rollbackEvidence: rollback,
		networkConfig: config,
		acceptance: true,
	});
	t.after(h.cleanup);
	for (const command of ["deploy", "rollback"]) {
		let plannedRelease;
		for (const phase of ["plan", "apply"]) {
			assert.equal(
				h.run(phase, {
					DEPLOY_COMMAND: command,
					...(command === "rollback" && { DEPLOY_REVISION: "111" }),
					...(phase === "apply" && { PLANNED_RELEASE: plannedRelease }),
					PLANNED_HELM_COMMIT: helmSha,
					APPROVAL_RESULT: "success",
					AGENT_INFRA_NETWORKPOLICY_SOURCE_TREE: otherSha,
					AGENT_INFRA_NETWORKPOLICY_EVIDENCE_FILE: "/untrusted",
					AGENT_INFRA_NETWORKPOLICY_ROLLBACK_EVIDENCE_FILE: "/untrusted",
					AGENT_INFRA_NETWORKPOLICY_ENFORCER_CONFIG_FILE: "/untrusted",
					AGENT_INFRA_NETWORKPOLICY_RELEASE_REVISIONS: "/untrusted",
					AGENT_INFRA_PUBLICATION_WORKER_VALUES_FILE: "/untrusted",
					AGENT_INFRA_CHART_DIR: "/untrusted",
					AGENT_INFRA_RELEASE_FILE: "/untrusted",
				}),
				0,
				h.receipt().error,
			);
			if (phase === "plan")
				plannedRelease = [
					...h.output().matchAll(/^release_identity=([a-f0-9]{64})$/gmu),
				].at(-1)?.[1];
			const input = h.networkInputs().at(-1);
			// #5096: deploy.sh requires a chart for deploy and rollback publication checks.
			// #5506: deploy renders the App source chart; rollback checks with the executor chart.
			assert.equal(
				input.chartDir,
				command === "rollback"
					? executorChart
					: join(
							h.env().RUNNER_TEMP,
							"deploy-executor/app-chart/deploy/ack/chart",
						),
				`${command} ${phase}`,
			);
			if (command === "rollback") assert.equal(input.releaseFile, undefined);
			else
				assert.ok(
					input.releaseFile && input.releaseFile !== "/untrusted",
					input.releaseFile,
				);
			assert.equal(input.tree, executorTree);
			assert.equal(input.workspace, h.env().GITHUB_WORKSPACE);
			assert.deepEqual(JSON.parse(input.revisions.bytes), {
				release: "agent-infra",
				namespace: "agent-infra",
				revisions: command === "rollback" ? [111, 112] : [112],
			});
			assert.equal(input.revisions.mode, 0o600);
			if (command === "deploy") {
				assert.equal(input.publicationWorkerValues.mode, 0o600);
				assert.deepEqual(JSON.parse(input.publicationWorkerValues.bytes), {
					configuration: {
						worker: {
							"template-publication.mjs": Buffer.from(
								"export const appPublication = true;\n",
							).toString("base64"),
						},
					},
				});
			} else assert.equal(input.publicationWorkerValues, undefined);
			for (const [receipt, bytes] of [
				[input.evidence, evidence],
				[input.rollbackEvidence, rollback],
				[input.enforcerConfig, config],
			]) {
				assert.equal(receipt.bytes, bytes);
				assert.equal(receipt.mode, 0o600);
				assert(!existsSync(receipt.path));
			}
			assert.doesNotMatch(
				JSON.stringify(h.receipt()) + h.summary(),
				/private-(network|rollback)-evidence/u,
			);
		}
	}
});

// #5509: the tag changes only the Codex image against the deployed revision, and
// the selected App's publication module derives bindings from the standing identity.
const liveCodexImage = `sha256:${"c".repeat(64)}`;
const companionValues = {
	configuration: {
		worker: {
			"template-publication.mjs": Buffer.from(
				"export const appPublication = true;\nexport const deploymentDerivedBindings = true;\n",
			).toString("base64"),
		},
	},
};
const derivedPublicationIds = {
	claude: "v1-2-2-claude",
	codex: "v1-2-3-codex",
	opencode: "v1-2-2-opencode",
	pi: "v1-2-2-pi",
};

test("#5509 AC-2 Plan selects version-derived IDs and the same tag yields the same IDs", (t) => {
	const h = harness({
		acceptance: true,
		templatePublication: true,
		liveCodexDigest: liveCodexImage,
	});
	t.after(h.cleanup);
	const tag = { DEPLOY_COMMAND: "deploy", DEPLOY_VERSION: "v1.2.3" };
	const planned = [];
	for (let run = 0; run < 2; run++) {
		assert.equal(h.run("plan", tag), 0, h.receipt().error);
		const overlay = h.networkInputs().at(-1).publicationWorkerValues;
		assert.equal(overlay.mode, 0o600);
		planned.push([JSON.parse(overlay.bytes), h.receipt().templatePublication]);
	}
	assert.deepEqual(planned[0], planned[1]);
	assert.deepEqual(planned[0], [
		{
			...companionValues,
			automaticTemplatePublication: { publicationIds: derivedPublicationIds },
		},
		{ publicationIds: derivedPublicationIds, changed: ["codex"] },
	]);
	// The Plan gate checks the standing identity in deploy mode; it never prepares.
	assert.deepEqual(JSON.parse(h.networkInputs().at(-1).publicationDeployment), {
		run: "42",
		attempt: "1",
		approval: "plan",
		version: "v1.2.3",
	});
	assert.match(
		h.summary(),
		/\| Template publication \| claude v1-2-2-claude, codex v1-2-3-codex \(new\), opencode v1-2-2-opencode, pi v1-2-2-pi \|/u,
	);
});

test("#5509 AC-1 a deploy that publishes a changed template completes in one Apply", (t) => {
	const h = harness({
		acceptance: true,
		templatePublication: true,
		liveCodexDigest: liveCodexImage,
		capacity: '{"storageSize":"2Gi"}',
		measuredValidation: '{"measured":"private-fixture"}',
	});
	t.after(h.cleanup);
	const tag = { DEPLOY_COMMAND: "deploy", DEPLOY_VERSION: "v1.2.3" };
	assert.equal(h.run("plan", tag), 0, h.receipt().error);
	assert.equal(h.receipt().preflight, "required");
	const identity = h.output().match(/^release_identity=([a-f0-9]{64})$/mu)[1];
	const before = h.calls().length;
	assert.equal(
		h.run("apply", {
			...tag,
			...h.uploadAdministratorPlan(),
			PLANNED_RELEASE: identity,
			PLANNED_EXECUTOR_SHA: executorSha,
			PLANNED_HELM_COMMIT: helmSha,
			APPROVAL_RESULT: "skipped",
		}),
		0,
		h.receipt().error,
	);
	assert.equal(h.receipt().passed, true);
	assert.equal(h.receipt().preflight, "measured");
	assert.deepEqual(h.receipt().templatePublication, {
		publicationIds: derivedPublicationIds,
		changed: ["codex"],
	});
	// Measurement, adoption, the full gate and the Helm write all happen in this one Apply.
	const calls = h.calls().slice(before);
	assert.ok(calls.includes("deploy.sh prod preflight"));
	assert.equal(
		calls.filter((call) => call === "deploy.sh prod deploy").length,
		1,
	);
	assert.ok(
		calls.indexOf("deploy.sh prod preflight") <
			calls.indexOf("deploy.sh prod deploy"),
	);
	const deployed = h
		.networkInputs()
		.filter((input) => input.command === "deploy");
	assert.equal(deployed.length, 1);
	assert.deepEqual(JSON.parse(deployed[0].publicationWorkerValues.bytes), {
		...companionValues,
		automaticTemplatePublication: { publicationIds: derivedPublicationIds },
	});
	// deploy.sh prepares and activates after the Helm upgrade with these public run facts.
	assert.deepEqual(JSON.parse(deployed[0].publicationDeployment), {
		run: "42",
		attempt: "1",
		approval: "skipped",
		version: "v1.2.3",
	});
	assert.match(
		h.stdout(),
		/Standard template publication v1-2-3-codex: after the Helm upgrade and smoke this Apply prepares each ID with the deployment publication identity and activates it; no administrator step is needed\./u,
	);
	for (const output of [
		h.stdout(),
		h.stderr(),
		JSON.stringify(h.receipt()),
		h.summary(),
	])
		assert.doesNotMatch(output, /old-|127\.0\.0\.1|private-fixture/u);
});

test("#5509 Apply refuses publication IDs that differ from its Plan", (t) => {
	const h = harness({
		acceptance: true,
		templatePublication: true,
		liveCodexDigest: liveCodexImage,
	});
	t.after(h.cleanup);
	const tag = { DEPLOY_COMMAND: "deploy", DEPLOY_VERSION: "v1.2.3" };
	assert.equal(h.run("plan", tag), 0, h.receipt().error);
	const identity = h.output().match(/^release_identity=([a-f0-9]{64})$/mu)[1];
	const planPath = join(h.env().RUNNER_TEMP, "deploy-receipt.json");
	const plan = JSON.parse(readFileSync(planPath, "utf8"));
	plan.templatePublication.publicationIds.codex = "v1-2-4-codex";
	writeFileSync(planPath, JSON.stringify(plan));
	const before = h.calls().length;
	assert.equal(
		h.run("apply", {
			...tag,
			...h.uploadAdministratorPlan(),
			PLANNED_RELEASE: identity,
			PLANNED_EXECUTOR_SHA: executorSha,
			PLANNED_HELM_COMMIT: helmSha,
			APPROVAL_RESULT: "skipped",
		}),
		1,
	);
	assert.match(
		h.receipt().error,
		/^DEPLOY_RELEASE_MOVED: the standard template publication IDs differ from the Plan/u,
	);
	assert.ok(!h.calls().slice(before).includes("deploy.sh prod deploy"));
});

test("#5509 an App whose module cannot derive bindings keeps the deployment repository's publication IDs", (t) => {
	// Publication is enabled with hand-written IDs, but the App predates derived bindings.
	const h = harness({
		acceptance: true,
		templatePublication: "app-without-derived-bindings",
		liveCodexDigest: liveCodexImage,
	});
	t.after(h.cleanup);
	assert.equal(
		h.run("plan", { DEPLOY_COMMAND: "deploy", DEPLOY_VERSION: "v1.2.3" }),
		0,
		h.receipt().error,
	);
	assert.equal(h.receipt().templatePublication, undefined);
	const input = h.networkInputs().at(-1);
	assert.equal(input.publicationDeployment, undefined);
	assert.deepEqual(JSON.parse(input.publicationWorkerValues.bytes), {
		configuration: {
			worker: {
				"template-publication.mjs": Buffer.from(
					"export const appPublication = true;\n",
				).toString("base64"),
			},
		},
	});
});

test("a selected App that predates the publication companion keeps the no-overlay path", (t) => {
	const h = harness({ acceptance: true });
	t.after(h.cleanup);
	assert.equal(
		h.run("apply", {
			...deployApply,
			TEST_APP_COMPANION_MISSING: "1",
			AGENT_INFRA_PUBLICATION_WORKER_VALUES_FILE: "/untrusted",
		}),
		0,
	);
	assert.equal(h.receipt().passed, true);
});

test("a selected App with an empty publication companion keeps the no-overlay path", (t) => {
	const h = harness({ acceptance: true });
	t.after(h.cleanup);
	assert.equal(
		h.run("apply", {
			...deployApply,
			TEST_APP_COMPANION_EMPTY: "1",
		}),
		0,
	);
	assert.equal(h.receipt().passed, true);
});

test("deployment supplies only the optional evidence held by its protected input", (t) => {
	const h = harness({ networkEvidence: "forward evidence" });
	t.after(h.cleanup);
	assert.equal(
		h.run("plan", {
			DEPLOY_COMMAND: "rollback",
			DEPLOY_REVISION: "111",
			AGENT_INFRA_NETWORKPOLICY_ROLLBACK_EVIDENCE_FILE: "/untrusted",
		}),
		0,
		h.receipt().error,
	);
	const input = h.networkInputs().at(-1);
	assert.equal(input.evidence.bytes, "forward evidence");
	assert.equal(input.rollbackEvidence, undefined);
});

test("a mismatched executor commit prevents the rollback check from running", (t) => {
	const h = harness();
	t.after(h.cleanup);
	assert.equal(
		h.run("plan", {
			DEPLOY_COMMAND: "rollback",
			DEPLOY_REVISION: "111",
			GITHUB_SHA: sourceSha,
		}),
		1,
	);
	assert.match(h.receipt().error, /DEPLOY_EXECUTOR_SOURCE_INVALID/u);
	assert.deepEqual(h.calls(), []);
});

test("deploy completes verification and revision readback without business acceptance credentials", (t) => {
	const h = harness();
	t.after(h.cleanup);
	assert.equal(
		h.run("apply", {
			DEPLOY_COMMAND: "deploy",
			PLANNED_HELM_COMMIT: helmSha,
			PLANNED_REASONS: "",
			APPROVAL_RESULT: "skipped",
		}),
		0,
	);
	assert.deepEqual(
		h.calls().map((call) => call.split(" ")[2]),
		["diff", "gate", "diff", "gate", "gate", "deploy", "verify"],
	);
	assert.equal(h.receipt().accept, undefined);
	assert.equal(h.receipt().revisionAfter, 112);
});

test("private standard template admission prepares its selected-source dependencies before the plan gate", (t) => {
	const h = harness({ standardTemplateRegistry: true });
	t.after(h.cleanup);
	assert.equal(h.run("plan", { DEPLOY_COMMAND: "deploy" }), 0);
	assert.match(
		h.toolCalls(),
		/pnpm install .*--filter @agent-infra\/image-registry\.\.\./u,
	);
	assert.match(
		h.toolCalls(),
		/^pnpm .*--filter @agent-infra\/image-registry\.\.\.(?: --filter [^ ]+)* run build$/mu,
	);
});

for (const signal of ["SIGINT", "SIGTERM"])
	test(`the workflow entry forwards a runner cancellation to the protected Task process with ${signal}`, async (t) => {
		const h = harness({ acceptance: true });
		t.after(h.cleanup);
		const marker = join(h.env().RUNNER_TEMP, "signal");
		const child = spawn(
			"bash",
			["-c", 'exec "$1" "$2" plan', "step", process.execPath, deployScript],
			{
				env: h.env({ DEPLOY_COMMAND: "accept", SIGNAL_TEST_MARKER: marker }),
				stdio: "ignore",
			},
		);
		t.after(() => child.kill());
		const exit = once(child, "exit");
		for (
			let i = 0;
			!existsSync(marker) && i < 300 && child.exitCode === null;
			i++
		)
			await delay(100);
		assert.ok(existsSync(marker));
		child.kill(signal);
		assert.equal((await exit)[0], 1);
		assert.equal(readFileSync(`${marker}.received`, "utf8"), "cleaned");
		assert.equal(h.receipt().accept.passed, false);
		assert.equal(
			h
				.taskCalls()
				.filter(
					([type, method, path]) =>
						type === "fetch" && method === "POST" && path.endsWith("/cancel"),
				).length,
			1,
		);
		assert.deepEqual(h.calls(), []);
	});

const dispatchExecutor = {
	dispatchSha: executorSha,
	sha: executorSha,
	relation: "dispatch",
};
const appModules = [
	"deploy/ack/chart",
	"deploy/ack/template-model-preflight.mjs",
	"deploy/ack/template-validation.mjs",
];
const appChart = (h) =>
	join(h.env().RUNNER_TEMP, "deploy-executor/app-chart/deploy/ack/chart");
// Every private entry call of the run came from the dispatch executor with the App source chart.
function assertDispatchCalls(h, calls) {
	assert.ok(calls.length > 0);
	for (const call of calls)
		assert.deepEqual(call, {
			command: call.command,
			sha: executorSha,
			workspace: h.env().GITHUB_WORKSPACE,
			chart: appChart(h),
		});
}

test("#5506 deploy, diff, verify and accept run the dispatch orchestration and load only the App source modules", (t) => {
	const h = harness({ verifyInstallation: true, acceptance: true });
	t.after(h.cleanup);
	for (const extra of [
		{ DEPLOY_COMMAND: "diff", DEPLOY_VERSION: "v1.2.3" },
		{ DEPLOY_COMMAND: "deploy", DEPLOY_VERSION: "v1.2.3" },
		{ DEPLOY_COMMAND: "verify" },
		{ DEPLOY_COMMAND: "accept" },
	]) {
		const before = h.executorCalls().length;
		assert.equal(h.run("plan", extra), 0, h.receipt().error);
		const receipt = h.receipt();
		assert.deepEqual(receipt.executor, dispatchExecutor, extra.DEPLOY_COMMAND);
		// The protected Task entry still uses the selected App chart. The other commands also import both scripts.
		assert.deepEqual(
			receipt.appModules,
			extra.DEPLOY_COMMAND === "accept" ? [appModules[0]] : appModules,
			extra.DEPLOY_COMMAND,
		);
		assert.equal(receipt.sourceSha, sourceSha, extra.DEPLOY_COMMAND);
		if (extra.DEPLOY_COMMAND === "verify") {
			assert.deepEqual(h.executorCalls().slice(before), []);
			assert.ok(h.verifyReads().includes("capacity"));
		} else if (extra.DEPLOY_COMMAND === "accept") {
			assert.deepEqual(h.executorCalls().slice(before), []);
			const [entry] = h.taskCalls();
			assert.deepEqual(entry.slice(0, 2), [
				"command",
				join(dirname(deployScript), "production-task-acceptance-command.ts"),
			]);
		} else assertDispatchCalls(h, h.executorCalls().slice(before));
		assert.match(
			readFileSync(join(appChart(h), "Chart.yaml"), "utf8"),
			/# app-source-fixture\n$/u,
		);
		assert.equal(
			realpathSync(join(appChart(h), "..", "template-publication-run.ts")),
			realpathSync(join(dirname(deployScript), "template-publication-run.ts")),
		);
		if (extra.DEPLOY_COMMAND === "deploy") {
			// The private entry starts the publication transport through this link; its check failure reaches the caller.
			const transport = spawnSync(
				process.execPath,
				[join(appChart(h), "..", "template-publication-run.ts"), "check"],
				{ cwd: h.root, encoding: "utf8", timeout: 60_000 },
			);
			assert.equal(transport.status, 1, transport.stderr);
			assert.equal(
				transport.stderr,
				"PRODUCTION_PUBLICATION_CHANNEL_UNAVAILABLE\n",
			);
		}
		if (extra.DEPLOY_COMMAND === "diff")
			for (const name of ["deploy_identity", "release_identity"])
				assert.equal(
					h.output().match(new RegExp(`^${name}=`, "gmu"))?.length,
					1,
					name,
				);
		if (extra.DEPLOY_COMMAND === "accept") {
			assert.equal(receipt.accept.passed, true);
			assert.equal(receipt.accept.revision, 112);
		}
	}
	assert.doesNotMatch(
		readFileSync(join(executorChart, "Chart.yaml"), "utf8"),
		/app-source-fixture/u,
	);
	assert.ok(
		h
			.summary()
			.includes(
				"| App source modules | deploy/ack/chart, deploy/ack/template-model-preflight.mjs, deploy/ack/template-validation.mjs |",
			),
	);
	assert.doesNotMatch(h.summary(), /Executor commit/u);

	// An App source equal to the dispatch commit needs no protected main comparison.
	const same = harness({ verifyInstallation: true });
	t.after(same.cleanup);
	writeFileSync(
		join(same.env().RUNNER_TEMP, "executor-commit.json"),
		JSON.stringify({ sha: sourceSha, tree: { sha: executorTree } }),
	);
	assert.equal(
		same.run("plan", { DEPLOY_COMMAND: "verify", GITHUB_SHA: sourceSha }),
		0,
		same.receipt().error,
	);
	assert.deepEqual(same.receipt().executor, {
		dispatchSha: sourceSha,
		sha: sourceSha,
		relation: "dispatch",
	});
	assert.deepEqual(same.receipt().appModules, appModules);
	assert.ok(same.verifyReads().includes("capacity"));
});

test("#5506 verify with a version accepts only the deployed publication", (t) => {
	const h = harness();
	t.after(h.cleanup);
	const file = join(h.root, "initial-values.json");
	const values = JSON.parse(readFileSync(file, "utf8"));
	values.deploymentRelease.source.releaseRun = 124;
	writeFileSync(file, JSON.stringify(values));
	assert.equal(
		h.run("plan", { DEPLOY_COMMAND: "verify", DEPLOY_VERSION: "v1.2.3" }),
		1,
	);
	assert.match(
		h.receipt().error,
		/^DEPLOY_VERSION_INVALID: verify accepts only the deployed version/u,
	);
	assert.deepEqual(h.calls(), []);
	assert.deepEqual(h.executorCalls(), []);
});

test("#5506 a Plan and Apply deploy run the dispatch commit with the App source chart", (t) => {
	const h = harness({ acceptance: true });
	t.after(h.cleanup);
	const tag = { DEPLOY_COMMAND: "deploy", DEPLOY_VERSION: "v1.2.3" };
	assert.equal(h.run("plan", tag), 0, h.receipt().error);
	assert.deepEqual(h.receipt().executor, dispatchExecutor);
	const identity = h.output().match(/^release_identity=([a-f0-9]{64})$/mu)[1];
	const executor = h.output().match(/^executor_sha=([a-f0-9]{40})$/mu)[1];
	assert.equal(executor, executorSha);
	const artifact = h.uploadAdministratorPlan();
	const before = h.executorCalls().length;
	assert.equal(
		h.run("apply", {
			...tag,
			...artifact,
			PLANNED_RELEASE: identity,
			PLANNED_EXECUTOR_SHA: executor,
			PLANNED_HELM_COMMIT: helmSha,
			APPROVAL_RESULT: "skipped",
			ACTIONS_RUNTIME_TOKEN: "synthetic-artifact-token",
			ACTIONS_RESULTS_URL: "https://artifacts.invalid",
		}),
		0,
		h.receipt().error,
	);
	assert.deepEqual(h.receipt().executor, dispatchExecutor);
	assert.deepEqual(h.receipt().appModules, appModules);
	assert.ok(h.calls().some((call) => call.split(" ")[2] === "deploy"));
	const calls = h.executorCalls().slice(before);
	assert.ok(calls.some((call) => call.command === "deploy"));
	assertDispatchCalls(h, calls);
});

test("#5506 an App source that carries its own executor is deployed by the dispatch orchestration", (t) => {
	const h = harness({
		verifyInstallation: true,
		acceptance: true,
		appSource: { legacyExecutor: true },
	});
	t.after(h.cleanup);
	const legacy = join(h.root, "legacy-executor-ran");
	for (const extra of [
		{ DEPLOY_COMMAND: "diff", DEPLOY_VERSION: "v1.2.3" },
		{ DEPLOY_COMMAND: "verify" },
		{ DEPLOY_COMMAND: "accept" },
	]) {
		assert.equal(h.run("plan", extra), 0, h.receipt().error);
		assert.deepEqual(
			h.receipt().executor,
			dispatchExecutor,
			extra.DEPLOY_COMMAND,
		);
		assert.equal(existsSync(legacy), false, extra.DEPLOY_COMMAND);
	}
	const tag = { DEPLOY_COMMAND: "deploy", DEPLOY_VERSION: "v1.2.3" };
	assert.equal(h.run("plan", tag), 0, h.receipt().error);
	const identity = h.output().match(/^release_identity=([a-f0-9]{64})$/mu)[1];
	assert.equal(
		h.run("apply", {
			...tag,
			...h.uploadAdministratorPlan(),
			PLANNED_RELEASE: identity,
			PLANNED_EXECUTOR_SHA: executorSha,
			PLANNED_HELM_COMMIT: helmSha,
			APPROVAL_RESULT: "skipped",
		}),
		0,
		h.receipt().error,
	);
	assert.deepEqual(h.receipt().executor, dispatchExecutor);
	assert.ok(h.calls().includes("deploy.sh prod deploy"));
	assert.equal(existsSync(legacy), false);
});

test("#5506 an App source chart that is missing or leads outside its checkout is refused before any private entry runs", (t) => {
	for (const appSource of [
		{ omit: ["deploy/ack/chart"] },
		{ omit: ["deploy/ack/chart/Chart.yaml"] },
		{ chartSymlink: true },
		{ chartInnerSymlink: true },
	]) {
		const h = harness({ appSource });
		t.after(h.cleanup);
		for (const extra of [
			{ DEPLOY_COMMAND: "deploy", DEPLOY_VERSION: "v1.2.3" },
			{ DEPLOY_COMMAND: "diff", DEPLOY_VERSION: "v1.2.3" },
			{ DEPLOY_COMMAND: "verify" },
			{ DEPLOY_COMMAND: "accept" },
		]) {
			const label = `${JSON.stringify(appSource)} ${extra.DEPLOY_COMMAND}`;
			assert.equal(h.run("plan", extra), 1, label);
			const receipt = h.receipt();
			assert.match(receipt.error, /^DEPLOY_APP_SOURCE_UNSUPPORTED: /u, label);
			assert.deepEqual(receipt.executor, dispatchExecutor, label);
			assert.equal(receipt.appModules, undefined, label);
			assert.deepEqual(h.calls(), [], label);
			assert.deepEqual(h.executorCalls(), [], label);
			assert.equal(existsSync(appChart(h)), false, label);
		}
	}
});

test("#5506 an App source script that is missing, fails to import or lacks a called function is refused before any private entry runs", (t) => {
	for (const appSource of [
		{ omit: ["deploy/ack/template-model-preflight.mjs"] },
		{ omit: ["deploy/ack/template-validation.mjs"] },
		{ scripts: "zero-exports" },
		{ scripts: "import-failure" },
	]) {
		const h = harness({ acceptance: true, appSource });
		t.after(h.cleanup);
		for (const extra of [
			{ DEPLOY_COMMAND: "deploy", DEPLOY_VERSION: "v1.2.3" },
			{ DEPLOY_COMMAND: "diff", DEPLOY_VERSION: "v1.2.3" },
			{ DEPLOY_COMMAND: "verify" },
		]) {
			const label = `${JSON.stringify(appSource)} ${extra.DEPLOY_COMMAND}`;
			assert.equal(h.run("plan", extra), 1, label);
			const receipt = h.receipt();
			assert.match(receipt.error, /^DEPLOY_APP_SOURCE_UNSUPPORTED: /u, label);
			// The chart and every script that loaded before the refusal are listed; the refused one is not.
			assert.deepEqual(
				receipt.appModules,
				appSource.omit?.[0] === appModules[2]
					? appModules.slice(0, 2)
					: [appModules[0]],
				label,
			);
			assert.deepEqual(h.calls(), [], label);
			assert.deepEqual(h.executorCalls(), [], label);
		}
		// accept loads only the chart, so a broken script does not stop it.
		assert.equal(
			h.run("plan", { DEPLOY_COMMAND: "accept" }),
			0,
			h.receipt().error,
		);
		assert.deepEqual(h.receipt().appModules, [appModules[0]]);
	}

	// The import error stays in the protected command output.
	const h = harness({
		logStorage: true,
		appSource: { scripts: "import-failure" },
	});
	t.after(h.cleanup);
	assert.equal(h.run("plan", { DEPLOY_COMMAND: "verify" }), 1);
	const log = gunzipSync(
		Buffer.from(h.logSecret().data["output.log.gz"], "base64"),
	).toString("utf8");
	assert.match(log, /ERR_MODULE_NOT_FOUND[\s\S]*app-source-absent-dependency/u);
	assert.doesNotMatch(
		JSON.stringify(h.receipt()),
		/app-source-absent-dependency/u,
	);
});

test("#5506 Apply runs only the executor commit its Plan recorded", (t) => {
	const tag = { DEPLOY_COMMAND: "deploy", DEPLOY_VERSION: "v1.2.3" };
	const h = harness();
	t.after(h.cleanup);
	assert.equal(h.run("plan", tag), 0, h.receipt().error);
	assert.deepEqual(
		[...h.output().matchAll(/^executor_sha=(.*)$/gmu)].map((line) => line[1]),
		[executorSha],
	);
	const identity = h.output().match(/^release_identity=([a-f0-9]{64})$/mu)[1];
	for (const changed of [otherSha, sourceSha]) {
		assert.equal(
			h.run("apply", {
				...tag,
				...h.uploadAdministratorPlan(),
				PLANNED_RELEASE: identity,
				PLANNED_EXECUTOR_SHA: changed,
				PLANNED_HELM_COMMIT: helmSha,
				APPROVAL_RESULT: "skipped",
			}),
			1,
		);
		assert.match(h.receipt().error, /^DEPLOY_EXECUTOR_CHANGED: /u);
		assertFailureStage(h, "DEPLOY_STAGE_EXECUTOR");
		assert.equal(h.calls().includes("deploy.sh prod deploy"), false);
	}
});

test("#5506 an inherited AGENT_INFRA_DISPATCH_SHA is ignored", (t) => {
	const h = harness({ verifyInstallation: true });
	t.after(h.cleanup);
	assert.equal(
		h.run("plan", {
			DEPLOY_COMMAND: "verify",
			AGENT_INFRA_DISPATCH_SHA: otherSha,
		}),
		0,
		h.receipt().error,
	);
	assert.deepEqual(h.receipt().executor, dispatchExecutor);
});

test("#5506 status and rollback keep the dispatch executor and load nothing from the App source", (t) => {
	const h = harness();
	t.after(h.cleanup);
	for (const extra of [
		{ DEPLOY_COMMAND: "status" },
		{ DEPLOY_COMMAND: "rollback", DEPLOY_REVISION: "111" },
	]) {
		assert.equal(h.run("plan", extra), 0, h.receipt().error);
		assert.deepEqual(h.receipt().executor, dispatchExecutor);
		assert.equal(h.receipt().appModules, undefined);
		assert.equal(existsSync(appChart(h)), false);
	}
	assert.equal(h.networkInputs().at(-1).chartDir, executorChart);
});

test("#5506 only deploy, diff, verify and accept load App source modules", () => {
	assert.deepEqual(commands.filter(usesAppSource), [
		"diff",
		"deploy",
		"verify",
		"accept",
	]);
});

test("#5506 an App source off protected main or with a mismatched checkout is refused before any App module loads", (t) => {
	const refused = (h, label) => {
		assert.equal(h.receipt().appModules, undefined, label);
		assert.equal(existsSync(appChart(h)), false, label);
		assert.deepEqual(h.calls(), [], label);
		assert.deepEqual(h.executorCalls(), [], label);
	};
	const off = harness({ logStorage: true, sourceAncestry: "diverged" });
	t.after(off.cleanup);
	for (const extra of [
		{ DEPLOY_COMMAND: "deploy", DEPLOY_VERSION: "v1.2.3" },
		{ DEPLOY_COMMAND: "diff", DEPLOY_VERSION: "v1.2.3" },
		{ DEPLOY_COMMAND: "verify" },
		{ DEPLOY_COMMAND: "accept" },
	]) {
		assert.equal(off.run("plan", extra), 1, extra.DEPLOY_COMMAND);
		assert.match(
			off.receipt().error,
			/^DEPLOY_VERSION_INVALID: (tag|App) source is not on main/u,
			extra.DEPLOY_COMMAND,
		);
		assert.deepEqual(off.receipt().executor, dispatchExecutor);
		refused(off, extra.DEPLOY_COMMAND);
	}
	assert.equal(off.run("plan", { DEPLOY_COMMAND: "verify" }), 1);
	assert.ok(
		off
			.receipt()
			.error.startsWith("DEPLOY_VERSION_INVALID: App source is not on main"),
		off.receipt().error,
	);

	const moved = harness({ logStorage: true });
	t.after(moved.cleanup);
	assert.equal(
		moved.run("plan", { DEPLOY_COMMAND: "verify", TEST_SOURCE_HEAD: otherSha }),
		1,
	);
	assert.match(moved.receipt().error, /DEPLOY_COMMAND_FAILED/u);
	const log = gunzipSync(
		Buffer.from(moved.logSecret().data["output.log.gz"], "base64"),
	).toString("utf8");
	assert.match(log, /SOURCE_COMMIT_MISMATCH/u);
	refused(moved, "moved");
});

test("#5506 the receipt summary names the dispatch commit and the App source modules", () => {
	const receipt = {
		schemaVersion: 1,
		kind: "agent-infra-production-deploy",
		phase: "plan",
		command: "deploy",
		steps: [],
		passed: true,
	};
	const markdown = summaryMarkdown({
		...receipt,
		sourceSha,
		executor: dispatchExecutor,
		appModules,
	});
	assert.ok(markdown.includes(`| Dispatch commit | ${executorSha} |`));
	assert.ok(
		markdown.includes(
			`| App source SHA | ${sourceSha} |\n| App source modules | ${appModules.join(", ")} |\n`,
		),
	);
	assert.doesNotMatch(markdown, /Executor commit/u);
	assert.doesNotMatch(
		summaryMarkdown(receipt),
		/Executor commit|Dispatch commit|App source modules/u,
	);
});

test("#4630 failure to read the final revision keeps the original verify error", (t) => {
	const h = harness({
		helmHistoryNamespace: dedicatedHistory,
		acceptance: true,
	});
	t.after(h.cleanup);
	assert.equal(
		h.run("apply", {
			...deployApply,
			EXPECT_HISTORY_NAMESPACE: dedicatedHistory,
			LOSE_FINAL_HISTORY: "1",
		}),
		1,
	);
	assert.equal(h.receipt().accept, undefined);
	assert.match(h.receipt().error, /verify/u);
	const log = gunzipSync(
		Buffer.from(h.logSecret().data["output.log.gz"], "base64"),
	).toString("utf8");
	assert.match(log, /Final production Helm revision readback also failed/u);
});

test("a nonzero accept command overrides a passing business receipt", (t) => {
	const h = harness({ acceptance: true, acceptExit: 1 });
	t.after(h.cleanup);
	assert.equal(h.run("plan", { DEPLOY_COMMAND: "accept" }), 1);
	assert.equal(h.receipt().accept.passed, false);
	assert.match(h.receipt().error, /DEPLOY_ACCEPT_FAILED/u);
	assertFailureStage(h, "ACCEPT_STAGE_COMMAND");
});

test("standalone accept uses the public Task API against the deployed release without a browser", (t) => {
	const h = harness({ acceptance: true, standardTemplateRegistry: true });
	t.after(h.cleanup);
	assert.equal(
		h.run("plan", {
			DEPLOY_COMMAND: "accept",
			PLANNED_HELM_COMMIT: helmSha,
			APPROVAL_RESULT: "skipped",
		}),
		0,
	);
	assert.equal(h.receipt().sourceSha, sourceSha);
	assert.deepEqual(h.receipt().accept, {
		passed: true,
		templates: { codex: true, claude: true, opencode: true, pi: true },
		passedTemplateCount: 4,
		subjectCount: 1,
		revision: 112,
		oidcReceiptSha256: "a".repeat(64),
	});
	assert.doesNotMatch(h.toolCalls(), /@agent-infra\/web/u);
	assert.doesNotMatch(h.toolCalls(), /\bpnpm\b/u);
	assert.deepEqual(h.taskCalls()[0], [
		"command",
		join(dirname(deployScript), "production-task-acceptance-command.ts"),
		"--deployment-root",
		join(h.env().RUNNER_TEMP, "deploy-executor/helm/agent-infra"),
		"--env",
		"prod",
		"42",
		"1",
		"112",
	]);
	assert.deepEqual(h.calls(), []);
	assert.equal(
		h
			.taskCalls()
			.filter(
				([type, method, path]) =>
					type === "fetch" && method === "POST" && path.endsWith("/tasks"),
			).length,
		4,
	);
});

test("the protected Task command preserves a dedicated Helm history and stops on release, Owner and private receipt failures", (t) => {
	for (const [fault, expected] of [
		["", undefined],
		["release", "TASK_ACCEPTANCE_RELEASE_MISMATCH"],
		["owner", "TASK_ACCEPTANCE_OWNER_UNAVAILABLE"],
		["installation", "TASK_ACCEPTANCE_INSTALLATION_MISMATCH"],
		["attempt", "TASK_ACCEPTANCE_ORIGINAL_RECEIPT_REQUIRED"],
		["receipt-symlink", "ACCEPT_STAGE_RECEIPT"],
	]) {
		const h = harness({
			acceptance: true,
			helmHistoryNamespace: dedicatedHistory,
			standardTemplateRegistry: true,
		});
		t.after(h.cleanup);
		assert.equal(
			h.run("plan", {
				DEPLOY_COMMAND: "accept",
				EXPECT_HISTORY_NAMESPACE: dedicatedHistory,
				TASK_FIXTURE_FAILURE: fault,
				...(fault === "attempt" && {
					GITHUB_RUN_ID: "77",
					GITHUB_RUN_ATTEMPT: "2",
				}),
			}),
			Number(Boolean(fault)),
			h.receipt().error,
		);
		assert.equal(h.receipt().accept.passed, !fault);
		assert.deepEqual(h.calls(), []);
		const calls = h.taskCalls();
		const fetches = calls.filter(([kind]) => kind === "fetch");
		if (["release", "installation", "attempt"].includes(fault))
			assert.deepEqual(fetches, []);
		if (fault === "attempt")
			assert.deepEqual(calls[0].slice(-3), ["77", "2", "112"]);
		if (fault === "owner")
			assert.deepEqual(fetches, [
				["fetch", "GET", "/api/v2/me/api-identity", "owner"],
			]);
		if (expected?.startsWith("TASK_")) {
			const protectedOutput = readFileSync(
				join(h.env().RUNNER_TEMP, "deploy-executor", "output.log"),
				"utf8",
			);
			assert.ok(protectedOutput.includes(expected), fault);
			if (fault !== "installation")
				assert.ok(!JSON.stringify(h.receipt()).includes(expected));
		}
		if (fault === "receipt-symlink") assertFailureStage(h, expected);
	}
});

test("legacy browser-only input stops before the first Task", (t) => {
	const h = harness({
		acceptance: "legacy",
		liveVersion: "v0.1.4",
		standardTemplateRegistry: true,
	});
	t.after(h.cleanup);
	assert.equal(h.run("plan", { DEPLOY_COMMAND: "accept" }), 1);
	assert.deepEqual(h.calls(), []);
	assert.doesNotMatch(h.toolCalls(), /\bpnpm\b/u);
	assert.equal(h.receipt().accept.passed, false);
	assert.match(h.receipt().error, /DEPLOY_ACCEPT_INPUT_REQUIRED/u);
	assertFailureStage(h, "ACCEPT_STAGE_INPUT");
});

test("a stale private receipt and a revision changed during the journey fail closed", (t) => {
	for (const options of [
		{ acceptRevision: 111 },
		{ postAcceptRevision: 113 },
	]) {
		const h = harness({ acceptance: true, liveVersion: "v0.1.4", ...options });
		t.after(h.cleanup);
		assert.equal(h.run("plan", { DEPLOY_COMMAND: "accept" }), 1);
		assert.equal(h.receipt().accept.passed, false);
		assertFailureStage(
			h,
			options.acceptRevision ? "ACCEPT_STAGE_RECEIPT" : "ACCEPT_STAGE_RELEASE",
		);
	}
});

test("unreadable gate inputs need approval even when the gate lists no reason", () => {
	const ok = {
		platform: { pending: 0, databaseAhead: false },
		directory: { pending: 0, databaseAhead: false },
	};
	assert.deepEqual(
		failClosedReasons([], {
			rolls: ["api"],
			activeExecutions: 0,
			migrations: ok,
		}),
		[],
	);
	assert.deepEqual(
		failClosedReasons([], {
			rolls: ["api"],
			activeExecutions: null,
			migrations: ok,
		}),
		["active-executions-unreadable"],
	);
	assert.deepEqual(
		failClosedReasons([], {
			rolls: [],
			activeExecutions: null,
			migrations: ok,
		}),
		[],
	);
	assert.deepEqual(
		failClosedReasons([], {
			rolls: [],
			activeExecutions: 0,
			migrations: { ...ok, directory: { unreadable: true } },
		}),
		["migrations-unreadable"],
	);
	assert.deepEqual(
		failClosedReasons(["migrations-unreadable"], {
			rolls: [],
			activeExecutions: 0,
			migrations: {},
		}),
		["migrations-unreadable"],
	);
});

test("#4506 deploy plan records the internal registry check without the registry host", (t) => {
	const h = harness();
	t.after(h.cleanup);
	assert.equal(h.run("plan", { DEPLOY_COMMAND: "deploy" }), 0);
	const receipt = h.receipt();
	const envelope = h.output().match(/^release=([A-Za-z0-9_-]+)$/mu);
	assert.ok(envelope, "production release uses single-line workflow output");
	const candidate = JSON.parse(Buffer.from(envelope[1], "base64url"));
	assert.equal(candidate.source.sha, receipt.sourceSha);
	assert.equal(Object.keys(candidate.manifests).length, 3);
	assert.deepEqual(receipt.images.counts, { present: 2 });
	assert.equal(receipt.images.passed, true);
	assert.deepEqual(
		receipt.images.images.map((image) => image.name),
		["platform-api", "agent-runtime-codex"],
	);
	assert.match(
		h.summary(),
		/Internal registry \| passed: 2 digests \(2 present\)/u,
	);
	for (const text of [JSON.stringify(receipt), h.summary()])
		assert.doesNotMatch(text, /registry\.internal\.invalid/u);
});

test("#4506 a digest missing from the internal registry fails plan and apply before the cluster is written", (t) => {
	const h = harness({ missingImage: true });
	t.after(h.cleanup);
	assert.equal(h.run("plan", { DEPLOY_COMMAND: "deploy" }), 1);
	assert.equal(h.receipt().images.passed, false);
	assert.match(h.summary(), /missing agent-runtime-codex@sha256:2{64}/u);
	assert.equal(
		h.run("apply", {
			DEPLOY_COMMAND: "deploy",
			PLANNED_HELM_COMMIT: helmSha,
			PLANNED_REASONS: "",
			APPROVAL_RESULT: "skipped",
		}),
		1,
	);
	assert.deepEqual(
		h.calls().map((call) => call.split(" ")[2]),
		["gate", "diff", "diff"],
	);
	assert.match(
		h.receipt().error,
		/^DEPLOY_IMAGE_REGISTRY_MISSING: 1 rendered digest/u,
	);
	assert.equal(existsSync(h.clusterBaseline), false);
	assert.equal(h.receipt().imageCaches, undefined);
});

test("#4506 an applied deploy reports ImageCache phases without waiting for Ready", (t) => {
	const h = harness({ acceptance: true });
	t.after(h.cleanup);
	assert.equal(
		h.run("apply", {
			DEPLOY_COMMAND: "deploy",
			PLANNED_HELM_COMMIT: helmSha,
			PLANNED_REASONS: "",
			APPROVAL_RESULT: "skipped",
		}),
		0,
	);
	assert.deepEqual(h.receipt().imageCaches, {
		total: 3,
		phases: { Ready: 1, Creating: 1, Pending: 1 },
	});
	assert.match(
		h.summary(),
		/ImageCache \| 3 \(1 Ready, 1 Creating, 1 Pending\)/u,
	);
});

test("#4506 registry check output is reduced to public fields", () => {
	const summary = imageSummary({
		kind: "agent-infra-image-registry-check",
		prefix: internalPrefix,
		passed: true,
		images: [
			{
				repository: "ghcr.io/other/web",
				digest: `sha256:${"3".repeat(64)}`,
				status: "foreign",
			},
			{
				repository: `${internalPrefix}/web`,
				digest: "latest",
				status: "present\nInjected",
			},
		],
	});
	assert.equal(summary.passed, false);
	assert.deepEqual(summary.images, [
		{
			name: "(outside the pull prefix)",
			digest: `sha256:${"3".repeat(64)}`,
			status: "foreign",
		},
		{ name: "web", digest: "invalid", status: "error" },
	]);
	assert.throws(
		() => imageSummary({ kind: "other" }),
		/DEPLOY_IMAGE_CHECK_INVALID/u,
	);
	assert.deepEqual(imageCacheSummary({}), { unreadable: true });
});

test("#4506 a present entry with an invalid digest or a repository outside the pull prefix fails closed", () => {
	const check = (entry) =>
		imageSummary({
			kind: "agent-infra-image-registry-check",
			prefix: internalPrefix,
			passed: true,
			images: [
				{
					repository: `${internalPrefix}/platform-api`,
					digest: `sha256:${"1".repeat(64)}`,
					status: "present",
				},
				{ ...entry, status: "present" },
			],
		});
	const invalidDigest = check({
		repository: `${internalPrefix}/web`,
		digest: "sha256:short",
	});
	assert.equal(invalidDigest.passed, false);
	assert.equal(invalidDigest.images[1].digest, "invalid");
	const outside = check({
		repository: "ghcr.io/agoraio-extensions/agent-infra/web",
		digest: `sha256:${"4".repeat(64)}`,
	});
	assert.equal(outside.passed, false);
	assert.equal(outside.images[1].name, "(outside the pull prefix)");
});

const ref = (image) => `${image.repository}@${image.digest}`;
function releaseManifests() {
	const image = (name, n) => ({
		repository: `ghcr.io/agoraio-extensions/agent-infra/${name}`,
		digest: `sha256:${String(n).repeat(64)}`,
	});
	const manifest = (images) => ({
		schemaVersion: 1,
		commitSha: sourceSha,
		platform: "linux/amd64",
		images,
	});
	return {
		"platform-amd64": manifest({
			web: image("web", 1),
			platformApi: image("platform-api", 2),
			platformWorker: image("platform-worker", 3),
			enterpriseDirectorySync: image("enterprise-directory-sync", 4),
		}),
		"runtime-host": manifest({ runtimeHost: image("agent-runtime-host", 5) }),
		"templates-amd64": manifest({
			codex: image("agent-runtime-codex", 6),
			claude: image("agent-runtime-claude", 7),
			opencode: image("agent-runtime-opencode", 8),
			pi: image("agent-runtime-pi", 9),
		}),
	};
}
function publicationRun(selectedRelease) {
	const version = selectedRelease?.version ?? "v1.2.3";
	const sha = selectedRelease?.source.sha ?? sourceSha;
	return {
		id: selectedRelease?.source.releaseRun ?? 123,
		run_attempt: 1,
		status: "completed",
		conclusion: "success",
		repository: { full_name: "AgoraIO-Extensions/agent-infra" },
		head_repository: { full_name: "AgoraIO-Extensions/agent-infra" },
		path: ".github/workflows/publish-images.yml",
		head_branch: version,
		head_sha: sha,
		event: "push",
		display_title: `push | publish-images | ${version} | ${sha}`,
	};
}

test("an unpublished tag is refused before any deployment entry runs", (t) => {
	const h = harness({ publication: false });
	t.after(h.cleanup);
	assert.equal(
		h.run("plan", { DEPLOY_COMMAND: "deploy", DEPLOY_VERSION: "v1.2.3" }),
		1,
	);
	assert.deepEqual(h.calls(), []);
	assertFailureStage(h, "DEPLOY_STAGE_RELEASE");
	assert.match(h.receipt().error, /DEPLOY_VERSION_UNPUBLISHED/u);
});

test("a published tag selects its source and rejects a missing Harbor digest before writing", (t) => {
	const h = harness({ missingImage: true });
	t.after(h.cleanup);
	assert.equal(
		h.run("plan", { DEPLOY_COMMAND: "deploy", DEPLOY_VERSION: "v1.2.3" }),
		1,
	);
	assert.equal(h.receipt().version, "v1.2.3");
	assert.equal(h.receipt().sourceSha, sourceSha);
	assert.equal(h.receipt().images.passed, false);
	assert.deepEqual(
		h.calls().map((c) => c.split(" ")[2]),
		["gate", "diff"],
	);
});

test("empty version retains the deployed release even when the environment lane pins another source", (t) => {
	const h = harness({ liveVersion: "v1.2.2" });
	t.after(h.cleanup);
	assert.equal(h.run("plan", { DEPLOY_COMMAND: "deploy" }), 0);
	assert.equal(h.receipt().version, "v1.2.2");
	assert.equal(h.receipt().sourceSha, sourceSha);
});

test("a failed newer attempt is refused without inferring the production version from it", (t) => {
	const h = harness({ settled: false });
	t.after(h.cleanup);
	// An unreadable failed-revision manifest cannot prove it is Helm's copy of the deployed one.
	assert.equal(
		h.run("plan", {
			DEPLOY_COMMAND: "deploy",
			MANIFEST_DIAGNOSTIC: "unreadable",
		}),
		1,
	);
	assert.match(h.receipt().error, /DEPLOY_RELEASE_NOT_SETTLED/u);
	assert.deepEqual(h.calls(), []);
});

test("#5590 a failed attempt whose last revision carries the deployed manifest is the deploy base", (t) => {
	const h = harness({ settled: false });
	t.after(h.cleanup);
	assert.equal(h.run("plan", { DEPLOY_COMMAND: "deploy" }), 0);
	assert.equal(h.receipt().error, undefined);
	assert.equal(h.receipt().revisionBefore, 113);
	const identity = h.output().match(/^release_identity=([a-f0-9]{64})$/mu)[1];
	h.run("apply", {
		DEPLOY_COMMAND: "deploy",
		PLANNED_RELEASE: identity,
		PLANNED_HELM_COMMIT: helmSha,
		APPROVAL_RESULT: "skipped",
	});
	// The write admission accepts the adopted failed revision; this stub's history stays failed after the upgrade.
	assert.ok(
		h.calls().includes("deploy.sh prod deploy"),
		`${h.receipt().error}\n${h.calls().join("\n")}`,
	);
});

test("a published tag plan binds apply to the same release and records tag and revision", (t) => {
	const h = harness({ acceptance: true });
	t.after(h.cleanup);
	assert.equal(
		h.run("plan", { DEPLOY_COMMAND: "deploy", DEPLOY_VERSION: "v1.2.3" }),
		0,
	);
	const identity = h.output().match(/^release_identity=([a-f0-9]{64})$/mu)[1];
	assert.equal(
		h.run("apply", {
			DEPLOY_COMMAND: "deploy",
			DEPLOY_VERSION: "v1.2.3",
			PLANNED_RELEASE: identity,
			PLANNED_HELM_COMMIT: helmSha,
			APPROVAL_RESULT: "skipped",
		}),
		0,
	);
	assert.equal(h.receipt().preflight, "import");
	assert.equal(h.receipt().secretBaseline.readbackVerified, true);
	assert.equal(h.receipt().version, "v1.2.3");
	assert.equal(h.receipt().revisionAfter, 112);
	assert.deepEqual(h.receipt().publication, { runId: 123, attempt: 1 });
});

test("apply refuses a changed production revision or publication after plan", (t) => {
	const h = harness();
	t.after(h.cleanup);
	assert.equal(
		h.run("apply", {
			DEPLOY_COMMAND: "deploy",
			PLANNED_RELEASE: "0".repeat(64),
			PLANNED_HELM_COMMIT: helmSha,
			APPROVAL_RESULT: "success",
		}),
		1,
	);
	assert.match(h.receipt().error, /DEPLOY_RELEASE_MOVED/u);
	assert.deepEqual(h.calls(), []);
});

test("an empty version rejects a candidate API digest present only in a cache", (t) => {
	const h = harness({ staleApi: true });
	t.after(h.cleanup);
	assert.equal(h.run("plan", { DEPLOY_COMMAND: "deploy" }), 1);
	assert.match(h.receipt().error, /DEPLOY_CURRENT_RELEASE_UNKNOWN/u);
	assert.deepEqual(h.calls(), []);
});

test("production requires deployed release metadata even with a migration receipt or an explicit tag", (t) => {
	for (const options of [
		{ legacy: true, migrationReceipt: true },
		{ invalidRelease: true },
	]) {
		for (const [command, version] of [
			["diff", ""],
			["diff", "v1.2.3"],
			["deploy", "v1.2.3"],
			["verify", "v1.2.3"],
			["accept", ""],
		]) {
			const h = harness({ ...options, acceptance: true });
			t.after(h.cleanup);
			assert.equal(
				h.run("plan", { DEPLOY_COMMAND: command, DEPLOY_VERSION: version }),
				1,
				command,
			);
			const code =
				options.invalidRelease &&
				version &&
				(command === "diff" || command === "deploy")
					? "DEPLOY_RETAINED_TEMPLATES_INVALID"
					: "DEPLOY_RELEASE_INVALID";
			assert.match(h.receipt().error, new RegExp(`^${code}:`, "u"));
			assert.deepEqual(h.calls(), []);
		}
	}
});

test("standalone accept requires deployed metadata to remain present when verifying the selected revision", (t) => {
	const h = harness({ acceptance: true, standardTemplateRegistry: true });
	t.after(h.cleanup);
	assert.equal(
		h.run("plan", {
			DEPLOY_COMMAND: "accept",
			DROP_METADATA_AFTER_SELECTION: "1",
		}),
		1,
	);
	assert.match(h.receipt().error, /DEPLOY_ACCEPT_RELEASE_CHANGED/u);
	assert.deepEqual(h.calls(), []);
});

test("unreadable production history never admits a tag deployment as a fresh install", (t) => {
	const h = harness({ historyReadable: false });
	t.after(h.cleanup);
	assert.equal(
		h.run("plan", { DEPLOY_COMMAND: "deploy", DEPLOY_VERSION: "v1.2.3" }),
		1,
	);
	assert.match(h.receipt().error, /DEPLOY_RELEASE_NOT_SETTLED/u);
	assert.deepEqual(h.calls(), []);
});

test("an explicitly published tag admits a first install only after a successful empty release inventory", (t) => {
	const h = harness({ installed: false, gateReasons: ["migrations-pending"] });
	t.after(h.cleanup);
	assert.equal(
		h.run("plan", { DEPLOY_COMMAND: "deploy", DEPLOY_VERSION: "v1.2.3" }),
		0,
	);
	assert.equal(h.receipt().version, "v1.2.3");
	assert.deepEqual(h.receipt().approval, {
		required: true,
		reasons: ["migrations-pending"],
	});
});

test("the new executor refuses a private main that still uses pinned versions and its private chart", (t) => {
	const h = harness({ contract: false });
	t.after(h.cleanup);
	assert.equal(
		h.run("plan", { DEPLOY_COMMAND: "deploy", DEPLOY_VERSION: "v1.2.3" }),
		1,
	);
	assert.match(h.receipt().error, /DEPLOY_ENVIRONMENT_CONTRACT_REQUIRED/u);
	assert.deepEqual(h.calls(), []);
});

test("a publication promotion from another tag is refused before deployment planning", (t) => {
	const h = harness({ promotionTag: "v1.2.2" });
	t.after(h.cleanup);
	assert.equal(
		h.run("plan", { DEPLOY_COMMAND: "deploy", DEPLOY_VERSION: "v1.2.3" }),
		1,
	);
	assert.match(h.receipt().error, /DEPLOY_VERSION_INVALID/u);
	assert.deepEqual(h.calls(), []);
});

test("historical hosted acceptance still verifies four journeys and cross-subject denials", () => {
	const expected = {
		version: "v0.1.4",
		sourceSha,
		revision: 135,
		run: "42",
		attempt: "1",
	};
	const entry = {
		passed: true,
		persistedReply: true,
		modelCompleted: true,
		releaseImage: true,
		otherDenied: true,
	};
	const templates = Object.fromEntries(
		["codex", "claude", "opencode", "pi"].map((id) => [id, entry]),
	);
	const receipt = {
		...expected,
		kind: "agent-infra-hosted-task-accept",
		passed: true,
		distinctPrincipals: true,
		principalsActive: true,
		oidcReceiptSha256: "a".repeat(64),
		templates,
	};
	const outcome = acceptOutcome(receipt, expected);
	assert.equal(outcome.passed, true);
	assert.equal(outcome.subjectCount, 2);
	assert.equal(outcome.passedTemplateCount, 4);
	for (const patch of [
		{ version: "v0.1.3" },
		{ revision: 134 },
		{ run: "41" },
		{ attempt: "2" },
		{ sourceSha: otherSha },
		{ templates: { ...templates, codex: { ...entry, modelCompleted: false } } },
		{ templates: { pi: entry } },
		{ templates: { ...templates, pi: { ...entry, otherDenied: false } } },
	]) {
		assert.equal(
			acceptOutcome({ ...receipt, ...patch }, expected).passed,
			false,
		);
	}
	for (const patch of [
		{ principalsActive: false },
		{ distinctPrincipals: false },
		{ principalsActive: undefined },
		{ oidcReceiptSha256: "" },
	]) {
		const outcome = acceptOutcome({ ...receipt, ...patch }, expected);
		assert.equal(outcome.passed, false);
		assert.equal(outcome.subjectCount, 0);
	}
});

test("single-subject acceptance requires the primary identity, release and each template result", () => {
	const expected = {
		version: "v0.1.4",
		sourceSha,
		revision: 135,
		run: "42",
		attempt: "1",
	};
	const entry = {
		passed: true,
		persistedReply: true,
		modelCompleted: true,
		releaseImage: true,
	};
	const templates = { codex: entry, claude: entry, opencode: entry, pi: entry };
	const receipt = {
		...expected,
		kind: "agent-infra-hosted-task-accept",
		subjectCount: 1,
		primarySubjectVerified: true,
		oidcReceiptSha256: "a".repeat(64),
		passed: true,
		templates,
	};
	const outcome = acceptOutcome(receipt, expected);
	assert.equal(outcome.passed, true);
	assert.equal(outcome.subjectCount, 1);
	assert.equal(outcome.passedTemplateCount, 4);
	for (const patch of [
		{ primarySubjectVerified: false },
		{ primarySubjectVerified: undefined },
		{ subjectCount: undefined },
		{ subjectCount: 0 },
		{ subjectCount: 2 },
		{ oidcReceiptSha256: undefined },
	]) {
		const outcome = acceptOutcome({ ...receipt, ...patch }, expected);
		assert.equal(outcome.passed, false);
		assert.equal(outcome.subjectCount, 0);
	}
	for (const patch of [
		{ version: undefined },
		{ sourceSha: undefined },
		{ revision: undefined },
	]) {
		assert.equal(
			acceptOutcome({ ...receipt, ...patch }, expected).passed,
			false,
		);
	}
	for (const id of Object.keys(templates)) {
		const outcome = acceptOutcome(
			{ ...receipt, templates: { ...templates, [id]: undefined } },
			expected,
		);
		assert.equal(outcome.passed, false);
		assert.equal(outcome.templates[id], false);
		assert.equal(outcome.passedTemplateCount, 3);
		assert.equal(outcome.subjectCount, 1);
	}
	assert.equal(
		acceptOutcome(
			{
				...receipt,
				templates: { ...templates, pi: { ...entry, releaseImage: false } },
			},
			expected,
		).passed,
		false,
	);
});

test("#4562 apply verifies exact cluster bytes and publishes only changed paths and digests", (t) => {
	const h = harness({ acceptance: true });
	t.after(h.cleanup);
	const apply = { DEPLOY_COMMAND: "deploy", PLANNED_HELM_COMMIT: helmSha };
	assert.equal(h.run("plan", apply), 0);
	assert.equal(existsSync(h.clusterBaseline), false);
	assert.equal(h.run("apply", apply), 0);
	const digest = createHash("sha256").update(syntheticSecret).digest("hex");
	assert.deepEqual(h.receipt().secretBaseline, {
		readbackVerified: true,
		updated: [
			{ path: "config/api/key", sha256: digest },
			{ path: "material/key", sha256: digest },
			bindingsReceipt,
			manifestReceipt,
		],
		removed: [],
	});
	const secret = JSON.parse(readFileSync(h.clusterBaseline));
	const files = JSON.parse(
		gunzipSync(Buffer.from(secret.data["files.gz"], "base64")).toString("utf8"),
	);
	assert.deepEqual(files, {
		"config/api/key": syntheticSecret.toString("base64"),
		"material/key": syntheticSecret.toString("base64"),
		[bindingsPath]: unchangedBindings,
		"secrets.json": encodedManifest,
	});
	assert.match(h.summary(), new RegExp(digest));
	for (const output of [
		h.summary(),
		JSON.stringify(h.receipt()),
		h.output(),
		gunzipSync(
			Buffer.from(h.logSecret().data["output.log.gz"], "base64"),
		).toString("utf8"),
	]) {
		assert.doesNotMatch(output, /test-only-baseline-marker/u);
		assert.equal(output.includes(syntheticSecret.toString("base64")), false);
	}
});

test("#4562 a changed or removed file is reported once and unchanged files survive a retry", (t) => {
	const h = harness({ acceptance: true });
	t.after(h.cleanup);
	const files = {
		"config/api/key": syntheticSecret.toString("base64"),
		"material/key": "b2xk",
		"secrets.json": encodedManifest,
		"external/old": "b2xk",
	};
	const secret = {
		type: "Opaque",
		data: {
			"files.json": Buffer.from(JSON.stringify(files)).toString("base64"),
		},
		metadata: { resourceVersion: "7" },
	};
	writeFileSync(h.clusterBaseline, JSON.stringify(secret));
	h.adoptBaseline(files);
	const apply = { DEPLOY_COMMAND: "deploy", PLANNED_HELM_COMMIT: helmSha };
	assert.equal(h.run("apply", apply), 0);
	assert.deepEqual(h.receipt().secretBaseline, {
		readbackVerified: true,
		updated: [
			{
				path: "material/key",
				sha256: createHash("sha256").update(syntheticSecret).digest("hex"),
			},
			bindingsReceipt,
		],
		removed: [
			{
				path: "external/old",
				sha256: createHash("sha256").update("old").digest("hex"),
			},
		],
	});
	const prior = readFileSync(h.clusterBaseline, "utf8");
	assert.equal(JSON.parse(prior).metadata.resourceVersion, "8");
	rmSync(join(h.env().RUNNER_TEMP, "deploy-executor"), { recursive: true });
	assert.equal(h.run("apply", { ...apply, FAIL_BASELINE_WRITE: "1" }), 0);
	assert.deepEqual(h.receipt().secretBaseline, {
		updated: [],
		removed: [],
		readbackVerified: true,
	});
	assert.equal(readFileSync(h.clusterBaseline, "utf8"), prior);
	assert.deepEqual(
		h.calls().map((call) => call.split(" ")[2]),
		[
			"diff",
			"gate",
			"diff",
			"gate",
			"gate",
			"deploy",
			"verify",
			"diff",
			"gate",
			"deploy",
			"verify",
		],
	);
});

for (const option of [
	"FAIL_BASELINE_WRITE",
	"CORRUPT_BASELINE_READBACK",
	"FAIL_MATERIALIZE",
]) {
	test(`#4562 ${option} stops before deployment and keeps command diagnostics private`, (t) => {
		const h = harness();
		t.after(h.cleanup);
		const env = {
			DEPLOY_COMMAND: "deploy",
			PLANNED_HELM_COMMIT: helmSha,
			[option]: "1",
		};
		const result = spawnSync(process.execPath, [deployScript, "apply"], {
			env: h.env(env),
			encoding: "utf8",
		});
		assert.equal(result.status, 1);
		assert.equal(h.calls().includes("deploy.sh prod deploy"), false);
		if (option === "FAIL_BASELINE_WRITE") {
			assert.equal(h.receipt().secretBaseline.writeOutcome, "unknown");
			assert.equal(h.receipt().secretBaseline.updated.length, 4);
		} else {
			assert.equal(h.receipt().secretBaseline.updated.length, 4);
			assert.equal(
				h.receipt().secretBaseline.readbackVerified,
				option === "FAIL_MATERIALIZE",
			);
		}
		for (const output of [
			result.stdout,
			result.stderr,
			h.summary(),
			h.output(),
			JSON.stringify(h.receipt()),
			gunzipSync(
				Buffer.from(h.logSecret().data["output.log.gz"], "base64"),
			).toString("utf8"),
		]) {
			assert.doesNotMatch(output, /test-only-baseline-marker/u);
		}
	});
}

test("#4562 a link outside the environment or an oversized baseline fails before Secret publication", (t) => {
	const h = harness();
	t.after(h.cleanup);
	const link = join(h.baseline, "external-link");
	symlinkSync("../../releases/platform-amd64.json", link);
	const opts = { DEPLOY_COMMAND: "deploy", PLANNED_HELM_COMMIT: helmSha };
	assert.equal(h.run("apply", opts), 1);
	assert.equal(existsSync(h.clusterBaseline), false);
	rmSync(link);
	rmSync(join(h.env().RUNNER_TEMP, "deploy-executor"), { recursive: true });
	const oversized = randomBytes(1100 * 1024);
	const packed = gzipSync(
		JSON.stringify({ "too-large": oversized.toString("base64") }),
	);
	assert.ok(packed.length > 1024 * 1024);
	writeFileSync(join(h.baseline, "too-large"), oversized);
	assert.equal(h.run("apply", opts), 1);
	assert.equal(existsSync(h.clusterBaseline), false);
});

test("#4562 the restricted deploy identity initializes the precreated Secret with a named patch", (t) => {
	const h = harness({ acceptance: true, installed: false });
	t.after(h.cleanup);
	writeFileSync(
		h.clusterBaseline,
		JSON.stringify({ type: "Opaque", metadata: { resourceVersion: "1" } }),
	);
	const apply = {
		DEPLOY_COMMAND: "deploy",
		DEPLOY_VERSION: "v1.2.3",
		PLANNED_HELM_COMMIT: helmSha,
		PATCH_ONLY: "1",
	};
	const plan = () => {
		assert.equal(h.run("plan", apply), 0, h.receipt().error);
		return [...h.output().matchAll(/^release_identity=([a-f0-9]{64})$/gmu)].at(
			-1,
		)[1];
	};
	assert.equal(
		h.run("apply", { ...apply, PLANNED_RELEASE: plan() }),
		0,
		h.receipt().error,
	);
	assert.equal(h.receipt().secretBaseline.updated.length, 4);
	assert.equal(
		JSON.parse(readFileSync(h.clusterBaseline)).metadata.resourceVersion,
		"2",
	);
	writeFileSync(join(h.baseline, "material/key"), "rotated");
	rmSync(join(h.env().RUNNER_TEMP, "deploy-executor"), { recursive: true });
	assert.equal(
		h.run("apply", { ...apply, PLANNED_RELEASE: plan() }),
		0,
		h.receipt().error,
	);
	assert.equal(
		JSON.parse(readFileSync(h.clusterBaseline)).metadata.resourceVersion,
		"3",
	);
	assert.equal(h.receipt().secretBaseline.updated.length, 2);
});

test("#4562 a successful patch keeps its file digests when readback fails and a retry verifies without writing", (t) => {
	const h = harness({ acceptance: true });
	t.after(h.cleanup);
	const apply = { DEPLOY_COMMAND: "deploy", PLANNED_HELM_COMMIT: helmSha };
	assert.equal(h.run("apply", { ...apply, FAIL_BASELINE_READBACK: "1" }), 1);
	const digest = createHash("sha256").update(syntheticSecret).digest("hex");
	assert.deepEqual(h.receipt().secretBaseline, {
		updated: [
			{ path: "config/api/key", sha256: digest },
			{ path: "material/key", sha256: digest },
			bindingsReceipt,
			manifestReceipt,
		],
		removed: [],
		readbackVerified: false,
	});
	assert.match(h.summary(), new RegExp(digest));
	assert.equal(h.calls().includes("deploy.sh prod deploy"), false);
	const firstVersion = JSON.parse(readFileSync(h.clusterBaseline)).metadata
		.resourceVersion;
	rmSync(join(h.env().RUNNER_TEMP, "deploy-executor"), { recursive: true });
	assert.equal(h.run("apply", { ...apply, FAIL_BASELINE_WRITE: "1" }), 0);
	assert.deepEqual(h.receipt().secretBaseline, {
		updated: [],
		removed: [],
		readbackVerified: true,
	});
	assert.equal(
		JSON.parse(readFileSync(h.clusterBaseline)).metadata.resourceVersion,
		firstVersion,
	);
	assert.equal(h.calls().includes("deploy.sh prod deploy"), true);
});

test("#4562 an execution starting during the registry diff refuses both the baseline patch and deployment", (t) => {
	const h = harness({ gateReasons: ["migrations-pending"], acceptance: true });
	t.after(h.cleanup);
	assert.equal(
		h.run("apply", {
			DEPLOY_COMMAND: "deploy",
			PLANNED_HELM_COMMIT: helmSha,
			APPROVAL_RESULT: "success",
			PLANNED_REASONS: "migrations-pending",
			EXECUTION_DURING_DIFF: "1",
		}),
		1,
	);
	assert.match(
		h.receipt().error,
		/new approval reasons since the plan: active-executions/u,
	);
	assert.equal(h.receipt().gate.activeExecutions, 1);
	assert.equal(existsSync(h.clusterBaseline), false);
	assert.deepEqual(
		h.calls().map((call) => call.split(" ")[2]),
		["diff", "gate"],
	);
});

test("#4562 an initially unchanged baseline removed after its first read stops Apply", (t) => {
	const h = harness({ acceptance: true });
	t.after(h.cleanup);
	const key = syntheticSecret.toString("base64");
	const files = {
		"config/api/key": key,
		"material/key": key,
		[bindingsPath]: unchangedBindings,
		"secrets.json": encodedManifest,
	};
	writeFileSync(
		h.clusterBaseline,
		JSON.stringify({
			type: "Opaque",
			metadata: { resourceVersion: "1" },
			data: {
				"files.json": Buffer.from(JSON.stringify(files)).toString("base64"),
			},
		}),
	);
	assert.equal(
		h.run("apply", {
			DEPLOY_COMMAND: "deploy",
			PLANNED_HELM_COMMIT: helmSha,
			// The first read derives the retained template releases; the second starts the sync.
			REMOVE_AFTER_BASELINE_READ: "2",
		}),
		1,
	);
	assert.equal(h.receipt().secretBaseline?.readbackVerified, undefined);
	assert.equal(h.calls().includes("deploy.sh prod deploy"), false);
	assert.doesNotMatch(h.kubeCalls(), /--field-manager=secret-baseline/u);
});

test("#4562 a revision change during the approval gate stops the first write", (t) => {
	const h = harness({ preflightReady: false });
	t.after(h.cleanup);
	assert.equal(
		h.run("apply", { ...deployApply, REVISION_DURING_GATE: "1" }),
		1,
	);
	assert.match(h.receipt().error, /DEPLOY_RELEASE_MOVED/u);
	assert.doesNotMatch(
		h.kubeCalls(),
		/--field-manager=secret-baseline|patch secret production-preflight-results/u,
	);
	assert.deepEqual(
		h.calls().map((call) => call.split(" ")[2]),
		["gate"],
	);
});

test("#4562 approval is checked again after the baseline patch", (t) => {
	const h = harness();
	t.after(h.cleanup);
	assert.equal(
		h.run("apply", { ...deployApply, EXECUTION_AFTER_PATCH: "1" }),
		1,
	);
	assert.match(h.receipt().error, /DEPLOY_APPROVAL_REQUIRED/u);
	assert.equal(h.receipt().secretBaseline.readbackVerified, true);
	assert.doesNotMatch(
		h.kubeCalls(),
		/patch secret production-preflight-results/u,
	);
	assert.equal(h.calls().includes("deploy.sh prod deploy"), false);
});

test("#4562 a rejected baseline readback stops both measurements", (t) => {
	const h = harness({ preflightReady: false, retainedReady: false });
	t.after(h.cleanup);
	assert.equal(
		h.run("apply", { ...deployApply, FAIL_BASELINE_READBACK: "1" }),
		1,
	);
	assert.equal(h.receipt().secretBaseline.readbackVerified, false);
	assertFailureStage(h, "DEPLOY_STAGE_BASELINE");
	assert.ok(h.calls().length > 0);
	assert.ok(h.calls().every((call) => call.startsWith("deploy.sh prod gate ")));
	assert.doesNotMatch(
		h.kubeCalls(),
		/patch secret production-preflight-results/u,
	);
});

test("#4562 a missing digest prevents first-time result import even with an unchanged baseline", (t) => {
	const h = harness({ missingImage: true });
	t.after(h.cleanup);
	const key = syntheticSecret.toString("base64");
	writeFileSync(
		h.clusterBaseline,
		JSON.stringify({
			type: "Opaque",
			metadata: { resourceVersion: "9" },
			data: {
				"files.json": Buffer.from(
					JSON.stringify({
						"config/api/key": key,
						"material/key": key,
						[bindingsPath]: unchangedBindings,
						"secrets.json": encodedManifest,
					}),
				).toString("base64"),
			},
		}),
	);
	assert.equal(h.run("apply", deployApply), 1);
	assert.equal(h.receipt().preflight, "import");
	assert.equal(h.receipt().secretBaseline.readbackVerified, true);
	assert.equal(h.receipt().images.passed, false);
	assert.doesNotMatch(
		h.kubeCalls(),
		/--field-manager=secret-baseline|patch secret production-preflight-results/u,
	);
	assert.deepEqual(
		h.calls().map((call) => call.split(" ")[2]),
		["diff"],
	);
});

test("#4562 stores similarly named API policy files in both configuration layouts", (t) => {
	const h = harness({ acceptance: true });
	t.after(h.cleanup);
	const names = ["config", `release-config/${sourceSha}`].map(
		(prefix) => `${prefix}/api/template-validation-policy.json`,
	);
	for (const name of names) {
		const file = join(h.baseline, name);
		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(file, "policy");
	}
	assert.equal(h.run("apply", deployApply), 0, h.receipt().error);
	const receipt = h.receipt().secretBaseline;
	assert.equal(receipt.readbackVerified, true);
	for (const path of names) {
		assert.deepEqual(
			receipt.updated.find((entry) => entry.path === path),
			{
				path,
				sha256: createHash("sha256").update("policy").digest("hex"),
			},
		);
	}
});

test("#4562 refuses renderer material references outside the verified baseline before writing", (t) => {
	const h = harness();
	t.after(h.cleanup);
	// Both files exist and contain only fixture bytes.
	for (const name of [
		"../../releases/platform-amd64.json",
		"config/api/template-validation-codex.json",
	]) {
		writeFileSync(
			join(h.baseline, "secrets.json"),
			JSON.stringify({ items: { demo: { keys: { key: name } } } }),
		);
		assert.equal(h.run("apply", deployApply), 1);
		assert.equal(existsSync(h.clusterBaseline), false);
		assert.equal(h.receipt().secretBaseline, undefined);
		assert.deepEqual(h.calls(), []);
		rmSync(join(h.env().RUNNER_TEMP, "deploy-executor"), { recursive: true });
	}
});

test("#4562 a revision moving after the gate history read stops the first patch", (t) => {
	const h = harness({ preflightReady: false });
	t.after(h.cleanup);
	assert.equal(
		h.run("apply", { ...deployApply, MOVE_AFTER_GATE_HISTORY: "1" }),
		1,
	);
	assert.match(h.receipt().error, /DEPLOY_RELEASE_MOVED/u);
	assert.doesNotMatch(
		h.kubeCalls(),
		/--field-manager=secret-baseline|patch secret production-preflight-results/u,
	);
});

test("#4562 an unchanged baseline disappearing during the final gate stops result publication", (t) => {
	const h = harness();
	t.after(h.cleanup);
	const key = syntheticSecret.toString("base64");
	writeFileSync(
		h.clusterBaseline,
		JSON.stringify({
			type: "Opaque",
			metadata: { resourceVersion: "9" },
			data: {
				"files.json": Buffer.from(
					JSON.stringify({
						"config/api/key": key,
						"material/key": key,
						[bindingsPath]: unchangedBindings,
						"secrets.json": encodedManifest,
					}),
				).toString("base64"),
			},
		}),
	);
	assert.equal(
		h.run("apply", { ...deployApply, REMOVE_BASELINE_DURING_GATE: "1" }),
		1,
	);
	assert.equal(h.receipt().secretBaseline.readbackVerified, false);
	assert.doesNotMatch(
		h.kubeCalls(),
		/--field-manager=secret-baseline|patch secret production-preflight-results/u,
	);
	assert.equal(h.calls().includes("deploy.sh prod deploy"), false);
});

test("#4562 retained measurement rechecks approval after current measurement", (t) => {
	const h = harness({
		acceptance: true,
		preflightReady: false,
		retainedReady: false,
	});
	t.after(h.cleanup);
	assert.equal(
		h.run("apply", { ...deployApply, EXECUTION_DURING_MEASUREMENT: "1" }),
		1,
	);
	assert.match(h.receipt().error, /DEPLOY_APPROVAL_REQUIRED/u);
	assert.ok(h.calls().includes("deploy.sh prod preflight"));
	assert.equal(h.calls().includes("deploy.sh prod preflight-retained"), false);
	assert.doesNotMatch(
		h.kubeCalls(),
		/patch secret production-preflight-results/u,
	);
});

test("#4562 an execution starting during result publication stops the Helm deployment", (t) => {
	for (const preflightReady of [true, false]) {
		const h = harness({ acceptance: true, preflightReady });
		t.after(h.cleanup);
		assert.equal(
			h.run("apply", { ...deployApply, EXECUTION_AFTER_RESULTS: "1" }),
			1,
		);
		assert.match(h.receipt().error, /DEPLOY_APPROVAL_REQUIRED/u);
		assert.equal(h.receipt().preflight, preflightReady ? "import" : "measured");
		assert.match(h.kubeCalls(), /patch secret production-preflight-results/u);
		assert.ok(h.calls().at(-1).startsWith("deploy.sh prod gate --output"));
		assert.equal(h.calls().includes("deploy.sh prod deploy"), false);
	}
});

test("#4562 renderer material filenames are preserved and escaped in the public table", (t) => {
	const h = harness({ acceptance: true });
	t.after(h.cleanup);
	const paths = [
		"material/client+ca.pem",
		"material/client ca.pem",
		"material/literal|pipe.pem",
	];
	const keys = {};
	for (const [index, path] of paths.entries()) {
		writeFileSync(join(h.baseline, path), "public test material");
		keys[`material${index}`] = path;
	}
	writeFileSync(
		join(h.baseline, "secrets.json"),
		JSON.stringify({ items: { demo: { keys } } }),
	);
	assert.equal(h.run("apply", deployApply), 0, h.receipt().error);
	for (const path of paths)
		assert.ok(
			h.receipt().secretBaseline.updated.some((file) => file.path === path),
		);
	assert.ok(
		h.summary().includes("<code>material/literal&#124;pipe.pem</code>"),
	);
});

test("#4562 standalone verify restores the deployed baseline when private main changes", (t) => {
	const h = harness({ verifyInstallation: true, acceptance: true });
	t.after(h.cleanup);
	assert.equal(h.run("apply", deployApply), 0, h.receipt().error);
	writeFileSync(join(h.baseline, "material/key"), "next deployment");
	writeFileSync(join(h.baseline, "material/checkout-only"), "pending file");
	rmSync(join(h.env().RUNNER_TEMP, "deploy-executor"), { recursive: true });
	assert.equal(
		h.run("plan", { DEPLOY_COMMAND: "verify", CHECK_ADOPTED_KEY: "1" }),
		0,
		h.receipt().error,
	);
	const stored = JSON.parse(readFileSync(h.clusterBaseline));
	const files = JSON.parse(
		gunzipSync(Buffer.from(stored.data["files.gz"], "base64")),
	);
	files["material/key"] = Buffer.from("unaudited change").toString("base64");
	stored.data["files.gz"] = gzipSync(JSON.stringify(files)).toString("base64");
	writeFileSync(h.clusterBaseline, JSON.stringify(stored));
	rmSync(join(h.env().RUNNER_TEMP, "deploy-executor"), { recursive: true });
	const initialCalls = h.calls().length;
	assert.equal(h.run("plan", { DEPLOY_COMMAND: "verify" }), 1);
	assert.equal(h.calls().length, initialCalls);
});

for (const command of ["deploy", "verify"]) {
	test(`#4646 ${command} excludes manifest diagnostics from the archived operation log`, (t) => {
		const h = harness();
		t.after(h.cleanup);
		const marker = "synthetic-manifest-diagnostic";
		assert.equal(
			h.run("plan", { DEPLOY_COMMAND: command, MANIFEST_DIAGNOSTIC: marker }),
			1,
		);
		assert.match(h.receipt().error, /DEPLOY_COMMAND_FAILED/u);
		const log = gunzipSync(
			Buffer.from(h.logSecret().data["output.log.gz"], "base64"),
		).toString("utf8");
		assert.equal(log.includes(marker), false);
	});
}

test("#4562 malformed private cache-status input is absent from every log and receipt", (t) => {
	const h = harness();
	t.after(h.cleanup);
	const marker = "synthetic-cache-status-marker";
	writeFileSync(
		join(h.baseline, "material/installation.json"),
		`broken ${marker}`,
	);
	assert.equal(
		h.run("plan", { DEPLOY_COMMAND: "deploy", CHECK_INSTALLATION_JSON: "1" }),
		1,
	);
	assert.match(h.receipt().error, /DEPLOY_COMMAND_FAILED/u);
	for (const output of [
		h.stdout(),
		h.stderr(),
		h.summary(),
		h.output(),
		JSON.stringify(h.receipt()),
		gunzipSync(
			Buffer.from(h.logSecret().data["output.log.gz"], "base64"),
		).toString("utf8"),
	]) {
		assert.equal(output.includes(marker), false);
	}
});

test("#4562 tag downloads precede the final gate and only approved reasons reach the private writer", (t) => {
	const h = harness({ acceptance: true, gateReasons: ["migrations-pending"] });
	t.after(h.cleanup);
	const version = { DEPLOY_VERSION: "v1.2.3", DEPLOY_COMMAND: "deploy" };
	assert.equal(h.run("plan", version), 0, h.receipt().error);
	const identity = h.output().match(/^release_identity=([a-f0-9]{64})$/mu)[1];
	const env = {
		...deployApply,
		...version,
		PLANNED_RELEASE: identity,
		APPROVAL_RESULT: "success",
		PLANNED_REASONS: "migrations-pending",
	};
	for (const flag of [
		"EXECUTION_DURING_DOWNLOAD",
		"EXECUTION_DURING_METADATA",
	]) {
		assert.equal(h.run("apply", { ...env, [flag]: "1" }), 1);
		assert.match(h.receipt().error, /DEPLOY_APPROVAL_REQUIRED/u);
		assert.doesNotMatch(
			h.kubeCalls(),
			/--field-manager=secret-baseline|patch secret production-preflight-results/u,
		);
		h.clearActiveExecution();
		rmSync(join(h.env().RUNNER_TEMP, "deploy-executor"), { recursive: true });
	}
	assert.equal(h.run("apply", env), 0, h.receipt().error);
	assert.deepEqual(h.approvalFile(), {
		currentRevision: 112,
		approvalReasons: ["migrations-pending"],
	});
});

test("#4562 active and rolled-back revisions can verify after the next baseline is adopted", (t) => {
	const h = harness({ verifyInstallation: true, acceptance: true });
	t.after(h.cleanup);
	const reset = () =>
		rmSync(join(h.env().RUNNER_TEMP, "deploy-executor"), { recursive: true });
	assert.equal(h.run("apply", deployApply), 0, h.receipt().error);
	assert.deepEqual(h.approvalFile(), {
		currentRevision: 112,
		approvalReasons: [],
	});
	const deployedA = h.deployedRelease();
	writeFileSync(join(h.baseline, "material/key"), "candidate B");
	reset();
	assert.equal(
		h.run("apply", { ...deployApply, EXECUTION_AFTER_PATCH: "1" }),
		1,
	);
	assert.equal(h.receipt().secretBaseline.readbackVerified, true);
	h.clearActiveExecution();
	reset();
	assert.equal(
		h.run("plan", { DEPLOY_COMMAND: "verify", CHECK_ADOPTED_KEY: "1" }),
		0,
		h.receipt().error,
	);
	reset();
	assert.equal(h.run("apply", deployApply), 0, h.receipt().error);
	assert.notEqual(h.deployedRelease(), deployedA);
	h.selectDeployedRelease(deployedA);
	reset();
	assert.equal(
		h.run("plan", { DEPLOY_COMMAND: "verify", CHECK_ADOPTED_KEY: "1" }),
		0,
		h.receipt().error,
	);
});

test("#5011 compressed current files fit with all retained rollback baselines", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "deploy-baseline-compressed-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const root = join(dir, ".secrets", "prod");
	const file = join(root, "material/key");
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(join(root, "secrets.json"), materialManifest);
	const entries = (bytes) => [
		["material/key", bytes.toString("base64")],
		["secrets.json", encodedManifest],
	];
	const hash = (bytes) =>
		createHash("sha256")
			.update(JSON.stringify(entries(bytes)))
			.digest("hex");
	const older = randomBytes(450 * 1024);
	const old = Buffer.from("legacy active");
	const next = Buffer.alloc(500 * 1024, "x");
	const history = {
		[hash(older)]: Object.fromEntries(entries(older)),
	};
	const store = (data, resourceVersion) => ({
		type: "Opaque",
		data,
		metadata: { resourceVersion },
	});
	let live = store(
		{
			"files.json": Buffer.from(
				JSON.stringify(Object.fromEntries(entries(old))),
			).toString("base64"),
			"history.gz": gzipSync(JSON.stringify(history)).toString("base64"),
		},
		"7",
	);
	let writes = 0;
	const kube = (args, body) => {
		if (args[0] === "get") return JSON.stringify(live);
		assert.deepEqual(args, [
			"apply",
			"--server-side",
			"--field-manager=secret-baseline",
			"-f",
			"-",
		]);
		const update = JSON.parse(body);
		assert.equal(
			update.metadata.resourceVersion,
			live.metadata.resourceVersion,
		);
		live = store(update.data, String(8 + writes++));
		return "";
	};
	restoreSecretBaseline(root, sourceSha, false, hash(old), kube);
	assert.deepEqual(readFileSync(file), old);
	writeFileSync(file, next);
	assert.ok(
		Buffer.byteLength(JSON.stringify(Object.fromEntries(entries(next)))) +
			gzipSync(
				JSON.stringify({
					...history,
					[hash(old)]: Object.fromEntries(entries(old)),
				}),
			).length >
			1024 * 1024,
	);

	const retained = [older, old, next];
	const sync = () =>
		syncSecretBaseline(
			root,
			"fixture",
			kube,
			() => new Set(retained.map(hash)),
			() => {},
			() => {},
		);
	const updated = sync();
	assert.equal(updated.sha256, hash(next));
	assert.equal(writes, 1);
	assert.deepEqual(Object.keys(live.data).sort(), ["files.gz", "history.gz"]);
	updated.confirm();
	assert.equal(sync().sha256, hash(next));
	assert.equal(writes, 1);

	for (const bytes of retained) {
		restoreSecretBaseline(root, sourceSha, false, hash(bytes), kube);
		assert.deepEqual(readFileSync(file), bytes);
	}
});

test("#5049 retains all rollback baselines when repeated large files overflow gzip", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "deploy-baseline-repeated-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const root = join(dir, ".secrets", "prod");
	mkdirSync(join(root, "material"), { recursive: true });
	const shared = createHash("shake256", { outputLength: 69_928 })
		.update("synthetic repeated identity bindings")
		.digest("base64");
	const snapshots = Array.from({ length: 8 }, (_, revision) => ({
		"material/api-bindings": shared,
		"material/key": Buffer.from(`configuration ${revision}`).toString("base64"),
		"material/worker-bindings": shared,
		"secrets.json": encodedManifest,
	}));
	const hashes = snapshots.map((files) =>
		createHash("sha256")
			.update(JSON.stringify(Object.entries(files)))
			.digest("hex"),
	);
	const history = Object.fromEntries(
		hashes.slice(0, 6).map((hash, i) => [hash, snapshots[i]]),
	);
	const packed = (value) => gzipSync(JSON.stringify(value));
	const current = packed(snapshots[6]);
	const previous = packed(history);
	const limit = 1024 * 1024;
	assert.ok(current.length + previous.length <= limit);
	assert.ok(
		packed(snapshots[7]).length +
			packed({ ...history, [hashes[6]]: snapshots[6] }).length >
			limit,
	);
	let live = {
		type: "Opaque",
		data: {
			"files.gz": current.toString("base64"),
			"history.gz": previous.toString("base64"),
		},
		metadata: { resourceVersion: "7" },
	};
	let writes = 0;
	const kube = (args, body) => {
		if (args[0] === "get") return JSON.stringify(live);
		assert.equal(args[0], "apply");
		const next = JSON.parse(body);
		assert.equal(next.metadata.resourceVersion, live.metadata.resourceVersion);
		assert.ok(
			Object.values(next.data).reduce(
				(sum, value) => sum + Buffer.from(value, "base64").length,
				0,
			) <= limit,
		);
		live = next;
		live.metadata.resourceVersion = String(8 + writes++);
		return "";
	};
	const sync = () =>
		syncSecretBaseline(
			root,
			"fixture",
			kube,
			() => new Set(hashes.slice(0, -1)),
			() => {},
			() => {},
		);

	// Restore the previously deployed baseline from the old format before updating it.
	restoreSecretBaseline(root, sourceSha, false, hashes[6], kube);
	assert.equal(
		readFileSync(join(root, "material/key"), "utf8"),
		"configuration 6",
	);
	writeFileSync(join(root, "material/key"), "configuration 7");

	const installed = sync();
	assert.deepEqual(Object.keys(live.data).sort(), ["files.gz", "history.br"]);
	assert.equal(installed.sha256, hashes[7]);
	installed.confirm();
	assert.equal(sync().sha256, hashes[7]);
	assert.equal(writes, 1);
	for (const [index, hash] of hashes.entries()) {
		restoreSecretBaseline(root, sourceSha, false, hash, kube);
		for (const [path, bytes] of Object.entries(snapshots[index])) {
			assert.deepEqual(
				readFileSync(join(root, path)),
				Buffer.from(bytes, "base64"),
			);
		}
	}
});

test("#5011 and #5049 invalid encoded baselines fail before local restore or deployment admission", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "deploy-baseline-invalid-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const root = join(dir, ".secrets", "prod");
	const file = join(root, "material/key");
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(join(root, "secrets.json"), materialManifest);
	writeFileSync(file, "untouched");
	const entries = [
		["material/key", "dW50b3VjaGVk"],
		["secrets.json", encodedManifest],
	];
	const expected = createHash("sha256")
		.update(JSON.stringify(entries))
		.digest("hex");
	const encoded = JSON.stringify(Object.fromEntries(entries));
	const broken = Buffer.from("broken gzip").toString("base64");
	const overflow = gzipSync(
		" ".repeat(12 * 1024 * 1024 + 1) + encoded,
	).toString("base64");
	const packed = gzipSync(encoded).toString("base64");
	const duplicateFile = `{"material/key":"YQ==",${encoded.slice(1)}`;
	const duplicateHistory = `{"${expected}":{"material/key":"YQ=="},"${expected}":${encoded}}`;
	const brotliHistory = (json) => brotliCompressSync(json).toString("base64");
	const archive = brotliCompressSync(`{"${expected}":${encoded}}`);
	for (const data of [
		{
			"files.json": Buffer.from(encoded).toString("base64"),
			"files.gz": packed,
		},
		{ "files.gz": broken },
		{ "files.gz": `${packed}!` },
		{ "files.gz": gzipSync(Buffer.from([0xff])).toString("base64") },
		{ "files.gz": overflow },
		{ "files.gz": packed, "history.gz": broken },
		{ "files.gz": packed, "history.gz": overflow },
		{ "files.json": Buffer.from(duplicateFile).toString("base64") },
		{ "files.gz": gzipSync(duplicateFile).toString("base64") },
		{
			"files.gz": packed,
			"history.gz": gzipSync(duplicateHistory).toString("base64"),
		},
		{
			"files.gz": packed,
			"history.gz": gzipSync("{}").toString("base64"),
			"history.br": archive.toString("base64"),
		},
		{
			"files.gz": packed,
			"history.br": archive.subarray(0, -1).toString("base64"),
		},
		{
			"files.gz": packed,
			"history.br": Buffer.concat([archive, Buffer.of(0)]).toString("base64"),
		},
		{
			"files.gz": packed,
			"history.br": brotliHistory(" ".repeat(12 * 1024 * 1024 + 1)),
		},
		{ "files.gz": packed, "history.br": brotliHistory(duplicateHistory) },
		{
			"files.gz": packed,
			"history.br": brotliHistory(`{"${"0".repeat(64)}":${encoded}}`),
		},
	]) {
		const kube = (args) => {
			assert.equal(args[0], "get");
			return JSON.stringify({
				type: "Opaque",
				data,
				metadata: { resourceVersion: "7" },
			});
		};
		assert.throws(
			() => restoreSecretBaseline(root, sourceSha, false, expected, kube),
			/cluster secret baseline is invalid/u,
		);
		assert.throws(
			() =>
				syncSecretBaseline(
					root,
					"fixture",
					kube,
					() => new Set(),
					() => assert.fail("admission reached"),
					() => {},
				),
			/cluster secret baseline is invalid/u,
		);
		assert.equal(readFileSync(file, "utf8"), "untouched");
	}
});

test("#5011 rejects an overlarge decoded baseline before admission even if it fits compressed", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "deploy-baseline-write-limit-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const root = join(dir, ".secrets", "prod");
	mkdirSync(join(root, "material"), { recursive: true });
	writeFileSync(join(root, "secrets.json"), materialManifest);
	writeFileSync(join(root, "material/key"), Buffer.alloc(9 * 1024 * 1024));
	assert.throws(
		() =>
			syncSecretBaseline(
				root,
				"fixture",
				(args) => {
					assert.equal(args[0], "get");
					return "";
				},
				() => new Set(),
				() => assert.fail("admission reached"),
				() => {},
			),
		/decoded size limit/u,
	);
});

test("#4562 verifies with the adopted global/scoped layout and preserves rollback history on overflow", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "deploy-baseline-history-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const root = join(dir, ".secrets", "prod");
	const file = join(root, "material/key");
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(join(root, "secrets.json"), materialManifest);
	writeFileSync(file, randomBytes(550 * 1024));
	let stored;
	let writes = 0;
	const kube = (args, body) => {
		if (args[0] === "get") return stored ? JSON.stringify(stored) : "";
		stored = JSON.parse(body);
		stored.metadata.resourceVersion = String(++writes);
		return "";
	};
	const sync = (hashes = [], admit = () => {}) =>
		syncSecretBaseline(
			root,
			"fixture",
			kube,
			() => new Set(hashes),
			admit,
			() => {},
		);
	const first = sync();
	const old = JSON.stringify(stored);
	writeFileSync(file, randomBytes(550 * 1024));
	assert.throws(
		() => sync([first.sha256], () => assert.fail("admission reached")),
		/size limit/u,
	);
	assert.equal(JSON.stringify(stored), old);
	assert.equal(writes, 1);
	const releaseDir = join(root, "release-config", sourceSha);
	const adoption = join(releaseDir, "api/template-validation-codex.json");
	mkdirSync(dirname(adoption), { recursive: true });
	writeFileSync(adoption, "fixture");
	restoreSecretBaseline(root, sourceSha, false, first.sha256, kube);
	assert.equal(existsSync(releaseDir), false);
	restoreSecretBaseline(root, sourceSha, true, first.sha256, kube);
	assert.equal(existsSync(releaseDir), true);
});

test("#4562 a lost baseline acknowledgement reconciles bytes and preserves changed paths without another patch", (t) => {
	const h = harness({ acceptance: true });
	t.after(h.cleanup);
	assert.equal(h.run("apply", { ...deployApply, LOSE_WRITE_RESPONSE: "1" }), 1);
	assert.equal(h.receipt().secretBaseline.readbackVerified, true);
	assert.ok(
		h
			.receipt()
			.secretBaseline.updated.some((entry) => entry.path === "material/key"),
	);
	assert.equal(
		h.kubeCalls().match(/--field-manager=secret-baseline/gu).length,
		1,
	);
	assert.equal(h.calls().includes("deploy.sh prod deploy"), false);
});

test("#4562 an unconfirmed write reports the attempted digests when readback is unavailable", (t) => {
	const h = harness();
	t.after(h.cleanup);
	assert.equal(
		h.run("apply", {
			...deployApply,
			LOSE_WRITE_RESPONSE: "1",
			FAIL_BASELINE_READBACK: "1",
		}),
		1,
	);
	assert.equal(h.receipt().secretBaseline.writeOutcome, "unknown");
	assert.equal(h.receipt().secretBaseline.readbackVerified, false);
	assert.match(h.summary(), /attempted update/u);
	assert.equal(
		h.kubeCalls().match(/--field-manager=secret-baseline/gu).length,
		1,
	);
});

test("#4562 baseline digest, file layout and environment commit must be present together", (t) => {
	const h = harness({ acceptance: true });
	t.after(h.cleanup);
	assert.equal(h.run("apply", deployApply), 0, h.receipt().error);
	const release = JSON.parse(h.deployedRelease());
	for (const field of [
		"environmentCommit",
		"secretBaselineSha256",
		"secretBaselineReleaseScoped",
	]) {
		const incomplete = { ...release };
		delete incomplete[field];
		h.selectDeployedRelease(JSON.stringify(incomplete));
		rmSync(join(h.env().RUNNER_TEMP, "deploy-executor"), { recursive: true });
		assert.equal(h.run("plan", { DEPLOY_COMMAND: "verify" }), 1);
		assert.match(h.receipt().error, /DEPLOY_RELEASE_INVALID/u);
	}
});

test("#4562 standalone verify restores adopted settings and measurements before evaluating the new checkout", (t) => {
	const h = harness({ verifyInstallation: true, acceptance: true });
	t.after(h.cleanup);
	assert.equal(h.run("apply", deployApply), 0, h.receipt().error);
	h.replaceSettings();
	writeFileSync(
		join(h.baseline, "../../environments/prod/lane.json"),
		JSON.stringify({
			release: "future-release",
			namespace: "future-namespace",
		}),
	);
	writeFileSync(
		join(h.baseline, "config/worker/execution-capacity-profiles.json"),
		"bad future profile",
	);
	const currentProfile = join(
		h.baseline,
		"config/worker/execution-capacity-profiles.json",
	);
	const scopedProfile = join(
		h.baseline,
		"release-config",
		sourceSha,
		"worker/execution-capacity-profiles.json",
	);
	rmSync(currentProfile);
	symlinkSync(scopedProfile, currentProfile);
	for (const removeRoot of [false, true]) {
		if (removeRoot) rmSync(h.baseline, { recursive: true });
		rmSync(join(h.env().RUNNER_TEMP, "deploy-executor"), { recursive: true });
		assert.equal(
			h.run("plan", {
				DEPLOY_COMMAND: "verify",
				LATEST_ENV_SHA: otherSha,
				CHECK_HISTORIC_SETTINGS: "1",
			}),
			0,
			h.receipt().error,
		);
	}
});

test("#4562 retrying unchanged files requires every retained rollback baseline", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "deploy-retained-baseline-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const root = join(dir, ".secrets", "prod");
	mkdirSync(join(root, "material"), { recursive: true });
	writeFileSync(join(root, "secrets.json"), materialManifest);
	writeFileSync(join(root, "material/key"), "A");
	let store;
	const kube = (args, body) => {
		if (args[0] === "get") return store ? JSON.stringify(store) : "";
		store = JSON.parse(body);
		store.metadata.resourceVersion = "1";
		return "";
	};
	const sync = (hashes) =>
		syncSecretBaseline(
			root,
			"fixture",
			kube,
			() => new Set(hashes),
			() => {},
			() => {},
		);
	const a = sync([]);
	writeFileSync(join(root, "material/key"), "B");
	const b = sync([a.sha256]);
	delete store.data["history.gz"];
	assert.throws(() => b.confirm(), /retained history/u);
	assert.throws(() => sync([a.sha256, b.sha256]), /retained history/u);
});

test("#4562 a late server commit preserves attempted digests across the retry", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "delayed-baseline-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const root = join(dir, ".secrets", "prod");
	mkdirSync(join(root, "material"), { recursive: true });
	writeFileSync(join(root, "material/key"), "synthetic update");
	writeFileSync(join(root, "secrets.json"), materialManifest);
	for (const previous of [
		undefined,
		{ type: "Opaque", metadata: { resourceVersion: "7" } },
		{
			type: "Opaque",
			metadata: { resourceVersion: "8" },
			data: {
				"files.json": Buffer.from(
					JSON.stringify({
						"material/key": Buffer.from("old").toString("base64"),
						"secrets.json": encodedManifest,
					}),
				).toString("base64"),
			},
		},
	]) {
		let live = previous;
		let pending;
		let receipt;
		let writes = 0;
		const kube = (args, body) => {
			if (args[0] === "get") return live ? JSON.stringify(live) : "";
			writes++;
			pending = JSON.parse(body);
			pending.metadata.resourceVersion = "9";
			throw new Error("synthetic timeout");
		};
		const sync = () =>
			syncSecretBaseline(
				root,
				"fixture",
				kube,
				() => new Set(),
				() => {},
				(entry) => {
					receipt = entry;
				},
			);
		assert.throws(sync, /synthetic timeout/u);
		assert.equal(receipt.writeOutcome, "unknown");
		assert.ok(receipt.updated.some((entry) => entry.path === "material/key"));
		live = pending;
		sync();
		assert.equal(receipt.readbackVerified, true);
		assert.deepEqual(receipt.updated, []);
		assert.equal(writes, 1);
	}
});

// #5045: the deployed revision adopted these bindings; private main no longer has them.
const previousBindingDigests = bindingDigests("abcdff");
function seedDeployedBindings(h, bytes, releaseHash) {
	const files = { [bindingsPath]: Buffer.from(bytes).toString("base64") };
	const hash = createHash("sha256")
		.update(
			JSON.stringify(
				Object.keys(files)
					.sort()
					.map((path) => [path, files[path]]),
			),
		)
		.digest("hex");
	writeFileSync(
		h.clusterBaseline,
		JSON.stringify({
			type: "Opaque",
			metadata: { resourceVersion: "1" },
			data: { "files.gz": gzipSync(JSON.stringify(files)).toString("base64") },
		}),
	);
	h.selectDeployedRelease(
		JSON.stringify({
			...h.currentRelease,
			secretBaselineSha256: releaseHash ?? hash,
			secretBaselineReleaseScoped: true,
			environmentCommit: helmSha,
		}),
	);
}
const checkoutBindings = (h) =>
	join(
		h.env().RUNNER_TEMP,
		"deploy-executor/helm/agent-infra/.secrets/prod",
		bindingsPath,
	);
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const archivedLog = (h) =>
	gunzipSync(
		Buffer.from(h.logSecret().data["output.log.gz"], "base64"),
	).toString("utf8");
const tagDiff = { DEPLOY_COMMAND: "diff", DEPLOY_VERSION: "v1.2.3" };

test("#5045 image bindings: diff derives a missing release file from the deployed revision", (t) => {
	const h = harness({ imageBindings: false });
	t.after(h.cleanup);
	seedDeployedBindings(h, syntheticImageBindings(previousBindingDigests));
	assert.equal(h.run("plan", tagDiff), 0, h.receipt().error);
	const bytes = readFileSync(checkoutBindings(h));
	const derived = JSON.parse(bytes);
	const base = JSON.parse(syntheticImageBindings(previousBindingDigests));
	assert.deepEqual(derived.digests, releaseBindingDigests);
	assert.deepEqual(derived.registry, base.registry);
	for (const role of ["api", "worker"]) {
		const rows = derived.bindings[role];
		assert.equal(rows.length, 12);
		assert.deepEqual(rows.slice(0, 8), base.bindings[role]);
		assert.deepEqual(
			rows.slice(8),
			base.bindings[role]
				.filter((row) => row.imageDigest !== bindingDigest("e"))
				.map((row) => ({
					...row,
					imageDigest: releaseBindingDigests[row.templateId.toUpperCase()],
				})),
		);
	}
	assert.deepEqual(h.receipt().imageBindings, {
		baseRevision: 112,
		baseSourceSha: sourceSha,
		sha256: sha256(bytes),
		rows: { api: 12, worker: 12 },
	});
	assert.match(h.summary(), /Image bindings \| derived from revision 112/u);
	for (const output of [
		h.summary(),
		JSON.stringify(h.receipt()),
		h.output(),
		archivedLog(h),
	])
		assert.equal(output.includes("bindings-marker.invalid"), false);
	assert.match(archivedLog(h), /image bindings derived from revision 112/u);
});

test("#5045 image bindings: Apply derives the planned bytes and adopts them for verify", (t) => {
	const h = harness({
		verifyInstallation: true,
		imageBindings: false,
		acceptance: true,
	});
	t.after(h.cleanup);
	seedDeployedBindings(h, syntheticImageBindings(previousBindingDigests));
	const executor = join(h.env().RUNNER_TEMP, "deploy-executor");
	assert.equal(h.run("apply", deployApply), 1);
	assert.match(h.receipt().error, /DEPLOY_RELEASE_MOVED/u);
	assert.deepEqual(h.calls(), []);
	rmSync(executor, { recursive: true });
	assert.equal(
		h.run("plan", { DEPLOY_COMMAND: "deploy" }),
		0,
		h.receipt().error,
	);
	const planned = h.receipt().imageBindings;
	assert.equal(planned.rows.api, 12);
	const identity = [
		...h.output().matchAll(/^release_identity=([a-f0-9]{64})$/gmu),
	].at(-1)[1];
	rmSync(executor, { recursive: true });
	assert.equal(
		h.run("apply", { ...deployApply, PLANNED_RELEASE: identity }),
		0,
		h.receipt().error,
	);
	assert.deepEqual(h.receipt().imageBindings, planned);
	assert.deepEqual(
		h
			.receipt()
			.secretBaseline.updated.find((entry) => entry.path === bindingsPath),
		{ path: bindingsPath, sha256: planned.sha256 },
	);
	assert.equal(JSON.parse(h.deployedRelease()).secretBaselineSha256.length, 64);
	rmSync(executor, { recursive: true });
	assert.equal(
		h.run("plan", { DEPLOY_COMMAND: "verify" }),
		0,
		h.receipt().error,
	);
	assert.equal(h.receipt().imageBindings, undefined);
	assert.equal(sha256(readFileSync(checkoutBindings(h))), planned.sha256);
});

test("#5045 image bindings: a redeploy of the deployed images reproduces the adopted file", (t) => {
	const h = harness({ imageBindings: false });
	t.after(h.cleanup);
	const adopted = syntheticImageBindings(releaseBindingDigests);
	seedDeployedBindings(h, adopted);
	assert.equal(h.run("plan", tagDiff), 0, h.receipt().error);
	assert.equal(h.receipt().imageBindings.sha256, sha256(adopted));
	assert.deepEqual(h.receipt().imageBindings.rows, { api: 8, worker: 8 });
});

test("#5045 image bindings: a reviewed release file is used unchanged", (t) => {
	const h = harness();
	t.after(h.cleanup);
	seedDeployedBindings(h, syntheticImageBindings(previousBindingDigests));
	assert.equal(h.run("plan", tagDiff), 0, h.receipt().error);
	assert.equal(h.receipt().imageBindings, undefined);
	assert.equal(
		sha256(readFileSync(checkoutBindings(h))),
		bindingsReceipt.sha256,
	);
	assert.doesNotMatch(h.summary(), /Image bindings/u);
});

test("#5045 image bindings: an unavailable deployed base stops before any deployment entry", (t) => {
	for (const seed of [
		undefined,
		(h) =>
			seedDeployedBindings(
				h,
				syntheticImageBindings(previousBindingDigests),
				"f".repeat(64),
			),
	]) {
		const h = harness({ imageBindings: false });
		t.after(h.cleanup);
		seed?.(h);
		assert.equal(h.run("plan", tagDiff), 1);
		assert.match(h.receipt().error, /DEPLOY_IMAGE_BINDINGS_BASE_UNAVAILABLE/u);
		assert.deepEqual(h.calls(), []);
		assert.equal(existsSync(checkoutBindings(h)), false);
		assert.equal(h.receipt().imageBindings, undefined);
	}
});

test("#5045 image bindings: an invalid deployed base stops before any deployment entry", (t) => {
	const base = () => JSON.parse(syntheticImageBindings(previousBindingDigests));
	const withoutRuntimeHost = base();
	delete withoutRuntimeHost.digests.RUNTIME_HOST;
	const mutableRow = base();
	mutableRow.bindings.worker[0].imageDigest = "latest";
	for (const bytes of [
		Buffer.from("not json"),
		Buffer.from(JSON.stringify(withoutRuntimeHost)),
		Buffer.from(JSON.stringify(mutableRow)),
	]) {
		const h = harness({ imageBindings: false });
		t.after(h.cleanup);
		seedDeployedBindings(h, bytes);
		assert.equal(h.run("plan", tagDiff), 1);
		assert.match(h.receipt().error, /DEPLOY_IMAGE_BINDINGS_BASE_INVALID/u);
		assert.deepEqual(h.calls(), []);
		assert.equal(existsSync(checkoutBindings(h)), false);
	}
});

test("#5045 image bindings: a publication without one of the images is unpublished", (t) => {
	const h = harness({
		imageBindings: false,
		omitPublishedImage: "platform-worker",
	});
	t.after(h.cleanup);
	seedDeployedBindings(h, syntheticImageBindings(previousBindingDigests));
	assert.equal(h.run("plan", tagDiff), 1);
	assert.match(h.receipt().error, /DEPLOY_VERSION_UNPUBLISHED/u);
	assert.deepEqual(h.calls(), []);
	assert.equal(existsSync(checkoutBindings(h)), false);
});

test("#5045 image bindings: a derived digest missing from the internal registry fails diff", (t) => {
	const h = harness({ imageBindings: false, missingImage: true });
	t.after(h.cleanup);
	seedDeployedBindings(h, syntheticImageBindings(previousBindingDigests));
	assert.equal(h.run("plan", tagDiff), 1);
	assert.match(
		h.receipt().error,
		/^DEPLOY_IMAGE_REGISTRY_MISSING: 1 rendered digest/u,
	);
	assert.equal(h.receipt().images.passed, false);
	assert.match(h.summary(), /missing agent-runtime-codex@/u);
	assert.equal(h.receipt().imageBindings.rows.api, 12);
});

// #5045: the deployed revision runs another App source with its own template digests.
const carriedSha = "d".repeat(40);
const retainedPath = (sha) => `releases/templates/${sha}.json`;
const retainedRecordPath = (sha) =>
	`release-config/${sha}/retained-template-releases.json`;
function otherDeployedRelease(h) {
	const manifests = structuredClone(h.currentRelease.manifests);
	for (const manifest of Object.values(manifests))
		manifest.commitSha = otherSha;
	for (const [index, image] of Object.values(
		manifests["templates-amd64"].images,
	).entries())
		image.digest = `sha256:${"abef"[index].repeat(64)}`;
	return {
		...h.currentRelease,
		source: { ...h.currentRelease.source, sha: otherSha },
		manifests,
	};
}
function carriedTemplates(h) {
	const templates = structuredClone(
		otherDeployedRelease(h).manifests["templates-amd64"],
	);
	templates.commitSha = carriedSha;
	for (const [index, image] of Object.values(templates.images).entries())
		image.digest = `sha256:${"0".repeat(63)}${index}`;
	return templates;
}
const retainedRecord = (...releases) =>
	`${JSON.stringify({ schemaVersion: 1, releases }, null, 2)}\n`;
function seedDeployedRelease(h, release, files = {}) {
	const encoded = Object.fromEntries(
		Object.entries(files).map(([path, bytes]) => [
			path,
			Buffer.from(bytes).toString("base64"),
		]),
	);
	writeFileSync(
		h.clusterBaseline,
		JSON.stringify({
			type: "Opaque",
			metadata: { resourceVersion: "1" },
			data: {
				"files.gz": gzipSync(JSON.stringify(encoded)).toString("base64"),
			},
		}),
	);
	h.selectDeployedRelease(
		JSON.stringify({
			...release,
			secretBaselineSha256: sha256(
				JSON.stringify(
					Object.keys(encoded)
						.sort()
						.map((path) => [path, encoded[path]]),
				),
			),
			secretBaselineReleaseScoped: true,
			environmentCommit: helmSha,
		}),
	);
}
const checkoutFile = (h, path) =>
	join(h.env().RUNNER_TEMP, "deploy-executor/helm/agent-infra", path);
const fixtureLane = (h) =>
	join(h.baseline, "../../environments/prod/lane.json");
const releaseIdentity = (h) =>
	[...h.output().matchAll(/^release_identity=([a-f0-9]{64})$/gmu)].at(-1)[1];
const executorCheckout = (h) =>
	rmSync(join(h.env().RUNNER_TEMP, "deploy-executor"), { recursive: true });

test("#5045 retained templates: diff appends the deployed revision's template release", (t) => {
	const h = harness();
	t.after(h.cleanup);
	const deployed = otherDeployedRelease(h);
	seedDeployedRelease(h, deployed);
	const fixture = JSON.parse(readFileSync(fixtureLane(h)));
	assert.equal(h.run("plan", tagDiff), 0, h.receipt().error);
	assert.equal(
		readFileSync(checkoutFile(h, "environments/prod/lane.json"), "utf8"),
		`${JSON.stringify(
			{
				...fixture,
				images: { retainedTemplateReleases: [retainedPath(otherSha)] },
			},
			null,
			2,
		)}\n`,
	);
	assert.deepEqual(
		readFileSync(checkoutFile(h, retainedPath(otherSha))),
		templateReleaseBytes(deployed.manifests["templates-amd64"]),
	);
	const record = readFileSync(
		checkoutFile(h, `.secrets/prod/${retainedRecordPath(sourceSha)}`),
	);
	assert.equal(
		record.toString(),
		retainedRecord(
			JSON.parse(templateReleaseBytes(deployed.manifests["templates-amd64"])),
		),
	);
	assert.deepEqual(h.receipt().retainedTemplates, {
		baseRevision: 112,
		releases: [otherSha],
		sha256: sha256(record),
	});
	assert.match(
		h.summary(),
		new RegExp(
			`Retained templates \\| added ${otherSha} from revision 112`,
			"u",
		),
	);
	assert.match(
		archivedLog(h),
		/retained template releases derived from revision 112/u,
	);
	const derivedIdentity = releaseIdentity(h);

	const listed = harness();
	t.after(listed.cleanup);
	seedDeployedRelease(listed, otherDeployedRelease(listed));
	writeFileSync(
		fixtureLane(listed),
		JSON.stringify({
			...fixture,
			images: { retainedTemplateReleases: [retainedPath(otherSha)] },
		}),
	);
	const reviewed = readFileSync(fixtureLane(listed));
	assert.equal(listed.run("plan", tagDiff), 0, listed.receipt().error);
	assert.equal(listed.receipt().retainedTemplates, undefined);
	assert.deepEqual(
		readFileSync(checkoutFile(listed, "environments/prod/lane.json")),
		reviewed,
	);
	assert.doesNotMatch(listed.summary(), /Retained templates/u);
	assert.notEqual(releaseIdentity(listed), derivedIdentity);
});

test("#5045 retained templates: Apply derives the planned record and carries it into the baseline", (t) => {
	const h = harness({ verifyInstallation: true, acceptance: true });
	t.after(h.cleanup);
	const carried = carriedTemplates(h);
	seedDeployedRelease(h, otherDeployedRelease(h), {
		[retainedRecordPath(otherSha)]: retainedRecord(carried),
	});
	const fixture = readFileSync(fixtureLane(h));
	const tagDeploy = { ...deployApply, DEPLOY_VERSION: "v1.2.3" };
	assert.equal(h.run("apply", tagDeploy), 1);
	assert.match(h.receipt().error, /DEPLOY_RELEASE_MOVED/u);
	assert.deepEqual(h.calls(), []);
	executorCheckout(h);
	assert.equal(
		h.run("plan", { DEPLOY_COMMAND: "deploy", DEPLOY_VERSION: "v1.2.3" }),
		0,
		h.receipt().error,
	);
	const planned = h.receipt().retainedTemplates;
	assert.deepEqual(planned.releases, [carriedSha, otherSha]);
	const identity = releaseIdentity(h);
	executorCheckout(h);
	assert.equal(
		h.run("apply", { ...tagDeploy, PLANNED_RELEASE: identity }),
		0,
		h.receipt().error,
	);
	assert.deepEqual(h.receipt().retainedTemplates, planned);
	assert.deepEqual(
		JSON.parse(readFileSync(join(h.root, "deployed-lane"))).images
			.retainedTemplateReleases,
		[retainedPath(carriedSha), retainedPath(otherSha)],
	);
	assert.deepEqual(
		h
			.receipt()
			.secretBaseline.updated.find(
				(entry) => entry.path === retainedRecordPath(sourceSha),
			),
		{ path: retainedRecordPath(sourceSha), sha256: planned.sha256 },
	);
	executorCheckout(h);
	assert.equal(
		h.run("plan", { DEPLOY_COMMAND: "verify" }),
		0,
		h.receipt().error,
	);
	assert.equal(h.receipt().retainedTemplates, undefined);
	assert.deepEqual(
		readFileSync(checkoutFile(h, "environments/prod/lane.json")),
		fixture,
	);
	assert.equal(
		sha256(
			readFileSync(
				checkoutFile(h, `.secrets/prod/${retainedRecordPath(sourceSha)}`),
			),
		),
		planned.sha256,
	);
});

test("#5045 retained templates: an invalid deployed record stops before any deployment entry", (t) => {
	const h = harness();
	t.after(h.cleanup);
	seedDeployedRelease(h, otherDeployedRelease(h), {
		[retainedRecordPath(otherSha)]: retainedRecord(),
	});
	const fixture = readFileSync(fixtureLane(h));
	assert.equal(h.run("plan", tagDiff), 1);
	assert.match(h.receipt().error, /DEPLOY_RETAINED_TEMPLATES_INVALID/u);
	assert.deepEqual(h.calls(), []);
	assert.deepEqual(
		readFileSync(checkoutFile(h, "environments/prod/lane.json")),
		fixture,
	);
	assert.equal(h.receipt().retainedTemplates, undefined);
});

test("#5045 retained templates: rollback keeps the deployment repository's list", (t) => {
	const h = harness();
	t.after(h.cleanup);
	seedDeployedRelease(h, otherDeployedRelease(h), {
		[retainedRecordPath(otherSha)]: retainedRecord(carriedTemplates(h)),
	});
	const fixture = readFileSync(fixtureLane(h));
	assert.equal(
		h.run("plan", {
			DEPLOY_COMMAND: "rollback",
			DEPLOY_REVISION: "111",
			PLANNED_HELM_COMMIT: helmSha,
		}),
		0,
		h.receipt().error,
	);
	assert.equal(h.receipt().retainedTemplates, undefined);
	assert.deepEqual(
		readFileSync(checkoutFile(h, "environments/prod/lane.json")),
		fixture,
	);
	assert.equal(existsSync(checkoutFile(h, retainedPath(otherSha))), false);
	assert.deepEqual(h.calls(), ["managed rollback check 111"]);
});

test("#5045 retained templates: an unreadable deployed baseline stops before any deployment entry", (t) => {
	const secret = (data) =>
		JSON.stringify({
			type: "Opaque",
			metadata: { resourceVersion: "1" },
			data,
		});
	for (const [name, store, env] of [
		["read error", undefined, { FAIL_BASELINE_READBACK: "1" }],
		["invalid Secret", secret({ "files.json": "!" }), {}],
		[
			"missing baseline",
			secret({ "files.gz": gzipSync("{}").toString("base64") }),
			{},
		],
	]) {
		const h = harness();
		t.after(h.cleanup);
		seedDeployedRelease(h, otherDeployedRelease(h), {
			[retainedRecordPath(otherSha)]: retainedRecord(carriedTemplates(h)),
		});
		if (store) writeFileSync(h.clusterBaseline, store);
		const fixture = readFileSync(fixtureLane(h));
		assert.equal(h.run("plan", { ...tagDiff, ...env }), 1, name);
		assert.match(h.receipt().error, /DEPLOY_RETAINED_TEMPLATES_INVALID/u, name);
		assert.deepEqual(h.calls(), [], name);
		assert.deepEqual(
			readFileSync(checkoutFile(h, "environments/prod/lane.json")),
			fixture,
			name,
		);
		assert.equal(h.receipt().retainedTemplates, undefined, name);
	}
});

test("#5045 retained templates: a deployed revision without an adopted baseline is no base", (t) => {
	for (const [name, deployed, env] of [
		["another App source", otherDeployedRelease, tagDiff],
		[
			"the selected App source",
			(h) => h.currentRelease,
			{ DEPLOY_COMMAND: "deploy" },
		],
	]) {
		const h = harness();
		t.after(h.cleanup);
		// Executor revisions before the secret baseline carry deploymentRelease without its digest.
		h.selectDeployedRelease(JSON.stringify(deployed(h)));
		const fixture = readFileSync(fixtureLane(h));
		assert.equal(h.run("plan", env), 1, name);
		assert.match(h.receipt().error, /DEPLOY_RETAINED_TEMPLATES_INVALID/u, name);
		assert.deepEqual(h.calls(), [], name);
		assert.deepEqual(
			readFileSync(checkoutFile(h, "environments/prod/lane.json")),
			fixture,
			name,
		);
		assert.equal(h.receipt().retainedTemplates, undefined, name);
	}
});

test("#5045 retained templates: a committed record for this release is refused when nothing is appended", (t) => {
	const h = harness();
	t.after(h.cleanup);
	seedDeployedRelease(h, otherDeployedRelease(h));
	const fixture = JSON.parse(readFileSync(fixtureLane(h)));
	writeFileSync(
		fixtureLane(h),
		JSON.stringify({
			...fixture,
			images: { retainedTemplateReleases: [retainedPath(otherSha)] },
		}),
	);
	mkdirSync(join(h.baseline, "release-config", sourceSha), {
		recursive: true,
	});
	writeFileSync(
		join(h.baseline, retainedRecordPath(sourceSha)),
		retainedRecord(carriedTemplates(h)),
	);
	assert.equal(h.run("plan", tagDiff), 1);
	assert.match(h.receipt().error, /DEPLOY_RETAINED_TEMPLATES_INVALID/u);
	assert.deepEqual(h.calls(), []);
	assert.equal(h.receipt().retainedTemplates, undefined);
});

test("#5045 retained templates: an invalid deployed template release stops with the retained templates code", (t) => {
	const h = harness();
	t.after(h.cleanup);
	const deployed = otherDeployedRelease(h);
	deployed.manifests["templates-amd64"].images.pi.digest = "sha256:short";
	seedDeployedRelease(h, deployed);
	const fixture = readFileSync(fixtureLane(h));
	assert.equal(h.run("plan", tagDiff), 1);
	assert.match(h.receipt().error, /DEPLOY_RETAINED_TEMPLATES_INVALID/u);
	assert.deepEqual(h.calls(), []);
	assert.deepEqual(
		readFileSync(checkoutFile(h, "environments/prod/lane.json")),
		fixture,
	);
});

// #5443: workflow Spec §10.3.4 Plan checks, listed in completion order.
const offlinePlanChecks = [
	"deployment-repository",
	"executor",
	"render",
	"image-bindings",
	"cache-groups",
	"preflight-results",
	"registry",
	"diff",
	"approval",
];
const withoutDiff = offlinePlanChecks.filter((check) => check !== "diff");
function assertNoApprovalOutput(h) {
	assert.doesNotMatch(h.output(), /^apply=/mu);
	assert.doesNotMatch(h.output(), /^approval_required=/mu);
}

test("#5443 a deploy or diff Plan lists the offline checks it completed", (t) => {
	for (const [options, input, expected] of [
		[{}, { DEPLOY_COMMAND: "deploy" }, offlinePlanChecks],
		[{ preflightReady: false }, { DEPLOY_COMMAND: "deploy" }, withoutDiff],
		[{}, { DEPLOY_COMMAND: "diff" }, offlinePlanChecks],
		[{ preflightReady: false }, { DEPLOY_COMMAND: "diff" }, withoutDiff],
	]) {
		const h = harness(options);
		t.after(h.cleanup);
		assert.equal(h.run("plan", input), 0, h.receipt().error);
		assert.deepEqual(h.receipt().offlineChecks, expected);
		if (input.DEPLOY_COMMAND === "diff") {
			const privateCommand = options.preflightReady === false ? "gate" : "diff";
			assert.ok(
				h
					.calls()
					.some((call) => call.startsWith(`deploy.sh prod ${privateCommand}`)),
			);
		}
		assert.ok(
			h.summary().includes(`| Offline checks | ${expected.join(", ")} |\n`),
		);
	}
});

test("#5443 AC-2: a cache group overflow, missing image bindings or a missing registry digest fails Plan before approval", (t) => {
	const cache = harness();
	t.after(cache.cleanup);
	assert.equal(
		cache.run("plan", {
			DEPLOY_COMMAND: "deploy",
			MANIFEST_DIAGNOSTIC: "Error: CACHE_GROUP_LIMIT_EXCEEDED: 106 > 102",
		}),
		1,
	);
	const failed = cache.receipt().steps.at(-1);
	assert.equal(failed.name, "preflight-manifest");
	assert.deepEqual(failed.errorCodes, ["CACHE_GROUP_LIMIT_EXCEEDED"]);
	assert.deepEqual(cache.receipt().offlineChecks, [
		"deployment-repository",
		"executor",
	]);
	assertNoApprovalOutput(cache);

	for (const input of [
		tagDiff,
		{ DEPLOY_COMMAND: "deploy", DEPLOY_VERSION: "v1.2.3" },
	]) {
		const h = harness({ imageBindings: false });
		t.after(h.cleanup);
		assert.equal(h.run("plan", input), 1);
		assert.match(
			h.receipt().error,
			/^DEPLOY_IMAGE_BINDINGS_BASE_UNAVAILABLE: /u,
		);
		assert.deepEqual(h.calls(), []);
		// The deployment repository was pinned and checked before the release inputs failed.
		assert.deepEqual(h.receipt().offlineChecks, ["deployment-repository"]);
		assertNoApprovalOutput(h);
	}

	for (const command of ["deploy", "diff"]) {
		const h = harness({ missingImage: true });
		t.after(h.cleanup);
		assert.equal(h.run("plan", { DEPLOY_COMMAND: command }), 1);
		const receipt = h.receipt();
		assert.match(
			receipt.error,
			/^DEPLOY_IMAGE_REGISTRY_MISSING: 1 rendered digest/u,
		);
		assert.deepEqual(
			receipt.offlineChecks,
			offlinePlanChecks.slice(0, offlinePlanChecks.indexOf("registry")),
		);
		assert.match(h.summary(), /missing agent-runtime-codex@sha256:2{64}/u);
		for (const text of [
			JSON.stringify(receipt),
			h.summary(),
			h.stdout(),
			h.stderr(),
		])
			assert.doesNotMatch(text, /registry\.internal\.invalid/u);
		assertNoApprovalOutput(h);
	}
});

test("#5443 a Plan whose App source dependencies fail after it kept the executor lists the executor check", (t) => {
	const h = harness();
	t.after(h.cleanup);
	assert.equal(
		h.run("plan", {
			DEPLOY_COMMAND: "deploy",
			DEPLOY_VERSION: "v1.2.3",
			PNPM_SOURCE_INSTALL_EXIT: "37",
		}),
		1,
	);
	const receipt = h.receipt();
	assert.equal(receipt.error, "DEPLOY_COMMAND_FAILED: pnpm install exited 37");
	assertFailureStage(h, "DEPLOY_STAGE_APP_SOURCE");
	assert.equal(receipt.executor.relation, "dispatch");
	// The scripts load only after the dependencies they import are installed.
	assert.deepEqual(receipt.appModules, ["deploy/ack/chart"]);
	assert.deepEqual(receipt.offlineChecks, [
		"deployment-repository",
		"executor",
	]);
	assertNoApprovalOutput(h);
});

test("#5443 AC-1: a protected render drift stops Apply's template preflight with its fixed code before any result or deploy write", (t) => {
	const h = harness({ acceptance: true, preflightReady: false });
	t.after(h.cleanup);
	assert.equal(
		h.run("apply", {
			...deployApply,
			PREFLIGHT_DIAGNOSTIC:
				"template-preflight: PREFLIGHT_PROTECTED_APP_DRIFT: codex preflight failed; see /private/x.log",
		}),
		1,
	);
	const receipt = h.receipt();
	assert.equal(
		receipt.error,
		"DEPLOY_STEP_FAILED: template preflight failed; see the command output Secret",
	);
	const failed = receipt.steps.at(-1);
	assert.equal(failed.name, "template preflight");
	assert.deepEqual(failed.errorCodes, ["PREFLIGHT_PROTECTED_APP_DRIFT"]);
	for (const text of [
		h.stdout(),
		h.stderr(),
		JSON.stringify(receipt),
		h.summary(),
	])
		assert.ok(!text.includes("/private/x.log"));
	assert.doesNotMatch(
		h.kubeCalls(),
		/patch secret production-preflight-results/u,
	);
	assert.equal(h.calls().includes("deploy.sh prod deploy"), false);
	assert.equal(receipt.offlineChecks, undefined);
});

test("#5443 AC-3: Apply refuses inputs that differ from its Plan before any deployment entry", (t) => {
	for (const [extra, code] of [
		[{ PLANNED_EXECUTOR_SHA: otherSha }, "DEPLOY_EXECUTOR_CHANGED"],
		[{ PLANNED_DEPLOY_IDENTITY: "service-account" }, "DEPLOY_IDENTITY_CHANGED"],
		[{ PLANNED_RELEASE: "0".repeat(64) }, "DEPLOY_RELEASE_MOVED"],
		[{ DEPLOY_HELM_COMMIT: otherSha }, "DEPLOY_HELM_COMMIT_NOT_MAIN"],
		[
			{
				LATEST_ENV_SHA: otherSha,
				HELM_CHANGED_PATHS: "agent-infra/values-prod.yaml",
			},
			"DEPLOY_HELM_MAIN_MOVED",
		],
	]) {
		const h = harness({ acceptance: true });
		t.after(h.cleanup);
		assert.equal(h.run("apply", { ...deployApply, ...extra }), 1, code);
		assert.match(h.receipt().error, new RegExp(`^${code}: `, "u"));
		assert.deepEqual(h.calls(), [], code);
		assert.equal(existsSync(h.clusterBaseline), false, code);
		assert.equal(h.receipt().offlineChecks, undefined, code);
	}
});

test("#5443 AC-3: a matching Apply runs only its own deployment entries and lists no Plan checks", (t) => {
	const h = harness({ acceptance: true });
	t.after(h.cleanup);
	assert.equal(
		h.run("plan", { DEPLOY_COMMAND: "deploy" }),
		0,
		h.receipt().error,
	);
	assert.deepEqual(h.receipt().offlineChecks, offlinePlanChecks);
	const planned = h.calls().length;
	assert.equal(h.run("apply", deployApply), 0, h.receipt().error);
	assert.equal(h.receipt().offlineChecks, undefined);
	assert.doesNotMatch(
		h.summary().slice(h.summary().indexOf("## Production apply")),
		/Offline checks/u,
	);
	// Only the formal diff, the approval rechecks, the write and verify; no Plan check reruns.
	assert.deepEqual(
		h
			.calls()
			.slice(planned)
			.map((call) => call.split(" ")[2]),
		["diff", "gate", "diff", "gate", "gate", "deploy", "verify"],
	);
});

function assertFailureStage(h, stageCode) {
	const failures = h
		.receipt()
		.steps.filter((step) => step.stageCode === stageCode);
	assert.equal(failures.length, 1, JSON.stringify(h.receipt().steps));
	assert.notEqual(failures[0].exitCode, 0);
	for (const output of [h.stdout(), h.summary()])
		assert.ok(output.includes(`stage code: ${stageCode}`));
	return failures[0];
}

test("#5510 structured acceptance failures identify observed results", (t) => {
	for (const [acceptFields, stage] of [
		[
			{ templates: {}, subjectCount: 0, primarySubjectVerified: false },
			"ACCEPT_STAGE_NO_TEMPLATE_RESULTS",
		],
		[
			{ subjectCount: 0, primarySubjectVerified: false },
			"ACCEPT_STAGE_NO_SUBJECTS",
		],
		[
			{ templates: { codex: { passed: false } } },
			"ACCEPT_STAGE_TEMPLATE_FAILED",
		],
	]) {
		const h = harness({ acceptance: true, acceptFields, acceptExit: 1 });
		t.after(h.cleanup);
		assert.equal(h.run("plan", { DEPLOY_COMMAND: "accept" }), 1);
		assertFailureStage(h, stage);
		assert.equal(h.receipt().accept.passed, false);
	}
});

test("#5510 private deploy subprocess boundaries choose fixed public stage codes", (t) => {
	for (const [command, phase, stage] of [
		["gate", "plan", "DEPLOY_STAGE_GATE"],
		["diff", "plan", "DEPLOY_STAGE_DIFF"],
		["preflight", "apply", "DEPLOY_STAGE_TEMPLATE_PREFLIGHT"],
		["preflight-retained", "apply", "DEPLOY_STAGE_RETAINED_PREFLIGHT"],
		["deploy", "apply", "DEPLOY_STAGE_UPGRADE"],
		["verify", "apply", "DEPLOY_STAGE_VERIFY"],
		["accept", "plan", "ACCEPT_STAGE_COMMAND"],
	]) {
		const measured =
			command === "preflight" || command === "preflight-retained";
		const h = harness({
			acceptance: true,
			...(measured && { preflightReady: false, retainedReady: false }),
		});
		t.after(h.cleanup);
		assert.equal(
			h.run(phase, {
				...(phase === "apply" && deployApply),
				DEPLOY_COMMAND: command === "accept" ? "accept" : "deploy",
				FAIL_PRIVATE_STAGE: command,
			}),
			1,
			`${phase}/${command}: ${h.receipt().error ?? h.calls().join(", ")}`,
		);
		assert.deepEqual(assertFailureStage(h, stage).errorCodes, [
			"TASK_ACCEPTANCE_FAILED",
		]);
		for (const output of [
			h.stdout(),
			h.stderr(),
			h.summary(),
			JSON.stringify(h.receipt()),
		])
			assert.doesNotMatch(
				output,
				/private-session-5510|private-5510.invalid|private-key-5510/u,
			);
		const protectedOutput = gunzipSync(
			Buffer.from(h.logSecret().data["output.log.gz"], "base64"),
		).toString("utf8");
		assert.match(
			protectedOutput,
			/private-session-5510.*private-5510.invalid.*private-key-5510/u,
		);
	}
});

test("#5510 executor failures between private commands also identify a fixed stage", (t) => {
	for (const [phase, options, input, stage] of [
		["plan", {}, { DEPLOY_HELM_COMMIT: "invalid" }, "DEPLOY_STAGE_INPUT"],
		["plan", {}, { KUBERNETES_OIDC_AUDIENCE: "" }, "DEPLOY_STAGE_CONNECTION"],
		["plan", { contract: false }, {}, "DEPLOY_STAGE_REPOSITORY"],
		[
			"plan",
			{},
			{ FAIL_CACHE_STATUS: "yes" },
			"DEPLOY_STAGE_PREFLIGHT_RESULTS",
		],
		[
			"apply",
			{},
			{ FAIL_RESULT_PUBLISH: "yes" },
			"DEPLOY_STAGE_RESULT_PUBLISH",
		],
		["apply", {}, { LOSE_HISTORY_AFTER_VERIFY: "1" }, "DEPLOY_STAGE_REVISION"],
		[
			"plan",
			{ logStorage: true },
			{ FAIL_LOG_SAVE: "yes" },
			"DEPLOY_STAGE_LOG_STORAGE",
		],
	]) {
		const h = harness({ acceptance: true, ...options });
		t.after(h.cleanup);
		assert.equal(h.run(phase, { ...deployApply, ...input }), 1, h.stderr());
		assertFailureStage(h, stage);
	}
});

test("#5510 the private lane target belongs to the deployment repository stage", (t) => {
	const h = harness();
	t.after(h.cleanup);
	const laneFile = join(h.baseline, "../../environments/prod/lane.json");
	const lane = JSON.parse(readFileSync(laneFile, "utf8"));
	writeFileSync(laneFile, JSON.stringify({ ...lane, namespace: "elsewhere" }));

	assert.equal(h.run("plan", { DEPLOY_COMMAND: "deploy" }), 1);
	assert.match(h.receipt().error, /^DEPLOY_LANE_INVALID:/u);
	assertFailureStage(h, "DEPLOY_STAGE_REPOSITORY");
	assert.deepEqual(h.calls(), []);
});

test("#5510 the private readback contract belongs to the deployment repository stage", (t) => {
	const h = harness({ logStorage: true });
	t.after(h.cleanup);

	assert.equal(
		h.run("plan", {
			DEPLOY_COMMAND: "deploy",
			PRODUCTION_DEPLOY_IDENTITY: "service-account",
		}),
		1,
	);
	assert.match(h.receipt().error, /^DEPLOY_ORDINARY_READBACK_UNAVAILABLE:/u);
	assertFailureStage(h, "DEPLOY_STAGE_REPOSITORY");
	assert.deepEqual(h.calls(), []);
});

test("#5510 verifier source binding belongs to the executor stage", (t) => {
	const h = harness();
	t.after(h.cleanup);
	writeFileSync(
		join(h.env().RUNNER_TEMP, "executor-commit.json"),
		JSON.stringify({ sha: executorSha, tree: { sha: "invalid" } }),
	);

	assert.equal(h.run("plan", { DEPLOY_COMMAND: "deploy" }), 1);
	assert.match(h.receipt().error, /^DEPLOY_EXECUTOR_SOURCE_INVALID:/u);
	assertFailureStage(h, "DEPLOY_STAGE_EXECUTOR");
	assert.deepEqual(h.calls(), []);
});

test("#5510 formal diff setup failure belongs to the diff stage", (t) => {
	const h = harness({
		historyInput: historyEnvelope,
		historyManifest: renderHistory(),
	});
	t.after(h.cleanup);
	// Keep Helm available for release selection, then remove it before the formal diff.
	const bin = join(h.root, "bin");
	symlinkSync(process.execPath, join(bin, "node"));
	for (const tool of [
		"bash",
		"cat",
		"cp",
		"dirname",
		// GNU tar calls gzip through PATH.
		"gzip",
		"mkdir",
		"rm",
		"tar",
		"touch",
	]) {
		const executable = execFileSync(
			"/bin/sh",
			["-c", 'command -v "$1"', "resolve-tool", tool],
			{ encoding: "utf8" },
		).trim();
		symlinkSync(executable, join(bin, tool));
	}

	assert.equal(
		h.run("plan", {
			DEPLOY_COMMAND: "deploy",
			PATH: bin,
			REMOVE_HELM_DURING_GATE: "1",
		}),
		1,
		h.stderr(),
	);
	assert.match(h.receipt().error, /^DEPLOY_COMMAND_FAILED:/u);
	assert.deepEqual(
		h.calls().map((call) => call.split(" ").slice(0, 3).join(" ")),
		["deploy.sh prod gate"],
	);
	assertFailureStage(h, "DEPLOY_STAGE_DIFF");
});

function productionImageCacheFixture() {
	const image = (name, char) =>
		`registry.example.test/${name}@sha256:${char.repeat(64)}`;
	const manifests = releaseManifests();
	const current = Object.values(manifests["templates-amd64"].images).map(
		({ repository, digest }) => `${repository}@${digest}`,
	);
	const historical = image("codex", "b");
	const values = (worker) => ({
		agentVersion: "1.0.0",
		images: { worker },
		skillHub: { enabled: true, scannerImage: image("scanner", "a") },
		imageCaches: {
			enabled: true,
			images: current,
			groups: [...current, historical].map((template) => [template, worker]),
		},
	});
	const { repository, digest } =
		manifests["platform-amd64"].images.platformWorker;
	const adopted = values(`${repository}@${digest}`);
	const candidate = values(image("worker", "b"));
	const baseline = renderAckChart(adopted);
	assert.equal(baseline.status, 0, baseline.stderr);
	const caches = parseAllDocuments(baseline.stdout)
		.map((doc) => doc.toJSON())
		.filter((resource) => resource?.kind === "ImageCache");
	const inventory = {
		apiVersion: "eci.alibabacloud.com/v1",
		kind: "ImageCacheList",
		metadata: { resourceVersion: "42" },
		items: caches.map((cache, index) => ({
			...cache,
			metadata: {
				...cache.metadata,
				uid: `cache-${index}`,
				annotations: {
					...cache.metadata.annotations,
					"meta.helm.sh/release-name": "agent-infra",
					"meta.helm.sh/release-namespace": "agent-infra",
				},
			},
		})),
	};
	return { values: adopted, baseline: baseline.stdout, inventory, candidate };
}

function configureSelectedProductionRender(h) {
	const privateRoot = join(h.root, "fixture/agent-infra");
	const lanePath = join(privateRoot, "environments/prod/lane.json");
	writeFileSync(
		lanePath,
		JSON.stringify({
			...JSON.parse(readFileSync(lanePath, "utf8")),
			cluster: { kubeSystemUid: "test-cluster" },
			images: {
				pullPrefix: "registry.invalid/prod",
				pullSecret: "fixture-pull",
			},
		}),
	);
	writeFileSync(
		join(h.baseline, "material/installation.json"),
		JSON.stringify({
			installationId: "33333333-3333-4333-8333-333333333333",
			namespaceUid: "11111111-1111-4111-8111-111111111111",
		}),
	);
	writeFileSync(
		join(privateRoot, "values-prod.yaml"),
		JSON.stringify(productionChartValues()),
	);
	return privateRoot;
}

test("#5067 standalone diff keeps ready and pending reads scoped and protects output", (t) => {
	for (const [identity, history] of [
		["", "agent-infra"],
		["service-account", dedicatedHistory],
	]) {
		const h = harness({
			liveVersion: "v1.2.3",
			appSource: { productionRenderer: true },
			helmHistoryNamespace: history,
			ordinaryReadback: identity === "service-account",
			logStorage: true,
		});
		t.after(h.cleanup);
		const privateRoot = configureSelectedProductionRender(h);
		const entry = join(privateRoot, "deploy.sh");
		const events = join(h.root, "formal-diff-events");
		const uidRead = join(h.root, "diff-uid-read");
		const canary = "synthetic-diff-private.fixture.invalid";
		const inject = (path, source) => {
			writeFileSync(
				path,
				readFileSync(path, "utf8").replace(
					"#!/usr/bin/env bash\n",
					`#!/usr/bin/env bash\n${source}\n`,
				),
			);
		};
		inject(
			entry,
			`# agent-infra-production-values-contract: 1 verified-copy
if [[ "$2" == diff || "$2" == gate ]]; then echo private-entry-called >> ${JSON.stringify(events)}; exit 97; fi`,
		);
		inject(
			join(h.root, "bin", "kubectl"),
			`
if [[ "$DEPLOY_COMMAND" == diff && "$1" == --kubeconfig ]]; then
  [[ "$2" == "$KUBECONFIG" ]] || exit 98
  if [[ "$*" == *"get namespace kube-system"* ]]; then
    if [[ -f ${JSON.stringify(uidRead)} ]]; then
      actual=$(node -p 'require("node:fs").readFileSync(process.env.KUBECONFIG,"utf8")' | node -pe 'JSON.parse(require("node:fs").readFileSync(0, "utf8")).users[0].user.as ?? "direct-oidc"')
      echo "formal UID $actual" >> ${JSON.stringify(events)}
      if [[ "$DIFF_TEST_FAILURE" == uid ]]; then
        printf 'test-cluster'; echo '${canary}' >&2; exit 7
      fi
    else
      touch ${JSON.stringify(uidRead)}
    fi
  elif [[ "$*" == *"get namespace agent-infra -o json" ]]; then
    echo namespace >> ${JSON.stringify(events)}
  elif [[ "$*" == *"get ingress -o json" ]]; then
    echo ingress >> ${JSON.stringify(events)}
    printf '%s' '{"items":[]}'
    exit 0
  fi
fi`,
		);
		inject(
			join(h.root, "bin", "helm"),
			`
if [[ "$DEPLOY_COMMAND" == diff && "$1" == --kubeconfig ]]; then
  [[ "$2" == "$KUBECONFIG" ]] || exit 98
  case "$3" in
    history)
      if [[ "$*" == *"--max 2147483647 "* ]]; then
        echo atomic-history >> ${JSON.stringify(events)}
        printf '%s' '[{"revision":111,"status":"deployed"},{"revision":120,"status":"failed"},{"revision":112,"status":"superseded"}]'
        exit 0
      fi
      echo history >> ${JSON.stringify(events)}; shift 2 ;;
    list)
      [[ "$*" == *"--all --filter ^agent-infra$ --short" ]] || exit 98
      echo installed >> ${JSON.stringify(events)}
      printf '%s' agent-infra; exit 0 ;;
    get)
      [[ "$*" == *"manifest agent-infra -n $EXPECT_HISTORY_NAMESPACE --revision 112" ]] || exit 98
      echo atomic-manifest >> ${JSON.stringify(events)}
      printf '%s' 'synthetic atomic manifest'; exit 0 ;;
    plugin)
      echo list >> ${JSON.stringify(events)}
      if [[ "$DIFF_TEST_FAILURE" == list-empty ]]; then exit 7; fi
      printf 'NAME\\tVERSION\\ndiff\\t1\\n'
      if [[ "$DIFF_TEST_FAILURE" == list-diff ]]; then exit 7; fi
      exit 0 ;;
    diff)
      printf '%s\\n' 'agent-infra, agent-infra-api, Deployment (apps) has changed:' '${canary}'
      echo plugin >> ${JSON.stringify(events)}
      exit 2 ;;
    upgrade) echo unexpected-fallback >> ${JSON.stringify(events)}; exit 99 ;;
  esac
fi`,
		);
		const scripts = join(privateRoot, "scripts");
		const trace = `import { appendFileSync, writeFileSync } from "node:fs";
const event = value => appendFileSync(${JSON.stringify(events)}, value + "\\n");`;
		writeFileSync(
			join(scripts, "standard-template-registry-gate.mjs"),
			registryAdapter(
				`
if (process.argv[5].endsWith("/rendered.yaml")) {
  if (process.env.ACTIONS_RUNTIME_TOKEN || process.env.ACTIONS_RUNTIME_URL || process.env.ACTIONS_RESULTS_URL) process.exit(6);
  event("registry admission");
}`,
				trace,
			),
		);
		writeFileSync(
			join(scripts, "template-placement.mjs"),
			`${trace}
if (process.argv[3] !== "agent-infra") process.exit(9);
event("placement");`,
		);
		writeFileSync(
			join(scripts, "image-registry.mjs"),
			`${trace}
if (process.argv[4] !== "--rendered" || !process.argv[5].endsWith("/rendered.yaml") || process.argv[6] !== "--output") process.exit(9);
writeFileSync(process.argv[7], ${JSON.stringify(JSON.stringify(imageCheck(false)))});
event("image check");`,
		);
		const scoped = join(h.baseline, "release-config", defaultSourceSha, "api");
		mkdirSync(scoped, { recursive: true });
		writeFileSync(join(scoped, "template-validation-codex.json"), "{}");

		for (const failure of ["uid", "list-empty", "list-diff", ""]) {
			writeFileSync(events, "");
			rmSync(uidRead, { force: true });
			assert.equal(
				h.run("plan", {
					DEPLOY_COMMAND: "diff",
					DIFF_TEST_FAILURE: failure,
					PRODUCTION_DEPLOY_IDENTITY: identity,
					EXPECT_HISTORY_NAMESPACE: history,
					KUBECONFIG: "/untrusted",
					ACTIONS_RESULTS_URL: "https://fixture.invalid",
					ACTIONS_RUNTIME_URL: "https://fixture.invalid",
					ACTIONS_RUNTIME_TOKEN: "synthetic-artifact-token",
				}),
				failure ? 1 : 0,
				h.stderr(),
			);
			const full = h.receipt();
			assert.ok(
				["import", "reuse"].includes(full.preflight),
				JSON.stringify(full),
			);
			assert.deepEqual(h.calls(), []);
			const reader = identity
				? "system:serviceaccount:agent-infra-deployer:production-deployer"
				: "direct-oidc";
			assert.deepEqual(readFileSync(events, "utf8").trimEnd().split("\n"), [
				"namespace",
				`formal UID ${reader}`,
				...(failure === "uid"
					? []
					: [
							...(identity ? ["history"] : []),
							"namespace",
							"placement",
							"registry admission",
							"image check",
							"list",
							...(failure ? [] : ["plugin"]),
						]),
			]);
			assert.deepEqual(
				full.steps.find(({ name }) => name === "diff")?.errorCodes,
				failure === "uid"
					? ["DEPLOY_DIFF_CLUSTER_UNVERIFIED"]
					: failure
						? ["DEPLOY_DIFF_PLUGIN_LIST_FAILED"]
						: [],
			);
			assert.equal(full.offlineChecks.includes("diff"), !failure);
			assert.deepEqual(
				full.changes,
				failure ? undefined : ["Deployment/agent-infra-api changed"],
			);
			assert.equal(full.images?.passed, failure === "uid" ? undefined : true);
			assert.doesNotMatch(
				statusPublicOutput(h),
				/synthetic-diff-private|synthetic-artifact-token|test-cluster|registry\.invalid/u,
			);
			if (!failure) {
				const protectedOutput = gunzipSync(
					Buffer.from(h.logSecret().data["output.log.gz"], "base64"),
				).toString();
				assert.ok(protectedOutput.includes(canary));
			}
			assert.doesNotMatch(
				h.kubeCalls(),
				/patch secret production-|create .*pod|apply .*production-/u,
			);
		}
		const preflight = join(h.env().GITHUB_WORKSPACE, cacheStatusEntry);
		const status = readFileSync(preflight, "utf8");
		assert.match(status, /console\.log\(JSON\.stringify\(status\)\)/u);
		writeDispatchFixture(
			h.env().GITHUB_WORKSPACE,
			cacheStatusEntry,
			status.replace(
				"console.log(JSON.stringify(status));",
				`appendFileSync(${JSON.stringify(events)}, "cache " + [status.current, status.retained, status.sameInstallation].join(",") + "\\n");
status.capacityInputSha256 = "f".repeat(64);
console.log(JSON.stringify(status));`,
			),
		);
		const artifactProof = `
import { fstatSync, readSync } from "node:fs";
const { ACTIONS_RUNTIME_TOKEN, ACTIONS_RUNTIME_URL, ACTIONS_RESULTS_URL } = process.env;
if (ACTIONS_RUNTIME_TOKEN || ACTIONS_RUNTIME_URL || ACTIONS_RESULTS_URL) process.exit(6);
if (process.env.AGENT_INFRA_PRODUCTION_IDENTITY === "service-account") {
  const info = fstatSync(3);
  const bytes = Buffer.alloc(info.size);
  if (!info.isFile() || info.nlink !== 0 || (info.mode & 0o777) !== 0o600 ||
      readSync(3, bytes, 0, bytes.length, 0) !== bytes.length ||
      JSON.parse(bytes.toString()).ACTIONS_RUNTIME_TOKEN !== "synthetic-pending-artifact") process.exit(7);
}`;
		writeFileSync(
			join(scripts, "networkpolicy-gate.mjs"),
			`${trace}
${artifactProof}
const expected = process.env.ACK_NETWORK_MOUNTS_DIRECTION === "upgrade"
  ? ["rendered.yaml", "check", "atomic.yaml"] : ["atomic.yaml", "rollback", "rendered.yaml"];
const [rendered, rollout, peer] = [process.argv[5], process.argv[9], process.argv[11]];
if (!rendered.endsWith(expected[0]) || rollout !== expected[1] || !peer.endsWith(expected[2])) process.exit(8);
event("network " + process.env.ACK_NETWORK_MOUNTS_DIRECTION);`,
		);
		writeFileSync(
			join(scripts, "deploy-gate.mjs"),
			`${trace}
${artifactProof}
const [envArg, lane, renderArg, manifest, pending, outArg, receipt] = process.argv.slice(2);
if (envArg !== "--env" || lane !== "prod" || renderArg !== "--rendered" ||
    !manifest.endsWith("/rendered.yaml") || pending !== "--preflight-pending" || outArg !== "--output") process.exit(9);
writeFileSync(receipt, JSON.stringify({
  kind: "agent-infra-deploy-gate", currentRevision: 112, approvalReasons: [],
  ordinaryReadback: 1, rolls: ["api", "worker"], activeExecutions: 0,
  migrations: { platform: { pending: 0, databaseAhead: false } },
}));
console.log(${JSON.stringify(canary)});
event("read gate");`,
		);
		for (const failure of ["uid", ""]) {
			writeFileSync(events, "");
			rmSync(uidRead, { force: true });
			const exit = h.run("plan", {
				DEPLOY_COMMAND: "diff",
				DIFF_TEST_FAILURE: failure,
				PRODUCTION_DEPLOY_IDENTITY: identity,
				EXPECT_HISTORY_NAMESPACE: history,
				VERIFY_CHECK_ARTIFACT: "1",
				ACTIONS_RESULTS_URL: "https://fixture.invalid",
				ACTIONS_RUNTIME_URL: "https://fixture.invalid",
				ACTIONS_RUNTIME_TOKEN: "synthetic-pending-artifact",
			});
			assert.equal(exit, failure ? 1 : 0, h.stderr());
			const receipt = h.receipt();
			assert.equal(receipt.preflight, "required");
			assert.equal(receipt.offlineChecks.includes("diff"), false);
			assert.equal(receipt.offlineChecks.includes("registry"), !failure);
			assert.equal(receipt.changes, undefined);
			assert.equal(receipt.revisionBefore, 112);
			assert.deepEqual(
				receipt.gate?.rolls,
				failure ? undefined : ["api", "worker"],
			);
			assert.deepEqual(
				receipt.steps.find(({ name }) => name === "gate")?.errorCodes,
				failure ? ["DEPLOY_DIFF_CLUSTER_UNVERIFIED"] : [],
			);
			assert.deepEqual(h.calls(), []);
			const reader = identity
				? "system:serviceaccount:agent-infra-deployer:production-deployer"
				: "direct-oidc";
			assert.deepEqual(
				readFileSync(events, "utf8")
					.trimEnd()
					.split("\n")
					.filter((event) => !event.startsWith("cache ")),
				[
					"namespace",
					`formal UID ${reader}`,
					...(failure
						? []
						: [
								...(identity ? ["history"] : []),
								"namespace",
								"ingress",
								"registry admission",
								"image check",
								"installed",
								"atomic-history",
								"atomic-manifest",
								"network upgrade",
								"network atomic-recovery",
								"read gate",
							]),
				],
			);
			assert.match(readFileSync(events, "utf8"), /cache true,true,true/u);
			assert.doesNotMatch(
				statusPublicOutput(h),
				/synthetic-diff-private|synthetic-pending-artifact/u,
			);
			assert.doesNotMatch(
				h.kubeCalls(),
				/patch secret production-|create .*pod|apply .*production-/u,
			);
			if (!failure) {
				const protectedOutput = gunzipSync(
					Buffer.from(h.logSecret().data["output.log.gz"], "base64"),
				).toString();
				assert.ok(protectedOutput.includes(canary));
			}
		}
	}
});

function stubSelectedProductionReads(
	h,
	privateRoot,
	artifactToken = "synthetic-ordinary-artifact",
) {
	const bin = join(h.root, "bin");
	const events = join(h.root, "ordinary-read-events");
	const inject = (name, body) => {
		const path = join(bin, name);
		const original = existsSync(path)
			? readFileSync(path, "utf8")
			: `#!/usr/bin/env bash
exec ${JSON.stringify(process.execPath)} "$@"`;
		writeFileSync(
			path,
			original.replace(
				"#!/usr/bin/env bash\n",
				() => `#!/usr/bin/env bash\n${body}\n`,
			),
			{ mode: 0o755 },
		);
	};
	inject(
		"kubectl",
		`
if [[ "$DEPLOY_COMMAND" == deploy && "$1" == --kubeconfig ]]; then
  [[ "$2" == "$KUBECONFIG" ]] || exit 98
  if [[ "$*" == *"get namespace kube-system"* ]]; then
    marker="$RUNNER_TEMP/formal-uid"
    if [[ -f "$marker" ]]; then
      echo uid >> ${JSON.stringify(events)}
      if [[ "$TEST_ORDINARY_FAILURE" == uid ]]; then printf '%s' test-cluster; exit 7; fi
    else
      touch "$marker"
    fi
  elif [[ "$*" == *"get ingress -o json" ]]; then
    echo ingress >> ${JSON.stringify(events)}
    printf '%s' '{"items":[]}' ; exit 0
  fi
fi`,
	);
	inject(
		"helm",
		`
if [[ "$DEPLOY_COMMAND" == deploy && "$1" == --kubeconfig ]]; then
  [[ "$2" == "$KUBECONFIG" ]] || exit 98
  case "$3" in
    list) echo helm-list >> ${JSON.stringify(events)}; echo agent-infra; exit 0 ;;
    history)
      if [[ "$*" == *"--max 2147483647 "* ]]; then
        echo atomic-history >> ${JSON.stringify(events)}
        printf '%s' '[{"revision":112,"status":"deployed"},{"revision":113,"status":"failed"}]'; exit 0
      fi
      shift 2 ;;
    get)
      if [[ "$4" == manifest ]]; then
        echo atomic-manifest >> ${JSON.stringify(events)}
        printf '%s' 'synthetic atomic manifest'; exit 0
      fi
      if [[ "$*" == *"--revision "* ]]; then
        echo deployed-values >> ${JSON.stringify(events)}
        printf '%s' '{"phase":"deployed"}'; exit 0
      fi
      echo current-values >> ${JSON.stringify(events)}
      if [[ "$TEST_ORDINARY_FAILURE" == publication-values ]]; then exit 14; fi
      printf '%s' '{}'; exit 0 ;;
    plugin)
      echo plugin-list >> ${JSON.stringify(events)}
      case "$TEST_ORDINARY_FAILURE" in
        list-empty) exit 7 ;;
        list-diff) printf '%s' diff; exit 7 ;;
      esac
      echo diff; exit 0 ;;
    diff)
      echo plugin-diff >> ${JSON.stringify(events)}
      echo 'agent-infra, agent-infra-api, Deployment (apps) has changed:'
      exit 2 ;;
    upgrade) echo dry-run >> ${JSON.stringify(events)}; exit 98 ;;
  esac
fi`,
	);
	inject(
		"node",
		`
case "$1" in
*/template-publication-deploy.ts)
  if [[ "$2" == verify-live ]]; then
    echo verify-publication >> ${JSON.stringify(events)}
    [[ $(cat "$3") == '{"phase":"deployed"}' && "$4" == '[{"id":"fixture"}]' ]] || exit 96
    exit 0
  fi
  echo plan-publication >> ${JSON.stringify(events)}
  [[ "$4" == deploy && -f "$2" && -f "$3" && -f "$5" ]] || exit 96
  if [[ "$TEST_ORDINARY_FAILURE" == publication-plan ]]; then exit 16; fi
  if [[ "$TEST_ORDINARY_PUBLICATION" == 1 ]]; then echo '[{"id":"fixture"}]'; else echo '[]'; fi
  exit 0 ;;
*/template-publication-run.ts)
  echo "$2-publication" >> ${JSON.stringify(events)}
  [[ ( "$2" == check || "$2" == activate ) && "$3" == "$KUBECONFIG" && "$4" == "${"$"}{EXPECT_HISTORY_NAMESPACE:-agent-infra}" && "$5" == '[{"id":"fixture"}]' && -f "$6" ]] || exit 96
  if [[ "$TEST_ORDINARY_FAILURE" == publication-check ]]; then exit 17; fi
  exit 0 ;;
*/production-render-protocol.ts)
  if [[ "$AGENT_INFRA_PRODUCTION_PHASE" == apply ]] || grep -q '^ready gate$' ${JSON.stringify(events)}; then
  case "$TEST_5045_CONSUMPTION_DRIFT" in
    both)
      printf '{}' > "$AGENT_INFRA_PRODUCTION_VALUES_FILE"
      : > "$AGENT_INFRA_PRODUCTION_MISSING_VALIDATIONS_FILE" ;;
    missing) : > "$AGENT_INFRA_PRODUCTION_MISSING_VALIDATIONS_FILE" ;;
    release) rm "$AGENT_INFRA_RELEASE_FILE" ;;
  esac
  fi
  ${JSON.stringify(process.execPath)} "$@" || exit $?
  cp "$2" ${JSON.stringify(join(h.root, "paired-diff-values.json"))}
  cp "$3" ${JSON.stringify(join(h.root, "paired-diff-missing"))}
  exit 0 ;;
esac`,
	);
	const scripts = join(privateRoot, "scripts");
	const trace = `import { appendFileSync, fstatSync, readFileSync, readSync, writeFileSync } from "node:fs";
const event = value => appendFileSync(${JSON.stringify(events)}, value + "\\n");
function artifact() {
  if (process.env.ACTIONS_RUNTIME_TOKEN || process.env.ACTIONS_RESULTS_URL || process.env.ACTIONS_RUNTIME_URL) process.exit(8);
  if (process.env.AGENT_INFRA_PRODUCTION_IDENTITY !== "service-account") return;
  const info = fstatSync(3);
  const bytes = Buffer.alloc(info.size);
  if (!info.isFile() || info.nlink !== 0 || (info.mode & 0o777) !== 0o600 ||
      readSync(3, bytes, 0, bytes.length, 0) !== bytes.length ||
      JSON.parse(bytes.toString()).ACTIONS_RUNTIME_TOKEN !== ${JSON.stringify(artifactToken)}) process.exit(7);
}`;
	writeFileSync(join(scripts, "template-placement.mjs"), "");
	writeFileSync(
		join(scripts, "image-registry.mjs"),
		`${trace}
event("image");
if (readFileSync(${JSON.stringify(events)}, "utf8").trimEnd().split("\\n").at(-2) === "ingress") {
  switch (process.env.TEST_WRITE_FAILURE) {
    case "image-receipt": process.exit(0);
    case "image-damaged":
      writeFileSync(process.argv[7], "{");
      console.error("REGISTRY_TIMEOUT");
      process.exit(2);
    case "image-missing":
      writeFileSync(process.argv[7], ${JSON.stringify(JSON.stringify(imageCheck(true)))});
      console.error("REGISTRY_IMAGE_MISSING");
      process.exit(2);
    case "image-contradictory":
      writeFileSync(process.argv[7], ${JSON.stringify(JSON.stringify(imageCheck(false)))});
      console.error("REGISTRY_TIMEOUT");
      process.exit(2);
  }
}
writeFileSync(process.argv[7], ${JSON.stringify(JSON.stringify(imageCheck(false)))});`,
	);
	writeFileSync(
		join(scripts, "networkpolicy-gate.mjs"),
		`${trace}
artifact();
event("network " + process.env.ACK_NETWORK_MOUNTS_DIRECTION);`,
	);
	writeFileSync(
		join(scripts, "deploy-gate.mjs"),
		`${trace}
artifact();
if (process.argv.includes("--approval-file")) {
  event("write approval");
  const approval = JSON.parse(readFileSync(process.argv[process.argv.indexOf("--approval-file") + 1], "utf8"));
  const reasons = process.env.TEST_ORDINARY_APPROVAL ? ["active-executions"] : [];
  if (approval.currentRevision !== 112 || JSON.stringify(approval.approvalReasons) !== JSON.stringify(reasons) ||
      process.env.TEST_WRITE_FAILURE === "approval") process.exit(21);
  process.exit(0);
}
const pending = process.argv.includes("--preflight-pending");
event(pending ? "pending gate" : "ready gate");
writeFileSync(process.argv.at(-1), JSON.stringify({
  kind: "agent-infra-deploy-gate", currentRevision: 112, ordinaryReadback: 1,
  approvalReasons: process.env.TEST_ORDINARY_APPROVAL ? ["active-executions"] : [],
  rolls: ["api"], activeExecutions: process.env.TEST_ORDINARY_APPROVAL ? 1 : 0,
  migrations: { platform: { pending: 0, databaseAhead: false } },
}));`,
	);
	return {
		inject,
		gate: join(scripts, "deploy-gate.mjs"),
		clear: () => {
			writeFileSync(events, "");
			rmSync(join(h.root, "temp/formal-uid"), { force: true });
		},
		events: () => readFileSync(events, "utf8").trimEnd().split("\n"),
	};
}

test("#5067 ordinary ready gate and internal diff keep their Plan and Apply order", (t) => {
	for (const [identity, history] of [
		["", "agent-infra"],
		["service-account", dedicatedHistory],
	]) {
		const h = harness({
			liveVersion: "v1.2.3",
			appSource: { productionRenderer: true },
			helmHistoryNamespace: history,
			ordinaryReadback: Boolean(identity),
			logStorage: Boolean(identity),
		});
		t.after(h.cleanup);
		const privateRoot = configureSelectedProductionRender(h);
		const entry = join(privateRoot, "deploy.sh");
		writeFileSync(
			entry,
			readFileSync(entry, "utf8").replace(
				"#!/usr/bin/env bash\n",
				() => `#!/usr/bin/env bash
# agent-infra-production-values-contract: 1 verified-copy
if [[ "$2" == gate || "$2" == diff || "$2" == deploy ]]; then exit 95; fi
`,
			),
		);
		writeFileSync(
			join(privateRoot, "scripts/standard-template-registry-gate.mjs"),
			registryAdapter(),
		);
		const scoped = join(h.baseline, "release-config", defaultSourceSha, "api");
		mkdirSync(scoped, { recursive: true });
		writeFileSync(join(scoped, "template-validation-codex.json"), "{}");
		const observed = stubSelectedProductionReads(h, privateRoot);
		const env = {
			DEPLOY_COMMAND: "deploy",
			PRODUCTION_DEPLOY_IDENTITY: identity,
			EXPECT_HISTORY_NAMESPACE: history,
			VERIFY_CHECK_ARTIFACT: "1",
			ACTIONS_RESULTS_URL: "https://fixture.invalid",
			ACTIONS_RUNTIME_TOKEN: "synthetic-ordinary-artifact",
			TEST_ORDINARY_PUBLICATION: "1",
			TEST_ORDINARY_APPROVAL: "1",
		};
		const readyGate = [
			"uid",
			"ingress",
			"helm-list",
			"atomic-history",
			"atomic-manifest",
			"network upgrade",
			"network atomic-recovery",
			"helm-list",
			"current-values",
			"plan-publication",
			"check-publication",
			"ready gate",
		];
		const diff = ["uid", "image", "plugin-list", "plugin-diff"];
		observed.clear();
		assert.equal(h.run("plan", env), 0, h.stderr());
		assert.deepEqual(observed.events(), [...readyGate, ...diff]);
		assert.deepEqual(h.receipt().changes, [
			"Deployment/agent-infra-api changed",
		]);
		assert.deepEqual(h.receipt().approval.reasons, ["active-executions"]);
		const artifact = h.uploadAdministratorPlan();
		const identityOutput = h.output().match(/^release_identity=(.*)$/mu)?.[1];
		assert.ok(identityOutput);
		const apply = {
			...env,
			...deployApply,
			...artifact,
			PLANNED_RELEASE: identityOutput,
			PLANNED_DEPLOY_IDENTITY: identity || "direct-oidc",
			PLANNED_REASONS: "active-executions",
		};
		observed.clear();
		assert.equal(h.run("apply", apply), 1, h.stderr());
		assert.match(h.receipt().error, /^DEPLOY_APPROVAL_REQUIRED:/u);
		assert.deepEqual(observed.events(), [...diff, ...readyGate]);
		assert.equal(h.receipt().revisionAfter, 112);

		for (const [failure, stage, end, exitCode] of [
			["uid", "gate", "uid", 2],
			["publication-values", "gate", "current-values", 14],
			["publication-plan", "gate", "plan-publication", 16],
			["publication-check", "gate", "check-publication", 2],
			["list-empty", "diff", "plugin-list", 2],
			["list-diff", "diff", "plugin-list", 2],
		]) {
			observed.clear();
			assert.equal(
				h.run("plan", { ...env, TEST_ORDINARY_FAILURE: failure }),
				1,
				h.stderr(),
			);
			assert.equal(observed.events().at(-1), end);
			assert.equal(h.receipt().steps.at(-1).name, stage);
			assert.equal(h.receipt().steps.at(-1).exitCode, exitCode);
		}
		if (!identity) {
			const preflight = join(h.env().GITHUB_WORKSPACE, cacheStatusEntry);
			const status = readFileSync(preflight, "utf8");
			writeDispatchFixture(
				h.env().GITHUB_WORKSPACE,
				cacheStatusEntry,
				status.replace(
					"console.log(JSON.stringify(status));",
					"status.retained = false; console.log(JSON.stringify(status));",
				),
			);
			const pendingGate = [
				"uid",
				"ingress",
				"image",
				"helm-list",
				"atomic-history",
				"atomic-manifest",
				"network upgrade",
				"network atomic-recovery",
				"pending gate",
			];
			observed.clear();
			assert.equal(h.run("plan", env), 0, h.stderr());
			assert.equal(h.receipt().preflight, "required");
			assert.deepEqual(observed.events(), pendingGate);
			const pendingArtifact = h.uploadAdministratorPlan();
			observed.clear();
			assert.equal(
				h.run("apply", { ...apply, ...pendingArtifact }),
				1,
				h.stderr(),
			);
			assert.match(h.receipt().error, /^DEPLOY_APPROVAL_REQUIRED:/u);
			assert.deepEqual(observed.events(), pendingGate);
			observed.clear();
			assert.equal(
				h.run("apply", {
					...apply,
					...pendingArtifact,
					TEST_ORDINARY_FAILURE: "uid",
				}),
				1,
				h.stderr(),
			);
			assert.deepEqual(observed.events(), ["uid"]);
			assert.equal(h.receipt().revisionAfter, 112);
			assert.deepEqual(h.receipt().steps.at(-1).errorCodes, [
				"DEPLOY_DIFF_CLUSTER_UNVERIFIED",
			]);
		}
		assert.deepEqual(h.calls(), []);
		assert.doesNotMatch(
			h.kubeCalls(),
			/patch secret production-|create .*pod|--field-manager=secret-baseline/u,
		);
	}
});

function addFixtureRegistrySecret(h, privateRoot) {
	const environmentFile = join(privateRoot, "values-prod.yaml");
	const environmentValues = JSON.parse(readFileSync(environmentFile, "utf8"));
	writeFileSync(
		environmentFile,
		JSON.stringify({ ...environmentValues, chartSecrets: { enabled: true } }),
	);
	const secretsFile = join(h.baseline, "secrets.json");
	const secrets = JSON.parse(readFileSync(secretsFile, "utf8"));
	secrets.items["fixture-pull"] = {
		type: "kubernetes.io/dockerconfigjson",
		keys: { ".dockerconfigjson": "material/fixture-pull.json" },
	};
	writeFileSync(secretsFile, JSON.stringify(secrets));
	writeFileSync(join(h.baseline, "material/fixture-pull.json"), '{"auths":{}}');
}

test("#5069 production Registry admits both complete manifests from the protected dispatch", async (t) => {
	const driftCases = {
		"preflight-kubeconfig": [],
		"placement-manifest": ["manifest.yaml"],
		"placement-kubeconfig": ["manifest.yaml"],
		"registry-manifest": ["manifest.yaml", "rendered.yaml"],
		"gate-manifest": ["manifest.yaml", "rendered.yaml"],
		"gate-manifest-log-failed": ["manifest.yaml", "rendered.yaml"],
		"diff-kubeconfig": ["manifest.yaml", "rendered.yaml", "rendered.yaml"],
	};
	for (const scenario of [
		"archive",
		"checkout",
		"dispatch-tool",
		"evidence",
		"missing-dependencies",
		"malformed-tail",
		"wrong-binding",
		...Object.keys(driftCases),
	]) {
		await t.test(scenario, (check) => {
			const h = harness({
				liveVersion: "v1.2.3",
				appSource: { productionRenderer: true },
				logStorage: true,
			});
			check.after(h.cleanup);
			const privateRoot = configureSelectedProductionRender(h);
			const observed = stubSelectedProductionReads(h, privateRoot);
			const scoped = join(
				h.baseline,
				"release-config",
				defaultSourceSha,
				"api",
			);
			mkdirSync(scoped, { recursive: true });
			writeFileSync(join(scoped, "template-validation-codex.json"), "{}");
			const deploy = join(privateRoot, "deploy.sh");
			writeFileSync(
				deploy,
				readFileSync(deploy, "utf8").replace(
					"#!/usr/bin/env bash\n",
					"#!/usr/bin/env bash\n# agent-infra-production-values-contract: 1 verified-copy\n",
				),
			);
			const { GITHUB_WORKSPACE: workspace, RUNNER_TEMP: temp } = h.env();
			const trace = join(h.root, "registry-entries");
			const rendered = join(h.root, "registry-rendered");
			const drift = join(h.root, "render-drift");
			mkdirSync(rendered);
			const namespace = "agent-infra";
			const prefix = "registry.fixture.invalid";
			const settings = {
				endpoint: `https://${prefix}`,
				imageReferencePrefix: prefix,
				repositories: ["codex", "claude", "opencode", "pi"].map(
					(id) => `team/${id}`,
				),
				authentication: {
					realm: `https://${prefix}/token`,
					service: "fixture",
				},
				credentialsSecretRef: {
					name: "fixture-standard-template",
					key: "credentials.json",
				},
			};
			const bindings = settings.repositories
				.map((path, i) => ({
					templateId: path.split("/")[1],
					imageRepository: `${prefix}/${path}`,
					imageDigest: `sha256:${String(i + 1).repeat(64)}`,
				}))
				.map((binding) => ({
					...binding,
					imageReference: `${binding.imageRepository}@${binding.imageDigest}`,
				}));
			const currentTemplates = Object.fromEntries(
				bindings.map((binding) => [
					binding.templateId,
					{ repository: binding.imageRepository, digest: binding.imageDigest },
				]),
			);
			const registry = {
				endpoint: settings.endpoint,
				imageReferencePrefix: prefix,
			};
			const overlay = join(h.root, "registry-overlay.json");
			writeFileSync(
				overlay,
				JSON.stringify({
					standardTemplateRegistry: settings,
					configuration: {
						enabled: true,
						api: {
							"configuration.mjs": Buffer.from(
								`export const apiInput = ${JSON.stringify({ registry, templates: bindings })};`,
							).toString("base64"),
						},
						worker: {
							"configuration.mjs": Buffer.from(
								`export const workloadInput = ${JSON.stringify({
									registry,
									templateModelBindings: bindings,
									policy: { imagePullSecretName: "fixture-pull" },
								})};`,
							).toString("base64"),
						},
					},
				}),
			);
			for (const file of [
				registryValidator,
				"deploy/ack/configuration-binding-guard.ts",
				"packages/image-registry/src/deployment.ts",
				"packages/image-registry/src/oci-image-registry.ts",
			]) {
				mkdirSync(dirname(join(workspace, file)), { recursive: true });
				copyFileSync(
					fileURLToPath(new URL(`../${file}`, import.meta.url)),
					join(workspace, file),
				);
			}
			copyFileSync(
				join(workspace, registryValidator),
				join(h.root, "registry-validator.ts"),
			);
			writeFileSync(
				join(h.root, "app-source-fixture", registryValidator),
				'throw new Error("WRONG_APP_REGISTRY_GATE");',
			);
			const root = join(temp, "deploy-executor/helm/agent-infra");
			const kubeconfig = join(temp, "deploy-executor/kubeconfig");
			writeFileSync(
				join(privateRoot, "scripts/deployment-release.mjs"),
				`export function deploymentTools(env, sha) {
  if (env !== "prod" || sha !== ${JSON.stringify(sourceSha)}) throw new Error("unexpected selection");
  return { worktree: process.env.AGENT_INFRA_SOURCE_WORKTREE, toolsSha: sha };
}`,
			);
			writeFileSync(
				join(privateRoot, "scripts/standard-template-registry-gate.mjs"),
				registryAdapter(
					`
  const args = process.argv.slice(2);
  if (args.length !== 5 || args[0] !== "--deployment-root" || args[1] !== root || root !== ${JSON.stringify(root)} ||
    args[2] !== env || env !== "prod" ||
    args[4] !== ${JSON.stringify(kubeconfig)} || (statSync(args[3]).mode & 0o777) !== 0o600 ||
    process.env.ACTIONS_RUNTIME_TOKEN || process.env.ACTIONS_RUNTIME_URL || process.env.ACTIONS_RESULTS_URL) throw new Error("fixture arguments");
  const digest = createHash("sha256").update(readFileSync(args[3])).digest("hex");
  const observed = readdirSync(${JSON.stringify(rendered)}).some(file =>
    createHash("sha256").update(readFileSync(join(${JSON.stringify(rendered)}, file))).digest("hex") === digest);
  const name = args[3].split("/").at(-1);
  appendFileSync(${JSON.stringify(trace)}, JSON.stringify([name, digest, observed]) + "\\n");
  if (name === "rendered.yaml" && process.env.TEST_REGISTRY_CASE === "registry-manifest") {
    const replacement = args[3] + ".replacement";
    writeFileSync(replacement, readFileSync(args[3]), { flag: "wx", mode: 0o600 });
    renameSync(replacement, args[3]);
    appendFileSync(${JSON.stringify(drift)}, "registry-manifest\\n");
  }
  return ${JSON.stringify({
		lane: { namespace, source: { sha: sourceSha } },
		imagePullSecretName: "fixture-pull",
		binding:
			scenario === "wrong-binding"
				? {
						...settings,
						authentication: { ...settings.authentication, service: "other" },
					}
				: settings,
		currentTemplates,
		retainedTemplates: [],
		requiredRetainedTemplates: [],
	})};
`,
					`import { createHash } from "node:crypto";
import { appendFileSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";`,
				),
			);
			writeFileSync(
				join(privateRoot, "scripts/template-placement.mjs"),
				`import { appendFileSync } from "node:fs";
const scenario = process.env.TEST_REGISTRY_CASE;
if (scenario === "placement-manifest") appendFileSync(process.argv[2], "\\n# private-render-fixture\\n");
if (scenario === "placement-kubeconfig") appendFileSync(process.env.KUBECONFIG, "\\n# private-kubeconfig-fixture\\n");
if (scenario.startsWith("placement-")) appendFileSync(${JSON.stringify(drift)}, scenario + "\\n");`,
			);
			writeFileSync(
				observed.gate,
				`import { appendFileSync as appendDrift } from "node:fs";
if (process.env.TEST_REGISTRY_CASE.startsWith("gate-manifest")) {
  appendDrift(process.argv[process.argv.indexOf("--rendered") + 1], "\\n# private-render-fixture\\n");
  appendDrift(${JSON.stringify(drift)}, process.env.TEST_REGISTRY_CASE + "\\n");
}
${readFileSync(observed.gate, "utf8")}`,
			);
			observed.inject(
				"kubectl",
				`
if [[ "$*" == *'get secret fixture-standard-template'* ]]; then
  [[ "$1 $2 $3 $4" == "--kubeconfig $KUBECONFIG -n agent-infra" ]] || exit 97
  echo credentials.json; exit 0
fi`,
			);
			const helm = execFileSync("/bin/sh", ["-c", "command -v helm"], {
				encoding: "utf8",
			}).trim();
			observed.inject(
				"helm",
				`
if [[ "$1" == template ]]; then
  file=$(mktemp ${JSON.stringify(join(rendered, "template.XXXXXX"))}) || exit $?
  ${JSON.stringify(helm)} "$@" -f ${JSON.stringify(overlay)} > "$file" || exit $?
  if [[ "$TEST_REGISTRY_CASE" == malformed-tail ]]; then printf '\\n---\\nbroken: [unclosed\\n' >> "$file"; fi
  if [[ "$TEST_REGISTRY_CASE" == preflight-kubeconfig ]]; then
    printf '\\n' >> "$KUBECONFIG"
    echo preflight-kubeconfig >> ${JSON.stringify(drift)}
  fi
  cat "$file"; exit $?
elif [[ "$TEST_REGISTRY_CASE" == diff-kubeconfig && "$1 $3 $4" == '--kubeconfig plugin list' ]]; then
  printf '\\n' >> "$KUBECONFIG"
  echo diff-kubeconfig >> ${JSON.stringify(drift)}
fi`,
			);
			if (scenario === "checkout")
				writeFileSync(join(h.root, "registry-head"), `${executorSha}\n`);
			if (scenario === "dispatch-tool")
				writeFileSync(
					join(workspace, registryEntry),
					'throw new Error("WRONG_DISPATCH_REGISTRY_GATE");',
				);
			const success = scenario === "archive" || scenario === "checkout";
			observed.clear();
			assert.equal(
				h.run("plan", {
					DEPLOY_COMMAND: "deploy",
					TEST_REGISTRY_CASE: scenario,
					...(scenario === "gate-manifest-log-failed" && {
						FAIL_LOG_SAVE: "yes",
					}),
				}),
				success ? 0 : 1,
				`${h.receipt().error ?? ""}\n${h.stderr()}`,
			);
			const entries = existsSync(trace)
				? readFileSync(trace, "utf8").trimEnd().split("\n").map(JSON.parse)
				: [];
			const logWrites =
				h
					.kubeCalls()
					.match(/apply --server-side --field-manager=deploy-executor/gu) ?? [];
			assert.ok(entries.every(([, , original]) => original));
			if (success) {
				assert.equal(logWrites.length, 1);
				assert.equal(h.receipt().log, "deploy-log-42-1-plan");
				assert.ok(entries.some(([name]) => name === "manifest.yaml"));
				assert.ok(entries.some(([name]) => name === "rendered.yaml"));
				assert.equal(
					h
						.toolCalls()
						.split("\n")
						.filter((line) =>
							line.endsWith("--filter @agent-infra/image-registry"),
						).length,
					1,
				);
				assert.match(
					h.toolCalls(),
					/^pnpm --filter @agent-infra\/contracts run build$/mu,
				);
			} else if (Object.hasOwn(driftCases, scenario)) {
				assert.equal(readFileSync(drift, "utf8"), `${scenario}\n`);
				assert.match(
					h.receipt().error,
					/^DEPLOY_PRODUCTION_RENDER_INPUTS_CHANGED:/u,
				);
				assert.deepEqual(
					entries.map(([name]) => name),
					driftCases[scenario],
				);
				assert.doesNotMatch(
					h.kubeCalls(),
					/patch secret production-|create .*pod|apply .*production-/u,
				);
				assert.ok(!observed.events().includes("plugin-diff"));
				const changedKubeconfig = scenario.endsWith("-kubeconfig");
				assert.equal(logWrites.length, changedKubeconfig ? 0 : 1);
				if (changedKubeconfig || scenario === "gate-manifest-log-failed") {
					assert.equal(h.receipt().log, undefined);
					assert.throws(h.logSecret, { code: "ENOENT" });
				} else {
					assert.equal(h.receipt().log, "deploy-log-42-1-plan");
				}
				assert.doesNotMatch(
					readFileSync(join(temp, "deploy-executor", "output.log"), "utf8"),
					/private-(?:render|kubeconfig)-fixture/u,
				);
			} else if (scenario === "dispatch-tool" || scenario === "evidence") {
				assert.deepEqual(entries, []);
				assert.match(h.receipt().error, /^DEPLOY_EXECUTOR_SOURCE_INVALID:/u);
			} else {
				assert.deepEqual(
					entries.map(([name]) => name),
					["manifest.yaml"],
				);
				assert.ok(
					h
						.receipt()
						.steps.some((step) =>
							step.errorCodes?.includes(
								scenario === "wrong-binding"
									? "STANDARD_TEMPLATE_REGISTRY_BINDING_INVALID"
									: "STANDARD_TEMPLATE_REGISTRY_INPUT_INVALID",
							),
						),
				);
			}
			assert.doesNotMatch(
				statusPublicOutput(h),
				/WRONG_(?:APP|DISPATCH)_REGISTRY_GATE|registry\.fixture\.invalid|private-(?:render|kubeconfig)-fixture/u,
			);
			assert.ok(!h.calls().includes("deploy.sh prod deploy"));
			if (!success) assert.doesNotMatch(h.output(), /^apply=/mu);
		});
	}
});

function stubSelectedProductionWrite(h, privateRoot, observed) {
	const events = JSON.stringify(join(h.root, "ordinary-read-events"));
	const applied = JSON.stringify(join(h.root, "applied-release.json"));
	const scripts = join(privateRoot, "scripts");
	addFixtureRegistrySecret(h, privateRoot);
	const privateUrl =
		"postgresql://fixture_api:fixture-password@agent-infra-postgres.agent-infra.svc:5432/fixture_platform";
	const historicalValues = JSON.stringify({
		configuration: {
			api: { "standard-template-target.json": "fixture-historical-binding" },
		},
		postgres: { enabled: true },
		chartSecrets: {
			enabled: true,
			items: {
				db: { data: { url: Buffer.from(privateUrl).toString("base64") } },
			},
		},
		secrets: { database: "db" },
	});
	const generic = join(privateRoot, "values-generic-chart-prod.yaml");
	const oldValues = JSON.parse(readFileSync(generic, "utf8"));
	writeFileSync(
		generic,
		JSON.stringify({
			...oldValues,
			postgres: { ...oldValues.postgres, adminUser: "fixture_admin" },
		}),
	);
	writeFileSync(
		join(h.baseline, "material/platform-database-url"),
		privateUrl + "\n",
	);
	const sql = readFileSync(
		join(
			fileURLToPath(
				new URL(
					"../deploy/ack/operator/single-agent-release-compat.sql",
					import.meta.url,
				),
			),
		),
	);
	const sqlDigest = createHash("sha256").update(sql).digest("hex");
	const app = join(h.root, "app-source-fixture");
	const workspace = h.env().GITHUB_WORKSPACE;
	const operator = join(workspace, "deploy/ack/operator");
	mkdirSync(operator, { recursive: true });
	writeFileSync(join(operator, "single-agent-release-compat.sql"), sql);

	copyFileSync(
		fileURLToPath(
			new URL("../deploy/ack/prewarm-rollout-caches.ts", import.meta.url),
		),
		join(workspace, "deploy/ack/prewarm-rollout-caches.ts"),
	);
	cpSync(
		dirname(fileURLToPath(import.meta.resolve("yaml/package.json"))),
		join(h.root, "package"),
		{ recursive: true },
	);
	writeFileSync(
		join(app, "deploy/ack/chart/templates/prewarm-fixture.yaml"),
		`
apiVersion: eci.alibabacloud.com/v1
kind: ImageCache
metadata:
  name: fixture-rollout
  labels:
    app.kubernetes.io/name: agent-infra
    app.kubernetes.io/managed-by: Helm
    agent-infra.agora.io/cache-owner: agent-infra
  annotations: {}
spec:
  images:
    - {{ .Values.images.api | quote }}
  imageCacheSize: 20
`,
	);
	for (const file of [
		"single-agent-release-deploy.mjs",
		"prewarm-rollout-caches.mjs",
		"bootstrap-registry-pull.mjs",
	]) {
		rmSync(join(scripts, file), { force: true });
	}
	observed.inject(
		"node",
		`
if [[ "$1" == */prewarm-rollout-caches.ts ]]; then
  if [[ "$1" == "$(cd "$AGENT_INFRA_SOURCE_WORKTREE" && pwd -P)/deploy/ack/prewarm-rollout-caches.ts" ]]; then
    cp "$3" ${JSON.stringify(join(h.root, "ordinary-prewarm-render.yaml"))}
    echo "App attempted prewarm" >> ${events}
    exec ${JSON.stringify(process.execPath)} "$@"
  fi
  [[ "$1" == "$(cd "$GITHUB_WORKSPACE" && pwd -P)/deploy/ack/prewarm-rollout-caches.ts" &&
    "$2" == --rendered && -f "$3" && "$4" == --release && "$5" == agent-infra &&
    "$6" == --release-namespace && "$7" == "$EXPECT_HISTORY_NAMESPACE" && "$#" == 7 ]] || exit 95
  cp "$3" ${JSON.stringify(join(h.root, "ordinary-prewarm-render.yaml"))}
  echo prewarm >> ${events}
fi`,
	);
	observed.inject(
		"kubectl",
		`
if [[ "$*" == *"get secret fixture-pull -n agent-infra --ignore-not-found"* ]]; then
  [[ "$1" == --kubeconfig && "$2" == "$KUBECONFIG" && "$3" == --request-timeout=30s ]] || exit 95
  echo registry >> ${events}
  printf 'kubernetes.io/dockerconfigjson|Helm|agent-infra|%s' "$EXPECT_HISTORY_NAMESPACE"
  exit 0
fi
if [[ "$*" == *"exec -i agent-infra-postgres-0"* ]]; then
  [[ "$1" == --kubeconfig && "$2" == "$KUBECONFIG" && "$3" == --request-timeout=30s &&
    "$*" == *"-n agent-infra exec -i agent-infra-postgres-0 -c postgres -- psql -XqAt -U fixture_admin -d fixture_platform "* &&
    "$*" == *"-v release_record=null "* && "$*" != *"next_release_record="* && "$*" == *"-f -" ]] || exit 95
  ${JSON.stringify(process.execPath)} --input-type=module -e '
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
const bytes = readFileSync(0);
if (bytes.length !== ${sql.length} || createHash("sha256").update(bytes).digest("hex") !== "${sqlDigest}") process.exit(96);
' || exit $?
  echo single-agent-revoke >> ${events}
  echo private-agent-fixture.stdout.invalid
  echo private-agent-fixture.stderr.invalid >&2
  if [[ "$TEST_WRITE_FAILURE" == managed-unknown ]]; then kill -TERM "$$"; fi
  exit 0
fi
if [[ "$*" == *"get imagecaches.eci.alibabacloud.com fixture-rollout -o json" ]]; then
  [[ "$1" == --kubeconfig && "$2" == "$KUBECONFIG" && "$3" == --request-timeout=30s ]] || exit 95
  echo prewarm-cache >> ${events}
  if [[ "$TEST_WRITE_FAILURE" == prewarm ]]; then
    echo private-prewarm-fixture.invalid >&2; exit 7
  fi
  ${JSON.stringify(process.execPath)} --input-type=module -e '
  import { readFileSync } from "node:fs";
  import { pathToFileURL } from "node:url";
  const { rolloutCaches } = await import(pathToFileURL(process.argv[1]));
  const { object } = rolloutCaches(readFileSync(process.argv[2], "utf8")).find(item => item.name === "fixture-rollout");
  object.metadata.uid = "fixture-cache-uid";
  object.metadata.annotations = {
    "meta.helm.sh/release-name": "agent-infra",
    "meta.helm.sh/release-namespace": process.env.EXPECT_HISTORY_NAMESPACE,
  };
  object.status = { phase: "Ready" };
  console.log(JSON.stringify(object));'     "$GITHUB_WORKSPACE/deploy/ack/prewarm-rollout-caches.ts" ${JSON.stringify(join(h.root, "ordinary-prewarm-render.yaml"))}
  exit $?
fi`,
	);
	observed.inject(
		"helm",
		`
if [[ "$1" == --kubeconfig ]]; then
  case "$3" in
    list)
      if [[ "$TEST_WRITE_FAILURE" == first-install && "$AGENT_INFRA_PRODUCTION_PHASE" == apply && "$*" == *"--all "* ]]; then
        echo helm-list >> ${events}
        exit 0
      fi ;;
    history)
      if [[ "$*" == *"--max 10 "* && ! -f ${applied} ]]; then
        [[ "$*" == *"-n $EXPECT_HISTORY_NAMESPACE"* ]] || exit 95
        echo single-agent-history >> ${events}
        printf '%s' '[{"revision":112,"status":"deployed"}]'; exit 0
      fi ;;
    get)
      if [[ "$4" == values && "$*" == *"--all "* ]]; then
        [[ "$*" == *"-n $EXPECT_HISTORY_NAMESPACE"* ]] || exit 95
        if [[ "$*" == *"--revision 112 "* ]]; then
          echo single-agent-current >> ${events}
          if [[ "$TEST_WRITE_FAILURE" == agent ]]; then
            echo private-agent-fixture.stdout.invalid
            echo private-agent-fixture.stderr.invalid >&2
            kill -TERM "$$"
          fi
          if [[ "$TEST_WRITE_FAILURE" == joint-sql-drift ]]; then
            ${JSON.stringify(process.execPath)} --input-type=module -e '
import { readFileSync, writeFileSync } from "node:fs";
const path = process.env.RUNNER_TEMP + "/executor-commit.json";
const receipt = JSON.parse(readFileSync(path, "utf8"));
receipt.tree.sha = "a".repeat(40);
writeFileSync(path, JSON.stringify(receipt));
writeFileSync(process.env.RUNNER_TEMP + "/executor-index-changed", "");' || exit $?
          fi
          if [[ "$TEST_WRITE_FAILURE" == managed* || "$TEST_WRITE_FAILURE" == tool-drift || "$TEST_WRITE_FAILURE" == joint-drift || "$TEST_WRITE_FAILURE" == joint-sql-drift ]]; then
            printf '%s' '${historicalValues}'
            exit 0
          fi
        else
          echo single-agent-publish >> ${events}
        fi
        printf '%s' '{}'; exit 0
      fi ;;
    status)
      [[ "$*" == *"-n $EXPECT_HISTORY_NAMESPACE"* ]] || exit 95
      if [[ "$*" == *"-o json"* ]]; then
        echo publication-status >> ${events}
        printf '%s' '{"version":113,"info":{"status":"deployed"}}'
      else
        echo installed >> ${events}
        if [[ "$TEST_WRITE_FAILURE" == first-install ]]; then exit 1; fi
      fi
      exit 0 ;;
    upgrade)
      if [[ "$*" != *"--dry-run=server"* ]]; then
        if [[ "$*" == *"bootstrap.databaseOnly=true"* ]]; then
          [[ "$TEST_WRITE_FAILURE" == first-install && "$4" == --install &&
            "$*" == *"--atomic --wait --timeout 10m --history-max 10"* &&
            "$*" != *"deploymentPreflightResults"* ]] || exit 95
          echo first-install-database >> ${events}
          exit 0
        fi
        echo helm-upgrade >> ${events}
        [[ "$*" == *"-n $EXPECT_HISTORY_NAMESPACE"*"--atomic --wait --timeout 120m --history-max 10"* ]] || exit 95
        [[ "$*" == *"--set-file deploymentPreflightResults="* ]] || exit 95
        if [[ "$EXPECT_HISTORY_NAMESPACE" == agent-infra ]]; then
          [[ "$4" == --install ]] || exit 95
        else
          [[ "$4" != --install && "$*" == *"--set-string workloadNamespace=agent-infra"* ]] || exit 95
        fi
        cp "$AGENT_INFRA_RELEASE_FILE" ${applied}
        cp "$AGENT_INFRA_PREFLIGHT_ARCHIVE_FILE" ${JSON.stringify(join(h.root, "current-archive"))}
        if [[ "$TEST_WRITE_FAILURE" == unknown ]]; then exit 7; fi
        exit 0
      fi ;;
    test)
      echo helm-test >> ${events}
      [[ "$*" == *"-n $EXPECT_HISTORY_NAMESPACE --timeout 5m"* ]] || exit 95
      exit 0 ;;
  esac
fi`,
	);
}

test("#5068 ordinary deploy preserves write order and the #5067 post-deploy Verify boundary", async (t) => {
	const imageFailures = new Map([
		["image-receipt", ["DEPLOY_IMAGE_CHECK_REQUIRED", []]],
		["image-damaged", ["DEPLOY_STEP_FAILED", ["REGISTRY_TIMEOUT"]]],
		[
			"image-missing",
			["DEPLOY_IMAGE_REGISTRY_MISSING", ["REGISTRY_IMAGE_MISSING"]],
		],
		["image-contradictory", ["DEPLOY_STEP_FAILED", ["REGISTRY_TIMEOUT"]]],
	]);
	for (const [mode, history] of [
		["direct-oidc", "agent-infra"],
		["service-account", dedicatedHistory],
	]) {
		const scoped = mode === "service-account";
		for (const uid of [
			"matched",
			"nonzero",
			"mismatch",
			...(!scoped
				? [
						...imageFailures.keys(),
						"approval",
						"capacity-mount",
						"unknown",
						"first-install",
						"agent",
						"managed",
						"managed-unknown",
						"prewarm",
						"app-drift",
						"helm-drift",
						"scratch-drift",
						"kubeconfig-drift",
						"tool-drift",
						"joint-drift",
						"joint-sql-drift",
						"executor-directory-drift",
						"material-drift",
						"app-decoy",
						"executor-drift",
						"executor-missing-drift",
					]
				: []),
		]) {
			await t.test(`${mode} ${uid}`, (subtest) => {
				const h = harness({
					liveVersion: "v1.2.3",
					appSource: { productionRenderer: true },
					helmHistoryNamespace: history,
					ordinaryReadback: scoped,
					logStorage: true,
				});
				subtest.after(h.cleanup);
				const privateRoot = configureSelectedProductionRender(h);
				const consumer = join(privateRoot, "deploy.sh");
				writeFileSync(
					consumer,
					readFileSync(consumer, "utf8").replace(
						"#!/usr/bin/env bash\n",
						'#!/usr/bin/env bash\n# agent-infra-production-values-contract: 1 verified-copy\nif [[ "$2" == deploy ]]; then exit 95; fi\n',
					),
				);
				writeFileSync(
					join(privateRoot, "scripts/standard-template-registry-gate.mjs"),
					registryAdapter(),
				);
				const selected = join(
					h.baseline,
					"release-config",
					defaultSourceSha,
					"api",
				);
				mkdirSync(selected, { recursive: true });
				writeFileSync(join(selected, "template-validation-codex.json"), "{}");
				const artifactToken = "synthetic-verify-artifact";
				const observed = stubSelectedProductionReads(
					h,
					privateRoot,
					artifactToken,
				);
				const events = JSON.stringify(join(h.root, "installed-verify-reads"));
				const applied = JSON.stringify(join(h.root, "applied-release.json"));
				observed.inject(
					"kubectl",
					`
if [[ -f ${applied} && "$1" == --kubeconfig ]]; then
  [[ "$2" == "$KUBECONFIG" ]] || exit 98
  case "$*" in
    *"get namespace kube-system"*'jsonpath={.metadata.uid}')
      echo verify-uid >> ${events}
      case "$TEST_POST_DEPLOY_UID" in
        nonzero) printf '%s' test-cluster; echo post-deploy-fixture.invalid >&2; exit 7 ;;
        mismatch) printf '%s' other-cluster; exit 0 ;;
      esac ;;
    *"get namespace agent-infra -o json") echo verify-namespace >> ${events} ;;
  esac
fi`,
				);
				observed.inject(
					"helm",
					`
if [[ -f ${applied} ]]; then
  if [[ "$1" == --kubeconfig ]]; then
    [[ "$2" == "$KUBECONFIG" ]] || exit 98
    case "$3 $4" in
      "history agent-infra")
        [[ "$*" == *"-n $EXPECT_HISTORY_NAMESPACE"* ]] || exit 98
        echo "verify-history $8" >> ${events}
        printf '%s' '[{"revision":113,"status":"deployed"}]'; exit 0 ;;
      "get manifest")
        [[ "$*" == *"-n $EXPECT_HISTORY_NAMESPACE"* ]] || exit 98
        if [[ "$PRODUCTION_DEPLOY_IDENTITY" == service-account ]]; then
          [[ "$*" == *"--revision 113" ]] || exit 98
        else
          [[ "$*" != *"--revision"* ]] || exit 98
        fi
        echo verify-manifest >> ${events}
        echo 'synthetic deployed manifest'; exit 0 ;;
    esac
  elif [[ "$1" == history && "$*" == *"--max 1 "* ]]; then
    echo outer-revision >> ${events}
    printf '%s' '[{"revision":113,"status":"deployed"}]'; exit 0
  fi
fi`,
				);
				stubSelectedProductionWrite(h, privateRoot, observed);
				const appDecoyMarker = join(h.root, "app-prewarm-executed");
				const appPrewarm = join(
					h.root,
					"app-source-fixture/deploy/ack/prewarm-rollout-caches.ts",
				);
				if (uid === "app-decoy") {
					writeFileSync(
						appPrewarm,
						`import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(appDecoyMarker)}, "synthetic App prewarm executed"); process.exitCode = 95;`,
					);
				} else {
					assert.ok(!existsSync(appPrewarm));
				}

				const gateSource = readFileSync(observed.gate, "utf8");
				writeFileSync(
					observed.gate,
					(
						'import { rmSync as rmDispatchTool, cpSync as copyDispatch, renameSync as moveDispatch } from "node:fs";' +
						String.fromCharCode(10) +
						gateSource
					).replace(
						'event("write approval");',
						`event("write approval");
if (process.env.TEST_WRITE_FAILURE === "app-drift")
  writeFileSync(process.env.AGENT_INFRA_SOURCE_WORKTREE + "/deploy/ack/chart/Chart.yaml",
    readFileSync(process.env.AGENT_INFRA_SOURCE_WORKTREE + "/deploy/ack/chart/Chart.yaml", "utf8") + "# changed after approval" + String.fromCharCode(10));
if (process.env.TEST_WRITE_FAILURE === "material-drift")
  writeFileSync(new URL("../.secrets/prod/material/fixture-pull.json", import.meta.url), "changed synthetic Registry material");
if (process.env.TEST_WRITE_FAILURE === "executor-drift")
  writeFileSync(process.env.GITHUB_WORKSPACE + "/deploy/ack/prewarm-rollout-caches.ts", "throw new Error('synthetic executor drift');");
if (process.env.TEST_WRITE_FAILURE === "executor-directory-drift") {
  const workspace = process.env.GITHUB_WORKSPACE;
  moveDispatch(workspace, workspace + "-original");
  copyDispatch(workspace + "-original", workspace, { recursive: true });
}
if (process.env.TEST_WRITE_FAILURE === "executor-missing-drift")
  rmDispatchTool(process.env.GITHUB_WORKSPACE + "/deploy/ack/prewarm-rollout-caches.ts");
if (["tool-drift", "joint-drift"].includes(process.env.TEST_WRITE_FAILURE)) {
  writeFileSync(process.env.RUNNER_TEMP + "/executor-index-changed", "");
  if (process.env.TEST_WRITE_FAILURE === "joint-drift") {
    const path = process.env.RUNNER_TEMP + "/executor-commit.json";
    const receipt = JSON.parse(readFileSync(path, "utf8"));
    receipt.tree.sha = "a".repeat(40);
    writeFileSync(path, JSON.stringify(receipt));
  }
}
if (process.env.TEST_WRITE_FAILURE === "helm-drift")
  writeFileSync(new URL("../values-prod.yaml", import.meta.url), "{}");
if (process.env.TEST_WRITE_FAILURE === "scratch-drift")
  writeFileSync(process.argv[process.argv.indexOf("--rendered") + 1], "# changed after approval");
if (process.env.TEST_WRITE_FAILURE === "kubeconfig-drift")
  writeFileSync(process.env.KUBECONFIG, readFileSync(process.env.KUBECONFIG, "utf8") + String.fromCharCode(10));
`,
					),
				);

				const env = {
					DEPLOY_COMMAND: "deploy",
					PRODUCTION_DEPLOY_IDENTITY: scoped ? mode : "",
					EXPECT_HISTORY_NAMESPACE: history,
					VERIFY_CHECK_ARTIFACT: "1",
					ACTIONS_RESULTS_URL: "https://fixture.invalid",
					ACTIONS_RUNTIME_TOKEN: artifactToken,
					TEST_ORDINARY_PUBLICATION: "1",
					...(uid === "matched" && { TEST_ORDINARY_APPROVAL: "1" }),
				};
				observed.clear();
				assert.equal(h.run("plan", env), 0, h.stderr());
				const reasons = uid === "matched" ? ["active-executions"] : [];
				assert.deepEqual(h.receipt().approval, {
					required: reasons.length > 0,
					reasons,
				});
				const release = h.output().match(/^release_identity=(.*)$/mu)?.[1];
				assert.ok(release);
				observed.clear();
				const success = [
					"matched",
					"first-install",
					"managed",
					"app-decoy",
				].includes(uid);
				const status = h.run("apply", {
					...env,
					...deployApply,
					...h.uploadAdministratorPlan(),
					PLANNED_RELEASE: release,
					PLANNED_DEPLOY_IDENTITY: mode,
					PLANNED_REASONS: reasons.join(","),
					...(reasons.length > 0 && { APPROVAL_RESULT: "success" }),
					TEST_POST_DEPLOY_UID: uid,
					TEST_WRITE_FAILURE: uid,
					...(uid === "capacity-mount" && { VERIFY_MOUNT_FAILURE: "1" }),
				});
				assert.ok(
					!existsSync(appDecoyMarker),
					"the selected App prewarm decoy ran",
				);
				assert.equal(
					status,
					success ? 0 : 1,
					`${h.stderr()}\n${observed.events().join("\n")}\n${JSON.stringify(h.receipt().steps.at(-1))}`,
				);
				const receipt = h.receipt();
				assert.equal(receipt.revisionBefore, 112);
				const eventsDuringApply = observed.events();
				if (uid === "capacity-mount") {
					assert.equal(eventsDuringApply.at(-1), "capacity before write");
					assert.deepEqual(h.verifyReads(), []);
					assert.doesNotMatch(
						eventsDuringApply.join("\n"),
						/single-agent|prewarm|helm-upgrade/u,
					);
					assert.match(receipt.error, /^DEPLOY_STEP_FAILED: deploy failed/u);
					assert.ok(
						receipt.steps
							.at(-1)
							?.errorCodes.includes("RETAINED_SDK_CAPACITY_MISSING"),
					);
					return;
				}

				const imageFailure = imageFailures.get(uid);
				const actionFailure = {
					"managed-unknown": [
						"SINGLE_AGENT_RELEASE_KUBECTL_FAILED",
						"single-agent-revoke",
						1,
					],
					agent: [
						"SINGLE_AGENT_RELEASE_HELM_FAILED",
						"single-agent-current",
						1,
					],
					prewarm: ["PREWARM_CACHE_READ_FAILED", "prewarm-cache", 2],
					"app-drift": [
						"DEPLOY_PRODUCTION_RENDER_APP_CHANGED",
						"write approval",
						1,
					],
					"helm-drift": [
						"DEPLOY_PRODUCTION_RENDER_INPUTS_CHANGED",
						"write approval",
						1,
					],
					"scratch-drift": [
						"DEPLOY_PRODUCTION_RENDER_INPUTS_CHANGED",
						"write approval",
						1,
					],
					"kubeconfig-drift": [
						"DEPLOY_PRODUCTION_RENDER_INPUTS_CHANGED",
						"write approval",
						1,
					],
					"tool-drift": ["DEPLOY_EXECUTOR_SOURCE_INVALID", "write approval", 1],
					"joint-sql-drift": [
						"DEPLOY_EXECUTOR_SOURCE_INVALID",
						"single-agent-current",
						1,
					],
					"executor-directory-drift": [
						"DEPLOY_EXECUTOR_SOURCE_INVALID",
						"write approval",
						1,
					],
					"joint-drift": [
						"DEPLOY_EXECUTOR_SOURCE_INVALID",
						"write approval",
						1,
					],
					"executor-drift": [
						"DEPLOY_EXECUTOR_SOURCE_INVALID",
						"write approval",
						1,
					],
					"executor-missing-drift": [
						"DEPLOY_EXECUTOR_SOURCE_INVALID",
						"write approval",
						1,
					],
					"material-drift": [
						"DEPLOY_PRODUCTION_RENDER_INPUTS_CHANGED",
						"write approval",
						1,
					],
				}[uid];
				if (actionFailure) {
					const [code, event, status] = actionFailure;
					if (uid === "kubeconfig-drift") {
						assert.equal(receipt.revisionAfter, undefined);
						assert.equal(receipt.log, undefined);
					} else assert.equal(receipt.revisionAfter, 112);
					assert.equal(eventsDuringApply.at(-1), event);
					assert.equal(
						eventsDuringApply.filter((row) => row === event).length,
						1,
					);
					assert.equal(receipt.steps.at(-1).name, "deploy");
					assert.equal(receipt.steps.at(-1).exitCode, status);
					if (uid.endsWith("-drift"))
						assert.match(receipt.error, new RegExp(code, "u"));
					else assert.deepEqual(receipt.steps.at(-1).errorCodes, [code]);
					assert.ok(!eventsDuringApply.includes("helm-upgrade"));
					if (uid.endsWith("-drift")) {
						for (const event of [
							"single-agent-revoke",
							"registry",
							"prewarm",
							"prewarm-cache",
						])
							assert.ok(!eventsDuringApply.includes(event));
					}
					assert.ok(!eventsDuringApply.includes("single-agent-publish"));
					assert.deepEqual(h.verifyReads(), []);
					const log = gunzipSync(
						Buffer.from(h.logSecret().data["output.log.gz"], "base64"),
					).toString();
					assert.doesNotMatch(
						log + statusPublicOutput(h),
						/private-(?:agent|prewarm)-fixture[^ ]*\.invalid/u,
					);
					return;
				}
				if (imageFailure || uid === "approval" || uid === "unknown") {
					assert.deepEqual(h.calls(), []);
					assert.deepEqual(h.verifyReads(), []);
					assert.equal(
						receipt.revisionAfter,
						uid === "unknown" ? 113 : 112,
						receipt.error,
					);
					assert.equal(receipt.steps.at(-1).name, "deploy");
					assert.equal(
						receipt.steps.at(-1).exitCode,
						uid === "unknown" ? 7 : 2,
					);
					assert.equal(
						eventsDuringApply.at(-1),
						imageFailure
							? "image"
							: uid === "approval"
								? "write approval"
								: "helm-upgrade",
					);
					assert.equal(
						eventsDuringApply.filter((event) => event === "helm-upgrade")
							.length,
						uid === "unknown" ? 1 : 0,
					);
					if (imageFailure) {
						const [code, stepCodes] = imageFailure;
						assert.equal(receipt.error.split(":", 1)[0], code);
						assert.deepEqual(receipt.steps.at(-1).errorCodes, stepCodes);
						const priorImage = eventsDuringApply.indexOf("image");
						assert.ok(
							priorImage >= 0 && priorImage < eventsDuringApply.length - 1,
						);
						assert.ok(
							receipt.steps.some(
								(step) => step.name === "diff" && step.exitCode === 0,
							),
						);
						assert.deepEqual(
							receipt.images,
							uid === "image-missing"
								? imageSummary(imageCheck(true))
								: undefined,
						);
					}
					assert.ok(!eventsDuringApply.includes("helm-test"));
					return;
				}
				assert.equal(
					receipt.revisionAfter,
					113,
					`${receipt.error}\n${observed.events().join("\n")}`,
				);
				assert.deepEqual(
					receipt.steps.slice(-2).map(({ name, exitCode }) => [name, exitCode]),
					[
						["deploy", 0],
						["verify", success ? 0 : 2],
					],
				);
				if (!success)
					assert.match(receipt.error, /^DEPLOY_STEP_FAILED: verify failed/u);
				assert.deepEqual(h.calls(), []);
				assert.deepEqual(
					eventsDuringApply.slice(
						eventsDuringApply.indexOf("capacity before write"),
						eventsDuringApply.lastIndexOf("single-agent-publish") + 1,
					),
					[
						"capacity before write",
						"helm-list",
						...(uid === "first-install"
							? ["network upgrade"]
							: [
									"atomic-history",
									"atomic-manifest",
									"network upgrade",
									"network atomic-recovery",
								]),
						"helm-list",
						...(uid === "first-install" ? [] : ["current-values"]),
						"plan-publication",
						"check-publication",
						"write approval",
						...(uid === "first-install"
							? []
							: ["single-agent-history", "single-agent-current"]),
						...(uid === "managed" ? ["single-agent-revoke"] : []),
						"registry",
						...(scoped ? [] : ["installed"]),
						...(uid === "first-install" ? ["first-install-database"] : []),
						"prewarm",
						"prewarm-cache",
						"prewarm-cache",
						"helm-upgrade",
						"helm-test",
						"publication-status",
						"deployed-values",
						"verify-publication",
						"activate-publication",
						"single-agent-publish",
					],
				);
				assert.deepEqual(
					readFileSync(join(h.root, "installed-verify-reads"), "utf8")
						.trim()
						.split("\n"),
					[
						"outer-revision",
						"verify-uid",
						...(success
							? [
									...(scoped ? ["verify-history 10"] : []),
									"verify-namespace",
									...(scoped ? ["verify-history 1"] : []),
									"verify-manifest",
								]
							: []),
						"outer-revision",
					],
				);
				assert.deepEqual(
					h.verifyReads(),
					success
						? scoped
							? ["capacity scoped", "worker proof 113"]
							: ["capacity"]
						: [],
				);
				assert.doesNotMatch(
					statusPublicOutput(h),
					/post-deploy-fixture\.invalid|synthetic-verify-artifact/u,
				);
				if (uid === "managed") {
					const log = gunzipSync(
						Buffer.from(h.logSecret().data["output.log.gz"], "base64"),
					).toString();
					assert.doesNotMatch(
						log + statusPublicOutput(h),
						/private-agent-fixture|fixture-password/u,
					);
				}
				if (uid === "nonzero") {
					const log = gunzipSync(
						Buffer.from(h.logSecret().data["output.log.gz"], "base64"),
					).toString();
					assert.match(
						log,
						/post-deploy-fixture\.invalid[\s\S]+DEPLOY_VERIFY_CLUSTER_UNVERIFIED/u,
					);
				}
			});
		}
	}
});

test("#5069 ordinary Apply runs protected current and retained preflight on verified copies", (t) => {
	const h = harness({
		acceptance: true,
		logStorage: true,
		liveVersion: "v1.2.3",
		appSource: { productionRenderer: true },
		preflightReady: false,
		retainedReady: false,
	});
	t.after(h.cleanup);
	const root = configureSelectedProductionRender(h);
	addFixtureRegistrySecret(h, root);
	const consumer = join(root, "deploy.sh");
	writeFileSync(
		consumer,
		readFileSync(consumer, "utf8").replace(
			"#!/usr/bin/env bash\n",
			() => `#!/usr/bin/env bash
# agent-infra-production-values-contract: 1 verified-copy
if [[ "$2" == preflight* ]]; then echo UNEXPECTED_PREFLIGHT_ENTRY >&2; exit 97; fi
`,
		),
	);
	const scoped = join(h.baseline, "release-config", defaultSourceSha, "api");
	mkdirSync(scoped, { recursive: true });
	writeFileSync(join(scoped, "template-validation-codex.json"), "{}");
	const observed = stubSelectedProductionReads(h, root);
	const trace = join(h.root, "pending-render-trace");
	const stages = join(h.root, "measurement-stages");
	const scripts = join(root, "scripts");
	const prepend = (name, source) => {
		const path = join(scripts, name);
		writeFileSync(path, source + readFileSync(path, "utf8"));
	};
	const instrumentation = `
import { appendFileSync as append, readFileSync as read, statSync as stat, fstatSync as fstat, existsSync as exists, writeFileSync as write } from "node:fs";
import { createHash as hash } from "node:crypto";
const probeArgs = process.argv.slice(2);
const candidate = probeArgs[probeArgs.indexOf("--rendered") + 1];
function observe(stage, manifest = candidate) {
  if (process.env.AGENT_INFRA_PRODUCTION_PHASE !== "apply") return;
  const bytes = read(manifest);
  const row = [stage, manifest, hash("sha256").update(bytes).digest("hex"), stat(manifest).mode & 0o777];
  append(${JSON.stringify(stages)}, JSON.stringify(row) + "\\n");
}
`;
	writeFileSync(
		join(scripts, "standard-template-registry-gate.mjs"),
		registryAdapter(
			'observe("template registry", process.argv[5]);',
			instrumentation,
		),
	);
	prepend(
		"image-registry.mjs",
		`${instrumentation}
observe("images");`,
	);
	prepend(
		"networkpolicy-gate.mjs",
		`${instrumentation}
if (probeArgs.includes("--rollout") && probeArgs[probeArgs.indexOf("--rollout") + 1] === "deploy") {
  observe("network");
  if (process.env.TEST_PREFLIGHT_REFUSAL === "manifest") append(candidate, "\\n# changed before measurement\\n");
}`,
	);
	prepend(
		"deploy-gate.mjs",
		`${instrumentation}
if (probeArgs.includes("--approval-file")) {
  if (!probeArgs.includes("--preflight-pending")) process.exit(93);
  observe("approval");
  if (process.env.TEST_PREFLIGHT_REFUSAL === "approval") {
    console.error("PREFLIGHT_APPROVAL_FIXTURE: private.example.invalid"); process.exit(21);
  }
}`,
	);
	rmSync(join(scripts, "bootstrap-registry-pull.mjs"), { force: true });
	observed.inject(
		"kubectl",
		`
if [[ "$*" == *"get secret fixture-pull -n agent-infra --ignore-not-found"* ]]; then
  [[ "$1" == --kubeconfig && "$2" == "$KUBECONFIG" && "$3" == --request-timeout=30s ]] || exit 95
  ${JSON.stringify(process.execPath)} --input-type=module -e '
import { appendFileSync, readFileSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
const file = process.argv[1];
const newline = String.fromCharCode(10);
const [phase, manifest] = JSON.parse(readFileSync(file, "utf8").trimEnd().split(newline).at(-1));
if (phase !== "approval") process.exit(95);
const observed = ["bootstrap", manifest, createHash("sha256").update(readFileSync(manifest)).digest("hex"), statSync(manifest).mode & 0o777];
appendFileSync(file, JSON.stringify(observed) + newline);' ${JSON.stringify(stages)} || exit $?
  printf 'kubernetes.io/dockerconfigjson|Helm|agent-infra|agent-infra'
  exit 0
fi`,
	);
	writeDispatchFixture(
		h.env().GITHUB_WORKSPACE,
		measureEntry,
		`${instrumentation}
import { join as joinPath } from "node:path";
const expectedRoot = joinPath(process.env.RUNNER_TEMP, "deploy-executor/helm/agent-infra");
if (JSON.stringify(probeArgs) === JSON.stringify(["--deployment-root", expectedRoot, "--env", "prod", ...(probeArgs.includes("--retained") ? ["--retained"] : []), "--rendered", candidate])) {
  if (process.cwd() !== joinPath(expectedRoot, "..")) process.exit(95);
  const retained = probeArgs.includes("--retained");
  observe(retained ? "measure retained" : "measure current");
  const artifact = (() => { try { return fstat(3).isFile(); } catch { return false; } })();
  if (artifact || process.env.ACTIONS_RUNTIME_TOKEN ||
      process.env.AGENT_INFRA_KUBECONFIG !== process.env.KUBECONFIG ||
      !exists(process.env.AGENT_INFRA_PREFLIGHT_PROTECTION_FILE)) process.exit(95);
  if (retained) {
    console.error("PREFLIGHT_ATTEMPT_LIMIT_REACHED: private.example.invalid"); process.exit(2);
  }
  const transient = joinPath(expectedRoot, ".one-transient");
  if (!exists(transient)) {
    write(transient, "");
    console.error("TEMPLATE_REAL_MODEL_TIMEOUT: private.example.invalid"); process.exit(2);
  }
  write(joinPath(expectedRoot, ".current"), "");
  process.exit(0);
}
process.exit(94);`,
	);
	observed.inject(
		"helm",
		`
if [[ ( "$1" == lint || "$1" == template ) && "$*" == *publicationAdminIngress=null* && "$*" == *values-environment.yaml* ]]; then
  printf '%s\\n' "$@" >> ${JSON.stringify(trace)}
fi
`,
	);
	observed.clear();
	seedLedger(h, otherRecord(productionPreflightCutoverBoundary));
	const inputs = { DEPLOY_COMMAND: "deploy", TEST_ORDINARY_APPROVAL: "1" };
	assert.equal(h.run("plan", inputs), 0, h.receipt().error);
	assert.equal(h.receipt().preflight, "required");
	assert.ok(!existsSync(stages));
	const artifact = h.uploadAdministratorPlan();
	const applyInputs = {
		...deployApply,
		...artifact,
		APPROVAL_RESULT: "success",
		PLANNED_REASONS: "active-executions",
		TEST_ORDINARY_APPROVAL: "1",
	};
	assert.equal(
		h.run("apply", { ...applyInputs, APPROVAL_RESULT: "failure" }),
		1,
		h.receipt().error,
	);
	assert.match(h.receipt().error, /DEPLOY_APPROVAL_REQUIRED/u);
	assert.ok(!readFileSync(stages, "utf8").includes('"measure'));
	rmSync(stages);
	const protection = join(
		h.env().RUNNER_TEMP,
		"deploy-executor",
		"preflight-protection.json",
	);
	assert.equal(
		h.run("apply", { ...applyInputs, TEST_PREFLIGHT_REFUSAL: "manifest" }),
		1,
		h.receipt().error,
	);
	assert.match(h.receipt().error, /^DEPLOY_PRODUCTION_RENDER_INPUTS_CHANGED:/u);
	const driftStages = readFileSync(stages, "utf8")
		.trimEnd()
		.split("\n")
		.map(JSON.parse);
	assert.deepEqual(
		driftStages
			.filter((row) => row[1] === driftStages.at(-1)[1])
			.map(([stage]) => stage),
		["template registry", "images", "network"],
	);
	assert.doesNotMatch(
		readFileSync(stages, "utf8"),
		/"approval"|"bootstrap"|"measure/u,
	);
	rmSync(stages);
	rmSync(protection);
	assert.equal(
		h.run("apply", { ...applyInputs, TEST_PREFLIGHT_REFUSAL: "approval" }),
		1,
		h.receipt().error,
	);
	assert.deepEqual(
		h.receipt().steps.find((step) => step.name === "template preflight")
			?.errorCodes,
		["PREFLIGHT_APPROVAL_FIXTURE"],
		`${h.receipt().error}\n${JSON.stringify(h.receipt().steps)}\n${readFileSync(stages, "utf8")}`,
	);
	assert.ok(!readFileSync(stages, "utf8").includes('"bootstrap'));
	rmSync(stages);
	rmSync(trace, { force: true });
	// The fixture shares its runner directory across invocations.
	rmSync(protection);
	assert.equal(h.run("apply", applyInputs), 1, h.receipt().error);
	assert.match(
		h.receipt().error,
		/DEPLOY_PREFLIGHT_ATTEMPT_LIMIT/u,
		gunzipSync(
			Buffer.from(h.logSecret().data["output.log.gz"], "base64"),
		).toString(),
	);
	assert.doesNotMatch(statusPublicOutput(h), /private\.example\.invalid/u);
	assert.ok(
		!h.calls().some((call) => /^deploy\.sh prod preflight/u.test(call)),
		h.calls(),
	);
	assert.deepEqual(
		h
			.receipt()
			.steps.filter((step) =>
				/^(?:retained capacity|template) preflight$/u.test(step.name),
			)
			.map((step) => [step.name, step.exitCode, step.errorCodes]),
		[
			["template preflight", 2, ["TEMPLATE_REAL_MODEL_TIMEOUT"]],
			["template preflight", 0, []],
			["retained capacity preflight", 2, ["PREFLIGHT_ATTEMPT_LIMIT_REACHED"]],
		],
	);
	const byManifest = Map.groupBy(
		readFileSync(stages, "utf8")
			.trimEnd()
			.split("\n")
			.map((line) => JSON.parse(line)),
		([, manifest]) => manifest,
	);
	const measured = [...byManifest.values()].filter((rows) =>
		rows.some(([stage]) => stage.startsWith("measure")),
	);
	assert.deepEqual(
		measured.map((rows) => rows.map(([stage]) => stage)),
		[
			[
				"template registry",
				"images",
				"network",
				"approval",
				"bootstrap",
				"measure current",
			],
			[
				"template registry",
				"images",
				"network",
				"approval",
				"bootstrap",
				"measure current",
			],
			[
				"template registry",
				"images",
				"network",
				"approval",
				"bootstrap",
				"measure retained",
			],
		],
	);
	for (const rows of measured) {
		assert.equal(new Set(rows.map(([, , digest]) => digest)).size, 1);
		assert.ok(
			rows.every(([, path, , mode]) => mode === 0o600 && !existsSync(path)),
		);
	}
	const args = readFileSync(trace, "utf8").trimEnd().split("\n");
	const layers = args
		.filter((_, index) => args[index - 1] === "-f")
		.map((path) => path.split("/").at(-1));
	assert.ok(layers.length >= 24);
	for (let index = 0; index < layers.length; index += 8)
		assert.deepEqual(layers.slice(index, index + 8), [
			"values-environment.yaml",
			"values-generic.yaml",
			"values.json",
			"values-worker.json",
			"values-environment.yaml",
			"values-generic.yaml",
			"values.json",
			"values-worker.json",
		]);
});

test("#5045 production Plan passes the public selected render to cache and preflight", (t) => {
	const h = harness({
		liveVersion: "v1.2.3",
		appSource: { productionRenderer: true },
	});
	t.after(h.cleanup);
	const app = join(h.root, "app-source-fixture/deploy/ack/chart");
	assert.match(
		readFileSync(join(app, "Chart.yaml"), "utf8"),
		/production-values-renderer/u,
	);
	const privateRoot = configureSelectedProductionRender(h);
	const rendered = join(h.root, "selected-registry-manifest");
	const registryDrifts = join(h.root, "selected-registry-drifts");
	const deploy = join(privateRoot, "deploy.sh");
	const original = readFileSync(deploy, "utf8");
	for (const entry of [
		original,
		original.replace(
			"#!/usr/bin/env bash\n",
			"#!/usr/bin/env bash\n# agent-infra-production-values-contract: 1\n",
		),
		original.replace(
			"#!/usr/bin/env bash\n",
			"#!/usr/bin/env bash\n# agent-infra-production-values-contract: 2\n",
		),
	]) {
		writeFileSync(deploy, entry);
		assert.equal(h.run("plan", { DEPLOY_COMMAND: "deploy" }), 1);
		assert.match(
			h.receipt().error,
			/^DEPLOY_PRODUCTION_RENDER_CONTRACT_UNSUPPORTED:/u,
		);
		assert.deepEqual(h.executorCalls(), []);
	}
	writeFileSync(
		deploy,
		original.replace(
			"#!/usr/bin/env bash\n",
			"#!/usr/bin/env bash\n# agent-infra-production-values-contract: 1 verified-copy\n",
		),
	);
	const observed = stubSelectedProductionReads(h, privateRoot);
	const releaseDrift = `
  node -e '
    const fs = require("node:fs");
    const [file, observed] = process.argv.slice(1);
    const bytes = fs.readFileSync(file, "utf8");
    if (process.env.TEST_5045_LINK_RELEASE === "1") {
      fs.writeFileSync(observed, bytes, { mode: 0o600 });
      fs.unlinkSync(file);
      fs.symlinkSync(observed, file);
    } else {
      const release = JSON.parse(bytes);
      release.source.releaseRun++;
      const changed = JSON.stringify(release);
      fs.writeFileSync(file, changed);
      fs.writeFileSync(observed, changed);
    }
  ' "$AGENT_INFRA_RELEASE_FILE" ${JSON.stringify(join(h.root, "apply-drift-release.json"))}
`;
	observed.inject(
		"helm",
		`
if [[ "$AGENT_INFRA_PRODUCTION_PHASE" == apply && "$3" == diff && "$TEST_5045_DRIFT_COMMAND" == diff ]]; then
  ${releaseDrift}
fi`,
	);
	observed.inject(
		"node",
		`
if [[ "$AGENT_INFRA_PRODUCTION_PHASE" == apply && "$1" == */deploy-gate.mjs && "$TEST_5045_DRIFT_COMMAND" == gate ]]; then
  if [[ "$TEST_5045_DRIFT_CHART" == 1 ]]; then printf '# fixture drift\\n' >> "$AGENT_INFRA_CHART_DIR/Chart.yaml"
  else ${releaseDrift}
  fi
fi`,
	);

	const scoped = join(h.baseline, "release-config", defaultSourceSha);
	mkdirSync(join(scoped, "api"), { recursive: true });
	writeFileSync(
		join(scoped, "api/template-validation-codex.json"),
		'{"fixture":"selected"}',
	);

	writeFileSync(
		join(privateRoot, "scripts/standard-template-registry-gate.mjs"),
		registryAdapter(
			`
		const deploymentDirectory = new URL("../", import.meta.url);
		const fixture = process.env.TEST_5045_PREFLIGHT_DRIFT;
		if (fixture === "generic") {
			writeFileSync(new URL("values-generic-chart-prod.yaml", deploymentDirectory), JSON.stringify({ replicas: { api: 3 } }));
		}
		if (fixture === "generic-link") {
			const original = new URL("values-generic-chart-prod.yaml", deploymentDirectory);
			writeFileSync(new URL("fixture-replacement.yaml", deploymentDirectory), JSON.stringify({ replicas: { api: 4 } }));
			unlinkSync(original);
			symlinkSync("fixture-replacement.yaml", original);
		}
		if (fixture === "overlay") {
			const overlayFile = process.env.AGENT_INFRA_PUBLICATION_WORKER_VALUES_FILE;
			const overlay = JSON.parse(readFileSync(overlayFile, "utf8"));
			writeFileSync(overlayFile, JSON.stringify({ ...overlay, replicas: { api: 3 } }));
		}
		if (fixture === "binding") {
			appendFileSync(new URL(".secrets/prod/release-config/${defaultSourceSha}/image-bindings.json", deploymentDirectory), String.fromCharCode(10));
		}
		if (fixture) appendFileSync(${JSON.stringify(registryDrifts)}, fixture + "\\n");
		copyFileSync(process.argv[5], ${JSON.stringify(rendered)});
	`,
			'import { appendFileSync, copyFileSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";',
		),
	);
	const injected = {
		DEPLOY_COMMAND: "deploy",
		AGENT_INFRA_PRODUCTION_VALUES_CONTRACT: "2",
		AGENT_INFRA_PRODUCTION_VALUES_FILE: join(h.root, "unapproved-values"),
		AGENT_INFRA_PRODUCTION_MISSING_VALIDATIONS_FILE: join(
			h.root,
			"unapproved-missing",
		),
		AGENT_INFRA_PRODUCTION_RENDER_INPUT_SHA256: "a".repeat(64),
	};
	assert.equal(
		h.run("plan", { ...injected, TEST_RENDER_CONSUMER_DRIFT: "1" }),
		1,
	);
	assert.match(
		h.receipt().error,
		/^DEPLOY_PRODUCTION_RENDER_ENVIRONMENT_CHANGED:/u,
	);
	assert.deepEqual(h.executorCalls(), []);
	assert.equal(h.run("plan", { ...injected, TEST_RENDER_CHART_DRIFT: "1" }), 1);
	assert.match(h.receipt().error, /^DEPLOY_PRODUCTION_RENDER_APP_CHANGED:/u);
	assert.deepEqual(h.executorCalls(), []);
	const expectedDrifts = ["generic", "overlay", "binding", "generic-link"];
	for (const drift of expectedDrifts) {
		assert.equal(
			h.run("plan", { ...injected, TEST_5045_PREFLIGHT_DRIFT: drift }),
			1,
		);
		assert.match(
			h.receipt().error,
			/^DEPLOY_PRODUCTION_RENDER_INPUTS_CHANGED:/u,
		);
		assert.deepEqual(h.executorCalls(), []);
		assert.doesNotMatch(h.output(), /^apply=/mu);
		if (drift === "generic-link") {
			rmSync(
				join(
					h.root,
					"temp/deploy-executor/helm/agent-infra/values-generic-chart-prod.yaml",
				),
				{ force: true },
			);
		}
	}
	assert.deepEqual(
		readFileSync(registryDrifts, "utf8").trimEnd().split("\n"),
		expectedDrifts,
	);
	// A selected render must reach the Registry gate, then pass only executor-owned files.
	assert.equal(
		h.run("plan", injected),
		0,
		h.stderr() +
			(existsSync(join(h.root, "public-helm-lint"))
				? readFileSync(join(h.root, "public-helm-lint"), "utf8")
				: ""),
	);
	assert(existsSync(rendered));
	assert(
		readFileSync(rendered, "utf8").includes(
			"registry.invalid/prod/platform-worker@sha256:",
		),
	);
	assert(
		!h.executorCalls().some(({ command }) => command === "preflight-manifest"),
	);
	assert.equal(
		JSON.parse(readFileSync(join(h.root, "paired-diff-values.json"), "utf8"))
			.deploymentRelease.source.sha,
		defaultSourceSha,
	);
	assert.equal(
		readFileSync(join(h.root, "paired-diff-missing"), "utf8"),
		"template-validation-claude.json\ntemplate-validation-opencode.json\ntemplate-validation-pi.json",
	);
	const identity = h.output().match(/^release_identity=(.*)$/mu)?.[1];
	assert.ok(identity);
	const apply = {
		...deployApply,
		...h.uploadAdministratorPlan(),
		PLANNED_RELEASE: identity,
	};
	const releaseFile = join(h.root, "temp/deploy-executor/release.json");
	const driftFile = join(h.root, "apply-drift-release.json");
	const writes = () =>
		h
			.kubeCalls()
			.match(
				/--field-manager=secret-baseline|patch secret production-secret-baseline|patch secret production-preflight-results/gu,
			)?.length ?? 0;
	const before = writes();
	for (const [command, link] of [
		["diff", false],
		["gate", false],
		["gate", true],
	]) {
		assert.equal(
			h.run("apply", {
				...apply,
				TEST_5045_DRIFT_COMMAND: command,
				TEST_5045_LINK_RELEASE: link ? "1" : "0",
			}),
			1,
			h.stderr(),
		);
		assert.match(
			h.receipt().error,
			/^DEPLOY_PRODUCTION_RENDER_RELEASE_CHANGED:/u,
		);
		assert.deepEqual(readFileSync(releaseFile), readFileSync(driftFile));
		assert.equal(writes(), before);
		assert(!h.calls().includes("deploy.sh prod deploy"));
		if (link) {
			assert.equal(realpathSync(releaseFile), realpathSync(driftFile));
		}
		rmSync(releaseFile);
		rmSync(driftFile);
	}
	assert.equal(
		h.run("apply", {
			...apply,
			TEST_5045_DRIFT_COMMAND: "gate",
			TEST_5045_DRIFT_CHART: "1",
		}),
		1,
		h.stderr(),
	);
	assert.match(h.receipt().error, /^DEPLOY_PRODUCTION_RENDER_APP_CHANGED:/u);
	const copiedChart = join(
		h.root,
		"temp/deploy-executor/app-chart/deploy/ack/chart/Chart.yaml",
	);
	assert.match(readFileSync(copiedChart, "utf8"), /^# fixture drift$/mu);
	assert.equal(writes(), before);
	assert(
		!h
			.calls()
			.some((call) =>
				/^deploy\.sh prod (?:deploy|preflight|preflight-retained)(?: |$)/u.test(
					call,
				),
			),
	);
	assert.doesNotMatch(
		h.kubeCalls(),
		/(?:create|patch|delete) [^\n]*imagecache/iu,
	);
	for (const [phase, env] of [
		["plan", injected],
		["apply", apply],
	]) {
		for (const drift of ["both", "missing", "release"]) {
			const output = join(h.root, "paired-diff-values.json");
			rmSync(output, { force: true });
			observed.clear();
			assert.equal(
				h.run(phase, { ...env, TEST_5045_CONSUMPTION_DRIFT: drift }),
				1,
			);
			assert.deepEqual(
				h.receipt().steps.find(({ name }) => name === "diff")?.errorCodes,
				["DEPLOY_PRODUCTION_RENDER_INPUTS_CHANGED"],
			);
			assert.equal(h.receipt().changes, undefined);
			assert.equal(writes(), before);
		}
	}
});

test("#5045 production Apply admits only the baseline's verified alias materialization", async (t) => {
	for (const drift of ["none", "outside", "content", "source", "premature"]) {
		await t.test(drift, (subtest) => {
			const h = harness({
				liveVersion: "v1.2.3",
				appSource: { productionRenderer: true },
			});
			subtest.after(h.cleanup);
			const privateRoot = join(h.root, "fixture/agent-infra");
			const lane = join(privateRoot, "environments/prod/lane.json");
			const save = (file, value) => writeFileSync(file, JSON.stringify(value));
			save(lane, {
				...JSON.parse(readFileSync(lane, "utf8")),
				cluster: { kubeSystemUid: "test-cluster" },
				images: {
					pullPrefix: "registry.invalid/prod",
					pullSecret: "fixture-pull",
				},
			});
			save(join(h.baseline, "material/installation.json"), {
				installationId: "33333333-3333-4333-8333-333333333333",
				namespaceUid: "11111111-1111-4111-8111-111111111111",
			});
			copyFileSync(
				join(h.baseline, "material/key"),
				join(h.baseline, "material/alternate"),
			);
			save(join(privateRoot, "values-prod.yaml"), productionChartValues());
			const scopedApi = join(
				h.baseline,
				"release-config",
				defaultSourceSha,
				"api",
			);
			mkdirSync(scopedApi, { recursive: true });
			save(join(scopedApi, "template-validation-codex.json"), {
				fixture: "selected",
			});
			writeFileSync(
				join(privateRoot, "scripts/standard-template-registry-gate.mjs"),
				registryAdapter(),
			);
			const deployment = join(privateRoot, "deploy.sh");
			writeFileSync(
				deployment,
				readFileSync(deployment, "utf8").replace(
					"#!/usr/bin/env bash\n",
					"#!/usr/bin/env bash\n# agent-infra-production-values-contract: 1 verified-copy\n",
				),
			);
			const observed = stubSelectedProductionReads(h, privateRoot);
			stubSelectedProductionWrite(h, privateRoot, observed);
			observed.inject(
				"node",
				`
if [[ "$AGENT_INFRA_PRODUCTION_PHASE" == apply && "$1" == */deploy-gate.mjs ]]; then
  root=$(dirname "$1")/..
  secret="$root/.secrets/prod"
  alias="$secret/config/api/key"
  case "$TEST_5045_ALIAS_DRIFT" in
    outside) ln -s material/key "$secret/unlisted-alias" ;;
    content) printf 'changed' > "$secret/material/key" ;;
    source) rm "$alias"; ln -s ../../material/alternate "$alias" ;;
    premature) cp "$alias" "$alias.copy"; rm "$alias"; mv "$alias.copy" "$alias" ;;
  esac
fi
`,
			);
			assert(lstatSync(join(h.baseline, "config/api/key")).isSymbolicLink());
			assert.equal(
				h.run("plan", { DEPLOY_COMMAND: "deploy" }),
				0,
				h.receipt().error,
			);
			const plan = Object.fromEntries(
				h
					.output()
					.trim()
					.split("\n")
					.map((line) => line.split("=")),
			);
			const k = h.kubeCalls().length;
			const status = h.run("apply", {
				...deployApply,
				...h.uploadAdministratorPlan(),
				PLANNED_RELEASE: plan.release_identity,
				APPROVAL_RESULT: "success",
				PLANNED_REASONS: plan.approval_reasons,
				TEST_5045_ALIAS_DRIFT: drift,
				EXPECT_HISTORY_NAMESPACE: "agent-infra",
			});
			const receipt = h.receipt();
			const writes = h.kubeCalls().slice(k);
			if (drift === "none") {
				assert.equal(status, 0, receipt.error);
				assert(receipt.secretBaseline?.readbackVerified);
				assert.deepEqual(h.verifyReads(), ["capacity"]);
				const alias = join(
					h.root,
					"temp/deploy-executor/helm/agent-infra/.secrets/prod/config/api/key",
				);
				assert(lstatSync(alias).isFile());
				assert.deepEqual(
					readFileSync(alias),
					readFileSync(join(h.baseline, "material/key")),
				);
				assert.equal(
					h.run("plan", { DEPLOY_COMMAND: "verify", CHECK_ADOPTED_KEY: "1" }),
					0,
					h.receipt().error,
				);
				assert(h.verifyReads().includes("capacity"));
			} else {
				assert.equal(status, 1, receipt.error);
				assert.match(
					receipt.error,
					/^DEPLOY_PRODUCTION_RENDER_INPUTS_CHANGED:/u,
				);
				assert.doesNotMatch(
					writes,
					/--field-manager=secret-baseline|patch secret production-preflight-results|(?:create|patch|delete) [^\n]*imagecache/iu,
				);
				assert(
					!h
						.calls()
						.some((call) =>
							/^deploy\.sh prod (?:deploy|preflight|preflight-retained)(?: |$)/u.test(
								call,
							),
						),
				);
			}
		});
	}
});

test("production Apply binds the selected historical caches to its native Plan and rejects inventory drift", (t) => {
	const fixture = productionImageCacheFixture();
	const h = harness({ cachePreparation: fixture });
	t.after(h.cleanup);
	assert.equal(h.run("plan", { DEPLOY_COMMAND: "deploy" }), 0, h.stderr());
	const receipt = h.receipt().imageCachePreparation;
	assert.equal(receipt.mode, "reuse");
	assert.deepEqual(receipt.history, { retained: 1, notPrewarmed: 0 });
	assert.deepEqual(receipt.manifest, {
		added: 4,
		removed: 4,
		changed: 0,
		unchanged: 5,
	});
	const output = Object.fromEntries(
		h
			.output()
			.trim()
			.split("\n")
			.map((line) => line.split("=")),
	);
	const apply = {
		...deployApply,
		...h.uploadAdministratorPlan(),
		PLANNED_RELEASE: output.release_identity,
	};
	h.setCacheInventory({ ...fixture.inventory, items: [] });
	assert.equal(h.run("apply", apply), 1);
	assert.match(h.receipt().error, /DEPLOY_IMAGE_CACHE_PLAN_MOVED/u);
	assertFailureStage(h, "DEPLOY_STAGE_IMAGE_CACHE");
	assert(!h.calls().includes("deploy.sh prod deploy"));
	h.setCacheInventory(fixture.inventory);
	const candidateFile = join(h.root, "imagecache-candidate.json");
	writeFileSync(
		candidateFile,
		JSON.stringify({
			...fixture.candidate,
			imageCaches: { ...fixture.candidate.imageCaches, enabled: false },
		}),
	);
	assert.equal(h.run("apply", apply), 1);
	assert.match(h.receipt().error, /DEPLOY_IMAGE_CACHE_PLAN_MOVED/u);
	assertFailureStage(h, "DEPLOY_STAGE_IMAGE_CACHE");
	assert(!h.calls().includes("deploy.sh prod deploy"));
	writeFileSync(candidateFile, JSON.stringify(fixture.candidate));

	assert.equal(
		h.run("plan", { DEPLOY_COMMAND: "diff", CACHE_INVENTORY_UNREADABLE: "1" }),
		0,
		h.stderr(),
	);
	assert.deepEqual(h.receipt().imageCachePreparation, {
		baseRevision: 112,
		mode: "unknown",
		history: "unknown",
		manifest: { added: 5, removed: 5, changed: 0, unchanged: 4 },
	});
	assert.equal(
		h.run("plan", {
			DEPLOY_COMMAND: "deploy",
			CACHE_INVENTORY_UNREADABLE: "1",
		}),
		0,
		h.stderr(),
	);
	const fallbackPlan = h.receipt().imageCachePreparation;
	assert.equal(fallbackPlan.mode, "unknown");
	const fallbackOutputs = Object.fromEntries(
		h
			.output()
			.trim()
			.split("\n")
			.map((line) => line.split("=")),
	);
	const fallbackApply = {
		...deployApply,
		...h.uploadAdministratorPlan(),
		PLANNED_RELEASE: fallbackOutputs.release_identity,
	};
	for (const unreadable of ["1", "0"]) {
		h.setCacheInventory(fixture.inventory);
		assert.equal(
			h.run("apply", {
				...fallbackApply,
				CACHE_INVENTORY_UNREADABLE: unreadable,
			}),
			0,
		);
		assert.deepEqual(h.receipt().imageCachePreparation, fallbackPlan);
		assert(h.calls().includes("deploy.sh prod deploy"));
	}

	assert.doesNotMatch(
		h.stdout() + h.stderr() + h.summary() + JSON.stringify(h.receipt()),
		/rejected-private-registry-host|registry.example.test/u,
	);
});

test("production Plan reports exact legacy ImageCache changes without live inventory", (t) => {
	const fixture = productionImageCacheFixture();
	const h = harness({ cachePreparation: { ...fixture, legacyChart: true } });
	t.after(h.cleanup);
	assert.equal(h.run("plan", { DEPLOY_COMMAND: "diff" }), 0, h.stderr());
	assert.deepEqual(h.receipt().imageCachePreparation, {
		baseRevision: 112,
		mode: "legacy",
		history: "unknown",
		manifest: { added: 5, removed: 5, changed: 0, unchanged: 4 },
	});
	assert.doesNotMatch(h.kubeCalls(), /get --raw .*imagecaches/u);
});

test("production Plan reports all previous ImageCaches removed when the candidate disables them", (t) => {
	const fixture = productionImageCacheFixture();
	fixture.candidate.imageCaches.enabled = false;
	const h = harness({ cachePreparation: fixture });
	t.after(h.cleanup);
	assert.equal(h.run("plan", { DEPLOY_COMMAND: "deploy" }), 0, h.stderr());
	assert.deepEqual(h.receipt().imageCachePreparation, {
		baseRevision: 112,
		mode: "inactive",
		history: "unknown",
		manifest: { added: 0, removed: 9, changed: 0, unchanged: 0 },
	});
	assert.doesNotMatch(h.kubeCalls(), /get --raw .*imagecaches/u);
});
test("#5785 recovery refuses an unadopted results cache entry when r176 still matches", (t) => {
	const originalSource = "9bd93116ca254e8368b7b343166cfc07552f4eb5";
	const adopted = sessionHistorySnapshot("eci", {
		appSource: originalSource,
		version: "v0.1.27",
		releaseRun: 49096863855,
		retainBoth: false,
	});
	const source = "c".repeat(40);
	const candidate = sessionHistorySnapshot("eci", {
		appSource: source,
		version: "v0.9.58",
		releaseRun: 49729900001,
		retainBoth: false,
	});
	const h = harness({
		baselineFixture: true,
		adoptionReadback: true,
		sdkRolloutReadback: true,
		selectedRelease: candidate.values.deploymentRelease,
		liveVersion: "v0.1.27",
		bridgeMeasurement: adopted,
		historyManifest: adopted.manifest,
		rollbackHistory: {
			175: { ...adopted, status: "superseded" },
			176: { ...adopted, status: "deployed" },
		},
	});
	t.after(h.cleanup);
	const [archive] = unpack(adopted.values.deploymentPreflightResults);
	// Same installed revision, archive and mounted bytes. The separate mutable
	// store carries an exact candidate key that was never adopted by Helm.
	const unadopted = { ...archive, source };
	const cache = gzipSync(JSON.stringify([archive, unadopted])).toString(
		"base64",
	);
	writeFileSync(
		join(h.root, "cache.json"),
		JSON.stringify({
			metadata: { resourceVersion: "400" },
			data: { "results.gz": cache },
		}),
	);
	h.run("plan", {
		DEPLOY_COMMAND: "deploy",
		DEPLOY_VERSION: "v0.9.58",
		DEPLOY_BASELINE_CONFIRMATION:
			"49729900001:c11111111111111111111111111111111:cn-hangzhou:" + source,
	});
	assert.equal(h.receipt().revisionBefore, 176, h.receipt().error);
	assert.notEqual(h.receipt().preflight, "reuse", h.receipt().error);
});

test("#5785 same-source Daily already converged without starting Plan", (t) =>
	protectHistoricalBaselineThroughCli(t, { sameSource: true }));

test("#5785 protected CLI rejects a measured origin with replaced identity and approval", (t) =>
	protectHistoricalBaselineThroughCli(t, { measurementOriginDrift: true }));
