import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const cli = fileURLToPath(new URL("./verify.mjs", import.meta.url));

test("workspace verification accepts additive health fields and checks session, audit and migrated PostgreSQL", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "orca-verify-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const bin = join(dir, "bin");
	mkdirSync(bin);
	writeFileSync(
		join(bin, "psql"),
		`#!/bin/sh
case "$*" in
	*"--dbname postgresql://agent_infra@postgres:5432/agent_infra"*) ;;
	*) exit 2;;
esac
case "$*" in
	*"SELECT to_regclass('platform.audit_events') IS NOT NULL"*) printf '%s\\n' "$FIXTURE_SCHEMA_PRESENT";;
	*) exit 2;;
esac
`,
		{ mode: 0o755 },
	);
	const responses = {
		"/healthz": {
			service: "platform-api",
			status: "ok",
			observability: { status: "ready" },
		},
		"/api/v1/session": {
			schemaVersion: 1,
			user: {
				userId: "local-topology-admin",
				displayName: "Local Topology Admin",
				roles: ["employee", "system_admin"],
			},
		},
		"/api/v1/admin/audit": { items: [], nextCursor: null },
	};
	const server = createServer(({ url }, res) => {
		res.writeHead(url in responses ? 200 : 404, {
			"Content-Type": "application/json",
		});
		res.end(JSON.stringify(responses[url] ?? {}));
	});
	server.listen(0, "127.0.0.1");
	t.after(() => server.close());
	await once(server, "listening");
	const verify = (schema = "t") =>
		run(process.execPath, [cli, String(server.address().port)], {
			env: {
				...process.env,
				PATH: `${bin}:${process.env.PATH}`,
				PLATFORM_DATABASE_URL:
					"postgresql://agent_infra@postgres:5432/agent_infra",
				FIXTURE_SCHEMA_PRESENT: schema,
			},
		});
	assert.match((await verify()).stdout, /Workspace integration checks passed/);
	await assert.rejects(verify("f"), /PostgreSQL migration/);
	const audit = responses["/api/v1/admin/audit"];
	delete responses["/api/v1/admin/audit"];
	await assert.rejects(verify(), /admin\/audit returned HTTP 404/);
	responses["/api/v1/admin/audit"] = audit;
	responses["/api/v1/session"].user.roles = ["employee"];
	await assert.rejects(verify(), /session identity/);
	responses["/api/v1/session"].user.roles = ["employee", "system_admin"];
	responses["/healthz"].status = "degraded";
	await assert.rejects(verify(), /Platform API health/);
});
