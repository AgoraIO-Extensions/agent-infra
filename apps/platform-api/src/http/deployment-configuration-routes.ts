import {
	DeploymentConfigurationProjectionV2Schema,
	DeploymentConfigurationProjectionV3Schema,
} from "@agent-infra/contracts/pilot";
import type { ReadDeploymentBrowsers } from "@agent-infra/platform-core";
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
				context.header("Cache-Control", "no-store");
				return context.json(
					DeploymentConfigurationProjectionV3Schema.parse({
						...choices,
						schemaVersion: 3,
						templates: choices.templates.map((template) => {
							const browser = browsers?.get(template.templateId);
							return {
								...template,
								browser:
									browser?.status === "available"
										? { status: browser.status, operations: browser.operations }
										: (browser ?? {
												status: "not_configured",
												reason:
													template.readiness?.state === "unregistered"
														? "unregistered"
														: "missing_receipt",
											}),
							};
						}),
					}),
				);
			} catch {
				throw new HttpProtocolError("DEPENDENCY_UNAVAILABLE", metadata.traceId);
			}
		});
}
