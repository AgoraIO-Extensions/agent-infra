import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parseAllDocuments } from "yaml";
import {
	readPreviewBrowserEvidence,
	verifyPreviewBrowserSite,
} from "../deploy/ack/preview-browser-acceptance-evidence.ts";
import {
	browserSiteAdmissionName,
	projectBrowserSite,
	readPreviewBrowserSite,
	validateBrowserSiteIngress,
	verifyBrowserSiteAdmission,
} from "../deploy/ack/preview-browser-acceptance-site.ts";

const uid = "27834f22-bc75-4d66-bf56-ff28f4a87570";
const now = Date.parse("2026-12-04T14:00:00Z");
const runs = [
	{
		template: "claude",
		id: "6aa11dc0-fecf-43bb-af14-99a353d472b1",
		readDelayMs: 500,
	},
	{
		template: "opencode",
		id: "618ca797-fdf8-4c86-a90b-eaa6da50a42f",
		readDelayMs: 0,
	},
];
function laneFixture(t, id) {
	const laneRoot = realpathSync(
		mkdtempSync(join(tmpdir(), "preview-browser-site-")),
	);
	t.after(() => rmSync(laneRoot, { recursive: true, force: true }));
	const base = join(laneRoot, "environments", id);
	mkdirSync(base, { recursive: true, mode: 0o700 });
	const hostname = `arbitrary-fixture-${id}.example.test`;
	const origin = `https://${hostname}`;
	const namespace = `agent-infra-preview-${id}`;
	const put = (file, value) =>
		writeFileSync(join(base, file), JSON.stringify(value), { mode: 0o600 });
	const registration = {
		origin,
		accessRule: "browser-ac",
		controllerNamespace: "ingress-nginx",
		issuer: "preview-dns",
		sandboxCidrs: ["192.0.2.2/32"],
		operatorCidrs: ["192.0.2.3/32"],
	};
	const lane = {
		namespace,
		environment: id,
		release: "agent-infra",
		cluster: { kubeSystemUid: "synthetic" },
		productionHosts: ["production.example.test"],
		browserAcceptanceSite: registration,
	};
	put("lane.json", lane);
	put("certificate.json", {
		publicOrigin: `https://platform-${id}.example.test`,
		ingress: { tlsSecret: "platform-tls" },
	});
	const input = {
		schemaVersion: 1,
		slot: id,
		namespaceUid: uid,
		origin,
		accessRule: "browser-ac",
		expiresAt: "2026-12-04T16:00:00Z",
		runs,
	};
	return {
		origin,
		registration,
		input,
		lane,
		put,
		slot: { id, laneRoot, kubeconfig: "unused" },
		read(expectedUid = uid) {
			return readPreviewBrowserSite(this.slot, () => expectedUid, now);
		},
	};
}

for (const id of ["p2", "p5"])
	test(`${id} accepts only its registered, finite acceptance site`, async (t) => {
		const f = laneFixture(t, id);
		f.put("browser-acceptance-site.json", f.input);
		assert.deepEqual((await f.read()).runs, runs);
		for (const change of [
			{ slot: "p3" },
			{ origin: "https://production.example.test" },
			{ origin: "https://browser-acceptance-p3.example.test" },
			{ accessRule: "other" },
			{ command: ["node", "untrusted.ts"] },
			{ expiresAt: "2026-12-03T16:00:00Z" },
			{ expiresAt: "2026-12-05T16:00:00Z" },
			{ runs: [runs[0], { ...runs[1], id: runs[0].id }] },
		]) {
			f.put("browser-acceptance-site.json", { ...f.input, ...change });
			await assert.rejects(f.read(), /PREVIEW_BROWSER_SITE_INVALID/);
		}
		f.put("browser-acceptance-site.json", f.input);
		await assert.rejects(f.read("wrong-uid"), /PREVIEW_BROWSER_SITE_INVALID/);
		f.put("lane.json", {
			...f.lane,
			browserAcceptanceSite: { ...f.registration, sandboxCidrs: ["0.0.0.0/0"] },
		});
		await assert.rejects(f.read(), /PREVIEW_BROWSER_SITE_INVALID/);
	});

