// Only the isolated tests install this owner. Derive each expected event from
// the owner's original approval and the service's create result, never from
// the writer's proposed history, payload or permission arguments.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pilotDigest, pilotKey } from "../../deploy/ack/pilot-version.ts";
import { reply, selectCustodian } from "./pilot-custodian.mjs";

const { issuedGrant } = await import("./pilot-service.mjs");

function original(state) {
	const { authority: a, audit } = state;
	const {
		operation,
		planSha256,
		scopeSha256,
		selection: { version, sha256 },
	} = a;
	const name = pilotKey(version);
	const namespaceUid = "materials-uid";
	const intent = pilotDigest(
		JSON.stringify({
			protocol: "pilot-create-v2",
			name,
			operation,
			planSha256,
			sha256,
			scopeSha256,
			namespaceUid,
		}),
	);
	const uid = audit[operation];
	return { operation, version, intent, uid };
}
export function witnessDelivery(state, root) {
	const { operation, version, intent, uid } = original(state);
	const events = [
		{ version, operation, state: "reserved" },
		{ version, operation, state: "submitted", intent },
		{ version, operation, state: "observed", intent, uid },
		{ version, operation, state: "confirmed", intent, uid },
	];
	let tip = state.witness;
	if (state.scenario === "witness-unavailable") return structuredClone(tip);
	if (tip.sequence < events.length) {
		const event = events[tip.sequence];
		if (tip.sequence >= 2 && !uid) return structuredClone(tip);
		if (tip.sequence === 3 && !state.trace.includes("verify"))
			return structuredClone(tip);
		const sequence = tip.sequence + 1;
		const text = JSON.stringify({ sequence, sha256: tip.sha256, event });
		try {
			if (
				readFileSync(
					join(
						root,
						`pilot-history-${String(sequence).padStart(12, "0")}.json`,
					),
					"utf8",
				) !== text
			)
				return structuredClone(tip);
		} catch {
			return structuredClone(tip);
		}
		tip = { sequence, sha256: pilotDigest(text) };
	}
	state.witness = tip;
	return structuredClone(tip);
}

function syntheticUnit(state) {
	return {
		mode: "dedicated-temporary",
		runnerId: 41,
		runnerName: "isolated",
		podUid: state.nextUnit ? "pod-2" : "pod-1",
		processId: "proc-1",
		containerId: "ctr-1",
		pid: process.pid,
		leaseUid: state.nextUnit ? "grant-2" : "grant-1",
		image: `sha256:${"a".repeat(64)}`,
		program: "deploy/ack/pilot-deploy.ts",
		programSha256: pilotDigest(
			readFileSync(
				new URL("../../deploy/ack/pilot-deploy.ts", import.meta.url),
			),
		),
	};
}

function originalUse(state, phase) {
	const a = state.authority;
	const versionApproval = {
		original: {
			operation: a.operation,
			binding: a.binding,
			sha256: a.selection.sha256,
			scopeSha256: a.scopeSha256,
			planSha256: a.planSha256,
			namespaceUid: "materials-uid",
			uid: state.audit[a.operation],
		},
		decision: a.versionDecision ?? "approved",
		notBefore: a.notBefore,
		expires: a.expires,
		scope: a.scope ?? { sourceSha: a.approvedAppSha },
	};
	const usage = {
		operation: a.useOperation,
		installationId: a.binding.installationId,
		state: phase === "closed" ? "withdrawn" : "claimed",
		attempt: a.execution,
		previous: state.previous ?? [],
	};
	return { versionApproval, usage };
}

