import { expect, it, vi } from "vitest";
import { createAgentVolumeReclamationV1 } from "./agent-volume-reclamation.js";

const controller = "agent-a51d7389ba2cb760d233154216317fce";
const identity = {
	agentId: "agent-a",
	namespace: "agent-infra",
	name: `${controller}-data`,
	uid: "original",
	resourceVersion: "12",
};
const binding = {
	agentId: identity.agentId,
	name: identity.name,
	uid: identity.uid,
	controllerUid: "controller-1",
	workloadRevision: 4,
	fence: 2,
};

function fixture() {
	let journal: "started" | "completed" | null = null;
	const read = vi.fn(async (): Promise<typeof identity | null> => identity);
	const unreferenced = vi.fn(async () => true);
	const remove = vi.fn(async () => {
		read.mockResolvedValue(null);
	});
	const record = vi.fn(async (status: "started" | "completed") => {
		journal = status;
	});
	const command = createAgentVolumeReclamationV1({
		policy: { namespace: "agent-infra", retainedAgentIds: ["protected"] },
		store: {
			async find() {
				return binding;
			},
			async inspect() {
				return journal;
			},
			async locked(_target, apply) {
				return apply({ binding, journal, record });
			},
		},
		volumes: { read, unreferenced, remove },
	});
	return { command, read, unreferenced, remove, record };
}

it("lists exact Agent claims, records deletion once, and inspects confirmed absence", async () => {
	const { command, remove, record } = fixture();
	await expect(command.dryRun(["agent-a", "protected"])).resolves.toEqual([
		identity,
	]);
	expect(record).not.toHaveBeenCalled();
	await expect(command.execute(identity)).resolves.toBe("completed");
	await expect(command.execute(identity)).resolves.toBe("completed");
	await expect(command.inspect(identity)).resolves.toEqual({
		journal: "completed",
		pvc: null,
	});
	expect(remove).toHaveBeenCalledExactlyOnceWith(identity);
	expect(record.mock.calls).toEqual([["started"], ["completed"]]);
});

it("blocks changed identities and references before an irreversible write", async () => {
	const { command, read, unreferenced, remove, record } = fixture();
	read.mockResolvedValueOnce({ ...identity, uid: "replacement" });
	await expect(command.execute(identity)).rejects.toThrow(
		"AGENT_VOLUME_IDENTITY_CONFLICT",
	);
	unreferenced.mockResolvedValue(false);
	await expect(command.dryRun(["agent-a"])).resolves.toEqual([]);
	await expect(command.execute(identity)).rejects.toThrow(
		"AGENT_VOLUME_NOT_ELIGIBLE",
	);
	expect(remove).not.toHaveBeenCalled();
	expect(record).not.toHaveBeenCalled();
});

it("retains an unresolved claim after an unknown delete and only reconciles absence", async () => {
	const { command, read, remove, record } = fixture();
	remove.mockRejectedValueOnce(new Error("transport lost"));
	await expect(command.execute(identity)).rejects.toThrow("transport lost");
	await expect(command.inspect(identity)).resolves.toEqual({
		journal: "started",
		pvc: identity,
	});
	await expect(command.execute(identity)).rejects.toThrow(
		"AGENT_VOLUME_DELETE_UNCONFIRMED",
	);
	expect(remove).toHaveBeenCalledTimes(1);
	expect(record.mock.calls).toEqual([["started"]]);
	read.mockResolvedValue(null);
	await expect(command.execute(identity)).resolves.toBe("completed");
});
