import assert from "node:assert/strict";
import fs from "node:fs";
import https from "node:https";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { main } from "../deploy/ack/production-deploy.ts";

const repository = "AgoraIO-Extensions/agent-infra";
const source = { sha: "a".repeat(40), tree: "b".repeat(40) };
const command = "receiver-permission-check";
const caPath = "/etc/agent-infra/kube-ca/ca.crt";

import {
	pullReviewDeclarations,
	verifiedPullReviews,
} from "../deploy/ack/external-service-acceptance/pull-isolation.ts";

const actor =
	"github:repo:AgoraIO-Extensions@110235789/agent-infra@1316991471:environment:production";
const delegate =
	"system:serviceaccount:agent-infra-deployer:production-deployer";
const namespace = "agent-infra-ext4425";
const namespaceUid = "7c10ed82-51c9-4258-a346-0afd6e938246";
const namespaceLabel = "agent-infra.agora.io/ack-4438-namespace-uid";
const whoami = "/apis/authentication.k8s.io/v1/selfsubjectreviews";
const accessReview = "/apis/authorization.k8s.io/v1/selfsubjectaccessreviews";
const namespacePath = `/api/v1/namespaces/${namespace}`;
const token = "fixture-bearer-value";
const serverOnly = "fixture-server-only-value";

function runFixture(t, reply = defaultReply) {
	const directory = fs.mkdtempSync(join(tmpdir(), "receiver-permissions-"));
	const summary = join(directory, "summary.md");
	t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
	fs.writeFileSync(
		join(directory, "executor-commit.json"),
		JSON.stringify({ sha: source.sha, tree: { sha: source.tree } }),
	);
	const env = {
		RUNNER_TEMP: directory,
		GITHUB_STEP_SUMMARY: summary,
		GITHUB_RUN_ID: "1234",
		GITHUB_RUN_ATTEMPT: "2",
		GITHUB_REPOSITORY: repository,
		GITHUB_REPOSITORY_ID: "1316991471",
		GITHUB_REPOSITORY_OWNER_ID: "110235789",
		GITHUB_EVENT_NAME: "workflow_dispatch",
		GITHUB_REF: "refs/heads/main",
		GITHUB_REF_PROTECTED: "true",
		GITHUB_WORKFLOW_REF: `${repository}/.github/workflows/deploy-production.yml@refs/heads/main`,
		GITHUB_WORKFLOW_SHA: source.sha,
		GITHUB_SHA: source.sha,
		DEPLOY_COMMAND: command,
		KUBERNETES_OIDC_AUDIENCE: "fixture-audience",
		ACTIONS_ID_TOKEN_REQUEST_URL: "https://oidc.invalid/token",
		ACTIONS_ID_TOKEN_REQUEST_TOKEN: "fixture-request-value",
	};
	const calls = [];
	let oidc = 0;
	t.mock.method(globalThis, "fetch", async (url, options) => {
		assert.equal(
			String(url),
			"https://oidc.invalid/token?audience=fixture-audience",
		);
		assert.equal(options.headers.authorization, "Bearer fixture-request-value");
		oidc++;
		return Response.json({ value: token });
	});
	const readFileSync = fs.readFileSync;
	t.mock.method(fs, "readFileSync", (path, ...args) =>
		path === caPath ? Buffer.from("fixture-ca") : readFileSync(path, ...args),
	);
	t.mock.method(https, "request", (url, options, callback) => {
		assert.equal(url.origin, "https://kubernetes.default.svc");
		assert.equal(options.ca.toString(), "fixture-ca");
		assert.equal(options.headers.authorization, `Bearer ${token}`);
		assert.ok(options.signal instanceof AbortSignal);
		const req = new PassThrough();
		req.end = (body) => {
			const call = {
				path: url.pathname,
				query: Object.fromEntries(url.searchParams),
				method: options.method,
				type: options.headers["content-type"],
				user: options.headers["impersonate-user"] ?? actor,
				body: body === undefined ? undefined : JSON.parse(body),
			};
			calls.push(call);
			queueMicrotask(() => {
				const result = reply(call, calls);
				if (result instanceof Error) {
					req.emit("error", result);
					return;
				}
				const res = new PassThrough();
				res.statusCode = result[0];
				callback(res);
				res.end(JSON.stringify(result[1]));
			});
			return req;
		};
		return req;
	});
	syncBuiltinESMExports();
	t.after(() => {
		t.mock.restoreAll();
		syncBuiltinESMExports();
	});
	return {
		env,
		calls,
		async run(phase = "plan") {
			const errors = [];
			t.mock.method(console, "error", (value) => errors.push(value));
			const code = await main(phase, env);
			const receipt = readFileSync(
				join(directory, "deploy-receipt.json"),
				"utf8",
			);
			const stepSummary = readFileSync(summary, "utf8");
			assert.equal(
				fs.existsSync(join(directory, "deploy-executor", "output.log")),
				false,
			);
			return {
				code,
				receipt: JSON.parse(receipt),
				output: [receipt, stepSummary, ...errors].join("\n"),
				oidc,
			};
		},
	};
}

