/** The persisted original installation and command selected before lifecycle source lookup (§13.5.7). */
export interface ConnectionHistoricalRevocationTargetV1 {
	readonly authorizationId: string;
	readonly authorizationRevision: number;
	readonly confirmationRevision: string;
	readonly installationRevision: number;
	readonly associationRevision: number;
	readonly userId: string;
	readonly agentId: string;
	readonly connectionAgentId: string;
	readonly registrationKeyHash: string;
	readonly templateDigest: string;
	readonly command: "prepare" | "revoke";
	readonly commandId: string;
	readonly commandStatus: "unknown" | "completed";
	readonly commandKeyHash: string;
	readonly commandRequestDigest: string;
	readonly consumerId: string | null;
	readonly clientId: string | null;
	readonly instanceId: string | null;
}

/** Used only for the protected source read; the archive persists the target without this lookup. */
export type ConnectionHistoricalRevocationReadTargetV1 =
	ConnectionHistoricalRevocationTargetV1 & {
		readonly lookup: {
			readonly registrationKey: string;
			readonly registration: {
				readonly endpoint: string;
				readonly clientName: string;
				readonly redirectUri: string;
				readonly resource: string;
				readonly scope: "mcp";
				readonly source: { readonly ref: string; readonly revision: string };
				readonly configFingerprint: string;
				readonly registrationKeyHash: string;
			};
		};
	};
