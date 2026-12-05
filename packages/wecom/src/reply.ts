import {
	constants,
	createCipheriv,
	createDecipheriv,
	createHash,
	createPrivateKey,
	createPublicKey,
	privateDecrypt,
	publicEncrypt,
	randomBytes,
} from "node:crypto";
import type { WecomScopeV1, WecomSendPortV1 } from "@agent-infra/platform-core";
import {
	type ActiveCapabilityInput,
	createWecomRateWindowV1,
	readWecomActiveResultLimitsV1,
	type WecomActiveResultEvidenceReaderV1,
	wecomScopeKeyV1,
} from "./active-result.js";
import type { WecomConfigurationV1 } from "./index.js";
export interface WecomReplyRouteV1 {
	readonly bindingReference: string;
	readonly credentialVersion: string;
	readonly expiresAt: string;
	readonly scope: WecomScopeV1;
	readonly responseUrl?: string;
	readonly recipientId?: string;
	readonly websocket?: {
		readonly connectionId: string;
		readonly requestId: string;
		readonly streamId: string;
	};
}
function boundedText(value: unknown, max = 1024): value is string {
	return (
		typeof value === "string" &&
		value.length > 0 &&
		value.length <= max &&
		value.isWellFormed() &&
		!value.includes("\0") &&
		Buffer.byteLength(value) <= max
	);
}
function exactRecord(
	value: unknown,
	required: readonly string[],
	optional: readonly string[] = [],
) {
	if (!value || typeof value !== "object" || Array.isArray(value))
		throw new Error();
	const record = value as Record<string, unknown>;
	const allowed = new Set([...required, ...optional]);
	if (
		Object.keys(record).some((key) => !allowed.has(key)) ||
		required.some((key) => !Object.hasOwn(record, key))
	)
		throw new Error();
	return record;
}
function parseReplyRoute(value: unknown): WecomReplyRouteV1 {
	const route = exactRecord(
		value,
		["bindingReference", "credentialVersion", "expiresAt", "scope"],
		["responseUrl", "recipientId", "websocket"],
	);
	if (
		!boundedText(route.bindingReference) ||
		!boundedText(route.credentialVersion) ||
		!boundedText(route.expiresAt) ||
		!Number.isFinite(Date.parse(route.expiresAt))
	)
		throw new Error();
	const scope = exactRecord(route.scope, [
		"agentId",
		"bindingReference",
		"kind",
		"senderId",
		"peerId",
		"conversationType",
		"threadId",
	]);
	if (
		!boundedText(scope.agentId) ||
		!boundedText(scope.bindingReference) ||
		(scope.kind !== "wecom_bot" && scope.kind !== "wecom_app") ||
		!boundedText(scope.senderId) ||
		!boundedText(scope.peerId) ||
		(scope.conversationType !== "single" &&
			scope.conversationType !== "group") ||
		(scope.threadId !== null && !boundedText(scope.threadId))
	)
		throw new Error();
	if (route.responseUrl !== undefined && !boundedText(route.responseUrl, 4096))
		throw new Error();
	if (route.recipientId !== undefined && !boundedText(route.recipientId))
		throw new Error();
	if (route.websocket !== undefined) {
		const websocket = exactRecord(route.websocket, [
			"connectionId",
			"requestId",
			"streamId",
		]);
		if (
			!boundedText(websocket.connectionId) ||
			!boundedText(websocket.requestId) ||
			!boundedText(websocket.streamId)
		)
			throw new Error();
	}
	return route as unknown as WecomReplyRouteV1;
}
function replyKeyId(key: ReturnType<typeof createPublicKey>) {
	return createHash("sha256")
		.update(key.export({ type: "spki", format: "der" }))
		.digest("hex");
}
export function createWecomReplyEncryptorV1(publicKeyPem: string) {
	const key = createPublicKey(publicKeyPem);
	if (
		key.asymmetricKeyType !== "rsa" ||
		(key.asymmetricKeyDetails?.modulusLength ?? 0) < 3072
	)
		throw new Error("Invalid WeCom reply public key");
	const keyId = replyKeyId(key);
	return async (route: WecomReplyRouteV1): Promise<string> => {
		const dek = randomBytes(32);
		const iv = randomBytes(12);
		try {
			const cipher = createCipheriv("aes-256-gcm", dek, iv);
			cipher.setAAD(Buffer.from(`wecom-reply-v1:${keyId}`));
			const ciphertext = Buffer.concat([
				cipher.update(JSON.stringify(route), "utf8"),
				cipher.final(),
			]);
			return JSON.stringify({
				version: 1,
				keyId,
				iv: iv.toString("base64"),
				tag: cipher.getAuthTag().toString("base64"),
				ciphertext: ciphertext.toString("base64"),
				wrapped: publicEncrypt(
					{
						key,
						padding: constants.RSA_PKCS1_OAEP_PADDING,
						oaepHash: "sha256",
					},
					dek,
				).toString("base64"),
			});
		} finally {
			dek.fill(0);
		}
	};
}
export function createWecomReplyDecryptorV1(
	privateKeyPem: string | readonly string[],
) {
	const keys = new Map(
		(typeof privateKeyPem === "string" ? [privateKeyPem] : privateKeyPem).map(
			(pem) => {
				const key = createPrivateKey(pem);
				if (
					key.asymmetricKeyType !== "rsa" ||
					(key.asymmetricKeyDetails?.modulusLength ?? 0) < 3072
				)
					throw new Error("Invalid WeCom reply private key");
				return [replyKeyId(createPublicKey(key)), key] as const;
			},
		),
	);
	if (keys.size === 0) throw new Error("Invalid WeCom reply private key");
	return async (handle: string): Promise<WecomReplyRouteV1> => {
		let dek: Buffer | undefined;
		try {
			if (handle.length > 12000) throw new Error();
			const value = JSON.parse(handle);
			if (!value || typeof value !== "object" || value.version !== 1)
				throw new Error();
			const key = keys.get(value.keyId);
			if (!key) throw new Error();
			const decode = (encoded: unknown, expectedLength?: number) => {
				if (typeof encoded !== "string") throw new Error();
				const decoded = Buffer.from(encoded, "base64");
				if (
					decoded.toString("base64") !== encoded ||
					(expectedLength !== undefined && decoded.length !== expectedLength)
				)
					throw new Error();
				return decoded;
			};
			dek = privateDecrypt(
				{ key, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" },
				decode(
					value.wrapped,
					(key.asymmetricKeyDetails?.modulusLength ?? 0) / 8,
				),
			);
			if (dek.length !== 32) throw new Error();
			const decipher = createDecipheriv(
				"aes-256-gcm",
				dek,
				decode(value.iv, 12),
			);
			decipher.setAAD(Buffer.from(`wecom-reply-v1:${value.keyId}`));
			decipher.setAuthTag(decode(value.tag, 16));
			return parseReplyRoute(
				JSON.parse(
					Buffer.concat([
						decipher.update(decode(value.ciphertext)),
						decipher.final(),
					]).toString("utf8"),
				),
			);
		} catch {
			throw new Error("WeCom reply route is unavailable");
		} finally {
			dek?.fill(0);
		}
	};
}
function applicationTextParts(text: string): string[] {
	const parts: string[] = [];
	let part = "";
	let bytes = 0;
	for (const point of text) {
		const pointBytes = Buffer.byteLength(point);
		if (bytes + pointBytes > 2048) {
			parts.push(part);
			part = "";
			bytes = 0;
		}
		part += point;
		bytes += pointBytes;
	}
	if (part) parts.push(part);
	return parts;
}
async function sendWecomMessage(
	fetcher: typeof fetch,
	url: string,
	body: unknown,
): Promise<"sent" | "failed" | "unknown"> {
	try {
		const response = await fetcher(url, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(body),
			redirect: "error",
			signal: AbortSignal.timeout(10_000),
		});
		if (!response.ok) return "unknown";
		const reader = response.body?.getReader();
		if (!reader) return "unknown";
		let size = 0;
		const chunks: Uint8Array[] = [];
		try {
			for (;;) {
				const part = await reader.read();
				if (part.done) break;
				size += part.value.byteLength;
				if (size > 65536) return "unknown";
				chunks.push(part.value);
			}
		} finally {
			await reader.cancel();
		}
		const data = JSON.parse(
			new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)),
		) as {
			errcode?: unknown;
			invaliduser?: unknown;
			unlicenseduser?: unknown;
		};
		if (data.errcode === 0 && !data.invaliduser && !data.unlicenseduser)
			return "sent";
		if (
			(typeof data.errcode === "number" && data.errcode !== 0) ||
			data.invaliduser ||
			data.unlicenseduser
		)
			return "failed";
		return "unknown";
	} catch {
		return "unknown";
	}
}
// Worker-managed application replies carry only the sending identity and its
// immutable credential version. Callback signing material belongs to the API.
type ReplyConfiguration = Omit<
	WecomConfigurationV1,
	"token" | "encodingAesKey"
