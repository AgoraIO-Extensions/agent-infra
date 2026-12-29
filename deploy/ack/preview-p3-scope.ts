import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { isAbsolute, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { isAsyncFunction } from "node:util/types";
import { p3Application, p3Deadline, p3Declaration } from "./preview-p3-sequence.ts";

const repository = "AgoraIO-Extensions/agent-infra";
const api = `https://api.github.com/repos/${repository}`;
const path = ".github/p3-remaining-6045.json";
export const interruptedPath = ".github/p3-measurement-6045.json";
export const measurementPath = ".github/p3-next-measurement-6045.json";
export const firstSubmitPath = ".github/p3-first-submit-6045.json";
// Historical #6181. A hosted checkout has its squash in the main chain;
// it need not have the (different) original PR commit. This tree, PR and
// Gate identify the sealed measurement, never a new dispatch.
const measured = Object.freeze({
	pr: 6181, base: "d9398cdebe9604dd261b4523387702c3802538e9",
	reviewedHead: "f1fcbb61aae8f1501b0be1d455b3d65b2935df82",
	merge: "0a905be3136871a78e735b236cd98471e159cca1",
	tree: "2f9126a31da9f0e6c9416b6d3e33a98b91091d52",
	gateId: 162067441387, completedAt: Date.parse("2026-12-28T22:00:31Z"), mergedAt: Date.parse("2026-12-28T22:06:41Z"),
});
const reservation = Object.freeze({ purpose: "6045-p3-first-submit", measurement: measured.merge,
	reservedAt: 1798500626183, evidence: 8167967873 });
const authorization = Buffer.from(JSON.stringify(reservation, null, 2) + "\n");
// Only this delivery may change software alongside the single addition.
// Exact paths and change types on both sides, no glob for tests or docs.
const submitFiles = [
	firstSubmitPath,
	"deploy/ack/preview-configuration-package.ts",
	"deploy/ack/preview-deployment-inputs.ts",
	"deploy/ack/preview-initial-evidence.ts",
	"deploy/ack/preview-p3-history.ts",
	"deploy/ack/preview-p3-post-install.ts",
	"deploy/ack/preview-p3-scope.ts",
	"scripts/dev-agents/p3-caller.mjs",
	"scripts/dev-agents/p3-release.mjs",
	"tests/dev-agents-p3-release.test.mjs",
	"tests/preview-p3-scope.test.mjs",
	"tests/support/p3-executor-history.mjs",
	"tests/support/p3-reviewed-consumer.mjs",
	"tests/support/p3-reviewed-scope.mjs",
];
// Immutable public history. Neither stopped executor can authorize a step;
// only the first one is the origin of the registered acquisition.
const creation = Object.freeze({
	pr: 6167, base: "595b341e1ad18e21d1752b3e4149845ef08d5f4e",
	reviewedHead: "50aa71a306f70f43982cc0074c6065dd91a4a470",
	merge: "ab3a15ee036bf95ee82814da3afae2d7a6ff5776",
	gateId: 161706946087, completedAt: Date.parse("2026-12-28T11:50:08Z"), mergedAt: Date.parse("2026-12-28T11:51:35Z"),
});
const interruption = Object.freeze({
	pr: 6176, base: "c5df01699ba08283a139e134269d6018ad788b14",
	reviewedHead: "a119c4b9703a28d59868dc74d56c93c9c0d768cd",
	merge: "19d91011833e2f08cbbae62ce8d0c294b554a84e",
	gateId: 161956338268, completedAt: Date.parse("2026-12-28T18:50:35Z"), mergedAt: Date.parse("2026-12-28T18:55:17Z"),
});
const postInstallPath = ".github/p3-post-install-6045-ordinary.json";
const pairPaths = {
	codex: ".github/p3-post-install-6045-pair-codex.json",
	claude: ".github/p3-post-install-6045-pair-claude.json",
	pi: ".github/p3-post-install-6045-pair-pi.json",
	opencode: ".github/p3-post-install-6045-pair-opencode.json",
} as const;
type PairProvider = keyof typeof pairPaths;
type PostInstallPath = typeof postInstallPath | (typeof pairPaths)[PairProvider];
const originalPath = ".github/p3-release-6045.json";
const originalMerge = "152ccd2b6226143d5b08edeb0ea856c6e2fa439f";
export const p3ScopeError = "PREVIEW_P3_SCOPE_UNVERIFIED";
const invalid = p3ScopeError;
const actions = [
	"acquire", "probe", "retire-deny", "retire-recovery", "seal", "configuration", "materials",
	"reserve", "deploy", "precheck", "prepare", "publish", "apply", "pending", "model", "final",
] as const;
export type P3Action = typeof actions[number];
type Get = (path: string) => any;
type Addition = { blob: string; bytes: Buffer; previous?: Buffer; interrupted?: Buffer; firstSubmit?: string };
type VerifyLocal = (base: unknown, head: string, pr: number, mergedAt: number) => Addition;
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

// The chart and the probe's scope must use the same local object store.
// In particular, a promisor remote must never turn a read into a fetch.
export const probeGitEnvironment = Object.freeze({
	PATH: "/usr/bin:/bin", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
	GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "", GIT_GRAFT_FILE: "/dev/null",
	GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0",
});

function localRoot(executorSha: string, end: number, executor: boolean) {
	const root = join(import.meta.dirname, "../..");
	const git = (...args: string[]) => {
		const timeout = Math.floor(end - performance.now());
		assert(timeout > 0);
		return execFileSync("git", ["--no-replace-objects", "-C", root, "-c", "core.commitGraph=false", "-c", "core.fsmonitor=false", ...args], {
			env: probeGitEnvironment, timeout, killSignal: "SIGKILL", maxBuffer: 512 * 1024, stdio: ["ignore", "pipe", "ignore"],
		});
	};
	const text = (...args: string[]) => git(...args).toString();
	const checkHead = () => assert(commit(executorSha) && text("rev-parse", "--show-toplevel", "--is-shallow-repository", "HEAD") ===
		`${root}\nfalse\n${executorSha}\n`);
	checkHead();
	const common = text("rev-parse", "--path-format=absolute", "--git-common-dir").trimEnd();
	assert(isAbsolute(common));
	// The hydrated executor must own its objects even after the supplier exits.
	if (executor) assert(!lstatSync(join(common, "objects/info/alternates"), { throwIfNoEntry: false }));
	assert(!lstatSync(join(common, "info/grafts"), { throwIfNoEntry: false }) &&
		!text("for-each-ref", "--count=1", "refs/replace/") && !text("status", "--porcelain", "--untracked-files=all"));
	// Two hits disprove uniqueness. With one hit, traverse to the roots,
	// including merged side histories, on both sides of the squash.
	const history = (head: string, file: string) => {
		const changes = text("rev-list", "--full-history", "--max-count=2", head, "--", file);
		assert(/^[a-f0-9]{40}\n$/u.test(changes));
		return changes.slice(0, -1);
	};
	return { git, text, history, checkHead };
}

function localAddition({ git, text, history }: ReturnType<typeof localRoot>, merge: string, bytes: Buffer,
	file: typeof path | typeof measurementPath | PostInstallPath = path) {
	const parent = text("rev-parse", merge + "^@").trim();
	assert(commit(parent) && text("cat-file", "-t", parent) === "commit\n");
	const original = text("ls-tree", "-z", originalMerge, "--", originalPath);
	assert(original.startsWith("100644 blob ") && original === text("ls-tree", "-z", parent, "--", originalPath) &&
		text("cat-file", "-t", originalMerge + ":" + originalPath) === "blob\n");
	const blob = gitBlob(bytes);
	const prior = file === measurementPath ? historicalFiles() : undefined;
	const first = prior && parent === measured.merge;
	if (prior) {
		for (const [origin, name, contents] of [
			[creation, path, prior.previous], [interruption, interruptedPath, prior.interrupted],
		] as const) {
			assert(text("rev-parse", origin.merge + "^@") === origin.base + "\n" &&
				text("ls-tree", "-z", origin.merge, "--", name) === `100644 blob ${gitBlob(contents)}\t${name}\0` &&
				git("cat-file", "blob", origin.merge + ":" + name).equals(contents));
		}
	}
	if (first) {
		assert(text("rev-parse", measured.merge + "^@", measured.merge + "^{tree}") === measured.base + "\n" + measured.tree + "\n" &&
			git("cat-file", "blob", measured.merge + ":" + measurementPath).equals(bytes) &&
			git("cat-file", "blob", merge + ":" + firstSubmitPath).equals(authorization));
	}
	const singleAddition = (head: string) => {
		assert(text("cat-file", "-t", head) === "commit\n");
		assert(history(head, file) === (first ? measured.merge : head) && history(head, originalPath) === originalMerge);
		if (prior) assert(history(head, path) === creation.merge && history(head, interruptedPath) === interruption.merge &&
			text("rev-parse", head + "^@") === parent + "\n" && text("ls-tree", "-z", head, "--", path, interruptedPath) ===
			text("ls-tree", "-z", interruption.merge, "--", path, interruptedPath));
		if (first) {
			assert(history(head, firstSubmitPath) === head &&
				text("rev-parse", head + "^{tree}") === text("rev-parse", merge + "^{tree}"));
			const raw = text("diff-tree", "-r", "--no-commit-id", "--no-renames", "--no-ext-diff", "--no-textconv",
				"--ignore-submodules=none", "--raw", "--no-abbrev", "-z", parent, head, "--").split("\0");
			assert(raw.pop() === "" && raw.length === submitFiles.length * 2);
			for (const [i, name] of submitFiles.entries()) {
				assert(raw[2 * i + 1] === name && (name === firstSubmitPath
					? raw[2 * i] === ":000000 100644 " + "0".repeat(40) + " " + gitBlob(authorization) + " A"
					: /^:100644 100644 [a-f0-9]{40} [a-f0-9]{40} M$/u.test(raw[2 * i]!)));
			}
			return;
		}
		assert(text("diff-tree", "-r", "--no-commit-id", "--no-renames", "--no-ext-diff", "--no-textconv",
			"--ignore-submodules=none", "--raw", "--no-abbrev", "-z", parent, head, "--") ===
			`:000000 100644 ${"0".repeat(40)} ${blob} A\0${file}\0`);
	};
	singleAddition(merge);
	assert(git("cat-file", "blob", blob).equals(bytes));
	// The live PR supplies both anchors. A squash checkout need not contain
	// the reviewed head. Its absence must stop this command, never fetch it.
	return (base: unknown, head: string) => {
		assert(base === parent);
		singleAddition(head);
		assert(text("merge-base", "--all", head, merge) === parent + "\n");
		return { blob, bytes, ...prior, ...(first && { firstSubmit: gitBlob(authorization) }) };
	};
}

const localFile = (file: string) => new URL("../../" + file, import.meta.url);
const present = (file: string) => !!lstatSync(localFile(file), { throwIfNoEntry: false });

function historicalFiles() {
	return { previous: readFileSync(localFile(path)), interrupted: readFileSync(localFile(interruptedPath)) };
}

// A retired or unreadable measurement must not reselect the creation path.
// Keep checking the original intake protocol on trees predating both files.
function checkoutAddition() {
	if (!present(measurementPath)) {
		assert(!present(interruptedPath));
		return { file: path, bytes: readFileSync(localFile(path)) } as const;
	}
	assert(present(interruptedPath));
	return { file: measurementPath, bytes: readFileSync(localFile(measurementPath)), ...historicalFiles() } as const;
}

export function hasReviewedMeasurement() {
	return present(interruptedPath) || present(measurementPath);
}

export function localMeasurementScope(action: "configuration" | "materials") {
	const head = execFileSync("git", ["--no-replace-objects", "-C", join(import.meta.dirname, "../.."), "rev-parse", "--verify", "HEAD"], {
		env: probeGitEnvironment, encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "ignore"],
	}).trimEnd();
	const scope = currentP3Scope(head, action);
	assert(scope.creation && scope.interruption, invalid);
	return scope;
}

