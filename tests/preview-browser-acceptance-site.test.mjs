import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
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
import { Worker } from "node:worker_threads";
import { parseAllDocuments } from "yaml";
import { configurePreviewBrowserSite } from "../deploy/ack/preview-browser-acceptance-control.ts";
import {
	readPreviewBrowserEvidence,
	verifyPreviewBrowserSite,
} from "../deploy/ack/preview-browser-acceptance-evidence.ts";
import {
	browserSiteAdmissionName,
	browserSiteWriter,
	installBrowserSite,
	precheckBrowserSite,
	projectBrowserSite,
	readPreviewBrowserSite,
	retireBrowserSite,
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
		operatorUser: "preview-browser-verifier",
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

test("the fixed writer installs one revision and retires only its own namespace resources", async (t) => {
	const { site, values, project } = await chartFixture(t, "p2");
	const release = helm(
		site.namespace,
		values,
		"--set-json",
		"browserAcceptanceSite=null",
	);
	assert.equal(release.status, 0, release.stderr);
	assert.doesNotMatch(release.stdout, /browser-acceptance-site/);
	const rendered = helm(
		site.namespace,
		values,
		"--set",
		"browserAcceptanceSite.binding.revision=7",
	);
	assert.equal(rendered.status, 0, rendered.stderr);
	const resources = parseAllDocuments(rendered.stdout).map((doc) =>
		doc.toJSON(),
	);
	const live = new Map();
	const deleted = [];
	const names = new Map([
		["RoleBinding", "rolebindings"],
		["Ingress", "ingresses"],
		["Certificate", "certificates"],
		["StatefulSet", "statefulsets"],
		["Service", "services"],
		["NetworkPolicy", "networkpolicies"],
		["Role", "roles"],
		["ConfigMap", "configmaps"],
	]);
	let checks = 0;
	const check = () => {
		checks++;
	};
	const kube = (args, payload) => {
		switch (args[0]) {
			case "create": {
				const object = JSON.parse(payload);
				const { metadata } = object;
				metadata.uid = object.kind + "-uid";
				metadata.resourceVersion = "5";
				assert.deepEqual(metadata.ownerReferences, [
					{ apiVersion: "v1", kind: "Namespace", name: site.namespace, uid },
				]);
				assert.equal(
					metadata.labels["app.kubernetes.io/managed-by"],
					browserSiteWriter,
				);
				assert.equal(
					metadata.annotations?.["meta.helm.sh/release-name"],
					undefined,
				);
				live.set(names.get(object.kind), object);
				return "";
			}
			case "get": {
				const object = live.get(args[1]);
				assert.equal(args[4], site.namespace);
				if (object) assert.equal(args[2], object.metadata.name);
				return object ? JSON.stringify(object) : "";
			}
			case "delete": {
				const [, group, nameNs, nameSpace, type, name] =
					args[2].match(/^(.*)\/(namespaces)\/([^/]+)\/([^/]+)\/([^/]+)$/) ??
					[];
				assert.ok(group && nameNs);
				assert.equal(nameSpace, site.namespace);
				const object = live.get(type);
				assert.equal(name, object.metadata.name);
				assert.deepEqual(JSON.parse(payload).preconditions, {
					uid: object.metadata.uid,
					resourceVersion: "5",
				});
				live.delete(type);
				deleted.push(type);
				return "";
			}
			case "rollout":
				assert.equal(live.size, 8);
				return "";
			default:
				assert.fail(args.join(" "));
		}
	};
	installBrowserSite(project, resources, 7, kube, check);
	assert.equal(
		JSON.parse(live.get("configmaps").data["config.json"]).binding.revision,
		7,
	);
	assert.throws(() =>
		retireBrowserSite(site.namespace, "different-namespace-uid", kube, check),
	);
	assert.deepEqual(deleted, []);
	retireBrowserSite(site.namespace, uid, kube, check);
	assert.equal(checks, 26);
	assert.deepEqual(deleted.slice(0, 3), [
		"rolebindings",
		"ingresses",
		"certificates",
	]);
	assert.equal(deleted.at(-1), "configmaps");
	assert.equal(live.size, 0);

	const abandonedPolicy = resources.find(
		(object) =>
			object?.kind === "NetworkPolicy" &&
			object.metadata.name === "browser-acceptance-site",
	);
	abandonedPolicy.metadata.uid = "policy-uid";
	abandonedPolicy.metadata.resourceVersion = "5";
	abandonedPolicy.metadata.ownerReferences = [
		{ apiVersion: "v1", kind: "Namespace", name: site.namespace, uid },
	];
	abandonedPolicy.metadata.labels = {
		"app.kubernetes.io/managed-by": browserSiteWriter,
	};
	live.set("networkpolicies", abandonedPolicy);
	live.set("pod", { metadata: { name: "browser-acceptance-site-0" } });
	const before = deleted.length;
	assert.throws(
		() => retireBrowserSite(site.namespace, uid, kube, check),
		/PREVIEW_BROWSER_SITE_INVALID/,
	);
	assert.equal(deleted.length, before);
	assert.ok(live.has("networkpolicies"));
});

test("the real kubectl retires a terminating reader with named GET permissions", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "browser-acceptance-kubectl-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const version = spawnSync("kubectl", ["version", "--client"], {
		encoding: "utf8",
	});
	if (version.error?.code === "ENOENT") {
		t.skip("kubectl unavailable");
		return;
	}
	assert.equal(version.status, 0, version.stderr);
	const namespace = "agent-infra-preview-p2";
	const role = `/apis/rbac.authorization.k8s.io/v1/namespaces/${namespace}/rolebindings/browser-acceptance-site-reader`;
	const route = `/apis/networking.k8s.io/v1/namespaces/${namespace}/ingresses/browser-acceptance-site`;
	const serverSource = String.raw`
const {createServer} = require("node:http");
const {parentPort,workerData} = require("node:worker_threads");
const { namespace, uid, role, route, scenario } = workerData;
const groups = {
  "": { configmaps: "ConfigMap", pods: "Pod", services: "Service" },
  "rbac.authorization.k8s.io": { rolebindings: "RoleBinding", roles: "Role" },
  "networking.k8s.io": { ingresses: "Ingress", networkpolicies: "NetworkPolicy" },
  "apps": { statefulsets: "StatefulSet" },
  "cert-manager.io": { certificates: "Certificate" },
};
let roleDeleted = false, routeDeleted = false, reads = 0, roleGone = false;
const object = (kind, apiVersion, name, objectUid, resourceVersion, extra = {}) => ({
  kind, apiVersion, metadata: {
    name, namespace, uid: objectUid, resourceVersion, ...extra,
    labels: {"app.kubernetes.io/managed-by": "agent-infra-preview-writer"},
    ownerReferences: [{kind:"Namespace", apiVersion:"v1", name:namespace, uid}],
  }
});
const server = createServer(async (req, res) => {
  const url = new URL(req.url, "http://127.0.0.1");
  const {pathname} = url;
  const respond = (value, code = 200) => res.writeHead(code, {"content-type":"application/json"}).end(JSON.stringify(value));
  const status = (reason, code) => respond({kind:"Status",apiVersion:"v1",status:"Failure",reason,message:reason,code}, code);
  if (req.method === "GET" && pathname === "/observed") return respond({roleGone,routeDeleted,reads});
  if (req.method === "GET" && pathname === "/api/v1/namespaces/" + namespace)
    return respond({apiVersion:"v1",kind:"Namespace",metadata:{name:namespace,uid:roleDeleted && scenario === "namespace-replaced" ? "replacement" : uid}});
  if (req.method === "GET" && pathname === "/api")
    return respond({apiVersion:"v1",kind:"APIVersions",versions:["v1"]});
  if (req.method === "GET" && pathname === "/apis")
    return respond({apiVersion:"v1",kind:"APIGroupList",groups:Object.keys(groups).filter(Boolean).map(name=>({
      name, versions:[{groupVersion:name+"/v1",version:"v1"}], preferredVersion:{groupVersion:name+"/v1",version:"v1"},
    }))});
  if (req.method === "GET" && !pathname.includes("/namespaces/")) {
    const group = pathname === "/api/v1" ? "" : /^\/apis\/(.+)\/v1$/.exec(pathname)?.[1];
    if (group !== undefined && groups[group]) return respond({
      apiVersion:"v1",kind:"APIResourceList",groupVersion:group ? group+"/v1" : "v1",
      resources:Object.entries(groups[group]).map(([name,kind])=>({name,kind,namespaced:true,verbs:["get","delete","list","watch"]})),
    });
  }
  if (pathname === role && req.method === "GET") {
    if (roleDeleted) {
      reads++;
      if (scenario === "forbidden") return status("Forbidden",403);
      if (scenario === "unavailable") return status("ServiceUnavailable",503);
      if (scenario === "gone" && reads > 2) {
        roleGone = true;
        return status("NotFound",404);
      }
    }
    return respond(object("RoleBinding","rbac.authorization.k8s.io/v1","browser-acceptance-site-reader",
      roleDeleted && scenario === "replaced" ? "replacement" : "role-uid", roleDeleted ? "6" : "5",
      roleDeleted ? {deletionTimestamp:"2026-12-04T00:00:00Z"} : {}));
  }
  if (pathname === route && req.method === "GET")
    return routeDeleted ? status("NotFound",404) : respond(object("Ingress","networking.k8s.io/v1","browser-acceptance-site","route-uid","9"));
  if ((pathname === role || pathname === route) && req.method === "DELETE") {
    if (pathname === route && !roleGone) return status("Forbidden",403);
    let body = "";
    for await (const chunk of req) body += chunk;
    const { preconditions, propagationPolicy } = JSON.parse(body);
    if (propagationPolicy !== "Foreground" || preconditions.uid !== (pathname === role ? "role-uid" : "route-uid") ||
        preconditions.resourceVersion !== (pathname === role ? "5" : "9")) return status("Conflict",409);
    if (pathname === role) roleDeleted = true;
    else routeDeleted = true;
    return respond({apiVersion:"v1",kind:"Status",status:"Success"});
  }
  if (req.method === "GET" && /\/namespaces\/[^/]+\/[^/]+\/[^/]+$/.test(pathname)) return status("NotFound",404);
  status("Forbidden",403);
});
server.listen(0,"127.0.0.1",()=>parentPort.postMessage(server.address().port));
`;
	for (const scenario of [
		"gone",
		"forbidden",
		"unavailable",
		"replaced",
		"namespace-replaced",
		"timeout",
	]) {
		await t.test(scenario, async (subtest) => {
			const server = new Worker(serverSource, {
				eval: true,
				workerData: { namespace, uid, role, route, scenario },
			});
			subtest.after(() => server.terminate());
			const [port] = await once(server, "message");
			const kube = (args, input) => {
				const result = spawnSync(
					"kubectl",
					[
						"--kubeconfig=/dev/null",
						`--server=http://127.0.0.1:${port}`,
						`--cache-dir=${join(dir, scenario)}`,
						"--request-timeout=3s",
						...args,
					],
					{ input, encoding: "utf8" },
				);
				assert.equal(result.status, 0, result.stderr);
				return result.stdout;
			};
			if (scenario === "timeout") {
				let reads = 0;
				subtest.mock.method(performance, "now", () =>
					reads++ < 2 ? 0 : 31_000,
				);
			}
			const retire = () =>
				retireBrowserSite(namespace, uid, kube, () => {
					const live = JSON.parse(
						kube(["get", "--raw", "/api/v1/namespaces/" + namespace]),
					);
					assert.equal(live.metadata.uid, uid, "PREVIEW_BROWSER_SITE_INVALID");
				});
			if (scenario === "gone") assert.doesNotThrow(retire);
			else
				assert.throws(
					retire,
					scenario === "forbidden"
						? /Forbidden/
						: scenario === "unavailable"
							? /ServiceUnavailable/
							: /PREVIEW_BROWSER_SITE_INVALID/,
				);
			const status = await fetch(`http://127.0.0.1:${port}/observed`).then(
				(response) => response.json(),
			);
			assert.equal(status.roleGone, scenario === "gone");
			assert.equal(status.routeDeleted, scenario === "gone");
			if (scenario === "namespace-replaced") assert.equal(status.reads, 0);
			else assert.ok(status.reads >= (scenario === "gone" ? 3 : 1));
		});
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
	for (const object of rendered.filter((item) =>
		item?.metadata?.name?.startsWith(name),
	)) {
		object.metadata.uid = object.kind + "-uid";
		object.metadata.labels = {
			...object.metadata.labels,
			"app.kubernetes.io/managed-by": browserSiteWriter,
		};
		object.metadata.ownerReferences = [
			{ apiVersion: "v1", kind: "Namespace", name: ns, uid },
		];
	}
	const owner = find("StatefulSet");
	Object.assign(owner.metadata, { uid: "set-uid", generation: 1 });
	owner.status = { readyReplicas: 1, observedGeneration: 1 };
	const pod = {
		metadata: {
			name: name + "-0",
			namespace: ns,
			uid: podUid,
			labels: owner.spec.template.metadata.labels,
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
	const policy = find("NetworkPolicy");
	const reader = (kind) =>
		rendered.find(
			(object) =>
				object?.kind === kind && object.metadata?.name === name + "-reader",
		);
	const role = reader("Role");
	const rolebinding = reader("RoleBinding");
	const additional = [];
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
		networkpolicy: policy,
		role,
		rolebinding,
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
		if (args[1] === "networkpolicy" && args[2] === "-n")
			return JSON.stringify({ items: [policy, ...additional] });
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
	const operatorUser = `preview-browser-p2-${"a".repeat(40)}`;
	const legacyUser = rolebinding.subjects[0].name;
	rolebinding.subjects[0].name = operatorUser;
	const operatorProof = await verifyPreviewBrowserSite(
		{ ...project, operatorUser },
		1,
		kube,
		probe,
	);
	rolebinding.subjects[0].name = legacyUser;
	assert.equal(operatorProof.operatorUser, operatorUser);
	const legacyProof = marker.data.browserSite;
	marker.data.browserSite = Buffer.from(JSON.stringify(operatorProof)).toString(
		"base64",
	);
	let activeUser = operatorUser;
	let extraSecret = false;
	const operatorKube = (args, input) => {
		if (args[0] === "auth")
			return JSON.stringify({
				apiVersion: "authentication.k8s.io/v1",
				kind: "SelfSubjectReview",
				status: {
					userInfo: { username: activeUser, groups: ["system:authenticated"] },
				},
			});
		if (args[0] === "create") {
			const review = JSON.parse(input);
			if (review.kind === "SelfSubjectRulesReview")
				return JSON.stringify({
					...review,
					status: {
						incomplete: false,
						resourceRules: [],
						nonResourceRules: [],
					},
				});
			assert.equal(review.kind, "SelfSubjectAccessReview");
			const { group, namespace, name, resource, verb } =
				review.spec.resourceAttributes;
			const allowed =
				verb === "get" &&
				((resource === "namespaces" && name === ns) ||
					(namespace === ns &&
						((resource === "pods" && name === "browser-acceptance-site-0") ||
							(group === "apps" &&
								resource === "statefulsets" &&
								name === "browser-acceptance-site") ||
							(resource === "secrets" &&
								(name === "preview-slot-status" || extraSecret)))));
			return JSON.stringify({ ...review, status: { allowed } });
		}
		if (
			args[0] === "get" &&
			args[1] === "namespace" &&
			args.includes("jsonpath={.metadata.uid}")
		)
			return uid;
		return kube(args);
	};
	assert.deepEqual(readPreviewBrowserEvidence("p2", operatorKube), [
		startup,
		readback,
	]);
	activeUser = "different-user";
	assert.throws(
		() => readPreviewBrowserEvidence("p2", operatorKube),
		/OPERATOR_ACCESS_UNVERIFIED/u,
	);
	activeUser = operatorUser;
	extraSecret = true;
	assert.throws(
		() => readPreviewBrowserEvidence("p2", operatorKube),
		/OPERATOR_ACCESS_UNVERIFIED/u,
	);
	marker.data.browserSite = legacyProof;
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
		[service.metadata.ownerReferences[0], "uid", "production"],
		[rolebinding.subjects[0], "name", "foreign-user"],
		[policy.spec, "egress", [{}]],
		[endpoints.subsets[0].addresses[0].targetRef, "uid", "foreign-pod"],
		[readback.receipt, "businessBody", "untrusted-log-line"],
	]) {
		const previous = object[key];
		object[key] = bad;
		await assert.rejects(verifyPreviewBrowserSite(project, 1, kube, probe));
		object[key] = previous;
	}
	additional.push({
		metadata: { namespace: ns, uid: "extra" },
		spec: { podSelector: {}, ingress: [{}] },
	});
	await assert.rejects(
		verifyPreviewBrowserSite(project, 1, kube, probe),
		/PREVIEW_BROWSER_SITE_UNVERIFIED/,
	);
	additional.pop();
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

test("the installer admits a registered fixture, grants only named access, and reverses its existing-policy exceptions", async (t) => {
	const f = await chartFixture(t, "p2");
	const site = { ...f.site, namespaceUid: undefined };
	const namespace = site.namespace;
	const privateSource = "b".repeat(40);
	const storageClass = "p2-preview-storage";
	const { previewInputVolumeValidation } = await import(
		"../deploy/ack/preview-input-guards.ts"
	);
	const control = "agent-infra-preview-control";
	const alias = "agent-infra-preview-p2";
	const registration = {
		schemaVersion: 1,
		slot: site.slot,
		namespace,
		clusterUid: site.clusterUid,
		...site.registration,
	};
	const key = (kind, name, ns = "") => [kind.toLowerCase(), ns, name].join("/");
	const objects = new Map();
	const changes = [];
	let uidCounter = 0;
	const present = (item) =>
		objects.has(key(item.kind, item.metadata.name, item.metadata.namespace));
	const put = (kind, name, ns, body) => {
		const object = {
			kind,
			...body,
			metadata: {
				...body.metadata,
				...(ns && { namespace: ns }),
				name,
				uid: `aabbccdd-0000-0000-0000-${(++uidCounter).toString(16).padStart(12, "0")}`,
				resourceVersion: "1",
				generation: 1,
			},
		};
		if (kind === "ValidatingAdmissionPolicy")
			object.status = { observedGeneration: 1, typeChecking: {} };
		objects.set(key(kind, name, ns), object);
		return object;
	};
	const original = put(
		"ValidatingAdmissionPolicy",
		alias + "-resource-scope",
		"",
		{
			apiVersion: "admissionregistration.k8s.io/v1",
			spec: {
				failurePolicy: "Fail",
				matchConditions: [{ name: "slot-scope", expression: "original" }],
				validations: [
					{ message: "P2_INGRESS_SCOPE", expression: "original" },
					previewInputVolumeValidation("p2", storageClass),
				],
			},
		},
	);
	const deployer = put("ClusterRole", alias + "-deployer", "", {
		apiVersion: "rbac.authorization.k8s.io/v1",
		rules: [{ apiGroups: [""], resources: ["pods"], verbs: ["get"] }],
	});
	const singular = new Map([
		["rolebindings", "rolebinding"],
		["ingresses", "ingress"],
		["statefulsets", "statefulset"],
		["certificates", "certificate"],
		["services", "service"],
		["networkpolicies", "networkpolicy"],
		["roles", "role"],
		["configmaps", "configmap"],
	]);
	let unreadable;
	const kube = (args, input) => {
		if (args[0] === "get" && args[2] === "kube-system") return site.clusterUid;
		if (args[0] === "get") {
			const at = args.indexOf("-n");
			if (args[1] === unreadable) throw Error("configured read unavailable");
			const object = objects.get(
				key(
					singular.get(args[1]) ?? args[1],
					args[2],
					at === -1 ? "" : args[at + 1],
				),
			);
			return object ? JSON.stringify(object) : "";
		}
		if (args[0] === "wait") return "observed";
		changes.push(args[0]);
		if (args[0] === "create") {
			const { kind, metadata, ...fields } = JSON.parse(input);
			assert.ok(!objects.has(key(kind, metadata.name, metadata.namespace)));
			put(kind, metadata.name, metadata.namespace, { ...fields, metadata });
			changes.push(kind);
			return metadata.name;
		}
		if (args[0] === "patch") {
			const object = objects.get(key(args[1], args[2]));
			const [uid, version, patch] = JSON.parse(args[args.indexOf("-p") + 1]);
			assert.equal(uid.value, object.metadata.uid);
			assert.equal(version.value, object.metadata.resourceVersion);
			if (patch.path === "/rules") object.rules = patch.value;
			else if (patch.path === "/metadata/annotations")
				object.metadata.annotations = patch.value;
			else object.spec.matchConditions = patch.value;
			return args[2];
		}
		assert.deepEqual(args.slice(0, 2), ["delete", "--raw"]);
		const { preconditions } = JSON.parse(input);
		const [targetKey, target] = [...objects].find(
			([, item]) => item.metadata.uid === preconditions.uid,
		);
		assert.equal(
			target.metadata.resourceVersion,
			preconditions.resourceVersion,
		);
		assert.ok(args[2].endsWith("/" + target.metadata.name));
		if (target.metadata.namespace)
			assert.ok(
				args[2].includes("/namespaces/" + target.metadata.namespace + "/"),
			);
		objects.delete(targetKey);
		return target.metadata.name;
	};
	assert.throws(
		() =>
			configurePreviewBrowserSite(
				site,
				{ ...registration, slot: "p5" },
				"configure",
				kube,
				privateSource,
				storageClass,
			),
		/CONTROL_INVALID/,
	);
	assert.throws(
		() =>
			configurePreviewBrowserSite(
				site,
				{ ...registration, namespaceUid: uid },
				"configure",
				kube,
				privateSource,
				storageClass,
			),
		/CONTROL_INVALID/,
	);
	assert.throws(
		() =>
			configurePreviewBrowserSite(
				site,
				registration,
				"configure",
				kube,
				privateSource,
				"p5-storage",
			),
		/CONTROL_INVALID/,
	);
	assert.deepEqual(changes, []);
	configurePreviewBrowserSite(
		site,
		registration,
		"configure",
		kube,
		privateSource,
		storageClass,
	);
	assert.deepEqual(changes.slice(-2), ["ConfigMap", "patch"]);
	assert.equal(original.spec.matchConditions[0].expression, "original");
	assert.match(
		original.spec.matchConditions[1].expression,
		/agent-infra-preview-p2.*ingresses.*browser-acceptance-site/,
	);
	const receiptName = browserSiteAdmissionName(site.host);
	assert.equal(precheckBrowserSite(site, "feature", false, kube), undefined);
	const permit = objects.get(
		key("Role", alias + "-browser-acceptance", control),
	);
	assert.deepEqual(permit.rules, [
		{
			apiGroups: [""],
			resources: ["configmaps"],
			resourceNames: [receiptName],
			verbs: ["get"],
		},
	]);
	const ingress = objects.get(
		key("ValidatingAdmissionPolicy", alias + "-browser-acceptance-ingress"),
	);
	assert.match(ingress.spec.validations[1].expression, /new-magic-nginx/);
	assert.ok(ingress.spec.validations[1].expression.includes(site.host));
	const binding = objects.get(
		key("ValidatingAdmissionPolicyBinding", ingress.metadata.name),
	);
	assert.equal(binding.spec.paramRef.parameterNotFoundAction, "Deny");
	assert.equal(binding.spec.paramRef.name, receiptName);
	const before = changes.length;
	configurePreviewBrowserSite(
		site,
		registration,
		"configure",
		kube,
		privateSource,
		storageClass,
	);
	assert.equal(changes.length, before);
	const target = put("Namespace", namespace, "", {
		apiVersion: "v1",
		metadata: { labels: { "agent-infra.agora.io/environment": site.slot } },
	});
	const workload = [
		[
			"RoleBinding",
			"rbac.authorization.k8s.io/v1",
			"browser-acceptance-site-reader",
		],
		["Ingress", "networking.k8s.io/v1", "browser-acceptance-site"],
		["StatefulSet", "apps/v1", "browser-acceptance-site"],
	].map(([kind, apiVersion, name]) =>
		put(kind, name, namespace, {
			apiVersion,
			metadata: {
				labels: { "app.kubernetes.io/managed-by": browserSiteWriter },
				ownerReferences: [
					{
						apiVersion: "v1",
						kind: "Namespace",
						name: namespace,
						uid: target.metadata.uid,
					},
				],
			},
		}),
	);
	assert.equal(
		objects.has(key("ConfigMap", "browser-acceptance-site", namespace)),
		false,
	);
	const [grant, route] = workload;
	const owner = route.metadata.ownerReferences[0];
	owner.uid = "other-namespace-instance";
	assert.throws(
		() =>
			configurePreviewBrowserSite(
				site,
				registration,
				"revoke",
				kube,
				privateSource,
			),
		/PREVIEW_BROWSER_SITE_INVALID/,
	);
	assert.ok(present(grant));
	assert.ok(present(route));
	assert.ok(present(ingress));
	owner.uid = target.metadata.uid;
	unreadable = "statefulsets";
	assert.throws(
		() =>
			configurePreviewBrowserSite(
				site,
				registration,
				"revoke",
				kube,
				privateSource,
			),
		/configured read unavailable/,
	);
	assert.ok(workload.every((item) => present(item)));
	assert.ok(present(ingress));
	unreadable = undefined;
	configurePreviewBrowserSite(
		site,
		registration,
		"revoke",
		kube,
		privateSource,
	);
	assert.ok(workload.every((item) => !present(item)));
	assert.deepEqual(original.spec.matchConditions, [
		{ name: "slot-scope", expression: "original" },
	]);
	assert.equal(deployer.rules.length, 1);
	assert.equal(objects.size, 3);
	assert.equal(objects.has(key("ConfigMap", receiptName, control)), false);
	const after = changes.length;
	configurePreviewBrowserSite(
		site,
		registration,
		"revoke",
		kube,
		privateSource,
	);
	assert.equal(changes.length, after);
});

test("independent site UID pins survive precheck and reject cross-branch replacement", async (t) => {
	const f = await chartFixture(t, "p5");
	const branch = "feature/current";
	const live = {
		name: f.site.namespace,
		uid,
		labels: { "agent-infra.agora.io/environment": "p5" },
		annotations: {
			"agent-infra.agora.io/p5-created-branch-sha256": createHash("sha256")
				.update(branch)
				.digest("hex"),
		},
	};
	for (const [sitePin, admissionPin] of [
		[uid, undefined],
		[undefined, uid],
		[uid, uid],
		[undefined, undefined],
	]) {
		const site = { ...f.site, namespaceUid: sitePin };
		const caller = (args) => {
			if (args[2] === "kube-system") return site.clusterUid;
			if (args[1] === "namespace") return JSON.stringify({ metadata: live });
			assert.equal(args[2], browserSiteAdmissionName(site.host));
			return JSON.stringify({
				apiVersion: "v1",
				kind: "ConfigMap",
				immutable: true,
				metadata: {
					name: args[2],
					namespace: "agent-infra-preview-control",
					uid: "registration",
				},
				data: {
					"registration.json": JSON.stringify({
						schemaVersion: 1,
						slot: site.slot,
						namespace: site.namespace,
						clusterUid: site.clusterUid,
						namespaceUid: admissionPin,
						...site.registration,
					}),
				},
			});
		};
		assert.equal(
			precheckBrowserSite(site, branch, true, caller),
			sitePin ?? admissionPin,
		);
		if (sitePin || admissionPin)
			assert.throws(
				() => precheckBrowserSite(site, "feature/foreign", true, caller),
				/PREVIEW_BROWSER_SITE_INVALID/,
			);
		else
			assert.equal(
				precheckBrowserSite(site, "feature/foreign", true, caller),
				undefined,
			);
	}
});
