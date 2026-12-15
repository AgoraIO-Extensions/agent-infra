import assert from "node:assert/strict";
import { test } from "node:test";
import { renderProductionImageMarkers } from "../deploy/ack/production-image-markers.ts";
import { deriveImageBindings } from "../deploy/ack/release-image-bindings.ts";

const codex = `sha256:${"a".repeat(64)}`;
const previous = `sha256:${"b".repeat(64)}`;
const worker = `sha256:${"c".repeat(64)}`;
const pins = {
	digests: { CODEX: codex, WORKER: worker },
	bindings: {
		api: [
			{ templateId: "codex", imageDigest: previous },
			{ templateId: "codex", imageDigest: codex, transport: "paseo-sdk-pod" },
		],
		worker: [{ imageDigest: codex, templateId: "codex" }],
	},
};

test("API and Worker modules preserve role-specific row and field order, trailing commas and original bytes", () => {
	const text =
		"/* 配置 */\r\nexport const rows = [/*@@IMAGE_BINDINGS@@*/];\r\n";
	const api = `/* 配置 */\r\nexport const rows = [{"templateId":"codex","imageDigest":"${previous}"},{"templateId":"codex","imageDigest":"${codex}","transport":"paseo-sdk-pod"},];\r\n`;
	const expectedWorker = `/* 配置 */\r\nexport const rows = [{"imageDigest":"${codex}","templateId":"codex"},];\r\n`;
	assert.equal(renderProductionImageMarkers(text, "api", pins), api);
	assert.equal(
		renderProductionImageMarkers(text, "worker", pins),
		expectedWorker,
	);
});

test("the six image pins replace only matching digest markers and keep deployment tokens for the next stage", () => {
	const digest = (digit) => `sha256:${digit.repeat(64)}`;
	const all = {
		...pins,
		digests: {
			...pins.digests,
			PI: digest("1"),
			OPENCODE: digest("2"),
			CLAUDE: digest("3"),
			RUNTIME_HOST: digest("4"),
		},
	};
	const input =
		"@@IMAGE_CODEX_DIGEST@@ @@IMAGE_WORKER_DIGEST@@ @@IMAGE_PI_DIGEST@@ @@IMAGE_OPENCODE_DIGEST@@ @@IMAGE_CLAUDE_DIGEST@@ @@IMAGE_RUNTIME_HOST_DIGEST@@ @@IMAGE_CODEX_DIGEST@@ @@AGENT_INFRA_SOURCE_SHA@@";
	assert.equal(
		renderProductionImageMarkers(input, "api", all),
		`${codex} ${worker} ${digest("1")} ${digest("2")} ${digest("3")} ${digest("4")} ${codex} @@AGENT_INFRA_SOURCE_SHA@@`,
	);
	for (const value of [
		undefined,
		"latest",
		codex.toUpperCase(),
		codex.slice(1),
	]) {
		assert.throws(
			() =>
				renderProductionImageMarkers("@@IMAGE_PI_DIGEST@@", "worker", {
					...all,
					digests: { PI: value },
				}),
			{ message: "IMAGE_BINDING_DIGEST_INVALID" },
		);
	}
});

test("registry markers require the selected environment's matching HTTPS endpoint and pull prefix", () => {
	const text =
		"'@@IMAGE_REGISTRY_ENDPOINT@@' + '@@IMAGE_REGISTRY_PREFIX@@' + '@@IMAGE_REGISTRY_PREFIX@@'";
	const registry = {
		endpoint: "https://images.example.test",
		imageReferencePrefix: "images.example.test",
	};
	assert.equal(
		renderProductionImageMarkers(text, "api", { ...pins, registry }),
		"'https://images.example.test' + 'images.example.test' + 'images.example.test'",
	);
	for (const bad of [
		undefined,
		{},
		{ ...registry, endpoint: "http://images.example.test" },
		{ ...registry, endpoint: "https://elsewhere.example.test" },
		{ endpoint: "https://host/path", imageReferencePrefix: "host/path" },
	]) {
		assert.throws(
			() =>
				renderProductionImageMarkers(text, "worker", {
					...pins,
					registry: bad,
				}),
			{ message: "IMAGE_REGISTRY_BINDING_INVALID" },
		);
	}
});

