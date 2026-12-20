import assert from "node:assert/strict";
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { runProductionSingleAgent } from "../deploy/ack/production-single-agent.ts";

const sourceSha = "a".repeat(40);
const oldSha = "b".repeat(40);
const namespace = "synthetic-workload";
const release = "synthetic-release";
const history = "synthetic-history";
const service = "agent-infra-postgres";
const applicationRole = "fixture_api";
const administratorRole = "fixture_admin";
const name = "fixture_platform";
const safeUrl = `postgresql://${applicationRole}:synthetic-never-log@${service}.${namespace}.svc:5432/${name}`;
const key = "standard-template-target.json";
const publication = {
	source: { repository: "AgoraIO-Extensions/agent-infra", sha: sourceSha },
	manifests: {},
};
const approval = {
	sourceSha,
	binding: {
		schemaVersion: 1,
		revision: "fixture-approval",
		operatorIds: ["01234567-8901-2345-6789-012345678901"],
		target: {
			schemaVersion: 1,
			releaseId: "test-release",
			agentId: "test-agent",
			templateId: "codex",
			expectedConfigurationRevision: 1,
			expectedImageDigest: `sha256:${"1".repeat(64)}`,
			targetImageDigest: `sha256:${"2".repeat(64)}`,
		},
	},
};
const plain = {
	deploymentRelease: publication,
	configuration: { enabled: true, api: {} },
};
const encoding = (value) => Buffer.from(value).toString("base64");
const managed = {
	...plain,
	configuration: {
		enabled: true,
		api: { [key]: encoding(JSON.stringify(approval.binding.target)) },
	},
	postgres: { enabled: true },
	chartSecrets: {
		enabled: true,
		items: { db: { data: { url: encoding(safeUrl) } } },
	},
	secrets: { database: "db" },
};
const rendered = [
	`kind: StatefulSet\nmetadata:\n  name: ${service}`,
	"kind: Deployment\nmetadata:\n  name: agent-infra-api",
	"kind: Secret\nmetadata:\n  name: db",
].join("\n---\n");
const apiObject = {
	spec: {
		template: {
			spec: {
				containers: [
					{
						name: "platform-api",
						env: [
							{
								name: "PLATFORM_DATABASE_URL",
								valueFrom: { secretKeyRef: { name: "db", key: "url" } },
							},
						],
					},
				],
			},
		},
	},
};
const lanePath = "environments/prod/lane.json";
const operatorPath =
	"environments/prod/operator/single-agent-template-release.json";
const materialPath = ".secrets/prod/material/platform-database-url";

