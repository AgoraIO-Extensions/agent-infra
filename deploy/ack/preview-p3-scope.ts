import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { p3Application, p3Deadline, p3Declaration } from "./preview-p3-sequence.ts";

const repository = "AgoraIO-Extensions/agent-infra";
const path = ".github/p3-remaining-6045.json";
const originalMerge = "152ccd2b6226143d5b08edeb0ea856c6e2fa439f";
export const p3ScopeError = "PREVIEW_P3_SCOPE_UNVERIFIED";
const invalid = p3ScopeError;
const actions = [
	"acquire", "probe", "retire-deny", "retire-recovery", "seal", "configuration", "materials",
	"reserve", "deploy", "precheck", "prepare", "publish", "apply", "pending", "model", "final",
] as const;
export type P3Action = typeof actions[number];
type Get = (path: string) => any;
const positive = (value: number) => Number.isSafeInteger(value) && value > 0;
const commit = (value: unknown) => typeof value === "string" && /^[a-f0-9]{40}$/u.test(value);
const uuid = (value: unknown) => typeof value === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(value);
const digest = (tuple: string[]) => createHash("sha256").update(JSON.stringify(tuple)).digest("hex");
const gitBlob = (bytes: Buffer) => createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");

export function p3NamespaceUidSha256(uid: string) {
	assert(uuid(uid), invalid);
	return digest(["p3", "namespace", uid]);
}

function timestamp(text: string) {
	const at = Date.parse(text);
	assert(positive(at) && new Date(at).toISOString().replace(".000Z", "Z") === text);
	return at;
}

function only(rows: any) {
	assert(Array.isArray(rows) && rows.length === 1);
	return rows[0];
}

// A later edit, deletion or re-addition cannot start another window. Only
// this addition's own merge may execute it, so no record predicts its SHA.
function reviewedAddition(get: Get, executorSha: string) {
	assert(commit(executorSha));
	const history = (file: string) => only(get(`commits?sha=${executorSha}&path=${file}&per_page=2`)).sha;
	const merge: string = history(path);
	assert(merge === executorSha && history(".github/p3-release-6045.json") === originalMerge);
	const pr = only(get(`commits/${merge}/pulls?per_page=2`));
	const reviewedHead: string = pr.head.sha;
	assert(positive(pr.number) && pr.state === "closed" && pr.merge_commit_sha === merge &&
		pr.base.ref === "main" && pr.base.repo.full_name === repository &&
		pr.head.repo.full_name === repository && commit(reviewedHead));
	const mergedAt = timestamp(pr.merged_at);
	// A later rerun must not hide a different check for this head.
	const checks = get(`commits/${reviewedHead}/check-runs?check_name=PR%20Gate&filter=all&per_page=2`);
	const gate = only(checks.check_runs);
	const completedAt = timestamp(gate.completed_at);
	assert(checks.total_count === 1 && positive(gate.id) && gate.head_sha === reviewedHead && gate.name === "PR Gate" &&
		gate.app.id === 15368 && gate.status === "completed" && gate.conclusion === "success" &&
		completedAt <= mergedAt);
	const added = only(get(`pulls/${pr.number}/files?per_page=2`));
	const blob: string = added.sha;
	assert(added.filename === path && added.status === "added" && commit(blob));
	function content(ref: string) {
		const file = get(`contents/${path}?ref=${ref}`);
		assert(file.type === "file" && file.path === path && file.encoding === "base64" && file.sha === blob);
		const encoded = file.content.replaceAll("\n", "");
		const bytes = Buffer.from(encoded, "base64");
		assert(bytes.toString("base64") === encoded && gitBlob(bytes) === blob);
		return bytes;
	}
	const bytes = content(reviewedHead);
	assert(bytes.equals(content(executorSha)));
	// Public provenance only. Each executor instance must verify its own
	// original before comparing this identifier across the existing handoff.
	const reviewId = digest([repository, path, String(pr.number), reviewedHead, String(gate.id),
		String(completedAt), merge, String(mergedAt), blob]);
	return { merge, blob, reviewedHead, mergedAt, reviewId, bytes };
}