test("only the current Codex API row selects transport and it must be unambiguous", () => {
	const text = "{id:'codex'/*@@IMAGE_CODEX_TRANSPORT@@*/}";
	assert.equal(
		renderProductionImageMarkers(text, "api", pins),
		"{id:'codex',transport:'paseo-sdk-pod'}",
	);
	const native = { templateId: "codex", imageDigest: codex };
	assert.equal(
		renderProductionImageMarkers(text, "api", {
			...pins,
			bindings: { api: [native] },
		}),
		"{id:'codex'}",
	);
	for (const api of [
		[],
		[pins.bindings.api[0]],
		[native, native],
		[{ ...native, transport: "other" }],
	]) {
		assert.throws(
			() =>
				renderProductionImageMarkers(text, "api", {
					...pins,
					bindings: { api },
				}),
			{ message: "IMAGE_CODEX_TRANSPORT_INVALID" },
		);
	}
	assert.throws(() => renderProductionImageMarkers(text, "worker", pins), {
		message: "IMAGE_CODEX_TRANSPORT_INVALID",
	});
});

test("a module without image markers needs no pins and unresolved markers never escape", () => {
	const input = "export default '@@AGENT_INFRA_NAMESPACE@@';\n";
	assert.equal(renderProductionImageMarkers(input, "worker", {}), input);
	assert.throws(
		() =>
			renderProductionImageMarkers("/*@@IMAGE_BINDINGS@@*/", "api", {
				bindings: { worker: [] },
			}),
		{ message: "IMAGE_TEMPLATE_BINDINGS_INVALID" },
	);
	for (const text of [
		"@@IMAGE_UNKNOWN@@",
		"@@IMAGE_PREVIEW_PATH@@",
		"@@IMAGE_PI_DIGEST@@ @@IMAGE_UNRESOLVED@@",
	]) {
		assert.throws(
			() =>
				renderProductionImageMarkers(text, "worker", {
					...pins,
					digests: { PI: worker },
				}),
			{ message: "IMAGE_BINDING_UNKNOWN" },
		);
	}
});

test("an absent or malformed Codex digest cannot select transport through an equally invalid row", () => {
	for (const imageDigest of [undefined, "not-a-digest"]) {
		assert.throws(
			() =>
				renderProductionImageMarkers("/*@@IMAGE_CODEX_TRANSPORT@@*/", "api", {
					bindings: { api: [{ templateId: "codex", imageDigest }] },
					digests: { CODEX: imageDigest },
				}),
			{ message: "IMAGE_BINDING_DIGEST_INVALID" },
		);
	}
});

test("release-derived pins render the expected production API and Worker module bytes", () => {
	const baseline = {
		digests: {
			CODEX: previous,
			CLAUDE: previous,
			PI: previous,
			OPENCODE: previous,
			RUNTIME_HOST: previous,
			WORKER: previous,
		},
		registry: {
			endpoint: "https://images.example.test",
			imageReferencePrefix: "images.example.test",
		},
		bindings: {
			api: [
				{
					templateId: "codex",
					imageDigest: previous,
					transport: "paseo-sdk-pod",
				},
			],
			worker: [{ imageDigest: previous, templateId: "codex" }],
		},
	};
	const digests = { ...baseline.digests, CODEX: codex, WORKER: worker };
	const expected = {
		api: `export const config = { endpoint: 'https://images.example.test', worker: '${worker}', codex: '${codex}',transport:'paseo-sdk-pod', rows: [{"templateId":"codex","imageDigest":"${previous}","transport":"paseo-sdk-pod"},{"templateId":"codex","imageDigest":"${codex}","transport":"paseo-sdk-pod"},] };\n`,
		worker: `export const config = { endpoint: 'https://images.example.test', worker: '${worker}', codex: '${codex}', rows: [{"imageDigest":"${previous}","templateId":"codex"},{"imageDigest":"${codex}","templateId":"codex"},] };\n`,
	};
	const derived = JSON.parse(
		deriveImageBindings(
			Buffer.from(JSON.stringify(baseline)),
			digests,
		).bytes.toString(),
	);
	for (const role of ["api", "worker"]) {
		const transport = role === "api" ? "/*@@IMAGE_CODEX_TRANSPORT@@*/" : "";
		const source = `export const config = { endpoint: '@@IMAGE_REGISTRY_ENDPOINT@@', worker: '@@IMAGE_WORKER_DIGEST@@', codex: '@@IMAGE_CODEX_DIGEST@@'${transport}, rows: [/*@@IMAGE_BINDINGS@@*/] };\n`;
		const rendered = renderProductionImageMarkers(source, role, derived);
		assert.deepEqual(Buffer.from(rendered), Buffer.from(expected[role]));
	}
});
