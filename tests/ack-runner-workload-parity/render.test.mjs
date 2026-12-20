import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { parseAllDocuments } from "yaml";
import {
	productionWorkerAnnotationPolicy,
	productionWorkloadRenderFlags,
} from "../../deploy/ack/production-workload-adoption.ts";
import {
	kinds,
	policies,
} from "../../deploy/ack/runners/production-workload-policy.ts";

const source = "284a0e975ca072547c46f8bb6bc1f5d74b89ad4a";
const chartTree = "d36d80e5aabede8b126ecc30aec7f6da97e6777b";
const outputs = {
	0: "82c3452e32c43e9998bd16b874505409d07b29926e53148575f0a6da13db393b",
	1: "62bbaf64211cab1a14f8b7c25214f5cf785df4792cd8c6c06df30950c6e99519",
	256: "c30ff498048e3f1ffcbccb5762c673f3bf877fd210be1c0a2a6a36a89cec204c",
};

test("six old policy outputs and 66 refusals match on the frozen public App chart", async (t) => {
	const scratch = mkdtempSync(join(tmpdir(), "production-workloads-fixture-"));
	t.after(() => rmSync(scratch, { recursive: true, force: true }));
	const chart = join(scratch, "chart");
	mkdirSync(chart);
	const archive = execFileSync("git", ["archive", "--format=tar", chartTree]);
	execFileSync("tar", ["-xf", "-", "-C", chart], { input: archive });
	const valuesModule = join(scratch, "ack-chart-values.ts");
	writeFileSync(
		valuesModule,
		execFileSync("git", [
			"show",
			`${source}:tests/fixtures/ack-chart-values.ts`,
		]),
	);
	const { productionChartValues } = await import(pathToFileURL(valuesModule));
	const values = {
		...productionChartValues(),
		agentVersion: "1.0.0",
		skillHub: {
			enabled: true,
			scannerImage: `registry.example.invalid/scanner@sha256:${"b".repeat(64)}`,
			objectStorage: { enabled: true },
		},
		postgres: {
			enabled: true,
			adminUser: "bootstrap_admin",
			initialDatabase: "postgres",
			adminSecret: "db-admin",
			initializationSecret: "db-init",
			bootstrapInstallationId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
		},
		migrations: { enabled: true },
		smokeTest: { enabled: true },
	};
	const env = {
		PATH: process.env.PATH,
		HOME: scratch,
		HELM_CONFIG_HOME: join(scratch, "config"),
		HELM_CACHE_HOME: join(scratch, "cache"),
		HELM_DATA_HOME: join(scratch, "data"),
		KUBECONFIG: join(scratch, "no-cluster"),
	};
	assert.match(
		execFileSync("helm", ["version", "--short"], { env, encoding: "utf8" }),
		/^v3\.18\.5(?:\+|\s|$)/u,
	);

	let accepted = 0;
	let rejected = 0;
	for (const history of ["agent-infra", "agent-infra-helm-history"]) {
		const raw = execFileSync(
			"helm",
			[
				"template",
				"agent-infra",
				chart,
				"-n",
				history,
				"--kube-version",
				"1.36.1",
				"-f",
				"-",
				...productionWorkloadRenderFlags(false),
			],
			{ input: JSON.stringify(values), env, encoding: "utf8", timeout: 15_000 },
		);
		const docs = parseAllDocuments(raw);
		assert.ok(docs.every((doc) => doc.errors.length === 0));
		const all = docs.map((doc) => doc.toJS()).filter(Boolean);
		for (const count of [0, 1, 256]) {
			const approved = Array.from({ length: count }, (_, index) =>
				JSON.stringify({
					namespaceUid: "00000000-0000-4000-8000-000000000001",
					revision: Number.MAX_SAFE_INTEGER - count + 1 + index,
					sourceSha:
						index === count - 1
							? "a".repeat(40)
							: index.toString(16).padStart(40, "0"),
				}),
			);
			const { expression, variable } = count
				? productionWorkerAnnotationPolicy(approved, true)
				: {};
			const list = policies(all, expression, variable);
			assert.equal(list.items.length, 8);
			assert.equal(
				list.items.filter((item) => item.kind === "ValidatingAdmissionPolicy")
					.length,
				4,
			);
			assert.equal(
				list.items.filter(
					(item) =>
						item.kind === "ValidatingAdmissionPolicyBinding" &&
						item.spec.validationActions.join("") === "Deny",
				).length,
				4,
			);
			const sha = createHash("sha256")
				.update(JSON.stringify(list))
				.digest("hex");
			assert.equal(sha, outputs[count], `${history} / ${count}`);
			t.diagnostic(`${history} / ${count}: ${sha}`);
			accepted += 1;
		}
		for (const [kind, config] of Object.entries(kinds)) {
			for (const name of config.names) {
				const selected = all.find(
					(item) => item.kind === kind && item.metadata.name === name,
				);
				assert.ok(selected);
				for (const objects of [
					all.filter((item) => item !== selected),
					[...all, selected],
					all.map((item) =>
						item !== selected
							? item
							: { ...item, metadata: { ...item.metadata, namespace: "wrong" } },
					),
				]) {
					assert.throws(() => policies(objects), {
						message: `missing or duplicate release object ${name}`,
					});
					rejected += 1;
				}
			}
		}
		for (const [expression, variable] of [
			["x", undefined],
			[undefined, { name: "ordinaryReadbackSources" }],
			["x", { name: "wrong" }],
		]) {
			assert.throws(
				() => policies(all, expression, variable),
				/incomplete production Worker annotation policy/u,
			);
			rejected += 1;
		}
	}
	assert.equal(accepted, 6);
	assert.equal(rejected, 66);
});
