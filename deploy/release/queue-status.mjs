import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { completeListing, github } from "./pr-gate-receipt.mjs";
import { previewArtifactReader } from "./preview-artifact.ts";
import { loggedStepErrorCodes } from "../ack/step-error-codes.ts";

export function queueState(run, reasons = []) {
	if (["queued", "pending", "requested"].includes(run.status)) return "queued";
	if (run.status !== "completed") return "running";
	if (run.conclusion === "success") return "succeeded";
	if (run.conclusion === "cancelled") {
		return reasons.some(text => /higher priority waiting request|superseded|replaced by .*queued|newer .*pending/i.test(text)) ? "superseded" : "cancelled";
	}
	return "failed";
}

export function readQueue(id, api = github, reader = defaultReader()) {
	assert(/^[1-9]\d*$/.test(id), "Expected an Actions run ID");
	const run = api("actions/runs/" + id);
	const path = run.path?.split("@")[0];
	assert([".github/workflows/deploy-production.yml", ".github/workflows/deploy-preview.yml"].includes(path) &&
		run.repository?.full_name === "AgoraIO-Extensions/agent-infra" && run.head_branch === "main", "Expected a main deployment workflow");
	const target = path.endsWith("deploy-production.yml") ? "production" : /^deploy-preview \| (p[1-5]) \|/.exec(run.display_title)?.[1];
	assert(target, "Unknown queue target");
	const reasons = [];
	if (run.conclusion === "cancelled") {
		const checks = api(`check-suites/${run.check_suite_id}/check-runs?per_page=100`).check_runs;
		for (const check of checks.filter(check => check.output?.annotations_count > 0)) {
			for (const annotation of api(`check-runs/${check.id}/annotations?per_page=100`)) reasons.push(annotation.message);
		}
	}
	const result = { run: run.id, attempt: run.run_attempt, target, command: run.display_title.split(" | ").at(-1), status: queueState(run, reasons) };
	if (result.status === "running" && ["deploy", "rollback", "accept", "destroy", "agent-volume-apply"].includes(result.command)) {
		const pages = api(`actions/runs/${id}/attempts/${run.run_attempt}/jobs?per_page=100`, ["--paginate", "--slurp"]);
		const jobs = pages.flatMap(page => page.jobs);
		const writes = jobs.filter(job => target === "production"
			? job.name === (result.command === "accept" ? "Plan" : "Apply")
			: /^write(?:$| \/ )/.test(job.name));
		if (writes.some(job => job.status === "in_progress")) result.status = "running";
		else if (writes.some(job => ["queued", "pending", "waiting"].includes(job.status))) result.status = "queued";
		else if (jobs.some(job => job.name === "Approve" && job.status === "waiting")) result.status = "awaiting_approval";
		else result.status = "preparing";
	}
	const text = reader.read(run.id, `release-candidate-${target}-${run.run_attempt}`, "release-candidate.json");
	if (text) {
		const candidate = JSON.parse(text);
		assert(candidate.target === target && candidate.writerRun === run.id && candidate.writerAttempt === run.run_attempt);
		result.candidate = candidate;
	}
	return result;
}

const WRITE_COMMAND = /\| (deploy|rollback|accept|destroy)$/;
const AGENT_VOLUME_WRITE = /\| agent-volume-apply$/;
const ERROR_CODE = /\b(?:DEPLOY|PREVIEW|ACK|MIRROR|RELEASE|EXECUTOR|CACHE)_[A-Z0-9_]{3,}\b/g;

function ghText(path) {
	return execFileSync("gh", ["api", "--allow-escape-sequences", `repos/${process.env.GITHUB_REPOSITORY ?? "AgoraIO-Extensions/agent-infra"}/${path}`], {
		encoding: "utf8",
		maxBuffer: 64 * 1024 * 1024,
		timeout: 120_000,
		stdio: ["ignore", "pipe", "pipe"],
	});
}

