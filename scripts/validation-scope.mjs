import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { imageNames } from "../deploy/release/image-manifest.mjs";

const root = resolve(import.meta.dirname, "..");
const require = createRequire(import.meta.url);
const gates = [
	"CI",
	"PR Gate",
	"Issue Gate",
	"secret scan",
	"PR-Agent",
	"conversation resolution",
];

function complete(files, fullReason) {
	return {
		files,
		fullReason,
		gates,
		impact: {
			source: true,
			web: true,
			runtime: true,
			workload: true,
			images: imageNames,
			markdown: true,
			tests: [],
		},
	};
}

function gitPaths(args) {
	return execFileSync("git", [...args, "-z"], {
		cwd: root,
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
		timeout: 30_000,
	})
		.split("\0")
		.filter(Boolean);
}

function changedFiles(base, head, local) {
	// Renames must include the removed path. A move to docs cannot hide a
	// change to a build input. Never split filenames on whitespace.
	const diff = ["diff", "--no-renames", "--name-only"];
	const paths = gitPaths([...diff, `${base}...${head}`]);
	if (local)
		paths.push(
			...gitPaths(diff),
			...gitPaths([...diff, "--cached"]),
			...gitPaths(["ls-files", "--others", "--exclude-standard"]),
		);
	return [...new Set(paths)];
}

export function validationScope({
	files,
	event = "local",
	base = "origin/main",
	head = "HEAD",
	...options
} = {}) {
	if (event === "push") return complete([], "main push");
	if (event !== "local" && event !== "pull_request")
		return complete([], "unknown event");
	let paths;
	try {
		if (
			event === "pull_request" &&
			![base, head].every((sha) => /^[a-f0-9]{40}$/.test(sha))
		) {
			return complete([], "invalid diff inputs");
		}
		paths = files ?? changedFiles(base, head, event === "local");
	} catch {
		return complete([], "Git diff failed");
	}
	if (!paths.length) return complete(paths, "no changed paths");
	let stage = "load";
	try {
		// Keep loading inside the fallback boundary, including syntax/import errors.
		const { classifyChanges } = require("./validation-impact.mjs");
		stage = "execution";
		const result = classifyChanges(paths, options);
		if (result.fullReason) return complete(paths, result.fullReason);
		const { impact, docsOnly } = result;
		if (
			typeof docsOnly !== "boolean" ||
			![
				impact.source,
				impact.web,
				impact.runtime,
				impact.workload,
				impact.markdown,
			].every((value) => typeof value === "boolean") ||
			!Array.isArray(impact.images) ||
			!impact.images.every((name) => imageNames.includes(name)) ||
			!Array.isArray(impact.tests) ||
			!impact.tests.every((file) => /^tests\/[\w.-]+\.test\.mjs$/.test(file))
		)
			return complete(paths, "invalid classifier result");
		// Keep the classifier's diagnostics in CI. Only local preflight narrows checks.
		if (event === "pull_request") return complete(paths, "pull request");
		return { files: paths, gates, impact, docsOnly };
	} catch {
		return complete(paths, `impact classifier ${stage} failed`);
	}
}

if (resolve(process.argv[1] ?? "") === fileURLToPath(import.meta.url)) {
	const env = process.env;
	const { impact, fullReason } = validationScope({
		event: env.EVENT_NAME ?? "unknown",
		base: env.BASE_SHA,
		head: env.HEAD_SHA,
	});
	const outputs = {
		...impact,
		images: impact.images.join(","),
		tests: impact.tests.join(" "),
	};
	const summary = fullReason
		? `Running full validation — ${fullReason}.`
		: `Affected checks: source=${impact.source}, web=${impact.web}, runtime=${impact.runtime}, workload=${impact.workload}, markdown=${impact.markdown}, delivery tests=${impact.tests.length}.`;
	if (
		fullReason &&
		!["pull request", "main push", "global input"].includes(fullReason)
	)
		console.log(
			`::warning::Unable to classify changed paths; running full validation (${fullReason}).`,
		);
	appendFileSync(env.GITHUB_STEP_SUMMARY, `${summary}\n`);
	appendFileSync(
		env.GITHUB_OUTPUT,
		Object.entries(outputs)
			.map(([name, value]) => `${name}=${value}\n`)
			.join(""),
	);
}
