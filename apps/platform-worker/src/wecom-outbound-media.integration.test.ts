import { createHash, generateKeyPairSync, randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FakeObjectStorageV1 } from "@agent-infra/object-storage";
import {
	type ConversationNormalizedEventV1,
	createConversationEventUseCaseV1,
	createWecomChannelV1,
	createWecomDeliveryV1,
	type WecomAuthorizationPortV1,
	type WecomIdentityPortV1,
	type WecomMessageV1,
	type WecomSendPortV1,
	wecomChannelIdV1,
} from "@agent-infra/platform-core";
import {
	PostgresConversationEventTransactionV1,
	PostgresWecomChannelV1,
	PostgresWecomConnectionsV1,
} from "@agent-infra/platform-store";
import { createWecomReplyEncryptorV1 } from "@agent-infra/wecom";
import {
	createWecomReplyDecryptorV1,
	parseWecomAnswerReferencesV1,
} from "@agent-infra/wecom/worker";
import postgres from "postgres";
import {
	afterAll,
	beforeAll,
	describe,
	expect,
	it,
	onTestFinished,
	vi,
} from "vitest";
import { transitionFromEvent } from "../../../packages/platform-core/src/conversation-dispatch-transition.js";
import { migratePlatformDatabase } from "../../../packages/platform-store/src/migrate.js";
import {
	type PostgresTestDatabase,
	startPostgresTestDatabase,
} from "../../../packages/platform-store/src/postgres-test.js";
import { startWecomLoopback } from "../../../packages/platform-store/src/wecom-loopback.fixture.js";
import { completeWecomExecutionFixture } from "../../../packages/platform-store/src/wecom-receipt.fixture.js";
import { createWecomMediaV1 } from "./wecom-media.js";
import { createPlatformWecomWorkerV1 } from "./wecom-worker.js";

// #3229 的文件权限与投递覆盖真实 PostgreSQL。长连接交接用例另经固定 SDK 连接本地协议服务。
const SENTINEL_CONTENT = "SENTINEL-FILE-CONTENT-3229";
const userDirectory = {
	resolveUser: async (userId: string) => ({
		schemaVersion: 1 as const,
		userId,
		accountStatus: "active" as const,
		organizationIds: ["controlled-org"],
		authorizationRevision: "identity-1",
	}),
};
const identity: WecomIdentityPortV1 = {
	resolveSender: async (scope) => userDirectory.resolveUser(scope.senderId),
	activeUsers: async (ids) => ids,
};
const base: WecomMessageV1 = {
	providerId: "provider-1",
	agentId: "wecom_outbound_agent",
	bindingReference: "wecom_outbound_binding",
	kind: "wecom_bot",
	senderId: "sender_a",
	peerId: "sender_a",
	conversationType: "single",
	threadId: null,
	eventId: "event",
	text: "生成报告",
	replyHandle: "protected_fixture",
	replyExpiresAt: "2099-01-01T00:00:00Z",
};
const channelId = wecomChannelIdV1(base);
let revoked = false;
const authorization: WecomAuthorizationPortV1 = {
	async authorize(scope) {
		if (revoked) return { outcome: "denied", actorId: scope.senderId };
		return {
			outcome: "allowed",
			authority: {
				managementRevision: 1,
				channelRevision: "channels_1",
				actor: {
					schemaVersion: 1,
					actorId: scope.senderId,
					agentId: scope.agentId,
					channelId: wecomChannelIdV1(scope),
					authorizationRevision: "authorization_1",
					supportsSupplementaryInstruction: false,
					taskBoundary: {
						schemaVersion: 1,
						principal: { kind: "user", id: scope.senderId },
						agentId: scope.agentId,
						channelId: wecomChannelIdV1(scope),
						identityRevision: "identity-1",
						agentAuthorizationRevision: "authorization_1",
						accessSources: [
							{ kind: "organization", organizationId: "controlled-org" },
						],
					},
				},
			},
		};
	},
};
const configuration = {
	schemaVersion: 1,
	agentId: base.agentId,
	revision: 1,
	source: {
		kind: "standard",
		templateId: "codex",
		imageDigest: `sha256:${"a".repeat(64)}`,
		admissionRevision: "admitted",
		allowedEnvironmentKeys: [],
		allowedSecretKeys: [],
		platformManagedKeys: [],
		connectionEnabled: false,
	},
	modelConfiguration: {
		catalogRevision: "catalog_1",
		options: [
			{
				optionId: "model_1",
				endpointId: "endpoint_1",
				modelId: "model_1",
				reasoningLevels: ["low"],
				credential: { secretId: "fixture_secret", version: 1, isSet: true },
			},
		],
		defaultOptionId: "model_1",
		defaultReasoningLevel: "low",
	},
	actions: [],
	actionSetRevision: "actions_1",
	environment: [],
	secrets: [],
	channels: [{ kind: base.kind, bindingReference: base.bindingReference }],
	channelRevision: "channels_1",
};

// 字节按真实格式构造，类型由内容识别。
const png = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
	"base64",
);
const pdf = Buffer.from(
	`%PDF-1.4\n1 0 obj\n<< /Title (${SENTINEL_CONTENT}) >>\nendobj\ntrailer\n<<>>\n%%EOF\n`,
);
const mp4 = Buffer.concat([
	Buffer.from("000000186674797069736f6d0000020069736f6d69736f32", "hex"),
	Buffer.from("0000000866726565", "hex"),
]);
const zip = Buffer.concat([
	Buffer.from("504b0304140000000000", "hex"),
	Buffer.alloc(40, 0),
]);

let db: PostgresTestDatabase;
let sql: ReturnType<typeof postgres>;
let store: PostgresWecomChannelV1;
let media: ReturnType<typeof createWecomMediaV1>;
let channel: ReturnType<typeof createWecomChannelV1>;
const storage = new FakeObjectStorageV1();

async function seedAgent(agentId: string, bindingReference: string) {
	await sql`insert into platform.agents (id,current_configuration_revision,authorization_revision) values (${agentId},1,'authorization_1')`;
	await sql`insert into platform.agent_applications (id,agent_id,applicant_id,name,description,status,trace_id,request_id,submitted_at,management_revision,approval_revision,service_availability,desired_state,workload_revision,fence) values (${`app_${agentId}`},${agentId},'owner_1','Fixture','Fixture','available','trace_1','request_1',now(),1,1,'ready','running',1,1)`;
	await sql`insert into platform.agent_owners (agent_id,owner_id,created_at) values (${agentId},'owner_1',now())`;
	await sql`insert into platform.agent_availability (agent_id,target_type,target_id) values (${agentId},'organization','controlled-org')`;
	await sql`insert into platform.agent_configuration_revisions (agent_id,revision,source_reference,configuration,created_at) values (${agentId},1,'fixture',${sql.json({ ...configuration, agentId, channels: [{ kind: base.kind, bindingReference }] })},now())`;
}
beforeAll(async () => {
	db = await startPostgresTestDatabase("wecom-outbound-media");
	await migratePlatformDatabase(db);
	sql = postgres(db.databaseUrl, { max: 2 });
	store = new PostgresWecomChannelV1({
		confirmSavedPersonalRelayKey: async () => true,
		...db,
		userDirectory,
		identity,
	});
	media = createWecomMediaV1({
		databaseUrl: db.databaseUrl,
		storage,
		authorization,
		identity,
		state: store,
	});
	channel = createWecomChannelV1({ authorization, store });
	await seedAgent(base.agentId, base.bindingReference);
	// 三方 FileLimits：企微 Channel 声明不含 zip。
	const expiresAt = new Date(Date.now() + 86_400_000);
	const types = ["application/pdf", "image/png", "video/mp4"];
	for (const [scope, agentId, channel, mediaTypes] of [
		["deployment", "", "", [...types, "application/zip"]],
		["agent", base.agentId, "", [...types, "application/zip"]],
		["channel", base.agentId, channelId, types],
	] as const)
		await sql`insert into platform.file_limit_declarations (scope,agent_id,channel_id,revision,expires_at,max_bytes,media_types,idempotency_key,request_digest,updated_at,updated_by) values (${scope},${agentId},${channel},1,${expiresAt},${1024 * 1024},${sql.json([...mediaTypes])},${`fixture-${scope}`},${"0".repeat(64)},now(),'system_admin')`;
}, 120_000);
afterAll(async () => {
	await media?.close();
	await store?.close();
	await sql?.end();
	await db?.stop();
});

async function seedSender(senderId: string) {
	const keyId = `fixture-key:personal:${senderId}`;
	await sql`insert into platform.relay_key_subjects (purpose, subject_id, last_version, current_version)
		values ('personal', ${senderId}, 1, 1) on conflict (purpose, subject_id) do nothing`;
	await sql`insert into platform.relay_key_versions (purpose, subject_id, key_version, key_id, ciphertext)
		values ('personal', ${senderId}, 1, ${keyId}, ${sql.json({ purpose: "personal", subjectId: senderId, keyId, keyVersion: 1 })})
		on conflict do nothing`;
}

/** 完成的执行：回答正文与按顺序发布的结果文件（对象写入 Fake 存储，记录与 V2 事件一致）。 */
type ResultFile = {
	readonly name: string;
	readonly mediaType: string;
	readonly bytes: Buffer;
	readonly workspaceReference: string | null;
};
async function completed(
	senderId: string,
	answer: string,
	files: readonly ResultFile[],
) {
	await sql`update platform.wecom_receipts set delivery_status='abandoned' where delivery_status in ('pending','claimed','sending')`;
	await seedSender(senderId);
	const accepted = await channel.receive({
		...base,
		senderId,
		peerId: senderId,
		eventId: `${senderId}-event`,
	});
	if (accepted.outcome !== "accepted") throw new Error("Expected receipt");
	const { executionId, conversationId } = accepted.receipt;
	if (!executionId || !conversationId) throw new Error("Expected execution");
	return {
		receiptId: accepted.receipt.receiptId,
		fileIds: await persistResults(
			senderId,
			answer,
			files,
			executionId,
			conversationId,
		),
	};
}

