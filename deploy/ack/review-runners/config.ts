import { isIPv4 } from "node:net";
import { imageByDigest } from "../runners/scale-set-contract.ts";

const dnsLabel = /^[a-z][a-z0-9-]*[a-z0-9]$/u;
const nonPublic = [
	"0.0.0.0/8",
	"10.0.0.0/8",
	"100.64.0.0/10",
	"127.0.0.0/8",
	"169.254.0.0/16",
	"172.16.0.0/12",
	"192.0.0.0/24",
	"192.0.2.0/24",
	"192.88.99.0/24",
	"192.168.0.0/16",
	"198.18.0.0/15",
	"198.51.100.0/24",
	"203.0.113.0/24",
	"224.0.0.0/3",
];

function record(value: unknown): Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		throw new Error("expected a review runner input object");
	}
	return value as Record<string, unknown>;
}

function label(value: unknown, field: string, length = 63): string {
	if (
		typeof value !== "string" ||
		value.length > length ||
		!dnsLabel.test(value)
	) {
		throw new Error(`invalid DNS label for ${field}`);
	}
	return value;
}

function digestImage(value: unknown, field: string): string {
	if (typeof value !== "string" || !imageByDigest.test(value)) {
		throw new Error(`provide a digest-pinned ${field}`);
	}
	return value;
}

function jobImageRegistryHost(value: unknown): string | undefined {
	if (value === undefined) return undefined;
	if (typeof value === "string" && value.length <= 253) {
		const labels = value.split(".");
		if (
			labels.length > 1 &&
			/^[a-z]/u.test(labels[labels.length - 1] ?? "") &&
			labels.every((part) =>
				/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(part),
			)
		) {
			return value;
		}
	}
	throw new Error("invalid DNS host for jobImageRegistryHost");
}

export type CacheKind = "job" | "action";
export type CacheReference = { name: string; uid: string; id: string };

export type ReviewCacheSelection = {
	schemaVersion: 1;
	kind: "ack-review-cache-selection";
	name: string;
	generation: number;
	selectedAt: string;
	caches: Record<CacheKind, CacheReference>;
};

function cacheReferences(
	value: unknown,
	pool: string,
): Partial<Record<CacheKind, CacheReference>> {
	if (value === undefined) return {};
	const references = record(value);
	if (
		!Object.keys(references).length ||
		Object.keys(references).some((key) => key !== "job" && key !== "action")
	) {
		throw new Error("provide only job or action review image cache references");
	}
	const result: Partial<Record<CacheKind, CacheReference>> = {};
	for (const kind of ["job", "action"] as const) {
		if (!Object.hasOwn(references, kind)) continue;
		const ref = record(references[kind]);
		const name = label(ref.name, "image cache name");
		if (
			Object.keys(ref).length !== 3 ||
			!name.startsWith(`${pool}-${kind}-`) ||
			typeof ref.uid !== "string" ||
			!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u.test(ref.uid) ||
			typeof ref.id !== "string" ||
			!/^imc-[a-z0-9]{1,64}$/u.test(ref.id)
		) {
			throw new Error("invalid dedicated review image cache reference");
		}
		result[kind] = { name, uid: ref.uid, id: ref.id };
	}
	if (
		result.job &&
		result.action &&
		(result.job.id === result.action.id || result.job.uid === result.action.uid)
	) {
		throw new Error("review job and action require distinct image caches");
	}
	return result;
}

function selectionTimestamp(value: unknown): value is string {
	return typeof value === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/u.test(value) && Number.isFinite(Date.parse(value));
}

export function reviewCacheSelection(value: unknown, pool: string): ReviewCacheSelection {
	const item = record(value);
	if (
		Object.keys(item).some((key) => !["schemaVersion", "kind", "name", "generation", "selectedAt", "caches"].includes(key)) ||
		item.schemaVersion !== 1 ||
		item.kind !== "ack-review-cache-selection" ||
		item.name !== pool ||
		!Number.isInteger(item.generation) ||
		(item.generation as number) < 1 ||
		!selectionTimestamp(item.selectedAt)
	) {
		throw new Error("invalid review cache selection");
	}
	const caches = cacheReferences(item.caches, pool);
	if (!caches.job || !caches.action) throw new Error("review cache selection requires job and action caches");
	return {
		schemaVersion: 1,
		kind: "ack-review-cache-selection",
		name: pool,
		generation: item.generation as number,
		selectedAt: item.selectedAt as string,
		caches: { job: caches.job, action: caches.action },
	};
}

export function applyReviewCacheSelection(config: ReviewRunnerConfig, value: unknown): ReviewRunnerConfig {
	const selection = reviewCacheSelection(value, config.name);
	return { ...config, jobImageCaches: selection.caches };
}

function ipv4Number(address: string): number {
	return address
		.split(".")
		.reduce((acc, octet) => acc * 256 + Number(octet), 0);
}

