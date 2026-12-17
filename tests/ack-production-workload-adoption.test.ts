import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { parseAllDocuments } from "yaml";
import { productionChartValues } from "./fixtures/ack-chart-values.ts";

const chart = fileURLToPath(new URL("../deploy/ack/chart", import.meta.url));
const namespaceUid = "00000000-0000-4000-8000-000000000001";
const sourceSha = "a".repeat(40);
const annotation = "agent-infra.agora.io/ordinary-readback-installation";
const readback = {
	enabled: true,
	namespaceUid,
	directoryTokenSecretName: "fixture-ordinary-directory-token",
};
const tls = {
	enabled: true,
	origin: "https://agent-infra-template-publication.agent-infra.svc",
	secretRef: { name: "fixture-authority", key: "publications.json" },
	clusterTLS: {
		deployerPort: true,
		caConfigMapName: "fixture-publication-ca",
		serverSecretName: "fixture-publication-server",
	},
};
const release = {
	source: { repository: "AgoraIO-Extensions/agent-infra", sha: sourceSha },
	manifests: {},
};

test("all 255 retained Worker annotations and the candidate fit in one CEL variable", async () => {
	const { productionWorkerAnnotationPolicy } = await import(
		"../deploy/ack/production-workload-adoption.ts"
	);
	const archives = Array.from({ length: 255 }, (_, index) => ({
		namespaceUid,
		revision: Number.MAX_SAFE_INTEGER - 255 + index,
		sourceSha: index.toString(16).padStart(40, "0"),
	}));
	const candidate = {
		namespaceUid,
		revision: Number.MAX_SAFE_INTEGER,
		sourceSha,
	};
	const approved = [...archives, candidate];
	const { expression, variable } = productionWorkerAnnotationPolicy(
		approved.map((entry) => JSON.stringify(entry)),
		true,
	);
	assert.equal(variable.name, "ordinaryReadbackSources");
	assert.equal(
		expression.length,
		productionWorkerAnnotationPolicy([JSON.stringify(candidate)], true)
			.expression.length,
	);
	assert.ok([...expression].length <= 100_000);
	assert.ok([...variable.expression].length <= 100_000);
	const bindings: Record<string, string> = JSON.parse(variable.expression);
	assert.equal(Object.keys(bindings).length, approved.length);
	for (const entry of approved) {
		assert.equal(bindings[JSON.stringify(entry)], entry.sourceSha);
	}
	for (const tampered of [
		{ ...candidate, namespaceUid: "00000000-0000-4000-8000-000000000002" },
		{ ...candidate, sourceSha: "b".repeat(40) },
		{ ...candidate, revision: candidate.revision - 1 },
	]) {
		assert.equal(Object.hasOwn(bindings, JSON.stringify(tampered)), false);
	}
});

function render(
	values: Record<string, unknown>,
	flags: readonly string[],
	historyNamespace = "agent-infra-helm-history",
) {
	return spawnSync(
		"helm",
		[
			"template",
			"agent-infra",
			chart,
			"-n",
			historyNamespace,
			"--kube-version",
			"1.36.1",
			"-f",
			"-",
			...flags,
		],
		{ input: JSON.stringify(values), encoding: "utf8" },
	);
}

