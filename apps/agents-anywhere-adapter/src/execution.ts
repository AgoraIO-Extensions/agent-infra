import { createHash } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync, type SQLOutputValue } from "node:sqlite";
import {
	ExternalRuntimeAccepted,
	ExternalRuntimePendingResultV2,
	ExternalRuntimeResult,
	ExternalRuntimeResultHeaderV2,
	type ExternalRuntimeResultQuery,
	type ExternalRuntimeSubmit,
	externalRuntimeResultPageUnits,
	externalRuntimeResultRecordBytes,
} from "@agent-infra/contracts/pilot";
import { z } from "zod";
import { AccountDenied, type Native } from "./native.js";

type Submit = z.infer<typeof ExternalRuntimeSubmit>;
type Query = z.infer<typeof ExternalRuntimeResultQuery>;
const ref = z.string().min(1);
const projects = z.object({
	projects: z.array(
		z.object({ id: ref, userId: ref, connectorId: ref, workspacePath: ref }),
	),
});
const session = z.object({
	id: ref,
	connectorId: ref,
	runtimeId: ref,
	cwd: ref.nullish(),
});
const started = z.object({
	session,
	connectorResult: z.object({
		ok: z.boolean().optional(),
		accepted: z.boolean().optional(),
		messageAccepted: z.boolean().optional(),
		sessionId: ref.optional(),
		runtimeId: ref.optional(),
		cwd: ref.nullish(),
	}),
});
const item = z.object({
	sessionId: ref,
	type: ref,
	role: ref.nullish(),
	status: ref,
	orderSeq: z.number().int(),
	source: z.object({ clientMessageId: ref.nullish() }),
	content: z.unknown(),
});
const timeline = z.object({ items: z.array(item), hasMore: z.boolean() });
const snapshot = z.object({
	session,
	state: z.object({ sessionId: ref, runtimeId: ref, status: ref }).nullable(),
	timeline,
});
const hash = (value: unknown) =>
	createHash("sha256").update(JSON.stringify(value)).digest("hex");

async function journal(directory: string) {
	await mkdir(directory, { mode: 0o700, recursive: true });
	const db = new DatabaseSync(join(directory, "executions.sqlite"));
	try {
		db.exec(`pragma busy_timeout=5000;
 create table if not exists executions (id text primary key, scope text not null, payload text not null, session text, expected_cwd text not null, confirmed_cwd text);`);
		return db;
	} catch (error) {
		db.close();
		throw error;
	}
}

export async function executionAvailable(directory: string) {
	try {
		const db = await journal(directory);
		try {
			db.exec("begin immediate; rollback");
			return true;
		} finally {
			db.close();
		}
	} catch {
		return false;
	}
}
function scope(origin: string, native: Native, input: Query) {
	return hash([
		origin,
		native.link.userId,
		input.instanceId,
		input.subjectId,
		input.deviceRef,
		input.runtimeRef,
		input.conversationId,
		input.executionId,
	]);
}

function workspace(cwd: unknown) {
	return typeof cwd === "string"
		? { status: "verified" as const, cwd }
		: { status: "unverified" as const };
}

async function target(native: Native, request: Query) {
	const device = native.devices.find((d) => d.id === request.deviceRef);
	if (!device) throw new AccountDenied();
	const runtime = (await native.runtimes(device.id)).find(
		(r) => r.runtimeId === request.runtimeRef,
	);
	const projectId = native.link.projects?.[device.id];
	if (!projectId || !runtime) throw new AccountDenied();
	const project = projects
		.parse(await native.request("/projects"))
		.projects.find(
			(p) =>
				p.id === projectId &&
				p.connectorId === device.id &&
				p.userId === native.link.userId,
		);
	if (!project) throw new AccountDenied();
	return { runtime, project, device };
}

export async function submitExecution(
	directory: string,
	origin: string,
	native: Native,
	request: Submit,
) {
	const { text, ...context } = request;
	const { device, runtime, project } = await target(native, request);
	if (
		device.status !== "online" ||
		!runtime.runtimeType ||
		runtime.status !== "running" ||
		!runtime.available ||
		!runtime.configured ||
		!runtime.present ||
		!runtime.active
	)
		throw new AccountDenied();
	const fingerprint = scope(origin, native, request);
	const payload = hash(text);
	const db = await journal(directory);
	try {
		// Ordinary create-and-start is not idempotent across native sessions. Keep the reservation even if its response is lost.
		const fresh = db
			.prepare(
				"insert into executions(id,scope,payload,expected_cwd) values(?,?,?,?) on conflict(id) do nothing",
			)
			.run(request.executionId, fingerprint, payload, project.workspacePath);
		if (!fresh.changes) {
			const row = db
				.prepare(
					"select scope,payload,session,confirmed_cwd from executions where id=?",
				)
				.get(request.executionId);
			if (!row || row.scope !== fingerprint || row.payload !== payload)
				throw new AccountDenied();
			return row.session
				? ExternalRuntimeAccepted.parse({
						...context,
						sessionRef: row.session,
						workspace: workspace(row.confirmed_cwd),
					})
				: null;
		}
		const { session: created, connectorResult } = started.parse(
			await native.request("/sessions/create-and-start", {
				connectorId: device.id,
				projectId: project.id,
				runtime: runtime.runtimeType,
				runtimeId: runtime.runtimeId,
				content: text,
				clientMessageId: request.executionId,
			}),
		);
		if (
			created.connectorId !== device.id ||
			created.runtimeId !== runtime.runtimeId ||
			connectorResult.ok === false ||
			connectorResult.accepted === false ||
			connectorResult.messageAccepted === false ||
			(connectorResult.sessionId !== undefined &&
				connectorResult.sessionId !== created.id) ||
			(connectorResult.runtimeId !== undefined &&
				connectorResult.runtimeId !== runtime.runtimeId)
		)
			throw Error("Unconfirmed execution");
		if (
			(created.cwd && created.cwd !== project.workspacePath) ||
			(connectorResult.cwd && connectorResult.cwd !== project.workspacePath)
		)
			throw Error("Workspace mismatch");
		const accepted = ExternalRuntimeAccepted.parse({
			...context,
			sessionRef: created.id,
			workspace: workspace(connectorResult.cwd),
		});
		db.prepare(
			"update executions set session=?, confirmed_cwd=? where id=?",
		).run(created.id, connectorResult.cwd ?? null, request.executionId);
		return accepted;
	} finally {
		db.close();
	}
}

