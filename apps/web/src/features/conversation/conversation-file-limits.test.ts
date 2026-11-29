import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { createClient } from "../../pilot/generated/client/index.js";
import { useConversationFiles } from "./conversation-files.js";
import { useSkillControlFiles } from "./conversation-skill-control-files.js";
import { deferred } from "./conversation-test-fixtures.js";

afterEach(() => {
	cleanup();
	vi.useRealTimers();
});

function limitsResponse(expiresAt: number, maxBytes = 1024) {
	return Response.json({
		schemaVersion: 1,
		revision: "web-intersection",
		expiresAt: new Date(expiresAt).toISOString(),
		mediaTypes: ["text/plain"],
		maxBytes,
	});
}

function openFiles(respond: (request: Request) => Promise<Response>) {
	const client = createClient({
		baseUrl: "https://platform.example.test",
		fetch: (input, init) => respond(new Request(input, init)),
	});
	return renderHook(
		({ conversationId }) => {
			const files = useConversationFiles({
				client,
				conversationId,
				attachmentsEnabled: true,
				resultFilesEnabled: true,
			});
			const skill = useSkillControlFiles({
				client,
				conversationId,
				enabled: true,
				limits: files.limits,
			});
			return { files, skill };
		},
		{ initialProps: { conversationId: "first" } },
	);
}

it("closes both file selectors at expiry and accepts a renewed conversation limit", async () => {
	vi.useFakeTimers();
	const deadline = Date.now() + 1000;
	const renewed = deferred<Response>();
	const read = vi
		.fn<() => Promise<Response>>()
		.mockResolvedValueOnce(limitsResponse(deadline))
		.mockImplementation(() => renewed.promise);
	const { result } = openFiles(read);
	await act(async () => {});
	expect(result.current.files.limits?.maxBytes).toBe(1024);

	await act(() => vi.advanceTimersByTimeAsync(1000));
	expect(read).toHaveBeenCalledTimes(2);
	expect(result.current.files.limits).toBeUndefined();
	await act(async () => renewed.resolve(limitsResponse(deadline + 5000, 2)));
	expect(result.current.files.limits?.maxBytes).toBe(2);
	await act(() =>
		result.current.files.addFiles([
			new File(["abc"], "large.txt", { type: "text/plain" }),
		]),
	);
	expect(result.current.files.uploads[0]?.error).toContain("2 B");
});

it("rejects stale selections and an already expired response without repeated reads", async () => {
	vi.useFakeTimers();
	const deadline = Date.now() + 1000;
	const read = vi.fn(async () => limitsResponse(deadline));
	const { result } = openFiles(read);
	await act(async () => {});
	expect(result.current.files.limits).toBeDefined();

	// A native file dialog can return before a suspended tab's expiry timer runs.
	vi.setSystemTime(deadline + 1);
	const input = [new File(["x"], "notes.txt", { type: "text/plain" })];
	await act(async () => {
		result.current.skill.addFiles(input);
		await result.current.files.addFiles(input);
	});
	await act(() => vi.advanceTimersByTimeAsync(5000));
	expect(result.current.skill.entries).toHaveLength(0);
	expect(result.current.files.uploads).toHaveLength(0);
	expect(result.current.files.limitsError).toBe(true);
	expect(read).toHaveBeenCalledTimes(2);
});

it("ignores an expired conversation's pending refresh after switching conversations", async () => {
	vi.useFakeTimers();
	const deadline = Date.now() + 1000;
	const oldRefresh = deferred<Response>();
	const read = vi
		.fn<(request: Request) => Promise<Response>>()
		.mockResolvedValueOnce(limitsResponse(deadline))
		.mockReturnValueOnce(oldRefresh.promise)
		.mockResolvedValueOnce(limitsResponse(deadline + 5000, 7));
	const { result, rerender } = openFiles(read);
	await act(async () => {});
	await act(() => vi.advanceTimersByTimeAsync(1000));
	await act(async () => rerender({ conversationId: "second" }));
	expect(
		read.mock.calls.map(([request]) => new URL(request.url).pathname),
	).toEqual([
		"/api/v1/conversations/first/files/limits",
		"/api/v1/conversations/first/files/limits",
		"/api/v1/conversations/second/files/limits",
	]);
	await act(async () =>
		oldRefresh.resolve(new Response(null, { status: 404 })),
	);
	expect(result.current.files.limits?.maxBytes).toBe(7);
	expect(result.current.files.limitsError).toBe(false);
});
