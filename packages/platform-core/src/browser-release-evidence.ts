import { isDeepStrictEqual } from "node:util";

export const browserConformanceTemplates = Object.freeze([
	"codex",
	"claude",
	"opencode",
	"pi",
] as const);

export const browserConformanceChecks = Object.freeze([
	"navigation",
	"observation",
	"interaction",
	"approval",
	"files",
	"handoff",
	"isolation",
	"recovery",
	"securityNegative",
] as const);

type Template = (typeof browserConformanceTemplates)[number];
type Check = (typeof browserConformanceChecks)[number];
type Fields = Record<string, unknown>;
type Unavailable = {
	status: "missing" | "mismatch" | "failed" | "blocked" | "unknown";
	check?: Check;
};
type Versions = {
	chromiumVersion: string;
	playwrightVersion: string;
	capabilityRevision: number;
};
type TemplateConformance =
	| ({ status: "passed"; imageDigest: string } & Versions)
	| {
			status: "failed" | "blocked" | "unknown";
			imageDigest: string;
			check?: Check;
	  }
	| { status: "missing" | "mismatch"; check?: Check };

const digestPattern = /^sha256:[0-9a-f]{64}$/u;
const hashPattern = /^[0-9a-f]{64}$/u;
const commitPattern = /^[0-9a-f]{40}$/u;
const versionPattern = /^[0-9]{1,6}(?:\.[0-9]{1,6}){2,3}$/u;

function matches(pattern: RegExp, value: unknown): value is string {
	return typeof value === "string" && pattern.test(value);
}

function positiveInteger(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function record(value: unknown): Fields | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Fields)
		: undefined;
}

function knownTemplate(value: unknown): value is Template {
	return browserConformanceTemplates.some((name) => name === value);
}

function hasUnexpectedField(
	value: Fields,
	allowed: readonly string[],
): boolean {
	return Object.keys(value).some((key) => !allowed.includes(key));
}

/** Extract the template publication from the independently sourced Helm deploymentRelease. */
export function browserConformanceRelease(
	deploymentRelease: unknown,
	commit: unknown,
) {
	const published = record(deploymentRelease);
	const source = record(published?.source);
	const version = published?.version;
	if (
		source?.repository !== "AgoraIO-Extensions/agent-infra" ||
		!matches(commitPattern, source.sha) ||
		source.sha !== commit ||
		!positiveInteger(source.releaseRun) ||
		!positiveInteger(source.attempt) ||
		(version !== undefined &&
			!matches(/^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u, version))
	)
		throw new Error("release:source");
	const manifest = record(record(published?.manifests)?.["templates-amd64"]);
	if (
		manifest?.schemaVersion !== 1 ||
		manifest.platform !== "linux/amd64" ||
		manifest.commitSha !== commit
	)
		throw new Error("release:template-manifest");
	const images = record(manifest.images);
	if (!images || hasUnexpectedField(images, browserConformanceTemplates))
		throw new Error("release:templates");
	const imageDigests = {} as Record<Template, string>;
	for (const template of browserConformanceTemplates) {
		const image = record(images[template]);
		if (
			image?.repository !==
				`ghcr.io/agoraio-extensions/agent-infra/agent-runtime-${template}` ||
			!matches(digestPattern, image.digest)
		)
			throw new Error(`release:${template}-image`);
		imageDigests[template] = image.digest;
	}
	return {
		release: {
			...(version !== undefined && { version }),
			source: {
				repository: source.repository,
				sha: source.sha,
				releaseRun: source.releaseRun,
				attempt: source.attempt,
			},
		},
		imageDigests,
	};
}

type ReceiptHeader = {
	input: Fields;
	expected?: ReturnType<typeof browserConformanceRelease>;
	deployment?: Fields;
	versions?: Versions;
	reasons: string[];
};

export function readBrowserConformanceHeader(
	value: unknown,
	releaseInput: readonly unknown[],
): ReceiptHeader | string {
	const input = record(value);
	if (!input) return "receipt:shape";
	const reasons: string[] = [];
	if (
		hasUnexpectedField(input, [
			"schemaVersion",
			"classification",
			"commit",
			"deployment",
			"templates",
		])
	)
		reasons.push("receipt:unbounded-field");
	const isRelease = input.schemaVersion === 2;
	let expected: ReceiptHeader["expected"];
	if (isRelease) {
		if (releaseInput.length !== 1) return "release:source";
		try {
			expected = browserConformanceRelease(releaseInput[0], input.commit);
		} catch (error) {
			return error instanceof Error ? error.message : "release:source";
		}
	} else if (input.schemaVersion !== 1 || releaseInput.length > 0) {
		// An explicitly supplied undefined is a failed release lookup. V1 history uses one argument.
		reasons.push("receipt:schema-version");
	}
	if (input.classification !== "browser-m1-conformance")
		reasons.push("receipt:classification");
	if (!matches(commitPattern, input.commit)) reasons.push("receipt:commit");

	const deployment = record(input.deployment);
	let versions: Versions | undefined;
	if (!deployment) reasons.push("deployment:missing");
	else {
		if (
			hasUnexpectedField(deployment, [
				...(isRelease ? ["imageDigests", "release"] : ["imageDigest"]),
				"chromiumVersion",
				"playwrightVersion",
				"capabilityRevision",
			])
		)
			reasons.push("deployment:unbounded-field");
		if (expected) {
			if (!isDeepStrictEqual(deployment.release, expected.release))
				reasons.push("deployment:release-drift");
			if (!isDeepStrictEqual(deployment.imageDigests, expected.imageDigests))
				reasons.push("deployment:image-digests-drift");
		} else if (!matches(digestPattern, deployment.imageDigest))
			reasons.push("deployment:image-digest");

		const { chromiumVersion, playwrightVersion, capabilityRevision } =
			deployment;
		const validChromium = matches(versionPattern, chromiumVersion);
		const validPlaywright = matches(versionPattern, playwrightVersion);
		const validRevision = positiveInteger(capabilityRevision);
		if (!validChromium) reasons.push("deployment:chromium-version");
		if (!validPlaywright) reasons.push("deployment:playwright-version");
		if (!validRevision) reasons.push("deployment:capability-revision");
		if (validChromium && validPlaywright && validRevision)
			versions = { chromiumVersion, playwrightVersion, capabilityRevision };
	}
	return { input, expected, deployment, versions, reasons };
}

