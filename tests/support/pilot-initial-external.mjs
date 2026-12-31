import assert from "node:assert/strict";
import { fork, spawn } from "node:child_process";
import { createHash, verify, X509Certificate } from "node:crypto";
import { once } from "node:events";
import { globSync, readFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const sha = (value) => createHash("sha256").update(value).digest("hex");
const root = fileURLToPath(new URL("../../", import.meta.url));
export function measuredProgram() {
	const files = globSync(
		[
			"deploy/ack/**/*.{ts,mjs}",
			"deploy/release/**/*.{ts,mjs}",
			"packages/contracts/src/**/*.ts",
			"packages/image-registry/src/**/*.ts",
			"package.json",
			"pnpm-lock.yaml",
		],
		{ cwd: root },
	).sort();
	assert(files.includes("deploy/ack/runners/pilot-initial-run.ts"));
	return sha(
		JSON.stringify(
			files.map((file) => [file, sha(readFileSync(join(root, file)))]),
		),
	);
}

async function owner(t, name) {
	const child = fork(
		new URL("./pilot-initial-issuer.mjs", import.meta.url),
		[name],
		{
			env: { PATH: "/usr/bin:/bin", TMPDIR: tmpdir() },
			execArgv: [],
			stdio: [
				"ignore",
				"ignore",
				"pipe",
				"ipc",
				name === "authority" ? "pipe" : "ignore",
			],
		},
	);
	t.after(() => {
		if (child.connected) child.disconnect();
	});
	const read = () =>
		new Promise((resolve, reject) => {
			const onExit = () => {
				child.off("message", onAnswer);
				reject(Error("external owner exited"));
			};
			const onAnswer = (answer) => {
				child.off("exit", onExit);
				resolve(answer);
			};
			child.once("message", onAnswer);
			child.once("exit", onExit);
		});
	const pin = await read();
	return {
		pin,
		system: child.stdio[4]?.pause(),
		async send(message) {
			const answer = read();
			child.send(message);
			return answer;
		},
	};
}

export async function independentOwners(t) {
	const owners = {};
	for (const name of ["authority", "custodian", "installer", "audit", "other"])
		owners[name] = await owner(t, name);
	const codeSha256 = measuredProgram();
	const nodeSha256 = sha(readFileSync(process.execPath));
	return { owners, codeSha256, nodeSha256 };
}
export function approved(input, role = "installer", action = "pool") {
	const { owners, codeSha256, nodeSha256 } = input;
	const actor = {
		operator: "original-manager",
		installer: "executor",
		writer: "maintainer",
		custodian: "reviewer",
	}[role];
	const issuers = Object.fromEntries(
		["custodian", "installer", "audit"].map((key) => [key, owners[key].pin]),
	);
	const unavailable = (path) => ({
		path,
		observedAt: Date.now() - 1000,
		reason: "missing",
		sourceSha256: sha("prior tool observation " + path),
	});
	return {
		purpose: "pilot-initial/1",
		sequence: 61,
		change: "98765432-1234-4321-8123-abc123123123",
		action,
		host: hostname(),
		uid: process.getuid(),
		role,
		actor,
		codeSha256,
		nodeSha256,
		issuers,
		unavailable:
			role === "operator"
				? null
				: {
						kubectl: unavailable("/usr/local/bin/kubectl"),
						...(action === "pool" && {
							gh: unavailable("/usr/local/bin:/usr/bin:/bin"),
						}),
					},
		target: {
			installation: "install",
			clusterUid: "cluster",
			namespaceUid: "material",
			businessUid: "prod",
			runnerUid: "runner-space",
			server: "https://control.invalid",
			caSha256: sha("synthetic"),
			kubectlSha256: sha("original-control-client"),
		},
		notBefore: Date.now() - 10000,
		expires: Date.now() + 240000,
		route: role === "operator" ? "original-manager" : "https-required",
		stateSha256: sha("authorized state"),
	};
}

const wire = fileURLToPath(
	new URL("./pilot-initial-transport.mjs", import.meta.url),
);
const entry = join(root, "deploy/ack/runners/pilot-initial-run.ts");
const roles = ["custodian", "installer", "audit"];

export async function freeze(env, grant, records) {
	const texts = roles.map((role) => JSON.stringify(records[role]));
	grant.stateSha256 = sha(JSON.stringify(texts.map(sha)));
	const fixed = await env.owners.authority.send({ type: "bind", raw: grant });
	for (const [i, name] of roles.entries())
		await env.owners[name].send({ type: "bind", raw: texts[i] });
	await env.owners.other.send({ type: "bind", raw: texts[2] });
	return fixed;
}

function frame(text) {
	const prefix = Buffer.alloc(4);
	prefix.writeUInt32BE(Buffer.byteLength(text));
	return Buffer.concat([prefix, Buffer.from(text)]);
}
function service(pipe, handler, errors) {
	let buffered = Buffer.alloc(0);
	pipe.on("error", (error) => {
		if (!["EPIPE", "ECONNRESET"].includes(error.code)) errors.push(error);
	});
	pipe.on("data", async (bytes) => {
		buffered = Buffer.concat([buffered, bytes]);
		if (buffered.length < 4) return;
		const length = buffered.readUInt32BE();
		if (buffered.length < 4 + length) return;
		try {
			assert.equal(buffered.length, 4 + length);
			const message = JSON.parse(buffered.subarray(4).toString("utf8"));
			buffered = Buffer.alloc(0);
			const result = await handler(message);
			if (result === null) pipe.end();
			else if (Buffer.isBuffer(result)) pipe.end(result);
			else pipe.write(frame(result));
		} catch (error) {
			errors.push(error);
			pipe.destroy();
		}
	});
}

// The management-domain channel is fixed before execution and never shares a
// mutable reply table with the signers. No test input reaches the actual CLI.
export async function invoke(env, grant, fixed, input, options = {}) {
	const authority = env.owners.authority;
	const revokeAt =
		options.revoke === "seal"
			? input.action === "prepare"
				? 5
				: 4
			: options.revoke === "send"
				? 6
				: undefined;
	const fingerprint = sha(fixed);
	assert.deepEqual(
		await authority.send({
			type: "start",
			fingerprint,
			unmanaged: options.unmanaged,
			revokeAt,
		}),
		{ fingerprint },
	);
	const argv = [
		wire,
		entry,
		input.action,
		grant.change,
		...(input.slot ? [input.slot] : []),
	];
	const proc = spawn(process.execPath, argv, {
		cwd: root,
		env: options.manager ? { AGENT_INFRA_KUBECONFIG: options.manager } : {},
		stdio: ["ignore", "pipe", "pipe", "pipe", authority.system, "pipe"],
		timeout: 45000,
	});
	let stdout = "";
	let stderr = "";
	const errors = [];
	const requests = [];
	let initial;
	proc.stdout.on("data", (chunk) => {
		stdout += chunk;
	});
	proc.stderr.on("data", (chunk) => {
		stderr += chunk;
	});
	service(
		proc.stdio[5],
		async (event) => {
			if (event.call === "transport") {
				options.onStart?.(event.process);
				return JSON.stringify({
					ports: options.ports ?? {},
					manager: options.manager,
				});
			}
			if (event.call === "kubectl")
				return JSON.stringify(options.kubectl(event));
			throw Error("unexpected operating system call");
		},
		errors,
	);
	service(
		proc.stdio[3],
		async (request) => {
			requests.push(request);
			if (options.interrupt === request.phase) return null;
			if (options.observe) options.observe(request);
			const proofs = {};
			for (const issuer of roles) {
				const substitute =
					issuer === "audit" && options.replace === request.process;
				proofs[issuer] = await env.owners[substitute ? "other" : issuer].send({
					type: "challenge",
					request,
					changeAndRestore: options.aba === request.phase,
				});
				if (substitute) {
					const { body, certificate, signature } = proofs[issuer];
					const cert = new X509Certificate(Buffer.from(certificate, "base64"));
					assert.notEqual(sha(cert.raw), grant.issuers.audit.certificateSha256);
					assert.notEqual(
						sha(cert.publicKey.export({ type: "spki", format: "der" })),
						grant.issuers.audit.publicKeySha256,
					);
					assert.ok(
						verify(
							"sha256",
							Buffer.from(body),
							cert.publicKey,
							Buffer.from(signature, "base64"),
						),
					);
				}
			}
			if (request.phase === "open") initial = structuredClone(proofs);
			if (options.replay === request.phase) return JSON.stringify(initial);
			const body = JSON.stringify(proofs);
			if (options.lengthMismatch === request.phase)
				return frame(body).subarray(0, -7);
			if (options.trailingFrame === request.phase)
				return Buffer.concat([frame(body), frame("{}")]);
			if (options.truncate === request.phase) return body.slice(0, -10);
			if (options.extra === request.phase) return body + "{}";
			return body;
		},
		errors,
	);
	const [code, signal] = await once(proc, "close");
	const queries = await authority.send({ type: "finish" });
	assert.equal(signal, null);
	if (errors.length) throw errors[0];
	return { code, stdout, stderr, requests, queries };
}
