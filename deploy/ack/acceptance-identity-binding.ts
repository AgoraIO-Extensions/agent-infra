import { createHash, randomUUID } from "node:crypto";
import { addAbortListener } from "node:events";
import {
	type BigIntStats,
	closeSync,
	fchmodSync,
	fstatSync,
	lstatSync,
	openSync,
	realpathSync,
	renameSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { isAbsolute, join } from "node:path";
import { parseDocument } from "yaml";
import { acceptanceCancellation, type AcceptanceCancellation } from "./acceptance-lifecycle.ts";
import { createAcceptanceOwner } from "./acceptance-owner.ts";
import { oidcAcceptanceTransport, type signInEmployee } from "./oidc-acceptance.ts";
import { privateBytesSync } from "./private-input.ts";

type BindingTarget = {
	deploymentRoot: string;
	environment: string;
	sourceSha: string;
	selection: { env: string; origin: string; bindIdentities: boolean; stopAgents: boolean };
	previousOwnerId?: string;
	signal: AbortSignal;
	now?: () => number;
};

type Options = BindingTarget & { expectedUserId: string };
type CompatibilityOptions = BindingTarget & {
	login: { mode: "compatibility"; account: { username: string; password: string } };
	/** Recheck the same source selection returned by the protected input reader. */
	verifyCurrent(): Promise<void>;
};
type OwnerAccess = ReturnType<typeof createAcceptanceOwner>;
type CompatibilityLogin = Extract<Awaited<ReturnType<OwnerAccess["loginOwner"]>>, { mode: "compatibility" }>;
type CompatibilityAccess = Omit<OwnerAccess, "loginOwner" | "consumeCompatibilityBinding"> & {
	cancellation: AcceptanceCancellation;
	loginOwner(cancellation: AcceptanceCancellation): Promise<CompatibilityLogin>;
};
type Employee = Awaited<ReturnType<typeof signInEmployee>>;
type Snapshot = { state: BigIntStats; bytes: Buffer };
const ownerId = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}$/u;
const sourceCommit = /^[a-f0-9]{40}$/u;
const maxPrivateBytes = 1024 * 1024;
const filename = "deployment-identities.json";
const invalidTarget = "ACCEPTANCE_IDENTITY_BINDING_TARGET_INVALID";
const invalidFile = "ACCEPTANCE_IDENTITY_BINDING_FILE_INVALID";
const unverified = "ACCEPTANCE_IDENTITY_BINDING_OWNER_UNVERIFIED";
const ownerUnverified = "ACCEPTANCE_OWNER_UNVERIFIED";
const changed = "ACCEPTANCE_IDENTITY_BINDING_CHANGED";
const writeFailed = "ACCEPTANCE_IDENTITY_BINDING_WRITE_FAILED";
const unbound = "deployment-identities.json does not bind the Owner";
const cancelled = "ACCEPTANCE_CANCELLED";
const updatedMessage = "bound the Owner in deployment-identities.json; commit it, run deploy, then accept again";
const bindingChanges = new WeakMap<object, string>();

class BindingFailure extends Error {}

/** Only the original stop raised after a completed atomic update carries receipt evidence. */
export function verifiedBindingChange(error: unknown) {
	if (typeof error !== "object" || error === null) return;
	const owner = bindingChanges.get(error);
	if (owner !== undefined) return Object.freeze({ owner, boundInDeploymentIdentities: false as const });
}

function local<T>(code: string, operation: () => T): T {
	try {
		return operation();
	} catch (error) {
		throw error instanceof BindingFailure ? error : new BindingFailure(code);
	}
}

function object(value: unknown): Record<string, unknown> {
	if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error();
	return value as Record<string, unknown>;
}

function sameNode(left: BigIntStats, right: BigIntStats) {
	return left.dev === right.dev && left.ino === right.ino;
}

function sameState(left: BigIntStats, right: BigIntStats) {
	return sameNode(left, right) && left.uid === right.uid && left.mode === right.mode &&
		left.nlink === right.nlink && left.size === right.size &&
		left.mtimeNs === right.mtimeNs && left.ctimeNs === right.ctimeNs;
}

function directory(path: string) {
	const state = lstatSync(path, { bigint: true });
	if (!state.isDirectory() || state.uid !== BigInt(process.getuid?.() ?? -1) || (state.mode & 0o022n)) {
		throw new Error();
	}
	return state;
}

