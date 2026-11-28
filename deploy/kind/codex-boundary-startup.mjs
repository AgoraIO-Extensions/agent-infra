import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, randomUUID, X509Certificate } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";

const { values: args } = parseArgs({
	options: {
		manifest: { type: "string" },
		"evidence-dir": { type: "string" },
		cluster: { type: "string" },
		context: { type: "string" },
	},
});
const namespace = "files-3054-startup";
const source = "e423c29734e17aad2414c2ed09fba6dc0586ee21";
const digest = "sha256:ba852a40e4ec1cfc81c3d05ca92a4c44c5ce71093304909429baece13e372cb1";
const image = "ghcr.io/agoraio-extensions/agent-infra/agent-runtime-codex@" + digest;
const marker = randomUUID();
const expectedMarkerSha256 = createHash("sha256").update(marker).digest("hex");
const receipt = {
	scope: "kind-codex-container-boundary-startup",
	source,
	image,
	namespace,
	passes: [],
	stage: "preflight",
};
const save = () =>
	writeFileSync(join(args["evidence-dir"], "codex-boundary-startup.json"), JSON.stringify(receipt, null, 2) + "\n", {
		mode: 0o600,
	});

// Kubernetes validation and exec errors can contain request bodies; retain only the operation and exit code.
function command(program, arguments_, input) {
	const result = spawnSync(program, arguments_, { encoding: "utf8", input, timeout: 25_000 });
	if (result.status !== 0)
		throw Error(program + " " + arguments_[0] + " failed (" + (result.status ?? "timeout") + ")");
	return result.stdout.trim();
}
const kube = (argv, input) =>
	command(
		"kubectl",
		["--context", args.context, "--kubeconfig", process.env.KUBECONFIG, "--namespace", namespace, ...argv],
		input,
	);
const read = (kind, name) => JSON.parse(kube(["get", kind, name, "-o", "json"]));
const create = (obj) => JSON.parse(kube(["create", "--validate=strict", "-f", "-", "-o", "json"], JSON.stringify(obj)));
const statuses = (pod) => [...(pod.status?.initContainerStatuses || []), ...(pod.status?.containerStatuses || [])];
async function until(readCondition, seconds = 180) {
	const deadline = Date.now() + seconds * 1000;
	do {
		const result = readCondition();
		if (result) return result;
		await sleep(1000);
	} while (Date.now() < deadline);
	throw Error("timeout during " + receipt.stage);
}
async function remove(kind, name, uid) {
	assert(uid, "missing owned resource UID");
	const path =
		kind === "namespace" ? "/api/v1/namespaces/" + namespace : "/api/v1/namespaces/" + namespace + "/pods/" + name;
	kube(
		["delete", "--raw", path, "-f", "-"],
		JSON.stringify({ apiVersion: "v1", kind: "DeleteOptions", preconditions: { uid } }),
	);
	await until(() => !kube(["get", kind, name, "--ignore-not-found", "-o", "name"]), 90);
}
async function waitPod(name, uid, ready) {
	return until(() => {
		const pod = read("pod", name);
		assert(pod.metadata.uid === uid, "Pod identity changed");
		receipt.lastPod = {
			uid,
			phase: pod.status?.phase,
			containers: statuses(pod).map((s) => ({
				name: s.name,
				reason: s.state?.waiting?.reason || s.state?.terminated?.reason,
				exit: s.state?.terminated?.exitCode,
				restarts: s.restartCount,
			})),
		};
		for (const state of receipt.lastPod.containers) {
			assert(
				state.restarts === 0 &&
					!(state.exit > 0) &&
					!["ImagePullBackOff", "CrashLoopBackOff", "ErrImageNeverPull", "CreateContainerConfigError"].includes(
						state.reason,
					),
				"container startup failed",
			);
		}
		return ready(pod) && pod;
	});
}

const checkEmpty = `const fs=require('node:fs');
if(fs.readdirSync('/check').some(n=>n!=='lost+found'||!fs.lstatSync('/check/lost+found').isDirectory()))process.exit(1)`;
const probe = `const fs=require('node:fs'),tls=require('node:tls');
(async()=>{
  const [file,marker,mode,fingerprint]=process.argv.slice(1);
  const health=await fetch('http://127.0.0.1:3003/healthz',{signal:AbortSignal.timeout(4000)});
  if(health.status!==200)throw Error();
  await new Promise((resolve,reject)=>{
    const socket=tls.connect({host:'127.0.0.1',port:9443,rejectUnauthorized:false},()=>{
      const matches=socket.getPeerCertificate().fingerprint256===fingerprint;
      socket.end();if(matches)resolve();else reject(Error());
    });
    socket.setTimeout(4000,()=>socket.destroy(Error()));socket.on('error',reject);
  });
  if(mode==='write')fs.writeFileSync(file,marker,{flag:'wx',mode:0o600});
  process.stdout.write(require('node:crypto').createHash('sha256').update(fs.readFileSync(file)).digest('hex'));
})().catch(()=>process.exit(1));`;