export function readBrowserConformanceRow(
	row: Fields,
	path: string,
	header: ReceiptHeader,
) {
	const { expected, deployment } = header;
	const reasons: string[] = [];
	const evidence: Record<string, string> = {};
	let failure: Unavailable | undefined;
	function reject(
		detail: string,
		status: Unavailable["status"] = "mismatch",
		check?: Check,
	) {
		reasons.push(`${path}${check ? `.${check}` : ""}:${detail}`);
		if (
			!failure ||
			(failure.status === "missing" && status !== "missing") ||
			(failure.status !== "mismatch" && status === "mismatch")
		)
			failure = check ? { status, check } : { status };
	}
	for (const field of ["agentHash", "sessionHash", "executionHash"]) {
		if (!matches(hashPattern, row[field])) reject(field);
	}
	if (deployment) {
		const imageDigest =
			expected && knownTemplate(row.template)
				? expected.imageDigests[row.template]
				: deployment.imageDigest;
		if (row.imageDigest !== imageDigest) reject("image-digest-drift");
		if (expected && !isDeepStrictEqual(row.release, expected.release))
			reject("release-drift");
		if (row.chromiumVersion !== deployment.chromiumVersion)
			reject("chromium-drift");
		if (row.playwrightVersion !== deployment.playwrightVersion)
			reject("playwright-drift");
		if (row.capabilityRevision !== deployment.capabilityRevision)
			reject("capability-drift");
	}
	const checks = record(row.checks);
	const passedChecks: Partial<Record<Check, string>> = {};
	if (!checks) {
		if (Object.hasOwn(row, "checks")) reject("invalid-checks");
		else reject("checks-missing", "missing");
	} else {
		for (const check of browserConformanceChecks) {
			const entry = record(checks[check]);
			if (!entry) {
				if (Object.hasOwn(checks, check))
					reject("invalid-entry", "mismatch", check);
				else reject("missing", "missing", check);
				continue;
			}
			const { status, evidenceHash } = entry;
			if (status === "failed" || status === "blocked" || status === "unknown")
				reject(status, status, check);
			else if (status !== "passed") reject("invalid-status", "mismatch", check);
			if (!matches(hashPattern, evidenceHash))
				reject("evidence-hash", "mismatch", check);
			else if (status === "passed") passedChecks[check] = evidenceHash;
			else evidence[`${path}.${check}`] = evidenceHash;
			if (hasUnexpectedField(entry, ["status", "evidenceHash"]))
				reject("unbounded-field", "mismatch", check);
		}
		if (hasUnexpectedField(checks, browserConformanceChecks))
			reject("unknown-check");
	}
	if (
		hasUnexpectedField(row, [
			"template",
			"agentHash",
			"sessionHash",
			"executionHash",
			"imageDigest",
			...(expected ? ["release"] : []),
			"chromiumVersion",
			"playwrightVersion",
			"capabilityRevision",
			"checks",
		])
	)
		reject("unbounded-field");
	return { reasons, evidence, passedChecks, failure };
}

/** Read one complete journey without granting acceptance to its siblings or the release matrix. */
export function readBrowserTemplateConformanceV2(
	receipt: unknown,
	deploymentRelease: unknown,
	template: Template,
): TemplateConformance {
	if (receipt === null || receipt === undefined) return { status: "missing" };
	const header = readBrowserConformanceHeader(receipt, [deploymentRelease]);
	if (
		typeof header === "string" ||
		header.reasons.length ||
		!header.expected ||
		!header.versions
	)
		return { status: "mismatch" };
	const rows = header.input.templates;
	if (
		!Array.isArray(rows) ||
		rows.length > browserConformanceTemplates.length ||
		!knownTemplate(template)
	)
		return { status: "mismatch" };
	let selected: Fields | undefined;
	for (const value of rows) {
		const row = record(value);
		if (!row || !knownTemplate(row.template)) return { status: "mismatch" };
		if (row.template !== template) continue;
		if (selected) return { status: "mismatch" };
		selected = row;
	}
	if (!selected) return { status: "missing" };
	const checked = readBrowserConformanceRow(
		selected,
		`templates.${template}`,
		header,
	);
	const imageDigest = header.expected.imageDigests[template];
	if (checked.failure) {
		const { status, check } = checked.failure;
		if (status === "mismatch") return check ? { status, check } : { status };
		// A bound journey with missing evidence has a pending check in the catalog.
		return {
			status: status === "missing" ? "unknown" : status,
			check,
			imageDigest,
		};
	}
	if (
		Object.keys(checked.passedChecks).length !== browserConformanceChecks.length
	)
		return { status: "missing" };
	return { status: "passed", imageDigest, ...header.versions };
}
