import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	existsSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
} from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { profileKey } from "../deploy/ack/preflight-results.ts";
import { productionPreflightFixture } from "./support/production-template-preflight-fixture.mjs";

const entry = fileURLToPath(
	new URL("../deploy/ack/production-template-preflight.ts", import.meta.url),
);

test("the retained CLI refuses an unprotected shell before reading any deployment inputs", () => {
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
			"--retained",
		],
		{ env: { PATH: process.env.PATH }, encoding: "utf8" },
	);
	assert.equal(result.status, 2);
	assert.equal(result.stdout, "");
	assert.equal(result.stderr, "PREFLIGHT_PRODUCTION_IDENTITY_UNSUPPORTED\n");
});

function check(f, result, code) {
	assert.equal(result.error, undefined);
	assert.equal(
		result.status,
		code ? 2 : 0,
		JSON.stringify({ stdout: result.stdout, stderr: result.stderr }),
	);
	assert.equal(result.stderr, code ? code + "\n" : "");
	assert.ok(!result.stdout.includes("SYNTHETIC_SENSITIVE_COMMAND_OUTPUT"));
	if (code) assert.equal(result.stdout, "");
	for (const job of f.jobs()) {
		assert.equal(existsSync(job.grant), false);
		assert.equal(existsSync(job.token), false);
	}
	return result.stdout ? JSON.parse(result.stdout) : undefined;
}

function receiptDirectory(f) {
	return join(f.secrets, "evidence/retained-capacity");
}

function savedProfiles(f) {
	return JSON.parse(readFileSync(join(f.archive, profileKey), "utf8")).profiles;
}

test("the retained command admits a single batch, saves both profiles, and reuses them without a new authorization", (t) => {
	const f = productionPreflightFixture(t, {
		retained: true,
		releaseScoped: true,
	});
	assert.deepEqual(check(f, f.run()), { status: "completed", receipts: 1 });
	assert.deepEqual(
		f.jobs().map((job) => job.templateId),
		["codex", "claude"],
	);
	const files = readdirSync(receiptDirectory(f));
	assert.equal(files.length, 1);
	assert.equal(
		statSync(join(receiptDirectory(f), files[0])).mode & 0o777,
		0o600,
	);
	const bytes = readFileSync(join(f.archive, profileKey));
	assert.equal(savedProfiles(f).length, 2);
	assert.deepEqual(check(f, f.run()), { status: "completed", receipts: 0 });
	check(f, f.run({}, ["--force"]), "PREFLIGHT_ATTEMPT_ALREADY_RECORDED");
	assert.equal(f.jobs().length, 2);
	assert.deepEqual(readFileSync(join(f.archive, profileKey)), bytes);
	assert.deepEqual(readdirSync(receiptDirectory(f)), files);
	// A later protected Apply starts with a fresh adoption handoff directory.
	rmSync(join(dirname(f.proofFile), "preflight-adoptions"), {
		recursive: true,
	});
	f.save(f.proofFile, { ...f.proof, attempt: "3" });
	assert.deepEqual(check(f, f.run({ GITHUB_RUN_ATTEMPT: "3" }, ["--force"])), {
		status: "completed",
		receipts: 1,
	});
	assert.equal(f.jobs().length, 4);
	assert.equal(readdirSync(receiptDirectory(f)).length, 2);
});

test("the same protected round cannot schedule twice before the first child records a ledger entry", async (t) => {
	const f = productionPreflightFixture(t, { retained: true });
	const gate = join(f.root, "resume-child");
	const first = f.runAsync({ FIXTURE_PRESTART_GATE: gate });
	try {
		const deadline = Date.now() + 20000;
		while (!f.jobs().length && Date.now() < deadline) await delay(20);
		assert.deepEqual(
			f.jobs().map((job) => job.templateId),
			["codex"],
		);
		const competing = await f.runAsync();
		assert.equal(competing.status, 2);
		assert.equal(competing.stdout, "");
		assert.equal(competing.stderr, "PREFLIGHT_ATTEMPT_ALREADY_RECORDED\n");
		assert.deepEqual(
			f.jobs().map((job) => job.templateId),
			["codex"],
		);
	} finally {
		f.save(gate, "go");
		assert.deepEqual(check(f, await first), {
			status: "completed",
			receipts: 1,
		});
	}
	assert.deepEqual(
		f.jobs().map((job) => job.templateId),
		["codex", "claude"],
	);
});

test("the retained CLI measures both computes for one historical SDK digest and keeps the approved original profiles", (t) => {
	const f = productionPreflightFixture(t, {
		retained: true,
		layout: "dual",
		historical: true,
		releaseScoped: true,
		oldRelease: false,
	});
	const originals = JSON.parse(readFileSync(f.originalsFile, "utf8")).originals;
	assert.equal(originals.length, 2);
	assert.deepEqual(check(f, f.run()), { status: "completed", receipts: 2 });
	const historical = f
		.jobs()
		.filter((job) =>
			job.imageReference.endsWith(f.historicalProfile.imageDigest),
		);
	assert.deepEqual(historical.map((job) => job.sessionCompute).sort(), [
		"acs",
		"eci",
	]);
	assert.equal(f.jobs().length, 3);
	const archive = JSON.parse(readFileSync(join(f.archive, profileKey), "utf8"));
	assert.equal(archive.retainedSdkMeasurements.length, 2);
	for (const { profile } of originals) {
		assert.deepEqual(
			archive.profiles.find(
				(item) =>
					item.conformanceEvidenceHash === profile.conformanceEvidenceHash,
			),
			profile,
		);
		assert.ok(
			archive.retainedSdkMeasurements.some(
				(row) => row.originalEvidenceHash === profile.conformanceEvidenceHash,
			),
		);
	}
});

