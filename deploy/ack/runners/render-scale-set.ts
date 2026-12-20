import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";

// Chart archive bytes from the pinned upstream ARC OCI manifest.
const chartChecksum = "233b3c53a7c5ebe91f24ca87736f4b76caf1ae2079482a1d036da828cbe247b1";
const label = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/u;
const imageByDigest = /^[a-z0-9][a-z0-9.:-]*(?:\/[a-z0-9._-]+)+@sha256:[a-f0-9]{64}$/u;

function render() {
	const { values } = parseArgs({
		options: {
			role: { type: "string" },
			release: { type: "string" },
			namespace: { type: "string" },
			chart: { type: "string" },
			values: { type: "string", multiple: true },
			"runner-image": { type: "string" },
			"ci-preflight": { type: "boolean" },
		},
	});
	const { role, release, namespace, chart } = values;
	if (role !== "deploy" && role !== "mirror" && role !== "ci") {
		throw new Error("provide --role deploy, mirror, or ci");
	}
	if (!release || !label.test(release) || !namespace || !label.test(namespace)) {
		throw new Error("provide --release and --namespace as DNS labels");
	}
	if (!chart || !values.values?.length) {
		throw new Error("provide a local --chart archive and at least one --values file");
	}
	const runnerImage = values["runner-image"];
	if (role === "deploy" ? !runnerImage || !imageByDigest.test(runnerImage) : runnerImage !== undefined) {
		throw new Error("provide a digest-pinned --runner-image for the deploy role only");
	}
	if (values["ci-preflight"] && role !== "ci") {
		throw new Error("--ci-preflight requires the ci role");
	}

	const archive = resolve(chart);
	const checksum = createHash("sha256").update(readFileSync(archive)).digest("hex");
	if (checksum !== chartChecksum) throw new Error("ARC chart archive checksum mismatch");

	const args = ["template", release, archive, "-n", namespace];
	for (const file of values.values) args.push("-f", resolve(file));
	if (role !== "ci") args.push("--set", `runnerScaleSetName=${release}`);
	if (runnerImage) args.push("--set-string", `template.spec.containers[0].image=${runnerImage}`);
	if (values["ci-preflight"]) args.push("--show-only", "templates/autoscalingrunnerset.yaml");
	const result = spawnSync("helm", args, { stdio: ["ignore", "inherit", "inherit"], timeout: 60_000 });
	if (result.error) throw new Error("could not render the ARC scale set with Helm");
	process.exitCode = result.status ?? 1;
}

try {
	render();
} catch (error: unknown) {
	console.error(error instanceof Error ? error.message : "ARC scale set render failed");
	process.exitCode = 1;
}
