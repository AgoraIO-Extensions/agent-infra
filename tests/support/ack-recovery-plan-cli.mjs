import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import { registerHooks, syncBuiltinESMExports } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const bridge = process.env.FIXTURE_RECOVERY_BRIDGE;
const ca = "/etc/agent-infra/kube-ca/ca.crt";
if (bridge) {
	const { execFileSync } = childProcess;
	childProcess.execFileSync = (file, args, options) => {
		if (file === "helm") return execFileSync(file, args, options);
		assert.ok(file === "kubectl" || file === "gh");
		const result = JSON.parse(
			execFileSync(
				"curl",
				[
					"--silent",
					"--show-error",
					"--max-time",
					"30",
					"--data-binary",
					"@-",
					bridge,
				],
				{
					input: JSON.stringify({ file, args, input: options?.input }),
					encoding: "utf8",
					maxBuffer: 32 * 1024 * 1024,
				},
			),
		);
		if (result.error) throw Object.assign(new Error(result.error), result);
		return result.output;
	};
	const { readFileSync, existsSync } = fs;
	fs.existsSync = (path) => path === ca || existsSync(path);
	fs.readFileSync = (path, ...args) =>
		path === ca ? Buffer.from("fixture CA") : readFileSync(path, ...args);
	https.request = (url, options, cb) => {
		assert.equal(url.origin, "https://kubernetes.default.svc");
		assert.equal(options.ca.toString(), "fixture CA");
		assert.equal(options.headers.authorization, "Bearer fixture-oidc");
		return http.request(
			new URL(url.pathname + url.search, process.env.FIXTURE_RECOVERY_API),
			{
				headers: { accept: options.headers.accept },
				signal: options.signal,
			},
			cb,
		);
	};
	syncBuiltinESMExports();

	const actualFetch = globalThis.fetch;
	globalThis.fetch = async (url, options) => {
		const requested = new URL(url);
		if (requested.origin === "https://oidc.fixture.invalid") {
			assert.equal(requested.searchParams.get("audience"), "fixture");
			assert.equal(options.headers.authorization, "Bearer fixture-token");
			return Response.json({ value: "fixture-oidc" });
		}
		assert.equal(requested.origin, "https://api.github.com");
		assert.equal(options.headers.Authorization, "Bearer fixture-gh");
		const response = await actualFetch(bridge, {
			method: "POST",
			body: JSON.stringify({ file: "github", path: requested.pathname }),
		});
		const { output } = await response.json();
		const fixture = new Response(output, {
			status: output === undefined ? 404 : 200,
		});
		Object.defineProperty(fixture, "url", { value: requested.href });
		return fixture;
	};

	const modules = {
		"../release/image-mirror.ts": `
			export const validatePublicationRun = run => run.sourceSha;
			export const planFromRun = async (run, attempt, api) => api("actions/runs/" + run + "/attempts/" + attempt);
			export const targetReference = () => { throw Error("unexpected mirror"); };
		`,
		"./networkpolicy-enforcement.mjs": `
			export const deriveNetworkPolicyDeploymentConfigV1 = async () => ({ projected: {} });
			export const assertCodexTrialNetworkConfiguration = () => {};
			export const assertCodexTrialNetworkScope = () => {};
		`,
	};
	registerHooks({
		resolve(specifier, context, next) {
			return context.parentURL?.endsWith(
				"/deploy/ack/isolated-maintenance.ts",
			) && Object.hasOwn(modules, specifier)
				? next(
						`data:text/javascript,${encodeURIComponent(modules[specifier])}`,
						context,
					)
				: next(specifier, context);
		},
	});
}

export async function runRecoveryPlanCli({
	directory,
	repositoryRoot,
	helm,
	api,
	env,
	dispatch,
}) {
	const diagnostics = [];
	const server = http.createServer(async (req, res) => {
		try {
			const chunks = [];
			for await (const chunk of req) chunks.push(chunk);
			const call = JSON.parse(Buffer.concat(chunks));
			const result = dispatch(call);
			res.end(JSON.stringify({ output: result }));
		} catch (error) {
			if (!error.status) diagnostics.push(error.message);
			res.end(
				JSON.stringify({
					error: error.message,
					status: error.status,
					stderr: error.stderr,
				}),
			);
		}
	});
	try {
		server.listen(0, "127.0.0.1");
		await once(server, "listening");
		return await new Promise((resolve) => {
			childProcess.execFile(
				process.execPath,
				[
					"--import",
					fileURLToPath(import.meta.url),
					join(repositoryRoot, "deploy/ack/isolated-maintenance.ts"),
				],
				{
					cwd: repositoryRoot,
					timeout: 90_000,
					env: {
						...env,
						PATH:
							(helm === "helm" ? "" : dirname(helm) + ":") + process.env.PATH,
						RUNNER_TEMP: directory,
						FIXTURE_RECOVERY_BRIDGE: `http://127.0.0.1:${server.address().port}`,
						FIXTURE_RECOVERY_API: api,
						GH_TOKEN: "fixture-gh",
						KUBERNETES_OIDC_AUDIENCE: "fixture",
						ACTIONS_ID_TOKEN_REQUEST_URL: "https://oidc.fixture.invalid",
						ACTIONS_ID_TOKEN_REQUEST_TOKEN: "fixture-token",
					},
				},
				(error, stdout, stderr) =>
					resolve({
						code: error ? error.code : 0,
						stdout,
						stderr,
						diagnostics,
					}),
			);
		});
	} finally {
		server.close();
		server.closeAllConnections();
	}
}
