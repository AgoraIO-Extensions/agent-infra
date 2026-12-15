import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	networkMountsPlanProcessPrefixV1,
	ordinaryReadbackPlanNameV1,
	ordinaryReadbackPlanPrefixV1,
	ordinaryReadbackScopeNameV1,
	type OrdinaryReadbackScopeV1,
} from "../../../packages/contracts/src/pilot/ordinary-production-readback.ts";
import { readArtifactEnvironment } from "./artifact-environment.ts";

const unavailable = "ORDINARY_READBACK_REGISTRATION_UNAVAILABLE";
const candidateChanged = "ORDINARY_READBACK_PLAN_CANDIDATE_CHANGED";

export function registerOrdinaryReadback(scope: OrdinaryReadbackScopeV1, processesSha256?: string) {
	// The SDK writes Actions commands and progress to stdout. The private gate
	// parses the caller's entire stdout as one JSON document.
	const result = spawnSync(process.execPath, [fileURLToPath(import.meta.url), ...(processesSha256 ? [processesSha256] : [])], {
		env: { ...process.env, ...readArtifactEnvironment() },
		input: JSON.stringify(scope),
		stdio: ["pipe", "ignore", "ignore"],
		timeout: 45_000,
	});
	if (result.status !== 0) {
		const category = result.status === 2 ? candidateChanged : unavailable;
		process.stderr.write(`${category}\n`);
		throw new Error(category);
	}
}

async function register(scope: OrdinaryReadbackScopeV1, processesSha256?: string) {
	const { DefaultArtifactClient } = await import("@actions/artifact");
	const client = new DefaultArtifactClient();
	const directory = await mkdtemp(join(tmpdir(), "ordinary-readback-"));
	const file = join(directory, "scope.txt");
	const upload = async (name: string) => {
		await writeFile(file, `${name}\n`, { mode: 0o600 });
		const { id } = await client.uploadArtifact(name, [file], directory);
		if (!id) throw new Error(unavailable);
	};
	try {
		if (processesSha256 !== undefined) {
			if (scope.purpose !== "network-mounts" || scope.phase !== "plan" ||
				!/^[a-f0-9]{64}$/u.test(processesSha256)) throw new Error(unavailable);
			const prefix = await networkMountsPlanProcessPrefixV1(scope);
			const name = prefix + processesSha256;
			const { artifacts } = await client.listArtifacts();
			const matches = artifacts.filter((artifact) => artifact.name.startsWith(prefix));
			if (matches.length === 0) await upload(name);
			else if (matches.length !== 1 || matches[0]?.name !== name) throw new Error(candidateChanged);
			return;
		}
		if (scope.phase === "plan" && scope.purpose !== "verify") {
			const prefix = ordinaryReadbackPlanPrefixV1(scope.attempt, scope.purpose);
			const name = await ordinaryReadbackPlanNameV1(scope);
			const { artifacts } = await client.listArtifacts();
			const candidates = artifacts.filter((artifact) => artifact.name.startsWith(prefix));
			if (candidates.length === 0) await upload(name);
			else if (candidates.length !== 1 || candidates[0].name !== name)
				throw new Error(candidateChanged);
		}
		await upload(await ordinaryReadbackScopeNameV1(scope));
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
}

if (import.meta.main) {
	try {
		await register(JSON.parse(readFileSync(0, "utf8")), process.argv[2]);
	} catch (error) {
		process.exitCode = error instanceof Error && error.message === candidateChanged ? 2 : 1;
	}
}
