import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { readFileSync } from "node:fs";
import { paseoTemplateBinding } from "./paseo-template.mjs";
import { verifyTemplateReportRestart } from "./template-report-restart.mjs";

/** The controller runs outside the two SDK containers. Only code in the owned synthetic receiver handles its file token. */
export function templateReportKube(job, scope) {
	const args = ["--kubeconfig", job.kubeconfig, "-n", job.namespace];
	const run = (...commands) =>
		execFileSync("kubectl", [...args, ...commands], {
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
			timeout: 15000,
		}).trim();
	const get = (...resources) =>
		JSON.parse(run("get", ...resources, "-o", "json"));
	const owner = scope.owner;
	const name = job.containerName;
	const receiver = `report-files-${owner}`;
	assert(
		/^[0-9a-f-]{36}$/.test(owner) &&
			name === `ack-preflight-${job.templateId}-${owner.slice(0, 8)}`,
	);
	const owned = (obj, uid) => {
		assert(
			obj.metadata?.uid === uid &&
				!obj.metadata.deletionTimestamp &&
				obj.metadata.namespace === job.namespace &&
				obj.metadata.labels?.["agent-infra.validation-owner"] === owner &&
				obj.metadata.labels?.["agent-infra.validation-source"] ===
					job.sourceCommit,
			"REPORT_TARGET_DRIFT",
		);
	};
	const snapshot = () => {
		const list = get(`pod/${name}`, `pvc/${name}`);
		owned(
			list.items.find((i) => i.kind === "Pod"),
			scope.podUid,
		);
		owned(
			list.items.find((i) => i.kind === "PersistentVolumeClaim"),
			scope.pvcUid,
		);
		return list;
	};
	function checkReceiver() {
		const svc = get(`service/${receiver}`),
			pod = get(`pod/${receiver}`);
		owned(svc, scope.fileServiceUid);
		owned(pod, scope.filePodUid);
		assert(
			!svc.spec.externalName &&
				svc.spec.type === "ClusterIP" &&
				!svc.spec.externalIPs?.length &&
				svc.spec.ports.length === 1 &&
				svc.spec.ports[0].port === 3000,
		);
		assert.equal(pod.spec.containers.length, 1);
		assert.equal(pod.spec.containers[0].name, "files");
		const endpoints = get(
			"endpointslices",
			"-l",
			`kubernetes.io/service-name=${receiver}`,
		);
		const targets = endpoints.items.flatMap((slice) =>
			slice.endpoints
				.filter((row) => row.conditions?.ready !== false)
				.map((row) => row.targetRef?.uid),
		);
		assert(
			targets.length > 0 && targets.every((uid) => uid === scope.filePodUid),
			"REPORT_FILE_SERVICE_DRIFT",
		);
	}
	const receiverExec = (code, ...rest) => {
		checkReceiver();
		return run(
			"exec",
			receiver,
			"-c",
			"files",
			"--",
			"node",
			"-e",
			code,
			...rest,
		);
	};
	return {
		checkReceiver,
		readRole: (args) => run(...args),
		observeHost: snapshot,
		arm(hash) {
			assert.match(hash, /^[a-f0-9]{64}$/);
			receiverExec(
				"require('node:fs').writeFileSync('/result/grant.sha256',process.argv[1],{flag:'wx',mode:0o600})",
				hash,
			);
		},
		async file(_accepted, file, turnId) {
			snapshot();
			const journal = paseoTemplateBinding(
				job.templateId,
				"paseo-sdk-pod",
			).journalDirectory;
			const reader = readFileSync(
				new URL("./pi-session-proof.cjs", import.meta.url),
				"utf8",
			);
			const originalSha = run(
				"exec",
				name,
				"-c",
				"runtime",
				"--",
				"node",
				"-e",
				reader,
				`/var/lib/agent-runtime/${journal}`,
				job.agentId,
				name,
				"1",
				scope.executionId,
				turnId,
				job.runtimeConfigVersion,
				"report-sha256",
			);
			const data = JSON.parse(
				receiverExec(
					"process.stdout.write(require('node:fs').readFileSync('/result/receipt.json'))",
				),
			);
			assert(
				/^[a-f0-9]{64}$/.test(originalSha) &&
					data.sha256 === originalSha &&
					data.executionId === scope.executionId &&
					data.fileId === file.fileId &&
					data.exchangeRead === 0 &&
					data.contentRead === 0 &&
					data.total === 3 &&
					data.unexpected === 0,
			);
			const modelFacts = JSON.parse(
				run(
					"exec",
					name,
					"-c",
					"runtime",
					"--",
					"node",
					"-e",
					reader,
					`/var/lib/agent-runtime/${journal}`,
					job.agentId,
					name,
					"1",
					scope.executionId,
					turnId,
					job.runtimeConfigVersion,
					"model-facts",
				),
			);
			const measured = modelFacts.filter(
				(f) =>
					f.kind === "model" &&
					f.phase === "completed" &&
					f.model?.modelOptionId === job.modelOptionId &&
					f.model?.configVersion === job.runtimeConfigVersion &&
					f.model?.reasoningLevel === job.reasoningLevel,
			);
			assert(measured.length > 0);
			return { ...data, modelOperationCount: measured.length };
		},
		async restartHost(before) {
			const pod = snapshot().items.find((i) => i.kind === "Pod");
			assert(
				pod.metadata.uid === scope.podUid &&
					pod.spec.restartPolicy === "Always" &&
					pod.status.containerStatuses.find((c) => c.name === "runtime")
						?.restartCount === 0 &&
					pod.metadata.uid ===
						before.items.find((i) => i.kind === "Pod").metadata.uid,
			);
			// SIGTERM affects PID 1 only in the original dedicated RuntimeHost container.
			try {
				run(
					"exec",
					name,
					"-c",
					"runtime",
					"--",
					"node",
					"-e",
					"process.kill(1,'SIGTERM')",
				);
			} catch {
				/* A closing exec stream can race the signal; only the readback confirms it. */
			}
			const deadline = Date.now() + 120000;
			for (;;) {
				const current = snapshot().items.find((i) => i.kind === "Pod");
				const host = current.status.containerStatuses.find(
					(c) => c.name === "runtime",
				);
				if (host?.ready && host.restartCount === 1) return;
				if (Date.now() >= deadline) throw new Error("REPORT_RESTART_TIMEOUT");
				await delay(500);
			}
		},
		verifyRestart: (before, after) =>
			verifyTemplateReportRestart(before, after, {
				...job,
				podUid: scope.podUid,
				pvcUid: scope.pvcUid,
			}),
	};
}
