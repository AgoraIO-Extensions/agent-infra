import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { X509Certificate } from "node:crypto";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parsePreviewBrowserSite } from "../deploy/ack/preview-browser-acceptance-site.ts";
import { prepareBrowserOperator } from "../deploy/ack/preview-browser-operator.ts";
import { auditOperatorBindings } from "../deploy/ack/preview-browser-operator-access.ts";

const command = "deploy/ack/preview-browser-acceptance-control.ts";

function localInbox(t) {
	const root = realpathSync(
		mkdtempSync(join(tmpdir(), "browser-operator-test-")),
	);
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const inbox = join(root, ".local/state/agent-infra/private/inbox");
	mkdirSync(inbox, { recursive: true, mode: 0o700 });
	return { root, inbox, env: { ...process.env, HOME: root } };
}

test("reserve-operator produces a new slot-specific identity with a private key only in the inbox", (t) => {
	const { inbox, env } = localInbox(t);
	assert.notEqual(
		inbox,
		join(homedir(), ".local/state/agent-infra/private/inbox"),
	);
	const directory = join(inbox, "reservation");
	const run = (path) =>
		spawnSync(process.execPath, [command, "reserve-operator", "p2", path], {
			env,
			encoding: "utf8",
		});
	const result = run(directory);
	assert.equal(result.status, 0, result.stderr);
	assert.match(result.stdout.trim(), /^preview-browser-p2-[a-f0-9]{40}$/u);
	assert.equal(lstatSync(directory).mode & 0o777, 0o700);
	const key = join(directory, "client-key.pem");
	assert.equal(lstatSync(key).mode & 0o777, 0o600);
	execFileSync("openssl", ["pkey", "-in", key, "-check", "-noout"], {
		stdio: "pipe",
	});
	assert.notEqual(run(directory).status, 0);
	assert.notEqual(run(join(inbox, "..", "escaped")).status, 0);
});

const clusterUid = "11111111-1111-4111-8111-111111111111";
const namespaceUid = "22222222-2222-4222-8222-222222222222";
const csrUid = "33333333-3333-4333-8333-333333333333";
const source = "1".repeat(40);
const apiVersion = "certificates.k8s.io/v1";
const rbac = "rbac.authorization.k8s.io/v1";
const issuer = {
	username: "approved-installer",
	groups: ["system:authenticated"],
};