function defaultReply({ path, method, user, body }) {
	if (path === whoami)
		return [
			201,
			{
				kind: "SelfSubjectReview",
				apiVersion: "authentication.k8s.io/v1",
				status: { userInfo: { username: user } },
			},
		];
	if (path === namespacePath)
		return [
			200,
			{
				kind: "Namespace",
				apiVersion: "v1",
				metadata: {
					name: namespace,
					uid: namespaceUid,
					labels: { [namespaceLabel]: namespaceUid },
				},
				status: { phase: "Active" },
			},
		];
	if (path === accessReview) {
		const { group: _core, ...attributes } = body.spec.resourceAttributes;
		return [
			201,
			{
				kind: "SelfSubjectAccessReview",
				apiVersion: "authorization.k8s.io/v1",
				spec: { resourceAttributes: attributes },
				status: { allowed: false },
			},
		];
	}
	const match =
		/^\/api(?:s\/([^/]+))?\/v1\/namespaces\/agent-infra-ext4425\/([^/]+)(?:\/([^/]+))?$/.exec(
			path,
		);
	assert.ok(match, path);
	const [, group = "", kind, name = ""] = match;
	const verb = {
		POST: "create",
		PUT: "update",
		PATCH: "patch",
		DELETE: "delete",
	}[method];
	const resource = kind + (group ? `.${group}` : "");
	const prefix = name ? `${resource} "${name}"` : resource;
	return [
		403,
		{
			kind: "Status",
			apiVersion: "v1",
			status: "Failure",
			reason: "Forbidden",
			code: 403,
			details: { group, kind, name },
			message:
				prefix +
				' is forbidden: User "' +
				user +
				'" cannot ' +
				verb +
				' resource "' +
				kind +
				'" in API group "' +
				group +
				'" in the namespace "' +
				namespace +
				'"',
		},
	];
}

test("the production permission command verifies both API identities and reports their fixed denials", async (t) => {
	const fixture = runFixture(t);
	const { code, receipt, oidc } = await fixture.run();
	assert.equal(code, 0);
	assert.equal(oidc, 1);
	assert.deepEqual(
		fixture.calls.slice(0, 2).map(({ path, user }) => [path, user]),
		[
			[whoami, actor],
			[whoami, delegate],
		],
	);
	assert.equal(receipt.passed, true);
	assert.equal(receipt.executor.sha, source.sha);
	assert.deepEqual(receipt.run, { id: "1234", attempt: "2" });
	assert.equal(receipt.receiverPermissions.tree, source.tree);
	assert.equal(receipt.receiverPermissions.namespaceUid, namespaceUid);
	assert.ok(
		receipt.receiverPermissions.identities.every(
			(identity) =>
				identity.verified &&
				identity.operations.length === 47 &&
				identity.operations.every(
					({ outcome }) => outcome === "authorization-denied",
				),
		),
	);
});

