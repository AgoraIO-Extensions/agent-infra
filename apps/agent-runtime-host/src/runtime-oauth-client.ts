import { createHash, randomBytes, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import {
	type FileHandle,
	open,
	readdir,
	rename,
	unlink,
} from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
	exchangeStandardOAuthCode,
	refreshStandardOAuthToken,
	revokeStandardOAuthToken,
	standardOAuthUnavailable as unavailable,
} from "@agent-infra/agent-runtime";
import type { ApprovedConnectionConsumerTargetV1 } from "@agent-infra/contracts/connection-consumer-profile";
import {
	type RuntimeOAuthAuthorizedRequestV1,
	type RuntimeOAuthCallbackRequestV1,
	RuntimeOAuthCallbackRequestV1Schema,
	type RuntimeOAuthConfigurationV1,
	RuntimeOAuthConfigurationV1Schema,
	type RuntimeOAuthGrantClaimsV1,
	RuntimeOAuthGrantClaimsV1Schema,
	RuntimeOAuthOriginalExecutionRefV1Schema,
	type RuntimeOAuthResponseV1,
	RuntimeOAuthScopeV1Schema,
	type RuntimePrincipalV1,
	RuntimePrincipalV1Schema,
	runtimeOAuthScopeV1,
} from "@agent-infra/contracts/runtime";
import type { createRuntimeOAuthGrantVerifier } from "./runtime-oauth-grant.js";
import {
	eraseProtectedRuntimeOAuthPublication,
	publishProtectedRuntimeOAuthInstallation,
	readProtectedRuntimeOAuthPublication,
} from "./runtime-oauth-publication.js";
import {
	assertProtectedStandardMcpDirectoryCurrent,
	openProtectedStandardMcpDirectory,
	protectedStandardMcpPath,
	readProtectedStandardMcpBytes,
} from "./standard-mcp-files.js";
import { standardMcpInstallationKey } from "./standard-mcp-input.js";
import {
	ensurePrivateDirectory,
	finalizeProtectedStandardMcpMaterialRotation,
	isStandardMcpOAuthPublicationState,
	publishMaterial,
	recoverProtectedStandardMcpMaterialRotation,
	replaceProtectedStandardMcpMaterials,
	type StandardMcpOAuthPublicationState,
	withProtectedStandardMcpMaterialLock,
} from "./standard-mcp-installation.js";
import {
	assertStandardMcpOriginalSessionV1,
	assertStandardMcpProcessProtection,
} from "./standard-mcp-protection.js";

interface Transaction {
	schemaVersion: 1;
	authorizationId: string;
	confirmationRevision: string;
	principal: { kind: "user"; id: string };
	connectionPrincipalId?: string;
	scope: import("@agent-infra/contracts/runtime").RuntimeOAuthScopeV1;
	configuration: { ref: string; revision: string };
	configurationFingerprint: string;
	reference: import("@agent-infra/agent-runtime").RuntimeOriginalExecutionRef;
	state: string;
	authorizationUrl?: string;
	bindingId?: string;
	callbackStateHash?: string;
	phase: RuntimeOAuthResponseV1["phase"] | "exchange_started";
	expiresAt: number;
	requestDigest: string;
	tokenExpiresAt?: number;
	publication?: StandardMcpOAuthPublicationState;
}

async function readProtectedOAuthMaterial(
	directory: FileHandle,
	directoryPath: string,
	name: string,
) {
	assertStandardMcpProcessProtection();
	const file = await open(
		protectedStandardMcpPath(directory, directoryPath, name),
		constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
	);
	try {
		assertStandardMcpProcessProtection();
		const before = await file.stat();
		if (
			!before.isFile() ||
			before.uid !== process.getuid?.() ||
			before.nlink !== 1 ||
			![0o400, 0o600].includes(before.mode & 0o777) ||
			before.size < 1 ||
			before.size > 4096
		)
			unavailable();
		const bytes = Buffer.alloc(before.size + 1);
		try {
			let length = 0;
			while (length < bytes.length) {
				assertStandardMcpProcessProtection();
				const { bytesRead } = await file.read(
					bytes,
					length,
					bytes.length - length,
					length,
				);
				if (!bytesRead) break;
				length += bytesRead;
			}
			const after = await file.stat();
			if (
				length !== before.size ||
				before.dev !== after.dev ||
				before.ino !== after.ino ||
				before.size !== after.size ||
				before.mtimeMs !== after.mtimeMs ||
				before.ctimeMs !== after.ctimeMs ||
				after.uid !== before.uid ||
				after.nlink !== 1 ||
				after.mode !== before.mode
			)
				unavailable();
			await assertProtectedStandardMcpDirectoryCurrent(
				directoryPath,
				directory,
			);
			return new TextDecoder("utf-8", { fatal: true }).decode(
				bytes.subarray(0, length),
			);
		} finally {
			bytes.fill(0);
		}
	} finally {
		await file.close();
	}
}
function digest(value: unknown) {
	return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}
