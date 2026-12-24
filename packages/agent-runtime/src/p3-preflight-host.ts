import { type KeyObject, randomBytes } from "node:crypto";
import {
	type P3PreflightCheckRequestV1,
	P3PreflightCheckResultV1Schema,
	type P3PreflightHandoffV1,
	P3PreflightHandoffV1Schema,
	p3PreflightCheckSha256V1,
	p3PreflightHandoffSha256V1,
	p3PreflightTemplateIdsV1,
	parseP3PreflightJsonV1,
	verifyP3PreflightHandoffV1,
} from "@agent-infra/contracts/runtime/p3-preflight-v1";
import type { RuntimeExternalActionAuthorization } from "./driver.js";
import {
	assertP3HandoffTargetsV1,
	createP3ModelEgressV1,
	type P3EgressRecordV1,
	type P3ModelEgressV1,
	type P3WriteOrderingV1,
} from "./p3-model-egress.js";

/** Protected startup arguments of the dedicated preflight Host entry. */
export interface P3PreflightStartupV1 {
	readonly runId: string;
	readonly runAttempt: number;
	readonly templateId: (typeof p3PreflightTemplateIdsV1)[number];
	readonly measureId: string;
}

export function parseP3PreflightStartupV1(
	argv: readonly string[],
): P3PreflightStartupV1 | undefined {
	const index = argv.indexOf("--p3-preflight-v1");
	if (index < 0) return undefined;
	const [runId, runAttempt, templateId, measureId, ...rest] = argv.slice(
		index + 1,
	);
	if (
		argv.lastIndexOf("--p3-preflight-v1") !== index ||
		rest.length ||
		!/^[1-9]\d{0,19}$/.test(runId ?? "") ||
		!/^[1-9]\d{0,5}$/.test(runAttempt ?? "") ||
		!p3PreflightTemplateIdsV1.includes(
			templateId as P3PreflightStartupV1["templateId"],
		) ||
		!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(measureId ?? "")
	)
		throw new Error("RUNTIME_CONFIGURATION_INVALID");
	return {
		runId: runId!,
		runAttempt: Number(runAttempt),
		templateId: templateId as P3PreflightStartupV1["templateId"],
		measureId: measureId!,
	};
}

export class P3PreflightRejectedV1 extends Error {
	constructor() {
		super("P3_PREFLIGHT_HANDOFF_REJECTED");
	}
}

type Pending = {
	readonly request: P3PreflightCheckRequestV1;
	readonly checkSha256: string;
	delivered: boolean;
	resolve(value: unknown): void;
	reject(error: unknown): void;
};

const pullWaitMs = 20_000;

/**
 * Host half of §10.4.1 "执行器与 Host 接线": accepts exactly one signed
 * handoff for this instance, binds the constrained sender to each model
 * operation/attempt of that execution and relays write checks to the runner.
 */
export class P3PreflightHostV1 {
	readonly hostNonce = randomBytes(32).toString("base64url");
	private admitted:
		| { readonly handoff: P3PreflightHandoffV1; readonly sha256: string }
		| undefined;
	private consumed = false;
	private readonly pending = new Map<string, Pending>();
	private readonly waiters = new Set<() => void>();
	private readonly records: P3EgressRecordV1[] = [];

	constructor(
		private readonly options: {
			readonly startup: P3PreflightStartupV1;
			/** The Driver and transport this Host actually assembled. */
			readonly assembly?: {
				readonly driver: string;
				readonly transport: "paseo-sdk-pod" | "native" | null;
			};
			/** The batch preflight key rendered into this Pod. */
			readonly publicKey: KeyObject;
			readonly trustRoots: readonly string[];
			/** No production implementation; without it every write is refused. */
			readonly ordering?: P3WriteOrderingV1;
			readonly resolvers?: () => readonly string[];
			readonly now?: () => number;
		},
	) {}

	/** Parse the handoff body; duplicate keys, extra fields or wrong versions reject. */
	parse(text: string) {
		try {
			return P3PreflightHandoffV1Schema.parse(parseP3PreflightJsonV1(text));
		} catch {
			throw new P3PreflightRejectedV1();
		}
	}