async function persistResults(
	senderId: string,
	answer: string,
	files: readonly ResultFile[],
	executionId: string,
	conversationId: string,
) {
	const events = files.length + 1;
	await sql`update platform.conversation_executions
		set status='completed',last_event_sequence=${events},last_runtime_cursor=${`runtime-${senderId}-${events}`}
		where execution_id=${executionId}`;
	await sql`update platform.conversations set last_conversation_cursor=${events} where id=${conversationId}`;
	const event = async (sequence: number, payload: Record<string, unknown>) =>
		sql`insert into platform.conversation_events
			(event_id,conversation_id,execution_id,adapter_event_key,sequence,
			 conversation_cursor,event_type,event_payload,event_digest,runtime_cursor,occurred_at,source)
			values (${`${senderId}-event-${sequence}`},${conversationId},${executionId},
			 ${`${senderId}-${sequence}`},${sequence},${sequence},${payload.type as string},
			 ${sql.json(payload as postgres.JSONValue)},${createHash("sha256").update(`${senderId}-${sequence}`).digest("hex")},
			 ${`runtime-${senderId}-${sequence}`},now(),'runtime')`;
	await event(1, { type: "text.delta", text: answer });
	const fileIds: string[] = [];
	for (const [index, file] of files.entries()) {
		const objectRef = randomUUID();
		const descriptor = {
			name: file.name,
			mediaType: file.mediaType,
			sizeBytes: file.bytes.byteLength,
			sha256: createHash("sha256").update(file.bytes).digest("hex"),
		};
		const stored = await storage.upload({
			objectRef,
			descriptor,
			expiresAt: new Date(Date.now() + 60_000).toISOString(),
			body: new Blob([file.bytes]).stream(),
		});
		const fileId = `${senderId}-file-${index}`;
		fileIds.push(fileId);
		const record = {
			fileId,
			objectRef,
			kind: "result" as const,
			idempotencyKey: `${fileId}-key`,
			actorId: senderId,
			agentId: base.agentId,
			channelId,
			conversationId,
			executionId,
			messageId: null,
			sessionGeneration: 1,
			status: "available" as const,
			descriptor,
			objectVersion: stored.version,
			etag: stored.etag,
			createdAt: new Date().toISOString(),
			updatedAt: new Date().toISOString(),
			expiresAt: "2099-01-01T00:00:00.000Z",
			revision: 2,
			workspaceReference: file.workspaceReference,
		};
		await sql`insert into platform.files (file_id,actor_id,conversation_id,idempotency_key,record,updated_at)
			values (${fileId},${senderId},${conversationId},${record.idempotencyKey},${sql.json(record)},now())`;
		await event(index + 2, {
			type: "result.file",
			fileId,
			name: descriptor.name,
			mediaType: descriptor.mediaType,
			sizeBytes: descriptor.sizeBytes,
			workspaceReference: file.workspaceReference,
		});
	}
	await completeWecomExecutionFixture(sql, executionId);
	return fileIds;
}

/** 长连接传输替身：按 Worker 装配的方式核对 FileLimits，经出站文件客户端读取字节。 */
function transport(
	outcome: (index: number) => "sent" | "failed" | "unknown" = () => "sent",
) {
	const texts: string[] = [];
	const delivered: { kind: string; name: string; bytes: Buffer }[] = [];
	const outbound = media.outbound;
	if (!outbound) throw new Error("Expected outbound media");
	let calls = 0;
	const sender: WecomSendPortV1 = {
		async send(input) {
			texts.push(input.text);
			return "sent";
		},
		async planMedia(input) {
			const limits = await outbound.limits(input.scope);
			if (!limits) return null;
			return input.files.map((file) =>
				limits.mediaTypes.includes(file.mediaType)
					? "send"
					: "unsupported_type",
			);
		},
		async sendMedia(input) {
			const index = calls++;
			const bytes = await outbound.withSlot(() =>
				outbound.read({ ...input, signal: AbortSignal.timeout(5_000) }),
			);
			delivered.push({
				kind: input.file.kind,
				name: input.file.name,
				bytes: Buffer.from(bytes),
			});
			return outcome(index);
		},
	};
	return {
		texts,
		delivered,
		delivery: createWecomDeliveryV1({
			store,
			authorization,
			sender,
			answerReferences: parseWecomAnswerReferencesV1,
		}),
	};
}
const receiptMedia = (receiptId: string) =>
	sql<
		{ file_id: string; kind: string; status: string }[]
	>`select file_id,kind,status from platform.wecom_receipt_media where receipt_id=${receiptId} order by ordinal`;
const deliveryStatus = async (receiptId: string) =>
	(
		await sql<
			{ delivery_status: string }[]
		>`select delivery_status from platform.wecom_receipts where id=${receiptId}`
	)[0]?.delivery_status;

describe("WeCom long-connection outbound media (#3229)", {
	timeout: 60_000,
}, () => {
	const logged: string[] = [];
	beforeAll(() => {
		for (const method of ["log", "info", "warn", "error", "debug"] as const)
			vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
				logged.push(JSON.stringify(args));
			});
	});

	it("AC-1/AC-2: sends PNG, PDF and MP4 after the rewritten text in reference order", async () => {
		const answer = [
			"视频 [演示](sandbox:out/demo.mp4)，报告 [季度报告](sandbox:out/report.pdf)，",
			"图表 ![趋势](sandbox:out/chart.png)，压缩包 [打包](sandbox:out/all.zip)，",
			"缺失 [草稿](sandbox:out/draft.md)，代码 `sandbox:out/x`。",
		].join("\n");
		const { receiptId, fileIds } = await completed("sender_ac1", answer, [
			{
				name: "chart.png",
				mediaType: "image/png",
				bytes: png,
				workspaceReference: "out/chart.png",
			},
			{
				name: "report.pdf",
				mediaType: "application/pdf",
				bytes: pdf,
				workspaceReference: "out/report.pdf",
			},
			{
				name: "demo.mp4",
				mediaType: "video/mp4",
				bytes: mp4,
				workspaceReference: "out/demo.mp4",
			},
			{
				name: "all.zip",
				mediaType: "application/zip",
				bytes: zip,
				workspaceReference: "out/all.zip",
			},
		]);
		const t = transport();
		expect(await t.delivery.dispatch()).toBe(true);
		expect(t.texts).toEqual([
			[
				"视频 demo.mp4（见下方文件），报告 report.pdf（见下方文件），",
				"图表 chart.png（见下方文件），压缩包 all.zip（类型不支持，未发送），",
				"缺失 draft.md（未发布），代码 `sandbox:out/x`。",
			].join("\n"),
		]);
		expect(t.delivered.map(({ kind, name }) => [kind, name])).toEqual([
			["video", "demo.mp4"],
			["file", "report.pdf"],
			["image", "chart.png"],
		]);
		// 读取的是固定版本的原始字节。
		expect(t.delivered[0]?.bytes.equals(mp4)).toBe(true);
		expect(t.delivered[1]?.bytes.equals(pdf)).toBe(true);
		expect(t.delivered[2]?.bytes.equals(png)).toBe(true);
		expect(await receiptMedia(receiptId)).toEqual([
			{ file_id: fileIds[2], kind: "video", status: "sent" },
			{ file_id: fileIds[1], kind: "file", status: "sent" },
			{ file_id: fileIds[0], kind: "image", status: "sent" },
		]);
		expect(await deliveryStatus(receiptId)).toBe("sent");
	});

	it("AC-3: records unknown for a failed media send and never resends accepted media", async () => {
		const { receiptId } = await completed(
			"sender_ac3",
			"[a](sandbox:out/a.png) [b](sandbox:out/b.pdf)",
			[
				{
					name: "a.png",
					mediaType: "image/png",
					bytes: png,
					workspaceReference: "out/a.png",
				},
				{
					name: "b.pdf",
					mediaType: "application/pdf",
					bytes: pdf,
					workspaceReference: "out/b.pdf",
				},
			],
		);
		const t = transport((index) => (index === 0 ? "sent" : "unknown"));
		expect(await t.delivery.dispatch()).toBe(true);
		expect(await deliveryStatus(receiptId)).toBe("unknown");
		expect((await receiptMedia(receiptId)).map((row) => row.status)).toEqual([
			"sent",
			"unknown",
		]);
		// 恢复与再次投递都不会重新发送已受理或未确认的媒体。
		await sql`update platform.wecom_receipts set lease_until=now()-interval '1 second' where id=${receiptId}`;
		expect(await t.delivery.dispatch()).toBe(false);
		expect(t.delivered).toHaveLength(2);
		expect(t.texts).toHaveLength(1);
	});

	it("AC-5: stops sending media after revocation and keeps file content out of persisted state and logs", async () => {
		const { receiptId } = await completed(
			"sender_ac5",
			"[a](sandbox:out/a.pdf) [b](sandbox:out/b.pdf)",
			[
				{
					name: "a.pdf",
					mediaType: "application/pdf",
					bytes: pdf,
					workspaceReference: "out/a.pdf",
				},
				{
					name: "b.pdf",
					mediaType: "application/pdf",
					bytes: pdf,
					workspaceReference: "out/b.pdf",
				},
			],
		);
		const t = transport((index) => {
			if (index === 0) revoked = true;
			return "sent";
		});
		try {
			expect(await t.delivery.dispatch()).toBe(true);
		} finally {
			revoked = false;
		}
		expect(t.delivered).toHaveLength(1);
		expect(await deliveryStatus(receiptId)).toBe("unknown");
		expect((await receiptMedia(receiptId)).map((row) => row.status)).toEqual([
			"sent",
			"failed",
		]);
		const persisted = JSON.stringify([
			await sql`select * from platform.wecom_receipts`,
			await sql`select * from platform.wecom_receipt_media`,
			await sql`select * from platform.audit_events where action like 'wecom.%'`,
		]);
		expect(persisted).not.toContain(SENTINEL_CONTENT);
		expect(logged.join("\n")).not.toContain(SENTINEL_CONTENT);
	});

	it("AC-5: the outbound file client denies revoked, swapped or replaced result files", async () => {
		const { fileIds } = await completed(
			"sender_reader",
			"[a](sandbox:out/a.pdf)",
			[
				{
					name: "a.pdf",
					mediaType: "application/pdf",
					bytes: pdf,
					workspaceReference: "out/a.pdf",
				},
			],
		);
		const [row] = await sql<
			{ conversation_id: string; record: { executionId: string } }[]
		>`select conversation_id,record from platform.files where file_id=${fileIds[0] ?? ""}`;
		if (!row) throw new Error("Expected file");
		const outbound = media.outbound;
		if (!outbound) throw new Error("Expected outbound media");
		const read = (changes: Record<string, unknown> = {}) =>
			outbound.read({
				scope: { ...base, senderId: "sender_reader", peerId: "sender_reader" },
				source: {
					actorId: "sender_reader",
					conversationId: row.conversation_id,
					executionId: row.record.executionId,
				},
				file: {
					fileId: fileIds[0] ?? "",
					name: "a.pdf",
					mediaType: "application/pdf",
					sizeBytes: pdf.byteLength,
					workspaceReference: "out/a.pdf",
					kind: "file",
				},
				revalidate: async () => true,
				signal: AbortSignal.timeout(5_000),
				...changes,
			});
		expect(Buffer.from(await read()).equals(pdf)).toBe(true);
		await expect(read({ revalidate: async () => false })).rejects.toThrow();
		await expect(
			read({
				source: {
					actorId: "sender_other",
					conversationId: row.conversation_id,
					executionId: row.record.executionId,
				},
			}),
		).rejects.toThrow();
		await expect(
			read({
				source: {
					actorId: "sender_reader",
					conversationId: row.conversation_id,
					executionId: "other-execution",
				},
			}),
		).rejects.toThrow();
		// 只读取记录中固定的对象版本；版本不一致时不回退到最新对象。
		await sql`update platform.files set record=jsonb_set(record,'{objectVersion}','"replaced-version"') where file_id=${fileIds[0] ?? ""}`;
		await expect(read()).rejects.toThrow();
	});
});

