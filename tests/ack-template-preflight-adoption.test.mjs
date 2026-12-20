import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { renderedCodexAcsPlacementV1 } from "../deploy/ack/networkpolicy-enforcement.mjs";
import { paseoTemplateEvidence } from "../deploy/ack/paseo-template.mjs";
import { protectedEvidenceFiles } from "../deploy/ack/production-template-measurement.ts";
import { adoptCurrentTemplatePreflight } from "../deploy/ack/template-preflight-adoption.ts";
import {
	readTemplateValidationAdoptionInputs,
	validateTemplateValidationExpectations,
} from "../deploy/ack/template-validation.mjs";
import {
	adoptTemplateValidationV2,
	parseAdoptedTemplateValidationV2,
} from "../packages/model-catalog/dist/index.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const ids = ["codex", "claude", "opencode", "pi"];
const drivers = { codex: "codex", claude: "claude", opencode: "acp", pi: "pi" };
const context = {
	sourceCommit: "a".repeat(40),
	clusterUid: "fixture-cluster",
	namespace: "fixture-platform",
	namespaceUid: "fixture-namespace",
	installationId: "fixture-installation",
};
const app = {
	renderedCodexAcsPlacementV1,
	readTemplateValidationAdoptionInputs,
	validateTemplateValidationExpectations,
	adoptTemplateValidationV2,
};
const bytes = (value) => Buffer.from(JSON.stringify(value, null, 2) + "\n");
const sha = (value) => createHash("sha256").update(value).digest("hex");
const put = (path, data) => {
	fs.mkdirSync(dirname(path), { mode: 0o700, recursive: true });
	fs.writeFileSync(path, data, { mode: 0o600 });
};
const rendered = Object.fromEntries(
	[false, true].map((acs) => [
		String(acs),
		execFileSync(
			"helm",
			[
				"template",
				"agent-infra",
				"deploy/ack/chart",
				"--namespace",
				context.namespace,
				"--kube-version",
				"1.36.0",
				...(acs
					? [
							"--set",
							"agentWorkloadScheduling.enabled=true,sessionRuntimeScheduling.enabled=true,sessionRuntimeScheduling.compute=acs",
						]
					: []),
			],
			{ cwd: root, encoding: "utf8" },
		),
	]),
);

