import assert from "node:assert/strict";
import {
	cpSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
	appSourceModules,
	composeAppChart,
	dispatchSha,
	loadAppSourceModule,
	requireAppSourceModules,
} from "../deploy/ack/app-executor.ts";

const repositoryRoot = fileURLToPath(new URL("..", import.meta.url));
const dispatchAck = fileURLToPath(new URL("../deploy/ack", import.meta.url));
const preflightExports = [
	"validateTemplatePreflightJob",
	"prepareDeployedTemplatePreflightJob",
	"renderTemplatePreflightPod",
];
const validationExports = [
	"templatePreflightValidationReceipt",
	"assertTemplateCapacityReceipt",
	"readTemplateValidationAdoptionInputs",
	"validateTemplateValidationExpectations",
];

function tempRoot(t) {
	const root = mkdtempSync(join(tmpdir(), "app-source-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	return root;
}

// A minimal App source with every module as a regular file.
function appSource(t) {
	const root = tempRoot(t);
	mkdirSync(join(root, "deploy/ack/chart"), { recursive: true });
	writeFileSync(join(root, "deploy/ack/chart/Chart.yaml"), "app-chart\n");
	writeFileSync(join(root, "deploy/ack/template-model-preflight.mjs"), "");
	writeFileSync(join(root, "deploy/ack/template-validation.mjs"), "");
	return root;
}

test("#5506 the dispatch commit is the running commit", () => {
	const dispatch = "a".repeat(40);
	const running = "b".repeat(40);
	assert.equal(
		dispatchSha({ AGENT_INFRA_DISPATCH_SHA: dispatch, GITHUB_SHA: running }),
		running,
	);
	assert.equal(dispatchSha({}), undefined);
});

test("#5506 the repository's own App source modules satisfy the interface", async () => {
	assert.deepEqual(
		requireAppSourceModules(repositoryRoot, "X"),
		appSourceModules,
	);
	assert.deepEqual(appSourceModules, [
		"deploy/ack/chart",
		"deploy/ack/template-model-preflight.mjs",
		"deploy/ack/template-validation.mjs",
	]);
	const preflight = await loadAppSourceModule(
		repositoryRoot,
		"deploy/ack/template-model-preflight.mjs",
		preflightExports,
		"X",
	);
	const validation = await loadAppSourceModule(
		repositoryRoot,
		"deploy/ack/template-validation.mjs",
		validationExports,
		"X",
	);
	for (const name of preflightExports)
		assert.equal(typeof preflight[name], "function", name);
	for (const name of validationExports)
		assert.equal(typeof validation[name], "function", name);
});

test("#5506 a missing, symlinked or non-file App source module is refused with the caller's code", (t) => {
	const refused = (root, label) =>
		assert.throws(
			() => requireAppSourceModules(root, "FIXTURE_UNSUPPORTED"),
			{ message: "FIXTURE_UNSUPPORTED" },
			label,
		);
	assert.deepEqual(
		requireAppSourceModules(appSource(t), "FIXTURE_UNSUPPORTED"),
		appSourceModules,
	);

	let root = appSource(t);
	rmSync(join(root, "deploy/ack/chart"), { recursive: true });
	refused(root, "no chart");

	root = appSource(t);
	rmSync(join(root, "deploy/ack/chart"), { recursive: true });
	writeFileSync(join(root, "deploy/ack/chart"), "");
	refused(root, "chart is a file");

	root = appSource(t);
	const chart = join(tempRoot(t), "chart");
	cpSync(join(root, "deploy/ack/chart"), chart, { recursive: true });
	rmSync(join(root, "deploy/ack/chart"), { recursive: true });
	symlinkSync(chart, join(root, "deploy/ack/chart"));
	refused(root, "chart is a symlink");

	root = appSource(t);
	rmSync(join(root, "deploy/ack/chart/Chart.yaml"));
	refused(root, "chart without Chart.yaml");

	root = appSource(t);
	const manifest = join(tempRoot(t), "Chart.yaml");
	writeFileSync(manifest, "app-chart\n");
	rmSync(join(root, "deploy/ack/chart/Chart.yaml"));
	symlinkSync(manifest, join(root, "deploy/ack/chart/Chart.yaml"));
	refused(root, "Chart.yaml is a symlink");

	for (const module of appSourceModules.slice(1)) {
		root = appSource(t);
		rmSync(join(root, module));
		refused(root, `${module} missing`);
		mkdirSync(join(root, module));
		refused(root, `${module} is a directory`);
	}
});

test("#5506 an App source module without a used export is refused and never replaced by the dispatch module", async (t) => {
	const root = appSource(t);
	const file = join(root, "deploy/ack/template-validation.mjs");
	const load = () =>
		loadAppSourceModule(
			root,
			"deploy/ack/template-validation.mjs",
			["templatePreflightValidationReceipt"],
			"FIXTURE_UNSUPPORTED",
		);
	writeFileSync(file, "export const templatePreflightValidationReceipt = 1;\n");
	await assert.rejects(load(), { message: "FIXTURE_UNSUPPORTED" });

	const other = appSource(t);
	rmSync(join(other, "deploy/ack/template-validation.mjs"));
	await assert.rejects(
		loadAppSourceModule(
			other,
			"deploy/ack/template-validation.mjs",
			["templatePreflightValidationReceipt"],
			"FIXTURE_UNSUPPORTED",
		),
		{ message: "FIXTURE_UNSUPPORTED" },
	);

	const app = appSource(t);
	writeFileSync(
		join(app, "deploy/ack/template-validation.mjs"),
		'export function templatePreflightValidationReceipt() {}\nexport const origin = "app";\n',
	);
	const module = await loadAppSourceModule(
		app,
		"deploy/ack/template-validation.mjs",
		["templatePreflightValidationReceipt"],
		"FIXTURE_UNSUPPORTED",
	);
	assert.equal(module.origin, "app");
});

test("#5506 the composed chart copies the App chart beside the dispatch deploy entries", (t) => {
	const root = appSource(t);
	const target = join(tempRoot(t), "app-chart");
	mkdirSync(target);
	writeFileSync(join(target, "stray"), "");
	for (let round = 0; round < 2; round++) {
		const chart = composeAppChart(root, dispatchAck, target);
		assert.equal(chart, join(target, "deploy/ack/chart"));
		assert.ok(lstatSync(chart).isDirectory());
		assert.equal(
			readFileSync(join(chart, "Chart.yaml"), "utf8"),
			"app-chart\n",
		);
		for (const entry of [
			"template-publication-run.ts",
			"template-publication-deploy.ts",
			"production-evaluation-input.ts",
		])
			assert.equal(
				realpathSync(join(chart, "..", entry)),
				realpathSync(join(dispatchAck, entry)),
				entry,
			);
		for (const stray of [join(target, "stray"), join(chart, "stray")])
			assert.throws(() => lstatSync(stray), { code: "ENOENT" }, stray);
		writeFileSync(join(chart, "stray"), "");
	}
});