function fixture(t) {
	const { root, inbox, env } = localInbox(t);
	const dir = join(inbox, "request");
	const { stdout, stderr, status } = spawnSync(
		process.execPath,
		[command, "reserve-operator", "p2", dir],
		{ env, encoding: "utf8" },
	);
	assert.equal(status, 0, stderr);
	const user = stdout.trim();
	const namespace = "agent-infra-preview-p2";
	let csr;
	let createCount = 0;
	let approvalCount = 0;
	const mode = {};
	const expires = new Date(Date.now() + 4 * 60 * 60 * 1000)
		.toISOString()
		.replace(/\.\d{3}Z$/u, "Z");
	const config = {
		schemaVersion: 1,
		slot: "p2",
		origin: "https://fixture.example.org",
		accessRule: "fixture",
		expiresAt: expires,
		namespaceUid,
		runs: [
			{ template: "claude", id: clusterUid, readDelayMs: 0 },
			{ template: "opencode", id: namespaceUid, readDelayMs: 0 },
		],
	};
	const lane = {
		environment: "p2",
		namespace,
		cluster: { kubeSystemUid: clusterUid },
		productionHosts: ["production.example.org"],
		browserAcceptanceSite: {
			origin: config.origin,
			accessRule: config.accessRule,
			controllerNamespace: "ingress",
			issuer: "test-ca",
			sandboxCidrs: ["192.0.2.0/24"],
			operatorCidrs: ["198.51.100.10/32"],
			operatorUser: user,
		},
	};
	const site = parsePreviewBrowserSite("p2", config, lane, {
		publicOrigin: "https://preview.example.org",
	});
	const transport = {
		server: "https://kube.example.org",
		"certificate-authority-data": "dGVzdA==",
	};
	const review = (authInput) => {
		const request = JSON.parse(authInput);
		if (request.kind === "SelfSubjectRulesReview") {
			return JSON.stringify({
				...request,
				status: {
					incomplete: Boolean(mode.incomplete),
					resourceRules: [],
					nonResourceRules: [],
				},
			});
		}
		const attributes = request.spec.resourceAttributes;
		const allowed = Boolean(
			mode.authorizerAllowsSecret && attributes.resource === "secrets",
		);
		return JSON.stringify({ ...request, status: { allowed } });
	};
	const whoami = (identity) =>
		JSON.stringify({
			apiVersion: "authentication.k8s.io/v1",
			kind: "SelfSubjectReview",
			status: { userInfo: identity },
		});
	const kube = (args, input) => {
		if (args[0] === "config")
			return JSON.stringify({
				apiVersion: "v1",
				kind: "Config",
				"current-context": "issuer",
				contexts: [
					{ name: "issuer", context: { cluster: "issuer", user: "issuer" } },
				],
				clusters: [{ name: "issuer", cluster: transport }],
				users: [
					{ name: "issuer", user: { exec: { command: "issuer-login" } } },
				],
			});
		if (args[0] === "auth") return whoami(issuer);
		if (args[0] === "get" && args[1] === "--raw") {
			const kind = args[2].includes("clusterrolebindings")
				? "ClusterRoleBinding"
				: "RoleBinding";
			const inherited =
				mode.inherited && kind === "ClusterRoleBinding"
					? [
							{
								kind,
								apiVersion: rbac,
								metadata: { name: "unsafe" },
								roleRef: {
									apiGroup: rbac.split("/")[0],
									kind: "ClusterRole",
									name: "cluster-admin",
								},
								subjects: [{ kind: "Group", name: "system:authenticated" }],
							},
						]
					: [];
			return JSON.stringify({
				apiVersion: rbac,
				kind: `${kind}List`,
				metadata: { resourceVersion: "1" },
				items: inherited,
			});
		}
		if (
			args[0] === "get" &&
			args[1].startsWith("certificatesigningrequests.")
		) {
			if (csr && mode.failFirstRead) {
				mode.failFirstRead = false;
				throw new Error("fixture lost first read");
			}
			if (csr && mode.replaceOnFirstRead) {
				mode.replaceOnFirstRead = false;
				csr.metadata.uid = namespaceUid;
			}
			return csr ? JSON.stringify(csr) : "";
		}
		if (
			args[2]?.includes("accessreviews") ||
			args[2]?.includes("selfsubjectrulesreviews")
		)
			return review(input);
		if (
			args[0] === "create" &&
			args[2] === `/apis/${apiVersion}/certificatesigningrequests`
		) {
			createCount++;
			const body = JSON.parse(input);
			const raw = Buffer.from(body.spec.request, "base64");
			const proof = execFileSync(
				"openssl",
				["req", "-verify", "-subject", "-nameopt", "RFC2253", "-noout"],
				{ input: raw, encoding: "utf8", stdio: "pipe" },
			);
			assert.equal(proof.trim().split("\n").at(-1), `subject=CN=${user}`);
			assert.equal(body.spec.signerName, "kubernetes.io/kube-apiserver-client");
			assert.equal(body.spec.expirationSeconds, 7200);
			assert.deepEqual(body.spec.usages, ["client auth"]);
			csr = {
				...body,
				metadata: {
					...body.metadata,
					uid: csrUid,
					resourceVersion: "2",
					creationTimestamp: new Date().toISOString(),
				},
				spec: { ...body.spec, ...issuer },
			};
			if (mode.lostCreate) throw new Error("fixture lost response");
			return JSON.stringify(csr);
		}
		if (args[0] === "replace" && args[2].endsWith("/approval")) {
			approvalCount++;
			if (mode.lostBeforeApproval)
				throw new Error("fixture lost approval request");
			const body = JSON.parse(input);
			assert.equal(body.metadata.uid, csrUid);
			assert.equal(body.metadata.resourceVersion, "2");
			csr = { ...body, metadata: { ...body.metadata, resourceVersion: "3" } };
			if (mode.lostApproval) throw new Error("fixture lost approval response");
			return JSON.stringify(csr);
		}
		throw new Error(`unexpected API ${args.join(" ")}`);
	};
	const connect = (path) => {
		const consumer = JSON.parse(readFileSync(path, "utf8"));
		assert.deepEqual(consumer.clusters[0].cluster, transport);
		assert.equal(consumer.contexts[0].context.namespace, namespace);
		assert.deepEqual(Object.keys(consumer.users[0].user).sort(), [
			"client-certificate-data",
			"client-key-data",
		]);
		return (args, input) =>
			args[0] === "auth"
				? whoami({ username: user, groups: mode.groups ?? issuer.groups })
				: review(input);
	};
	const run = async (options = {}) => {
		const previous = process.env.HOME;
		process.env.HOME = env.HOME;
		try {
			return await prepareBrowserOperator(
				options.site ?? site,
				options.source ?? source,
				{ namespaceUid: options.uid ?? namespaceUid, installationId: csrUid },
				options.issuer ?? issuer.username,
				dir,
				kube,
				options.fence ?? (() => {}),
				connect,
			);
		} finally {
			process.env.HOME = previous;
		}
	};
	const sign = (
		extensions = "extendedKeyUsage=clientAuth\nbasicConstraints=CA:FALSE\n",
	) => {
		const cert = signFixtureCert(
			root,
			Buffer.from(csr.spec.request, "base64"),
			extensions,
		);
		csr.status.certificate = cert.toString("base64");
		csr.metadata.resourceVersion = "4";
		return cert;
	};
	return {
		dir,
		mode,
		site,
		config,
		lane,
		user,
		run,
		sign,
		get csr() {
			return csr;
		},
		get creates() {
			return createCount;
		},
		get approvals() {
			return approvalCount;
		},
	};
}