function snapshot(path: string): Snapshot {
	const state = lstatSync(path, { bigint: true });
	if (!state.isFile() || state.uid !== BigInt(process.getuid?.() ?? -1) || state.nlink !== 1n ||
		(state.mode & 0o7777n) !== 0o600n) throw new Error();
	const bytes = privateBytesSync(path);
	if (!sameState(state, lstatSync(path, { bigint: true }))) throw new Error();
	return { state, bytes };
}

function removeOwned(path: string, owned?: BigIntStats) {
	if (!owned) return;
	try {
		if (sameNode(owned, lstatSync(path, { bigint: true }))) unlinkSync(path);
	} catch {
		// Cleanup may only remove an inode created by this binding attempt.
	}
}

function readBinding(bytes: Buffer, origin: string) {
	const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
	const document = object(JSON.parse(text));
	if (parseDocument(text, { schema: "json", uniqueKeys: true, logLevel: "silent" }).errors.length ||
		(document.schemaVersion !== undefined && document.schemaVersion !== 1) ||
		(document.origin !== undefined && document.origin !== origin) ||
		(document.sourceSha !== undefined && (typeof document.sourceSha !== "string" || !sourceCommit.test(document.sourceSha))) ||
		(document.createdAt !== undefined && (typeof document.createdAt !== "number" ||
			!Number.isSafeInteger(document.createdAt) || document.createdAt < 0))) throw new Error();
	const subjects = document.subjects === undefined ? {} : object(document.subjects);
	const owner = subjects.owner === undefined ? undefined : object(subjects.owner);
	if (owner && (typeof owner.userId !== "string" || !ownerId.test(owner.userId))) throw new Error();
	return { document, subjects, owner };
}

function pinAcceptanceIdentityBinding({
	deploymentRoot, environment, sourceSha, selection, previousOwnerId, signal, now = Date.now,
}: BindingTarget, expected?: { userId: string }) {
	const { origin, env, bindIdentities, stopAgents } = selection;
	const checkCancellation = () => {
		if (signal.aborted) throw new BindingFailure(cancelled);
	};
	checkCancellation();
	const root = local(invalidTarget, () => {
		const url = URL.parse(origin);
		if (!isAbsolute(deploymentRoot) || /[\r\n\0]/u.test(deploymentRoot) ||
			!/^[a-z][a-z0-9-]{0,30}$/u.test(environment) || env !== environment ||
			!sourceCommit.test(sourceSha) || url?.protocol !== "https:" || url.origin !== origin ||
			typeof bindIdentities !== "boolean" || typeof stopAgents !== "boolean" ||
			(expected !== undefined && (typeof expected.userId !== "string" || !ownerId.test(expected.userId))) ||
			(previousOwnerId !== undefined && (typeof previousOwnerId !== "string" || !ownerId.test(previousOwnerId)))) {
			throw new Error();
		}
		const selected = directory(deploymentRoot);
		const canonical = realpathSync(deploymentRoot);
		if (!sameNode(selected, directory(canonical))) throw new Error();
		return canonical;
	});
	const directories = [root];
	for (const part of [".secrets", env, "config", "api"]) {
		directories.push(join(directories[directories.length - 1], part));
	}
	const parent = directories[directories.length - 1];
	const file = join(parent, filename);
	const pinned = local(invalidFile, () => directories.map(directory));
	const checkLocation = () => {
		if (directories.some((path, index) => !sameNode(pinned[index], directory(path)))) throw new Error();
	};
	const { original, binding } = local(invalidFile, () => {
		const original = snapshot(file);
		checkLocation();
		return { original, binding: readBinding(original.bytes, origin) };
	});
	if (binding.owner?.userId !== previousOwnerId) throw new BindingFailure(changed);

	const checkUnchanged = () => local(changed, () => {
		checkLocation();
		const current = snapshot(file);
		checkLocation();
		if (!sameState(original.state, current.state) || !original.bytes.equals(current.bytes)) throw new Error();
	});

	const bindOwner = (expectedUserId: string): { bound: true } => {
		checkCancellation();
		checkUnchanged();
		if (binding.owner?.userId === expectedUserId) return { bound: true };
		if (!bindIdentities || stopAgents) {
			throw new BindingFailure(unbound);
		}

		local(writeFailed, () => {
			const createdAt = now();
			if (!Number.isSafeInteger(createdAt) || createdAt < 0) throw new Error();
			const updated = {
				...binding.document, schemaVersion: 1, sourceSha, origin, createdAt,
				subjects: { ...binding.subjects, owner: { ...binding.owner, userId: expectedUserId } },
			};
			const bytes = Buffer.from(`${JSON.stringify(updated)}\n`);
			if (bytes.length > maxPrivateBytes) throw new Error();
			const lockPath = join(parent, ".deployment-identities.accept.lock");
			const stagingPath = join(parent, `.deployment-identities.accept-${randomUUID()}`);
			let lock: BigIntStats | undefined;
			let staged: BigIntStats | undefined;
			try {
				checkCancellation();
				checkUnchanged();
				const lockFd = openSync(lockPath, "wx", 0o600);
				try {
					lock = fstatSync(lockFd, { bigint: true });
				} finally {
					closeSync(lockFd);
				}
				checkUnchanged();
				const fd = openSync(stagingPath, "wx", 0o600);
				try {
					staged = fstatSync(fd, { bigint: true });
					fchmodSync(fd, 0o600);
					writeFileSync(fd, bytes);
				} finally {
					closeSync(fd);
				}
				checkUnchanged();
				checkCancellation();
				if (!sameNode(staged, lstatSync(stagingPath, { bigint: true }))) throw new Error();
				renameSync(stagingPath, file);
			} finally {
				removeOwned(stagingPath, staged);
				removeOwned(lockPath, lock);
			}
		});
		const stop = new BindingFailure(updatedMessage);
		bindingChanges.set(stop, createHash("sha256").update(expectedUserId).digest("hex").slice(0, 16));
		throw stop;
	};
	return { bindOwner, checkCancellation, checkUnchanged };
}

