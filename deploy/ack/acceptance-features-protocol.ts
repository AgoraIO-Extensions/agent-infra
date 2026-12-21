import protocol from "../../packages/contracts/artifacts/openapi/pilot-browser.v2.openapi.json" with { type: "json" };
import type { AcceptanceCancellation } from "./acceptance-lifecycle.ts";
import { acceptanceSessionFailureMessage, type createAcceptanceSessionFlow } from "./acceptance-session.ts";

export type FeatureOwner = { userId: string };
type Headers = Readonly<Record<PropertyKey, unknown>>;
export type Method = "GET" | "POST" | "PUT";
type Response = { status: number; json?: unknown; code?: string };
export type RequestOptions = { headers: Headers; body?: object; raw?: Uint8Array; timeoutMs?: number; signal?: AbortSignal };
type FeatureFiles = {
	readDeployment(): Promise<unknown> | unknown;
	readLimits(): Promise<unknown> | unknown;
	writeDeployment(input: object, mode: 0o600): Promise<void> | void;
};
type Session<User extends FeatureOwner> = Pick<ReturnType<typeof createAcceptanceSessionFlow<User>>, "openConversation" | "sendAndWait">;

export type FeatureOptions<User extends FeatureOwner> = {
	environment: string;
	codex: { modelId: string; reasoningLevel: string; preferredModelId?: string };
	request(method: Method, path: string, options: RequestOptions): Promise<Response>;
	authenticatedHeaders(user: User): Headers;
	ownedHeaders(user: User): Headers;
	session: Session<User>;
	cancellation: AcceptanceCancellation;
	selectedAgent?: { name: string; agentId: string };
	waitAgentReady(agentId: string, user: User, name: string): Promise<void>;
	files: FeatureFiles;
	now?: () => number;
	sleep?: (ms: number) => Promise<void>;
	uuid?: () => string;
};

const apiCodes = new Set<string>(protocol.components.schemas.PilotProtocolErrorV1.anyOf.flatMap(variant => variant.properties.code.enum));
export const encode = encodeURIComponent;
export const seconds = (milliseconds: number) => Math.round(milliseconds / 100) / 10;
export const record = (value: unknown): Record<string, unknown> | undefined =>
	value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
export const opaque = (value: unknown): value is string =>
	typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,254}$/u.test(value);
export const positive = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0;

class FeatureFailure extends Error {}
export const reject = (message: string): never => { throw new FeatureFailure(message); };
export const knownFeatureFailure = (error: unknown) => error instanceof FeatureFailure ? error.message : undefined;
export const featureFailureMessage = (error: unknown) =>
	knownFeatureFailure(error) ?? acceptanceSessionFailureMessage(error) ?? "ACCEPTANCE_FEATURE_FAILED";
export function responseError(label: string, response: Response): never {
	const status = Number.isSafeInteger(response.status) && response.status >= 100 && response.status <= 599 ? response.status : "unknown";
	const code = response.code && apiCodes.has(response.code) ? " " + response.code : "";
	return reject(`${label} returned ${status}${code}`);
}

type BindingVersion = { version: string; configurationRevision: number };
export type FeatureOperations<User extends FeatureOwner> = {
	read(user: User, path: string): Promise<Response>;
	write(user: User, method: "POST" | "PUT", path: string,
		options: Omit<RequestOptions, "headers"> & { headers?: Headers }): Promise<Response>;
	requireAgent(user: User, agentId: string): Promise<{ managementStatus: string }>;
	currentVersion(user: User, agentId: string): Promise<BindingVersion>;
	bindingStatus(user: User, agentId: string, version: string): Promise<{ entries: unknown[]; configurationRevision: number }>;
	ready(agentId: string, user: User): Promise<void>;
	wait(ms: number): Promise<void>;
	session: Session<User>;
	cancellation: AcceptanceCancellation;
	files: FeatureFiles;
	now(): number;
	uuid(): string;
};

export const bindingsPath = (agentId: string, version: string) => `/api/v2/agents/${encode(agentId)}/versions/${encode(version)}/skills`;
