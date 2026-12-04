import { spawnSync } from "node:child_process";
import { createHash, createPrivateKey, X509Certificate } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { parseAllDocuments } from "yaml";
import { configurationMount } from "./configuration-source-preflight.ts";
import { decodeHelmRelease } from "./copy-helm-history.ts";
import { oidcKubeconfig } from "./github-oidc-credential.ts";
import { assertTarget } from "./isolated-maintenance.ts";

const repository = "AgoraIO-Extensions/agent-infra";
const namespace = "ack-community-m1-4405";
const release = "ack4519-d215";
const revision = 29;
const originalReleaseHash = "7baaeb3d67845414f5da57b38500a8cddda18855d9fec51eb6b131cf56ddcd6f";
const appSource = "822f676d592daec87c3e6613468d32023e972353";
const imageMirror = "hub.agoralab.co/server/eep/agent-infra/";
const originalCodex = "ghcr.io/agoraio-extensions/agent-infra/agent-runtime-codex@sha256:47e821c9342c429f1198b509cc48c833686392f4be12175ed05b6b4c1919df6f";
const runtimeRepository = "ghcr.io/agoraio-extensions/agent-infra/agent-runtime-host";
const runtimeDigest = "sha256:b9a23f5d9fc8c386f399da598f55183e867d4a4df39a68f3bc747674063a6183";
const candidateDigest = "sha256:fabcbe519716b1a825a3b1c3d7612c5b8a67913abee0959f02151448937deef3";
const loginOrigin = "https://localhost:18451";
const controlHost = "agent-infra-template-publication." + namespace + ".svc";
const controlOrigin = "https://" + controlHost;
const workflow = "assemble-ack-4405-publication.yml";
const assemblySecret = "ack4405-publication-assembly";
const authoritySecret = "ack4405-publication-authority";
const authorityKey = "publications.json";
const issuer = "ack4405-publication";
const principal = "ack4405-codex-publisher";
const tlsSecret = "ack4405-publication-tls";
const caMap = "ack4405-publication-ca";
const clusterCa = "/etc/agent-infra/kube-ca/ca.crt";
const publicationIdPattern = /^[A-Za-z0-9_-]{1,128}$/u;
const digestPattern = /^[a-f0-9]{64}$/u;

// Official amd64 artifacts from image-publication run 46335169574/1.
const workloads = [
	["agent-infra-api", "platform-api", "0b05582eb54efae057e2070e915a3d31e39fa23937a4225ca7d5b5cd84d93058"],
	["agent-infra-worker", "platform-worker", "408419ad4ee953d29f7849024c92517ff5d81d8185e236740c2162acc6456194"],
	["agent-infra-web", "web", "15b9b341cfba971c53946a6e34a407d456cf10bde319c8a309199b9618f4c0a0"],
	["agent-infra-directory", "enterprise-directory-sync", "81bd6b32f848ec2b751e80a456a21684126d97630932982f3a3ae5e49a4404b9"],
] as const;

type Resource = Record<string, any>;
class AssemblyError extends Error {}
function requireAssembly(value: unknown, code: string): asserts value {
	if (!value) throw new AssemblyError("ACK_4405_PUBLICATION_" + code);
}
const hash = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const lines = (manifest: string) => parseAllDocuments(manifest).map((doc) => {
	requireAssembly(doc.errors.length === 0, "MANIFEST_INVALID");
	return doc.toJSON() as Resource | null;
}).filter((doc): doc is Resource => doc !== null);
const historyName = (number: number) => "sh.helm.release.v1." + release + ".v" + number;

export function assertAssemblySource(env: NodeJS.ProcessEnv) {
	requireAssembly(env.GITHUB_REPOSITORY === repository && env.GITHUB_EVENT_NAME === "workflow_dispatch" &&
		env.GITHUB_REF === "refs/heads/main" && env.GITHUB_REF_PROTECTED === "true" &&
		env.GITHUB_WORKFLOW_REF === repository + "/.github/workflows/" + workflow + "@refs/heads/main" &&
		/^[a-f0-9]{40}$/u.test(env.GITHUB_SHA ?? ""), "UNTRUSTED_SOURCE");
}

