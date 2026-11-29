import { createHash } from "node:crypto";
import {
	type ImageAdmissionPolicyEvidenceV1,
	ImageAdmissionPolicyEvidenceV1Schema,
	type ImageRegistryAdmissionRequestV1,
	type ImageRegistryAdmissionResultV1,
	ImageRegistryAdmissionResultV1Schema,
	ImmutableOciDigestV1Schema,
	type OciImageConfigV1,
	OciImageConfigV1Schema,
	OciImageReferenceV1Schema,
	parseImageRegistryAdmissionRequestV1,
	parseRuntimeManifestLabelV1,
	validateImageRegistryAdmissionResultV1,
} from "@agent-infra/contracts/workload";
import { getNodeValue, type Node as JsonNode, parseTree } from "jsonc-parser";

const runtimeManifestLabelName = "io.agora.agent.runtime.manifest";
const manifestMediaType = "application/vnd.oci.image.manifest.v1+json";
const configMediaType = "application/vnd.oci.image.config.v1+json";
const maxOciResponseBytes = 1024 * 1024;
const ociRequestTimeoutMs = 30_000;
const ociImageLayerMediaTypes = new Set([
	"application/vnd.oci.image.layer.v1.tar",
	"application/vnd.oci.image.layer.v1.tar+gzip",
	"application/vnd.oci.image.layer.v1.tar+zstd",
	"application/vnd.oci.image.layer.nondistributable.v1.tar",
	"application/vnd.oci.image.layer.nondistributable.v1.tar+gzip",
	"application/vnd.oci.image.layer.nondistributable.v1.tar+zstd",
]);

type OciDistributionFailureV1 =
	| "not-found"
	| "not-admitted"
	| "invalid"
	| "unavailable";

type BearerChallengeV1 = Readonly<{
	realm: string;
	service?: string;
	scope?: string;
}>;

type OciManifestResolutionV1 =
	| {
			readonly status: "resolved";
			readonly immutableDigest: string;
			readonly configDigest: string;
			readonly configSize: number;
	  }
	| { readonly status: OciDistributionFailureV1 };

type OciConfigResolutionV1 =
	| { readonly status: "resolved"; readonly config: unknown }
	| { readonly status: OciDistributionFailureV1 };

type OciDistributionClientV1 = {
	readonly resolveManifest: (input: {
		readonly imageReference: string;
		readonly signal?: AbortSignal;
	}) => Promise<OciManifestResolutionV1>;
	readonly readConfig: (input: {
		readonly imageReference: string;
		readonly configDigest: string;
		readonly configSize: number;
		readonly signal?: AbortSignal;
	}) => Promise<OciConfigResolutionV1>;
};

export interface OciImageAdmissionPolicyV1 {
	authorize(
		input: ImageRegistryAdmissionRequestV1 & {
			readonly immutableDigest: string;
		},
		options?: { readonly signal?: AbortSignal },
	): Promise<
		| {
				readonly status: "admitted";
				readonly decisionRef: string;
				readonly evaluatedAt: string;
		  }
		| { readonly status: "rejected" }
	>;
}

export interface ImageRegistryAdapterV1 {
	admit(
		request: ImageRegistryAdmissionRequestV1,
		options?: { readonly signal?: AbortSignal },
	): Promise<ImageRegistryAdmissionResultV1>;
	/**
	 * Admit an arbitrary image that is already pinned to an immutable OCI
	 * manifest digest.  This is optional so existing test adapters can continue
	 * to implement the original Runtime Manifest admission seam.
	 */
	admitDigest?(
		request: ImageRegistryAdmissionRequestV1,
		options?: { readonly signal?: AbortSignal },
	): Promise<ImageRegistryDigestAdmissionResultV1>;
}

/** Concrete OCI adapter surface; the digest seam is always available here. */
export interface OciImageRegistryAdapterV1 extends ImageRegistryAdapterV1 {
	admitDigest(
		request: ImageRegistryAdmissionRequestV1,
		options?: { readonly signal?: AbortSignal },
	): Promise<ImageRegistryDigestAdmissionResultV1>;
}

export type ImageRegistryAdmissionRejectedResultV1 = Extract<
	ImageRegistryAdmissionResultV1,
	{ readonly status: "rejected" }
>;

export type ImageRegistryDigestAdmissionAdmittedResultV1 = {
	readonly schemaVersion: 1;
	readonly status: "admitted";
	readonly requestId: string;
	readonly traceId: string;
	readonly immutableDigest: string;
	readonly policyEvidence: ImageAdmissionPolicyEvidenceV1;
	readonly ociConfig: OciImageConfigV1;
};

/** Result returned by the digest-only admission seam for arbitrary OCI images. */
export type ImageRegistryDigestAdmissionResultV1 =
	| ImageRegistryDigestAdmissionAdmittedResultV1
	| ImageRegistryAdmissionRejectedResultV1;

export interface StandardTemplateRegistryV1 {
	readonly endpoint: string;
	/** Host-only prefix, so Distribution paths retain the complete repository. */
	readonly imageReferencePrefix: string;
	readonly repositories: readonly string[];
	readonly allowedBlobRedirectOrigins?: readonly string[];
	readonly authentication: {
		readonly realm: string;
		readonly service: string;
		/** Reads a deployment Secret in the API/Worker process, never an Agent Secret. */
		readonly loadCredentials: (
			signal: AbortSignal,
		) => Promise<
			{ readonly username: string; readonly password: string } | undefined
		>;
	};
}