function observation(request, state) {
	const { execution, useOperation: operation } = state.authority;
	const phase = request.action.slice("execution-".length);
	const unit = syntheticUnit(state);
	const approved = structuredClone(unit);
	const job = {
		name: "deploy",
		id: Number(execution.job),
		status: "in_progress",
		head_sha: execution.workflowSha,
		run_id: Number(execution.run),
		run_attempt: Number(execution.attempt),
		runner_id: unit.runnerId,
		runner_name: unit.runnerName,
	};
	const observed = {
		unit,
		state: "running",
		credentialReaders: state.claimed ? [] : [unit.processId],
		materialReaders: [unit.processId],
		sharedMounts: [],
		leaseState: state.claimed ? "withdrawn" : "unclaimed",
	};
	const row = {
		operation,
		phase,
		...originalUse(state, phase),
		nonce: request.nonce,
		issuedAt: Date.now(),
		expires: Date.now() + 10000,
		repository: "AgoraIO-Extensions/agent-infra",
		workflow:
			"AgoraIO-Extensions/agent-infra/.github/workflows/deploy-pilot.yml@refs/heads/main",
		execution,
		approved,
		observed,
		nativeAttempt: { total_count: 1, jobs: [job] },
	};
	switch (state.scenario) {
		case "normal-runner":
			approved.mode = unit.mode = "ordinary";
			break;
		case "old-attempt":
			job.run_attempt--;
			break;
		case "other-job":
			job.id++;
			break;
		case "wrong-runner":
			job.runner_id++;
			break;
		case "list-truncated":
			row.nativeAttempt.total_count++;
			break;
		case "other-pod":
			unit.podUid = "pod-2";
			break;
		case "foreign-launch":
			unit.processId = "proc-2";
			break;
		case "shared-reader":
			observed.credentialReaders.push("proc-2");
			break;
		case "shared-directory":
			observed.sharedMounts.push("foreign");
			break;
		case "preflight-reader":
			observed.materialReaders.push("preflight");
			break;
		case "cancelled":
			observed.state = "cancelled";
			break;
		case "image-drift":
			unit.image = `sha256:${"2".repeat(64)}`;
			break;
		case "expired-session":
			row.expires = Date.now();
			break;
		case "lost-session":
			if (phase === "receive") return [];
			break;
		case "replaced-after-get":
			if (phase === "closed") unit.podUid = "pod-2";
			break;
	}
	return [row];
}

export function useDeliveryOwner(read) {
	selectCustodian((request) => {
		const state = read();
		const { operation, version, intent, uid } = original(state);
		const reading = /^(reader|execution|lease)-/.test(request.action);
		if (
			(reading ? state.authority.useOperation : operation) !==
				request.operation ||
			state.scenario === "no-owner"
		)
			return [];
		const records = {};
		const action = request.action;
		if (action.startsWith("execution-")) return observation(request, state);
		if (
			[
				"submitted",
				"observed",
				"confirmed",
				"requireTip",
				"requireOriginal",
			].includes(action)
		) {
			records.intent = intent;
			if (["observed", "confirmed"].includes(action)) records.uid = uid;
		} else if (
			[
				"pilot-intent",
				"pilot-submit",
				"pilot-observe",
				"pilot-confirm",
				"pilot-prepare",
				"pilot-status",
				"pilot-policy",
				"pilot-revoked",
			].includes(action)
		) {
			records.plan = state.authority.planSha256;
			if (!["pilot-policy", "pilot-revoked"].includes(action))
				records.permit = pilotDigest(JSON.stringify(issuedGrant(state, false)));
		} else if (
			["reader-launch", "reader-receive", "reader-closed"].includes(action)
		) {
			if (
				state.witness.sequence !== 4 ||
				!uid ||
				state.scenario === "foreign-launch"
			)
				return [];
			if ((action === "reader-closed") !== Boolean(state.claimed)) return [];
			records.permit = pilotDigest(JSON.stringify(issuedGrant(state)));
			records.publication = state.authority.execution.releaseSha256;
			records.unit = pilotDigest(JSON.stringify(syntheticUnit(state)));
			records.installation = state.authority.binding.installationId;
			records.original = operation;
			const { versionApproval, usage } = originalUse(
				state,
				action.slice("reader-".length),
			);
			records.approval = pilotDigest(JSON.stringify(versionApproval));
			records.usage = pilotDigest(JSON.stringify(usage));
		} else if (
			["lease-verify", "lease-withdraw", "lease-reconcile"].includes(action)
		) {
			records.permit = pilotDigest(JSON.stringify(issuedGrant(state)));
			if (action === "lease-verify" && state.claimed) return [];
			records.receipt = pilotDigest(JSON.stringify(state.leaseReceipt));
		} else if (action !== "status") return [];
		return [
			reply(request, version, state.witness, records, {
				decision:
					state.scenario === "approval-revoked" ? "revoked" : "approved",
			}),
		];
	});
}