it("opens native waiting and delivers only cumulative answers on the original streams across a reconnect", async ({
	onTestFinished,
}) => {
	const binding = (agentId: string) => ({
		agentId,
		bindingReference: base.bindingReference,
		credentialVersion: "v1",
		botId: `bot_${agentId}`,
		secret: "fixture",
	});
	const first = binding(base.agentId);
	const second = binding("wecom_stream_other");
	await seedAgent(second.agentId, second.bindingReference);
	const alice = "stream_alice";
	const bob = "stream_bob";
	await Promise.all([seedSender(alice), seedSender(bob)]);
	let seedRejected = false;
	const provider = await startWecomLoopback((frame) => {
		if (
			frame.cmd === "aibot_respond_msg" &&
			frame.headers.req_id === "seed-retry" &&
			!seedRejected
		) {
			seedRejected = true;
			return { errcode: 40008, errmsg: "fixture rejection" };
		}
		return {};
	});
	onTestFinished(() => provider.close());
	const keys = generateKeyPairSync("rsa", {
		modulusLength: 3072,
		publicKeyEncoding: { format: "pem", type: "spki" },
		privateKeyEncoding: { format: "pem", type: "pkcs8" },
	});
	const revealReply = createWecomReplyDecryptorV1(keys.privateKey);
	let connected = 0;
	let pauseProgressFor: string | undefined;
	let unavailableFor: string | undefined;
	let unavailableAtCutoff: string | undefined;
	let authorizationChecks = 0;
	let cutoffAuthorizationChecks = 0;
	const progressAuthorizing = Promise.withResolvers<void>();
	const releaseProgress = Promise.withResolvers<void>();
	onTestFinished(() => releaseProgress.resolve());
	const worker = createPlatformWecomWorkerV1({
		confirmSavedPersonalRelayKey: async () => true,
		...db,
		identity: {
			...identity,
			async resolveSender(scope) {
				if (scope.senderId === unavailableFor && ++authorizationChecks === 2)
					throw new Error("Fixture directory temporarily unavailable");
				if (
					scope.senderId === unavailableAtCutoff &&
					++cutoffAuthorizationChecks > 2
				)
					throw new Error("Fixture directory unavailable for final and notice");
				if (scope.senderId === pauseProgressFor) {
					pauseProgressFor = undefined;
					progressAuthorizing.resolve();
					await releaseProgress.promise;
				}
				return identity.resolveSender(scope);
			},
		},
		userDirectory,
		observe: () => {},
		sender: {
			send: async () => {
				throw new Error("Unexpected fallback");
			},
		},
		connections: {
			bindings: async () => [first, second],
			endpoint: provider.endpoint,
			protectReply: createWecomReplyEncryptorV1(keys.publicKey),
			revealReply,
			observeConnection: (status) => {
				if (status === "connected") connected++;
			},
		},
	});
	onTestFinished(() => worker.close());
	const transaction = new PostgresConversationEventTransactionV1(db);
	onTestFinished(() => transaction.close());
	const events = createConversationEventUseCaseV1({ transaction });
	const poll = { timeout: 10000 };

	async function admit(
		botId: string,
		sender: string,
		request: string,
		waitForSeed = true,
		chatId = "group",
	) {
		const socket = provider.push(botId, sender, request, `msg-${request}`, {
			chatid: chatId,
		});
		if (waitForSeed)
			await expect
				.poll(async () => {
					await worker.progress();
					return provider.replies
						.filter((frame) => frame.requestId === request)
						.map((frame) => frame.stream);
				}, poll)
				.toEqual([
					expect.objectContaining({
						finish: false,
						content: "<think></think>",
					}),
				]);
		const findReceipt = () =>
			sql`select r.id,r.reply_handle,e.execution_id,e.conversation_id,e.session_generation::int,e.delivery_fence::int
			from platform.wecom_receipts r join platform.conversation_executions e on e.execution_id=r.execution_id
			where r.connection_bot_id=${botId} and r.actor_id=${sender}`;
		await expect.poll(async () => (await findReceipt()).length, poll).toBe(1);
		const [receipt] = await findReceipt();
		if (!receipt) throw new Error("Expected admitted execution");
		const route = (await revealReply(receipt.reply_handle)).websocket;
		if (!route) throw new Error("Expected WebSocket route");
		expect(route.requestId).toBe(request);
		let sequence = 0;
		const persist = async (event: ConversationNormalizedEventV1) => {
			const key = `${request}-${++sequence}`;
			const transition = transitionFromEvent(event);
			const decision = await events.persist({
				schemaVersion: 1,
				executionId: receipt.execution_id,
				conversationId: receipt.conversation_id,
				sessionGeneration: receipt.session_generation,
				deliveryFence: receipt.delivery_fence,
				adapterEventKey: key,
				runtimeCursor: key,
				occurredAt: new Date().toISOString(),
				event,
				...(transition ? { transition } : {}),
			});
			expect(decision.outcome).toBe("accepted");
		};
		await persist({ type: "execution.status", status: "processing" });
		const tool = {
			kind: "tool",
			operationRef: `tool-${request}`,
			attemptRef: `call-${request}`,
			toolId: "browser_navigate",
		} as const;
		await persist({
			schemaVersion: 2,
			type: "execution.operation",
			fact: { ...tool, phase: "intent" },
		});
		await persist({
			schemaVersion: 2,
			type: "execution.operation",
			fact: { ...tool, phase: "started", startedAt: new Date().toISOString() },
		});

		await persist({
			type: "reasoning.delta",
			kind: "summary",
			text: `思考[${request}]`,
		});
		await persist({
			type: "text.delta",
			text: "interim commentary",
			phase: "pending",
			itemRef: "pending-commentary",
		});
		if (waitForSeed) await worker.progress();
		expect(
			provider.replies.filter((frame) => frame.requestId === request),
		).toHaveLength(waitForSeed ? 1 : 0);
		await persist({
			type: "text.phase",
			phase: "commentary",
			itemRef: "pending-commentary",
		});
		return {
			request,
			socket,
			stream: route.streamId,
			connection: route.connectionId,
			receiptId: receipt.id,
			hidden: async () => {
				await persist({ type: "text.delta", text: "<Th" });
				await persist({ type: "text.delta", text: "Ink>不展示</th" });
			},
			answer: async () => {
				await persist({
					type: "text.delta",
					text: `ink>回答[${request}]<ThInK>隔离样本</think>🙂`,
					phase: "pending",
					itemRef: "pending-answer",
				});
				await persist({
					type: "text.phase",
					phase: "final_answer",
					itemRef: "pending-answer",
				});
			},
			appendText: (text: string) => persist({ type: "text.delta", text }),
			executionId: receipt.execution_id,
			finish: (status: "completed" | "failed" | "cancelled" = "completed") =>
				persist({ type: "execution.status", status }),
		};
	}
	const hasProgress = (request: string, content = `回答[${request}]🙂`) =>
		provider.replies.some(
			(f) =>
				f.requestId === request &&
				!f.stream.finish &&
				f.stream.content === content,
		);
	await worker.reconcile();
	await expect.poll(() => connected, poll).toBe(2);
	const [stale, other] = await Promise.all([
		admit(first.botId, alice, "old"),
		admit(second.botId, bob, "other"),
	]);
	await Promise.all([stale.hidden(), other.hidden()]);
	expect(await worker.progress()).toBe(0);
	await Promise.all([stale.answer(), other.answer()]);
	await worker.progress();
	await expect
		.poll(() => hasProgress(stale.request) && hasProgress(other.request), poll)
		.toBe(true);
	await other.appendText("<think>隔离样本</think>");
	expect(await worker.progress()).toBe(0);
	for (const delta of ["<ThInK>隔离样本", "继续隐藏</th"]) {
		await other.appendText(delta);
		expect(await worker.progress()).toBe(0);
	}
	for (const delta of [
		"ink><think>外层样本甲<think>内层样本乙",
		"</think>外层样本丙",
		"</think><think>外层样本甲<thought>内层样本乙",
		"</thought>外层样本丙",
		"</think><think>外层样本甲<thought>内层样本乙",
		"</think>相交样本丙",
	]) {
		await other.appendText(delta);
		expect(await worker.progress()).toBe(0);
	}
	const otherPrefix = "回答[other]🙂后文\n  ";
	await other.appendText("</thought>后文\n  ");
	await expect
		.poll(async () => {
			await worker.progress();
			return hasProgress(other.request, otherPrefix);
		}, poll)
		.toBe(true);
	for (const delta of ["<Th", "ink>隔离样本"]) {
		await other.appendText(delta);
		expect(await worker.progress()).toBe(0);
	}
	await other.appendText("</think>正文");
	const otherAnswer = `${otherPrefix}正文`;
	await expect
		.poll(async () => {
			await worker.progress();
			return hasProgress(other.request, otherAnswer);
		}, poll)
		.toBe(true);
	stale.socket.terminate();
	await expect.poll(() => connected, poll).toBe(3);
	const fresh = await admit(first.botId, bob, "fresh");
	expect(fresh.connection).not.toBe(stale.connection);
	await fresh.hidden();
	await fresh.answer();
	await worker.progress();
	await expect.poll(() => hasProgress(fresh.request), poll).toBe(true);
	const quickestSender = "stream_quickest";
	await seedSender(quickestSender);
	const quickest = await admit(second.botId, quickestSender, "quickest", false);
	await quickest.hidden();
	await quickest.answer();
	await quickest.finish();
	unavailableFor = quickestSender;
	await worker.dispatch();
	expect(
		provider.replies.some((frame) => frame.requestId === quickest.request),
	).toBe(false);
	const [deferred] =
		await sql`select delivery_status, final_route from platform.wecom_receipts where id=${quickest.receiptId}`;
	expect(deferred).toEqual({ delivery_status: "claimed", final_route: null });
	await expect
		.poll(async () => {
			await worker.dispatch();
			return provider.replies.filter(
				(frame) => frame.requestId === quickest.request,
			).length;
		}, poll)
		.toBe(2);
	expect(
		provider.replies
			.filter((frame) => frame.requestId === quickest.request)
			.map((frame) => frame.stream),
	).toEqual([
		{ id: quickest.stream, finish: false, content: "<think></think>" },
		{ id: quickest.stream, finish: true, content: "回答[quickest]🙂" },
	]);
	const racingSender = "stream_racing";
	await seedSender(racingSender);
	const racing = await admit(second.botId, racingSender, "racing", false);
	await racing.hidden();
	await racing.answer();
	pauseProgressFor = racingSender;
	await worker.progress();
	await progressAuthorizing.promise;
	await racing.finish();
	await worker.dispatch();
	releaseProgress.resolve();
	expect(
		provider.replies
			.filter((frame) => frame.requestId === racing.request)
			.map((frame) => frame.stream),
	).toEqual([
		{ id: racing.stream, finish: false, content: "<think></think>" },
		{ id: racing.stream, finish: true, content: "回答[racing]🙂" },
	]);
	const retrySender = "stream_seed_retry";
	await seedSender(retrySender);
	const retried = await admit(second.botId, retrySender, "seed-retry", false);
	await retried.hidden();
	await retried.answer();
	await expect
		.poll(async () => {
			await worker.progress();
			return hasProgress(retried.request);
		}, poll)
		.toBe(true);
	await retried.finish();
	await worker.dispatch();
	expect(
		provider.replies
			.filter((frame) => frame.requestId === retried.request)
			.map((frame) => frame.stream),
	).toEqual([
		{ id: retried.stream, finish: false, content: "<think></think>" },
		{ id: retried.stream, finish: false, content: "<think></think>" },
		{ id: retried.stream, finish: false, content: "回答[seed-retry]🙂" },
		{ id: retried.stream, finish: true, content: "回答[seed-retry]🙂\u200b" },
	]);
	const emptySender = "stream_empty";
	await seedSender(emptySender);
	const empty = await admit(second.botId, emptySender, "empty");
	await empty.appendText("<think>仅内部思考</think>");
	await empty.finish();
	await worker.dispatch();
	await worker.dispatch();
	expect(
		provider.replies
			.filter((frame) => frame.requestId === empty.request)
			.map((frame) => frame.stream),
	).toEqual([
		{ id: empty.stream, finish: false, content: "<think></think>" },
		{ id: empty.stream, finish: true, content: "✅" },
	]);
	const unusedStreamSender = "empty_before_seed";
	await seedSender(unusedStreamSender);
	const unusedStream = await admit(
		second.botId,
		unusedStreamSender,
		"empty-before-seed",
		false,
	);
	await unusedStream.finish();
	await worker.dispatch();
	await worker.progress();
	expect(
		provider.replies.some((frame) => frame.requestId === unusedStream.request),
	).toBe(false);
	expect(await deliveryStatus(unusedStream.receiptId)).toBe("cancelled");
	const queueSender = "stream_queue";
	await seedSender(queueSender);
	const active = await admit(
		second.botId,
		queueSender,
		"queue-active",
		true,
		queueSender,
	);
	provider.push(second.botId, queueSender, "queue-mode", "msg-queue-mode", {
		chatid: queueSender,
		text: { content: "/busy queue" },
	});
	await expect
		.poll(async () => {
			await worker.dispatch();
			return provider.replies.some((frame) => frame.requestId === "queue-mode");
		}, poll)
		.toBe(true);
	provider.push(second.botId, queueSender, "queue-next", "msg-queue-next", {
		chatid: queueSender,
	});
	for (const request of ["queue-voice", "queue-voice-later"]) {
		provider.push(second.botId, queueSender, request, `msg-${request}`, {
			chatid: queueSender,
			msgtype: "voice",
			voice: { content: `转写 ${request}` },
		});
	}
	await expect
		.poll(async () => {
			const rows = await sql<{ status: string }[]>`select e.status
			from platform.wecom_receipts r join platform.conversation_executions e on e.execution_id=r.execution_id
			where r.actor_id=${queueSender} order by r.created_at`;
			return rows.map((row) => row.status);
		}, poll)
		.toEqual(["processing", "waiting", "waiting", "waiting"]);
	await worker.dispatch();
	await worker.dispatch();
	await worker.progress();
	const queuedFrames = provider.replies.filter(
		(frame) =>
			frame.requestId.startsWith("queue-") &&
			!["queue-active", "queue-mode"].includes(frame.requestId),
	);
	expect(queuedFrames).toHaveLength(1);
	expect(queuedFrames[0]).toMatchObject({
		requestId: "queue-voice",
		stream: {
			content: "⏳ 已排队至下一回合。当前任务完成后我会回复。",
			finish: false,
		},
	});
	await active.finish();
	await worker.dispatch();
	const framesFor = (request: string) =>
		provider.replies
			.filter((frame) => frame.requestId === request)
			.map((frame) => frame.stream);
	const pushText = (sender: string, request: string, content: string) =>
		provider.push(second.botId, sender, request, `msg-${request}`, {
			chatid: sender,
			text: { content },
		});
	const disposition = async (
		request: string,
		content: string,
		finish: boolean,
	) => {
		await expect
			.poll(async () => {
				await worker.dispatch();
				return framesFor(request).at(-1);
			}, poll)
			.toEqual(expect.objectContaining({ content, finish }));
	};

	const failureSender = "stream_failure";
	await seedSender(failureSender);
	const failure = await admit(second.botId, failureSender, "failure");
	await failure.finish("failed");
	await worker.dispatch();
	await worker.dispatch();
	expect(framesFor(failure.request)).toEqual([
		{ id: failure.stream, finish: false, content: "<think></think>" },
		{
			id: failure.stream,
			finish: true,
			content: expect.stringMatching(/^本次任务执行失败，平台内部错误/u),
		},
	]);

	const interruptSender = "stream_interrupt";
	await seedSender(interruptSender);
	const interrupted = await admit(
		second.botId,
		interruptSender,
		"interrupted",
		true,
		interruptSender,
	);
	pushText(interruptSender, "interrupt-next", "请先处理这一条");
	await disposition(
		"interrupt-next",
		"已收到，正在停止上一轮；确认结束后处理本条消息",
		false,
	);
	await sql`update platform.conversation_stops set confirmation_timed_out_at=clock_timestamp()
		where execution_id=${interrupted.executionId}`;
	await disposition(
		"interrupt-next",
		"上一轮停止待核实，本条消息仍在等待",
		false,
	);
	await interrupted.appendText("停止确认前的晚到业务正文");
	await worker.progress();
	expect(framesFor(interrupted.request)).toEqual([
		{ id: interrupted.stream, finish: false, content: "<think></think>" },
	]);
	await interrupted.finish("cancelled");
	await disposition(interrupted.request, "⚡ 已停止。你可以继续此会话。", true);
	await worker.dispatch();
	expect(
		framesFor(interrupted.request).filter((frame) => frame.finish),
	).toHaveLength(1);

	const completionRaceSender = "stream_stop_race";
	await seedSender(completionRaceSender);
	const completionRace = await admit(
		second.botId,
		completionRaceSender,
		"stop-race",
		true,
		completionRaceSender,
	);
	pushText(completionRaceSender, "stop-race-next", "下一条");
	await disposition(
		"stop-race-next",
		"已收到，正在停止上一轮；确认结束后处理本条消息",
		false,
	);
	await completionRace.appendText("先完成的真实答案");
	await completionRace.finish();
	await disposition(completionRace.request, "先完成的真实答案", true);

	const resetSender = "stream_reset";
	await seedSender(resetSender);
	const oldRound = await admit(
		second.botId,
		resetSender,
		"reset-old",
		true,
		resetSender,
	);
	pushText(resetSender, "reset-first", "/new");
	await disposition(
		"reset-first",
		"已开始新会话，正在停止上一轮；新消息将等待停止确认",
		true,
	);
	await sql`update platform.conversation_stops set confirmation_timed_out_at=clock_timestamp()
		where execution_id=${oldRound.executionId}`;
	pushText(resetSender, "reset-second", "/new");
	await disposition(
		"reset-second",
		"已开始新会话，上一轮停止待核实；新消息将继续等待",
		true,
	);
	pushText(resetSender, "reset-followup", "新会话第一条");
	await disposition(
		"reset-followup",
		"上一轮停止待核实，本条消息仍在等待",
		false,
	);
	await worker.progress();
	expect(framesFor("reset-followup")).toHaveLength(1);
	await oldRound.appendText("上一轮不应再投递");
	await oldRound.finish();
	await worker.dispatch();
	expect(framesFor(oldRound.request)).toEqual([
		{ id: oldRound.stream, finish: false, content: "<think></think>" },
	]);

	const cutoffSender = "stream_cutoff";
	await seedSender(cutoffSender);
	const cutoff = await admit(second.botId, cutoffSender, "cutoff", false);
	await cutoff.hidden();
	await cutoff.answer();
	await cutoff.finish();
	await sql`update platform.wecom_receipts set expires_at=clock_timestamp()+interval '20 seconds'
		where id=${cutoff.receiptId}`;
	unavailableAtCutoff = cutoffSender;
	await worker.dispatch();
	expect(cutoffAuthorizationChecks).toBe(4);
	const cutoffFrames = provider.replies.filter(
		(frame) => frame.requestId === cutoff.request,
	);
	expect(cutoffFrames.map((frame) => frame.stream)).toEqual([
		{ id: cutoff.stream, finish: false, content: "<think></think>" },
		{
			id: cutoff.stream,
			finish: true,
			content: expect.stringMatching(
				/^本次任务执行失败，平台内部错误，反馈时请提供追踪编号 .+$/,
			),
		},
	]);

	const routes = [stale, other, fresh];
	expect(new Set(routes.map((route) => route.stream)).size).toBe(routes.length);
	await Promise.all(routes.map((route) => route.finish()));
	await worker.dispatch();
	expect(new Set(provider.replies.map((frame) => frame.requestId))).toEqual(
		new Set(
			[
				...routes,
				quickest,
				racing,
				retried,
				empty,
				active,
				cutoff,
				failure,
				interrupted,
				completionRace,
				oldRound,
				...[
					"queue-mode",
					"queue-voice",
					"interrupt-next",
					"stop-race-next",
					"reset-first",
					"reset-second",
					"reset-followup",
				].map((request) => ({ request })),
			].map((route) => route.request),
		),
	);
	for (const route of routes) {
		const frames = provider.replies.filter(
			(frame) => frame.requestId === route.request,
		);
		const finals = frames.filter((frame) => frame.stream.finish);
		expect(finals).toHaveLength(route === stale ? 0 : 1);
		for (const frame of frames) {
			expect(frame.socket).toBe(route.socket);
			expect(frame.stream.id).toBe(route.stream);
			for (const otherRoute of routes.filter((r) => r !== route))
				expect(frame.stream.content).not.toContain(`[${otherRoute.request}]`);
		}
		if (route !== stale) {
			const answer = route === other ? otherAnswer : `回答[${route.request}]🙂`;
			expect(finals[0]?.stream.content).toBe(`${answer}\u200b`);
		}
		expect(
			frames.some((frame) =>
				/(?:隔离|外层|内层|相交)样本/u.test(frame.stream.content),
			),
		).toBe(false);
		await expect
			.poll(async () => {
				if (route === stale) await worker.dispatch();
				const [saved] =
					await sql`select delivery_status,stream_frame_seq from platform.wecom_receipts where id=${route.receiptId}`;
				return saved;
			}, poll)
			.toMatchObject({
				delivery_status: route === stale ? "expired" : "sent",
				stream_frame_seq: route === other ? 4 : 2,
			});
	}

	const stopCutoffSender = "stream_interrupt_cutoff";
	await seedSender(stopCutoffSender);
	const stopCutoff = await admit(
		second.botId,
		stopCutoffSender,
		"interrupt-cutoff",
		true,
		stopCutoffSender,
	);
	const displayed = "停止前企微已受理的正文";
	await stopCutoff.appendText(displayed);
	await expect
		.poll(async () => {
			await worker.progress();
			return hasProgress(stopCutoff.request, displayed);
		}, poll)
		.toBe(true);
	pushText(stopCutoffSender, "interrupt-cutoff-next", "下一条");
	await disposition(
		"interrupt-cutoff-next",
		"已收到，正在停止上一轮；确认结束后处理本条消息",
		false,
	);
	await sql`update platform.conversation_stops set confirmation_timed_out_at=clock_timestamp()
		where execution_id=${stopCutoff.executionId}`;
	await stopCutoff.appendText("停止后尚未发送的正文");
	await sql`update platform.wecom_receipts set stream_started_at=clock_timestamp()-interval '310 seconds'
		where id=${stopCutoff.receiptId}`;
	await worker.progress();
	await disposition(
		stopCutoff.request,
		`${displayed}\n\n本次任务停止待核实。当前回复窗口已结束，请到平台查看任务状态或结果`,
		true,
	);
	expect(framesFor(stopCutoff.request)).toEqual([
		{ id: stopCutoff.stream, finish: false, content: "<think></think>" },
		{ id: stopCutoff.stream, finish: false, content: displayed },
		{
			id: stopCutoff.stream,
			finish: true,
			content: `${displayed}\n\n本次任务停止待核实。当前回复窗口已结束，请到平台查看任务状态或结果`,
		},
	]);
	await stopCutoff.finish("cancelled");
	await worker.dispatch();

	const rotatingSender = "stream_reset_during_final";
	await seedSender(rotatingSender);
	const rotating = await admit(
		second.botId,
		rotatingSender,
		"rotating-final",
		true,
		rotatingSender,
	);
	await rotating.appendText("已关闭旧轮的结果");
	const originalCurrent = PostgresWecomConnectionsV1.prototype.current;
	let sendingLookups = 0;
	const leaseCheck = vi
		.spyOn(PostgresWecomConnectionsV1.prototype, "current")
		.mockImplementation(async function (
			this: PostgresWecomConnectionsV1,
			claim,
			pendingReceiptId,
		) {
			if (
				claim.botId === second.botId &&
				pendingReceiptId === undefined &&
				sendingLookups < 3 &&
				(await deliveryStatus(rotating.receiptId)) === "sending" &&
				++sendingLookups === 3
			) {
				// Worker checks this lease on entry, at SDK route validation, and again at the final.
				pushText(rotatingSender, "rotate-while-checking-final", "/new");
				await expect
					.poll(async () => {
						const [row] = await sql`select c.wecom_content_closed
						from platform.conversations c join platform.wecom_receipts r on r.conversation_id=c.id
						where r.id=${rotating.receiptId}`;
						return row?.wecom_content_closed;
					}, poll)
					.toBe(true);
			}
			return originalCurrent.call(this, claim, pendingReceiptId);
		});
	try {
		await rotating.finish();
		await worker.dispatch();
		expect(sendingLookups).toBe(3);
		expect(await deliveryStatus(rotating.receiptId)).toBe("cancelled");
		expect(framesFor(rotating.request)).toEqual([
			{ id: rotating.stream, finish: false, content: "<think></think>" },
		]);
	} finally {
		leaseCheck.mockRestore();
	}
}, 60_000);