function bindingStateHash(bindingId: string) {
	return createHash("sha256").update(bindingId).digest("hex");
}
function patExpiresAt(value: unknown) {
	if (typeof value !== "string") unavailable();
	const timestamp = Date.parse(value);
	if (!Number.isSafeInteger(timestamp) || timestamp <= Date.now())
		unavailable();
	return timestamp;
}
async function patRequest(
	fetcher: typeof fetch,
	endpoint: string,
	secret: string,
	body: Record<string, unknown>,
	idempotencyKey: string,
	signal: AbortSignal,
) {
	const response = await fetcher(endpoint, {
		method: "POST",
		headers: {
			authorization: `Bearer ${secret}`,
			"content-type": "application/json",
			"idempotency-key": idempotencyKey,
		},
		body: JSON.stringify(body),
		redirect: "error",
		signal,
	});
	if (
		(response.status !== 200 && response.status !== 201) ||
		response.redirected
	)
		unavailable();
	const text = await response.text();
	if (text.length > 32_768) unavailable();
	const value: unknown = JSON.parse(text);
	if (!value || typeof value !== "object" || Array.isArray(value))
		unavailable();
	return value as Record<string, unknown>;
}
function parseTransaction(text: string): Transaction {
	const value = JSON.parse(text) as Transaction;
	const keys = [
		"schemaVersion",
		"authorizationId",
		"principal",
		...(value.connectionPrincipalId === undefined
			? []
			: ["connectionPrincipalId"]),
		"scope",
		"configuration",
		"configurationFingerprint",
		"reference",
		"confirmationRevision",
		"state",
		...(value.authorizationUrl === undefined ? [] : ["authorizationUrl"]),
		...(value.bindingId === undefined ? [] : ["bindingId"]),
		...(value.callbackStateHash === undefined ? [] : ["callbackStateHash"]),
		"phase",
		"expiresAt",
		"requestDigest",
		...(value.tokenExpiresAt === undefined ? [] : ["tokenExpiresAt"]),
		...(value.publication === undefined ? [] : ["publication"]),
	]
		.sort()
		.join(",");
	if (
		!value ||
		Object.keys(value).sort().join(",") !== keys ||
		value.schemaVersion !== 1 ||
		!/^[a-f0-9]{64}$/.test(value.configurationFingerprint) ||
		!RuntimeOAuthOriginalExecutionRefV1Schema.safeParse(value.reference)
			.success ||
		!RuntimeOAuthGrantClaimsV1Schema.shape.authorizationId.safeParse(
			value.authorizationId,
		).success ||
		!RuntimeOAuthGrantClaimsV1Schema.shape.confirmationRevision.safeParse(
			value.confirmationRevision,
		).success ||
		!RuntimePrincipalV1Schema.safeParse(value.principal).success ||
		value.principal.kind !== "user" ||
		(value.connectionPrincipalId !== undefined &&
			!RuntimeOAuthGrantClaimsV1Schema.shape.connectionPrincipalId.safeParse(
				value.connectionPrincipalId,
			).success) ||
		!RuntimeOAuthScopeV1Schema.safeParse(value.scope).success ||
		!value.configuration ||
		Object.keys(value.configuration).sort().join(",") !== "ref,revision" ||
		!/^[A-Za-z0-9._:-]{1,128}$/.test(value.configuration.ref) ||
		!/^[A-Za-z0-9._:-]{1,128}$/.test(value.configuration.revision) ||
		!/^[a-f0-9]{64}$/.test(value.state) ||
		(value.authorizationUrl !== undefined &&
			(!/^https:\/\//.test(value.authorizationUrl) ||
				value.authorizationUrl.length > 8192)) ||
		(value.bindingId !== undefined &&
			(!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value.bindingId) ||
				value.callbackStateHash === undefined)) ||
		(value.callbackStateHash !== undefined &&
			(!value.bindingId || !/^[a-f0-9]{64}$/.test(value.callbackStateHash))) ||
		![
			"awaiting_callback",
			"awaiting_confirmation",
			"exchange_started",
			"awaiting_verification",
			"denied",
			"unknown",
		].includes(value.phase) ||
		!Number.isSafeInteger(value.expiresAt) ||
		value.expiresAt < 1 ||
		!/^[a-f0-9]{64}$/.test(value.requestDigest) ||
		(value.publication !== undefined &&
			!isStandardMcpOAuthPublicationState(value.publication)) ||
		(value.tokenExpiresAt !== undefined &&
			(!Number.isSafeInteger(value.tokenExpiresAt) || value.tokenExpiresAt < 1))
	)
		unavailable();
	return value;
}

async function writeRecord(path: string, name: string, value: unknown) {
	assertStandardMcpProcessProtection();
	const directory = await openProtectedStandardMcpDirectory(path);
	const temporary = `.stage-${randomUUID()}.json`;
	try {
		const file = await open(
			protectedStandardMcpPath(directory, path, temporary),
			constants.O_WRONLY |
				constants.O_CREAT |
				constants.O_EXCL |
				constants.O_NOFOLLOW,
			0o600,
		);
		try {
			assertStandardMcpProcessProtection();
			await file.writeFile(JSON.stringify(value));
			assertStandardMcpProcessProtection();
			await file.sync();
			assertStandardMcpProcessProtection();
		} finally {
			await file.close();
		}
		await assertProtectedStandardMcpDirectoryCurrent(path, directory);
		await rename(
			protectedStandardMcpPath(directory, path, temporary),
			protectedStandardMcpPath(directory, path, name),
		);
		assertStandardMcpProcessProtection();
		await directory.sync();
		await assertProtectedStandardMcpDirectoryCurrent(path, directory);
	} finally {
		try {
			assertStandardMcpProcessProtection();
			await unlink(protectedStandardMcpPath(directory, path, temporary)).catch(
				(error: NodeJS.ErrnoException) => {
					if (error.code !== "ENOENT") throw error;
				},
			);
		} finally {
			await directory.close();
		}
	}
}