	/**
	 * Called after the original V4 Grant verification and before the original
	 * V4 submit. One handoff per Host instance; it cannot be replaced.
	 */
	admit(
		handoff: P3PreflightHandoffV1,
		claims: {
			readonly grantId: string;
			readonly authorizationRecordId: string;
			readonly requestDigest: string;
			readonly executionId: string;
		},
	) {
		const now = (this.options.now ?? Date.now)();
		const { binding } = handoff;
		const { startup } = this.options;
		const request = handoff.submit.businessRequest;
		try {
			if (
				this.consumed ||
				!verifyP3PreflightHandoffV1(handoff, this.options.publicKey) ||
				binding.hostNonce !== this.hostNonce ||
				binding.runId !== startup.runId ||
				binding.runAttempt !== startup.runAttempt ||
				binding.measureId !== startup.measureId ||
				binding.template.templateId !== startup.templateId ||
				(this.options.assembly !== undefined &&
					(binding.template.driver !== this.options.assembly.driver ||
						binding.template.transport !==
							(this.options.assembly.transport === "paseo-sdk-pod"
								? "paseo-sdk-pod"
								: null))) ||
				!(binding.pendingAt <= now && now < binding.deadline) ||
				binding.executionId !== request.executionId ||
				binding.executionId !== claims.executionId ||
				binding.grantId !== claims.grantId ||
				binding.authorizationRecordId !== claims.authorizationRecordId ||
				binding.requestDigest !== claims.requestDigest ||
				request.selection.modelOptionId !== binding.template.modelOptionId ||
				request.selection.reasoningLevel !== binding.template.reasoningLevel
			)
				throw new Error();
			assertP3HandoffTargetsV1(handoff);
		} catch {
			throw new P3PreflightRejectedV1();
		}
		this.consumed = true;
		this.admitted = { handoff, sha256: p3PreflightHandoffSha256V1(handoff) };
		return this.admitted.sha256;
	}

	/**
	 * The only way a model credential leaves the Host in preflight mode. Throws
	 * for any other execution, so no plain fetch can receive the key.
	 */
	egressFor(
		action: RuntimeExternalActionAuthorization,
		assertHostCurrent: () => void,
	): P3ModelEgressV1 {
		const admitted = this.admitted;
		if (
			action.kind !== "model" ||
			!admitted ||
			admitted.handoff.binding.executionId !== action.executionId
		)
			throw new P3PreflightRejectedV1();
		return createP3ModelEgressV1({
			handoff: admitted.handoff,
			handoffSha256: admitted.sha256,
			operationRef: action.operationRef,
			attemptRef: action.attemptRef,
			trustRoots: this.options.trustRoots,
			publicKey: this.options.publicKey,
			check: (request, signal) => this.enqueue(request, signal),
			assertHostCurrent,
			...(this.options.ordering ? { ordering: this.options.ordering } : {}),
			...(this.options.resolvers ? { resolvers: this.options.resolvers } : {}),
			...(this.options.now ? { now: this.options.now } : {}),
			record: (entry) => this.records.push(entry),
		});
	}

	private enqueue(request: P3PreflightCheckRequestV1, signal: AbortSignal) {
		return new Promise<unknown>((resolve, reject) => {
			const checkSha256 = p3PreflightCheckSha256V1(request);
			const entry: Pending = {
				request,
				checkSha256,
				delivered: false,
				resolve: (value) => {
					this.pending.delete(checkSha256);
					signal.removeEventListener("abort", abort);
					resolve(value);
				},
				reject: (error) => {
					this.pending.delete(checkSha256);
					signal.removeEventListener("abort", abort);
					reject(error);
				},
			};
			const abort = () => entry.reject(new Error("P3_PREFLIGHT_CHECK_ABORTED"));
			signal.addEventListener("abort", abort, { once: true });
			this.pending.set(checkSha256, entry);
			for (const wake of this.waiters) wake();
		});
	}

	/** Runner long-poll; each pending request is delivered once. */
	async next(handoffSha256: string, signal: AbortSignal) {
		if (!this.admitted || this.admitted.sha256 !== handoffSha256)
			throw new P3PreflightRejectedV1();
		const take = () => {
			for (const entry of this.pending.values())
				if (!entry.delivered) {
					entry.delivered = true;
					return entry.request;
				}
			return undefined;
		};
		const ready = take();
		if (ready) return ready;
		return new Promise<P3PreflightCheckRequestV1 | null>((resolve) => {
			const done = (value: P3PreflightCheckRequestV1 | null) => {
				clearTimeout(timer);
				this.waiters.delete(wake);
				signal.removeEventListener("abort", stop);
				resolve(value);
			};
			const wake = () => {
				const value = take();
				if (value) done(value);
			};
			const stop = () => done(null);
			const timer = setTimeout(stop, pullWaitMs);
			signal.addEventListener("abort", stop, { once: true });
			this.waiters.add(wake);
		});
	}

	/** Signed writer result for one delivered request. Verification is the sender's. */
	result(text: string) {
		let value: unknown;
		try {
			value = P3PreflightCheckResultV1Schema.parse(
				parseP3PreflightJsonV1(text),
			);
		} catch {
			throw new P3PreflightRejectedV1();
		}
		const entry = this.pending.get(
			(value as { checkSha256: string }).checkSha256,
		);
		if (!entry?.delivered) throw new P3PreflightRejectedV1();
		entry.resolve(value);
	}

	/** Protected operation records of this instance, read back by the executor before cleanup. */
	readback(handoffSha256: string) {
		if (!this.admitted || this.admitted.sha256 !== handoffSha256)
			throw new P3PreflightRejectedV1();
		return structuredClone(this.records);
	}
}
