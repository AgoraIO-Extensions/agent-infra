import assert from "node:assert/strict";
import { posix } from "node:path";
import { fileURLToPath } from "node:url";

export function configurationMount(spec: any, component: "api" | "worker", file = "configuration.mjs") {
	const containers = spec?.containers?.filter((entry: any) => entry.name === `platform-${component}`);
	assert(containers?.length === 1);
	const container = containers[0];
	const variable = component === "api" ? "PLATFORM_API_CONFIGURATION_MODULE" : "PLATFORM_WORKER_DEPLOYMENT_MODULE";
	const environment = container.env?.filter((entry: any) => entry.name === variable);
	assert(environment?.length === 1 && typeof environment[0].value === "string");
	const url = new URL(environment[0].value);
	assert(url.protocol === "file:" && !url.host && !url.search && !url.hash);
	const entryPath = fileURLToPath(url);
	assert(posix.basename(entryPath) === (component === "api" ? "configuration.mjs" : "deployment.mjs"));
	const path = fileURLToPath(new URL(file, url));
	const mounts = container.volumeMounts?.filter((mount: any) => typeof mount.mountPath === "string" &&
		(path === mount.mountPath || path.startsWith(`${mount.mountPath.replace(/\/$/u, "")}/`)));
	assert(mounts?.length === 1 && mounts[0].readOnly === true && !mounts[0].subPathExpr);
	const mount = mounts[0];
	assert(mount.subPath ? mount.mountPath === path && mount.subPath === file : mount.mountPath === posix.dirname(path));
	const volumes = spec.volumes?.filter((volume: any) => volume.name === mounts[0].name);
	assert(volumes?.length === 1 && typeof volumes[0].secret?.secretName === "string" && !volumes[0].secret.items);
	return { name: volumes[0].secret.secretName as string, directory: !mount.subPath };
}