function publicContent(get: Get, file: string, ref: string, blob?: string) {
	const content = get(`contents/${file}?ref=${ref}`);
	assert(content.type === "file" && content.path === file && content.encoding === "base64" &&
		(blob === undefined || content.sha === blob));
	const encoded = content.content.replaceAll("\n", "");
	const bytes = Buffer.from(encoded, "base64");
	assert(bytes.toString("base64") === encoded && gitBlob(bytes) === content.sha);
	return bytes;
}

function publicFiles(get: Get, number: number, reviewedHead: string, executorSha: string) {
	const added = only(get(`pulls/${number}/files?per_page=2`));
	const blob: string = added.sha;
	assert(added.filename === path && added.status === "added" && commit(blob));
	const bytes = publicContent(get, path, reviewedHead, blob);
	assert(bytes.equals(publicContent(get, path, executorSha, blob)));
	return { blob, bytes };
}

function publicMeasurement(get: Get, merge: string, base: string, head: string): Addition {
	const stopped = only(get(`commits?sha=${merge}&path=${interruptedPath}&per_page=2`));
	assert(stopped.sha === interruption.merge && only(stopped.parents).sha === interruption.base);
	const addition = only(get(`commits?sha=${merge}&path=${measurementPath}&per_page=2`));
	const reviewed = get(`commits/${head}`);
	const file = only(reviewed.files);
	assert(commit(base) && base !== head && head !== merge && base !== merge &&
		addition.sha === merge && only(addition.parents).sha === base &&
		reviewed.sha === head && only(reviewed.parents).sha === base &&
		commit(reviewed.commit.tree.sha) && addition.commit.tree.sha === reviewed.commit.tree.sha &&
		file.filename === measurementPath && file.status === "added" && commit(file.sha));
	return { bytes: publicContent(get, measurementPath, head, file.sha), blob: file.sha,
		previous: publicContent(get, path, creation.merge), interrupted: publicContent(get, interruptedPath, interruption.merge) };
}

