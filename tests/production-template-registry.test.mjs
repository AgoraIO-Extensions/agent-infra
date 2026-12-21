import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
	copyFileSync,
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { fixturePublication } from "./support/production-template-preflight-fixture.mjs";

const repo = "AgoraIO-Extensions/agent-infra";
const ref = "refs/heads/main";
const workflow = repo + "/.github/workflows/deploy-production.yml@" + ref;
const validator = "deploy/ack/standard-template-registry-preflight.ts";
const entry = fileURLToPath(
	new URL("../deploy/ack/production-template-registry.ts", import.meta.url),
);
const repoFile = (file) =>
	fileURLToPath(new URL("../" + file, import.meta.url));
const rootModules = repoFile("node_modules");
const b64 = (text) => Buffer.from(text).toString("base64");
const checkedDocument = {
	kind: "ConfigMap",
	metadata: { name: "last-document" },
};
const namespace = "agent-infra";
const failure = {
	status: "failed",
	failureCode: "STANDARD_TEMPLATE_REGISTRY_INPUT_INVALID",
	consumer: "shared",
	businessVerified: false,
};
const rejected = {
	status: "failed",
	failureCode: "STANDARD_TEMPLATE_REGISTRY_BINDING_INVALID",
	consumer: "worker",
	businessVerified: false,
};
const allowed = {
	status: "passed",
	templateBindings: 5,
	businessVerified: false,
};
const binding = {
	endpoint: "https://registry.example.test",
	imageReferencePrefix: "registry.example.test",
	repositories: ["codex", "claude", "opencode", "pi"].map(
		(id) => "team/agent-runtime-" + id,
	),
	authentication: {
		realm: "https://auth.example.test/service/token",
		service: "fixture",
	},
	credentialsSecretRef: {
		name: "standard-template-admission",
		key: "identity.json",
	},
};
const currentTemplates = Object.fromEntries(
	["codex", "claude", "opencode", "pi"].map((id, index) => [
		id,
		{
			repository: `registry.example.test/team/agent-runtime-${id}`,
			digest: `sha256:${String(index + 1).repeat(64)}`,
		},
	]),
);
const retained = {
	templateId: "claude",
	imageRepository: currentTemplates.claude.repository,
	imageDigest: "sha256:" + "5".repeat(64),
};
const identity = {
	kind: "Secret",
	metadata: { name: binding.credentialsSecretRef.name },
	data: { "identity.json": "fixture-only-do-not-print" },
};

const git = (cwd, ...args) =>
	execFileSync("git", ["-C", cwd, ...args], {
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
	}).trim();
function commit(cwd) {
	git(cwd, "add", "--all");
	git(
		cwd,
		"-c",
		"user.name=Fixture",
		"-c",
		"user.email=fixture@example.test",
		"-c",
		"commit.gpgsign=false",
		"commit",
		"--quiet",
		"-m",
		"fixture",
	);
	return git(cwd, "rev-parse", "HEAD");
}