function fixture(t, options = {}) {
	const directory = mkdtempSync(join(tmpdir(), "production-agent-input-"));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	chmodSync(directory, 0o700);
	const root = join(directory, "checkout");
	const work = join(directory, "phase");
	mkdirSync(work, { mode: 0o700 });
	const target = {
		root,
		namespace,
		release,
		helmHistoryNamespace: options.split ? history : namespace,
		kubeconfig: join(directory, "approved-kubeconfig"),
	};
	const save = (file, data) => {
		const path = join(root, file);
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, data, { mode: 0o600 });
		return path;
	};
	const saveJSON = (file, data) => save(file, JSON.stringify(data));
	saveJSON(lanePath, {
		namespace,
		release,
		helmHistoryNamespace: options.split ? history : undefined,
		source: { sha: options.fallback ? sourceSha : oldSha },
	});
	if (options.approval !== false) saveJSON(operatorPath, approval);
	if (options.database !== false) {
		save(materialPath, safeUrl + "\n");
		save("values-prod.yaml", "postgres:\n  adminUser: obsolete_admin\n");
		save(
			"values-generic-chart-prod.yaml",
			`postgres:\n  adminUser: ${administratorRole}\n`,
		);
	}
	const staged = (file, value) =>
		writeFileSync(join(work, file), JSON.stringify(value), { mode: 0o600 });
	staged("current-values.json", options.first ? null : plain);
	staged("values.json", plain);
	writeFileSync(join(work, "rendered.yaml"), rendered, { mode: 0o600 });

	const calls = [];
	const state = {
		publication: options.fallback ? undefined : publication,
		renderedUrl: safeUrl,
		history: options.history ?? [
			{ revision: 1, status: "superseded" },
			{ revision: 2, status: "deployed" },
		],
		values: {
			current: options.approval === false ? plain : managed,
			1: plain,
			2: options.approval === false ? plain : managed,
			...options.values,
		},
		reads: 0,
	};
	const command = (tool, argv, input) => {
		assert.deepEqual(argv.slice(0, 2), ["--kubeconfig", target.kubeconfig]);
		const args = argv.slice(2);
		let step;
		let value;
		if (tool === "helm") {
			assert.equal(args[args.indexOf("-n") + 1], target.helmHistoryNamespace);
			assert.equal(args[args[0] === "history" ? 1 : 2], release);
			step = args[0] === "history" ? "history" : "values";
			const revision = args.includes("--revision")
				? args[args.indexOf("--revision") + 1]
				: "current";
			value = step === "history" ? state.history : state.values[revision];
			assert.equal(input, undefined);
		} else if (args[0] === "patch") {
			step = input.startsWith("kind: Secret") ? "secret" : "api";
			value =
				step === "secret"
					? { data: { url: encoding(state.renderedUrl) } }
					: apiObject;
		} else {
			assert.equal(args[args.indexOf("-n") + 1], namespace);
			const record = args.find((arg) => arg.startsWith("release_record="));
			step = record === "release_record=null" ? "revoke" : "grant";
			value = "synthetic-never-print-stdout";
		}
		calls.push({ step, args, input });
		return {
			status: state.failure ? state.failure(step) : 0,
			stdout: JSON.stringify(value),
			stderr: "synthetic-never-print-stderr",
		};
	};
	const deploy = (phase) =>
		runProductionSingleAgent(
			target,
			{
				phase,
				work,
				readSelectedRelease: () => {
					state.reads++;
					if (state.changed) throw new Error("private fixture receipt drift");
					return state.publication;
				},
			},
			command,
		);
	const rollback = (phase, revision = "1") =>
		runProductionSingleAgent(target, { phase, revision }, command);
	return {
		directory,
		root,
		work,
		target,
		save,
		saveJSON,
		staged,
		calls,
		state,
		deploy,
		rollback,
		plan: () =>
			JSON.parse(
				readFileSync(join(work, "single-agent-release-plan.json"), "utf8"),
			),
	};
}

const sequence = (f) => f.calls.map(({ step }) => step);
const failure = (code) => ({ status: 1, stdout: "", errorCode: code });
const success = { status: 0, stdout: "" };

test("ordinary phases recheck the sealed publication while only revoking the historical binding", (t) => {
	const f = fixture(t, { split: true });
	assert.deepEqual(f.deploy("check"), success);
	assert.deepEqual(f.calls, []);
	assert.deepEqual(f.deploy("prepare"), success);
	assert.equal(f.plan(), null);
	assert.deepEqual(sequence(f), ["history", "values", "revoke"]);
	f.state.values.current = plain;
	assert.deepEqual(f.deploy("publish"), success);
	assert.equal(f.state.reads, 3);
	assert.deepEqual(sequence(f), ["history", "values", "revoke", "values"]);
	const revoke = f.calls[2];
	assert.ok(revoke.args.includes(`${service}-0`));
	assert.ok(revoke.args.includes(`database_name=${name}`));
	assert.ok(revoke.args.includes(`application_role=${applicationRole}`));
	assert.ok(revoke.args.includes(`administrator_role=${administratorRole}`));
	assert.match(revoke.input, /pg_advisory_xact_lock/u);
	assert.doesNotMatch(JSON.stringify(revoke), /synthetic-never-log/u);
});

test("no approval and unmanaged history leave missing database inputs untouched", (t) => {
	const f = fixture(t, { approval: false, database: false, first: true });
	for (const phase of ["check", "prepare", "publish"])
		assert.deepEqual(f.deploy(phase), success);
	assert.equal(f.plan(), null);
	assert.deepEqual(f.rollback("rollback-check"), success);
	assert.deepEqual(f.rollback("rollback"), success);
	assert.deepEqual(sequence(f), [
		"values",
		"values",
		"history",
		"values",
		"values",
		"history",
		"values",
	]);
	assert.equal(f.state.reads, 3);
});

test("rollback ignores deployment approval input and checks stored history before revocation", (t) => {
	const f = fixture(t, { split: true });
	f.save(operatorPath, "invalid-json");
	assert.deepEqual(f.rollback("rollback-check"), success);
	assert.deepEqual(sequence(f), ["values", "history", "values"]);
	f.calls.length = 0;
	assert.deepEqual(f.rollback("rollback"), success);
	assert.deepEqual(sequence(f), ["values", "history", "values", "revoke"]);
	assert.equal(f.state.reads, 0);
});

