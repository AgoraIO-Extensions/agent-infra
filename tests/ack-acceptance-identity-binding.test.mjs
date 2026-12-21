import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
	chmodSync,
	linkSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { createServer } from "node:https";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import {
	prepareAcceptanceIdentityBinding,
	verifiedBindingChange,
} from "../deploy/ack/acceptance-identity-binding.ts";
import {
	acceptanceCancellation,
	closeAcceptanceBrowsers,
} from "../deploy/ack/acceptance-lifecycle.ts";
import { runAcceptance } from "../deploy/ack/acceptance-run.ts";
import { signInEmployee } from "../deploy/ack/oidc-acceptance.ts";

const sourceSha = "c".repeat(40);
const priorSource = "d".repeat(40);
const expectedUserId = "synthetic-owner-new";
const previousUserId = "synthetic-owner-old";
const createdAt = 1111111111111;
const redeploy =
	/^(?:Error: )?bound the Owner in deployment-identities\.json; commit it, run deploy, then accept again$/;
const unbound =
	/^(?:Error: )?deployment-identities\.json does not bind the Owner$/;
const target = /^(?:Error: )?ACCEPTANCE_IDENTITY_BINDING_TARGET_INVALID$/;
const invalid = /^(?:Error: )?ACCEPTANCE_IDENTITY_BINDING_FILE_INVALID$/;
const changed = /^(?:Error: )?ACCEPTANCE_IDENTITY_BINDING_CHANGED$/;
const unverified = /^(?:Error: )?ACCEPTANCE_IDENTITY_BINDING_OWNER_UNVERIFIED$/;

function fixture(
	t,
	{
		env = "p1",
		origin = `https://${env}.invalid`,
		priorOwnerId = previousUserId,
		explicit = true,
		stop = false,
	} = {},
) {
	const deploymentRoot = mkdtempSync(join(tmpdir(), "owner-binding-"));
	t.after(() => rmSync(deploymentRoot, { recursive: true, force: true }));
	const file = join(
		deploymentRoot,
		".secrets",
		env,
		"config",
		"api",
		"deployment-identities.json",
	);
	const sibling = join(dirname(file), "synthetic-other.json");
	const controller = new AbortController();
	const document = {
		schemaVersion: 1,
		sourceSha: priorSource,
		origin,
		createdAt: 10,
		subjects: {
			other: { userId: "synthetic-other", role: "untouched" },
			...(priorOwnerId && { owner: { userId: priorOwnerId } }),
		},
	};
	mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
	writeFileSync(file, JSON.stringify(document), { mode: 0o600 });
	writeFileSync(sibling, "synthetic sibling", { mode: 0o600 });
	const options = {
		deploymentRoot,
		environment: env,
		sourceSha,
		selection: { env, origin, bindIdentities: explicit, stopAgents: stop },
		expectedUserId,
		previousOwnerId: priorOwnerId,
		signal: controller.signal,
		now: () => createdAt,
	};
	return { options, origin, file, sibling, controller, document };
}

async function employee(origin, name = "owner", userId = expectedUserId) {
	const popup = Promise.withResolvers();
	const page = {
		bringToFront: async () => {},
		goto: async (url) => assert.equal(url, `${origin}/auth/oidc/login`),
		waitForURL: async (check) => assert(check(new URL(origin))),
		waitForEvent: (_event, { predicate }) =>
			popup.promise.then((page) => {
				assert(predicate(page));
				return page;
			}),
		evaluate: async (_action, { document }) =>
			popup.resolve({
				url: () => document,
				evaluate: async (_action, { url }) => {
					if (!url) return true;
					assert.equal(url, `${origin}/api/v1/session`);
					return { status: 200, json: { user: { userId } } };
				},
			}),
	};
	return signInEmployee({
		chromium: {
			launch: async () => ({
				newContext: async () => ({ newPage: async () => page }),
				close: async () => {},
			}),
		},
		origin,
		name,
		expectedUserId: userId,
		address: "127.0.0.1",
		browsers: [],
	});
}

