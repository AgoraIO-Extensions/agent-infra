import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";

const entry = fileURLToPath(
	new URL("../deploy/ack/production-template-preflight.ts", import.meta.url),
);

test("production current preflight refuses an unprotected shell before reading deployment inputs", () => {
	const result = spawnSync(
		process.execPath,
		[
			entry,
			"--deployment-root",
			"/synthetic/unavailable",
			"--env",
			"prod",
			"--rendered",
			"/synthetic/manifest",
		],
		{ env: { PATH: process.env.PATH }, encoding: "utf8" },
	);
	assert.equal(result.status, 2);
	assert.equal(result.stdout, "");
	assert.equal(result.stderr, "PREFLIGHT_PRODUCTION_IDENTITY_UNSUPPORTED\n");
});

import { createHash } from "node:crypto";
import {
	chmodSync,
	existsSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { profileKey } from "../deploy/ack/preflight-results.ts";
import { productionPreflightFixture } from "./support/production-template-preflight-fixture.mjs";

function noMeasurement(f) {
	assert.deepEqual(f.jobs(), []);
	assert.equal(existsSync(f.state), false);
}

function safeResult(result, status, message) {
	assert.equal(
		result.status,
		status,
		JSON.stringify({
			stdout: result.stdout,
			stderr: result.stderr,
			error: result.error?.code,
		}),
	);
	assert.equal(result.stderr, message === undefined ? "" : message + "\n");
	assert.ok(!result.stdout.includes("SYNTHETIC_SENSITIVE_COMMAND_OUTPUT"));
	assert.ok(!result.stderr.includes("SYNTHETIC_SENSITIVE_COMMAND_OUTPUT"));
}

function verifyAdopted(f, result) {
	safeResult(result, 0);
	const output = JSON.parse(result.stdout);
	assert.equal(output.status, "adopted");
	assert.deepEqual(output.templates.toSorted(), f.measureIds.toSorted());
	assert.deepEqual(
		f
			.jobs()
			.map((row) => row.templateId)
			.toSorted(),
		f.measureIds.toSorted(),
	);
	const profilePath = join(f.archive, profileKey);
	const { profiles } = JSON.parse(readFileSync(profilePath, "utf8"));
	assert.equal(
		profiles.length,
		f.measureIds.length + (f.historicalProfile ? 1 : 0),
	);
	if (f.historicalProfile)
		assert.deepEqual(
			profiles.find(
				(row) => row.imageDigest === f.historicalProfile.imageDigest,
			),
			f.historicalProfile,
		);
	for (const job of f.jobs()) {
		assert.equal(
			job.imageReference,
			`fixture.invalid/mirror/${job.templateId}@${profiles.find((row) => job.imageReference.endsWith(row.imageDigest)).imageDigest}`,
		);
		assert.equal(existsSync(job.grant), false);
		assert.equal(existsSync(job.token), false);
		const local = join(job.outputDirectory, "runtime-capacity.receipt.json");
		const hash = createHash("sha256").update(readFileSync(local)).digest("hex");
		assert.deepEqual(
			readFileSync(join(f.secrets, "evidence/capacity", hash + ".json")),
			readFileSync(local),
		);
		const api = join(
			f.archive,
			"api",
			`template-validation-${job.templateId}.json`,
		);
		assert.equal(statSync(api).mode & 0o777, 0o600);
		const adopted = JSON.parse(readFileSync(api, "utf8"));
		assert.equal(adopted.adoption.target.sourceCommit, f.proof.sourceCommit);
		assert.equal(adopted.candidate.templateId, job.templateId);
	}
	assert.deepEqual(readdirSync(join(f.state, "template-preflight")).length, 1);
}

test("the actual CLI prepares, measures and adopts four templates using the legacy deployment inputs", (t) => {
	const f = productionPreflightFixture(t);
	verifyAdopted(f, f.run());
});

test("the actual CLI adopts just the authorized Codex item with ACS placement", (t) => {
	const f = productionPreflightFixture(t, {
		layout: "acs",
		oldRelease: false,
		releaseScoped: true,
	});
	verifyAdopted(f, f.run());
	assert.equal(f.jobs()[0].transport, "paseo-sdk-pod");
});

test("dual admission reads real retained SDK originals and adopts the complete current group", (t) => {
	const f = productionPreflightFixture(t, {
		layout: "dual",
		oldRelease: false,
		releaseScoped: true,
		historical: true,
	});
	verifyAdopted(f, f.run());
	assert.equal(
		f.jobs().find((job) => job.templateId === "codex").transport,
		"paseo-sdk-pod",
	);
	assert.ok(
		f
			.commands()
			.filter((command) => command.includes("production-preflight-results"))
			.length >= 3,
	);
});

test("wrong protected inputs cannot open the private run or launch any template", async (t) => {
	for (const [name, code, mutate] of [
		[
			"wrong proof tuple",
			"PREFLIGHT_PROTECTED_PLAN_DRIFT",
			(f) => {
				f.save(f.proofFile, {
					...f.proof,
					measurementKeys: f.keys.slice(0, -1),
				});
			},
		],
		[
			"wrong install",
			"PREFLIGHT_NAMESPACE_MISMATCH",
			(f) => {
				const target = f.kube["get namespace agent-infra -o json"];
				target.metadata.uid = "changed-installation";
				f.save(f.kubectlState, f.kube);
			},
		],
		[
			"unsafe relay",
			"PREFLIGHT_RELAY_FILE_INVALID",
			(f) => {
				chmodSync(f.relayKey, 0o644);
			},
		],
		[
			"missing cache",
			"TEMPLATE_PREFLIGHT_CACHE_POLICY_MISSING",
			() => ({ ACK_IMAGE_CACHE_REQUIRED: "true" }),
		],
		[
			"render drift during the cache read",
			"TEMPLATE_PREFLIGHT_CACHE_READ_FAILED",
			() => ({ FIXTURE_RENDER_DRIFT: "1" }),
		],
		[
			"changed dispatch",
			"PREFLIGHT_PROTECTED_TOOL_DRIFT",
			(f) => {
				writeFileSync(join(f.dispatch, "changed-file"), "fixture");
			},
		],
		[
			"wrong authorization",
			"PREFLIGHT_PRODUCTION_IDENTITY_UNSUPPORTED",
			(f) => {
				f.kube["auth whoami -o json"].status.userInfo.username =
					"different-runner";
				f.save(f.kubectlState, f.kube);
			},
		],
	]) {
		await t.test(name, (sub) => {
			const f = productionPreflightFixture(sub);
			safeResult(f.run(mutate(f)), 2, code);
			noMeasurement(f);
		});
	}
});

test("an unresolved attempt for the same Apply is refused without replay", (t) => {
	const f = productionPreflightFixture(t);
	const { planSha256, run, attempt, approvalRef, authorizationRevision, tool } =
		f.proof;
	f.writeLedger({
		[f.keys[0]]: {
			legacy: f.boundary,
			attempts: [
				{
					attemptId: "22222222-2222-4222-8222-222222222222",
					startedAt: Date.now(),
					origin: {
						planSha256,
						run,
						attempt,
						approvalRef,
						authorizationRevision,
						tool,
						principalRef: "production-direct-oidc",
						validationId: "synthetic-validation",
						evidenceRef: "synthetic-evidence",
					},
				},
			],
		},
	});
	safeResult(f.run(), 2, "PREFLIGHT_ATTEMPT_ALREADY_RECORDED");
	noMeasurement(f);
});

test("the common protected reader does not require the current plan to be authorized", (t) => {
	const f = productionPreflightFixture(t, {
		layout: "dual",
		oldRelease: false,
	});
	f.save(f.proofFile, { ...f.proof, measurementKeys: [] });
	assert.deepEqual(f.readShared(), {
		current: f.measureIds,
		retained: ["codex"],
	});
	noMeasurement(f);
});

test("an earlier Apply with an unknown outcome does not count as a replay of this approved run", (t) => {
	const f = productionPreflightFixture(t);
	const { planSha256, attempt, approvalRef, authorizationRevision, tool } =
		f.proof;
	f.writeLedger({
		[f.keys[0]]: {
			legacy: f.boundary,
			attempts: [
				{
					attemptId: "22222222-2222-4222-8222-222222222222",
					startedAt: Date.now(),
					origin: {
						planSha256,
						run: "400",
						attempt,
						approvalRef,
						authorizationRevision,
						tool,
						principalRef: "production-direct-oidc",
						validationId: "fixture-previous-validation",
						evidenceRef: "fixture-previous-evidence",
					},
				},
			],
		},
	});
	verifyAdopted(f, f.run());
});

test("changed original SDK capacity bytes fail before starting the current measurement", (t) => {
	const f = productionPreflightFixture(t, {
		layout: "dual",
		oldRelease: false,
		historical: true,
		releaseScoped: true,
	});
	const originals = JSON.parse(readFileSync(f.originalsFile, "utf8"));
	originals.originals[0].receipt = Buffer.from(
		"changed synthetic capacity",
	).toString("base64");
	f.save(f.originalsFile, originals);
	safeResult(f.run(), 2, "RETAINED_SDK_CAPACITY_INPUT_DRIFT");
	noMeasurement(f);
});

test("failed, unknown and expired child results never adopt a release or leave private credentials", async (t) => {
	for (const [scenario, expected] of [
		["failed", "PREFLIGHT_CLEANUP_FAILED"],
		["unknown", "TEMPLATE_CAPACITY_RECEIPT_MISMATCH"],
		["expired", "TEMPLATE_CAPACITY_RECEIPT_MISMATCH"],
	]) {
		await t.test(scenario, (sub) => {
			const f = productionPreflightFixture(sub);
			safeResult(f.run({ FIXTURE_JOB_RESULT: scenario }), 2, expected);
			const jobs = f.jobs();
			assert.ok(jobs.length > 0);
			if (scenario !== "expired")
				assert.deepEqual(
					jobs.map((job) => job.templateId),
					["codex", "claude"],
				);
			for (const job of jobs) {
				assert.equal(existsSync(job.grant), false);
				assert.equal(existsSync(job.token), false);
				assert.equal(
					existsSync(
						join(
							f.archive,
							"api",
							`template-validation-${job.templateId}.json`,
						),
					),
					false,
				);
			}
		});
	}
});

test("protected Apply refuses missing selected release material before its first read or measurement", (t) => {
	const f = productionPreflightFixture(t, { oldRelease: false });
	rmSync(f.releaseFile);
	safeResult(f.run(), 2, "PREFLIGHT_RELEASE_SOURCE_MISMATCH");
	assert.deepEqual(f.commands(), []);
	noMeasurement(f);
});
