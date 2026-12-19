import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
	chmodSync,
	copyFileSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parse } from "yaml";
import {
	productionRenderInputSha256,
	productionValuesMode,
	selectProductionValuesProtocol,
} from "../deploy/ack/production-render-protocol.ts";

const chart = "apiVersion: v2\nname: fixture\n";
const modern =
	chart +
	'annotations:\n  agent-infra.agora.io/production-values-renderer: "1"\n';
const consumer =
	"#!/usr/bin/env bash\n# agent-infra-production-values-contract: 1 verified-copy\n";

test("a legacy production diff selects its original render without installing YAML", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "production-render-protocol-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const copy = join(dir, "protocol.ts");
	copyFileSync(
		new URL("../deploy/ack/production-render-protocol.ts", import.meta.url),
		copy,
	);
	const output = execFileSync(
		process.execPath,
		[
			"--input-type=module",
			"-e",
			`
		import { selectProductionValuesProtocol } from ${JSON.stringify(pathToFileURL(copy).href)};
		const protocol = selectProductionValuesProtocol(${JSON.stringify(chart)}, () => { throw new Error("legacy diff loaded a YAML parser"); }, () => { throw new Error("legacy diff read a private capability"); });
		process.stdout.write(protocol ?? "legacy");
	`,
		],
		{ cwd: dir, encoding: "utf8", env: {} },
	);
	assert.equal(output, "legacy");
});

function consumeFixture(t, phase) {
	const executor = mkdtempSync(
		join(realpathSync(tmpdir()), "render-consumer-test-"),
	);
	t.after(() => rmSync(executor, { recursive: true, force: true }));
	const helm = join(executor, "helm/agent-infra");
	mkdirSync(helm, { recursive: true });
	const staging = mkdtempSync(join(executor, "production-render-"));
	const output = mkdtempSync(join(executor, "agent-infra-deploy."));
	const sources = {
		"values-environment.yaml": join(helm, "values-prod.yaml"),
		"values-generic.yaml": join(helm, "values-generic-chart-prod.yaml"),
		"values.json": join(staging, "values.json"),
		"values-worker.json": join(executor, "sdk-session-write-values.json"),
		"missing-validations": join(staging, "missing-validations"),
		"release.json": join(executor, "release.json"),
	};
	const payloads = new Map(
		Object.keys(sources).map((name, index) => [
			name,
			Buffer.from(
				name === "missing-validations"
					? phase === "plan"
						? ""
						: "template-validation-pi.json"
					: [index, 127, 255, 10],
			),
		]),
	);
	for (const [name, file] of Object.entries(sources)) {
		writeFileSync(file, payloads.get(name), {
			mode: name === "values-worker.json" ? 0o400 : 0o600,
		});
	}
	const env = {
		AGENT_INFRA_PRODUCTION_PHASE: phase,
		AGENT_INFRA_PRODUCTION_VALUES_CONTRACT: "1",
		AGENT_INFRA_RELEASE_FILE: sources["release.json"],
		AGENT_INFRA_PRODUCTION_VALUES_FILE: sources["values.json"],
		AGENT_INFRA_PRODUCTION_MISSING_VALIDATIONS_FILE:
			sources["missing-validations"],
		AGENT_INFRA_PUBLICATION_WORKER_VALUES_FILE: sources["values-worker.json"],
	};
	env.AGENT_INFRA_PRODUCTION_RENDER_INPUT_SHA256 =
		productionRenderInputSha256(env);
	const cli = fileURLToPath(
		new URL("../deploy/ack/production-render-protocol.ts", import.meta.url),
	);
	const consume = (override = {}) =>
		spawnSync(
			process.execPath,
			[cli, join(output, "values.json"), join(output, "missing-validations")],
			{
				encoding: "utf8",
				env: { ...env, ...override },
			},
		);
	return { sources, payloads, output, consume };
}

test("the consumer writes all checked layer and release bytes with private permissions", async (t) => {
	for (const phase of ["plan", "apply"]) {
		await t.test(phase, (t) => {
			const { payloads, consume, output } = consumeFixture(t, phase);
			const result = consume();
			assert.equal(result.status, 0, result.stderr);
			assert.equal(result.stdout, "");
			for (const [name, bytes] of payloads) {
				const copy = join(output, name);
				assert.deepEqual(readFileSync(copy), bytes);
				assert.equal(lstatSync(copy).mode & 0o777, 0o600);
			}
		});
	}
});