test("a retired record cannot grant access or authorize an injected target", (t) => {
	const f = fixture(t, { database: false, first: true });
	assert.deepEqual(f.deploy("check"), success);
	assert.deepEqual(f.deploy("prepare"), success);
	assert.equal(f.plan(), null);
	f.staged("values.json", managed);
	assert.deepEqual(
		f.deploy("check"),
		failure("SINGLE_AGENT_RELEASE_TARGET_DRIFT"),
	);
	assert.deepEqual(
		f.deploy("prepare"),
		failure("SINGLE_AGENT_RELEASE_TARGET_DRIFT"),
	);
	assert.deepEqual(
		f.deploy("publish"),
		failure("SINGLE_AGENT_RELEASE_TARGET_DRIFT"),
	);
	assert.deepEqual(f.calls, []);
	f.staged("values.json", plain);
	assert.deepEqual(
		f.deploy("publish"),
		failure("SINGLE_AGENT_RELEASE_TARGET_DRIFT"),
	);
	assert.deepEqual(sequence(f), ["values"]);
});

test("production ignores missing, invalid and inactive retired declarations while checking the protected source", (t) => {
	const f = fixture(t, { database: false, first: true });
	for (const retired of [
		"{",
		"null",
		JSON.stringify({ sourceSha: oldSha, binding: null }),
	]) {
		f.save(operatorPath, retired);
		assert.deepEqual(f.deploy("check"), success);
	}
	rmSync(join(f.root, operatorPath));
	assert.deepEqual(f.deploy("check"), success);
	f.saveJSON(lanePath, {
		namespace,
		release,
		source: { sha: "invalid-fallback-source" },
	});
	assert.deepEqual(f.deploy("check"), success);
	f.state.publication = undefined;
	assert.deepEqual(
		f.deploy("check"),
		failure("SINGLE_AGENT_RELEASE_INPUT_INVALID"),
	);
	assert.deepEqual(f.calls, []);
});

test("first installation leaves database materials alone and rejects invalid provenance or a replaced receipt", (t) => {
	const f = fixture(t, { database: false, first: true, fallback: true });
	assert.deepEqual(f.deploy("check"), success);
	assert.deepEqual(f.deploy("prepare"), success);
	assert.equal(f.plan(), null);
	assert.deepEqual(f.calls, []);
	f.state.publication = {
		...publication,
		source: { ...publication.source, previewSlot: "p1" },
	};
	assert.deepEqual(
		f.deploy("check"),
		failure("SINGLE_AGENT_RELEASE_INPUT_INVALID"),
	);
	f.state.publication = null;
	assert.deepEqual(
		f.deploy("publish"),
		failure("SINGLE_AGENT_RELEASE_INPUT_INVALID"),
	);
	f.state.changed = true;
	assert.deepEqual(
		f.deploy("prepare"),
		failure("SINGLE_AGENT_RELEASE_INPUT_INVALID"),
	);
	assert.deepEqual(f.calls, []);
});

test("a mismatched lane or invalid rollback target stops before touching credentials or invoking commands", (t) => {
	const f = fixture(t, { split: true });
	f.target.helmHistoryNamespace = "other-history";
	assert.deepEqual(
		f.rollback("rollback"),
		failure("SINGLE_AGENT_RELEASE_INPUT_INVALID"),
	);
	f.target.helmHistoryNamespace = history;
	f.target.kubeconfig = "relative-kubeconfig";
	assert.deepEqual(
		f.deploy("check"),
		failure("SINGLE_AGENT_RELEASE_INPUT_INVALID"),
	);
	f.target.kubeconfig = join(f.directory, "approved-kubeconfig");
	assert.deepEqual(
		f.rollback("rollback", "0"),
		failure("SINGLE_AGENT_RELEASE_REVISION_INVALID"),
	);
	assert.deepEqual(f.calls, []);
	assert.equal(f.state.reads, 0);
});

test("retired links are ignored and protected URL links cannot leave the approved input subtree", (t) => {
	const f = fixture(t, { first: true });
	const external = join(f.directory, "synthetic-external");
	writeFileSync(external, JSON.stringify(approval));
	rmSync(join(f.root, operatorPath));
	symlinkSync(external, join(f.root, operatorPath));
	assert.deepEqual(f.deploy("check"), success);
	assert.deepEqual(f.calls, []);
	rmSync(join(f.root, operatorPath));
	symlinkSync(
		join(f.directory, "missing-approval"),
		join(f.root, operatorPath),
	);
	assert.deepEqual(f.deploy("check"), success);
	rmSync(join(f.root, materialPath));
	symlinkSync(external, join(f.root, materialPath));
	assert.deepEqual(
		f.rollback("rollback"),
		failure("SINGLE_AGENT_RELEASE_DATABASE_UNSUPPORTED"),
	);
	assert.deepEqual(sequence(f), ["values", "history", "values"]);
	f.calls.length = 0;
	rmSync(join(f.root, materialPath));
	const inScope = f.save(".secrets/prod/material/fixture-url", safeUrl);
	symlinkSync(inScope, join(f.root, materialPath));
	assert.deepEqual(f.rollback("rollback"), success);
	assert.deepEqual(sequence(f), ["values", "history", "values", "revoke"]);
});

