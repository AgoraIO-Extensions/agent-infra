// The original owner launches this entry with its evidence channel inherited.
// It never tries the fixed-directory commands after an unsuccessful query.
import assert from "node:assert/strict";
import { fstatSync } from "node:fs";

export type InitialAction = "pool" | "prepare" | "inspect" | "create" | "verify" | "reconcile" | "readback";
export type InitialRequest = {action: InitialAction; change: string; slot?: string};

function initialRuntime() {
	assert(process.platform==="darwin" && process.arch==="arm64" && process.versions.node.startsWith("24.") &&
		process.getuid?.() && process.getuid()===process.geteuid?.() && !process.execArgv.length);
	assert(!Object.keys(process.env).some(name=>/^(?:NODE_|DYLD_|LD_|PILOT_|GH_|GITHUB_|KUBE|HTTPS?_PROXY$|ALL_PROXY$|SSL_CERT_)/iu.test(name)));
}

export function initialCaller() {
	initialRuntime();
	assert(fstatSync(3).isSocket());
}

if (import.meta.main && process.argv[2]==="check") {
	try {
		initialRuntime();
		assert(process.argv.length===3 && !Object.keys(process.env).some(name=>/^AGENT_INFRA_/iu.test(name)));
		const { initialCheck }=await import("./pilot-initial-check.ts");
		console.info(JSON.stringify(initialCheck()));
		process.exitCode=2;
	} catch {
		console.error("PILOT_INITIAL_CHECK_UNAVAILABLE");
		process.exitCode=1;
	}
} else if (import.meta.main) {
	try {
		initialCaller();
		const { uuid }=await import("./pilot-control.ts");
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
