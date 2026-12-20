import { isDeepStrictEqual } from "node:util";
import { join } from "node:path";
import { paseoProbeResources } from "../../release/runtime-probe.mjs";
import manifest from "../../../packages/agent-runtime/src/paseo-fixed-skill.manifest.json" with {
	type: "json",
};

const sessionFailures = new Set([
	"installation",
	"native-session",
	"fixed-skill",
	"manual-compaction",
	"cold-readback",
	"cleanup",
]);

/** Runs the standard companion in its own PID namespace on the Host's offline loopback. */
export function verifyCodexProductSession(command, image, sourceRevision) {
	const resources = paseoProbeResources(command);
	const restrictions = [
		"--pull=never",
		"--user",
		"1000:1000",
		"--read-only",
		"--cap-drop=ALL",
		"--security-opt=no-new-privileges",
		"--tmpfs",
		"/tmp:size=128m,mode=1777",
	];
	let stage = "setup";
	let receipt;
	try {
		const requests = resources.volume("requests", "16m");
		const sockets = resources.volume("sockets", "16m");
		const workspaces = resources.volume("workspaces", "128m");
		const state = resources.volume("state", "128m");
		const host = command([
			"run",
			"--detach",
			"--name",
			resources.container("host"),
			...restrictions,
			"--network=none",
			...requests("/run/pi-requests"),
			...sockets("/run/pi-sockets", true),
			...workspaces("/var/lib/pi-workspaces"),
			"--mount",
			`type=bind,src=${join(import.meta.dirname, "codex-product.linux.mjs")},dst=/probe/codex-product.mjs,readonly`,
			"--mount",
			`type=bind,src=${join(import.meta.dirname, "codex-product-checks.mjs")},dst=/probe/codex-product-checks.mjs,readonly`,
			"--entrypoint",
			"/usr/local/bin/node",
			image,
			"/probe/codex-product.mjs",
			sourceRevision,
		]);
		if (!/^[a-f0-9]{64}$/.test(host)) throw new Error();
		const companion = command([
			"run",
			"--detach",
			"--name",
			resources.container("companion"),
			...restrictions,
			"--network",
			`container:${host}`,
			...requests("/run/pi-requests", true),
			...sockets("/run/pi-sockets"),
			...workspaces("/var/lib/pi-workspaces"),
			...state("/var/lib/pi-state"),
			"--entrypoint",
			"/usr/bin/tini",
			image,
			"-s",
			"--",
			"/usr/local/bin/node",
			"--disable-sigusr1",
			"/opt/paseo/companion.mjs",
			"codex",
		]);
		if (!/^[a-f0-9]{64}$/.test(companion)) throw new Error();
		stage = "product-session";
		const exit = command(["wait", host], 180_000);
		const observed = JSON.parse(command(["logs", host]));
		if (exit !== "0") {
			if (
				isDeepStrictEqual(observed, { failure: observed?.failure }) &&
				sessionFailures.has(observed.failure)
			) {
				stage = observed.failure;
			}
			throw new Error();
		}
		stage = "receipt";
		const expected = {
			schemaVersion: 1,
			sourceRevision,
			provider: "codex",
			nativeVersion: manifest.runtimes.codex,
			paseoVersion: "0.17.4",
			skill: {
				accepted: true,
				parameter: "format=bullets",
				load: "LOAD_UNPROVEN",
				reason: "NO_TRUSTED_LOAD_RECEIPT",
			},
			compact: {
				originalTurn: true,
				contextCompaction: true,
				authorizedRequests: 1,
				completed: true,
			},
			readback: {
				originalSession: true,
				modelRequests: 0,
				newNativeSockets: 0,
			},
		};
		if (!isDeepStrictEqual(observed, expected)) throw new Error();
		stage = "companion-liveness";
		if (
			command(["inspect", "--format", "{{.State.Running}}", companion]) !==
			"true"
		) {
			throw new Error();
		}
		receipt = expected;
	} catch {
		// The probe may encounter arbitrary provider logs. Publish only a fixed stage.
	}
	const cleanup = resources.cleanup().length === 0 ? "passed" : "failed";
	if (!receipt || cleanup === "failed") {
		return { status: "failed", stage: receipt ? "cleanup" : stage, cleanup };
	}
	return { status: "passed", cleanup, ...receipt };
}
