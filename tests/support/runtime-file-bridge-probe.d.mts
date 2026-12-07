import type { KeyObject } from "node:crypto";
import type * as contracts from "@agent-infra/contracts/runtime";

export const fileBridgeProbeRuntimeIdentity: Readonly<{
	workerId: string;
	grantIssuer: string;
	grantKeyId: string;
	agentId: string;
	principalId: string;
}>;

type SubmittedTurn = {
	transport: contracts.RuntimeSubmitTurnTransportV4;
	request: contracts.RuntimeSubmitTurnRequestV4;
	grantToken: string;
};

export function signedSubmitTurnV4(input: {
	contracts: typeof contracts;
	privateKey: KeyObject;
	binding: { conversationId: string; executionId: string; turnId: string };
	attachments: string[];
	selection: contracts.RuntimeSubmitTurnRequestV4["selection"];
	relayKey: string;
	hostSessionRef?: string | null;
	now?: number;
}): Promise<SubmittedTurn>;

export function signedEventReadV4(input: {
	contracts: typeof contracts;
	privateKey: KeyObject;
	submitted: SubmittedTurn;
	hostSessionRef: string;
	afterCursor: string | null;
	now?: number;
}): Promise<contracts.RuntimeEventReadRequestV4>;