function signFixtureCert(root, csr, extensions) {
	const home = join(root, "fixture-ca");
	mkdirSync(home, { recursive: true });
	const path = (name) => join(home, name);
	const openssl = (args, input) =>
		execFileSync("openssl", args, { input, stdio: "pipe" });
	if (!existsSync(path("capem"))) {
		openssl([
			"req",
			"-new",
			"-x509",
			"-nodes",
			"-newkey",
			"rsa:2048",
			"-subj",
			"/CN=Fixture CA",
			"-keyout",
			path("cakey"),
			"-out",
			path("capem"),
		]);
		writeFileSync(path("index"), "");
		writeFileSync(path("serial"), "01\n");
	}
	writeFileSync(path("request"), csr);
	writeFileSync(
		path("config"),
		`[ ca ]
default_ca = issuer
[ issuer ]
certificate = ${path("capem")}
private_key = ${path("cakey")}
database = ${path("index")}
serial = ${path("serial")}
new_certs_dir = ${home}
default_md = sha256
policy = subject
unique_subject = no
x509_extensions = ext
[ subject ]
commonName = supplied
organizationName = optional
[ ext ]
${extensions}`,
	);
	const time = (milliseconds) =>
		new Date(milliseconds).toISOString().replace(/[-:T]/gu, "").slice(0, 14) +
		"Z";
	return openssl([
		"ca",
		"-batch",
		"-notext",
		"-config",
		path("config"),
		"-in",
		path("request"),
		"-startdate",
		time(Date.now() - 30_000),
		"-enddate",
		time(Date.now() + 1200_000),
	]);
}