export function assemblyValues(original: Resource, publicationId: string) {
	const current = original.automaticTemplatePublication;
	requireAssembly(original.publicOrigin === loginOrigin && original.ingress?.enabled === false &&
		(original.workloadNamespace === undefined || original.workloadNamespace === "" || original.workloadNamespace === namespace) &&
		!current?.enabled && Object.keys(current?.publicationIds ?? {}).length === 0 &&
		!current?.bootstrapPrepareIds && !original.isolatedPublicationAdminId && !original.publicationAdminIngress &&
		publicationIdPattern.test(publicationId), "BASELINE_VALUES");
	const desired = structuredClone(original);
	desired.images.runtimeHost.digest = runtimeDigest;
	desired.automaticTemplatePublication = {
		enabled: true, publicationIds: {}, origin: controlOrigin,
		secretRef: { name: authoritySecret, key: authorityKey },
		clusterTLS: { serverSecretName: tlsSecret, caConfigMapName: caMap },
	};
	desired.isolatedPublicationAdminId = publicationId;
	return desired;
}

function keyOf(resource: Resource) {
	return [resource.apiVersion, resource.kind, resource.metadata.namespace ?? "", resource.metadata.name].join("/");
}

function renderedHash(manifest: string) {
	return hash(JSON.stringify(lines(manifest).sort((a, b) => keyOf(a).localeCompare(keyOf(b)))));
}

function publicationResource(resource: Resource) {
	const { kind, metadata } = resource;
	if (![undefined, namespace].includes(metadata.namespace)) return false;
	return (kind === "Service" && metadata.name === "agent-infra-template-publication") ||
		(kind === "ConfigMap" && /^agent-infra-publication-(proxy|admin-[a-f0-9]{12})$/u.test(metadata.name));
}

function configurationResource(resource: Resource) {
	return resource.kind === "Secret" && [namespace, undefined].includes(resource.metadata.namespace) &&
		/^ack4519-(api|worker)-configuration-[a-z0-9-]+-[a-f0-9]{10}$/u.test(resource.metadata.name) &&
		["platform-api", "platform-worker"].includes(resource.metadata.labels?.["app.kubernetes.io/component"]) &&
		resource.immutable === true;
}

export function validateAssemblyDelta(previous: string, desired: string) {
	const index = (manifest: string) => {
		const resources = lines(manifest);
		const result = new Map(resources.map((resource) => [keyOf(resource), resource]));
		requireAssembly(result.size === resources.length, "MANIFEST_INVALID");
		return result;
	};
	const before = index(previous);
	const after = index(desired);
	const changed = new Set<string>();
	for (const [key, resource] of before) {
		const replacement = after.get(key);
		if (isDeepStrictEqual(resource, replacement)) continue;
		const workload = replacement && replacement.kind === "Deployment" &&
			[undefined, namespace].includes(replacement.metadata.namespace) &&
			workloads.slice(0, 3).some(([name]) => name === replacement.metadata.name);
		requireAssembly(workload || configurationResource(resource), "MANIFEST_DRIFT");
		changed.add(key);
	}
	for (const [key, resource] of after) {
		if (before.has(key)) continue;
		requireAssembly(publicationResource(resource) || configurationResource(resource), "MANIFEST_DRIFT");
		changed.add(key);
	}
	return [...changed].sort();
}

function secretField(object: Resource, field: string) {
	const value = object.data?.[field];
	requireAssembly(typeof value === "string" && value.length > 0, "SUPPLY_MISSING");
	const bytes = Buffer.from(value, "base64");
	requireAssembly(bytes.toString("base64") === value, "SUPPLY_INVALID");
	return bytes;
}

