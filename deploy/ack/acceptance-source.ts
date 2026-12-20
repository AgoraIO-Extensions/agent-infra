import { execFileSync } from "node:child_process";
import { constants, type BigIntStats } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { parseDocument } from "yaml";
import { dispatchSha, requireAppSourceChart } from "./app-executor.ts";
import { isPreviewSlot, matchesInstalledPreviewSlot, previewNamespace } from "./preview-slot.ts";

export type AcceptanceBrowserSource = { worktree: string; sha: string };
type Selection = {
	root: string; environment: string; needsBrowser: boolean; bindsIdentity: boolean;
	env: Readonly<NodeJS.ProcessEnv>; browser?: AcceptanceBrowserSource;
};

const repository = "AgoraIO-Extensions/agent-infra";
const invalidTarget = "ACCEPTANCE_TARGET_INVALID";
const maxBytes = 1024 * 1024;
const decoder = new TextDecoder("utf-8", { fatal: true });
const sha40 = /^[a-f0-9]{40}$/u;
const object = (value: unknown) => value !== null && typeof value === "object" && !Array.isArray(value)
	? value as Record<string, unknown> : undefined;

function sameNode(left: BigIntStats, right: BigIntStats) {
	return left.dev === right.dev && left.ino === right.ino;
}

function sameFile(left: BigIntStats, right: BigIntStats) {
	return right.isFile() && sameNode(left, right) && left.size === right.size &&
		left.mode === right.mode && left.mtimeNs === right.mtimeNs && left.ctimeNs === right.ctimeNs;
}

async function fileSnapshot(file: string) {
	if (!isAbsolute(file) || await realpath(file) !== file) throw new Error();
	const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		const state = await handle.stat({ bigint: true });
		if (!state.isFile() || state.size > BigInt(maxBytes)) throw new Error();
		const bytes = Buffer.alloc(Number(state.size) + 1);
		const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
		if (BigInt(bytesRead) !== state.size || await realpath(file) !== file ||
			!sameFile(state, await lstat(file, { bigint: true }))) throw new Error();
		return { state, text: decoder.decode(bytes.subarray(0, bytesRead)) };
	} finally {
		await handle.close();
	}
}

export async function readAcceptanceInputFile(file: string) {
	return (await fileSnapshot(file)).text;
}

export async function pinAcceptanceInputFile(file: string) {
	const original = await fileSnapshot(file);
	return {
		text: original.text,
		async verifyCurrent() {
			const current = await fileSnapshot(file);
			if (!sameFile(original.state, current.state) || original.text !== current.text) throw new Error();
		},
	};
}

export function parseAcceptanceInputJson(text: string): unknown {
	const data: unknown = JSON.parse(text);
	if (parseDocument(text, { schema: "json", uniqueKeys: true, logLevel: "silent" }).errors.length) throw new Error();
	return data;
}

function p1Dispatch(env: Selection["env"]) {
	const worktree = env.GITHUB_WORKSPACE ?? "";
	const sha = dispatchSha(env) ?? "";
	const chart = env.AGENT_INFRA_CHART_DIR ?? "";
	if (env.GITHUB_REPOSITORY !== repository || env.GITHUB_REF !== "refs/heads/main" ||
		env.GITHUB_REF_PROTECTED !== "true" || !isAbsolute(worktree) || !isAbsolute(chart) || !sha40.test(sha)) throw new Error();
	return { worktree, sha, chart };
}