test("installation rendering preserves the existing TLS Service, CA and Directory references when readback is enabled", async () => {
	const values = {
		...productionChartValues(),
		deploymentRelease: release,
		ordinaryProductionReadback: readback,
		automaticTemplatePublication: tls,
	};
	const previous = render(values, [
		"--set-string",
		"workloadNamespace=agent-infra",
		"--set-json",
		'automaticTemplatePublication={"enabled":false}',
		"--set-json",
		"publicationAdminIngress=null",
	]);
	assert.equal(previous.status, 1);
	assert.match(
		previous.stderr,
		/ordinaryProductionReadback requires the production release/u,
	);
	const { productionWorkloadRenderFlags } = await import(
		"../deploy/ack/production-workload-adoption.ts"
	);
	const result = render(values, productionWorkloadRenderFlags(true));
	assert.equal(
		result.status,
		0,
		result.error?.message ?? "fixture Helm rendering failed",
	);
	const objects = parseAllDocuments(result.stdout).map((entry) => entry.toJS());
	const service = objects.find(
		(entry) =>
			entry?.kind === "Service" &&
			entry.metadata.name === "agent-infra-template-publication",
	);
	assert.deepEqual(
		service.spec.ports.map(
			({ port, targetPort }: { port: number; targetPort: string }) => [
				port,
				targetPort,
			],
		),
		[
			[443, "publication-tls"],
			[4443, "pub-deploy"],
		],
	);
	for (const name of ["agent-infra-api", "agent-infra-directory"]) {
		const object = objects.find(
			(entry) => entry?.kind === "Deployment" && entry.metadata.name === name,
		);
		assert.equal(
			object.spec.template.spec.volumes.find(
				({ name }: { name: string }) =>
					name === "ordinary-readback-directory-token",
			).secret.secretName,
			readback.directoryTokenSecretName,
		);
	}
	const api = objects.find(
		(entry) =>
			entry?.kind === "Deployment" && entry.metadata.name === "agent-infra-api",
	);
	assert.ok(JSON.stringify(api.spec).includes(tls.clusterTLS.caConfigMapName));
	const disabled = render(
		{ ...values, ordinaryProductionReadback: { enabled: false } },
		productionWorkloadRenderFlags(false),
	);
	assert.equal(disabled.status, 0);
	assert.doesNotMatch(
		disabled.stdout,
		/ordinary-readback-installation|ordinary-readback-directory-token/u,
	);
});

test("installation rendering reads the ordinary switch through production YAML merge keys", async (t) => {
	const { renderProductionWorkloadCandidate } = await import(
		"../deploy/ack/production-workload-adoption.ts"
	);
	const directory = mkdtempSync(join(tmpdir(), "workload-merged-values-"));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	writeFileSync(join(directory, "values-prod.yaml"), "{}");
	writeFileSync(
		join(directory, "values-generic-chart-prod.yaml"),
		[
			"ordinaryProductionReadback:",
			"  <<: {enabled: true}",
			`  namespaceUid: ${namespaceUid}`,
			`  directoryTokenSecretName: ${readback.directoryTokenSecretName}`,
			"",
		].join("\n"),
	);
	const { objects } = renderProductionWorkloadCandidate({
		app: directory,
		work: directory,
		namespaceUid,
		serverVersion: "v1.36.1",
		kubeconfig: join(directory, "kubeconfig"),
		installer: {
			chart,
			renderValues: () =>
				JSON.stringify({
					...productionChartValues(),
					deploymentRelease: release,
					automaticTemplatePublication: tls,
				}),
			requireUnchanged: () => {},
		},
	});
	assert.ok(
		objects.some(
			({ kind, metadata }) =>
				kind === "Deployment" &&
				metadata.name === "agent-infra-worker" &&
				metadata.annotations?.[annotation],
		),
	);
	assert.ok(
		objects.some(
			({ kind, metadata }) =>
				kind === "Service" &&
				metadata.name === "agent-infra-template-publication",
		),
	);
});

