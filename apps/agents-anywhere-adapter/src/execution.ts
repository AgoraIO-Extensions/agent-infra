import { createHash, randomUUID } from "node:crypto";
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
	ExternalRuntimeUnsent,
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
	projectId: ref.nullish(),
	cwd: ref.nullish(),
});
const sessionCapabilities = z.object({
	capabilities: z.array(
		z.object({
			capabilityId: ref,
			supported: z.boolean(),
			allowed: z.boolean(),
			available: z.boolean(),
			sessionId: ref.nullish(),
		}),
	),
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
const timelinePageSize = 100;
// shortcut: 16 pages, bounded by the 30-second provider request deadline; raise with a paged result contract.
const maximumTimelinePages = 16;
const maximumTimelineItems = maximumTimelinePages * timelinePageSize;
// Native requests are aborted at 30s. Keep an in-flight claim beyond that bound.
const continuationClaimLeaseMs = 35_000;
const timeline = z.object({
	items: z.array(item).max(timelinePageSize),
	hasMore: z.boolean(),
});
const messageContent = z.object({ text: z.string() });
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
 create table if not exists executions (id text primary key, scope text not null, payload text not null, session text, expected_cwd text not null, confirmed_cwd text);
 create table if not exists continuations (id text primary key, session text not null);
 create table if not exists continuation_preparations (id text primary key, previous_id text not null, claim text, claimed_at integer, native_started integer not null default 0);`);
		try {
			db.exec("alter table continuation_preparations add column claim text");
		} catch {}
		try {
			db.exec(
				"alter table continuation_preparations add column claimed_at integer",
			);
		} catch {}
		try {
			// Older preparations cannot prove whether a native write was attempted.
			db.exec(
				"alter table continuation_preparations add column native_started integer not null default 1",
			);
		} catch {}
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

async function availableTarget(native: Native, request: Query) {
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
	return { device, runtime, project };
}

export async function submitExecution(
	directory: string,
	origin: string,
	native: Native,
	request: Submit,
) {
	const { text, previousExecutionId, ...context } = request;
	const fingerprint = scope(origin, native, request);
	const payload = hash(
		previousExecutionId ? [previousExecutionId, text] : text,
	);
	const db = await journal(directory);
	let continuationClaim: string | undefined;
	try {
		// A continuation can reserve its durable pre-send proof using the original
		// verified workspace, even while the native project is temporarily unavailable.
		const initialTarget = previousExecutionId
			? undefined
			: await availableTarget(native, request);
		let expectedCwd = initialTarget?.project.workspacePath;
		let priorSession: string | undefined;
		if (previousExecutionId) {
			const prior = db
				.prepare(
					"select scope,session,confirmed_cwd from executions where id=?",
				)
				.get(previousExecutionId);
			if (
				previousExecutionId === request.executionId ||
				!prior ||
				prior.scope !==
					scope(origin, native, {
						...context,
						executionId: previousExecutionId,
					}) ||
				typeof prior.session !== "string" ||
				typeof prior.confirmed_cwd !== "string"
			)
				throw new AccountDenied();
			priorSession = prior.session;
			expectedCwd = prior.confirmed_cwd;
		}
		if (!expectedCwd) throw new AccountDenied();
		db.exec("begin immediate");
		// Ordinary create-and-start is not idempotent across native sessions. Keep the reservation even if its response is lost.
		const fresh = db
			.prepare(
				"insert into executions(id,scope,payload,expected_cwd) values(?,?,?,?) on conflict(id) do nothing",
			)
			.run(request.executionId, fingerprint, payload, expectedCwd);
		if (fresh.changes && priorSession && previousExecutionId) {
			db.prepare("insert into continuations(id, session) values(?, ?)").run(
				request.executionId,
				priorSession,
			);
			db.prepare(
				"insert into continuation_preparations(id, previous_id, native_started) values (?,?,0)",
			).run(request.executionId, previousExecutionId);
		}
		db.exec("commit");
		const { device, runtime, project } =
			initialTarget ?? (await availableTarget(native, request));
		if (project.workspacePath !== expectedCwd) throw new AccountDenied();
		if (!fresh.changes) {
			const row = db
				.prepare(
					"select scope,payload,session,confirmed_cwd from executions where id=?",
				)
				.get(request.executionId);
			if (!row || row.scope !== fingerprint || row.payload !== payload)
				throw new AccountDenied();
			if (row.session)
				return ExternalRuntimeAccepted.parse({
					...context,
					sessionRef: row.session,
					workspace: workspace(row.confirmed_cwd),
				});
			if (
				!priorSession ||
				!db
					.prepare("select 1 from continuation_preparations where id=?")
					.get(request.executionId)
			)
				return null;
		}
		let created: z.infer<typeof session>;
		let connectorResult: z.infer<typeof started>["connectorResult"];
		if (priorSession) {
			const base = `/sessions/${encodeURIComponent(priorSession)}`;
			const original = snapshot
				.extend({ effectiveCapabilities: sessionCapabilities })
				.parse(await native.request(`${base}/snapshot?limit=1`));
			created = original.session;
			if (
				!original.effectiveCapabilities.capabilities.some(
					(c) =>
						c.capabilityId === "session.send_message" &&
						c.supported &&
						c.allowed &&
						c.available &&
						(!c.sessionId || c.sessionId === priorSession),
				)
			)
				throw new AccountDenied();
			if (
				created.id !== priorSession ||
				created.connectorId !== device.id ||
				created.runtimeId !== runtime.runtimeId ||
				created.projectId !== project.id ||
				created.cwd !== project.workspacePath
			)
				throw new AccountDenied();
			const claim = randomUUID();
			db.exec("begin immediate");
			const preparation = db
				.prepare(
					"select claim,claimed_at,native_started from continuation_preparations where id=?",
				)
				.get(request.executionId) as
				| { claim?: string; claimed_at?: number; native_started: number }
				| undefined;
			if (!preparation || preparation.native_started) {
				db.exec("rollback");
				return null;
			}
			if (
				preparation.claim &&
				(preparation.claimed_at ?? 0) > Date.now() - continuationClaimLeaseMs
			) {
				db.exec("rollback");
				return null;
			}
			db.prepare(
				"update continuation_preparations set claim=?,claimed_at=? where id=?",
			).run(claim, Date.now(), request.executionId);
			db.exec("commit");
			continuationClaim = claim;
			let alreadySent = original.timeline.items.some(
				(entry) => entry.source.clientMessageId === request.executionId,
			);
			let history = original.timeline;
			let before = Number.POSITIVE_INFINITY;
			for (
				let page = 1;
				!alreadySent && history.hasMore && page < maximumTimelinePages;
				page++
			) {
				const oldest = history.items.at(0)?.orderSeq;
				if (oldest === undefined || oldest >= before) break;
				before = oldest;
				history = timeline.parse(
					await native.request(
						`${base}/timeline?mode=history&limit=${timelinePageSize}&beforeOrderSeq=${oldest}`,
					),
				);
				alreadySent = history.items.some(
					(entry) => entry.source.clientMessageId === request.executionId,
				);
			}
			if (alreadySent) {
				connectorResult = {
					ok: true,
					sessionId: created.id,
					runtimeId: runtime.runtimeId,
					cwd: created.cwd,
				};
			} else {
				// A timeout or lost response after this durable barrier permits only lookup.
				const reserved = db
					.prepare(
						"update continuation_preparations set native_started=1 where id=? and claim=? and native_started=0",
					)
					.run(request.executionId, claim);
				if (!reserved.changes) return null;
				const response = z
					.object({
						ok: z.literal(true),
						result: started.shape.connectorResult,
					})
					.parse(
						await native.request(`${base}/runtime/messages`, {
							content: text,
							clientMessageId: request.executionId,
						}),
					);
				connectorResult = response.result;
			}
		} else {
			({ session: created, connectorResult } = started.parse(
				await native.request("/sessions/create-and-start", {
					connectorId: device.id,
					projectId: project.id,
					runtime: runtime.runtimeType,
					runtimeId: runtime.runtimeId,
					content: text,
					clientMessageId: request.executionId,
				}),
			));
		}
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
		const confirmedCwd =
			connectorResult.cwd ?? (priorSession ? created.cwd : null);
		const accepted = ExternalRuntimeAccepted.parse({
			...context,
			sessionRef: created.id,
			workspace: workspace(confirmedCwd),
		});
		db.prepare(
			"update executions set session=?, confirmed_cwd=? where id=?",
		).run(created.id, confirmedCwd ?? null, request.executionId);
		if (priorSession) {
			if (!continuationClaim) throw new AccountDenied();
			db.exec("begin immediate");
			db.prepare(
				"delete from continuation_preparations where id=? and claim=?",
			).run(request.executionId, continuationClaim);
			db.exec("commit");
			continuationClaim = undefined;
		}
		return accepted;
	} finally {
		if (continuationClaim) {
			try {
				db.exec("begin immediate");
				db.prepare(
					"update continuation_preparations set claim=null,claimed_at=null where id=? and claim=?",
				).run(request.executionId, continuationClaim);
				db.exec("commit");
			} catch {
				try {
					db.exec("rollback");
				} catch {}
			}
		}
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
				"select e.scope,e.session,e.expected_cwd,e.confirmed_cwd,c.session as resume_session,p.previous_id,p.native_started from executions e left join continuations c on c.id=e.id left join continuation_preparations p on p.id=e.id where e.id=?",
			)
			.get(request.executionId);
	} finally {
		db.close();
	}
	if (!row) return null;
	const sessionRef = row.session ?? row.resume_session;
	if (
		row.scope !== scope(origin, native, request) ||
		(request.sessionRef && request.sessionRef !== sessionRef)
	)
		throw new AccountDenied();
	if (
		typeof row.previous_id === "string" &&
		row.native_started === 0 &&
		!request.sessionRef
	) {
		await target(native, request);
		return ExternalRuntimeUnsent.parse({
			...request,
			status: "continuation_not_sent",
			previousExecutionId: row.previous_id,
		});
	}
	if (typeof sessionRef !== "string") return null;
	const { project } = await target(native, request);
	if (project.workspacePath !== row.expected_cwd) throw new AccountDenied();
	const base = `/sessions/${encodeURIComponent(sessionRef)}`;
	const current = snapshot.parse(
		await native.request(`${base}/snapshot?limit=${timelinePageSize}`),
	);
	if (
		current.session.id !== sessionRef ||
		current.session.connectorId !== request.deviceRef ||
		current.session.runtimeId !== request.runtimeRef ||
		(current.state &&
			(current.state.sessionId !== sessionRef ||
				current.state.runtimeId !== request.runtimeRef)) ||
		(row.resume_session &&
			(current.session.projectId !== project.id ||
				current.session.cwd !== row.expected_cwd)) ||
		(current.session.cwd && current.session.cwd !== row.expected_cwd)
	)
		throw new AccountDenied();
	const context = {
		...request,
		sessionRef,
		workspace: workspace(row.confirmed_cwd),
	};
	// Read newest to oldest. Crossing a later user message discards that turn's reply.
	let page = current.timeline;
	let before = Number.POSITIVE_INFINITY;
	let foundOriginal = false;
	let laterTurn = false;
	let pagesRead = 0;
	let itemsRead = 0;
	const text: string[] = [];
	while (true) {
		pagesRead++;
		itemsRead += page.items.length;
		if (pagesRead > maximumTimelinePages || itemsRead > maximumTimelineItems)
			throw Error("Native timeline exceeds limit");
		if (
			page.items.some(
				(entry) => entry.sessionId !== sessionRef || entry.orderSeq >= before,
			)
		)
			throw Error("Invalid native timeline");
		// Sort only the current page. Equal orderSeq values keep the provider's tie order.
		page.items.sort((a, b) => a.orderSeq - b.orderSeq);
		const first = page.items[0];
		for (const entry of page.items.reverse()) {
			if (entry.type !== "message") continue;
			if (entry.role === "user") {
				if (entry.source.clientMessageId === request.executionId) {
					foundOriginal = true;
					break;
				}
				laterTurn = true;
				text.length = 0;
			} else if (entry.role === "assistant" && entry.status === "done") {
				const content = messageContent.safeParse(entry.content);
				if (content.success && content.data.text) text.push(content.data.text);
			}
		}
		if (foundOriginal || !page.hasMore) break;
		if (!first) throw Error("Empty native timeline page");
		before = first.orderSeq;
		const prior = timeline
			.extend({ sessionId: ref })
			.parse(
				await native.request(
					`${base}/timeline?mode=history&limit=${timelinePageSize}&beforeOrderSeq=${before}`,
				),
			);
		if (prior.sessionId !== sessionRef) throw new AccountDenied();
		page = prior;
	}
	if (!row.session && row.resume_session) {
		// A reserved continuation is accepted only after its own clientMessageId is observed.
		if (
			!foundOriginal ||
			current.session.projectId !== project.id ||
			current.session.cwd !== project.workspacePath
		)
			return null;
		const recovered = await journal(directory);
		try {
			recovered
				.prepare(
					"update executions set session=?, confirmed_cwd=? where id=? and session is null",
				)
				.run(sessionRef, current.session.cwd, request.executionId);
		} finally {
			recovered.close();
		}
		context.workspace = workspace(current.session.cwd);
	}
	if (
		foundOriginal &&
		text.length &&
		(laterTurn || current.state?.status === "idle")
	)
		return ExternalRuntimeResult.parse({
			...context,
			status: "completed",
			text: text.reverse().join("\n"),
		});
	if (foundOriginal && !laterTurn) {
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