it("keeps an unsubmitted final after an unknown seed ACK and preserves media ACKs across a Worker handoff (#4588)", async ({
	onTestFinished,
}) => {
	const senderId = "active_media_handoff";
	await seedSender(senderId);
	const binding = {
		agentId: base.agentId,
		bindingReference: base.bindingReference,
		credentialVersion: "v1",
		botId: "handoff-bot",
		secret: "fixture",
	};
	const scope = {
		agentId: base.agentId,
		bindingReference: base.bindingReference,
		kind: base.kind,
		senderId,
		peerId: senderId,
		conversationType: "single",
		threadId: null,
	};
	const dir = await mkdtemp(join(tmpdir(), "wecom-active-handoff-"));
	onTestFinished(() => rm(dir, { recursive: true, force: true }));
	const evidenceFile = join(dir, "evidence.json");
	await writeFile(
		evidenceFile,
		JSON.stringify(
			["text", "image", "file"].map((kind) => ({
				scope,
				kind,
				channelRevision: configuration.channelRevision,
				credentialVersion: "v1",
				protocol: "@wecom/aibot-node-sdk@1.0.7",
				status: "available",
				verifiedAt: "2020-01-01",
				validUntil: "2099-01-01",
				evidenceReference: "local-protocol-fixture",
				maxBytes: 1_048_576,
				perMinute: 30,
				perHour: 1000,
			})),
		),
	);
	const active: { type: unknown; target: unknown }[] = [];
	const uploadCommands: string[] = [];
	const uploads: unknown[] = [];
	const provider = await startWecomLoopback((frame) => {
		if (
			frame.cmd === "aibot_respond_msg" &&
			frame.headers.req_id === "request-handoff"
		)
			return null;
		if (frame.cmd.startsWith("aibot_upload_media_"))
			uploadCommands.push(frame.cmd);
		if (frame.cmd === "aibot_upload_media_init") {
			uploads.push(frame.body.filename);
			return { body: { upload_id: `upload-${uploads.length}` } };
		}
		if (frame.cmd === "aibot_upload_media_finish")
			return { body: { media_id: `media-${uploads.length}`, type: "file" } };
		if (frame.cmd === "aibot_send_msg") {
			active.push({ type: frame.body.msgtype, target: frame.body.chatid });
			if (frame.body.msgtype === "file") return null;
		}
		return {};
	});
	onTestFinished(() => provider.close());
	const keys = generateKeyPairSync("rsa", {
		modulusLength: 3072,
		publicKeyEncoding: { format: "pem", type: "spki" },
		privateKeyEncoding: { format: "pem", type: "pkcs8" },
	});
	let disconnectBeforeActive = false;
	const worker = () =>
		createPlatformWecomWorkerV1({
			confirmSavedPersonalRelayKey: async () => true,
			...db,
			identity: {
				...identity,
				async resolveSender(scope) {
					if (disconnectBeforeActive && scope.senderId === senderId) {
						const [attempt] = await sql`select 1 from platform.wecom_receipts
							where connection_bot_id=${binding.botId} and delivery_status='sending' and final_route='active'`;
						if (attempt) {
							disconnectBeforeActive = false;
							provider.connections.get(binding.botId)?.at(-1)?.terminate();
							await expect
								.poll(async () => (await claims())[0]?.status)
								.toBe("disconnected");
						}
					}
					return identity.resolveSender(scope);
				},
			},
			userDirectory,
			observe: () => {},
			media: { storage },
			sender: {
				send: async () => {
					throw new Error("Unexpected callback fallback");
				},
			},
			connections: {
				bindings: async () => [binding],
				endpoint: provider.endpoint,
				protectReply: createWecomReplyEncryptorV1(keys.publicKey),
				revealReply: createWecomReplyDecryptorV1(keys.privateKey),
				activeResultEvidenceFile: evidenceFile,
			},
		});
	const original = worker();
	let current = original;
	onTestFinished(() => current.close());
	await original.reconcile();
	const claims = () =>
		sql`select holder_id, fence::int, status from platform.wecom_connections where bot_id=${binding.botId}`;
	await expect.poll(async () => (await claims())[0]?.status).toBe("connected");
	const [old] = await claims();
	if (!old) throw new Error("Expected connected holder");
	const socket = provider.push(
		binding.botId,
		senderId,
		"request-handoff",
		"message-handoff",
		{
			chattype: "single",
		},
	);
	const receipts = () =>
		sql`select id, execution_id, conversation_id, delivery_status, final_route from platform.wecom_receipts where connection_bot_id=${binding.botId} and actor_id=${senderId}`;
	await expect.poll(async () => (await receipts()).length).toBe(1);
	const [receipt] = await receipts();
	if (!receipt?.execution_id) throw new Error("Expected admitted execution");
	await persistResults(
		senderId,
		"Two results",
		[
			{
				name: "one.png",
				mediaType: "image/png",
				bytes: png,
				workspaceReference: null,
			},
			{
				name: "two.pdf",
				mediaType: "application/pdf",
				bytes: pdf,
				workspaceReference: null,
			},
		],
		receipt.execution_id,
		receipt.conversation_id,
	);
	await original.dispatch();
	const [blocked] =
		await sql`select delivery_status, final_route, lease_until=least(expires_at, stream_started_at+interval '330 seconds') as waits_for_expiry,
		stream_started_at is not null as stream_started
		from platform.wecom_receipts where id=${receipt.id}`;
	expect(blocked).toEqual({
		delivery_status: "claimed",
		final_route: null,
		waits_for_expiry: true,
		stream_started: true,
	});
	expect(await receiptMedia(receipt.id)).toEqual([]);
	const [waiting] = provider.replies.filter(
		(frame) => frame.requestId === "request-handoff",
	);
	expect(waiting?.stream).toMatchObject({
		finish: false,
		content: "<think></think>",
	});
	socket.send(
		JSON.stringify({ headers: { req_id: "request-handoff" }, errcode: 0 }),
	);
	await original.dispatch();
	expect(active).toEqual([]);
	expect(
		provider.replies.filter((frame) => frame.requestId === "request-handoff"),
	).toHaveLength(1);

	await original.close();
	current = worker();
	await current.reconcile();
	await expect.poll(async () => (await claims())[0]?.status).toBe("connected");
	await current.dispatch();
	expect(active).toEqual([]);
	await sql`update platform.wecom_receipts set
		stream_started_at=now()-interval '331 seconds', lease_until=now()-interval '1 second'
		where id=${receipt.id}`;
	disconnectBeforeActive = true;
	await current.dispatch();
	expect(disconnectBeforeActive).toBe(false);
	expect(active).toEqual([]);
	expect(await receipts()).toMatchObject([
		{
			id: receipt.id,
			execution_id: receipt.execution_id,
			delivery_status: "claimed",
			final_route: null,
		},
	]);
	expect(await receiptMedia(receipt.id)).toEqual([]);
	await expect
		.poll(async () => (await claims())[0]?.status, { timeout: 8_000 })
		.toBe("connected");
	await sql`update platform.wecom_receipts set lease_until=now()-interval '1 second' where id=${receipt.id}`;
	const dispatch = current.dispatch();
	await expect
		.poll(() => active.map((frame) => frame.type))
		.toEqual(["markdown", "image", "file"]);
	try {
		expect((await receiptMedia(receipt.id)).map((row) => row.status)).toEqual([
			"sent",
			"sending",
		]);
	} finally {
		provider.connections.get(binding.botId)?.at(-1)?.terminate();
		await dispatch;
	}
	const expectedSends = ["markdown", "image", "file"].map((type) => ({
		type,
		target: senderId,
	}));
	expect(active).toEqual(expectedSends);
	expect(uploads).toEqual(["one.png", "two.pdf"]);
	const mediaBefore = await receiptMedia(receipt.id);
	expect(mediaBefore.map((row) => row.status)).toEqual(["sent", "unknown"]);
	expect(await receipts()).toMatchObject([
		{
			id: receipt.id,
			execution_id: receipt.execution_id,
			delivery_status: "unknown",
			final_route: "active",
		},
	]);
	await current.close();
	current = worker();
	await current.reconcile();
	await expect.poll(async () => (await claims())[0]?.status).toBe("connected");
	const [next] = await claims();
	expect(next?.holder_id).not.toBe(old?.holder_id);
	expect(next?.fence).toBeGreaterThan(old.fence);
	await current.dispatch();
	await current.dispatch();
	expect(await receipts()).toMatchObject([
		{
			id: receipt.id,
			execution_id: receipt.execution_id,
			delivery_status: "unknown",
			final_route: "active",
		},
	]);
	expect(await receiptMedia(receipt.id)).toEqual(mediaBefore);
	expect(active).toEqual(expectedSends);
	expect(uploads).toEqual(["one.png", "two.pdf"]);
	expect(uploadCommands).toEqual(
		["one.png", "two.pdf"].flatMap(() => [
			"aibot_upload_media_init",
			"aibot_upload_media_chunk",
			"aibot_upload_media_finish",
		]),
	);
	expect(provider.replies.filter((frame) => frame.stream?.finish)).toHaveLength(
		0,
	);
}, 60_000);