// The local submitter supplies its original synchronous repository GET and
// compares the native dispatch and prepared UID privately. A historical read
// uses the original intent's time and head, never authority for a new write.
export function readReviewedP3Scope(get: Get, executorSha: string, action: P3Action, now: number) {
	try {
		const first = actions.indexOf(action);
		assert(first >= 0 && positive(now));
		const { merge, blob, reviewedHead, mergedAt, reviewId, bytes } = reviewedAddition(get, executorSha);
		const record = JSON.parse(bytes.toString("utf8"));
		const { bindingSha256, namespaceUidSha256, installationSha256, configurationVersion, materialVersion,
			start: requestedStart, expiresAt, closeoutMs } = record;
		assert([bindingSha256, namespaceUidSha256, installationSha256].every(value =>
			typeof value === "string" && /^[a-f0-9]{64}$/u.test(value)) &&
			uuid(configurationVersion) && uuid(materialVersion) && positive(requestedStart) && requestedStart >= p3Deadline &&
			positive(expiresAt) && positive(closeoutMs));
		const workMs = Object.fromEntries(actions.map(name => [name, record.workMs[name]]));
		const expected = {
			purpose: "6045-p3-remaining-install", repository, workflow: ".github/workflows/deploy-preview.yml",
			ref: "refs/heads/main", slot: "p3", namespace: "agent-infra-preview-p3", compute: { agent: "eci", session: "eci" },
			originalMerge, prepared: { run: 51381248649, attempt: 1 }, sourceSha: p3Application, browserDeclarationSha256: p3Declaration,
			bindingSha256, namespaceUidSha256, installationSha256, configurationVersion, materialVersion,
			start: requestedStart, expiresAt, closeoutMs, workMs,
		};
		assert(bytes.equals(Buffer.from(JSON.stringify(expected, null, 2) + "\n")));
		// Each value covers the entire reviewed step (including all nodes).
		// Reserve the current step, its successors and exactly one closeout.
		const start = Math.max(mergedAt, requestedStart);
		const budget = (index: number) => actions.slice(index).reduce((ms, name) => ms + workMs[name], closeoutMs);
		assert(Object.values(workMs).every(positive) && start < expiresAt - budget(0));
		const deadline = expiresAt - budget(first);
		const applyDeadline = expiresAt - budget(actions.indexOf("apply"));
		assert(start <= now && now < deadline);
		return Object.freeze({ action, merge, blob, reviewedHead, reviewId, executorSha, sourceSha: p3Application, bindingSha256,
			namespaceUidSha256, installationSha256, configurationVersion, materialVersion, start, expiresAt, closeoutMs, deadline, applyDeadline });
	} catch { throw new Error(invalid); }
}

const current = new WeakSet<object>();

// Protected jobs have the verified executor tree but not necessarily Git
// history. No caller-selected origin, credential, redirect or retry.
export function currentP3Scope(executorSha: string, action: P3Action) {
	try {
		const tree = readFileSync(new URL("../../" + path, import.meta.url));
		const end = performance.now() + 20_000;
		const get: Get = route => {
			const timeout = Math.min(5000, Math.floor(end - performance.now()));
			assert(timeout > 0);
			const output = execFileSync("/usr/bin/curl", ["-q", "--fail", "--silent", "--proto", "=https", "--tlsv1.2",
				"--write-out", "\n%{http_code}", `https://api.github.com/repos/${repository}/${route}`], {
				env: {}, timeout, killSignal: "SIGKILL", encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 512 * 1024,
			});
			assert(output.endsWith("\n200") && performance.now() < end);
			return JSON.parse(output.slice(0, -4));
		};
		const scope = readReviewedP3Scope(get, executorSha, action, Date.now());
		assert(gitBlob(tree) === scope.blob);
		const branch = get("branches/main");
		assert(branch.name === "main" && branch.protected === true && branch.commit.sha === executorSha);
		const now = Date.now();
		assert(now >= scope.start && now < scope.deadline);
		current.add(scope);
		return scope;
	} catch { throw new Error(invalid); }
}

export type P3Scope = ReturnType<typeof currentP3Scope>;

// Only the fixed production transport can open a window. A comparison with a
// historical intent, a copied object or an earlier upper bound cannot do so.
export function reviewedP3Window(scope: P3Scope, until = scope.deadline) {
	// Neither the pending nor the final render can renew Apply's original cap.
	const deadline = Math.min(scope.deadline, scope.applyDeadline, until);
	const check = () => {
		const now = Date.now();
		assert(current.has(scope) && Number.isSafeInteger(deadline) && now >= scope.start && now < deadline, invalid);
	};
	check();
	return Object.freeze({ deadline, check, reviewId: scope.reviewId });
}

export function checkP3Installation(scope: P3Scope, clusterUid: string, namespaceUid: string, installationId: string) {
	assert(uuid(clusterUid) && uuid(installationId) && p3NamespaceUidSha256(namespaceUid) === scope.namespaceUidSha256 &&
		digest(["p3", clusterUid, namespaceUid, installationId]) === scope.installationSha256, invalid);
}