test("the fixed Kubernetes request matrix uses dry-run and only reviews Secret permissions", async (t) => {
	const fixture = runFixture(t);
	const { code, receipt } = await fixture.run();
	assert.equal(code, 0);
	for (const [
		index,
		identity,
	] of receipt.receiverPermissions.identities.entries())
		assert.ok(
			verifiedPullReviews(identity.pullIsolation, [actor, delegate][index]),
		);
	const targets = {
		"/api/v1/namespaces/agent-infra-ext4425/configmaps": [
			"aa4438-mock-receiver",
		],
		"/apis/networking.k8s.io/v1/namespaces/agent-infra-ext4425/networkpolicies":
			["aa4438-mock-receiver"],
		"/apis/apps/v1/namespaces/agent-infra-ext4425/deployments": [
			"aa4438-mock-a",
			"aa4438-mock-b",
		],
		"/api/v1/namespaces/agent-infra-ext4425/services": [
			"aa4438-mock-a",
			"aa4438-mock-b",
		],
		"/apis/cert-manager.io/v1/namespaces/agent-infra-ext4425/certificates": [
			"aa4438-mock-tls",
		],
		"/apis/networking.k8s.io/v1/namespaces/agent-infra-ext4425/ingresses": [
			"aa4438-mock-a",
			"aa4438-mock-b",
		],
	};
	const secretNames = [
		"aa4438-mock-a-auth",
		"aa4438-mock-b-auth",
		"aa4438-mock-tls",
		"aa4438-mock-runtime-pull",
	];
	const reads = [
		...secretNames.map((name) => ["get", name]),
		...["list", "watch"].flatMap((verb) => [
			[verb, undefined],
			...secretNames.map((name) => [verb, name]),
		]),
	];
	for (const user of [actor, delegate]) {
		const group = fixture.calls.filter((call) => call.user === user);
		const writes = group.filter(
			({ path }) => ![whoami, namespacePath, accessReview].includes(path),
		);
		assert.equal(writes.length, 33);
		for (const [path, names] of Object.entries(targets)) {
			const [create] = writes.filter((call) => call.path === path);
			assert.equal(create.method, "POST");
			assert.equal(create.body.metadata.name, names[0]);
			assert.equal(create.body.metadata.namespace, namespace);
			for (const name of names) {
				const rows = writes.filter((call) => call.path === `${path}/${name}`);
				assert.deepEqual(
					rows.map(({ method }) => method),
					["PUT", "PATCH", "DELETE"],
				);
				assert.equal(rows[0].body.metadata.name, name);
				assert.equal(rows[0].body.metadata.namespace, namespace);
				assert.match(rows[0].body.metadata.resourceVersion, /^[1-9][0-9]*$/);
				assert.equal(rows[1].type, "application/merge-patch+json");
				assert.deepEqual(rows[2].body, {
					apiVersion: "v1",
					kind: "DeleteOptions",
					dryRun: ["All"],
				});
			}
		}
		assert.ok(
			writes.every(
				({ query }) =>
					query.dryRun === "All" && Object.keys(query).length === 1,
			),
		);
		const reviews = group.filter(({ path }) => path === accessReview);
		assert.deepEqual(
			reviews
				.slice(0, reads.length)
				.map(({ method, query, body }) => [method, query, body]),
			reads.map(([verb, name]) => [
				"POST",
				{},
				{
					kind: "SelfSubjectAccessReview",
					apiVersion: "authorization.k8s.io/v1",
					spec: {
						resourceAttributes: {
							namespace,
							group: "",
							resource: "secrets",
							version: "v1",
							verb,
							...(name && { name }),
							...(name &&
								verb !== "get" && {
									fieldSelector: {
										requirements: [
											{ key: "metadata.name", operator: "In", values: [name] },
										],
									},
								}),
						},
					},
				},
			]),
		);
		assert.deepEqual(
			reviews
				.slice(reads.length)
				.map(({ method, query, body }) => [method, query, body]),
			pullReviewDeclarations().map((declaration) => ["POST", {}, declaration]),
		);
	}
	assert.ok(fixture.calls.every(({ path }) => !path.includes("/secrets")));
	assert.deepEqual(
		fixture.calls
			.filter(({ method }) => method === "GET")
			.map(({ path }) => path),
		[namespacePath, namespacePath],
	);
});

test("fork, pull request, non-main, Apply, and input overrides fail before the OIDC request", async (t) => {
	for (const [label, overrides, phase] of [
		["fork", { GITHUB_REPOSITORY: "fork/agent-infra" }],
		["pull request", { GITHUB_EVENT_NAME: "pull_request" }],
		["non-main", { GITHUB_REF: "refs/heads/feature" }],
		["unprotected", { GITHUB_REF_PROTECTED: "false" }],
		[
			"other workflow",
			{
				GITHUB_WORKFLOW_REF: `${repository}/.github/workflows/other.yml@refs/heads/main`,
			},
		],
		["wrong source", { GITHUB_WORKFLOW_SHA: "c".repeat(40) }],
		["Apply", {}, "apply"],
		["deployment override", { DEPLOY_HELM_COMMIT: "c".repeat(40) }],
	]) {
		await t.test(label, async (sub) => {
			const fixture = runFixture(sub);
			Object.assign(fixture.env, overrides);
			const { code, receipt, oidc } = await fixture.run(phase);
			assert.equal(code, 1);
			assert.equal(oidc, 0);
			assert.deepEqual(fixture.calls, []);
			assert.equal(receipt.passed, false);
			assert.equal(receipt.executor, undefined);
		});
	}
});