function createOciDistributionClientV1(options: {
	readonly imageReferencePrefix: string;
	readonly endpoint: string;
	readonly fetch: typeof globalThis.fetch;
	readonly allowedBlobRedirectOrigins?: readonly string[];
	readonly privateRegistry?: StandardTemplateRegistryV1;
}): OciDistributionClientV1 {
	const binding = parseBinding(options);

	return {
		async resolveManifest(input) {
			const location = resolveImageLocation(input.imageReference, binding);
			if (
				!location ||
				(binding.privateRegistry &&
					!binding.privateRegistry.repositories.includes(location.repository))
			)
				return { status: "not-admitted" };
			const response = await requestOci(
				binding,
				`${encodeRepository(location.repository)}/manifests/${encodeURIComponent(location.reference)}`,
				manifestMediaType,
				input.signal,
				location.repository,
			);
			if (response.status !== "ok") return response;
			try {
				const immutableDigest = headerValue(
					response.headers,
					"docker-content-digest",
				);
				if (
					!hasMediaType(response.headers, manifestMediaType) ||
					typeof immutableDigest !== "string" ||
					!ImmutableOciDigestV1Schema.safeParse(immutableDigest).success ||
					digestBytes(response.body) !== immutableDigest ||
					(location.reference.startsWith("sha256:") &&
						location.reference !== immutableDigest)
				) {
					return { status: "invalid" };
				}
				const manifest = parseOciImageManifest(response.body);
				return manifest
					? { status: "resolved", immutableDigest, ...manifest }
					: { status: "invalid" };
			} catch {
				return { status: "invalid" };
			}
		},
		async readConfig(input) {
			const location = resolveImageLocation(input.imageReference, binding);
			if (
				!location ||
				(binding.privateRegistry &&
					!binding.privateRegistry.repositories.includes(location.repository))
			)
				return { status: "not-admitted" };
			if (!ImmutableOciDigestV1Schema.safeParse(input.configDigest).success) {
				return { status: "invalid" };
			}
			const response = await requestOci(
				binding,
				`${encodeRepository(location.repository)}/blobs/${encodeURIComponent(input.configDigest)}`,
				configMediaType,
				input.signal,
				location.repository,
			);
			if (response.status !== "ok") return response;
			try {
				if (
					(!hasMediaType(response.headers, configMediaType) &&
						!hasMediaType(response.headers, "application/octet-stream")) ||
					response.body.byteLength !== input.configSize ||
					digestBytes(response.body) !== input.configDigest
				) {
					return { status: "invalid" };
				}
				const config = parseStrictOciJson(response.body);
				if (config === undefined) return { status: "invalid" };
				return {
					status: "resolved",
					config,
				};
			} catch {
				return { status: "invalid" };
			}
		},
	};
}

export function createOciImageRegistryAdapterV1(options: {
	readonly imageReferencePrefix: string;
	readonly endpoint: string;
	readonly fetch?: typeof globalThis.fetch;
	/** Exact HTTPS storage origins approved by the deployment; redirects default to denied. */
	readonly allowedBlobRedirectOrigins?: readonly string[];
	readonly policy: OciImageAdmissionPolicyV1;
	readonly standardTemplates?: StandardTemplateRegistryV1;
}): OciImageRegistryAdapterV1 {
	const customDistribution = createOciDistributionClientV1({
		imageReferencePrefix: options.imageReferencePrefix,
		endpoint: options.endpoint,
		fetch: options.fetch ?? globalThis.fetch,
		allowedBlobRedirectOrigins: options.allowedBlobRedirectOrigins,
	});
	const standardDistribution = options.standardTemplates
		? createOciDistributionClientV1({
				...options.standardTemplates,
				fetch: options.fetch ?? globalThis.fetch,
				privateRegistry: options.standardTemplates,
			})
		: customDistribution;
	return {
		async admit(
			requestInput: unknown,
			admissionOptions?: { readonly signal?: AbortSignal },
		): Promise<ImageRegistryAdmissionResultV1> {
			const parsedRequest = parseImageRegistryAdmissionRequestV1(requestInput);
			if (parsedRequest.status === "invalid-image-reference") {
				return rejected(parsedRequest.correlation, "IMAGE_REFERENCE_INVALID");
			}
			if (parsedRequest.status === "invalid") {
				throw new TypeError("Image registry request is invalid");
			}
			const request = parsedRequest.request;
			const distribution =
				request.usage === "standard-template"
					? standardDistribution
					: customDistribution;
			if (admissionOptions?.signal?.aborted) {
				return rejected(request, "IMAGE_REGISTRY_UNAVAILABLE");
			}
			const manifest = await resolveManifest(
				distribution,
				request,
				admissionOptions?.signal,
			);
			if (manifest.status !== "resolved") {
				return rejected(request, distributionFailureCode(manifest.status));
			}

			if (admissionOptions?.signal?.aborted) {
				return rejected(request, "IMAGE_REGISTRY_UNAVAILABLE");
			}
			const policy = await authorizePolicy(
				options.policy,
				request,
				manifest,
				admissionOptions?.signal,
			);
			if (policy.status !== "admitted") {
				return rejected(request, policy.code);
			}

			if (admissionOptions?.signal?.aborted) {
				return rejected(request, "IMAGE_REGISTRY_UNAVAILABLE");
			}
			const config = await resolveConfig(
				distribution,
				request,
				manifest,
				admissionOptions?.signal,
			);
			if (config.status !== "resolved") {
				return rejected(request, config.code);
			}
			if (config.runtimeManifestLabel === undefined) {
				return rejected(request, "RUNTIME_MANIFEST_MISSING");
			}
			if (config.runtimeManifestLabel === null) {
				return rejected(request, "RUNTIME_MANIFEST_INVALID");
			}

			try {
				const parsedManifest = parseRuntimeManifestLabelV1(
					config.runtimeManifestLabel,
				);
				return validateImageRegistryAdmissionResultV1(request, {
					schemaVersion: 1,
					status: "admitted",
					requestId: request.requestId,
					traceId: request.traceId,
					immutableDigest: manifest.immutableDigest,
					ociConfig: config.ociConfig,
					runtimeManifestLabel: config.runtimeManifestLabel,
					runtimeManifest: parsedManifest.runtimeManifest,
					runtimeManifestParsingEvidence:
						parsedManifest.runtimeManifestParsingEvidence,
					policyEvidence: policy.evidence,
				});
			} catch {
				return rejected(request, "RUNTIME_MANIFEST_INVALID");
			}
		},
		async admitDigest(
			requestInput: unknown,
			admissionOptions?: { readonly signal?: AbortSignal },
		): Promise<ImageRegistryDigestAdmissionResultV1> {
			const parsedRequest = parseImageRegistryAdmissionRequestV1(requestInput);
			if (parsedRequest.status === "invalid-image-reference") {
				return rejected(parsedRequest.correlation, "IMAGE_REFERENCE_INVALID");
			}
			if (parsedRequest.status === "invalid") {
				throw new TypeError("Image registry request is invalid");
			}
			const request = parsedRequest.request;
			const distribution =
				request.usage === "standard-template"
					? standardDistribution
					: customDistribution;
			const requestedDigest = pinnedImageDigest(request.imageReference);
			if (requestedDigest === undefined) {
				return rejected(request, "IMAGE_REFERENCE_INVALID");
			}
			if (admissionOptions?.signal?.aborted) {
				return rejected(request, "IMAGE_REGISTRY_UNAVAILABLE");
			}

			const manifest = await resolveManifest(
				distribution,
				request,
				admissionOptions?.signal,
			);
			if (manifest.status !== "resolved") {
				return rejected(request, distributionFailureCode(manifest.status));
			}
			// resolveManifest verifies the response body against the registry's
			// digest header and, for a pinned reference, against this digest too.
			// Keep the explicit check here so a future distribution implementation
			// cannot accidentally turn a forged digest into an admitted result.
			if (manifest.immutableDigest !== requestedDigest) {
				return rejected(request, "OCI_CONFIG_INVALID");
			}

			if (admissionOptions?.signal?.aborted) {
				return rejected(request, "IMAGE_REGISTRY_UNAVAILABLE");
			}
			const policy = await authorizePolicy(
				options.policy,
				request,
				manifest,
				admissionOptions?.signal,
			);
			if (policy.status !== "admitted") {
				return rejected(request, policy.code);
			}

			if (admissionOptions?.signal?.aborted) {
				return rejected(request, "IMAGE_REGISTRY_UNAVAILABLE");
			}
			const config = await resolveConfig(
				distribution,
				request,
				manifest,
				admissionOptions?.signal,
			);
			if (config.status !== "resolved") {
				return rejected(request, config.code);
			}

			return {
				schemaVersion: 1,
				status: "admitted",
				requestId: request.requestId,
				traceId: request.traceId,
				immutableDigest: manifest.immutableDigest,
				ociConfig: config.ociConfig,
				policyEvidence: policy.evidence,
			};
		},
	};
}

