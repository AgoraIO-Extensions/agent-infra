import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { BrowserCapabilityDeclarationV1Schema } from "../../packages/contracts/src/runtime/browser-capability.ts";
import { fixture } from "./preview-release-fixture.mjs";

// Extract only the approved object literal, without executing the recovery CLI
// or keeping another copy of the declaration.
export function approvedBytes() {
	const file = readFileSync(
		new URL("../preview-recovery.test.mjs", import.meta.url),
		"utf8",
	);
	const scenario = file.split(
		'test("the real preview CLI rechecks recovery before the original first write and reports both outcomes"',
	)[1];
	const literal = /const declaration = (\{[\s\S]*?\n\t\});/.exec(scenario)[1];
	const input = JSON.parse(
		literal.replace(/(\w+):/g, '"$1":').replace(/,\s*}/g, "}"),
	);
	return JSON.stringify(BrowserCapabilityDeclarationV1Schema.parse(input));
}

export function p3Release(t) {
	const x = fixture(t, {
		sha: "510c6e9f731700ef4689ea7ead376f42ce6974b6",
		branch: "main",
	});
	const prefix = "c".repeat(64);
	x.env.PREVIEW_SITE_PRECHECK = `51/1/none/install/50/${prefix}/${"d".repeat(64)}~aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa~${"e".repeat(64)}`;
	const jobs = x.replies.get("actions/runs/71/attempts/1/jobs?per_page=100")[0];
	jobs.jobs.push(x.job(x.prepare, "registry_target", 11, 1));
	jobs.total_count++;
	const registry = {
		...x.prepareArtifacts[0],
		name: "preview-registry-target-1",
		id: 7111,
	};
	x.prepareArtifacts.push(registry);
	x.files.set(registry.id, {
		file: "preview-registry-target.json",
		value: {
			slot: "p3",
			sourceSha: x.inputs.source_sha,
			run: "71",
			attempt: "1",
			prefixSha256: prefix,
		},
	});
	const bytes = approvedBytes();
	const digest = createHash("sha256").update(bytes).digest("hex");
	Object.assign(x.inputs, { slot: "p3", browser_declaration: bytes });
	writeFileSync(x.env.GITHUB_EVENT_PATH, JSON.stringify({ inputs: x.inputs }));
	x.prepare.display_title = "preview-images | p3";
	x.receipt.previewSlot = "p3";
	Object.assign(x.files.get(x.prepareArtifacts[0].id).value, {
		slot: "p3",
		previewSlot: "p3",
		browserDeclarationSha256: digest,
	});
	for (const row of x.rows) {
		if (
			[
				"agent-runtime-pi",
				"agent-runtime-claude",
				"agent-runtime-opencode",
			].includes(row.name)
		)
			row.browserDeclarationSha256 = digest;
	}
	return x;
}
