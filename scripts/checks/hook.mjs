#!/usr/bin/env node
// PreToolUse only. No session lifecycle, scheduling, messaging or cleanup.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
	acceptanceCriteriaNotPassed,
	closesPrimaryIssue,
	evaluateIssueGate,
	extractPrimaryIssueNumbers,
} from "../../.github/scripts/pr-gates.mjs";
import { bindingHint } from "../../deploy/ack/p3-caller.mjs";
import {
	deploymentWorker,
	MergeRefusal,
	requireMergeOwner,
} from "./authority.mjs";
import {
	observeP3Caller,
	renderCallerObservation,
} from "./caller-diagnostic.mjs";
import { evaluate, mergeLocations } from "./guard.mjs";
import { hasFlag, optionValues } from "./shell.mjs";

const MAX_BEHIND = 20;
const REPOSITORY = "AgoraIO-Extensions/agent-infra";

function run(command, args, options = {}) {
	return execFileSync(command, args, {
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
		timeout: options.timeout ?? 30_000,
		cwd: options.cwd,
		maxBuffer: 16 * 1024 * 1024,
	}).trim();
}

function projectCheckout(cwd) {
	try {
		const root = run("git", ["-C", cwd, "rev-parse", "--show-toplevel"], {
			timeout: 5_000,
		});
		const origin = run("git", ["-C", root, "remote", "get-url", "origin"], {
			timeout: 5_000,
		});
		return /[/:]AgoraIO-Extensions\/agent-infra(?:\.git)?$/.test(origin)
			? { root, origin }
			: null;
	} catch {
		return null;
	}
}

export function repositoryRoot(cwd) {
	return projectCheckout(cwd)?.root ?? null;
}

// The trusted hook and the command must refer to the same Git repository.
// For linked checkouts verify Git's reverse pointer as well as the forward one.
function registeredCheckout(root) {
	try {
		const git = (dir, ...args) =>
			run("git", ["-C", dir, ...args], { timeout: 5_000 });
		const common = ["rev-parse", "--path-format=absolute", "--git-common-dir"];
		const [shared, privateDir] = git(
			root,
			...common,
			"--absolute-git-dir",
		).split("\n");
		if (shared !== git(import.meta.dirname, ...common)) return false;
		const dotGit = join(root, ".git");
		if (privateDir === shared) return privateDir === dotGit;
		return (
			dirname(privateDir) === join(shared, "worktrees") &&
			readFileSync(join(privateDir, "gitdir"), "utf8").trim() === dotGit
		);
	} catch {
		return false;
	}
}

// A Bot may start outside Git. Resolve a single explicit command location,
// without routing unrelated commands through this repository's permissions.
function commandCheckout(payload, cwd, start) {
	const { command, workdir } = payload.tool_input ?? {};
	if (payload.tool_name !== "Bash" || typeof command !== "string") return start;
	const merge = mergeLocations(command);
	if (!merge) return start;
	const { GH_REPO, GH_HOST, GIT_DIR, GIT_WORK_TREE, GIT_COMMON_DIR } =
		process.env;
	let dir = cwd;
	let target = start;
	let conflict = false;
	for (const path of [
		workdir === undefined ? cwd : workdir,
		...merge.directories,
	]) {
		if (typeof path !== "string" || !path) {
			conflict = true;
			continue;
		}
		dir = resolve(dir, path);
		const next = dir === cwd ? start : projectCheckout(dir);
		if (target && target.root !== next?.root) conflict = true;
		if (next) target = next;
	}
	if (!target) return merge.project || GH_REPO === REPOSITORY ? false : null;
	if (
		conflict ||
		(!start && !merge.standalone) ||
		typeof payload.cwd !== "string" ||
		!isAbsolute(cwd) ||
		merge.override ||
		(GH_REPO && GH_REPO !== REPOSITORY) ||
		(GH_HOST && GH_HOST !== "github.com") ||
		GIT_DIR ||
		GIT_WORK_TREE ||
		GIT_COMMON_DIR ||
		!/^(?:git@github\.com:|https:\/\/github\.com\/|ssh:\/\/git@github\.com\/)AgoraIO-Extensions\/agent-infra(?:\.git)?$/.test(
			target.origin,
		) ||
		!registeredCheckout(target.root)
	)
		return false;
	return target;
}