// Restore the measured origin from the original tree. The new review must
// have the exact same parent and tree on both sides of the squash, and
// the addition must occur exactly once in the history of this execution.
function publicSubmission(get: Get, merge: string, head: string): Addition {
	const history = (file: string) => only(get(`commits?sha=${merge}&path=${file}&per_page=2`));
	const stopped = history(interruptedPath);
	const original = history(measurementPath);
	assert(stopped.sha === interruption.merge && only(stopped.parents).sha === interruption.base &&
		original.sha === measured.merge && only(original.parents).sha === measured.base && original.commit.tree.sha === measured.tree);
	const addition = history(firstSubmitPath);
	const reviewed = get(`commits/${head}`);
	assert(head !== merge && addition.sha === merge && reviewed.sha === head &&
		only(addition.parents).sha === measured.merge && only(reviewed.parents).sha === measured.merge &&
		commit(reviewed.commit.tree.sha) && reviewed.commit.tree.sha === addition.commit.tree.sha &&
		Array.isArray(reviewed.files) && reviewed.files.length === submitFiles.length);
	for (const name of submitFiles) {
		const file = only(reviewed.files.filter((entry: any) => entry.filename === name));
		assert(commit(file.sha) && !Object.hasOwn(file, "previous_filename") && (name === firstSubmitPath
			? file.status === "added" && file.sha === gitBlob(authorization)
			: file.status === "modified"));
	}
	assert(publicContent(get, firstSubmitPath, head).equals(authorization));
	const bytes = publicContent(get, measurementPath, measured.merge);
	return { bytes, blob: gitBlob(bytes), firstSubmit: gitBlob(authorization),
		previous: publicContent(get, path, creation.merge), interrupted: publicContent(get, interruptedPath, interruption.merge) };
}

function checkedReview(get: Get, merge: string, verifyLocal?: VerifyLocal) {
	const pr = only(get(`commits/${merge}/pulls?per_page=2`));
	const reviewedHead: string = pr.head.sha;
	assert(positive(pr.number) && pr.state === "closed" && pr.merge_commit_sha === merge &&
		pr.base.ref === "main" && pr.base.repo.full_name === repository &&
		pr.head.repo.full_name === repository && commit(reviewedHead));
	const mergedAt = timestamp(pr.merged_at);
	const local = verifyLocal?.(pr.base.sha, reviewedHead, pr.number, mergedAt);
	if (verifyLocal) assert(local);
	// A later rerun must not hide a different check for this head.
	const checks = get(`commits/${reviewedHead}/check-runs?check_name=PR%20Gate&filter=all&per_page=2`);
	const gate = only(checks.check_runs);
	const completedAt = timestamp(gate.completed_at);
	assert(checks.total_count === 1 && positive(gate.id) && gate.head_sha === reviewedHead && gate.name === "PR Gate" &&
		gate.app.id === 15368 && gate.status === "completed" && gate.conclusion === "success" &&
		completedAt <= mergedAt);
	return { pr, reviewedHead, mergedAt, local, gate, completedAt };
}