test("an omitted p1 site performs no UID lookup, and production selection is refused", async (t) => {
	const f = laneFixture(t, "p1");
	assert.equal(
		await readPreviewBrowserSite(f.slot, () => assert.fail(), now),
		undefined,
	);
	await assert.rejects(
		readPreviewBrowserSite(
			{ ...f.slot, id: "production" },
			() => assert.fail(),
			now,
		),
		/PREVIEW_SLOT_INVALID/,
	);
});

const image = (id) =>
	`registry.example.test/preview/${id}/platform-api@sha256:${"c".repeat(64)}`;
const executorSha = "a".repeat(40);
const sourceSha = "b".repeat(40);
const helm = (namespace, values, ...args) =>
	spawnSync(
		"helm",
		[
			"template",
			"agent-infra",
			"deploy/ack/chart",
			"-n",
			namespace,
			"--kube-version",
			"1.32.8",
			"-f",
			"-",
			...args,
		],
		{ input: JSON.stringify(values), encoding: "utf8" },
	);

async function chartFixture(t, id) {
	const f = laneFixture(t, id);
	const expiresAt = new Date(Date.now() + 60 * 60 * 1000)
		.toISOString()
		.replace(/\.\d+Z$/, "Z");
	f.put("browser-acceptance-site.json", { ...f.input, expiresAt });
	const site = await readPreviewBrowserSite(f.slot, () => uid);
	const options = {
		namespaceUid: uid,
		executorSha,
		sourceSha,
		image: image(id),
	};
	const project = projectBrowserSite(site, options);
	const values = { images: { api: image(id) }, browserAcceptanceSite: project };
	return { ...f, site, project, options, values };
}

for (const id of ["p2", "p5"])
	test(`${id} Helm only renders the fixed bound browser site from the trusted program and image`, async (t) => {
		const f = await chartFixture(t, id);
		const projected = helm(f.site.namespace, f.values);
		assert.equal(projected.status, 0, projected.stderr);
		const documents = parseAllDocuments(projected.stdout).map((doc) =>
			doc.toJSON(),
		);
		const named = (kind) =>
			documents.find(
				(object) =>
					object?.kind === kind &&
					object.metadata?.name === "browser-acceptance-site",
			);
		const ingress = named("Ingress");
		validateBrowserSiteIngress(f.project, ingress);
		assert.equal(ingress.spec.rules[0].host, new URL(f.origin).hostname);
		assert.deepEqual(
			ingress.spec.rules[0].http.paths.map((route) => route.path),
			runs.map((run) => "/runs/" + run.id),
		);
		const sts = named("StatefulSet").spec.template.spec;
		assert.equal(sts.automountServiceAccountToken, false);
		assert.deepEqual(sts.containers[0].command, [
			"node",
			"/fixture/deploy/ack/preview-browser-acceptance-runtime.ts",
		]);
		assert.equal(sts.containers[0].image, image(id));
		assert.deepEqual(named("NetworkPolicy").spec.egress, []);
		const config = documents.find(
			(object) =>
				object?.kind === "ConfigMap" &&
				object.metadata?.name === sts.volumes[0].configMap.name,
		);
		assert.deepEqual(config.binaryData, f.project.files);
		assert.ok(
			Object.values(config.binaryData).every(
				(data) => Buffer.from(data, "base64").length > 0,
			),
		);
		assert.equal(config.immutable, true);
		const mount = join(f.slot.laneRoot, "mount");
		for (const { key, path } of sts.volumes[0].configMap.items) {
			const destination = join(mount, path);
			mkdirSync(join(destination, ".."), { recursive: true });
			const content =
				config.data[key] ?? Buffer.from(config.binaryData[key], "base64");
			writeFileSync(destination, content);
		}
		const boot = spawnSync(
			process.execPath,
			[
				"--input-type=module",
				"-e",
				`await import(${JSON.stringify(join(mount, "deploy/ack/preview-browser-acceptance-runtime.ts"))})`,
			],
			{ encoding: "utf8" },
		);
		assert.equal(boot.status, 0, boot.stderr);
		assert.equal(boot.stderr, "");
		assert.throws(
			() => projectBrowserSite(f.site, { ...f.options, image: image("p3") }),
			/PREVIEW_BROWSER_SITE_INVALID/,
		);
		for (const other of ["agent-infra", "agent-infra-preview-p3"])
			assert.notEqual(helm(other, f.values).status, 0);
		assert.notEqual(
			helm(f.site.namespace, { ...f.values, images: { api: image("p3") } })
				.status,
			0,
		);
		assert.doesNotMatch(
			helm(f.site.namespace, f.values, "--set", "bootstrap.databaseOnly=true")
				.stdout,
			/name: browser-acceptance-site/,
		);
		for (const change of [
			(object) => {
				object.spec.rules[0].http.paths[0].backend.service.name =
					"agent-infra-web";
			},
			(object) => {
				object.metadata.annotations[
					"nginx.ingress.kubernetes.io/whitelist-source-range"
				] = "0.0.0.0/0";
			},
			(object) => {
				object.spec.tls[0].secretName = "platform-tls";
			},
		]) {
			const drift = structuredClone(ingress);
			change(drift);
			assert.throws(
				() => validateBrowserSiteIngress(f.project, drift),
				/INGRESS_INVALID/,
			);
		}
	});

