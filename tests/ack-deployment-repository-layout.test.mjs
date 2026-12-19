import assert from "node:assert/strict";
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { deploymentRepositoryLayout } from "../deploy/ack/deployment-repository-layout.ts";

function checkout(t) {
	const root = mkdtempSync(join(tmpdir(), "ack-deployment-layout-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const repo = join(root, "checkout");
	mkdirSync(join(repo, "agent-infra"), { recursive: true });
	return {
		root,
		repo,
		create(path, mode = 0o600) {
			const file = join(repo, path);
			mkdirSync(dirname(file), { recursive: true });
			writeFileSync(file, "synthetic fixture", { mode });
		},
	};
}

test("deployment layout accepts environment data, credentials and the two environment adapters", (t) => {
	const h = checkout(t);
	h.create("agent-infra/values-test.yaml");
	h.create("agent-infra/runners/cluster/values.yaml");
	h.create("agent-infra/observability/cluster/nodes.json");
	h.create("agent-infra/environments/prod/directory-source/source.ts");
	h.create(
		"agent-infra/environments/p5/directory-source/bin/adapter.sh",
		0o700,
	);
	h.create("agent-infra/.secrets/p1/config/api/configuration.mjs");
	h.create("agent-infra/.secrets/p1/config/api/helper.mjs");
	h.create("agent-infra/.secrets/p1/config/worker/configuration.mjs");
	h.create("agent-infra/.secrets/p1/token", 0o000);
	h.create("unrelated-app/deploy.sh", 0o700);
	assert.deepEqual(deploymentRepositoryLayout(h.repo), []);
});

test("deployment layout lists scripts, executables and templates outside the permitted adapters", (t) => {
	const h = checkout(t);
	h.create("agent-infra/deploy.sh");
	h.create("agent-infra/environments/prod/directory-source-copy/adapter.ts");
	h.create("agent-infra/environments/p6/settings.json");
	h.create("agent-infra/observability/metrics/templates/deployment.yaml");
	h.create("agent-infra/observability/node-targets.py");
	h.create("agent-infra/runners/init");
	chmodSync(join(h.repo, "agent-infra/runners/init"), 0o700);
	h.create("agent-infra/scripts/helper.ts");
	h.create("agent-infra/.secrets/p2/config/api/subdir/helper.mjs");
	h.create("agent-infra/.secrets/p2/config/api/install.sh");
	h.create("agent-infra/.secrets/p2/config/web/configuration.mjs");
	h.create("agent-infra/.secrets/p2/configuration.mjs");
	h.create("agent-infra-old/notes.md");
	assert.deepEqual(deploymentRepositoryLayout(h.repo), [
		"agent-infra-old/",
		"agent-infra/.secrets/p2/config/api/install.sh",
		"agent-infra/.secrets/p2/config/api/subdir/helper.mjs",
		"agent-infra/.secrets/p2/config/web/configuration.mjs",
		"agent-infra/.secrets/p2/configuration.mjs",
		"agent-infra/deploy.sh",
		"agent-infra/environments/p6",
		"agent-infra/environments/prod/directory-source-copy/adapter.ts",
		"agent-infra/observability/metrics/templates/",
		"agent-infra/observability/node-targets.py",
		"agent-infra/runners/init",
		"agent-infra/scripts/helper.ts",
	]);
});

test("deployment layout reports unreadable paths and links without inspecting their targets", (t) => {
	const h = checkout(t);
	h.create("agent-infra/environments/p2");
	h.create("outside-app/private.sh");
	symlinkSync(
		join(h.repo, "outside-app"),
		join(h.repo, "agent-infra", ".secrets"),
	);
	symlinkSync(
		join(h.root, "missing.sh"),
		join(h.repo, "agent-infra", "broken.sh"),
	);
	assert.deepEqual(deploymentRepositoryLayout(h.repo), [
		"agent-infra/.secrets",
		"agent-infra/broken.sh",
		"agent-infra/environments/p2",
	]);
	const alias = join(h.root, "alias");
	symlinkSync(h.repo, alias);
	assert.deepEqual(deploymentRepositoryLayout(alias), [". (unreadable)"]);
	assert.deepEqual(deploymentRepositoryLayout(join(h.root, "absent")), [
		". (unreadable)",
	]);
});

test("deployment layout reports executables inside already flagged directories", (t) => {
	const h = checkout(t);
	h.create("agent-infra/templates/run.sh");
	h.create("agent-infra/templates/subdir/run", 0o700);
	h.create("agent-infra/environments/p6/run.sh");
	h.create("agent-infra/environments/p6/subdir/run", 0o700);
	h.create("outside-app/private.sh");
	symlinkSync(
		join(h.repo, "outside-app"),
		join(h.repo, "agent-infra", "templates", "linked"),
	);
	assert.deepEqual(deploymentRepositoryLayout(h.repo), [
		"agent-infra/environments/p6",
		"agent-infra/environments/p6/run.sh",
		"agent-infra/environments/p6/subdir/run",
		"agent-infra/templates/",
		"agent-infra/templates/linked",
		"agent-infra/templates/run.sh",
		"agent-infra/templates/subdir/run",
	]);
});
