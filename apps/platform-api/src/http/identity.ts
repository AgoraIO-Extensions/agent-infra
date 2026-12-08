import { Buffer } from "node:buffer";
import { types } from "node:util";

import {
	AgentOwnerProjectionV1Schema,
	BrowserUserProjectionV1Schema,
} from "@agent-infra/contracts/pilot";
import {
	EmployeeIdentityUnavailableError,
	resolveCurrentTaskUserV1,
	TaskIdentityUnavailableErrorV1,
} from "@agent-infra/identity";
import { recordHttpFailureContext } from "@agent-infra/observability/http";
import type {
	ApplicationMaterialGrantActorV1,
	CurrentTaskUserV1,
	DirectorySnapshotBindingV1,
	TaskUserDirectoryV1,
} from "@agent-infra/platform-core";
import { parseDirectorySnapshotBindingV1 } from "@agent-infra/platform-core";
import { HttpProtocolError } from "./common";

export interface IdentityContext {
	readonly schemaVersion: 1;
	readonly userId: string;
	readonly displayName: string;
	readonly accountStatus: "active";
	readonly organizationIds: readonly string[];
	readonly roles: readonly ("employee" | "system_admin")[];
	readonly authorizationRevision: string;
	readonly directorySnapshotBinding?: DirectorySnapshotBindingV1;
}

export interface IdentityAdapter {
	resolve(request: Request): Promise<unknown | null>;
	hydrateUsers(userIds: readonly string[]): Promise<unknown>;
	/**
	 * Agent 详情的 Owner 当前状态（#2910）：按输入顺序逐个返回 { userId, displayName, status }。
	 * 单个 Owner 读不到时返回 unavailable，不因此整体抛错；未实现时详情只返回 unavailable。
	 */
	describeOwners?: (userIds: readonly string[]) => Promise<unknown>;
	/** Current task facts must come from the directory, never a saved browser Request. */
	resolveUser?: TaskUserDirectoryV1["resolveUser"];
	/** A new directory request for an archive recheck after a Core/Store wait. */
	resolveFreshUser?: TaskUserDirectoryV1["resolveUser"];
	/** Current first-party employee facts for sensitive material-grant governance. */
	resolveMaterialGrantActor?: (
		userId: string,
	) => Promise<Required<ApplicationMaterialGrantActorV1> | null>;
}

export async function resolveCurrentTaskUser(
	adapter: IdentityAdapter | undefined,
	userId: string,
	traceId: string,
	fresh?: true,
): Promise<CurrentTaskUserV1 | null> {
	try {
		const resolveUser = fresh
			? adapter?.resolveFreshUser
			: adapter?.resolveUser;
		return await resolveCurrentTaskUserV1(
			resolveUser
				? { resolveUser: (id) => resolveUser.call(adapter, id) }
				: undefined,
			userId,
		);
	} catch (error) {
		if (error instanceof TaskIdentityUnavailableErrorV1 && error.timedOut)
			recordHttpFailureContext({ failureStep: "identity.timeout", error });
		throw new HttpProtocolError(
			"DEPENDENCY_UNAVAILABLE",
			traceId,
			error instanceof TaskIdentityUnavailableErrorV1 && error.timedOut
				? {
						cause: new DOMException(
							"Identity deadline exceeded",
							"TimeoutError",
						),
					}
				: undefined,
		);
	}
}

export async function resolveCurrentMaterialGrantActor(
	adapter: IdentityAdapter,
	userId: string,
	traceId: string,
): Promise<Required<ApplicationMaterialGrantActorV1> | null> {
	try {
		if (!adapter.resolveMaterialGrantActor) throw new Error();
		const value = await adapter.resolveMaterialGrantActor(userId);
		if (value === null) return null;
		const actor = record(value, [
			"userId",
			"accountStatus",
			"isSystemAdmin",
			"ldapStableUid",
			"ldapAdministratorConfigured",
			"authorizationRevision",
		]);
		if (
			actor.userId !== userId ||
			!text(actor.userId) ||
			(actor.accountStatus !== "active" &&
				actor.accountStatus !== "disabled") ||
			typeof actor.isSystemAdmin !== "boolean" ||
			!text(actor.ldapStableUid) ||
			typeof actor.ldapAdministratorConfigured !== "boolean" ||
			!text(actor.authorizationRevision)
		)
			throw new Error();
		return {
			userId: actor.userId,
			accountStatus: actor.accountStatus,
			isSystemAdmin: actor.isSystemAdmin,
			ldapStableUid: actor.ldapStableUid,
			ldapAdministratorConfigured: actor.ldapAdministratorConfigured,
			authorizationRevision: actor.authorizationRevision,
		};
	} catch {
		throw new HttpProtocolError("DEPENDENCY_UNAVAILABLE", traceId);
	}
}

export type BrowserUserProjection = ReturnType<
	typeof BrowserUserProjectionV1Schema.parse