function fixture(t, { acs = false, releaseScoped = false } = {}) {
	const dir = fs.realpathSync(
		fs.mkdtempSync(join(tmpdir(), "preflight-adoption-test-")),
	);
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const archiveRoot = join(dir, "archive");
	const evidenceDirectory = join(dir, "run-evidence");
	for (const path of [archiveRoot, evidenceDirectory])
		fs.mkdirSync(path, { mode: 0o700 });
	const adoptedAt = Date.now();
	const archive = releaseScoped
		? join(archiveRoot, "release-config", context.sourceCommit)
		: archiveRoot;
	const recordFile = (id) =>
		join(
			releaseScoped ? archive : join(archive, "config"),
			"api",
			`template-validation-${id}.json`,
		);
	const rawFile = (id, short) =>
		join(archive, "evidence", "template-validation", id, short + ".json");
	const entries = (acs ? ["codex"] : ids).map((id, index) => {
		const validatedAt = adoptedAt - 10_000;
		const executionId = id + "-execution-fixture";
		const imageDigest = `sha256:${String(index + 1).repeat(64)}`;
		const transport = acs ? "paseo-sdk-pod" : undefined;
		const binding = {
			templateId: id,
			driver: drivers[id],
			protocol:
				id === "codex" ? "openai-responses-v1" : "anthropic-messages-v1",
			imageDigest,
			...(transport && { transport }),
		};
		const props = {
			templateId: id,
			sourceCommit: context.sourceCommit,
			imageDigest,
			configurationRevision: "rev-fixture",
			modelId: "model-fixture",
		};
		const outputDirectory = join(evidenceDirectory, id);
		const candidate = bytes({
			schemaVersion: 1,
			...props,
			driver: binding.driver,
			executionId,
			validatedAt,
			validUntil: adoptedAt + 1_000_000,
			evidenceKind: "real-runtime-model",
			status: "passed",
		});
		const validation = bytes({
			schemaVersion: acs ? 3 : 2,
			...props,
			executionId,
			validatedAt,
			validationTarget: context,
			scope: "isolated-template-real-model",
			terminalStatus: "completed",
			modelFactSource: "protected-driver-journal",
			modelOperationCount: 1,
			...(transport && {
				transport,
				transportEvidence: paseoTemplateEvidence(id, transport),
			}),
		});
		const capacity = bytes({ syntheticCapacity: id });
		const profile = { imageDigest, conformanceEvidenceHash: sha(capacity) };
		const job = {
			...binding,
			...props,
			outputDirectory,
			validationContext: context,
			grantPrivateKeyFile: join(dir, "fixture-grant"),
			runtimeServiceTokenFile: join(dir, "fixture-token"),
			kubeconfig: join(dir, "fixture-kubeconfig"),
			relayKeyFile: join(dir, "fixture-relay"),
			worktree: root,
		};
		const compute = acs ? { agent: "eci", session: "acs" } : undefined;
		const target = {
			binding,
			resourceConfigurationHash: "b".repeat(64),
			policy: {
				resourceProfileRef: "fixture",
				...(compute && {
					sessionRuntimePlacement: {
						architecture: "amd64",
						compute: compute.session,
					},
				}),
			},
			...(compute && { compute, sessionCompute: compute.session }),
		};
		const files = protectedEvidenceFiles(id);
		put(join(outputDirectory, files.candidate), candidate);
		put(join(outputDirectory, files.validation), validation);
		put(join(outputDirectory, files.capacity), capacity);
		return {
			prepared: {
				mode: "current",
				job: { ...job, outputDirectory: join(evidenceDirectory, "unused") },
				target,
			},
			result: {
				ok: true,
				attempts: 1,
				job,
				profile,
				bytes: capacity,
				candidate,
				validation,
				outputDirectory,
				target,
			},
		};
	});
	let calls = 0;
	const storeCapacity = async (batch) => {
		calls++;
		assert.equal(batch.mode, "current");
		assert.equal(batch.releaseScoped, releaseScoped);
		assert.deepEqual(batch.context, context);
		assert.equal(batch.measurementRoot, evidenceDirectory);
		assert.equal(batch.root, archiveRoot);
		assert.deepEqual(
			batch.entries.map(({ result }) => result.job.templateId),
			entries.map(({ result }) => result.job.templateId),
		);
		assert.ok(
			batch.entries.every(
				({ result }) => !fs.existsSync(recordFile(result.job.templateId)),
			),
		);
		return {
			currentEvidence: batch.entries.map(({ result }) => ({
				templateId: result.job.templateId,
				candidate: result.candidate,
				validation: result.validation,
			})),
		};
	};
	const options = {
		measurements: entries,
		rendered: rendered[String(acs)],
		context,
		archiveRoot,
		evidenceDirectory,
		releaseScoped,
		app,
		storeCapacity,
		now: () => adoptedAt,
	};
	return {
		dir,
		options,
		entries,
		recordFile,
		rawFile,
		storeCapacity,
		adoptedAt,
		calls: () => calls,
	};
}