function parseBinding(options: {
	readonly imageReferencePrefix: string;
	readonly endpoint: string;
	readonly fetch: typeof globalThis.fetch;
	readonly allowedBlobRedirectOrigins?: readonly string[];
	readonly privateRegistry?: StandardTemplateRegistryV1;
}): {
	readonly privateRegistry?: StandardTemplateRegistryV1;
	readonly imageReferencePrefix: string;
	readonly endpoint: URL;
	readonly fetch: typeof globalThis.fetch;
	readonly allowedBlobRedirectOrigins: ReadonlySet<string>;
} {
	if (
		typeof options.imageReferencePrefix !== "string" ||
		!OciImageReferenceV1Schema.safeParse(
			`${options.imageReferencePrefix}/probe:tag`,
		).success ||
		typeof options.fetch !== "function"
	) {
		throw new TypeError("OCI Distribution configuration is invalid");
	}
	let endpoint: URL;
	try {
		endpoint = new URL(options.endpoint);
	} catch {
		throw new TypeError("OCI Distribution configuration is invalid");
	}
	if (
		endpoint.protocol !== "https:" ||
		endpoint.username ||
		endpoint.password ||
		endpoint.search ||
		endpoint.hash ||
		(endpoint.pathname !== "/" &&
			endpoint.pathname !== "/v2" &&
			endpoint.pathname !== "/v2/")
	) {
		throw new TypeError("OCI Distribution configuration is invalid");
	}
	let privateRegistry: StandardTemplateRegistryV1 | undefined;
	if (options.privateRegistry) {
		const configured = options.privateRegistry;
		const auth = configured.authentication;
		let realm: URL;
		try {
			realm = new URL(auth.realm);
		} catch {
			throw new TypeError("Private OCI Registry configuration is invalid");
		}
		if (
			options.imageReferencePrefix !== endpoint.host ||
			realm.protocol !== "https:" ||
			realm.username ||
			realm.password ||
			realm.search ||
			realm.hash ||
			realm.href !== auth.realm ||
			typeof auth.service !== "string" ||
			!auth.service ||
			/[\s\p{Cc}]/u.test(auth.service) ||
			typeof auth.loadCredentials !== "function" ||
			!Array.isArray(configured.repositories) ||
			configured.repositories.length === 0 ||
			configured.repositories.some(
				(repository) =>
					typeof repository !== "string" ||
					!OciImageReferenceV1Schema.safeParse(`${endpoint.host}/${repository}`)
						.success ||
					/[\s:@]/u.test(repository),
			)
		)
			throw new TypeError("Private OCI Registry configuration is invalid");
		privateRegistry = {
			...configured,
			repositories: [...configured.repositories],
			authentication: { ...auth },
		};
	}
	endpoint.pathname = endpoint.pathname === "/" ? "" : "/v2";
	const allowedBlobRedirectOrigins = new Set(
		options.allowedBlobRedirectOrigins,
	);
	for (const origin of allowedBlobRedirectOrigins) {
		const url = new URL(origin);
		if (url.protocol !== "https:" || url.origin !== origin) {
			throw new TypeError("OCI blob redirect origin is invalid");
		}
	}
	return {
		imageReferencePrefix: options.imageReferencePrefix,
		endpoint,
		fetch: options.fetch,
		allowedBlobRedirectOrigins,
		privateRegistry,
	};
}