>;
type ResolvedIdentity = Omit<IdentityContext, "accountStatus"> & {
	readonly accountStatus: "active" | "disabled";
};

function text(value: unknown): value is string {
	return (
		typeof value === "string" &&
		value.length > 0 &&
		!value.includes("\0") &&
		String.prototype.isWellFormed.call(value) &&
		Buffer.byteLength(value, "utf8") <= 1024
	);
}

function record(
	value: unknown,
	keys: readonly string[],
): Record<string, unknown> {
	if (
		typeof value !== "object" ||
		value === null ||
		Array.isArray(value) ||
		types.isProxy(value)
	) {
		throw new Error();
	}
	const descriptors = Object.getOwnPropertyDescriptors(value);
	if (
		Reflect.ownKeys(descriptors).some((key) => typeof key !== "string") ||
		Object.keys(descriptors).length !== keys.length ||
		keys.some((key) => {
			const descriptor = descriptors[key];
			return (
				descriptor?.enumerable !== true ||
				!Object.hasOwn(descriptor, "value") ||
				Object.hasOwn(descriptor, "get") ||
				Object.hasOwn(descriptor, "set")
			);
		})
	) {
		throw new Error();
	}
	return Object.fromEntries(keys.map((key) => [key, descriptors[key]?.value]));
}

function denseArray(value: unknown, maximum: number): unknown[] {
	if (!Array.isArray(value) || types.isProxy(value) || value.length > maximum) {
		throw new Error();
	}
	const descriptors = Object.getOwnPropertyDescriptors(value);
	if (
		Reflect.ownKeys(descriptors).length !== value.length + 1 ||
		Object.getOwnPropertyDescriptor(value, "length")?.value !== value.length
	) {
		throw new Error();
	}
	const values: unknown[] = [];
	for (let index = 0; index < value.length; index += 1) {
		const descriptor = descriptors[String(index)];
		if (
			descriptor?.enumerable !== true ||
			!Object.hasOwn(descriptor, "value") ||
			Object.hasOwn(descriptor, "get") ||
			Object.hasOwn(descriptor, "set")
		) {
			throw new Error();
		}
		values.push(descriptor.value);
	}
	return values;
}

function stringArray(value: unknown): readonly string[] {
	const values = denseArray(value, 256).map((item) => {
		if (!text(item)) throw new Error();
		return item;
	});
	if (new Set(values).size !== values.length) throw new Error();
	return values;
}

function parseIdentity(value: unknown): ResolvedIdentity {
	let identity: Record<string, unknown>;
	try {
		identity = record(value, [
			"schemaVersion",
			"userId",
			"displayName",
			"accountStatus",
			"organizationIds",
			"roles",
			"authorizationRevision",
			"directorySnapshotBinding",
		]);
	} catch {
		identity = record(value, [
			"schemaVersion",
			"userId",
			"displayName",
			"accountStatus",
			"organizationIds",
			"roles",
			"authorizationRevision",
		]);
	}
	if (
		identity.schemaVersion !== 1 ||
		!text(identity.userId) ||
		!text(identity.displayName) ||
		(identity.accountStatus !== "active" &&
			identity.accountStatus !== "disabled") ||
		!text(identity.authorizationRevision)
	) {
		throw new Error();
	}
	const roles = stringArray(identity.roles);
	if (
		roles.length === 0 ||
		roles.some((role) => role !== "employee" && role !== "system_admin")
	) {
		throw new Error();
	}
	const binding =
		identity.directorySnapshotBinding === undefined
			? undefined
			: parseDirectorySnapshotBindingV1(identity.directorySnapshotBinding);
	return {
		schemaVersion: 1,
		userId: identity.userId,
		displayName: identity.displayName,
		accountStatus: identity.accountStatus,
		organizationIds: stringArray(identity.organizationIds),
		roles: roles as ("employee" | "system_admin")[],
		authorizationRevision: identity.authorizationRevision,
		...(binding ? { directorySnapshotBinding: binding } : {}),
	};
}

export async function resolveIdentity(
	adapter: IdentityAdapter | undefined,
	request: Request,
	traceId: string,
): Promise<IdentityContext> {
	if (!adapter) throw new HttpProtocolError("DEPENDENCY_UNAVAILABLE", traceId);
	let value: unknown | null;
	try {
		value = await adapter.resolve(request);
	} catch (error) {
		recordHttpFailureContext({
			failureStep: "identity.resolve",
			error,
			identityFailure:
				error instanceof EmployeeIdentityUnavailableError
					? error.failure
					: undefined,
		});
		const timedOut =
			(error instanceof EmployeeIdentityUnavailableError &&
				error.failure?.deadlineExpired) ||
			(error instanceof DOMException && error.name === "TimeoutError") ||
			(error instanceof Error &&
				error.cause instanceof DOMException &&
				error.cause.name === "TimeoutError");
		throw new HttpProtocolError(
			"DEPENDENCY_UNAVAILABLE",
			traceId,
			timedOut
				? {
						cause: new DOMException(
							"Identity deadline exceeded",
							"TimeoutError",
						),
					}
				: undefined,
		);
	}
	if (value === null) {
		throw new HttpProtocolError("AUTHENTICATION_REQUIRED", traceId);
	}
	let identity: ResolvedIdentity;
	try {
		identity = parseIdentity(value);
	} catch (error) {
		recordHttpFailureContext({ failureStep: "identity.parse", error });
		throw new HttpProtocolError("DEPENDENCY_UNAVAILABLE", traceId);
	}
	if (identity.accountStatus === "disabled") {
		throw new HttpProtocolError("AUTHORIZATION_REVOKED", traceId);
	}
	return { ...identity, accountStatus: "active" };
}