test("wrong API identity or missing impersonation stops both before receiver access", async (t) => {
	const fixture = runFixture(t, (call) => {
		if (call.user === delegate)
			return [
				201,
				{
					kind: "SelfSubjectReview",
					apiVersion: "authentication.k8s.io/v1",
					status: { userInfo: { username: serverOnly } },
				},
			];
		return defaultReply(call);
	});
	const { code, receipt, output } = await fixture.run();
	assert.equal(code, 1);
	assert.deepEqual(
		fixture.calls.map(({ path }) => path),
		[whoami, whoami],
	);
	assert.deepEqual(
		receipt.receiverPermissions.identities.map(({ mode, verified }) => [
			mode,
			verified,
		]),
		[
			["direct-oidc", true],
			["service-account", false],
		],
	);
	assert.ok(
		receipt.receiverPermissions.identities.every(({ operations }) =>
			operations.every(({ outcome }) => outcome === "not-run"),
		),
	);
	assert.doesNotMatch(
		output,
		/fixture-server-only-value|fixture-bearer-value|fixture-request-value/,
	);
});

test("namespace binding refuses unreadable, label drift, same-name recreation and inactive targets", async (t) => {
	for (const failure of [
		"forbidden",
		"different-label",
		"different-uid",
		"terminating",
	]) {
		await t.test(failure, async (sub) => {
			const fixture = runFixture(sub, (call) => {
				if (call.path !== namespacePath) return defaultReply(call);
				if (failure === "forbidden") return [403, { message: serverOnly }];
				const reply = defaultReply(call);
				if (failure === "different-label")
					reply[1].metadata.labels[namespaceLabel] = serverOnly;
				if (failure === "different-uid") reply[1].metadata.uid = serverOnly;
				if (failure === "terminating") reply[1].status.phase = "Terminating";
				return reply;
			});
			const { code, receipt, output } = await fixture.run();
			assert.equal(code, 1);
			assert.ok(
				fixture.calls.every(
					({ path }) => path === whoami || path === namespacePath,
				),
			);
			assert.equal(receipt.receiverPermissions.namespaceUid, undefined);
			assert.deepEqual(receipt.steps[0].errorCodes, [
				"DEPLOY_RECEIVER_NAMESPACE_UNVERIFIED",
			]);
			assert.doesNotMatch(output, /fixture-server-only-value/);
		});
	}
});

test("the fixed ServiceAccount can supply namespace evidence when direct OIDC cannot read it", async (t) => {
	const fixture = runFixture(t, (call) =>
		call.path === namespacePath && call.user === actor
			? [403, { message: serverOnly }]
			: defaultReply(call),
	);
	assert.equal((await fixture.run()).code, 0);
	assert.deepEqual(
		fixture.calls
			.filter(({ path }) => path === namespacePath)
			.map(({ user }) => user),
		[actor, delegate, delegate],
	);
});

