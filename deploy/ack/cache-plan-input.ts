import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readlinkSync, realpathSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { parseDocument } from "yaml";
import { prefixPattern } from "../release/image-mirror.ts";
import type { ConsumptionContext } from "./consumption-plan.ts";
import { previewImagePullContext, renderPreviewValues } from "./preview-render-values.ts";
import { isPreviewSlot, matchesInstalledPreviewSlot, previewNamespace } from "./preview-slot.ts";
import { privateBytesSync } from "./private-input.ts";
import { loadProductionEvaluationInstaller, type CachePlanInstaller } from "./runners/production-installer-source.ts";

const repository = "AgoraIO-Extensions/agent-infra";
const publishedPrefix = `ghcr.io/${repository.toLowerCase()}`;
export const contentHash = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const shaPattern = /^[a-f0-9]{40}$/u;
const families = { platform: "platform-amd64", templates: "templates-amd64", runtime: "runtime-host" } as const;

type Image = { repository: string; digest: string };
type Manifest = { schemaVersion: number; commitSha: string; platform: string; images: Record<string, Image> };
type Source = { repository: string; sha: string; releaseRun: number; attempt: number; previewSlot?: string };
type Release = { source: Source; manifests: Record<(typeof families)[keyof typeof families], Manifest> };
type Lane = {
	environment?: string; namespace: string; release: string; helmHistoryNamespace?: string;
	cluster?: { kubeSystemUid?: string }; productionHosts?: string[];
	source?: Source; images?: { pullPrefix?: string };
	standardTemplateRegistry?: { endpoint?: string; imageReferencePrefix?: string };
};
type Installation = { namespaceUid: string; installationId: string };

export function check(value: unknown, code: string): asserts value {
	if (!value) throw new Error(code);
}

function git(root: string, ...args: string[]) {
	const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")));
	return execFileSync("git", ["--no-optional-locks", "--no-replace-objects", "--literal-pathspecs", "-C", root, ...args], {
		env, stdio: ["ignore", "pipe", "pipe"], timeout: 30_000, maxBuffer: 16 * 1024 * 1024,
	});
}

const blobId = (bytes: Buffer) => createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");

function sourceFiles(root: string, head: string, area: string) {
	const result = new Map<string, { mode: string; hash: string }>();
	for (const line of git(root, "ls-tree", "-rz", head, "--", area).toString("utf8").split("\0").filter(Boolean)) {
		const entry = /^(100644|100755|120000) blob ([a-f0-9]{40})\t([^\0]+)$/u.exec(line);
		check(entry, "CACHE_CONFIGURATION_NOT_FROZEN");
		const [, mode, hash, path] = entry;
		check(mode && hash && path, "CACHE_CONFIGURATION_NOT_FROZEN");
		result.set(path, { mode, hash });
	}
	return result;
}

function checkedJson<T>(value: string | Buffer): T {
	const text = typeof value === "string" ? value : value.toString("utf8");
	const parsed = parseDocument(text, { uniqueKeys: true });
	check(!parsed.errors.length, "CACHE_INPUT_INVALID");
	return JSON.parse(text) as T;
}

function outside(root: string, path: string) {
	return path !== root && !path.startsWith(root + sep);
}