export function assertPublicationSupply(material: Resource | undefined, installation: string) {
	requireAssembly(material, "SUPPLY_MISSING");
	const record = material?.publications?.[0];
	const binding = record?.binding;
	const key = Buffer.from(typeof record?.keyBase64 === "string" ? record.keyBase64 : "", "base64");
	requireAssembly(material?.schemaVersion === 1 && Array.isArray(material.publications) &&
		material.publications.length === 1 && binding?.schemaVersion === 1 && binding.deploymentRef === installation &&
		publicationIdPattern.test(binding.publicationId ?? "") && binding.templateId === "codex" &&
		binding.targetImageDigest === candidateDigest && binding.expectedPreviousPublicationId === null &&
		binding.servicePrincipalRef === principal && record.issuer === issuer &&
		Array.isArray(binding.operatorIds) && binding.operatorIds.length > 0 &&
		key.length >= 32 && key.length <= 128 &&
		key.toString("base64") === record.keyBase64, "SUPPLY_INVALID");
	requireAssembly(Date.parse(binding.expiresAt) > Date.now(), "SUPPLY_EXPIRED");
	return binding;
}

function assertCertificate(server: Resource, ca: Resource) {
	try {
		const cert = new X509Certificate(secretField(server, "tls.crt"));
		const caPem: string = ca.data["ca.crt"];
		requireAssembly(caPem.trim().match(/^-----BEGIN CERTIFICATE-----\r?\n(?:[A-Za-z0-9+/=]+\r?\n)+-----END CERTIFICATE-----$/u), "TLS_INVALID");
		const signer = new X509Certificate(caPem);
		const key = createPrivateKey(secretField(server, "tls.key"));
		const valid = (item: X509Certificate) => Date.parse(item.validFrom) < Date.now() && Date.parse(item.validTo) > Date.now();
		requireAssembly(server.type === "kubernetes.io/tls" && !cert.ca && signer.ca &&
			cert.checkHost(controlHost, { subject: "never", wildcards: false }) &&
			cert.checkIssued(signer) && cert.verify(signer.publicKey) &&
			cert.checkPrivateKey(key) && valid(cert) && valid(signer), "TLS_INVALID");
	} catch {
		throw new AssemblyError("ACK_4405_PUBLICATION_TLS_INVALID");
	}
}

function includesExpected(actual: unknown, expected: unknown): boolean {
	if (Array.isArray(expected)) return Array.isArray(actual) && actual.length === expected.length &&
		expected.every((value, index) => includesExpected(actual[index], value));
	if (expected !== null && typeof expected === "object")
		return actual !== null && typeof actual === "object" && Object.entries(expected).every(([key, value]) =>
			includesExpected((actual as Resource)[key], value));
	return isDeepStrictEqual(actual, expected);
}

function byName(resources: Resource[], kind: string, name: string) {
	const matches = resources.filter((resource) => resource.kind === kind && resource.metadata.name === name);
	requireAssembly(matches.length === 1, "MANIFEST_INVALID");
	return matches[0]!;
}

function workloadContainer(resource: Resource, name: string) {
	const containerName = name === "enterprise-directory-sync" ? "directory" : name;
	const matches = resource.spec?.template?.spec?.containers?.filter((container: Resource) => container.name === containerName);
	requireAssembly(matches?.length === 1, "WORKLOAD_DRIFT");
	return matches[0] as Resource;
}

function assertWorkloadImages(resources: Resource[], corrected: boolean) {
	for (const [name, component, digest] of workloads) {
		const container = workloadContainer(byName(resources, "Deployment", name), component);
		requireAssembly(container.image === imageMirror + component + "@sha256:" + digest, "IMAGE_SOURCE_MISMATCH");
		if (component !== "platform-worker") continue;
		const values = (key: string) => container.env?.filter((entry: Resource) => entry.name === key).map((entry: Resource) => entry.value);
		requireAssembly(!container.envFrom?.length &&
			isDeepStrictEqual(values("AGENT_INFRA_RUNTIME_IMAGE_REPOSITORY"), [runtimeRepository]) &&
			isDeepStrictEqual(values("AGENT_INFRA_SIG_CORE_SDK_TRIAL_IMAGE"), [originalCodex]) &&
			(!corrected || isDeepStrictEqual(values("AGENT_INFRA_RUNTIME_IMAGE_DIGEST"), [runtimeDigest])), "IMAGE_SOURCE_MISMATCH");
	}
}

function execute(binary: string, args: string[], input?: string, timeout = 50_000) {
	const result = spawnSync(binary, args, {
		input, encoding: "utf8", timeout, maxBuffer: 32 * 1024 * 1024, stdio: ["pipe", "pipe", "pipe"],
	});
	return result;
}

