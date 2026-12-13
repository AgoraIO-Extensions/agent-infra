import assert from "node:assert/strict";
import test from "node:test";
import {
	publicationIdFor,
	selectPublicationIds,
} from "../deploy/ack/release-publication-ids.ts";

const digest = (c) => `sha256:${c.repeat(64)}`;
const release = (changes = {}) => ({
	manifests: {
		"templates-amd64": {
			images: Object.fromEntries(
				["claude", "codex", "opencode", "pi"].map((id) => [
					id,
					{ digest: digest(changes[id] ?? "a") },
				]),
			),
		},
	},
});
const deployed = {
	deploymentRelease: { version: "v0.1.25", ...release() },
	automaticTemplatePublication: {
		enabled: true,
		publicationIds: {
			claude: "v0-1-22-claude",
			codex: "v0-1-25-codex",
			opencode: "v0-1-22-opencode",
			pi: "v0-1-22-pi",
		},
	},
};
const environment = {
	automaticTemplatePublication: {
		enabled: true,
		publicationIds: {
			claude: "hand-claude",
			codex: "hand-codex",
			opencode: "hand-opencode",
			pi: "hand-pi",
		},
	},
	// #5509 (2026-12-13): the administrator entry is no longer part of production publication.
	publicationAdminIngress: {
		publicationIds: ["hand-codex"],
		sourceNetwork: { address: "127.0.0.1", prefixLength: 32 },
	},
};
const select = (overrides = {}) =>
	selectPublicationIds({
		version: "v0.1.26",
		environment,
		deployed,
		release: release({ codex: "b" }),
		...overrides,
	});

test("#5509 AC-2 a template ID is the version with dashes and the template name", () => {
	assert.equal(publicationIdFor("v0.1.26", "codex"), "v0-1-26-codex");
	assert.equal(publicationIdFor("v10.0.3", "pi"), "v10-0-3-pi");
	for (const [version, template] of [
		["v0.1", "codex"],
		["0.1.26", "codex"],
		["v0.1.26-rc1", "codex"],
		["v01.1.26", "codex"],
		["v0.1.26", "other"],
	])
		assert.throws(
			() => publicationIdFor(version, template),
			/DEPLOY_PUBLICATION_IDS_INVALID/u,
		);
});

test("#5509 AC-2 the same tag yields the same IDs and a different tag a different ID for changed templates only", () => {
	const first = select();
	assert.deepEqual(first, select());
	assert.deepEqual(first, {
		values: {
			automaticTemplatePublication: {
				publicationIds: {
					claude: "v0-1-22-claude",
					codex: "v0-1-26-codex",
					opencode: "v0-1-22-opencode",
					pi: "v0-1-22-pi",
				},
			},
		},
		publicationIds: {
			claude: "v0-1-22-claude",
			codex: "v0-1-26-codex",
			opencode: "v0-1-22-opencode",
			pi: "v0-1-22-pi",
		},
		changed: ["codex"],
	});
	const next = select({ version: "v0.1.27" });
	assert.equal(next.publicationIds.codex, "v0-1-27-codex");
	assert.notEqual(next.publicationIds.codex, first.publicationIds.codex);
	for (const template of ["claude", "opencode", "pi"])
		assert.equal(next.publicationIds[template], first.publicationIds[template]);
});

test("#5509 an unchanged template keeps the deployed ID and the hand-written values are ignored", () => {
	const unchanged = select({ release: release() });
	assert.deepEqual(unchanged.changed, []);
	assert.deepEqual(
		unchanged.publicationIds,
		deployed.automaticTemplatePublication.publicationIds,
	);
	// A redeploy after the switch finds the new digest deployed and keeps its ID.
	const switched = structuredClone(deployed);
	switched.deploymentRelease = {
		version: "v0.1.26",
		...release({ codex: "b" }),
	};
	switched.automaticTemplatePublication.publicationIds.codex = "v0-1-26-codex";
	assert.deepEqual(
		select({ deployed: switched }).publicationIds.codex,
		"v0-1-26-codex",
	);
	assert.deepEqual(select({ deployed: switched }).changed, []);
});

test("#5509 the deployment repository still chooses the templates and never the administrator entry", () => {
	const piOnly = structuredClone(environment);
	delete piOnly.automaticTemplatePublication.publicationIds.codex;
	const selection = select({
		environment: piOnly,
		release: release({ codex: "b", pi: "c" }),
	});
	assert.deepEqual(selection.publicationIds, {
		claude: "v0-1-22-claude",
		opencode: "v0-1-22-opencode",
		pi: "v0-1-26-pi",
	});
	assert.deepEqual(selection.changed, ["pi"]);
	const several = select({ release: release({ codex: "b", claude: "c" }) });
	assert.deepEqual(several.changed, ["claude", "codex"]);
	for (const selected of [selection, several])
		assert.deepEqual(Object.keys(selected.values), [
			"automaticTemplatePublication",
		]);
});

test("#5509 no selection where the deployment repository values decide", () => {
	const policy = environment.automaticTemplatePublication;
	for (const [name, overrides] of [
		[
			"disabled",
			{
				environment: {
					automaticTemplatePublication: { ...policy, enabled: false },
				},
			},
		],
		["absent", { environment: {} }],
		[
			"staged",
			{
				environment: {
					automaticTemplatePublication: {
						...policy,
						bootstrapPrepareIds: { codex: "codex-1" },
					},
				},
			},
		],
		[
			"successor",
			{
				environment: {
					automaticTemplatePublication: {
						...policy,
						successorOf: { codex: "codex-0" },
					},
				},
			},
		],
		["first installation", { deployed: {} }],
		[
			"no deployed release",
			{
				deployed: {
					automaticTemplatePublication: deployed.automaticTemplatePublication,
				},
			},
		],
	])
		assert.equal(select(overrides), undefined, name);
});

test("#5509 a changed template without a release version cannot be selected", () => {
	for (const version of [undefined, "", "latest"])
		assert.throws(() => select({ version }), /DEPLOY_PUBLICATION_IDS_INVALID/u);
});
