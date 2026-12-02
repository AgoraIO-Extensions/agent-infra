import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createStandardBrowserReleaseAdmission } from "../../apps/platform-worker/src/browser-release-admission.ts";
import { browserConformanceRelease } from "../../packages/platform-core/dist/index.mjs";

/** An application has no employee session. Only the deployed Worker's existing general adoption applies. */
export async function readReportAdmission(
	job: any,
	profile: any,
	kube: (args: string[]) => string,
) {
	assert(
		profile.subjectId === undefined && profile.roleModuleFile === undefined,
		"REPORT_APPLICATION_SCOPE_REQUIRED",
	);
	const get = (...args: string[]) =>
		JSON.parse(kube(["get", ...args, "-o", "json"]));
	const selector =
		"app.kubernetes.io/name=agent-infra,app.kubernetes.io/component=platform-worker";
	const deployments = get("deployments", "-l", selector).items.filter(
		(item: any) =>
			item.metadata.namespace === job.namespace &&
			!item.metadata.deletionTimestamp &&
			item.status.readyReplicas > 0,
	);
	assert.equal(deployments.length, 1, "REPORT_WORKER_TARGET_UNCONFIRMED");
	const [deployment] = deployments;
	const sets = get("replicasets", "-l", selector).items.filter((item: any) =>
		item.metadata.ownerReferences?.some(
			(ref: any) =>
				ref.controller === true &&
				ref.kind === "Deployment" &&
				ref.uid === deployment.metadata.uid,
		),
	);
	const pods = get("pods", "-l", selector).items.filter(
		(item: any) =>
			!item.metadata.deletionTimestamp &&
			item.status?.containerStatuses?.some(
				(c: any) => c.name === "platform-worker" && c.ready,
			) &&
			item.metadata.ownerReferences?.some(
				(ref: any) =>
					ref.controller === true &&
					ref.kind === "ReplicaSet" &&
					sets.some((rs: any) => rs.metadata.uid === ref.uid),
			),
	);
	assert.equal(pods.length, 1, "REPORT_WORKER_TARGET_UNCONFIRMED");
	const [pod] = pods;
	const worker = pod.spec.containers.find(
		(c: any) => c.name === "platform-worker",
	);
	assert(
		worker &&
			worker.image ===
				deployment.spec.template.spec.containers.find(
					(c: any) => c.name === "platform-worker",
				)?.image,
		"REPORT_WORKER_TARGET_UNCONFIRMED",
	);
	const mount = worker.volumeMounts.find(
		(m: any) =>
			m.name === "worker-configuration" &&
			// The ACK chart mounts the Worker configuration Secret here for all Worker pods.
			m.mountPath === "/var/run/agent-infra/deployment" &&
			m.readOnly === true &&
			!m.subPath,
	);
	assert(mount, "REPORT_WORKER_ROLE_UNCONFIRMED");
	const names = [
		"browser-deployment-release.json",
		"browser-conformance-adoption.json",
		"browser-conformance-receipt.json",
	];
	const read = `const fs=require('node:fs');const names=${JSON.stringify(names)};const out={};for(const name of names){try{const bytes=fs.readFileSync('/var/run/agent-infra/deployment/'+name);if(bytes.length>1048576)process.exit(1);out[name]=bytes.toString('base64');}catch(e){if(e.code!=='ENOENT')throw e;}}process.stdout.write(JSON.stringify(out));`;
	const files = JSON.parse(
		kube([
			"exec",
			pod.metadata.name,
			"-c",
			"platform-worker",
			"--",
			"node",
			"-e",
			read,
		]),
	);
	assert(
		get("pod", pod.metadata.name).metadata.uid === pod.metadata.uid,
		"REPORT_WORKER_TARGET_DRIFT",
	);
	assert(
		names.every((name) => typeof files[name] === "string"),
		"REPORT_APPLICATION_RELEASE_UNAVAILABLE",
	);
	const release = browserConformanceRelease(
		JSON.parse(Buffer.from(files[names[0]], "base64").toString("utf8")),
		job.sourceCommit,
	);
	assert(
		release.imageDigests[job.templateId] === job.imageDigest,
		"REPORT_RELEASE_IMAGE_MISMATCH",
	);
	const directory = await mkdtemp(join(tmpdir(), "sdk-report-admission-"));
	try {
		for (const name of names)
			await writeFile(
				join(directory, name),
				Buffer.from(files[name], "base64"),
				{ mode: 0o600, flag: "wx" },
			);
		const admission = createStandardBrowserReleaseAdmission(
			pathToFileURL(join(directory, "worker.mjs")).href,
			job.namespace,
		);
		const result = await admission({
			templateId: job.templateId,
			imageDigest: job.imageDigest,
			browserDeclaration: profile.browserDeclaration,
			modelBinding: profile.modelBinding,
		});
		assert(
			result.validUntil > Date.now() && result.candidateUserId === undefined,
			"REPORT_APPLICATION_RELEASE_UNAVAILABLE",
		);
		return result;
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
}