test("native RBAC lists omit item types and preserve original named grants", (t) => {
	const data = fixture(t);
	const namespace = data.site.namespace;
	const group = "rbac.authorization.k8s.io";
	const fixtureName = "browser-acceptance-site";
	const operator = `${namespace}-browser-acceptance-operator`;
	const reader = `${fixtureName}-reader`;
	const owner = {
		apiVersion: "v1",
		kind: "Namespace",
		name: namespace,
		uid: namespaceUid,
	};
	const subject = { apiGroup: group, kind: "User", name: data.user };
	const reference = (kind, name) => ({ apiGroup: group, kind, name });
	const managed = {
		namespace,
		uid: csrUid,
		labels: { "app.kubernetes.io/managed-by": "agent-infra-preview-writer" },
		ownerReferences: [owner],
	};
	const basic = {
		metadata: { name: "system:basic-user" },
		roleRef: reference("ClusterRole", "system:basic-user"),
		subjects: [
			{ apiGroup: group, kind: "Group", name: "system:authenticated" },
		],
	};
	const clusterGrant = {
		metadata: { name: operator },
		roleRef: reference("ClusterRole", operator),
		subjects: [subject],
	};
	const readerGrant = {
		metadata: { name: reader, ...managed },
		roleRef: reference("Role", reader),
		subjects: [subject],
	};
	const otherGrant = {
		...readerGrant,
		subjects: [{ ...subject, name: "other-user" }],
	};
	const rule = (apiGroup, resources, name) => ({
		apiGroups: [apiGroup],
		resources,
		resourceNames: [name],
		verbs: ["get"],
	});
	const rules = [
		rule("", ["pods", "pods/log"], `${fixtureName}-0`),
		rule("apps", ["statefulsets"], fixtureName),
		rule("", ["secrets"], "preview-slot-status"),
	];
	const lists = {
		clusterrolebindings: { kind: "ClusterRoleBindingList", items: [basic] },
		rolebindings: { kind: "RoleBindingList", items: [otherGrant] },
	};
	const objects = {
		"system:basic-user": {
			kind: "ClusterRole",
			metadata: { name: "system:basic-user" },
			rules: [
				{
					verbs: ["create"],
					apiGroups: ["authentication.k8s.io"],
					resources: ["selfsubjectreviews"],
				},
			],
		},
		[operator]: {
			kind: "ClusterRole",
			metadata: { name: operator },
			rules: [rule("", ["namespaces"], namespace)],
		},
		[reader]: { kind: "Role", metadata: { name: reader, ...managed }, rules },
	};
	const kube = (args) => {
		assert.deepEqual(args.slice(0, 2), ["get", "--raw"]);
		const name = args[2].split("/").at(-1).split("?")[0];
		return JSON.stringify({
			apiVersion: rbac,
			metadata: { resourceVersion: "91" },
			...(lists[name] ?? objects[name]),
		});
	};
	assert.equal(auditOperatorBindings(kube, "p2", data.user), "unbound");
	lists.clusterrolebindings.items.push(clusterGrant);
	assert.equal(
		auditOperatorBindings(kube, "p2", data.user, namespaceUid),
		"configured",
	);
	lists.rolebindings.items.push(readerGrant);
	assert.equal(
		auditOperatorBindings(kube, "p2", data.user, namespaceUid),
		"deployed",
	);
	basic.kind = "RoleBinding";
	assert.throws(
		() => auditOperatorBindings(kube, "p2", data.user, namespaceUid),
		/ACCESS_UNVERIFIED/u,
	);
	basic.kind = "ClusterRoleBinding";
	readerGrant.apiVersion = "rbac.authorization.k8s.io/v1beta1";
	assert.throws(
		() => auditOperatorBindings(kube, "p2", data.user, namespaceUid),
		/ACCESS_UNVERIFIED/u,
	);
	readerGrant.apiVersion = rbac;
	rules.push(rule("", ["secrets"], "*"));
	assert.throws(
		() => auditOperatorBindings(kube, "p2", data.user, namespaceUid),
		/ACCESS_UNVERIFIED/u,
	);
});

