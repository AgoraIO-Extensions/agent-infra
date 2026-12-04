import { createHash, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { modelOperationV1 } from "./catalog.js";
import {
	observeRelayStageV1,
	type RelayStageObserverV1,
} from "./relay-stage.js";

type ValidationResult = "valid" | "invalid" | "unavailable";
function isBillingUrl(value: string): boolean {
	try {
		const url = new URL(value);
		return (
			url.protocol === "https:" &&
			url.href === value &&
			url.pathname === "/v1/sub2api/billing" &&
			!url.username &&
			!url.password &&
			!url.search &&
			!url.hash
		);
	} catch {
		return false;
	}
}

async function readRelayJson(
	response: Response,
	signal: AbortSignal,
	maximumBytes: number,
): Promise<unknown> {
	if (
		!/^application\/json(?:\s*;|$)/i.test(
			response.headers.get("content-type") ?? "",
		) ||
		!response.body
	) {
		void response.body?.cancel().catch(() => {});
		throw new Error("RELAY_RESPONSE_UNAVAILABLE");
	}
	const reader = response.body.getReader();
	const decoder = new TextDecoder("utf-8", { fatal: true });
	let body = "";
	let bytes = 0;
	try {
		for (;;) {
			const chunk = await modelOperationV1(signal, () => reader.read());
			if (chunk.done) break;
			bytes += chunk.value.byteLength;
			if (bytes > maximumBytes) throw new Error("RELAY_RESPONSE_UNAVAILABLE");
			body += decoder.decode(chunk.value, { stream: true });
		}
		body += decoder.decode();
	} finally {
		void reader.cancel().catch(() => {});
		reader.releaseLock();
	}
	return JSON.parse(body) as unknown;
}

async function readBillingResponse(
	response: Response,
	signal: AbortSignal,
): Promise<void> {
	const value = await readRelayJson(response, signal, 16_384);
	if (!value || typeof value !== "object" || Array.isArray(value))
		throw new Error("BILLING_UNAVAILABLE");
	const billing = value as Record<string, unknown>;
	if (
		billing.object !== "sub2api.key_billing" ||
		billing.schema_version !== 1 ||
		billing.billing_scope !== "token"
	)
		throw new Error("BILLING_UNAVAILABLE");
}

/** Authentication-only validation for the reviewed Relay billing adapter. */
export function createPersonalRelayKeyValidatorV1(input: {
	readonly profile: "sub2api-key-billing-v1";
	readonly billingUrl: string;
	readonly fetch?: typeof fetch;
	readonly timeoutMs?: number;
	readonly observe?: RelayStageObserverV1;
}): (keyValue: string, signal?: AbortSignal) => Promise<ValidationResult> {
	const fetcher = input.fetch ?? globalThis.fetch;
	const approvedBillingUrl = input.billingUrl;
	const timeoutMs = input.timeoutMs ?? 10_000;
	return async (keyValue, parentSignal) => {
		if (!/^[\x21-\x7e]{16,8192}$/.test(keyValue)) return "invalid";
		if (
			input.profile !== "sub2api-key-billing-v1" ||
			!isBillingUrl(approvedBillingUrl) ||
			!Number.isSafeInteger(timeoutMs) ||
			timeoutMs < 1 ||
			timeoutMs > 10_000
		)
			return "unavailable";
		const signal = parentSignal
			? AbortSignal.any([parentSignal, AbortSignal.timeout(timeoutMs)])
			: AbortSignal.timeout(timeoutMs);
		try {
			return await observeRelayStageV1(
				input.observe,
				"billing",
				signal,
				async (status) => {
					const response = await modelOperationV1(signal, () =>
						fetcher(approvedBillingUrl, {
							method: "GET",
							headers: {
								Authorization: `Bearer ${keyValue}`,
								Accept: "application/json",
							},
							redirect: "error",
							signal,
						}),
					);
					status(response.status);
					if (
						response.redirected ||
						(response.url && response.url !== approvedBillingUrl)
					) {
						void response.body?.cancel().catch(() => {});
						return "unavailable";
					}
					if (response.status !== 200) {
						void response.body?.cancel().catch(() => {});
						return response.status === 401 || response.status === 403
							? "invalid"
							: "unavailable";
					}
					await readBillingResponse(response, signal);
					return "valid" as const;
				},
				(value) =>
					value === "valid"
						? "completed"
						: value === "invalid"
							? "rejected"
							: "failed",
			);
		} catch {
			return "unavailable";
		}
	};
}

const sub2ApiId = z.number().int().positive();
const sub2ApiAccount = z.object({ id: sub2ApiId, status: z.string() });
const sub2ApiKeyPage = z.object({
	items: z
		.array(
			z.object({
				user_id: sub2ApiId,
				key: z.string().min(1).max(8192),
				status: z.string(),
				group_id: sub2ApiId.nullable(),
				group: sub2ApiAccount.nullable().optional(),
				quota: z.number().nonnegative(),
				quota_used: z.number().nonnegative(),
				expires_at: z.iso.datetime({ offset: true }).nullable(),
			}),
		)
		.max(100),
	total: z.number().int().min(0).max(1000),
});
const sub2ApiSuccess = z.object({ code: z.literal(0), data: z.unknown() });
const sub2ApiUserNotFound = z.object({
	code: z.literal(404),
	reason: z.literal("USER_NOT_FOUND"),
});

/** Bind one payment purpose's trusted subjects to Sub2API accounts. */
export function createSub2ApiManualRelayKeyConfirmationV1(input: {
	readonly origin: string;
	readonly relayReadKey: string;
	readonly accounts: Readonly<Record<string, number>>;
	readonly agentGroupIds: readonly number[];
	readonly fetch?: typeof fetch;
}): (
	request: { readonly subjectId: string; readonly keyValue: string },
	signal: AbortSignal,
) => Promise<"authorized" | "denied" | "unavailable"> {
	const origin = URL.parse(input.origin);
	const relayReadKey = input.relayReadKey;
	const accounts = new Map(Object.entries(input.accounts));
	const groupIds = new Set(input.agentGroupIds);
	const fetcher = input.fetch ?? globalThis.fetch;
	if (
		origin?.protocol !== "https:" ||
		origin.origin !== input.origin ||
		!/^[\x21-\x7e]{16,8192}$/.test(relayReadKey) ||
		[...accounts.values(), ...groupIds].some(
			(id) => !sub2ApiId.safeParse(id).success,
		)
	)
		throw new Error("SUB2API_MANUAL_KEY_CONFIGURATION_INVALID");
	const approvedOrigin = origin.origin;

	async function read(
		path: string,
		signal: AbortSignal,
		allowNotFound = false,
	) {
		const url = new URL(path, approvedOrigin);
		const response = await modelOperationV1(signal, () =>
			fetcher(url, {
				method: "GET",
				headers: { "x-api-key": relayReadKey, accept: "application/json" },
				redirect: "error",
				credentials: "omit",
				cache: "no-store",
				signal,
			}),
		);
		if (
			(response.status !== 200 &&
				!(allowNotFound && response.status === 404)) ||
			response.redirected ||
			(response.url && response.url !== url.href)
		) {
			void response.body?.cancel().catch(() => {});
			throw new Error("RELAY_RESPONSE_UNAVAILABLE");
		}
		return response;
	}

	async function readKeyPage(
		userPath: string,
		page: number,
		signal: AbortSignal,
	) {
		const response = await read(
			`${userPath}/api-keys?page=${page}&page_size=100&sort_by=id&sort_order=asc`,
			signal,
		);
		const body = await readRelayJson(response, signal, 1_048_576);
		return sub2ApiKeyPage.parse(sub2ApiSuccess.parse(body).data);
	}

	return async ({ subjectId, keyValue }, signal) => {
		const accountId = accounts.get(subjectId);
		if (accountId === undefined) return "denied";
		const firstPageController = new AbortController();
		try {
			const userPath = `/api/v1/admin/users/${accountId}`;
			// Both reads count toward admission's shared deadline. Verify the account
			// before using any Key metadata, even when the page arrives first.
			const accountRead = read(userPath, signal, true);
			const firstPage = readKeyPage(
				userPath,
				1,
				AbortSignal.any([signal, firstPageController.signal]),
			).catch(() => null);
			const accountResponse = await accountRead;
			const accountBody = await readRelayJson(
				accountResponse,
				signal,
				1_048_576,
			);
			if (accountResponse.status === 404)
				return sub2ApiUserNotFound.safeParse(accountBody).success
					? "denied"
					: "unavailable";
			const account = sub2ApiAccount.parse(
				sub2ApiSuccess.parse(accountBody).data,
			);
			if (account.id !== accountId || account.status !== "active")
				return "denied";

			const expected = createHash("sha256").update(keyValue).digest();
			let totalSeen = 0;
			for (let page = 1; page <= 10; page++) {
				const keys = await (page === 1
					? firstPage
					: readKeyPage(userPath, page, signal));
				signal.throwIfAborted();
				if (!keys) return "unavailable";
				if (keys.items.some((key) => key.user_id !== accountId))
					return "unavailable";
				const matches = keys.items.some(
					(key) =>
						key.status === "active" &&
						key.group_id !== null &&
						groupIds.has(key.group_id) &&
						key.group?.id === key.group_id &&
						key.group.status === "active" &&
						(key.expires_at === null ||
							Date.parse(key.expires_at) > Date.now()) &&
						(key.quota === 0 || key.quota_used < key.quota) &&
						timingSafeEqual(
							expected,
							createHash("sha256").update(key.key).digest(),
						),
				);
				if (matches) return "authorized";
				totalSeen += keys.items.length;
				if (totalSeen >= keys.total) return "denied";
				if (keys.items.length === 0) return "unavailable";
			}
		} catch {
			return "unavailable";
		} finally {
			firstPageController.abort();
		}
		return "unavailable";
	};
}
