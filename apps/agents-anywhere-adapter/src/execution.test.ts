import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createAgentsAnywhereAdapter } from "./app.js";

const worker = "test-worker-credential-4440";
const origin = "https://native.example.test";
const context = {
	schemaVersion: 1,
	subjectId: "owner",
	instanceId: "aa",
	deviceRef: "mac",
	runtimeRef: "codex-1",
	conversationId: "conversation",
	executionId: "turn",
};
let root: string;
let config: string;
let operationDirectory: string;
const account = {
	subjectId: "owner",
	userId: "aa-user",
	grantFile: "",
	projects: { mac: "project" },
};
beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "aa-execution-"));
	operationDirectory = join(root, "ops");
	config = join(root, "config.json");
	account.grantFile = join(root, "grant");
	const workerTokenFile = join(root, "worker");
	await writeFile(workerTokenFile, worker);
	await writeFile(
		account.grantFile,
		JSON.stringify({ origin, accessToken: "synthetic-employee-grant-4440" }),
	);
	await writeFile(
		config,
		JSON.stringify({
			instanceId: "aa",
			origin,
			workerTokenFile,
			operationDirectory,
			accounts: [account],
		}),
	);
});
afterEach(async () => {
	await rm(root, { recursive: true, force: true });
});
function fixture() {
	const session = {
		id: "native-1",
		connectorId: "mac",
		runtimeId: "codex-1",
		cwd: "/owned",
	};
	const state = { sessionId: "native-1", runtimeId: "codex-1", status: "idle" };
	const connectorResult: { ok: boolean; cwd?: string } = {
		ok: true,
		cwd: "/owned",
	};
	const items = ["user", "assistant", "user", "assistant"].map(
		(role, index) => ({
			sessionId: session.id,
			type: "message",
			role,
			status: "done",
			orderSeq: index + 1,
			source: { clientMessageId: index === 0 ? "turn" : null },
			content: {
				text: ["input", "reply", "independent action", "unrelated"][index],
			},
		}),
	);
	const upstream = vi.fn<typeof fetch>(async (url, init) => {
		const u = new URL(String(url));
		expect(u.origin).toEqual(origin);
		expect(init?.redirect).toEqual("error");
		switch (u.pathname) {
			case "/api/v2/auth/me":
				return Response.json({ userId: "aa-user", disabled: false });
			case "/api/v2/connectors":
				return Response.json({
					connectors: [
						{ id: "mac", userId: "aa-user", name: "mac", status: "online" },
					],
				});
			case "/api/v2/connectors/mac/runtimes":
				return Response.json({
					connectorId: "mac",
					runtimes: [
						{
							connectorId: "mac",
							runtimeId: "codex-1",
							runtimeType: "codex",
							name: "Codex",
							status: "running",
							active: true,
							configured: true,
							present: true,
							available: true,
						},
					],
				});
			case "/api/v2/projects":
				return Response.json({
					projects: [
						{
							id: "project",
							userId: "aa-user",
							connectorId: "mac",
							workspacePath: "/owned",
						},
					],
				});
			case "/api/v2/sessions/create-and-start":
				expect(JSON.parse(String(init?.body))).toEqual({
					connectorId: "mac",
					projectId: "project",
					runtime: "codex",
					runtimeId: "codex-1",
					content: "input",
					clientMessageId: "turn",
				});
				return Response.json({ session, connectorResult });
			case "/api/v2/sessions/native-1/snapshot":
				return Response.json({
					session,
					state,
					timeline: { items: items.slice(-100), hasMore: items.length > 100 },
				});
			case "/api/v2/sessions/native-1/timeline": {
				expect(u.searchParams.get("mode")).toBe("history");
				expect(u.searchParams.get("limit")).toBe("100");
				const before = Number(u.searchParams.get("beforeOrderSeq"));
				const older = items.filter((entry) => entry.orderSeq < before);
				return Response.json({
					sessionId: session.id,
					items: older.slice(-100),
					hasMore: older.length > 100,
				});
			}
			default:
				throw Error("unexpected request");
		}
	});
	return { upstream, session, state, connectorResult, items };
}
function api(upstream: typeof fetch) {
	const app = createAgentsAnywhereAdapter(config, upstream);
	return (path: string, body?: unknown, accept = "application/json") =>
		app.request(path, {
			method: body ? "POST" : "GET",
			headers: {
				authorization: `Bearer ${worker}`,
				accept,
				"content-type": "application/json",
			},
			body: body === undefined ? undefined : JSON.stringify(body),
		});
}