test("a successful create response pins its UID before the first read", async (t) => {
	for (const scenario of ["failFirstRead", "replaceOnFirstRead"]) {
		const data = fixture(t);
		data.mode[scenario] = true;
		await assert.rejects(data.run());
		const pin = JSON.parse(readFileSync(join(data.dir, "csr.json"), "utf8"));
		assert.equal(pin.uid, csrUid);
		assert.equal(pin.resourceVersion, "2");
		data.csr.metadata.uid = namespaceUid;
		await assert.rejects(data.run(), /OPERATOR_INVALID/u);
		assert.equal(data.approvals, 0);
	}
});

test("a signed CSR with a public marker cannot stand in for this command's approval", async (t) => {
	const data = fixture(t);
	data.mode.lostCreate = true;
	await assert.rejects(data.run(), /CREATE_OUTCOME_UNKNOWN/u);
	data.csr.status = {
		conditions: [
			{
				type: "Approved",
				status: "True",
				reason: "PreviewBrowserAcceptanceOperator",
				message:
					data.csr.metadata.annotations[
						"agent-infra.agora.io/browser-operator-binding"
					],
				lastUpdateTime: new Date().toISOString(),
			},
		],
	};
	data.sign();
	await assert.rejects(data.run(), /CSR_REJECTED/u);
	assert.equal(data.approvals, 0);
	assert.equal(existsSync(join(data.dir, "operator.json")), false);
});

test("an unknown create and approval are reconciled once against the exact native request", async (t) => {
	const data = fixture(t);
	data.mode.lostCreate = true;
	await assert.rejects(data.run(), /CREATE_OUTCOME_UNKNOWN/u);
	data.mode.lostApproval = true;
	await assert.rejects(data.run(), /APPROVAL_OUTCOME_UNKNOWN/u);
	assert.equal(data.creates, 1);
	assert.equal(data.approvals, 1);
	await assert.rejects(data.run(), /SIGNING_PENDING/u);
	const cert = data.sign();
	await data.run();
	await data.run();
	const receipt = JSON.parse(
		readFileSync(join(data.dir, "receipt.json"), "utf8"),
	);
	assert.equal(receipt.csrUid, csrUid);
	assert.equal(receipt.resourceVersion, "4");
	assert.equal(receipt.fingerprint, new X509Certificate(cert).fingerprint256);
	assert.equal(receipt.binding.user, data.user);
	assert.deepEqual(receipt.approval.approver, issuer);
	assert.equal(receipt.approval.uid, csrUid);
	assert.equal(receipt.approval.resourceVersion, "2");
	assert.equal(receipt.approval.id, data.csr.status.conditions[0].message);
	assert.equal(lstatSync(join(data.dir, "approval.json")).mode & 0o777, 0o600);
	assert.equal(lstatSync(join(data.dir, "operator.json")).mode & 0o777, 0o600);
	assert.equal(data.creates, 1);
	assert.equal(data.approvals, 1);
});

test("an unconfirmed approval with no matching result stays unknown without another PUT", async (t) => {
	const data = fixture(t);
	data.mode.lostBeforeApproval = true;
	await assert.rejects(data.run(), /APPROVAL_OUTCOME_UNKNOWN/u);
	data.mode.lostBeforeApproval = false;
	await assert.rejects(data.run(), /APPROVAL_OUTCOME_UNKNOWN/u);
	assert.equal(data.approvals, 1);
	assert.equal(existsSync(join(data.dir, "operator.json")), false);
});

