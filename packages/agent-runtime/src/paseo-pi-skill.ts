import { randomUUID } from "node:crypto";
import type { Socket } from "node:net";
import { createInterface } from "node:readline";
import { z } from "zod";

const nativeId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u);
const event = z.union([
	z.strictObject({
		type: z.enum(["pi-skill-armed", "pi-skill-unavailable", "pi-skill-sent"]),
		token: z.uuid(),
	}),
	z.strictObject({
		type: z.literal("pi-skill-accepted"),
		token: z.uuid(),
		nativeSessionId: nativeId,
		requestId: nativeId,
	}),
]);

export type PaseoPiSkillParameter = "format=brief" | "format=bullets";
export type PaseoPiSkillAcceptance = {
	nativeSessionId: string;
	requestId: string;
};
export interface PaseoPiSkillObservation {
	readonly submitted: Promise<boolean>;
	readonly acceptance: Promise<PaseoPiSkillAcceptance | undefined>;
	assertCurrent(): void;
	close(): void;
}

type Binding = {
	token: string;
	nativeSessionId: string;
	armed: PromiseWithResolvers<boolean>;
	submitted: PromiseWithResolvers<boolean>;
	acceptance: PromiseWithResolvers<PaseoPiSkillAcceptance | undefined>;
	state: "created" | "armed" | "submitted" | "accepted";
};
const unavailable = () => new Error("RUNTIME_ACCEPTANCE_UNKNOWN");

/** Observe Pi over the same protected startup connection used by the original daemon. */
export function openPaseoPiSkillChannel(socket: Socket) {
	let pending: Binding | undefined;
	const finish = (binding: Binding) => {
		if (pending !== binding) return;
		pending = undefined;
		binding.armed.resolve(false);
		binding.submitted.resolve(false);
		binding.acceptance.resolve(undefined);
	};
	const lines = createInterface({ input: socket });
	lines.on("line", (line) => {
		const binding = pending;
		if (!binding) return;
		try {
			if (Buffer.byteLength(line) > 1024) throw unavailable();
			const evidence = event.parse(JSON.parse(line));
			if (evidence.token !== binding.token) return;
			if (evidence.type === "pi-skill-armed" && binding.state === "created") {
				binding.state = "armed";
				binding.armed.resolve(true);
			} else if (
				evidence.type === "pi-skill-sent" &&
				binding.state === "armed"
			) {
				binding.state = "submitted";
				binding.submitted.resolve(true);
			} else if (
				evidence.type === "pi-skill-accepted" &&
				binding.state === "submitted" &&
				evidence.nativeSessionId === binding.nativeSessionId
			) {
				binding.state = "accepted";
				binding.acceptance.resolve({
					nativeSessionId: evidence.nativeSessionId,
					requestId: evidence.requestId,
				});
			} else finish(binding);
		} catch {
			finish(binding);
		}
	});
	lines.once("close", () => {
		if (pending) finish(pending);
	});
	return async function observe(
		nativeSessionId: string,
		parameter: PaseoPiSkillParameter,
		expiresAt: number,
		signal: AbortSignal,
	): Promise<PaseoPiSkillObservation> {
		signal.throwIfAborted();
		if (
			socket.destroyed ||
			pending ||
			!nativeId.safeParse(nativeSessionId).success ||
			Date.now() >= expiresAt
		)
			throw unavailable();
		const binding: Binding = {
			token: randomUUID(),
			nativeSessionId,
			armed: Promise.withResolvers(),
			submitted: Promise.withResolvers(),
			acceptance: Promise.withResolvers(),
			state: "created",
		};
		pending = binding;
		const close = () => {
			signal.removeEventListener("abort", close);
			if (!socket.destroyed)
				socket.write(
					`${JSON.stringify({ type: "disarm-pi-skill", token: binding.token })}\n`,
				);
			finish(binding);
		};
		signal.addEventListener("abort", close, { once: true });
		socket.write(
			`${JSON.stringify({ type: "arm-pi-skill", token: binding.token, nativeSessionId, parameter, expiresAt })}\n`,
		);
		if (!(await binding.armed.promise) || pending !== binding) {
			close();
			throw unavailable();
		}
		return {
			submitted: binding.submitted.promise,
			acceptance: binding.acceptance.promise,
			assertCurrent() {
				signal.throwIfAborted();
				if (pending !== binding) throw unavailable();
			},
			close,
		};
	};
}
