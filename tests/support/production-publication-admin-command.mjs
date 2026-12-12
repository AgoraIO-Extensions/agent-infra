import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
	appendFileSync,
	existsSync,
	mkdirSync,
	readFileSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { gunzipSync } from "node:zlib";
import { parseAllDocuments, stringify } from "yaml";

const [file, tool, ...args] = process.argv.slice(2);
const f = JSON.parse(readFileSync(file, "utf8"));
const { declaration, artifact } = f.admin;
const applied = join(f.root, "admin-applied");
const marker = join(f.root, "admin-marker");
const appended = join(f.root, "admin-authority");
const rollbackResidue = join(f.root, "admin-rollback-residue");
const trace = (line) =>
	appendFileSync(join(f.root, "admin-calls"), line + "\n");
const stdin = () => readFileSync(0, "utf8");
const send = (value) => process.stdout.write(JSON.stringify(value));
const def = () => {
	process.exitCode = 88;
};
const command = args.join(" ");
const drift = process.env.ADMIN_STAGE_DRIFT;
const migration = "SELECT 1;\n";
const future = () =>
	`${f.deployed.manifest
		.replaceAll("next-claude/", "next-codex-r2/")
		.replaceAll(
			"agent-infra-publication-admin-111111111111",
			"agent-infra-publication-admin-222222222222",
		)}---\n${stringify(f.resources.find((row) => row.metadata.name === "agent-infra-publication-admin-111111111111"))}`;
const manifests = () =>
	parseAllDocuments(existsSync(applied) ? future() : f.deployed.manifest)
		.map((doc) => doc.toJSON())
		.filter(Boolean);
const live = (row) => ({
	...row,
	metadata: {
		...row.metadata,
		uid: `uid-${row.kind}-${row.metadata.name}`,
		resourceVersion: "50",
		generation: 7,
		labels: { ...row.metadata.labels, "app.kubernetes.io/managed-by": "Helm" },
		annotations: {
			...row.metadata.annotations,
			"meta.helm.sh/release-name": "agent-infra",
			"meta.helm.sh/release-namespace": "agent-infra",
		},
	},
});