function fixture(
	t,
	{
		gate = "allow",
		appGate = "deny",
		archived = true,
		configured = true,
		renderedIdentity = true,
		queriedKey = "identity.json",
	} = {},
) {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "registry-dispatch-")));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const app = join(root, "app");
	const executor = join(root, "executor");
	const deployment = join(root, "deployment");
	const runner = join(root, "runner");
	const bin = join(root, "bin");
	const manifest = join(root, "manifest.yaml");
	const kubeconfig = join(root, "kubeconfig");
	const releaseFile = join(root, "release.json");
	const trace = join(root, "trace");
	function write(path, value, mode = 0o600) {
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(
			path,
			typeof value === "string" ? value : JSON.stringify(value),
			{ mode },
		);
	}
	const mark = `import { appendFileSync } from "node:fs"; const mark = name => appendFileSync(${JSON.stringify(trace)}, name + "\\n");`;
	const module = (
		origin,
		receipt,
	) => `${mark}\nmark(${JSON.stringify(origin)});\nexport function validateStandardTemplateRegistryDeploymentV1(input) {
		if (!input.documents.some(document => document.metadata?.name === "last-document") ||
		    !input.documents.some(document => document.kind === "Secret" && document.metadata?.name === "standard-template-admission") ||
		    input.namespace !== ${JSON.stringify(namespace)} || input.requiredRetainedTemplates?.length !== 1) throw new Error("incomplete fixture");
		return ${JSON.stringify(receipt)};
	}`;
	write(trace, "");
	mkdirSync(app);
	git(app, "init", "--quiet", "--template=");
	write(join(app, ".gitignore"), "node_modules\n");
	write(join(app, "package.json"), {
		name: "selected-app-fixture",
		type: "module",
	});
	if (appGate !== "missing")
		write(
			join(app, validator),
			module("app-gate", appGate === "allow" ? allowed : rejected),
		);
	if (gate === "real")
		cpSync(repoFile("deploy/ack/chart"), join(app, "chart"), {
			recursive: true,
		});
	const appSha = commit(app);
	symlinkSync(rootModules, join(app, "node_modules"), "dir");
	const dispatchCommit = join(root, "dispatch-commit");
	mkdirSync(dispatchCommit);
	git(dispatchCommit, "init", "--quiet", "--template=");
	write(join(dispatchCommit, ".gitignore"), "node_modules\n");
	write(
		join(dispatchCommit, ".github/workflows/deploy-production.yml"),
		"name: Production fixture\n",
	);
	write(join(dispatchCommit, "package.json"), {
		name: "dispatch-fixture",
		type: "module",
	});
	if (gate === "real") {
		for (const file of [
			validator,
			"deploy/ack/configuration-binding-guard.ts",
			"packages/image-registry/src/deployment.ts",
			"packages/image-registry/src/oci-image-registry.ts",
		]) {
			const path = join(dispatchCommit, file);
			mkdirSync(dirname(path), { recursive: true });
			copyFileSync(repoFile(file), path);
		}
	} else if (gate !== "missing") {
		write(
			join(dispatchCommit, validator),
			module("dispatch-gate", gate === "allow" ? allowed : rejected),
		);
	}
	const sha = commit(dispatchCommit);
	const tree = git(dispatchCommit, "rev-parse", "HEAD^{tree}");
	if (archived) {
		mkdirSync(executor);
		const archive = execFileSync("git", ["-C", dispatchCommit, "archive", sha]);
		execFileSync("tar", ["-x", "-C", executor], { input: archive });
		git(executor, "init", "--quiet", "--template=");
		git(
			executor,
			"-c",
			"core.autocrlf=false",
			"-c",
			"core.filemode=true",
			"add",
			"--force",
			"--all",
		);
		assert.equal(git(executor, "write-tree"), tree);
	} else {
		git(root, "clone", "--quiet", dispatchCommit, executor);
	}
	if (gate === "real") {
		symlinkSync(rootModules, join(executor, "node_modules"), "dir");
		symlinkSync(
			repoFile("packages/image-registry/node_modules"),
			join(executor, "packages/image-registry/node_modules"),
			"dir",
		);
	}
	const metadata = join(runner, "executor-commit.json");
	write(metadata, { sha, tree: { sha: tree } });
	const scope = {
		lane: { source: { sha: appSha }, namespace },
		imagePullSecretName: "node-pull",
		binding,
		currentTemplates,
		retainedTemplates: [retained],
		requiredRetainedTemplates: [retained],
	};
	write(
		join(deployment, "scripts/standard-template-registry-gate.mjs"),
		`${mark}\nexport function registryAdmissionInputs() { mark("inputs"); return ${JSON.stringify(configured ? scope : null)} ?? undefined; }`,
	);
	const release = fixturePublication(appSha);
	write(releaseFile, release);
	write(join(deployment, "environments/prod/lane.json"), {
		environment: "prod",
		release: "agent-infra",
		namespace,
		source: { sha: appSha },
		cluster: { kubeSystemUid: "fixture-cluster" },
		...(configured && { standardTemplateRegistry: binding }),
	});
	const tail = [...(renderedIdentity ? [identity] : []), checkedDocument]
		.map((value) => JSON.stringify(value))
		.join("\n---\n");
	if (gate === "real") {
		const custom = {
			endpoint: binding.endpoint,
			imageReferencePrefix: binding.imageReferencePrefix,
		};
		const bindings = Object.entries(currentTemplates).map(
			([templateId, image]) => ({
				templateId,
				imageRepository: image.repository,
				imageDigest: image.digest,
				imageReference: image.repository + "@" + image.digest,
			}),
		);
		const values = {
			standardTemplateRegistry: binding,
			configuration: {
				enabled: true,
				api: {
					"configuration.mjs": b64(
						`export const apiInput = ${JSON.stringify({ registry: custom, templates: bindings })};`,
					),
				},
				worker: {
					"configuration.mjs": b64(
						`export const workloadInput = ${JSON.stringify({
							registry: custom,
							templateModelBindings: [...bindings, retained],
							policy: { imagePullSecretName: "node-pull" },
						})};`,
					),
				},
			},
		};
		const output = execFileSync(
			"helm",
			[
				"template",
				"fixture",
				join(app, "chart"),
				"-n",
				namespace,
				"--kube-version",
				"1.36.0",
				"-f",
				"-",
			],
			{ encoding: "utf8", input: JSON.stringify(values) },
		);
		write(manifest, output + "\n---\n" + tail);
	} else {
		write(manifest, tail);
	}
	write(kubeconfig, "fixture kubeconfig");
	write(
		join(bin, "kubectl"),
		`#!${process.execPath}
const assert=require("node:assert/strict");
assert.deepEqual(process.argv.slice(2), ${JSON.stringify(["--kubeconfig", kubeconfig, "-n", namespace, "get", "secret", "standard-template-admission", "-o", "go-template={{range $key, $value := .data}}{{println $key}}{{end}}"])});
require("node:fs").appendFileSync(${JSON.stringify(trace)}, "keys\\n");
if (process.env.FIXTURE_REPLACE_RELEASE) {
	const fs = require("node:fs");
	const path = ${JSON.stringify(releaseFile)};
	fs.renameSync(path, path + ".old");
	fs.copyFileSync(path + ".old", path);
}
console.log(${JSON.stringify(queriedKey)});
`,
		0o700,
	);
	const env = {
		PATH: [bin, process.env.PATH].join(":"),
		HOME: root,
		TMPDIR: root,
		GITHUB_REPOSITORY: repo,
		GITHUB_EVENT_NAME: "workflow_dispatch",
		GITHUB_REF: ref,
		GITHUB_REF_PROTECTED: "true",
		GITHUB_WORKFLOW_REF: workflow,
		GITHUB_WORKFLOW_SHA: sha,
		GITHUB_SHA: sha,
		RUNNER_TEMP: runner,
		GITHUB_WORKSPACE: executor,
		AGENT_INFRA_SOURCE_WORKTREE: app,
		AGENT_INFRA_RELEASE_FILE: releaseFile,
	};
	function call(overrides = {}) {
		const result = spawnSync(
			process.execPath,
			[entry, "--deployment-root", deployment, "prod", manifest, kubeconfig],
			{
				env: { ...env, ...overrides },
				encoding: "utf8",
				timeout: 30_000,
			},
		);
		assert.equal(result.stderr, "");
		assert.ok(!result.stdout.includes("fixture-only-do-not-print"));
		return [result.status, JSON.parse(result.stdout)];
	}
	return {
		root,
		release,
		releaseFile,
		app,
		appSha,
		executor,
		sha,
		tree,
		metadata,
		manifest,
		write,
		call,
		trace: () => readFileSync(trace, "utf8").trim().split("\n").filter(Boolean),
	};
}