try {
	assert(
		isAbsolute(process.env.KUBECONFIG || "") &&
			/^workload-\d+-\d+$/.test(args.cluster) &&
			args.context === "kind-" + args.cluster,
		"expected workload.sh kind target",
	);
	const node = args.cluster + "-control-plane";
	const server = kube(["config", "view", "--minify", "-o", "jsonpath={.clusters[0].cluster.server}"]);
	assert(
		/^https:\/\/127\.0\.0\.1:\d+$/.test(server) && server.slice(8) === command("docker", ["port", node, "6443/tcp"]),
		"kind API endpoint mismatch",
	);
	assert(
		command("docker", ["inspect", node, "--format", '{{index .Config.Labels "io.x-k8s.kind.cluster"}}']) ===
			args.cluster,
		"kind cluster label mismatch",
	);

	const bytes = readFileSync(args.manifest);
	const rendered = JSON.parse(readFileSync(join(dirname(args.manifest), "render-receipt.json"), "utf8"));
	receipt.manifestSha256 = createHash("sha256").update(bytes).digest("hex");
	assert(
		rendered.source === source &&
			rendered.rendered === true &&
			rendered.syntheticOnly === true &&
			rendered.mode === "container-boundary" &&
			rendered.runtimeImage === image &&
			rendered.manifestSha256 === receipt.manifestSha256,
		"release render receipt mismatch",
	);
	const { items } = JSON.parse(bytes);
	const ownedKinds = new Set(["Pod", "PersistentVolumeClaim", "Secret", "NetworkPolicy", "ServiceAccount", "Service"]);
	assert(
		items.every((o) => ownedKinds.has(o.kind) && o.metadata.namespace === namespace),
		"unexpected resource scope",
	);
	const pod = items.find((o) => o.kind === "Pod"),
		pvc = items.find((o) => o.kind === "PersistentVolumeClaim"),
		service = items.find((o) => o.kind === "Service");
	const runtime = pod.spec.containers[0],
		init = pod.spec.initContainers[0];
	assert(
		pod.spec.containers.length === 1 &&
			pod.spec.initContainers.length === 1 &&
			runtime.name === "runtime" &&
			init.name === "runtime-oauth-provision" &&
			[runtime, init].every((c) => c.image === image),
		"unexpected startup containers",
	);
	const workspace = pod.spec.volumes.find((v) => v.name === "workspace"),
		mount = runtime.volumeMounts.find((m) => m.name === "workspace");
	assert(
		workspace?.persistentVolumeClaim?.claimName === pvc.metadata.name &&
			mount &&
			!pvc.spec.volumeName &&
			!pvc.spec.dataSource &&
			!pvc.spec.dataSourceRef,
		"expected fresh workspace PVC",
	);
	const tlsVolume = pod.spec.volumes.find((v) => v.secret?.items?.some((i) => i.path === "server.crt"));
	const leaf = items.find((o) => o.kind === "Secret" && o.metadata.name === tlsVolume.secret.secretName);
	const crtKey = tlsVolume.secret.items.find((i) => i.path === "server.crt").key;
	const fingerprint = new X509Certificate(Buffer.from(leaf.data[crtKey], "base64")).fingerprint256;
	const cri = JSON.parse(command("docker", ["exec", node, "crictl", "inspecti", image])).status;
	assert(/^sha256:[0-9a-f]{64}$/.test(cri.id) && cri.repoDigests.includes(image), "kind lacks the preloaded release digest");
	const allowedImageIDs = new Set([image, "docker-pullable://" + image, cri.id, "containerd://" + cri.id, "docker://" + cri.id]);
	const namespaceObj = create({
		apiVersion: "v1",
		kind: "Namespace",
		metadata: { name: namespace, labels: { "agent-infra.agora.io/test": "codex-boundary-startup" } },
	});
	receipt.namespaceUid = namespaceObj.metadata.uid;
	receipt.stage = "fresh-volume";
	save();
	for (const obj of items.filter((o) => o.kind !== "Pod")) create(obj);
	const inspector = {
		apiVersion: "v1",
		kind: "Pod",
		metadata: { name: "empty-pvc", namespace },
		spec: {
			restartPolicy: "Never",
			serviceAccountName: pod.spec.serviceAccountName,
			automountServiceAccountToken: false,
			securityContext: pod.spec.securityContext,
			volumes: [workspace],
			containers: [
				{
					name: "check",
					image,
					imagePullPolicy: "Never",
					securityContext: runtime.securityContext,
					command: ["/usr/local/bin/node", "-e", checkEmpty],
					volumeMounts: [{ name: "workspace", mountPath: "/check", readOnly: true }],
				},
			],
		},
	};
	const inspectorUid = create(inspector).metadata.uid;
	await waitPod("empty-pvc", inspectorUid, (p) => p.status?.phase === "Succeeded");
	await remove("pod", "empty-pvc", inspectorUid);
	const volume = read("pvc", pvc.metadata.name);
	assert(volume.status.phase === "Bound" && volume.spec.volumeName, "PVC not bound");
	receipt.volume = { uid: volume.metadata.uid, name: volume.spec.volumeName };
	receipt.emptyPvcObserved = true;
	for (const mode of ["write", "read"]) {
		receipt.stage = mode === "write" ? "first-startup" : "retained-pvc-startup";
		save();
		const uid = create(pod).metadata.uid;
		assert(uid && !receipt.passes.some((p) => p.podUid === uid), "replacement Pod UID unchanged");
		const name = pod.metadata.name;
		const ready = (p) => p.status?.conditions?.some((c) => c.type === "Ready" && c.status === "True");
		const observed = await waitPod(name, uid, ready);
		assert(
			observed.spec.nodeName === node && observed.status.initContainerStatuses[0].state.terminated.exitCode === 0,
			"init or placement mismatch",
		);
		const imageIDs = statuses(observed).map((s) => s.imageID);
		assert(
			imageIDs.length === 2 && imageIDs.every((id) => allowedImageIDs.has(id)),
			"observed image ID mismatch",
		);
		const actualVolume = read("pvc", pvc.metadata.name);
		assert(
			actualVolume.metadata.uid === receipt.volume.uid &&
				actualVolume.spec.volumeName === receipt.volume.name &&
				observed.spec.volumes.some(
					(v) => v.name === "workspace" && v.persistentVolumeClaim?.claimName === pvc.metadata.name,
				),
			"workspace PVC changed",
		);
		const markerSha256 = kube([
			"exec",
			name,
			"-c",
			runtime.name,
			"--",
			"/usr/local/bin/node",
			"-e",
			probe,
			join(mount.mountPath, "runtime", ".startup-" + marker),
			marker,
			mode,
			fingerprint,
		]);
		assert(markerSha256 === expectedMarkerSha256, "retained PVC marker digest mismatch");
		await until(
			() =>
				JSON.parse(
					kube(["get", "endpointslices", "-l", "kubernetes.io/service-name=" + service.metadata.name, "-o", "json"]),
				).items.some(
					(slice) =>
						[3003, 9443].every((n) => slice.ports?.some((p) => p.port === n)) &&
						slice.endpoints?.some((ep) => ep.targetRef?.uid === uid && ep.conditions?.ready === true),
				),
			30,
		);
		await waitPod(name, uid, ready);
		receipt.passes.push({
			podUid: uid,
			pvcUid: actualVolume.metadata.uid,
			imageIDs,
			initExit: 0,
			restarts: 0,
			health3003: 200,
			tls9443: true,
			serviceEndpointReady: true,
			markerSha256,
			marker: mode === "write" ? "written" : "matched",
		});
		save();
		if (mode === "write") await remove("pod", name, uid);
	}
	receipt.stage = "two-startups-observed";
} catch (error) {
	// Only harness-generated errors are safe to report. A parser may quote its input.
	if (error instanceof SyntaxError) receipt.failure = "invalid JSON";
	else if (
		error.code === "ERR_ASSERTION" ||
		/^(?:kubectl|docker|timeout during) [\w -]+(?: \(\w+\))?$/.test(error.message)
	)
		receipt.failure = error.message;
	else receipt.failure = "driver operation failed";
	process.exitCode = 1;
} finally {
	if (receipt.namespaceUid) {
		try {
			await remove("namespace", namespace, receipt.namespaceUid);
			receipt.cleaned = true;
		} catch {
			receipt.cleaned = false;
			process.exitCode = 1;
		}
	}
	save();
	console.log(
		"Codex boundary startup:",
		receipt.stage,
		"completed Pods:",
		receipt.passes.length,
		"cleaned:",
		receipt.cleaned ?? false,
	);
}
