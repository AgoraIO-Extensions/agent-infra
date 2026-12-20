import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { renderProductionImageMarkers } from "./production-image-markers.ts";

type Role = Parameters<typeof renderProductionImageMarkers>[1];
type Bindings = Parameters<typeof renderProductionImageMarkers>[2];

const legacyPublicRegistry = { endpoint: "https://ghcr.io", imageReferencePrefix: "ghcr.io" };

function imageBindings(file: string): Bindings {
	const text = readFileSync(file, "utf8");
	try { return JSON.parse(text); }
	catch { throw new Error("DEPLOYMENT_JSON_INVALID"); }
}

/** Select the release directory once for both cache evidence and image pins. */
export function productionPreflightImageInputs(secrets: string, sourceSha: string) {
	if (!/^[a-f0-9]{40}$/u.test(sourceSha)) throw new Error("DEPLOY_RELEASE_INVALID");
	const candidate = join(secrets, "release-config", sourceSha);
	const imageDirectory = existsSync(candidate) ? candidate : undefined;
	let bindings: Bindings | undefined;
	return {
		imageDirectory,
		readModule(role: Role) {
			const text = readFileSync(join(secrets, "config", role, "configuration.mjs"), "utf8");
			if (!text.includes("@@IMAGE_")) return text;
			const pins = bindings ??= imageBindings(join(imageDirectory ?? secrets, "image-bindings.json"));
			return renderProductionImageMarkers(text, role, {
				...pins,
				registry: pins?.registry ?? legacyPublicRegistry,
			}, imageDirectory !== undefined);
		},
	};
}
