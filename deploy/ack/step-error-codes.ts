// Error codes of a failed deploy step for the public receipt and run log (workflow Spec §10.3). A code is an
// uppercase ABC_DEF token that opens an output line, after optional error prefixes such as `Error:`,
// `AssertionError [ERR_ASSERTION]:`, `deploy.sh:` or the private template preflight's exact `template-preflight:`,
// and ends at a colon or the line end; one per line, first appearances in order, at most three by default. No other
// `word:` prefix counts. Values in assignments, quotes or structured fields, the text after a code, hosts and
// addresses never take that position and stay in the private log.
const prefix = String.raw`(?:(?:Uncaught )?[A-Za-z]*Error(?: \[[A-Z0-9_]+\])?|error|ERROR|[Ff]atal|FATAL|[A-Z]+ FAILED|[\w-]+\.(?:sh|[cm]?js|ts)|template-preflight): `;
const code = new RegExp(String.raw`^(?:${prefix})*([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)(?=:|\r?$)`, "gmu");
const logged = /\berror codes: (none|[A-Z][A-Z0-9_]*(?:, [A-Z][A-Z0-9_]*){0,2})(?![\w,])/gu;

export function stepErrorCodes(output: string, limit = 3): string[] {
	const codes: string[] = [];
	for (const [, token] of output.matchAll(code)) {
		if (token!.length > 64 || codes.includes(token!)) continue;
		codes.push(token!);
		if (codes.length === limit) break;
	}
	return codes;
}

export function stepErrorCodesText(codes: readonly string[]): string {
	return "error codes: " + (codes.length ? codes.join(", ") : "none");
}

export function stepFailureText(codes: readonly string[], stageCode?: string): string {
	return stepErrorCodesText(codes) + (stageCode ? `; stage code: ${stageCode}` : "");
}

export function loggedStepErrorCodes(log: string): string[] | undefined {
	const last = [...log.matchAll(logged)].at(-1)?.[1];
	if (last === undefined) return undefined;
	return last === "none" ? [] : last.split(", ");
}
