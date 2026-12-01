import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { piCompanionImage } from "../../apps/platform-worker/src/pi-pod.ts";

/** Both observations are kubectl get pod/<name>,pvc/<name> -o json from this run. */
export function verifyTemplateReportRestart(before, after, expected) {
	const reject = "REPORT_RUNTIME_RESTART_UNCONFIRMED";
	const { templateId, sourceCommit, imageReference, podUid, pvcUid } = expected;
	assert(
		["claude", "opencode"].includes(templateId) &&
			/^[a-f0-9]{40}$/.test(sourceCommit) &&
			/@sha256:[a-f0-9]{64}$/.test(imageReference) &&
			podUid &&
			pvcUid,
		reject,
	);
	const digest = imageReference.split("@").at(-1);
	const companion = piCompanionImage(imageReference, templateId);
	function snapshot(list) {
		assert(list.kind === "List" && list.items.length === 2, reject);
		const pod = list.items.find((item) => item.kind === "Pod");
		const pvc = list.items.find(
			(item) => item.kind === "PersistentVolumeClaim",
		);
		assert(
			pod?.metadata.uid === podUid && pvc?.metadata.uid === pvcUid,
			reject,
		);
		assert(
			pod.metadata.namespace === pvc.metadata.namespace &&
				!pod.metadata.deletionTimestamp &&
				!pvc.metadata.deletionTimestamp,
			reject,
		);
		assert(
			pod.metadata.labels?.["agent-infra.validation-source"] === sourceCommit &&
				pod.metadata.labels?.["agent-infra.validation-owner"] &&
				pod.metadata.labels["agent-infra.validation-owner"] ===
					pvc.metadata.labels?.["agent-infra.validation-owner"],
			reject,
		);
		assert(
			pvc.status.phase === "Bound" &&
				pvc.spec.volumeName &&
				pod.status.phase === "Running" &&
				pod.spec.restartPolicy === "Always",
			reject,
		);
		const [host, sdk] = pod.spec.containers;
		assert(
			pod.spec.containers.length === 2 &&
				host.name === "runtime" &&
				host.image === imageReference &&
				!host.command &&
				!host.args,
			reject,
		);
		assert(
			sdk.name === companion.name && sdk.image === imageReference && !sdk.args,
			reject,
		);
		assert.deepEqual(sdk.command, companion.command, reject);
		const volume = pod.spec.volumes.find(
			(volume) => volume.persistentVolumeClaim?.claimName === pvc.metadata.name,
		);
		assert(
			volume &&
				host.volumeMounts.some(
					(mount) =>
						mount.name === volume.name &&
						mount.mountPath === "/var/lib/agent-runtime",
				),
			reject,
		);
		assert(pod.status.containerStatuses.length === 2, reject);
		const containers = [host, sdk].map(({ name }) => {
			const matches = pod.status.containerStatuses.filter(
				(status) => status.name === name,
			);
			assert(matches.length === 1, reject);
			const [status] = matches;
			assert(
				status.ready &&
					status.state?.running?.startedAt &&
					status.imageID?.endsWith(digest) &&
					status.containerID &&
					Number.isSafeInteger(status.restartCount),
				reject,
			);
			return status;
		});
		return { pod, pvc, containers };
	}
	const first = snapshot(before),
		last = snapshot(after);
	assert(
		first.pod.metadata.resourceVersion &&
			last.pod.metadata.resourceVersion &&
			first.pod.metadata.resourceVersion !== last.pod.metadata.resourceVersion,
		reject,
	);
	assert(
		first.pod.metadata.labels["agent-infra.validation-owner"] ===
			last.pod.metadata.labels["agent-infra.validation-owner"],
		reject,
	);
	assert.deepEqual(first.pod.spec, last.pod.spec, reject);
	assert.equal(first.pvc.spec.volumeName, last.pvc.spec.volumeName, reject);
	const [oldHost, oldSdk] = first.containers,
		[newHost, newSdk] = last.containers;
	assert(
		oldHost.restartCount === 0 &&
			newHost.restartCount === 1 &&
			newHost.containerID !== oldHost.containerID,
		reject,
	);
	assert(
		oldSdk.restartCount === 0 &&
			newSdk.restartCount === 0 &&
			newSdk.containerID === oldSdk.containerID,
		reject,
	);
	const terminated = newHost.lastState?.terminated;
	const started = Date.parse(newHost.state.running.startedAt);
	assert(
		Date.parse(oldHost.state.running.startedAt) <= started &&
			(!terminated?.containerID ||
				terminated.containerID === oldHost.containerID) &&
			(!terminated?.finishedAt || Date.parse(terminated.finishedAt) <= started),
		reject,
	);
	const sha = (value) => createHash("sha256").update(value).digest("hex");
	return {
		sourceCommit,
		imageDigest: digest,
		podUidSha256: sha(podUid),
		pvcUidSha256: sha(pvcUid),
		originalHostSha256: sha(oldHost.containerID),
		recoveredHostSha256: sha(newHost.containerID),
		companionSha256: sha(oldSdk.containerID),
	};
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
	try {
		const [expected, before, after] = await Promise.all(
			process.argv
				.slice(2)
				.map(async (path) => JSON.parse(await readFile(path, "utf8"))),
		);
		assert.equal(process.argv.length, 5);
		console.log(
			JSON.stringify(verifyTemplateReportRestart(before, after, expected)),
		);
	} catch {
		console.error("REPORT_RUNTIME_RESTART_UNCONFIRMED");
		process.exitCode = 1;
	}
}
