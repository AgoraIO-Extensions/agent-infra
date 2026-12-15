import assert from "node:assert/strict";
import {
	constants,
	createDecipheriv,
	generateKeyPairSync,
	privateDecrypt,
} from "node:crypto";
import {
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	truncateSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parse } from "yaml";
import * as ops from "../deploy/ack/production-ops.ts";

const name = "deploy-log-42-1-apply";
const pair = () => generateKeyPairSync("rsa", { modulusLength: 2048 });
const owner = pair();
const recipient = owner.publicKey
	.export({ type: "spki", format: "der" })
	.toString("base64");

test("only read-log runs the job-local artifact client on protected main", () => {
	const workflow = parse(
		readFileSync(".github/workflows/production-ops.yml", "utf8"),
	);
	const job = workflow.jobs.ops;
	assert.match(job.if, /github\.ref_protected/);
	assert.equal(job.environment, "production");
	assert.deepEqual(job.permissions, {
		contents: "read",
		actions: "read",
		"id-token": "write",
	});
	assert.deepEqual(
		job.steps.filter((step) => step.uses).map((step) => [step.uses, step.if]),
		[["./deploy/ack/production-action/read-log", "inputs.task == 'read-log'"]],
	);
});

test("read-log delivers one encrypted log for one day only to the dispatcher", async (t) => {
	const temp = mkdtempSync(join(tmpdir(), "ops-test-"));
	t.after(() => rmSync(temp, { recursive: true, force: true }));
	const data = {
		"output.log.gz": Buffer.from("synthetic private log").toString("base64"),
	};
	const printed = t.mock.method(console, "log", () => {});
	await ops.readLog(
		async (method) => {
			assert.equal(method, "GET");
			return { status: 200, json: { data } };
		},
		name,
		recipient,
		temp,
	);
	const { uploadSealedLog } = await import(
		"../deploy/ack/production-action/read-log/upload.ts"
	);
	let calls = 0;
	await uploadSealedLog(
		{
			async uploadArtifact(label, files, root, options) {
				calls++;
				assert.equal(label, "production-ops-2");
				assert.equal(options.retentionDays, 1);
				assert.deepEqual(files, [
					join(temp, "production-ops", `${name}.sealed.b64`),
				]);
				assert.equal(root, join(temp, "production-ops"));
				assert.equal(statSync(files[0]).mode & 0o777, 0o600);
				const sealed = readFileSync(files[0], "utf8");
				const envelope = JSON.parse(Buffer.from(sealed, "base64"));
				const unwrap = (key) =>
					privateDecrypt(
						{
							key,
							oaepHash: "sha256",
							padding: constants.RSA_PKCS1_OAEP_PADDING,
						},
						Buffer.from(envelope.key, "base64"),
					);
				assert.throws(() => unwrap(pair().privateKey));
				const decipher = createDecipheriv(
					"aes-256-gcm",
					unwrap(owner.privateKey),
					Buffer.from(envelope.iv, "base64"),
				);
				decipher.setAuthTag(Buffer.from(envelope.tag, "base64"));
				assert.deepEqual(
					JSON.parse(
						Buffer.concat([
							decipher.update(Buffer.from(envelope.data, "base64")),
							decipher.final(),
						]).toString(),
					),
					data,
				);
				const output = JSON.stringify(
					printed.mock.calls.map((c) => c.arguments),
				);
				for (const value of [
					"synthetic private log",
					data["output.log.gz"],
					"SEALED ",
					sealed,
				])
					assert.ok(!output.includes(value));
				return { id: 42, size: sealed.length };
			},
		},
		{ LOG_NAME: name, RUNNER_TEMP: temp, GITHUB_RUN_ATTEMPT: "2" },
	);
	assert.equal(calls, 1);
});

test("read-log refuses an empty protected log and never publishes stale or empty files", async (t) => {
	const temp = mkdtempSync(join(tmpdir(), "ops-test-"));
	t.after(() => rmSync(temp, { recursive: true, force: true }));
	const env = { LOG_NAME: name, RUNNER_TEMP: temp, GITHUB_RUN_ATTEMPT: "1" };
	const { uploadSealedLog } = await import(
		"../deploy/ack/production-action/read-log/upload.ts"
	);
	const read = (value) =>
		ops.readLog(
			async () => ({ status: 200, json: { data: { "output.log.gz": value } } }),
			name,
			recipient,
			temp,
		);
	await assert.rejects(read(""), /PRODUCTION_OPS_LOG_EMPTY/);
	await read("c3ludGhldGlj");
	await assert.rejects(read("c3RhbGU="), /EEXIST/);
	for (const response of [{}, { id: 1 }, { size: 12 }, { id: 1, size: 0 }]) {
		await assert.rejects(
			uploadSealedLog({ uploadArtifact: async () => response }, env),
			/UNCONFIRMED/,
		);
	}
	await assert.rejects(
		uploadSealedLog(
			{
				uploadArtifact: async () => {
					throw new Error("simulated upload failure");
				},
			},
			env,
		),
		/simulated upload failure/,
	);
	truncateSync(join(temp, "production-ops", `${name}.sealed.b64`));
	await assert.rejects(
		uploadSealedLog({ uploadArtifact: assert.fail }, env),
		/ARTIFACT_INVALID/,
	);
});
