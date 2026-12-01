import {
	ExternalAgentRelayAuthorizationsV3,
	ExternalAuthorizations,
	ExternalRelayAuthorizationsV2,
	ExternalRuntimeDirectory,
} from "@agent-infra/contracts/pilot";
import type { SecretActivationDecryptorPortV1 } from "@agent-infra/platform-core";
import type { ExternalServiceStore } from "@agent-infra/platform-store";
import {
	readExternalServiceManifest,
	withExternalServiceClient,
} from "./external-service-client.js";

export function createExternalServiceProbe(
	store: ExternalServiceStore,
	decryptor: SecretActivationDecryptorPortV1,
	transport: typeof fetch = fetch,
	supportsIssuer?: (
		serviceId: string,
		revision: number,
		origin: string,
	) => boolean,
) {
	return () =>
		store.processQuery(async ({ id, revision, action, actorId }, version) =>
			withExternalServiceClient(
				{ ...version, id, revision },
				decryptor,
				transport,
				AbortSignal.timeout(5000),
				async (request) => {
					const capability =
						action === "targets"
							? "discovery"
							: action === "discover" || version.modelEndpointId !== null
								? "model-authorization"
								: undefined;
					const manifest = await readExternalServiceManifest(
						request,
						id,
						capability,
					);
					if (action === "test") {
						const relayAuthorization =
							version.modelEndpointId !== null &&
							supportsIssuer?.(id, revision, version.url) === true;
						return { revision, manifest, relayAuthorization };
					}
					if (
						action === "relay-authorizations" ||
						action === "agent-relay-authorizations"
					) {
						if (version.modelEndpointId === null)
							throw new Error("Missing model endpoint");
						const directory =
							action === "agent-relay-authorizations"
								? ExternalAgentRelayAuthorizationsV3.parse(
										await request("/v3/model-authorizations", {
											schemaVersion: 3,
											purpose: "agent-default",
											subjectId: actorId,
										}),
									)
								: ExternalRelayAuthorizationsV2.parse(
										await request("/v2/model-authorizations", {
											schemaVersion: 2,
											subjectId: actorId,
										}),
									);
						if (directory.instanceId !== id || directory.subjectId !== actorId)
							throw new Error("Invalid authorization directory");
						return { revision, directory };
					}
					if (action !== "targets" && action !== "discover")
						throw new Error("Invalid external service action");
					const body = { schemaVersion: 1, subjectId: actorId };
					if (action === "targets") {
						const directory = ExternalRuntimeDirectory.parse(
							await request("/v1/resources/query", body),
						);
						if (directory.instanceId !== id || directory.subjectId !== actorId)
							throw new Error("Invalid runtime directory");
						return { revision, directory };
					}
					const discovery = ExternalAuthorizations.parse(
						await request("/v1/model-authorizations", body),
					);
					if (discovery.instanceId !== id || discovery.subjectId !== actorId)
						throw new Error("Invalid authorization directory");
					return { revision, discovery };
				},
			),
		);
}