test("the prepared privilege and provenance fences reject before CSR writes", async (t) => {
	const data = fixture(t);
	const wrongSlot = { ...data.site, slot: "p3" };
	await assert.rejects(data.run({ site: wrongSlot }));
	await assert.rejects(data.run({ uid: clusterUid }));
	await assert.rejects(data.run({ issuer: "wrong-installer" }));
	await assert.rejects(
		data.run({
			fence: () => {
				throw new Error("namespace or approved source changed");
			},
		}),
		/approved source changed/u,
	);
	data.mode.inherited = true;
	await assert.rejects(data.run(), /ACCESS_UNVERIFIED/u);
	data.mode.inherited = false;
	data.mode.authorizerAllowsSecret = true;
	await assert.rejects(data.run(), /ACCESS_UNVERIFIED/u);
	assert.equal(data.creates, 0);
	assert.equal(data.approvals, 0);
});

test("a different UID, signer, certificate purpose or group cannot complete a reserved issuance", async (t) => {
	const data = fixture(t);
	await assert.rejects(data.run(), /SIGNING_PENDING/u);
	data.csr.metadata.uid = namespaceUid;
	await assert.rejects(data.run(), /OPERATOR_INVALID/u);
	data.csr.metadata.uid = csrUid;
	data.csr.spec.signerName = "kubernetes.io/kubelet-serving";
	await assert.rejects(data.run(), /OPERATOR_INVALID/u);
	data.csr.spec.signerName = "kubernetes.io/kube-apiserver-client";
	data.sign("extendedKeyUsage=serverAuth\nbasicConstraints=CA:FALSE\n");
	await assert.rejects(data.run(), /OPERATOR_INVALID/u);
	data.sign();
	data.mode.incomplete = true;
	await assert.rejects(data.run(), /ACCESS_UNVERIFIED/u);
	data.mode.incomplete = false;
	data.mode.groups = ["system:authenticated", "system:masters"];
	await assert.rejects(data.run(), /ACCESS_UNVERIFIED/u);
	assert.equal(existsSync(join(data.dir, "operator.json")), false);
	assert.equal(data.approvals, 1);
});

