// The original owner launches this entry with its evidence channel inherited.
// It never tries the fixed-directory commands after an unsuccessful query.
import assert from "node:assert/strict";
import { fstatSync } from "node:fs";
import { uuid } from "./pilot-control.ts";

export type InitialAction = "pool" | "prepare" | "inspect" | "create" | "verify" | "reconcile" | "readback";
export type InitialRequest = {action: InitialAction; change: string; slot?: string};

export function initialCaller() {
	assert(process.platform==="darwin" && process.arch==="arm64" && process.versions.node.startsWith("24.") &&
		process.getuid?.() && process.getuid()===process.geteuid?.() && !process.execArgv.length && fstatSync(3).isSocket());
	assert(!Object.keys(process.env).some(name=>/^(?:NODE_|DYLD_|LD_|PILOT_|GH_|GITHUB_|KUBE|HTTPS?_PROXY$|ALL_PROXY$|SSL_CERT_)/iu.test(name)));
}

if (import.meta.main) {
	try {
		initialCaller();
		const [action, change, slot] = process.argv.slice(2);
		assert(action && ["pool","prepare","inspect","create","verify","reconcile","readback"].includes(action) &&
			change && uuid.test(change) && process.argv.length===(action==="create"?5:4) &&
			(action!=="create" || (slot && /^[a-z]+\.[a-z0-9-]+$/u.test(slot))));
		if(["pool","prepare","readback"].includes(action))assert(!process.env.AGENT_INFRA_KUBECONFIG);
		const { runInitialCommand } = await import("./pilot-initial-source.ts");
		console.info(await runInitialCommand({action:action as InitialAction,change,...(slot && {slot})}));
	} catch (error) {
		const result = error instanceof Error ? error.message : "";
		console.error(["PILOT_INITIAL_TOOL_UNAVAILABLE","PILOT_INITIAL_PERMISSION_DENIED",
			"PILOT_INITIAL_RESULT_UNKNOWN","PILOT_INITIAL_PROPOSAL_UNKNOWN","PILOT_INITIAL_QUERY_UNCONFIRMED",
			"PILOT_INITIAL_UNCONFIRMED"].includes(result) ? result : "PILOT_INITIAL_AUTHORITY_UNAVAILABLE");
		process.exitCode=1;
	}
}