function resolveImageLocation(
	imageReference: string,
	binding: { readonly imageReferencePrefix: string },
): { readonly repository: string; readonly reference: string } | undefined {
	if (!OciImageReferenceV1Schema.safeParse(imageReference).success) {
		return undefined;
	}
	const prefix = `${binding.imageReferencePrefix}/`;
	if (!imageReference.startsWith(prefix)) return undefined;
	const remainder = imageReference.slice(prefix.length);
	if (!remainder) return undefined;
	const digestIndex = remainder.lastIndexOf("@");
	if (digestIndex >= 0) {
		const namedRepository = remainder.slice(0, digestIndex);
		const separator = namedRepository.lastIndexOf(":");
		const slash = namedRepository.lastIndexOf("/");
		const repository =
			separator > slash ? namedRepository.slice(0, separator) : namedRepository;
		const reference = remainder.slice(digestIndex + 1);
		return repository && reference ? { repository, reference } : undefined;
	}
	const separator = remainder.lastIndexOf(":");
	const slash = remainder.lastIndexOf("/");
	return separator > slash
		? {
				repository: remainder.slice(0, separator),
				reference: remainder.slice(separator + 1),
			}
		: { repository: remainder, reference: "latest" };
}

/** Return the digest only when the reference is exactly repository@sha256:digest. */
function pinnedImageDigest(imageReference: string): string | undefined {
	const separator = imageReference.lastIndexOf("@");
	if (separator <= 0) return undefined;
	const digest = imageReference.slice(separator + 1);
	if (!ImmutableOciDigestV1Schema.safeParse(digest).success) return undefined;
	const repository = imageReference.slice(0, separator);
	const lastComponent = repository.slice(repository.lastIndexOf("/") + 1);
	return lastComponent.includes(":") ? undefined : digest;
}

function encodeRepository(repository: string): string {
	return repository.split("/").map(encodeURIComponent).join("/");
}

function digestBytes(input: Uint8Array): string {
	return `sha256:${createHash("sha256").update(input).digest("hex")}`;
}

async function requestOci(
	binding: {
		readonly endpoint: URL;
		readonly fetch: typeof globalThis.fetch;
		readonly allowedBlobRedirectOrigins: ReadonlySet<string>;
		readonly privateRegistry?: StandardTemplateRegistryV1;
	},
	path: string,
	accept: string,
	parentSignal?: AbortSignal,
	repository?: string,
): Promise<
	| {
			readonly status: "ok";
			readonly body: Uint8Array;
			readonly headers: Readonly<Record<string, string | undefined>>;
	  }
	| {
			readonly status: OciDistributionFailureV1;
			readonly challenge?: BearerChallengeV1;
	  }
> {
	const controller = new AbortController();
	const signal = parentSignal
		? AbortSignal.any([parentSignal, controller.signal])
		: controller.signal;
	let timeout: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			(async () => {
				const first = await readOciResponse(binding, path, accept, signal);
				if (binding.privateRegistry && first.status === "ok")
					return { status: "not-admitted" as const };
				if (first.status !== "not-admitted" || !first.challenge) return first;
				const token = await bearerToken(
					binding,
					first.challenge,
					signal,
					repository,
				);
				if (token.status !== "token") return token;
				return readOciResponse(
					binding,
					path,
					accept,
					signal,
					`Bearer ${token.token}`,
				);
			})(),
			new Promise<never>((_resolve, reject) => {
				timeout = setTimeout(() => {
					controller.abort();
					reject(new Error("OCI request timed out"));
				}, ociRequestTimeoutMs);
			}),
		]);
	} catch {
		return { status: "unavailable" };
	} finally {
		if (timeout !== undefined) clearTimeout(timeout);
		controller.abort();
	}
}

function parseBearerChallenge(
	value: string | undefined,
): BearerChallengeV1 | undefined {
	if (!value?.toLowerCase().startsWith("bearer ")) return undefined;
	const parameters: Record<string, string> = {};
	const input = value.slice(7);
	let offset = 0;
	for (const match of input.matchAll(
		/(?:^|,)\s*([a-z][a-z0-9_-]*)="((?:\\.|[^"\\])*)"/gi,
	)) {
		const key = match[1];
		const parameter = match[2];
		if (
			!key ||
			!parameter ||
			match.index !== offset ||
			Object.hasOwn(parameters, key.toLowerCase())
		)
			return undefined;
		offset = match.index + match[0].length;
		parameters[key.toLowerCase()] = parameter.replace(/\\(.)/g, "$1");
	}
	if (input.slice(offset).trim()) return undefined;
	const realm = parameters.realm;
	if (!realm) return undefined;
	try {
		const url = new URL(realm);
		if (url.protocol !== "https:" || url.username || url.password || url.hash)
			return undefined;
		return {
			realm: url.href,
			...(parameters.service ? { service: parameters.service } : {}),
			...(parameters.scope ? { scope: parameters.scope } : {}),
		};
	} catch {
		return undefined;
	}
}

async function bearerToken(
	binding: {
		readonly fetch: typeof globalThis.fetch;
		readonly privateRegistry?: StandardTemplateRegistryV1;
	},
	challenge: BearerChallengeV1,
	signal: AbortSignal,
	repository?: string,
): Promise<
	| { readonly status: "token"; readonly token: string }
	| { readonly status: OciDistributionFailureV1 }
