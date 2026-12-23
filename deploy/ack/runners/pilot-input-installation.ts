import assert from "node:assert/strict";
import { closeSync, fsyncSync, lstatSync, openSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
	checkPilotBinding, checkPilotPaths, pilotActive, pilotBytes, pilotDigest, pilotKey, pilotPrefix,
	pilotSha256, readPilotInput, requirePilotApproval, type PilotApproval, type PilotBinding,
} from "../pilot-input.ts";
import { protectedSource, type historyInstallClient } from "./history-install-client.ts";
import { buildPilotInput } from "./pilot-source.ts";

const invalid = "RUNNER_INSTALL_PILOT_INPUT_INVALID";
const unknown = "RUNNER_INSTALL_PILOT_RESULT_UNKNOWN";
// Only the isolated test boundary implements these operations. No cluster
// client or production object is selected as an offline transport.
export type PilotMaintenance = {
	readCurrent(name: string, operation: string): Promise<{
		name: string; uid: string; resourceVersion: string; data: Record<string, string>;
	}>;
	compareAndSwitch(input: {
		name: string; uid: string; resourceVersion: string; previous: string | null;
		operation: string; key: string; payload: string; digest: string;
	}): Promise<void>;
};
type Client = Pick<Awaited<ReturnType<typeof historyInstallClient>>, "kubectl"> & PilotMaintenance;
type Plan = {
	binding: PilotBinding; installer: string; resourceVersion: string; capacityBytes: number;
	files: string[]; aliasTargets: string[];
};
type Selection = {
	approval?: PilotApproval;
	action: "pilot-prepare" | "pilot-submit" | "pilot-status";
	root: string; planPath: string; repository: string; clusterUid: string; username: string;
};

function localSource(path: string) {
	const source = protectedSource(path, invalid);
	const stat = lstatSync(path);
	assert(source.path === path && stat.isFile() && stat.nlink === 1 && stat.uid === process.getuid?.() && (stat.mode & 0o7777) === 0o600);
	return source;
}

function createOnce(file: string, contents: string) {
	const fd = openSync(file, "wx", 0o600);
	try {
		writeFileSync(fd, contents);
		fsyncSync(fd);
	} finally { closeSync(fd); }
	const parent = openSync(dirname(file), "r");
	try { fsyncSync(parent); } finally { closeSync(parent); }
}

function approvedPlan(input: Selection) {
	const proof = requirePilotApproval(input.approval, input.action === "pilot-prepare");
	const { planPath, root, clusterUid, repository, username } = input;
	const directory = dirname(planPath);
	const stat = lstatSync(directory);
	assert(isAbsolute(planPath) && realpathSync(directory) === directory && stat.isDirectory() &&
		(stat.mode & 0o7777) === 0o700 && stat.uid === process.getuid?.() &&
		!planPath.startsWith(dirname(root) + sep) && !planPath.startsWith(realpathSync(process.cwd()) + sep));
	const source = localSource(planPath);
	assert(pilotDigest(source.text) === proof.planSha256);
	const plan: Plan = JSON.parse(source.text);
	const { installer, resourceVersion, capacityBytes, files, aliasTargets } = plan;
	const binding = checkPilotBinding(plan.binding);
	assert(isDeepStrictEqual(plan, { binding, installer, resourceVersion, capacityBytes, files, aliasTargets }) &&
		isDeepStrictEqual(binding, proof.binding) && installer === username && installer === proof.installer && binding.clusterUid === clusterUid &&
		pilotDigest(repository) === binding.repositorySha256 && typeof resourceVersion === "string" &&
		/^[\w.-]{1,128}$/u.test(resourceVersion) && capacityBytes === proof.capacityBytes);
	checkPilotPaths(files, aliasTargets);
	const receipt = join(directory, binding.operation);
	return { plan, source, proof, digestPath: receipt + ".sha256", marker: receipt + ".submitted" };
}