/** The only admissible deployment edit is p1's canonical namespace UID registration. */
function frozenDeployment(root: string, environment: string, commit: string) {
	const project = git(root, "rev-parse", "--show-toplevel").toString().trim();
	const area = relative(project, root) || ".";
	const path = (...parts: string[]) => join(area, ...parts);
	const registration = path(".secrets", environment, "material", "installation.json");
	const entries = sourceFiles(project, commit, area);
	check(entries.has(registration), "CACHE_CONFIGURATION_NOT_FROZEN");
	const requireUnchanged = () => {
		check(realpathSync(root) === root && git(root, "rev-parse", "HEAD").toString().trim() === commit, "CACHE_CONFIGURATION_CHANGED");
		git(project, "merge-base", "--is-ancestor", commit, "refs/remotes/origin/main");
		const dirty = git(project, "status", "--porcelain=v2", "-z", "--untracked-files=all", "--ignored", "--", area).toString();
		const edit = /^1 \.M N\.\.\. (100644|100755) \1 \1 ([a-f0-9]{40}) \2 ([^\0]+)\0$/u.exec(dirty);
		check(!dirty || (environment === "p1" && edit?.[3] === registration), "CACHE_CONFIGURATION_NOT_FROZEN");
		for (const [name, { hash, mode }] of entries) {
			const file = join(project, name);
			const stat = lstatSync(file);
			if (mode === "120000") {
				check(name !== registration && stat.isSymbolicLink() && !outside(root, realpathSync(file)) &&
					blobId(readlinkSync(file, { encoding: "buffer" })) === hash, "CACHE_CONFIGURATION_NOT_FROZEN");
				continue;
			}
			check(stat.isFile() && realpathSync(file) === file && (stat.mode & 0o100 ? mode === "100755" : mode === "100644"),
				"CACHE_CONFIGURATION_NOT_FROZEN");
			const bytes = readFileSync(file);
			if (name === registration && edit) {
				const committed = checkedJson<Partial<Installation>>(git(project, "cat-file", "blob", hash));
				const selected = checkedJson<Installation>(bytes);
				check(!Object.hasOwn(committed, "namespaceUid") && typeof selected.namespaceUid === "string" &&
					bytes.equals(Buffer.from(JSON.stringify({ ...committed, namespaceUid: selected.namespaceUid }, null, 2) + "\n")),
					"CACHE_CONFIGURATION_NOT_FROZEN");
			} else {
				check(blobId(bytes) === hash, "CACHE_CONFIGURATION_NOT_FROZEN");
			}
		}
	};
	requireUnchanged();
	const read = (name: string) => {
		const file = join(root, name);
		const entry = entries.get(path(name));
		check(entry, "CACHE_CONFIGURATION_NOT_FROZEN");
		const bytes = readFileSync(file);
		if (path(name) !== registration) {
			const target = entry.mode === "120000" ? entries.get(relative(project, realpathSync(file))) : entry;
			check(target && target.mode !== "120000" && blobId(bytes) === target.hash, "CACHE_CONFIGURATION_NOT_FROZEN");
		}
		return bytes;
	};
	const registrationPath = join(".secrets", environment, "material", "installation.json");
	const registrationBytes = read(registrationPath);
	const registrationHash = contentHash(registrationBytes);
	const installed = checkedJson<Installation>(registrationBytes);
	check([installed.namespaceUid, installed.installationId].every(value => typeof value === "string" && !!value.trim()),
		"CACHE_CONFIGURATION_NOT_FROZEN");
	return { project, installed, read, requireUnchanged: () => {
		requireUnchanged();
		check(contentHash(read(registrationPath)) === registrationHash,
			"CACHE_CONFIGURATION_CHANGED");
	} };
}

function releaseInputs(read: (name: string) => Buffer, source: Source | undefined, file: string | undefined) {
	let releasePath: string | undefined;
	let bytes: Buffer | undefined;
	if (file !== undefined) {
		check(isAbsolute(file) && realpathSync(file) === file, "CACHE_RELEASE_PROVENANCE_MISMATCH");
		releasePath = file;
		bytes = privateBytesSync(releasePath);
	}
	let release: Release;
	if (bytes) {
		release = checkedJson<Release>(bytes);
	} else {
		const locked = checkedJson<{ upstream: { sourceSha: string; repository: string; releaseRun: number; attempt: number } }>(read("source.lock.json")).upstream;
		check(source && locked?.sourceSha === source.sha && locked.repository === source.repository &&
			locked.releaseRun === source.releaseRun && locked.attempt === source.attempt, "CACHE_RELEASE_PROVENANCE_MISMATCH");
		const manifests = Object.fromEntries(Object.values(families).map(name => [name, checkedJson<Manifest>(read(`releases/${name}.json`))]));
		release = { source, manifests: manifests as Release["manifests"] };
	}
	const identity = release?.source;
	check(identity?.repository === repository && typeof identity.sha === "string" && shaPattern.test(identity.sha) &&
		[identity.releaseRun, identity.attempt].every(value => Number.isSafeInteger(value) && value > 0),
		"CACHE_RELEASE_PROVENANCE_MISMATCH");
	for (const name of Object.values(families)) {
		const manifest = release.manifests?.[name];
		check(manifest?.schemaVersion === 1 && manifest.commitSha === identity.sha && manifest.platform === "linux/amd64" &&
			manifest.images && typeof manifest.images === "object" && !Array.isArray(manifest.images),
			"CACHE_RELEASE_PROVENANCE_MISMATCH");
		for (const image of Object.values(manifest.images)) {
			check(typeof image?.repository === "string" && image.repository.startsWith(publishedPrefix + "/") &&
				/^[a-z0-9][a-z0-9._/-]*$/u.test(image.repository.slice(publishedPrefix.length + 1)) &&
				typeof image.digest === "string" && /^sha256:[a-f0-9]{64}$/u.test(image.digest),
				"CACHE_RELEASE_PROVENANCE_MISMATCH");
		}
	}
	return { release, releaseBytes: bytes, requireUnchanged: () => {
		if (releasePath && bytes) check(realpathSync(releasePath) === releasePath && privateBytesSync(releasePath).equals(bytes), "CACHE_RELEASE_CHANGED");
	} };
}