test("the host-keyed protected registration is unique across slots and binds the namespace UID", async (t) => {
	const f = await chartFixture(t, "p2");
	const name = browserSiteAdmissionName(f.site.host);
	const namespace = "agent-infra-preview-control";
	const metadata = { name, namespace, uid: "registered" };
	const registration = {
		schemaVersion: 1,
		slot: "p2",
		namespace: f.site.namespace,
		clusterUid: "synthetic",
		namespaceUid: uid,
		...f.registration,
	};
	const provide =
		(change = {}) =>
		(args) => {
			assert.deepEqual(args, [
				"get",
				"configmap",
				name,
				"-n",
				namespace,
				"-o",
				"json",
			]);
			return JSON.stringify({
				apiVersion: "v1",
				kind: "ConfigMap",
				metadata,
				immutable: true,
				data: {
					"registration.json": JSON.stringify({ ...registration, ...change }),
				},
			});
		};
	assert.doesNotThrow(() => verifyBrowserSiteAdmission(f.site, uid, provide()));
	for (const change of [
		{ slot: "p5" },
		{ namespaceUid: "stale" },
		{ issuer: "other" },
		{ operatorCidrs: ["0.0.0.0/0"] },
	])
		assert.throws(
			() => verifyBrowserSiteAdmission(f.site, uid, provide(change)),
			/PREVIEW_BROWSER_SITE_INVALID/,
		);
	assert.throws(
		() => verifyBrowserSiteAdmission(f.site, undefined, provide()),
		/PREVIEW_BROWSER_SITE_INVALID/,
	);
	assert.doesNotMatch(
		helm("agent-infra-preview-p1", {}).stdout,
		/name: browser-acceptance-site/,
	);
});

