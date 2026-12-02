import { readFile } from "node:fs/promises";
import { isAbsolute } from "node:path";
import {
	ExternalServiceId,
	externalServiceOrigin,
} from "@agent-infra/contracts/pilot";
import { z } from "zod";

const id = z.string().min(1).max(256);
const file = z.string().refine(isAbsolute);
const origin = z.string().transform(externalServiceOrigin);
const credential = z.string().regex(/^[\x21-\x7e]{16,8192}$/);
export const configuration = z.strictObject({
	instanceId: ExternalServiceId,
	origin,
	workerTokenFile: file,
	operationDirectory: file.optional(),
	// Provider-owned, read-only snapshot for the model-authorization contract.
	modelAuthorizationsFile: file.optional(),
	accounts: z
		.array(
			z.strictObject({
				subjectId: id,
				userId: id,
				grantFile: file,
				projects: z.record(id, id).optional(),
			}),
		)
		.refine(
			(accounts) =>
				new Set(accounts.map((account) => account.subjectId)).size ===
					accounts.length &&
				new Set(accounts.map((account) => account.userId)).size ===
					accounts.length,
		),
});
const grant = z.strictObject({ origin, accessToken: credential });
const account = z.object({ userId: id, disabled: z.boolean() });
const connectors = z.object({
	connectors: z
		.array(
			z.object({
				id: id.regex(/^[a-zA-Z0-9_-]+$/),
				userId: id,
				name: z.string(),
				status: z.enum(["online", "offline"]),
			}),
		)
		.max(256),
});
const inventory = z.object({
	connectorId: id,
	runtimes: z
		.array(
			z.object({
				connectorId: id,
				runtimeId: id,
				runtimeType: id.optional(),
				capabilities: z
					.object({
						"session.send_message": z.boolean().optional(),
						startTurn: z.boolean().optional(),
					})
					.optional(),
				name: z.string(),
				present: z.boolean(),
				configured: z.boolean(),
				active: z.boolean(),
				available: z.boolean(),
				status: z.string(),
			}),
		)
		.max(128),
});

export class AccountDenied extends Error {}
export type Config = z.infer<typeof configuration>;
export async function nativeAccount(
	config: Config,
	subjectId: string,
	signal: AbortSignal,
	transport: typeof fetch,
) {
	const link = config.accounts.find((item) => item.subjectId === subjectId);
	if (!link) return null;
	const auth = grant.parse(JSON.parse(await readFile(link.grantFile, "utf8")));
	if (auth.origin !== config.origin) throw new AccountDenied();
	async function request(path: string, body?: object): Promise<unknown> {
		const response = await transport(new URL(`/api/v2${path}`, config.origin), {
			method: body ? "POST" : "GET",
			headers: {
				authorization: `Bearer ${auth.accessToken}`,
				accept: "application/json",
				...(body ? { "content-type": "application/json" } : {}),
			},
			body: body && JSON.stringify(body),
			redirect: "error",
			credentials: "omit",
			signal,
		});
		if (
			!response.ok ||
			response.redirected ||
			!/^application\/json\b/i.test(response.headers.get("content-type") ?? "")
		) {
			await response.body?.cancel();
			if (
				response.status === 401 ||
				response.status === 403 ||
				response.status === 404
			)
				throw new AccountDenied();
			throw Error("Native service unavailable");
		}
		return response.json();
	}
	const me = account.parse(await request("/auth/me"));
	if (me.disabled || me.userId !== link.userId) throw new AccountDenied();
	const devices = connectors.parse(await request("/connectors")).connectors;
	if (devices.some((device) => device.userId !== me.userId))
		throw new AccountDenied();
	async function runtimes(deviceId: string) {
		const list = inventory.parse(
			await request(`/connectors/${encodeURIComponent(deviceId)}/runtimes`),
		);
		if (
			list.connectorId !== deviceId ||
			list.runtimes.some((item) => item.connectorId !== deviceId)
		)
			throw new AccountDenied();
		return list.runtimes;
	}
	return { link, request, devices, runtimes };
}
export type Native = NonNullable<Awaited<ReturnType<typeof nativeAccount>>>;