export async function cachePlanInputs(root: string, environment: string, commit: string, kubeconfig: string, env: NodeJS.ProcessEnv) {
	const frozen = frozenDeployment(root, environment, commit);
	const lane = checkedJson<Lane>(frozen.read(`environments/${environment}/lane.json`));
	const preview = isPreviewSlot(environment);
	const history = preview ? lane.helmHistoryNamespace ?? lane.namespace :
		env.AGENT_INFRA_HELM_HISTORY_NAMESPACE ?? lane.helmHistoryNamespace ?? lane.namespace;
	const clusterUid = lane.cluster?.kubeSystemUid;
	check((lane.environment === environment || (lane.environment === undefined && (environment === "prod" || environment === "p1"))) &&
		lane.release === "agent-infra" && typeof clusterUid === "string" && !!clusterUid.trim() &&
		(preview ? lane.namespace === previewNamespace(environment) && history === lane.namespace :
			lane.namespace === "agent-infra" && [lane.namespace, "agent-infra-helm-history"].includes(history)),
		"CACHE_TARGET_MISMATCH");
	const selected = releaseInputs(frozen.read, lane.source, env.AGENT_INFRA_RELEASE_FILE);
	const { release } = selected;
	check(preview ? matchesInstalledPreviewSlot(release.source.previewSlot, environment) :
		release.source.previewSlot === undefined, "CACHE_RELEASE_PROVENANCE_MISMATCH");
	const slot = preview ? { laneRoot: root, id: environment, kubeconfig } : undefined;
	const prefix = slot ? (await previewImagePullContext(slot, release)).prefix : lane.images?.pullPrefix ?? publishedPrefix;
	check(prefixPattern.test(prefix), "CACHE_RELEASE_PROVENANCE_MISMATCH");
	const mapped = (key: keyof typeof families) => {
		const manifest = release.manifests[families[key]];
		return { ...manifest, images: Object.fromEntries(Object.entries(manifest.images).map(([name, image]) =>
			[name, { ...image, repository: prefix + image.repository.slice(publishedPrefix.length) }])) };
	};
	const publication: ConsumptionContext["publication"] = {
		repository, runId: release.source.releaseRun, attempt: release.source.attempt,
	};
	const layers = [`values-${environment}.yaml`, `values-generic-chart-${environment}.yaml`].map(name => {
		const bytes = frozen.read(name);
		check(!parseDocument(bytes.toString("utf8"), { uniqueKeys: true }).errors.length, "CACHE_VALUES_INVALID");
		return bytes;
	});
	let hosts = lane.productionHosts;
	let certificate: Buffer | undefined;
	if (slot) {
		certificate = frozen.read(`environments/${environment}/certificate.json`);
		const overlay = checkedJson<{ ingress?: { host?: string }; publicOrigin?: string; certificates?: Array<{ dnsNames?: string[] }> }>(certificate);
		const host = overlay.ingress?.host;
		check(typeof host === "string" && overlay.publicOrigin === "https://" + host &&
			overlay.certificates?.length === 1 && overlay.certificates[0]?.dnsNames?.length === 1 &&
			overlay.certificates[0].dnsNames?.[0] === host && !lane.productionHosts?.includes(host), "CACHE_HOST_MISMATCH");
		hosts = [host];
	}
	check(hosts?.length && hosts.every(host => typeof host === "string"), "CACHE_HOST_MISMATCH");
	return { ...selected, ...frozen.installed, deploymentCheckout: frozen.project, clusterUid, namespace: lane.namespace, history, name: lane.release, publication,
		manifests: { platform: mapped("platform"), templates: mapped("templates"), runtime: mapped("runtime") }, slot, layers, hosts, certificate,
		legacyRegistry: lane.standardTemplateRegistry,
		requireUnchanged: () => { frozen.requireUnchanged(); selected.requireUnchanged(); } };
}

function checkChart(chart: string, toolSha: string) {
	const root = resolve(chart, "../../..");
	const area = "deploy/ack/chart";
	check(realpathSync(chart) === chart && chart === join(root, area) &&
		git(root, "rev-parse", "HEAD").toString().trim() === toolSha &&
		!git(root, "ls-files", "--others", "--", area).length, "CACHE_PRODUCER_SOURCE_INVALID");
	const entries = sourceFiles(root, toolSha, area);
	check(entries.has(area + "/Chart.yaml"), "CACHE_PRODUCER_SOURCE_INVALID");
	for (const [name, { hash, mode }] of entries) {
		const file = join(root, name);
		check(mode !== "120000" && realpathSync(file) === file && lstatSync(file).isFile() &&
			blobId(readFileSync(file)) === hash, "CACHE_PRODUCER_SOURCE_INVALID");
	}
}