> {
	try {
		const auth = binding.privateRegistry?.authentication;
		let authorization: string | undefined;
		if (auth) {
			if (
				challenge.realm !== auth.realm ||
				challenge.service !== auth.service ||
				challenge.scope !== `repository:${repository}:pull`
			)
				return { status: "not-admitted" };
			const credentials = await auth.loadCredentials(signal);
			if (
				!credentials ||
				typeof credentials.username !== "string" ||
				typeof credentials.password !== "string" ||
				!credentials.username ||
				credentials.username.length > 512 ||
				!credentials.password ||
				credentials.password.length > 8192 ||
				/[:\p{Cc}]/u.test(credentials.username) ||
				/\p{Cc}/u.test(credentials.password)
			)
				return { status: "not-admitted" };
			if (signal.aborted) return { status: "unavailable" };
			authorization = `Basic ${Buffer.from(`${credentials.username}:${credentials.password}`).toString("base64")}`;
		}
		const url = new URL(challenge.realm);
		if (challenge.service) url.searchParams.set("service", challenge.service);
		if (challenge.scope) url.searchParams.set("scope", challenge.scope);
		const response = await binding.fetch(url, {
			method: "GET",
			redirect: "error",
			headers: {
				accept: "application/json",
				"accept-encoding": "identity",
				...(authorization ? { authorization } : {}),
			},
			signal,
		});
		if (response.status !== 200) {
			cancelOciBody(response.body);
			return {
				status: auth ? responseFailure(response.status) : "not-admitted",
			};
		}
		if (
			!response.headers
				.get("content-type")
				?.toLowerCase()
				.startsWith("application/json")
		) {
			cancelOciBody(response.body);
			return { status: "not-admitted" };
		}
		const body = (await response.json()) as unknown;
		const token =
			typeof body === "object" && body !== null && !Array.isArray(body)
				? ((body as Record<string, unknown>).token ??
					(body as Record<string, unknown>).access_token)
				: undefined;
		return typeof token === "string" && token.length > 0 && token.length <= 8192
			? { status: "token", token }
			: { status: "not-admitted" };
	} catch {
		return { status: binding.privateRegistry ? "unavailable" : "not-admitted" };
	}
}

async function readOciResponse(
	binding: {
		readonly endpoint: URL;
		readonly fetch: typeof globalThis.fetch;
		readonly allowedBlobRedirectOrigins: ReadonlySet<string>;
	},
	path: string,
	accept: string,
	signal: AbortSignal,
	authorization?: string,
): Promise<
	| {
			readonly status: "ok";
			readonly body: Uint8Array;
			readonly headers: Readonly<Record<string, string | undefined>>;
	  }
	| {
			readonly status: OciDistributionFailureV1;
			readonly challenge?: BearerChallengeV1;
	  }
> {
	let response = await binding.fetch(new URL(`/v2/${path}`, binding.endpoint), {
		headers: {
			accept,
			"accept-encoding": "identity",
			...(authorization ? { authorization } : {}),
		},
		redirect: accept === configMediaType ? "manual" : "error",
		signal,
	});
	if (
		accept === configMediaType &&
		(response.status === 307 || response.status === 302)
	) {
		cancelOciBody(response.body);
		const location = response.headers.get("location");
		if (!location) return { status: "invalid" };
		const target = new URL(location, binding.endpoint);
		if (
			target.username ||
			target.password ||
			target.hash ||
			!binding.allowedBlobRedirectOrigins.has(target.origin)
		)
			return { status: "not-admitted" };
		// A registry's storage URL must not receive its Bearer token or redirect again.
		response = await binding.fetch(target, {
			headers: { accept, "accept-encoding": "identity" },
			redirect: "error",
			signal,
		});
	}
	if (
		typeof response !== "object" ||
		response === null ||
		!Number.isInteger(response.status) ||
		typeof response.headers?.forEach !== "function"
	) {
		return { status: "invalid" };
	}
	const headers: Record<string, string> = {};
	response.headers.forEach((value, name) => {
		headers[name] = value;
	});
	if (response.status !== 200) {
		cancelOciBody(response.body);
		return {
			status: responseFailure(response.status),
			...(response.status === 401
				? { challenge: parseBearerChallenge(headers["www-authenticate"]) }
				: {}),
		};
	}
	if (!hasIdentityContentEncoding(headers)) {
		cancelOciBody(response.body);
		return { status: "invalid" };
	}
	const body = await readResponseBytes(response.body, headers);
	if (body.status === "unavailable") return { status: "unavailable" };
	if (body.status === "invalid" || body.status === "oversized") {
		return { status: "invalid" };
	}
	return body.status === "ok"
		? { status: "ok", body: body.bytes, headers }
		: { status: "invalid" };
}

async function readResponseBytes(
	body: ReadableStream<Uint8Array> | null,
	headers: Readonly<Record<string, string | undefined>>,
): Promise<
	| { readonly status: "ok"; readonly bytes: Uint8Array }
	| { readonly status: "empty" | "invalid" | "oversized" | "unavailable" }
> {
	const contentLength = headerValue(headers, "content-length");
	if (contentLength !== undefined && !isBoundedContentLength(contentLength)) {
		cancelOciBody(body);
		return { status: "oversized" };
	}
	if (body === null) return { status: "empty" };
	if (typeof body.getReader !== "function") return { status: "invalid" };
	let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
	try {
		reader = body.getReader();
		const chunks: Uint8Array[] = [];
		let length = 0;
		while (true) {
			const chunk = await reader.read();
			if (chunk.done) break;
			if (!(chunk.value instanceof Uint8Array)) return { status: "invalid" };
			length += chunk.value.byteLength;
			if (length > maxOciResponseBytes) {
				cancelOciBody(reader);
				return { status: "oversized" };
			}
			chunks.push(chunk.value);
		}
		return { status: "ok", bytes: Buffer.concat(chunks, length) };
	} catch {
		return { status: "unavailable" };
	} finally {
		reader?.releaseLock();
	}
}

