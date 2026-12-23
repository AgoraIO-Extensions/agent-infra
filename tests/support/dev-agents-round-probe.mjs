// Preload in isolated CLI processes only. Observe the real read-only SQL and
// keep evidence of a rejected command even when a reader catches its error.
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { appendFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { Socket } from "node:net";
import { join } from "node:path";
import { StatementSync } from "node:sqlite";
import { UUID } from "../../scripts/dev-agents/state.mjs";

const { LAB, ROLE, CLOCK, SCAN, PROBE } = process.env;
assert.ok(LAB && ROLE && SCAN && Number.isSafeInteger(Number(CLOCK)));
Date.now = () => Number(CLOCK);

export function record(key, fields = {}) {
	appendFileSync(
		join(LAB, "trace"),
		`${JSON.stringify({
			scan: SCAN,
			role: ROLE,
			pid: process.pid,
			key,
			...fields,
		})}\n`,
	);
}

Socket.prototype.connect = () => {
	record("unexpected", { cause: "network" });
	throw new Error("no network");
};
globalThis.fetch = Socket.prototype.connect;
for (const name of ["all", "get", "iterate"]) {
	const query = StatementSync.prototype[name];
	StatementSync.prototype[name] = function (...values) {
		if (/\bFROM\s+agent_session_records\b/i.test(this.sourceSQL)) {
			const ids = values.flatMap((value) =>
				typeof value === "string" && value.startsWith("[")
					? JSON.parse(value)
					: value,
			);
			if (!ids.every((id) => UUID.test(id)))
				record("unexpected", { cause: "invalid binding id" });
			record(`sql:${PROBE ?? "local"}`, { ids });
		}
		return query.apply(this, values);
	};
}

const execute = childProcess.execFileSync;
childProcess.execFileSync = (bin, argv, options) => {
	if (
		!["git", "gh", "orca", "ssh"].includes(bin) ||
		!Number.isSafeInteger(options?.timeout) ||
		options.timeout <= 0 ||
		(!PROBE &&
			(!Number.isSafeInteger(options.maxBuffer) || options.maxBuffer <= 0)) ||
		(bin === "ssh"
			? typeof options.input !== "string"
			: options.input !== undefined)
	) {
		record("unexpected", { cause: "executor contract" });
		throw new Error("unapproved process");
	}
	try {
		return execute(bin, argv, options);
	} catch (error) {
		if (error.code === "ERR_OUT_OF_RANGE")
			record("exec-rejected", {
				bin,
				code: error.code,
				maxBuffer: typeof options.maxBuffer,
			});
		throw error;
	}
};
syncBuiltinESMExports();