export async function renderCacheInputs(
	root: string,
	environment: string,
	inputs: Awaited<ReturnType<typeof cachePlanInputs>>,
	temporary: string,
	env: NodeJS.ProcessEnv,
) {
	const chart = realpathSync(env.AGENT_INFRA_CHART_DIR ?? "");
	const toolSha = (environment === "prod" ? env.AGENT_INFRA_PRODUCTION_EXECUTOR_SHA : env.GITHUB_SHA) ?? "";
	let renderChart = chart;
	let installer: CachePlanInstaller | undefined;
	let releaseCopy: { path: string; bytes: Buffer } | undefined;
	const requireUnchanged = () => {
		inputs.requireUnchanged();
		if (releaseCopy) {
			const { path, bytes } = releaseCopy;
			const stat = lstatSync(path, { throwIfNoEntry: false });
			check(stat?.isFile() && realpathSync(path) === path && (stat.mode & 0o777) === 0o600 &&
				stat.size === bytes.length && readFileSync(path).equals(bytes), "CACHE_RELEASE_CHANGED");
		}
		if (installer) installer.requireUnchanged();
		else if (environment !== "prod") checkChart(chart, toolSha);
	};
	requireUnchanged();
	let generated: string;
	if (environment === "prod") {
		// releaseInputs verifies the explicit bytes or the same frozen lane, lock and manifests.
		const path = join(temporary, "publication.json");
		const bytes = inputs.releaseBytes ?? Buffer.from(JSON.stringify(inputs.release));
		writeFileSync(path, bytes, { mode: 0o600, flag: "wx" });
		releaseCopy = { path, bytes };
		const loaded = await loadProductionEvaluationInstaller(temporary, {
			cachePlan: true, env: { ...env, AGENT_INFRA_RELEASE_FILE: path },
		});
		installer = loaded.installer;
		renderChart = installer.chart;
		requireUnchanged();
		({ json: generated } = await installer.renderSelectedValues(root, {
			environment: "prod", publishedPrefix, legacyRegistry: inputs.legacyRegistry,
		}));
	} else {
		check(inputs.slot, "CACHE_TARGET_MISMATCH");
		const values = await renderPreviewValues(inputs.slot, inputs.release, { expectedUid: inputs.namespaceUid });
		generated = `${JSON.stringify(values.values)}\n`;
	}
	requireUnchanged();
	if (inputs.history !== inputs.namespace) {
		const schema = checkedJson<{ properties?: { workloadNamespace?: { type?: string } } }>(readFileSync(join(renderChart, "values.schema.json")));
		check(schema.properties?.workloadNamespace?.type === "string", "CACHE_CHART_WORKLOAD_NAMESPACE_UNSUPPORTED");
	}
	const valueLayers = [...inputs.layers, Buffer.from(generated), ...(inputs.certificate ? [inputs.certificate] : [])];
	// Only chart configurations that explicitly use an external Worker Secret support legacy generated values.
	let enabled: unknown;
	let externalName: unknown;
	const settings = [readFileSync(join(renderChart, "values.yaml")), ...valueLayers];
	for (const bytes of settings) {
		const document = parseDocument(bytes.toString("utf8"), { version: "1.1", merge: true, uniqueKeys: true });
		check(!document.errors.length, "CACHE_VALUES_INVALID");
		const values = document.toJS({ maxAliasCount: 100 });
		if (values && Object.hasOwn(values, "configuration")) {
			if (values.configuration === null || typeof values.configuration !== "object") enabled = undefined;
			else if (Object.hasOwn(values.configuration, "enabled")) enabled = values.configuration.enabled;
		}
		if (values && Object.hasOwn(values, "secrets")) {
			if (values.secrets === null || typeof values.secrets !== "object") externalName = undefined;
			else if (Object.hasOwn(values.secrets, "workerConfiguration")) externalName = values.secrets.workerConfiguration;
		}
	}
	let legacyConfiguration: { name: string; data: unknown } | undefined;
	if (enabled === false && typeof externalName === "string") {
		const data = checkedJson<{ configuration?: { worker?: Record<string, unknown> } }>(generated).configuration?.worker;
		// The frozen legacy release never installed the App companion in the external Secret.
		// Keep the generated Helm layer intact. The fallback applies only without a companion mount.
		if (environment === "prod" && inputs.releaseBytes === undefined && data)
			delete data["template-publication.mjs"];
		legacyConfiguration = { name: externalName, data };
	}
	const layers = valueLayers.flatMap((bytes, i) => {
		const path = join(temporary, `values-${i}.yaml`);
		writeFileSync(path, bytes, { mode: 0o600, flag: "wx" });
		return ["-f", path];
	});
	if (inputs.history !== inputs.namespace) layers.push("--set-string", `workloadNamespace=${inputs.namespace}`);
	return { renderChart, layers, generated, installer, legacyConfiguration, requireUnchanged };
}