export async function hydrateBrowserUsers(
	adapter: IdentityAdapter,
	userIds: readonly string[],
	traceId: string,
): Promise<readonly BrowserUserProjection[]> {
	if (
		userIds.some((userId) => !text(userId)) ||
		new Set(userIds).size !== userIds.length
	) {
		throw new HttpProtocolError("DEPENDENCY_UNAVAILABLE", traceId);
	}
	if (userIds.length === 0) return [];

	let value: unknown;
	try {
		value = await adapter.hydrateUsers(userIds);
	} catch (error) {
		recordHttpFailureContext({ failureStep: "identity.hydrate", error });
		throw new HttpProtocolError("DEPENDENCY_UNAVAILABLE", traceId);
	}
	let items: unknown[];
	try {
		items = denseArray(value, 256);
	} catch {
		throw new HttpProtocolError("DEPENDENCY_UNAVAILABLE", traceId);
	}
	const parsed = items.map((item) => {
		try {
			const user = record(item, ["userId", "displayName", "roles"]);
			return BrowserUserProjectionV1Schema.safeParse({
				...user,
				roles: stringArray(user.roles),
			});
		} catch {
			return { success: false as const };
		}
	});
	if (parsed.some((item) => !item.success)) {
		throw new HttpProtocolError("DEPENDENCY_UNAVAILABLE", traceId);
	}
	const users = parsed.map((item) => {
		if (!item.success) throw new Error();
		return item.data;
	});
	const byId = new Map(users.map((user) => [user.userId, user]));
	if (byId.size !== users.length || byId.size !== userIds.length) {
		throw new HttpProtocolError("DEPENDENCY_UNAVAILABLE", traceId);
	}
	const ordered = userIds.map((userId) => byId.get(userId));
	if (ordered.some((user) => user === undefined)) {
		throw new HttpProtocolError("DEPENDENCY_UNAVAILABLE", traceId);
	}
	return ordered as BrowserUserProjection[];
}

export type AgentOwnerProjection = ReturnType<
	typeof AgentOwnerProjectionV1Schema.parse
>;

/**
 * Agent 详情的 Owner 当前状态（#2910）。Adapter 返回值逐项按精确字段校验，
 * 数量、顺序或主体不一致时整体失败，不把格式错误的结果当作某种状态。
 * Adapter 未提供该能力时只返回 unavailable，名称仍取自 hydrateUsers。
 */
export async function describeBrowserOwners(
	adapter: IdentityAdapter,
	userIds: readonly string[],
	traceId: string,
): Promise<readonly AgentOwnerProjection[]> {
	if (
		userIds.some((userId) => !text(userId)) ||
		new Set(userIds).size !== userIds.length
	) {
		throw new HttpProtocolError("DEPENDENCY_UNAVAILABLE", traceId);
	}
	if (userIds.length === 0) return [];
	if (!adapter.describeOwners) {
		// 逐个 Owner 尽力读取名称：一个 Owner 读不到只让它的名称为空，不阻断整个详情。
		return Promise.all(
			userIds.map(async (userId) => {
				let displayName: string | null = null;
				try {
					const [user] = await hydrateBrowserUsers(adapter, [userId], traceId);
					displayName = user?.displayName ?? null;
				} catch {
					displayName = null;
				}
				return { userId, displayName, status: "unavailable" as const };
			}),
		);
	}
	let value: unknown;
	try {
		value = await adapter.describeOwners(userIds);
	} catch (error) {
		recordHttpFailureContext({ failureStep: "identity.describeOwners", error });
		throw new HttpProtocolError("DEPENDENCY_UNAVAILABLE", traceId);
	}
	let owners: AgentOwnerProjection[];
	try {
		owners = denseArray(value, 256).map((item) =>
			AgentOwnerProjectionV1Schema.parse(
				record(item, ["userId", "displayName", "status"]),
			),
		);
	} catch {
		throw new HttpProtocolError("DEPENDENCY_UNAVAILABLE", traceId);
	}
	if (
		owners.length !== userIds.length ||
		owners.some(
			(owner, index) =>
				owner.userId !== userIds[index] ||
				(owner.displayName !== null && !text(owner.displayName)),
		)
	) {
		throw new HttpProtocolError("DEPENDENCY_UNAVAILABLE", traceId);
	}
	return owners;
}