/** Material files a transaction may own: the code, the verifier and its Token copies. */
const transactionMaterialSuffixes = [
	"access",
	"refresh",
	"code",
	"verifier",
] as const;

interface RuntimeOAuthInstallationRevisionV1 {
	dataDirectory: string;
	principal: RuntimePrincipalV1;
	agentId: string;
	authorizationId: string;
	confirmationRevision: string;
}

function runtimeOAuthPaths(dataDirectory: string) {
	const root = join(
		dataDirectory,
		"codex-driver.json.native",
		"conversations",
		"standard-mcp-oauth",
	);
	return { records: join(root, "records"), materials: join(root, "materials") };
}

/**
 * The transaction records owned by one installation revision: same principal,
 * Agent, authorization and confirmation revision. Anything else is skipped.
 */
async function ownedTransactions(
	records: string,
	options: RuntimeOAuthInstallationRevisionV1,
) {
	const owned: { key: string; record: Transaction }[] = [];
	const recordDirectory = await openProtectedStandardMcpDirectory(records);
	try {
		const names = (
			await readdir(
				process.platform === "linux"
					? `/proc/self/fd/${recordDirectory.fd}`
					: records,
			)
		).filter((name) => /^[a-f0-9]{64}\.json$/.test(name));
		for (const name of names) {
			const text = await readProtectedStandardMcpBytes(records, name, 16_384);
			let record: Transaction;
			try {
				record = parseTransaction(text);
			} catch {
				// Not a transaction this installation may own.
				continue;
			}
			if (
				record.authorizationId === options.authorizationId &&
				record.confirmationRevision === options.confirmationRevision &&
				record.scope.agentId === options.agentId &&
				isDeepStrictEqual(record.principal, options.principal)
			)
				owned.push({ key: name.slice(0, -5), record });
		}
		await assertProtectedStandardMcpDirectoryCurrent(records, recordDirectory);
	} finally {
		await recordDirectory.close();
	}
	return owned;
}

async function sealOwnedPublications(
	records: string,
	owned: readonly { key: string; record: Transaction }[],
) {
	for (const { key, record } of owned)
		if (record.publication && record.publication.state !== "pending") {
			record.publication.state = "pending";
			await writeRecord(records, `${key}.json`, record);
		}
}

/**
 * §13.5.6 “refresh/revoke 开始前先持久封闭旧 publication”: before the revoke of
 * the original key is sent, one installation revision's committed publication
 * is durably marked pending, so every reader refuses it from then on. No copy
 * is removed and no remote request is made; whether the revoke is confirmed
 * or stays unknown, the publication never reopens.
 */
export async function sealRuntimeOAuthInstallationPublication(
	options: RuntimeOAuthInstallationRevisionV1,
) {
	assertStandardMcpProcessProtection();
	const { records, materials } = runtimeOAuthPaths(options.dataDirectory);
	return withProtectedStandardMcpMaterialLock(materials, async () => {
		const owned = await ownedTransactions(records, options);
		await sealOwnedPublications(records, owned);
		return owned.length;
	});
}

/**
 * §13.5.6/§13.5.7: after Connection confirmed the revoke of the original key,
 * erases one installation revision's Host copies (code, verifier, access and
 * refresh Token, and its private export) without any remote request. The
 * publication is closed before any copy is removed; the transaction record
 * keeps only its non-secret facts. Only records of this principal, Agent,
 * authorization and confirmation revision are touched. Returns how many
 * transactions were erased.
 */
export async function eraseRuntimeOAuthInstallationMaterials(
	options: RuntimeOAuthInstallationRevisionV1,
) {
	assertStandardMcpProcessProtection();
	const { records, materials } = runtimeOAuthPaths(options.dataDirectory);
	return withProtectedStandardMcpMaterialLock(materials, async () => {
		const owned = await ownedTransactions(records, options);
		await sealOwnedPublications(records, owned);
		// An installation that never opened a transaction has nothing to erase.
		if (owned.length === 0) return 0;
		const directory = await openProtectedStandardMcpDirectory(materials);
		try {
			for (const { key } of owned)
				for (const suffix of transactionMaterialSuffixes) {
					assertStandardMcpProcessProtection();
					await assertProtectedStandardMcpDirectoryCurrent(
						materials,
						directory,
					);
					await unlink(
						protectedStandardMcpPath(directory, materials, `${key}.${suffix}`),
					).catch((error: NodeJS.ErrnoException) => {
						if (error.code !== "ENOENT") throw error;
					});
				}
			await directory.sync();
			await assertProtectedStandardMcpDirectoryCurrent(materials, directory);
		} finally {
			await directory.close();
		}
		for (const { record } of owned)
			if (record.publication)
				await eraseProtectedRuntimeOAuthPublication({
					dataDirectory: options.dataDirectory,
					publication: record.publication,
				});
		return owned.length;
	});
}

