import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { reviewedTransport } from "./p3-reviewed-preflight.mjs";

const runner = process.argv[1]?.endsWith(
	"/template-model-preflight-runner.mts",
);
if (runner || process.argv[1]?.endsWith("/template-model-preflight.mjs")) {
	const job = JSON.parse(readFileSync(process.argv[2]));
	const root = dirname(dirname(job.grantPrivateKeyFile));
	// Install the synthetic business and Kubernetes endpoints first. The
	// transport wraps those endpoints and debits the same ledger as Apply.
	await import("./p3-initial-results.mjs");
	const scene = JSON.parse(readFileSync(join(root, "scene")));
	reviewedTransport(root, runner ? "runner" : "outer", scene);
}