function cancelOciBody(
	input: { readonly cancel: () => Promise<unknown> } | null | undefined,
): void {
	if (!input) return;
	try {
		void Promise.resolve(input.cancel()).catch(() => undefined);
	} catch {
		return;
	}
}

function isBoundedContentLength(input: string): boolean {
	if (!/^\d+$/.test(input)) return true;
	const length = Number(input);
	return Number.isSafeInteger(length) && length <= maxOciResponseBytes;
}

function responseFailure(status: number): OciDistributionFailureV1 {
	if (status === 404) return "not-found";
	if (status === 401 || status === 403) return "not-admitted";
	return status === 429 || status >= 500 ? "unavailable" : "invalid";
}

function headerValue(
	headers: Readonly<Record<string, string | undefined>>,
	name: string,
): string | undefined {
	for (const [header, value] of Object.entries(headers)) {
		if (header.toLowerCase() === name && typeof value === "string")
			return value;
	}
	return undefined;
}

function hasMediaType(
	headers: Readonly<Record<string, string | undefined>>,
	expected: string,
): boolean {
	const value = headerValue(headers, "content-type");
	return value?.split(";", 1)[0]?.trim().toLowerCase() === expected;
}

function hasIdentityContentEncoding(
	headers: Readonly<Record<string, string | undefined>>,
): boolean {
	const value = headerValue(headers, "content-encoding");
	return (
		value === undefined ||
		value.trim() === "" ||
		value.trim().toLowerCase() === "identity"
	);
}

/** Read the browser declaration from the published linux/amd64 OCI bytes already retained for release acceptance. */
export function readPublishedBrowserDeclarationV1(
	imageDigest: string,
	manifestBytes: Uint8Array,
	configBytes: Uint8Array,
) {
	if (
		manifestBytes.length > maxOciResponseBytes ||
		configBytes.length > maxOciResponseBytes ||
		digestBytes(manifestBytes) !== imageDigest
	)
		return undefined;
	const manifest = parseOciImageManifest(manifestBytes);
	if (
		!manifest ||
		manifest.configSize !== configBytes.length ||
		digestBytes(configBytes) !== manifest.configDigest
	)
		return undefined;
	const config = parseOciConfig(
		parseStrictOciJson(configBytes),
		manifest.configDigest,
	);
	if (
		config?.ociConfig.operatingSystem !== "linux" ||
		config.ociConfig.architecture !== "amd64" ||
		!config.runtimeManifestLabel
	)
		return undefined;
	const { runtimeManifest } = parseRuntimeManifestLabelV1(
		config.runtimeManifestLabel,
	);
	return runtimeManifest.interactionMode === "platform-adapter"
		? runtimeManifest.capabilities?.browser
		: undefined;
}

function parseOciImageManifest(
	input: Uint8Array,
): { readonly configDigest: string; readonly configSize: number } | undefined {
	const manifest = asJsonRecord(parseStrictOciJson(input));
	const config = manifest
		? asJsonRecord(ownValue(manifest, "config"))
		: undefined;
	const layers = manifest ? ownValue(manifest, "layers") : undefined;
	if (
		!manifest ||
		ownValue(manifest, "schemaVersion") !== 2 ||
		ownValue(manifest, "mediaType") !== manifestMediaType ||
		Object.hasOwn(manifest, "artifactType") ||
		!isOciDescriptor(config, configMediaType) ||
		!Array.isArray(layers) ||
		!layers.every((layer) => isOciImageLayerDescriptor(asJsonRecord(layer)))
	) {
		return undefined;
	}
	return {
		configDigest: ownValue(config, "digest") as string,
		configSize: ownValue(config, "size") as number,
	};
}

function parseStrictOciJson(input: Uint8Array): unknown | undefined {
	const errors: { error: number; offset: number; length: number }[] = [];
	const root = parseTree(decodeUtf8(input), errors, {
		allowTrailingComma: false,
		disallowComments: true,
	});
	if (!root || errors.length > 0 || hasDuplicateJsonObjectKeys(root)) {
		return undefined;
	}
	return getNodeValue(root);
}

function hasDuplicateJsonObjectKeys(node: JsonNode): boolean {
	if (node.type === "object") {
		const keys = new Set<string>();
		for (const property of node.children ?? []) {
			const [key, value] = property.children ?? [];
			if (typeof key?.value !== "string" || !value) return true;
			if (keys.has(key.value) || hasDuplicateJsonObjectKeys(value)) return true;
			keys.add(key.value);
		}
	}
	if (node.type === "array") {
		return (node.children ?? []).some(hasDuplicateJsonObjectKeys);
	}
	return false;
}

function asJsonRecord(input: unknown): Record<string, unknown> | undefined {
	if (typeof input !== "object" || input === null || Array.isArray(input)) {
		return undefined;
	}
	const prototype = Object.getPrototypeOf(input);
	return prototype === Object.prototype || prototype === null
		? (input as Record<string, unknown>)
		: undefined;
}

function isOciDescriptor(
	input: Record<string, unknown> | undefined,
	expectedMediaType?: string,
): input is Record<string, unknown> {
	const mediaType = input ? ownValue(input, "mediaType") : undefined;
	const digest = input ? ownValue(input, "digest") : undefined;
	const size = input ? ownValue(input, "size") : undefined;
	return (
		typeof mediaType === "string" &&
		mediaType.length > 0 &&
		(expectedMediaType === undefined || mediaType === expectedMediaType) &&
		typeof digest === "string" &&
		ImmutableOciDigestV1Schema.safeParse(digest).success &&
		typeof size === "number" &&
		Number.isSafeInteger(size) &&
		size >= 0
	);
}

