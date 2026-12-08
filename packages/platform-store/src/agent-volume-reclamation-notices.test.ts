import { expect, it, vi } from "vitest";
import { PostgresAgentVolumeReclamationStoreV1 } from "./agent-volume-reclamation.js";
import postgres from "./observed-postgres.js";

vi.mock("./observed-postgres.js", () => ({
	default: vi.fn(() => ({})),
}));

it("the reclamation connection suppresses driver notices and preserves explicitly selected transport", () => {
	const ssl = {
		servername: "agent-infra-postgres",
		rejectUnauthorized: true,
	} as const;
	new PostgresAgentVolumeReclamationStoreV1(
		"postgres://fixture@127.0.0.1:4321/agent_infra_platform",
		"namespace-ref",
		"operator",
		ssl,
	);
	const options = vi.mocked(postgres).mock.calls[0]?.[1];
	expect(options?.ssl).toEqual(ssl);
	expect(options?.onnotice).toBeTypeOf("function");
	const stdout = vi.spyOn(console, "log");
	try {
		options?.onnotice?.({
			severity: "NOTICE",
			code: "00000",
			message: "fixture notice",
		});
		expect(stdout).not.toHaveBeenCalled();
	} finally {
		stdout.mockRestore();
	}
});
