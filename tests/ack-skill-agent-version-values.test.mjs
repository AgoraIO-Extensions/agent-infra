import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	readdirSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parseAllDocuments } from "yaml";

const render = (...args) =>
	spawnSync("helm", ["template", "skill-test", "deploy/ack/chart", ...args], {
		encoding: "utf8",
	});

test("ACK injects the same fixed Skill Agent Version into API and Worker", () => {
	const result = render("--set-string", "agentVersion=skill-hub-v1");
	assert.equal(result.status, 0, result.stderr);
	const resources = parseAllDocuments(result.stdout).map((doc) => doc.toJSON());
	for (const name of ["agent-infra-api", "agent-infra-worker"]) {
		const workload = resources.find(
			(item) => item.kind === "Deployment" && item.metadata.name === name,
		);
		assert.equal(
			workload.spec.template.spec.containers[0].env.find(
				(item) => item.name === "AGENT_INFRA_AGENT_VERSION",
			)?.value,
			"skill-hub-v1",
			name,
		);
	}
});

test("ACK rejects a malformed Skill Agent Version before rollout", () => {
	for (const value of ["../other", "version with spaces", "x".repeat(129)]) {
		const result = render("--set-string", `agentVersion=${value}`);
		assert.notEqual(result.status, 0, value);
		assert.match(result.stderr, /agentVersion/);
	}
});

test("ACK Skill delivery requires a version and separates Worker from Runtime UID", () => {
	assert.notEqual(render("--set", "skillHub.enabled=true").status, 0);
	const result = render(
		"--set",
		"skillHub.enabled=true",
		"--set-string",
		"agentVersion=v1",
	);
	assert.equal(result.status, 0, result.stderr);
	const resources = parseAllDocuments(result.stdout).map((doc) => doc.toJSON());
	const spec = resources.find(
		(x) => x.kind === "Deployment" && x.metadata.name === "agent-infra-worker",
	).spec.template.spec;
	assert.equal(spec.securityContext.runAsUser, 1001);
	assert.deepEqual(spec.initContainers[0].volumeMounts, [
		{ name: "skill-assembly", mountPath: "/skill-assembly" },
	]);
	assert.equal(
		spec.containers[0].env.find(
			(x) => x.name === "PLATFORM_WORKER_SKILL_MATERIALIZATION_REQUIRED",
		).value,
		"true",
	);
	assert.equal(
		spec.containers[0].env.find(
			(item) => item.name === "PLATFORM_WORKER_SKILL_INIT_IMAGE",
		).value,
		spec.containers[0].image,
	);
	assert(!spec.volumes.some((x) => x.persistentVolumeClaim));
	assert.deepEqual(
		spec.volumes.find((x) => x.name === "skill-assembly").emptyDir,
		{ medium: "Memory", sizeLimit: "128Mi" },
	);
});

test("ACK File Exchange uses the slot-local MinIO without enabling Skill delivery", () => {
	assert.notEqual(
		render("--set", "skillHub.objectStorage.enabled=true").status,
		0,
	);
	const result = render(
		"--namespace",
		"agent-infra-preview-p2",
		"--set",
		"files.enabled=true,skillHub.objectStorage.enabled=true",
	);
	assert.equal(result.status, 0, result.stderr);
	const resources = parseAllDocuments(result.stdout).map((doc) => doc.toJSON());
	assert.deepEqual(
		resources
			.filter(({ metadata }) => metadata.name === "agent-infra-minio")
			.map(({ kind }) => kind)
			.sort(),
		["Deployment", "PersistentVolumeClaim", "Service"],
	);
	const bucket = resources.find(
		({ metadata }) => metadata.name === "agent-infra-minio-bucket",
	);
	assert.equal(bucket.kind, "Job");
	assert.equal(
		bucket.metadata.annotations["helm.sh/hook"],
		"post-install,post-upgrade",
	);
	assert.doesNotMatch(
		result.stdout,
		/skill-scanner-runtime|PLATFORM_WORKER_SKILL_MATERIALIZATION_REQUIRED|AGENT_INFRA_AGENT_VERSION/,
	);
});