function isOciImageLayerDescriptor(
	input: Record<string, unknown> | undefined,
): boolean {
	const mediaType = input ? ownValue(input, "mediaType") : undefined;
	return (
		typeof mediaType === "string" &&
		ociImageLayerMediaTypes.has(mediaType) &&
		isOciDescriptor(input)
	);
}

function decodeUtf8(input: Uint8Array): string {
	return new TextDecoder("utf-8", { fatal: true }).decode(input);
}

async function resolveManifest(
	distribution: OciDistributionClientV1,
	request: ImageRegistryAdmissionRequestV1,
	signal?: AbortSignal,
): Promise<OciManifestResolutionV1> {
	try {
		return normalizeManifestResolution(
			await distribution.resolveManifest({
				imageReference: request.imageReference,
				signal,
			}),
		);
	} catch {
		return { status: "unavailable" };
	}
}

async function authorizePolicy(
	policy: OciImageAdmissionPolicyV1,
	request: ImageRegistryAdmissionRequestV1,
	manifest: Extract<OciManifestResolutionV1, { readonly status: "resolved" }>,
	signal?: AbortSignal,
): Promise<
	| {
			readonly status: "admitted";
			readonly evidence: ImageAdmissionPolicyEvidenceV1;
	  }
	| {
			readonly status: "rejected";
			readonly code:
				| "IMAGE_NOT_ADMITTED"
				| "IMAGE_ADMISSION_POLICY_UNAVAILABLE";
	  }
> {
	let onAbort: (() => void) | undefined;
	try {
		signal?.throwIfAborted();
		const cancelled = new Promise<never>((_resolve, reject) => {
			onAbort = () => reject(new Error("Image admission policy cancelled"));
			signal?.addEventListener("abort", onAbort, { once: true });
		});
		const decision = await Promise.race([
			Promise.resolve().then(() => {
				signal?.throwIfAborted();
				return policy.authorize(
					{ ...request, immutableDigest: manifest.immutableDigest },
					{ signal },
				);
			}),
			cancelled,
		]);
		if (decision.status === "rejected") {
			return { status: "rejected", code: "IMAGE_NOT_ADMITTED" };
		}
		if (
			decision.status !== "admitted" ||
			typeof decision.decisionRef !== "string" ||
			typeof decision.evaluatedAt !== "string"
		) {
			return { status: "rejected", code: "IMAGE_ADMISSION_POLICY_UNAVAILABLE" };
		}
		const evidence = ImageAdmissionPolicyEvidenceV1Schema.safeParse({
			schemaVersion: 1,
			policyRef: request.admissionPolicyRef,
			decisionRef: decision.decisionRef,
			subjectRef: request.subjectRef,
			agentId: request.agentId,
			imageDigest: manifest.immutableDigest,
			evaluatedAt: decision.evaluatedAt,
		});
		return evidence.success
			? { status: "admitted", evidence: evidence.data }
			: { status: "rejected", code: "IMAGE_ADMISSION_POLICY_UNAVAILABLE" };
	} catch {
		return { status: "rejected", code: "IMAGE_ADMISSION_POLICY_UNAVAILABLE" };
	} finally {
		if (onAbort) signal?.removeEventListener("abort", onAbort);
	}
}

async function resolveConfig(
	distribution: OciDistributionClientV1,
	request: ImageRegistryAdmissionRequestV1,
	manifest: Extract<OciManifestResolutionV1, { readonly status: "resolved" }>,
	signal?: AbortSignal,
): Promise<
	| {
			readonly status: "resolved";
			readonly ociConfig: OciImageConfigV1;
			readonly runtimeManifestLabel: string | null | undefined;
	  }
	| {
			readonly status: "rejected";
			readonly code:
				| "OCI_CONFIG_INVALID"
				| "IMAGE_NOT_FOUND"
				| "IMAGE_NOT_ADMITTED"
				| "IMAGE_REGISTRY_UNAVAILABLE";
	  }
> {
	let result: OciConfigResolutionV1;
	try {
		result = normalizeConfigResolution(
			await distribution.readConfig({
				imageReference: request.imageReference,
				configDigest: manifest.configDigest,
				configSize: manifest.configSize,
				signal,
			}),
		);
	} catch {
		return { status: "rejected", code: "IMAGE_REGISTRY_UNAVAILABLE" };
	}
	if (result.status !== "resolved") {
		return { status: "rejected", code: distributionFailureCode(result.status) };
	}
	try {
		const parsed = parseOciConfig(result.config, manifest.configDigest);
		return parsed
			? { status: "resolved", ...parsed }
			: { status: "rejected", code: "OCI_CONFIG_INVALID" };
	} catch {
		return { status: "rejected", code: "OCI_CONFIG_INVALID" };
	}
}

function normalizeManifestResolution(input: unknown): OciManifestResolutionV1 {
	const result = asRecord(input);
	if (
		result?.status === "resolved" &&
		typeof result.immutableDigest === "string" &&
		typeof result.configDigest === "string" &&
		typeof result.configSize === "number" &&
		ImmutableOciDigestV1Schema.safeParse(result.immutableDigest).success &&
		ImmutableOciDigestV1Schema.safeParse(result.configDigest).success &&
		Number.isSafeInteger(result.configSize) &&
		result.configSize >= 0
	) {
		return {
			status: "resolved",
			immutableDigest: result.immutableDigest,
			configDigest: result.configDigest,
			configSize: result.configSize,
		};
	}
	return result && isDistributionFailure(result.status)
		? { status: result.status }
		: { status: "invalid" };
}

function normalizeConfigResolution(input: unknown): OciConfigResolutionV1 {
	const result = asRecord(input);
	if (result?.status === "resolved" && Object.hasOwn(result, "config")) {
		return { status: "resolved", config: result.config };
	}
	return result && isDistributionFailure(result.status)
		? { status: result.status }
		: { status: "invalid" };
}

