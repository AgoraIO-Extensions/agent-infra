import {
	createCipheriv,
	createDecipheriv,
	createHash,
	randomBytes,
	timingSafeEqual,
} from "node:crypto";
import type {
	WecomMediaReferenceV1,
	WecomMessageV1,
	WecomScopeV1,
} from "@agent-infra/platform-core";
import { parseWecomXml } from "./xml.js";

export {
	createWecomActiveResultEvidenceReaderV1,
	readWecomActiveResultLimitsV1,
	type WecomActiveResultEvidenceReaderV1,
} from "./active-result.js";

export interface WecomConfigurationV1 {
	readonly bindingReference: string;
	readonly agentId: string;
	readonly kind: "wecom_bot" | "wecom_app";
	readonly token: string;
	readonly encodingAesKey: string;
	readonly credentialVersion: string;
	readonly botId?: string;
	readonly corporationId?: string;
	readonly applicationId?: string;
}
export class WecomProtocolError extends Error {
	constructor() {
		super("Invalid WeCom callback");
	}
}
export class WecomReplyProtectionError extends Error {
	constructor() {
		super("WeCom reply protection unavailable");
	}
}
function invalid(): never {
	throw new WecomProtocolError();
}
function field(value: unknown, max = 1024): string {
	if (
		typeof value !== "string" ||
		value.length === 0 ||
		!value.isWellFormed() ||
		value.includes("\0") ||
		Buffer.byteLength(value) > max
	)
		return invalid();
	return value;
}
function record(value: unknown): Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value))
		return invalid();
	return value as Record<string, unknown>;
}
/**
 * 回调模式不支持媒体（工程 Spec §14.2.3）：只保留类型与协议文件名，不携带 MediaId 或下载地址，
 * Core 据此回复固定说明，不调用 Agent。
 */
function mediaReference(
	kind: WecomMediaReferenceV1["kind"],
	name: unknown = null,
): WecomMediaReferenceV1 {
	return {
		kind,
		name: name === undefined || name === null ? null : field(name, 255),
	};
}
function exactRecord(value: unknown, keys: readonly string[]) {
	const result = record(value);
	if (
		Object.keys(result).length !== keys.length ||
		keys.some((key) => !Object.hasOwn(result, key))
	)
		return invalid();
	return result;
}
/**
 * #3229：回调模式的图文混排同样属于媒体：文本项拼成正文，图片项只保留类型，Core 据此回复不支持，
 * 不调用 Agent；没有图片项时按普通文本处理。
 */