for (const acs of [false, true])
	for (const releaseScoped of [false, true]) {
		test(`selected ${acs ? "ACS" : "ordinary"} batch uses the ${releaseScoped ? "release" : "ordinary"} archive and exact source bytes`, async (t) => {
			const f = fixture(t, { acs, releaseScoped });
			const adopted = await adoptCurrentTemplatePreflight(f.options);
			assert.equal(adopted.adoptedAt, f.adoptedAt);
			assert.equal(f.calls(), 1);
			for (const { result } of f.entries) {
				const id = result.job.templateId;
				const record = JSON.parse(fs.readFileSync(f.recordFile(id), "utf8"));
				assert.deepEqual(
					parseAdoptedTemplateValidationV2(record, context, f.adoptedAt),
					record,
				);
				assert.equal(record.adoption.adoptedAt, f.adoptedAt);
				assert.equal(
					record.adoption.provenance.candidateFileSha256,
					sha(result.candidate),
				);
				assert.equal(
					record.adoption.provenance.preflightFileSha256,
					sha(result.validation),
				);
				assert.deepEqual(
					fs.readFileSync(f.rawFile(id, "candidate")),
					result.candidate,
				);
				assert.deepEqual(
					fs.readFileSync(f.rawFile(id, "preflight")),
					result.validation,
				);
				for (const path of [
					f.recordFile(id),
					f.rawFile(id, "candidate"),
					f.rawFile(id, "preflight"),
				])
					assert.equal(fs.statSync(path).mode & 0o777, 0o600);
			}
		});
	}

test("incomplete, duplicate, wrong installation and staged credential drift never call capacity", async (t) => {
	for (const [name, mutate, code] of [
		[
			"incomplete",
			(f) => f.entries.pop(),
			"PREFLIGHT_TEMPLATE_BINDING_INVALID",
		],
		[
			"duplicate",
			(f) => f.entries.push(f.entries.shift(), f.entries[0]),
			"PREFLIGHT_TEMPLATE_BINDING_INVALID",
		],
		[
			"credential",
			(f) => {
				f.entries.at(-1).result.job.relayKeyFile = join(f.dir, "wrong");
			},
			"PREFLIGHT_TEMPLATE_BINDING_INVALID",
		],
		[
			"multiple attempts",
			(f) => {
				f.entries.at(-1).result.attempts = 2;
			},
			"PREFLIGHT_TEMPLATE_BINDING_INVALID",
		],
		[
			"wrong installation",
			(f) => {
				const { result } = f.entries.at(-1);
				const record = JSON.parse(result.validation);
				record.validationTarget.namespaceUid = "wrong-installation";
				put(
					join(
						result.job.outputDirectory,
						protectedEvidenceFiles(result.job.templateId).validation,
					),
					bytes(record),
				);
			},
			"PREFLIGHT_TARGET_INVALID",
		],
		[
			"byte drift",
			(f) => {
				const { result } = f.entries.at(-1);
				fs.appendFileSync(
					join(
						result.job.outputDirectory,
						protectedEvidenceFiles(result.job.templateId).candidate,
					),
					" ",
				);
			},
			"TEMPLATE_VALIDATION_REJECTED",
		],
		[
			"stale",
			(f) => {
				const { result } = f.entries.at(-1);
				const data = JSON.parse(result.candidate);
				data.validUntil = f.adoptedAt + 10_000;
				result.candidate = bytes(data);
				put(
					join(
						result.job.outputDirectory,
						protectedEvidenceFiles(result.job.templateId).candidate,
					),
					result.candidate,
				);
			},
			"TEMPLATE_VALIDATION_REJECTED",
		],
	]) {
		await t.test(name, async (tt) => {
			const f = fixture(tt);
			mutate(f);
			await assert.rejects(adoptCurrentTemplatePreflight(f.options), {
				message: code,
			});
			assert.equal(f.calls(), 0);
			assert.deepEqual(fs.readdirSync(f.options.archiveRoot), []);
		});
	}
});