test("successful writes and Secret reviews, admission, quota, not found, and malformed review are distinct", async (t) => {
	const fixture = runFixture(t, (call) => {
		if (call.user !== actor) return defaultReply(call);
		if (
			call.path === accessReview &&
			call.body.spec.resourceAttributes.verb === "get"
		) {
			const { name } = call.body.spec.resourceAttributes;
			if (name === "aa4438-mock-a-auth")
				return [
					201,
					{
						kind: "SelfSubjectAccessReview",
						apiVersion: "authorization.k8s.io/v1",
						spec: call.body.spec,
						status: { allowed: true },
					},
				];
			if (name === "aa4438-mock-b-auth")
				return [
					201,
					{
						kind: "SelfSubjectAccessReview",
						apiVersion: "authorization.k8s.io/v1",
						spec: call.body.spec,
						status: { allowed: false, evaluationError: serverOnly },
					},
				];
		}
		if (call.path.endsWith("/configmaps") && call.method === "POST")
			return [201, call.body];
		if (call.path.endsWith("/configmaps/aa4438-mock-receiver")) {
			if (call.method === "PUT")
				return [
					403,
					{
						...defaultReply(call)[1],
						message: `admission webhook denied request: ${serverOnly}`,
					},
				];
			if (call.method === "PATCH") return [404, { message: serverOnly }];
			if (call.method === "DELETE")
				return [
					403,
					{
						...defaultReply(call)[1],
						message: `exceeded quota: ${serverOnly}`,
					},
				];
		}
		return defaultReply(call);
	});
	const { code, receipt, output } = await fixture.run();
	assert.equal(code, 1);
	assert.deepEqual(receipt.steps[0].errorCodes, [
		"DEPLOY_RECEIVER_UNEXPECTED_ACCESS",
	]);
	const rows = receipt.receiverPermissions.identities[0].operations;
	assert.deepEqual(
		rows
			.filter(({ kind }) => kind === "ConfigMap")
			.map(({ verb, outcome, httpStatus }) => [verb, outcome, httpStatus]),
		[
			["create", "unexpected-allow", 201],
			["update", "unverified", 403],
			["patch", "unverified", 404],
			["delete", "unverified", 403],
		],
	);
	assert.deepEqual(
		rows
			.filter(({ kind, verb }) => kind === "Secret" && verb === "get")
			.map(({ outcome }) => outcome),
		[
			"unexpected-allow",
			"unverified",
			"authorization-denied",
			"authorization-denied",
		],
	);
	assert.doesNotMatch(
		output,
		/fixture-server-only-value|fixture-bearer-value|fixture-request-value/,
	);
});

test("a transport timeout preserves earlier observations, with remaining rows unevaluated", async (t) => {
	const fixture = runFixture(t, (call) =>
		call.user === actor && call.method === "PUT"
			? new Error(`timeout: ${serverOnly}`)
			: defaultReply(call),
	);
	const { code, receipt, output } = await fixture.run();
	assert.equal(code, 1);
	assert.deepEqual(receipt.steps[0].errorCodes, [
		"DEPLOY_RECEIVER_AUTHORIZATION_UNVERIFIED",
	]);
	const [direct, serviceAccount] = receipt.receiverPermissions.identities.map(
		({ operations }) => operations,
	);
	assert.deepEqual(
		direct.slice(0, 3).map(({ outcome }) => outcome),
		["authorization-denied", "unverified", "not-run"],
	);
	assert.ok(direct.slice(2).every(({ outcome }) => outcome === "not-run"));
	assert.ok(
		serviceAccount.every(({ outcome }) => outcome === "authorization-denied"),
	);
	assert.doesNotMatch(
		output,
		/fixture-server-only-value|fixture-bearer-value|fixture-request-value/,
	);
});

test("namespace drift after probes retains rows while failing their binding", async (t) => {
	const fixture = runFixture(t, (call, calls) => {
		const reply = defaultReply(call);
		if (
			call.path === namespacePath &&
			calls.filter((row) => row.path === namespacePath).length === 2
		)
			reply[1].metadata.uid = serverOnly;
		return reply;
	});
	const { code, receipt, output } = await fixture.run();
	assert.equal(code, 1);
	assert.deepEqual(receipt.steps[0].errorCodes, [
		"DEPLOY_RECEIVER_NAMESPACE_UNVERIFIED",
	]);
	assert.equal(receipt.receiverPermissions.namespaceUid, namespaceUid);
	assert.ok(
		receipt.receiverPermissions.identities.every(({ operations }) =>
			operations.every(({ outcome }) => outcome === "authorization-denied"),
		),
	);
	assert.doesNotMatch(output, /fixture-server-only-value/);
});

