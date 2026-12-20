import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

// Chart archive bytes from the pinned upstream ARC OCI manifest.
export const scaleSetOciDigest = "sha256:2ae7e43db61047aa3c4182e73c8f58ace35e796fa07d41b64fb3c39e81e1f365";
const chartChecksum = "233b3c53a7c5ebe91f24ca87736f4b76caf1ae2079482a1d036da828cbe247b1";

export const imageByDigest = /^[a-z0-9][a-z0-9.:-]*(?:\/[a-z0-9._-]+)+@sha256:[a-f0-9]{64}$/u;

export function verifyScaleSetArchive(archive: string) {
	const checksum = createHash("sha256").update(readFileSync(archive)).digest("hex");
	if (checksum !== chartChecksum) throw new Error("ARC chart archive checksum mismatch");
}

export function scaleSetOptions(role: "deploy" | "mirror" | "ci", release: string, runnerImage?: string, ciPreflight = false) {
	const args: string[] = [];
	if (role !== "ci") args.push("--set", "runnerScaleSetName=" + release);
	if (runnerImage) args.push("--set-string", "template.spec.containers[0].image=" + runnerImage);
	if (ciPreflight) args.push("--show-only", "templates/autoscalingrunnerset.yaml");
	return args;
}
