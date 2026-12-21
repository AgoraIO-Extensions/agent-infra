import assert from "node:assert/strict";
import {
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
import { dirname, join } from "node:path";
import test from "node:test";
import { productionInstallationInputs } from "../deploy/ack/runners/production-installation-inputs.ts";

const sha = "a".repeat(40);
const alternate = "b".repeat(40);
const changed = { message: "RUNNER_PRODUCTION_INSTALLATION_SOURCE_CHANGED" };
const invalid = { message: "RUNNER_PRODUCTION_INSTALLATION_INPUT_INVALID" };

function fixture(t) {
	const root = mkdtempSync(
		join(realpathSync(tmpdir()), "production-material-"),
	);
	t.after(() => rmSync(root, { force: true, recursive: true }));
	const secrets = join(root, ".secrets/prod");
	const source = join(root, "environments/prod/directory-source");
	const selected = join(secrets, "release-config", sha);
	const write = (path, content = "fixture") => {
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, content, { mode: 0o600 });
	};
	write(
		join(secrets, "secrets.json"),
		JSON.stringify({
			items: { sample: { keys: { value: "material/input" } } },
		}),
	);
	write(join(secrets, "material/input"));
	write(join(secrets, "material/installation.json"), "{}");
	const ready = () => {
		for (const template of ["codex", "claude", "opencode", "pi"])
			write(
				join(selected, "api", `template-validation-${template}.json`),
				"{}",
			);
		write(join(selected, "worker/execution-capacity-profiles.json"), "{}");
	};
	return { root, secrets, source, selected, write, ready };
}

test("legacy sources pin files used by each renderer input and ignore unrelated or hidden paths", (t) => {
	const { root, secrets, source, write } = fixture(t);
	const input = join(secrets, "material/input");
	const api = join(secrets, "config/api/configuration.mjs");
	const worker = join(secrets, "config/worker/feature.json");
	const operations = join(secrets, "config/operations/settings.json");
	const bindings = join(secrets, "image-bindings.json");
	const directory = join(source, "directory.json");
	write(api, "throw new Error('must not execute'); // @@IMAGE_");
	for (const path of [worker, operations, bindings, directory]) write(path);
	const check = productionInstallationInputs(root, sha);
	write(join(root, "documentation/readme"), "unrelated");
	write(join(secrets, "material/unreferenced"), "unrelated");
	write(join(secrets, "release-config", alternate, "api/hidden"), "unrelated");
	write(join(source, ".ignored"), "unrelated");
	assert.doesNotThrow(check);
	for (const path of [
		input,
		api,
		worker,
		operations,
		bindings,
		directory,
		join(secrets, "material/installation.json"),
	]) {
		const compare = productionInstallationInputs(root, sha);
		const original = readFileSync(path);
		write(path, "changed fixture");
		assert.throws(compare, changed);
		write(path, original);
	}
});

test("release-scoped inputs select bindings and overrides without adopting another release or the legacy fallback", (t) => {
	const { root, secrets, selected, write, ready } = fixture(t);
	ready();
	write(join(secrets, "config/worker/configuration.mjs"), "// @@IMAGE_");
	write(join(selected, "image-bindings.json"), "{}");
	const check = productionInstallationInputs(root, sha);
	write(join(secrets, "image-bindings.json"), "legacy");
	write(
		join(secrets, "release-config", alternate, "image-bindings.json"),
		"unselected",
	);
	write(join(selected, "api/future.json"), "unselected");
	assert.doesNotThrow(check);
	const override = join(selected, "api/template-validation-pi.json");
	rmSync(override);
	assert.throws(check, changed);
	assert.throws(() => productionInstallationInputs(root, sha), invalid);
	const pending = productionInstallationInputs(root, sha, { pending: true });
	write(override, "{}");
	assert.doesNotThrow(pending);
	write(join(selected, "image-bindings.json"), '{"changed":true}');
	assert.throws(pending, changed);
});

test("adding an optional source or selecting release-scoped material invalidates the original selection", (t) => {
	const { root, secrets, source, selected, write } = fixture(t);
	for (const path of [
		join(secrets, "config/api"),
		join(secrets, "config/operations"),
		source,
		selected,
	]) {
		const check = productionInstallationInputs(root, sha, { pending: true });
		mkdirSync(path, { recursive: true });
		assert.throws(check, changed);
	}
});

test("internal aliases are permitted and pinned even when replacement bytes match", (t) => {
	const { root, secrets, write } = fixture(t);
	const original = join(secrets, "material/input");
	const first = join(secrets, "material/first");
	const second = join(secrets, "material/second");
	renameSync(original, first);
	write(second);
	const indirect = join(secrets, "material/indirect");
	symlinkSync("first", indirect);
	symlinkSync("indirect", original);
	const check = productionInstallationInputs(root, sha);
	assert.doesNotThrow(check);
	rmSync(indirect);
	symlinkSync("second", indirect);
	assert.throws(check, changed);
	const current = productionInstallationInputs(root, sha);
	rmSync(original);
	symlinkSync("second", original);
	assert.throws(current, changed);
});

test("file and directory escape are rejected with fixed errors", (t) => {
	const { root, secrets, source, write } = fixture(t);
	const outside = join(root, "unrelated");
	write(join(outside, "input"));
	const input = join(secrets, "material/input");
	const check = productionInstallationInputs(root, sha);
	rmSync(input);
	symlinkSync(join(outside, "input"), input);
	assert.throws(check, changed);
	assert.throws(() => productionInstallationInputs(root, sha), invalid);
	rmSync(input);
	write(input);
	mkdirSync(dirname(source), { recursive: true });
	symlinkSync(outside, source);
	assert.throws(() => productionInstallationInputs(root, sha), invalid);
});

test("replacement and a new visible directory member are detected", (t) => {
	const { root, secrets, write } = fixture(t);
	const path = join(secrets, "config/worker/role.txt");
	write(path);
	const check = productionInstallationInputs(root, sha);
	write(join(secrets, "config/worker/new"), "");
	assert.throws(check, changed);
	const current = productionInstallationInputs(root, sha);
	rmSync(path);
	write(path);
	assert.throws(current, changed);
});
