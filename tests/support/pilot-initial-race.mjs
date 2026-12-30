import assert from "node:assert/strict";
import { parentPort, workerData } from "node:worker_threads";
import { attach } from "./pilot-control-boundary.mjs";

const { installInitial } = await import(
	"../../deploy/ack/runners/pilot-initial-install.ts"
);
const { plan, slot, target, barrier } = workerData;
let live;
let sends = 0;
attach({
	control: plan.control,
	manager: plan.operator,
	wide: true,
	override(cmd, kind, name, _args, input) {
		if (kind === "namespace") {
			if (name === "agent-infra") return target;
			if (name === "agent-infra-runners")
				return { metadata: { name, uid: plan.runnerUid } };
			return;
		}
		if (cmd === "get")
			return live?.metadata.name === name && live.kind.toLowerCase() === kind
				? live
				: "";
		if (kind === "--dry-run=server") {
			// Both real command executions must reach the probe before either can reserve.
			if (Atomics.add(barrier, 0, 1) === 0)
				assert.notEqual(Atomics.wait(barrier, 0, 1, 15000), "timed-out");
			else Atomics.notify(barrier, 0);
			return JSON.parse(input);
		}
		if (kind === "-f") {
			sends++;
			live = JSON.parse(input);
			Object.assign(live.metadata, { uid: "winner", resourceVersion: "1" });
			return live;
		}
	},
});
let result;
try {
	result = installInitial("create", slot);
} catch (error) {
	result = error.code;
}
parentPort.postMessage({ result, sends });