async function inspect(io: Client, plan: Plan) {
	const read = async (...args: string[]) => {
		const result = await io.kubectl(["get", ...args, "-o", "json"]);
		assert(result.status === 0);
		return JSON.parse(result.stdout);
	};
	const { binding } = plan;
	const { metadata: ns } = await read("namespace", "agent-infra");
	assert(ns.name === "agent-infra" && ns.uid === binding.namespaceUid && !ns.deletionTimestamp &&
		ns.labels["agent-infra.agora.io/environment"] === "prod" &&
		ns.labels["agent-infra.agora.io/bootstrap-id"] === binding.installationId);
	const { name, uid, resourceVersion, data } = await io.readCurrent(binding.objectName, binding.operation);
	assert(name === binding.objectName && uid === binding.secretUid && typeof resourceVersion === "string" &&
		resourceVersion && data && typeof data === "object" && !Array.isArray(data));
	const size = Object.values(data).reduce((sum, value) => sum + pilotBytes(value).length, 0);
	assert(size <= plan.capacityBytes);
	const active = Object.hasOwn(data, pilotActive) ? pilotBytes(data[pilotActive]!).toString("utf8") : null;
	const versions = new Map<string, PilotBinding>();
	const operations = new Set<string>();
	for (const [key, value] of Object.entries(data)) {
		if (!key.startsWith(pilotPrefix)) continue;
		const digest = pilotDigest(pilotBytes(value));
		const { binding: old } = readPilotInput(value, digest);
		assert(key === pilotKey(old.tag) && !operations.has(old.operation) && old.secretUid === binding.secretUid && old.objectName === binding.objectName &&
			old.clusterUid === binding.clusterUid && old.namespaceUid === binding.namespaceUid &&
			old.installationId === binding.installationId && old.repositorySha256 === binding.repositorySha256);
		versions.set(digest, old);
		operations.add(old.operation);
	}
	// A missing predecessor or an orphaned version is never a clean first use.
	for (let current = active; current !== null;) {
		const old = versions.get(current);
		assert(old);
		versions.delete(current);
		current = old.previous;
	}
	assert(versions.size === 0);
	return { active, data, operations, size, resourceVersion };
}

export async function installPilotInput(input: Selection, io: Client) {
	let attempted = input.action === "pilot-status";
	try {
		const { plan, source, proof, digestPath, marker } = approvedPlan(input);
		const { binding, resourceVersion } = plan;
		const key = pilotKey(binding.tag);
		const receipt = (digest: string) => JSON.stringify({
			operation: binding.operation, planSha256: proof.planSha256, expectedSha256: digest,
		});
		const verify = async (digest: string) => {
			const state = await inspect(io, plan);
			source.requireUnchanged();
			assert(localSource(digestPath).text === digest && localSource(marker).text === receipt(digest) &&
				state.active === digest && state.resourceVersion !== resourceVersion &&
				isDeepStrictEqual(readPilotInput(state.data[key]!, digest).binding, binding));
			return "PILOT_INPUT_CONFIRMED\n";
		};
		if (input.action === "pilot-status") {
			const digest = localSource(digestPath).text;
			assert(pilotSha256.test(digest) && digest === proof.expectedSha256 && localSource(marker).text === receipt(digest));
			return await verify(digest);
		}
		assert(!lstatSync(marker, { throwIfNoEntry: false }));
		const before = await inspect(io, plan);
		assert(before.active === binding.previous && before.resourceVersion === resourceVersion &&
			!Object.hasOwn(before.data, key) && !before.operations.has(binding.operation));
		const bytes = buildPilotInput(input.root, binding, plan.files, plan.aliasTargets);
		const digest = pilotDigest(bytes);
		const payload = bytes.toString("base64");
		assert(isDeepStrictEqual(readPilotInput(payload, digest).binding, binding) &&
			before.size + bytes.length + (before.active === null ? digest.length : 0) <= plan.capacityBytes);
		source.requireUnchanged();
		if (input.action === "pilot-prepare") {
			createOnce(digestPath, digest);
			return "PILOT_INPUT_PREPARED\n";
		}
		const expected = localSource(digestPath);
		assert(input.action === "pilot-submit" && input.approval && expected.text === digest && digest === proof.expectedSha256);
		source.requireUnchanged();
		expected.requireUnchanged();
		// A crash after this durable intent permits only readback of the same operation.
		createOnce(marker, receipt(digest));
		attempted = true;
		try {
			await io.compareAndSwitch({
				name: binding.objectName, uid: binding.secretUid, resourceVersion, previous: binding.previous,
				operation: binding.operation, key, payload, digest,
			});
		} catch {
			// A failed response cannot establish whether the conditional update committed.
		}
		return await verify(digest);
	} catch {
		throw new Error(attempted ? unknown : invalid);
	}
}
