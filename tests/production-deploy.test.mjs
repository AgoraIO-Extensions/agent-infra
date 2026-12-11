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
	chmodSync,
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { brotliCompressSync, gunzipSync, gzipSync } from "node:zlib";
import { parseAllDocuments } from "yaml";
import { execCredential } from "../deploy/ack/github-oidc-credential.ts";
import { measurementTupleKey } from "../deploy/ack/preflight-attempts.ts";
import {
	pack,
	preflightCapacityInputSha256,
} from "../deploy/ack/preflight-results.ts";
import {
	acceptOutcome,
	admissionError,
	commands,
	deploymentRepositoryLayout,
	diffChanges,
	dispatchOnProtectedMain,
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
	usesAppExecutor,
	usesProductionWriteQueue,
} from "../deploy/ack/production-deploy.ts";
import {
	preflightRuntimePodHash,
	protectedRuntimeAuthorization,
	templatePreflightExpectedReply,
} from "../deploy/ack/production-template-measurement.ts";
import { templateReleaseBytes } from "../deploy/ack/retained-template-releases.ts";
import {
	baselineFiles,
	restoreSecretBaseline,
	syncSecretBaseline,
} from "../deploy/ack/secret-baseline.ts";
import { sdkSessionRecoveryMeasurement } from "../deploy/ack/session-compute-recovery.ts";
import { capacityLayoutSha256 } from "../deploy/ack/template-preflight-capacity.ts";
import { adoptTemplateValidationV2 } from "../packages/model-catalog/dist/index.mjs";
import {
	piContainerResources,
	workloadResourceConfigurationHashV1,
} from "../packages/platform-core/src/workload-resource-configuration.ts";

import {
	closedSenderFixture,
	currentClosedSenderSource,
	legacyClosedSenderSource,
} from "./support/closed-preflight-sender.mjs";
import {
	createRecoveryFixture,
	recoveryReference,
} from "./support/production-publication-recovery.mjs";

