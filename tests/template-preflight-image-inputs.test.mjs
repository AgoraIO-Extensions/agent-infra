import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { productionPreflightImageInputs } from "../deploy/ack/template-preflight-image-inputs.ts";

const source = "a".repeat(40);
const digest = `sha256:${"b".repeat(64)}`;
const native = { templateId: "codex", imageDigest: digest };
const sdk = { ...native, transport: "paseo-sdk-pod" };
const retained = { ...sdk, imageDigest: `sha256:${"c".repeat(64)}` };
const installation = "@@AGENT_INFRA_INSTALLATION_ID@@";
const plain = `throw Error("never evaluate this module"); export const installation = "${installation}";\r\n`;
const markedApi = `export const codex={ digest:'@@IMAGE_CODEX_DIGEST@@'/*@@IMAGE_CODEX_TRANSPORT@@*/ }; // ${installation}\n`;
const markedWorker =
	"const retained=[/*@@IMAGE_BINDINGS@@*/];\n// @@IMAGE_REGISTRY_ENDPOINT@@ @@IMAGE_REGISTRY_PREFIX@@\n";
const base = { digests: { CODEX: digest }, bindings: { api: [], worker: [] } };
const release = {
	digests: { CODEX: digest },
	bindings: { api: [sdk], worker: [retained] },
	registry: {
		endpoint: "https://pull.example.invalid",
		imageReferencePrefix: "pull.example.invalid",
	},
};

function fixture(t) {
	const root = realpathSync(
		mkdtempSync(join(tmpdir(), "preflight-image-inputs-")),
	);
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const secrets = join(root, "secrets");
	mkdirSync(secrets, { mode: 0o700 });
	const save = (name, value) => {
		const file = join(secrets, name);
		mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
		writeFileSync(
			file,
			typeof value === "string" ? value : JSON.stringify(value),
			{ mode: 0o600 },
		);
	};
	return { secrets, save, path: join(secrets, "release-config", source) };
}

const scenarios = [
	[
		"unmarked files do not need bindings",
		({ save }) => {
			save("config/api/configuration.mjs", plain);
			save("config/worker/configuration.mjs", plain);
			return { api: plain, worker: plain };
		},
	],
	[
		"selected unmarked files also leave binding files unopened",
		({ save }) => {
			save(`release-config/${source}/worker/profile.json`, {});
			save("config/api/configuration.mjs", plain);
			save("config/worker/configuration.mjs", plain);
			save("image-bindings.json", "invalid private base");
			return { api: plain, worker: plain, scoped: true };
		},
	],
	[
		"legacy inline base and absent Registry use the public Registry",
		({ save }) => {
			save("config/api/configuration.mjs", markedApi);
			save("config/worker/configuration.mjs", markedWorker);
			save("image-bindings.json", base);
			return {
				api: markedApi
					.replace("@@IMAGE_CODEX_DIGEST@@", digest)
					.replace("/*@@IMAGE_CODEX_TRANSPORT@@*/", ""),
				worker: "const retained=[];\n// https://ghcr.io ghcr.io\n",
			};
		},
	],
	[
		"release-scoped binding rows, SDK transport and explicit Registry",
		({ save }) => {
			save("config/api/configuration.mjs", markedApi);
			save("config/worker/configuration.mjs", markedWorker);
			save(`release-config/${source}/image-bindings.json`, release);
			save("image-bindings.json", "invalid private base");
			return {
				api: markedApi
					.replace("@@IMAGE_CODEX_DIGEST@@", digest)
					.replace(
						"/*@@IMAGE_CODEX_TRANSPORT@@*/",
						",transport:'paseo-sdk-pod'",
					),
				worker: `const retained=[${JSON.stringify(retained)},];\n// https://pull.example.invalid pull.example.invalid\n`,
				scoped: true,
			};
		},
	],
	[
		"older release pins can also omit Registry",
		({ save }) => {
			save("config/worker/configuration.mjs", markedWorker);
			save(`release-config/${source}/image-bindings.json`, {
				...release,
				registry: null,
			});
			return {
				worker: `const retained=[${JSON.stringify(retained)},];\n// https://ghcr.io ghcr.io\n`,
				scoped: true,
			};
		},
	],
	[
		"a selected release missing its bindings cannot fall back",
		({ save }) => {
			save(`release-config/${source}/worker/profile.json`, {});
			save("config/api/configuration.mjs", markedApi);
			save("image-bindings.json", base);
			return { errors: { api: "ENOENT" }, scoped: true };
		},
	],
	[
		"an empty release cannot use the legacy inline exception",
		({ save }) => {
			save(`release-config/${source}/image-bindings.json`, base);
			save("config/api/configuration.mjs", markedApi);
			return { errors: { api: "IMAGE_CODEX_TRANSPORT_INVALID" }, scoped: true };
		},
	],
	[
		"an unknown digest or Registry marker fails closed",
		({ save }) => {
			save("config/api/configuration.mjs", "/* @@IMAGE_OTHER_DIGEST@@ */");
			save("config/worker/configuration.mjs", "/* @@IMAGE_REGISTRY_OTHER@@ */");
			save("image-bindings.json", base);
			return {
				errors: {
					api: "IMAGE_BINDING_UNKNOWN",
					worker: "IMAGE_BINDING_UNKNOWN",
				},
			};
		},
	],
	[
		"malformed role, digest or Registry is rejected only when needed",
		({ save }) => {
			save("config/api/configuration.mjs", "/* @@IMAGE_CODEX_DIGEST@@ */");
			save("config/worker/configuration.mjs", markedWorker);
			save("image-bindings.json", {
				...base,
				digests: { CODEX: "malformed" },
				registry: {
					endpoint: "https://other.invalid",
					imageReferencePrefix: "pull.example.invalid",
				},
			});
			return {
				errors: {
					api: "IMAGE_BINDING_DIGEST_INVALID",
					worker: "IMAGE_REGISTRY_BINDING_INVALID",
				},
			};
		},
	],
	[
		"contradictory transport bindings are rejected",
		({ save }) => {
			save("config/api/configuration.mjs", markedApi);
			save(`release-config/${source}/image-bindings.json`, {
				...release,
				bindings: { api: [native, sdk] },
			});
			return { errors: { api: "IMAGE_CODEX_TRANSPORT_INVALID" }, scoped: true };
		},
	],
];

