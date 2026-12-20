import assert from "node:assert/strict";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { previewInputRepositoryHost } from "../preview-input-guards.ts";
import { requireRunnerCluster, runnerKubectl, runnerSecretTargets, type RunnerKubectl } from "./runner-status.ts";

const maxSecretBytes = 1024 * 1024;
const invalidMaterial = "RUNNER_SECRET_MATERIAL_INVALID";

type Input = {
	kubeSystemUid: string;
	/** Approved deployment repository from the protected installation input. */
	repository: string;
	githubAppJson: string;
	githubAppKey: string;
	deployerKey: string;
	knownHosts: string;
	acceptanceJson?: string;
};
type Installer = RunnerKubectl & {
	/** Both steps must reuse this same bound cluster and installation identity. */
	prepareClusterManifest(): Promise<void>;
	prepareLogStorage(): Promise<void>;
};

async function sourceBytes(path: string, privateFile = true) {
	assert(isAbsolute(path) && typeof constants.O_NOFOLLOW === "number");
	const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		const stat = await handle.stat();
		assert(stat.isFile() && stat.size > 0 && stat.size <= maxSecretBytes &&
			(privateFile ? (stat.mode & 0o7777) === 0o600 && stat.uid === process.getuid?.() :
				(stat.mode & 0o7022) === 0));
		const buffer = Buffer.alloc(stat.size + 1);
		let offset = 0;
		while (offset < buffer.length) {
			const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
			if (!bytesRead) break;
			offset += bytesRead;
		}
		const current = await handle.stat();
		assert(offset === stat.size && current.size === stat.size && current.mode === stat.mode &&
			current.mtimeMs === stat.mtimeMs && current.ctimeMs === stat.ctimeMs);
		return buffer.subarray(0, offset);
	} finally {
		await handle.close();
	}
}

function record(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}
function json(bytes: Buffer): unknown {
	return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as unknown;
}
function account(value: unknown) {
	return record(value) && typeof value.username === "string" && typeof value.password === "string";
}

function secret(metadata: { name: string; namespace: string }, fields: Record<string, Buffer>) {
	assert(Object.values(fields).reduce((size, bytes) => size + bytes.length, 0) <= maxSecretBytes);
	return JSON.stringify({
		apiVersion: "v1", kind: "Secret", type: "Opaque", metadata,
		data: Object.fromEntries(Object.entries(fields).map(([name, bytes]) => [name, bytes.toString("base64")])),
	});
}

async function prepare(input: Input) {
	try {
		assert(previewInputRepositoryHost(input.repository) &&
			(input.acceptanceJson === undefined || typeof input.acceptanceJson === "string"));
		const app = json(await sourceBytes(input.githubAppJson));
		assert(record(app) && Number.isSafeInteger(app.id) && Number.isSafeInteger(app.installation_id));
		const githubAppKey = await sourceBytes(input.githubAppKey);
		const deployerKey = await sourceBytes(input.deployerKey);
		const knownHosts = await sourceBytes(input.knownHosts, false);
		const acceptance = input.acceptanceJson ? await sourceBytes(input.acceptanceJson) : undefined;
		if (acceptance) {
			const value = json(acceptance);
			assert(record(value) && account(value.owner) && account(value.other) && typeof value.relayKey === "string");
		}
		return {
			app: secret(runnerSecretTargets.app, {
				github_app_id: Buffer.from(String(app.id)),
				github_app_installation_id: Buffer.from(String(app.installation_id)),
				github_app_private_key: githubAppKey,
			}),
			deployer: secret(runnerSecretTargets.deployer, {
				"helm-repository": Buffer.from(input.repository),
				"helm-deploy-key": deployerKey,
				"known-hosts": knownHosts,
				...(acceptance && { "acceptance.json": acceptance }),
			}),
		};
	} catch {
		throw new Error(invalidMaterial);
	}
}

async function prepareTarget(step: () => Promise<void>, failure: string) {
	try { await step(); } catch { throw new Error(failure); }
}

async function apply(io: Installer, body: string, name: string, failure: string) {
	const result = await runnerKubectl(io, ["apply", "--server-side", "--force-conflicts",
		"--field-manager=agent-infra-runners", "-f", "-", "-o", "name"], failure, body);
	if (result.replace(/\n+$/u, "") !== "secret/" + name) throw new Error(failure);
}

/** Validate and snapshot both credential objects before preparing the approved cluster. */
export async function installRunnerSecrets(input: Input, io: Installer): Promise<void> {
	const approved = { ...input };
	await requireRunnerCluster(approved.kubeSystemUid, io);
	const { app, deployer } = await prepare(approved);
	await prepareTarget(() => io.prepareClusterManifest(), "RUNNER_SECRET_CLUSTER_PREPARE_FAILED");
	await prepareTarget(() => io.prepareLogStorage(), "RUNNER_SECRET_LOG_PREPARE_FAILED");

	await apply(io, app, runnerSecretTargets.app.name, "RUNNER_SECRET_APP_APPLY_FAILED");
	await apply(io, deployer, runnerSecretTargets.deployer.name, "RUNNER_SECRET_DEPLOYER_APPLY_FAILED");
}
