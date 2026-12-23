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
export function oldBoundary(control) {
	const { installation, clusterUid, namespaceUid } = control;
	const businessUid = "prod";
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
		mount("initial-cleanup.json", scope);
		mount("cutover-current.json", proof);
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
						name: "deploy",
						labels: [old.access ? "agent-infra-deploy" : "agent-infra-pilot"],
						status: "completed",
						conclusion: old.conclusion,
						steps: old.access
							? [
									{
										number: cases[old.job - 45].step,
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
	return { scope, proof, target, api, refresh, cases };
}

export function originFor(control, boundary, tip) {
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
	mount("initial-bar.json", bar);
	return origin;
}
