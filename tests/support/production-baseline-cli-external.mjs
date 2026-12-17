import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const [mode, root, ...args] = process.argv.slice(2);
if (mode === "gh") {
	const suffix = args.at(-1)?.split("repos/AgoraIO-Extensions/agent-infra/")[1];
	const endings = JSON.parse(readFileSync(join(root, "actions.json"), "utf8"));
	const binary = /^actions\/artifacts\/(\d+)\/zip$/u.exec(suffix ?? "");
	if (binary) {
		const path = join(root, "archives", binary[1] + ".zip");
		if (existsSync(path)) {
			process.stdout.write(readFileSync(path));
			process.exit(0);
		}
	}
	if (Object.hasOwn(endings, suffix)) {
		const value = endings[suffix];
		process.stdout.write(
			typeof value === "string" ? value : JSON.stringify(value),
		);
		process.exit(0);
	}
	const result = spawnSync(join(root, "..", "bin", "gh-normal"), args, {
		stdio: "inherit",
	});
	process.exit(result.status ?? 1);
}
if (mode !== "aliyun") process.exit(1);
const audit = JSON.parse(readFileSync(join(root, "cloud-audit.json"), "utf8"));
const name = args[1];
const responses = {
	DescribeClusterDetail: {
		cluster_id: audit.cluster,
		region_id: audit.region,
		created: "2026-12-01T00:00:00Z",
	},
	GetClusterAuditProject: {
		audit_enabled: true,
		sls_project_name: "protected-ack-audit",
	},
	LookupEvents: { RequestId: "management-query", Events: [] },
	"get-log-store": {
		logstoreName: `audit-${audit.cluster}`,
		createTime: 1760000000,
		lastModifyTime: 1760000000,
		ttl: 30,
	},
};
if (name === "get-logs-v2") {
	const fixtureLog = join(root, "audit.jsonl");
	const added = existsSync(fixtureLog)
		? readFileSync(fixtureLog, "utf8").trim().split("\n").map(JSON.parse)
		: [];
	const data = [...audit.events, ...added];
	process.stdout.write(
		JSON.stringify({
			data,
			meta: { count: data.length, progress: "Complete" },
		}),
	);
} else {
	if (!responses[name]) process.exit(1);
	process.stdout.write(JSON.stringify(responses[name]));
}