// Codes from the step output, skipping echoed scripts (ANSI cyan) and env listings.
export function errorCodes(text = "") {
	const codes = [];
	for (const raw of String(text).split("\n")) {
		if (raw.includes("\u001b[36;1m")) continue;
		const line = raw.replace(/^\S+Z\s/, "");
		if (/^\s+[A-Z][A-Z0-9_]*:\s/.test(line) || /throw new Error|\$\{|\[\[|=~|\berror codes: /.test(line)) continue;
		codes.push(...(line.match(ERROR_CODE) ?? []));
	}
	return [...new Set(codes)];
}

function targetRuns(target, api) {
	const file = target === "production" ? "deploy-production.yml" : "deploy-preview.yml";
	// Keep branch filtering local because GitHub caps filtered searches at 1,000 runs.
	const pages = api(`actions/workflows/${file}/runs?per_page=100`, [
		"--paginate", "--jq",
		"{total_count, workflow_runs: [.workflow_runs[] | {id, head_branch, display_title, status, conclusion, created_at, run_attempt}]} | tojson",
	]);
	const runs = completeListing(pages, "workflow_runs", "Deployment workflow run listing is incomplete");
	return runs
		.filter((run) => run.head_branch === "main")
		.filter((run) => target === "production" || run.display_title?.startsWith(`deploy-preview | ${target} |`))
		.filter((run) => WRITE_COMMAND.test(run.display_title ?? "") ||
			(target === "production" && run.status !== "completed" && AGENT_VOLUME_WRITE.test(run.display_title ?? "")));
}

function failureDetail(run, api, logs) {
	const pages = api(`actions/runs/${run.id}/attempts/${run.run_attempt}/jobs?per_page=100`, ["--paginate", "--slurp"]);
	const jobs = pages.flatMap((page) => page.jobs);
	const job = jobs.find((item) => item.conclusion === "failure");
	if (!job) return { job: null, step: null, codes: [], stepCodes: null };
	const step = job.steps?.find((item) => item.conclusion === "failure")?.name ?? null;
	let codes = [];
	let stepCodes = null;
	try {
		const log = logs(job.id);
		codes = errorCodes(log);
		stepCodes = loggedStepErrorCodes(String(log ?? "")) ?? null;
	} catch {
		codes = [];
		stepCodes = null;
	}
	return { job: job.name, step, codes, stepCodes, url: job.html_url };
}

function publication(api) {
	const publish = api("actions/workflows/publish-images.yml/runs?event=push&status=success&per_page=5").workflow_runs[0];
	if (!publish) return null;
	const mirrors = api("actions/workflows/mirror-images.yml/runs?per_page=50").workflow_runs.filter((run) =>
		(run.display_title ?? "").split(" | ").includes(String(publish.id)),
	);
	const mirrored = mirrors.find((run) => run.status === "completed" && run.conclusion === "success");
	const pending = mirrors.find((run) => run.status !== "completed");
	return {
		tag: publish.head_branch,
		run: publish.id,
		mirror: mirrored ? "succeeded" : pending ? "running" : mirrors.length ? "failed" : "missing",
		mirrorRun: (mirrored ?? pending ?? mirrors[0])?.id ?? null,
	};
}

function mergedSince(iso, api) {
	if (!iso) return [];
	return api("pulls?state=closed&base=main&sort=updated&direction=desc&per_page=50")
		.filter((pull) => pull.merged_at && Date.parse(pull.merged_at) > Date.parse(iso))
		.map((pull) => pull.number)
		.sort((a, b) => a - b);
}

const defaultReader = () => previewArtifactReader(process.env, process.env.GH_TOKEN, process.env.RUNNER_TEMP ?? tmpdir());
const failedRead = (what, error) => `${what} 读取失败：${String(error instanceof Error ? error.message : error).split("\n")[0].slice(0, 200)}`;

// The readback a preview writer prints as one JSON line at the end of its job
// log after reading the deployment back. A run that only prepared a
// replacement namespace prints a `state` and no Helm revision; it deployed
// nothing.
export function previewReadback(text = "") {
	let found = null;
	for (const raw of String(text).split("\n")) {
		const line = raw.replace(/^\S+Z\s/, "").trim();
		if (!line.startsWith("{") || !line.includes('"sourceSha"')) continue;
		try {
			const value = JSON.parse(line);
			if (value.passed === true && value.command === "deploy" && value.state === undefined &&
				Number.isSafeInteger(value.revision) && /^[0-9a-f]{40}$/.test(value.sourceSha ?? "")) found = value;
		} catch {
			// Not the readback line.
		}
	}
	return found;
}

// deployedSource() is what the last successful deploy wrote and read back, its
// Release Receipt: the apply receipt artifact in production, the writer's
// readback in a preview slot's write job log. When that cannot be read it says
// why instead of guessing.
function deployedSource(target, run, { reader, api, logs }) {
	if (!run) return { unknown: "没有成功的 deploy 运行" };
	if (target !== "production") {
		try {
			const pages = api(`actions/runs/${run.id}/attempts/${run.run_attempt}/jobs?per_page=100`, ["--paginate", "--slurp"]);
			// The apply job prints the readback; other write jobs are read only if it does not.
			const writes = pages.flatMap((page) => page.jobs)
				.filter((item) => /^write(?:$| \/ )/.test(item.name) && item.conclusion === "success")
				.sort((a, b) => Number(b.name === "write / apply") - Number(a.name === "write / apply"));
			if (writes.length === 0) return { run: run.id, unknown: `运行 ${run.id} 没有成功的写入 job` };
			let job = null;
			let readback = null;
			for (const item of writes) {
				readback = previewReadback(logs(item.id));
				if (readback) {
					job = item;
					break;
				}
			}
			if (!readback) return { run: run.id, unknown: `运行 ${run.id} 的写入 job 没有已通过的回读` };
			return { run: run.id, version: null, sourceSha: readback.sourceSha, revision: readback.revision ?? null, receipt: `job ${job.id} 回读` };
		} catch (error) {
			return { run: run.id, unknown: failedRead("预览写入回读", error) };
		}
	}
	const name = `deploy-apply-receipt-${run.run_attempt}`;
	try {
		const text = reader().read(run.id, name, "deploy-receipt.json");
		if (!text) return { run: run.id, unknown: `运行 ${run.id} 没有 ${name}` };
		const receipt = JSON.parse(text);
		if (receipt.passed === false || !/^[0-9a-f]{40}$/.test(receipt.sourceSha ?? ""))
			return { run: run.id, unknown: `${name} 没有已通过的源提交` };
		return { run: run.id, version: receipt.version ?? null, sourceSha: receipt.sourceSha, receipt: name };
	} catch (error) {
		return { run: run.id, unknown: failedRead(name, error) };
	}
}

// targetStatus() answers "why is this target not moving": what is running or
// queued, how the last write ended (an accept only checks a deployed version,
// so it is not counted), what the last successful deploy wrote, whether images
// are mirrored, and which merged PRs are still undeployed. Each finding names
// who acts next.
export function targetStatus(target, { api = github, logs = (id) => ghText(`actions/jobs/${id}/logs`), receipts, now = new Date() } = {}) {
	assert(target === "production" || /^p[1-5]$/.test(target), "Expected production or p1-p5");
	const runs = targetRuns(target, api);
	const active = runs
		.filter((run) => run.status !== "completed")
		.map((run) => ({ run: run.id, command: run.display_title.split(" | ").at(-1), state: queueState(run), minutes: Math.round((now - Date.parse(run.created_at)) / 60_000) }));
	const last = runs.find((run) => run.status === "completed" && !/ \| accept$/.test(run.display_title));
	const lastDeploy = runs.find((run) => run.status === "completed" && run.conclusion === "success" && / \| deploy$/.test(run.display_title));
	const findings = [];
	const add = (kind, detail, owner, next) => findings.push({ kind, detail, owner, next });
	for (const item of active) {
		if (item.state === "queued") add("queued", `运行 ${item.run}（${item.command}）已排队 ${item.minutes} 分钟。`, "github", "排队中，不要再触发或取消；新请求会替换尚未开始的同组请求。");
		else add("running", `运行 ${item.run}（${item.command}）进行中，已 ${item.minutes} 分钟。`, "github", "等待结束，不要取消或重跑。");
	}
	let failure = null;
	if (last && last.conclusion === "failure") {
		failure = { run: last.id, attempt: last.run_attempt, ...failureDetail(last, api, logs) };
		add(
			"chain-failed",
			`最近一次写入 ${last.id}${last.run_attempt > 1 ? `（第 ${last.run_attempt} 次运行）` : ""} 失败在「${failure.job ?? "未知 job"} / ${failure.step ?? "未知步骤"}」${failure.codes.length ? `，错误码 ${failure.codes.join("、")}` : ""}${failure.stepCodes ? `，步骤错误码 ${failure.stepCodes.join("、") || "none"}` : ""}。`,
			"releaser",
			`登记 \`state.mjs blocker open deploy-${target} --agent releaser --issue <派单 Issue>\`，按错误码修复部署链后再部署；不要反复重跑。`,
		);
	} else if (last && last.conclusion === "cancelled" && active.length === 0) {
		add("cancelled", `最近一次写入 ${last.id} 被取消，当前没有排队的写入。`, "releaser", "确认取消原因后重新提交一次部署。");
	}
	const images = target === "production" ? publication(api) : null;
	if (images && images.mirror !== "succeeded") {
		add("mirror", `最新发布 ${images.tag}（运行 ${images.run}）的镜像同步状态为 ${images.mirror}。`, "releaser", "镜像同步成功后再部署该版本。");
	}
	const undeployed = mergedSince(lastDeploy?.created_at, api);
	if (undeployed.length > 0 && active.length === 0) {
		add("undeployed", `上次成功部署后合入了 ${undeployed.length} 个 PR：${undeployed.slice(0, 10).map((n) => `#${n}`).join("、")}${undeployed.length > 10 ? " 等" : ""}。`, "releaser", target === "production" ? "等 Daily 验收会话发版；紧急修复由主会话写明原因后派发布 Agent。" : "部署 main 最新提交，一次覆盖这些 PR。");
	}
	const status = active.some((item) => item.state !== "queued") ? "running" : active.length ? "queued" : failure ? "chain-failed" : "idle";
	const deployed = deployedSource(target, lastDeploy, { reader: () => receipts ?? defaultReader(), api, logs });
	return { target, status, active, lastWrite: last ? { run: last.id, conclusion: last.conclusion } : null, deployed, failure, images, undeployed, findings };
}

function formatTarget(result) {
	const deployed = result.deployed;
	const lines = [
		`${result.target}：${result.status}`,
		deployed?.sourceSha
			? `已部署：运行 ${deployed.run}，版本 ${deployed.version ?? "（无）"}，源提交 ${deployed.sourceSha}（${deployed.receipt}）`
			: `已部署：未知（${deployed?.unknown ?? "没有读取"}）`,
	];
	for (const item of result.findings) lines.push(`原因：${item.detail} 该谁处理：${item.owner}。下一步：${item.next}`);
	if (result.findings.length === 0) lines.push("没有待处理的部署事项。");
	return lines.join("\n");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	const args = process.argv.slice(2);
	const index = args.indexOf("--target");
	if (index >= 0) {
		const result = targetStatus(args[index + 1]);
		console.log(args.includes("--json") ? JSON.stringify(result, null, 2) : formatTarget(result));
	} else {
		const result = readQueue(args[0]);
		console.log(JSON.stringify(result, null, 2));
	}
}