function callbackMixed(payload: Record<string, unknown>): {
	readonly content: string;
	readonly media?: WecomMediaReferenceV1[];
} {
	const items = record(payload.mixed).msg_item;
	if (!Array.isArray(items) || items.length === 0 || items.length > 64)
		return invalid();
	const texts: string[] = [];
	const media: WecomMediaReferenceV1[] = [];
	for (const entry of items) {
		const item = record(entry);
		if (item.msgtype === "text")
			texts.push(field(record(item.text).content, 32 * 1024));
		else if (item.msgtype === "image") media.push(mediaReference("image"));
		else return invalid();
	}
	if (media.length > 32) return invalid();
	const content = texts.join("\n").trim();
	if (media.length) return { content, media };
	return { content: field(content, 32 * 1024) };
}
export function createWecomAdapterV1(options: {
	readonly now?: () => Date;
	readonly protectReply: (route: {
		readonly bindingReference: string;
		readonly credentialVersion: string;
		readonly scope: WecomScopeV1;
		readonly responseUrl?: string;
		readonly recipientId?: string;
		readonly expiresAt: string;
	}) => Promise<string>;
}) {
	const now = options.now ?? (() => new Date());
	const protectReply = async (
		route: Parameters<typeof options.protectReply>[0],
	) => {
		try {
			return await options.protectReply(route);
		} catch {
			throw new WecomReplyProtectionError();
		}
	};
	return {
		passiveReply(
			config: WecomConfigurationV1,
			request: Request,
			message: WecomMessageV1,
			text: string,
			finish = true,
		): Response {
			const nonce = field(new URL(request.url).searchParams.get("nonce"), 256);
			const timestamp = Math.floor(now().getTime() / 1000);
			const xmlEscape = (value: string) =>
				value
					.replaceAll("&", "&amp;")
					.replaceAll("<", "&lt;")
					.replaceAll(">", "&gt;");
			const content =
				config.kind === "wecom_bot"
					? JSON.stringify({
							msgtype: "stream",
							stream: {
								id: createHash("sha256").update(message.eventId).digest("hex"),
								finish,
								content: text,
							},
						})
					: `<xml><ToUserName>${xmlEscape(message.senderId)}</ToUserName><FromUserName>${xmlEscape(config.corporationId ?? "")}</FromUserName><CreateTime>${timestamp}</CreateTime><MsgType>text</MsgType><Content>${xmlEscape(text)}</Content></xml>`;
			const bytes = Buffer.from(content);
			const length = Buffer.alloc(4);
			length.writeUInt32BE(bytes.length);
			const plain = Buffer.concat([
				randomBytes(16),
				length,
				bytes,
				Buffer.from(
					config.kind === "wecom_bot" ? "" : (config.corporationId ?? ""),
				),
			]);
			const key = Buffer.from(`${config.encodingAesKey}=`, "base64");
			const cipher = createCipheriv("aes-256-cbc", key, key.subarray(0, 16));
			cipher.setAutoPadding(false);
			const pad = 32 - (plain.length % 32);
			const encrypt = Buffer.concat([
				cipher.update(Buffer.concat([plain, Buffer.alloc(pad, pad)])),
				cipher.final(),
			]).toString("base64");
			const signature = createHash("sha1")
				.update(
					[config.token, String(timestamp), nonce, encrypt].sort().join(""),
				)
				.digest("hex");
			return config.kind === "wecom_bot"
				? Response.json({ encrypt, msgsignature: signature, timestamp, nonce })
				: new Response(
						`<xml><Encrypt>${encrypt}</Encrypt><MsgSignature>${signature}</MsgSignature><TimeStamp>${timestamp}</TimeStamp><Nonce>${xmlEscape(nonce)}</Nonce></xml>`,
						{ headers: { "Content-Type": "application/xml" } },
					);
		},
		async receive(
			config: WecomConfigurationV1,
			request: Request,
		): Promise<
			| { type: "challenge"; text: string }
			| { type: "message"; message: WecomMessageV1 }
		> {
			try {
				field(config.bindingReference);
				field(config.agentId);
				field(config.credentialVersion);
				field(config.token, 256);
				if (config.kind === "wecom_bot") field(config.botId);
				else if (config.kind === "wecom_app") {
					field(config.corporationId);
					if (!/^[1-9][0-9]{0,14}$/.test(field(config.applicationId)))
						return invalid();
				} else return invalid();
				const url = new URL(request.url);
				const timestamp = field(url.searchParams.get("timestamp"), 20);
				const nonce = field(url.searchParams.get("nonce"), 256);
				const signature = field(url.searchParams.get("msg_signature"), 40);
				if (
					!/^\d+$/.test(timestamp) ||
					Math.abs(now().getTime() / 1000 - Number(timestamp)) > 300 ||
					!/^[a-f0-9]{40}$/.test(signature)
				)
					return invalid();
				if (
					!["GET", "POST"].includes(request.method) ||
					["timestamp", "nonce", "msg_signature", "echostr"].some(
						(k) => url.searchParams.getAll(k).length > 1,
					)
				)
					return invalid();
				const raw = request.method === "GET" ? "" : await boundedBody(request);
				if (Buffer.byteLength(raw) > 128 * 1024) return invalid();
				const envelope =
					request.method === "POST" && config.kind === "wecom_app"
						? parseWecomXml(raw)
						: null;
				if (
					envelope &&
					(Object.keys(envelope).some(
						(key) =>
							key !== "Encrypt" && key !== "ToUserName" && key !== "AgentID",
					) ||
						(envelope.ToUserName !== undefined &&
							envelope.ToUserName !== config.corporationId) ||
						(envelope.AgentID !== undefined &&
							envelope.AgentID !== config.applicationId))
				)
					return invalid();
				const encrypted =
					request.method === "GET"
						? field(url.searchParams.get("echostr"), 128 * 1024)
						: field(
								config.kind === "wecom_bot"
									? exactRecord(JSON.parse(raw), ["encrypt"]).encrypt
									: envelope?.Encrypt,
								128 * 1024,
							);
				const expected = createHash("sha1")
					.update([config.token, timestamp, nonce, encrypted].sort().join(""))
					.digest();
				if (!timingSafeEqual(expected, Buffer.from(signature, "hex")))
					return invalid();
				const key = Buffer.from(`${config.encodingAesKey}=`, "base64");
				if (
					key.length !== 32 ||
					!/^[A-Za-z0-9+/]{43}$/.test(config.encodingAesKey)
				)
					return invalid();
				const cipherBytes = Buffer.from(encrypted, "base64");
				if (
					cipherBytes.toString("base64") !== encrypted ||
					cipherBytes.length % 16 !== 0
				)
					return invalid();
				const decipher = createDecipheriv(
					"aes-256-cbc",
					key,
					key.subarray(0, 16),
				);
				decipher.setAutoPadding(false);
				const padded = Buffer.concat([
					decipher.update(cipherBytes),
					decipher.final(),
				]);
				const pad = padded.at(-1) ?? 0;
				if (
					pad < 1 ||
					pad > 32 ||
					!padded.subarray(-pad).every((value) => value === pad)
				)
					return invalid();
				const plain = padded.subarray(0, -pad);
				if (plain.length < 20) return invalid();
				const length = plain.readUInt32BE(16);
				if (length > plain.length - 20) return invalid();
				const receiver = new TextDecoder("utf-8", { fatal: true }).decode(
					plain.subarray(20 + length),
				);
				if (
					receiver !== (config.kind === "wecom_bot" ? "" : config.corporationId)
				)
					return invalid();
				const text = new TextDecoder("utf-8", { fatal: true }).decode(
					plain.subarray(20, 20 + length),
				);
				if (request.method === "GET") return { type: "challenge", text };
				if (config.kind === "wecom_app") {
					const payload = parseWecomXml(text);
					if (
						payload.ToUserName !== config.corporationId ||
						payload.AgentID !== config.applicationId ||
						!/^\d+$/.test(payload.CreateTime ?? "") ||
						Math.abs(now().getTime() / 1000 - Number(payload.CreateTime)) > 300
					)
						return invalid();
					const kind =
						payload.MsgType === "image" ||
						payload.MsgType === "file" ||
						payload.MsgType === "voice" ||
						payload.MsgType === "video"
							? payload.MsgType
							: payload.MsgType === "text"
								? null
								: invalid();
					const senderId = field(payload.FromUserName);
					const content =
						kind === null ? field(payload.Content, 32 * 1024) : "";
					const eventId = field(payload.MsgId);
					const media = kind
						? [mediaReference(kind, kind === "file" ? payload.FileName : null)]
						: undefined;
					const expiresAt = new Date(
						Number(timestamp) * 1000 + 3600_000,
					).toISOString();
					const replyHandle = await protectReply({
						bindingReference: config.bindingReference,
						credentialVersion: config.credentialVersion,
						recipientId: senderId,
						expiresAt,
						scope: {
							agentId: config.agentId,
							bindingReference: config.bindingReference,
							kind: config.kind,
							senderId,
							peerId: senderId,
							conversationType: "single",
							threadId: null,
						},
					});
					return {
						type: "message",
						message: {
							agentId: config.agentId,
							bindingReference: config.bindingReference,
							kind: config.kind,
							eventId,
							providerId: JSON.stringify([
								config.corporationId,
								config.applicationId,
							]),
							senderId,
							peerId: senderId,
							conversationType: "single",
							threadId: null,
							text: content,
							...(media ? { media } : {}),
							replyHandle,
							replyExpiresAt: expiresAt,
						},
					};
				}
				const payload = record(JSON.parse(text));
				if (
					config.kind !== "wecom_bot" ||
					payload.aibotid !== config.botId ||
					!["text", "image", "file", "voice", "video", "mixed"].includes(
						payload.msgtype as string,
					)
				)
					return invalid();
				if (payload.chattype !== "single" && payload.chattype !== "group")
					return invalid();
				const senderId = field(record(payload.from).userid);
				const responseUrl = new URL(field(payload.response_url, 4096));
				if (
					responseUrl.origin !== "https://qyapi.weixin.qq.com" ||
					responseUrl.pathname !== "/cgi-bin/aibot/response" ||
					responseUrl.username ||
					responseUrl.password ||
					responseUrl.hash ||
					responseUrl.searchParams.size !== 1 ||
					!responseUrl.searchParams.get("response_code")
				)
					return invalid();
				const peerId =
					payload.chattype === "group" ? field(payload.chatid) : senderId;
				const kind =
					payload.msgtype === "image" ||
					payload.msgtype === "file" ||
					payload.msgtype === "voice" ||
					payload.msgtype === "video"
						? payload.msgtype
						: null;
				const mixed =
					payload.msgtype === "mixed" ? callbackMixed(payload) : undefined;
				const content = mixed
					? mixed.content
					: kind === null
						? field(record(payload.text).content, 32 * 1024)
						: "";
				const media = mixed
					? mixed.media
					: kind
						? (() => {
								const value = record(payload[kind]);
								return [
									mediaReference(
										kind,
										kind === "file" ? (value.name ?? value.filename) : null,
									),
								];
							})()
						: undefined;
				const eventId = field(payload.msgid);
				const expiresAt = new Date(
					Number(timestamp) * 1000 + 3600_000,
				).toISOString();
				const replyHandle = await protectReply({
					bindingReference: config.bindingReference,
					credentialVersion: config.credentialVersion,
					responseUrl: responseUrl.href,
					expiresAt,
					scope: {
						agentId: config.agentId,
						bindingReference: config.bindingReference,
						kind: config.kind,
						senderId,
						peerId,
						conversationType: payload.chattype,
						threadId: null,
					},
				});
				return {
					type: "message",
					message: {
						agentId: config.agentId,
						bindingReference: config.bindingReference,
						kind: config.kind,
						eventId,
						providerId: field(config.botId),
						senderId,
						peerId,
						conversationType: payload.chattype,
						threadId: null,
						text: content,
						...(media ? { media } : {}),
						replyHandle,
						replyExpiresAt: expiresAt,
					},
				};
			} catch (error) {
				if (error instanceof WecomReplyProtectionError) throw error;
				return invalid();
			}
		},
	};
}

async function boundedBody(request: Request): Promise<string> {
	const reader = request.body?.getReader();
	if (!reader) return invalid();
	const chunks: Uint8Array[] = [];
	let size = 0;
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			size += value.byteLength;
			if (size > 128 * 1024) {
				await reader.cancel();
				return invalid();
			}
			chunks.push(value);
		}
	} finally {
		reader.releaseLock();
	}
	return new TextDecoder("utf-8", { fatal: true }).decode(
		Buffer.concat(chunks),
	);
}

export {
	createWecomChannelAdmissionV1,
	type WecomManagedBotAdmissionV1,
} from "./admission.js";
export {
	createWecomCallbackCipherV1,
	type WecomCallbackKeysV1,
} from "./callback-credentials.js";
export {
	createWecomReplyEncryptorV1,
	type WecomReplyRouteV1,
} from "./reply.js";