// A later edit, deletion or re-addition cannot start another window. Only
// this addition's own merge may execute it, so no record predicts its SHA.
function reviewedAddition(get: Get, executorSha: string, action: P3Action, verifyLocal?: VerifyLocal) {
	assert(commit(executorSha) && executorSha !== creation.merge && executorSha !== interruption.merge);
	const merge = executorSha;
	// Intake retains the original public histories and file reads even
	// when the publisher also has the full local object store.
	const publicProof = !verifyLocal || action === "acquire";
	let isMeasurement = false;
	if (publicProof) {
		const history = (file: string) => only(get(`commits?sha=${executorSha}&path=${file}&per_page=2`)).sha;
		const prior = history(path);
		isMeasurement = prior !== merge;
		assert((!isMeasurement || (prior === creation.merge && action !== "acquire")) && history(originalPath) === originalMerge);
	}
	const { pr, reviewedHead, mergedAt, local, gate, completedAt } = checkedReview(get, merge, verifyLocal);
	const first = pr.base.sha === measured.merge;
	const addition: Addition = !publicProof ? local! : first
		? publicSubmission(get, merge, reviewedHead) : isMeasurement
			? publicMeasurement(get, merge, pr.base.sha, reviewedHead) : publicFiles(get, pr.number, reviewedHead, executorSha);
	const { blob, bytes, previous, interrupted, firstSubmit } = addition;
	assert(!!firstSubmit === first);
	if (first) assert((!publicProof || isMeasurement) && previous && interrupted && actions.indexOf(action) >= actions.indexOf("deploy") &&
		mergedAt >= reservation.reservedAt && completedAt >= reservation.reservedAt &&
		pr.number > measured.pr && gate.id !== measured.gateId &&
		![merge, reviewedHead].some(id => id === measured.merge || id === measured.reviewedHead));
	if (local && publicProof) assert(local.blob === blob && local.bytes.equals(bytes));
	if (previous) {
		assert(interrupted && pr.number !== 6175 && completedAt >= interruption.mergedAt);
		for (const retired of [creation, interruption]) assert(pr.number !== retired.pr &&
			![merge, reviewedHead].some(sha => sha === retired.reviewedHead || sha === retired.merge) && gate.id !== retired.gateId);
		if (gate.pull_requests?.length) {
			const link = only(gate.pull_requests);
			assert(link.number === pr.number && link.url === `${api}/pulls/${pr.number}` && link.head.sha === reviewedHead &&
				link.base.ref === "main" && link.base.sha === pr.base.sha);
		}
	}
	// Public provenance only. Each executor instance must verify its own
	// original before comparing this identifier across the existing handoff.
	const reviewId = digest([repository, firstSubmit ? firstSubmitPath : previous ? measurementPath : path,
		String(pr.number), reviewedHead, String(gate.id), String(completedAt), merge, String(mergedAt), firstSubmit ?? blob]);
	return { merge, blob, reviewedHead, mergedAt, reviewId, bytes, previous, interrupted, firstSubmit, prNumber: pr.number as number };
}

// The local submitter supplies its original synchronous repository GET and
// compares the native dispatch and prepared UID privately. A historical read
// uses the original intent's time and head, never authority for a new write.
export function readReviewedP3Scope(get: Get, executorSha: string, action: P3Action, now: number) {
	return readScope(get, executorSha, action, now).scope;
}

// Distinguish finishing within the permit from starting the last send before
// Apply's fixed upper bound. The latter covers work up to (not including)
// final. It never adds a second closeout or moves the bound sent to Helm.
function checkSchedule(scope: { start: number; deadline: number; applyDeadline: number }, beforeFinal: number,
	now: number, until = scope.applyDeadline) {
	assert(positive(until) && now >= scope.start && now < scope.deadline &&
		now < Math.min(scope.applyDeadline, until) - beforeFinal, invalid);
}

function remaining(bytes: Buffer) {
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
	return expected;
}

function retiredReview(anchor: typeof creation | typeof interruption | typeof measured, file: string, contents: Buffer) {
	const blob = gitBlob(contents);
	const reviewId = digest([repository, file, String(anchor.pr), anchor.reviewedHead, String(anchor.gateId),
		String(anchor.completedAt), anchor.merge, String(anchor.mergedAt), blob]);
	return Object.freeze({ executorSha: anchor.merge, reviewId, blob });
}

function scopeTerms(bytes: Buffer, first: number, mergedAt: number, previous?: Buffer, interrupted?: Buffer) {
	const record = remaining(previous ?? bytes);
	const { bindingSha256, namespaceUidSha256, installationSha256, configurationVersion, materialVersion,
		workMs, closeoutMs } = record;
	let { start: requestedStart, expiresAt } = record;
	type History = ReturnType<typeof retiredReview> & { start: number; expiresAt: number };
	let historical: History | undefined;
	let stopped: History | undefined;
	if (previous) {
		assert(interrupted);
		const { start, expiresAt: end } = JSON.parse(bytes.toString("utf8"));
		// The acquisition was consumed. Only the remaining fifteen allocations
		// are reviewed, without a new binding, clock credit or sub-allocation.
		const { acquire: _used, ...steps } = workMs;
		const past = JSON.parse(interrupted.toString("utf8"));
		const prior = { purpose: "6045-p3-initial-measurement", creation, prepared: record.prepared,
			start: past.start, expiresAt: past.expiresAt, closeoutMs, workMs: steps };
		assert(positive(past.start) && positive(past.expiresAt) && Math.max(interruption.mergedAt, past.start) < past.expiresAt &&
			past.expiresAt - past.start <= 86_400_000 && interrupted.equals(Buffer.from(JSON.stringify(prior, null, 2) + "\n")));
		stopped = Object.freeze({ ...retiredReview(interruption, interruptedPath, interrupted),
			start: Math.max(interruption.mergedAt, past.start), expiresAt: past.expiresAt });
		const next = { purpose: "6045-p3-next-measurement", creation, interruption, prepared: record.prepared,
			start, expiresAt: end, closeoutMs, workMs: steps };
		// The old calendar is historical, not an authority or a waiting period.
		// Only the new merge can run. Before render the original holders must
		// independently establish retirement and the exclusive group fence.
		assert(first > 0 && positive(start) && positive(end) && end > start &&
			end - start <= 86_400_000 && bytes.equals(Buffer.from(JSON.stringify(next, null, 2) + "\n")));
		historical = Object.freeze({ ...retiredReview(creation, path, previous), start: Math.max(creation.mergedAt, requestedStart), expiresAt });
		assert(historical.start < expiresAt && historical.start <= interruption.mergedAt &&
			(!mergedAt || mergedAt > interruption.mergedAt));
		requestedStart = start;
		expiresAt = end;
	}
	// Each value covers the entire reviewed step (including all nodes).
	// Reserve the current step, its successors and exactly one closeout.
	const start = Math.max(mergedAt, requestedStart);
	const lead = (index: number) => actions.slice(index, -1).reduce((ms, name) => ms + workMs[name], 0);
	const finalStart = expiresAt - closeoutMs - workMs.final;
	const applyDeadline = finalStart - lead(actions.indexOf("apply"));
	assert(Object.values(workMs).every(positive) && start < applyDeadline - lead(previous ? 1 : 0));
	// Both policy changes run inside the per-node probe loop. Neither
	// command proves that the other nodes are finished. At admission the
	// publisher cannot authenticate a completed all-node set, and no
	// reviewed fraction exists for a single node or a single sample.
	const interleaved = actions[first] === "retire-deny" || actions[first] === "retire-recovery";
	const beforeFinal = lead(interleaved ? actions.indexOf("probe") : first);
	const deadline = finalStart - beforeFinal;
	return { beforeFinal, terms: { bindingSha256, namespaceUidSha256, installationSha256, configurationVersion, materialVersion,
		start, expiresAt, closeoutMs, deadline, applyDeadline, ...(historical && { creation: historical, interruption: stopped, requestedStart }) } };
}

