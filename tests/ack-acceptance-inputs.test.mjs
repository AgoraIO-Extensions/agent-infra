import assert from "node:assert/strict";
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { readAcceptanceInputs } from "../deploy/ack/acceptance-inputs.ts";

const templates = ["codex", "claude", "opencode", "pi"];
const relayKey = "fixture-relay-key-only";
const account = { username: "fixture-login", password: "fixture-password" };
const owner = "fixture-bound-owner";
const codes = {
	selection: "ACCEPTANCE_SELECTION_INVALID",
	target: "ACCEPTANCE_TARGET_INVALID",
	settings: "ACCEPTANCE_MODEL_SETTINGS_INVALID",
	identity: "ACCEPTANCE_IDENTITY_INPUT_INVALID",
	account: "ACCEPTANCE_OWNER_CREDENTIALS_INVALID",
	relay: "ACCEPTANCE_RELAY_KEY_INVALID",
};

function fixture(t, environment = "p1", mode = "oidc") {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "ack-inputs-")));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const deploymentRoot = join(root, "deploy");
	const worktree = join(root, "app");
	mkdirSync(worktree);
	const path = (name) => join(deploymentRoot, name);
	const put = (name, content, permissions = 0o600) => {
		const file = path(name);
		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(file, content, { mode: permissions });
		return file;
	};
	const json = (name, value, permissions) =>
		put(name, JSON.stringify(value), permissions);
	const identities = `.secrets/${environment}/config/api/deployment-identities.json`;
	const settings = `environments/${environment}/template-preflight.json`;
	const values = `values-${environment}.yaml`;
	const origin = `https://${environment}.invalid`;
	put(
		values,
		`publicOrigin: ${origin}\nplatformWeb:\n  loginMode: ${mode}\n`,
		0o644,
	);
	json(
		settings,
		{
			templates: Object.fromEntries(
				templates.map((id) => [
					id,
					{ modelId: `${environment}-${id}`, reasoningLevel: "medium" },
				]),
			),
		},
		0o644,
	);
	json(identities, {
		schemaVersion: 1,
		origin,
		subjects: { owner: { userId: owner } },
	});
	const privateFile = json("fixture-private.json", {
		"login/name": { "~account": account },
		keys: [relayKey],
	});
	const env = {
		AGENT_INFRA_OWNER_CREDENTIALS: privateFile + "#/login~1name/~0account",
		AGENT_INFRA_RELAY_KEY: privateFile + "#/keys/0",
		AGENT_INFRA_OWNER_USER_ID: owner,
	};
	const read = (args = [], overrides = {}) =>
		readAcceptanceInputs({
			deploymentRoot,
			environment,
			worktree,
			args: ["--env", environment, ...args],
			env,
			...overrides,
		});
	return {
		root,
		deploymentRoot,
		worktree,
		path,
		put,
		json,
		identities,
		settings,
		values,
		origin,
		env,
		read,
	};
}

test("fixed old input matrix preserves five selections and five refusals in both modes and all six lanes", async (t) => {
	for (const environment of ["p1", "p2", "p3", "p4", "p5", "prod"]) {
		for (const mode of ["oidc", "compatibility"]) {
			await t.test(`${environment} ${mode}`, async (tt) => {
				const f = fixture(tt, environment, mode);
				const base = {
					env: environment,
					origin: f.origin,
					templates,
					features: [],
					browser: false,
					keepAgents: false,
					stopAgents: false,
					bindIdentities: false,
				};
				for (const [args, expected] of [
					[[], {}],
					[
						["--templates", "codex, pi", "--browser", "--keep-agents"],
						{ templates: ["codex", "pi"], browser: true, keepAgents: true },
					],
					[
						["--templates", "none", "--stop-agents"],
						{ templates: [], stopAgents: true },
					],
					[
						["--templates", "none", "--features", "files,skills"],
						{ templates: [], features: ["files", "skills"] },
					],
					[["--bind-identities"], { bindIdentities: true }],
				]) {
					const {
						selection,
						login,
						identity,
						models,
						relayKey: key,
					} = await f.read(args);
					assert.deepEqual(selection, { ...base, ...expected });
					assert.deepEqual(identity, { state: "bound", boundOwnerId: owner });
					assert.deepEqual(
						login,
						mode === "oidc"
							? { mode, expectedUserId: owner, desktop: "local" }
							: { mode, account },
					);
					assert.equal(key, relayKey);
					if (!selection.stopAgents)
						assert.deepEqual(models.codex, {
							modelId: `${environment}-codex`,
							reasoningLevel: "medium",
							preferredModelId: "gpt-5.6-sol",
						});
				}
				for (const args of [
					["--templates", "none"],
					["--templates", "bad"],
					["--features", "bad"],
					["--templates", "none", "--browser", "--features", "files"],
					["--extra"],
				])
					await assert.rejects(f.read(args), { message: codes.selection });
			});
		}
	}
});

