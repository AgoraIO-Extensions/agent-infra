import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";

async function main() {
	const [port = "3000", ...extra] = process.argv.slice(2);
	if (extra.length || !/^[1-9][0-9]{0,4}$/.test(port) || Number(port) > 65535) {
		throw new Error(
			"Usage: node scripts/orca-vm/verify.mjs [loopback API port]",
		);
	}
	// biome-ignore lint/suspicious/noUndeclaredEnvVars: invoked directly in the workspace container
	const database = process.env.PLATFORM_DATABASE_URL;
	if (database !== "postgresql://agent_infra@postgres:5432/agent_infra") {
		throw new Error("Run verification inside the Orca development container");
	}
	const base = `http://127.0.0.1:${port}`;
	async function read(path) {
		const response = await fetch(`${base}${path}`, {
			redirect: "error",
			signal: AbortSignal.timeout(5000),
		});
		if (response.status !== 200) {
			throw new Error(`${path} returned HTTP ${response.status}`);
		}
		return response.json();
	}

	const health = await read("/healthz");
	assert.ok(
		health?.service === "platform-api" && health.status === "ok",
		"Platform API health check failed",
	);

	const session = await read("/api/v1/session");
	assert.ok(
		session?.schemaVersion === 1 &&
			session.user?.userId === "local-topology-admin" &&
			session.user.displayName === "Local Topology Admin" &&
			Array.isArray(session.user.roles) &&
			session.user.roles.length === 2 &&
			session.user.roles.includes("employee") &&
			session.user.roles.includes("system_admin"),
		"Platform API session identity does not match the local topology fixture",
	);

	const audit = await read("/api/v1/admin/audit");
	assert.ok(
		Array.isArray(audit?.items) &&
			(audit.nextCursor === null || typeof audit.nextCursor === "string"),
		"Platform API audit response is invalid",
	);

	const query = spawnSync(
		"psql",
		[
			"--no-psqlrc",
			"--no-password",
			"--tuples-only",
			"--no-align",
			"--set",
			"ON_ERROR_STOP=1",
			"--dbname",
			database,
			"--command",
			"SELECT to_regclass('platform.audit_events') IS NOT NULL",
		],
		{
			encoding: "utf8",
			env: { ...process.env, PGCONNECT_TIMEOUT: "5" },
			timeout: 10000,
		},
	);
	if (query.status !== 0) {
		throw new Error("Could not query workspace PostgreSQL");
	}
	assert.ok(query.stdout.trim() === "t", "PostgreSQL migration check failed");
	console.log("Workspace integration checks passed");
}

main().catch((error) => {
	console.error(`Orca workspace verification: ${error.message}`);
	process.exitCode = 1;
});