it("deduplicates concurrent starts and reads only the accepted operation after reopening", async () => {
	const f = fixture();
	const send = api(f.upstream);
	expect(
		await (await send("/.well-known/agent-infra-adapter")).json(),
	).toMatchObject({ capabilities: ["discovery", "execution"] });
	const request = { ...context, text: "input" };
	const responses = await Promise.all([
		send("/v1/executions", request),
		send("/v1/executions", request),
	]);
	expect(responses.map((r) => r.status)).toContain(200);
	expect(
		f.upstream.mock.calls.filter(([u]) =>
			String(u).endsWith("/create-and-start"),
		),
	).toHaveLength(1);
	const accepted = await (
		await api(f.upstream)("/v1/executions", request)
	).json();
	expect(accepted).toEqual({
		...context,
		sessionRef: "native-1",
		workspace: { status: "verified", cwd: "/owned" },
	});
	const read = api(f.upstream);
	expect(await (await read("/v1/executions/result", context)).json()).toEqual({
		...context,
		sessionRef: "native-1",
		workspace: { status: "verified", cwd: "/owned" },
		status: "completed",
		text: "reply",
	});
	for (const key of [
		"subjectId",
		"runtimeRef",
		"deviceRef",
		"conversationId",
		"sessionRef",
	]) {
		expect(
			(await read("/v1/executions/result", { ...context, [key]: "other" }))
				.status,
		).toBe(403);
	}
	expect(
		(
			await read("/v1/executions/result", {
				...context,
				executionId: "unknown",
			})
		).status,
	).toBe(404);
	expect(
		(await read("/v1/executions", { ...context, text: "changed" })).status,
	).toBe(403);
	const cfg = JSON.parse(await readFile(config, "utf8"));
	await writeFile(config, JSON.stringify({ ...cfg, accounts: [] }));
	expect((await read("/v1/executions/result", context)).status).toBe(403);
});
it("requires provider-confirmed workspace and rejects inconsistent native targets", async () => {
	const f = fixture();
	const send = api(f.upstream);
	delete f.connectorResult.cwd;
	expect(
		await (await send("/v1/executions", { ...context, text: "input" })).json(),
	).toMatchObject({ workspace: { status: "unverified" } });
	f.session.connectorId = "other";
	expect((await send("/v1/executions/result", context)).status).toBe(403);
});
it("preserves uncertain native writes across retries", async () => {
	const f = fixture();
	const uncertain = vi.fn<typeof fetch>(async (url, init) => {
		if (String(url).endsWith("/create-and-start"))
			throw Error("connection lost after native receipt");
		return f.upstream(url, init);
	});
	const submit = () =>
		api(uncertain)("/v1/executions", { ...context, text: "input" });
	expect((await submit()).status).toBe(503);
	expect((await submit()).status).toBe(409);
	expect(
		uncertain.mock.calls.filter(([u]) =>
			String(u).endsWith("/create-and-start"),
		),
	).toHaveLength(1);
});

it.each(["running", "error", "blocked"])(
	"keeps the original reply when a later native turn is %s",
	async (status) => {
		const f = fixture();
		const send = api(f.upstream);
		expect(
			(await send("/v1/executions", { ...context, text: "input" })).status,
		).toBe(200);
		f.state.status = status;
		const read = async () =>
			(await send("/v1/executions/result", context)).json();
		expect(await read()).toMatchObject({ status: "completed", text: "reply" });
		// No confirmed message in our turn. The later error or reply has no matching clientMessageId.
		f.items.splice(1, 1);
		expect(await read()).toMatchObject({ error: "outcome_unknown" });
		const recovered = await send(
			"/v1/executions/result",
			context,
			"application/vnd.agent-infra.runtime-result.v2+ndjson, application/json",
		);
		expect(await recovered.json()).toEqual({
			...context,
			schemaVersion: 2,
			sessionRef: "native-1",
			workspace: { status: "verified", cwd: "/owned" },
			status: "result_pending_unknown",
		});
		f.items.splice(1);
		expect(await read()).toMatchObject({
			status: status === "running" ? "running" : "failed",
		});
	},
);

