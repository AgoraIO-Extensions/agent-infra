import { randomUUID } from "node:crypto";
import type { Socket } from "node:net";
import { z } from "zod";

const identifier = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/);
const nativeTurnFields = {
	process: z.uuid(),
	thread: identifier,
	turn: identifier,
};
const bindingFields = {
	...nativeTurnFields,
	item: identifier,
};
const bindingSchema = z.strictObject(bindingFields);
export type PaseoCodexCompactBinding = z.infer<typeof bindingSchema>;
type PaseoCodexSkillBinding = Omit<PaseoCodexCompactBinding, "item">;

const skillSelectionSchema = z.strictObject({
	name: identifier,
	path: z.string().max(192),
	parameter: z.enum(["format=brief", "format=bullets"]),
});
export type PaseoCodexSkillSelection = z.infer<typeof skillSelectionSchema>;

const status = z.enum(["completed", "failed", "interrupted"]);
const eventSchema = z.union([
	z.strictObject({
		type: z.enum(["armed", "unavailable", "unproven"]),
		token: z.uuid(),
	}),
	z.strictObject({
		...bindingFields,
		type: z.literal("bound"),
		token: z.uuid(),
	}),
	z.strictObject({
		...bindingFields,
		type: z.literal("terminal"),
		token: z.uuid(),
		status,
	}),
	z.strictObject({
		...nativeTurnFields,
		type: z.literal("skill-accepted"),
		token: z.uuid(),
	}),
	z.strictObject({
		...nativeTurnFields,
		type: z.literal("skill-terminal"),
		token: z.uuid(),
		status,
	}),
]);

export interface PaseoCodexCompaction {
	readonly binding: Promise<PaseoCodexCompactBinding | undefined>;
	readonly terminal: Promise<z.infer<typeof status> | undefined>;
	assertCurrent(): void;
	close(): void;
}

export type PaseoCodexCompactModelPermit = Pick<
	PaseoCodexCompaction,
	"binding" | "assertCurrent"
>;

export interface PaseoCodexSkill extends Omit<PaseoCodexCompaction, "binding"> {
	readonly binding: Promise<PaseoCodexSkillBinding | undefined>;
}

export type PaseoCodexSkillModelPermit = Pick<
	PaseoCodexSkill,
	"binding" | "assertCurrent"
>;

const unavailable = () => new Error("RUNTIME_ACCEPTANCE_UNKNOWN");

type PendingObservation = {
	token: string;
	thread: string;
	kind: "compact" | "skill";
	armed: PromiseWithResolvers<boolean>;
	binding: PromiseWithResolvers<
		PaseoCodexCompactBinding | PaseoCodexSkillBinding | undefined
	>;
	terminal: PromiseWithResolvers<z.infer<typeof status> | undefined>;
	accepted: boolean;
	finished: boolean;
	observed?: PaseoCodexCompactBinding | PaseoCodexSkillBinding;
};

