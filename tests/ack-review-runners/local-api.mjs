import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:https";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const loopback = "127.0.0.1";

async function localPorts() {
	const listeners = [];
	try {
		for (let index = 0; index < 3; index++) {
			const listener = createServer();
			listeners.push(listener);
			listener.listen(0, loopback);
			await once(listener, "listening");
		}
		return listeners.map((listener) => listener.address().port);
	} finally {
		for (const listener of listeners) listener.close();
	}
}

export async function eventually(probe, description) {
	let last;
	const deadline = Date.now() + 20_000;
	while (Date.now() < deadline) {
		try {
			if (await probe()) return;
		} catch (error) {
			last = error;
		}
		await delay(100);
	}
	throw new Error(description, { cause: last });
}

export async function localApi(t, assets, users = []) {
	const directory = mkdtempSync(join(tmpdir(), "review-admission-"));
	const processes = [];
	t.after(async () => {
		for (const { child, done } of processes.reverse()) {
			child.kill();
			const timeout = setTimeout(() => child.kill("SIGKILL"), 2_000);
			try {
				await done;
			} finally {
				clearTimeout(timeout);
			}
		}
		rmSync(directory, { recursive: true, force: true });
	});
	const environment = {
		PATH: process.env.PATH,
		HOME: directory,
		KUBECONFIG: join(directory, "no-cluster"),
	};
	execFileSync(
		"openssl",
		[
			"req",
			"-x509",
			"-newkey",
			"rsa:2048",
			"-nodes",
			"-days",
			"1",
			"-subj",
			"/CN=localhost",
			"-addext",
			"subjectAltName=DNS:localhost,IP:127.0.0.1",
			"-keyout",
			"key.pem",
			"-out",
			"cert.pem",
		],
		{ cwd: directory, env: environment, stdio: "ignore" },
	);
	const cert = readFileSync(join(directory, "cert.pem"));
	const token = randomBytes(24).toString("hex");
	const tokens = new Map(
		users.map((name) => [name, randomBytes(24).toString("hex")]),
	);
	const audit = join(directory, "audit.log");
	if (users.length)
		writeFileSync(
			join(directory, "policy.json"),
			JSON.stringify({
				apiVersion: "audit.k8s.io/v1",
				kind: "Policy",
				omitStages: ["RequestReceived"],
				omitManagedFields: true,
				rules: [
					{
						level: "RequestResponse",
						verbs: ["create", "update", "delete"],
						resources: [
							{ group: "" },
							{ group: "coordination.k8s.io" },
							{ group: "rbac.authorization.k8s.io" },
							{ group: "admissionregistration.k8s.io" },
							{ group: "certificates.k8s.io" },
						],
					},
				],
			}),
		);
	writeFileSync(
		join(directory, "tokens.csv"),
		`${token},fixture-admin,fixture-admin,system:masters\n` +
			[...tokens]
				.map(([name, key]) => `${key},${name},${name},fixture-users\n`)
				.join(""),
		{ mode: 0o600 },
	);
	const [apiPort, etcdPort, peerPort] = await localPorts();
	const kubeconfig = join(directory, "kubeconfig");
	writeFileSync(
		kubeconfig,
		JSON.stringify({
			apiVersion: "v1",
			kind: "Config",
			clusters: [
				{
					name: "local",
					cluster: {
						server: `https://${loopback}:${apiPort}`,
						"certificate-authority-data": cert.toString("base64"),
					},
				},
			],
			users: [{ name: "local", user: { token } }],
			contexts: [
				{ name: "local", context: { cluster: "local", user: "local" } },
			],
			"current-context": "local",
		}),
		{ mode: 0o600 },
	);
	const etcd = `http://${loopback}:${etcdPort}`;
	const peer = `http://${loopback}:${peerPort}`;
	function start(binary, args) {
		const child = spawn(resolve(assets, binary), args, {
			cwd: directory,
			env: environment,
			stdio: ["ignore", "ignore", "pipe"],
		});
		const process = {
			child,
			done: new Promise((ready) => child.once("close", ready)),
			errors: "",
		};
		child.on("error", (error) => {
			process.errors += error.message;
		});
		child.stderr.on("data", (chunk) => {
			process.errors = (process.errors + chunk).slice(-3_000);
		});
		processes.push(process);
	}
	start("etcd", [
		"--data-dir=data",
		`--listen-client-urls=${etcd}`,
		`--advertise-client-urls=${etcd}`,
		`--listen-peer-urls=${peer}`,
		`--initial-advertise-peer-urls=${peer}`,
		`--initial-cluster=default=${peer}`,
		"--log-level=error",
	]);
	start("kube-apiserver", [
		`--bind-address=${loopback}`,
		"--advertise-address=192.0.2.1",
		`--secure-port=${apiPort}`,
		`--etcd-servers=${etcd}`,
		"--authorization-mode=RBAC",
		"--anonymous-auth=false",
		"--token-auth-file=tokens.csv",
		"--tls-cert-file=cert.pem",
		"--tls-private-key-file=key.pem",
		"--service-account-issuer=https://fixture.invalid",
		"--service-account-key-file=key.pem",
		"--service-account-signing-key-file=key.pem",
		"--service-cluster-ip-range=10.245.0.0/20",
		"--cert-dir=.",
		"--profiling=false",
		...(users.length
			? [
					"--audit-policy-file=policy.json",
					`--audit-log-path=${audit}`,
					"--audit-log-mode=blocking",
				]
			: []),
	]);
	function call(path, body, user, method = body ? "POST" : "GET") {
		return new Promise((fulfill, reject) => {
			const headers = {
				Authorization: `Bearer ${token}`,
				"Content-Type": "application/json",
			};
			if (tokens.has(user))
				headers.Authorization = `Bearer ${tokens.get(user)}`;
			else if (user) headers["Impersonate-User"] = user;
			const req = request(
				{
					host: loopback,
					servername: "localhost",
					port: apiPort,
					ca: cert,
					path,
					headers,
					method,
					signal: AbortSignal.timeout(3_000),
					agent: false,
				},
				(response) => {
					let text = "";
					response.setEncoding("utf8");
					response.on("data", (chunk) => {
						text += chunk;
					});
					response.on("end", () =>
						fulfill({ status: response.statusCode, text }),
					);
					response.on("error", reject);
				},
			);
			req.on("error", reject);
			req.end(body ? JSON.stringify(body) : undefined);
		});
	}
	try {
		await eventually(
			async () => (await call("/readyz")).status === 200,
			"local Kubernetes API is unavailable",
		);
	} catch (error) {
		assert.fail(
			`${error.message}\n${processes.map(({ errors }) => errors).join("\n")}`,
		);
	}
	return Object.assign(call, { kubeconfig, audit, tokens });
}