function cidrRange(cidr: string): readonly [number, number] {
	const [address, prefix, extra] = cidr.split("/");
	if (
		!isIPv4(address ?? "") ||
		!/^(?:[0-9]|[12][0-9]|3[0-2])$/u.test(prefix ?? "") ||
		extra !== undefined
	) {
		throw new Error("provide canonical IPv4 CIDRs");
	}
	const start = ipv4Number(address as string);
	const size = 2 ** (32 - Number(prefix));
	if (start % size !== 0) throw new Error("provide canonical IPv4 CIDRs");
	return [start, start + size - 1];
}

function cidrs(value: unknown, field: string): string[] {
	if (
		!Array.isArray(value) ||
		!value.length ||
		value.some((cidr) => typeof cidr !== "string")
	) {
		throw new Error(`provide IPv4 CIDRs for ${field}`);
	}
	for (const cidr of value) cidrRange(cidr);
	return value;
}

function publicCidrs(
	value: unknown,
	field: string,
	blocked: string[],
): string[] {
	const exclusions = blocked.map(cidrRange);
	return cidrs(value, field).map((cidr) => {
		const [first, last] = cidrRange(cidr);
		if (exclusions.some(([start, end]) => first <= end && start <= last)) {
			throw new Error(
				`${field} overlaps a non-public, private or Kubernetes API range`,
			);
		}
		return cidr;
	});
}

function apiEndpoints(value: unknown): { address: string; port: number }[] {
	if (!Array.isArray(value) || !value.length)
		throw new Error("provide Kubernetes API endpoints");
	return value.map((item) => {
		const endpoint = record(item);
		const { address, port } = endpoint;
		if (
			Object.keys(endpoint).length !== 2 ||
			typeof address !== "string" ||
			!isIPv4(address) ||
			(port !== 443 && port !== 6443)
		) {
			throw new Error(
				"provide an IPv4 Kubernetes API address and port 443 or 6443",
			);
		}
		return { address, port };
	});
}

export function reviewRunnerConfig(input: unknown) {
	const values = record(input);
	const fields = [
		"name",
		"githubOrganization",
		"registrationSecretName",
		"controllerImage",
		"runnerImage",
		"dnsNamespace",
		"dnsPodLabel",
		"apiEndpoints",
		"privateCidrs",
		"registrationHttpsCidrs",
		"jobHttpsCidrs",
		"jobDnsAddresses",
		"jobImageRegistryHost",
		"jobImageCaches",
	];
	if (Object.keys(values).some((key) => !fields.includes(key))) {
		throw new Error("unknown review runner input");
	}
	const name = label(values.name, "name", 30);
	if (!name.endsWith("-review"))
		throw new Error(
			"name the dedicated group and scale set with a -review suffix",
		);
	const registration = `${name}-registration`;
	const jobs = `${name}-jobs`;
	const dnsNamespace = label(values.dnsNamespace, "dnsNamespace");
	if (dnsNamespace === jobs || dnsNamespace === registration) {
		throw new Error("DNS must run outside the review namespaces");
	}
	const clusterApi = apiEndpoints(values.apiEndpoints);
	const blocked = [
		...nonPublic,
		...cidrs(values.privateCidrs, "privateCidrs"),
		...clusterApi.map(({ address }) => `${address}/32`),
	];
	const dns = values.jobDnsAddresses;
	if (
		!Array.isArray(dns) ||
		!dns.length ||
		dns.length > 3 ||
		dns.some((address) => typeof address !== "string" || !isIPv4(address))
	) {
		throw new Error("provide one to three IPv4 jobDnsAddresses");
	}
	publicCidrs(
		dns.map((address) => `${address}/32`),
		"jobDnsAddresses",
		blocked,
	);
	return {
		jobDnsAddresses: dns as string[],
		jobImageRegistryHost: jobImageRegistryHost(values.jobImageRegistryHost),
		jobImageCaches: cacheReferences(values.jobImageCaches, name),
		name,
		registration,
		jobs,
		clusterApi,
		dnsNamespace,
		githubOrganization: label(
			values.githubOrganization,
			"githubOrganization",
			39,
		),
		registrationSecretName: label(
			values.registrationSecretName,
			"registrationSecretName",
		),
		controllerImage: digestImage(values.controllerImage, "controllerImage"),
		runnerImage: digestImage(values.runnerImage, "runnerImage"),
		dnsPodLabel: label(values.dnsPodLabel, "dnsPodLabel"),
		registrationHttpsCidrs: publicCidrs(
			values.registrationHttpsCidrs,
			"registrationHttpsCidrs",
			blocked,
		),
		jobHttpsCidrs: publicCidrs(values.jobHttpsCidrs, "jobHttpsCidrs", blocked),
	};
}

export type ReviewRunnerConfig = ReturnType<typeof reviewRunnerConfig>;
