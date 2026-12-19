import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [mode, root, ...args] = process.argv.slice(2);
const perturbation = process.env.BASELINE_TEST_CONFIRMATION_DRIFT;
const claimed = existsSync(join(root, "winner"));
if (mode === "gh") {
	const suffix = args.at(-1)?.split("repos/AgoraIO-Extensions/agent-infra/")[1];
	const endings = JSON.parse(readFileSync(join(root, "actions.json"), "utf8"));
	const queueChange = join(root, "queued-deploy.json");
	const queue = existsSync(queueChange)
		? JSON.parse(readFileSync(queueChange, "utf8"))
		: undefined;
	const listing = `actions/workflows/${queue?.workflow ?? "deploy-production"}.yml/runs?per_page=100`;
	if (suffix === listing && queue) {
		const { read, run } = queue;
		const counter = join(root, "production-queue-reads");
		const observed = existsSync(counter)
			? Number(readFileSync(counter, "utf8")) + 1
			: 1;
		writeFileSync(counter, String(observed));
		if (observed === read)
			endings[listing] = endings[listing].map((page) => ({
				...page,
				total_count: page.total_count + 1,
				workflow_runs: [...page.workflow_runs, run],
			}));
	}
	const supplemental = join(root, "changed-actions.json");
	if (claimed && existsSync(supplemental))
		Object.assign(endings, JSON.parse(readFileSync(supplemental, "utf8")));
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
const projectCounter = join(root, "post-claim-project-reads");
let postClaimReads = existsSync(projectCounter)
	? Number(readFileSync(projectCounter, "utf8"))
	: 0;
if (claimed && name === "GetClusterAuditProject") {
	postClaimReads += 1;
	writeFileSync(projectCounter, String(postClaimReads));
}
const responses = {
	DescribeClusterDetail: {
		cluster_id: audit.cluster,
		region_id: audit.region,
		created: "2026-12-01T00:00:00Z",
	},
	GetClusterAuditProject: {
		audit_enabled: true,
		sls_project_name:
			perturbation === "audit-split" && postClaimReads === 1
				? "different-ack-audit"
				: "protected-ack-audit",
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
	const { cliStagingFixture } = await import(
		"./production-baseline-staging-fixture.mjs"
	);
	const fixtureLog = join(root, "audit.jsonl");
	const added = existsSync(fixtureLog)
		? readFileSync(fixtureLog, "utf8").trim().split("\n").map(JSON.parse)
		: [];
	const visible =
		perturbation === "audit-vanished" && postClaimReads > 1
			? added.filter((event) => event.verb !== "patch")
			: added;
	const additional = join(root, "additional-audit.json");
	const injected =
		(perturbation === "job-uri-before" ||
			(perturbation === "job-uri-after" && claimed)) &&
		existsSync(additional)
			? JSON.parse(readFileSync(additional, "utf8"))
			: [];
	const data = [
		...audit.events,
		...cliStagingFixture(audit.events).events,
		...visible,
		...injected,
	];
	const offset = Number(args[args.indexOf("--offset") + 1]);
	const limit = Number(args[args.indexOf("--line") + 1]);
	const page = data.slice(offset, offset + limit);
	process.stdout.write(
		JSON.stringify({
			data: page,
			meta: { count: page.length, progress: "Complete" },
		}),
	);
} else {
	if (!responses[name]) process.exit(1);
	process.stdout.write(JSON.stringify(responses[name]));
}