test("the production consumer rejects late input changes before writing any layer", async (t) => {
	for (const [name, mutate] of [
		[
			"environment values",
			({ sources }) =>
				writeFileSync(sources["values-environment.yaml"], "changed"),
		],
		[
			"generic values",
			({ sources }) => writeFileSync(sources["values-generic.yaml"], "changed"),
		],
		[
			"generated values",
			({ sources }) => writeFileSync(sources["values.json"], "changed"),
		],
		[
			"Worker override",
			({ sources }) => {
				chmodSync(sources["values-worker.json"], 0o600);
				writeFileSync(sources["values-worker.json"], "changed");
			},
		],
		[
			"erased missing validations",
			({ sources }) => writeFileSync(sources["missing-validations"], ""),
		],
		["missing release", ({ sources }) => rmSync(sources["release.json"])],
		[
			"same bytes through a link",
			({ sources }) => {
				const file = sources["values.json"];
				copyFileSync(file, `${file}.other`);
				rmSync(file);
				symlinkSync(`${file}.other`, file);
			},
		],
		[
			"changed staged permissions",
			({ sources }) => chmodSync(sources["values.json"], 0o644),
		],
		[
			"missing protected digest",
			() => ({ AGENT_INFRA_PRODUCTION_RENDER_INPUT_SHA256: "" }),
		],
	]) {
		await t.test(name, (subtest) => {
			const fixture = consumeFixture(subtest, "apply");
			const result = fixture.consume(mutate(fixture));
			assert.equal(result.status, 1);
			assert.equal(result.stdout, "");
			assert.equal(result.stderr, "DEPLOY_PRODUCTION_RENDER_INPUTS_CHANGED\n");
			assert.deepEqual(readdirSync(fixture.output), []);
		});
	}
});

test("a production App that selects v1 requires an unambiguous capability in the pinned consumer", () => {
	assert.equal(
		selectProductionValuesProtocol(modern, parse, () => consumer),
		"1",
	);
	assert.throws(
		() => selectProductionValuesProtocol(modern, parse, () => "#!/bin/bash\n"),
		/^Error: DEPLOY_PRODUCTION_RENDER_CONTRACT_UNSUPPORTED$/u,
	);
	assert.throws(
		() =>
			selectProductionValuesProtocol(modern, parse, () =>
				consumer.replace(" verified-copy", ""),
			),
		/^Error: DEPLOY_PRODUCTION_RENDER_CONTRACT_UNSUPPORTED$/u,
	);
	assert.throws(
		() =>
			selectProductionValuesProtocol(modern, parse, () => consumer + consumer),
		/^Error: DEPLOY_PRODUCTION_RENDER_CONTRACT_UNSUPPORTED$/u,
	);
	assert.throws(
		() =>
			selectProductionValuesProtocol(modern, parse, () =>
				consumer.replace(": 1", ": 2"),
			),
		/^Error: DEPLOY_PRODUCTION_RENDER_CONTRACT_UNSUPPORTED$/u,
	);
	assert.throws(
		() =>
			selectProductionValuesProtocol(
				modern.replace('"1"', '"2"'),
				parse,
				() => consumer,
			),
		/^Error: DEPLOY_PRODUCTION_RENDER_CONTRACT_INVALID$/u,
	);
	assert.throws(
		() =>
			selectProductionValuesProtocol(modern + modern, parse, () => consumer),
		/^Error: DEPLOY_PRODUCTION_RENDER_CONTRACT_INVALID$/u,
	);
});

test("quoted Helm annotations select the same contract when the key uses YAML escapes", () => {
	for (const escaped of [String.raw`\u002f`, String.raw`\x2f`]) {
		const chart = modern.replace(
			"agent-infra.agora.io/production-values-renderer:",
			`"agent-infra.agora.io${escaped}production-values-renderer":`,
		);
		assert.equal(
			selectProductionValuesProtocol(chart, parse, () => consumer),
			"1",
		);
		assert.throws(
			() => selectProductionValuesProtocol(chart, parse, () => "#!/bin/bash\n"),
			/^Error: DEPLOY_PRODUCTION_RENDER_CONTRACT_UNSUPPORTED$/u,
		);
	}
});

test("descriptions and script bodies cannot claim the production render capability", () => {
	assert.throws(
		() =>
			selectProductionValuesProtocol(
				chart +
					'description: |\n  agent-infra.agora.io/production-values-renderer: "1"\n',
				parse,
				() => consumer,
			),
		/^Error: DEPLOY_PRODUCTION_RENDER_CONTRACT_INVALID$/u,
	);
	assert.throws(
		() =>
			selectProductionValuesProtocol(
				modern,
				parse,
				() =>
					"#!/bin/bash\ncat <<'EOF'\n# agent-infra-production-values-contract: 1 verified-copy\nEOF\n",
			),
		/^Error: DEPLOY_PRODUCTION_RENDER_CONTRACT_UNSUPPORTED$/u,
	);
});

test("the consumer mode follows the same command contract for direct and subprocess renders", () => {
	for (const args of [
		["preflight-manifest"],
		["preflight"],
		["preflight-retained"],
		["gate", "--preflight-pending"],
	]) {
		assert.equal(productionValuesMode(args), "pending");
	}
	for (const args of [["diff"], ["deploy"], ["gate", "--output", "receipt"]]) {
		assert.equal(productionValuesMode(args), "selective");
	}
	for (const args of [["verify"], ["status"], ["rollback"], ["accept"]]) {
		assert.equal(productionValuesMode(args), undefined);
	}
});