export async function createProtectedRuntimeOAuthClient(options: {
	dataDirectory: string;
	authorizationExpiresAt?: number;
	/** The receiver admits each dynamic manual begin with its own signed installation binding. */
	manualInstallation?: true;
	configuration: RuntimeOAuthConfigurationV1;
	publicationRevision?: string;
	/**
	 * Builds the publication before the exchange and commits it after; the
	 * static receipt verifier, or the exception path's dynamic publication.
	 * Resolving to `undefined` publishes nothing for this exchange.
	 */
	publicationVerifier?: (input: {
		transaction: Transaction;
		signal: AbortSignal;
		assertCurrent: () => void;
	}) => Promise<
		| ((
				expiresAt: number,
		  ) => ReturnType<typeof readProtectedRuntimeOAuthPublication>)
		| undefined
	>;
	patBindingSecret?: string;
	target: ApprovedConnectionConsumerTargetV1 & {
		readonly oauthClientId?: string;
	};
	principal: RuntimePrincipalV1;
	scope: import("@agent-infra/contracts/runtime").RuntimeOAuthScopeV1;
	verifyGrant: ReturnType<typeof createRuntimeOAuthGrantVerifier>;
	store: Pick<
		import("@agent-infra/agent-runtime").FileRuntimeStore,
		"resolveOriginalExecutionBinding" | "assertOriginalExecutionBindingCurrent"
	>;
	fetch?: Parameters<typeof exchangeStandardOAuthCode>[0]["fetch"];
}) {
	const target = structuredClone(options.target);
	const parsedConfiguration = RuntimeOAuthConfigurationV1Schema.parse(
		options.configuration,
	);
	// The deployment resolver performs DCR and binds the returned client_id to
	// the approved Agent profile. Host uses that nonsecret binding for OAuth;
	// it never registers a client or guesses a Consumer/Instance mapping here.
	const configuration =
		"clientRegistration" in parsedConfiguration &&
		parsedConfiguration.clientRegistration === "dcr"
			? (() => {
					const oauthClientId = target.oauthClientId;
					if (!oauthClientId) unavailable();
					const {
						clientRegistration: _clientRegistration,
						registrationEndpoint: _registrationEndpoint,
						...staticConfiguration
					} = parsedConfiguration;
					return RuntimeOAuthConfigurationV1Schema.parse({
						...staticConfiguration,
						clientId: oauthClientId,
					});
				})()
			: parsedConfiguration;
	const configurationFingerprint = digest(configuration);
	const principal = RuntimePrincipalV1Schema.parse(
		structuredClone(options.principal),
	);
	const scope = RuntimeOAuthScopeV1Schema.parse(options.scope);
	if (configuration.patBinding && !options.patBindingSecret) unavailable();
	if (
		configuration.patBinding &&
		(!/^https:\/\//.test(configuration.patBinding.bindingEndpoint) ||
			new URL(configuration.patBinding.bindingEndpoint).origin !==
				new URL(configuration.issuer).origin ||
			new URL(configuration.patBinding.bindingEndpoint).pathname !==
				"/api/v1/connection/pat-bindings")
	)
		unavailable();
	const root = join(
		options.dataDirectory,
		"codex-driver.json.native",
		"conversations",
		"standard-mcp-oauth",
	);
	let path = options.dataDirectory;
	for (const part of [
		"codex-driver.json.native",
		"conversations",
		"standard-mcp-oauth",
		"records",
	]) {
		path = join(path, part);
		await ensurePrivateDirectory(path);
	}
	const records = join(root, "records");
	const materials = join(root, "materials");
	await ensurePrivateDirectory(materials);
	await recoverProtectedStandardMcpMaterialRotation(materials);
	const abort = new AbortController();
	let closed = false;
	let revokePromise: Promise<void> | undefined;
	let queued = 0;
	let tail = Promise.resolve();
	const current = () => {
		assertStandardMcpProcessProtection();
		if (closed) unavailable();
	};
	// ponytail: one bounded OAuth I/O queue per Host; split by installation if login throughput requires it.
	function serial<T>(operation: () => Promise<T>) {
		current();
		if (queued >= 32) unavailable();
		queued++;
		const result = tail
			.then(async () => {
				current();
				return operation();
			})
			.finally(() => {
				queued--;
			});
		tail = result.then(
			() => undefined,
			() => undefined,
		);
		return result;
	}
	const patFetch = (options.fetch ?? fetch) as unknown as typeof fetch;
	async function createPatBinding(
		claims: RuntimeOAuthGrantClaimsV1,
		requestKey: string,
	) {
		if (!configuration.patBinding || !options.patBindingSecret) unavailable();
		const created = await patRequest(
			patFetch,
			configuration.patBinding.bindingEndpoint,
			options.patBindingSecret,
			{
				consumerId: configuration.patBinding.consumerId,
				name: `Agent ${claims.agentId}`,
			},
			`runtime-pat-binding:${requestKey}`,
			abort.signal,
		);
		const bindingId = created.bindingId;
		const authorizationUrl = created.authorizationUrl;
		if (
			typeof bindingId !== "string" ||
			!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(bindingId) ||
			typeof authorizationUrl !== "string"
		)
			unavailable();
		const url = new URL(authorizationUrl);
		const issuer = new URL(configuration.issuer);
		if (
			url.protocol !== "https:" ||
			url.origin !== issuer.origin ||
			url.username ||
			url.password ||
			url.hash ||
			!url.pathname.startsWith("/connection/pat-bindings/")
		)
			unavailable();
		return {
			bindingId,
			authorizationUrl,
			expiresAt: patExpiresAt(created.expiresAt),
		};
	}
	async function claimPatBinding(
		bindingId: string,
		currentPrincipalId: string,
	) {
		if (!configuration.patBinding || !options.patBindingSecret) unavailable();
		const result = await patRequest(
			patFetch,
			`${configuration.patBinding.bindingEndpoint}/${encodeURIComponent(bindingId)}/claim`,
			options.patBindingSecret,
			{ consumerId: configuration.patBinding.consumerId },
			`runtime-pat-claim:${bindingId}`,
			abort.signal,
		);
		const issued = result.issued;
		if (!issued || typeof issued !== "object" || Array.isArray(issued))
			unavailable();
		const issuedRecord = issued as Record<string, unknown>;
		const account = issuedRecord.account;
		const token = issuedRecord.token;
		const consumerId = issuedRecord.consumerId;
		const tokenId = issuedRecord.tokenId;
		if (
			consumerId !== configuration.patBinding.consumerId ||
			!account ||
			typeof account !== "object" ||
			Array.isArray(account) ||
			(account as Record<string, unknown>).id !== currentPrincipalId ||
			typeof token !== "string" ||
			!token.startsWith("conn_pat_") ||
			typeof tokenId !== "string"
		)
			unavailable();
		return {
			token,
			expiresAt: patExpiresAt(issuedRecord.expiresAt),
		};
	}
	async function read(name: string) {
		return readProtectedStandardMcpBytes(records, name, 16_384);
	}
	async function revokeAndClearMaterials() {
		await withProtectedStandardMcpMaterialLock(
			materials,
			revokeAndClearMaterialsUnsafe,
		);
	}
	async function revokeAndClearMaterialsUnsafe() {
		assertStandardMcpProcessProtection();
		const recordDirectory = await openProtectedStandardMcpDirectory(records);
		const materialNames = new Set<string>();
		const publications: StandardMcpOAuthPublicationState[] = [];
		let names: string[];
		try {
			names = (
				await readdir(
					process.platform === "linux"
						? `/proc/self/fd/${recordDirectory.fd}`
						: records,
				)
			).filter((name) => /^[a-f0-9]{64}\.json$/.test(name));
			for (const name of names) {
				const key = name.slice(0, -5);
				const record = await load(key, true);
				if (record && isDeepStrictEqual(record.principal, principal)) {
					if (record.publication) {
						record.publication.state = "pending";
						await writeRecord(records, name, record);
						publications.push(structuredClone(record.publication));
					}
					materialNames.add(`${key}.access`);
					materialNames.add(`${key}.refresh`);
				}
			}
			await assertProtectedStandardMcpDirectoryCurrent(
				records,
				recordDirectory,
			);
		} finally {
			await recordDirectory.close();
		}
		const directory = await openProtectedStandardMcpDirectory(materials);
		try {
			names = (
				await readdir(
					process.platform === "linux"
						? `/proc/self/fd/${directory.fd}`
						: materials,
				)
			).filter((name) => materialNames.has(name));
			const failures: unknown[] = [];
			for (const name of names) {
				const tokenTypeHint = name.endsWith(".refresh")
					? "refresh_token"
					: "access_token";
				try {
					const token = await readProtectedOAuthMaterial(
						directory,
						materials,
						name,
					);
					await revokeStandardOAuthToken({
						configuration,
						token,
						tokenTypeHint,
						signal: AbortSignal.timeout(10_000),
						assertCurrent: assertStandardMcpProcessProtection,
						...(options.fetch ? { fetch: options.fetch } : {}),
					});
					await assertProtectedStandardMcpDirectoryCurrent(
						materials,
						directory,
					);
					if (
						(await readProtectedOAuthMaterial(directory, materials, name)) !==
						token
					)
						throw new Error("OAuth material changed during revoke");
					assertStandardMcpProcessProtection();
					await assertProtectedStandardMcpDirectoryCurrent(
						materials,
						directory,
					);
					await unlink(protectedStandardMcpPath(directory, materials, name));
				} catch (error) {
					failures.push(error);
				}
			}
			try {
				await directory.sync();
			} catch (error) {
				failures.push(error);
			}
			if (failures.length > 0)
				throw new AggregateError(failures, "OAuth revocation incomplete");
			for (const publication of publications)
				await eraseProtectedRuntimeOAuthPublication({
					dataDirectory: options.dataDirectory,
					publication,
				});
		} finally {
			await directory.close();
		}
	}
	async function readOptionalMaterial(
		name: string,
		maximum: number,
		guard: () => void,
	) {
		try {
			return await readProtectedStandardMcpBytes(
				materials,
				name,
				maximum,
				guard,
			);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
			throw error;
		}
	}
	async function load(key: string): Promise<Transaction>;
	async function load(
		key: string,
		forRevoke: true,
	): Promise<Transaction | undefined>;
	async function load(key: string, forRevoke = false) {
		const record = parseTransaction(await read(`${key}.json`));
		if (forRevoke) assertStandardMcpProcessProtection();
		else current();
		const matches =
			!isDeepStrictEqual(record.scope, scope) ||
			record.configurationFingerprint !== configurationFingerprint ||
			!isDeepStrictEqual(record.configuration, {
				ref: configuration.ref,
				revision: configuration.revision,
			}) ||
			record.scope.configFingerprint !== target.configFingerprint ||
			!isDeepStrictEqual(record.scope.source, target.source);
		if (matches) {
			if (forRevoke) return undefined;
			unavailable();
		}
		return record;
	}
	function response(
		record: Transaction,
		includeCallbackStateHash = false,
	): RuntimeOAuthResponseV1 {
		current();
		return {
			schemaVersion: 1,
			authorizationId: record.authorizationId,
			phase:
				record.phase === "exchange_started" || record.phase === "unknown"
					? "unknown"
					: record.expiresAt <= Date.now()
						? "expired"
						: record.phase,
			expiresAt: record.expiresAt,
			...(includeCallbackStateHash && record.callbackStateHash
				? { callbackStateHash: record.callbackStateHash }
				: {}),
		};
	}
	function keyFor(
		claims: import("@agent-infra/contracts/runtime").RuntimeOAuthGrantClaimsV1,
	) {
		return digest([
			standardMcpInstallationKey(claims.principal, claims.agentId, target),
			claims.authorizationId,
		]);
	}
	function check(
		request: RuntimeOAuthAuthorizedRequestV1,
		record?: Transaction,
		inFlight = false,
	) {
		current();
		const claims = RuntimeOAuthGrantClaimsV1Schema.parse(
			options.verifyGrant(request),
		);
		if (
			record &&
			(claims.principal.kind !== record.principal.kind ||
				claims.principal.id !== record.principal.id ||
				claims.connectionPrincipalId !== record.connectionPrincipalId ||
				!isDeepStrictEqual(runtimeOAuthScopeV1(claims), record.scope) ||
				!isDeepStrictEqual(request.reference, record.reference) ||
				claims.authorizationId !== record.authorizationId ||
				claims.confirmationRevision !== record.confirmationRevision ||
				(request.command !== "status" && record.expiresAt <= Date.now()))
		)
			unavailable();
		try {
			options.store.assertOriginalExecutionBindingCurrent(
				request.reference,
				claims.principal,
				Date.now,
			);
		} catch (error) {
			if (inFlight) unavailable();
			throw error;
		}
		return claims;
	}
	async function original(
		reference: import("@agent-infra/agent-runtime").RuntimeOriginalExecutionRef,
		principal: Transaction["principal"],
	) {
		current();
		const binding = await options.store.resolveOriginalExecutionBinding(
			reference,
			Date.now,
		);
		current();
		assertStandardMcpOriginalSessionV1(binding.scope);
		if (
			!isDeepStrictEqual(binding.principal, principal) ||
			!isDeepStrictEqual(binding.scope, reference)
		)
			unavailable();
		options.store.assertOriginalExecutionBindingCurrent(
			reference,
			principal,
			Date.now,
		);
	}
	async function refreshRecord(
		snapshot: RuntimeOAuthAuthorizedRequestV1,
		key: string,
		record: Transaction,
	) {
		if (record.phase !== "awaiting_verification") return response(record);
		if (configuration.patBinding) {
			// Connection PAT bindings have no refresh-token contract; a new
			// browser-confirmed binding is required after expiry.
			return response(record);
		}
		if (record.publication) {
			record.publication.state = "pending";
			await writeRecord(records, `${key}.json`, record);
			check(snapshot, record, true);
		}
		const accessName = `${key}.access`;
		const refreshName = `${key}.refresh`;
		const accessToken = await readProtectedStandardMcpBytes(
			materials,
			accessName,
			4096,
			() => check(snapshot, record, true),
		);
		const refreshToken = await readProtectedStandardMcpBytes(
			materials,
			refreshName,
			4096,
			() => check(snapshot, record, true),
		);
		await original(record.reference, record.principal);
		check(snapshot, record, true);
		record.phase = "exchange_started";
		await writeRecord(records, `${key}.json`, record);
		check(snapshot, record, true);
		let rotated: { name: string; expected: string; next: string }[] | undefined;
		try {
			const tokens = await refreshStandardOAuthToken({
				configuration,
				refreshToken,
				signal: abort.signal,
				...(options.fetch ? { fetch: options.fetch } : {}),
				assertCurrent: () => {
					check(snapshot, record, true);
				},
			});
			check(snapshot, record, true);
			const replacements = [
				{ name: accessName, expected: accessToken, next: tokens.accessToken },
				{
					name: refreshName,
					expected: refreshToken,
					next: tokens.refreshToken ?? refreshToken,
				},
			];
			await replaceProtectedStandardMcpMaterials(materials, replacements, () =>
				check(snapshot, record, true),
			);
			rotated = replacements;
			check(snapshot, record, true);
			record.phase = "awaiting_verification";
			record.tokenExpiresAt = tokens.expiresAt;
			await writeRecord(records, `${key}.json`, record);
			await finalizeProtectedStandardMcpMaterialRotation(materials);
			check(snapshot, record, true);
		} catch {
			if (rotated) {
				await replaceProtectedStandardMcpMaterials(
					materials,
					rotated.map((replacement) => ({
						name: replacement.name,
						expected: replacement.next,
						next: replacement.expected,
					})),
					undefined,
					"rollback",
				).catch(() => undefined);
			}
			record.phase = "unknown";
			await writeRecord(records, `${key}.json`, record).catch(() => undefined);
		}
		return response(record);
	}
	return {
		async authorized(request: RuntimeOAuthAuthorizedRequestV1) {
			const snapshot = structuredClone(request);
			return serial(async () => {
				const claims = check(snapshot);
				if (claims.principal.kind !== "user") unavailable();
				await original(snapshot.reference, {
					kind: "user",
					id: claims.principal.id,
				});
				check(snapshot);
				const key = keyFor(claims);
				if (snapshot.command === "begin") {
					const installation = standardMcpInstallationKey(
						claims.principal,
						claims.agentId,
						target,
					);
					// Manual installations never share a pending marker with a previous
					// authorization, even when the old remote revoke is still unknown.
					const pendingKey = options.manualInstallation
						? digest([key, claims.confirmationRevision])
						: installation;
					const pendingRecord = `current-${pendingKey}.json`;
					let existing: Transaction | undefined;
					try {
						existing = await load(key);
					} catch (error) {
						if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
					}
					check(snapshot, existing);
					let record: Transaction;
					if (existing) {
						if (existing.requestDigest !== claims.requestDigest) unavailable();
						record = existing;
					} else {
						let pending: { key: string; expiresAt: number } | undefined;
						try {
							pending = JSON.parse(await read(pendingRecord));
						} catch (error) {
							if ((error as NodeJS.ErrnoException).code !== "ENOENT")
								throw error;
						}
						check(snapshot);
						if (
							pending &&
							pending.expiresAt > Date.now() &&
							pending.key !== key
						)
							unavailable();
						const state = randomBytes(32).toString("hex");
						let bindingId: string | undefined;
						if (configuration.patBinding && !claims.connectionPrincipalId)
							unavailable();
						let callbackStateHash: string | undefined;
						let authorizationUrl: string | undefined;
						let expiresAt = Math.min(
							Date.now() + 600_000,
							options.authorizationExpiresAt ?? Number.MAX_SAFE_INTEGER,
						);
						if (configuration.patBinding) {
							check(snapshot);
							const binding = await createPatBinding(claims, key);
							bindingId = binding.bindingId;
							authorizationUrl = binding.authorizationUrl;
							callbackStateHash = bindingStateHash(bindingId);
							expiresAt = Math.min(expiresAt, binding.expiresAt);
							check(snapshot);
						} else {
							let verifier = await readOptionalMaterial(
								`${key}.verifier`,
								256,
								() => check(snapshot),
							);
							if (
								verifier !== undefined &&
								!/^[A-Za-z0-9_-]{43}$/.test(verifier)
							)
								unavailable();
							if (verifier === undefined) {
								verifier = randomBytes(32).toString("base64url");
								await publishMaterial(
									materials,
									`${key}.verifier`,
									verifier,
									() => {
										check(snapshot);
									},
								);
							}
						}
						record = {
							schemaVersion: 1,
							authorizationId: claims.authorizationId,
							confirmationRevision: claims.confirmationRevision,
							principal: { kind: "user", id: claims.principal.id },
							scope: runtimeOAuthScopeV1(claims),
							configurationFingerprint,
							reference: snapshot.reference,
							configuration: {
								ref: configuration.ref,
								revision: configuration.revision,
							},
							state,
							phase: "awaiting_callback",
							expiresAt,
							requestDigest: claims.requestDigest,
							...(bindingId ? { bindingId } : {}),
							...(claims.connectionPrincipalId
								? { connectionPrincipalId: claims.connectionPrincipalId }
								: {}),
							...(callbackStateHash ? { callbackStateHash } : {}),
							...(authorizationUrl ? { authorizationUrl } : {}),
						};
						check(snapshot);
						await writeRecord(records, `${key}.json`, record);
						check(snapshot);
					}
					const result = response(record, true);
					if (result.phase === "awaiting_callback") {
						let pending: { key: string; expiresAt: number } | undefined;
						try {
							pending = JSON.parse(await read(pendingRecord));
						} catch (error) {
							if ((error as NodeJS.ErrnoException).code !== "ENOENT")
								throw error;
						}
						check(snapshot, record);
						if (
							pending &&
							pending.expiresAt > Date.now() &&
							pending.key !== key
						)
							unavailable();
						await publishMaterial(
							records,
							`state-${record.callbackStateHash ?? record.state}`,
							key,
						);
						check(snapshot, record);
						await writeRecord(records, pendingRecord, {
							key,
							expiresAt: record.expiresAt,
						});
						check(snapshot, record);
						if (configuration.patBinding) {
							if (!record.authorizationUrl || !record.bindingId) unavailable();
							result.authorizationUrl = record.authorizationUrl;
						} else {
							const verifier = await readProtectedStandardMcpBytes(
								materials,
								`${key}.verifier`,
								256,
								() => {
									check(snapshot, record);
								},
							);
							check(snapshot, record);
							const url = new URL(configuration.authorizationEndpoint);
							url.search = new URLSearchParams({
								response_type: "code",
								client_id: configuration.clientId,
								redirect_uri: configuration.callbackUrl,
								state: record.state,
								scope: configuration.scope,
								resource: configuration.resource,
								code_challenge_method: "S256",
								code_challenge: createHash("sha256")
									.update(verifier)
									.digest("base64url"),
							}).toString();
							result.authorizationUrl = url.toString();
						}
					}
					check(snapshot, record);
					return result;
				}
				const record = await load(key);
				check(snapshot, record);
				if (snapshot.command === "refresh")
					return refreshRecord(snapshot, key, record);
				if (snapshot.command === "status") return response(record);
				if (record.phase !== "awaiting_confirmation") return response(record);
				if (configuration.patBinding) {
					if (!record.bindingId || !record.connectionPrincipalId) unavailable();
					record.phase = "exchange_started";
					await writeRecord(records, `${key}.json`, record);
					check(snapshot, record, true);
					try {
						const issued = await claimPatBinding(
							record.bindingId,
							record.connectionPrincipalId,
						);
						check(snapshot, record, true);
						await publishMaterial(
							materials,
							`${key}.access`,
							issued.token,
							() => check(snapshot, record, true),
						);
						record.phase = "awaiting_verification";
						record.tokenExpiresAt = issued.expiresAt;
						await writeRecord(records, `${key}.json`, record);
						check(snapshot, record, true);
					} catch {
						record.phase = "unknown";
						await writeRecord(records, `${key}.json`, record).catch(
							() => undefined,
						);
					}
					return response(record);
				}
				const verifiedBinding = options.publicationVerifier
					? await options.publicationVerifier({
							transaction: record,
							signal: abort.signal,
							assertCurrent: () => check(snapshot, record, true),
						})
					: undefined;
				let publication = options.publicationVerifier
					? undefined
					: await readProtectedRuntimeOAuthPublication({
							dataDirectory: options.dataDirectory,
							revision: options.publicationRevision,
							target,
							clientId: configuration.clientId,
							configurationFingerprint,
							transaction: record,
							assertCurrent: () => check(snapshot, record, true),
						});
				check(snapshot, record, true);
				const code = await readProtectedStandardMcpBytes(
					materials,
					`${key}.code`,
					4096,
					() => {
						check(snapshot, record, true);
					},
				);
				check(snapshot, record);
				const verifier = await readProtectedStandardMcpBytes(
					materials,
					`${key}.verifier`,
					256,
					() => {
						check(snapshot, record, true);
					},
				);
				check(snapshot, record);
				record.phase = "exchange_started";
				await writeRecord(records, `${key}.json`, record);
				check(snapshot, record);
				try {
					const tokens = await exchangeStandardOAuthCode({
						configuration,
						code,
						verifier,
						signal: abort.signal,
						...(options.fetch ? { fetch: options.fetch } : {}),
						assertCurrent: () => {
							check(snapshot, record, true);
						},
					});
					check(snapshot, record);
					await publishMaterial(
						materials,
						`${key}.access`,
						tokens.accessToken,
						() => {
							check(snapshot, record, true);
						},
					);
					check(snapshot, record);
					if (tokens.refreshToken) {
						await publishMaterial(
							materials,
							`${key}.refresh`,
							tokens.refreshToken,
							() => {
								check(snapshot, record);
							},
						);
						check(snapshot, record);
					}
					if (verifiedBinding) {
						publication = await verifiedBinding(tokens.expiresAt);
						check(snapshot, record, true);
						if (!publication) unavailable();
					}
					record.phase = "awaiting_verification";
					record.tokenExpiresAt = tokens.expiresAt;
					if (publication)
						record.publication = { ...publication.commit, state: "pending" };
					await writeRecord(records, `${key}.json`, record);
					check(snapshot, record);
					if (publication) {
						const commitPublication =
							await publishProtectedRuntimeOAuthInstallation({
								publication,
								accessToken: tokens.accessToken,
								expiresAt: tokens.expiresAt,
								transactionKey: key,
							});
						check(snapshot, record, true);
						record.publication = { ...publication.commit, state: "committed" };
						await writeRecord(records, `${key}.json`, record);
						check(snapshot, record, true);
						await commitPublication();
					}
				} catch {
					record.phase = "unknown";
					await writeRecord(records, `${key}.json`, record).catch(
						() => undefined,
					);
				}
				return response(record);
			});
		},
		async callback(input: RuntimeOAuthCallbackRequestV1) {
			const request = RuntimeOAuthCallbackRequestV1Schema.parse(
				structuredClone(input),
			);
			return serial(async () => {
				if (request.issuer !== configuration.issuer) unavailable();
				const patCallback = "bindingId" in request;
				if (patCallback !== (configuration.patBinding !== undefined))
					unavailable();
				const callbackHash = patCallback
					? bindingStateHash(request.bindingId)
					: request.state;
				const key = await read(`state-${callbackHash}`);
				current();
				if (!/^[a-f0-9]{64}$/.test(key)) unavailable();
				const record = await load(key);
				if (
					(patCallback
						? record.bindingId !== request.bindingId ||
							record.callbackStateHash !== callbackHash
						: record.state !== request.state) ||
					record.phase !== "awaiting_callback" ||
					record.expiresAt <= Date.now()
				)
					unavailable();
				await original(record.reference, record.principal);
				const assertOriginal = () => {
					current();
					options.store.assertOriginalExecutionBindingCurrent(
						record.reference,
						record.principal,
						Date.now,
					);
				};
				assertOriginal();
				if (patCallback) {
					record.phase = "awaiting_confirmation";
				} else if (request.code) {
					await publishMaterial(
						materials,
						`${key}.code`,
						request.code,
						assertOriginal,
					);
					assertOriginal();
					record.phase = "awaiting_confirmation";
				} else record.phase = "denied";
				await writeRecord(records, `${key}.json`, record);
				assertOriginal();
				return response(record);
			});
		},
		async close() {
			closed = true;
			abort.abort();
			await tail;
		},
		async revoke() {
			if (revokePromise) return revokePromise;
			closed = true;
			abort.abort();
			revokePromise = (async () => {
				await tail;
				await revokeAndClearMaterials();
			})();
			return revokePromise;
		},
	};
}
export type ProtectedRuntimeOAuthClient = Awaited<
	ReturnType<typeof createProtectedRuntimeOAuthClient>
>;