it("walks older pages to collect exactly the original turn in order", async () => {
	const f = fixture();
	const send = api(f.upstream);
	await send("/v1/executions", { ...context, text: "input" });
	const [original, reply, next, unrelated] = f.items;
	if (!original || !reply || !next || !unrelated)
		throw Error("Invalid fixture");
	const entries = Array.from({ length: 450 }, (_, i) => ({
		...reply,
		type: "tool",
		orderSeq: i + 1,
	}));
	entries[159] = { ...original, orderSeq: 160 };
	entries[160] = { ...reply, orderSeq: 161, content: { text: "first" } };
	entries[270] = { ...reply, orderSeq: 271, content: { text: "second" } };
	entries[359] = { ...next, orderSeq: 360 };
	entries[360] = { ...unrelated, orderSeq: 361 };
	f.items.splice(0, f.items.length, ...entries);
	f.state.status = "running";
	expect(
		await (await send("/v1/executions/result", context)).json(),
	).toMatchObject({
		status: "completed",
		text: "first\nsecond",
	});
	const cursors = f.upstream.mock.calls
		.map(([input]) => new URL(String(input)).searchParams.get("beforeOrderSeq"))
		.filter((cursor) => cursor !== null);
	expect(cursors).toEqual(["351", "251"]);
});

it("rejects a native snapshot larger than the requested page", async () => {
	const f = fixture();
	const send = api((input, init) => {
		if (!String(input).includes("/snapshot?")) return f.upstream(input, init);
		return Promise.resolve(
			Response.json({
				session: f.session,
				state: f.state,
				timeline: {
					items: [...f.items, ...Array(97).fill(f.items[3])],
					hasMore: false,
				},
			}),
		);
	});
	await send("/v1/executions", { ...context, text: "input" });
	expect((await send("/v1/executions/result", context)).status).toBe(503);
});

it("rejects an unbounded native timeline", async () => {
	const f = fixture();
	const page = (offset: number) =>
		Array.from({ length: 100 }, (_, index) => ({
			...f.items[3],
			type: "tool",
			orderSeq: offset - index,
		}));
	let historyPage = 0;
	const unbounded = vi.fn<typeof fetch>(async (input, init) => {
		const path = new URL(String(input)).pathname;
		if (path.endsWith("/snapshot"))
			return Response.json({
				session: f.session,
				state: { ...f.state, status: "running" },
				timeline: { items: page(0), hasMore: true },
			});
		if (path.endsWith("/timeline"))
			return Response.json({
				sessionId: f.session.id,
				items: page(-++historyPage * 100),
				hasMore: true,
			});
		return f.upstream(input, init);
	});
	const send = api(unbounded);
	await send("/v1/executions", { ...context, text: "input" });
	expect((await send("/v1/executions/result", context)).status).toBe(503);
	expect(historyPage).toBe(16);
});

it("negotiates a recoverable long result in bounded pages for the original operation", async () => {
	const f = fixture();
	const answer = '答😀\n"\\\u0001'.repeat(145000);
	const reply = f.items[1];
	if (!reply) throw new Error("Missing original assistant message");
	reply.content.text = answer;
	const send = api(f.upstream);
	await send("/v1/executions", { ...context, text: "input" });
	const app = createAgentsAnywhereAdapter(config, f.upstream);
	const read = () =>
		app.request("/v1/executions/result", {
			method: "POST",
			headers: {
				authorization: `Bearer ${worker}`,
				"content-type": "application/json",
				accept: "application/vnd.agent-infra.runtime-result.v2+ndjson",
			},
			body: JSON.stringify(context),
		});
	const result = await read();
	expect(result.headers.get("content-type")).toContain(
		"application/vnd.agent-infra.runtime-result.v2+ndjson",
	);
	const raw = await result.text();
	expect(await (await read()).text()).toBe(raw);
	const lines = raw.trimEnd().split("\n");
	const header = JSON.parse(lines.shift() ?? "");
	expect(header).toMatchObject({
		schemaVersion: 2,
		executionId: context.executionId,
		textBytes: Buffer.byteLength(answer),
	});
	expect(lines.every((line) => Buffer.byteLength(line) < 131072)).toBe(true);
	expect(lines.map((line) => JSON.parse(line)).join("")).toBe(answer);
});
