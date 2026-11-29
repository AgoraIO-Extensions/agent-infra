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
