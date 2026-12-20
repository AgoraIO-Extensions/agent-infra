import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { parseArgs } from "node:util";

import { imageByDigest, scaleSetOptions, verifyScaleSetArchive } from "./scale-set-contract.ts";

const label = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/u;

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
	verifyScaleSetArchive(archive);

	const args = ["template", release, archive, "-n", namespace];
	for (const file of values.values) args.push("-f", resolve(file));
	args.push(...scaleSetOptions(role, release, runnerImage, values["ci-preflight"]));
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