function check(
	{ imageDirectory, readModule },
	{ api, worker, errors, scoped },
	scopedPath,
) {
	assert.equal(imageDirectory, scoped ? scopedPath : undefined);
	for (const [role, expected] of Object.entries({ api, worker })) {
		if (expected !== undefined) assert.equal(readModule(role), expected);
		const code = errors?.[role];
		if (code)
			assert.throws(
				() => readModule(role),
				(error) => (error.code ?? error.message) === code,
			);
	}
}

for (const [name, setup] of scenarios) {
	test(name, (t) => {
		const f = fixture(t);
		const expected = setup(f);
		check(productionPreflightImageInputs(f.secrets, source), expected, f.path);
	});
}

test("source validation and directory selection are fixed before reading either role", (t) => {
	const f = fixture(t);
	assert.throws(() => productionPreflightImageInputs(f.secrets, "../prod"), {
		message: "DEPLOY_RELEASE_INVALID",
	});
	const inputs = productionPreflightImageInputs(f.secrets, source);
	f.save(`release-config/${source}/image-bindings.json`, release);
	f.save("image-bindings.json", base);
	f.save("config/api/configuration.mjs", markedApi);
	assert.equal(inputs.imageDirectory, undefined);
	assert.doesNotMatch(inputs.readModule("api"), /paseo-sdk-pod/u);
	assert.match(
		productionPreflightImageInputs(f.secrets, source).readModule("api"),
		/paseo-sdk-pod/u,
	);
});

// biome-ignore lint/suspicious/noUndeclaredEnvVars: This optional pinned-source comparison runs directly with Node.
const legacyFile = process.env.AGENT_INFRA_PREFLIGHT_IMAGE_LEGACY;
test("fixed private deployment reader agrees with the production reader", {
	skip: !legacyFile,
}, async (t) => {
	const bytes = readFileSync(legacyFile);
	assert.equal(
		createHash("sha256").update(bytes).digest("hex"),
		"5ced9cf79d6ce0b330f77db7ab516cd2ae21220a534c59bce37c303adb5c0da2",
	);
	const lines = bytes.toString("utf8").split("\n");
	const functions = [
		...lines.slice(79, 84),
		...lines.slice(106, 112),
		...lines.slice(119, 152),
	]
		.join("\n")
		.replaceAll("export function ", "function ");
	for (const [name, setup] of scenarios) {
		await t.test(name, (st) => {
			const f = fixture(st);
			const expected = setup(f);
			const legacy = runInNewContext(
				`${functions}\n({imageConfigurationDirectory,imageConfigurationModule})`,
				{
					join,
					readFileSync,
					existsSync,
					json: (file) => JSON.parse(readFileSync(file, "utf8")),
					previewImageModule: () => assert.fail("not a preview test"),
				},
			);
			const imageDirectory = legacy.imageConfigurationDirectory(
				f.secrets,
				source,
			);
			check(
				{
					imageDirectory,
					readModule: (role) =>
						legacy.imageConfigurationModule(
							f.secrets,
							role,
							imageDirectory,
							"prod",
						),
				},
				expected,
				f.path,
			);
			check(
				productionPreflightImageInputs(f.secrets, source),
				expected,
				f.path,
			);
		});
	}
});

test("API and Worker consume the same selected pin bytes", (t) => {
	const f = fixture(t);
	f.save("config/api/configuration.mjs", markedApi);
	f.save("config/worker/configuration.mjs", markedWorker);
	const name = `release-config/${source}/image-bindings.json`;
	f.save(name, release);
	const selected = productionPreflightImageInputs(f.secrets, source);
	assert.match(selected.readModule("worker"), /pull\.example\.invalid/u);
	f.save(name, { ...release, bindings: { api: [], worker: [] } });
	assert.match(selected.readModule("api"), /paseo-sdk-pod/u);
	assert.throws(
		() => productionPreflightImageInputs(f.secrets, source).readModule("api"),
		{
			message: "IMAGE_CODEX_TRANSPORT_INVALID",
		},
	);
});
