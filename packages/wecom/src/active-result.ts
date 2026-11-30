import { readFile } from "node:fs/promises";
import type { WecomScopeV1, WecomSendPortV1 } from "@agent-infra/platform-core";

export type ActiveCapabilityInput = Parameters<
	NonNullable<WecomSendPortV1["resolveActiveCapability"]>
>[0];
type ActiveTarget = Pick<
	ActiveCapabilityInput,
	"scope" | "channelRevision" | "kind"
> & {
	readonly protocol:
		| "@wecom/aibot-node-sdk@1.0.7"
		| "wecom/cgi-bin/message/send";
	readonly credentialVersion: string;
};

/** Read the installation's field acceptance records, including withdrawal and expiry. */
export interface WecomActiveResultEvidenceV1 extends ActiveTarget {
	readonly status: "available" | "unavailable" | "unknown";
	readonly evidenceReference: string;
	readonly verifiedAt: string;
	readonly validUntil: string;
	readonly maxBytes: number;
	readonly perMinute: number;
	readonly perHour: number;
}
export type WecomActiveResultEvidenceReaderV1 = (
	target: ActiveTarget,
) => Promise<WecomActiveResultEvidenceV1 | null>;
export function wecomScopeKeyV1(scope: WecomScopeV1) {
	return JSON.stringify([
		scope.agentId,
		scope.bindingReference,
		scope.kind,
		scope.senderId,
		scope.peerId,
		scope.conversationType,
		scope.threadId,
	]);
}
/** Installations mount the current field receipts. Reread them for each effect so withdrawal is immediate. */
export function createWecomActiveResultEvidenceReaderV1(
	file: string,
): WecomActiveResultEvidenceReaderV1 {
	return async (target) => {
		const records: unknown = JSON.parse(await readFile(file, "utf8"));
		if (!Array.isArray(records)) return null;
		const matches = records.filter(
			(record): record is WecomActiveResultEvidenceV1 =>
				record &&
				record.scope &&
				record.protocol === target.protocol &&
				record.channelRevision === target.channelRevision &&
				record.credentialVersion === target.credentialVersion &&
				record.kind === target.kind &&
				wecomScopeKeyV1(record.scope) === wecomScopeKeyV1(target.scope),
		);
		// A mount is the current view. Conflicting entries for the same binding cannot establish availability.
		return matches.length === 1 ? (matches[0] ?? null) : null;
	};
}

export async function readWecomActiveResultLimitsV1(
	read: WecomActiveResultEvidenceReaderV1 | undefined,
	target: ActiveTarget,
	now: () => Date,
) {
	if (
		!read ||
		!target.channelRevision ||
		target.scope.threadId !== null ||
		(target.scope.conversationType === "single" &&
			target.scope.peerId !== target.scope.senderId)
	)
		return null;
	try {
		const evidence = await read(target);
		const instant = now().getTime();
		if (
			!evidence ||
			evidence.status !== "available" ||
			evidence.protocol !== target.protocol ||
			evidence.credentialVersion !== target.credentialVersion ||
			evidence.channelRevision !== target.channelRevision ||
			evidence.kind !== target.kind ||
			wecomScopeKeyV1(evidence.scope) !== wecomScopeKeyV1(target.scope) ||
			typeof evidence.evidenceReference !== "string" ||
			!evidence.evidenceReference.trim() ||
			!(
				Date.parse(evidence.verifiedAt) <= instant &&
				instant < Date.parse(evidence.validUntil)
			) ||
			![evidence.maxBytes, evidence.perMinute, evidence.perHour].every(
				(n) => Number.isSafeInteger(n) && n > 0,
			)
		)
			return null;
		return evidence;
	} catch {
		return null;
	}
}
/** #3229：企微官方频率限制（WECOM-text-deployment.md「媒体」）。 */
const ratePerMinute = 30;
const ratePerHour = 1000;
/** 滑动窗口计数：返回一分钟与一小时内都还剩下的额度。 */
export function createWecomRateWindowV1() {
	const stamps: number[] = [];
	const prune = (instant: number) => {
		while (stamps.length && (stamps[0] ?? 0) <= instant - 3_600_000)
			stamps.shift();
	};
	return {
		available(
			instant: number,
			minuteCap = ratePerMinute,
			hourCap = ratePerHour,
		) {
			prune(instant);
			const minute = stamps.filter((stamp) => stamp > instant - 60_000).length;
			return Math.max(0, Math.min(minuteCap - minute, hourCap - stamps.length));
		},
		take(instant: number) {
			stamps.push(instant);
		},
		/** 归还一次没有用上的占用。 */
		release(instant: number) {
			const index = stamps.lastIndexOf(instant);
			if (index >= 0) stamps.splice(index, 1);
		},
		idle(instant: number) {
			prune(instant);
			return stamps.length === 0;
		},
	};
}