// A later stage uses the same authenticated object and the same absolute
// suffix as the admission check. Only the two protected continuations
// below can defer that check until they have verified their originals.
function readScope(get: Get, executorSha: string, action: P3Action, now: number, verifyLocal?: VerifyLocal,
	continuation?: "prepare" | "model") {
	try {
		const first = actions.indexOf(action);
		assert(first >= 0 && positive(now));
		const { merge, blob, reviewedHead, mergedAt, reviewId, bytes, previous, interrupted, firstSubmit, prNumber } =
			reviewedAddition(get, executorSha, action, verifyLocal);
		const { terms, beforeFinal } = scopeTerms(bytes, first, firstSubmit ? measured.mergedAt : mergedAt, previous, interrupted);
		const measurement = firstSubmit ? Object.freeze({ ...retiredReview(measured, measurementPath, bytes),
			reservedAt: reservation.reservedAt, start: terms.start }) : undefined;
		if (measurement) {
			assert(terms.start <= reservation.reservedAt && first >= actions.indexOf("deploy") && terms.interruption);
			const initial = scopeTerms(bytes, actions.indexOf("reserve"), measured.mergedAt, previous, interrupted);
			checkSchedule(initial.terms, initial.beforeFinal, reservation.reservedAt);
		}
		const scope = Object.freeze({ action, merge, blob: firstSubmit ?? blob, reviewedHead, reviewId, executorSha,
			sourceSha: p3Application, ...terms, start: Math.max(terms.start, mergedAt),
			...(measurement && { measurement, submissionPr: prNumber }) });
		if (continuation) assert(action === continuation);
		else checkSchedule(scope, beforeFinal, now);
		return { scope, beforeFinal, bytes };
	} catch { throw new Error(invalid); }
}

// Bind even shallow hosted checkouts to the exact old blob authenticated
// at the fixed creation merge, in addition to the current reviewed file.
function verifyCheckout(addition: ReturnType<typeof checkoutAddition>, scope: P3Scope) {
	if (scope.measurement) assert(readFileSync(localFile(firstSubmitPath)).equals(authorization) &&
		gitBlob(authorization) === scope.blob);
	assert(gitBlob(addition.bytes) === (scope.measurement?.blob ?? scope.blob) &&
		(addition.previous ? gitBlob(addition.previous) === scope.creation?.blob &&
				gitBlob(addition.interrupted) === scope.interruption?.blob : !scope.creation && !scope.interruption));
}

// Freeze and Resolve run separately. The parent verifies each source,
// dispatch and uploaded receipt before it can advance to the next check.
// A different reviewed allocation has no proven subdivisions.
export function reviewedPrepareClock(executorSha: string, version: string, review: string, until: number) {
	try {
		const start = Date.now();
		const { get, checkMain } = publicReader(performance.now() + 20_000);
		const { scope, beforeFinal, bytes } = readScope(get, executorSha, "prepare", start, undefined, "prepare");
		const addition = checkoutAddition();
		verifyCheckout(addition, scope);
		assert(addition.bytes.equals(bytes) &&
			scope.configurationVersion === version && scope.reviewId === review);
		checkMain(executorSha);
		const allocated = JSON.parse(bytes.toString()).workMs.prepare === 600 * 60_000;
		const check = (minutes: number, time: number) => {
			const done = allocated ? minutes * 60_000 : 0;
			checkSchedule({ ...scope, deadline: scope.deadline + done }, beforeFinal - done, time, until);
		};
		const entry = (minutes: number) => {
			check(minutes, start);
			check(minutes, Date.now());
		};
		return Object.freeze({
			freeze: () => entry(0),
			dispatch: () => check(10, Date.now()),
			freezeOutput: () => check(39, Date.now()),
			resolve: () => entry(45),
			resolveOutput: () => check(350, Date.now()),
		});
	} catch { throw new Error(invalid); }
}

// Each archive job starts with a verified index but no reviewed head. Use
// only that job's PR response, time budget and independently supplied pack.
function archiveAddition(executorSha: string, action: "precheck" | "publish" | "apply",
	addition: ReturnType<typeof checkoutAddition>, start: number, end: number): VerifyLocal {
	const { file, bytes, previous, interrupted } = addition;
	return (base, head, pr, mergedAt) => {
		assert(commit(base) && base !== head && base !== executorSha && head !== executorSha);
		const first = base === measured.merge;
		const { terms, beforeFinal } = scopeTerms(bytes, actions.indexOf(action), first ? measured.mergedAt : mergedAt, previous, interrupted);
		assert(start >= mergedAt);
		checkSchedule(terms, beforeFinal, start);
		checkSchedule(terms, beforeFinal, Date.now());
		assert(performance.now() < end);
		const { supplyApplyHistory } = createRequire(import.meta.url)("./preview-p3-history.ts");
		assert(typeof supplyApplyHistory === "function" && !isAsyncFunction(supplyApplyHistory) && performance.now() < end);
		checkSchedule(terms, beforeFinal, Date.now());
		assert(supplyApplyHistory(executorSha, head, pr, end, first) === undefined && performance.now() < end);
		checkSchedule(terms, beforeFinal, Date.now());
		return localAddition(localRoot(executorSha, end, true), executorSha, bytes, file)(base, head);
	};
}