export async function executionResult(
	directory: string,
	origin: string,
	native: Native,
	request: Query,
) {
	const db = await journal(directory);
	let row: Record<string, SQLOutputValue> | undefined;
	try {
		row = db
			.prepare(
				"select scope,session,expected_cwd,confirmed_cwd from executions where id=?",
			)
			.get(request.executionId);
	} finally {
		db.close();
	}
	if (!row) return null;
	if (
		row.scope !== scope(origin, native, request) ||
		(request.sessionRef && request.sessionRef !== row.session)
	)
		throw new AccountDenied();
	if (typeof row.session !== "string") return null;
	const { project } = await target(native, request);
	if (project.workspacePath !== row.expected_cwd) throw new AccountDenied();
	const base = `/sessions/${encodeURIComponent(row.session)}`;
	const current = snapshot.parse(
		await native.request(`${base}/snapshot?limit=100`),
	);
	if (
		current.session.id !== row.session ||
		current.session.connectorId !== request.deviceRef ||
		current.session.runtimeId !== request.runtimeRef ||
		(current.state &&
			(current.state.sessionId !== row.session ||
				current.state.runtimeId !== request.runtimeRef)) ||
		(current.session.cwd && current.session.cwd !== row.expected_cwd)
	)
		throw new AccountDenied();
	const context = {
		...request,
		sessionRef: row.session,
		workspace: workspace(row.confirmed_cwd),
	};
	// Walk back to this execution's original user message. A later native turn must never supply its reply.
	let page = current.timeline;
	let before = Number.POSITIVE_INFINITY;
	let messages: z.infer<typeof item>[] = [];
	while (true) {
		if (
			page.items.some(
				(i) => i.sessionId !== row.session || i.orderSeq >= before,
			)
		)
			throw Error("Invalid native timeline");
		messages = page.items.concat(messages);
		if (
			messages.some(
				(i) =>
					i.type === "message" &&
					i.role === "user" &&
					i.source.clientMessageId === request.executionId,
			) ||
			!page.hasMore
		)
			break;
		if (page.items.length === 0) throw Error("Empty native timeline page");
		before = Math.min(...page.items.map((i) => i.orderSeq));
		const prior = timeline
			.extend({ sessionId: ref })
			.parse(
				await native.request(
					`${base}/timeline?mode=history&limit=100&beforeOrderSeq=${before}`,
				),
			);
		if (prior.sessionId !== row.session) throw new AccountDenied();
		page = prior;
	}
	messages.sort((a, b) => a.orderSeq - b.orderSeq);
	const index = messages.findIndex(
		(i) =>
			i.type === "message" &&
			i.role === "user" &&
			i.source.clientMessageId === request.executionId,
	);
	const text: string[] = [];
	let laterTurn = false;
	if (index >= 0) {
		for (const entry of messages.slice(index + 1)) {
			if (entry.type !== "message") continue;
			if (entry.role === "user") {
				laterTurn = true;
				break;
			}
			if (entry.role === "assistant" && entry.status === "done") {
				const content = z.object({ text: z.string() }).safeParse(entry.content);
				if (content.success && content.data.text) text.push(content.data.text);
			}
		}
	}
	if (text.length && (laterTurn || current.state?.status === "idle"))
		return ExternalRuntimeResult.parse({
			...context,
			status: "completed",
			text: text.join("\n"),
		});
	if (index >= 0 && !laterTurn) {
		const status = current.state?.status;
		if (status === "error" || status === "blocked")
			return ExternalRuntimeResult.parse({ ...context, status: "failed" });
		if (status === "running")
			return ExternalRuntimeResult.parse({ ...context, status: "running" });
	}
	return ExternalRuntimePendingResultV2.parse({
		...context,
		schemaVersion: 2,
		status: "result_pending_unknown",
	});
}

export function streamCompletedResult(
	result: Extract<Result, { status: "completed" }>,
) {
	const { text, ...receipt } = result;
	const header = ExternalRuntimeResultHeaderV2.parse({
		...receipt,
		schemaVersion: 2,
		textBytes: Buffer.byteLength(text),
		sha256: createHash("sha256").update(text).digest("hex"),
	});
	const first = Buffer.from(`${JSON.stringify(header)}\n`);
	if (first.length > externalRuntimeResultRecordBytes)
		throw Error("Result header too large");
	let offset = 0;
	return new ReadableStream<Uint8Array>({
		start(controller) {
			controller.enqueue(first);
		},
		pull(controller) {
			if (offset === text.length) {
				controller.close();
				return;
			}
			let end = Math.min(text.length, offset + externalRuntimeResultPageUnits);
			// Keep the two UTF-16 units of a scalar in the same JSON page.
			if (
				end < text.length &&
				text.charCodeAt(end - 1) >= 0xd800 &&
				text.charCodeAt(end - 1) <= 0xdbff
			)
				end--;
			controller.enqueue(
				Buffer.from(`${JSON.stringify(text.slice(offset, end))}\n`),
			);
			offset = end;
		},
	});
}

type Result = z.infer<typeof ExternalRuntimeResult>;