test("ACK Skill Hub projects the pinned scanner and namespace-local object store", () => {
	const result = render(
		"--set",
		"skillHub.enabled=true",
		"--set",
		"skillHub.objectStorage.enabled=true",
		"--set-string",
		"agentVersion=v1",
	);
	assert.equal(result.status, 0, result.stderr);
	const resources = parseAllDocuments(result.stdout).map((doc) => doc.toJSON());
	const api = resources.find(
		(x) => x.kind === "Deployment" && x.metadata.name === "agent-infra-api",
	).spec.template.spec;
	assert.equal(api.initContainers[0].name, "skill-scanner-runtime");
	assert.equal(api.initContainers[0].image, api.containers[0].image);
	assert(api.volumes.some((x) => x.name === "skill-scanner"));
	assert.equal(
		resources.find(
			(x) => x.kind === "Service" && x.metadata.name === "agent-infra-minio",
		).spec.ports[0].port,
		9000,
	);
	assert.equal(
		resources.find(
			(x) =>
				x.kind === "PersistentVolumeClaim" &&
				x.metadata.name === "agent-infra-minio",
		).spec.resources.requests.storage,
		"20Gi",
	);
	const storage = resources.find(
		(x) => x.kind === "Deployment" && x.metadata.name === "agent-infra-minio",
	).spec.template.spec;
	assert.equal(storage.containers[0].image, api.containers[0].image);
	const pvc = resources.find((x) => x.kind === "PersistentVolumeClaim");
	assert.equal(pvc.metadata.annotations["helm.sh/resource-policy"], "keep");
});

test("scanner projection copies signature files without image home-directory files", () => {
	const result = render(
		"--set",
		"skillHub.enabled=true",
		"--set-string",
		"agentVersion=v1",
	);
	assert.equal(result.status, 0, result.stderr);
	const api = parseAllDocuments(result.stdout)
		.map((doc) => doc.toJSON())
		.find(
			(x) => x.kind === "Deployment" && x.metadata.name === "agent-infra-api",
		);
	const copy =
		api.spec.template.spec.initContainers[0].args[0].match(
			/for file[\s\S]*?done/,
		)[0];
	const root = mkdtempSync(join(tmpdir(), "ack-skill-signatures-"));
	try {
		const source = join(root, "source");
		const target = join(root, "target");
		mkdirSync(source);
		mkdirSync(target);
		for (const name of [
			"main.cvd",
			"daily.cld",
			".bashrc",
			".profile",
			"freshclam.dat",
		])
			writeFileSync(join(source, name), "signature projection test");
		const copied = spawnSync(
			"sh",
			[
				"-ec",
				copy
					.replaceAll("/var/lib/clamav", source)
					.replaceAll("/scanner/db", target),
			],
			{ encoding: "utf8" },
		);
		assert.equal(copied.status, 0, copied.stderr);
		assert.deepEqual(readdirSync(target).sort(), ["daily.cld", "main.cvd"]);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("bucket and migration Jobs can use slot placement independently of the persistent MinIO Pod", () => {
	const args = [
		"--set",
		"skillHub.enabled=true,skillHub.objectStorage.enabled=true,agentVersion=v1,migrations.enabled=true",
		"--set-json",
		'scheduling.skillObjectStorage={"nodeSelector":{"storage":"disk"}}',
	];
	const placement = {
		nodeSelector: {
			"kubernetes.io/arch": "amd64",
			"kubernetes.io/os": "linux",
			type: "virtual-kubelet",
		},
		tolerations: [
			{
				key: "virtual-kubelet.io/provider",
				operator: "Equal",
				value: "alibabacloud",
				effect: "NoSchedule",
			},
		],
	};
	for (const scoped of [false, true]) {
		const result = render(
			...args,
			...(scoped
				? ["--set-json", `scheduling.hooks=${JSON.stringify(placement)}`]
				: []),
		);
		assert.equal(result.status, 0, result.stderr);
		const docs = parseAllDocuments(result.stdout).map((doc) => doc.toJSON());
		for (const [kind, name, expected] of [
			[
				"Deployment",
				"agent-infra-minio",
				{ nodeSelector: { storage: "disk" } },
			],
			[
				"Job",
				"agent-infra-minio-bucket",
				scoped ? placement : { nodeSelector: { storage: "disk" } },
			],
			["Job", "agent-infra-platform-migration", scoped ? placement : {}],
			["Job", "agent-infra-directory-migration", scoped ? placement : {}],
		]) {
			const pod = docs.find(
				(resource) => resource.kind === kind && resource.metadata.name === name,
			).spec.template.spec;
			assert.deepEqual(pod.nodeSelector, expected.nodeSelector, name);
			assert.deepEqual(pod.tolerations, expected.tolerations, name);
		}
	}
});