test("the retained command rejects an unapproved last tuple before opening a private run", (t) => {
	const f = productionPreflightFixture(t, { retained: true });
	f.save(f.proofFile, { ...f.proof, measurementKeys: f.keys.slice(0, -1) });
	check(f, f.run(), "PREFLIGHT_PROTECTED_PLAN_DRIFT");
	assert.deepEqual(f.jobs(), []);
	assert.equal(existsSync(f.state), false);
	assert.equal(existsSync(receiptDirectory(f)), false);
});

for (const outcome of ["failed", "unknown", "no-cleanup-receipt"]) {
	test(`the retained command preserves the first ${outcome} result and never dispatches this Apply again`, (t) => {
		const f = productionPreflightFixture(t, { retained: true });
		check(
			f,
			f.run({ FIXTURE_JOB_RESULT: outcome }),
			"RETAINED_CAPACITY_INCOMPLETE",
		);
		const paths = readdirSync(receiptDirectory(f));
		assert.equal(paths.length, 1);
		const bytes = readFileSync(join(receiptDirectory(f), paths[0]));
		const entries = JSON.parse(bytes).entries;
		if (outcome === "no-cleanup-receipt") {
			assert.deepEqual(
				f.jobs().map((job) => job.templateId),
				["codex"],
			);
			assert.equal(
				entries.find((item) => item.templateId === "codex").code,
				"RETAINED_CAPACITY_MEASUREMENT_INVALID",
			);
			assert.equal(existsSync(join(f.archive, profileKey)), false);
		} else {
			assert.deepEqual(
				f.jobs().map((job) => job.templateId),
				["codex", "claude"],
			);
			assert.equal(
				entries.find((item) => item.templateId === "claude").attempts,
				1,
			);
			assert.equal(
				entries.find((item) => item.templateId === "claude").code,
				outcome === "failed"
					? "PREFLIGHT_CLEANUP_FAILED"
					: "RETAINED_CAPACITY_MEASUREMENT_INVALID",
			);
			assert.equal(savedProfiles(f).length, 1);
		}
		const calls = f.jobs().length;
		check(f, f.run(), "PREFLIGHT_ATTEMPT_ALREADY_RECORDED");
		assert.equal(f.jobs().length, calls);
		assert.deepEqual(readFileSync(join(receiptDirectory(f), paths[0])), bytes);
		assert.deepEqual(readdirSync(receiptDirectory(f)), paths);
	});
}

test("a later protected Apply measures only the target missing from a partial archive", (t) => {
	const f = productionPreflightFixture(t, {
		retained: true,
		releaseScoped: true,
	});
	check(
		f,
		f.run({ FIXTURE_JOB_RESULT: "failed" }),
		"RETAINED_CAPACITY_INCOMPLETE",
	);
	const [prior] = savedProfiles(f);
	assert.ok(prior);
	rmSync(join(dirname(f.proofFile), "preflight-adoptions"), {
		recursive: true,
	});
	f.save(f.proofFile, {
		...f.proof,
		attempt: "3",
		measurementKeys: [f.keys[1]],
	});
	assert.deepEqual(check(f, f.run({ GITHUB_RUN_ATTEMPT: "3" })), {
		status: "completed",
		receipts: 1,
	});
	assert.deepEqual(
		f.jobs().map(({ templateId }) => templateId),
		["codex", "claude", "claude"],
	);
	const profiles = savedProfiles(f);
	assert.equal(profiles.length, 2);
	assert.deepEqual(
		profiles.find(({ imageDigest }) => imageDigest === prior.imageDigest),
		prior,
	);
});

test("retained Apply does not start a batch when its selected publication is replaced during the identity read", (t) => {
	const f = productionPreflightFixture(t, {
		retained: true,
		oldRelease: false,
	});
	const preload = join(f.root, "replace-publication.mjs");
	f.save(
		preload,
		`
		import subprocess from "node:child_process";
		import { renameSync, copyFileSync } from "node:fs";
		import { syncBuiltinESMExports } from "node:module";
		const exec = subprocess.execFileSync;
		subprocess.execFileSync = (program, args, ...rest) => {
			const result = exec(program, args, ...rest);
			if (program === "kubectl" && args.includes("whoami")) {
				const release = ${JSON.stringify(f.releaseFile)};
				renameSync(release, release + ".prior");
				copyFileSync(release + ".prior", release);
			}
			return result;
		};
		syncBuiltinESMExports();
	`,
	);
	check(
		f,
		f.run({ NODE_OPTIONS: "--import=" + preload }),
		"PREFLIGHT_RELEASE_SOURCE_MISMATCH",
	);
	assert.deepEqual(f.commands(), ["auth whoami -o json"]);
	assert.deepEqual(f.jobs(), []);
});