const current = new WeakMap<object, { remaining: number; beforeFinal: number; checkCaller?: () => void; taskDeadline?: number }>();
const liveReads = 3; // Associated PR, all matching gates, protected main.
const probeReads = liveReads + 1; // The original publisher's own identity.
const publisherActions = ["acquire", "probe", "retire-deny", "retire-recovery", "seal"];

export function checkPublisherRoot(executorSha: string, end: number) {
	localRoot(executorSha, end, false);
}

type PublisherBalance = { limit: number; left: number };
type PublisherReads = {
	identity: () => PublisherBalance;
	get: (route: string) => PublisherBalance & { value: unknown };
};

// Called inside the publisher process. Like readReviewedP3Scope, a read
// through this function never opens a window in the calling process.
export function readPublisherP3Scope(reader: PublisherReads, executorSha: string, action: P3Action,
	caller: { bindingSha256: string; start: number; expiresAt: number | null }, end: number) {
	assert(publisherActions.includes(action));
	const start = Date.now();
	const root = localRoot(executorSha, end, false);
	const { bytes, previous, interrupted, file } = checkoutAddition();
	const { terms, beforeFinal } = scopeTerms(bytes, actions.indexOf(action), 0, previous, interrupted);
	assert(terms.bindingSha256 === caller.bindingSha256);
	const taskDeadline = Math.min(terms.expiresAt, caller.expiresAt ?? terms.expiresAt) - (terms.expiresAt - terms.deadline);
	const check = () => {
		const now = Date.now();
		checkSchedule(terms, beforeFinal, now);
		assert(now < taskDeadline && performance.now() < end);
	};
	check();
	const local = localAddition(root, executorSha, bytes, file);
	const acquire = action === "acquire";
	const reads = acquire ? 1 + 8 : probeReads;
	// Before placement only one node is certain. Even that requires render,
	// four probes, two retirements, assembly and sealing. Zero is invalid.
	const following = acquire ? (3 + 6) * probeReads : 0;
	let count = 0;
	let cap = 0;
	let remaining = -1;
	const charge = ({ limit, left }: PublisherBalance) => {
		if (!count) cap = limit;
		assert(positive(limit) && limit === cap && Number.isSafeInteger(left) && left >= 0 && left < cap);
		// Only actual response headers can lower the allowance. Never take
		// credit for a reset or count this GET twice.
		remaining = count === 0 ? left : Math.min(remaining - 1, left);
		count++;
		assert(remaining >= reads - count + following);
	};
	check();
	charge(reader.identity());
	const read: Get = (route) => {
		check();
		const response = reader.get(route);
		charge(response);
		return response.value;
	};
	const { scope } = readScope(read, executorSha, action, start, local);
	assert(scope.blob === gitBlob(bytes) && scope.start >= caller.start);
	const branch = read("branches/main");
	assert(count === reads && branch.name === "main" && branch.protected === true && branch.commit.sha === executorSha);
	root.checkHead();
	check();
	return { scope, taskDeadline, remaining };
}

// Keep the account, native assignment, historical intents, response bodies
// and all GitHub access inside the original local release program. No command
// includes a route, credential, caller-selected root or alternative identity.
function publisherScope(executorSha: string, action: P3Action, end: number) {
	const root = join(import.meta.dirname, "../..");
	const script = join(root, "scripts/dev-agents/p3-release.mjs");
	const run = (mode: "probe-review" | "probe-current", stop: number) => {
		const timeout = Math.floor(stop - performance.now());
		assert(commit(executorSha) && timeout > 0 && process.cwd() === root &&
			!process.env.GITHUB_ACTIONS && !process.env.GITHUB_WORKFLOW_REF && !process.env.KUBERNETES_SERVICE_HOST);
		const { HOME, CODEX_THREAD_ID, ORCA_AGENT_SESSION_ID, ORCA_TERMINAL_HANDLE, ORCA_STRUCTURED_SESSION } = process.env;
		return execFileSync(process.execPath, [script, mode, action, executorSha], {
			cwd: root, env: { HOME, CODEX_THREAD_ID, ORCA_AGENT_SESSION_ID, ORCA_TERMINAL_HANDLE, ORCA_STRUCTURED_SESSION },
			timeout, killSignal: "SIGKILL", encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 4096,
		});
	};
	const result = JSON.parse(run("probe-review", end));
	const scope: ReturnType<typeof readReviewedP3Scope> = Object.freeze(result.scope);
	const { remaining, stamp, taskDeadline } = result;
	assert(scope.executorSha === executorSha && scope.action === action && positive(taskDeadline) &&
		taskDeadline <= scope.deadline && /^[a-f0-9]{64}$/u.test(stamp) &&
		Number.isSafeInteger(remaining) && remaining >= 0 && performance.now() < end);
	const { bytes, previous, interrupted } = checkoutAddition();
	const { beforeFinal, terms } = scopeTerms(bytes, actions.indexOf(action), scope.start, previous, interrupted);
	if (previous || scope.creation) assert(isDeepStrictEqual(terms.creation, scope.creation) &&
		Object.entries(terms).every(([key, value]) => isDeepStrictEqual(Reflect.get(scope, key), value)));
	assert(gitBlob(bytes) === scope.blob && Date.now() < taskDeadline);
	checkSchedule(scope, beforeFinal, Date.now());
	const checkCaller = () => {
		try { assert(JSON.parse(run("probe-current", performance.now() + 20_000)) === stamp); }
		catch { throw new Error(invalid); }
	};
	current.set(scope, { remaining: action === "acquire" ? -1 : remaining, beforeFinal, checkCaller, taskDeadline });
	return scope;
}

// Position determines the read quota only. A child must separately
// reconstruct the completed prefix before it can deduct any work.
export type P3ApplyProgress =
	| { point: "writer"; completed: readonly string[]; templateId: string }
	| { point: "outer" | "runner"; templateId: string }
	| { point: "pending" | "batch" | "final" };