for (const env of ["p1", "p2", "p3", "p4", "p5", "prod"]) {
	for (const [name, options, expected] of [
		["same", { priorOwnerId: expectedUserId, explicit: false }, "reuse"],
		["same explicit", { priorOwnerId: expectedUserId }, "reuse"],
		["first bind", { priorOwnerId: null }, "write"],
		["replace", {}, "write"],
		["stop", { priorOwnerId: null, stop: true }, "deny"],
		["implicit replacement", { explicit: false }, "deny"],
		["implicit first bind", { priorOwnerId: null, explicit: false }, "deny"],
	]) {
		test(`${env} ${name} preserves the selected Owner binding behavior`, async (t) => {
			const {
				options: input,
				file,
				sibling,
				document,
				origin,
			} = fixture(t, { env, ...options });
			if (input.previousOwnerId === null) delete input.previousOwnerId;
			const first = statSync(file, { bigint: true });
			const before = readFileSync(file, "utf8");
			const bind = prepareAcceptanceIdentityBinding(input);
			const authenticated = await employee(origin);
			const run = () => bind(authenticated);
			if (expected === "write") {
				assert.throws(run, redeploy);
				const written = {
					...document,
					sourceSha,
					createdAt,
					subjects: { ...document.subjects, owner: { userId: expectedUserId } },
				};
				assert.equal(
					readFileSync(file, "utf8"),
					`${JSON.stringify(written)}\n`,
				);
				assert.throws(run, changed);
				const recheck = prepareAcceptanceIdentityBinding({
					...input,
					previousOwnerId: expectedUserId,
				});
				assert.deepEqual(recheck(authenticated), { bound: true });
			} else {
				if (expected === "deny") assert.throws(run, unbound);
				else assert.deepEqual(run(), { bound: true });
				assert.equal(readFileSync(file, "utf8"), before);
				assert.equal(statSync(file, { bigint: true }).ctimeNs, first.ctimeNs);
			}
			assert.equal(statSync(file).mode & 0o777, 0o600);
			assert.equal(readFileSync(sibling, "utf8"), "synthetic sibling");
			assert.equal(readdirSync(dirname(file)).length, 2);
		});
	}
}

test("uses only the verified original OIDC Owner and selected identity and origin", async (t) => {
	const { options, origin, file } = fixture(t);
	const bind = prepareAcceptanceIdentityBinding(options);
	const correct = await employee(origin);
	const rejected = [
		{ ...correct },
		await employee(origin, "other"),
		await employee(origin, "owner", "wrong-id"),
		await employee("https://other.invalid"),
		{ name: "owner", userId: expectedUserId },
	];
	const before = readFileSync(file);
	for (const owner of rejected) assert.throws(() => bind(owner), unverified);
	assert.deepEqual(readFileSync(file), before);
	for (const malformed of [undefined, null, "", "contains whitespace"]) {
		assert.throws(
			() =>
				prepareAcceptanceIdentityBinding({
					...options,
					expectedUserId: malformed,
				}),
			target,
		);
	}
	assert.throws(
		() =>
			prepareAcceptanceIdentityBinding({ ...options, environment: "../other" }),
		target,
	);
	assert.throws(
		() =>
			prepareAcceptanceIdentityBinding({
				...options,
				selection: { ...options.selection, env: "prod" },
			}),
		target,
	);
	assert.throws(
		() =>
			prepareAcceptanceIdentityBinding({
				...options,
				selection: { ...options.selection, origin: "http://fixture.invalid" },
			}),
		target,
	);
	assert.throws(
		() =>
			prepareAcceptanceIdentityBinding({
				...options,
				sourceSha: "invalid-source",
			}),
		target,
	);
	assert.throws(
		() =>
			prepareAcceptanceIdentityBinding({
				...options,
				previousOwnerId: expectedUserId,
			}),
		changed,
	);
});

test("changes during sign-in, competing binding and cancellation leave the file untouched", async (t) => {
	const { options, origin, file, controller, document } = fixture(t);
	const first = prepareAcceptanceIdentityBinding(options);
	const second = prepareAcceptanceIdentityBinding(options);
	const authenticated = await employee(origin);
	const intervening = JSON.stringify({
		...document,
		unknownField: "synthetic concurrent text",
	});
	writeFileSync(file, intervening);
	assert.throws(() => first(authenticated), changed);
	assert.equal(readFileSync(file, "utf8"), intervening);
	const third = prepareAcceptanceIdentityBinding(options);
	controller.abort("synthetic private reason");
	assert.throws(
		() => third(authenticated),
		/^(?:Error: )?ACCEPTANCE_CANCELLED$/,
	);
	assert.throws(
		() => second(authenticated),
		/^(?:Error: )?ACCEPTANCE_CANCELLED$/,
	);
	assert.equal(readFileSync(file, "utf8"), intervening);
});

