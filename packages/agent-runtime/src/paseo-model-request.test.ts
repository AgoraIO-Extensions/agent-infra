import { describe, expect, it, vi } from "vitest";
import {
	createPaseoModelAuthorizer,
	paseoModelRequest,
} from "./paseo-model-request.js";

describe("createPaseoModelAuthorizer", () => {
	it("uses the initial grant once and ordinary grants afterward", async () => {
		const initial = vi.fn(async () => ({
			relayKey: "first",
			revalidate: vi.fn(),
		}));
		const ordinary = vi.fn(async () => ({
			relayKey: "next",
			revalidate: vi.fn(),
		}));
		const authorize = createPaseoModelAuthorizer(initial, ordinary);
		const action = {
			kind: "model",
			executionId: "e",
			runtimeOperationId: "e",
		} as never;
		await expect(authorize(action)).resolves.toMatchObject({
			relayKey: "first",
		});
		await expect(authorize(action)).resolves.toMatchObject({
			relayKey: "next",
		});
		expect(initial).toHaveBeenCalledOnce();
		expect(ordinary).toHaveBeenCalledOnce();
	});

	it("retries initial authorization after a failed attempt", async () => {
		const initial = vi
			.fn()
			.mockResolvedValueOnce(undefined)
			.mockResolvedValueOnce({ relayKey: "first", revalidate: vi.fn() });
		const ordinary = vi.fn();
		const authorize = createPaseoModelAuthorizer(initial, ordinary);
		const action = {
			kind: "model",
			executionId: "e",
			runtimeOperationId: "e",
		} as never;
		await expect(authorize(action)).resolves.toBeUndefined();
		await expect(authorize(action)).resolves.toMatchObject({
			relayKey: "first",
		});
		expect(initial).toHaveBeenCalledTimes(2);
		expect(ordinary).not.toHaveBeenCalled();
	});
});

// #6074: the Paseo assemblies (Claude Code, Pi, OpenCode, Codex SDK) hand the
// Host-bound sender to the transport together with the same Key.
describe("paseoModelRequest model access", () => {
	it.each([
		["ordinary", undefined],
		["p3 preflight", { operationRef: "o", attemptRef: "a" }],
	])("returns the %s access unchanged", async (_name, modelEgress) => {
		const actions: unknown[] = [];
		const open = paseoModelRequest(
			{
				runtimeSessionRef: "native-1",
				executionId: "execution-1",
				modelFact: () => ({ modelOptionId: "m", reasoningLevel: "high" }),
				recordOperationFact: async () => {},
			} as never,
			async (action) => {
				actions.push(action);
				return {
					relayKey: "relay-key-0123456789abcdef",
					revalidate: () => {},
					...(modelEgress ? { modelEgress: modelEgress as never } : {}),
				};
			},
			() => {},
			async () => {},
		);
		const request = await open("main");
		const access = await request.resolveCredential?.();
		expect(access).toEqual(
			modelEgress
				? { credential: "relay-key-0123456789abcdef", modelEgress }
				: "relay-key-0123456789abcdef",
		);
		expect(actions).toEqual([
			expect.objectContaining({ kind: "model", executionId: "execution-1" }),
		]);
	});
});