switch (tool) {
	case "git": {
		if (
			args
				.at(-1)
				?.startsWith(
					"HEAD:agent-infra/environments/prod/publication-admin-prepare.json",
				)
		)
			send(declaration);
		else if (args[0] === "checkout") {
			for (const component of ["platform", "enterprise-directory"]) {
				const journal = join(
					process.cwd(),
					"migrations",
					component,
					"meta",
					"_journal.json",
				);
				mkdirSync(dirname(journal), { recursive: true });
				writeFileSync(
					journal,
					JSON.stringify({ entries: [{ when: 10, tag: "0000_first" }] }),
				);
				writeFileSync(
					join(dirname(dirname(journal)), "0000_first.sql"),
					migration,
				);
			}
			// The harness stub then adds the App source modules (#5506).
			def();
		} else def();
		break;
	}
	case "gh": {
		const url = args.at(-1);
		if (url.includes("/42/artifacts?"))
			send({
				total_count: 1,
				artifacts: [
					JSON.parse(
						readFileSync(join(f.root, "plan-artifact-42.json"), "utf8"),
					),
				],
			});
		else if (url.endsWith("/artifacts/84/zip"))
			process.stdout.write(readFileSync(join(f.root, "84.zip")));
		else if (url.endsWith("/7002/attempts/1"))
			send({ ...f.nativeRun, id: 7002, run_attempt: 1 });
		else if (url.includes("/7002/attempts/1/jobs?"))
			send({
				total_count: 3,
				jobs: [
					{ name: "Plan", conclusion: "failure" },
					{ name: "Apply", conclusion: "skipped" },
					{ name: "Approve", conclusion: "skipped" },
				],
			});
		else if (url.includes("/7002/artifacts?"))
			send({ total_count: 1, artifacts: [artifact] });
		else if (url.endsWith("/artifacts/83/zip"))
			process.stdout.write(readFileSync(join(f.root, "83.zip")));
		else def();
		break;
	}
	case "helm": {
		switch (args[0]) {
			case "version":
				console.log("v3.18.5+gb78692c");
				break;
			case "template": {
				const values = JSON.parse(stdin());
				process.stdout.write(
					values.publicationAdminIngress.publicationIds.includes(
						declaration.newCodexId,
					)
						? future()
						: f.deployed.manifest,
				);
				break;
			}
			case "diff": {
				if (args[1] === "version") {
					console.log("3.15.15");
					break;
				}
				const values = JSON.parse(stdin());
				if (
					!values.publicationAdminIngress.publicationIds.includes(
						declaration.newCodexId,
					)
				) {
					send([]);
					break;
				}
				send(
					[
						["ConfigMap", "agent-infra-publication-admin-222222222222", "ADD"],
						[
							"Deployment",
							drift === "write-set" ? "agent-infra-api" : "agent-infra-web",
							"MODIFY",
						],
						["Ingress", "agent-infra-publication-admin", "MODIFY"],
					].map(([kind, name, changeType]) => ({
						kind,
						name,
						changeType,
						namespace: "agent-infra",
						changes:
							kind === "Deployment"
								? [
										{
											change: "replace",
											path: "spec.template.spec.volumes[0].configMap",
											field: "name",
											oldValue: "agent-infra-publication-admin-111111111111",
											newValue: "agent-infra-publication-admin-222222222222",
										},
									]
								: kind === "Ingress"
									? ["prepare", "revoke"].map((action, index) => ({
											change: "replace",
											path: `spec.rules[0].http.paths[${index}]`,
											field: "path",
											oldValue: `/internal/ops/standard-template-releases/next-claude/${action}-automatic`,
											newValue: `/internal/ops/standard-template-releases/next-codex-r2/${action}-automatic`,
										}))
									: undefined,
					})),
				);
				break;
			}
			case "upgrade": {
				for (const flag of [
					"--reset-values",
					"--no-hooks",
					"--atomic",
					"--wait",
					"--history-max",
				])
					assert.ok(args.includes(flag));
				assert.equal(args[args.indexOf("--history-max") + 1], "0");
				assert.ok(
					!args.includes("--install") && !args.includes("--reuse-values"),
				);
				const values = JSON.parse(stdin());
				assert.deepEqual(
					values.automaticTemplatePublication,
					f.deployed.config.automaticTemplatePublication,
				);
				trace("helm upgrade");
				if (drift === "rollback-left-config") {
					writeFileSync(rollbackResidue, "");
					process.exitCode = 1;
					break;
				}
				writeFileSync(applied, JSON.stringify(values));
				break;
			}
			case "history":
				if (existsSync(applied)) send([{ revision: 113, status: "deployed" }]);
				else if (existsSync(rollbackResidue))
					send([{ revision: 114, status: "deployed" }]);
				else def();
				break;
			case "get":
				if (args[1] === "manifest")
					console.log(
						existsSync(applied) && args.includes("113")
							? future()
							: f.deployed.manifest,
					);
				else if (
					args[1] === "values" &&
					existsSync(applied) &&
					args.includes("113")
				)
					process.stdout.write(readFileSync(applied));
				else def();
				break;
			default:
				def();
		}
		break;
	}
	case "kubectl": {
		if (command.includes("version -o json"))
			send({ serverVersion: { gitVersion: "v1.36.1" } });
		else if (command.includes("create --dry-run=server --field-manager=helm")) {
			const candidate = JSON.parse(stdin());
			assert.equal(
				candidate.metadata.name,
				"agent-infra-publication-admin-222222222222",
			);
			send(candidate);
		} else if (command.includes("get -f - --show-managed-fields -o json")) {
			stdin();
			send({ items: manifests().map(live) });
		} else if (
			command.includes("get configmap agent-infra-publication-admin-") &&
			command.includes("--ignore-not-found")
		) {
			const current = manifests().find(
				(row) =>
					row.kind === "ConfigMap" && command.includes(row.metadata.name),
			);
			if (current) console.log("configmap/" + current.metadata.name);
			else if (
				existsSync(rollbackResidue) &&
				command.includes("agent-infra-publication-admin-222222222222")
			)
				console.log("configmap/agent-infra-publication-admin-222222222222");
		} else if (command.includes("auth can-i") && !command.includes("pods"))
			console.log("yes");
		else if (command.includes("get statefulset agent-infra-postgres"))
			send({ metadata: { uid: "postgres" } });
		else if (command.includes("get pod agent-infra-postgres-0"))
			send({
				metadata: {
					ownerReferences: [
						{ uid: "postgres", kind: "StatefulSet", controller: true },
					],
				},
				status: { conditions: [{ type: "Ready", status: "True" }] },
			});
		else if (command.includes("exec agent-infra-postgres-0")) {
			assert.match(command, /BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY/u);
			trace("migration read only");
			send([[10, createHash("sha256").update(migration).digest("hex")]]);
		} else if (command.includes("get deployment agent-infra-api ")) {
			const row = live(
				manifests().find((row) => row.metadata.name === "agent-infra-api"),
			);
			send({
				...row,
				status: {
					observedGeneration: 7,
					replicas: 2,
					updatedReplicas: 2,
					readyReplicas: 2,
				},
			});
		} else if (command.includes("get secret fixture-api "))
			send(
				live(manifests().find((row) => row.metadata.name === "fixture-api")),
			);
		else if (
			command.includes("get pods -l app.kubernetes.io/component=platform-api")
		)
			send({
				items: f.pods.slice(0, drift === "replica" ? 1 : 2).map((pod) => ({
					...pod,
					metadata: {
						...pod.metadata,
						ownerReferences: [
							{
								controller: true,
								kind: "ReplicaSet",
								uid: "api-rs",
								name: "agent-infra-api-rs",
							},
						],
					},
				})),
			});
		else if (command.includes("get replicaset agent-infra-api-rs "))
			send({
				metadata: {
					uid: "api-rs",
					ownerReferences: [
						{
							controller: true,
							kind: "Deployment",
							uid: "uid-Deployment-agent-infra-api",
						},
					],
				},
			});
		else if (command.includes("exec -i agent-infra-api-fixture-")) {
			const request = JSON.parse(stdin());
			assert.equal(request.newId, declaration.newCodexId);
			assert.match(args.at(-1), /repeatable read read only/u);
			assert.doesNotMatch(
				args.at(-1),
				/\b(insert|update|delete)\s+(into|platform|from)/iu,
			);
			trace("publication read only");
			const rows = f.records.map(({ binding }, index) => ({
				publicationId: binding.publicationId,
				status: index === 0 ? "completed" : "prepared",
				workerReady: index === 0,
				bindingSha256: "b".repeat(64),
				requestDigest: "c".repeat(64),
				validationRef: binding.validationRef,
				catalogId:
					index === 0
						? binding.publicationId
						: binding.expectedPreviousPublicationId,
				catalogRevision: index === 0 ? "22" : "20",
				activations: Number(index === 0),
				preparations: 1,
				outbox: Number(index === 0),
			}));
			if (drift === "post-apply" && existsSync(applied)) rows[2].outbox = 1;
			const newRef = "template-" + "d".repeat(64);
			const prepared = existsSync(marker);
			if (drift === "authority" && process.env.APPROVAL_RESULT === "success")
				process.exit(1);
			send({
				originals: rows,
				otherAuthoritySha256: "e".repeat(64),
				authoritySha256: existsSync(appended) ? "a".repeat(64) : null,
				candidateExists: prepared,
				candidate: prepared
					? {
							...rows[1],
							publicationId: declaration.newCodexId,
							validationRef: newRef,
						}
					: null,
				references: rows.map((row, index) =>
					index === 1
						? {
								actual: newRef,
								transport: "paseo-sdk-pod",
								omittedTransport: row.validationRef,
							}
						: { actual: row.validationRef },
				),
			});
		} else if (
			command.includes("apply --server-side --field-manager=deploy-executor")
		) {
			const secret = JSON.parse(stdin());
			assert.match(secret.metadata.name, /^deploy-log-/u);
			const output = gunzipSync(
				Buffer.from(secret.data["output.log.gz"], "base64"),
			).toString();
			if (
				output.includes("Waiting for the reviewed authority append") &&
				!existsSync(appended)
			) {
				assert.ok(!existsSync(applied));
				trace("authority appended before route");
				writeFileSync(appended, "");
			}
			if (
				output.includes("The original administrator may now prepare") &&
				!existsSync(marker)
			) {
				trace("administrator prepared after route");
				writeFileSync(marker, "");
			}
		} else def();
		break;
	}
	default:
		def();
}