test("workload admission uses the current installation, exact candidate, and retained rollback content", async (t) => {
	const {
		prepareProductionWorkloadAdoption,
		prepareSelectedProductionWorkloadAdoption,
		renderSelectedProductionWorkloadCandidate,
	} = await import("../deploy/ack/production-workload-adoption.ts");
	const { execPath, env } = process;
	const directory = mkdtempSync(join(tmpdir(), "workload-adoption-"));
	const bin = join(directory, "bin");
	mkdirSync(bin);
	mkdirSync(join(directory, "environments/prod"), { recursive: true });
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	const values = {
		...productionChartValues(),
		deploymentRelease: release,
		ordinaryProductionReadback: readback,
		automaticTemplatePublication: tls,
	};
	writeFileSync(join(directory, "values-prod.yaml"), "{}");
	writeFileSync(
		join(directory, "values-generic-chart-prod.yaml"),
		JSON.stringify({
			ordinaryProductionReadback: { enabled: true },
			automaticTemplatePublication: tls,
		}),
	);
	writeFileSync(
		join(directory, "environments/prod/lane.json"),
		JSON.stringify({
			release: "agent-infra",
			namespace: "agent-infra",
			helmHistoryNamespace: "agent-infra-helm-history",
		}),
	);
	const installationValue = (
		revision: number,
		sha: string,
		uid = namespaceUid,
	) => JSON.stringify({ namespaceUid: uid, revision, sourceSha: sha });
	const worker = (revision: number, source: string) => ({
		kind: "Deployment",
		metadata: {
			name: "agent-infra-worker",
			namespace: "agent-infra",
			uid: "00000000-0000-4000-8000-000000000004",
			labels: { "app.kubernetes.io/managed-by": "Helm" },
			annotations: {
				"meta.helm.sh/release-name": "agent-infra",
				"meta.helm.sh/release-namespace": "agent-infra-helm-history",
				[annotation]: installationValue(revision, source),
			},
		},
	});
	const oldSha = "b".repeat(40);
	const oldValues = {
		...structuredClone(values),
		deploymentRelease: { source: { ...release.source, sha: oldSha } },
	};
	const releaseRecord = (
		revision: number,
		status: string,
		description: string,
	) => ({
		name: "agent-infra",
		namespace: "agent-infra-helm-history",
		version: revision,
		info: { status, description },
	});
	const namespaceFor = (name: string) => ({
		metadata: {
			name,
			uid: namespaceUid,
			labels: { "agent-infra.agora.io/role": "production-helm-history" },
		},
	});
	const installation = {
		rows: [
			{ revision: 10, status: "superseded" },
			{ revision: 12, status: "deployed" },
			{ revision: 13, status: "failed" },
		],
		archives: {
			"10": {
				record: releaseRecord(10, "superseded", "Upgrade complete"),
				config: oldValues,
				manifest: JSON.stringify(worker(10, oldSha)),
			},
			"12": {
				record: releaseRecord(12, "deployed", "Rollback to 10"),
				config: oldValues,
				manifest: JSON.stringify(worker(10, oldSha)),
			},
		},
		candidate: {
			...releaseRecord(14, "pending-upgrade", "Dry run complete"),
			config: values,
			manifest: JSON.stringify(worker(14, sourceSha)),
		},
		live: worker(10, oldSha),
		workload: namespaceFor("agent-infra"),
		history: namespaceFor("agent-infra-helm-history"),
		service: {
			kind: "Service",
			metadata: {
				name: "agent-infra-template-publication",
				namespace: "agent-infra",
				uid: "00000000-0000-4000-8000-000000000006",
				labels: { "app.kubernetes.io/managed-by": "Helm" },
				annotations: {
					"meta.helm.sh/release-name": "agent-infra",
					"meta.helm.sh/release-namespace": "agent-infra-helm-history",
				},
			},
			spec: {
				type: "ClusterIP",
				ports: [
					{ name: "https", port: 443, targetPort: "publication-tls" },
					{ name: "deploy-https", port: 4443, targetPort: "pub-deploy" },
				],
			},
		},
	};
	const material = join(directory, "evidence.json");
	const realHelm = spawnSync("/bin/sh", ["-c", "command -v helm"], {
		encoding: "utf8",
	}).stdout.trim();
	const tool = join(bin, "fixture-tool");
	writeFileSync(
		tool,
		`#!${execPath}
const { readFileSync } = await import("node:fs");
const { spawnSync } = await import("node:child_process");
const state = JSON.parse(readFileSync(process.env.ISSUE_5549_FIXTURE, "utf8"));
const args = process.argv.slice(2);
	const input = () => {
		const bytes = readFileSync(0);
		if (state.expectedStdin && !bytes.equals(Buffer.from(state.expectedStdin))) process.exit(4);
		return bytes;
	};
if (args[0] === "template") {
	const r = spawnSync(process.env.ISSUE_5549_HELM, args, { input: input(), stdio: ["pipe", "inherit", "inherit"] });
	process.exit(r.status ?? 1);
}
const read = (field) => args[args.indexOf(field) + 1];
const print = (value) => process.stdout.write(typeof value === "string" ? value : JSON.stringify(value));
const archive = state.archives[read("--revision")];
if (args.includes("upgrade")) {
	if (!(args.includes("--dry-run=server") && args.includes("--hide-secret") && read("--kubeconfig") === process.env.ISSUE_5549_KUBECONFIG)) process.exit(2);
	if (state.expectedStdin &&
		(!args.includes("automaticTemplatePublication.publicationIds={}") || !args.includes("publicationAdminIngress=null"))) process.exit(5);
	JSON.parse(input().toString());
	print(state.candidate);
} else if (args.includes("history")) print(state.rows);
else if (args.includes("status")) print({...archive.record, manifest:archive.manifest, config:archive.config});
else if (args.includes("namespace")) print(args.includes("agent-infra-helm-history") ? state.history : state.workload);
else if (args.includes("deployment")) print(state.live);
else if (args.includes("service")) print(state.service);
else process.exit(3);
`,
		{ mode: 0o700 },
	);
	symlinkSync(tool, join(bin, "helm"));
	symlinkSync(tool, join(bin, "kubectl"));
	const testEnvironment = {
		PATH: `${bin}:${env.PATH}`,
		AGENT_INFRA_HELM_HISTORY_NAMESPACE: "agent-infra-helm-history",
		ISSUE_5549_FIXTURE: material,
		ISSUE_5549_HELM: realHelm,
		ISSUE_5549_KUBECONFIG: join(directory, "kubeconfig"),
	};
	const previous = Object.fromEntries(
		Object.entries(testEnvironment).map(([key]) => [key, env[key]]),
	);
	Object.assign(env, testEnvironment);
	t.after(() => {
		for (const [key, value] of Object.entries(previous)) {
			if (value === undefined) delete env[key];
			else env[key] = value;
		}
	});
	const write = (state: typeof installation) =>
		writeFileSync(material, JSON.stringify(state));
	const workload = {
		app: directory,
		work: directory,
		namespaceUid,
		serverVersion: "v1.36.1",
		kubeconfig: testEnvironment.ISSUE_5549_KUBECONFIG,
	};
	const prepare = () =>
		prepareProductionWorkloadAdoption({
			...workload,
			installer: {
				chart,
				renderValues: () => JSON.stringify(values),
				requireUnchanged: () => {},
			},
		});
	write(installation);
	const prepared = prepare();
	assert.ok(
		prepared.workerAnnotationExpression?.includes(
			"variables.ordinaryReadbackSources",
		),
	);
	assert.ok(prepared.workerAnnotationVariable);
	assert.deepEqual(JSON.parse(prepared.workerAnnotationVariable.expression), {
		[installationValue(14, sourceSha)]: sourceSha,
		[installationValue(10, oldSha)]: oldSha,
	});
	await t.test(
		"selected values reach template and admission Helm through the pending renderer with exact bytes",
		async (t) => {
			const companion = Buffer.from(
				"export const fixtureWorkerCompanion = true;",
			).toString("base64");
			const pendingValues = {
				...values,
				configuration: {
					...values.configuration,
					worker: {
						...values.configuration.worker,
						"template-publication.mjs": companion,
					},
				},
			};
			const generic = join(directory, "values-generic-chart-prod.yaml");
			const originalEnvironment = readFileSync(generic);
			const pendingEnvironment = {
				ordinaryProductionReadback: { enabled: true },
				automaticTemplatePublication: {
					...tls,
					publicationIds: { codex: "fixture-codex-id" },
				},
			};
			writeFileSync(generic, JSON.stringify(pendingEnvironment));
			t.after(() => writeFileSync(generic, originalEnvironment));
			const expectedStdin = `\n${JSON.stringify(pendingValues, null, 2)}\r\n`;
			writeFileSync(
				material,
				JSON.stringify({ ...installation, expectedStdin }),
			);
			t.after(() => write(installation));
			const selection = { publishedPrefix: "publish.fixture.invalid/project" };
			let guardCalls = 0;
			const installer = {
				chart,
				async renderSelectedValues(
					app: string,
					coordinates: unknown,
					options: unknown,
				) {
					assert.equal(app, directory);
					assert.deepEqual(coordinates, { ...selection, environment: "prod" });
					assert.deepEqual(options, { pending: true });
					return { json: expectedStdin, missing: [] };
				},
				renderValues: () =>
					assert.fail("selected rendering must not fall back"),
				requireUnchanged: () => {
					guardCalls += 1;
				},
			};
			const input = { ...workload, installer, selection };
			const local = await renderSelectedProductionWorkloadCandidate(input);
			assert.ok(
				local.objects.some(
					({ kind, metadata }) =>
						kind === "Deployment" && metadata.name === "agent-infra-worker",
				),
			);
			const adopted = await prepareSelectedProductionWorkloadAdoption(input);
			assert.deepEqual(
				adopted.workerAnnotationVariable,
				prepared.workerAnnotationVariable,
			);
			const before = guardCalls;
			local.requireUnchanged();
			adopted.requireUnchanged();
			assert.equal(guardCalls, before + 2);
			const layer = join(directory, "values-prod.yaml");
			t.after(() => writeFileSync(layer, "{}"));
			const moved = {
				...input,
				installer: {
					...installer,
					async renderSelectedValues() {
						writeFileSync(layer, "{}\n");
						return { json: expectedStdin, missing: [] };
					},
				},
			};
			await assert.rejects(
				renderSelectedProductionWorkloadCandidate(moved),
				/DEPLOY_PRODUCTION_WORKLOAD_ADOPTION_UNPROVEN/u,
			);
		},
	);
	await t.test(
		"selected rendering errors propagate from both entry points without fallback",
		async () => {
			const denied = new Error("DEPLOY_RELEASE_INVALID");
			const input = {
				...workload,
				selection: { publishedPrefix: "publish.fixture.invalid/project" },
				installer: {
					chart,
					async renderSelectedValues() {
						throw denied;
					},
					renderValues: () =>
						assert.fail("selected rendering must not fall back"),
					requireUnchanged: () => {},
				},
			};
			await assert.rejects(
				renderSelectedProductionWorkloadCandidate(input),
				(error) => error === denied,
			);
			await assert.rejects(
				prepareSelectedProductionWorkloadAdoption(input),
				(error) => error === denied,
			);
		},
	);
	await t.test(
		"selected rendering keeps the chosen environment and installer across the wait",
		async () => {
			for (const render of [
				renderSelectedProductionWorkloadCandidate,
				prepareSelectedProductionWorkloadAdoption,
			]) {
				let originalGuards = 0;
				const registry = {
					endpoint: "https://publish.fixture.invalid",
					imageReferencePrefix: "publish.fixture.invalid",
				};
				const original = {
					chart,
					async renderSelectedValues(
						app: string,
						selection: { legacyRegistry?: typeof registry },
					) {
						await Promise.resolve();
						assert.equal(app, directory);
						assert.equal(
							selection.legacyRegistry?.endpoint,
							"https://publish.fixture.invalid",
						);
						return { json: JSON.stringify(values), missing: [] };
					},
					requireUnchanged: () => {
						originalGuards += 1;
					},
				};
				const input = {
					...workload,
					selection: {
						publishedPrefix: "publish.fixture.invalid/project",
						legacyRegistry: registry,
					},
					installer: original,
				};
				const result = render(input);
				const changed = join(directory, "other");
				input.app = changed;
				input.kubeconfig = changed;
				registry.endpoint = "https://changed.fixture.invalid";
				input.installer = {
					...original,
					chart: changed,
					requireUnchanged: () => assert.fail("substituted guard"),
				};
				original.requireUnchanged = () => assert.fail("substituted method");
				await result;
				assert.ok(originalGuards > 0);
			}
		},
	);
	await t.test(
		"a real database-only bootstrap archive grants no Worker annotation or legacy removal",
		() => {
			const bootstrap = {
				...oldValues,
				bootstrap: { databaseOnly: true },
				postgres: { enabled: true },
			};
			const rendered = render(bootstrap, [
				"--set-string",
				"workloadNamespace=agent-infra",
			]);
			assert.equal(rendered.status, 0);
			assert.match(
				rendered.stdout,
				/kind: StatefulSet[\s\S]*?name: agent-infra-postgres/u,
			);
			assert.doesNotMatch(rendered.stdout, /agent-infra-worker/u);
			const state = structuredClone(installation);
			state.rows.unshift({ revision: 1, status: "superseded" });
			Object.assign(state.archives, {
				"1": {
					record: releaseRecord(1, "superseded", "Install complete"),
					config: bootstrap,
					manifest: rendered.stdout,
				},
			});
			write(state);
			const withBootstrap = prepare();
			assert.deepEqual(
				withBootstrap.workerAnnotationVariable,
				prepared.workerAnnotationVariable,
			);
			assert.equal(
				withBootstrap.workerAnnotationExpression,
				prepared.workerAnnotationExpression,
			);
			const legacy = structuredClone(state);
			for (const archived of [legacy.archives["10"], legacy.archives["12"]]) {
				archived.config.ordinaryProductionReadback.enabled = false;
				const entry = JSON.parse(archived.manifest);
				delete entry.metadata.annotations[annotation];
				archived.manifest = JSON.stringify(entry);
			}
			Reflect.deleteProperty(legacy.live.metadata.annotations, annotation);
			write(legacy);
			const adoption = prepare();
			assert.ok(adoption.workerAnnotationVariable);
			assert.deepEqual(
				JSON.parse(adoption.workerAnnotationVariable.expression),
				{
					[installationValue(14, sourceSha)]: sourceSha,
				},
			);
			const malformed = structuredClone(state);
			Object.assign(malformed.archives, {
				"1": {
					record: releaseRecord(1, "superseded", "Install complete"),
					config: oldValues,
					manifest: rendered.stdout,
				},
			});
			write(malformed);
			assert.throws(prepare, /DEPLOY_PRODUCTION_WORKLOAD_ADOPTION_UNPROVEN/u);
		},
	);
	await t.test(
		"same-namespace archives use the release namespace omitted by the chart",
		() => {
			const previousHistory = env.AGENT_INFRA_HELM_HISTORY_NAMESPACE;
			env.AGENT_INFRA_HELM_HISTORY_NAMESPACE = "agent-infra";
			try {
				const base = {
					...oldValues,
					ordinaryProductionReadback: { enabled: false },
					postgres: { enabled: true },
				};
				const bootstrap = { ...base, bootstrap: { databaseOnly: true } };
				const bootstrapManifest = render(bootstrap, [], "agent-infra");
				const completeManifest = render(base, [], "agent-infra");
				assert.equal(bootstrapManifest.status, 0);
				assert.equal(completeManifest.status, 0);
				for (const [manifest, names] of [
					[bootstrapManifest.stdout, ["agent-infra-postgres"]],
					[completeManifest.stdout, ["agent-infra-worker"]],
				] as const) {
					const objects = parseAllDocuments(manifest).map((entry) =>
						entry.toJS(),
					);
					for (const name of names) {
						const matches = objects.filter(
							(entry) => entry?.metadata?.name === name,
						);
						assert.ok(
							matches.some((entry) =>
								["Service", "StatefulSet", "Deployment"].includes(entry.kind),
							),
						);
						assert.ok(
							matches.every((entry) => entry.metadata.namespace === undefined),
						);
					}
				}
				const state = structuredClone(installation);
				state.rows = [
					{ revision: 1, status: "superseded" },
					{ revision: 2, status: "deployed" },
				];
				const record = (revision: number, status: string) => ({
					...releaseRecord(
						revision,
						status,
						revision === 1 ? "Install complete" : "Upgrade complete",
					),
					namespace: "agent-infra",
				});
				Object.assign(state.archives, {
					"1": {
						record: record(1, "superseded"),
						config: bootstrap,
						manifest: bootstrapManifest.stdout,
					},
					"2": {
						record: record(2, "deployed"),
						config: base,
						manifest: completeManifest.stdout,
					},
				});
				state.candidate = {
					...record(3, "pending-upgrade"),
					config: values,
					manifest: JSON.stringify(worker(3, sourceSha)),
				};
				Reflect.deleteProperty(state.live.metadata.annotations, annotation);
				state.live.metadata.annotations["meta.helm.sh/release-namespace"] =
					"agent-infra";
				state.service.metadata.annotations["meta.helm.sh/release-namespace"] =
					"agent-infra";
				write(state);
				const adopted = prepare();
				assert.ok(adopted.workerAnnotationVariable);
				assert.deepEqual(
					JSON.parse(adopted.workerAnnotationVariable.expression),
					{
						[installationValue(3, sourceSha)]: sourceSha,
					},
				);

				for (const revision of ["1", "2"]) {
					const malformed = structuredClone(state);
					const archived = (
						malformed.archives as Record<string, { manifest: string }>
					)[revision];
					const manifests = parseAllDocuments(archived.manifest).map((entry) =>
						entry.toJS(),
					);
					const target =
						revision === "1"
							? manifests.find(
									(entry) =>
										entry?.kind === "StatefulSet" &&
										entry.metadata.name === "agent-infra-postgres",
								)
							: manifests.find(
									(entry) =>
										entry?.kind === "Deployment" &&
										entry.metadata.name === "agent-infra-worker",
								);
					target.metadata.namespace = "different-namespace";
					archived.manifest = manifests
						.map((entry) => JSON.stringify(entry))
						.join("\n---\n");
					write(malformed);
					assert.throws(
						prepare,
						/DEPLOY_PRODUCTION_WORKLOAD_ADOPTION_UNPROVEN/u,
					);
				}
				Reflect.deleteProperty(state.live.metadata, "namespace");
				write(state);
				assert.throws(prepare, /DEPLOY_PRODUCTION_WORKLOAD_ADOPTION_UNPROVEN/u);
			} finally {
				if (previousHistory === undefined)
					delete env.AGENT_INFRA_HELM_HISTORY_NAMESPACE;
				else env.AGENT_INFRA_HELM_HISTORY_NAMESPACE = previousHistory;
			}
		},
	);
	await t.test(
		"bootstrap accepts the enabled chart object store and rejects other workloads",
		() => {
			const bootstrap = {
				...oldValues,
				bootstrap: { databaseOnly: true },
				postgres: { enabled: true },
				skillHub: { enabled: true, objectStorage: { enabled: true } },
			};
			const rendered = render(bootstrap, [
				"--set-string",
				"workloadNamespace=agent-infra",
				"--no-hooks",
			]);
			assert.equal(rendered.status, 0);
			assert.match(
				rendered.stdout,
				/kind: Deployment[\s\S]*?name: agent-infra-minio/u,
			);
			const state = structuredClone(installation);
			state.rows.unshift({ revision: 1, status: "superseded" });
			const archive = {
				record: releaseRecord(1, "superseded", "Install complete"),
				config: bootstrap,
				manifest: rendered.stdout,
			};
			Object.assign(state.archives, { "1": archive });
			write(state);
			assert.deepEqual(
				prepare().workerAnnotationVariable,
				prepared.workerAnnotationVariable,
			);
			const storageObjects = parseAllDocuments(rendered.stdout).map((entry) =>
				entry.toJS(),
			);
			const pvc = storageObjects.find(
				(entry) =>
					entry?.kind === "PersistentVolumeClaim" &&
					entry.metadata.name === "agent-infra-minio",
			);
			assert.ok(pvc);
			pvc.metadata.namespace = "different-namespace";
			archive.manifest = storageObjects
				.map((entry) => JSON.stringify(entry))
				.join("\n---\n");
			write(state);
			assert.throws(prepare, /DEPLOY_PRODUCTION_WORKLOAD_ADOPTION_UNPROVEN/u);
			archive.manifest = `${rendered.stdout}\n---\n${JSON.stringify(worker(1, oldSha))}\n`;
			write(state);
			assert.throws(prepare, /DEPLOY_PRODUCTION_WORKLOAD_ADOPTION_UNPROVEN/u);
		},
	);
	await t.test(
		"only the actual last ten can grant a rollback annotation, while earlier archives remain bound",
		() => {
			const state = structuredClone(installation);
			state.rows.unshift(
				{ revision: 1, status: "superseded" },
				{ revision: 2, status: "superseded" },
				{ revision: 3, status: "superseded" },
				...Array.from({ length: 6 }, (_, index) => ({
					revision: index + 4,
					status: "failed",
				})),
			);
			Object.assign(
				state.archives,
				Object.fromEntries(
					[1, 2, 3].map((revision) => [
						String(revision),
						{
							record: releaseRecord(
								revision,
								"superseded",
								revision === 3 ? "Rollback to 1" : "Upgrade complete",
							),
							config: oldValues,
							manifest: JSON.stringify(
								worker(revision === 3 ? 1 : revision, oldSha),
							),
						},
					]),
				),
			);
			write(state);
			const bounded = prepare();
			assert.ok(bounded.workerAnnotationVariable);
			assert.deepEqual(
				JSON.parse(bounded.workerAnnotationVariable.expression),
				{
					[installationValue(14, sourceSha)]: sourceSha,
					[installationValue(10, oldSha)]: oldSha,
					[installationValue(1, oldSha)]: oldSha,
				},
			);
			const archived = state.archives as Record<string, { manifest: string }>;
			archived["2"].manifest += "\n# changed out-of-window history";
			write(state);
			assert.throws(
				bounded.requireUnchanged,
				/DEPLOY_PRODUCTION_WORKLOAD_ADOPTION_UNPROVEN/u,
			);
		},
	);
	write(installation);
	prepared.requireUnchanged();
	const changedAfterPreparation = structuredClone(installation);
	changedAfterPreparation.archives["10"].manifest += "\n# changed history";
	write(changedAfterPreparation);
	assert.throws(
		prepared.requireUnchanged,
		/DEPLOY_PRODUCTION_WORKLOAD_ADOPTION_UNPROVEN/u,
	);

	const disabledInstall = structuredClone(installation);
	for (const archived of Object.values(disabledInstall.archives)) {
		archived.config.ordinaryProductionReadback.enabled = false;
		const old = JSON.parse(archived.manifest);
		delete old.metadata.annotations[annotation];
		archived.manifest = JSON.stringify(old);
	}
	delete disabledInstall.live.metadata.annotations[
		annotation as keyof typeof disabledInstall.live.metadata.annotations
	];
	write(disabledInstall);
	const firstAdoption = prepare();
	assert.ok(firstAdoption.workerAnnotationVariable);
	assert.deepEqual(
		JSON.parse(firstAdoption.workerAnnotationVariable.expression),
		{
			[installationValue(14, sourceSha)]: sourceSha,
		},
	);
	await t.test(
		"first adoption binds the approved Directory reference and publication identity",
		() => {
			for (const mutate of [
				(config: typeof values) => {
					config.ordinaryProductionReadback.directoryTokenSecretName =
						"other-directory";
				},
				(config: typeof values) => {
					config.automaticTemplatePublication.secretRef.name =
						"other-publication";
				},
				(config: typeof values) => {
					config.automaticTemplatePublication.secretRef.key = "other-key.json";
				},
			]) {
				const drift = structuredClone(disabledInstall);
				mutate(drift.candidate.config);
				write(drift);
				assert.throws(prepare, /DEPLOY_PRODUCTION_WORKLOAD_ADOPTION_UNPROVEN/u);
			}
		},
	);

	for (const mutation of [
		(state: typeof installation) => {
			const implementation = worker(10, oldSha);
			Reflect.deleteProperty(implementation.metadata, "namespace");
			for (const record of Object.values(state.archives)) {
				record.manifest = JSON.stringify(implementation);
			}
		},
		(state: typeof installation) => {
			state.archives[
				"12"
			].config.ordinaryProductionReadback.directoryTokenSecretName =
				"other-directory";
			state.archives[
				"10"
			].config.ordinaryProductionReadback.directoryTokenSecretName =
				"other-directory";
		},
		(state: typeof installation) => {
			state.candidate.manifest = JSON.stringify(worker(13, sourceSha));
		},
		(state: typeof installation) => {
			state.candidate.manifest = JSON.stringify(worker(14, oldSha));
		},
		(state: typeof installation) => {
			state.candidate.config.deploymentRelease.source.sha = oldSha;
		},
		(state: typeof installation) => {
			state.candidate.config.automaticTemplatePublication.clusterTLS.caConfigMapName =
				"wrong-ca";
		},
		(state: typeof installation) => {
			state.workload.metadata.uid = "00000000-0000-4000-8000-000000000005";
		},
		(state: typeof installation) => {
			state.live.metadata.annotations[annotation] = installationValue(
				12,
				oldSha,
			);
		},
		(state: typeof installation) => {
			state.live.metadata.annotations["meta.helm.sh/release-name"] = "foreign";
		},
		(state: typeof installation) => {
			state.archives["10"].manifest = JSON.stringify(worker(9, oldSha));
		},
	]) {
		const state = structuredClone(installation);
		mutation(state);
		write(state);
		assert.throws(
			prepare,
			/DEPLOY_(?:PRODUCTION_WORKLOAD_ADOPTION_UNPROVEN|ORDINARY_READBACK_UNAVAILABLE)/u,
		);
	}
});