/** Pin the existing identity file before OIDC sign-in. A successful update terminates the acceptance. */
export function prepareAcceptanceIdentityBinding(options: Options) {
	const { expectedUserId, selection: { origin } } = options;
	const pinned = pinAcceptanceIdentityBinding(options, { userId: expectedUserId });
	return (employee: Employee): { bound: true } => {
		pinned.checkCancellation();
		local(unverified, () => {
			oidcAcceptanceTransport(origin).authenticatedHeaders(employee);
			if (employee.name !== "owner" || employee.userId !== expectedUserId) throw new Error();
		});
		return pinned.bindOwner(expectedUserId);
	};
}

/** Use one native compatibility login for explicit binding and only hand off an unchanged Owner. */
export async function withAcceptanceCompatibilityBinding<Result>(options: CompatibilityOptions,
	use: (owner: CompatibilityAccess) => Promise<Result>,
): Promise<Result> {
	const { deploymentRoot, environment, sourceSha, now, signal, previousOwnerId, login, verifyCurrent } = options;
	if (!(signal instanceof AbortSignal) || login?.mode !== "compatibility") throw new BindingFailure(invalidTarget);
	if (signal.aborted) throw new BindingFailure(cancelled);
	const { origin, env, bindIdentities, stopAgents } = options.selection;
	if (bindIdentities !== true || stopAgents !== false) throw new BindingFailure(unbound);
	if (typeof verifyCurrent !== "function") throw new BindingFailure(invalidTarget);

	const pinned = pinAcceptanceIdentityBinding({
		deploymentRoot, environment, sourceSha, now, signal, previousOwnerId,
		selection: { origin, env, bindIdentities, stopAgents },
	});
	const account = login.account;
	const credentials = { username: account?.username, password: account?.password };
	const cancellation = acceptanceCancellation();
	const cancel = addAbortListener(signal, cancellation.cancel);
	const checkActive = () => {
		pinned.checkCancellation();
		if (cancellation.signal.aborted) throw new BindingFailure(cancelled);
	};
	const checkSource = async () => {
		checkActive();
		try { await cancellation.untilCancelled(verifyCurrent); }
		catch {
			checkActive();
			throw new BindingFailure(invalidTarget);
		}
		checkActive();
	};
	try {
		await checkSource();
		pinned.checkUnchanged();
		const { loginOwner, consumeCompatibilityBinding, ...access } = createAcceptanceOwner({
			mode: "compatibility", origin, boundOwnerId: previousOwnerId, account: credentials, bindIdentities: true,
		});
		const verified = await loginOwner(cancellation);
		await checkSource();
		if (verified.mode === "compatibility-binding") {
			const userId = consumeCompatibilityBinding(verified.binding, { origin, cancellation });
			pinned.bindOwner(userId);
			throw new BindingFailure(unverified);
		}
		if (verified.mode !== "compatibility") throw new BindingFailure(unverified);
		pinned.checkUnchanged();
		let delivered = false;
		return await use({
			...access,
			cancellation,
			async loginOwner(current) {
				checkActive();
				if (current !== cancellation || delivered) throw new BindingFailure(ownerUnverified);
				delivered = true;
				await checkSource();
				pinned.checkUnchanged();
				return verified;
			},
		});
	} finally {
		cancel[Symbol.dispose]();
		cancellation.cancel();
	}
}
