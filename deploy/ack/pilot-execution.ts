import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { checkPilotWindow, currentPilotEvidence } from "./pilot-current.ts";
import { queryPilotCustodian } from "./pilot-current-source.ts";
import { pilotJob } from "./pilot-release.ts";
import { pilotDigest } from "./pilot-version.ts";
import type { PilotGrant } from "./pilot-access.ts";

const repository = "AgoraIO-Extensions/agent-infra";
const workflow = repository + "/.github/workflows/deploy-pilot.yml@refs/heads/main";
const operationId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const atom = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/u;

// Only an independently authenticated observation from outside the job can
// bind a native attempt to a process. No file, PID or job claim alone is
// evidence of isolation. Missing live custody or launch evidence always stops consumption.
export function verifyPilotExecution(grant: PilotGrant, phase: "launch" | "receive" | "closed", prior?: string) {
	try {
		const { useOperation: operation, execution, witness, binding } = grant;
		assert(typeof operation === "string" && operation !== grant.operation &&
			operationId.test(operation));
		assert(execution && witness && grant.program === "deploy/ack/pilot-deploy.ts" && grant.purpose === "pilot-read");
		const nonce = randomBytes(32).toString("hex");
		const started = Date.now();
		const rows = queryPilotCustodian({ operation, action: "execution-" + phase, nonce });
		assert(Array.isArray(rows) && rows.length === 1);
		const row = rows[0];
		assert(row.nonce === nonce && row.issuedAt >= started && row.operation === operation &&
			row.repository === repository && row.workflow === workflow && row.phase === phase &&
			isDeepStrictEqual(row.execution, execution));
		checkPilotWindow(row.issuedAt, row.expires);
		// A reusable version may authorize another protected application only
		// when the version owner explicitly approved that scope. The immutable
		// object, private review, installation and original UID never change.
		const { versionApproval, usage } = row;
		assert(isDeepStrictEqual(versionApproval.original, {
			operation: grant.operation, binding, sha256: grant.sha256, scopeSha256: grant.scopeSha256,
			planSha256: grant.planSha256, namespaceUid: grant.namespaceUid, uid: grant.createdUid,
		}) && versionApproval.decision === "approved");
		checkPilotWindow(versionApproval.notBefore, versionApproval.expires);
		assert(grant.notBefore >= versionApproval.notBefore && grant.expires <= versionApproval.expires);
		assert(isDeepStrictEqual(versionApproval.scope, { sourceSha: execution.sourceSha }) ||
			isDeepStrictEqual(versionApproval.scope, { repository, ref: "refs/heads/main", version: binding.version }));
		assert(usage.operation === operation && usage.installationId === binding.installationId &&
			usage.state === (phase === "closed" ? "withdrawn" : "claimed") &&
			isDeepStrictEqual(usage.attempt, execution) && Array.isArray(usage.previous));
		const seen = new Set([operation, grant.operation]);
		for (const item of usage.previous) {
			assert(typeof item.operation === "string" && operationId.test(item.operation) && !seen.has(item.operation) &&
				typeof item.run === "string" && /^[1-9]\d*$/u.test(item.run) &&
				typeof item.attempt === "string" && /^[1-9]\d*$/u.test(item.attempt) &&
				typeof item.leaseUid === "string" && atom.test(item.leaseUid) && item.leaseUid !== row.approved.leaseUid &&
				typeof item.podUid === "string" && atom.test(item.podUid) && item.podUid !== row.approved.podUid &&
				(item.authorization === "withdrawn" || (item.authorization === "expired" &&
					Number.isSafeInteger(item.expires) && item.expires > 0 && item.expires <= Date.now())) &&
				item.removedPodUid === item.podUid && item.removedLeaseUid === item.leaseUid &&
				(item.run !== execution.run || item.attempt !== execution.attempt));
			seen.add(item.operation);
		}
		const job = pilotJob({ GITHUB_RUN_ID: execution.run, GITHUB_RUN_ATTEMPT: execution.attempt,
			GITHUB_SHA: execution.workflowSha }, { json: () => row.nativeAttempt });
		const native = row.nativeAttempt.jobs[0];
		const { approved, observed } = row;
		assert(job === execution.job && Number.isSafeInteger(native.runner_id) && native.runner_id > 0 &&
			native.runner_id === approved.runnerId && native.runner_name === approved.runnerName &&
			[approved.runnerName, approved.podUid, approved.processId, approved.containerId, approved.leaseUid]
				.every(value => typeof value === "string" && atom.test(value)));
		assert(approved.mode === "dedicated-temporary" && approved.pid === process.pid &&
			approved.program === grant.program && approved.programSha256 === pilotDigest(readFileSync(new URL("./pilot-deploy.ts", import.meta.url))) &&
			typeof approved.image === "string" && /^sha256:[0-9a-f]{64}$/u.test(approved.image));
		assert(observed.state === "running" && isDeepStrictEqual(approved, observed.unit) &&
			isDeepStrictEqual(observed.credentialReaders, phase === "closed" ? [] : [approved.processId]) &&
			isDeepStrictEqual(observed.materialReaders, [approved.processId]) &&
			isDeepStrictEqual(observed.sharedMounts, []) && observed.leaseState === (phase === "closed" ? "withdrawn" : "unclaimed"));
		const unit = pilotDigest(JSON.stringify(approved));
		const original = pilotDigest(JSON.stringify({unit, versionApproval, previous: usage.previous}));
		assert(phase === "launch" ? prior === undefined : prior === original);
		// The current approval and installation history must independently
		// agree with this observation, including after withdrawal.
		currentPilotEvidence("reader-" + phase, operation, binding.version, witness, {
			permit: pilotDigest(JSON.stringify(grant)), publication: execution.releaseSha256, unit,
			installation: binding.installationId, original: grant.operation,
			approval: pilotDigest(JSON.stringify(versionApproval)), usage: pilotDigest(JSON.stringify(usage)),
		});
		checkPilotWindow(row.issuedAt, row.expires);
		checkPilotWindow(versionApproval.notBefore, versionApproval.expires);
		checkPilotWindow(grant.notBefore, grant.expires);
		return original;
	} catch { throw new Error("PILOT_EXECUTION_UNVERIFIED"); }
}
