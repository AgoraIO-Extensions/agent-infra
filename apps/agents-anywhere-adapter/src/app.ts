import { createHash, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import {
	ExternalRuntimeDirectory,
	ExternalRuntimeResultQuery,
	ExternalRuntimeSubmit,
	externalRuntimeResultStreamType,
} from "@agent-infra/contracts/pilot";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import {
	executionAvailable,
	executionResult,
	streamCompletedResult,
	submitExecution,
} from "./execution.js";
import { AccountDenied, configuration, nativeAccount } from "./native.js";

const query = z.strictObject({
	schemaVersion: z.literal(1),
	subjectId: z.string().min(1).max(256),
});
const digest = (value: string) => createHash("sha256").update(value).digest();

export function createAgentsAnywhereAdapter(
	configPath: string,
	transport: typeof fetch = fetch,
) {
	const app = new Hono<{
		Variables: { config: z.infer<typeof configuration> };
	}>();
	app.onError((error, c) =>
		error instanceof AccountDenied
			? c.json({ error: "forbidden" }, 403)
			: c.json({ error: "provider_unavailable" }, 503),
	);
	app.use("*", async (c, next) => {
		c.header("Cache-Control", "no-store");
		const config = configuration.parse(
			JSON.parse(await readFile(configPath, "utf8")),
		);
		const token = z
			.string()
			.regex(/^[\x21-\x7e]{16,8192}$/)
			.parse((await readFile(config.workerTokenFile, "utf8")).trim());
		if (
			!timingSafeEqual(
				digest(c.req.header("authorization") ?? ""),
				digest(`Bearer ${token}`),
			)
		)
			return c.json({ error: "unauthorized" }, 401);
		c.set("config", config);
		await next();
	});
	app.get("/.well-known/agent-infra-adapter", async (c) => {
		const cfg = c.var.config;
		const ready =
			cfg.operationDirectory &&
			cfg.accounts.some(
				(a) => a.projects && Object.keys(a.projects).length > 0,
			) &&
			(await executionAvailable(cfg.operationDirectory));
		return c.json({
			schemaVersion: 1,
			instanceId: cfg.instanceId,
			capabilities: ready ? ["discovery", "execution"] : ["discovery"],
		});
	});
	app.use("/v1/resources/query", bodyLimit({ maxSize: 4096 }));
	app.post("/v1/resources/query", async (c) => {
		const input = query.safeParse(await c.req.json().catch(() => null));
		if (!input.success) return c.json({ error: "invalid_request" }, 400);
		const { subjectId } = input.data;
		const config = c.var.config;
		const directory: z.infer<typeof ExternalRuntimeDirectory> = {
			schemaVersion: 1,
			instanceId: config.instanceId,
			subjectId,
			devices: [],
		};
		const native = await nativeAccount(
			config,
			subjectId,
			AbortSignal.any([c.req.raw.signal, AbortSignal.timeout(4500)]),
			transport,
		);
		if (!native) return c.json(directory);
		const { devices } = native;
		for (let offset = 0; offset < devices.length; offset += 8) {
			const batch = await Promise.all(
				devices.slice(offset, offset + 8).map(async (device) => {
					const runtimes = await native.runtimes(device.id);
					return {
						ref: device.id,
						displayName: device.name,
						status: device.status,
						runtimes: runtimes.map((runtime) => {
							const executable =
								runtime.present && runtime.active && runtime.configured;
							let status: "available" | "unavailable" | "unknown" =
								"unavailable";
							if (device.status === "online" && executable) {
								if (runtime.status === "running" && runtime.available)
									status = "available";
								else if (
									["unknown", "starting", "discovering", "validating"].includes(
										runtime.status,
									)
								)
									status = "unknown";
							}
							return {
								ref: runtime.runtimeId,
								displayName: runtime.name,
								status,
								capabilities: executable
									? (runtime.capabilities?.["session.send_message"] ??
											runtime.capabilities?.startTurn) &&
										config.operationDirectory &&
										native.link.projects?.[device.id]
										? ["execute" as const, "resume" as const]
										: ["execute" as const]
									: [],
							};
						}),
					};
				}),
			);
			directory.devices.push(...batch);
		}
		return c.json(ExternalRuntimeDirectory.parse(directory));
	});
	app.use("/v1/executions", bodyLimit({ maxSize: 1048576 }));
	app.use("/v1/executions/result", bodyLimit({ maxSize: 8192 }));
	for (const path of ["/v1/executions", "/v1/executions/result"] as const) {
		app.post(path, async (c) => {
			const config = c.var.config;
			const storage = config.operationDirectory;
			if (!storage) return c.json({ error: "unsupported" }, 404);
			const value = await c.req.json().catch(() => null);
			const input =
				path === "/v1/executions"
					? ExternalRuntimeSubmit.safeParse(value)
					: ExternalRuntimeResultQuery.safeParse(value);
			if (!input.success) return c.json({ error: "invalid_request" }, 400);
			const request = input.data;
			if (request.instanceId !== config.instanceId) throw new AccountDenied();
			const native = await nativeAccount(
				config,
				request.subjectId,
				AbortSignal.any([c.req.raw.signal, AbortSignal.timeout(30000)]),
				transport,
			);
			if (!native) throw new AccountDenied();
			if ("text" in request) {
				const accepted = await submitExecution(
					storage,
					config.origin,
					native,
					request,
				);
				return accepted
					? c.json(accepted, 200)
					: c.json({ error: "outcome_unknown" }, 409);
			}
			const result = await executionResult(
				storage,
				config.origin,
				native,
				request,
			);
			if (!result) return c.json({ error: "not_found" }, 404);
			const acceptsV2 = c.req
				.header("accept")
				?.split(",")
				.some((type) => type.trim() === externalRuntimeResultStreamType);
			if (result.status === "result_pending_unknown" && !acceptsV2)
				return c.json({ error: "outcome_unknown" }, 409);
			if (result.status === "completed" && acceptsV2) {
				return c.body(streamCompletedResult(result), 200, {
					"content-type": externalRuntimeResultStreamType,
					vary: "Accept",
				});
			}
			return c.json(result);
		});
	}
	return app;
}
