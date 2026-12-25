import assert from "node:assert/strict";
import { join } from "node:path";
import { previewImagePullContext, readPreviewInput } from "./preview-render-values.ts";

const pathPart = /^[a-z0-9][a-z0-9._-]*$/u;
const digestValue = /^sha256:[a-f0-9]{64}$/u;
const contentTypes = [
	"application/vnd.oci.image.manifest.v1+json",
	"application/vnd.docker.distribution.manifest.v2+json",
	"application/vnd.oci.image.index.v1+json",
	"application/vnd.docker.distribution.manifest.list.v2+json",
].join(",");

type Authority = { realm: string; service: string };
type Pull = {
	prefix: string;
	references: Iterable<string>;
	approvedPostgres?: string;
	authority: Authority;
	auth: string;
	fetch?: typeof globalThis.fetch;
	beforeRequest?: () => void;
};

export async function checkPreviewRegistryDigests({ prefix, references, approvedPostgres, authority, auth, beforeRequest, fetch = globalThis.fetch }: Pull) {
	const inputError = "PREVIEW_RELEASE_IMAGES_INVALID";
	const target = /^([a-z0-9.-]+(?::\d+)?)(\/[a-z0-9._/-]+)$/u.exec(prefix);
	assert(target && target[2]!.slice(1).split("/").every(part => pathPart.test(part)), inputError);
	const origin = "https://" + target[1];
	assert(typeof authority?.realm === "string" && typeof authority.service === "string" && authority.service &&
		typeof auth === "string" && auth && /^[^\s\p{Cc}]+$/u.test(auth), inputError);
	const endpoint = new URL(authority.realm);
	assert(endpoint.protocol === "https:" && !endpoint.username && !endpoint.password && !endpoint.hash &&
		!endpoint.searchParams.has("scope") && !endpoint.searchParams.has("service"), inputError);
	const sharedRepository = prefix.replace(/\/preview\/p[1-5]$/u, "") + "/postgres";
	if (approvedPostgres !== undefined) {
		const [repository, digest, extra] = approvedPostgres.split("@");
		assert(repository === sharedRepository && digest && digestValue.test(digest) &&
			digest !== "sha256:" + "0".repeat(64) && extra === undefined, inputError);
	}
	// Shared PostgreSQL is pinned by the protected Helm inputs and is not mirrored by the preview release.
	const images = [...new Set(references)].filter(reference => reference !== approvedPostgres).map(reference => {
		const [path, digest, extra] = reference.split("@");
		assert(path !== sharedRepository && path?.startsWith(prefix + "/") && pathPart.test(path.slice(prefix.length + 1)) &&
			digest && digestValue.test(digest) && extra === undefined, inputError);
		return { repository: path.slice(target[1]!.length + 1), digest };
	});
	assert(images.length > 0 && images.length <= 100, inputError);
	const unavailable = "PREVIEW_RELEASE_IMAGES_UNAVAILABLE";
	let stopped = false;
	const request = (url: string, init?: RequestInit) => {
		try {
			assert(!stopped);
			beforeRequest?.();
		} catch {
			stopped = true;
			throw new Error("PREVIEW_INITIAL_NETWORK_INVALID");
		}
		return fetch(url, { ...init, redirect: "error", signal: AbortSignal.timeout(30_000) });
	};
	try {
		const challenge = await request(origin + "/v2/");
		const header = challenge.headers.get("www-authenticate") ?? "";
		assert(challenge.status === 401 && /^Bearer\s/iu.test(header) &&
			header.match(/realm="([^"]+)"/u)?.[1] === authority.realm &&
			header.match(/service="([^"]+)"/u)?.[1] === authority.service, unavailable);
		const tokens = new Map<string, Promise<string>>();
		const credential = (repository: string) => {
			let pending = tokens.get(repository);
			if (!pending) {
				const url = new URL(endpoint);
				url.searchParams.set("service", authority.service);
				url.searchParams.set("scope", "repository:" + repository + ":pull");
				pending = request(url.href, { headers: { authorization: "Basic " + auth } }).then(async response => {
					assert(response.ok, unavailable);
					const payload = await response.json();
					const token = payload.token ?? payload.access_token;
					assert(typeof token === "string" && token && !/\s/u.test(token), unavailable);
					return token;
				});
				tokens.set(repository, pending);
			}
			return pending;
		};
		let index = 0;
		await Promise.all(Array.from({ length: Math.min(8, images.length) }, async () => {
			while (index < images.length) {
				const { repository, digest } = images[index++]!;
				const token = await credential(repository);
				const response = await request(origin + "/v2/" + repository + "/manifests/" + digest, {
					method: "HEAD", headers: { authorization: "Bearer " + token, accept: contentTypes },
				});
				assert(response.ok && response.headers.get("docker-content-digest") === digest, unavailable);
			}
		}));
		return images.length;
	} catch {
		throw new Error(stopped ? "PREVIEW_INITIAL_NETWORK_INVALID" : unavailable);
	} finally {
		// Promise.all may have failed while a sibling token GET was in
		// flight. A late response cannot start a further protected request.
		if (beforeRequest) stopped = true;
	}
}

export async function verifyPreviewPullImages(
	slot: Parameters<typeof previewImagePullContext>[0],
	release: Parameters<typeof previewImagePullContext>[1],
	approval?: { manifest?: string; postgresImage?: string; beforeRequest?: () => void },
	fetch = globalThis.fetch,
) {
	const { root, selected, lane, prefix, rows, reference, registry } = await previewImagePullContext(slot, release);
	const images = new Set(rows.map(image => reference(image.name)));
	if (approval?.manifest) {
		const pinned = /[a-z0-9][a-z0-9.:/_-]*@sha256:[a-f0-9]{64}/gu;
		const collect = (content: string) => { for (const match of content.matchAll(pinned)) images.add(match[0]); };
		collect(approval.manifest);
		for (const match of approval.manifest.matchAll(/^\s+"?[\w.-]+"?: "?([A-Za-z0-9+/]{40,}={0,2})"?$/gmu))
			collect(Buffer.from(match[1]!, "base64").toString("utf8"));
		assert(approval.postgresImage === undefined || images.has(approval.postgresImage), "PREVIEW_RELEASE_IMAGES_INVALID");
	}
	const secrets = join(root, ".secrets", selected);
	const items = JSON.parse((await readPreviewInput(secrets, "secrets.json")).toString("utf8")).items;
	const pull = items?.[lane.images.pullSecret];
	const key = pull?.keys?.[".dockerconfigjson"];
	assert(pull?.type === "kubernetes.io/dockerconfigjson" && typeof key === "string", "PREVIEW_RELEASE_IMAGES_INVALID");
	const config = JSON.parse((await readPreviewInput(secrets, key)).toString("utf8"));
	const host = prefix.split("/")[0]!;
	const login = config?.auths?.[host];
	const auth = login?.auth ?? (typeof login?.username === "string" && typeof login.password === "string"
		? Buffer.from(login.username + ":" + login.password).toString("base64") : undefined);
	return checkPreviewRegistryDigests({ prefix, references: images, approvedPostgres: approval?.postgresImage, auth,
		authority: registry?.authentication, beforeRequest: approval?.beforeRequest, fetch });
}
