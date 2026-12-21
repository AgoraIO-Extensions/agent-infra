import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { after, before } from "node:test";
import { getCACertificates, setDefaultCACertificates } from "node:tls";
import {
	prepareAcceptanceIdentityBinding,
	verifiedBindingChange,
	withAcceptanceCompatibilityBinding,
} from "../deploy/ack/acceptance-identity-binding.ts";
import { acceptanceCancellation } from "../deploy/ack/acceptance-lifecycle.ts";
import { createAcceptanceOwner } from "../deploy/ack/acceptance-owner.ts";
import { runAcceptance } from "../deploy/ack/acceptance-run.ts";

function loopbackTlsMaterials() {
	const directory = mkdtempSync(join(tmpdir(), "compatibility-binding-tls-"));
	try {
		const keyFile = join(directory, "key.pem");
		const certFile = join(directory, "cert.pem");
		execFileSync(
			"openssl",
			[
				"req",
				"-new",
				"-x509",
				"-newkey",
				"ec",
				"-pkeyopt",
				"ec_paramgen_curve:P-256",
				"-nodes",
				"-keyout",
				keyFile,
				"-out",
				certFile,
				"-days",
				"1",
				"-subj",
				"/CN=127.0.0.1",
				"-addext",
				"subjectAltName=IP:127.0.0.1",
			],
			{ stdio: "ignore" },
		);
		return { key: readFileSync(keyFile), cert: readFileSync(certFile, "utf8") };
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
}

const { key, cert } = loopbackTlsMaterials();
const authorities = getCACertificates("default");
before(() => setDefaultCACertificates([...authorities, cert]));
after(() => setDefaultCACertificates(authorities));
const ownerId = "synthetic-compatibility-owner";
const previousId = "synthetic-previous-owner";
const account = {
	username: "synthetic-login-name",
	password: "synthetic-password-not-for-receipts",
};
const cookie = "__Host-platform-session=synthetic-cookie-not-for-receipts";
const sourceSha = "a".repeat(40);
const updatedMessage =
	"bound the Owner in deployment-identities.json; commit it, run deploy, then accept again";
const loginCalls = ["POST /auth/login", "GET /api/v1/session"];
const forbidden = () =>
	assert.fail("acceptance continued after the binding was updated or refused");

async function fixture(
	t,
	{
		environment = "p1",
		prior = previousId,
		beforeSession = () => {},
		onLogin = () => {},
	} = {},
) {
	const trace = [];
	let origin;
	const server = createServer({ key, cert }, async (request, response) => {
		const route = request.method + " " + request.url;
		trace.push(route);
		if (route === loginCalls[0] && request.headers.origin === origin) {
			let body = "";
			request.setEncoding("utf8");
			for await (const chunk of request) {
				body += chunk;
			}
			onLogin(JSON.parse(body));
			response.writeHead(204, {
				"set-cookie": cookie + "; Secure; HttpOnly; Path=/",
			});
		} else if (route === loginCalls[1] && request.headers.cookie === cookie) {
			await beforeSession();
			response.writeHead(200, { "content-type": "application/json" });
			return response.end(JSON.stringify({ user: { userId: ownerId } }));
		} else if (
			route === "GET /api/v2/deployment/configuration" &&
			request.headers.cookie === cookie
		) {
			response.writeHead(403);
		} else {
			response.writeHead(404);
		}
		response.end();
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	t.after(() => {
		server.closeAllConnections();
		return new Promise((resolve) => server.close(resolve));
	});
	origin = "https://127.0.0.1:" + server.address().port;
	const deploymentRoot = mkdtempSync(join(tmpdir(), "compatibility-binding-"));
	t.after(() => rmSync(deploymentRoot, { force: true, recursive: true }));
	const file = join(
		deploymentRoot,
		".secrets",
		environment,
		"config",
		"api",
		"deployment-identities.json",
	);
	const old = {
		schemaVersion: 1,
		origin,
		sourceSha: "b".repeat(40),
		createdAt: 20,
		subjects: {
			other: { userId: "synthetic-other", role: "untouched" },
			...(prior ? { owner: { userId: prior, role: "owner" } } : {}),
		},
	};
	mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
	writeFileSync(file, JSON.stringify(old), { mode: 0o600 });
	const controller = new AbortController();
	return {
		controller,
		file,
		old,
		origin,
		trace,
		options: {
			deploymentRoot,
			environment,
			sourceSha,
			signal: controller.signal,
			previousOwnerId: prior ?? undefined,
			selection: {
				env: environment,
				origin,
				bindIdentities: true,
				stopAgents: false,
			},
			login: { mode: "compatibility", account },
			verifyCurrent: async () => {},
			now: () => 30,
		},
	};
}

for (const environment of ["p1", "p2", "p3", "p4", "p5", "prod"]) {
	test(`${environment}: an unchanged Owner enters the original runner without another login or file write`, async (t) => {
		const f = await fixture(t, { environment, prior: ownerId });
		const before = statSync(f.file);
		const receipt = await withAcceptanceCompatibilityBinding(
			f.options,
			async (access) => {
				await assert.rejects(access.loginOwner(acceptanceCancellation()), {
					message: "ACCEPTANCE_OWNER_UNVERIFIED",
				});
				const result = await runAcceptance({
					...access,
					env: environment,
					origin: f.origin,
					boundOwnerId: ownerId,
					templates: ["pi"],
					templateJourney: forbidden,
					loginBrowsers: [],
					relayKey: "synthetic-relay-at-least-16",
				});
				await assert.rejects(access.loginOwner(access.cancellation), {
					message: "ACCEPTANCE_OWNER_UNVERIFIED",
				});
				return result;
			},
		);
		assert.deepEqual(f.trace, [
			...loginCalls,
			"GET /api/v2/deployment/configuration",
		]);
		assert.equal(receipt.subjectCount, 1);
		assert.equal(receipt.users?.boundInDeploymentIdentities, true);
		assert.equal(receipt.humanOwnerVerified, false);
		assert.equal(receipt.error, "deployment configuration returned 403");
		assert.ok(!JSON.stringify(receipt).includes("synthetic-cookie"));
		assert.ok(!JSON.stringify(receipt).includes(ownerId));
		assert.equal(statSync(f.file).ino, before.ino);
		assert.equal(readFileSync(f.file, "utf8"), JSON.stringify(f.old));
	});

	for (const [name, prior] of [
		["first", null],
		["different", previousId],
	]) {
		test(`${environment}: a ${name} Owner binds once and stops before handing out access`, async (t) => {
			const f = await fixture(t, { environment, prior });
			const before = statSync(f.file);
			await assert.rejects(
				withAcceptanceCompatibilityBinding(f.options, forbidden),
				(error) => {
					assert.equal(error.message, updatedMessage);
					const users = verifiedBindingChange(error);
					assert.deepEqual(users, {
						owner: createHash("sha256")
							.update(ownerId)
							.digest("hex")
							.slice(0, 16),
						boundInDeploymentIdentities: false,
					});
					assert.ok(!JSON.stringify(users).includes(ownerId));
					assert.equal(
						verifiedBindingChange(new Error(updatedMessage)),
						undefined,
					);
					assert.equal(
						verifiedBindingChange(Object.create(Object.getPrototypeOf(error))),
						undefined,
					);
					return true;
				},
			);
			assert.deepEqual(f.trace, loginCalls);
			assert.notEqual(statSync(f.file).ino, before.ino);
			assert.equal(statSync(f.file).mode & 0o777, 0o600);
			assert.deepEqual(JSON.parse(readFileSync(f.file, "utf8")), {
				...f.old,
				sourceSha,
				createdAt: 30,
				subjects: {
					...f.old.subjects,
					owner: { ...f.old.subjects.owner, userId: ownerId },
				},
			});
			assert.deepEqual(readdirSync(dirname(f.file)), [
				"deployment-identities.json",
			]);
		});
	}
}

test("compatibility binding refuses disabled selection, stop mode and known binding drift before login", async (t) => {
	const f = await fixture(t);
	for (const selection of [
		{ ...f.options.selection, bindIdentities: false },
		{ ...f.options.selection, stopAgents: true },
	]) {
		await assert.rejects(
			withAcceptanceCompatibilityBinding(
				{ ...f.options, selection },
				forbidden,
			),
			{
				message: "deployment-identities.json does not bind the Owner",
			},
		);
	}
	await assert.rejects(
		withAcceptanceCompatibilityBinding(
			{ ...f.options, previousOwnerId: ownerId },
			forbidden,
		),
		{
			message: "ACCEPTANCE_IDENTITY_BINDING_CHANGED",
		},
	);
	assert.deepEqual(f.trace, []);
	assert.equal(readFileSync(f.file, "utf8"), JSON.stringify(f.old));
});

test("a cancelled attempt never resumes binding after its Session response", async (t) => {
	const pending = Promise.withResolvers();
	const response = Promise.withResolvers();
	const f = await fixture(t, {
		beforeSession: () => {
			pending.resolve();
			return response.promise;
		},
	});
	const binding = withAcceptanceCompatibilityBinding(f.options, forbidden);
	const failed = assert.rejects(binding, { message: "ACCEPTANCE_CANCELLED" });
	await pending.promise;
	f.controller.abort(new Error("synthetic cancellation text not for receipts"));
	response.resolve();
	await failed;
	assert.deepEqual(f.trace, loginCalls);
	assert.equal(readFileSync(f.file, "utf8"), JSON.stringify(f.old));
	await assert.rejects(
		withAcceptanceCompatibilityBinding(f.options, forbidden),
		{ message: "ACCEPTANCE_CANCELLED" },
	);
	assert.deepEqual(f.trace, loginCalls);
});

for (const kind of ["file", "directory"]) {
	test(`changing the pinned ${kind} during Session read prevents a binding write`, async (t) => {
		const f = await fixture(t, {
			beforeSession() {
				const file = f.file;
				if (kind === "directory") {
					renameSync(dirname(file), dirname(file) + "-old");
					mkdirSync(dirname(file), { mode: 0o700 });
				}
				writeFileSync(file, JSON.stringify(f.old) + "\n", { mode: 0o600 });
			},
		});
		await assert.rejects(
			withAcceptanceCompatibilityBinding(f.options, forbidden),
			{
				message: "ACCEPTANCE_IDENTITY_BINDING_CHANGED",
			},
		);
		assert.equal(readFileSync(f.file, "utf8"), JSON.stringify(f.old) + "\n");
		assert.deepEqual(f.trace, loginCalls);
		assert.deepEqual(readdirSync(dirname(f.file)), [
			"deployment-identities.json",
		]);
	});
}

test("another writer's lock blocks compatibility binding and remains owned by that writer", async (t) => {
	const f = await fixture(t);
	const lock = join(dirname(f.file), ".deployment-identities.accept.lock");
	writeFileSync(lock, "another synthetic writer", { mode: 0o600, flag: "wx" });
	await assert.rejects(
		withAcceptanceCompatibilityBinding(f.options, forbidden),
		{
			message: "ACCEPTANCE_IDENTITY_BINDING_WRITE_FAILED",
		},
	);
	assert.equal(readFileSync(lock, "utf8"), "another synthetic writer");
	assert.equal(readFileSync(f.file, "utf8"), JSON.stringify(f.old));
	assert.deepEqual(f.trace, loginCalls);
});

test("concurrent native logins for the same selected file cannot both write", async (t) => {
	const responses = Promise.withResolvers();
	let sessions = 0;
	const f = await fixture(t, {
		beforeSession() {
			if (++sessions === 2) responses.resolve();
			return responses.promise;
		},
	});
	const outcomes = await Promise.allSettled([
		withAcceptanceCompatibilityBinding(f.options, forbidden),
		withAcceptanceCompatibilityBinding(
			{ ...f.options, signal: new AbortController().signal },
			forbidden,
		),
	]);
	assert.deepEqual(outcomes.map((outcome) => outcome.reason?.message).sort(), [
		"ACCEPTANCE_IDENTITY_BINDING_CHANGED",
		updatedMessage,
	]);
	assert.equal(
		JSON.parse(readFileSync(f.file, "utf8")).subjects.owner.userId,
		ownerId,
	);
	assert.equal(f.trace.length, 4);
	assert.deepEqual(readdirSync(dirname(f.file)), [
		"deployment-identities.json",
	]);
});

test("compatibility binding pins the selected origin independently of input or file data", async (t) => {
	const f = await fixture(t);
	await assert.rejects(
		withAcceptanceCompatibilityBinding(
			{
				...f.options,
				selection: {
					...f.options.selection,
					origin: "https://other-origin.invalid",
				},
			},
			forbidden,
		),
		{ message: "ACCEPTANCE_IDENTITY_BINDING_FILE_INVALID" },
	);
	assert.deepEqual(f.trace, []);
	assert.equal(readFileSync(f.file, "utf8"), JSON.stringify(f.old));
});

test("compatibility login cannot use supplied authentication or consumption callbacks", async (t) => {
	const f = await fixture(t);
	await assert.rejects(
		withAcceptanceCompatibilityBinding(
			{
				...f.options,
				login: { ...f.options.login, http: { request: forbidden } },
				cancellation: { request: forbidden, untilCancelled: forbidden },
				consumeCompatibilityBinding: forbidden,
				expectedUserId: "synthetic-injected-identity",
			},
			forbidden,
		),
		{ message: updatedMessage },
	);
	assert.deepEqual(f.trace, loginCalls);
	assert.equal(
		JSON.parse(readFileSync(f.file, "utf8")).subjects.owner.userId,
		ownerId,
	);
});

test("OIDC rejects a real compatibility binding and the native one-time grant rejects wrong run, origin and replay", async (t) => {
	const f = await fixture(t);
	const owner = createAcceptanceOwner({
		...f.options.login,
		origin: f.origin,
		boundOwnerId: previousId,
		bindIdentities: true,
	});
	const run = { origin: f.origin, cancellation: acceptanceCancellation() };
	const verified = await owner.loginOwner(run.cancellation);
	assert.equal(verified.mode, "compatibility-binding");
	const oidcWrite = prepareAcceptanceIdentityBinding({
		...f.options,
		expectedUserId: ownerId,
	});
	assert.throws(() => oidcWrite(verified.binding), {
		message: "ACCEPTANCE_IDENTITY_BINDING_OWNER_UNVERIFIED",
	});
	for (const [binding, context] of [
		[{ ...verified.binding }, run],
		[verified.binding, { ...run, origin: "https://other-origin.invalid" }],
		[verified.binding, { ...run, cancellation: acceptanceCancellation() }],
	]) {
		assert.throws(() => owner.consumeCompatibilityBinding(binding, context), {
			message: "ACCEPTANCE_OWNER_UNVERIFIED",
		});
	}
	assert.equal(
		owner.consumeCompatibilityBinding(verified.binding, run),
		ownerId,
	);
	assert.throws(
		() => owner.consumeCompatibilityBinding(verified.binding, run),
		{ message: "ACCEPTANCE_OWNER_UNVERIFIED" },
	);
	assert.deepEqual(f.trace, loginCalls);
	assert.equal(readFileSync(f.file, "utf8"), JSON.stringify(f.old));
});

test("cancelling the native run before handoff denies the already logged-in object", async (t) => {
	const f = await fixture(t, { prior: ownerId });
	await withAcceptanceCompatibilityBinding(f.options, async (access) => {
		access.cancellation.cancel();
		await assert.rejects(access.loginOwner(access.cancellation), {
			message: "ACCEPTANCE_CANCELLED",
		});
	});
	assert.deepEqual(f.trace, loginCalls);
	assert.equal(readFileSync(f.file, "utf8"), JSON.stringify(f.old));
});

async function selectedBindingFixture(
	t,
	{ prior, drift, changeBeforeLogin = false },
) {
	let change;
	const f = await fixture(t, {
		environment: "p2",
		prior,
		beforeSession: () => {
			if (!changeBeforeLogin) change();
		},
	});
	const { deploymentRoot, environment } = f.options;
	const lane = join(deploymentRoot, "environments", environment, "lane.json");
	const values = join(deploymentRoot, `values-${environment}.yaml`);
	const laneText = JSON.stringify({
		environment,
		namespace: "agent-infra-preview-p2",
		release: "agent-infra",
		source: { sha: sourceSha },
	});
	const valuesText = `publicOrigin: ${f.origin}\nplatformWeb:\n  loginMode: compatibility\n`;
	mkdirSync(dirname(lane), { recursive: true, mode: 0o700 });
	writeFileSync(lane, laneText, { mode: 0o600 });
	writeFileSync(values, valuesText, { mode: 0o600 });
	const verifyCurrent = async () => {
		if (
			readFileSync(lane, "utf8") !== laneText ||
			readFileSync(values, "utf8") !== valuesText
		) {
			throw new Error("synthetic source diagnostic must not appear");
		}
	};
	change = () => {
		if (drift === "lane")
			writeFileSync(lane, laneText.replace(sourceSha, "e".repeat(40)));
		else
			writeFileSync(
				values,
				valuesText.replace(f.origin, "https://different-fixture.invalid"),
			);
	};
	if (changeBeforeLogin) change();
	return { ...f, change, options: { ...f.options, verifyCurrent } };
}

for (const drift of ["lane", "origin"]) {
	for (const [name, prior] of [
		["replacement", previousId],
		["unchanged", ownerId],
	]) {
		test(`${drift} drift during Session read prevents ${name} binding or any acceptance access`, async (t) => {
			const f = await selectedBindingFixture(t, { prior, drift });
			const original = readFileSync(f.file);
			const { ino } = statSync(f.file);
			const result = await withAcceptanceCompatibilityBinding(
				f.options,
				async (access) => {
					const { user } = await access.loginOwner(access.cancellation);
					await access.request("POST", "/api/v2/me/api-credentials", {
						headers: access.ownedHeaders(user),
					});
				},
			).catch((error) => error);
			assert.equal(
				result?.message,
				"ACCEPTANCE_IDENTITY_BINDING_TARGET_INVALID",
			);
			assert.equal(result.cause, undefined);
			assert.equal(verifiedBindingChange(result), undefined);
			assert.deepEqual(f.trace, loginCalls);
			assert.deepEqual(readFileSync(f.file), original);
			assert.equal(statSync(f.file).ino, ino);
		});
	}
}

test("a failed source check before login sends no requests", async (t) => {
	const f = await selectedBindingFixture(t, {
		prior: previousId,
		drift: "origin",
		changeBeforeLogin: true,
	});
	await assert.rejects(
		withAcceptanceCompatibilityBinding(f.options, forbidden),
		{
			message: "ACCEPTANCE_IDENTITY_BINDING_TARGET_INVALID",
		},
	);
	assert.deepEqual(f.trace, []);
	assert.equal(readFileSync(f.file, "utf8"), JSON.stringify(f.old));
});

test("source drift before the runner claims the admitted login prevents the one-time handoff", async (t) => {
	const f = await selectedBindingFixture(t, {
		prior: ownerId,
		drift: "lane",
		changeBeforeLogin: false,
	});
	let enabled = false;
	await withAcceptanceCompatibilityBinding(
		{
			...f.options,
			verifyCurrent: () =>
				enabled ? f.options.verifyCurrent() : Promise.resolve(),
		},
		async (access) => {
			enabled = true;
			await assert.rejects(access.loginOwner(access.cancellation), {
				message: "ACCEPTANCE_IDENTITY_BINDING_TARGET_INVALID",
			});
			await assert.rejects(access.loginOwner(access.cancellation), {
				message: "ACCEPTANCE_OWNER_UNVERIFIED",
			});
		},
	);
	assert.deepEqual(f.trace, loginCalls);
	assert.equal(readFileSync(f.file, "utf8"), JSON.stringify(f.old));
});

test("absence of the protected source recheck prevents compatibility login", async (t) => {
	const f = await fixture(t);
	await assert.rejects(
		withAcceptanceCompatibilityBinding(
			{ ...f.options, verifyCurrent: undefined },
			forbidden,
		),
		{ message: "ACCEPTANCE_IDENTITY_BINDING_TARGET_INVALID" },
	);
	assert.deepEqual(f.trace, []);
});

test("cancellation during the source recheck cannot produce an adopted binding or handoff", async (t) => {
	const f = await fixture(t);
	const reached = Promise.withResolvers();
	const proof = Promise.withResolvers();
	let checks = 0;
	const operation = withAcceptanceCompatibilityBinding(
		{
			...f.options,
			async verifyCurrent() {
				if (++checks === 1) return;
				reached.resolve();
				await proof.promise;
			},
		},
		forbidden,
	);
	const refused = assert.rejects(operation, (error) => {
		assert.equal(error.message, "ACCEPTANCE_CANCELLED");
		assert.equal(verifiedBindingChange(error), undefined);
		return true;
	});
	await reached.promise;
	f.controller.abort(new Error("synthetic cancellation details"));
	proof.resolve();
	await refused;
	assert.deepEqual(f.trace, loginCalls);
	assert.equal(readFileSync(f.file, "utf8"), JSON.stringify(f.old));
});

for (const [label, prior] of [
	["replacement", previousId],
	["unchanged", ownerId],
]) {
	test(`the ${label} Owner keeps the same selected HTTPS origin and account across the first source check`, async (t) => {
		for (const change of ["none", "origin", "account"]) {
			await t.test(change, async (sub) => {
				const received = [];
				const f = await fixture(sub, {
					prior,
					onLogin(body) {
						received.push(
							body.login === account.username &&
								body.password === account.password,
						);
					},
				});
				const other = await fixture(sub, { prior });
				const auth = { ...account };
				const before = readFileSync(f.file);
				const { ino } = statSync(f.file);
				const started = Promise.withResolvers();
				const proceed = Promise.withResolvers();
				let checks = 0;
				let handoffs = 0;
				const result = withAcceptanceCompatibilityBinding(
					{
						...f.options,
						login: { mode: "compatibility", account: auth },
						async verifyCurrent() {
							if (++checks === 1) {
								started.resolve();
								await proceed.promise;
							}
						},
					},
					async (access) => {
						handoffs += 1;
						const login = await access.loginOwner(access.cancellation);
						return login.user.userId;
					},
				).catch((error) => error);
				const early = await Promise.race([
					started.promise.then(() => false),
					result.then(() => true),
				]);
				assert.equal(early, false);
				if (change === "origin") f.options.selection.origin = other.origin;
				if (change === "account")
					Object.assign(auth, {
						username: "another-fixture",
						password: "another-fixture-pass",
					});
				proceed.resolve();
				const outcome = await result;
				assert.deepEqual(other.trace, []);
				assert.deepEqual(f.trace, loginCalls);
				assert.deepEqual(received, [true]);
				if (prior === ownerId) {
					assert.equal(outcome, ownerId);
					assert.equal(checks, 3);
					assert.equal(handoffs, 1);
					assert.deepEqual(readFileSync(f.file), before);
					assert.equal(statSync(f.file).ino, ino);
				} else {
					assert.equal(outcome.message, updatedMessage);
					assert.ok(verifiedBindingChange(outcome));
					assert.equal(checks, 2);
					assert.equal(handoffs, 0);
					const updated = JSON.parse(readFileSync(f.file, "utf8"));
					assert.equal(updated.origin, f.origin);
					assert.equal(updated.subjects.owner.userId, ownerId);
				}
			});
		}
	});
}