test("installed TLS, route, executable bytes, container and evidence must match the published sample", async (t) => {
	const f = await chartFixture(t, "p2");
	const { project, site, values } = f;
	const ns = site.namespace;
	const name = "browser-acceptance-site";
	const instance = "27834f22-bc75-4d66-bf56-ff28f4a87575";
	const podUid = "site-pod";
	const rendered = parseAllDocuments(helm(ns, values).stdout).map((doc) =>
		doc.toJSON(),
	);
	const find = (kind) =>
		rendered.find(
			(object) => object?.kind === kind && object.metadata?.name === name,
		);
	const owner = find("StatefulSet");
	Object.assign(owner.metadata, { uid: "set-uid", generation: 1 });
	owner.status = { readyReplicas: 1, observedGeneration: 1 };
	const pod = {
		metadata: {
			name: name + "-0",
			namespace: ns,
			uid: podUid,
			ownerReferences: [{ name, kind: "StatefulSet", uid: "set-uid" }],
		},
		spec: structuredClone(owner.spec.template.spec),
		status: {
			containerStatuses: [
				{
					name: "site",
					imageID: project.binding.image,
					containerID: "running-binding",
					ready: true,
					restartCount: 0,
				},
			],
		},
	};
	const ingress = find("Ingress");
	Object.assign(ingress.metadata.annotations, {
		"meta.helm.sh/release-name": "agent-infra",
		"meta.helm.sh/release-namespace": ns,
	});
	const cert = find("Certificate");
	cert.metadata.generation = 1;
	cert.status = {
		conditions: [{ type: "Ready", status: "True", observedGeneration: 1 }],
	};
	const program = rendered.find(
		(object) =>
			object?.kind === "ConfigMap" &&
			object.metadata?.name === pod.spec.volumes[0].configMap.name,
	);
	const service = find("Service");
	const binding = { ...project.binding, revision: 1 };
	const startup = { binding, podUid, instance, sequence: 0 };
	const readback = {
		...startup,
		sequence: 1,
		receipt: { event: "files-opened", runId: runs[0].id, marker: runs[1].id },
	};
	const endpoints = {
		metadata: { name, namespace: ns },
		subsets: [
			{
				addresses: [
					{ targetRef: { name: name + "-0", namespace: ns, uid: podUid } },
				],
				ports: [{ port: 8080, protocol: "TCP" }],
			},
		],
	};
	const objects = {
		statefulset: owner,
		pod,
		ingress,
		certificate: cert,
		configmap: program,
		service,
		endpoints,
		namespace: {
			metadata: {
				name: ns,
				uid,
				labels: { "agent-infra.agora.io/environment": "p2" },
			},
		},
	};
	const marker = {
		metadata: {
			name: "preview-slot-status",
			namespace: ns,
			resourceVersion: "10",
		},
		data: {},
	};
	const kube = (args) => {
		if (args[0] === "logs") {
			assert.deepEqual(args, [
				"logs",
				name + "-0",
				"-n",
				ns,
				"-c",
				"site",
				"--limit-bytes=1048577",
			]);
			return [startup, readback].map((row) => JSON.stringify(row)).join("\n");
		}
		if (args[1] === "secret") {
			assert.equal(args[2], "preview-slot-status");
			assert.equal(args[4], ns);
			return JSON.stringify(marker);
		}
		const object = objects[args[1]];
		assert.ok(object, args.join(" "));
		assert.equal(args[2], object.metadata.name);
		return JSON.stringify(object);
	};
	const probe = (host, path) => {
		assert.equal(host, site.host);
		return path === "/runs/not-registered"
			? { code: 404, body: "" }
			: {
					code: 200,
					type: "text/html",
					instance,
					body: "<title>Browser acceptance</title>",
				};
	};
	const proof = await verifyPreviewBrowserSite(project, 1, kube, probe);
	marker.data = Object.fromEntries(
		Object.entries({
			state: "deployed",
			revision: "1",
			sourceSha,
			browserSite: JSON.stringify(proof),
		}).map(([key, value]) => [key, Buffer.from(value).toString("base64")]),
	);
	assert.deepEqual(readPreviewBrowserEvidence("p2", kube), [startup, readback]);
	assert.throws(() => readPreviewBrowserEvidence("p5", kube));
	assert.throws(() =>
		readPreviewBrowserEvidence("p2", () => {
			throw Error("forbidden");
		}),
	);
	for (const [object, key, bad] of [
		[pod.metadata, "uid", "new-pod"],
		[pod.status.containerStatuses[0], "restartCount", 1],
		[startup, "instance", "restarted"],
		[ingress.spec.tls[0], "secretName", "wrong-tls"],
		[program.binaryData, "handler", "drift"],
		[endpoints.subsets[0].addresses[0].targetRef, "uid", "foreign-pod"],
		[readback.receipt, "businessBody", "untrusted-log-line"],
	]) {
		const previous = object[key];
		object[key] = bad;
		await assert.rejects(verifyPreviewBrowserSite(project, 1, kube, probe));
		object[key] = previous;
	}
	await assert.rejects(
		verifyPreviewBrowserSite(project, 1, kube, () => {
			throw Error("certificate hostname mismatch");
		}),
		/hostname mismatch/,
	);
	pod.metadata.uid = "replacement";
	assert.throws(
		() => readPreviewBrowserEvidence("p2", kube),
		/PREVIEW_BROWSER_SITE_UNVERIFIED/,
	);
});
