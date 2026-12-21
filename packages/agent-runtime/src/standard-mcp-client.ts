import { createHash, timingSafeEqual } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

import type { ApprovedConnectionConsumerTargetV1 } from "@agent-infra/contracts/connection-consumer-profile";
import { RuntimePrincipalV1Schema } from "@agent-infra/contracts/runtime";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { FetchLike } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { CallToolResult, Tool } from "@modelcontextprotocol/sdk/types.js";
import Ajv, { type ValidateFunction } from "ajv";
import Ajv2020 from "ajv/dist/2020.js";

import type { RuntimeOriginalEvidenceBinding } from "./driver.js";
import { RuntimeHostError } from "./errors.js";
import { createCredentialMatcher } from "./model-credential-matcher.js";
import type { RuntimeOriginalExecutionRef } from "./runtime-authorization.js";

const maximumBytes = 65_536;
const maximumTools = 32;
const maximumPages = 8;
const metadataId = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

export interface StandardMcpToolContract {
	readonly name: string;
	/** Whole MCP result schemas from the deployment-approved service contract. */
	readonly succeededResultSchema: Record<string, unknown>;
	readonly failedResultSchema?: Record<string, unknown>;
}

export interface StandardMcpInput extends RuntimeOriginalEvidenceBinding {
	readonly schemaVersion: 1;
	readonly serviceRef: string;
	readonly consumerId: string;
	readonly instanceRef: string;
	readonly issuer: string;
	readonly resource: string;
	readonly audience: string;
	readonly configFingerprint: string;
	readonly source: { readonly ref: string; readonly revision: string };
	readonly credentialRef: string;
	readonly credentialRevision: string;
	readonly expiresAt: number;
	readonly token: string;
	readonly contract: {
		readonly ref: string;
		readonly revision: string;
		readonly serverInfo: { readonly name: string; readonly version: string };
		readonly tools: readonly StandardMcpToolContract[];
	};
}

export type StandardMcpInstallationMetadata = Omit<
	StandardMcpInput,
	"scope" | "token"
> & { readonly agentId: string };

export interface StandardMcpClientOptions {
	/** The local Host producer output; never a transport assertion. */
	readonly target: ApprovedConnectionConsumerTargetV1;
	/** Host owns process protection, original authority and the protected SecretRef. */
	readonly resolveInput: (
		reference: RuntimeOriginalExecutionRef,
		signal: AbortSignal,
	) => Promise<unknown>;
	/** Trusted transport dependency; never supplied by commands or native frames. */
	readonly fetch?: FetchLike;
}

export interface StandardMcpOperation {
	/** Return a synchronous guard to run after all installation-read awaits. */
	assertCurrent(): Promise<() => void>;
	/** Final caller guard after durable started, immediately before dispatch. */
	beforeDispatch?(): void;
	/** Optional narrower check on the authenticated result before classification. */
	acceptResult?(result: CallToolResult, callRef: string | undefined): boolean;
	/** Close original model/tool admission synchronously, before queue release. */
	block(): void;
	/** Own result persistence and the original ACK before another MCP action. */
	confirm(result: StandardMcpResult): Promise<void>;
	/** Persist RPC identity in the original intent before any dispatch. */
	prepare(request: {
		rpcRequestId: string | number;
		requestDigest: string;
	}): Promise<void>;
	started(request: {
		rpcRequestId: string | number;
		requestDigest: string;
		startedAt: string;
	}): Promise<void>;
}

export type StandardMcpResult = {
	/** Ledger reference from the authenticated execute_action response. */
	callRef?: string;
	phase: "completed" | "failed" | "unknown";
	contentItems: { type: "inputText"; text: string }[];
	/** MCP status is distinct from independently verified Connection effects. */
	success: boolean;
};

function unavailable(): never {
	throw new RuntimeHostError(
		"CONNECTION_STANDARD_CLIENT_UNAVAILABLE",
		"Standard Connection client is unavailable",
		503,
		false,
	);
}

function record(value: unknown): value is Record<string, unknown> {
	return (
		value !== null &&
		typeof value === "object" &&
		!Array.isArray(value) &&
		Object.getPrototypeOf(value) === Object.prototype
	);
}