const deployScript = fileURLToPath(
	new URL("../deploy/ack/production-deploy.ts", import.meta.url),
);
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
							boundaryRef: "fixture-cutover",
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
	for (const env of [
		{ DEPLOY_COMMAND: "cutover" },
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

test("administrator preparation is a fixed deploy purpose without target overrides", () => {
	assert.deepEqual(
		parseInputs({
			DEPLOY_COMMAND: "deploy",
			DEPLOY_PUBLICATION_PREPARE: "true",
		}),
		{ command: "deploy", publicationPrepare: true },
	);
	for (const env of [
		{ DEPLOY_COMMAND: "deploy", DEPLOY_PUBLICATION_PREPARE: "--no-hooks" },
		{ DEPLOY_COMMAND: "verify", DEPLOY_PUBLICATION_PREPARE: "true" },
		{
			DEPLOY_COMMAND: "deploy",
			DEPLOY_PUBLICATION_PREPARE: "true",
			DEPLOY_RESUME: "47475325383/1",
		},
		{
			DEPLOY_COMMAND: "deploy",
			DEPLOY_PUBLICATION_PREPARE: "true",
			DEPLOY_VERSION: "v0.1.22",
		},
		{
			DEPLOY_COMMAND: "deploy",
			DEPLOY_PUBLICATION_PREPARE: "true",
			DEPLOY_HELM_COMMIT: helmSha,
		},
	])
		assert.throws(() => parseInputs(env), /DEPLOY_INPUT_INVALID/u);
});

test("forward publication is a fixed deploy purpose mutually exclusive with all other inputs", () => {
	const forward = {
		DEPLOY_COMMAND: "deploy",
		DEPLOY_PUBLICATION_FORWARD: "true",
	};
	assert.deepEqual(parseInputs(forward), {
		command: "deploy",
		publicationForward: true,
	});
	for (const overrides of [
		{ DEPLOY_COMMAND: "verify" },
		{ DEPLOY_PUBLICATION_FORWARD: "--no-hooks" },
		{ DEPLOY_PUBLICATION_PREPARE: "true" },
		{ DEPLOY_RESUME: "47475325383/1" },
		{ DEPLOY_VERSION: "v0.1.22" },
		{ DEPLOY_HELM_COMMIT: helmSha },
		{ DEPLOY_REVISION: "166" },
	])
		assert.throws(
			() => parseInputs({ ...forward, ...overrides }),
			/DEPLOY_INPUT_INVALID/u,
		);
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

function harness({
	main: remoteMain = helmSha,
	gateReasons = [],
	missingImage = false,
	publication = true,
	settled = true,
	liveVersion,
	staleApi = false,
	legacy = false,
	historyReadable = true,
	helmHistoryNamespace,
	installed = true,
	contract = true,
	promotionTag,
	acceptance = false,
	acceptExit = 0,
	acceptRevision = 112,
	postAcceptRevision,
	standardTemplateRegistry = false,
	forwardCodexDigest,
	networkEvidence,
	rollbackEvidence,
	rollbackHistory,
	rollbackReadback,
	platformSessionAdmission = [],
	bridgeMeasurement,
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
	outsideLayout = [],
	publicationRecovery = false,
	publicationAdministrator = false,
	publicationForward = false,
	evaluationStaged = false,
	retirementSource = executorSha,
	executorAncestry = "ahead",
	retirementFixture,
	imageBindings = true,
	omitPublishedImage,
	appExecutor = false,
	sourceAncestry = "ahead",
} = {}) {
	const root = mkdtempSync(join(tmpdir(), "production-deploy-"));
	const bin = join(root, "bin");
	const temp = join(root, "temp");
	const fixture = join(root, "fixture");
	mkdirSync(bin);
	mkdirSync(temp);
	const workspace = join(root, "executor-source");
	mkdirSync(join(workspace, "deploy", "ack"), { recursive: true });
	const yaml = join(root, "package");
	mkdirSync(yaml);
	writeFileSync(
		join(yaml, "package.json"),
		'{"name":"yaml","version":"2.8.3"}',
	);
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
	// #5442: the selected App source carries its own executor, built like the formalHelm tree.
	// The git stub copies it only into the dispatch executor's App checkout.
	const appFixture = join(root, "app-executor-fixture");
	if (appExecutor) {
		const ack = join(appFixture, "deploy", "ack");
		mkdirSync(ack, { recursive: true });
		const ackSource = dirname(deployScript);
		for (const file of readdirSync(ackSource)) {
			const original = join(ackSource, file);
			if (
				[
					"production-deploy.ts",
					"source-checkout.ts",
					"github-oidc-credential.ts",
					"app-executor.json",
				].includes(file)
			)
				copyFileSync(original, join(ack, file));
			else if (file !== "fetch-deploy-tool.sh")
				symlinkSync(original, join(ack, file));
		}
		writeFileSync(
			join(ack, "fetch-deploy-tool.sh"),
			[
				"fetch() {",
				'  [[ "$1" == https://registry.npmmirror.com/yaml/-/yaml-2.8.3.tgz ]] || return 1',
				`  tar -czf "$3" -C ${JSON.stringify(root)} package`,
				"}",
			].join("\n"),
		);
		symlinkSync(
			join(ackSource, "../release"),
			join(appFixture, "deploy", "release"),
		);
	}
	mkdirSync(join(fixture, "agent-infra", "environments", "prod"), {
		recursive: true,
	});
	writeFileSync(
		join(fixture, "agent-infra", "environments", "prod", "lane.json"),
		JSON.stringify({
			release: "agent-infra",
			namespace: "agent-infra",
			helmHistoryNamespace,
			source: { sha: sourceSha },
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
	}
	const baseline = join(fixture, "agent-infra/.secrets/prod");
	mkdirSync(join(baseline, "material"), { recursive: true });
	writeFileSync(join(baseline, "material/key"), syntheticSecret);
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
	mkdirSync(join(lane, "scripts"), { recursive: true });
	writeFileSync(
		join(lane, "scripts", "template-preflight.mjs"),
		`
import { appendFileSync, existsSync, readFileSync } from "node:fs";
if (process.env.GITHUB_SHA === "${legacyClosedSenderSource}" && existsSync(new URL("../environments/prod/template-preflight-cutover.json", import.meta.url))) {
  console.error("template-preflight: PREFLIGHT_PRODUCTION_TOOL_REQUIRED");
  process.exit(2);
}
const files = ${JSON.stringify(files)};
if (process.env.CHECK_SESSION_RECOVERY_VERIFY === "1" &&
    (process.env.AGENT_INFRA_NETWORKPOLICY_SOURCE_TREE !== "${executorTree}" ||
     !existsSync(process.env.GITHUB_WORKSPACE + "/node_modules/yaml/package.json"))) process.exit(7);
if (process.env.CHECK_ACS_PREFLIGHT_RUNTIME === "1" &&
    !existsSync(process.env.AGENT_INFRA_SOURCE_WORKTREE + "/packages/agent-runtime/dist/index.mjs")) process.exit(8);
if (${Boolean(bridgeMeasured)}) {
  const bridgeFiles = ${JSON.stringify(bridgeFiles || {})};
  const root = new URL("../.secrets/prod/", import.meta.url);
  const measured = ${JSON.stringify(bridgeMeasured?.files ?? {})};
  const matches = name => existsSync(new URL(bridgeFiles[name], root)) &&
    readFileSync(new URL(bridgeFiles[name], root)).toString("base64") === measured[name];
  const current = matches("api/template-validation-codex.json");
  const retained = matches("worker/execution-capacity-profiles.json");
  console.log(JSON.stringify({sameInstallation:true,current,
    retained, capacityInputSha256:${JSON.stringify(bridgeMeasured?.capacity ?? "")},
    codexOnly:true, releaseScoped:false, files:bridgeFiles, protectedToolProtocolVersion:1,
    measurementTuples: (${bridgeSelectsAcs} ? current : retained) ? [] : [${JSON.stringify(freshMeasurement)}]}));
  process.exit(0);
}
if (process.env.CHECK_HISTORIC_SETTINGS === "1") {
	if (readFileSync(new URL("../environments/prod/template-preflight.json",import.meta.url),"utf8") !== "adopted settings") process.exit(6);
	JSON.parse(readFileSync(new URL("../.secrets/prod/config/worker/execution-capacity-profiles.json",import.meta.url),"utf8"));
}
if (process.env.CHECK_INSTALLATION_JSON === "1") JSON.parse(readFileSync(new URL("../.secrets/prod/material/installation.json",import.meta.url), "utf8"));
const currentTargets = ${JSON.stringify(projectionGroups.current)};
const retainedTargets = ${JSON.stringify(projectionGroups.retained)};
const modelFixture = ${projectionRetainedMisses !== undefined};
const root = new URL("../", import.meta.url);
const retainedMissingCount = existsSync(new URL(".retained", root)) ? 0 : ${projectionRetainedMisses ?? 0};
const forceCurrent = process.env.AGENT_INFRA_PREFLIGHT_FORCE_CURRENT ?? "";
const forceRetained = process.env.AGENT_INFRA_PREFLIGHT_FORCE_RETAINED ?? "";
const complete = Object.values(files).every(file => existsSync(new URL("../.secrets/prod/"+file,import.meta.url)));
const validation = complete && readFileSync(new URL("../.secrets/prod/config/api/template-validation-codex.json",import.meta.url),"utf8");
const current = process.env.RECOVERY_FIXTURE ? complete && Boolean(JSON.parse(validation).candidate) : ${measuredValidation ? `validation === ${JSON.stringify(measuredValidation)}` : `(${preflightReady} || existsSync(new URL("../.current", import.meta.url))) && validation === "{}"`};
const retained = modelFixture ? retainedMissingCount === 0 : ${
			measuredValidation
				? `complete && readFileSync(new URL("../.secrets/prod/config/worker/execution-capacity-profiles.json",import.meta.url),"utf8") === ${JSON.stringify(measuredValidation)}`
				: `${retainedReady} || existsSync(new URL("../.retained", import.meta.url))`
		};
const measurementTuples = modelFixture ? [
  ...(current && forceCurrent !== "1" ? [] : currentTargets),
  ...(forceRetained === "1" ? retainedTargets : retainedTargets.slice(retainedTargets.length - retainedMissingCount)),
] : process.env.ORIGINAL_PREFLIGHT_TUPLES ? JSON.parse(process.env.ORIGINAL_PREFLIGHT_TUPLES) : ${JSON.stringify([fixtureMeasurementTuple])};
const status = { sameInstallation: ${sameInstallation} || existsSync(new URL(".current", root)), current, retained,
  capacityInputSha256: "${preflightCapacityInputSha256(Buffer.from(capacity), acsSession ? { agent: "eci", session: "acs" } : undefined)}", ...(${acsSession} && {codexOnly:true}), releaseScoped: false, files,
  protectedToolProtocolVersion: 1, measurementTuples };
if (modelFixture) {
  const [envArg, lane, operation, renderedArg, rendered] = process.argv.slice(2);
  if (envArg !== "--env" || lane !== "prod" || operation !== "--cache-status" || renderedArg !== "--rendered" || !existsSync(rendered)) process.exit(7);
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
	const manifests = releaseManifests();
	if (forwardCodexDigest)
		manifests["templates-amd64"].images.codex.digest = forwardCodexDigest;
	const current = {
		source: {
			sha: sourceSha,
			repository: "AgoraIO-Extensions/agent-infra",
			releaseRun: 123,
			attempt: 1,
		},
		manifests,
		...(liveVersion ? { version: liveVersion } : {}),
	};
	const recovery =
		publicationRecovery || publicationAdministrator || publicationForward
			? createRecoveryFixture({
					root,
					baseline,
					current,
					liveConfiguration,
					clusterBaseline,
					helmCommit: remoteMain,
					executor: executorSha,
					administrator: publicationAdministrator || publicationForward,
				})
			: undefined;
	mkdirSync(join(fixture, "agent-infra", "releases"), { recursive: true });
	for (const [name, manifest] of Object.entries(manifests))
		writeFileSync(
			join(fixture, "agent-infra", "releases", `${name}.json`),
			JSON.stringify(manifest),
		);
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
	if (rollbackReadback) {
		for (const doc of parseAllDocuments(rollbackHistory[111].manifest)) {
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
			writeFileSync(
				join(
					root,
					`${resource.kind.toLowerCase()}-${resource.metadata.name}.json`,
				),
				JSON.stringify(resource),
			);
		}
	}
	let executable = deployScript;
	if (formalHelm) {
		const ack = join(workspace, "deploy/ack");
		for (const file of readdirSync(dirname(deployScript)).filter((file) =>
			file.endsWith(".ts"),
		)) {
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
				"standard-template-registry-gate": "",
				"image-registry": `import {writeFileSync} from "node:fs"; writeFileSync(process.env.AGENT_INFRA_IMAGE_CHECK_OUTPUT, ${JSON.stringify(JSON.stringify(imageCheck(missingImage)))});`,
			}))
				writeFileSync(join(lane, "scripts", `${name}.mjs`), source);
		}
	}
	if (historyManifest !== undefined)
		writeFileSync(renderedHistory, historyManifest);
	const calls = join(root, "calls");
	writeFileSync(calls, "");
	const executorCalls = join(root, "executor-calls");
	writeFileSync(executorCalls, "");
	writeFileSync(
		join(fixture, "agent-infra", "deploy.sh"),
		`#!/usr/bin/env bash
set -e
printf '%s %s %s %s\\n' "$2" "$GITHUB_SHA" "$GITHUB_WORKSPACE" "$AGENT_INFRA_CHART_DIR" >> ${JSON.stringify(executorCalls)}
if [[ -n "$AGENT_INFRA_EVALUATION_RENDERER_MODULE" && "$EVAL_IGNORE_RENDERER" != 1 ]]; then
  case "$2" in
    preflight-manifest) node "$(dirname "$0")/scripts/render-evaluation.mjs" "$3"; exit ;;
    diff|deploy|gate|preflight|preflight-retained) node "$(dirname "$0")/scripts/render-evaluation.mjs" - ;;
  esac
fi
if [[ "$2" == preflight-manifest || "$2" == diff ]] && [[ -x "$(dirname "$0")/render-deploy.sh" ]]; then
  exec "$(dirname "$0")/render-deploy.sh" "$@"
fi
if [[ "$2" == preflight-manifest && -n "$MANIFEST_DIAGNOSTIC" ]]; then echo "$MANIFEST_DIAGNOSTIC" >&2; exit 8; fi
if [[ "$2" == preflight-manifest ]]; then
  ${
		formalHelm
			? `helm template agent-infra "$AGENT_INFRA_CHART_DIR" -n "$AGENT_INFRA_HELM_HISTORY_NAMESPACE" --set-json 'publicationAdminIngress=null' > "$3"`
			: `if [[ -f ${JSON.stringify(renderedHistory)} ]]; then cat ${JSON.stringify(renderedHistory)} > "$3"; else echo 'fixture worker manifest' > "$3"; fi`
	}
  exit 0
fi
if [[ "$2" == deploy && "${Boolean(bridgeMeasured)}" == false && -f ${JSON.stringify(renderedHistory)} && ! -f ${JSON.stringify(historyConfigMap)} ]]; then exit 13; fi
echo "deploy.sh $*" >> ${JSON.stringify(calls)}
if [[ "$2" == gate && "$EVAL_DRIFT_AT_GATE" == 1 ]]; then touch ${JSON.stringify(join(root, "evaluation-drift"))}; fi
if [[ "${projectionRetainedMisses !== undefined}" == true ]]; then
  node -e 'const fs=require("node:fs"),[path,command]=process.argv.slice(1);
    fs.appendFileSync(path, JSON.stringify({command,forceCurrent:process.env.AGENT_INFRA_PREFLIGHT_FORCE_CURRENT??"",
      forceRetained:process.env.AGENT_INFRA_PREFLIGHT_FORCE_RETAINED??""})+"\\n");' ${JSON.stringify(join(root, "projection-events"))} "$2"
fi
if [[ "$2" == gate || "$2" == rollback || "$2" == deploy ]]; then
  node -e 'const fs=require("node:fs"),e=process.env;
    const receipt=p=>p && {bytes:fs.readFileSync(p,"utf8"),mode:fs.statSync(p).mode & 0o777,path:p};
    fs.appendFileSync(process.argv[1], JSON.stringify({command:process.argv[2],tree:e.AGENT_INFRA_NETWORKPOLICY_SOURCE_TREE,
      chartDir:e.AGENT_INFRA_CHART_DIR,releaseFile:e.AGENT_INFRA_RELEASE_FILE,
      publicationWorkerValues:receipt(e.AGENT_INFRA_PUBLICATION_WORKER_VALUES_FILE),
      workspace:e.GITHUB_WORKSPACE,revisions:receipt(e.AGENT_INFRA_NETWORKPOLICY_RELEASE_REVISIONS),evidence:receipt(e.AGENT_INFRA_NETWORKPOLICY_EVIDENCE_FILE),
      rollbackEvidence:receipt(e.AGENT_INFRA_NETWORKPOLICY_ROLLBACK_EVIDENCE_FILE),enforcerConfig:receipt(e.AGENT_INFRA_NETWORKPOLICY_ENFORCER_CONFIG_FILE)})+"\\n");' ${JSON.stringify(join(root, "network-inputs"))} "$2"
fi
if [[ -n "\${EXPECT_HISTORY_NAMESPACE:-}" ]]; then
  [[ "\${AGENT_INFRA_HELM_HISTORY_NAMESPACE:-}" == "$EXPECT_HISTORY_NAMESPACE" ]] || exit 15
fi
echo "pod agent-infra-api-1 10.0.1.2 cn-hangzhou.10.0.1.219"
if [[ "$2" == rollback && "$4" != --check ]]; then test "$AGENT_INFRA_ROLLBACK_FROM" = ${rollbackFrom} || exit 7; fi
if [[ "$2" == rollback ]]; then test -d "$AGENT_INFRA_SOURCE_WORKTREE" && test "$AGENT_INFRA_NETWORKPOLICY_SOURCE_TREE" = "${executorTree}"; fi
if [[ "$2" == rollback && "$4" != --check && "${Boolean(rollbackReadback)}" == true ]]; then
  cp ${JSON.stringify(root)}/manifest-"$3".yaml ${JSON.stringify(root)}/manifest-${restoredRevision}.yaml
  cp ${JSON.stringify(root)}/values-"$3".json ${JSON.stringify(root)}/values-${restoredRevision}.json
  touch ${JSON.stringify(restored)}
fi
if [[ "$2" == gate ]]; then
  if [[ -n "\${GATE_FAILURE_OUTPUT:-}" ]]; then printf '%s\n' "$GATE_FAILURE_OUTPUT" >&2; exit 1; fi
  if [[ "$3" != --preflight-pending && "\${TEMPLATE_PUBLICATION_UNPREPARED:-}" == 1 ]]; then
    echo 'template publication must be prepared before the catalog switch'; exit 1
  fi
  printf '%s' '${JSON.stringify({ kind: "agent-infra-deploy-gate", currentRevision: installed ? 112 : null, approvalReasons: gateReasons, rolls: ["api"], activeExecutions: 0, migrations: { platform: { pending: 0, databaseAhead: false }, directory: { pending: 0, databaseAhead: false } } })}' > "\${@: -1}"
  if [[ "\${MOVE_AFTER_GATE_HISTORY:-}" == 1 ]]; then touch ${JSON.stringify(join(root, "revision-moved"))}; fi
  if [[ "\${REMOVE_BASELINE_DURING_GATE:-}" == 1 ]]; then rm -f ${JSON.stringify(clusterBaseline)}; fi
  if [[ "\${REVISION_DURING_GATE:-}" == 1 ]]; then
    node -e 'const f=require("node:fs"),p=process.argv[1],r=JSON.parse(f.readFileSync(p));r.currentRevision=113; f.writeFileSync(p,JSON.stringify(r));' "\${@: -1}"
  fi
  if [[ -f ${JSON.stringify(join(root, "new-execution"))} ]]; then
    node -e 'const fs=require("node:fs"),p=process.argv[1],r=JSON.parse(fs.readFileSync(p));r.activeExecutions=1;r.approvalReasons.push("active-executions");fs.writeFileSync(p,JSON.stringify(r));' "\${@: -1}"
  fi
fi
if [[ "$2" == preflight || "$2" == preflight-retained ]]; then
  test -s "$AGENT_INFRA_RELAY_KEY_FILE" || exit 9
  test ! -L "$(dirname "$0")/.secrets/prod/config/api/key" || exit 7
  if [[ "$2" == preflight && -n "\${PREFLIGHT_DIAGNOSTIC:-}" ]]; then printf '%s\n' "$PREFLIGHT_DIAGNOSTIC" >&2; exit 2; fi
  ${measurementFails ? "exit 8" : ":"}
  ${revisionChangesDuringMeasurement ? `touch ${JSON.stringify(join(root, "revision-moved"))}` : ":"}
  if [[ "$2" == preflight && "\${EXECUTION_DURING_MEASUREMENT:-}" == 1 ]]; then touch ${JSON.stringify(join(root, "new-execution"))}; fi
  if [[ "$2" == preflight ]]; then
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
    if [[ "${Boolean(bridgeMeasured)}" == true ]]; then cp -R ${JSON.stringify(bridgeSource)}/. "$(dirname "$0")/.secrets/prod/"; fi
    ${measuredValidation ? `printf '%s' '${measuredValidation}' > "$(dirname "$0")/.secrets/prod/config/worker/execution-capacity-profiles.json"` : ":"}
    touch "$(dirname "$0")/.retained"
  fi
  node --input-type=module -e 'import {readFileSync,writeFileSync,mkdirSync,existsSync} from "node:fs";
    import {dirname,join} from "node:path"; import {gzipSync} from "node:zlib";
    import {measurementTupleKey} from ${JSON.stringify(new URL("../deploy/ack/preflight-attempts.ts", import.meta.url).href)};
    import {readProductionPreflightProtection} from ${JSON.stringify(new URL("../deploy/ack/production-template-measurement.ts", import.meta.url).href)};
    const [path,cache,command]=process.argv.slice(1);const {proof}=await readProductionPreflightProtection();
    const retained=${JSON.stringify(projectionGroups.retained)};
    const tuples=${projectionRetainedMisses !== undefined} ? command === "preflight" ? ${JSON.stringify(projectionGroups.current)}
      : process.env.AGENT_INFRA_PREFLIGHT_FORCE_RETAINED === "1" ? retained : retained.slice(retained.length - ${projectionRetainedMisses ?? 0})
      : [${JSON.stringify(freshMeasurement)}];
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
    const capacity=${JSON.stringify(bridgeCapacity?.encoded ?? null)} ?? value;
    for (const [index,tuple] of tuples.entries()) {
    const key=keys[index];
    const attempt={reservationRef:"fixture-reservation",origin:{run:proof.run,attempt:proof.attempt,planSha256:proof.planSha256,
      approvalRef:proof.approvalRef,principalRef:"direct-oidc",authorizationRevision:proof.authorizationRevision,validationId:"fixture-validation",evidenceRef:"fixture-evidence"},
      submission:{ref:"fixture-submission",actual:{podUid:"fixture-pod",validationSessionId:"fixture-session",operationId:"fixture-validation",requestDigest:"1".repeat(64)},
      accepted:{hostSessionRef:"fixture-host",evidenceSha256:"2".repeat(64)},evidence:{candidate:value,model:value,validation:value,capacity,ownership:value},cleanup:value}};
    records[key]={legacy:{boundaryRef:"fixture-cutover",evidenceSha256:"3".repeat(64),outcome:"no-prior-attempt"},attempt};
    writeFileSync(join(notes,key+".json"),JSON.stringify({tuple,submissionRef:"fixture-submission"}));
    }
    secret.data["measurement-attempts.v1.gz"]=gzipSync(JSON.stringify({schemaVersion:1,records})).toString("base64");
    writeFileSync(cache,JSON.stringify(secret));' "$AGENT_INFRA_PREFLIGHT_PROTECTION_FILE" ${JSON.stringify(join(root, "cache.json"))} "$2" || exit 9
fi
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
  cp "$(dirname "$0")/environments/prod/lane.json" ${JSON.stringify(join(root, "deployed-lane"))}
  cp "$(dirname "$0")/environments/prod/template-preflight.json" ${JSON.stringify(join(root, "deployed-settings"))}
  cat "$AGENT_INFRA_DEPLOY_APPROVAL_FILE" > ${JSON.stringify(join(root, "private-approval.json"))}
  test ! -L "$(dirname "$0")/.secrets/prod/config/api/key" || exit 7; cp "$AGENT_INFRA_PREFLIGHT_ARCHIVE_FILE" ${JSON.stringify(join(root, "current-archive"))}; cp "$AGENT_INFRA_RELEASE_FILE" ${JSON.stringify(join(root, "applied-release.json"))}; fi
if [[ "$2" == diff ]]; then
  if [[ -f ${JSON.stringify(renderedHistory)} ]]; then
    helm template agent-infra "$AGENT_INFRA_CHART_DIR" -n "$AGENT_INFRA_HELM_HISTORY_NAMESPACE" >/dev/null
  fi
  echo "agent-infra, agent-infra-api, Deployment (apps) has changed:"
fi
if [[ "$2" == verify && "$LOSE_FINAL_HISTORY" == 1 ]]; then touch "$RUNNER_TEMP/verify-failed"; exit 1; fi
if [[ "$2" == verify && "${Boolean(bridgeMeasured)}" == true && "$CHECK_ACS_PREFLIGHT_RUNTIME" == 1 ]]; then
  test -f "$AGENT_INFRA_SOURCE_WORKTREE/packages/agent-runtime/dist/index.mjs" || exit 8
fi
if [[ "$2" == verify && "\${CHECK_ADOPTED_KEY:-}" == 1 ]]; then
  node -e 'const f=require("node:fs"),c=require("node:crypto");process.exit(c.createHash("sha256").update(f.readFileSync(process.argv[1])).digest("hex")===process.argv[2]?0:1)' "$(dirname "$0")/.secrets/prod/material/key" "${createHash("sha256").update(syntheticSecret).digest("hex")}"
  test ! -e "$(dirname "$0")/.secrets/prod/material/checkout-only" || exit 1
fi
if [[ "$2" == accept ]]; then
  test "$3" = "--task-api" && test -s "$AGENT_INFRA_TASK_ACCEPTANCE_FILE" || exit 9
  if [[ -n "\${SIGNAL_TEST_MARKER:-}" ]]; then
    exec node -e 'const fs=require("node:fs"),p=process.env.SIGNAL_TEST_MARKER; process.on("SIGINT",()=>{fs.writeFileSync(p+".received","cleaned");process.exit(1)}); fs.writeFileSync(p,"ready");setInterval(()=>{},1000)'
  fi
  [[ -d "$AGENT_INFRA_SOURCE_WORKTREE" ]] || exit 2
  test "$AGENT_INFRA_ACCEPTANCE_REVISION" = "112"
  node -e 'const f=require("node:fs"),r=JSON.parse(f.readFileSync(process.env.AGENT_INFRA_RELEASE_FILE)); const template={passed:true,persistedReply:true,releaseImage:true,modelCompleted:true};
    f.writeFileSync(process.argv[1],JSON.stringify({kind:"agent-infra-hosted-task-accept",version:r.version??null,sourceSha:r.source.sha,revision:${acceptRevision},
    run:"42",attempt:"1",passed:true,subjectCount:1,primarySubjectVerified:true,oidcReceiptSha256:"a".repeat(64),templates:Object.fromEntries(["codex","claude","opencode","pi"].map(id=>[id,template]))}));' ${JSON.stringify(join(root, "accept-receipt.json"))}
  echo 'receipt: ${join(root, "accept-receipt.json")}'
  exit ${acceptExit}
fi
`,
	);
	chmodSync(join(fixture, "agent-infra", "deploy.sh"), 0o755);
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
									: { taskApi: { owner: "fixture-a", other: "fixture-b" } }),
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
	const kubeCalls = join(root, "kube-calls");
	writeFileSync(kubeCalls, "");
	const forwardSupport = new URL(
		"./support/production-publication-forward-fixture.mjs",
		import.meta.url,
	).pathname;
	const forwardFixture = join(root, "forward-fixture.json");
	const stub = (name, body) => {
		const forwardCommand =
			publicationForward && ["git", "helm", "kubectl", "gh"].includes(name)
				? `node ${JSON.stringify(forwardSupport)} ${JSON.stringify(forwardFixture)} ${name} "$@"\nrc=$?\n[[ "$rc" == 88 ]] || exit "$rc"\n`
				: "";
		writeFileSync(
			join(bin, name),
			`#!/usr/bin/env bash\n${forwardCommand}${recovery?.wrap(name, body) ?? body}\n`,
		);
		chmodSync(join(bin, name), 0o755);
	};
	stub(
		"kubectl",
		`echo "$*" >> ${JSON.stringify(kubeCalls)}
if [[ "$1 $2 $3 $4" == "--request-timeout=30s -n agent-infra get" ]]; then
  object=${JSON.stringify(root)}/platform-"$5-$6.json"
  if [[ -f "$object" ]]; then cat "$object"; exit 0; fi
fi
if [[ -f ${JSON.stringify(restored)} && "$1 $2 $3 $4" == "--request-timeout=30s -n agent-infra get" ]]; then
  object=${JSON.stringify(root)}/"$5-$6.json"
  if [[ -f "$object" ]]; then cat "$object"; exit 0; fi
fi
case "$*" in
  ${
		retirementFixture
			? `
  *"get namespace kube-system -o json") printf '%s' '${JSON.stringify(retirementFixture.system)}' ;;
  *"get namespace agent-infra -o json") printf '%s' '${JSON.stringify(retirementFixture.namespace)}' ;;
  *"auth whoami -o json"*) printf '%s' '{"status":{"userInfo":{"username":"github:repo:AgoraIO-Extensions@99/agent-infra@1000:environment:production"}}}' ;;
  *"get pod ack-preflight-opencode-cb3df379 -o json") printf '%s' '${JSON.stringify(retirementFixture.pod)}' ;;`
			: ""
	}
  *"get namespace kube-system"*) printf '%s' test-cluster ;;
  *"get namespace agent-infra -o json") printf '%s' '{"metadata":{"uid":"11111111-1111-4111-8111-111111111111","labels":{"agent-infra.agora.io/environment":"prod","agent-infra.agora.io/bootstrap-id":"fixture"}}}' ;;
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
  *"auth can-i get pods/fixture-original-"*|*"auth can-i create pods/fixture-original-"*|*"auth can-i get secrets/fixture-original-readable"*) echo yes ;;
  *"get pods fixture-original-readable --ignore-not-found"*)
    if [[ ! -f ${JSON.stringify(join(root, "original-pod-removed"))} ]]; then printf 'original-pod-uid\t1\tfixture-original-readable'; fi ;;
  *"get secrets fixture-original-readable --ignore-not-found"*)
    if [[ ! -f ${JSON.stringify(join(root, "original-secret-removed"))} ]]; then printf 'original-secret-uid\t1\tfixture-original-readable'; fi ;;
  *"delete --raw /api/v1/namespaces/agent-infra/pods/fixture-original-readable -f -"*)
    cat >/dev/null; touch ${JSON.stringify(join(root, "original-pod-removed"))} ;;
  *"delete --raw /api/v1/namespaces/agent-infra/secrets/fixture-original-readable -f -"*)
    cat >/dev/null; touch ${JSON.stringify(join(root, "original-secret-removed"))} ;;
  *"get pod fixture-original-readable -o json"*) cat ${JSON.stringify(root)}/original-probe-pod.json ;;
  *"get pod fixture-original-unavailable -o json"*) exit 1 ;;
  *"get secret fixture-original-readable -o jsonpath="*) printf '%s' original-secret-uid ;;
  *"get node fixture-original-node -o json"*) cat ${JSON.stringify(root)}/original-node.json ;;
  *"get pvc fixture-original-readable -o json"*) cat ${JSON.stringify(root)}/original-pvc.json ;;
  *"get serviceaccount fixture-original-readable -o json"*) cat ${JSON.stringify(root)}/original-account.json ;;
  *"get networkpolicy fixture-original-readable -o json"*) cat ${JSON.stringify(root)}/original-network.json ;;
  *"exec -i fixture-original-readable"*) cat >/dev/null
    printf '%s\\n' "\${@: -1}" >> ${JSON.stringify(join(root, "original-queries"))}
    if [[ "\${ORIGINAL_READBACK_UNAVAILABLE:-}" == 1 ]]; then exit 1; fi
    cat ${JSON.stringify(root)}/original-readback.json ;;
  *"get pods,jobs -l agent-infra.validation-owner -o json") printf '%s' '{"kind":"List","items":[]}' ;;
  *"get secret deploy-log-123-1-apply -o json"*) cat ${JSON.stringify(root)}/closed-sender-log.json ;;
  *"get secret production-preflight-results"*) if [[ "$TEST_LOG_LEDGER_UNREADABLE" == 1 ]]; then exit 1; fi
    node -e 'const fs=require("node:fs"),file=process.argv[1];
    const s=fs.existsSync(file)?JSON.parse(fs.readFileSync(file)):{metadata:{resourceVersion:"1"}};
    s.metadata.name="production-preflight-results";s.metadata.uid??="fixture-results";s.data??={};
    if(process.env.RESULT_CAS_CONFLICT!=="1" || !s.metadata.annotations?.writer)s.data["measurement-attempts.v1.gz"]??="${fixtureLegacyEligibility(
			...(projectionRetainedMisses === undefined
				? [freshMeasurement]
				: [...projectionGroups.current, ...projectionGroups.retained]),
		)}";
    process.stdout.write(JSON.stringify(s))' ${JSON.stringify(join(root, "cache.json"))} || exit 1
    if [[ "$TEST_CUTOVER_READER_PAUSE" == 1 ]]; then
      touch ${JSON.stringify(join(root, "cutover-reader-snapshot"))}
      for ((i=0;i<300;i++)); do
        [[ ! -f ${JSON.stringify(join(root, "cutover-reader-release"))} ]] || exit 0
        sleep 0.1
      done
      exit 1
    fi ;;
  *"patch secret production-preflight-results"*"--type=json"*)
    while [[ "$1" != "--patch-file" ]]; do shift; done
    node -e 'const fs=require("node:fs"),[patch,file]=process.argv.slice(1);const changes=JSON.parse(fs.readFileSync(patch));const current=JSON.parse(fs.readFileSync(file));
      if(changes[0].value!==(current.metadata.uid??"fixture-results") || changes[1].value!==current.metadata.resourceVersion)process.exit(1);
      current.metadata.resourceVersion=String(1+Number(current.metadata.resourceVersion));
      if(process.env.RESULT_CAS_CONFLICT==="1") {
        current.metadata.annotations={writer:"concurrent"};delete current.data["measurement-attempts.v1.gz"];fs.writeFileSync(file,JSON.stringify(current));process.exit(1);
      }
      current.data=changes[2].value;fs.writeFileSync(file,JSON.stringify(current));' "$2" ${JSON.stringify(join(root, "cache.json"))} || exit 1
    if [[ "\${ORIGINAL_CAS_REPLY_LOST:-}" == 1 ]]; then exit 1; fi
    if [[ "\${EXECUTION_AFTER_RESULTS:-}" == 1 ]]; then touch ${JSON.stringify(join(root, "new-execution"))}; fi ;;
  *"patch secret production-preflight-results"*)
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
    list=${JSON.stringify(join(root, "closed-sender-log-list"))}
    if [[ -f "$list" ]]; then
      if [[ "$*" == *"-n agent-infra-deploy-logs "* ]]; then
        cat "$list"
        if [[ -f ${JSON.stringify(join(root, "closed-sender-log.json"))} ]]; then
          printf '%s\n' '2026-01-01T10:00:13Z deploy-log-123-1-apply fixture-log-uid 1'
        fi
      fi
      exit 0
    fi
    case "$*" in
    *"-n agent-infra-deploy-logs "*) printf '%s' '${Array.from({ length: 30 }, (_, i) => `2026-11-02T00:00:00Z deploy-log-${i + 1}-1-plan test-uid 1`).join("\n")}' ;;
    *"-n agent-infra-deployer "*) printf '%s\n' '2026-11-01T00:00:00Z deploy-log-42-2-plan test-uid-42 77' '2026-11-01T00:00:00Z unrelated test-uid-x 88' ${racedLog ? "'2026-10-01T00:00:00Z deploy-log-41-2-plan test-uid-41 3'" : ""} ;;
    esac ;;
  *"delete --raw"*) echo "$*" >> ${JSON.stringify(logCalls)}; cat >> ${JSON.stringify(logCalls)}
    list=${JSON.stringify(join(root, "closed-sender-log-list"))}
    if [[ -f "$list" ]]; then
      if [[ "$4" == */deploy-log-123-1-apply ]]; then
        rm ${JSON.stringify(join(root, "closed-sender-log.json"))}
      else
        node -e 'const fs=require("node:fs"),[list,name]=process.argv.slice(1);const rows=fs.readFileSync(list,"utf8").split("\\n");fs.writeFileSync(list,rows.filter(row=>row.split(" ")[1]!==name).join("\\n"))' "$list" "\${4##*/}"
      fi
      exit $?
    fi
    ${racedLog ? '[[ "$*" != *"/deploy-log-42-2-plan "* ]]' : "true"} ;;
  *"get imagecaches"*) printf '%s' '{"items":[{"status":{"phase":"Ready"}},{"status":{"phase":"Creating"}},{}]}' ;;
  *apply*) [[ "$FAIL_LOG_SAVE" != yes ]] || exit 1; cat > ${JSON.stringify(join(root, "log-secret.json"))}
    list=${JSON.stringify(join(root, "closed-sender-log-list"))}
    if [[ -f "$list" ]]; then
      node -e 'const fs=require("node:fs"),[list,path]=process.argv.slice(1),{name}=require(path).metadata;
        const lines=fs.readFileSync(list,"utf8").trim().split("\\n");
        if(!lines.some(line=>line.split(" ")[1]===name))
          fs.appendFileSync(list,"2026-01-04T00:00:00Z "+name+" "+name+"-uid 1\\n");' "$list" ${JSON.stringify(join(root, "log-secret.json"))}
    fi ;;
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
			...(legacy ? {} : { deploymentRelease: adopting(current) }),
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
		}),
	);
	const platformHelm = platformSessionAdmission.length
		? execFileSync("/bin/sh", ["-c", "command -v helm"], {
				encoding: "utf8",
			}).trim()
		: undefined;
	stub(
		"helm",
		`if [[ "$1" == template ]]; then
  ${platformHelm ? `if [[ "$*" == *templates/session-eci-placement.yaml* ]]; then exec ${JSON.stringify(platformHelm)} "$@"; fi` : ""}
  if [[ "$HISTORY_TEST_HELM_FAILURE" == status && "$*" != *publicationAdminIngress=null* ]]; then echo synthetic-helm-failure >&2; exit 41; fi
  if [[ "$HISTORY_TEST_HELM_FAILURE" == TERM || "$HISTORY_TEST_HELM_FAILURE" == PIPE ]] && [[ "$*" != *publicationAdminIngress=null* ]]; then
    kill -s "$HISTORY_TEST_HELM_FAILURE" "$$"
  fi
  ${formalHelm ? `exec "${formalHelm.binary}" "$@"` : `cat ${JSON.stringify(renderedHistory)} && exit 0`}
fi
if [[ "$1" == lint && -f "$2/Chart.yaml" ]]; then
  ${formalHelm ? `exec "${formalHelm.binary}" "$@"` : "exit 1"}
fi
if [[ "$1" == --kubeconfig && "$3" == plugin && "$4" == list ]]; then echo diff; exit 0; fi
if [[ "$1" == --kubeconfig && "$3" == diff ]]; then exit 0; fi
[[ " $* " == *" -n \${EXPECT_HISTORY_NAMESPACE:-agent-infra} "* ]] || exit 1
if [[ "$1" == "history" && "$LOSE_FINAL_HISTORY" == "1" && -f "$RUNNER_TEMP/verify-failed" ]]; then exit 1; fi
if [[ "$1" == "list" ]]; then printf '%s' '${JSON.stringify(installed ? [{ name: "agent-infra" }] : [])}'; exit 0; fi
if [[ "$1" == "history" && "$2" != "agent-infra" ]]; then exit 1; fi
if [[ "$1" == "history" && -f ${JSON.stringify(join(root, "revision-moved"))} ]]; then printf '%s' '[{"revision":113,"status":"deployed"}]'; exit 0; fi
if [[ "$1" == "history" && ( "${historyReadable}" == "false" || "${installed}" == "false" ) ]]; then exit 1; fi
if [[ "$1" == history && "${Boolean(rollbackHistory)}" == true ]]; then
  if [[ -f ${JSON.stringify(restored)} ]]; then printf '%s' '[{"revision":${restoredRevision},"status":"deployed"}]'; exit 0; fi
  printf '%s' '${JSON.stringify(storedHistory)}'; exit 0
fi
if [[ "$1" == get && "${Boolean(rollbackHistory)}" == true ]]; then
  operation="$2"
  while [[ "$1" != "--revision" ]]; do shift; done
  if [[ "$operation" == manifest ]]; then
    cat ${JSON.stringify(root)}/manifest-"$2".yaml
  elif [[ "${Boolean(bridgeMeasured)}" == true && -f ${JSON.stringify(join(root, "applied-release.json"))} ]]; then
    node -e 'const fs=require("node:fs");const v=JSON.parse(fs.readFileSync(process.argv[1]));v.deploymentRelease=JSON.parse(fs.readFileSync(process.argv[2]));console.log(JSON.stringify(v));' ${JSON.stringify(root)}/values-"$2".json ${JSON.stringify(join(root, "applied-release.json"))}
  else
    cat ${JSON.stringify(root)}/values-"$2".json
  fi
  exit $?
fi
if [[ "$1" == history && -f ${JSON.stringify(join(root, "accept-receipt.json"))} && "${postAcceptRevision ?? ""}" != "" ]]; then printf '%s' '${JSON.stringify([{ revision: postAcceptRevision, status: "deployed" }])}'; exit 0; fi
if [[ "$1 $2" == "get manifest" && -n "$MANIFEST_DIAGNOSTIC" ]]; then echo "$MANIFEST_DIAGNOSTIC" >&2; exit 8; fi
if [[ "$1 $2" == "get manifest" && "${Boolean(sessionRecoveryManifest)}" == true ]]; then cat ${JSON.stringify(join(root, "session-recovery-manifest"))}; exit 0; fi
if [[ "$1 $2" == "get values" && -f ${JSON.stringify(join(root, "applied-release.json"))} ]]; then node -e 'console.log(JSON.stringify({...require(process.argv[1]),deploymentRelease:require(process.argv[2]),...(require("node:fs").existsSync(process.argv[3])?{deploymentPreflightResults:require("node:fs").readFileSync(process.argv[3],"utf8")}:{})}))' ${JSON.stringify(join(root, "initial-values.json"))} ${JSON.stringify(join(root, "applied-release.json"))} ${JSON.stringify(join(root, "current-archive"))}; exit 0; fi
if [[ "$1 $2" == "get values" ]]; then cat ${JSON.stringify(join(root, "initial-values.json"))}; else printf '%s' '${JSON.stringify([{ revision: 112, status: "deployed", updated: "2026-11-25T11:09:19+08:00" }, ...(!settled ? [{ revision: 113, status: "failed" }] : [])])}'; fi`,
	);
	const toolCalls = join(root, "tool-calls");
	writeFileSync(toolCalls, "");
	stub(
		"pnpm",
		`
echo "pnpm $*" >> ${JSON.stringify(toolCalls)}
if [[ -n "$PNPM_SOURCE_INSTALL_EXIT" && "$PWD" == */deploy-executor/source && "$1" == install ]]; then exit "$PNPM_SOURCE_INSTALL_EXIT"; fi
if [[ "${Boolean(rollbackHistory)}" == true && "$PWD" == */deploy-executor/source ]]; then
  mkdir -p packages/model-catalog/dist
  printf '%s\n' ${JSON.stringify(`export { parseAdoptedTemplateValidationV2 } from ${JSON.stringify(new URL("../packages/model-catalog/dist/index.mjs", import.meta.url).href)};`)} > packages/model-catalog/dist/index.mjs
fi
if [[ "$CHECK_ACS_PREFLIGHT_RUNTIME" == 1 && "$PWD" == */deploy-executor/source && "$*" == *"--filter @agent-infra/agent-runtime... run build" ]]; then
  mkdir -p packages/agent-runtime/dist
  touch packages/agent-runtime/dist/index.mjs
fi
if [[ "$PWD" == */deploy-executor/source && "\${LEGACY_PREFLIGHT_APP:-}" != 1 ]]; then
  mkdir -p deploy/ack
  printf '%s\n' 'export const productionPreflightProtocolVersion = 1;' > deploy/ack/template-model-preflight.mjs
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
		reference: `${image.repository}:v1.2.3`,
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
*"git/ref/heads/main") printf '%s' '{"object":{"type":"commit","sha":"${retirementSource}"}}' ;;
*"actions/workflows/deploy-production.yml") printf '%s' '{"id":2,"path":".github/workflows/deploy-production.yml"}' ;;
*"actions/runs/123/attempts/1") cat ${JSON.stringify(root)}/closed-sender-run.json ;;
*"actions/runs/124/attempts/1") printf '%s' '${JSON.stringify({ ...publicationRun(), id: 124, created_at: "2025-12-01T00:00:00Z" })}' ;;
*"actions/workflows/2/runs?branch=main"*) cat ${JSON.stringify(root)}/closed-sender-history.json ;;
*"actions/runs/123/attempts/1/jobs") cat ${JSON.stringify(root)}/closed-sender-jobs.json ;;
*"actions/runs/123/artifacts?name=deploy-apply-receipt-1"*) cat ${JSON.stringify(root)}/closed-sender-apply-artifact.json ;;
*"git/commits/${legacyClosedSenderSource}"|*"git/commits/${currentClosedSenderSource}") cat ${JSON.stringify(root)}/closed-sender-commit.json ;;
*"actions/runs/41/attempts/1") printf '%s' '{"id":41,"run_attempt":1,"workflow_id":2,"head_sha":"${executorSha}","head_branch":"main","event":"workflow_dispatch","status":"completed","conclusion":"success"}' ;;
*"/artifacts"*) if [[ "\${EXECUTION_DURING_METADATA:-}" == 1 ]]; then
    if test -f ${JSON.stringify(join(root, "metadata-read"))}; then touch ${JSON.stringify(join(root, "new-execution"))}; fi
    touch ${JSON.stringify(join(root, "metadata-read"))}
  fi; printf '%s' '${JSON.stringify([{ artifacts: ["published-indexes", "published-platform-indexes"].map((stem, index) => ({ id: index + 1, name: `${stem}-${sourceSha}-1`, expired: false, size_in_bytes: 1000 })) }])}' ;;
