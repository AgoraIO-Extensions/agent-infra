// Resume explicit local waits after a main session reads back a delivery event.
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import {
	acquireLock,
	codexDesktopAdapter,
	issueClaims,
	REPOSITORY,
	readIssues,
	readWakeReceipts,
	wakeNotices,
	writeWakeNotices,
} from "./patrol.mjs";
import {
	blockerResolutionEvent,
	builtinBlocker,
	listBlockers,
	markBlocked,
	ordinaryDeliveryBlocker,
	peekNotices,
	positiveNumber,
	readLeases,
	readOwners,
	sessionStatus,
	stateDir,
	turnStartedSince,
	UUID,
	updateBlocker,
	utcNow,
	wakeForNotices,
	withLeases,
	withLock,
} from "./state.mjs";

const REPO_URL = `https://github.com/${REPOSITORY}`;
function waitsForPull(record, number) {
	const matches = record.wait?.kind === "pr" && record.wait.pr === number;
	if (!builtinBlocker(record.key))
		return ordinaryDeliveryBlocker(record) && matches;
	// A built-in PR wait normally has no explicit condition. A contradictory
	// legacy record cannot be routed by the key alone.
	return (
		record.key === `pr-${number}` &&
		record.kind === "pr" &&
		record.ask == null &&
		record.checkAt == null &&
		(record.wait == null || matches)
	);
}

function readPull(number) {
	const result = execFileSync(
		"gh",
		[
			"api",
			`repos/${REPOSITORY}/pulls/${number}`,
			"--jq",
			"{number, merged, url: .html_url, headSha: .head.sha}",
		],
		{ encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 15_000 },
	);
	return JSON.parse(result);
}

function parseEvent(kind, target) {
	if (typeof target !== "string") return null;
	if (kind === "blocker-resolved") {
		if (
			!/^[a-z0-9][a-z0-9._-]{0,80}$/.test(target) ||
			/^(?:human|deploy)-/.test(target)
		)
			return null;
		return {
			lock: `blocker-${target}`,
			sourceBlocker: target,
			matches: (record) =>
				ordinaryDeliveryBlocker(record) &&
				record.wait.kind === "blocker" &&
				record.wait.key === target,

			conclusion: `卡点 ${target} 已解除`,
		};
	}
	const prefix =
		kind === "issue-closed" ? `${REPO_URL}/issues/` : `${REPO_URL}/pull/`;
	const number = target.startsWith(prefix)
		? positiveNumber(target.slice(prefix.length))
		: null;
	if (number === null) return null;
	if (kind === "issue-closed")
		return {
			id: `issue:${number}`,
			sourceIssue: number,
			matches: (record) =>
				ordinaryDeliveryBlocker(record) &&
				record.wait.kind === "issue" &&
				record.wait.issue === number,
			verified: ({ claims }) => {
				const read = claims.get(number);
				return read?.type === "Issue" && read.open === false;
			},
			conclusion: `Issue #${number} 已关闭`,
		};
	if (kind === "pr-merged")
		return {
			id: `pr:${number}`,
			matches: (record) => waitsForPull(record, number),
			mergedPull: ({ github }) => {
				const pull = github.pull(number);
				return pull?.merged === true &&
					pull.number === number &&
					pull.url === target
					? pull
					: null;
			},
			conclusion: `PR #${number} 已合入`,
		};
	return null;
}

