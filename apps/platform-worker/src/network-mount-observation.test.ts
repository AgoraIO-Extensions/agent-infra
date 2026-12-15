import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import { readNetworkMountObservation } from "./network-mount-observation.js";

const id = "a".repeat(64);
const source = "b".repeat(40);
const digest = (value: string) =>
	createHash("sha256").update(value).digest("hex");
const root = new URL("file:///app/dist/deployment.mjs");
const cgroups = (value: string) =>
	`8:cpu:/kubepods/cri-containerd-${value}.scope\n0::/\n`;

it("hashes the bytes the Worker can read from fixed mount paths and identifies its own container", () => {
	const reads: string[] = [];
	const actual = readNetworkMountObservation(
		root,
		source,
		125,
		"c".repeat(64),
		(file) => {
			reads.push(String(file));
			if (file === "/proc/self/cgroup") return Buffer.from(cgroups(id));
			if (String(file).endsWith("/configuration.mjs"))
				return Buffer.from("synthetic-secret-config");
			throw Object.assign(new Error("fixture"), { code: "ENOENT" });
		},
	);
	expect(actual).toEqual({
		sourceSha: source,
		manifestRevision: 125,
		containerId: id,
		assemblySha256: "c".repeat(64),
		files: { "configuration.mjs": digest("synthetic-secret-config") },
	});
	expect(new Set(reads).size).toBe(6);
	expect(JSON.stringify(actual)).not.toContain("synthetic-secret-config");
});

it("returns no observation for unsupported or conflicting kernel identity and unavailable required files", () => {
	for (const sample of [
		"0::/\n",
		cgroups(id) + cgroups("f".repeat(64)),
		cgroups(id + "abcd"),
	]) {
		expect(
			readNetworkMountObservation(root, source, 125, "c".repeat(64), () =>
				Buffer.from(sample),
			),
		).toBeUndefined();
	}
	expect(
		readNetworkMountObservation(root, source, 125, "c".repeat(64), (file) => {
			if (file === "/proc/self/cgroup") return Buffer.from(cgroups(id));
			throw Object.assign(new Error("fixture"), { code: "ENOENT" });
		}),
	).toBeUndefined();
});