it.each([
	["window", "recover"],
	["fallback", "recover"],
	["fallback-processing", "recover"],
	["window", "late-result"],
	["window", "prepare-race"],
	["window", "first-prepare-race"],
	["window", "first-prepare-query"],
	["window", "first-prepare-terminal"],
	["window", "denied"],
	["fallback", "denied"],
	["window", "ack-unknown"],
	["fallback", "ack-unknown"],
	["fallback", "ack-crash"],
	["window", "revoked"],
	["fallback", "handoff"],
	["window", "handoff"],
	["window", "deadline"],
] as const)(
	"settles a %s notice after %s",
	async (kind, fault) => {
		const senderId = `notice-${kind}-${fault}`;
		await seedSender(senderId);
		const binding = {
			agentId: base.agentId,
			bindingReference: base.bindingReference,
			credentialVersion: "v1",
			botId: senderId,
			secret: "fixture",
		};
		const droppingAck = fault === "ack-unknown" || fault === "ack-crash";
		const provider = await startWecomLoopback((frame) => {
			if (
				droppingAck &&
				frame.cmd === "aibot_respond_msg" &&
				(frame.body.stream as { finish?: boolean }).finish
			) {
				if (fault === "ack-unknown")
					queueMicrotask(() =>
						provider.connections.get(binding.botId)?.at(-1)?.terminate(),
					);
				return null;
			}
			return {};
		});
		onTestFinished(() => provider.close());
		const keys = generateKeyPairSync("rsa", {
			modulusLength: 3072,
			publicKeyEncoding: { format: "pem", type: "spki" },
			privateKeyEncoding: { format: "pem", type: "pkcs8" },
		});
		const worker = (authority: WecomIdentityPortV1 = identity) =>
			createPlatformWecomWorkerV1({
				...db,
				confirmSavedPersonalRelayKey: async () => true,
				identity: authority,
				userDirectory,
				observe: () => {},
				sender: {
					send: async () => {
						throw new Error("Unexpected callback fallback");
					},
				},
				connections: {
					bindings: async () => [binding],
					endpoint: provider.endpoint,
					protectReply: createWecomReplyEncryptorV1(keys.publicKey),
					revealReply: createWecomReplyDecryptorV1(keys.privateKey),
				},
			});
		let failIdentityBeforeClaim = false;
		const original = worker({
			...identity,
			async resolveSender(scope) {
				if (failIdentityBeforeClaim && scope.senderId === senderId) {
					failIdentityBeforeClaim = false;
					throw new Error("Fixture sender lookup unavailable");
				}
				return identity.resolveSender(scope);
			},
		});
		const successor = worker();
		onTestFinished(async () => {
			await Promise.all([original.close(), successor.close()]);
		});
		const readLease = async () =>
			(
				await sql`
				select fence::int, status from platform.wecom_connections where bot_id=${binding.botId}
			`
			)[0];
		const transfer = async () => {
			const before = (await readLease())?.fence;
			await sql`update platform.wecom_connections set lease_until=now()-interval '1 second' where bot_id=${binding.botId}`;
			await successor.reconcile();
			await expect.poll(readLease).toMatchObject({
				fence: Number(before) + 1,
				status: "connected",
			});
		};
		await original.reconcile();
		await expect.poll(readLease).toMatchObject({ status: "connected" });
		provider.push(
			binding.botId,
			senderId,
			"original-notice",
			"original-notice",
			{ chattype: "single" },
		);
		const readReceipt = async () =>
			(
				await sql<
					{
						id: string;
						execution_id: string;
						conversation_id: string;
						fence: number;
						stream_status: string;
						stream_revalidation_notice: boolean | null;
						final_route: string | null;
						delivery_status: string;
						deadline: string;
						bounded: boolean | null;
					}[]
				>`
				select id, execution_id, conversation_id, fence::int, stream_status, stream_revalidation_notice, final_route, delivery_status,
					least(expires_at,stream_started_at+interval '330 seconds')::text as deadline,
					lease_until>updated_at and lease_until<=updated_at+interval '15 seconds' and lease_until<=least(expires_at,stream_started_at+interval '330 seconds') as bounded
				from platform.wecom_receipts where connection_bot_id=${binding.botId}
			`
			)[0];
		await expect
			.poll(readReceipt)
			.toMatchObject({ delivery_status: "pending" });
		const receipt = await readReceipt();
		if (!receipt) throw new Error("Expected original receipt");
		const displayedText = "已展示的部分回复";
		const initialPrepareRace =
			fault === "first-prepare-race" ||
			fault === "first-prepare-query" ||
			fault === "first-prepare-terminal";
		const recoverWindow =
			kind === "window" &&
			(fault === "recover" ||
				fault === "late-result" ||
				fault === "prepare-race" ||
				initialPrepareRace);
		const sentAfterRetry = fault === "recover" || recoverWindow;
		if (kind === "fallback" || recoverWindow)
			await persistResults(
				senderId,
				recoverWindow ? displayedText : "fixture business result",
				[],
				receipt.execution_id,
				receipt.conversation_id,
			);
		if (recoverWindow || kind === "fallback-processing")
			await sql`update platform.conversation_executions set status='processing'
				where execution_id=${receipt.execution_id}`;
		if (recoverWindow) {
			await expect
				.poll(
					async () => {
						await original.progress();
						return provider.replies.map(({ stream }) => stream.content);
					},
					{ timeout: 10_000 },
				)
				.toEqual(["<think></think>", displayedText]);
			expect(
				await sql`select expires_at=least(${receipt.deadline}::timestamptz,
					stream_started_at+interval '330 seconds') as compatible_cutoff,
					provider_reply_expires_at=${receipt.deadline}::timestamptz as original_provider_cutoff
				from platform.wecom_receipts where id=${receipt.id}`,
			).toEqual([{ compatible_cutoff: true, original_provider_cutoff: true }]);
		}
		if (fault === "deadline")
			await sql`update platform.wecom_receipts set stream_started_at=clock_timestamp()-interval '325 seconds' where id=${receipt.id}`;
		else
			await sql`update platform.wecom_receipts
				set expires_at=statement_timestamp()+(${initialPrepareRace ? 6 : 20}::int*interval '1 second'),
					provider_reply_expires_at=statement_timestamp()+(${initialPrepareRace ? 6 : 20}::int*interval '1 second')
				where id=${receipt.id}`;
		const deadline = (await readReceipt())?.deadline;
		const finalFrames = () =>
			provider.replies.filter((frame) => frame.stream.finish);
		const raceWindowPrepare = async (noticeType: false | null) => {
			const queryFailure = fault === "first-prepare-query";
			let prepareInterrupted = false;
			const prepare = PostgresWecomChannelV1.prototype.prepare;
			const race = vi
				.spyOn(PostgresWecomChannelV1.prototype, "prepare")
				.mockImplementationOnce(async function (
					this: PostgresWecomChannelV1,
					claim,
					authority,
					media,
					intent,
				) {
					expect(claim.receiptId).toBe(receipt.id);
					expect(intent).toBe("window_notice");
					if (queryFailure) {
						prepareInterrupted = true;
						throw new Error("Fixture prepare query unavailable");
					}
					await sql`update platform.agent_applications set service_availability='updating',
					management_revision=management_revision+1 where agent_id=${base.agentId}`;
					prepareInterrupted = !(await prepare.call(
						this,
						claim,
						authority,
						media,
						intent,
					));
					return !prepareInterrupted;
				});
			try {
				await original.dispatch();
				expect(prepareInterrupted).toBe(true);
				expect(finalFrames()).toHaveLength(0);
				expect(await readReceipt()).toMatchObject({
					id: receipt.id,
					execution_id: receipt.execution_id,
					delivery_status: "claimed",
					stream_status: "open",
					stream_revalidation_notice: noticeType,
					final_route: null,
					bounded: true,
					deadline,
				});
			} finally {
				race.mockRestore();
				if (!queryFailure)
					await sql`update platform.agent_applications set service_availability='ready',
						management_revision=management_revision+1 where agent_id=${base.agentId}`;
			}
		};

		if (initialPrepareRace) {
			await raceWindowPrepare(null);
			const terminal = fault === "first-prepare-terminal";
			if (terminal)
				await sql`update platform.conversation_executions set status='completed'
					where execution_id=${receipt.execution_id}`;
			await expect
				.poll(
					async () => {
						await original.dispatch();
						return finalFrames().map(({ stream }) => stream.content);
					},
					{ timeout: 4_000 },
				)
				.toEqual([
					terminal
						? `${displayedText}\u200b`
						: `${displayedText}\n\n当前回复窗口已结束，请到平台查看后续结果`,
				]);
			expect(
				await sql`select clock_timestamp()<expires_at as before_deadline
				from platform.wecom_receipts where id=${receipt.id}`,
			).toEqual([{ before_deadline: true }]);
			await original.dispatch();
			expect(finalFrames()).toHaveLength(1);
			expect(await readReceipt()).toMatchObject({
				id: receipt.id,
				execution_id: receipt.execution_id,
				deadline,
				stream_status: terminal ? "open" : "notice_sent",
				final_route: terminal ? "passive" : null,
				stream_revalidation_notice: null,
				...(terminal ? { delivery_status: "sent" } : {}),
			});
			return;
		}
		let businessCheck = kind !== "fallback";
		let noticeLookups = 0;
		const check = PostgresWecomChannelV1.prototype.maySendContent;
		const query = vi
			.spyOn(PostgresWecomChannelV1.prototype, "maySendContent")
			.mockImplementation(async function (
				this: PostgresWecomChannelV1,
				claim,
				purpose,
			) {
				if (claim.receiptId === receipt.id) {
					if (!businessCheck) {
						businessCheck = true;
						throw new Error("Fixture business lookup unavailable");
					}
					noticeLookups++;
					if (fault === "denied" || (fault === "revoked" && noticeLookups > 1))
						return false;
					if (noticeLookups === 1 && !droppingAck) {
						if (fault === "handoff") await transfer();
						throw new Error("Fixture notice lookup unavailable");
					}
				}
				return check.call(this, claim, purpose);
			});
		onTestFinished(() => query.mockRestore());
		if (fault === "ack-crash") {
			const dispatch = original.dispatch();
			try {
				await expect.poll(() => finalFrames().length).toBe(1);
				expect(await readReceipt()).toMatchObject({
					delivery_status: "sending",
					stream_status: "notice_sending",
				});
				await transfer();
				await sql`update platform.wecom_receipts set lease_until=now()-interval '1 second' where id=${receipt.id}`;
				await successor.dispatch();
				expect(await readReceipt()).toMatchObject({
					id: receipt.id,
					execution_id: receipt.execution_id,
					stream_status: "notice_unknown",
					deadline,
				});
			} finally {
				provider.replies[0]?.socket.terminate();
				await dispatch;
			}
			await successor.dispatch();
			expect((await readReceipt())?.stream_status).toBe("notice_unknown");
			expect(finalFrames()).toHaveLength(1);
			return;
		}
		failIdentityBeforeClaim = kind === "fallback-processing";
		await original.dispatch();
		expect(noticeLookups).toBe(1);
		if (fault === "denied" || fault === "ack-unknown") {
			const noticeStatus =
				fault === "denied" ? "notice_failed" : "notice_unknown";
			expect(await readReceipt()).toMatchObject({
				stream_status: noticeStatus,
			});
			if (fault === "ack-unknown") await transfer();
			await (fault === "ack-unknown" ? successor : original).dispatch();
			expect(await readReceipt()).toMatchObject({
				stream_status: noticeStatus,
				deadline,
			});
			expect(finalFrames()).toHaveLength(fault === "denied" ? 0 : 1);
			return;
		}
		expect(finalFrames()).toHaveLength(0);
		const deferred = await readReceipt();
		expect(deferred).toMatchObject({
			id: receipt.id,
			execution_id: receipt.execution_id,
			deadline,
			delivery_status: "claimed",
			stream_status: "open",
			stream_revalidation_notice: kind !== "window",
			final_route: null,
			bounded: true,
		});
		if (fault === "recover") {
			await original.dispatch();
			expect(await readReceipt()).toEqual(deferred);
		}
		if (fault === "deadline")
			await expect
				.poll(
					async () => {
						const [window] =
							await sql`select expires_at<=clock_timestamp() as closed
					from platform.wecom_receipts where id=${receipt.id}`;
						return window?.closed;
					},
					{ timeout: 7_000 },
				)
				.toBe(true);
		if (fault === "late-result")
			await sql`update platform.conversation_executions set status='completed'
				where execution_id=${receipt.execution_id}`;
		await sql`update platform.wecom_receipts set lease_until=now()-interval '1 second' where id=${receipt.id}`;
		const recipient = fault === "handoff" ? successor : original;
		if (fault === "prepare-race") {
			await raceWindowPrepare(false);
			await sql`update platform.wecom_receipts set lease_until=now()-interval '1 second' where id=${receipt.id}`;
		}
		await recipient.dispatch();
		await recipient.dispatch();
		expect(await readReceipt()).toMatchObject({
			id: receipt.id,
			execution_id: receipt.execution_id,
			stream_status: sentAfterRetry ? "notice_sent" : "notice_failed",
			stream_revalidation_notice: null,
			deadline,
		});
		const contents = finalFrames().map((frame) => frame.stream.content);
		if (recoverWindow) {
			expect(contents).toEqual([
				`${displayedText}\n\n当前回复窗口已结束，请到平台查看后续结果`,
			]);
			expect(
				await sql`select status from platform.conversation_executions
				where execution_id=${receipt.execution_id}`,
			).toEqual([
				{ status: fault === "late-result" ? "completed" : "processing" },
			]);
		} else if (fault === "recover") {
			expect(contents).toEqual([
				expect.stringMatching(
					/^本次任务执行失败，平台内部错误，反馈时请提供追踪编号 .+$/u,
				),
			]);
		} else {
			expect(contents).toEqual([]);
		}
	},
	60_000,
);