export function deliveryEvent(
	kind,
	target,
	{
		dir = stateDir(),
		github = { issues: readIssues, pull: readPull },
		codex,
		orca,
		dryRun = false,
		now = new Date(),
	} = {},
) {
	const report = {
		dryRun,
		status: "no-match",
		resolved: 0,
		notices: 0,
		wakes: 0,
		noticeFailures: 0,
		wakeFailures: 0,
	};
	const event = parseEvent(kind, target);
	if (!event) return { ...report, status: "invalid-event" };
	const matches = (record) =>
		record.status !== "resolved" && event.matches(record);

	let release;
	try {
		if (!listBlockers({ dir }).some(matches)) return report;
		release = dryRun ? () => {} : acquireLock(dir);
		if (!release) return { ...report, status: "busy" };
		const blockers = listBlockers({ dir });
		const contenders = blockers.filter(matches);
		if (!contenders.length) return report;
		const source = blockers.find(
			(record) => record.key === event.sourceBlocker,
		);
		const eventId = event.sourceBlocker
			? blockerResolutionEvent(source)
			: event.id;
		if (!eventId) return { ...report, status: "unverified" };
		const prior = blockers.filter(
			(record) =>
				record.status === "resolved" && record.resolutionEvent === eventId,
		);
		const local = readOwners({ dir });
		const waiters = [
			...new Set(
				[...contenders, ...prior].flatMap((record) => record.waiting ?? []),
			),
		];
		if (!waiters.some((issue) => local[issue]?.session)) return report;

		const mergedPull = event.mergedPull?.({ github });
		if (event.mergedPull && !mergedPull)
			return { ...report, status: "unverified" };
		const numbers = [
			...(event.sourceIssue ? [event.sourceIssue] : []),
			...waiters,
		];
		const claims = issueClaims(
			github.issues(numbers, { dir, fresh: true, dryRun: true, strict: true }),
		);
		if (event.sourceIssue && !event.verified({ claims }))
			return { ...report, status: "unverified" };

		codex ??= codexDesktopAdapter();
		const sessions = withLeases(codex.sessions(), readLeases({ dir }));
		markBlocked(
			sessions,
			waiters.map((issue) => local[issue]?.session).filter(Boolean),
			codex.blocked,
			codex.turnAt,
		);
		const status = (session) => sessionStatus(session, sessions, now);
		const complete = () => {
			const current = readOwners({ dir });
			const verifiedOwners = {};
			const records = [];
			for (const record of contenders) {
				const open = (record.waiting ?? []).filter((issue) => {
					const read = claims.get(issue);
					return read?.type !== "Issue" || read.open !== false;
				});
				if (
					open.length === 0 ||
					!open.every((issue) => {
						const read = claims.get(issue);
						const session = local[issue]?.session;
						return (
							read?.type === "Issue" &&
							read.open === true &&
							read.complete &&
							!read.error &&
							read.claim === session &&
							current[issue]?.session === session &&
							current[issue]?.since === local[issue]?.since &&
							UUID.test(session ?? "") &&
							["active", "idle"].includes(status(session))
						);
					})
				)
					continue;

				const update = {
					status: "resolved",
					conclusion: event.conclusion,
					resolutionEvent: eventId,
				};
				const resolved = dryRun
					? { ...record, ...update, updatedAt: utcNow(now) }
					: updateBlocker(record.key, { ...update, expect: record, dir, now });
				if (!resolved) continue;
				records.push(resolved);
				for (const issue of open) verifiedOwners[issue] = current[issue];
			}
			const options = {
				owners: verifiedOwners,
				sessionStatus: status,
				deliveryWaits: listBlockers({ dir }),
				now,
			};
			const { due } = wakeNotices(records, [], {
				...options,
				woken: readWakeReceipts(dir),
			});

			const liveOwners = { ...verifiedOwners };
			for (const record of prior) {
				for (const issue of record.waiting ?? []) {
					const read = claims.get(issue);
					const session = local[issue]?.session;
					if (
						!session ||
						current[issue]?.session !== session ||
						current[issue]?.since !== local[issue]?.since ||
						read?.open === false ||
						(read?.complete && read.claim !== session)
					)
						continue;
					liveOwners[issue] = current[issue];
				}
			}
			const priorRecords = new Map(
				prior.map((record) => [record.key, JSON.stringify(record)]),
			);
			const currentPrior = listBlockers({ dir }).filter(
				(record) => priorRecords.get(record.key) === JSON.stringify(record),
			);
			const { liveDelivery } = wakeNotices([...records, ...currentPrior], [], {
				...options,
				owners: liveOwners,
			});
			return {
				count: records.length,
				...(due.length
					? writeWakeNotices(due, {
							dir,
							now,
							dryRun,
							liveDelivery,
							mergedPull,
						})
					: { woken: [], errors: [] }),
			};
		};

		// Hold the source blocker stable until its direct waits are updated.
		// A concurrent re-registration is left to patrol.
		const write = () => {
			if (event.lock) {
				const current = listBlockers({ dir }).find(
					(record) => record.key === source.key,
				);
				if (JSON.stringify(current) !== JSON.stringify(source)) return null;
			}
			return complete();
		};
		const result = dryRun
			? complete()
			: withLock(dir, "owners", () =>
					event.lock ? withLock(dir, event.lock, write) : write(),
				);
		if (!result) return { ...report, status: "unverified" };
		report.resolved = result.count;
		report.notices = result.woken.length;
		report.noticeFailures = result.errors.length;
		report.status =
			result.count === contenders.length && !result.errors.length
				? "processed"
				: "deferred";
		const rollout = (session) => sessions.get(session)?.path;
		if (!dryRun)
			for (const session of new Set(result.woken.map((item) => item.session))) {
				try {
					const current = readOwners({ dir });
					const unread = peekNotices(session, { dir, now }).length;
					const stillOwnsWaiter = result.woken.some(
						(item) =>
							item.session === session &&
							item.issues.some(
								(issue) =>
									current[issue]?.session === session &&
									current[issue]?.since === local[issue]?.since,
							),
					);
					if (
						!unread ||
						!stillOwnsWaiter ||
						session === process.env.CODEX_THREAD_ID
					)
						continue;
					const wake = wakeForNotices(session, {
						dir,
						now,
						status,
						rollout,
						orca,
						send: codex.queue,
						queued: codex.inQueue,
						inTurn: (id) => codex.inTurn(rollout(id)),
						startedSince: (id, since) => turnStartedSince(rollout(id), since),
						unread,
					});
					if (wake.woke) report.wakes += 1;
					if (wake.failed) report.wakeFailures += 1;
				} catch {
					report.wakeFailures += 1;
				}
			}
		return report;
	} catch {
		return { ...report, status: "deferred" };
	} finally {
		release?.();
	}
}

export function main(argv = process.argv.slice(2), out = console.log) {
	const [kind, target, ...flags] = argv;
	const report =
		flags.length === 0 || (flags.length === 1 && flags[0] === "--dry-run")
			? deliveryEvent(kind, target, { dryRun: flags.length === 1 })
			: { status: "invalid-event" };
	out(JSON.stringify(report));
	return report.status === "invalid-event" ? 2 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
	process.exitCode = main();