*"per_page=1") printf '%s' '${JSON.stringify({ workflow_runs: [publicationRun()] })}' ;;
*"git/commits/${executorSha}") printf '%s' '{"sha":"${executorSha}","tree":{"sha":"${executorTree}"},"verification":{"verified":false}}' ;;
*"git/commits/${sourceSha}") printf '%s' '{"sha":"${sourceSha}","tree":{"sha":"${sourceSha}"},"verification":{"verified":false}}' ;;
*"git/ref/tags/"*) printf '%s' '{"object":{"type":"commit","sha":"${sourceSha}"}}' ;;
*"compare/${executorSha}...main") printf '%s' '{"status":"${executorAncestry}"}' ;;
*"compare/${sourceSha}...main") printf '%s' '{"status":"${sourceAncestry}"}' ;;
*"compare/"*) printf '%s' '{"status":"ahead"}' ;;
*"workflows/publish-images.yml/runs"*) printf '%s' '${JSON.stringify([{ workflow_runs: publication ? [publicationRun()] : [] }])}' ;;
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
  checkout) if [[ "${appExecutor}" == true && "$PWD" != */app-executor/* ]]; then
      case "$DEPLOY_COMMAND" in deploy|diff|verify|accept) cp -R ${JSON.stringify(appFixture)}/. "$PWD"/ ;; esac
    fi ;;
  ls-remote) printf '%s\\trefs/heads/main\\n' "$(current_main)" ;;
  clone) if [[ "\${MAIN_MOVES_ON_CLONE:-}" == 1 ]]; then touch ${JSON.stringify(join(root, "main-moved"))}; fi
    rm -f ${JSON.stringify(join(root, "helm-head"))}; mkdir -p "\${@: -1}" && cp -R ${JSON.stringify(fixture)}/. "\${@: -1}/" || exit 1
    if [[ "\${MAIN_MOVES_AFTER_CLONE:-}" == 1 ]]; then
      current_main > ${JSON.stringify(join(root, "helm-head"))}; touch ${JSON.stringify(join(root, "main-moved"))}; fi ;;
  --no-replace-objects) case "$4" in
        rev-parse) echo ${executorTree} ;;
        cat-file) [[ "\${LEGACY_PREFLIGHT_APP:-}" != 1 ]] ;;
        ls-tree) if [[ "\${TEST_APP_COMPANION_MISSING:-}" != 1 ]]; then echo tracked; fi ;;
        show) if [[ "$5" == "${remoteMain}:agent-infra/environments/prod/template-preflight-cutover.json" ]]; then
                cat ${JSON.stringify(fixture)}/agent-infra/environments/prod/template-preflight-cutover.json; exit $?; fi
              ${
								retirementFixture
									? `if [[ "$5" == *":agent-infra/environments/prod/legacy-preflight-retirement.json" ]]; then
                printf '%s' '${JSON.stringify(retirementFixture.installation)}'; exit 0; fi`
									: ""
							}
              [[ "$5" == "${sourceSha}:deploy/ack/chart/files/template-publication.mjs" ]] || exit 5
              if [[ "\${TEST_APP_COMPANION_EMPTY:-}" == 1 ]]; then exit 0; fi
              printf 'export const appPublication = true;\\n' ;;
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
		...recovery?.env,
		...(publicationForward && {
			FORWARD_FIXTURE: forwardFixture,
			NODE_OPTIONS: `--import=${forwardSupport}`,
		}),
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
			rmSync(join(temp, "app-executor"), { force: true, recursive: true });
			if (publicationAdministrator || publicationForward) {
				rmSync(join(temp, "deploy-executor", "forward-candidate.yaml"), {
					force: true,
				});
			}
			const nativePlan =
				phase === "apply" &&
				extra?.DEPLOY_COMMAND === "deploy" &&
				!extra.DEPLOY_RESUME &&
				!extra.DEPLOY_PUBLICATION_PREPARE &&
				!extra.DEPLOY_PUBLICATION_FORWARD &&
				!extra.PLANNED_ARTIFACT_ID
					? preflightPlan(extra)
					: {};
			const result = spawnSync(process.execPath, [executable, phase], {
				env: env({ ...nativePlan, ...extra }),
				encoding: "utf8",
				...(publicationForward && {
					timeout: forwardCodexDigest ? 150_000 : 90_000,
				}),
			});
			stdout = result.stdout;
			stderr = result.stderr;
			if (publicationForward && result.error)
				throw new Error(
					`Forward CLI ${phase} could not complete: ${result.error.message}\n${stderr}\n${stdout}`,
					{
						cause: result.error,
					},
				);
			if (publicationForward && result.signal)
				throw new Error(`Forward CLI ${phase} terminated by ${result.signal}`);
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
		adminCalls: () =>
			existsSync(join(root, "admin-calls"))
				? readFileSync(join(root, "admin-calls"), "utf8").trim().split("\n")
				: [],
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

test("the production CLI refuses retirement before mutation when approval or executor source is missing", (t) => {
	const h = harness({
		logStorage: true,
		retirementSource: otherSha,
		executorAncestry: "diverged",
	});
	t.after(h.cleanup);
	const env = {
		...deployApply,
		DEPLOY_COMMAND: "retirement-apply",
		DEPLOY_RETIREMENT_PLAN: `41/1/141/${"b".repeat(64)}`,
		GITHUB_REPOSITORY_ID: "1000",
		GITHUB_REPOSITORY_OWNER_ID: "99",
		GITHUB_EVENT_NAME: "workflow_dispatch",
		GITHUB_WORKFLOW_REF:
			"AgoraIO-Extensions/agent-infra/.github/workflows/deploy-production.yml@refs/heads/main",
	};
	assert.equal(h.run("apply", env), 1);
	assert.match(h.receipt().error, /RETIREMENT_APPROVAL_REQUIRED/u);
	assert.equal(h.run("plan", env), 1);
	assert.match(h.receipt().error, /RETIREMENT_EXECUTOR_CHANGED/u);
	assert.deepEqual(h.calls(), []);
	assert.equal(h.toolCalls(), "");
	assert.doesNotMatch(h.kubeCalls(), / (?:apply|patch|delete|exec) /u);
	assert.equal(h.logCalls(), "");
});

function retirementImageHarness(options = {}) {
	const installation = {
		clusterUid: "11111111-1111-4111-8111-111111111111",
		namespaceUid: "22222222-2222-4222-8222-222222222222",
		installationId: "33333333-3333-4333-8333-333333333333",
	};
	const namespace = (name, uid) => ({
		kind: "Namespace",
		metadata: {
			name,
			uid,
			resourceVersion: "1",
			labels: {
				"agent-infra.agora.io/bootstrap-id": installation.installationId,
			},
		},
	});
	return harness({
		...options,
		retirementFixture: {
			installation,
			system: namespace("kube-system", installation.clusterUid),
			namespace: namespace("agent-infra", installation.namespaceUid),
			pod: {
				kind: "Pod",
				metadata: {
					name: "ack-preflight-opencode-cb3df379",
					namespace: "agent-infra",
					uid: "47d9b405-5897-4340-9419-c7e81b54108c",
					resourceVersion: "1",
					labels: {
						"agent-infra.validation-owner":
							"cb3df379-df23-4797-9c95-bd07990116bd",
						"agent-infra.validation-source":
							"c6620f15744df7c2be01cdb2d0b142521b6df0f7",
						"agent-infra.validation-scope": "isolated-template-real-model",
					},
				},
				spec: {
					containers: [
						{
							name: "runtime",
							image:
								"example.invalid/runtime@sha256:b2a2d645952e48f91622ed3f0db256dcbba2a8d88e2e3f2ded0d2d8131cc164c",
						},
					],
				},
				status: {
					containerStatuses: [
						{
							name: "runtime",
							ready: true,
							state: { running: {} },
							imageID: `example.invalid/runtime@sha256:${"f".repeat(64)}`,
						},
					],
				},
			},
		},
	});
}

const retirementDispatch = {
	GITHUB_REPOSITORY_ID: "1000",
	GITHUB_REPOSITORY_OWNER_ID: "99",
	GITHUB_EVENT_NAME: "workflow_dispatch",
	GITHUB_WORKFLOW_REF:
		"AgoraIO-Extensions/agent-infra/.github/workflows/deploy-production.yml@refs/heads/main",
};
const retirementPlan = {
	...retirementDispatch,
	DEPLOY_COMMAND: "retirement-plan",
	DEPLOY_RETIREMENT_TARGET: "opencode",
};

test("the production Plan CLI rejects a different running image with the approved image in Pod spec", (t) => {
	const h = retirementImageHarness();
	t.after(h.cleanup);
	assert.equal(h.run("plan", retirementPlan), 1);
	assert.match(h.receipt().error, /RETIREMENT_IMAGE_UNCONFIRMED/u);
	assert.doesNotMatch(h.kubeCalls(), / (?:apply|patch|delete|exec) /u);
	assert.deepEqual(h.calls(), []);
});

test("retirement Plan continues after public main advanced past a dispatch commit still on main", (t) => {
	const h = retirementImageHarness({ retirementSource: otherSha });
	t.after(h.cleanup);
	assert.equal(h.run("plan", retirementPlan), 1);
	assert.match(h.receipt().error, /RETIREMENT_IMAGE_UNCONFIRMED/u);
	// #5442: retirement keeps the dispatch executor.
	assert.deepEqual(h.receipt().executor, {
		dispatchSha: executorSha,
		sha: executorSha,
		relation: "dispatch",
	});
});

test("retirement refuses a dispatch commit outside protected main's history or from another ref", (t) => {
	const h = retirementImageHarness({ executorAncestry: "diverged" });
	t.after(h.cleanup);
	assert.equal(h.run("plan", retirementPlan), 1);
	assert.match(h.receipt().error, /RETIREMENT_EXECUTOR_CHANGED/u);
	assert.equal(
		h.run("plan", {
			...retirementPlan,
			GITHUB_WORKFLOW_REF:
				"AgoraIO-Extensions/agent-infra/.github/workflows/deploy-production.yml@refs/heads/feature",
		}),
		1,
	);
	assert.match(h.receipt().error, /RETIREMENT_EXECUTOR_UNCONFIRMED/u);
	assert.deepEqual(h.calls(), []);
	assert.doesNotMatch(h.kubeCalls(), / (?:apply|patch|delete|exec) /u);
});

test("retirement Apply uses the confirmed Plan's deployment commit after main moved outside production paths", (t) => {
	const h = retirementImageHarness();
	t.after(h.cleanup);
	const directory = join(h.env().RUNNER_TEMP, "confirmed-retirement-plan");
	mkdirSync(directory, { recursive: true });
	const confirmed = join(directory, "deploy-receipt.json");
	writeFileSync(
		confirmed,
		JSON.stringify({
			schemaVersion: 1,
			kind: "agent-infra-production-deploy",
			phase: "plan",
			command: "retirement-plan",
			passed: true,
			run: { id: "41", attempt: "1" },
			helmCommit: helmSha,
			retirement: {
				executorSha,
				target: "opencode",
				plan: { fixture: "confirmed" },
			},
		}),
	);
	const { PLANNED_ARTIFACT_DIGEST } = h.uploadAdministratorPlan(41, confirmed);
	const env = {
		...retirementDispatch,
		DEPLOY_COMMAND: "retirement-apply",
		DEPLOY_RETIREMENT_PLAN: `41/1/141/${PLANNED_ARTIFACT_DIGEST}`,
		LATEST_ENV_SHA: otherSha,
		HELM_CHANGED_PATHS: "agent-infra/values-p2.yaml agent-infra/runners/x.yaml",
	};
	assert.equal(h.run("plan", env), 1);
	assert.match(h.receipt().error, /RETIREMENT_IMAGE_UNCONFIRMED/u);
	assert.equal(h.receipt().helmCommit, helmSha);
	assert.equal(
		h.run("apply", {
			...env,
			PLANNED_HELM_COMMIT: helmSha,
			APPROVAL_RESULT: "success",
		}),
		1,
	);
	assert.match(h.receipt().error, /RETIREMENT_IMAGE_UNCONFIRMED/u);
	assert.equal(h.receipt().helmCommit, helmSha);
	const { HELM_CHANGED_PATHS: _, ...production } = env;
	assert.equal(h.run("plan", production), 1);
	assert.match(
		h.receipt().error,
		/DEPLOY_HELM_MAIN_MOVED: main changed 1 production path/u,
	);
	assert.doesNotMatch(h.kubeCalls(), / (?:apply|patch|delete|exec) /u);
	assert.deepEqual(h.calls(), []);
});

test("a dispatch commit is accepted while protected main contains it", () => {
	const reader = (status) => ({
		json: (path) => {
			assert.equal(path, `compare/${executorSha}...main`);
			return status === undefined ? {} : { status };
		},
	});
	for (const [status, accepted] of [
		["ahead", true],
		["identical", true],
		["behind", false],
		["diverged", false],
		[undefined, false],
	])
		assert.equal(
			dispatchOnProtectedMain(reader(status), executorSha),
			accepted,
			status,
		);
});

test("the real deploy CLI refuses recovery with missing original evidence before any deployment steps", (t) => {
	const h = harness({ acceptance: true, liveVersion: "v1.2.3" });
	t.after(h.cleanup);
	for (const phase of ["plan", "apply"]) {
		assert.equal(h.run(phase, { ...deployApply, DEPLOY_RESUME: "7001/2" }), 1);
		assert.deepEqual(h.calls(), []);
		assert.equal(h.receipt().command, "deploy");
		assert.doesNotMatch(
			h.kubeCalls(),
			/patch secret production-(?:preflight-results|secret-baseline)|pods\/exec/u,
		);
		assert.doesNotMatch(h.output(), /^apply=true$/mu);
	}
});

for (const scenario of [
	"through signed API and real Store",
	"with an unconfirmed original outbox",
	"with divergent post-write readbacks",
	"with a processing original target",
])
	test(`the protected forward CLI runs the approved synthetic stage ${scenario}`, {
		timeout:
			scenario === "through signed API and real Store" ? 660_000 : 480_000,
	}, async (t) => {
		const lostWorkerResponse =
			scenario === "with an unconfirmed original outbox";
		const divergentReadbacks =
			scenario === "with divergent post-write readbacks";
		const processingTarget = scenario === "with a processing original target";
		if (process.env.FORWARD_INTEGRATION !== "1")
			return t.skip("enable isolated PostgreSQL forward CLI regression");
		const { createForwardFixture, forwardWorkerImageDigest } = await import(
			"./support/production-publication-forward-fixture.mjs"
		);
		const { startPostgresTestDatabase, openPostgresTestClient } = await import(
			"../packages/platform-store/src/postgres-test.ts"
		);
		const db = await startPostgresTestDatabase("forward-publication-cli");
		t.after(db.stop);
		const h = harness({
			liveVersion: "v1.2.3",
			publicationForward: true,
			forwardCodexDigest: processingTarget
				? forwardWorkerImageDigest
				: undefined,
		});
		t.after(h.cleanup);
		const fixture = await createForwardFixture(h.root, db, processingTarget);
		const input = {
			DEPLOY_COMMAND: "deploy",
			DEPLOY_PUBLICATION_FORWARD: "true",
		};
		const eventsFile = join(h.root, "forward-events");
		const events = () =>
			existsSync(eventsFile)
				? readFileSync(eventsFile, "utf8").trim().split("\n")
				: [];
		const nativePlan = (runId = 42) => {
			const runInput = { ...input, GITHUB_RUN_ID: String(runId) };
			assert.equal(
				h.run("plan", runInput),
				0,
				`${h.stderr()}\n${readFileSync(join(h.root, "temp", "deploy-executor", "output.log"), "utf8").slice(-4000)}`,
			);
			const output = Object.fromEntries(
				h
					.output()
					.trim()
					.split("\n")
					.map((line) => line.split("=")),
			);
			return {
				...runInput,
				...h.uploadAdministratorPlan(runId),
				PLANNED_HELM_COMMIT: output.helm_commit,
				PLANNED_RELEASE: output.release_identity,
				PLANNED_REASONS: output.approval_reasons,
				PLANNED_PUBLICATION_FORWARD: output.publication_forward,
				APPROVAL_RESULT: "success",
			};
		};
		for (const drift of lostWorkerResponse ||
		divergentReadbacks ||
		processingTarget
			? []
			: ["production-path", "tls", "hook-permission", "server-diff"]) {
			assert.equal(h.run("plan", { ...input, FORWARD_DRIFT: drift }), 1);
			assert.ok(!events().includes("helm upgrade"));
			assert.match(
				h.receipt().error,
				{
					"production-path":
						/private release source changed outside the reviewed declaration and values/u,
					tls: /signed publication status is unavailable/u,
					"hook-permission": /exact Helm write set/u,
					"server-diff": /native Helm diff disagrees/u,
				}[drift],
			);
		}
		const approved = nativePlan();
		const plan = h.receipt().forwardPublication;
		assert.equal(plan.predecessors.codex, fixture.originalPrior.codex);
		assert.equal(plan.predecessors.opencode, fixture.originalPrior.opencode);
		assert.equal(plan.predecessors.pi, fixture.originalPrior.pi);
		assert.deepEqual(
			plan.signedReadback.map((item) => item.publicationId).sort(),
			[
				...Object.values(
					fixture.liveValues.automaticTemplatePublication.publicationIds,
				),
				fixture.candidateId,
			].sort(),
		);
		assert.equal(plan.writes.length, 6);
		assert.equal(plan.hookEffects.writes.length, 7);
		assert.deepEqual(plan.hookEffects.rollbackWrites, []);
		assert.deepEqual(
			Object.fromEntries(
				plan.hookJobs.map(({ name, job }) => [name, job?.uid ?? null]),
			),
			{
				"agent-infra-platform-migration": "fixture-platform-job",
				"agent-infra-directory-migration": "fixture-directory-job",
				"agent-infra-minio-bucket": null,
			},
		);
		assert.match(plan.directoryAclSha256, /^[a-f0-9]{64}$/u);
		assert.deepEqual(Object.keys(plan.migrationLedgerSha256s).sort(), [
			"enterprise-directory",
			"platform",
		]);
		for (const sha of Object.values(plan.migrationLedgerSha256s))
			assert.match(sha, /^[a-f0-9]{64}$/u);
		if (processingTarget) {
			assert.equal(
				h.run("apply", { ...approved, FORWARD_DRIFT: "processing-readback" }),
				0,
				h.stderr() + "\n" + JSON.stringify(h.receipt().error),
			);
			const stage = h.receipt().forwardPublication;
			assert.deepEqual(
				events().filter((line) =>
					line.startsWith("unknown from active Worker"),
				),
				[
					"unknown from active Worker agent-infra-api-fixture-0",
					"unknown from active Worker agent-infra-api-fixture-1",
				],
			);
			assert.ok(stage.readbackDifferences.includes("codex.counts.unknown"));
			assert.deepEqual(stage.after.candidate.counts, {
				applied: 1,
				rejected: 0,
				pending: 0,
				unknown: 0,
			});
			assert.equal(
				stage.after.candidate.operationId,
				"publication-next-codex-r2",
			);
			assert.equal(stage.after.candidate.operationStatus, "succeeded");
			assert.equal(stage.verify, "passed");
			assert.equal(stage.revocation, "confirmed");
			assert.deepEqual(
				events().filter((line) => line.startsWith("signed activate")),
				[
					"signed activate next-codex-r2",
					"signed activate next-opencode",
					"signed activate next-pi",
				],
			);
			assert.equal(
				events().filter((line) => line === "worker run next-codex-r2").length,
				1,
			);
			assert.ok(
				events().indexOf("worker run next-codex-r2") <
					events().indexOf("signed activate next-opencode"),
			);
			const {
				executeForwardBatch,
				forwardSelectedStates,
				requireForwardReadback,
			} = await import("../deploy/ack/production-publication-forward.ts");
			const readSample = (file) =>
				JSON.parse(readFileSync(join(h.root, file), "utf8"));
			const prepared = {
				originals: plan.before.originals,
				newPublication: plan.before.candidate,
				apiReplicas: 2,
			};
			const beforeClaim = requireForwardReadback(
				readSample("forward-before-worker-claim.json"),
				prepared,
				true,
			);
			assert.equal(beforeClaim.candidate.operationStatus, "pending");
			assert.equal(beforeClaim.candidate.counts.unknown, 0);
			const claimed = () =>
				requireForwardReadback(
					[0, 1].map((index) =>
						readSample(`forward-claim-agent-infra-api-fixture-${index}.json`),
					),
					prepared,
					true,
				);
			assert.equal(
				claimed().candidate.operationId,
				beforeClaim.candidate.operationId,
			);
			assert.equal(claimed().candidate.counts.unknown, 1);
			assert.equal(claimed().originals[3].status, "prepared");
			const posts = [];
			await assert.rejects(
				executeForwardBatch(
					forwardSelectedStates(beforeClaim),
					async () => claimed(),
					async (_, target) => {
						posts.push(target.publicationId);
					},
					() => {},
				),
				/an original publication has unknown target outcomes/u,
			);
			assert.deepEqual(posts, []);
			return;
		}
		if (divergentReadbacks) {
			for (const [drift, target, field, error] of [
				[
					"split-readback",
					fixture.candidateId,
					"codex.operationStatus",
					/ready API replicas did not converge/u,
				],
				[
					"operation-readback",
					"next-opencode",
					"opencode.operationId",
					/original operation or catalog CAS diverged/u,
				],
				[
					"unknown-readback",
					"next-pi",
					"pi.counts.unknown",
					/an original publication has unknown target outcomes/u,
				],
			]) {
				const approval =
					drift === "split-readback"
						? approved
						: nativePlan(drift === "operation-readback" ? 43 : 44);
				const prior = events().length;
				assert.equal(
					h.run("apply", { ...approval, FORWARD_DRIFT: drift }),
					1,
					h.stderr(),
				);
				const result = h.receipt();
				assert.match(result.error, error);
				assert.equal(result.forwardPublication.completion, "unconfirmed");
				assert.equal(result.forwardPublication.revocation, "not-ready");
				assert.ok(
					result.forwardPublication.readbackDifferences.includes(field),
				);
				assert.deepEqual(result.forwardPublication.publications.slice(-2), [
					{ publicationId: target, action: "attempted" },
					{ publicationId: target, action: "unconfirmed" },
				]);
				const recorded = events().slice(prior);
				assert.deepEqual(
					recorded.filter((line) => line.startsWith("signed activate")),
					[`signed activate ${target}`],
				);
				assert.deepEqual(
					recorded.filter((line) => line.startsWith("worker run")),
					[`worker run ${target}`],
				);
				assert.ok(!recorded.includes("administrator revoke"));
				if (drift === "split-readback")
					assert.equal(
						recorded.filter((line) => line.startsWith("split report ")).length,
						6,
					);
				if (drift === "operation-readback") {
					assert.equal(
						recorded.filter((line) => line.startsWith("operation-readback "))
							.length,
						2,
					);
					assert.doesNotMatch(
						JSON.stringify(result),
						/private-fixture-canary/u,
					);
				}
			}
			assert.equal(
				events().filter((line) => line === "helm upgrade").length,
				1,
			);
			return;
		}
		if (lostWorkerResponse) {
			assert.equal(
				h.run("apply", { ...approved, FORWARD_DRIFT: "completion-response" }),
				1,
				h.stderr(),
			);
			const result = h.receipt();
			assert.match(
				result.error,
				/durable outbox operations are not confirmed complete/u,
			);
			assert.equal(
				result.forwardPublication.after.candidate.status,
				"completed",
			);
			assert.equal(
				result.forwardPublication.after.candidate.operationStatus,
				"retry_scheduled",
			);
			assert.equal(result.forwardPublication.completion, "unconfirmed");
			assert.equal(result.forwardPublication.revocation, "not-ready");
			assert.equal(result.forwardPublication.verify, "passed");
			assert.ok(!events().includes("administrator revoke"));
			const retry = nativePlan(43);
			const priorEvents = events().filter(
				(line) =>
					line.includes("activate") ||
					line.includes("upgrade") ||
					line.includes("worker run"),
			);
			assert.equal(h.run("apply", retry), 1);
			assert.match(
				h.receipt().error,
				/durable outbox operations are not confirmed complete/u,
			);
			assert.deepEqual(
				events().filter(
					(line) =>
						line.includes("activate") ||
						line.includes("upgrade") ||
						line.includes("worker run"),
				),
				priorEvents,
			);
			assert.ok(!events().includes("administrator revoke"));
			return;
		}
		assert.equal(
			h.run("apply", { ...approved, PLANNED_ARTIFACT_DIGEST: "0".repeat(64) }),
			1,
		);
		assert.ok(!events().includes("helm upgrade"));
		for (const drift of [
			"ledger",
			"bucket",
			"hook-job",
			"hook-pod-label",
			"directory-acl",
		]) {
			writeFileSync(eventsFile, "");
			assert.equal(h.run("apply", { ...approved, FORWARD_DRIFT: drift }), 1);
			assert.ok(!events().includes("helm upgrade"));
			assert.match(
				h.receipt().error,
				{
					ledger: /migration ledger|migration state/u,
					bucket: /bucket.*versioning/u,
					"hook-job": /live Helm Hook Job.*changed/u,
					"hook-pod-label": /live Helm Hook Job dependents changed/u,
					"directory-acl": /directory migration ACL/u,
				}[drift],
			);
		}
		writeFileSync(eventsFile, "");
		assert.equal(
			h.run("apply", { ...approved, FORWARD_DRIFT: "after-helm-ledger" }),
			1,
			h.stderr(),
		);
		assert.match(
			h.receipt().error,
			/a required hook changed.*migration history/u,
		);
		assert.equal(h.receipt().revisionAfter, 114);
		assert.ok(
			events().findIndex((line) => line === "helm upgrade") >
				events().findLastIndex((line) => line.startsWith("signed status")),
		);
		assert.equal(
			h.run("plan", { ...input, GITHUB_RUN_ID: "43" }),
			1,
			h.stderr(),
		);
		assert.match(
			h.receipt().error,
			/migration ledgers differ from the original approved Plan/u,
		);
		assert.ok(
			!events().some((line) =>
				/signed activate|administrator revoke/u.test(line),
			),
		);

		const connection = openPostgresTestClient(db);
		try {
			await connection`update fixture_forward_migration_history set hash = ${"1".repeat(64)}
				where ledger = 'platform' and created_at = 1`;
			await connection.unsafe(
				"GRANT UPDATE ON TABLE enterprise_directory.snapshots TO fixture_directory_runtime",
			);
			assert.equal(
				h.run("plan", { ...input, GITHUB_RUN_ID: "43" }),
				1,
				h.stderr(),
			);
			assert.match(
				h.receipt().error,
				/directory migration ACL differs from the original approved Plan/u,
			);
			await connection.unsafe(
				"REVOKE UPDATE ON TABLE enterprise_directory.snapshots FROM fixture_directory_runtime",
			);
		} finally {
			await connection.end();
		}
		const resumed = nativePlan(44);
		assert.equal(
			h.run("apply", { ...resumed, FORWARD_DRIFT: "settling-readback" }),
			0,
			h.stderr() +
				"\n" +
				readFileSync(
					join(h.root, "temp", "deploy-executor", "output.log"),
					"utf8",
				).slice(-4000),
		);
		const stage = h.receipt().forwardPublication;
		assert.equal(stage.after.candidate.operationStatus, "succeeded");
		assert.deepEqual(stage.readbackDifferences, [
			"codex.operationStatus",
			"codex.status",
			"opencode.operationStatus",
			"opencode.status",
			"pi.operationStatus",
			"pi.status",
		]);
		assert.equal(stage.completion, "complete");
		assert.equal(stage.revocation, "confirmed");
		assert.equal(stage.verify, "passed");
		assert.equal(stage.planArtifact.id, 144);
		assert.equal(stage.adoptionPlan.id, 84);
		assert.equal(events().filter((line) => line === "helm upgrade").length, 1);
		assert.deepEqual(
			events().filter((line) => line.startsWith("helm hook ")),
			[
				"helm hook delete agent-infra-directory-migration",
				"helm hook create agent-infra-directory-migration",
				"helm hook delete agent-infra-platform-migration",
				"helm hook create agent-infra-platform-migration",
				"helm hook create agent-infra-minio-bucket",
				"helm hook delete agent-infra-minio-bucket",
			],
		);
		assert.equal(stage.directoryAclSha256, plan.directoryAclSha256);
		assert.deepEqual(stage.migrationLedgerSha256s, plan.migrationLedgerSha256s);
		assert.deepEqual(
			events().filter((line) => line.startsWith("signed activate")),
			[
				`signed activate ${fixture.candidateId}`,
				"signed activate next-opencode",
				"signed activate next-pi",
			],
		);
		const sql = openPostgresTestClient(db);
		try {
			const operations =
				await sql`select id,status from platform.outbox_items where id like 'publication-next-%' order by id`;
			assert.deepEqual(
				operations.map((row) => [row.id, row.status]),
				[
					["publication-next-claude", "succeeded"],
					["publication-next-codex-r2", "succeeded"],
					["publication-next-opencode", "succeeded"],
					["publication-next-pi", "succeeded"],
				],
			);
		} finally {
			await sql.end();
		}
		const priorEvents = events().filter((line) =>
			/helm upgrade|signed activate|worker run|administrator revoke/u.test(
				line,
			),
		);
		const repeat = nativePlan(45);
		assert.equal(h.run("apply", repeat), 0, h.stderr());
		assert.equal(h.receipt().forwardPublication.helmUpgrade, "already-adopted");
		assert.equal(h.receipt().forwardPublication.completion, "complete");
		assert.deepEqual(
			events().filter((line) =>
				/helm upgrade|signed activate|worker run|administrator revoke/u.test(
					line,
				),
			),
			priorEvents,
		);
	});

test("the real forward CLI refuses an environment without a reviewed declaration before any release write", (t) => {
	const h = harness({ liveVersion: "v1.2.3" });
	t.after(h.cleanup);
	const input = { ...deployApply, DEPLOY_PUBLICATION_FORWARD: "true" };
	for (const phase of ["plan", "apply"]) {
		assert.equal(h.run(phase, input), 1);
		assert.deepEqual(h.calls(), []);
		assert.doesNotMatch(h.output(), /^apply=true$/mu);
		assert.doesNotMatch(
			h.kubeCalls(),
			/patch secret production-(?:preflight-results|secret-baseline)/u,
		);
	}
});

test("the real deploy CLI prepares the administrator entry and waits for the same new ID without publishing", (t) => {
	const h = harness({ liveVersion: "v1.2.3", publicationAdministrator: true });
	t.after(h.cleanup);
	const stage = {
		DEPLOY_COMMAND: "deploy",
		DEPLOY_PUBLICATION_PREPARE: "true",
	};
	assert.equal(h.run("plan", { ...stage, ADMIN_STAGE_DRIFT: "write-set" }), 1);
	assert.equal(h.adminCalls().includes("helm upgrade"), false);
	assert.equal(h.run("plan", { ...stage, ADMIN_STAGE_DRIFT: "replica" }), 1);
	assert.equal(h.adminCalls().includes("helm upgrade"), false);
	assert.equal(h.run("plan", stage), 0, h.stderr());
	const before = h.receipt().administratorPreparation;
	assert.equal(before.routes, "planned");
	assert.equal(before.apiReplicas, 2);
	assert.equal(before.originals.length, 4);
	const output = Object.fromEntries(
		h
			.output()
			.trim()
			.split("\n")
			.map((line) => line.split("=")),
	);
	assert.equal(output.publication_prepare, before.planSha256);
	const approved = {
		...stage,
		...h.uploadAdministratorPlan(),
		PLANNED_HELM_COMMIT: output.helm_commit,
		PLANNED_RELEASE: output.release_identity,
		PLANNED_REASONS: output.approval_reasons,
		PLANNED_PUBLICATION_PREPARE: output.publication_prepare,
		APPROVAL_RESULT: "success",
	};
	assert.equal(h.run("apply", { ...approved, APPROVAL_RESULT: "skipped" }), 1);
	assert.equal(h.adminCalls().includes("helm upgrade"), false);
	assert.equal(
		h.run("apply", { ...approved, PLANNED_ARTIFACT_DIGEST: "a".repeat(64) }),
		1,
	);
	assert.equal(
		h.run("apply", { ...approved, ADMIN_STAGE_DRIFT: "authority" }),
		1,
	);
	assert.equal(h.adminCalls().includes("helm upgrade"), false);
	assert.equal(h.run("apply", approved), 0, h.stderr());
	const receipt = h.receipt();
	const verified = receipt.administratorPreparation;
	assert.equal(receipt.revisionAfter, 113);
	assert.equal(verified.routes, "installed");
	assert.equal(verified.verify, "passed");
	assert.equal(verified.authorityVerified, true);
	assert.equal(verified.planArtifact.id, 84);
	assert.deepEqual(verified.originals, before.originals);
	assert.equal(verified.newPublication.status, "prepared");
	assert.equal(verified.newPublication.workerReady, false);
	assert.equal(verified.newPublication.activations, 0);
	assert.equal(verified.newPublication.outbox, 0);
	assert.deepEqual(
		h.adminCalls().filter((call) => !call.endsWith("read only")),
		[
			"authority appended before route",
			"helm upgrade",
			"administrator prepared after route",
		],
	);
	assert.ok(h.calls().every((call) => call === "deploy.sh prod verify"));
});

test("the administrator Apply reports rollback residue without announcing prepare", (t) => {
	const h = harness({ liveVersion: "v1.2.3", publicationAdministrator: true });
	t.after(h.cleanup);
	const command = {
		DEPLOY_COMMAND: "deploy",
		DEPLOY_PUBLICATION_PREPARE: "true",
	};
	assert.equal(h.run("plan", command), 0, h.stderr());
	const plan = h.receipt();
	assert.equal(
		h.run("apply", {
			...command,
			...h.uploadAdministratorPlan(),
			PLANNED_HELM_COMMIT: plan.helmCommit,
			PLANNED_PUBLICATION_PREPARE: plan.administratorPreparation.planSha256,
			PLANNED_REASONS: plan.approval.reasons.join(","),
			APPROVAL_RESULT: "success",
			ADMIN_STAGE_DRIFT: "rollback-left-config",
		}),
		1,
		h.stderr(),
	);
	const receipt = h.receipt();
	assert.equal(receipt.revisionAfter, 114);
	assert.equal(receipt.administratorPreparation.routes, "planned");
	assert.deepEqual(receipt.administratorPreparation.rollbackReadback, {
		deployedBaseline: true,
		candidateConfigMapPresent: true,
	});
	assert.match(receipt.error, /helm upgrade exited 1/u);
	assert.ok(!h.adminCalls().includes("administrator prepared after route"));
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

test("#4630 verification keeps the current history location when restoring old environment inputs", (t) => {
	const h = harness({ acceptance: true });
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
	assert.deepEqual(h.calls(), ["deploy.sh prod verify"]);
	assert.doesNotMatch(
		h.kubeCalls(),
		/rollback-evidence|patch secret production-/u,
	);

	const ordinary = harness({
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
	const h = harness({ helmHistoryNamespace: dedicatedHistory });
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
	const h = harness({ acceptance: true });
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

for (const scenario of [
	"probe",
	"unavailable-first",
	"unavailable-last",
	"failed",
	"cancelled",
	"running",
	"running-forced-retained",
	"success-revoked",
	"history-changed",
	"history-valid",
]) {
	test(`production CLI guards changed baseline while recovering an original operation (${scenario})`, (t) => {
		const probeOnly = [
			"probe",
			"unavailable-first",
			"unavailable-last",
		].includes(scenario);
		const forcedRetained = scenario === "running-forced-retained";
		const revokeAfterPlan = scenario === "success-revoked";
		const withHistory = scenario.startsWith("history-");
		const successful = withHistory || revokeAfterPlan;
		const h = harness({
			acceptance: true,
			preflightReady: forcedRetained,
			...(forcedRetained && { capacity: "{ }", projectionRetainedMisses: 0 }),
			...(withHistory && {
				historyInput: historyEnvelope,
				historyManifest: renderHistory(),
			}),
		});
		t.after(h.cleanup);
		const target = forcedRetained
			? projectionGroups.retained[1]
			: fixtureMeasurementTuple;
		const unavailable = { ...target, configurationHash: "f".repeat(64) };
		const tuples = forcedRetained
			? [...projectionGroups.current, ...projectionGroups.retained]
			: scenario === "unavailable-first"
				? [unavailable, target]
				: scenario === "unavailable-last"
					? [target, unavailable]
					: [target];
		const env = {
			...deployApply,
			ORIGINAL_PREFLIGHT_TUPLES: JSON.stringify(tuples),
		};
		const adopted = {
			"config/api/key": syntheticSecret.toString("base64"),
			"material/key": "b2xk",
			"secrets.json": encodedManifest,
		};
		const baseline = JSON.stringify({
			type: "Opaque",
			metadata: { resourceVersion: "7" },
			data: {
				"files.json": Buffer.from(JSON.stringify(adopted)).toString("base64"),
			},
		});
		writeFileSync(h.clusterBaseline, baseline);
		h.adoptBaseline(adopted);
		const tool = {
			sourceSha: executorSha,
			treeSha: executorTree,
			protocolVersion: 1,
		};
		const originalPlan = join(h.env().RUNNER_TEMP, "deploy-receipt.json");
		writeFileSync(
			originalPlan,
			JSON.stringify({
				kind: "agent-infra-production-deploy",
				schemaVersion: 1,
				phase: "plan",
				command: "deploy",
				passed: true,
				run: { id: "41", attempt: "1" },
				sourceSha,
				preflightTool: tool,
				preflightMeasurementKeys: tuples.map(measurementTupleKey),
				approval: { required: false, reasons: [] },
			}),
		);
		const prior = h.uploadAdministratorPlan(41, originalPlan);
		const podName = "fixture-original-readable";
		const podUid = "original-pod-uid";
		const configuration = JSON.stringify({
			configVersion: "fixture-runtime-config",
		});
		const publicKey = "fixture-public-key";
		const dataDirectory = "/var/lib/agent-runtime";
		const labels = {
			"agent-infra.validation-source": sourceSha,
			"agent-infra.validation-scope": "isolated-template-real-model",
			"agent-infra.validation-owner": podName,
		};
		const pod = {
			metadata: {
				name: podName,
				uid: podUid,
				namespace: "agent-infra",
				labels,
			},
			spec: {
				nodeName: "fixture-original-node",
				containers: [
					{
						name: "runtime",
						image: `runtime@${target.imageDigest}`,
						env: [
							{ name: "AGENT_INFRA_RUNTIME_DATA_DIR", value: dataDirectory },
							{
								name: "AGENT_INFRA_RUNTIME_GRANT_PUBLIC_KEY",
								value: publicKey,
							},
							{
								name: "AGENT_INFRA_RUNTIME_MODEL_CONFIG",
								value: configuration,
							},
							{
								name: "AGENT_INFRA_RUNTIME_SERVICE_TOKEN",
								valueFrom: {
									secretKeyRef: { name: podName, key: "service-token" },
								},
							},
						],
					},
				],
			},
			status: {
				containerStatuses: [
					{
						name: "runtime",
						imageID: `runtime@${target.imageDigest}`,
						ready: true,
						restartCount: 0,
					},
				],
			},
		};
		writeFileSync(join(h.root, "original-probe-pod.json"), JSON.stringify(pod));
		const submittedAt = Date.now() - 100;
		const completedAt = submittedAt + 50;
		const resources = {
			node: { metadata: { name: pod.spec.nodeName, uid: "original-node-uid" } },
			pvc: {
				metadata: { ...pod.metadata, uid: "original-pvc-uid" },
				spec: {
					accessModes: ["ReadWriteOnce"],
					storageClassName: "standard",
					volumeName: "original-volume",
					resources: { requests: { storage: "1Gi" } },
				},
				status: { phase: "Bound", capacity: { storage: "1Gi" } },
			},
			account: {
				metadata: { ...pod.metadata, uid: "original-account-uid" },
				automountServiceAccountToken: false,
			},
			network: {
				metadata: { ...pod.metadata, uid: "original-network-uid" },
				spec: { podSelector: { matchLabels: labels } },
			},
		};
		const limits = { cpu: "100m", memory: "64Mi" };
		const containerResources = {
			requests: { cpu: "10m", memory: "32Mi" },
			limits,
		};
		const encode = (value) =>
			Buffer.from(JSON.stringify(value)).toString("base64");
		const capacity = encode({
			schemaVersion: 1,
			scope: "ack-runtime-capacity",
			sourceCommit: target.appSource,
			imageDigest: target.imageDigest,
			resourceConfigurationHash: target.resourceHash,
			transport: target.transport,
			computeInstanceId: "eci-fixture-original",
			observedResources: containerResources,
			observedContainerResources: ["runtime", "pi-paseo"].map((name) => ({
				name,
				resources: containerResources,
			})),
			storageClassName: "standard",
			storageSize: "1Gi",
			networkDataplaneVerified: false,
			resourceCosts: {
				cpuMillis: 100,
				memoryBytes: 67108864,
				storageBytes: 1073741824,
			},
			...Object.fromEntries(
				Object.entries({
					pvcUidSha256: resources.pvc.metadata.uid,
					serviceAccountUidSha256: resources.account.metadata.uid,
					networkPolicyUidSha256: resources.network.metadata.uid,
					networkPolicySpecSha256: JSON.stringify(resources.network.spec),
				}).map(([key, value]) => [
					key,
					createHash("sha256").update(value).digest("hex"),
				]),
			),
		});
		const ownershipJournal = {
			schemaVersion: 1,
			kind: "ack-template-owned-resources",
			namespace: "agent-infra",
			templateId: target.templateId,
			sourceCommit: target.appSource,
			imageDigest: target.imageDigest,
			owner: podName,
			resources: [
				["Pod", podUid],
				["Secret", "original-secret-uid"],
				["PersistentVolumeClaim", resources.pvc.metadata.uid],
				["ServiceAccount", resources.account.metadata.uid],
				["NetworkPolicy", resources.network.metadata.uid],
			].map(([kind, uid]) => ({ kind, uid, name: podName, state: "created" })),
		};
		const ownership = encode(ownershipJournal);
		for (const [kind, resource] of Object.entries(resources))
			writeFileSync(
				join(h.root, `original-${kind}.json`),
				JSON.stringify(resource),
			);
		const observation = {
			hostSessionRef: "original-host",
			status:
				probeOnly || successful
					? "completed"
					: forcedRetained
						? "running"
						: scenario,
			...(successful && {
				success: {
					completedAt,
					cursorSha256: "3".repeat(64),
					replySha256: createHash("sha256")
						.update(templatePreflightExpectedReply)
						.digest("hex"),
					modelOperationRefs: ["5".repeat(64)],
					nativeTelemetryModelIds: ["fixture-model"],
				},
			}),
		};
		writeFileSync(
			join(h.root, "original-readback.json"),
			JSON.stringify(observation),
		);
		const record = (readable) => ({
			legacy: {
				boundaryRef: "fixture-cutover",
				evidenceSha256: "3".repeat(64),
				outcome: "no-prior-attempt",
			},
			attempt: {
				reservationRef: readable ? "readable-probe" : "unavailable-probe",
				origin: {
					run: "41",
					attempt: "1",
					planSha256: prior.PLANNED_ARTIFACT_DIGEST,
					principalRef: "fixture",
					authorizationRevision: createHash("sha256")
						.update(JSON.stringify(["fixture-deployer", ["fixture-deploy"]]))
						.digest("hex"),
					validationId: "original-validation",
					approvalRef: null,
					evidenceRef: "original-evidence",
					tool,
				},
				receiverProbe: {
					actual: {
						podName: readable ? podName : "fixture-original-unavailable",
						podUid,
						validationSessionId: "original-session",
						operationId: "original-probe",
						requestDigest: "4".repeat(64),
						recovery: {
							principalId: "original-principal",
							agentId: "original-agent",
							turnId: "original-turn",
							generation: 1,
							authorizationRecordId: "original-authority",
							runtimeOperationDigest: "a".repeat(43),
							...(successful && {
								success: {
									configurationRevision: "fixture-revision",
									modelId: "fixture-model",
									modelOptionId: "fixture:model",
									reasoningLevel: "high",
									runtimeConfigVersion: "fixture-runtime-config",
									submittedAt,
									podSha256: preflightRuntimePodHash(pod),
									capacityLayoutSha256: capacityLayoutSha256(pod, resources),
									runtimeModuleSha256: "0".repeat(64),
									capacity,
									ownership,
								},
							}),
							authorizationSha256: protectedRuntimeAuthorization({
								podUid,
								podName,
								secretUid: "original-secret-uid",
								dataDirectory,
								publicKey,
								configuration,
							}),
						},
					},
				},
			},
		});
		const dataField = "measurement-attempts.v1.gz";
		const records = Object.fromEntries(
			tuples.map((tuple) => {
				const entry = record(tuple === target);
				if (forcedRetained && tuple !== target)
					return [measurementTupleKey(tuple), { legacy: entry.legacy }];
				if (!probeOnly) {
					const { actual } = entry.attempt.receiverProbe;
					entry.attempt.receiverProbe = {
						actual: { ...actual, operationId: "rejected-probe" },
						denialSha256: "7".repeat(64),
					};
					entry.attempt.submission = {
						actual: { ...actual, operationId: "original-measurement" },
						ref: "original-submission",
					};
				}
				if (withHistory || forcedRetained) {
					entry.attempt.submission.accepted = {
						hostSessionRef: observation.hostSessionRef,
						evidenceSha256: "6".repeat(64),
					};
				}
				if (withHistory) {
					const { submission } = entry.attempt;
					const candidate = encode({
						sourceCommit: target.appSource,
						imageDigest: target.imageDigest,
						executionId: submission.actual.operationId,
						status: "passed",
						validUntil: Date.now() + 60_000,
					});
					const terminalCapacity = encode({
						...JSON.parse(Buffer.from(capacity, "base64")),
						terminalStatus: "completed",
						submittedAt,
						completedAt,
						maximumConcurrentExecutions: 1,
						modelOperationCount: 1,
						replyMatched: true,
					});
					submission.evidence = {
						candidate,
						capacity: terminalCapacity,
						model: encode({
							schemaVersion: 1,
							scope: "isolated-template-real-model",
							terminalStatus: "completed",
						}),
						validation: encode({
							schemaVersion: 3,
							executionId: submission.actual.operationId,
							status: "passed",
						}),
						ownership: encode({
							...ownershipJournal,
							resources: ownershipJournal.resources.slice(0, 2),
						}),
					};
				}
				return [measurementTupleKey(tuple), entry];
			}),
		);
		writeFileSync(
			join(h.root, "cache.json"),
			JSON.stringify({
				metadata: { resourceVersion: "1" },
				data: {
					[dataField]: gzipSync(
						JSON.stringify({ schemaVersion: 1, records }),
					).toString("base64"),
				},
			}),
		);
		assert.equal(h.run("plan", env), 0, h.receipt().error);
		assert.equal(
			h.receipt().preflightReconcileOnly,
			successful ? undefined : true,
		);
		assert.equal(
			h.receipt().preflightRecheckOriginal,
			successful ? true : undefined,
		);
		if (revokeAfterPlan)
			assert.match(
				h.kubeCalls(),
				/get networkpolicy fixture-original-readable/u,
			);
		assert.doesNotMatch(
			h.kubeCalls(),
			/patch secret production-preflight-results/u,
		);
		if (withHistory) {
			const planned = h.output().match(/^history_receipt_plan=(.*)$/mu)?.[1];
			assert(planned);
			const artifact = h.uploadAdministratorPlan();
			const priorCalls = h.kubeCalls().length;
			const before = h.resultSecret();
			const changed = scenario === "history-changed";
			if (changed) writeFileSync(h.historyMaterial, `${historyEnvelope} `);
			assert.equal(
				h.run("apply", {
					...env,
					...artifact,
					PLANNED_HISTORY_RECEIPT: planned,
					...(changed ? {} : { FAIL_BASELINE_WRITE: "1" }),
				}),
				1,
			);
			const applyCalls = h.kubeCalls().slice(priorCalls);
			assert.equal(readFileSync(h.clusterBaseline, "utf8"), baseline);
			assert.equal(existsSync(h.historyConfigMap), false);
			assert.ok(
				!h
					.calls()
					.some((call) =>
						/ prod (?:deploy|preflight(?:-retained)?)$/u.test(call),
					),
			);
			if (changed) {
				assert.match(h.receipt().error, /DEPLOY_HISTORY_RECEIPT_INVALID/u);
				assert.doesNotMatch(
					applyCalls,
					/delete --raw [^\n]*fixture-original-readable|--field-manager=secret-baseline|patch secret production-preflight-results/u,
				);
				assert.deepEqual(h.resultSecret(), before);
			} else {
				assert.match(
					applyCalls,
					/connection-historical-revocation-receipt-bundle-v1[\s\S]*delete --raw [^\n]*fixture-original-readable[\s\S]*patch secret production-preflight-results[\s\S]*--field-manager=secret-baseline/u,
				);
				const saved = JSON.parse(
					gunzipSync(Buffer.from(h.resultSecret().data[dataField], "base64")),
				);
				const cleanup =
					saved.records[measurementTupleKey(target)].attempt.submission.cleanup;
				assert.ok(
					JSON.parse(Buffer.from(cleanup, "base64")).resources.every(
						(resource) => resource.state === "absent",
					),
				);
			}
			return;
		}
		const artifact = h.uploadAdministratorPlan();
		if (forcedRetained) {
			const readQueries = () =>
				readFileSync(join(h.root, "original-queries"), "utf8")
					.trim()
					.split("\n")
					.map(JSON.parse);
			const originalQuery = {
				operationId: "original-measurement",
				sessionId: "original-session",
				hostSessionRef: "original-host",
				operationDigest: "a".repeat(43),
				authorizationRecordId: "original-authority",
			};
			const assertOriginalQueries = (count) => {
				const queries = readQueries();
				assert.equal(queries.length, count);
				for (const query of queries)
					assert.deepEqual(
						Object.fromEntries(
							Object.keys(originalQuery).map((key) => [key, query[key]]),
						),
						originalQuery,
					);
			};
			const plannedKeys = tupleKeys(tuples);
			assert.equal(
				projectionEvents(h).find(({ command }) => command === "cache-status")
					.status.measurementTuples.length,
				0,
			);
			assert.deepEqual(h.receipt().preflightMeasurementKeys, plannedKeys);
			assertOriginalQueries(1);
			const before = h.resultSecret();
			assert.equal(h.run("apply", { ...env, ...artifact }), 1);
			assert.match(h.receipt().error, /DEPLOY_PREFLIGHT_ORIGINAL_UNCONFIRMED/u);
			assert.deepEqual(h.receipt().preflightMeasurementKeys, plannedKeys);
			assertOriginalQueries(2);
			assert.deepEqual(h.resultSecret(), before);
			assert.equal(readFileSync(h.clusterBaseline, "utf8"), baseline);
			assert.doesNotMatch(
				h.kubeCalls(),
				/patch secret production-preflight-results|--field-manager=secret-baseline|create jobs?\b/u,
			);
			assert.ok(
				!projectionEvents(h).some(
					({ command }) => command === "synthetic-measurement",
				),
			);
			assert.ok(
				!h
					.calls()
					.some((call) =>
						/ prod (?:deploy|preflight(?:-retained)?)$/u.test(call),
					),
			);
			return;
		}
		assert.equal(
			h.run("apply", {
				...env,
				...artifact,
				...(revokeAfterPlan && { ORIGINAL_READBACK_UNAVAILABLE: "1" }),
				...(scenario === "running" && { ORIGINAL_CAS_REPLY_LOST: "1" }),
			}),
			1,
		);
		assert.equal(
			h.receipt().preflightReconcileOnly,
			revokeAfterPlan ? undefined : true,
		);
		assert.equal(readFileSync(h.clusterBaseline, "utf8"), baseline);
		assert.doesNotMatch(h.kubeCalls(), /--field-manager=secret-baseline/u);
		assert.equal(
			h.kubeCalls().match(/patch secret production-preflight-results/gu)
				?.length,
			revokeAfterPlan ? undefined : probeOnly || scenario === "running" ? 1 : 2,
		);
		assert.ok(
			!h
				.calls()
				.some((call) =>
					/ prod (?:deploy|preflight(?:-retained)?)$/u.test(call),
				),
		);
		const stored = JSON.parse(
			gunzipSync(Buffer.from(h.resultSecret().data[dataField], "base64")),
		);
		const attempt = stored.records[measurementTupleKey(target)].attempt;
		if (revokeAfterPlan) {
			assert.match(h.receipt().error, /DEPLOY_PREFLIGHT_ORIGINAL_UNCONFIRMED/u);
			assert.deepEqual(attempt, records[measurementTupleKey(target)].attempt);
		} else {
			const original = probeOnly ? attempt.receiverProbe : attempt.submission;
			assert.equal(original.accepted.hostSessionRef, "original-host");
			assert.equal(
				original.terminal?.outcome,
				scenario === "running" ? undefined : observation.status,
			);
			if (probeOnly) assert.equal(attempt.submission, undefined);
			else assert.equal(attempt.submission.evidence, undefined);
		}
		if (tuples.length > 1) {
			assert.match(h.kubeCalls(), /get pod fixture-original-unavailable/u);
			assert.deepEqual(
				stored.records[measurementTupleKey(unavailable)],
				records[measurementTupleKey(unavailable)],
			);
		}
	});
}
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
		assert.equal(
			h.run("plan", { DEPLOY_COMMAND: "deploy" }),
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
			h.run("apply", { ...deployApply, ...artifact }),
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
	assert.ok(h.calls().includes("deploy.sh prod rollback 111 --check"));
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

test("a native recovery-only Plan cannot deploy if preflight cache becomes ready", (t) => {
	const h = harness({ acceptance: true });
	t.after(h.cleanup);
	assert.equal(
		h.run("plan", { DEPLOY_COMMAND: "deploy" }),
		0,
		h.receipt().error,
	);
	const path = join(h.env().RUNNER_TEMP, "deploy-receipt.json");
	const planned = h.receipt();
	writeFileSync(
		path,
		JSON.stringify({
			...planned,
			preflight: "required",
			preflightReconcileOnly: true,
			preflightTool: {
				sourceSha: executorSha,
				treeSha: executorTree,
				protocolVersion: 1,
			},
			preflightMeasurementKeys: [measurementTupleKey(fixtureMeasurementTuple)],
		}),
	);
	const artifact = h.uploadAdministratorPlan();
	assert.equal(h.run("apply", { ...deployApply, ...artifact }), 1);
	assert.equal(h.receipt().preflightReconcileOnly, true);
	assert.ok(
		!h
			.calls()
			.some((call) => / prod (?:deploy|preflight(?:-retained)?)$/u.test(call)),
	);
	assert.doesNotMatch(
		h.kubeCalls(),
		/patch secret production-(?:preflight-results|secret-baseline)/u,
	);
});

function closedSenderRecoveryFixture(
	t,
	{ sender, ...options } = {},
	configureEvidence = () => {},
) {
	const h = harness({
		acceptance: true,
		preflightReady: false,
		measurementFails: true,
		gateReasons: ["migrations-pending"],
		...options,
	});
	t.after(h.cleanup);
	const tuple = fixtureMeasurementTuple;
	const authorization = createHash("sha256")
		.update(JSON.stringify(["fixture-deployer", ["fixture-deploy"]]))
		.digest("hex");
	const evidence = closedSenderFixture(tuple, authorization, sender);
	configureEvidence(evidence);
	for (const [kind, receipt, artifact] of [
		["plan", evidence.plan, evidence.planArtifact],
		["apply", evidence.apply, evidence.applyArtifact],
	]) {
		const directory = join(h.root, "original-" + kind);
		mkdirSync(directory);
		const path = join(directory, "deploy-receipt.json");
		const zip = join(h.root, artifact.id + ".zip");
		writeFileSync(path, JSON.stringify(receipt));
		execFileSync("zip", ["-q", "-j", zip, path]);
		const bytes = readFileSync(zip);
		const digest = createHash("sha256").update(bytes).digest("hex");
		const metadata = {
			id: artifact.id,
			name: `deploy-${kind}-receipt-1`,
			expired: false,
			size_in_bytes: bytes.length,
			digest: `sha256:${digest}`,
			workflow_run: artifact.run,
		};
		artifact.digest = metadata.digest;
		if (kind === "plan") {
			evidence.original.planSha256 = digest;
			writeFileSync(
				join(h.root, "plan-artifact-123.json"),
				JSON.stringify(metadata),
			);
		} else {
			writeFileSync(
				join(h.root, "closed-sender-apply-artifact.json"),
				JSON.stringify({ artifacts: [metadata] }),
			);
		}
	}
	for (const [name, document] of Object.entries({
		run: evidence.native,
		jobs: {
			total_count: 3,
			jobs: [evidence.planJob, evidence.approvalJob, evidence.job],
		},
		history: [{ total_count: 1, workflow_runs: [evidence.native] }],
		log: evidence.log,
		commit: evidence.commit,
	}))
		writeFileSync(
			join(h.root, `closed-sender-${name}.json`),
			JSON.stringify(document),
		);
	const field = "measurement-attempts.v1.gz";
	const key = measurementTupleKey(tuple);
	const state = JSON.parse(
		gunzipSync(Buffer.from(fixtureLegacyEligibility(tuple), "base64")),
	);
	const attempt = {
		reservationRef: "original-sender-reservation",
		origin: evidence.original,
	};
	const priorAttempt =
		sender === "current"
			? {
					reservationRef: "already-closed-legacy-sender",
					origin: {
						...closedSenderFixture(tuple, authorization).original,
						run: "122",
						validationId: "already-closed-legacy-validation",
						approvalRef: "approval-122-1",
						evidenceRef: "run-122-attempt-1",
					},
					preSubmitFailure: {
						authorityRef: "protected-sender-closed",
						evidenceSha256: "5".repeat(64),
					},
				}
			: undefined;
	state.records[key].attempt = attempt;
	if (priorAttempt) state.records[key].priorAttempt = priorAttempt;
	writeFileSync(
		join(h.root, "cache.json"),
		JSON.stringify({
			metadata: {
				resourceVersion: "1",
				uid: "fixture-results",
				creationTimestamp: "2025-12-01T00:00:00Z",
			},
			data: { [field]: gzipSync(JSON.stringify(state)).toString("base64") },
		}),
	);
	return { h, field, key, attempt, priorAttempt, evidence };
}

function planClosedSenderRecovery(h) {
	assert.equal(
		h.run("plan", { DEPLOY_COMMAND: "deploy" }),
		0,
		h.receipt().error,
	);
	assert.equal(h.receipt().preflightRecheckOriginal, true);
	assert.equal(h.receipt().preflightReconcileOnly, undefined);
	const proofs = Object.entries(h.receipt().preflightOriginalSenderProofs);
	assert.equal(proofs.length, 1);
	assert.equal(proofs[0][0], measurementTupleKey(fixtureMeasurementTuple));
	assert.match(proofs[0][1], /^[a-f0-9]{64}$/u);
	const planned = h.uploadAdministratorPlan();
	return {
		...deployApply,
		...planned,
		PLANNED_REASONS: "migrations-pending",
	};
}

for (const sender of ["legacy", "current"]) {
	test(`production CLI settles the original reservation in the same approved Apply for the ${sender} sender`, (t) => {
		const { h, field, key, attempt, priorAttempt } =
			closedSenderRecoveryFixture(t, {
				sender,
			});
		const approvals = planClosedSenderRecovery(h);
		assert.equal(h.run("apply", approvals), 1, h.receipt().error);
		assert.match(h.receipt().error, /DEPLOY_APPROVAL_REQUIRED/u);
		assert.doesNotMatch(
			h.kubeCalls(),
			/patch secret production-preflight-results/u,
		);
		assert.ok(!h.calls().includes("deploy.sh prod preflight"));

		assert.equal(
			h.run("apply", { ...approvals, APPROVAL_RESULT: "success" }),
			1,
		);
		assert.match(
			h.receipt().error,
			/DEPLOY_STEP_FAILED: template preflight failed/u,
		);
		assert.ok(h.calls().includes("deploy.sh prod preflight"));
		assert.equal(
			h.kubeCalls().match(/patch secret production-preflight-results/g)?.length,
			1,
		);
		assert.equal(
			h.kubeCalls().match(/get secret deploy-log-123-1-apply/g)?.length,
			2,
		);
		const record = JSON.parse(
			gunzipSync(Buffer.from(h.resultSecret().data[field], "base64")),
		).records[key];
		assert.deepEqual(record.priorAttempt, priorAttempt);
		const result = record.attempt;
		assert.deepEqual(
			{ reservationRef: result.reservationRef, origin: result.origin },
			attempt,
		);
		assert.equal(
			result.preSubmitFailure.authorityRef,
			"protected-sender-closed",
		);
	});
}

test("production CLI rejects a recreated measurement ledger carrying the same reservation", (t) => {
	const { h, field } = closedSenderRecoveryFixture(t);
	const approvals = planClosedSenderRecovery(h);
	const path = join(h.root, "cache.json");
	const replacement = h.resultSecret();
	replacement.metadata.uid = "recreated-ledger";
	replacement.metadata.creationTimestamp = "2026-01-04T00:00:00Z";
	writeFileSync(path, JSON.stringify(replacement));

	assert.equal(h.run("apply", { ...approvals, APPROVAL_RESULT: "success" }), 1);
	assert.match(h.receipt().error, /DEPLOY_PREFLIGHT_ORIGINAL_UNCONFIRMED/u);
	assert.doesNotMatch(
		h.kubeCalls(),
		/patch secret production-preflight-results/u,
	);
	assert.ok(!h.calls().includes("deploy.sh prod preflight"));
	assert.equal(h.resultSecret().data[field], replacement.data[field]);
});

test("production CLI rejects drift of the protected log after the approved Plan", (t) => {
	const { h, field } = closedSenderRecoveryFixture(t, { sender: "current" });
	const approvals = planClosedSenderRecovery(h);
	const before = h.resultSecret().data[field];
	const path = join(h.root, "closed-sender-log.json");
	const log = JSON.parse(readFileSync(path, "utf8"));
	log.metadata.resourceVersion = "changed-protected-log-version";
	writeFileSync(path, JSON.stringify(log));

	assert.equal(h.run("apply", { ...approvals, APPROVAL_RESULT: "success" }), 1);
	assert.match(h.receipt().error, /DEPLOY_PREFLIGHT_ORIGINAL_UNCONFIRMED/u);
	assert.doesNotMatch(
		h.kubeCalls(),
		/patch secret production-preflight-results/u,
	);
	assert.ok(!h.calls().includes("deploy.sh prod preflight"));
	assert.equal(h.resultSecret().data[field], before);
});

function seedClosedSenderLogList(h, phase = "plan", count = 29) {
	const list = join(h.root, "closed-sender-log-list");
	writeFileSync(
		list,
		Array.from(
			{ length: count },
			(_, i) =>
				`2026-01-02T00:00:00Z deploy-log-${500 + i}-1-${phase} ordinary-${i} 1\n`,
		).join(""),
	);
	return list;
}

test("production CLI preserves the original protected log across Plan, independent status and approved Apply", (t) => {
	const { h } = closedSenderRecoveryFixture(t, { logStorage: true });
	const list = seedClosedSenderLogList(h);
	const approvals = planClosedSenderRecovery(h);
	assert.doesNotMatch(
		h.logCalls(),
		/delete --raw [^\n]*deploy-log-123-1-apply/u,
	);
	assert.equal(readFileSync(list, "utf8").trim().split("\n").length, 29);
	assert.ok(existsSync(join(h.root, "closed-sender-log.json")));

	assert.equal(
		h.run("plan", { DEPLOY_COMMAND: "status", GITHUB_RUN_ID: "43" }),
		0,
		h.receipt().error,
	);
	assert.equal(h.receipt().log, "deploy-log-43-1-plan");
	assert.doesNotMatch(
		h.logCalls(),
		/delete --raw [^\n]*deploy-log-123-1-apply/u,
	);
	assert.equal(readFileSync(list, "utf8").trim().split("\n").length, 30);
	assert.ok(existsSync(join(h.root, "closed-sender-log.json")));

	assert.equal(h.run("apply", { ...approvals, APPROVAL_RESULT: "success" }), 1);
	assert.match(
		h.receipt().error,
		/DEPLOY_STEP_FAILED: template preflight failed/u,
	);
	assert.ok(h.calls().includes("deploy.sh prod preflight"));
	assert.equal(
		h.kubeCalls().match(/patch secret production-preflight-results/g)?.length,
		1,
	);
	assert.ok(existsSync(join(h.root, "closed-sender-log.json")));

	assert.equal(
		h.run("plan", { DEPLOY_COMMAND: "deploy", GITHUB_RUN_ID: "44" }),
		0,
		h.receipt().error,
	);
	assert.ok(!existsSync(join(h.root, "closed-sender-log.json")));
});

test("log storage retains a pending original log with unfamiliar sender provenance", (t) => {
	const { h, field, key } = closedSenderRecoveryFixture(t, {
		logStorage: true,
	});
	const list = seedClosedSenderLogList(h);
	const ledger = h.resultSecret();
	const data = JSON.parse(
		gunzipSync(Buffer.from(ledger.data[field], "base64")),
	);
	const origin = data.records[key].attempt.origin;
	delete origin.tool;
	origin.principalRef = "fixture-original-identity";
	ledger.data[field] = gzipSync(JSON.stringify(data)).toString("base64");
	writeFileSync(join(h.root, "cache.json"), JSON.stringify(ledger));

	assert.equal(
		h.run("plan", { DEPLOY_COMMAND: "accept" }),
		0,
		h.receipt().error,
	);
	assert.ok(existsSync(join(h.root, "closed-sender-log.json")));
	assert.equal(readFileSync(list, "utf8").trim().split("\n").length, 29);
	assert.doesNotMatch(
		h.logCalls(),
		/delete --raw [^\n]*deploy-log-123-1-apply/u,
	);
});

test("log storage retains existing legacy unknown references until their outcome is known", async (t) => {
	for (const kind of ["original", "history", "settled"]) {
		await t.test(kind, (t) => {
			const { h, field, key, attempt } = closedSenderRecoveryFixture(t, {
				logStorage: true,
			});
			seedClosedSenderLogList(h);
			const ledger = h.resultSecret();
			const data = JSON.parse(
				gunzipSync(Buffer.from(ledger.data[field], "base64")),
			);
			const legacy = data.records[key].legacy;
			delete data.records[key].attempt;
			legacy.outcome = kind === "settled" ? "no-prior-attempt" : "unknown";
			if (kind === "original") {
				legacy.original = attempt.origin;
			} else {
				legacy.history = [
					{
						run: attempt.origin.run,
						attempt: attempt.origin.attempt,
						executorSha: attempt.origin.tool.sourceSha,
						id: "21",
						digest: `sha256:${"8".repeat(64)}`,
					},
				];
			}
			ledger.data[field] = gzipSync(JSON.stringify(data)).toString("base64");
			writeFileSync(join(h.root, "cache.json"), JSON.stringify(ledger));

			assert.equal(
				h.run("plan", { DEPLOY_COMMAND: "accept" }),
				0,
				h.receipt().error,
			);
			assert.equal(
				existsSync(join(h.root, "closed-sender-log.json")),
				kind !== "settled",
			);
		});
	}
});

test("log storage retains current output when pending references fill the retention budget", (t) => {
	const { h, field, key, attempt } = closedSenderRecoveryFixture(t, {
		logStorage: true,
	});
	const list = seedClosedSenderLogList(h, "apply");
	const ledger = h.resultSecret();
	const data = JSON.parse(
		gunzipSync(Buffer.from(ledger.data[field], "base64")),
	);
	const runs = [
		attempt.origin.run,
		...Array.from({ length: 29 }, (_, i) => String(500 + i)),
	];
	data.records[key] = {
		legacy: {
			...data.records[key].legacy,
			outcome: "unknown",
			history: runs.map((run, index) => ({
				run,
				attempt: "1",
				executorSha: attempt.origin.tool.sourceSha,
				id: String(1000 + index),
				digest: `sha256:${"8".repeat(64)}`,
			})),
		},
	};
	ledger.data[field] = gzipSync(JSON.stringify(data)).toString("base64");
	writeFileSync(join(h.root, "cache.json"), JSON.stringify(ledger));

	assert.equal(
		h.run("plan", { DEPLOY_COMMAND: "accept" }),
		0,
		h.receipt().error,
	);
	assert.match(readFileSync(list, "utf8"), /deploy-log-42-1-plan/u);
	assert.doesNotMatch(h.logCalls(), /delete --raw/u);
});

function legacyCutoverLogFixture(t, race = false) {
	const { h, field, key, evidence } = closedSenderRecoveryFixture(
		t,
		{ logStorage: true },
		({ apply }) => {
			apply.preflight = "measured";
			apply.steps = [
				{ name: "template preflight", exitCode: 0 },
				{ name: "retained capacity preflight", exitCode: 2 },
			];
		},
	);
	const hash = (value) => createHash("sha256").update(value).digest("hex");
	const encode = (value) =>
		Buffer.from(JSON.stringify(value)).toString("base64");
	const tuple = fixtureMeasurementTuple;
	const adopted = "2026-01-01T10:00:00.000Z";
	const output = `codex ${tuple.imageDigest.slice(7, 19)} attempt 1: passed in 1s\nadopted codex at ${adopted} for namespace agent-infra (${tuple.namespaceUid})\ncapacity profiles: 1 (1 new), resourceConfigurationHash ${tuple.resourceHash}\n`;
	evidence.log.data["output.log.gz"] = gzipSync(output).toString("base64");
	writeFileSync(
		join(h.root, "closed-sender-log.json"),
		JSON.stringify(evidence.log),
	);
	const candidate = {
		templateId: "codex",
		status: "passed",
		sourceCommit: sourceSha,
		imageDigest: tuple.imageDigest,
		executionId: "original-legacy-execution",
	};
	const adoptedCandidate = {
		candidate,
		adoption: {
			adoptedAt: Date.parse(adopted),
			target: {
				namespace: "agent-infra",
				sourceCommit: sourceSha,
				namespaceUid: tuple.namespaceUid,
				clusterUid: tuple.clusterUid,
				installationId: tuple.installationId,
			},
			provenance: {
				candidateFileSha256: hash(JSON.stringify(candidate)),
				preflightFileSha256: hash(JSON.stringify(candidate)),
			},
		},
	};
	const capacity = {
		scope: "ack-runtime-capacity",
		sourceCommit: sourceSha,
		imageDigest: tuple.imageDigest,
		computeInstanceId: "eci-original",
		resourceConfigurationHash: tuple.resourceHash,
		terminalStatus: "completed",
		replyMatched: true,
	};
	const snapshot = pack(
		{
			source: sourceSha,
			capacity: "f".repeat(64),
			codexOnly: true,
			files: {
				"worker/execution-capacity-profiles.json": encode({}),
				"api/template-validation-codex.json": encode(adoptedCandidate),
				"evidence/template-validation/codex/candidate.json": encode(candidate),
				"evidence/template-validation/codex/preflight.json": encode(candidate),
				[`evidence/capacity/${hash(JSON.stringify(capacity))}.json`]:
					encode(capacity),
			},
		},
		[],
	);
	const state = h.resultSecret();
	const records = {};
	const list = seedClosedSenderLogList(h, "plan", race ? 27 : 29);
	if (race) {
		writeFileSync(
			list,
			readFileSync(list, "utf8") +
				"2025-12-31T00:00:00Z deploy-log-122-1-apply extra-uid 1\n",
		);
		records["1".repeat(64)] = {
			legacy: {
				boundaryRef: "older-unknown",
				evidenceSha256: "e".repeat(64),
				outcome: "unknown",
				history: [
					{
						run: "122",
						attempt: "1",
						executorSha: "2".repeat(40),
						id: "22",
						digest: "sha256:" + "a".repeat(64),
					},
				],
			},
		};
	}
	state.data[field] = gzipSync(
		JSON.stringify({ schemaVersion: 1, records }),
	).toString("base64");
	state.data["results.gz"] = snapshot;
	writeFileSync(join(h.root, "cache.json"), JSON.stringify(state));
	const values = JSON.parse(
		readFileSync(join(h.root, "initial-values.json"), "utf8"),
	);
	values.deploymentRelease.source.releaseRun = 124;
	writeFileSync(join(h.root, "initial-values.json"), JSON.stringify(values));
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
			executorSha,
			boundaryRef: "fixture-cutover",
			evidenceSha256: "e".repeat(64),
			unknownRanges: [],
			measurements: { [key]: "no-prior-attempt" },
			legacyRuns: [
				{
					run: evidence.native.id,
					attempt: 1,
					executorSha: evidence.native.head_sha,
					receipt: {
						phase: "apply",
						id: evidence.applyArtifact.id,
						digest: evidence.applyArtifact.digest,
					},
					archiveProof: {
						plan: {
							id: evidence.planArtifact.id,
							digest: evidence.planArtifact.digest,
						},
						log: { uid: evidence.log.metadata.uid, outputSha256: hash(output) },
					},
				},
			],
		}),
	);
	const approve = () => {
		assert.equal(
			h.run("plan", { DEPLOY_COMMAND: "deploy" }),
			0,
			readFileSync(
				join(h.env().RUNNER_TEMP, "deploy-executor", "output.log"),
				"utf8",
			).slice(-1400),
		);
		assert.match(h.receipt().preflightCutoverSha256, /^[a-f0-9]{64}$/u);
		assert.deepEqual(
			JSON.parse(
				gunzipSync(Buffer.from(h.resultSecret().data[field], "base64")),
			).records,
			records,
		);
		return {
			...deployApply,
			...h.uploadAdministratorPlan(),
			PLANNED_REASONS: "migrations-pending",
			PLANNED_RELEASE: h.output().match(/^release_identity=(.*)$/mu)[1],
			APPROVAL_RESULT: "success",
		};
	};
	const apply = (approved) => {
		assert.equal(h.run("apply", approved), 1, h.receipt().error);
		assert.match(h.receipt().error, /DEPLOY_PREFLIGHT_CUTOVER_UNCONFIRMED/u);
		const imported = JSON.parse(
			gunzipSync(Buffer.from(h.resultSecret().data[field], "base64")),
		).records[key];
		assert.equal(imported.legacy.outcome, "unknown");
		assert.equal(imported.legacy.history[0].run, "123");
		assert.equal(
			h.kubeCalls().match(/patch secret production-preflight-results/g)?.length,
			1,
		);
		assert.ok(!h.calls().includes("deploy.sh prod preflight"));
	};
	return { h, approve, apply, list };
}

test("legacy cutover Plan retains the verified log needed by its approved Apply", (t) => {
	const { h, approve, apply } = legacyCutoverLogFixture(t);
	const approved = approve();
	assert.ok(existsSync(join(h.root, "closed-sender-log.json")));
	apply(approved);
});

test("an independent reader cannot prune the log during a first legacy cutover import", async (t) => {
	const { h, approve, apply, list } = legacyCutoverLogFixture(t, true);
	const approved = approve();
	const readerTemp = join(h.root, "independent-runner-temp");
	mkdirSync(readerTemp);
	const reader = spawn(process.execPath, [deployScript, "plan"], {
		env: h.env({
			DEPLOY_COMMAND: "status",
			GITHUB_RUN_ID: "43",
			RUNNER_TEMP: readerTemp,
			TEST_CUTOVER_READER_PAUSE: "1",
		}),
		stdio: "ignore",
	});
	const finished = once(reader, "exit");
	const snapshot = join(h.root, "cutover-reader-snapshot");
	const deadline = Date.now() + 20000;
	try {
		while (
			!existsSync(snapshot) &&
			reader.exitCode === null &&
			Date.now() < deadline
		)
			await delay(20);
		assert.ok(
			existsSync(snapshot) || reader.exitCode === 0,
			"the independent reader did not reach retention or complete",
		);
		const listed = readFileSync(list, "utf8").trim().split("\n");
		listed.push(
			"2026-01-01T10:00:13Z deploy-log-123-1-apply fixture-log-uid 1",
		);
		const byCreation = listed.sort((left, right) => right.localeCompare(left));
		assert.equal(byCreation.length, 31);
		assert.equal(byCreation[29].split(" ")[1], "deploy-log-123-1-apply");
		assert.equal(byCreation[30].split(" ")[1], "deploy-log-122-1-apply");
		apply(approved);
	} finally {
		writeFileSync(join(h.root, "cutover-reader-release"), "");
		const [code] = await finished;
		assert.equal(code, 0);
	}
	assert.ok(existsSync(join(h.root, "closed-sender-log.json")));
	assert.ok(
		!existsSync(snapshot),
		"independent status reached the pruning ledger read",
	);
	assert.doesNotMatch(
		h.logCalls(),
		/delete --raw [^\n]*deploy-log-123-1-apply/u,
	);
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

test("a new Plan reads a retained legacy unknown and cannot create another intent", (t) => {
	const h = harness({ acceptance: true, preflightReady: false });
	t.after(h.cleanup);
	const attempts = gzipSync(
		JSON.stringify({
			schemaVersion: 1,
			records: {
				[measurementTupleKey(fixtureMeasurementTuple)]: {
					legacy: {
						boundaryRef: "original-cutover",
						evidenceSha256: "f".repeat(64),
						outcome: "unknown",
					},
				},
			},
		}),
	).toString("base64");
	writeFileSync(
		join(h.root, "cache.json"),
		JSON.stringify({
			metadata: { resourceVersion: "1" },
			data: { "measurement-attempts.v1.gz": attempts },
		}),
	);
	assert.equal(h.run("plan", { DEPLOY_COMMAND: "deploy" }), 1);
	assert.match(h.receipt().error, /DEPLOY_PREFLIGHT_ORIGINAL_UNCONFIRMED/u);
	assert.doesNotMatch(
		h.kubeCalls(),
		/patch secret production-preflight-results/u,
	);
	assert.equal(h.resultSecret().data["measurement-attempts.v1.gz"], attempts);
});

test("an ACS capacity archive belongs to the same deployed placement on a later verify", (t) => {
	const manifest = sessionHistorySnapshot("acs").manifest;
	const h = harness({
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
	const h = harness({ acceptance: true });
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
	const h = harness({ acceptance: true });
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
test("#4916 Apply keeps complete measurements when a template publication is unprepared", (t) => {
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
	assert.equal(
		h.run("apply", { ...deployApply, TEMPLATE_PUBLICATION_UNPREPARED: "1" }),
		1,
	);
	assert.match(h.receipt().error, /DEPLOY_STEP_FAILED: gate failed/u);
	assert.equal(h.receipt().preflight, "measured");
	const failedGate = h
		.receipt()
		.steps.find((step) => step.name === "gate" && step.exitCode !== 0);
	assert.deepEqual(failedGate.errorCodes, []);
	assert.match(
		h.summary(),
		/\| Step gate \| exit 1, \d+s; error codes: none \|/u,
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
		"error codes: CACHE_GROUP_LIMIT_EXCEEDED, P1_RETAINED_BINDING_UNEXPECTED, WORKER_NETWORK_CAPACITY_INVALID";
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
	assert.equal(failed.exitCode, 8);
	assert.deepEqual(failed.errorCodes, ["CACHE_GROUP_LIMIT_EXCEEDED"]);
	assert.match(
		h.stdout(),
		/preflight-manifest: exit 8 after \d+s; error codes: CACHE_GROUP_LIMIT_EXCEEDED\n/u,
	);
	assert.match(
		h.summary(),
		/\| Step preflight-manifest \| exit 8, \d+s; error codes: CACHE_GROUP_LIMIT_EXCEEDED \|/u,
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
	const h = harness({ acceptance: true, projectionRetainedMisses: 0 });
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

test("#5229 a forced retained target with legacy-only unknown fails the cutover gate", (t) => {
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
	assert.equal(h.run("apply", { ...deployApply, ...artifact }), 1);
	assert.match(h.receipt().error, /DEPLOY_PREFLIGHT_CUTOVER_UNCONFIRMED/u);
	assert.ok(h.receipt().preflightMeasurementKeys.includes(key));
	assert.ok(
		!projectionEvents(h).some(
			({ command }) => command === "synthetic-measurement",
		),
	);
	assert.doesNotMatch(
		h.kubeCalls(),
		/patch secret production-(?:preflight-results|secret-baseline)/u,
	);
	assert.equal(h.resultSecret().data["measurement-attempts.v1.gz"], attempts);
	assert.equal(
		existsSync(
			join(h.env().RUNNER_TEMP, "deploy-executor", "preflight-protection.json"),
		),
		false,
	);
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

test("status reads the cluster and keeps command output out of the public receipt", (t) => {
	const h = harness();
	t.after(h.cleanup);
	assert.equal(h.run("plan", { DEPLOY_COMMAND: "status" }), 0);
	assert.deepEqual(h.calls(), ["deploy.sh prod status"]);
	const receipt = h.receipt();
	assert.equal(receipt.helmCommit, helmSha);
	assert.equal(receipt.sourceSha, sourceSha);
	assert.equal(receipt.log, "deploy-log-42-1-plan");
	assert.match(h.output(), /^apply=false$/mu);
	assert.match(h.output(), /^deploy_identity=direct-oidc$/mu);
	for (const text of [JSON.stringify(receipt), h.summary()])
		assert.doesNotMatch(text, /10\.0\.1|deploy\.invalid|KEY/u);
	assert.equal(h.logSecret().metadata.namespace, "agent-infra-deployer");
});

test("#4975 the receipt reports deployment repository entries outside the agent-infra/ layout without blocking", (t) => {
	const clean = harness();
	t.after(clean.cleanup);
	assert.equal(clean.run("plan", { DEPLOY_COMMAND: "status" }), 0);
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
	assert.equal(h.run("plan", { DEPLOY_COMMAND: "status" }), 0);
	assert.equal(h.receipt().passed, true);
	assert.deepEqual(h.receipt().deploymentRepositoryLayout, [
		"agent-infra-ack/",
		"agent-infra/.secrets/oidc-4436",
		"agent-infra/environments/oidc-4436",
	]);
	assert.match(
		h.summary(),
		/\| Deployment repository layout \| 3 outside agent-infra\/ prod and preview slots \(not blocking\)<br><code>agent-infra-ack\/<\/code>/u,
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

test("log storage retains existing evidence when the protected ledger cannot be read", (t) => {
	const h = harness({ acceptance: true, logStorage: true });
	t.after(h.cleanup);
	assert.equal(
		h.run("plan", {
			DEPLOY_COMMAND: "accept",
			TEST_LOG_LEDGER_UNREADABLE: "1",
		}),
		0,
		h.receipt().error,
	);
	assert.equal(h.receipt().log, "deploy-log-42-1-plan");
	assert.match(h.kubeCalls(), /get secret production-preflight-results/u);
	assert.doesNotMatch(h.logCalls(), /delete --raw/u);
	assert.match(h.stdout(), /command output stored; log retention incomplete/u);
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
		h.setLogState("quarantine");
		assert.equal(h.run("plan", env), 1);
		assert.match(h.receipt().error, /DEPLOY_LOG_STORAGE_UNAVAILABLE/u);
		assert.equal(h.receipt().log, undefined);
		assert.deepEqual(h.calls(), ["deploy.sh prod status"]);
		assert.deepEqual(h.logSecret(), logged);
		assert.equal(h.logCalls(), calls);
		h.setLogState("ready");
		assert.equal(h.run("plan", env), 0);
		assert.equal(h.receipt().logNamespace, "agent-infra-deploy-logs");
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
	assert.deepEqual(h.calls(), ["deploy.sh prod status"]);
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
	assert.deepEqual(h.calls(), ["deploy.sh prod status"]);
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

test("rollback binds its approved starting revision and target through private Apply", (t) => {
	const h = harness();
	t.after(h.cleanup);
	const inputs = {
		DEPLOY_COMMAND: "rollback",
		DEPLOY_REVISION: "111",
		PLANNED_HELM_COMMIT: helmSha,
	};
	assert.equal(h.run("plan", inputs), 0);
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
	assert.deepEqual(h.calls(), ["deploy.sh prod rollback 111 --check"]);
	assert.equal(h.run("apply", { ...planned, APPROVAL_RESULT: "success" }), 0);
	assert.deepEqual(h.calls(), [
		"deploy.sh prod rollback 111 --check",
		"deploy.sh prod rollback 111",
	]);
	assert.match(h.summary(), /revert the deployment repository commits/u);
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
	} = {},
) {
	const manifests = releaseManifests();
	const source = {
		sha: sourceSha,
		repository: "AgoraIO-Extensions/agent-infra",
		releaseRun: 123,
		attempt: 1,
	};
	const deploymentRelease = { source, manifests };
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
	const profiles = providers.map((provider) => {
		const placement =
			provider === "acs"
				? { sessionRuntimePlacement: { compute: "acs", architecture: "amd64" } }
				: {};
		const resourceConfigurationHash = workloadResourceConfigurationHashV1({
			...policy,
			...placement,
		});
		const bytes = Buffer.from(
			JSON.stringify({
				...placement,
				schemaVersion: 1,
				scope: "ack-runtime-capacity",
				sourceCommit: sourceSha,
				transport: "paseo-sdk-pod",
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
			}),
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
	});
	const candidate = {
		schemaVersion: 1,
		templateId: "codex",
		sourceCommit: sourceSha,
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
		sourceCommit: sourceSha,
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
		sourceSha,
		profiles,
	});
	const workerConfiguration = {
		"configuration.mjs": Buffer.from("export {};").toString("base64"),
		"session-capacity.json": base64Json(policy),
		"execution-capacity-profiles.json":
			files["worker/execution-capacity-profiles.json"],
	};
	const snapshot = {
		source: sourceSha,
		codexOnly: true,
		capacity: preflightCapacityInputSha256(
			Buffer.from(workerConfiguration["session-capacity.json"], "base64"),
			{ agent: agentCompute, session: compute },
		),
		files,
	};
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
		},
		configuration: {
			enabled: true,
			api: {
				"configuration.mjs": workerConfiguration["configuration.mjs"],
				"template-validation-codex.json":
					files["api/template-validation-codex.json"],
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
			assert.deepEqual(h.calls(), ["deploy.sh prod rollback 111 --check"]);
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
			assert.equal(h.calls().at(-1), "deploy.sh prod rollback 111");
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
	assert.deepEqual(h.calls(), ["deploy.sh prod rollback 111 --check"]);
	writeFileSync(policyPath, proof);
	assert.equal(h.run("apply", apply), 0, h.receipt().error);
	assert.equal(h.receipt().revisionAfter, 114);
	assert.equal(h.receipt().sessionRecovery, undefined);
	assert.deepEqual(h.calls(), [
		"deploy.sh prod rollback 111 --check",
		"deploy.sh prod rollback 111",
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
			assert.deepEqual(h.calls(), ["deploy.sh prod rollback 111 --check"]);
			writeFileSync(manifest, history[112].manifest);
		}
		assert.equal(h.run("apply", applyInputs), 0, h.receipt().error);
		assert.equal(h.receipt().revisionAfter, 114);
		assert.deepEqual(h.calls(), [
			"deploy.sh prod rollback 111 --check",
			"deploy.sh prod rollback 111",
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
		assert.deepEqual(h.calls(), ["deploy.sh prod rollback 111"]);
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
			const [key] = Object.keys(records);
			assert.equal(
				records[key].attempt.submission.terminal.outcome,
				"completed",
			);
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
			// #5096: deploy.sh requires the executor chart for deploy and rollback publication checks.
			assert.equal(input.chartDir, executorChart, `${command} ${phase}`);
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

test("the workflow entry forwards a runner cancellation to the private accept process", async (t) => {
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
	child.kill("SIGINT");
	assert.equal((await exit)[0], 1);
	assert.equal(readFileSync(`${marker}.received`, "utf8"), "cleaned");
	assert.equal(h.receipt().accept.passed, false);
});

const dispatchExecutor = {
	dispatchSha: executorSha,
	sha: executorSha,
	relation: "dispatch",
};
const appSourceExecutor = {
	dispatchSha: executorSha,
	sha: sourceSha,
	relation: "app-source",
};
const appExecutorDirectory = (h) => join(h.env().RUNNER_TEMP, "app-executor");
// Every private entry call of the run came from the App source executor and its chart.
function assertAppSourceCalls(h, calls) {
	const workspace = realpathSync(join(appExecutorDirectory(h), "workspace"));
	assert.ok(calls.length > 0);
	for (const call of calls)
		assert.deepEqual(call, {
			command: call.command,
			sha: sourceSha,
			workspace,
			chart: join(workspace, "deploy/ack/chart"),
		});
}

test("#5442 deploy, diff, verify and accept use the App source executor and record it", (t) => {
	const h = harness({ appExecutor: true, acceptance: true });
	t.after(h.cleanup);
	for (const extra of [
		{ DEPLOY_COMMAND: "diff", DEPLOY_VERSION: "v1.2.3" },
		{ DEPLOY_COMMAND: "verify", DEPLOY_VERSION: "v1.2.3" },
		{ DEPLOY_COMMAND: "verify" },
		{ DEPLOY_COMMAND: "accept" },
	]) {
		const before = h.executorCalls().length;
		assert.equal(h.run("plan", extra), 0, h.receipt().error);
		const receipt = h.receipt();
		assert.deepEqual(receipt.executor, appSourceExecutor, extra.DEPLOY_COMMAND);
		assert.equal(receipt.executor.sha, receipt.sourceSha);
		assertAppSourceCalls(h, h.executorCalls().slice(before));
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
	assert.ok(
		h.summary().includes(`| Executor commit | ${sourceSha} (App source) |`),
	);

	const same = harness();
	t.after(same.cleanup);
	assert.equal(
		same.run("plan", { DEPLOY_COMMAND: "verify", GITHUB_SHA: sourceSha }),
		0,
		same.receipt().error,
	);
	assert.deepEqual(same.receipt().executor, {
		dispatchSha: sourceSha,
		sha: sourceSha,
		relation: "app-source",
	});
	assert.equal(existsSync(appExecutorDirectory(same)), false);
});

test("#5442 verify with a version accepts only the deployed publication", (t) => {
	const h = harness({ appExecutor: true });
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

test("#5442 an App source executor Plan and Apply deploy the tag", (t) => {
	const h = harness({ appExecutor: true, acceptance: true });
	t.after(h.cleanup);
	const tag = { DEPLOY_COMMAND: "deploy", DEPLOY_VERSION: "v1.2.3" };
	assert.equal(h.run("plan", tag), 0, h.receipt().error);
	assert.deepEqual(h.receipt().executor, appSourceExecutor);
	const identity = h.output().match(/^release_identity=([a-f0-9]{64})$/mu)[1];
	const executor = h.output().match(/^executor_sha=([a-f0-9]{40})$/mu)[1];
	assert.equal(executor, sourceSha);
	// The real native Plan artifact names the dispatch commit as its run head.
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
		}),
		0,
		h.receipt().error,
	);
	assert.deepEqual(h.receipt().executor, appSourceExecutor);
	assert.ok(h.calls().some((call) => call.split(" ")[2] === "deploy"));
	const calls = h.executorCalls().slice(before);
	assert.ok(calls.some((call) => call.command === "deploy"));
	assertAppSourceCalls(h, calls);
});

test("#5442 Apply runs only the executor commit its Plan recorded", (t) => {
	const tag = { DEPLOY_COMMAND: "deploy", DEPLOY_VERSION: "v1.2.3" };
	for (const [options, recorded, changed] of [
		[{}, executorSha, otherSha],
		[{ appExecutor: true }, sourceSha, executorSha],
	]) {
		const h = harness(options);
		t.after(h.cleanup);
		assert.equal(h.run("plan", tag), 0, h.receipt().error);
		assert.deepEqual(
			[...h.output().matchAll(/^executor_sha=(.*)$/gmu)].map((line) => line[1]),
			[recorded],
		);
		const identity = h.output().match(/^release_identity=([a-f0-9]{64})$/mu)[1];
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
		assert.equal(h.calls().includes("deploy.sh prod deploy"), false);
	}
});

test("#5442 the App source executor forwards a runner cancellation to the private accept process", async (t) => {
	const h = harness({ acceptance: true, appExecutor: true });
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
	child.kill("SIGINT");
	assert.equal((await exit)[0], 1);
	assert.equal(readFileSync(`${marker}.received`, "utf8"), "cleaned");
	assert.equal(h.receipt().accept.passed, false);
	assert.deepEqual(h.receipt().executor, appSourceExecutor);
});

test("#5442 an App source executor that writes no receipt still names it in the failure receipt", (t) => {
	const h = harness({ appExecutor: true, acceptance: true, logStorage: true });
	t.after(h.cleanup);
	writeFileSync(
		join(
			h.root,
			"app-executor-fixture",
			"deploy",
			"ack",
			"production-deploy.ts",
		),
		"process.exit(3);\n",
	);
	for (const extra of [
		{ DEPLOY_COMMAND: "deploy", DEPLOY_VERSION: "v1.2.3" },
		{ DEPLOY_COMMAND: "diff", DEPLOY_VERSION: "v1.2.3" },
		{ DEPLOY_COMMAND: "verify" },
		{ DEPLOY_COMMAND: "accept" },
	]) {
		assert.equal(h.run("plan", extra), 1, extra.DEPLOY_COMMAND);
		const receipt = h.receipt();
		assert.match(
			receipt.error,
			/^DEPLOY_EXECUTOR_FAILED: /u,
			extra.DEPLOY_COMMAND,
		);
		assert.deepEqual(receipt.executor, appSourceExecutor, extra.DEPLOY_COMMAND);
		assert.deepEqual(h.executorCalls(), []);
	}
});

test("#5442 a failure before the App source executor starts keeps the dispatch executor in the receipt", (t) => {
	// Root removes files from a read-only directory, so this preparation failure only holds for other users.
	if (process.getuid?.() === 0) return;
	const h = harness({ appExecutor: true, logStorage: true });
	t.after(h.cleanup);
	const directory = appExecutorDirectory(h);
	mkdirSync(directory);
	writeFileSync(join(directory, "left-over"), "");
	chmodSync(directory, 0o500);
	try {
		// h.run clears the directory first, so this run starts the executor directly.
		const result = spawnSync(process.execPath, [deployScript, "plan"], {
			env: h.env({ DEPLOY_COMMAND: "verify" }),
			encoding: "utf8",
		});
		assert.equal(result.status, 1, result.stderr);
		const receipt = h.receipt();
		assert.match(receipt.error, /^DEPLOY_FAILED: /u);
		assert.deepEqual(receipt.executor, dispatchExecutor);
		assert.equal(existsSync(join(directory, "workspace")), false);
		assert.deepEqual(h.executorCalls(), []);
	} finally {
		chmodSync(directory, 0o700);
	}
});

test("#5442 status, rollback and retirement keep the dispatch executor", (t) => {
	const h = harness({ appExecutor: true });
	t.after(h.cleanup);
	for (const extra of [
		{ DEPLOY_COMMAND: "status" },
		{ DEPLOY_COMMAND: "rollback", DEPLOY_REVISION: "111" },
	]) {
		assert.equal(h.run("plan", extra), 0, h.receipt().error);
		assert.deepEqual(h.receipt().executor, dispatchExecutor);
		assert.equal(existsSync(appExecutorDirectory(h)), false);
	}
	assert.equal(h.networkInputs().at(-1).chartDir, executorChart);
});

test("#5442 only deploy, diff, verify and accept select the App source executor", () => {
	assert.deepEqual(commands.filter(usesAppExecutor), [
		"diff",
		"deploy",
		"verify",
		"accept",
	]);
});

test("#5442 a tag whose source predates the App source executor keeps the dispatch executor", (t) => {
	const h = harness();
	t.after(h.cleanup);
	assert.equal(
		h.run("plan", { DEPLOY_COMMAND: "deploy", DEPLOY_VERSION: "v1.2.3" }),
		0,
		h.receipt().error,
	);
	assert.deepEqual(h.receipt().executor, {
		...dispatchExecutor,
		relation: "dispatch-transition",
	});
	assert.equal(h.networkInputs().at(-1).chartDir, executorChart);
	assert.equal(existsSync(appExecutorDirectory(h)), false);
	assert.equal(h.output().match(/^deploy_identity=/gmu)?.length, 1);
});

test("#5442 an App source off protected main or with a mismatched checkout never runs its executor", (t) => {
	const refused = (h) => {
		assert.equal(existsSync(appExecutorDirectory(h)), false);
		assert.deepEqual(h.calls(), []);
		assert.deepEqual(h.executorCalls(), []);
	};
	const off = harness({
		appExecutor: true,
		logStorage: true,
		sourceAncestry: "diverged",
	});
	t.after(off.cleanup);
	assert.equal(off.run("plan", { DEPLOY_COMMAND: "verify" }), 1);
	assert.ok(
		off
			.receipt()
			.error.startsWith("DEPLOY_VERSION_INVALID: App source is not on main"),
		off.receipt().error,
	);
	refused(off);
	assert.equal(
		off.run("plan", { DEPLOY_COMMAND: "deploy", DEPLOY_VERSION: "v1.2.3" }),
		1,
	);
	assert.match(off.receipt().error, /DEPLOY_VERSION_INVALID/u);
	refused(off);

	// A source that predates the App source executor is checked against main too.
	const older = harness({ logStorage: true, sourceAncestry: "diverged" });
	t.after(older.cleanup);
	for (const extra of [
		{ DEPLOY_COMMAND: "deploy", DEPLOY_VERSION: "v1.2.3" },
		{ DEPLOY_COMMAND: "verify" },
		{ DEPLOY_COMMAND: "accept" },
	]) {
		assert.equal(older.run("plan", extra), 1, extra.DEPLOY_COMMAND);
		assert.match(
			older.receipt().error,
			/^DEPLOY_VERSION_INVALID: (tag|App) source is not on main/u,
			extra.DEPLOY_COMMAND,
		);
		assert.deepEqual(older.receipt().executor, dispatchExecutor);
		refused(older);
	}

	const moved = harness({ appExecutor: true, logStorage: true });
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
	refused(moved);
});

test("#5442 an App source executor refuses other commands and a different App source", (t) => {
	const h = harness();
	t.after(h.cleanup);
	assert.equal(
		h.run("plan", {
			DEPLOY_COMMAND: "status",
			AGENT_INFRA_DISPATCH_SHA: otherSha,
		}),
		1,
	);
	assert.match(h.receipt().error, /DEPLOY_EXECUTOR_SOURCE_INVALID/u);
	assert.equal(
		h.run("plan", {
			DEPLOY_COMMAND: "verify",
			AGENT_INFRA_DISPATCH_SHA: otherSha,
		}),
		1,
	);
	assert.match(h.receipt().error, /DEPLOY_RELEASE_MOVED/u);
	assert.deepEqual(h.calls(), []);
});

test("#5442 the receipt summary names the dispatch and executor commits", () => {
	const receipt = {
		schemaVersion: 1,
		kind: "agent-infra-production-deploy",
		phase: "plan",
		command: "deploy",
		steps: [],
		passed: true,
	};
	for (const [relation, text] of [
		["app-source", "App source"],
		[
			"dispatch-transition",
			"dispatch commit; the App source predates its own executor",
		],
		["dispatch", "dispatch commit"],
	]) {
		const markdown = summaryMarkdown({
			...receipt,
			executor: { dispatchSha: executorSha, sha: sourceSha, relation },
		});
		assert.ok(markdown.includes(`| Dispatch commit | ${executorSha} |`));
		assert.ok(
			markdown.includes(`| Executor commit | ${sourceSha} (${text}) |`),
			relation,
		);
	}
	assert.doesNotMatch(summaryMarkdown(receipt), /Executor commit/u);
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
function publicationRun() {
	return {
		id: 123,
		run_attempt: 1,
		status: "completed",
		conclusion: "success",
		repository: { full_name: "AgoraIO-Extensions/agent-infra" },
		head_repository: { full_name: "AgoraIO-Extensions/agent-infra" },
		path: ".github/workflows/publish-images.yml",
		head_branch: "v1.2.3",
		head_sha: sourceSha,
		event: "push",
		display_title: `push | publish-images | v1.2.3 | ${sourceSha}`,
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
	assert.equal(h.run("plan", { DEPLOY_COMMAND: "deploy" }), 1);
	assert.match(h.receipt().error, /DEPLOY_RELEASE_NOT_SETTLED/u);
	assert.deepEqual(h.calls(), []);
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

test("legacy empty version rejects a candidate API digest present only in a cache", (t) => {
	const h = harness({ staleApi: true, legacy: true });
	t.after(h.cleanup);
	assert.equal(h.run("plan", { DEPLOY_COMMAND: "deploy" }), 1);
	assert.match(h.receipt().error, /DEPLOY_CURRENT_RELEASE_UNKNOWN/u);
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
	// Only a release migrated without deploymentRelease deploys before any baseline exists.
	const h = harness({ acceptance: true, legacy: true });
	t.after(h.cleanup);
	writeFileSync(
		h.clusterBaseline,
		JSON.stringify({ type: "Opaque", metadata: { resourceVersion: "1" } }),
	);
	const apply = {
		DEPLOY_COMMAND: "deploy",
		PLANNED_HELM_COMMIT: helmSha,
		PATCH_ONLY: "1",
	};
	assert.equal(h.run("apply", apply), 0);
	assert.equal(h.receipt().secretBaseline.updated.length, 4);
	assert.equal(
		JSON.parse(readFileSync(h.clusterBaseline)).metadata.resourceVersion,
		"2",
	);
	writeFileSync(join(h.baseline, "material/key"), "rotated");
	rmSync(join(h.env().RUNNER_TEMP, "deploy-executor"), { recursive: true });
	assert.equal(h.run("apply", apply), 0);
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
	const h = harness({ acceptance: true });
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
	const h = harness({ acceptance: true });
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
	const h = harness({ acceptance: true });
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
	const h = harness({ imageBindings: false, acceptance: true });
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
	const h = harness({ acceptance: true });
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
	assert.deepEqual(h.calls(), ["deploy.sh prod rollback 111 --check"]);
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
	assert.equal(receipt.executor.relation, "dispatch-transition");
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
