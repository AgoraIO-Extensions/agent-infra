import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { stringify } from "yaml";

import { verifyScaleSetArchive } from "../runners/scale-set-contract.ts";
import {
	containerSecurity,
	eciPlacement,
	hookAccount,
	hookConfigMap,
	hookTemplatePath,
	noImageCache,
	podSecurity,
	reviewBoundary,
} from "./boundary.ts";
import { applyReviewCacheSelection, type ReviewRunnerConfig, reviewRunnerConfig } from "./config.ts";
import { verifyReviewCaches } from "./image-cache.ts";

const controllerChartChecksum =
	"248807b8ff55fd1a5cc7bb5250558092a162637cfb875ba041eddeeaa51cd747";
const controllerVersion = "0.15.1";
const controllerAccount = "review-controller";

function controllerValues(config: ReviewRunnerConfig) {
	const [repository, digest] = config.controllerImage.split("@");
	return {
		serviceAccount: { name: controllerAccount },
		flags: { watchSingleNamespace: config.registration },
		image: { repository, tag: `${controllerVersion}@${digest}` },
		podSecurityContext: podSecurity,
		podAnnotations: noImageCache,
		...eciPlacement,
		securityContext: containerSecurity,
	};
}

function scaleSetValues(config: ReviewRunnerConfig) {
	return {
		githubConfigUrl: `https://github.com/${config.githubOrganization}`,
		githubConfigSecret: config.registrationSecretName,
		runnerGroup: config.name,
		runnerScaleSetName: config.name,
		minRunners: 0,
		maxRunners: 2,
		controllerServiceAccount: {
			namespace: config.registration,
			name: controllerAccount,
		},
		listenerTemplate: {
			metadata: { annotations: noImageCache },
			spec: {
				...eciPlacement,
				// Match the two NoExecute tolerations ECI retains when ARC compares Pod specs.
				tolerations: [
					...eciPlacement.tolerations,
					{
						key: "node.kubernetes.io/not-ready",
						operator: "Exists",
						effect: "NoExecute",
					},
					{
						key: "node.kubernetes.io/unreachable",
						operator: "Exists",
						effect: "NoExecute",
					},
				],
				securityContext: podSecurity,
				containers: [{ name: "listener", securityContext: containerSecurity }],
			},
		},
		containerMode: { type: "kubernetes-novolume" },
		template: {
			metadata: { annotations: noImageCache },
			spec: {
				...eciPlacement,
				serviceAccountName: hookAccount,
				automountServiceAccountToken: true,
				enableServiceLinks: false,
				volumes: [
					{ name: "review-hook-template", configMap: { name: hookConfigMap } },
				],
				securityContext: { ...podSecurity, runAsUser: 1001, runAsGroup: 1001 },
				containers: [
					{
						name: "runner",
						image: config.runnerImage,
						command: ["/home/runner/run.sh"],
						securityContext: containerSecurity,
						volumeMounts: [
							{
								name: "review-hook-template",
								mountPath: "/etc/review-hooks",
								readOnly: true,
							},
						],
						env: [
							{
								name: "ACTIONS_RUNNER_KUBERNETES_NAMESPACE",
								value: config.jobs,
							},
							{
								name: "ACTIONS_RUNNER_CONTAINER_HOOK_TEMPLATE",
								value: hookTemplatePath,
							},
						],
					},
				],
			},
		},
	};
}

function helmTemplate(
	release: string,
	archive: string,
	namespace: string,
	values: object,
) {
	const result = spawnSync(
		"helm",
		[
			"template",
			release,
			archive,
			"--namespace",
			namespace,
			"--skip-crds",
			"-f",
			"-",
		],
		{ input: JSON.stringify(values), encoding: "utf8", timeout: 30_000 },
	);
	if (result.status !== 0 || !result.stdout?.trim()) {
		throw new Error("could not render the pinned ARC chart with Helm");
	}
	return result.stdout;
}

function render() {
	const { values } = parseArgs({
		options: {
			config: { type: "string" },
			"controller-chart": { type: "string" },
			"scale-set-chart": { type: "string" },
			"cache-kubeconfig": { type: "string" },
			"cache-selection": { type: "string" },
		},
	});
	const {
		config: path,
		"controller-chart": controllerChart,
		"scale-set-chart": scaleSetChart,
	} = values;
	if (!path || !controllerChart || !scaleSetChart) {
		throw new Error(
			"provide --config, --controller-chart and --scale-set-chart",
		);
	}
	let config = reviewRunnerConfig(JSON.parse(readFileSync(path, "utf8")));
	if (values["cache-selection"]) {
		config = applyReviewCacheSelection(config, JSON.parse(readFileSync(values["cache-selection"], "utf8")));
	}
	const caches = verifyReviewCaches(config, values["cache-kubeconfig"]);
	const controller = resolve(controllerChart);
	const scaleSet = resolve(scaleSetChart);
	const sha = createHash("sha256")
		.update(readFileSync(controller))
		.digest("hex");
	if (sha !== controllerChartChecksum)
		throw new Error("ARC controller chart archive checksum mismatch");
	verifyScaleSetArchive(scaleSet);
	const manager = helmTemplate(
		`${config.name}-controller`,
		controller,
		config.registration,
		controllerValues(config),
	);
	const runners = helmTemplate(
		config.name,
		scaleSet,
		config.registration,
		scaleSetValues(config),
	);
	const rendered = reviewBoundary(config, caches)
		.map((document) => `---\n${stringify(document)}`)
		.join("");
	process.stdout.write(rendered + manager + runners);
}

try {
	render();
} catch (error: unknown) {
	// JSON parse errors can contain fields from the private config.
	console.error(
		error instanceof SyntaxError
			? "review runner configuration must be JSON"
			: error instanceof Error
				? error.message
				: "review runner render failed",
	);
	process.exitCode = 1;
}
