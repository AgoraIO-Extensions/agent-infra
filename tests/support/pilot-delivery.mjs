import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { pilotDigest } from "../../deploy/ack/pilot-version.ts";
import { useDeliveryOwner, witnessDelivery } from "./pilot-delivery-owner.mjs";

const { bootstrapPilot } = await import("../../deploy/ack/pilot-bootstrap.ts");
const { installPilotInput } = await import(
	"../../deploy/ack/runners/pilot-input-installation.ts"
);
const { issuedGrant, readAuthority, service } = await import(
	"./pilot-service.mjs"
);

export function run(f, action, scenario = "normal") {
	useDeliveryOwner(() => f.state);
	f.save();
	f.state.scenario = scenario;
	f.state.role =
		action === "prepare"
			? "pilot-prepare"
			: action === "revoked"
				? "revoked"
				: ["status", "observe", "confirm"].includes(action)
					? "pilot-status"
					: "pilot-create";
	return installPilotInput(
		{ ...f.selection, action: `pilot-${action}` },
		{
			readAuthority: (name) => readAuthority(f.state, name),
			kubectl: async (args, input) => service(f.state, "writer", args, input),
		},
	);
}
export function witness(f, n) {
	assert.equal(witnessDelivery(f.state, f.records).sequence, n);
}
export async function publish(f) {
	assert.equal(await run(f, "prepare"), "PILOT_INPUT_PREPARED\n");
	assert.equal(await run(f, "intent"), "PILOT_INPUT_AWAITING_WITNESS\n");
	witness(f, 2);
	assert.equal(await run(f, "submit"), "PILOT_INPUT_AWAITING_AUDIT\n");
	assert.equal(await run(f, "observe"), "PILOT_INPUT_AWAITING_WITNESS\n");
	witness(f, 3);
	assert.equal(await run(f, "confirm"), "PILOT_INPUT_AWAITING_WITNESS\n");
	witness(f, 4);
}
export function beginRead(f, publication, scenario = "normal") {
	useDeliveryOwner(() => f.state);

	const execution = {
		workflowSha: "1".repeat(40),
		run: "111",
		attempt: "2",
		job: "77",
		sourceSha: f.sourceSha,
		tag: "v1.2.3",
		releaseSha256: publication
			? pilotDigest(JSON.stringify(publication))
			: "a".repeat(64),
		...f.state.nextExecution,
	};
	f.state.role = "pilot-read";
	f.state.authority.execution = execution;
	f.state.scenario = scenario;
	return execution;
}
export function consume(
	f,
	changes = {},
	scenario = "normal",
	publication = undefined,
) {
	const execution = beginRead(f, publication, scenario);
	const work = mkdtempSync(join(f.dir, "reader-"));
	const kube = (client) => (args, timeout, input) => {
		assert.ok(timeout > 0 && timeout <= 30000);
		const result = service(f.state, client, args, input);
		if (result.status) throw new Error(result.stderr);
		return result.stdout;
	};
	return bootstrapPilot(
		work,
		f.app,
		publication ?? { source: { sha: f.sourceSha } },
		{ ...execution, ...changes },
		f.state.selectedIdentity,
		kube("ordinary"),
		kube("reader"),
		issuedGrant(f.state),
	);
}