function keys(value: Record<string, unknown>, allowed: string[]) {
	return Object.keys(value).every((key) => allowed.includes(key));
}

function boundedJson(value: unknown, limit = maximumBytes) {
	try {
		const json = JSON.stringify(value);
		if (typeof json !== "string" || Buffer.byteLength(json) > limit)
			unavailable();
		return json;
	} catch {
		return unavailable();
	}
}

/** Index/hash only public schema and operation metadata, never credential input. */
export function standardMcpDigest(value: unknown) {
	return createHash("sha256").update(boundedJson(value)).digest("hex");
}

function schemaDialect(declaration: unknown): "2020-12" | "draft-07" {
	const uri =
		typeof declaration === "string"
			? declaration.replace(/#$/, "")
			: declaration;
	if (
		uri === undefined ||
		uri === "https://json-schema.org/draft/2020-12/schema"
	)
		return "2020-12";
	if (uri === "http://json-schema.org/draft-07/schema") return "draft-07";
	return unavailable();
}

function schemaValidator(schema: unknown): ValidateFunction {
	if (!record(schema) || !Object.keys(schema).length) unavailable();
	boundedJson(schema, 32_768);
	const dialect = schemaDialect(schema.$schema);
	const Validator = dialect === "2020-12" ? Ajv2020 : Ajv;
	const maps = new Set([
		"properties",
		"patternProperties",
		"$defs",
		"definitions",
		"dependencies",
		...(dialect === "2020-12" ? ["dependentSchemas"] : []),
	]);
	const arrays = new Set([
		"allOf",
		"anyOf",
		"oneOf",
		...(dialect === "2020-12" ? ["prefixItems"] : []),
	]);
	const singles = new Set([
		"additionalProperties",
		"propertyNames",
		"contains",
		"items",
		"not",
		"if",
		"then",
		"else",
		...(dialect === "2020-12"
			? ["unevaluatedProperties", "unevaluatedItems", "contentSchema"]
			: ["additionalItems"]),
	]);
	let nodes = 0;
	type Context = "schema" | "map" | "array" | "data";
	const references: { locations: Set<string>; ref: string }[] = [];
	const inspect = (
		value: unknown,
		depth: number,
		context: Context,
		parentPath: string,
		parentLocations: Set<string>,
	) => {
		let path = parentPath;
		let locations = parentLocations;
		if (++nodes > 1024 || depth > 24) unavailable();
		if (context === "schema" && (record(value) || typeof value === "boolean")) {
			locations.add(path);
			if (record(value)) {
				if (typeof value.$id === "string" && !value.$id.startsWith("#")) {
					locations = new Set<string>();
					path = "#";
					locations.add(path);
				}
				for (const anchor of [value.$anchor, value.$dynamicAnchor])
					if (typeof anchor === "string") locations.add(`#${anchor}`);
				if (typeof value.$id === "string" && value.$id.startsWith("#"))
					locations.add(value.$id);
				if (typeof value.$ref === "string")
					references.push({ locations, ref: value.$ref });
			}
		}
		if (Array.isArray(value)) {
			for (const [index, child] of value.entries())
				inspect(
					child,
					depth + 1,
					context === "array" ? "schema" : "data",
					`${path}/${index}`,
					locations,
				);
		} else if (record(value)) {
			if (context === "data" || context === "map") {
				for (const [key, child] of Object.entries(value))
					inspect(
						child,
						depth + 1,
						context === "map" ? "schema" : "data",
						`${path}/${key.replace(/~/g, "~0").replace(/\//g, "~1")}`,
						locations,
					);
				return;
			}
			// One compiler cannot silently reinterpret another resource's dialect.
			// Literal const/default/enum/examples data is budgeted but not a schema.
			if (
				context === "schema" &&
				((value.$schema !== undefined &&
					schemaDialect(value.$schema) !== dialect) ||
					value.$async !== undefined)
			)
				unavailable();
			for (const [key, child] of Object.entries(value)) {
				if (
					(key === "$ref" &&
						(typeof child !== "string" || !child.startsWith("#"))) ||
					key === "$dynamicRef" ||
					key === "$recursiveRef"
				)
					unavailable();
				let next: Context = "data";
				if (context === "schema") {
					if (maps.has(key)) next = "map";
					else if (arrays.has(key)) next = "array";
					else if (singles.has(key))
						next = Array.isArray(child) ? "array" : "schema";
				}
				inspect(
					child,
					depth + 1,
					next,
					`${path}/${key.replace(/~/g, "~0").replace(/\//g, "~1")}`,
					locations,
				);
			}
		}
	};
	inspect(schema, 0, "schema", "#", new Set());
	try {
		// References into annotations/unknown keywords have undefined semantics.
		// Keep the same resource's recognized schema locations, including booleans.
		for (const { locations, ref } of references)
			if (!locations.has(decodeURIComponent(ref))) unavailable();
		return new Validator({
			strict: false,
			logger: false,
			validateFormats: false,
		}).compile(schema);
	} catch {
		return unavailable();
	}
}

/** Installation fields only; no fabricated original execution scope. */
export function validateStandardMcpInstallationMetadata(
	value: unknown,
	target: ApprovedConnectionConsumerTargetV1,
): StandardMcpInstallationMetadata {
	if (
		!record(value) ||
		!keys(value, [
			"schemaVersion",
			"principal",
			"agentId",
			"serviceRef",
			"consumerId",
			"instanceRef",
			"issuer",
			"resource",
			"audience",
			"configFingerprint",
			"source",
			"credentialRef",
			"credentialRevision",
			"expiresAt",
			"contract",
		]) ||
		value.schemaVersion !== 1 ||
		!RuntimePrincipalV1Schema.safeParse(value.principal).success ||
		typeof value.agentId !== "string" ||
		value.consumerId !== target.profile.consumerId ||
		value.resource !== target.url ||
		value.audience !== target.profile.audience ||
		value.configFingerprint !== target.configFingerprint ||
		!isDeepStrictEqual(value.source, target.source) ||
		typeof value.expiresAt !== "number" ||
		!Number.isSafeInteger(value.expiresAt) ||
		value.expiresAt <= Date.now()
	)
		unavailable();
	for (const field of [
		"serviceRef",
		"instanceRef",
		"credentialRef",
		"credentialRevision",
	])
		if (
			typeof value[field] !== "string" ||
			!metadataId.test(value[field] as string)
		)
			unavailable();
	try {
		if (
			typeof value.issuer !== "string" ||
			(value.issuer !== target.profile.publicOrigin &&
				value.issuer !== `${target.profile.publicOrigin}/`)
		)
			unavailable();
	} catch {
		unavailable();
	}
	const contract = value.contract;
	if (
		!record(contract) ||
		!keys(contract, ["ref", "revision", "serverInfo", "tools"]) ||
		typeof contract.ref !== "string" ||
		!metadataId.test(contract.ref) ||
		typeof contract.revision !== "string" ||
		!metadataId.test(contract.revision) ||
		!record(contract.serverInfo) ||
		!keys(contract.serverInfo, ["name", "version"]) ||
		typeof contract.serverInfo.name !== "string" ||
		typeof contract.serverInfo.version !== "string" ||
		!metadataId.test(contract.serverInfo.name) ||
		!metadataId.test(contract.serverInfo.version) ||
		!Array.isArray(contract.tools) ||
		contract.tools.length < 1 ||
		contract.tools.length > maximumTools
	)
		unavailable();
	const names = new Set<string>();
	for (const policy of contract.tools) {
		if (
			!record(policy) ||
			!keys(policy, ["name", "succeededResultSchema", "failedResultSchema"]) ||
			typeof policy.name !== "string" ||
			!metadataId.test(policy.name) ||
			names.has(policy.name)
		)
			unavailable();
		names.add(policy.name);
		schemaValidator(policy.succeededResultSchema);
		if (policy.failedResultSchema !== undefined)
			schemaValidator(policy.failedResultSchema);
	}
	boundedJson(contract);
	return structuredClone(value) as unknown as StandardMcpInstallationMetadata;
}

export function validateStandardMcpMetadata(
	value: unknown,
	reference: RuntimeOriginalExecutionRef,
	target: ApprovedConnectionConsumerTargetV1,
): Omit<StandardMcpInput, "token"> {
	if (
		!record(value) ||
		"agentId" in value ||
		!isDeepStrictEqual(value.scope, {
			agentId: reference.agentId,
			conversationId: reference.conversationId,
			sessionGeneration: reference.sessionGeneration,
			executionId: reference.executionId,
		})
	)
		unavailable();
	const { scope, ...installation } = value;
	const { agentId: _agentId, ...metadata } =
		validateStandardMcpInstallationMetadata(
			{ ...installation, agentId: reference.agentId },
			target,
		);
	return { ...metadata, scope: structuredClone(scope) } as Omit<
		StandardMcpInput,
		"token"
	>;
}

export function validateStandardMcpToken(value: unknown): string {
	if (typeof value !== "string" || !/^[\x21-\x7e]{16,4096}$/.test(value))
		unavailable();
	return value;
}

export function validateStandardMcpInput(
	value: unknown,
	reference: RuntimeOriginalExecutionRef,
	target: ApprovedConnectionConsumerTargetV1,
): StandardMcpInput {
	if (!record(value)) unavailable();
	const { token, ...metadata } = value;
	return {
		...validateStandardMcpMetadata(metadata, reference, target),
		token: validateStandardMcpToken(token),
	};
}

function containsCredential(value: unknown, token: string) {
	boundedJson(value);
	const matcher = createCredentialMatcher([
		token,
		encodeURIComponent(token),
		Buffer.from(token).toString("base64"),
	]);
	let state = 0;
	const inspect = (item: unknown): boolean => {
		if (typeof item === "string") {
			const next = matcher.advance(state, item);
			state = next.state;
			return next.matched;
		}
		if (Array.isArray(item)) return item.some(inspect);
		return (
			record(item) &&
			Object.entries(item).some(
				([key, child]) => inspect(key) || inspect(child),
			)
		);
	};
	return inspect(value);
}

type InstalledTool = {
	name: string;
	alias: string;
	definition: {
		type: "function";
		name: string;
		description: string;
		inputSchema: Record<string, unknown>;
	};
	arguments: ValidateFunction;
	succeeded: ValidateFunction;
	failed?: ValidateFunction;
};

/** One original Execution's standard session; no native token or OAuth fallback. */
export class StandardMcpClient {
	readonly #client = new Client({ name: "agent-infra-runtime", version: "1" });
	readonly #abort = new AbortController();
	#input: StandardMcpInput;
	readonly #tools = new Map<string, InstalledTool>();
	#closed = false;
	#queue: Promise<void> = Promise.resolve();
	#active:
		| {
				name: string;
				arguments: Record<string, unknown>;
				operation: StandardMcpOperation;
				sends: number;
				prepared: boolean;
				prepareFailed: boolean;
		  }
		| undefined;
	#discoveryRequests = 0;
	private constructor(
		private readonly options: StandardMcpClientOptions,
		readonly reference: RuntimeOriginalExecutionRef,
		input: StandardMcpInput,
	) {
		this.#input = input;
		// The SDK otherwise reports transport errors with arbitrary remote text.
		this.#client.onerror = () => {};
	}

	static async open(
		options: StandardMcpClientOptions,
		reference: RuntimeOriginalExecutionRef,
		signal: AbortSignal,
	) {
		signal.throwIfAborted();
		const original = structuredClone(reference);
		const target = structuredClone(options.target);
		if (
			target.status !== "available" ||
			target.url !== target.profile.publicOrigin + target.profile.mcpPath
		)
			unavailable();
		const input = validateStandardMcpInput(
			await options.resolveInput(original, signal),
			original,
			target,
		);
		signal.throwIfAborted();
		const instance = new StandardMcpClient(
			{ ...options, target },
			original,
			input,
		);
		try {
			if (containsCredential(input.contract, input.token)) unavailable();
			const transport = new StreamableHTTPClientTransport(new URL(target.url), {
				fetch: (url, init) => instance.fetch(url, init),
				reconnectionOptions: {
					maxReconnectionDelay: 1,
					initialReconnectionDelay: 1,
					reconnectionDelayGrowFactor: 1,
					maxRetries: 0,
				},
			});
			await instance.#client.connect(transport, { signal, timeout: 10_000 });
			await instance.assertCurrent(signal);
			const peer = instance.#client.getServerVersion();
			if (
				peer?.name !== input.contract.serverInfo.name ||
				peer.version !== input.contract.serverInfo.version
			)
				unavailable();
			const discovered = new Map<string, Tool>();
			let cursor: string | undefined;
			for (let page = 0; page < maximumPages; page++) {
				const listed = await instance.#client.listTools(
					cursor ? { cursor } : undefined,
					{ signal, timeout: 10_000 },
				);
				await instance.assertCurrent(signal);
				boundedJson(listed);
				for (const tool of listed.tools) {
					if (discovered.has(tool.name) || discovered.size >= maximumTools)
						unavailable();
					discovered.set(tool.name, tool);
				}
				cursor = listed.nextCursor;
				if (!cursor) break;
				if (page === maximumPages - 1) unavailable();
			}
			for (const policy of input.contract.tools) {
				const tool = discovered.get(policy.name);
				if (!tool || containsCredential(tool, input.token)) unavailable();
				const alias = `mcp_${standardMcpDigest(tool.name).slice(0, 32)}`;
				const definition = {
					type: "function" as const,
					name: alias,
					description: `${tool.name}: ${tool.description ?? "Connection tool"}`,
					inputSchema: structuredClone(tool.inputSchema),
				};
				boundedJson(definition);
				instance.#tools.set(alias, {
					name: tool.name,
					alias,
					definition,
					arguments: schemaValidator(tool.inputSchema),
					succeeded: schemaValidator(policy.succeededResultSchema),
					...(policy.failedResultSchema
						? { failed: schemaValidator(policy.failedResultSchema) }
						: {}),
				});
			}
			return instance;
		} catch {
			await instance.close();
			return unavailable();
		}
	}

	get serviceRef() {
		return this.#input.serviceRef;
	}
	get consumerId() {
		return this.#input.consumerId;
	}
	get instanceRef() {
		return this.#input.instanceRef;
	}
	get credentialRevision() {
		return this.#input.credentialRevision;
	}
	get expiresAt() {
		return this.#input.expiresAt;
	}
	get toolDefinitions() {
		return [
			{
				type: "namespace" as const,
				name: "connection",
				description: "Approved Connection tools",
				tools: [...this.#tools.values()].map((tool) =>
					structuredClone(tool.definition),
				),
			},
		];
	}
	get fingerprint() {
		return standardMcpDigest([this.toolDefinitions, this.#input.contract]);
	}
	/** The resolved installation's service contract reference. */
	get contractSource() {
		return {
			ref: this.#input.contract.ref,
			revision: this.#input.contract.revision,
		};
	}
	toolName(alias: string) {
		return this.#tools.get(alias)?.name;
	}
	validateArguments(alias: string, value: unknown) {
		const tool = this.#tools.get(alias);
		return (
			!!tool &&
			record(value) &&
			Buffer.byteLength(boundedJson(value)) <= 32_768 &&
			!containsCredential(value, this.#input.token) &&
			tool.arguments(value)
		);
	}

	async assertCurrent(signal: AbortSignal = this.#abort.signal) {
		if (this.#closed || this.#abort.signal.aborted || signal.aborted)
			unavailable();
		const fresh = validateStandardMcpInput(
			await this.options.resolveInput(this.reference, signal),
			this.reference,
			this.options.target,
		);
		const { token, ...before } = this.#input;
		const { token: current, ...after } = fresh;
		const a = Buffer.from(token);
		const b = Buffer.from(current);
		if (
			!isDeepStrictEqual(before, after) ||
			a.length !== b.length ||
			!timingSafeEqual(a, b) ||
			this.#closed ||
			signal.aborted
		)
			unavailable();
	}

	async call(
		alias: string,
		arguments_: Record<string, unknown>,
		operation: StandardMcpOperation,
		signal: AbortSignal,
	): Promise<StandardMcpResult> {
		const previous = this.#queue;
		const release = Promise.withResolvers<void>();
		this.#queue = previous.catch(() => {}).then(() => release.promise);
		await previous.catch(() => {});
		try {
			const result = await this.performCall(
				alias,
				arguments_,
				operation,
				signal,
			);
			if (result.phase === "unknown") this.block(operation);
			try {
				await operation.confirm(result);
			} catch {
				this.block(operation);
				return unavailable();
			}
			return result;
		} finally {
			release.resolve();
		}
	}

	private block(operation: StandardMcpOperation) {
		this.#closed = true;
		this.#abort.abort();
		this.#input = { ...this.#input, token: "" };
		operation.block();
		void this.#client.close().catch(() => {});
	}

	private unknown(
		operation: StandardMcpOperation,
		callRef?: string,
	): StandardMcpResult {
		this.block(operation);
		return {
			phase: "unknown",
			...(callRef && { callRef }),
			contentItems: [],
			success: false,
		};
	}

	private async performCall(
		alias: string,
		arguments_: Record<string, unknown>,
		operation: StandardMcpOperation,
		signal: AbortSignal,
	): Promise<StandardMcpResult> {
		const tool = this.#tools.get(alias);
		try {
			if (!tool || !this.validateArguments(alias, arguments_)) unavailable();
			await this.assertCurrent(signal);
			(await operation.assertCurrent())();
			this.#active = {
				name: tool.name,
				arguments: structuredClone(arguments_),
				operation,
				sends: 0,
				prepared: false,
				prepareFailed: false,
			};
			let result: CallToolResult;
			try {
				result = (await this.#client.callTool(
					{ name: tool.name, arguments: this.#active.arguments },
					undefined,
					{
						signal: AbortSignal.any([signal, this.#abort.signal]),
						timeout: 30_000,
					},
				)) as CallToolResult;
			} catch {
				if (this.#active.sends && !this.#active.prepared) {
					return unavailable();
				}
				return this.#active.sends
					? this.unknown(operation)
					: { phase: "failed", contentItems: [], success: false };
			}
			if (this.#active.prepareFailed) {
				this.block(operation);
				return unavailable();
			}
			if (
				this.#active.sends !== 1 ||
				containsCredential(result, this.#input.token)
			)
				return this.unknown(operation);
			boundedJson(result);
			const callId = result.structuredContent?.callId;
			const callRef =
				tool.name === "execute_action" &&
				typeof callId === "string" &&
				metadataId.test(callId)
					? callId
					: undefined;
			if (operation.acceptResult?.(result, callRef) === false)
				return this.unknown(operation, callRef);
			const completed = result.isError !== true && tool.succeeded(result);
			const failed = !completed && tool.failed?.(result) === true;
			if (!completed && !failed) return this.unknown(operation);
			const text = result.content
				.filter((item) => item.type === "text")
				.map((item) => item.text);
			if (result.structuredContent !== undefined)
				text.push(boundedJson(result.structuredContent));
			const projected = [
				{
					type: "inputText" as const,
					text: text.join("\n") || "Connection returned no text",
				},
			];
			boundedJson(projected);
			if (containsCredential(projected, this.#input.token))
				return this.unknown(operation);
			return {
				...(callRef && { callRef }),
				phase: completed ? "completed" : "failed",
				contentItems: projected,
				success: completed,
			};
		} catch {
			if (this.#active?.prepareFailed) {
				this.block(operation);
				return unavailable();
			}
			return this.#active?.sends
				? this.unknown(operation)
				: { phase: "failed", contentItems: [], success: false };
		} finally {
			this.#active = undefined;
		}
	}

	async close() {
		this.#closed = true;
		this.#abort.abort();
		// Drop the reachable secret reference. This is not a JS memory erasure
		// claim; operating-system protection remains independently required.
		this.#input = { ...this.#input, token: "" };
		await this.#client.close().catch(() => {});
	}

	private async fetch(
		url: Parameters<FetchLike>[0],
		init?: Parameters<FetchLike>[1],
	): Promise<Response> {
		if (this.#closed) unavailable();
		const actual = new URL(url);
		if (
			actual.href !== new URL(this.options.target.url).href ||
			actual.protocol !== "https:"
		)
			unavailable();
		await this.assertCurrent();
		const method = init?.method ?? "GET";
		let recordStarted: (() => Promise<void>) | undefined;
		let beforeDispatch: (() => void) | undefined;
		if (method === "POST") {
			if (typeof init?.body !== "string") unavailable();
			const parsed: unknown = JSON.parse(init.body);
			if (!record(parsed)) unavailable();
			if (parsed.method === "tools/call") {
				const active = this.#active;
				if (
					active?.sends !== 0 ||
					!record(parsed.params) ||
					parsed.params.name !== active.name ||
					!isDeepStrictEqual(parsed.params.arguments, active.arguments) ||
					(typeof parsed.id !== "string" && typeof parsed.id !== "number")
				)
					unavailable();
				const revalidate = await active.operation.assertCurrent();
				await this.assertCurrent();
				const guarded: unknown = revalidate();
				if (
					guarded !== undefined ||
					this.#closed ||
					this.#input.expiresAt <= Date.now()
				)
					unavailable();
				active.sends++;
				// Reserve the attempt, but do not dispatch before its RPC identity
				// and digest are durable. A failed write retains the unknown hold.
				const request = {
					rpcRequestId: parsed.id as string | number,
					requestDigest: standardMcpDigest(parsed.params),
				};
				try {
					await active.operation.prepare(request);
				} catch (error) {
					active.prepareFailed = true;
					throw error;
				}
				active.prepared = true;
				const finalRevalidate = await active.operation.assertCurrent();
				await this.assertCurrent();
				const finalGuarded: unknown = finalRevalidate();
				if (
					finalGuarded !== undefined ||
					this.#closed ||
					this.#input.expiresAt <= Date.now()
				)
					unavailable();
				recordStarted = () =>
					active.operation.started({
						...request,
						startedAt: new Date().toISOString(),
					});
				if (active.operation.beforeDispatch)
					beforeDispatch = () => {
						if (
							this.#closed ||
							this.#abort.signal.aborted ||
							init?.signal?.aborted ||
							this.#input.expiresAt <= Date.now()
						)
							unavailable();
						if (active.operation.beforeDispatch?.() !== undefined)
							unavailable();
					};
			} else if (this.#active?.sends || ++this.#discoveryRequests > 16)
				unavailable();
		} else if (method !== "GET") unavailable();
		const headers = new Headers(init?.headers);
		headers.set("authorization", `Bearer ${this.#input.token}`);
		const fetch = this.options.fetch ?? globalThis.fetch;
		// The operation journal must confirm the native started boundary before
		// creating the HTTP request. Otherwise a WRITE can reach Connection while
		// its durable started fact is still pending.
		await recordStarted?.();
		if (beforeDispatch) {
			await this.assertCurrent(init?.signal ?? this.#abort.signal);
			beforeDispatch();
		}
		const pending = fetch(url, {
			...init,
			headers,
			redirect: "manual",
			signal: AbortSignal.any([
				this.#abort.signal,
				...(init?.signal ? [init.signal] : []),
			]),
		});
		void pending.catch(() => {});
		const response = await pending;
		if (response.status >= 300 && response.status < 400) unavailable();
		if (!response.body) return response;
		// Bound JSON and SSE responses while keeping the SDK's standard transport.
		const reader = response.body.getReader();
		let length = 0;
		return new Response(
			new ReadableStream({
				async pull(controller) {
					const next = await reader.read();
					if (next.done) {
						controller.close();
						return;
					}
					length += next.value.byteLength;
					if (length > maximumBytes) {
						await reader.cancel();
						controller.error(new Error("MCP response unavailable"));
						return;
					}
					controller.enqueue(next.value);
				},
				cancel: () => reader.cancel(),
			}),
			{
				status: response.status,
				statusText: response.statusText,
				headers: response.headers,
			},
		);
	}
}