test("remote or foreign installed databases and wrong protected roles cannot receive a revocation", async (t) => {
	for (const [title, url, where] of [
		[
			"remote",
			safeUrl.replace(`${service}.${namespace}.svc`, "outside.invalid"),
			"protected",
		],
		[
			"other-namespace",
			safeUrl.replace(namespace, "wrong-namespace"),
			"protected",
		],
		["nondefault-port", safeUrl.replace(":5432/", ":5433/"), "protected"],
		["query-override", safeUrl + "?host=outside.invalid", "protected"],
		["wrong-role", safeUrl.replace(applicationRole, "other_api"), "history"],
		["other-database", safeUrl.replace(name, "other_database"), "history"],
	]) {
		await t.test(title, (tt) => {
			const f = fixture(tt);
			if (where === "protected") f.save(materialPath, url);
			else
				f.state.values[2] = {
					...managed,
					chartSecrets: {
						enabled: true,
						items: { db: { data: { url: encoding(url) } } },
					},
				};
			assert.deepEqual(
				f.rollback("rollback-check"),
				failure("SINGLE_AGENT_RELEASE_DATABASE_UNSUPPORTED"),
			);
			assert.deepEqual(sequence(f), ["values", "history", "values"]);
		});
	}
	const f = fixture(t);
	f.save(
		"values-generic-chart-prod.yaml",
		`postgres:\n  adminUser: ${applicationRole}\n`,
	);
	assert.deepEqual(
		f.rollback("rollback"),
		failure("SINGLE_AGENT_RELEASE_DATABASE_UNSUPPORTED"),
	);
	assert.deepEqual(sequence(f), ["values", "history", "values"]);
});

test("failed historical revoke carries only the first public error code and never retries", (t) => {
	const f = fixture(t);
	f.state.failure = (step) => (step === "revoke" ? null : 0);
	const result = f.rollback("rollback");
	assert.deepEqual(result, failure("SINGLE_AGENT_RELEASE_KUBECTL_FAILED"));
	assert.deepEqual(sequence(f), ["values", "history", "values", "revoke"]);
	assert.doesNotMatch(
		JSON.stringify(result),
		/synthetic|release_record|administrator_role/u,
	);
	f.calls.length = 0;
	f.state.failure = (step) => (step === "values" ? 9 : 0);
	assert.deepEqual(
		f.rollback("rollback"),
		failure("SINGLE_AGENT_RELEASE_HELM_FAILED"),
	);
	assert.deepEqual(sequence(f), ["values"]);
});

test("rollback refuses an administrator layer linked to another slot", async (t) => {
	for (const file of ["values-prod.yaml", "values-generic-chart-prod.yaml"]) {
		for (const phase of ["rollback-check", "rollback"]) {
			await t.test(`${file} ${phase}`, (tt) => {
				const f = fixture(tt);
				// Leave the other layer neutral so this would select the linked administrator.
				const other =
					file === "values-prod.yaml"
						? "values-generic-chart-prod.yaml"
						: "values-prod.yaml";
				f.save(other, "{}\n");
				const preview = f.save(
					"environments/p3/values.yaml",
					"postgres:\n  adminUser: preview_fixture_admin\n",
				);
				const path = join(f.root, file);
				rmSync(path);
				symlinkSync(preview, path);
				const outcome = f.rollback(phase);
				assert.deepEqual(
					{ outcome, events: sequence(f) },
					{
						outcome: failure("SINGLE_AGENT_RELEASE_DATABASE_UNSUPPORTED"),
						events: ["values", "history", "values"],
					},
				);
			});
		}
	}
});