function isDistributionFailure(
	input: unknown,
): input is OciDistributionFailureV1 {
	return (
		input === "not-found" ||
		input === "not-admitted" ||
		input === "invalid" ||
		input === "unavailable"
	);
}

function parseOciConfig(
	input: unknown,
	configDigest: string,
):
	| {
			readonly ociConfig: OciImageConfigV1;
			readonly runtimeManifestLabel: string | null | undefined;
	  }
	| undefined {
	const root = asJsonRecord(input);
	if (!root) return undefined;
	const configuration = ownValue(root, "config");
	const config = configuration === undefined ? {} : asJsonRecord(configuration);
	if (!config) return undefined;
	const entrypoint = optionalStrings(ownValue(config, "Entrypoint"));
	const command = optionalStrings(ownValue(config, "Cmd"));
	const workingDirectory = optionalText(ownValue(config, "WorkingDir"));
	const user = optionalText(ownValue(config, "User"));
	const declaredEnvKeys = optionalEnvironmentKeys(ownValue(config, "Env"));
	if (
		entrypoint === null ||
		command === null ||
		workingDirectory === null ||
		user === null ||
		declaredEnvKeys === null
	) {
		return undefined;
	}
	const ociConfig = OciImageConfigV1Schema.safeParse({
		schemaVersion: 1,
		configDigest,
		operatingSystem: ownValue(root, "os"),
		architecture: ownValue(root, "architecture"),
		...(entrypoint === undefined ? {} : { entrypoint }),
		...(command === undefined ? {} : { command }),
		...(workingDirectory === undefined ? {} : { workingDirectory }),
		...(user === undefined ? {} : { user }),
		...(declaredEnvKeys === undefined ? {} : { declaredEnvKeys }),
	});
	if (!ociConfig.success) return undefined;
	const labels = ownValue(config, "Labels");
	if (labels === undefined) {
		return { ociConfig: ociConfig.data, runtimeManifestLabel: undefined };
	}
	const labelValues = asJsonRecord(labels);
	if (!labelValues) return undefined;
	const label = ownValue(labelValues, runtimeManifestLabelName);
	return {
		ociConfig: ociConfig.data,
		runtimeManifestLabel:
			label === undefined
				? undefined
				: typeof label === "string"
					? label
					: null,
	};
}

function asRecord(input: unknown): Record<string, unknown> | undefined {
	if (
		typeof input !== "object" ||
		input === null ||
		Array.isArray(input) ||
		Object.getPrototypeOf(input) !== Object.prototype
	) {
		return undefined;
	}
	return input as Record<string, unknown>;
}

function ownValue(input: Record<string, unknown>, key: string): unknown {
	const property = Object.getOwnPropertyDescriptor(input, key);
	return property && "value" in property ? property.value : undefined;
}

function optionalStrings(input: unknown): readonly string[] | null | undefined {
	if (input === undefined) return undefined;
	return Array.isArray(input) &&
		input.every((value) => typeof value === "string")
		? input
		: null;
}

function optionalText(input: unknown): string | null | undefined {
	if (input === undefined) return undefined;
	return typeof input === "string" ? input : null;
}

function optionalEnvironmentKeys(
	input: unknown,
): readonly string[] | null | undefined {
	const values = optionalStrings(input);
	if (values === null || values === undefined) return values;
	return values.map((value) => value.split("=", 1)[0] ?? "");
}

function distributionFailureCode(
	status: unknown,
):
	| "IMAGE_NOT_FOUND"
	| "IMAGE_NOT_ADMITTED"
	| "OCI_CONFIG_INVALID"
	| "IMAGE_REGISTRY_UNAVAILABLE" {
	switch (status) {
		case "not-found":
			return "IMAGE_NOT_FOUND";
		case "not-admitted":
			return "IMAGE_NOT_ADMITTED";
		case "unavailable":
			return "IMAGE_REGISTRY_UNAVAILABLE";
		case "invalid":
			return "OCI_CONFIG_INVALID";
		default:
			return "OCI_CONFIG_INVALID";
	}
}

function rejected(
	request: Pick<ImageRegistryAdmissionRequestV1, "requestId" | "traceId">,
	code:
		| "IMAGE_REFERENCE_INVALID"
		| "IMAGE_NOT_FOUND"
		| "IMAGE_NOT_ADMITTED"
		| "OCI_CONFIG_INVALID"
		| "RUNTIME_MANIFEST_MISSING"
		| "RUNTIME_MANIFEST_INVALID"
		| "IMAGE_REGISTRY_UNAVAILABLE"
		| "IMAGE_ADMISSION_POLICY_UNAVAILABLE",
): ImageRegistryAdmissionRejectedResultV1 {
	const errors = {
		IMAGE_REFERENCE_INVALID: ["Image reference is invalid", false],
		IMAGE_NOT_FOUND: ["Image was not found", false],
		IMAGE_NOT_ADMITTED: [
			"The image is not admitted by deployment policy",
			false,
		],
		OCI_CONFIG_INVALID: ["OCI image config is invalid", false],
		RUNTIME_MANIFEST_MISSING: ["Runtime Manifest is missing", false],
		RUNTIME_MANIFEST_INVALID: ["Runtime Manifest is invalid", false],
		IMAGE_REGISTRY_UNAVAILABLE: ["Image registry is unavailable", true],
		IMAGE_ADMISSION_POLICY_UNAVAILABLE: [
			"Image admission policy is unavailable",
			true,
		],
	} as const;
	const [message, retryable] = errors[code];
	return ImageRegistryAdmissionResultV1Schema.parse({
		schemaVersion: 1,
		status: "rejected",
		requestId: request.requestId,
		traceId: request.traceId,
		error: {
			schemaVersion: 1,
			code,
			message,
			retryable,
			traceId: request.traceId,
		},
	}) as ImageRegistryAdmissionRejectedResultV1;
}