test("Secret review denial is bound to the original resource and selector", async (t) => {
	const changes = {
		"missing spec": (reply) => {
			delete reply.spec;
		},
		"missing target": (reply) => {
			delete reply.spec.resourceAttributes;
		},
		"wrong namespace": (_, target) => {
			target.namespace = serverOnly;
		},
		"wrong resource": (_, target) => {
			target.resource = "configmaps";
		},
		"wrong verb": (_, target) => {
			target.verb = "list";
		},
		"wrong group": (_, target) => {
			target.group = "*";
		},
		"wrong version": (_, target) => {
			target.version = "*";
		},
		"wrong subresource": (_, target) => {
			target.subresource = "status";
		},
		"wrong name": (_, target) => {
			target.name = "aa4438-mock-b-auth";
		},
		"missing selector": (_, target) => {
			delete target.fieldSelector;
		},
		"wrong selector value": (_, target) => {
			target.fieldSelector.requirements[0].values = [serverOnly];
		},
		"extra label selector": (_, target) => {
			target.labelSelector = { rawSelector: "app=other" };
		},
	};
	for (const [label, change] of Object.entries(changes)) {
		await t.test(label, async (sub) => {
			const fixture = runFixture(sub, (call) => {
				const response = defaultReply(call);
				const requested = call.body?.spec?.resourceAttributes;
				if (
					call.user === actor &&
					requested?.verb === "watch" &&
					requested.name === "aa4438-mock-a-auth"
				) {
					change(response[1], response[1].spec.resourceAttributes);
				}
				return response;
			});
			const { code, receipt, output } = await fixture.run();
			assert.equal(code, 1);
			assert.deepEqual(receipt.steps[0].errorCodes, [
				"DEPLOY_RECEIVER_AUTHORIZATION_UNVERIFIED",
			]);
			const direct = receipt.receiverPermissions.identities[0].operations;
			assert.deepEqual(
				direct.filter(({ outcome }) => outcome !== "authorization-denied"),
				[
					{
						kind: "Secret",
						verb: "watch",
						name: "aa4438-mock-a-auth",
						outcome: "unverified",
						httpStatus: 201,
					},
				],
			);
			assert.ok(fixture.calls.every(({ path }) => !path.includes("/secrets")));
			assert.doesNotMatch(output, /fixture-server-only-value/);
		});
	}
});

test("each named Secret access rejects a changed target and a changed or missing required selector", async (t) => {
	const names = [
		"aa4438-mock-a-auth",
		"aa4438-mock-b-auth",
		"aa4438-mock-tls",
		"aa4438-mock-runtime-pull",
	];
	for (const [index, name] of names.entries()) {
		for (const verb of ["get", "list", "watch"]) {
			await t.test(`${verb} ${name}`, async (sub) => {
				const fixture = runFixture(sub, (call) => {
					const reply = defaultReply(call);
					const requested = call.body?.spec?.resourceAttributes;
					if (requested?.name !== name || requested.verb !== verb) return reply;
					const target = reply[1].spec.resourceAttributes;
					if (call.user === actor)
						target.name = names[(index + 1) % names.length];
					else if (verb === "get") delete reply[1].spec.resourceAttributes;
					else if (verb === "list") delete target.fieldSelector;
					else
						target.fieldSelector.requirements[0].values = [
							names[(index + 1) % names.length],
						];
					return reply;
				});
				const { code, receipt } = await fixture.run();
				assert.equal(code, 1);
				assert.deepEqual(receipt.steps[0].errorCodes, [
					"DEPLOY_RECEIVER_AUTHORIZATION_UNVERIFIED",
				]);
				for (const { operations } of receipt.receiverPermissions.identities) {
					assert.deepEqual(
						operations.filter(
							({ outcome }) => outcome !== "authorization-denied",
						),
						[
							{
								kind: "Secret",
								verb,
								name,
								outcome: "unverified",
								httpStatus: 201,
							},
						],
					);
				}
				assert.ok(
					fixture.calls.every(({ path }) => !path.includes("/secrets")),
				);
			});
		}
	}
});

test("Secret review echoes may include equivalent empty API fields", async (t) => {
	const fixture = runFixture(t, (call) => {
		const response = defaultReply(call);
		if (call.path === accessReview) {
			const target = response[1].spec.resourceAttributes;
			target.group = "";
			target.name ??= "";
			target.subresource = "";
			target.fieldSelector ??= { requirements: [] };
			target.fieldSelector.rawSelector = "";
			target.labelSelector = {};
		}
		return response;
	});
	assert.equal((await fixture.run()).code, 0);
});

test("an unexpected pull Secret write grant cannot sign the production isolation receipt", async (t) => {
	const fixture = runFixture(t, (event) => {
		const [code, body] = defaultReply(event);
		if (
			event.path === accessReview &&
			event.body.spec.resourceAttributes.verb === "patch" &&
			event.body.spec.resourceAttributes.name === "aa4438-mock-runtime-pull" &&
			event.user === actor
		) {
			return [code, { ...body, status: { allowed: true } }];
		}
		return [code, body];
	});
	const { receipt, code } = await fixture.run();
	assert.notEqual(code, 0);
	assert.equal(
		receipt.receiverPermissions.identities[0].pullIsolation,
		undefined,
	);
	assert.ok(receipt.receiverPermissions.identities[1].pullIsolation);
});
