import { createHash } from "node:crypto";
import { mount } from "./pilot-control-boundary.mjs";

const sha = (text) => createHash("sha256").update(text).digest("hex");
export const hash = (value) => sha(JSON.stringify(value));
export const barred = `pv1-${"f".repeat(32)}`;
export const management = {
	username: "original-manager",
	groups: ["system:authenticated"],
};
export const change = "98765432-1234-4321-8123-abc123123123";
export function oldBoundary(
	control,
	businessUid = "prod",
	scenario = {},
	save = mount,
) {
	const { installation, clusterUid, namespaceUid } = control;
	const now = Date.now();
	const access = {
		pool: "agent-infra-deploy",
		installation,
		clusterUid,
		namespaceUid: businessUid,
		registrationSha256: sha("registration"),
		bindingSha256: sha("binding"),
		cleanupSha256: sha("cleanup"),
		dedicated: "not-issued",
		inFlight: [],
		pending: [],
	};
	// Synthetic IDs follow the two old dispatches. Terminal step evidence is
	// deliberately independent of the subsequent, owner-side reconciliation.
	const cases = [
		{ run: 81, attempt: 1, step: 2, result: "checkout failed" },
		{
			run: 81,
			attempt: 2,
			step: 7,
			result: "Git failed, exact subcommand unknown",
		},
		{ run: 83, attempt: 1, step: 7, result: "timeout" },
	];
	const attempts = cases.map(({ run, attempt }, i) => ({
		run,
		attempt,
		job: 45 + i,
		head: (run === 81 ? "3" : "6").repeat(40),
		runnerId: 421 + i,
		started: now - 100000 + i * 30000,
		ended: now - 80000 + i * 30000,
		before: 25,
		after: 25,
		conclusion: i === 2 ? "timed_out" : "failure",
		outcome: "unchanged",
		settledAt: now - 75000 + i * 30000,
		receiptSha256: sha(`independent target reconciliation ${i}`),
		access: {
			...access,
			registrationSha256: sha(`registration ${i}`),
			bindingSha256: sha(`binding ${i}`),
			cleanupSha256: sha(`cleanup ${i}`),
		},
	}));
	if (scenario.reviewed) {
		// Only the four public identifiers and the recorded failures are real.
		// The control, ARC, audit and business reconciliation are synthetic.
		const keys = [
			[51192937202, 158116391325, 6582, "checkout-failed"],
			[51192937202, 158139876827, 6583, "git-failed-subcommand-unknown"],
			[51248173800, 158300770783, 6589, "source-timeout"],
		];
		for (const [i, row] of attempts.entries()) {
			const [run, job, runnerId, cause] = keys[i];
			Object.assign(row, { run, job, runnerId, conclusion: "failure" });
			delete row.access.cleanupSha256;
			row.access.failure = {
				runnerName: "synthetic-runner-" + i,
				step: cases[i].step,
				cause,
				cleanup: "unknown",
				withdrawal: "unknown",
			};
		}
	}
	if (scenario.fourth) {
		const before = scenario.fourth === "before";
		const started = now - (before ? 140000 : 19000);
		const ordinary = {
			run: 85,
			attempt: 1,
			job: 48,
			runnerId: 424,
			head: "8".repeat(40),
			started,
			ended: started + 2000,
			settledAt: started + 3000,
			before: 25,
			after: 25,
			conclusion: "failure",
			outcome: "unchanged",
			receiptSha256: sha("ordinary settlement"),
			access: structuredClone(access),
		};
		if (before) attempts.unshift(ordinary);
		else attempts.push(ordinary);
	}
	const native = structuredClone(attempts);
	const scope = {
		installation,
		clusterUid,
		namespaceUid,
		businessUid,
		workflowId: 18,
		issuer: control.subjects.installer,
		attempts,
		previous: [],
		through: now - 10000,
		inventorySha256: sha("old complete inventory"),
	};
	const original = scenario.reviewed
		? archive(scope, scenario.wholePool)
		: undefined;
	scenario.alter?.({ scope, original, native });
	if (original) {
		scope.review.originalSha256 = hash(original);
		save("cutover-8217912612.json", original);
	}
	const refresh = () => {
		const proof = {
			scopeSha256: hash(scope),
			clusterUid,
			businessUid,
			installation,
			observedAt: Date.now() - 10,
			expires: Date.now() + 300000,
			authorityClosedAt: now - 12000,
			observedThrough: Date.now() - 500,
			revisionNow: 25,
			comparisonSha256: sha("closed scope"),
			unsettled: [],
		};
		save("initial-cleanup.json", scope);
		save("cutover-current.json", proof);
		return proof;
	};
	const proof = refresh();
	const target = {
		metadata: {
			name: "agent-infra",
			uid: businessUid,
			labels: {
				"agent-infra.agora.io/environment": "prod",
				"agent-infra.agora.io/bootstrap-id": installation,
			},
		},
	};
	const api = (path, previous = [], current = undefined) => {
		const route = ".github/workflows/deploy-pilot.yml";
		if (path === "actions/workflows/deploy-pilot.yml")
			return { id: 18, path: route };
		const rows = [
			...native,
			...previous.map((row) => ({
				...row,
				run: Number(row.run),
				attempt: Number(row.attempt),
				head: "4".repeat(40),
			})),
		];
		if (path === "actions/workflows/deploy-pilot.yml/runs?per_page=100") {
			const entries = [...rows, ...(current ? [current] : [])];
			const ids = new Map(
				entries.map((r) => [Number(r.run), Number(r.attempt)]),
			);
			return {
				total_count: ids.size,
				workflow_runs: [...ids].map(([id, run_attempt]) => ({
					id,
					run_attempt,
				})),
			};
		}
		const old = rows.find((row) =>
			path.startsWith(`actions/runs/${row.run}/attempts/${row.attempt}`),
		);
		if (!old) return;
		const repository = { full_name: "AgoraIO-Extensions/agent-infra" };
		if (path.endsWith("/jobs?per_page=100"))
			return {
				total_count: 1,
				jobs: [
					{
						id: old.job,
						run_id: old.run,
						run_attempt: old.attempt,
						head_sha: old.head,
						runner_id: old.runnerId,
						runner_name: old.access?.failure?.runnerName,
						name: "deploy",
						labels: [old.access ? "agent-infra-deploy" : "agent-infra-pilot"],
						status: "completed",
						conclusion: old.conclusion,
						steps: old.access
							? [
									{
										number:
											old.access.failure?.step ??
											cases[old.job - 45]?.step ??
											3,
										conclusion: old.conclusion,
									},
								]
							: [],
						started_at: new Date(old.started ?? now - 5000).toISOString(),
						completed_at: new Date(old.ended ?? now - 1000).toISOString(),
					},
				],
			};
		return {
			id: old.run,
			run_attempt: old.attempt,
			workflow_id: 18,
			repository,
			head_repository: repository,
			event: "workflow_dispatch",
			head_branch: "main",
			path: route,
			status: "completed",
			conclusion: old.conclusion,
			head_sha: old.head,
		};
	};
	return { scope, proof, target, api, refresh, cases, native, original };
}