// A stop on any template ends the job. Before starting it we must still be
// able to finish the successful path, including the post-archive render.
const templates = ["codex", "claude", "opencode", "pi"];
type ApplyCheck = [P3Action, P3ApplyProgress?];
const applyChecks: ApplyCheck[] = [
	["apply"], ["pending", { point: "pending" }], ["model", { point: "batch" }],
	...templates.flatMap((templateId, index): ApplyCheck[] => [
		["model", { point: "writer", templateId, completed: templates.slice(0, index) }],
		["model", { point: "outer", templateId }],
		["model", { point: "runner", templateId }],
	]),
	["final", { point: "final" }],
];

function requiredReads(action: P3Action, progress?: P3ApplyProgress) {
	if (!applyChecks.some(([name]) => name === action)) {
		assert(progress === undefined);
		return liveReads;
	}
	const at = applyChecks.findIndex(([name, position]) => name === action && isDeepStrictEqual(progress, position));
	assert(at >= 0);
	return (applyChecks.length - at) * liveReads;
}

function publicReader(end: number, required?: number) {
	const footer = required !== undefined
		? "\n%{http_code} %header{x-ratelimit-resource} %header{x-ratelimit-limit} %header{x-ratelimit-remaining}"
		: "\n%{http_code}";
	let remaining = -1;
	let reads = 0;
	const get: Get = route => {
		const timeout = Math.min(5000, Math.floor(end - performance.now()));
		assert(timeout > 0);
		const output = execFileSync("/usr/bin/curl", ["-q", "--fail", "--silent", "--proto", "=https", "--tlsv1.2",
			"--write-out", footer, `${api}/${route}`], {
			env: {}, timeout, killSignal: "SIGKILL", encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 512 * 1024,
		});
		const at = output.lastIndexOf("\n");
		assert(at > 0 && performance.now() < end);
		const status = output.slice(at + 1);
		if (required !== undefined) {
			// Only the current response can lower the remaining allowance.
			// No quota request, 304 credit, reset wait or cross-command cache.
			const budget = /^200 core 60 (0|[1-9]\d?)$/u.exec(status);
			assert(budget && Number(budget[1]) < 60);
			const available = Number(budget[1]);
			remaining = reads === 0 ? available : Math.min(remaining - 1, available);
			reads++;
			// The response already accounts for this GET. Include the rest
			// of this round and every mandatory round still in this job.
			assert(remaining >= required - reads);
		} else assert(status === "200");
		return JSON.parse(output.slice(0, at));
	};
	function checkMain(executorSha: string) {
		const branch = get("branches/main");
		assert(branch.name === "main" && branch.protected === true && branch.commit.sha === executorSha);
		assert(required === undefined || (reads === liveReads && performance.now() < end));
		return remaining;
	}
	return { get, checkMain };
}

// Require a full installer checkout. Never use a downloaded file or the
// install archive's history supplier as a fallback.
function postInstallAddition(executorSha: string, end: number, provider?: PairProvider) {
	const file = provider === undefined ? postInstallPath : pairPaths[provider];
	const root = localRoot(executorSha, end, true);
	const { git, text, history } = root;
	assert(text("cat-file", "-t", executorSha) === "commit\n");
	const merge = history(executorSha, file);
	const install = history(executorSha, path);
	assert(history(executorSha, originalPath) === originalMerge && history(install, originalPath) === originalMerge &&
		history(merge, path) === install);
	const installed = text("ls-tree", "-z", install, "--", path);
	// Only the new measurement can lead to an installed Apply. A removal
	// must not turn a stopped or partial chain into an older installation.
	const entries = text("ls-tree", "-z", executorSha, "--", interruptedPath, measurementPath, path);
	assert(installed.startsWith("100644 blob ") && text("cat-file", "-t", install + ":" + path) === "blob\n" &&
		entries.endsWith(installed));
	const measurement = install === creation.merge ? history(executorSha, measurementPath) : undefined;
	if (measurement) {
		const prior = text("ls-tree", "-z", interruption.merge, "--", interruptedPath);
		const current = text("ls-tree", "-z", measurement, "--", measurementPath);
		assert(prior.startsWith("100644 blob ") && current.startsWith("100644 blob ") && entries === prior + current + installed &&
			history(executorSha, interruptedPath) === interruption.merge && history(merge, measurementPath) === measurement &&
			history(measurement, interruptedPath) === interruption.merge && history(measurement, path) === creation.merge);
	} else assert(entries === installed);
	const bytes = git("cat-file", "blob", executorSha + ":" + file);
	const record = JSON.parse(bytes.toString("utf8"));
	if (provider === undefined) assert(record.purpose === "6045-p3-post-install-ordinary");
	else assert(record.purpose === "6045-p3-post-install-pair" && record.provider === provider);
	assert(bytes.equals(Buffer.from(JSON.stringify(record, null, 2) + "\n")));
	const verify = localAddition(root, merge, bytes, file);
	const verifyLocal = (base: unknown, head: string) => {
		const addition = verify(base, head);
		if (measurement) assert(history(head, measurementPath) === measurement && history(head, interruptedPath) === interruption.merge);
		assert(history(head, path) === install &&
			text("ls-tree", "-z", executorSha, "--", file) ===
			`100644 blob ${addition.blob}\t${file}\0`);
		return addition;
	};
	return { file, merge, verifyLocal, checkHead: root.checkHead };
}

// Provenance only. A later protected main can carry the same reviewed record,
// but cannot restart it. No entry in the install window's authority map.
function readPostInstallOrigin(executorSha: string, provider?: PairProvider) {
	try {
		const end = performance.now() + 20_000;
		const { file, merge, verifyLocal, checkHead } = postInstallAddition(executorSha, end, provider);
		const { get, checkMain } = publicReader(end, liveReads);
		const { pr, reviewedHead, mergedAt, local, gate, completedAt } = checkedReview(get, merge, verifyLocal);
		const base: string = pr.base.sha;
		const number: number = pr.number;
		const gateId: number = gate.id;
		// The squash identifies the merged PR and its reviewed head. A Gate
		// can list no PRs after merge. Any listed link must agree with both.
		const links = gate.pull_requests;
		assert(local && mergedAt <= Date.now() && Array.isArray(links));
		if (links.length) {
			const link = only(links);
			assert(link.number === number && link.url === `${api}/pulls/${number}` &&
				link.head.sha === reviewedHead && link.base.ref === "main" && link.base.sha === base);
		}
		const { blob, bytes } = local;
		const reviewId = digest([repository, file, String(number), base, reviewedHead,
			String(gateId), String(completedAt), merge, String(mergedAt), blob]);
		checkHead();
		checkMain(executorSha);
		return Object.freeze({ executorSha, base, reviewedHead, merge, pr: number, mergedAt, gateId, completedAt,
			blob, get bytes() { return Buffer.from(bytes); }, reviewId });
	} catch { throw new Error(invalid); }
}