test("pending binding remains distinct from an expected employee or an existing bound owner", async (t) => {
	const f = fixture(t);
	const fresh = "fixture-expected-employee";
	f.env.AGENT_INFRA_OWNER_USER_ID = fresh;
	Object.defineProperty(f.env, "AGENT_INFRA_OWNER_CREDENTIALS", {
		get: () => assert.fail("OIDC must never read a compatibility reference"),
	});
	const regular = await f.read();
	assert.deepEqual(regular.login, {
		mode: "oidc",
		expectedUserId: owner,
		desktop: "local",
	});
	const binding = await f.read(["--bind-identities"]);
	assert.deepEqual(binding.login, {
		mode: "oidc",
		expectedUserId: fresh,
		desktop: "local",
	});
	assert.deepEqual(binding.identity, {
		state: "pending-bind",
		previousOwnerId: owner,
	});
	await assert.rejects(f.read(["--bind-identities", "--stop-agents"]), {
		message: codes.identity,
	});
	f.json(f.identities, { subjects: {} });
	await assert.rejects(f.read(), { message: codes.identity });
	assert.deepEqual((await f.read(["--bind-identities"])).identity, {
		state: "pending-bind",
	});
	delete f.env.AGENT_INFRA_OWNER_USER_ID;
	await assert.rejects(f.read(["--bind-identities"]), {
		message: codes.identity,
	});
	assert.deepEqual(JSON.parse(readFileSync(f.path(f.identities), "utf8")), {
		subjects: {},
	});
});

test("selected root, login mode, and source cannot be chosen by an untrusted argument", async (t) => {
	const f = fixture(t);
	await assert.rejects(f.read([], { args: ["--env", "p2"] }), {
		message: codes.target,
	});
	await assert.rejects(f.read([], { args: ["--env", "p1", "--env", "p1"] }), {
		message: codes.selection,
	});
	await assert.rejects(f.read([], { worktree: "relative/path" }), {
		message: codes.target,
	});
	f.put(
		f.values,
		"publicOrigin: https://p1.invalid\nplatformWeb:\n  loginMode: oidcc\n",
	);
	await assert.rejects(f.read(), { message: codes.target });
	f.put(
		f.values,
		"publicOrigin: https://p1.invalid\npublicOrigin: https://p2.invalid\n",
	);
	await assert.rejects(f.read(), { message: codes.target });
	f.put(
		f.values,
		"publicOrigin: https://fixture-user:fixture-pass@p1.invalid/path\n",
	);
	await assert.rejects(f.read(), { message: codes.target });
	const outside = join(f.root, "outside.yaml");
	writeFileSync(outside, "publicOrigin: https://p2.invalid\n");
	rmSync(f.path(f.values));
	symlinkSync(outside, f.path(f.values));
	await assert.rejects(f.read(), { message: codes.target });
});

test("private input pointers retain RFC 6901 escapes and reject insecure or ambiguous references", async (t) => {
	const f = fixture(t, "prod", "compatibility");
	const file = f.json("whole.json", account);
	f.env.AGENT_INFRA_OWNER_CREDENTIALS = file + "#";
	assert.deepEqual((await f.read()).login.account, account);
	f.env.AGENT_INFRA_OWNER_CREDENTIALS = file;
	assert.deepEqual((await f.read()).login.account, account);
	f.env.AGENT_INFRA_OWNER_CREDENTIALS = file + "#/";
	await assert.rejects(f.read(), { message: codes.account });
	f.env.AGENT_INFRA_OWNER_CREDENTIALS = file;
	for (const reference of [
		file + "#bad",
		file + "#/~2x",
		file + "#/constructor",
		file + "#/missing",
		"fixture-relative#/private",
		file + "#/password",
	]) {
		f.env.AGENT_INFRA_OWNER_CREDENTIALS = reference;
		await assert.rejects(f.read(), { message: codes.account });
	}
	f.env.AGENT_INFRA_OWNER_CREDENTIALS = file;
	chmodSync(file, 0o644);
	await assert.rejects(f.read(), { message: codes.account });
	chmodSync(file, 0o600);
	const link = f.path("private-alias");
	symlinkSync(file, link);
	f.env.AGENT_INFRA_OWNER_CREDENTIALS = link;
	await assert.rejects(f.read(), { message: codes.account });
	f.env.AGENT_INFRA_OWNER_CREDENTIALS = file;
	f.env.AGENT_INFRA_RELAY_KEY = file + "#/username";
	await assert.rejects(f.read(), { message: codes.relay });
	f.env.AGENT_INFRA_RELAY_KEY = file + "#/private#path";
	await assert.rejects(f.read(), (error) => {
		assert.equal(error.message, codes.relay);
		assert.equal(error.cause, undefined);
		return true;
	});
});

