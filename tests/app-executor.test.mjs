import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
	appSourceExports,
	appSourceModules,
	composeAppChart,
	dispatchSha,
	loadAppSourceModule,
	loadAppSourceScripts,
	requireAppSourceChart,
} from "../deploy/ack/app-executor.ts";

const repositoryRoot = fileURLToPath(new URL("..", import.meta.url));
const dispatchAck = fileURLToPath(new URL("../deploy/ack", import.meta.url));
const chartModule = "deploy/ack/chart";
const scripts = appSourceModules.slice(1);
const exportsOf = (names) =>
	names.map((name) => `export function ${name}() {}\n`).join("");

function tempRoot(t) {
	const root = mkdtempSync(join(tmpdir(), "app-source-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	return root;
}

// A minimal App source with a chart and both scripts exporting every called function.
function appSource(t) {
	const root = tempRoot(t);
	mkdirSync(join(root, "deploy/ack/chart/templates"), { recursive: true });
	writeFileSync(join(root, "deploy/ack/chart/Chart.yaml"), "app-chart\n");
	writeFileSync(join(root, "deploy/ack/chart/templates/a.yaml"), "a: 1\n");
	for (const script of scripts)
		writeFileSync(join(root, script), exportsOf(appSourceExports[script]));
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
	assert.deepEqual(appSourceModules, [
		chartModule,
		"deploy/ack/template-model-preflight.mjs",
		"deploy/ack/template-validation.mjs",
	]);
	assert.deepEqual(appSourceExports, {
		"deploy/ack/template-model-preflight.mjs": [
			"validateTemplatePreflightJob",
			"prepareDeployedTemplatePreflightJob",
			"renderTemplatePreflightPod",
		],
		"deploy/ack/template-validation.mjs": [
			"templatePreflightValidationReceipt",
			"assertTemplateCapacityReceipt",
			"readTemplateValidationAdoptionInputs",
			"validateTemplateValidationExpectations",
		],
	});
	assert.deepEqual(requireAppSourceChart(repositoryRoot, "X"), [chartModule]);
	assert.deepEqual(await loadAppSourceScripts(repositoryRoot, "X"), scripts);
});

test("#5506 an App source chart that is missing or reaches outside its checkout is refused with the caller's code", (t) => {
	const refused = (root, label) =>
		assert.throws(
			() => requireAppSourceChart(root, "FIXTURE_UNSUPPORTED"),
			{ message: "FIXTURE_UNSUPPORTED" },
			label,
		);
	assert.deepEqual(requireAppSourceChart(appSource(t), "FIXTURE_UNSUPPORTED"), [
		chartModule,
	]);
	const outside = tempRoot(t);
	writeFileSync(join(outside, "secret.yaml"), "outside\n");
	const cases = {
		"no chart": (root) => rmSync(join(root, chartModule), { recursive: true }),
		"chart is a file": (root) => {
			rmSync(join(root, chartModule), { recursive: true });
			writeFileSync(join(root, chartModule), "");
		},
		"chart is a symlink": (root) => {
			const chart = join(outside, `chart-${Math.random()}`);
			renameSync(join(root, chartModule), chart);
			symlinkSync(chart, join(root, chartModule));
		},
		"chart without Chart.yaml": (root) =>
			rmSync(join(root, chartModule, "Chart.yaml")),
		"Chart.yaml is a symlink": (root) => {
			rmSync(join(root, chartModule, "Chart.yaml"));
			symlinkSync(
				join(outside, "secret.yaml"),
				join(root, chartModule, "Chart.yaml"),
			);
		},
		"a chart file is a symlink": (root) =>
			symlinkSync(
				join(outside, "secret.yaml"),
				join(root, chartModule, "templates/secret.yaml"),
			),
		"a chart directory is a symlink": (root) =>
			symlinkSync(outside, join(root, chartModule, "files")),
		"deploy/ack is a symlink": (root) => {
			const ack = join(outside, `ack-${Math.random()}`);
			renameSync(join(root, "deploy/ack"), ack);
			symlinkSync(ack, join(root, "deploy/ack"));
		},
		"deploy is a symlink": (root) => {
			const deploy = join(outside, `deploy-${Math.random()}`);
			renameSync(join(root, "deploy"), deploy);
			symlinkSync(deploy, join(root, "deploy"));
		},
	};
	for (const [label, change] of Object.entries(cases)) {
		const root = appSource(t);
		change(root);
		refused(root, label);
	}
});

test("#5506 an App source script that is missing, linked, fails to import or lacks a called function is refused", async (t) => {
	const script = "deploy/ack/template-validation.mjs";
	const names = appSourceExports[script];
	const refused = async (root, label) => {
		await assert.rejects(
			loadAppSourceModule(root, script, names, "FIXTURE_UNSUPPORTED"),
			{ message: "FIXTURE_UNSUPPORTED" },
			label,
		);
		await assert.rejects(
			loadAppSourceScripts(root, "FIXTURE_UNSUPPORTED"),
			{ message: "FIXTURE_UNSUPPORTED" },
			label,
		);
	};
	const outside = tempRoot(t);
	writeFileSync(join(outside, "validation.mjs"), exportsOf(names));
	const cases = {
		missing: (file) => rmSync(file),
		"a directory": (file) => {
			rmSync(file);
			mkdirSync(file);
		},
		"a symlink": (file) => {
			rmSync(file);
			symlinkSync(join(outside, "validation.mjs"), file);
		},
		"zero exports": (file) => writeFileSync(file, "// no exports\n"),
		"a non-function export": (file) =>
			writeFileSync(
				file,
				`${exportsOf(names.slice(1))}export const ${names[0]} = 1;\n`,
			),
		"one function missing": (file) =>
			writeFileSync(file, exportsOf(names.slice(1))),
		"a syntax error": (file) =>
			writeFileSync(file, `${exportsOf(names)}export function (\n`),
		"a missing dependency": (file) =>
			writeFileSync(
				file,
				`import "./absent-dependency.mjs";\n${exportsOf(names)}`,
			),
	};
	for (const [label, change] of Object.entries(cases)) {
		const root = appSource(t);
		change(join(root, script));
		await refused(root, label);
	}
	const linkedAck = appSource(t);
	const ack = join(outside, "ack");
	renameSync(join(linkedAck, "deploy/ack"), ack);
	symlinkSync(ack, join(linkedAck, "deploy/ack"));
	await refused(linkedAck, "deploy/ack is a symlink");

	// The failure keeps the import error as its cause for the protected log.
	const broken = appSource(t);
	writeFileSync(join(broken, script), 'import "./absent-dependency.mjs";\n');
	const error = await loadAppSourceModule(
		broken,
		script,
		names,
		"FIXTURE_UNSUPPORTED",
	).catch((caught) => caught);
	assert.equal(error.cause?.code, "ERR_MODULE_NOT_FOUND");
});

test("#5506 a loaded App source script is the App's own module, never the dispatch module", async (t) => {
	const app = appSource(t);
	const script = "deploy/ack/template-validation.mjs";
	writeFileSync(
		join(app, script),
		`${exportsOf(appSourceExports[script])}export const origin = "app";\n`,
	);
	const module = await loadAppSourceModule(
		app,
		script,
		appSourceExports[script],
		"FIXTURE_UNSUPPORTED",
	);
	assert.equal(module.origin, "app");
	assert.deepEqual(await loadAppSourceScripts(app, "FIXTURE_UNSUPPORTED"), [
		...scripts,
	]);
});

test("#5506 each App source script is recorded once it loads, so a later refusal keeps the earlier ones", async (t) => {
	const [first, second] = scripts;
	const broken = (script) => {
		const root = appSource(t);
		writeFileSync(join(root, script), "// no exports\n");
		return root;
	};
	for (const [root, expected] of [
		[broken(second), [chartModule, first]],
		[broken(first), [chartModule]],
	]) {
		const loaded = [chartModule];
		await assert.rejects(
			loadAppSourceScripts(root, "FIXTURE_UNSUPPORTED", loaded),
			{ message: "FIXTURE_UNSUPPORTED" },
		);
		assert.deepEqual(loaded, expected);
	}
	const loaded = [chartModule];
	assert.equal(
		await loadAppSourceScripts(appSource(t), "FIXTURE_UNSUPPORTED", loaded),
		loaded,
	);
	assert.deepEqual(loaded, appSourceModules);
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
	// The copy holds the App chart's own files.
	const copied = composeAppChart(root, dispatchAck, join(tempRoot(t), "copy"));
	assert.equal(
		readFileSync(join(copied, "templates/a.yaml"), "utf8"),
		"a: 1\n",
	);
	assert.ok(lstatSync(join(copied, "templates/a.yaml")).isFile());
});

test("#5506 the private entry's publication commands run through the composed chart and fail to their caller", (t) => {
	const chart = composeAppChart(
		appSource(t),
		dispatchAck,
		join(tempRoot(t), "app-chart"),
	);
	// The private entry runs `node "$AGENT_INFRA_CHART_DIR/../<entry>"` and stops when it exits non-zero.
	// Invalid arguments fail inside each entry's main, which runs only when the link resolves to it.
	for (const [entry, message] of [
		[
			"template-publication-run.ts",
			"PRODUCTION_PUBLICATION_CHANNEL_UNAVAILABLE\n",
		],
		["template-publication-deploy.ts", "publication values are required\n"],
	]) {
		const path = join(chart, "..", entry);
		assert.ok(lstatSync(path).isSymbolicLink(), entry);
		const run = spawnSync(process.execPath, [path], {
			cwd: tempRoot(t),
			encoding: "utf8",
			timeout: 60_000,
		});
		assert.equal(run.status, 1, `${entry}: ${run.stderr}`);
		assert.equal(run.stdout, "", entry);
		assert.equal(run.stderr, message, entry);
	}
});