// Use the exact remote-tracking ref and actual object. The local branch of
// the same name may belong to a dispatch shell, and main has its own HEAD.
function trackedCommit(root, branch, head) {
	if (typeof branch !== "string" || !branch || branch === "HEAD") return false;
	const ref = `refs/remotes/origin/${branch}`;
	const value = run(
		"git",
		[
			"-C",
			root,
			"for-each-ref",
			"--format=%(refname)%00%(objectname)%00%(objecttype)%00%(symref)",
			ref,
		],
		{ timeout: 5000 },
	);
	return value === [ref, head, "commit", ""].join("\0");
}

function ghJson(args) {
	return JSON.parse(run("gh", args, { timeout: 30_000 }));
}

export const FETCH_ATTEMPTS = 4;
export const FETCH_TIMEOUT_MS = 15_000;

// github.com over HTTPS drops TLS handshakes intermittently from this network;
// retry a few times before treating main as unreachable. Every attempt has its
// own timeout so the whole call fits the hook timeout: four attempts plus the
// waits stay under the PreToolUse timeout.
export function fetchMain(
	root,
	git = run,
	sleep = (ms) => execFileSync("sleep", [String(ms / 1000)]),
	{ attempts = FETCH_ATTEMPTS, timeout = FETCH_TIMEOUT_MS } = {},
) {
	for (let attempt = 1; attempt <= attempts; attempt += 1) {
		try {
			// Write only origin/main: an empty --refmap keeps configured fetch
			// mappings (one onto the local main, say) from updating other refs.
			git(
				"git",
				[
					"-C",
					root,
					"fetch",
					"-q",
					"--no-tags",
					"--refmap=",
					"origin",
					"+refs/heads/main:refs/remotes/origin/main",
				],
				{ timeout },
			);
			return true;
		} catch {
			if (attempt < attempts) sleep(2_000 * attempt);
		}
	}
	return false;
}

export async function checkPullRequestCreate(
	argv,
	root,
	api = { gh: ghJson, git: run },
) {
	if (
		hasFlag(argv, ["--fill", "--fill-first", "--fill-verbose", "--web", "-w"])
	) {
		return "用 `--body-file <文件>` 提供正文，以便在本地按 Issue Gate 规则检查。";
	}
	const file = optionValues(argv, ["--body-file", "-F"])[0];
	const inline = optionValues(argv, ["--body", "-b"])[0];
	let body;
	if (file && file !== "-") body = readFileSync(resolve(root, file), "utf8");
	else if (inline !== undefined) body = inline;
	else
		return "用 `--body-file <文件>` 提供正文，以便在本地按 Issue Gate 规则检查。";
	const labels = optionValues(argv, ["--label", "-l"]).flatMap((value) =>
		value.split(",").map((label) => label.trim()),
	);
	const repository = optionValues(argv, ["--repo", "-R"])[0] ?? REPOSITORY;

	if (!fetchMain(root, api.git, api.sleep)) {
		return `连续 ${FETCH_ATTEMPTS} 次 fetch 最新 main 失败，不能确认分支基线；网络恢复后重试。`;
	}
	try {
		api.git("git", [
			"-C",
			root,
			"merge-tree",
			"--write-tree",
			"HEAD",
			"origin/main",
		]);
	} catch {
		return "分支与最新 main 有冲突：先 `git merge origin/main` 解决冲突，再建 PR。";
	}
	const behind = Number(
		api.git("git", ["-C", root, "rev-list", "--count", "HEAD..origin/main"]),
	);
	if (behind > MAX_BEHIND) {
		return `分支落后最新 main ${behind} 个提交（上限 ${MAX_BEHIND}）：先 \`git merge origin/main\`，再建 PR。`;
	}

	const numbers = extractPrimaryIssueNumbers(body);
	let issue = null;
	let comments = [];
	if (numbers.length === 1) {
		issue = api.gh(["api", `repos/${repository}/issues/${numbers[0]}`]);
		if (labels.some((label) => label.startsWith("agent:"))) {
			comments = api
				.gh([
					"api",
					"--paginate",
					"--slurp",
					`repos/${repository}/issues/${numbers[0]}/comments?per_page=100`,
				])
				.flat();
		}
	}
	// The Issue Gate runs the same check in CI; here it fails before the PR exists.
	if (numbers.length === 1 && closesPrimaryIssue(body, numbers[0])) {
		const missing = acceptanceCriteriaNotPassed(issue?.body, body);
		if (missing.length > 0)
			return `主 Issue #${numbers[0]} 的 ${missing.join("、")} 在 PR 正文验收表中不是 pass（没有该行时看 Issue 是否已勾选）：补齐证据并标为 pass，或改写 \`Refs #${numbers[0]}\`。`;
	}
	const gate = evaluateIssueGate({
		issueNumbers: numbers,
		issue,
		pullRequestCreatedAt: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
		pullRequestBody: body,
		pullRequestLabels: labels,
		issueComments: comments,
	});
	if (!gate.ok) return `PR 正文未通过 Issue Gate 规则：${gate.description}`;
	return null;
}