test("the selected environment's settings, binding file and execution root stay independent", async (t) => {
	const f = fixture(t);
	f.json(f.settings, {
		templates: {
			codex: { modelId: "codex-fixture", reasoningLevel: "medium" },
		},
	});
	assert.deepEqual(
		Object.keys(
			(await f.read(["--templates", "none", "--features", "files"])).models,
		),
		["codex"],
	);
	await assert.rejects(f.read(), { message: codes.settings });
	f.json(f.identities, {
		origin: "https://other.invalid",
		subjects: { owner: { userId: owner } },
	});
	await assert.rejects(f.read(["--templates", "codex"]), {
		message: codes.identity,
	});
	f.json(f.identities, { subjects: { owner: { userId: owner } } });
	chmodSync(f.path(f.identities), 0o644);
	assert.deepEqual((await f.read(["--templates", "codex"])).identity, {
		state: "bound",
		boundOwnerId: owner,
	});
	f.put(
		f.identities,
		'{"subjects":{"owner":{"userId":"first","userId":"different"}}}',
	);
	await assert.rejects(f.read(["--templates", "codex"]), {
		message: codes.identity,
	});
	const outside = join(f.root, "outside.json");
	writeFileSync(
		outside,
		JSON.stringify({ subjects: { owner: { userId: owner } } }),
	);
	rmSync(f.path(f.identities));
	symlinkSync(outside, f.path(f.identities));
	await assert.rejects(f.read(["--templates", "codex"]), {
		message: codes.identity,
	});
});

test("hosted OIDC passes the original run inputs without opening the kubeconfig", async (t) => {
	const f = fixture(t, "prod");
	const hosted = {
		AGENT_INFRA_ACCEPTANCE_DESKTOP: "hosted",
		AGENT_INFRA_KUBECONFIG: join(f.root, "kubeconfig-not-provisioned"),
		GITHUB_RUN_ID: "123",
		GITHUB_RUN_ATTEMPT: "2",
	};
	const { login } = await f.read([], { env: { ...f.env, ...hosted } });
	assert.deepEqual(login, {
		mode: "oidc",
		expectedUserId: owner,
		desktop: "hosted",
		hosted: {
			root: f.deploymentRoot,
			env: "prod",
			host: "prod.invalid",
			source: f.worktree,
			kubeconfig: hosted.AGENT_INFRA_KUBECONFIG,
			runId: "123",
			attempt: "2",
		},
	});
	await assert.rejects(
		f.read([], { env: { ...f.env, ...hosted, GITHUB_RUN_ATTEMPT: "0" } }),
		{ message: codes.target },
	);
	const preview = fixture(t);
	await assert.rejects(
		preview.read([], { env: { ...preview.env, ...hosted } }),
		{ message: codes.target },
	);
});

test("protected compatibility input preserves the no-browser login shape", async (t) => {
	const f = fixture(t, "prod", "compatibility");
	const options = {
		deploymentRoot: f.deploymentRoot,
		environment: "prod",
		args: ["--env", "prod"],
		env: f.env,
	};
	const legacy = await readAcceptanceInputs(options);
	const { source, ...selected } = await readAcceptanceInputs({
		...options,
		sourceSelection: {},
	});
	assert.deepEqual(selected, legacy);
	assert.equal(source.bindingSourceSha, undefined);
	await source.verifyCurrent();
	await assert.rejects(
		readAcceptanceInputs({ ...options, sourceSelection: null }),
		{ message: codes.target },
	);
	await assert.rejects(
		readAcceptanceInputs({
			...options,
			sourceSelection: {},
			worktree: f.worktree,
		}),
		{ message: codes.target },
	);
});