export function readP3PostInstallOrigin(executorSha: string) {
	return readPostInstallOrigin(executorSha);
}

// Both adoption and withdrawal refer to the same addition. The caller must
// select the provider from the verified predecessor, never from the record.
export function readP3PairOrigin(executorSha: string, provider: PairProvider) {
	if (typeof provider !== "string" || !Object.hasOwn(pairPaths, provider)) throw new Error(invalid);
	return readPostInstallOrigin(executorSha, provider);
}

// Only a verified batch with a reviewed per-template allocation sends a
// prefix to its children. The quota position alone cannot opt a job in.
const apportioned = new WeakSet<object>();
export function hasModelShares(batch: P3Scope) {
	return apportioned.has(batch);
}

// Protected jobs have the verified executor tree but not necessarily Git
// history. No caller-selected origin, credential, redirect or retry.
export function currentP3Scope(executorSha: string, action: P3Action, progress?: P3ApplyProgress, proof?: import("./preview-p3-model-prefix.ts").ModelProof) {
	try {
		const end = performance.now() + 20_000;
		const start = Date.now();
		const required = requiredReads(action, progress);
		if (publisherActions.includes(action)) return publisherScope(executorSha, action, end);
		const addition = checkoutAddition();
		const tree = addition.bytes;
		// Both renders and every model process verify the second checkout.
		const executor = action === "pending" || action === "model" || action === "final" ||
			(addition.previous && (action === "configuration" || action === "materials"));
		const verifyLocal = action === "apply" || action === "precheck" || action === "publish"
			? archiveAddition(executorSha, action, addition, start, end) :
			executor ? localAddition(localRoot(executorSha, end, true), executorSha, tree, addition.file) : undefined;
		const { get, checkMain } = publicReader(end, verifyLocal ? required : undefined);
		if (proof) {
			assert(action === "model" && progress && "templateId" in progress && verifyLocal);
			const { scope, beforeFinal, bytes } = readScope(get, executorSha, action, start, verifyLocal, "model");
			verifyCheckout(addition, scope);
			assert(tree.equals(bytes) && proof.approval.executorSha === executorSha && proof.approval.attempt === "1" &&
				proof.approval.reviewId === scope.reviewId && positive(proof.approval.deadline) &&
				scope.start <= start && start < Math.min(scope.applyDeadline, proof.approval.deadline));
			assert(JSON.parse(bytes.toString()).workMs.model === 80 * 60_000);
			checkMain(executorSha);
			// Read only the existing local originals, after independent
			// verification of the reviewed head, quota and protected main.
			const { checkedModelPrefix }: typeof import("./preview-p3-model-prefix.ts") =
				createRequire(import.meta.url)("./preview-p3-model-prefix.ts");
			const count = checkedModelPrefix(proof, scope.reviewId, scope.start, progress.templateId);
			const done = count * 20 * 60_000;
			const adjusted = Object.freeze({ ...scope, deadline: scope.deadline + done });
			checkSchedule(adjusted, beforeFinal - done, start, proof.approval.deadline);
			checkSchedule(adjusted, beforeFinal - done, Date.now(), proof.approval.deadline);
			assert(performance.now() < end);
			current.set(adjusted, { remaining: -1, beforeFinal: beforeFinal - done });
			return adjusted;
		}
		const { scope, beforeFinal } = readScope(get, executorSha, action, start, verifyLocal);
		if (action === "model" && progress?.point === "batch" && JSON.parse(tree.toString()).workMs.model === 80 * 60_000)
			apportioned.add(scope);
		verifyCheckout(addition, scope);
		checkMain(executorSha);
		checkSchedule(scope, beforeFinal, Date.now());
		assert(!verifyLocal || performance.now() < end);
		current.set(scope, { remaining: -1, beforeFinal });
		return scope;
	} catch { throw new Error(invalid); }
}

export type P3Scope = ReturnType<typeof currentP3Scope>;

export function checkProbeBudget(scope: P3Scope, subsequentCommands: number) {
	assert(Number.isSafeInteger(subsequentCommands) && subsequentCommands >= 0 &&
		(current.get(scope)?.remaining ?? -1) >= probeReads * subsequentCommands, invalid);
}

// Only the fixed production transport can open a window. A comparison with a
// historical intent, a copied object or an earlier upper bound cannot do so.
export function reviewedP3Window(scope: P3Scope, until = scope.applyDeadline) {
	// Neither the pending nor the final render can renew Apply's original cap.
	const budget = current.get(scope);
	assert(budget, invalid);
	const deadline = Math.min(scope.deadline, scope.applyDeadline, until, budget.taskDeadline ?? scope.deadline);
	const check = () => {
		checkSchedule(scope, budget.beforeFinal, Date.now(), until);
		if (budget.checkCaller) {
			assert(Date.now() < deadline, invalid);
			budget.checkCaller();
			checkSchedule(scope, budget.beforeFinal, Date.now(), until);
			assert(Date.now() < deadline, invalid);
		}
	};
	check();
	return Object.freeze({ deadline, check, reviewId: scope.reviewId });
}

export function checkP3Installation(scope: P3Scope, clusterUid: string, namespaceUid: string, installationId: string) {
	assert(uuid(clusterUid) && uuid(installationId) && p3NamespaceUidSha256(namespaceUid) === scope.namespaceUidSha256 &&
		digest(["p3", clusterUid, namespaceUid, installationId]) === scope.installationSha256, invalid);
}
