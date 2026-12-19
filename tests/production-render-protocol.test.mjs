import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { parse } from "yaml";
import {
	productionValuesMode,
	selectProductionValuesProtocol,
} from "../deploy/ack/production-render-protocol.ts";

const chart = "apiVersion: v2\nname: fixture\n";
const modern =
	chart +
	'annotations:\n  agent-infra.agora.io/production-values-renderer: "1"\n';
const consumer =
	"#!/usr/bin/env bash\n# agent-infra-production-values-contract: 1\n";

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
					"#!/bin/bash\ncat <<'EOF'\n# agent-infra-production-values-contract: 1\nEOF\n",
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