test("rejects missing, public, linked, displaced and ambiguously encoded identity inputs", async (t) => {
	const { options, file, sibling, document, origin } = fixture(t);
	const correct = await employee(origin);
	const bound = prepareAcceptanceIdentityBinding(options);
	const identical = join(dirname(file), "replacement");
	writeFileSync(identical, JSON.stringify(document), { mode: 0o600 });
	renameSync(identical, file);
	assert.throws(() => bound(correct), changed);
	chmodSync(file, 0o644);
	assert.throws(() => prepareAcceptanceIdentityBinding(options), invalid);
	chmodSync(file, 0o600);
	const otherLink = join(dirname(file), "extra-link");
	linkSync(file, otherLink);
	assert.throws(() => prepareAcceptanceIdentityBinding(options), invalid);
	rmSync(otherLink);
	writeFileSync(
		file,
		'{"subjects":{"owner":{"userId":"opaque"},"owner":{"userId":"other"}}}',
	);
	assert.throws(() => prepareAcceptanceIdentityBinding(options), invalid);
	rmSync(file);
	assert.throws(() => prepareAcceptanceIdentityBinding(options), invalid);
	symlinkSync(sibling, file);
	assert.throws(() => prepareAcceptanceIdentityBinding(options), invalid);
	assert.equal(readFileSync(sibling, "utf8"), "synthetic sibling");
});

test("only replaces the Owner ID and refuses a competing writer or wrong-origin document", async (t) => {
	const { options, origin, file, document } = fixture(t);
	const lock = join(dirname(file), ".deployment-identities.accept.lock");
	document.subjects.owner.display = "synthetic-owner-property";
	document.provenance = { actor: "synthetic-original-field" };
	writeFileSync(file, JSON.stringify(document));
	const bind = prepareAcceptanceIdentityBinding(options);
	const original = await employee(origin);
	writeFileSync(lock, "synthetic competing writer", { mode: 0o600 });
	assert.throws(
		() => bind(original),
		/^(?:Error: )?ACCEPTANCE_IDENTITY_BINDING_WRITE_FAILED$/,
	);
	assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), document);
	assert.equal(readFileSync(lock, "utf8"), "synthetic competing writer");
	rmSync(lock);
	assert.throws(() => bind(original), redeploy);
	assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), {
		...document,
		sourceSha,
		createdAt,
		subjects: {
			...document.subjects,
			owner: { ...document.subjects.owner, userId: expectedUserId },
		},
	});
	document.origin = "https://misplaced.invalid";
	writeFileSync(file, JSON.stringify(document));
	assert.throws(() => prepareAcceptanceIdentityBinding(options), invalid);
});

test("a displaced parent, even with original bytes, cannot be used on return from sign-in", async (t) => {
	const { options, origin, file } = fixture(t);
	const bind = prepareAcceptanceIdentityBinding(options);
	const login = await employee(origin);
	const parent = dirname(file);
	const displaced = `${parent}-old`;
	renameSync(parent, displaced);
	symlinkSync(displaced, parent);
	assert.throws(() => bind(login), changed);
	assert.throws(() => prepareAcceptanceIdentityBinding(options), invalid);
});

test("an explicit write stops before the existing run and still allows login cleanup", async (t) => {
	const { options, origin } = fixture(t);
	const cancellation = acceptanceCancellation();
	const calls = [];
	const finish = {};
	const stop = prepareAcceptanceIdentityBinding({
		...options,
		signal: cancellation.signal,
	});
	const identity = await employee(origin);
	const browser = { close: async () => calls.push("close-login") };
	const continueRun = async () => {
		try {
			stop(identity);
			return await runAcceptance({
				env: options.environment,
				origin,
				cancellation,
				boundOwnerId: expectedUserId,
				relayKey: "synthetic-relay-value",
				loginOwner: async () => ({ mode: "oidc", user: identity }),
				authenticatedHeaders: () => ({}),
				ownedHeaders: () => ({}),
				request: async (method, path) => {
					calls.push([method, path]);
					assert.fail("unexpected business call");
				},
				releaseRequest: async () => assert.fail("no credential may be issued"),
				templateJourney: async () =>
					assert.fail("unexpected template operation"),
				loginBrowsers: [],
			});
		} finally {
			await closeAcceptanceBrowsers([browser], undefined, finish);
		}
	};
	await assert.rejects(continueRun, (error) => {
		assert.match(error.message, redeploy);
		assert(!error.message.includes(identity.userId));
		assert(!error.message.includes(options.deploymentRoot));
		const users = verifiedBindingChange(error);
		assert.deepEqual(users, {
			owner: createHash("sha256")
				.update(identity.userId)
				.digest("hex")
				.slice(0, 16),
			boundInDeploymentIdentities: false,
		});
		assert.ok(!JSON.stringify(users).includes(identity.userId));
		assert.equal(verifiedBindingChange(new Error(error.message)), undefined);
		assert.equal(
			verifiedBindingChange(Object.create(Object.getPrototypeOf(error))),
			undefined,
		);
		return true;
	});
	assert.deepEqual(calls, ["close-login"]);
	assert.deepEqual(finish, {});
});