test("rollback refuses replacement of the administrator layer after reading a managed historical target", async (t) => {
	for (const phase of ["rollback-check", "rollback"]) {
		await t.test(phase, (tt) => {
			const f = fixture(tt, { values: { 1: managed } });
			const path = join(f.root, "values-prod.yaml");
			const replacement = f.save(
				"replacement.yaml",
				"postgres:\n  adminUser: replacement_fixture_admin\n",
			);
			f.state.failure = (step) => {
				if (step === "history") renameSync(replacement, path);
				return 0;
			};
			const outcome = f.rollback(phase);
			assert.deepEqual(
				{ outcome, events: sequence(f) },
				{
					outcome: failure("SINGLE_AGENT_RELEASE_DATABASE_UNSUPPORTED"),
					events: ["values", "history", "values"],
				},
			);
		});
	}
});

test("rollback binds the protected URL before reading current Helm history", async (t) => {
	const wrongUrl = safeUrl.replace(name, "fixture_platforx");
	assert.notEqual(wrongUrl, safeUrl);
	assert.equal(wrongUrl.length, safeUrl.length);
	for (const split of [false, true]) {
		for (const phase of ["rollback-check", "rollback"]) {
			for (const mode of ["in-place", "replacement", "link destination"]) {
				await t.test(
					`${split ? "split" : "colocated"} ${phase} ${mode}`,
					(tt) => {
						const f = fixture(tt, {
							split,
							values: { 1: managed, 2: managed },
						});
						const path = join(f.root, materialPath);
						const alternate = f.save(
							".secrets/prod/material/alternate-url",
							`${wrongUrl}\n`,
						);
						if (mode === "link destination") {
							const original = f.save(
								".secrets/prod/material/initial-url",
								`${safeUrl}\n`,
							);
							rmSync(path);
							symlinkSync(original, path);
						}
						f.state.failure = (step) => {
							if (step === "history") {
								if (mode === "in-place") writeFileSync(path, `${wrongUrl}\n`);
								else if (mode === "replacement") renameSync(alternate, path);
								else {
									rmSync(path);
									symlinkSync(alternate, path);
								}
							}
							return 0;
						};
						assert.deepEqual(
							{ outcome: f.rollback(phase), events: sequence(f) },
							{
								outcome: failure("SINGLE_AGENT_RELEASE_DATABASE_UNSUPPORTED"),
								events: ["values", "history", "values"],
							},
						);
					},
				);
			}
		}
	}
});

test("rollback accepts stable internal URL links and rejects an initial wrong database", async (t) => {
	for (const split of [false, true]) {
		for (const phase of ["rollback-check", "rollback"]) {
			for (const wrong of [false, true]) {
				await t.test(
					`${split ? "split" : "colocated"} ${phase} ${wrong ? "wrong database" : "stable link"}`,
					(tt) => {
						const f = fixture(tt, {
							split,
							values: { 1: managed, 2: managed },
						});
						const path = join(f.root, materialPath);
						const url = wrong
							? safeUrl.replace(name, "fixture_other_db")
							: safeUrl;
						const original = f.save(
							".secrets/prod/material/fixture-url",
							`${url}\n`,
						);
						rmSync(path);
						symlinkSync(original, path);
						assert.deepEqual(
							f.rollback(phase),
							wrong
								? failure("SINGLE_AGENT_RELEASE_DATABASE_UNSUPPORTED")
								: success,
						);
						assert.deepEqual(
							sequence(f),
							wrong
								? ["values"]
								: [
										"values",
										"history",
										"values",
										...(phase === "rollback" ? ["revoke"] : []),
									],
						);
					},
				);
			}
		}
	}
});

test("rollback identifies same-content URL replacement and does not replay an attempted revoke", async (t) => {
	await t.test("same-content replacement before use", (tt) => {
		const f = fixture(tt, { values: { 1: managed } });
		const alternate = f.save(".secrets/prod/material/same-url", `${safeUrl}\n`);
		f.state.failure = (step) => {
			if (step === "history") renameSync(alternate, join(f.root, materialPath));
			return 0;
		};
		assert.deepEqual(
			f.rollback("rollback"),
			failure("SINGLE_AGENT_RELEASE_DATABASE_UNSUPPORTED"),
		);
		assert.deepEqual(sequence(f), ["values", "history", "values"]);
	});

	await t.test("drift after sending the revoke", (tt) => {
		const f = fixture(tt, { split: true });
		f.state.failure = (step) => {
			if (step !== "revoke") return 0;
			f.save(materialPath, `${safeUrl.replace(name, "fixture_other_db")}\n`);
			return null;
		};
		assert.deepEqual(
			f.rollback("rollback"),
			failure("SINGLE_AGENT_RELEASE_DATABASE_UNSUPPORTED"),
		);
		assert.deepEqual(sequence(f), ["values", "history", "values", "revoke"]);
	});
});
