import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

export async function captureHookPods(t, archive, template, images, jobs) {
	assert.equal(
		createHash("sha256").update(readFileSync(archive)).digest("hex"),
		"ac8f006a9669eb4a37747d04506ae46da2d14db1e9554ac844ab49816f4bd2d1",
	);
	const scratch = mkdtempSync(join(tmpdir(), "review-hook-pods-"));
	t.after(() => rmSync(scratch, { recursive: true, force: true }));
	const hook = join(scratch, "hook.cjs");
	const kubeconfig = join(scratch, "kubeconfig.json");
	const templatePath = join(scratch, "pod.yaml");
	writeFileSync(
		hook,
		execFileSync("unzip", ["-p", archive, "index.js"], {
			maxBuffer: 24 * 1024 * 1024,
		}),
	);
	writeFileSync(templatePath, template);

	const pods = [];
	const path = `/api/v1/namespaces/${jobs}/pods`;
	const server = createServer(async (req, res) => {
		const send = (status, body) => {
			res.writeHead(status, { "Content-Type": "application/json" });
			res.end(JSON.stringify({ apiVersion: "v1", ...body }));
		};
		const { pathname } = new URL(req.url, "http://127.0.0.1");
		if (pathname === "/apis/authorization.k8s.io/v1/selfsubjectaccessreviews") {
			return send(201, {
				apiVersion: "authorization.k8s.io/v1",
				kind: "SelfSubjectAccessReview",
				status: { allowed: true },
			});
		}
		if (pathname === path && req.method === "GET") {
			return send(200, { kind: "PodList", items: [] });
		}
		if (pathname === path && req.method === "POST") {
			let body = "";
			for await (const part of req) body += part;
			pods.push(JSON.parse(body));
			// Stop the hook at the Pod request, before it waits for a container.
			return send(422, {
				kind: "Status",
				message: "fixture captured Pod request",
			});
		}
		return send(404, { kind: "Status", message: "unexpected fixture request" });
	});
	t.after(() => server.close());
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	writeFileSync(
		kubeconfig,
		JSON.stringify({
			apiVersion: "v1",
			kind: "Config",
			clusters: [
				{
					name: "local",
					cluster: {
						server: `http://127.0.0.1:${server.address().port}`,
						"insecure-skip-tls-verify": true,
					},
				},
			],
			contexts: [
				{ name: "local", context: { cluster: "local", user: "fixture" } },
			],
			users: [{ name: "fixture", user: {} }],
			"current-context": "local",
		}),
	);
	for (const [command, args] of [
		["prepare_job", { container: { image: images.review }, services: [] }],
		[
			"run_container_step",
			{ image: images.review, entryPoint: "/entrypoint.sh" },
		],
	]) {
		const before = pods.length;
		const child = spawn(process.execPath, [hook], {
			cwd: scratch,
			env: {
				HOME: scratch,
				KUBECONFIG: kubeconfig,
				ACTIONS_RUNNER_CONTAINER_HOOK_TEMPLATE: templatePath,
				ACTIONS_RUNNER_KUBERNETES_NAMESPACE: jobs,
				ACTIONS_RUNNER_IMAGE: images.runner,
				ACTIONS_RUNNER_POD_NAME: "fixture-review-runner",
			},
			timeout: 8_000,
		});
		let output = "";
		for (const stream of [child.stdout, child.stderr]) {
			stream.on("data", (part) => {
				output += part;
			});
		}
		child.stdin.end(`${JSON.stringify({ command, args, state: {} })}\n`);
		const [code] = await once(child, "close");
		assert.equal(pods.length, before + 1, output);
		assert.equal(code, 1, output);
	}
	return pods;
}