// biome-ignore lint/suspicious/noUndeclaredEnvVars: This opt-in Node test uses the existing OIDC browser fixture flag.
const realBrowser = process.env.AGENT_INFRA_TEST_REAL_OIDC_BROWSER === "1";
const requireFromWeb = createRequire(
	new URL("../apps/web/package.json", import.meta.url),
);
test("isolated Chromium issues a verified HTTPS Owner and only reaches the synthetic OIDC session", {
	skip: !realBrowser,
	timeout: 45_000,
}, async (t) => {
	const { chromium } = requireFromWeb("@playwright/test");
	const tls = mkdtempSync(join(tmpdir(), "binding-loopback-tls-"));
	t.after(() => rmSync(tls, { recursive: true, force: true }));
	const cert = join(tls, "certificate.pem");
	const key = join(tls, "private-key.pem");
	execFileSync(
		"openssl",
		[
			"req",
			"-x509",
			"-newkey",
			"rsa:2048",
			"-nodes",
			"-keyout",
			key,
			"-out",
			cert,
			"-days",
			"1",
			"-subj",
			"/CN=127.0.0.1",
		],
		{ stdio: "ignore" },
	);
	const requests = [];
	const server = createServer(
		{ key: readFileSync(key), cert: readFileSync(cert) },
		(request, response) => {
			if (request.url === "/favicon.ico") return response.writeHead(204).end();
			requests.push([request.method, request.url]);
			if (request.method !== "GET") return response.writeHead(405).end();
			if (request.url === "/auth/oidc/login")
				return response.writeHead(302, { location: "/" }).end();
			if (request.url === "/")
				return response
					.writeHead(200, { "content-type": "text/html" })
					.end("<p>synthetic login</p>");
			if (request.url === "/api/v1/session") {
				return response
					.writeHead(200, { "content-type": "application/json" })
					.end(JSON.stringify({ user: { userId: expectedUserId } }));
			}
			response.writeHead(404).end();
		},
	);
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	t.after(async () => {
		server.closeAllConnections();
		await new Promise((resolve) => server.close(resolve));
	});
	const origin = `https://127.0.0.1:${server.address().port}`;
	const { options, file } = fixture(t, { origin });
	const bind = prepareAcceptanceIdentityBinding(options);
	const browsers = [];
	t.after(() => closeAcceptanceBrowsers(browsers, undefined, {}));
	const desktop = {
		launch: async () => {
			const browser = await chromium.launch({
				headless: true,
				args: ["--no-proxy-server", "--disable-background-networking"],
			});
			return {
				newContext: (options) =>
					browser.newContext({ ...options, ignoreHTTPSErrors: true }),
				close: () => browser.close(),
			};
		},
		signedIn: async () => {},
	};
	const owner = await signInEmployee({
		chromium,
		desktop,
		origin,
		name: "owner",
		expectedUserId,
		address: "127.0.0.1",
		browsers,
		signal: options.signal,
	});
	assert.throws(() => bind({ ...owner }), unverified);
	assert.throws(() => bind(owner), redeploy);
	assert.equal(
		JSON.parse(readFileSync(file, "utf8")).subjects.owner.userId,
		expectedUserId,
	);
	assert.deepEqual(requests, [
		["GET", "/auth/oidc/login"],
		["GET", "/"],
		["GET", "/api/v1/session"],
	]);
});
