import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	cpSync,
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { parseAllDocuments } from "yaml";
import { renderSelectedProductionWorkloadCandidate } from "../deploy/ack/production-workload-adoption.ts";
import { productionChartValues } from "./fixtures/ack-chart-values.ts";

const companion = "template-publication.mjs";
const chartPath = "deploy/ack/chart";
const companionPath = `${chartPath}/files/${companion}`;
const rendererPath = "deploy/ack/production-evaluation-input.ts";
const configurationPaths = [
	"deploy/ack/production-configuration.ts",
	"deploy/ack/production-image-markers.ts",
	"deploy/ack/production-render-values.ts",
];
const repository = "AgoraIO-Extensions/agent-infra";

function git(root: string, ...args: string[]) {
	return execFileSync("git", ["-C", root, ...args], {
		stdio: ["ignore", "pipe", "pipe"],
	});
}

function commit(root: string, message: string) {
	git(root, "add", ".");
	git(
		root,
		"-c",
		"user.name=Fixture",
		"-c",
		"user.email=fixture@example.invalid",
		"commit",
		"-m",
		message,
	);
	return git(root, "rev-parse", "HEAD").toString().trim();
}

test("production installer renders the selected App Worker companion through Helm", async (t) => {
	const root = realpathSync(
		mkdtempSync(join(tmpdir(), "publication-install-")),
	);
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const tools = join(root, "tools");
	const app = join(root, "selected-app");
	const environment = join(root, "environment");
	const appFile = join(app, companionPath);
	mkdirSync(dirname(appFile), { recursive: true });
	git(app, "init", "--quiet");
	git(app, "config", "core.autocrlf", "false");
	writeFileSync(join(app, "README"), "App before the companion\n");
	const legacySha = commit(app, "legacy App");
	const appBytes = Buffer.from("// selected App 工作器 companion\r\n\n");
	writeFileSync(appFile, appBytes);
	const appSha = commit(app, "frozen App");
	writeFileSync(appFile, "// current App companion\n");
	commit(app, "later App");
	git(app, "checkout", "--detach", appSha);
	const deploymentRelease = {
		source: { repository, sha: appSha },
		manifests: {},
	};
	const releaseFile = join(root, "release.json");
	writeFileSync(releaseFile, JSON.stringify(deploymentRelease));

	mkdirSync(dirname(join(tools, rendererPath)), { recursive: true });
	cpSync(new URL(`../${chartPath}`, import.meta.url), join(tools, chartPath), {
		recursive: true,
	});
	cpSync(
		new URL(`../${rendererPath}`, import.meta.url),
		join(tools, rendererPath),
	);
	for (const path of configurationPaths) {
		cpSync(new URL(`../${path}`, import.meta.url), join(tools, path));
	}
	writeFileSync(join(tools, ".gitignore"), "node_modules/\n");
	git(tools, "init", "--quiet");
	const toolsSha = commit(tools, "protected tools");
	git(tools, "update-ref", "refs/remotes/origin/main", toolsSha);
	mkdirSync(join(tools, "node_modules"));
	symlinkSync(
		new URL("../node_modules/yaml", import.meta.url).pathname,
		join(tools, "node_modules/yaml"),
	);
	const env = {
		AGENT_INFRA_CHART_DIR: join(tools, chartPath),
		AGENT_INFRA_PRODUCTION_EXECUTOR_SHA: toolsSha,
		AGENT_INFRA_SOURCE_WORKTREE: app,
		AGENT_INFRA_RELEASE_FILE: releaseFile,
	};
	const prepare = async (overrides: NodeJS.ProcessEnv = {}) => {
		const work = mkdtempSync(join(root, "prepared-"));
		const pinnedRenderer = join(work, "production-evaluation-input.ts");
		writeFileSync(
			pinnedRenderer,
			git(tools, "show", `${toolsSha}:${rendererPath}`),
			{ mode: 0o400 },
		);
		const pinned = await import(pathToFileURL(pinnedRenderer).href);
		return pinned.prepareProductionEvaluationInstallation(work, {
			...env,
			...overrides,
		});
	};
	const installer = await prepare();

	mkdirSync(join(environment, "scripts"), { recursive: true });
	mkdirSync(join(environment, ".secrets/prod"), { recursive: true });
	writeFileSync(join(environment, ".secrets/prod/secrets.json"), "{}");
	const baseLayer = join(environment, "values-prod.yaml");
	const overlay = join(environment, "values-generic-chart-prod.yaml");
	writeFileSync(baseLayer, "{}\n");
	writeFileSync(
		overlay,
		JSON.stringify({
			automaticTemplatePublication: {
				enabled: true,
				origin: "https://fixture.invalid",
				publicationIds: { pi: "fixture-publication" },
				secretRef: { name: "fixture-authority", key: "publications.json" },
			},
		}),
	);
	const operationsFiles = {
		"configuration.json": Buffer.from('{"fixture":true}\n').toString("base64"),
	};
	const operationsSecret = `agent-infra-operations-configuration-${createHash("sha256").update(JSON.stringify(operationsFiles)).digest("hex").slice(0, 10)}`;
	const chartFixture = productionChartValues();
	const values = {
		...chartFixture,
		configuration: {
			...chartFixture.configuration,
			operations: operationsFiles,
		},
		operations: { enabled: true, configurationSecret: operationsSecret },
		postgres: { enabled: true },
		migrations: { enabled: true },
		chartSecrets: {
			enabled: true,
			items: { "fixture-db": { data: { url: "e30=" } } },
		},
	};
	Object.assign(values.configuration.api, {
		"template-validation-pi.json": Buffer.from(
			JSON.stringify({
				schemaVersion: 2,
				candidate: {
					templateId: "pi",
					imageDigest: `sha256:${"a".repeat(64)}`,
					configurationRevision: "fixture",
				},
				adoption: { target: { installationId: "fixture" } },
			}),
		).toString("base64"),
	});
	const renderer = join(environment, "scripts/render-values.mjs");
	const rendererSource = (
		fixture: object = values,
		readRelease = true,
		configure = "",
	) => `import {readFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
const {renderProductionEvaluationStorage, renderProductionRoleConfiguration} = await import(pathToFileURL(process.env.AGENT_INFRA_EVALUATION_RENDERER_MODULE));
const values = ${JSON.stringify(fixture)};
const release = process.env.AGENT_INFRA_RELEASE_FILE;
if (${readRelease} && release) values.deploymentRelease = JSON.parse(readFileSync(release));
${configure}
const manifest = JSON.parse(readFileSync(new URL('../.secrets/prod/secrets.json', import.meta.url)));
renderProductionEvaluationStorage(values, manifest, 'agent-infra', {executorStdin: true});
process.stdout.write(JSON.stringify(values));\n`;
	writeFileSync(renderer, rendererSource());
	const runExecutorRenderer = () =>
		spawnSync(process.execPath, [renderer], {
			env: {
				...env,
				AGENT_INFRA_EVALUATION_RENDERER_MODULE: join(tools, rendererPath),
			},
			input: "fixture stdin without an Eval declaration",
			encoding: "utf8",
		});
	const executorValues = () => {
		const result = runExecutorRenderer();
		assert.equal(result.status, 0, result.stderr);
		return result.stdout;
	};

	const render = (chart: string, generated: string, ...args: string[]) =>
		spawnSync(
			"helm",
			[
				"template",
				"agent-infra",
				chart,
				"-n",
				"agent-infra-helm-history",
				"--kube-version",
				"1.36.1",
				"-f",
				baseLayer,
				"-f",
				overlay,
				"-f",
				"-",
				"--set-string",
				"workloadNamespace=agent-infra",
				...args,
			],
			{ input: generated, encoding: "utf8" },
		);
	const legacy = render(
		installer.chart,
		JSON.stringify({ ...values, deploymentRelease }),
	);
	assert.equal(legacy.status, 1);
	assert.match(
		legacy.stderr,
		/automaticTemplatePublication requires the selected App Worker companion/u,
	);
	const withoutSource = await prepare({
		AGENT_INFRA_SOURCE_WORKTREE: undefined,
	});
	const missing = render(
		withoutSource.chart,
		withoutSource.renderValues(environment, []),
	);
	assert.equal(missing.status, 1);
	assert.match(
		missing.stderr,
		/automaticTemplatePublication requires the selected App Worker companion/u,
	);
	await assert.rejects(
		prepare({ AGENT_INFRA_SOURCE_WORKTREE: tools }),
		/DEPLOY_EVALUATION_INSTALLER_APP_SOURCE_INVALID/u,
	);

	writeFileSync(
		baseLayer,
		JSON.stringify({ configuration: { worker: { [companion]: "d3Jvbmc=" } } }),
	);
	const generated = installer.renderValues(environment, []);
	const rendered = render(installer.chart, generated, "--is-upgrade");
	assert.equal(rendered.status, 0, rendered.stderr);
	const documents = parseAllDocuments(rendered.stdout).map((doc) => doc.toJS());
	const worker = documents.find(
		(doc) =>
			doc?.kind === "Deployment" && doc.metadata.name === "agent-infra-worker",
	);
	const files = installer.cachePlanWorkerConfiguration(
		documents,
		worker,
		"agent-infra",
	);
	assert.equal(files[companion], appBytes.toString("base64"));
	const protectedLayer = join(root, "executor-worker-values.json");
	writeFileSync(
		protectedLayer,
		JSON.stringify({
			configuration: {
				worker: {
					[companion]: git(app, "show", `${appSha}:${companionPath}`).toString(
						"base64",
					),
				},
			},
		}),
	);
	const executor = render(
		env.AGENT_INFRA_CHART_DIR,
		executorValues(),
		"-f",
		protectedLayer,
		"--is-upgrade",
	);
	assert.equal(executor.status, 0, executor.stderr);
	assert.equal(rendered.stdout, executor.stdout);
	await t.test(
		"installer generates selected release values from the pinned tools and App",
		async () => {
			const publishedPrefix = "publish.fixture.invalid/platform";
			const pullPrefix = "pull.fixture.invalid/platform";
			const sha = deploymentRelease.source.sha;
			const image = (name: string) => ({
				repository: `${publishedPrefix}/${name}`,
				digest: `sha256:${"a".repeat(64)}`,
			});
			const manifest = (images: Record<string, ReturnType<typeof image>>) => ({
				schemaVersion: 1,
				commitSha: sha,
				platform: "linux/amd64",
				images,
			});
			const receipt = {
				source: { ...deploymentRelease.source, releaseRun: 1, attempt: 1 },
				manifests: {
					"platform-amd64": manifest({
						web: image("web"),
						platformApi: image("platform-api"),
						platformWorker: image("platform-worker"),
						enterpriseDirectorySync: image("enterprise-directory-sync"),
					}),
					"runtime-host": manifest({
						runtimeHost: image("agent-runtime-host"),
					}),
					"templates-amd64": manifest(
						Object.fromEntries(
							["codex", "claude", "opencode", "pi"].map((id) => [
								id,
								image(`agent-runtime-${id}`),
							]),
						),
					),
				},
			};
			const selectedRelease = join(root, "selected-release.json");
			writeFileSync(selectedRelease, JSON.stringify(receipt));
			const lane = join(environment, "environments/prod");
			const material = join(environment, ".secrets/prod/material");
			mkdirSync(lane, { recursive: true });
			mkdirSync(material, { recursive: true });
			writeFileSync(
				join(lane, "lane.json"),
				JSON.stringify({
					namespace: "agent-infra",
					cluster: { kubeSystemUid: "fixture" },
					images: { pullPrefix, pullSecret: "fixture" },
				}),
			);
			writeFileSync(
				join(material, "installation.json"),
				JSON.stringify({
					installationId: "00000000-0000-4000-8000-000000000001",
				}),
			);
			writeFileSync(
				join(environment, ".secrets/prod/secrets.json"),
				'{"items":{}}',
			);
			const prepared = await prepare({
				AGENT_INFRA_RELEASE_FILE: selectedRelease,
			});
			const generated = JSON.parse(
				(
					await prepared.renderSelectedValues(environment, {
						environment: "prod",
						publishedPrefix,
					})
				).json,
			);
			assert.deepEqual(generated.deploymentRelease, receipt);
			assert.equal(
				generated.configuration.worker[companion],
				appBytes.toString("base64"),
			);
			assert.equal(
				generated.images.worker,
				`${pullPrefix}/platform-worker@sha256:${"a".repeat(64)}`,
			);

			const pending = join(root, "pending-environment");
			cpSync(environment, pending, { recursive: true });
			const pendingBaseLayer = join(pending, "values-prod.yaml");
			writeFileSync(
				pendingBaseLayer,
				JSON.stringify({ configuration: { enabled: true } }),
			);
			const publicationId = "fixture-publication";
			const ca = "fixture-publication-ca";
			const serverSecret = "fixture-publication-server";
			const authority = { name: "fixture-authority", key: "publications.json" };
			const directoryIdentity = "fixture-ordinary-directory-token";
			const namespaceUid = "00000000-0000-4000-8000-000000000001";
			const host = "platform.fixture.invalid";
			const pendingOverlay = join(pending, "values-generic-chart-prod.yaml");
			const formalOverlay = {
				publicOrigin: "https://" + host,
				ingress: { enabled: true, host, tlsSecret: "fixture-ingress-tls" },
				ordinaryProductionReadback: {
					enabled: true,
					namespaceUid,
					directoryTokenSecretName: directoryIdentity,
				},
				automaticTemplatePublication: {
					enabled: true,
					origin: "https://agent-infra-template-publication.agent-infra.svc",
					publicationIds: { pi: publicationId },
					secretRef: authority,
					clusterTLS: {
						deployerPort: true,
						caConfigMapName: ca,
						serverSecretName: serverSecret,
					},
				},
			};
			writeFileSync(
				pendingOverlay,
				JSON.stringify({
					...formalOverlay,
					publicationAdminIngress: {
						publicationIds: [publicationId],
						sourceNetwork: { address: "192.0.2.0", prefixLength: 24 },
					},
				}),
			);
			const secrets = join(pending, ".secrets/prod");
			mkdirSync(join(secrets, "release-config", sha), { recursive: true });
			for (const role of ["api", "worker"]) {
				const config = join(secrets, "config", role);
				mkdirSync(config, { recursive: true });
				const source = `const pin = ${JSON.stringify(image("platform-worker").digest)};\n`;
				const workerValues = `const templateModelBindings=[];\nconst worker = {skillDeliveryImage:${JSON.stringify(generated.images.worker)}};\n`;
				writeFileSync(
					join(config, "configuration.mjs"),
					source + (role === "worker" ? workerValues : ""),
				);
			}
			writeFileSync(
				join(secrets, "config/api/template-validation-codex.json"),
				"{}",
			);
			const selection = { environment: "prod", publishedPrefix };
			const pendingValues = JSON.parse(
				(
					await prepared.renderSelectedValues(pending, selection, {
						pending: true,
					})
				).json,
			);
			assert.deepEqual(pendingValues.deploymentRelease, receipt);
			assert.equal(
				pendingValues.configuration.worker[companion],
				appBytes.toString("base64"),
			);
			assert.equal(
				pendingValues.configuration.api["template-validation-pi.json"],
				undefined,
			);

			const candidate = await renderSelectedProductionWorkloadCandidate({
				app: pending,
				work: root,
				serverVersion: "v1.36.1",
				kubeconfig: join(root, "unused"),
				namespaceUid,
				installer: prepared,
				selection: { publishedPrefix },
			});
			const worker = candidate.objects.find(
				({ kind, metadata }) =>
					kind === "Deployment" && metadata.name === "agent-infra-worker",
			);
			assert.ok(worker);
			const roleFiles = (role: string) => {
				const secret = candidate.objects.find(
					({ kind, metadata }) =>
						kind === "Secret" &&
						metadata.labels?.["app.kubernetes.io/component"] ===
							`platform-${role}`,
				);
				assert.ok(secret && "data" in secret);
				return secret.data as Record<string, string>;
			};
			assert.ok(roleFiles("worker")["configuration.mjs"]);
			assert.equal(
				roleFiles("api")["template-validation-codex.json"],
				undefined,
			);
			assert.equal(roleFiles("api")["template-validation-pi.json"], undefined);
			const readback =
				worker.metadata.annotations?.[
					"agent-infra.agora.io/ordinary-readback-installation"
				];
			assert.ok(readback);
			assert.deepEqual(JSON.parse(readback), {
				namespaceUid,
				sourceSha: appSha,
				revision: 1,
			});
			const publication = candidate.objects.find(
				({ kind, metadata }) =>
					kind === "Service" &&
					metadata.name === "agent-infra-template-publication",
			);
			const ports = publication?.spec?.ports as { port: number }[] | undefined;
			assert.deepEqual(
				ports?.map(({ port }) => port),
				[443, 4443],
			);
			assert.equal(
				candidate.objects.some(
					({ kind, metadata }) =>
						kind === "Ingress" &&
						metadata.name === "agent-infra-publication-admin",
				),
				false,
			);
			const api = candidate.objects.find(
				({ kind, metadata }) =>
					kind === "Deployment" && metadata.name === "agent-infra-api",
			);
			type ReferencedVolume = {
				name: string;
				configMap?: { name: string };
				secret?: { secretName: string };
			};
			const apiTemplate = api?.spec?.template as
				| { spec?: { volumes?: ReferencedVolume[] } }
				| undefined;
			const apiVolumes = apiTemplate?.spec?.volumes;
			assert.ok(apiVolumes);
			assert.equal(
				apiVolumes.find(({ name }) => name === "publication-ca")?.configMap
					?.name,
				ca,
			);
			assert.equal(
				apiVolumes.find(({ name }) => name === "publication-server")?.secret
					?.secretName,
				serverSecret,
			);
			assert.deepEqual(
				apiVolumes.find(({ name }) => name === "template-publication")?.secret,
				{
					secretName: authority.name,
					defaultMode: 288,
					items: [{ key: authority.key, path: "publications.json" }],
				},
			);
			assert.equal(
				apiVolumes.find(
					({ name }) => name === "ordinary-readback-directory-token",
				)?.secret?.secretName,
				directoryIdentity,
			);
			const workerTemplate = worker.spec?.template as
				| {
						spec?: {
							containers?: {
								name: string;
								volumeMounts?: { name: string; subPath?: string }[];
							}[];
							volumes?: ReferencedVolume[];
						};
				  }
				| undefined;
			const workerPod = workerTemplate?.spec;
			const workerMount = workerPod?.containers
				?.find(({ name }) => name === "platform-worker")
				?.volumeMounts?.find(({ subPath }) => subPath === companion);
			assert.ok(workerMount);
			assert.deepEqual(workerMount, {
				name: "worker-configuration",
				mountPath: "/app/dist/template-publication.mjs",
				subPath: companion,
				readOnly: true,
			});
			const workerSecretName = workerPod?.volumes?.find(
				({ name }) => name === workerMount.name,
			)?.secret?.secretName;
			assert.ok(workerSecretName);
			const workerSecret = candidate.objects.find(
				({ kind, metadata }) =>
					kind === "Secret" && metadata.name === workerSecretName,
			);
			assert.ok(workerSecret && "data" in workerSecret);
			assert.equal(
				(workerSecret.data as Record<string, string>)[companion],
				appBytes.toString("base64"),
			);
			const workerSource = Buffer.from(
				roleFiles("worker")["configuration.mjs"]!,
				"base64",
			).toString("utf8");
			assert.match(
				workerSource,
				/createWorkerPublicationConfiguration\("https:\/\/agent-infra-template-publication\.agent-infra\.svc",\[\]\)/u,
			);
			candidate.requireUnchanged();

			writeFileSync(pendingOverlay, JSON.stringify(formalOverlay));
			const releaseFiles = join(secrets, "release-config", sha);
			const apiReleaseFiles = join(releaseFiles, "api");
			const workerReleaseFiles = join(releaseFiles, "worker");
			mkdirSync(apiReleaseFiles);
			mkdirSync(workerReleaseFiles);
			const validationFile = (id: string) => `template-validation-${id}.json`;
			const writeReceipt = (id: string) =>
				writeFileSync(
					join(apiReleaseFiles, validationFile(id)),
					JSON.stringify({
						schemaVersion: 2,
						candidate: {
							templateId: id,
							imageDigest: image(`agent-runtime-${id}`).digest,
							configurationRevision: "fixture",
						},
						adoption: { target: { installationId: namespaceUid } },
					}),
				);
			for (const id of ["codex", "claude", "opencode"]) writeReceipt(id);
			writeFileSync(
				join(workerReleaseFiles, "execution-capacity-profiles.json"),
				"{}",
			);
			await assert.rejects(prepared.renderSelectedValues(pending, selection), {
				message: "PRODUCTION_RENDER_INPUT_PATH_INVALID",
			});
			const incomplete = await prepared.renderSelectedValues(
				pending,
				selection,
				{
					allowMissingNonCodex: true,
				},
			);
			assert.deepEqual(incomplete.missing, [validationFile("pi")]);

			const configureFormal = (generated: string) =>
				spawnSync(
					"helm",
					[
						"template",
						"agent-infra",
						prepared.chart,
						"-n",
						"agent-infra-helm-history",
						"--kube-version",
						"1.36.1",
						"-f",
						pendingBaseLayer,
						"-f",
						pendingOverlay,
						"-f",
						"-",
						"--set-string",
						"workloadNamespace=agent-infra",
					],
					{ input: generated, encoding: "utf8" },
				);
			const withoutPi = configureFormal(incomplete.json);
			assert.equal(withoutPi.status, 1);
			assert.match(
				withoutPi.stderr,
				/needs the current API validation receipt for pi/u,
			);
			writeReceipt("pi");
			const complete = await prepared.renderSelectedValues(pending, selection);
			assert.deepEqual(complete.missing, []);
			const formal = configureFormal(complete.json);
			assert.equal(formal.status, 0, formal.stderr);
			const formalObjects = parseAllDocuments(formal.stdout).map((doc) =>
				doc.toJS(),
			);
			assert.equal(
				formalObjects.some(
					(doc) =>
						doc?.kind === "Ingress" &&
						doc.metadata.name === "agent-infra-publication-admin",
				),
				false,
			);
			const formalWorker = formalObjects.find(
				(doc) =>
					doc?.kind === "Secret" &&
					doc.metadata.labels?.["app.kubernetes.io/component"] ===
						"platform-worker",
			);
			assert.ok(formalWorker);
			const formalWorkerSource = Buffer.from(
				formalWorker.data["configuration.mjs"],
				"base64",
			).toString("utf8");
			const catalogJson = formalWorkerSource.match(
				/^export const automaticTemplatePublications=.*await createWorkerPublicationConfiguration\("[^"\r\n]*",(\[.*\])\);$/mu,
			)?.[1];
			assert.ok(catalogJson);
			const catalog: {
				templateId: string;
				publicationId: string;
				targetImageDigest: string;
			}[] = JSON.parse(catalogJson);
			const pi = catalog.find(({ templateId }) => templateId === "pi");
			assert.equal(pi?.publicationId, publicationId);
			assert.equal(pi?.targetImageDigest, image("agent-runtime-pi").digest);
		},
	);
	await t.test(
		"production renders the selected role templates through both frozen tools entry points",
		(t) => {
			t.after(() => writeFileSync(renderer, rendererSource()));
			const codexDigest = `sha256:${"a".repeat(64)}`;
			const workerDigest = `sha256:${"b".repeat(64)}`;
			const tokens = { AGENT_INFRA_INSTALLATION_ID: "synthetic-installation" };
			const templates = {
				api: "export const image = '@@IMAGE_CODEX_DIGEST@@';\r\nexport const installation = '@@AGENT_INFRA_INSTALLATION_ID@@';\r\n",
				worker: "export const image = '@@IMAGE_WORKER_DIGEST@@';\n",
			};
			const expected = structuredClone(values);
			expected.configuration.api["configuration.mjs"] = Buffer.from(
				`export const image = '${codexDigest}';\r\nexport const installation = 'synthetic-installation';\r\n`,
			).toString("base64");
			expected.configuration.worker["configuration.mjs"] = Buffer.from(
				`export const image = '${workerDigest}';\n`,
			).toString("base64");
			writeFileSync(renderer, rendererSource(expected));
			const oldInstaller = installer.renderValues(environment, []);
			const oldExecutor = executorValues();
			const pins = JSON.stringify({
				digests: { CODEX: codexDigest, WORKER: workerDigest },
				bindings: { api: [], worker: [] },
			});
			writeFileSync(
				renderer,
				rendererSource(
					values,
					true,
					`
const templates = ${JSON.stringify(templates)};
const tokens = ${JSON.stringify(tokens)};
const readBindings = () => ({ bytes: Buffer.from(${JSON.stringify(pins)}), releaseScoped: true });
for (const role of ['api', 'worker']) {
	values.configuration[role]['configuration.mjs'] = await renderProductionRoleConfiguration(role, Buffer.from(templates[role]), readBindings, tokens);
}
`,
				),
			);
			const generated = installer.renderValues(environment, []);
			const execution = executorValues();
			assert.deepEqual(JSON.parse(generated), JSON.parse(oldInstaller));
			assert.deepEqual(JSON.parse(execution), JSON.parse(oldExecutor));
			const oldManifest = render(installer.chart, oldInstaller, "--is-upgrade");
			const newManifest = render(installer.chart, generated, "--is-upgrade");
			const newExecutor = render(
				env.AGENT_INFRA_CHART_DIR,
				execution,
				"-f",
				protectedLayer,
				"--is-upgrade",
			);
			assert.equal(oldManifest.status, 0, oldManifest.stderr);
			assert.equal(newManifest.status, 0, newManifest.stderr);
			assert.equal(newExecutor.status, 0, newExecutor.stderr);
			assert.equal(newManifest.stdout, oldManifest.stdout);
			assert.equal(newExecutor.stdout, oldManifest.stdout);
		},
	);
	assert.match(
		Buffer.from(files["configuration.mjs"], "base64").toString(),
		/export const automaticTemplatePublications=/u,
	);
	await t.test(
		"production Worker network configuration loads the same from the rendered file and the deployment directory",
		async (t) => {
			t.after(() => writeFileSync(renderer, rendererSource()));
			const networkFile = "worker-network.mjs";
			const capacityFile = "session-capacity.json";
			const capacity = {
				schemaVersion: 1,
				modelEgress: [{ host: "model.fixture.invalid" }],
				dnsEgress: { port: 53 },
				workspaceSnapshotEgress: { port: 443 },
			};
			const network = [
				"import sessionCapacity from './session-capacity.json' with { type: 'json' };",
				"export const workloadInput = { policy: { routeNamespace: process.env.PLATFORM_WORKER_NAMESPACE, modelEgress: sessionCapacity.modelEgress, dnsEgress: sessionCapacity.dnsEgress, workspaceSnapshotEgress: sessionCapacity.workspaceSnapshotEgress } };",
				"export const nativeMetadataGateway = { port: Number(process.env.PLATFORM_WORKER_NATIVE_METADATA_GATEWAY_PORT) };",
				"",
			].join("\n");
			const deployment = join(root, "deployed-configuration");
			const single = join(root, "single-network-file");
			mkdirSync(deployment);
			mkdirSync(single);
			writeFileSync(join(deployment, networkFile), network);
			writeFileSync(join(deployment, capacityFile), JSON.stringify(capacity));
			const setWorkerNetwork = (source: string, capacityInput = "") =>
				writeFileSync(
					renderer,
					rendererSource({
						...values,
						deploymentRelease,
						worker: { nativeMetadataGateway: { enabled: true, port: 3014 } },
						configuration: {
							...values.configuration,
							worker: {
								...values.configuration.worker,
								[networkFile]: Buffer.from(source).toString("base64"),
								...(capacityInput && {
									[capacityFile]: Buffer.from(capacityInput).toString("base64"),
								}),
							},
						},
					}),
				);
			setWorkerNetwork(network, JSON.stringify(capacity));
			const projected = render(
				installer.chart,
				installer.renderValues(environment, []),
			);
			assert.equal(projected.status, 0, projected.stderr);
			const protectedRender = render(
				env.AGENT_INFRA_CHART_DIR,
				executorValues(),
				"-f",
				protectedLayer,
			);
			assert.equal(protectedRender.status, 0, protectedRender.stderr);
			assert.ok(
				Buffer.from(projected.stdout).equals(
					Buffer.from(protectedRender.stdout),
				),
				"installer and protected executor must render the same full Helm stdout with the network import",
			);
			const projectedDocuments = parseAllDocuments(projected.stdout).map(
				(doc) => doc.toJS(),
			);
			const projectedWorker = projectedDocuments.find(
				(doc) =>
					doc?.kind === "Deployment" &&
					doc.metadata.name === "agent-infra-worker",
			);
			const projectedFiles = installer.cachePlanWorkerConfiguration(
				projectedDocuments,
				projectedWorker,
				"agent-infra",
			);
			writeFileSync(
				join(single, networkFile),
				Buffer.from(projectedFiles[networkFile], "base64"),
			);
			const container = projectedWorker.spec.template.spec.containers.find(
				(item: { name: string }) => item.name === "platform-worker",
			);
			const settings = Object.fromEntries(
				container.env.map((item: { name: string }) => [item.name, item]),
			);
			assert.equal(
				settings.PLATFORM_WORKER_NAMESPACE.valueFrom.fieldRef.fieldPath,
				"metadata.namespace",
			);
			assert.equal(
				settings.PLATFORM_WORKER_NATIVE_METADATA_GATEWAY_ENABLED.value,
				"true",
			);
			const load = (directory: string) =>
				JSON.parse(
					execFileSync(
						process.execPath,
						[
							"--input-type=module",
							"--eval",
							"const { workloadInput, nativeMetadataGateway } = await import(process.argv[1]); process.stdout.write(JSON.stringify({ workloadInput, nativeMetadataGateway }));",
							pathToFileURL(join(directory, networkFile)).href,
						],
						{
							encoding: "utf8",
							env: {
								PLATFORM_WORKER_NAMESPACE: projectedWorker.metadata.namespace,
								PLATFORM_WORKER_NATIVE_METADATA_GATEWAY_PORT:
									settings.PLATFORM_WORKER_NATIVE_METADATA_GATEWAY_PORT.value,
							},
						},
					),
				);
			const fromDirectory = load(deployment);
			assert.deepEqual(fromDirectory, {
				workloadInput: {
					policy: {
						routeNamespace: "agent-infra",
						modelEgress: capacity.modelEgress,
						dnsEgress: capacity.dnsEgress,
						workspaceSnapshotEgress: capacity.workspaceSnapshotEgress,
					},
				},
				nativeMetadataGateway: { port: 3014 },
			});
			assert.deepEqual(load(single), fromDirectory);

			const inlined = Buffer.from(
				projectedFiles[networkFile],
				"base64",
			).toString("utf8");
			setWorkerNetwork(inlined);
			const oldValues = executorValues();
			assert.equal(
				JSON.parse(oldValues).configuration.worker[networkFile],
				projectedFiles[networkFile],
			);
			const oldProtected = render(
				env.AGENT_INFRA_CHART_DIR,
				oldValues,
				"-f",
				protectedLayer,
			);
			const oldInstaller = render(
				installer.chart,
				installer.renderValues(environment, []),
			);
			assert.equal(oldProtected.status, 0, oldProtected.stderr);
			assert.equal(oldInstaller.status, 0, oldInstaller.stderr);
			assert.ok(
				Buffer.from(oldInstaller.stdout).equals(
					Buffer.from(oldProtected.stdout),
				),
				"installer and protected executor must render the same full Helm stdout with an inlined network module",
			);

			const invalidCapacity = "redacted-network-capacity-fixture";
			setWorkerNetwork(network, invalidCapacity);
			const invalid = runExecutorRenderer();
			assert.equal(invalid.status, 1);
			assert.equal(invalid.stdout, "");
			assert.match(
				invalid.stderr,
				/Error: DEPLOY_PRODUCTION_WORKER_NETWORK_INVALID/u,
			);
			assert.doesNotMatch(invalid.stderr, /redacted-network-capacity-fixture/u);
			assert.throws(
				() => installer.renderValues(environment, []),
				/^Error: DEPLOY_EVALUATION_INSTALLER_RENDER_FAILED$/u,
			);
		},
	);
	assert.throws(
		() => withoutSource.renderValues(environment, []),
		/DEPLOY_EVALUATION_ENVIRONMENT_INVALID/u,
	);
	const operations = documents.find(
		(doc) => doc?.kind === "Secret" && doc.metadata.name === operationsSecret,
	);
	assert.equal(operations.immutable, true);
	assert.deepEqual(operations.data, operationsFiles);
	for (const name of ["agent-infra-api", "agent-infra-worker"]) {
		const deployment = documents.find(
			(doc) => doc?.kind === "Deployment" && doc.metadata.name === name,
		);
		const volume = deployment.spec.template.spec.volumes.find(
			(v: { name: string }) => v.name === "operations-configuration",
		);
		assert.equal(volume.secret.secretName, operationsSecret);
	}
	for (const component of ["directory", "platform"]) {
		const hook = documents.find(
			(doc) =>
				doc?.kind === "Job" &&
				doc.metadata.name === `agent-infra-${component}-migration`,
		);
		assert.equal(
			hook.metadata.annotations["helm.sh/hook"],
			"pre-install,pre-upgrade",
		);
	}
	const bootstrap = render(
		installer.chart,
		generated,
		"--set",
		"bootstrap.databaseOnly=true",
	);
	assert.equal(bootstrap.status, 0, bootstrap.stderr);
	assert.match(
		bootstrap.stdout,
		/kind: StatefulSet\nmetadata:\n[\s\S]*?name: agent-infra-postgres/u,
	);
	assert.match(bootstrap.stdout, /name: fixture-db/u);
	assert.doesNotMatch(bootstrap.stdout, /kind: (Deployment|Job)\n/u);

	const pending = render(
		installer.chart,
		installer.renderValues(environment, ["--preflight-pending"]),
		"--set-json",
		'automaticTemplatePublication={"enabled":false}',
		"--set-json",
		"publicationAdminIngress=null",
	);
	assert.equal(pending.status, 0, pending.stderr);
	assert.doesNotMatch(pending.stdout, /template-publication\.mjs/u);
	assert.throws(
		() => installer.cachePlanWorkerConfiguration([], worker, "agent-infra"),
		/CACHE_WORKER_CONFIGURATION_CHANGED/u,
	);

	writeFileSync(baseLayer, "{}\n");
	git(app, "checkout", "--detach", legacySha);
	assert.throws(
		installer.requireUnchanged,
		/DEPLOY_EVALUATION_INSTALLER_APP_SOURCE_INVALID/u,
	);
	writeFileSync(
		releaseFile,
		JSON.stringify({
			...deploymentRelease,
			source: { repository, sha: legacySha },
		}),
	);
	const oldApp = await prepare();
	const oldGenerated = oldApp.renderValues(environment, []);
	const noCompanion = render(oldApp.chart, oldGenerated);
	assert.equal(noCompanion.status, 1);
	assert.match(
		noCompanion.stderr,
		/automaticTemplatePublication requires the selected App Worker companion/u,
	);
	assert.equal(
		render(
			oldApp.chart,
			oldGenerated,
			"--set-json",
			'automaticTemplatePublication={"enabled":false}',
		).status,
		0,
	);

	git(app, "checkout", "--detach", appSha);
	writeFileSync(releaseFile, JSON.stringify(deploymentRelease));
	git(app, "update-index", "--assume-unchanged", companionPath);
	writeFileSync(appFile, "// changed working tree companion\n");
	assert.throws(
		installer.requireUnchanged,
		/DEPLOY_EVALUATION_INSTALLER_APP_SOURCE_INVALID/u,
	);
	writeFileSync(appFile, appBytes);
	writeFileSync(
		renderer,
		rendererSource(
			{
				...values,
				deploymentRelease: {
					...deploymentRelease,
					source: { repository, sha: legacySha },
				},
			},
			false,
		),
	);
	assert.throws(
		() => installer.renderValues(environment, []),
		/^Error: DEPLOY_EVALUATION_INSTALLER_RENDER_FAILED$/u,
	);
});