test("the protected archive's rejecting gate wins over the selected App's accepting gate", (t) => {
	const f = fixture(t, { gate: "deny", appGate: "allow" });
	assert.deepEqual(f.call(), [1, { ...rejected, sourceSha: f.appSha }]);
	assert.deepEqual(f.trace(), ["inputs", "dispatch-gate"]);
});

test("the protected checkout's accepting gate works with an old App without a gate", (t) => {
	const f = fixture(t, {
		appGate: "missing",
		archived: false,
		renderedIdentity: false,
	});
	assert.deepEqual(f.call(), [0, { ...allowed, sourceSha: f.appSha }]);
	assert.deepEqual(f.trace(), ["inputs", "keys", "dispatch-gate"]);
});

test("the protected archive admits the complete App render with the real Registry gate", (t) => {
	const f = fixture(t, { gate: "real", appGate: "deny" });
	assert.deepEqual(f.call(), [0, { ...allowed, sourceSha: f.appSha }]);
	assert.deepEqual(f.trace(), ["inputs"]);
});

test("an opted-out lane skips source, manifest and Kubernetes reads", (t) => {
	const f = fixture(t, { configured: false, renderedIdentity: false });
	rmSync(f.manifest);
	assert.deepEqual(f.call({ GITHUB_WORKSPACE: undefined }), [
		0,
		{
			status: "skipped",
			reason: "standard-template Registry not configured",
		},
	]);
	assert.deepEqual(f.trace(), ["inputs"]);
});

