import {
	DeploymentConfigurationProjectionV2Schema,
	DeploymentConfigurationProjectionV3Schema,
} from "@agent-infra/contracts/pilot";
import type { ReadDeploymentBrowsers } from "@agent-infra/model-catalog";
import type { Hono } from "hono";
import { HttpProtocolError, requestMetadata } from "./common.js";
import { type IdentityAdapter, resolveIdentity } from "./identity.js";

export interface DeploymentConfigurationRoutesDependencies {
	readonly identity: IdentityAdapter;
	readonly read: () => Promise<unknown>;
	readonly readBrowsers?: ReadDeploymentBrowsers;
}

export function registerDeploymentConfigurationRoutes(
	app: Hono,
	dependencies: DeploymentConfigurationRoutesDependencies,
): void {
	for (const version of [2, 3])
		app.get(`/api/v${version}/deployment/configuration`, async (context) => {
			const metadata = requestMetadata(context.req.raw);
			await resolveIdentity(
				dependencies.identity,
				context.req.raw,
				metadata.traceId,
			);
			try {
				const choices = DeploymentConfigurationProjectionV2Schema.parse(
					await dependencies.read(),
				);
				if (version === 2) return context.json(choices);
				const browsers = await dependencies.readBrowsers?.();
				const now = Date.now();
				let earliestExpiry = Number.POSITIVE_INFINITY;
				const templates = choices.templates.map((template) => {
					const browser = browsers?.get(template.templateId);
					if (browser?.status === "available") {
						if (browser.validUntil <= now)
							return {
								...template,
								browser: { status: "stale", reason: "expired" },
							};
						earliestExpiry = Math.min(earliestExpiry, browser.validUntil);
						return {
							...template,
							browser: {
								status: browser.status,
								operations: browser.operations,
							},
						};
					}
					return {
						...template,
						browser: browser ?? {
							status: "not_configured",
							reason:
								template.readiness?.state === "unregistered"
									? "unregistered"
									: "missing_receipt",
						},
					};
				});
				context.header("Cache-Control", "no-store");
				if (Number.isFinite(earliestExpiry)) {
					// HTTP dates have second precision. Round down the remaining lifetime.
					const lifetime = Math.floor((earliestExpiry - now) / 1000) * 1000;
					context.header("Date", new Date(now).toUTCString());
					context.header("Expires", new Date(now + lifetime).toUTCString());
				}
				return context.json(
					DeploymentConfigurationProjectionV3Schema.parse({
						...choices,
						schemaVersion: 3,
						templates,
					}),
				);
			} catch {
				throw new HttpProtocolError("DEPENDENCY_UNAVAILABLE", metadata.traceId);
			}
		});
}
