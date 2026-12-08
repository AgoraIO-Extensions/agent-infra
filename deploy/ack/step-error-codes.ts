// Error codes of a failed deploy step for the public receipt and run log (workflow Spec §10.3): uppercase
// ABC_DEF tokens of the step output, first appearances in order, at most three. Text after a code, hosts,
// addresses and credentials stay in the private log.
const code = /(?<![\w./@:=$-])[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+(?![\w/@=-]|[.:][\w/])/gu;
const logged = /\berror codes: (none|[A-Z][A-Z0-9_]*(?:, [A-Z][A-Z0-9_]*){0,2})(?![\w,])/gu;

export function stepErrorCodes(output: string): string[] {
	const codes: string[] = [];
	for (const [token] of output.matchAll(code)) {
		if (token.length > 64 || codes.includes(token)) continue;
		codes.push(token);
		if (codes.length === 3) break;
	}
	return codes;
}

export function stepErrorCodesText(codes: readonly string[]): string {
	return "error codes: " + (codes.length ? codes.join(", ") : "none");
}

export function loggedStepErrorCodes(log: string): string[] | undefined {
	const last = [...log.matchAll(logged)].at(-1)?.[1];
	if (last === undefined) return undefined;
	return last === "none" ? [] : last.split(", ");
}