test("the original supply command verifies private main and the selected namespace before touching a CSR", (t) => {
	const { root, inbox, env } = localInbox(t);
	const checkout = join(root, "helm");
	const laneRoot = join(checkout, "agent-infra");
	const laneDir = join(laneRoot, "environments/p1");
	mkdirSync(laneDir, { recursive: true });
	const directory = join(inbox, "reservation");
	const reserve = spawnSync(
		process.execPath,
		[command, "reserve-operator", "p1", directory],
		{ env, encoding: "utf8" },
	);
	assert.equal(reserve.status, 0, reserve.stderr);
	const namespace = "agent-infra-preview-p1";
	const registration = {
		origin: "https://fixture.example.org",
		accessRule: "fixture",
		controllerNamespace: "ingress",
		issuer: "test-ca",
		sandboxCidrs: ["192.0.2.0/24"],
		operatorCidrs: ["198.51.100.10/32"],
		operatorUser: reserve.stdout.trim(),
	};
	const writeJson = (path, value) =>
		writeFileSync(path, JSON.stringify(value), { mode: 0o600 });
	writeJson(join(laneDir, "lane.json"), {
		environment: "p1",
		namespace,
		cluster: { kubeSystemUid: clusterUid },
		productionHosts: [],
		browserAcceptanceSite: registration,
	});
	writeJson(join(laneDir, "browser-acceptance-site.json"), {
		schemaVersion: 1,
		slot: "p1",
		origin: registration.origin,
		accessRule: registration.accessRule,
		namespaceUid,
		expiresAt: new Date(Date.now() + 4 * 60 * 60 * 1000)
			.toISOString()
			.replace(/\.\d{3}Z$/u, "Z"),
		runs: [
			{ template: "claude", id: clusterUid, readDelayMs: 0 },
			{ template: "opencode", id: namespaceUid, readDelayMs: 0 },
		],
	});
	writeJson(join(laneDir, "certificate.json"), {
		publicOrigin: "https://preview.example.org",
	});
	const materialDir = join(laneRoot, ".secrets/p1/material");
	mkdirSync(materialDir, { recursive: true });
	writeJson(join(materialDir, "installation.json"), {
		schemaVersion: 1,
		environment: "p1",
		namespace,
		namespaceUid,
		installationId: csrUid,
	});
	const git = (...args) =>
		execFileSync("git", ["-C", checkout, ...args], {
			env,
			encoding: "utf8",
			stdio: "pipe",
		}).trim();
	git("init", "-b", "main");
	git("remote", "add", "origin", "ssh://git@git.agoralab.co/ai/helm.git");
	git("add", ".");
	git(
		"-c",
		"user.name=Fixture",
		"-c",
		"user.email=fixture@example.org",
		"commit",
		"-m",
		"test: approved fixture",
	);
	const commit = git("rev-parse", "HEAD");
	const record = join(inbox, "registration.json");
	const valid = {
		schemaVersion: 1,
		slot: "p1",
		namespace,
		clusterUid,
		namespaceUid,
		issuerUser: issuer.username,
		...registration,
	};
	writeJson(record, valid);

	const bin = join(root, "bin");
	mkdirSync(bin);
	const events = join(root, "events");
	writeFileSync(
		join(bin, "git"),
		`#!/bin/sh
if [ "$1" = ls-remote ]; then
  exec "$OPERATOR_TEST_GIT" ls-remote --exit-code "$OPERATOR_TEST_REPO" refs/heads/main
fi
exec "$OPERATOR_TEST_GIT" "$@"
`,
		{ mode: 0o700 },
	);
	writeFileSync(
		join(bin, "kubectl"),
		`#!/bin/sh
printf '%s\\n' "$*" >> "$OPERATOR_TEST_EVENTS"
case "$*" in
  *"config view"*) printf '%s' '{"apiVersion":"v1","kind":"Config","current-context":"issuer","contexts":[{"name":"issuer","context":{"cluster":"issuer","user":"issuer"}}],"clusters":[{"name":"issuer","cluster":{"server":"https://kube.example.org","certificate-authority-data":"dGVzdA=="}}],"users":[{"name":"issuer","user":{"exec":{"command":"issuer-login"}}}]}' ;;
  *"namespace kube-system"*) printf '%s' "${clusterUid}" ;;
  *"namespace ${namespace}"*) printf '%s' '{"apiVersion":"v1","kind":"Namespace","metadata":{"name":"${namespace}","uid":"${csrUid}","resourceVersion":"42","labels":{"agent-infra.agora.io/environment":"p1"}}}' ;;
  *) exit 99 ;;
esac
`,
		{ mode: 0o700 },
	);
	Object.assign(env, {
		PATH: `${bin}:${env.PATH}`,
		AGENT_INFRA_KUBECONFIG: join(root, "synthetic-kubeconfig"),
		OPERATOR_TEST_EVENTS: events,
		OPERATOR_TEST_GIT: execFileSync("which", ["git"], {
			encoding: "utf8",
		}).trim(),
		OPERATOR_TEST_REPO: checkout,
	});
	const run = (sha) =>
		spawnSync(
			process.execPath,
			[command, "prepare-operator", "p1", laneRoot, sha, record, directory],
			{ env, encoding: "utf8" },
		);
	assert.notEqual(run(source).status, 0);
	assert.equal(existsSync(events), false);
	writeJson(record, { ...valid, operatorCidrs: ["203.0.113.1/32"] });
	assert.notEqual(run(commit).status, 0);
	assert.equal(existsSync(events), false);
	writeJson(record, valid);
	assert.notEqual(run(commit).status, 0);
	const calls = readFileSync(events, "utf8");
	assert.match(calls, /namespace kube-system/u);
	assert.match(calls, /namespace agent-infra-preview-p1/u);
	assert.doesNotMatch(calls, /certificatesigningrequest|create|replace/u);
	assert.equal(existsSync(join(directory, "request.json")), false);
});
