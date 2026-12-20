import { z } from "zod";

export const PaseoProviderSessionV1Schema = z.strictObject({
	provider: z.enum(["claude", "opencode", "pi"]),
	sessionId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,191}$/u),
});

export type PaseoProviderSessionV1 = z.infer<
	typeof PaseoProviderSessionV1Schema
>;

export interface PaseoProviderSessionBinding {
	readonly expected?: PaseoProviderSessionV1;
	bind(session: PaseoProviderSessionV1): Promise<void>;
}