function output(result: ReturnType<typeof execute>, code: string) {
	requireAssembly(result.status === 0, code);
	return result.stdout;
}

async function run(env: NodeJS.ProcessEnv) {
	assertAssemblySource(env);
	const operation = env.ACK_4405_PUBLICATION_COMMAND;
	const approved = env.ACK_4405_PUBLICATION_PLAN ?? "";
	requireAssembly((operation === "apply" ? digestPattern.test(approved) :
		["plan", "status"].includes(operation ?? "") && approved === "") &&
		/^[\w.:-]{1,128}$/u.test(env.KUBERNETES_OIDC_AUDIENCE ?? "") && env.RUNNER_TEMP, "COMMAND_INVALID");
	const directory = mkdtempSync(join(env.RUNNER_TEMP, "ack-4405-publication-"));
	try {
		const kubeconfig = join(directory, "kubeconfig");
		writeFileSync(kubeconfig, oidcKubeconfig(env.KUBERNETES_OIDC_AUDIENCE!,
			fileURLToPath(new URL("github-oidc-credential.ts", import.meta.url)), clusterCa), { mode: 0o600 });
		const scope = ["--kubeconfig", kubeconfig, "-n", namespace];
		const kube = (args: string[]) => execute("kubectl", [...scope, "--request-timeout=30s", ...args]);
		const get = (kind: string, name: string, namespaced = true, missingCode?: string) => {
			const result = kube(["get", kind, name, "-o", "json"]);
			if (missingCode && result.status === 1 && result.stderr.startsWith("Error from server (NotFound):"))
				throw new AssemblyError("ACK_4405_PUBLICATION_" + missingCode);
			const object: Resource = JSON.parse(output(result, "READ_UNAVAILABLE"));
			requireAssembly(object.metadata?.name === name && (!namespaced || object.metadata.namespace === namespace) &&
				object.metadata.uid && object.metadata.resourceVersion && !object.metadata.deletionTimestamp, "TARGET_DRIFT");
			return object;
		};
		const readSupply = () => {
			const settingsSecret = get("secret", assemblySecret, true, "SUPPLY_MISSING");
			const settings = JSON.parse(secretField(settingsSecret, "assembly.json").toString("utf8"));
			requireAssembly(settings.schemaVersion === 1 && settings.release === release && settings.appSource === appSource &&
				settings.baselineRevision === revision && settings.releaseSha256 === originalReleaseHash, "BASELINE_INPUT");
			const cluster = get("namespace", "kube-system", false);
			const installed = get("namespace", namespace, false);
			try {
				assertTarget(settings.target, appSource, cluster, installed);
			} catch {
				throw new AssemblyError("ACK_4405_PUBLICATION_TARGET_MISMATCH");
			}
			const authority = get("secret", authoritySecret, true, "SUPPLY_MISSING");
			const tls = get("secret", tlsSecret, true, "TLS_MISSING");
			const ca = get("configmap", caMap, true, "TLS_MISSING");
			const bytes = secretField(authority, authorityKey);
			const binding = assertPublicationSupply(JSON.parse(bytes.toString("utf8")), settings.target.installationId);
			assertCertificate(tls, ca);
			return { settings, binding, bytes, ca: ca.data["ca.crt"] as string, objects: [settingsSecret, authority, tls, ca] };
		};
		const supply = readSupply();
		const [{ createApiPublicationConfiguration, publicationFetchWithCa }, { createTemplatePublicationServiceTransportV1 }, { TemplatePublicationStatusV1Schema }] =
			await Promise.all([
				import("./chart/files/template-publication.mjs"),
				import("@agent-infra/platform-core"),
				import("@agent-infra/contracts/pilot"),
			]);
		const config = createApiPublicationConfiguration(undefined, async () => supply.bytes);
		await config.serviceAuthentication.currentKey(supply.binding.publicationId).catch(() => {
			throw new AssemblyError("ACK_4405_PUBLICATION_SUPPLY_INVALID");
		});
		if (operation === "status") {
			const send = await publicationFetchWithCa(controlOrigin, supply.ca);
			const transport = createTemplatePublicationServiceTransportV1({
				currentKey: () => config.serviceAuthentication.currentKey(supply.binding.publicationId), fetch: send,
			});
			const response = await transport.request(new Request(
				controlOrigin + "/internal/ops/standard-template-releases/" + supply.binding.publicationId + "/status-automatic",
				{ method: "GET", redirect: "error", signal: AbortSignal.timeout(30_000) },
			)).catch(() => { throw new AssemblyError("ACK_4405_PUBLICATION_STATUS_UNKNOWN"); });
			requireAssembly(response.status === 200,
				response.status === 403 ? "STATUS_FORBIDDEN" : response.status === 404 ? "STATUS_NOT_FOUND" : "STATUS_UNKNOWN");
			const status = TemplatePublicationStatusV1Schema.parse(await response.json());
			requireAssembly(status.publicationId === supply.binding.publicationId, "STATUS_UNKNOWN");
			console.log(JSON.stringify({ publicationId: status.publicationId, status: status.status, counts: status.counts }));
			return;
		}

		const readBaseline = () => {
			const source = get("secret", historyName(revision));
			requireAssembly(source.type === "helm.sh/release.v1" && source.metadata.labels?.status === "deployed" &&
				source.metadata.labels.owner === "helm" && source.metadata.labels.name === release &&
				source.metadata.labels.version === String(revision) &&
				hash(source.data?.release ?? "") === originalReleaseHash, "BASELINE_RELEASE");
			const record = decodeHelmRelease(source.data.release);
			requireAssembly(record.name === release && record.namespace === namespace &&
				record.version === revision && record.info?.status === "deployed", "BASELINE_RELEASE");
			const next = historyName(revision + 1);
			const successor = kube(["get", "secret", next, "-o", "name"]);
			requireAssembly(successor.status === 1 &&
				successor.stderr.trim() === `Error from server (NotFound): secrets "${next}" not found`, "SUCCESSOR_NOT_CONFIRMED_ABSENT");
			const expected = lines(record.manifest);
			assertWorkloadImages(expected, false);
			const worker = workloadContainer(byName(expected, "Deployment", "agent-infra-worker"), "platform-worker");
			worker.env.find((variable: Resource) => variable.name === "AGENT_INFRA_RUNTIME_IMAGE_DIGEST").value = runtimeDigest;
			const live = workloads.map(([name]) => get("deployment", name));
			assertWorkloadImages(live, true);
			for (const current of live) {
				const declared = byName(expected, "Deployment", current.metadata.name);
				requireAssembly(current.metadata.annotations?.["meta.helm.sh/release-name"] === release &&
					current.metadata.annotations?.["meta.helm.sh/release-namespace"] === namespace &&
					includesExpected(current.spec, declared.spec), "WORKLOAD_DRIFT");
			}
			const configurations = expected.filter(configurationResource).map((declared) => {
				const current = get("secret", declared.metadata.name);
				requireAssembly(current.immutable === true && isDeepStrictEqual(current.data, declared.data), "CONFIGURATION_DRIFT");
				return current;
			});
			requireAssembly(configurations.length === 2, "CONFIGURATION_DRIFT");
			const pvcName = supply.settings.pvc?.name;
			requireAssembly(typeof pvcName === "string" && /^[a-z0-9][-a-z0-9.]{0,252}$/u.test(pvcName), "PVC_DRIFT");
			const pvc = get("pvc", pvcName);
			requireAssembly(pvc.metadata.uid === supply.settings.pvc?.uid && pvc.status?.phase === "Bound", "PVC_DRIFT");
			return { record, pvc, objects: [source, ...live, ...configurations, pvc] };
		};

		const baseline = readBaseline();
		const values = JSON.stringify(assemblyValues(baseline.record.config, supply.binding.publicationId));
		const chart = fileURLToPath(new URL("chart", import.meta.url));
		const upgrade = ["upgrade", release, chart, ...scope, "--reset-values", "--no-hooks", "--history-max", "0", "-f", "-", "-o", "json"];
		const prepared = JSON.parse(output(execute("helm", [...upgrade, "--dry-run=server"], values), "PLAN_REJECTED"));
		requireAssembly(prepared.name === release && prepared.namespace === namespace && prepared.version === revision + 1, "BASELINE_RELEASE");
		const changes = validateAssemblyDelta(baseline.record.manifest, prepared.manifest);
		assertWorkloadImages(lines(prepared.manifest), true);
		const stamps = (objects: Resource[]) => objects.map(({ metadata }) => [metadata.name, metadata.uid, metadata.resourceVersion]);
		const before = JSON.stringify([env.GITHUB_SHA, hash(values), renderedHash(prepared.manifest), stamps(supply.objects), stamps(baseline.objects)]);
		const plan = hash(before);
		const summary = { namespace, release, revision, appSource, originalCodex, runtimeDigest,
			executorSource: env.GITHUB_SHA, publicationId: supply.binding.publicationId, publicationIds: {}, changes, plan };
		if (operation === "plan") {
			console.log(JSON.stringify({ ...summary, status: "planned" }));
			return;
		}
		requireAssembly(approved === plan, "PLAN_NOT_APPROVED");
		requireAssembly(isDeepStrictEqual(stamps(readSupply().objects), stamps(supply.objects)) &&
			isDeepStrictEqual(stamps(readBaseline().objects), stamps(baseline.objects)), "PLAN_DRIFT");

		// No retry or automatic rollback after an uncertain Helm response.
		output(execute("helm", [
			...upgrade,
			"--post-renderer", process.execPath,
			"--post-renderer-args", fileURLToPath(import.meta.url),
			"--post-renderer-args", "assert-rendered",
			"--post-renderer-args", renderedHash(prepared.manifest),
		], values, 130_000), "APPLY_UNKNOWN");
		const history = get("secret", historyName(revision + 1));
		const current = decodeHelmRelease(history.data.release);
		requireAssembly(history.metadata.labels?.status === "deployed" &&
			current.version === revision + 1 && current.name === release && current.namespace === namespace &&
			renderedHash(current.manifest) === renderedHash(prepared.manifest) && isDeepStrictEqual(current.config, JSON.parse(values)), "APPLY_UNKNOWN");
		const installed = lines(current.manifest);
		let workerConfiguration: { name: string; sha256: string } | undefined;
		for (const [name] of workloads.slice(0, 3)) {
			output(execute("kubectl", [...scope, "rollout", "status", "deployment/" + name, "--timeout=4m"],
				undefined, 250_000), "ROLLOUT_UNCONFIRMED");
			const live = get("deployment", name);
			requireAssembly(includesExpected(live.spec, byName(installed, "Deployment", name).spec), "ROLLOUT_UNCONFIRMED");
			if (name === "agent-infra-api" || name === "agent-infra-worker") {
				const component = name === "agent-infra-worker" ? "worker" : "api";
				const mount = configurationMount(live.spec.template.spec, component);
				const mounted = get("secret", mount.name);
				requireAssembly(isDeepStrictEqual(mounted.data, byName(installed, "Secret", mount.name).data), "CONFIGURATION_DRIFT");
				if (component === "worker") {
					const bytes = secretField(mounted, "configuration.mjs");
					requireAssembly(bytes.includes(`runtimeDigest!=="${runtimeDigest}"`), "CONFIGURATION_DRIFT");
					workerConfiguration = { name: mount.name, sha256: "sha256:" + hash(bytes) };
				}
			}
		}
		const pvc = get("pvc", baseline.pvc.metadata.name);
		requireAssembly(pvc.metadata.uid === baseline.pvc.metadata.uid && pvc.status?.phase === "Bound", "PVC_DRIFT");
		console.log(JSON.stringify({
			...summary, status: "deployed", observedRevision: current.version,
			releaseSha256: "sha256:" + hash(history.data.release), workerConfiguration,
		}));
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	try {
		if (process.argv[2] === "assert-rendered") {
			const candidate = readFileSync(0, "utf8");
			requireAssembly(renderedHash(candidate) === process.argv[3], "MANIFEST_DRIFT");
			process.stdout.write(candidate);
		} else {
			await run(process.env);
		}
	} catch (cause) {
		// Files, parser errors and subprocess output may contain private material.
		console.error(cause instanceof AssemblyError ? cause.message : "ACK_4405_PUBLICATION_UNAVAILABLE");
		process.exitCode = 1;
	}
}