function archive(scope, wholePool) {
	const decision = 8217912612;
	const runnerUid = "runner-space";
	const poolUid = "old-pool-uid";
	const scaleSetId = 642;
	scope.review = { decision, runnerUid, poolUid, scaleSetId };
	const {
		installation,
		clusterUid,
		namespaceUid,
		businessUid,
		issuer,
		workflowId,
		inventorySha256,
		through,
		attempts,
	} = scope;
	const pool = "agent-infra-deploy";
	const target = {
		repository: "AgoraIO-Extensions/agent-infra",
		workflow: ".github/workflows/deploy-pilot.yml",
		workflowId,
		installation,
		clusterUid,
		namespaceUid,
		businessUid,
		runnerUid,
		issuer,
		pool,
		poolUid,
		scaleSetId,
	};
	const three = attempts.filter((row) => row.access.failure);
	const normal = attempts.filter((row) => !row.access.failure);
	const covered = wholePool ? attempts : normal;
	return {
		decision,
		facts: 8216452147,
		target,
		inventorySha256,
		through,
		registrations: three.map(({ job, runnerId, access, receiptSha256 }) => ({
			job,
			runnerId,
			runnerName: access.failure.runnerName,
			registrationSha256: access.registrationSha256,
			receiptSha256,
		})),
		intervals: three.map(({ run, started, access }, i) => ({
			setName: "temporary-set",
			ownerUid: poolUid,
			runnerUid,
			listener: {
				pool,
				scaleSetId,
				runnerUid,
				from: started - 5000,
				until: started + 1000,
				gaps: [],
				sourceSha256: sha("listener interval " + i),
			},
			assignments: [
				{
					run,
					runnerName: access.failure.runnerName,
					setName: "temporary-set",
					assignedAt: started - 1000,
					bindingSha256: access.bindingSha256,
				},
			],
		})),
		closure: normal.length
			? {
					jobs: covered.map((row) => row.job),
					authorityClosedAt: covered.at(-1).ended + 4000,
					sourceSha256: sha("original authority closure"),
				}
			: null,
	};
}