/** The original private companion launch connection, after its ready frame. */
export function openPaseoCodexCompactionChannel(socket: Socket) {
	let pending: PendingObservation | undefined;
	let disarmedToken: string | undefined;
	let closed = false;
	let buffer = "";

	function end() {
		closed = true;
		pending?.armed.resolve(false);
		pending?.binding.resolve(undefined);
		pending?.terminal.resolve(undefined);
		pending = undefined;
	}

	function receive(line: string) {
		const event = eventSchema.parse(JSON.parse(line));
		// A disarm can race with the daemon's final frame for that same token.
		if (event.token === disarmedToken) return;
		const operation = pending;
		if (!operation || event.token !== operation.token) throw unavailable();
		if (event.type === "armed") {
			if (operation.accepted) throw unavailable();
			operation.accepted = true;
			disarmedToken = undefined;
			operation.armed.resolve(true);
		} else if (event.type === "unavailable" || event.type === "unproven") {
			operation.finished = true;
			operation.armed.resolve(false);
			operation.binding.resolve(undefined);
			operation.terminal.resolve(undefined);
		} else {
			if (
				!("thread" in event) ||
				!operation.accepted ||
				operation.finished ||
				(operation.kind === "compact") !== "item" in event ||
				operation.thread !== event.thread
			)
				throw unavailable();
			const { thread, turn, process } = event;
			const item = "item" in event ? event.item : undefined;
			const observed = operation.observed;
			if (event.type === "bound" || event.type === "skill-accepted") {
				if (observed) throw unavailable();
				operation.observed = {
					thread,
					turn,
					process,
					...(item ? { item } : {}),
				};
				operation.binding.resolve(operation.observed);
			} else {
				if (
					!observed ||
					observed.turn !== turn ||
					("item" in observed ? observed.item : undefined) !== item ||
					observed.process !== process
				)
					throw unavailable();
				operation.finished = true;
				operation.terminal.resolve(event.status);
			}
		}
	}

	socket.on("data", (bytes: Buffer) => {
		try {
			if (buffer.length + bytes.length > 4096) throw unavailable();
			buffer += bytes.toString("utf8");
			let newline = buffer.indexOf("\n");
			while (newline >= 0) {
				receive(buffer.slice(0, newline));
				buffer = buffer.slice(newline + 1);
				newline = buffer.indexOf("\n");
			}
		} catch {
			end();
			socket.destroy();
		}
	});
	socket.once("close", end);
	socket.once("end", end);

	async function arm(
		thread: string,
		signal: AbortSignal,
		skill?: PaseoCodexSkillSelection,
	): Promise<PaseoCodexSkill> {
		signal.throwIfAborted();
		const selection = skill && skillSelectionSchema.parse(skill);
		if (
			closed ||
			socket.destroyed ||
			pending ||
			!identifier.safeParse(thread).success
		)
			throw unavailable();
		const operation: PendingObservation = {
			token: randomUUID(),
			thread,
			kind: selection ? "skill" : "compact",
			armed: Promise.withResolvers<boolean>(),
			binding: Promise.withResolvers<
				PaseoCodexCompactBinding | PaseoCodexSkillBinding | undefined
			>(),
			terminal: Promise.withResolvers<z.infer<typeof status> | undefined>(),
			accepted: false,
			finished: false,
		};
		pending = operation;
		function abort() {
			operation.armed.resolve(false);
			operation.binding.resolve(undefined);
			operation.terminal.resolve(undefined);
		}
		function close() {
			signal.removeEventListener("abort", abort);
			abort();
			if (pending !== operation) return;
			pending = undefined;
			disarmedToken = operation.token;
			if (!closed && !socket.destroyed)
				socket.write(
					`${JSON.stringify({ type: "disarm", token: operation.token })}\n`,
				);
		}
		signal.addEventListener("abort", abort, { once: true });
		socket.write(
			`${JSON.stringify({ type: "arm", token: operation.token, thread, ...(selection ? { skill: selection } : {}) })}\n`,
		);
		if (!(await operation.armed.promise)) {
			close();
			throw unavailable();
		}
		return {
			binding: operation.binding.promise,
			terminal: operation.terminal.promise,
			assertCurrent() {
				signal.throwIfAborted();
				if (
					closed ||
					socket.destroyed ||
					pending !== operation ||
					!operation.observed ||
					operation.finished
				)
					throw unavailable();
			},
			close,
		};
	}

	return {
		async compact(
			thread: string,
			signal: AbortSignal,
		): Promise<PaseoCodexCompaction> {
			const operation = await arm(thread, signal);
			return {
				...operation,
				binding: operation.binding.then(
					(binding) => bindingSchema.safeParse(binding).data,
				),
			};
		},
		skill(
			thread: string,
			selection: PaseoCodexSkillSelection,
			signal: AbortSignal,
		) {
			return arm(thread, signal, selection);
		},
	};
}
