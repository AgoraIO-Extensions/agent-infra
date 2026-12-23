import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { assertSourceOnMain, planFromPublication, validatePublicationRun } from "../release/image-mirror.ts";
import { previewArtifactReader } from "../release/preview-artifact.ts";
import { requiredPublishedImages } from "./production-render-values.ts";

const sha = /^[a-f0-9]{40}$/u;
type Reader = Pick<ReturnType<typeof previewArtifactReader>, "json" | "read">;

// Use the same child manifests as Mirror images. Neither a mutable Registry tag nor
// an index digest is a runtime image, even for a single-platform index.
export function resolvePilotRelease(tag: string, main: string, reader: Reader) {
	return resolvePilotPublication(tag,main,reader).release;
}

export function resolvePilotPublication(tag:string, main:string, reader:Reader) {
	assert(/^v\d+\.\d+\.\d+(?:[-.][A-Za-z0-9.-]+)?$/u.test(tag) && tag.length <= 115 && sha.test(main), "PILOT_TAG_INVALID");
	const ref = reader.json(`git/ref/tags/${tag}`);
	assert(ref.ref === `refs/tags/${tag}`, "PILOT_TAG_INVALID");
	let object = ref.object;
	for (let depth = 0; object?.type === "tag" && depth < 5; depth++) {
		assert(sha.test(object.sha), "PILOT_TAG_INVALID");
		object = reader.json(`git/tags/${object.sha}`).object;
	}
	assert(object?.type === "commit" && sha.test(object.sha), "PILOT_TAG_INVALID");
	const sourceSha: string = object.sha;
	assertSourceOnMain(reader.json(`compare/${sourceSha}...${main}`));
	const { workflow_runs: runs, total_count } = reader.json(`actions/workflows/publish-images.yml/runs?branch=${tag}&event=push&status=success&per_page=100`);
	assert(Array.isArray(runs) && total_count === runs.length, "PILOT_PUBLICATION_INCOMPLETE");
	const matching = runs.filter((row: { head_sha: string; head_branch: string }) => row.head_sha === sourceSha && row.head_branch === tag);
	assert(matching.length === 1, "PILOT_PUBLICATION_AMBIGUOUS");
	const [run] = matching;
	assert(run?.event === "push" && Number.isSafeInteger(run.id) && run.id > 0 &&
		Number.isSafeInteger(run.run_attempt) && run.run_attempt > 0 &&
		validatePublicationRun(run, String(run.id), String(run.run_attempt)) === sourceSha, "PILOT_PUBLICATION_MISSING");

	function indexes(stem: string) {
		const text = reader.read(run.id, `${stem}-${sourceSha}-${run.run_attempt}`, `${stem}.jsonl`);
		assert(text, "PILOT_INDEX_MISSING");
		for (const line of text.trim().split("\n")) {
			const row = JSON.parse(line);
			if (row.sourceTag) {
				assert(row.sourceTag === tag, "PILOT_INDEX_TAG_MISMATCH");
				continue;
			}
			assert(row.reference?.split(":")[1] === tag && row.reference.split(":").length === 2, "PILOT_INDEX_TAG_MISMATCH");
			assert(row.platformDigests?.["linux/amd64"] !== row.indexDigest, "PILOT_INDEX_NOT_A_MANIFEST");
		}
		return text;
	}
	const plan = planFromPublication(indexes("published-indexes"), indexes("published-platform-indexes"), sourceSha);
	assert(plan.status === "planned", "PILOT_PUBLICATION_MISSING");
	const manifests = Object.fromEntries(Object.entries(requiredPublishedImages).map(([name, roles]) => [name, {
		schemaVersion: 1, commitSha: sourceSha, platform: "linux/amd64",
		images: Object.fromEntries(Object.entries(roles).map(([role, imageName]) => {
			const image = plan.images.find(item => item.name === imageName);
			assert(image, "PILOT_IMAGE_MISSING");
			return [role, { repository: image.source.split("@")[0]!, digest: image.digest }];
		})),
	}]));
	return {images:plan.images,release:{ version: tag, source: { repository: "AgoraIO-Extensions/agent-infra", sha: sourceSha,
		releaseRun: run.id as number, attempt: run.run_attempt as number }, manifests }};
}

export type PilotRelease = ReturnType<typeof resolvePilotRelease>;

// Resolve the numeric job in this specific attempt. The generic jobs view can
// include results inherited from an earlier attempt.
export function pilotJob(env: NodeJS.ProcessEnv, reader: Pick<Reader, "json">) {
	const { GITHUB_RUN_ID: run, GITHUB_RUN_ATTEMPT: attempt, GITHUB_SHA: head } = env;
	assert(run && attempt && head && /^[1-9]\d*$/u.test(run) && /^[1-9]\d*$/u.test(attempt) && sha.test(head));
	const { total_count, jobs } = reader.json("actions/runs/" + run + "/attempts/" + attempt + "/jobs?per_page=100");
	assert(total_count === 1 && Array.isArray(jobs) && jobs.length === 1);
	const [job] = jobs;
	assert(job.name === "deploy" && job.status === "in_progress" && job.head_sha === head &&
		String(job.run_id) === run && String(job.run_attempt) === attempt &&
		Number.isSafeInteger(job.id) && job.id > 0);
	return String(job.id);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	try {
		const env = process.env;
		const reader = previewArtifactReader(env, env.GH_TOKEN);
		const job = pilotJob(env, reader);
		const release = resolvePilotRelease(env.PILOT_TAG ?? "", env.GITHUB_SHA ?? "", reader);
		const text = JSON.stringify(release);
		const digest = createHash("sha256").update(text).digest("hex");
		writeFileSync(join(env.RUNNER_TEMP!, "pilot-release.json"), text, { flag: "wx", mode: 0o600 });
		appendFileSync(env.GITHUB_OUTPUT!, "sha=" + release.source.sha + "\njob=" + job + "\npublication=" + digest + "\n");
		console.info("PILOT_RELEASE_VERIFIED");
	} catch {
		console.error("PILOT_RELEASE_INVALID");
		process.exitCode = 1;
	}
}