test("capacity rejection or wrong returned original bytes preserves the previous archive", async (t) => {
	for (const reason of ["store", "mismatch", "drift"]) {
		await t.test(reason, async (tt) => {
			const f = fixture(tt);
			const previous = Buffer.from("existing validation record");
			put(f.recordFile("codex"), previous);
			const storeCapacity = async (batch) => {
				if (reason === "store") throw new Error("synthetic path and identity");
				const currentEvidence = batch.entries.map(({ result }) => ({
					templateId: result.job.templateId,
					candidate: result.candidate,
					validation: result.validation,
				}));
				if (reason === "mismatch")
					currentEvidence.at(-1).validation = Buffer.from("other");
				else {
					const { result } = f.entries.at(-1);
					fs.appendFileSync(
						join(
							result.job.outputDirectory,
							protectedEvidenceFiles(result.job.templateId).candidate,
						),
						" ",
					);
				}
				return { currentEvidence };
			};
			await assert.rejects(
				adoptCurrentTemplatePreflight({ ...f.options, storeCapacity }),
				{
					message:
						reason === "store"
							? "PREFLIGHT_PROFILE_STORE_FAILED"
							: reason === "mismatch"
								? "PREFLIGHT_ADOPTION_HANDOFF_MISMATCH"
								: "TEMPLATE_VALIDATION_REJECTED",
				},
			);
			assert.deepEqual(fs.readFileSync(f.recordFile("codex")), previous);
			assert.equal(fs.existsSync(f.rawFile("codex", "candidate")), false);
		});
	}
});

test("a write failure restores previous files and the same measurements can retry", async (t) => {
	const f = fixture(t);
	const previous = Buffer.from("previous valid archive bytes");
	put(f.recordFile("codex"), previous);
	put(f.rawFile("codex", "candidate"), previous);
	const rename = fs.renameSync;
	const stub = t.mock.method(fs, "renameSync", (from, into) => {
		if (into === f.recordFile("pi"))
			throw Object.assign(new Error("private sink"), { code: "EIO" });
		return rename(from, into);
	});
	const storeCapacity = async (batch) => ({
		currentEvidence: batch.entries.map(({ result }) => ({
			templateId: result.job.templateId,
			candidate: result.candidate,
			validation: result.validation,
		})),
	});
	syncBuiltinESMExports();
	try {
		await assert.rejects(
			adoptCurrentTemplatePreflight({ ...f.options, storeCapacity }),
			{ message: "PREFLIGHT_ADOPTION_ARCHIVE_FAILED" },
		);
	} finally {
		stub.mock.restore();
		syncBuiltinESMExports();
	}
	assert.deepEqual(fs.readFileSync(f.recordFile("codex")), previous);
	assert.deepEqual(fs.readFileSync(f.rawFile("codex", "candidate")), previous);
	assert.equal(fs.existsSync(f.recordFile("claude")), false);
	await adoptCurrentTemplatePreflight({ ...f.options, storeCapacity });
	assert.equal(
		JSON.parse(fs.readFileSync(f.recordFile("pi"), "utf8")).candidate
			.templateId,
		"pi",
	);
});

const passCapacity = async ({ entries }) => ({
	currentEvidence: entries.map(({ result }) => ({
		templateId: result.job.templateId,
		candidate: result.candidate,
		validation: result.validation,
	})),
});

async function withPreviousArchive(t) {
	const seed = fixture(t);
	await adoptCurrentTemplatePreflight({
		...seed.options,
		storeCapacity: passCapacity,
	});
	const previous = fs.readFileSync(seed.recordFile("codex"));
	const next = fixture(t);
	const adoptedAt = Math.max(seed.adoptedAt, next.adoptedAt) + 1;
	const options = {
		...next.options,
		archiveRoot: seed.options.archiveRoot,
		storeCapacity: passCapacity,
		now: () => adoptedAt,
	};
	return { seed, next, previous, adoptedAt, options };
}