it.each([
	["passive", "handoff"],
	["active", "handoff"],
	["active", "identity-unavailable"],
	["active", "receipt-error"],
	["active", "receipt-error-and-handoff"],
	["passive", "identity-unavailable"],
	["passive", "receipt-error"],
	["passive", "receipt-denied"],
	["active", "receipt-denied"],
	["passive", "final-ack-unknown"],
	["active", "final-ack-unknown"],
] as const)(
	"settles the original %s result after %s",
	async (route, fault) => {
		const senderId = `lease-handoff-${route}-${fault}`;
		await seedSender(senderId);
		const binding = {
			agentId: base.agentId,
			bindingReference: base.bindingReference,
			credentialVersion: "v1",
			botId: `lease-handoff-bot-${route}-${fault}`,
			secret: "fixture",
		};
		const dir = await mkdtemp(join(tmpdir(), "wecom-lease-handoff-"));
		onTestFinished(() => rm(dir, { recursive: true, force: true }));
		const evidenceFile = join(dir, "evidence.json");
		await writeFile(
			evidenceFile,
			JSON.stringify([
				{
					scope: {
						agentId: base.agentId,
						bindingReference: base.bindingReference,
						kind: base.kind,
						senderId,
						peerId: senderId,
						conversationType: "single",
						threadId: null,
					},
					kind: "text",
					channelRevision: configuration.channelRevision,
					credentialVersion: binding.credentialVersion,
					protocol: "@wecom/aibot-node-sdk@1.0.7",
					status: "available",
					verifiedAt: "2020-01-01",
					validUntil: "2099-01-01",
					evidenceReference: "loopback-lease-handoff",
					maxBytes: 1024,
					perMinute: 30,
					perHour: 1000,
				},
			]),
		);
		let injected = false;
		const activeTexts: unknown[] = [];
		const provider = await startWecomLoopback((frame) => {
			const activeText = frame.cmd === "aibot_send_msg";
			if (activeText) activeTexts.push(frame.body.markdown);
			const passiveFinal =
				frame.cmd === "aibot_respond_msg" &&
				(frame.body.stream as { finish?: boolean } | undefined)?.finish ===
					true;
			if (fault === "final-ack-unknown" && (activeText || passiveFinal)) {
				injected = true;
				queueMicrotask(() =>
					provider.connections.get(binding.botId)?.at(-1)?.terminate(),
				);
				return null;
			}
			return {};
		});
		onTestFinished(() => provider.close());
		const keys = generateKeyPairSync("rsa", {
			modulusLength: 3072,
			publicKeyEncoding: { format: "pem", type: "spki" },
			privateKeyEncoding: { format: "pem", type: "pkcs8" },
		});
		const worker = (authority: WecomIdentityPortV1) =>
			createPlatformWecomWorkerV1({
				...db,
				confirmSavedPersonalRelayKey: async () => true,
				identity: authority,
				userDirectory,
				observe: () => {},
				sender: {
					send: async () => {
						throw new Error("Unexpected callback fallback");
					},
				},
				connections: {
					bindings: async () => [binding],
					endpoint: provider.endpoint,
					protectReply: createWecomReplyEncryptorV1(keys.publicKey),
					revealReply: createWecomReplyDecryptorV1(keys.privateKey),
					activeResultEvidenceFile: evidenceFile,
				},
			});
		const successor = worker(identity);
		const readLease = async () =>
			(
				await sql`
			select holder_id, fence::int, status from platform.wecom_connections where bot_id=${binding.botId}
		`
			)[0];
		const readReceipts = () => sql`
			select id,execution_id,conversation_id,delivery_status,final_route from platform.wecom_receipts
			where connection_bot_id=${binding.botId}
		`;
		const handoff =
			fault === "handoff" || fault === "receipt-error-and-handoff";
		const transfer = async () => {
			await sql`update platform.wecom_connections set lease_until=now()-interval '1 second' where bot_id=${binding.botId}`;
			await successor.reconcile();
			await expect
				.poll(async () => (await readLease())?.status)
				.toBe("connected");
		};
		const original = worker({
			...identity,
			async resolveSender(scope) {
				if (
					!injected &&
					(fault === "handoff" || fault === "identity-unavailable") &&
					scope.senderId === senderId &&
					(await readReceipts()).some(
						(row) =>
							row.delivery_status === "sending" && row.final_route === route,
					)
				) {
					injected = true;
					if (fault === "identity-unavailable")
						throw new Error("Fixture identity unavailable");
					await transfer();
				}
				return identity.resolveSender(scope);
			},
		});
		onTestFinished(async () => {
			await Promise.all([original.close(), successor.close()]);
		});
		await original.reconcile();
		await expect
			.poll(async () => (await readLease())?.status)
			.toBe("connected");
		const old = await readLease();
		if (!old) throw new Error("Expected original holder");
		provider.push(
			binding.botId,
			senderId,
			"original-request",
			"original-message",
			{ chattype: "single" },
		);
		await expect.poll(async () => (await readReceipts()).length).toBe(1);
		const [originalReceipt] = await readReceipts();
		if (!originalReceipt?.execution_id)
			throw new Error("Expected original execution");
		await persistResults(
			senderId,
			"Original result",
			[],
			originalReceipt.execution_id,
			originalReceipt.conversation_id,
		);
		if (route === "active")
			await sql`update platform.wecom_receipts set expires_at=now()-interval '1 second' where id=${originalReceipt.id}`;
		if (
			fault === "receipt-error" ||
			fault === "receipt-error-and-handoff" ||
			fault === "receipt-denied"
		) {
			const maySend = PostgresWecomChannelV1.prototype.maySendContent;
			const query = vi
				.spyOn(PostgresWecomChannelV1.prototype, "maySendContent")
				.mockImplementation(async function (
					this: PostgresWecomChannelV1,
					claim,
					purpose,
				) {
					if (!injected && claim.receiptId === originalReceipt.id) {
						injected = true;
						if (fault === "receipt-denied") return false;
						if (handoff) await transfer();
						throw new Error("Fixture receipt lookup unavailable");
					}
					return maySend.call(this, claim, purpose);
				});
			onTestFinished(() => {
				query.mockRestore();
			});
		}
		await original.dispatch();
		expect(injected).toBe(true);
		if (fault === "receipt-denied" || fault === "final-ack-unknown") {
			const submitted = fault === "final-ack-unknown";
			const status = submitted
				? "unknown"
				: route === "active"
					? "failed"
					: "cancelled";
			const passiveFinals = () =>
				provider.replies
					.filter((frame) => frame.stream.finish)
					.map((frame) => frame.stream.content);
			expect(passiveFinals()).toEqual(
				submitted && route === "passive" ? ["Original result"] : [],
			);
			expect(activeTexts).toEqual(
				submitted && route === "active" ? [{ content: "Original result" }] : [],
			);
			expect(await readReceipts()).toMatchObject([
				{ delivery_status: status, final_route: route },
			]);
			if (submitted) {
				await transfer();
				expect((await readLease())?.fence).toBeGreaterThan(old.fence);
				await successor.dispatch();
			} else {
				await original.dispatch();
			}
			expect(await readReceipts()).toMatchObject([
				{
					id: originalReceipt.id,
					execution_id: originalReceipt.execution_id,
					delivery_status: status,
					final_route: route,
				},
			]);
			expect(passiveFinals()).toHaveLength(
				submitted && route === "passive" ? 1 : 0,
			);
			expect(activeTexts).toHaveLength(submitted && route === "active" ? 1 : 0);
			return;
		}
		const next = await readLease();
		if (handoff) {
			expect(next?.holder_id).not.toBe(old.holder_id);
			expect(next?.fence).toBeGreaterThan(old.fence);
		} else {
			expect(next?.holder_id).toBe(old.holder_id);
			expect(next?.fence).toBe(old.fence);
		}
		expect(provider.replies).toHaveLength(0);
		expect(activeTexts).toHaveLength(0);
		expect(await readReceipts()).toMatchObject([
			{
				id: originalReceipt.id,
				execution_id: originalReceipt.execution_id,
				delivery_status: expect.stringMatching(/^(claimed|pending)$/u),
				final_route: null,
			},
		]);
		if (fault !== "handoff") {
			expect(
				await sql`select lease_until>updated_at and lease_until<=updated_at+interval '15 seconds' as bounded
				from platform.wecom_receipts where id=${originalReceipt.id}`,
			).toEqual([{ bounded: true }]);
		}
		await sql`update platform.wecom_receipts set lease_until=now()-interval '1 second' where id=${originalReceipt.id}`;
		const recipient = handoff ? successor : original;
		await recipient.dispatch();
		await recipient.dispatch();
		const activeFinal = route === "active" || handoff;
		expect(
			provider.replies
				.filter((frame) => frame.stream.finish)
				.map((frame) => frame.stream.content),
		).toEqual(activeFinal ? [] : ["Original result"]);
		expect(activeTexts).toEqual(
			activeFinal ? [{ content: "Original result" }] : [],
		);
		expect(await readReceipts()).toMatchObject([
			{
				id: originalReceipt.id,
				execution_id: originalReceipt.execution_id,
				delivery_status: "sent",
				final_route: activeFinal ? "active" : "passive",
			},
		]);
	},
	30_000,
);