> &
	Partial<Pick<WecomConfigurationV1, "token" | "encodingAesKey">>;

export function createWecomSenderV1<
	Configuration extends ReplyConfiguration = WecomConfigurationV1,
>(options: {
	readonly readActiveResultEvidence?: WecomActiveResultEvidenceReaderV1;
	readonly resolveConfiguration: (
		scope: WecomScopeV1,
	) => Promise<Configuration | null>;
	readonly revealReply: (handle: string) => Promise<WecomReplyRouteV1>;
	readonly getApplicationAccessToken: (
		config: Configuration,
	) => Promise<string>;
	readonly fetch?: typeof fetch;
	readonly now?: () => Date;
}): WecomSendPortV1 {
	// #3229：自建应用与显式机器人回调声明为不支持媒体（工程 Spec §14.2.3）。Core 在交给本 sender
	// 之前去掉结果文件并在文本中说明，这里只发送文本；不实现 planMedia/sendMedia。
	const now = options.now ?? (() => new Date());
	const windows = new Map<string, ReturnType<typeof createWecomRateWindowV1>>();
	async function activeLimits(input: ActiveCapabilityInput) {
		if (
			input.kind !== "text" ||
			input.scope.kind !== "wecom_app" ||
			input.scope.conversationType !== "single"
		)
			return null;
		const config = await options.resolveConfiguration(input.scope);
		const route = await options.revealReply(input.replyHandle);
		if (
			config?.kind !== "wecom_app" ||
			!config.applicationId ||
			!/^[1-9][0-9]{0,14}$/.test(config.applicationId) ||
			config.agentId !== input.scope.agentId ||
			route.websocket ||
			route.responseUrl ||
			!route.recipientId ||
			route.recipientId !== input.scope.senderId ||
			/[|@]/.test(route.recipientId) ||
			wecomScopeKeyV1(route.scope) !== wecomScopeKeyV1(input.scope) ||
			route.bindingReference !== config.bindingReference ||
			config.bindingReference !== input.scope.bindingReference ||
			route.credentialVersion !== config.credentialVersion
		)
			return null;
		return readWecomActiveResultLimitsV1(
			options.readActiveResultEvidence,
			{
				scope: route.scope,
				channelRevision: input.channelRevision,
				kind: input.kind,
				credentialVersion: config.credentialVersion,
				protocol: "wecom/cgi-bin/message/send",
			},
			now,
		);
	}
	return {
		resolveActiveCapability: async (input) =>
			Boolean(await activeLimits(input).catch(() => null)),
		async send(input) {
			const active = input.activeChannelRevision !== undefined;
			let url: string;
			let bodies: unknown[];
			let replyExpiresAt: number;
			let config: Configuration;
			try {
				if (input.text.length === 0 || !input.text.isWellFormed())
					return "failed";
				const resolved = await options.resolveConfiguration(input.scope);
				const route = await options.revealReply(input.replyHandle);
				if (
					!resolved ||
					resolved.bindingReference !== input.scope.bindingReference ||
					resolved.agentId !== input.scope.agentId ||
					resolved.kind !== input.scope.kind ||
					wecomScopeKeyV1(route.scope) !== wecomScopeKeyV1(input.scope) ||
					route.bindingReference !== resolved.bindingReference ||
					route.credentialVersion !== resolved.credentialVersion ||
					!Number.isFinite(Date.parse(route.expiresAt)) ||
					(input.activeChannelRevision !== undefined &&
						!(await activeLimits({
							...input,
							channelRevision: input.activeChannelRevision,
							kind: "text",
						})))
				)
					return "failed";
				config = resolved;
				replyExpiresAt = Date.parse(route.expiresAt);
				if (config.kind === "wecom_bot") {
					const target = new URL(route.responseUrl ?? "");
					if (
						target.origin !== "https://qyapi.weixin.qq.com" ||
						target.pathname !== "/cgi-bin/aibot/response" ||
						target.username ||
						target.password ||
						target.hash ||
						target.searchParams.size !== 1 ||
						!target.searchParams.get("response_code") ||
						Buffer.byteLength(input.text) > 20_480
					)
						return "failed";
					url = target.href;
					bodies = [{ msgtype: "markdown", markdown: { content: input.text } }];
				} else {
					if (
						!config.applicationId ||
						!/^[1-9][0-9]{0,14}$/.test(config.applicationId) ||
						route.recipientId !== input.scope.senderId ||
						/[|@]/.test(route.recipientId) ||
						Buffer.byteLength(input.text) > 20_480
					)
						return "failed";
					url = "";
					bodies = applicationTextParts(input.text).map((content) => ({
						touser: route.recipientId,
						msgtype: "text",
						agentid: Number(config.applicationId),
						text: { content },
					}));
				}
			} catch {
				return "failed";
			}
			for (const [index, body] of bodies.entries()) {
				if (!active && replyExpiresAt <= now().getTime())
					return index > 0 ? "unknown" : "expired_unaccepted";
				try {
					const current =
						index === 0
							? config
							: await options.resolveConfiguration(input.scope);
					if (
						!current ||
						current.bindingReference !== config.bindingReference ||
						current.agentId !== config.agentId ||
						current.kind !== config.kind ||
						current.credentialVersion !== config.credentialVersion ||
						current.token !== config.token ||
						current.encodingAesKey !== config.encodingAesKey ||
						current.applicationId !== config.applicationId ||
						current.corporationId !== config.corporationId
					)
						return index > 0 ? "unknown" : "failed";
					if (!input.revalidate || (await input.revalidate()) !== true)
						return index > 0 ? "unknown" : "failed";
					if (current.kind === "wecom_app") {
						const token = await options.getApplicationAccessToken(current);
						if (!token) return index > 0 ? "unknown" : "failed";
						url = `https://qyapi.weixin.qq.com/cgi-bin/message/send?access_token=${encodeURIComponent(token)}`;
						if ((await input.revalidate()) !== true)
							return index > 0 ? "unknown" : "failed";
					}
					if (input.activeChannelRevision !== undefined) {
						const limits = await activeLimits({
							...input,
							channelRevision: input.activeChannelRevision,
							kind: "text",
						});
						const instant = now().getTime();
						if (
							!limits ||
							Buffer.byteLength(input.text) > limits.maxBytes ||
							(await input.revalidate()) !== true
						)
							return index > 0 ? "unknown" : "failed";
						const key = wecomScopeKeyV1(input.scope);
						for (const [id, window] of windows)
							if (window.idle(instant)) windows.delete(id);
						const window = windows.get(key) ?? createWecomRateWindowV1();
						if (!window.available(instant, limits.perMinute, limits.perHour))
							return index > 0 ? "unknown" : "failed";
						windows.set(key, window);
						window.take(instant);
					}
					if (!active && replyExpiresAt <= now().getTime())
						return index > 0 ? "unknown" : "expired_unaccepted";
				} catch {
					return index > 0 ? "unknown" : "failed";
				}
				const status = await sendWecomMessage(
					options.fetch ?? fetch,
					url,
					body,
				);
				if (status !== "sent")
					return index > 0 && status === "failed" ? "unknown" : status;
			}
			return "sent";
		},
	};
}