test("a missing dispatch gate does not fall back to an accepting App", (t) => {
	const f = fixture(t, {
		gate: "missing",
		appGate: "allow",
		renderedIdentity: false,
	});
	assert.deepEqual(f.call(), [1, failure]);
	assert.deepEqual(f.trace(), ["inputs"]);
});

test("workflow, commit, tree and worktree errors stop before gate loading or Secret lookup", async (t) => {
	for (const [name, setup] of [
		[
			"different workflow",
			() => ({
				GITHUB_WORKFLOW_REF: workflow.replace(
					"deploy-production",
					"preview-deploy",
				),
			}),
		],
		["unprotected ref", () => ({ GITHUB_REF_PROTECTED: "false" })],
		[
			"wrong commit metadata",
			(f) => {
				f.write(f.metadata, { sha: "2".repeat(40), tree: { sha: f.tree } });
			},
		],
		[
			"wrong tree",
			(f) => {
				f.write(f.metadata, { sha: f.sha, tree: { sha: "3".repeat(40) } });
			},
		],
		[
			"wrong exported tree",
			() => ({ AGENT_INFRA_NETWORKPOLICY_SOURCE_TREE: "0".repeat(40) }),
		],
		[
			"tracked worktree drift",
			(f) => {
				f.write(join(f.executor, validator), "throw Error('drift');");
			},
		],
		[
			"staged drift",
			(f) => {
				f.write(join(f.executor, "new.txt"), "drift");
				git(f.executor, "add", "new.txt");
			},
		],
		[
			"untracked drift",
			(f) => {
				f.write(join(f.executor, "new.txt"), "drift");
			},
		],
		[
			"present HEAD at another commit",
			(f) => {
				f.write(join(f.executor, "extra.txt"), "other");
				commit(f.executor);
			},
		],
		[
			"dirty App",
			(f) => {
				f.write(join(f.app, "package.json"), "{}");
			},
		],
		[
			"wrong selected App",
			(f) => ({ AGENT_INFRA_SOURCE_WORKTREE: f.executor }),
		],
	]) {
		await t.test(name, (caseTest) => {
			const f = fixture(caseTest, {
				appGate: "allow",
				renderedIdentity: false,
				archived: name !== "present HEAD at another commit",
			});
			const overrides = setup(f);
			assert.deepEqual(f.call(overrides), [1, failure]);
			assert.deepEqual(f.trace(), ["inputs"]);
		});
	}
});

test("the read-only query checks the one required Secret key before admission", (t) => {
	const f = fixture(t, {
		renderedIdentity: false,
		queriedKey: "different.json",
	});
	assert.deepEqual(f.call(), [1, failure]);
	assert.deepEqual(f.trace(), ["inputs", "keys"]);
});

test("an invalid trailing manifest document stops the gate and Secret lookup", (t) => {
	const f = fixture(t, { renderedIdentity: false });
	f.write(f.manifest, readFileSync(f.manifest, "utf8") + "\n---\ninvalid: [");
	assert.deepEqual(f.call(), [1, failure]);
	assert.deepEqual(f.trace(), ["inputs"]);
});

test("a dispatch gate lacking its own image-registry dependencies fails without loading the App gate", (t) => {
	const f = fixture(t, { gate: "real", appGate: "allow" });
	rmSync(join(f.executor, "packages/image-registry/node_modules"));
	assert.deepEqual(f.call(), [1, failure]);
	assert.deepEqual(f.trace(), ["inputs"]);
});

test("the configured Registry confirms the release after the read-only Secret query", (t) => {
	const f = fixture(t, { renderedIdentity: false });
	assert.deepEqual(f.call(), [0, { ...allowed, sourceSha: f.appSha }]);
	assert.deepEqual(f.trace(), ["inputs", "keys", "dispatch-gate"]);

	const before = readFileSync(f.releaseFile);
	assert.deepEqual(f.call({ FIXTURE_REPLACE_RELEASE: "1" }), [1, failure]);
	assert.deepEqual(readFileSync(f.releaseFile), before);
	assert.ok(existsSync(f.releaseFile + ".old"));
	assert.deepEqual(f.trace().slice(3), ["inputs", "keys"]);
});

test("an explicit wrong publication does not use the valid historical lane or query the cluster", (t) => {
	const f = fixture(t, { renderedIdentity: false });
	f.write(f.releaseFile, {
		...f.release,
		source: { ...f.release.source, previewSlot: "p1" },
	});
	assert.deepEqual(f.call(), [1, failure]);
	assert.deepEqual(f.trace(), []);
});
