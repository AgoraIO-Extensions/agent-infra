import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { isAsyncFunction, isPromise, isProxy } from "node:util/types";
import { checkP3Installation, reviewedP3Window, type P3Scope } from "./preview-p3-scope.ts";

const invalid = "PREVIEW_DEPLOY_MATERIAL_UNAVAILABLE";
type Binding = Readonly<{
	operation: string; clusterUid: string; namespace: string; namespaceUid: string; installationId: string;
	configurationVersion: string; materialVersion: string; sessionPlanSha256: string; agentPlanSha256: string;
	name: string; path: string; key: ".dockerconfigjson"; image: string;
}>;
type Decision = { binding: Binding; validFrom: number; expiresAt: number };
// The project and the supplier identify the same current pull grant by
// its non-secret revision. Only the supplier needs the original file.
type Project = Decision & { pullRevision: string; pullOnly: true; current: true; inventory: "local"; upstream: false };
type Protection = Decision & {
	holder: "admission" | "cache"; outsideGroup: 0; inFlight: 0;
	stopNewUse: true; keepOnDisconnect: true; exclusiveCloseout: true;
};
type Delivery = Decision & { pullRevision: string; inboxFile: string; itemSha256: string };
type Taken = Delivery & { state: "taken"; challenge: string };
type Status = Taken | (Delivery & { state: "unclaimed" }) | { state: "pending" | "unknown" };

// Bound only by the protected installer at startup. Each reader resolves the
// original operation at its own authority. No local record is a grant. The
// supplier must atomically check the live holds and consume the operation
// once, even if the response is lost. lookup is the independent counterpart,
// never a retry of take. Neither callback transports material bytes.
export type InitialNodeIntake = {
	project: (operation: string) => Project;
	admission: (operation: string) => Protection;
	cache: (operation: string) => Protection;
	lookup: (operation: string) => Status;
	take: (operation: string, challenge: string) => Taken;
};

let connection: InitialNodeIntake | undefined;
let closed = false;
let bound = false;

export function provideInitialNodeIntake(source: InitialNodeIntake) {
	const first = !closed && !bound && !connection;
	closed = true;
	assert(first, invalid);
	plain(source);
	const { project, admission, cache, lookup, take } = source;
	const methods = [project, admission, cache, lookup, take];
	assert(methods.every(method => typeof method === "function" && !isAsyncFunction(method) && !isProxy(method)) &&
		new Set(methods).size === methods.length, invalid);
	connection = Object.freeze({ project, admission, cache, lookup, take });
	closed = false;
	// Revocation or loss of the channel prevents further use. This never
	// releases a hold, including after expiry or an unanswered take.
	return () => { closed = true; };
}

function plain(value: object) {
	// A nominally synchronous provider may still return a rejected promise.
	// Never await it, use its result or let its private reason escape the CLI.
	if (isPromise(value)) {
		void Promise.prototype.then.call(value, undefined, () => undefined);
		throw new Error(invalid);
	}
	assert(value && !isProxy(value) && Object.getPrototypeOf(value) === Object.prototype, invalid);
	for (const key of Reflect.ownKeys(value)) {
		const property = Object.getOwnPropertyDescriptor(value, key)!;
		assert(typeof key === "string" && property.enumerable && Object.hasOwn(property, "value"), invalid);
	}
}

// Capture before selection. The original installer can enter this path only
// once. The cross-process fence is the supplier's operation, not this guard.
export function bindInitialNodeIntake(scope: P3Scope) {
	const window = reviewedP3Window(scope);
	assert(scope.action === "acquire", invalid);
	const channel = !bound && !closed ? connection : undefined;
	bound = true;
	let attempted = false;
	return (binding: Binding, inboxFile: string, verifyInstaller: () => void) => {
		assert(channel && !attempted, invalid);
		attempted = true;
		checkP3Installation(scope, binding.clusterUid, binding.namespaceUid, binding.installationId);
		assert(binding.configurationVersion === scope.configurationVersion && binding.materialVersion === scope.materialVersion, invalid);
		const { operation } = binding;
		let start = 0;
		let end = Number.MAX_SAFE_INTEGER;
		const check = () => {
			verifyInstaller();
			window.check();
			const now = Date.now();
			assert(!closed && now >= start && now < end, invalid);
		};
		const verify = (answer: Decision, fields: object) => {
			plain(answer);
			plain(answer.binding);
			const { validFrom, expiresAt } = answer;
			assert(Number.isSafeInteger(validFrom) && validFrom > 0 && Number.isSafeInteger(expiresAt) &&
				isDeepStrictEqual(answer, { binding, validFrom, expiresAt, ...fields }), invalid);
			start = Math.max(start, validFrom);
			end = Math.min(end, expiresAt);
			check();
		};
		check();
		const project = channel.project(operation);
		plain(project);
		const { pullRevision } = project;
		assert(typeof pullRevision === "string" && pullRevision.trim() && pullRevision === pullRevision.trim(), invalid);
		verify(project, { pullRevision, pullOnly: true, current: true, inventory: "local", upstream: false });
		for (const holder of ["admission", "cache"] as const) {
			verify(channel[holder](operation), {
				holder, outsideGroup: 0, inFlight: 0, stopNewUse: true, keepOnDisconnect: true, exclusiveCloseout: true,
			});
		}
		const status = channel.lookup(operation);
		plain(status);
		assert(status.state === "unclaimed", invalid);
		const { itemSha256 } = status;
		assert(typeof itemSha256 === "string" && /^[a-f0-9]{64}$/u.test(itemSha256), invalid);
		const delivery = { pullRevision, itemSha256, inboxFile };
		verify(status, { ...delivery, state: "unclaimed" });
		// Concurrent readers may both have seen "unclaimed". Only the winner
		// can match this fresh challenge in the independent original answer.
		const challenge = randomUUID();
		const expected = { ...delivery, state: "taken", challenge };
		const answer = channel.take(operation, challenge);
		verify(answer, expected);
		const { validFrom, expiresAt } = answer;
		const original = channel.lookup(operation);
		plain(original);
		assert(original !== answer && original.state === "taken", invalid);
		verify(original, expected);
		assert(original.validFrom === validFrom && original.expiresAt === expiresAt, invalid);
		return { itemSha256, check };
	};
}
