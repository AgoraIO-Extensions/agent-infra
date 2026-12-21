import assert from "node:assert/strict";
import childProcess, { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { buildSync } from "esbuild";
import { parseAllDocuments } from "yaml";
import { startupGate } from "../deploy/ack/deployment-startup-gate.ts";
import {
	type FixtureApproval,
	syntheticWorkerModule,
} from "../deploy/ack/executor-worker-fixture.ts";
import { renderAckChart } from "./support/ack-chart.ts";

const worktree = fileURLToPath(new URL("../", import.meta.url));
const namespace = "agent-infra-preview-p4";
const approvals: FixtureApproval[] = ["claude", "codex", "opencode", "pi"].map(
	(id, index) => ({
		schemaVersion: 2,
		imageDigest: `ghcr.io/agoraio-extensions/agent-infra/agent-runtime-${id}@sha256:${String(index + 1).repeat(64)}`,
		verificationRef: "fixture:approval",
	}),
);
// biome-ignore lint/suspicious/noUndeclaredEnvVars: Real-image checks are explicitly opted in outside the repository build.
const imageGroup = process.env.EXECUTOR_MOUNT_IMAGE_TEST === "1";
// biome-ignore lint/suspicious/noUndeclaredEnvVars: The opting-in operator pins the local Worker image independently of the synthetic chart values.
const workerImage = process.env.EXECUTOR_MOUNT_WORKER_IMAGE;
const fixtureImage = `synthetic.invalid/platform-worker@sha256:${"a".repeat(64)}`;
const b64 = (text: string) => Buffer.from(text).toString("base64");

function render(input: {
	kubeconfig: string;
	approvals: FixtureApproval[];
	existingApprovals?: FixtureApproval[];
	open: boolean;
	image?: string;
	imageRelativeImport?: boolean;
}) {
	const module = syntheticWorkerModule({
		kubeconfig: input.kubeconfig,
		namespace,
		existingApprovals: input.existingApprovals,
	});
	const code = input.imageRelativeImport
		? module.replace(
				"import {fixtureMarker} from './fixture-sibling.mjs';",
				"import {WorkloadKubernetesError} from './kubernetesClient.mjs';const fixtureMarker=typeof WorkloadKubernetesError;",
			)
		: module;
	const rendered = renderAckChart(
		{
			images: { worker: input.image ?? fixtureImage },
			worker: {
				executorDrain: { enabled: input.open, startupTimeoutMs: 120000 },
				executorInstanceStartupApprovedImages: approvals.map(
					(a) => a.imageDigest,
				),
				executorInstanceStartupApprovals: input.approvals,
			},
			configuration: {
				enabled: true,
				api: { "configuration.mjs": b64("export const fixture = true;") },
				worker: {
					"configuration.mjs": b64(code),
					"fixture-sibling.mjs": b64("export const fixtureMarker='preserved';"),
				},
				operations: { "configuration.json": b64("{}") },
			},
		},
		namespace,
	);
	assert.equal(rendered.status, 0, rendered.stderr);
	return parseAllDocuments(rendered.stdout)
		.map((doc) => {
			assert.equal(doc.errors.length, 0);
			return doc.toJSON();
		})
		.filter(Boolean);
}

function kubeconfig() {
	return JSON.stringify({
		apiVersion: "v1",
		kind: "Config",
		clusters: [{ name: "test", cluster: { server: "http://127.0.0.1:2" } }],
		users: [{ name: "test", user: { token: "synthetic" } }],
		contexts: [
			{ name: "test", context: { cluster: "test", user: "test", namespace } },
		],
		"current-context": "test",
	});
}

function loadRenderedWorker(
	selected: FixtureApproval[],
	existingApprovals?: FixtureApproval[],
	omitModule?: "executor-base-configuration.mjs" | "fixture-sibling.mjs",
) {
	const dir = mkdtempSync(join(tmpdir(), "worker-startup-fixture-"));
	try {
		symlinkSync(
			join(worktree, "apps/platform-worker/node_modules"),
			join(dir, "node_modules"),
			"dir",
		);
		buildSync({
			entryPoints: [
				join(worktree, "apps/platform-worker/src/deployment-entry.ts"),
			],
			outfile: join(dir, "deployment.mjs"),
			bundle: true,
			packages: "external",
			platform: "node",
			format: "esm",
			target: "node24",
			logLevel: "silent",
		});
		const kube = join(dir, "kubeconfig.json");
		writeFileSync(kube, kubeconfig(), { mode: 0o600 });
		const docs = render({
			kubeconfig: kube,
			approvals: selected,
			existingApprovals,
			open: true,
		});
		const secret = docs.find(
			(d) =>
				d.kind === "Secret" &&
				d.metadata.name.startsWith("agent-infra-worker-configuration-"),
		);
		assert.ok(secret);
		for (const [name, value] of Object.entries(secret.data)) {
			if (name === omitModule) continue;
			assert.equal(typeof value, "string");
			if (typeof value === "string")
				writeFileSync(join(dir, name), Buffer.from(value, "base64"), {
					mode: 0o600,
					flag: "wx",
				});
		}
		writeFileSync(
			join(dir, "store.mjs"),
			`
import assert from "node:assert/strict";
export * from "@agent-infra/platform-store";
export class PostgresAgentConfigurationQueryV1 {
	async readCommittedTemplateReleases(input) {
		assert.deepEqual(input, { namespace: ${JSON.stringify(namespace)} });
		return [];
	}
	readStandardTemplateReleaseAuthority() { assert.fail("UNEXPECTED_AUTHORITY_READ"); }
	readSessionMaintenanceBinding() { assert.fail("UNEXPECTED_MAINTENANCE_READ"); }
	async close() {}
}
`,
			{ mode: 0o600 },
		);
		writeFileSync(
			join(dir, "run.mjs"),
			`
import { registerHooks } from "node:module";
const deployment = new URL("./deployment.mjs", import.meta.url).href;
globalThis.fetch = () => { throw new Error("UNEXPECTED_FIXTURE_NETWORK_IO"); };
registerHooks({ resolve(specifier, context, next) {
	if (specifier === "@agent-infra/platform-store" && context.parentURL === deployment)
		return { url: new URL("./store.mjs", import.meta.url).href, shortCircuit: true };
	return next(specifier, context);
}});
try {
	const entry = await import(deployment);
	const signal = AbortSignal.timeout(10_000);
	const workload = await entry.createPlatformWorkloadWorkerOptionsV1(signal);
	const conversation = await entry.createPlatformConversationWorkerOptionsV2(signal);
	const config = await import("./configuration.mjs");
	await conversation.closeDeployment();
	await entry.closePlatformWorkerSharedDeploymentV1();
	console.log(JSON.stringify({
		approvals: workload.policy.executorInstanceStartupApprovals,
		receiver: typeof conversation.receiveSandbox === "function",
		sibling: config.unrelatedExport,
		topLevel: config.executorInstanceStartupApprovals,
	}));
	process.exit(0);
} catch (error) {
	const code = error.code ?? error.message;
	console.log(JSON.stringify({
		code,
		...(code === "ERR_MODULE_NOT_FOUND" && {
			missingBaseModule: error.url === new URL("./executor-base-configuration.mjs", import.meta.url).href,
		}),
	}));
	process.exit(1);
}
`,
			{ mode: 0o600 },
		);
		const result = spawnSync(process.execPath, [join(dir, "run.mjs")], {
			env: {
				PATH: process.env.PATH,
				PLATFORM_DATABASE_URL:
					"postgresql://synthetic:synthetic@127.0.0.1:1/platform",
				PLATFORM_WORKER_NAMESPACE: namespace,
				PLATFORM_WORKER_EXECUTOR_DRAIN_STARTUP_TIMEOUT_MS: "120000",
			},
			encoding: "utf8",
			timeout: 20_000,
		});
		assert.ifError(result.error);
		assert.ok(result.stdout, result.stderr);
		return { status: result.status, output: JSON.parse(result.stdout) };
	} finally {
		rmSync(dir, { force: true, recursive: true });
	}
}

test("rendered Worker accepts nested approvals without changing its relative fixture import", () => {
	assert.deepEqual(loadRenderedWorker(approvals), {
		status: 0,
		output: { approvals, receiver: true, sibling: "preserved" },
	});
});

test("rendered Worker rejects a missing or preexisting approval authority", () => {
	assert.deepEqual(loadRenderedWorker([]), {
		status: 1,
		output: { code: "WORKER_EXECUTOR_V2_APPROVALS_REQUIRED" },
	});
	assert.deepEqual(loadRenderedWorker(approvals, approvals), {
		status: 1,
		output: { code: "WORKER_EXECUTOR_V2_APPROVAL_CONFIGURATION_CONFLICT" },
	});
});

test("the rendered Worker wrapper requires its actual base module before startup", () => {
	assert.deepEqual(
		loadRenderedWorker(approvals, undefined, "executor-base-configuration.mjs"),
		{
			status: 1,
			output: { code: "ERR_MODULE_NOT_FOUND", missingBaseModule: true },
		},
	);
});

test("the rendered Worker distinguishes another missing relative import from its base module", () => {
	assert.deepEqual(
		loadRenderedWorker(approvals, undefined, "fixture-sibling.mjs"),
		{
			status: 1,
			output: { code: "ERR_MODULE_NOT_FOUND", missingBaseModule: false },
		},
	);
});

for (const scenario of ["closed", "open", "missing-base"] as const) {
	const run = (image: string, imageRelativeImport = false) => {
		const selected = scenario === "closed" ? [] : approvals;
		const docs = render({
			kubeconfig: "/probe/kubeconfig.json",
			approvals: selected,
			open: scenario !== "closed",
			image,
			imageRelativeImport,
		});
		const pod = docs.find(
			(d) =>
				d.kind === "Deployment" && d.metadata.name === "agent-infra-worker",
		).spec.template.spec;
		for (const volume of pod.volumes) {
			if (
				!volume.secret ||
				docs.some(
					(d) =>
						d.kind === "Secret" && d.metadata.name === volume.secret.secretName,
				)
			)
				continue;
			docs.push({
				kind: "Secret",
				metadata: { name: volume.secret.secretName, namespace },
				stringData: Object.fromEntries(
					(volume.secret.items ?? []).map((item: { key: string }) => [
						item.key,
						"synthetic-placeholder",
					]),
				),
			});
		}
		return startupGate(docs, {
			component: "worker",
			namespace,
			image,
			fixtureFiles: { "kubeconfig.json": kubeconfig() },
			omitBase: scenario === "missing-base",
		});
	};
	const verify = (outcome: ReturnType<typeof startupGate>) => {
		if (scenario === "missing-base") {
			assert.equal(outcome.passed, false);
			assert.deepEqual(outcome.events, [
				{ stage: "configuration-failed", code: "ERR_MODULE_NOT_FOUND" },
			]);
		} else {
			assert.equal(outcome.passed, true, JSON.stringify(outcome));
			assert.deepEqual(outcome.events, [
				{
					stage: "configuration-completed",
					approvalCount: scenario === "closed" ? 0 : approvals.length,
				},
				{
					stage: "database-failed",
					code: "ECONNREFUSED",
					configurationCompleted: true,
				},
			]);
		}
	};
	test(`offline startup ${scenario} maps the actual chart's base subPath and checks the probe verdict`, (t) => {
		// Render before overriding Docker's process boundary.
		const previous = childProcess.spawnSync;
		const stub = t.mock.method(
			childProcess,
			"spawnSync",
			(name, args, options) => {
				if (name !== "docker") return previous(name, args, options);
				if (args[0] === "rm") return { status: 0 };
				assert.equal(
					args.some((arg: string) =>
						arg.endsWith(
							"dst=/app/dist/executor-base-configuration.mjs,readonly",
						),
					),
					scenario === "open",
				);
				const messages =
					scenario === "missing-base"
						? [{ stage: "configuration-failed", code: "ERR_MODULE_NOT_FOUND" }]
						: [
								{
									stage: "configuration-completed",
									approvalCount: scenario === "closed" ? 0 : approvals.length,
								},
								{
									stage: "database-failed",
									code: "ECONNREFUSED",
									configurationCompleted: true,
								},
							];
				return {
					status: scenario === "missing-base" ? 31 : 67,
					stdout: messages
						.map((msg) => `STARTUP_GATE ${JSON.stringify(msg)}`)
						.join("\n"),
				};
			},
		);
		syncBuiltinESMExports();
		try {
			verify(run(fixtureImage));
		} finally {
			stub.mock.restore();
			syncBuiltinESMExports();
		}
	});
	test(`local pinned image startup ${scenario}`, {
		skip: !imageGroup,
		timeout: 45_000,
	}, () => {
		assert.ok(
			workerImage,
			"EXECUTOR_MOUNT_WORKER_IMAGE must identify the approved local immutable Worker image",
		);
		verify(run(workerImage, true));
	});
}