export function publishCurrent(proof, save = mount) {
	const { comparisonSha256: _, ...observations } = proof;
	if (proof.review) proof.comparisonSha256 = hash(observations);
	save("cutover-current.json", proof);
}

export function mountReview(boundary, plan, save = mount) {
	const { scope, original, proof, native } = boundary;
	const { target, closure } = original;
	const { observedAt } = proof;
	const { expires } = plan;
	const observed = (name, values) => ({
		observedAt,
		expires,
		sourceSha256: sha(name),
		...values,
	});
	const registry = observed("complete runner listing", {
		repository: target.repository,
		totalCount: 1,
		runners: [{ id: 991, name: "positive-control" }],
	});
	const current = (rows) => {
		const jobs = rows.map((r) => r.job);
		const read = (kind, data) => observed(kind + " " + jobs.join("/"), data);
		return {
			jobs,
			destination: read("target", { ...target, revision: proof.revisionNow }),
			authority: read("old grants", {
				direct: [],
				groups: [],
				impersonation: [],
				tokens: [],
				workloads: [],
			}),
			activity: read("no residual runners", {
				registrySha256: hash(registry),
				lookups: rows
					.filter((r) => r.access.failure)
					.map((r) => ({ runnerId: r.runnerId, status: 404 })),
				registrations: [],
				assignments: [],
				executors: [],
				listeners: [],
			}),
			writes: read("old requests", {
				queued: [],
				inFlight: [],
				late: [],
				pending: [],
			}),
			history: read("full history", {
				inventorySha256: sha("complete independent inventory"),
				initialTip: structuredClone(plan.control.initialTip),
				unresolved: [],
				pending: [],
			}),
		};
	};
	if (closure) proof.authorityClosedAt = closure.authorityClosedAt;
	else delete proof.authorityClosedAt;
	proof.review = {
		originalSha256: scope.review.originalSha256,
		change: plan.change,
		planSha256: hash(plan),
		exclusive: {
			notBefore: plan.notBefore,
			expires,
			sourceSha256: sha("exclusive window"),
		},
		native: observed("native inventory", {
			repository: target.repository,
			workflow: target.workflow,
			workflowId: target.workflowId,
			rows: native.map(
				({
					run,
					attempt,
					job,
					runnerId,
					head,
					started,
					ended,
					conclusion,
					access,
				}) => ({
					run,
					attempt,
					job,
					runnerId,
					head,
					started,
					ended,
					conclusion,
					...(access.failure && {
						runnerName: access.failure.runnerName,
						step: access.failure.step,
					}),
				}),
			),
		}),
		registry,
		all: current(native),
		jobs: native.filter((r) => r.access.failure).map((r) => current([r])),
	};
	publishCurrent(proof, save);
}

export function originFor(control, boundary, tip, save = mount) {
	const bar = {
		version: barred,
		checkSha256: sha("name only"),
		reviewSha256: sha("review blocked"),
		decisionSha256: sha("retired before registration"),
	};
	const { installation, clusterUid, namespaceUid } = control;
	const origin = {
		installation,
		clusterUid,
		namespaceUid,
		custodian: control.subjects.custodian,
		count: tip?.sequence ?? 0,
		head: tip?.sha256 ?? null,
		unresolved: [],
		inventorySha256: sha("complete independent inventory"),
		cutoverSha256: hash(boundary.scope),
		barredSha256: sha(bar.version),
		checkSha256: bar.checkSha256,
		reviewSha256: bar.reviewSha256,
		decisionSha256: bar.decisionSha256,
	};
	control.initialTip = {
		sequence: origin.count,
		sha256: origin.head ?? hash(origin),
		originSha256: hash(origin),
	};
	save("initial-bar.json", bar);
	return origin;
}
