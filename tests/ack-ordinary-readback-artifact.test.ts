import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { closeSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
	detachArtifactEnvironment,
	openArtifactEnvironment,
} from "../deploy/ack/production-action/artifact-environment.ts";

test("the locked Actions SDK lists and uploads while the gate's stdout stays JSON", async (t) => {
	const calls: Array<{ endpoint: string; name?: string }> = [];
	const server = createServer(async (request, response) => {
		const endpoint =
			new URL(request.url ?? "", "http://localhost").pathname
				.split("/")
				.at(-1) ?? "";
		const chunks: Buffer[] = [];
		for await (const chunk of request) chunks.push(Buffer.from(chunk));
		const input = Buffer.concat(chunks);
		const name =
			request.method === "POST" ? JSON.parse(input.toString()).name : undefined;
		calls.push({ endpoint, name });
		response.setHeader("content-type", "application/json");
		if (endpoint === "ListArtifacts") {
			response.end(JSON.stringify({ artifacts: [] }));
		} else if (endpoint === "CreateArtifact") {
			const { port } = server.address() as AddressInfo;
			response.end(
				JSON.stringify({
					ok: true,
					signedUploadUrl: `http://127.0.0.1:${port}/store/artifact`,
				}),
			);
		} else if (endpoint === "FinalizeArtifact") {
			response.end(JSON.stringify({ ok: true, artifactId: "10" }));
		} else if (
			endpoint === "artifact" &&
			request.method === "PUT" &&
			input.length > 0
		) {
			response.writeHead(201).end();
		} else {
			response.writeHead(404).end();
		}
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
	const { port } = server.address() as AddressInfo;
	const claims = Buffer.from(
		JSON.stringify({ scp: "Actions.Results:fixture-run:fixture-job" }),
	).toString("base64url");
	const entry = new URL(
		"../deploy/ack/production-action/register.ts",
		import.meta.url,
	).href;
	const script = `
		import assert from "node:assert/strict";
		import { registerOrdinaryReadback } from ${JSON.stringify(entry)};
		for (const key of ["ACTIONS_RESULTS_URL", "ACTIONS_RUNTIME_TOKEN", "ACTIONS_RUNTIME_URL"])
			assert.equal(process.env[key], undefined);
		await registerOrdinaryReadback({
			run: "4001", attempt: "1", dispatchSha: "a".repeat(40), phase: "plan", purpose: "gate",
			registration: "e1f00aba-2aaa-4111-8111-4b786fb50e39",
			target: { namespace: "agent-infra", release: "agent-infra", namespaceUid: "e1f00aba-2aaa-4111-8111-4b786fb50e39",
				revision: 12, manifestRevision: 10, sourceSha: "b".repeat(40) },
			candidate: { sourceSha: "c".repeat(40), version: "v1.2.3", renderSha256: "f".repeat(64) },
		});
		process.stdout.write(JSON.stringify({ activeExecutions: 3 }) + "\\n");
	`;
	const work = await mkdtemp(join(tmpdir(), "ordinary-artifact-test-"));
	t.after(() => rm(work, { recursive: true, force: true }));
	const env = { ...process.env };
	detachArtifactEnvironment(env);
	const artifactFd = openArtifactEnvironment(work, {
		ACTIONS_RESULTS_URL: `http://127.0.0.1:${port}/`,
		ACTIONS_RUNTIME_TOKEN: `e30.${claims}.invalid-signature`,
	});
	const run = (descriptors: number[]) =>
		new Promise<{ code: number | null; stdout: string; stderr: string }>(
			(resolve, reject) => {
				const child = spawn(
					process.execPath,
					["--input-type=module", "--eval", script],
					{
						env,
						stdio: ["ignore", "pipe", "pipe", ...descriptors],
						timeout: 20_000,
					},
				);
				let stdout = "";
				let stderr = "";
				child.stdout.setEncoding("utf8").on("data", (increment) => {
					stdout += increment;
				});
				child.stderr.setEncoding("utf8").on("data", (increment) => {
					stderr += increment;
				});
				child.once("error", reject);
				child.once("close", (code) => resolve({ code, stdout, stderr }));
			},
		);
	const refused = await run([]);
	assert.equal(refused.code, 1);
	assert.match(refused.stderr, /ORDINARY_READBACK_REGISTRATION_UNAVAILABLE/u);
	assert.equal(refused.stdout, "");
	assert.deepEqual(calls, []);
	const { code, stdout, stderr } = await run([artifactFd]).finally(() =>
		closeSync(artifactFd),
	);
	assert.equal(code, 0);
	assert.equal(stderr, "");
	const metadataCalls = calls.filter(({ endpoint }) => endpoint !== "artifact");
	assert.deepEqual(
		metadataCalls.map(({ endpoint }) => endpoint),
		[
			"ListArtifacts",
			"CreateArtifact",
			"FinalizeArtifact",
			"CreateArtifact",
			"FinalizeArtifact",
		],
	);
	assert(calls.some(({ endpoint }) => endpoint === "artifact"));
	assert.match(
		metadataCalls[1]?.name ?? "",
		/^ordinary-readback-selected-1-[a-f0-9]{64}$/u,
	);
	assert.match(
		metadataCalls[3]?.name ?? "",
		/^ordinary-readback-scope-1-plan-[a-f0-9]{64}$/u,
	);
	assert.deepEqual(JSON.parse(stdout), { activeExecutions: 3 });
});
