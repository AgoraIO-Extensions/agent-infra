import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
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
const registrationBudgetMs = 45_000;

export function registerOrdinaryReadback(scope: OrdinaryReadbackScopeV1, processesSha256?: string) {
	// The SDK writes Actions commands and progress to stdout. The private gate
	// parses the caller's entire stdout as one JSON document.
	const result = spawnSync(process.execPath, [fileURLToPath(import.meta.url), ...(processesSha256 ? [processesSha256] : [])], {
		env: { ...process.env, ...readArtifactEnvironment() },
		input: JSON.stringify(scope),
		stdio: ["pipe", "ignore", "ignore"],
		timeout: registrationBudgetMs,
	});
	if (result.status !== 0) {
		const category = result.status === 2 ? candidateChanged : unavailable;
		process.stderr.write(`${category}\n`);
		throw new Error(category);
	}
}

const repository = "AgoraIO-Extensions/agent-infra";
const repositoryId = 1316991471;
const visibilityBudgetMs = 5_000;
const visibilityDelaysMs = [0, 250, 500, 1_000];
const nativeDateTime = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/u;

type NativeArtifact = {
	id: number;
	name: string;
	expired: boolean;
	size_in_bytes: number;
	digest: string;
	created_at: string;
	workflow_run: {
		id: number;
		head_sha: string;
		head_branch: string;
		repository_id: number;
		head_repository_id: number;
	};
};

function validArtifact(artifact: NativeArtifact): boolean {
	const owner = artifact?.workflow_run;
	return Number.isSafeInteger(artifact?.id) && artifact.id > 0 &&
		typeof artifact.name === "string" &&
		typeof artifact.expired === "boolean" &&
		Number.isSafeInteger(artifact.size_in_bytes) && artifact.size_in_bytes >= 0 &&
		typeof artifact.digest === "string" &&
		typeof artifact.created_at === "string" && nativeDateTime.test(artifact.created_at) &&
		Number.isFinite(Date.parse(artifact.created_at)) &&
		Number.isSafeInteger(owner?.id) && typeof owner.head_sha === "string" &&
		typeof owner.head_branch === "string" && Number.isSafeInteger(owner.repository_id) &&
		Number.isSafeInteger(owner.head_repository_id);
}

function registrationVisibility(
	listed: { total_count: number; artifacts: NativeArtifact[] },
	scope: OrdinaryReadbackScopeV1,
	name: string,
	id: number,
): "missing" | "visible" | "unavailable" {
	if (!Array.isArray(listed?.artifacts) || listed.total_count !== listed.artifacts.length ||
		listed.artifacts.length > 100 || !listed.artifacts.every(validArtifact)) return "unavailable";

	const matches = listed.artifacts.filter((artifact) => artifact.name === name || artifact.id === id);
	if (matches.length === 0) return "missing";
	const [artifact] = matches;
	const owner = artifact.workflow_run;
	const age = Date.now() - Date.parse(artifact.created_at);
	if (matches.length === 1 && artifact.id === id && artifact.name === name && !artifact.expired &&
		artifact.size_in_bytes >= 1 && artifact.size_in_bytes <= 4096 && /^sha256:[0-9a-f]{64}$/u.test(artifact.digest) &&
		age >= -1_000 && age <= 120_000 && String(owner.id) === scope.run &&
		owner.head_sha === scope.dispatchSha && owner.head_branch === "main" &&
		owner.repository_id === repositoryId && owner.head_repository_id === repositoryId) return "visible";
	return "unavailable";
}

async function observeRegistration(
	scope: OrdinaryReadbackScopeV1,
	name: string,
	id: number,
	token: string,
	signal: AbortSignal,
) {
	const endpoint = `https://api.github.com/repos/${repository}/actions/runs/${scope.run}/artifacts?per_page=100`;
	try {
		for (const pause of visibilityDelaysMs) {
			if (pause > 0) await delay(pause, undefined, { signal });
			signal.throwIfAborted();
			const response = await fetch(endpoint, {
				signal, redirect: "error", cache: "no-store",
				headers: {
					Authorization: `Bearer ${token}`,
					Accept: "application/vnd.github+json",
					"X-GitHub-Api-Version": "2022-11-28",
				},
			});
			if (!response.ok || registrationVisibility(await response.json(), scope, name, id) !== "missing") return;
		}
	} catch {
		// The original TLS check independently verifies the registration.
	}
}

async function waitForRegistrationVisibility(scope: OrdinaryReadbackScopeV1, name: string, id: number) {
	const token = process.env.GH_TOKEN;
	if (!token || !/^[1-9][0-9]{0,19}$/u.test(scope.run) || !Number.isSafeInteger(id) || id <= 0) return;
	// The parent still enforces the whole registration deadline. Leave time
	// for the child to clean up and exit if the upload used most of the budget.
	const budget = Math.min(visibilityBudgetMs, registrationBudgetMs - Math.ceil(performance.now()) - 1_000);
	if (budget <= 0) return;
	const observation = new AbortController();
	const deadline = Promise.withResolvers<void>();
	const timer = setTimeout(() => {
		observation.abort();
		deadline.resolve();
	}, budget);
	try {
		await Promise.race([observeRegistration(scope, name, id, token, observation.signal), deadline.promise]);
	} finally {
		clearTimeout(timer);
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
		return id;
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
		const name = await ordinaryReadbackScopeNameV1(scope);
		const id = await upload(name);
		if (scope.purpose === "gate") await waitForRegistrationVisibility(scope, name, id);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
}

if (import.meta.main) {
	let scope: OrdinaryReadbackScopeV1 | undefined;
	try {
		const input: OrdinaryReadbackScopeV1 = JSON.parse(readFileSync(0, "utf8"));
		scope = input;
		await register(input, process.argv[2]);
	} catch (error) {
		process.exitCode = error instanceof Error && error.message === candidateChanged ? 2 : 1;
	}
	// A timed-out fetch may hold its TLS socket open after abort. The gate
	// registration child can exit once register() has cleaned its temp files.
	if (scope?.purpose === "gate") process.exit();
}