function workflowPathOfRun(runId) {
	return ghJson(["api", `repos/${REPOSITORY}/actions/runs/${runId}`]).path;
}

function deny(reason) {
	return {
		hookSpecificOutput: {
			hookEventName: "PreToolUse",
			permissionDecision: "deny",
			permissionDecisionReason: reason,
		},
	};
}

export async function handle(
	payload,
	{ observeCaller = observeP3Caller, p3Sources, callerSources } = {},
) {
	if (payload?.hook_event_name !== "PreToolUse") return null;
	const cwd = typeof payload.cwd === "string" ? payload.cwd : process.cwd();
	const start = projectCheckout(cwd);
	const checkout = commandCheckout(payload, cwd, start);
	if (checkout === false)
		return deny("合入命令的目标仓库、启动工作区或命令目录无法核同。");
	const root = checkout?.root;
	if (!root) return null;
	try {
		const reason = await evaluate(payload, {
			workflowPathOfRun,
			p3Sources,
			p3Root: root,
			checkPullRequestCreate: (argv) => checkPullRequestCreate(argv, cwd),
			mergeOwner: (number, head) => {
				const source = requireMergeOwner(
					root,
					payload.session_id,
					number,
					head,
					ghJson,
					callerSources,
					start?.root ?? cwd,
				);
				const current = commandCheckout(payload, cwd, projectCheckout(cwd));
				if (current?.root !== root || current.origin !== checkout.origin)
					throw new MergeRefusal("复核时合入仓库或命令目录无法核同。");
				if (head !== undefined && !trackedCommit(root, source.branch, head))
					throw new MergeRefusal(
						"无法核实远端跟踪分支与 PR 完整头指向同一提交。",
					);
				return true;
			},
			deploymentRole: () =>
				deploymentWorker(root, payload.session_id, callerSources).role,
		});
		if (reason) return deny(reason);
	} catch {
		return deny("无法核实工程检查所需的输入或权限，请检查命令和来源后再试。");
	}
	let observation = "";
	try {
		observation = renderCallerObservation(
			await observeCaller({ command: payload.tool_input?.command, cwd }),
		);
	} catch {
		// Optional diagnostics do not authorize the request.
	}
	const additionalContext = [bindingHint(payload, root, p3Sources), observation]
		.filter(Boolean)
		.join("\n\n");
	return additionalContext
		? { hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext } }
		: null;
}

if (
	process.argv[1] &&
	import.meta.url === pathToFileURL(process.argv[1]).href
) {
	const output = await handle(JSON.parse(readFileSync(0, "utf8")));
	if (output) process.stdout.write(JSON.stringify(output) + "\n");
}