async function pinCheckout({ worktree, sha }: AcceptanceBrowserSource, needsBrowser: boolean) {
	if (!isAbsolute(worktree) || !sha40.test(sha)) throw new Error();
	const root = await realpath(worktree);
	const recorded = await lstat(root, { bigint: true });
	const git = (...args: string[]) => execFileSync("git", ["--no-replace-objects", "--no-optional-locks", "-C", root,
		"-c", "core.fsmonitor=false", "-c", "core.filemode=true", ...args], {
		env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", LC_ALL: "C" },
		encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 16 * 1024 * 1024, timeout: 30_000,
	}).trimEnd();
	async function verifyCurrent() {
		const current = await lstat(root, { bigint: true });
		if (!current.isDirectory() || !sameNode(recorded, current) || await realpath(worktree) !== root ||
			git("rev-parse", "--show-toplevel") !== root || git("rev-parse", "--verify", "HEAD") !== sha ||
			git("status", "--porcelain", "--untracked-files=all") !== "") throw new Error();
		const indexed = git("ls-files", "-v", "-z").split("\0").filter(Boolean);
		if (indexed.some(file => !file.startsWith("H "))) throw new Error();
		if (needsBrowser) {
			const packageFile = join(root, "apps/web/package.json");
			if (!indexed.includes("H apps/web/package.json") || await realpath(packageFile) !== packageFile ||
				!(await lstat(packageFile)).isFile()) throw new Error();
		}
	}
	await verifyCurrent();
	return { root, verifyCurrent };
}

async function pinBrowserSelection({ environment, env, browser, needsBrowser }: Selection) {
	if (environment !== "p1") {
		if (!needsBrowser) return;
		if (!browser) throw new Error();
		return pinCheckout(browser, true);
	}

	const selected = p1Dispatch(env);
	const checkout = await pinCheckout(selected, needsBrowser);
	async function verifyChart() {
		const current = p1Dispatch(env);
		if (current.worktree !== selected.worktree || current.sha !== selected.sha || current.chart !== selected.chart ||
			await realpath(current.chart) !== join(checkout.root, "deploy/ack/chart")) throw new Error();
		requireAppSourceChart(checkout.root, invalidTarget);
	}
	await verifyChart();
	return { root: checkout.root, async verifyCurrent() {
		await checkout.verifyCurrent();
		await verifyChart();
	} };
}

async function pinBindingSource({ root, environment, env }: Selection) {
	const releaseFile = env.AGENT_INFRA_RELEASE_FILE;
	const selected = await pinAcceptanceInputFile(releaseFile ?? join(root, "environments", environment, "lane.json"));
	const document = object(parseAcceptanceInputJson(selected.text));
	const source = object(document?.source);
	const sha = source?.sha;
	if (typeof sha !== "string" || !sha40.test(sha)) throw new Error();
	const slot = source?.previewSlot;
	if (environment === "prod" ? slot !== undefined : slot !== undefined && slot !== environment) throw new Error();

	if (releaseFile !== undefined) {
		const manifests = object(document?.manifests);
		if (source?.repository !== repository || !manifests || !Object.keys(manifests).length ||
			(isPreviewSlot(environment) && !matchesInstalledPreviewSlot(slot, environment))) throw new Error();
	} else {
		const namespace = isPreviewSlot(environment) ? previewNamespace(environment) : "agent-infra";
		if (document?.namespace !== namespace || document?.release !== "agent-infra" ||
			(document?.environment !== undefined && document.environment !== environment) ||
			(source?.repository !== undefined && source.repository !== repository)) throw new Error();
	}

	return { sha, async verifyCurrent() {
		if (env.AGENT_INFRA_RELEASE_FILE !== releaseFile) throw new Error();
		await selected.verifyCurrent();
	} };
}

/** Keep the browser checkout and the identity binding's publication as independent selections. */
export async function resolveAcceptanceSource(selection: Selection) {
	let checkout: Awaited<ReturnType<typeof pinBrowserSelection>>;
	let binding: Awaited<ReturnType<typeof pinBindingSource>> | undefined;
	try {
		if (selection.environment !== "prod" && !isPreviewSlot(selection.environment)) throw new Error();
		checkout = await pinBrowserSelection(selection);
		binding = selection.bindsIdentity ? await pinBindingSource(selection) : undefined;
	} catch { throw new Error(invalidTarget); }
	return {
		worktree: selection.needsBrowser ? checkout?.root : undefined,
		bindingSourceSha: binding?.sha,
		async verifyCurrent() {
			try {
				await checkout?.verifyCurrent();
				await binding?.verifyCurrent();
			} catch { throw new Error(invalidTarget); }
		},
	};
}