for (const name of ["template-validations.json", "template-validation.json"]) {
	test(`partial ${name} never becomes visible and the same batch can retry`, async (t) => {
		const { seed, previous, adoptedAt, options } = await withPreviousArchive(t);
		const final = join(options.evidenceDirectory, name);
		const write = fs.writeFileSync;
		let injected = false;
		const stub = t.mock.method(fs, "writeFileSync", (path, data, ...args) => {
			const staged =
				typeof path === "string" &&
				path.startsWith(
					join(options.evidenceDirectory, ".template-preflight-evidence-"),
				) &&
				path.endsWith("/" + name);
			if (!injected && (path === final || staged)) {
				injected = true;
				write(path, data.subarray(0, 3), ...args);
				throw Object.assign(new Error("synthetic ENOSPC"), { code: "ENOSPC" });
			}
			return write(path, data, ...args);
		});
		syncBuiltinESMExports();
		try {
			await assert.rejects(
				adoptCurrentTemplatePreflight(options),
				(failure) => {
					assert.ok(injected);
					assert.deepEqual(fs.readFileSync(seed.recordFile("codex")), previous);
					assert.equal(fs.existsSync(final), false);
					assert.equal(failure.message, "PREFLIGHT_ADOPTION_EVIDENCE_FAILED");
					return true;
				},
			);
		} finally {
			stub.mock.restore();
			syncBuiltinESMExports();
		}
		assert.ok(
			fs
				.readdirSync(options.evidenceDirectory)
				.every((item) => !item.startsWith(".template-preflight-evidence-")),
		);
		const retry = await adoptCurrentTemplatePreflight(options);
		assert.equal(retry.adoptedAt, adoptedAt);
		assert.equal(fs.statSync(final).mode & 0o777, 0o600);
		assert.equal(JSON.parse(fs.readFileSync(final, "utf8")).schemaVersion, 1);
	});
}

test("an archive staging cleanup error reports the committed batch and a distinct warning", async (t) => {
	const { seed, previous, adoptedAt, options } = await withPreviousArchive(t);
	const remove = fs.rmSync;
	let staged;
	let result;
	const stub = t.mock.method(fs, "rmSync", (path, ...args) => {
		if (
			!staged &&
			typeof path === "string" &&
			path.includes(".template-preflight-adoption-")
		) {
			staged = path;
			throw Object.assign(new Error("synthetic EIO"), { code: "EIO" });
		}
		return remove(path, ...args);
	});
	syncBuiltinESMExports();
	try {
		result = await adoptCurrentTemplatePreflight(options);
	} finally {
		stub.mock.restore();
		syncBuiltinESMExports();
	}
	assert.deepEqual(result, {
		adoptedAt,
		templates: ids,
		cleanupWarnings: ["PREFLIGHT_ADOPTION_ARCHIVE_CLEANUP_FAILED"],
	});
	assert.ok(staged && fs.existsSync(staged));
	const current = fs.readFileSync(seed.recordFile("codex"));
	assert.ok(!current.equals(previous));
	assert.equal(
		parseAdoptedTemplateValidationV2(JSON.parse(current), context, adoptedAt)
			.adoption.adoptedAt,
		adoptedAt,
	);
	assert.equal(
		(await adoptCurrentTemplatePreflight(options)).adoptedAt,
		adoptedAt,
	);
	assert.deepEqual(fs.readFileSync(seed.recordFile("codex")), current);
});

test("retry accepts an evidence link published before the temporary cleanup failed", async (t) => {
	const { adoptedAt, options } = await withPreviousArchive(t);
	const remove = fs.rmSync;
	const final = join(options.evidenceDirectory, "template-validations.json");
	let staged;
	let result;
	const stub = t.mock.method(fs, "rmSync", (path, ...args) => {
		if (
			!staged &&
			typeof path === "string" &&
			path.includes(".template-preflight-evidence-template-validations.json-")
		) {
			staged = path;
			throw Object.assign(new Error("synthetic EIO"), { code: "EIO" });
		}
		return remove(path, ...args);
	});
	syncBuiltinESMExports();
	try {
		result = await adoptCurrentTemplatePreflight(options);
	} finally {
		stub.mock.restore();
		syncBuiltinESMExports();
	}
	assert.deepEqual(result.cleanupWarnings, [
		"PREFLIGHT_ADOPTION_EVIDENCE_CLEANUP_FAILED",
	]);
	assert.equal(fs.statSync(final).nlink, 2);
	assert.equal(JSON.parse(fs.readFileSync(final, "utf8")).schemaVersion, 1);
	assert.equal(
		(await adoptCurrentTemplatePreflight(options)).adoptedAt,
		adoptedAt,
	);
	assert.ok(staged && fs.existsSync(staged));
});
