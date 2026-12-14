import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
	appendFileSync,
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const hashes = {
	crane: "0ab7a1d6932a213aed964ce97666c3077fe691c8606413674a8b3e0b9ec4cda0",
	gh: "79e7ab5db738c48777b696e374f8b428f0647debfb424f44d2f426370407fe2f",
};

function fixture({
	badHash = false,
	downloadFails = false,
	resume = false,
	cached = {},
} = {}) {
	const root = mkdtempSync(join(tmpdir(), "mirror-tools-"));
	const bin = join(root, "bin");
	const cache = join(root, "image-cache");
	mkdirSync(cache);
	const requests = join(root, "requests");
	writeFileSync(requests, "");
	// Relocate the immutable image path inside the isolated fixture, with no
	// environment override on the production installer.
	const installer = join(root, ".github/scripts/install-mirror-tools.sh");
	mkdirSync(join(installer, ".."), { recursive: true });
	mkdirSync(join(root, "deploy/ack"), { recursive: true });
	writeFileSync(
		installer,
		readFileSync(
			new URL("../.github/scripts/install-mirror-tools.sh", import.meta.url),
			"utf8",
		).replace("/opt/deploy-tool-archives", cache),
	);
	writeFileSync(
		join(root, "deploy/ack/fetch-deploy-tool.sh"),
		readFileSync(
			new URL("../deploy/ack/fetch-deploy-tool.sh", import.meta.url),
		),
	);
	mkdirSync(bin);
	const paths = { crane: "crane", gh: "gh_2.105.0_linux_amd64/bin/gh" };
	for (const [name, file] of Object.entries(paths)) {
		mkdirSync(join(root, "payload", file, ".."), { recursive: true });
		writeFileSync(join(root, "payload", file), "#!/bin/sh\nexit 0\n");
		chmodSync(join(root, "payload", file), 0o755);
		execFileSync("tar", ["-czf", join(root, `${name}.tgz`), file], {
			cwd: join(root, "payload"),
		});
	}
	for (const [name, state] of Object.entries(cached)) {
		const imageArchive = join(cache, `mirror-${name}.tgz`);
		const archive = readFileSync(join(root, `${name}.tgz`));
		if (state === "symlink") {
			symlinkSync(join(root, `${name}.tgz`), imageArchive);
		} else {
			writeFileSync(
				imageArchive,
				state === "truncated" ? archive.subarray(0, 32) : archive,
			);
			if (state === "wrong-digest") appendFileSync(imageArchive, "invalid");
			chmodSync(imageArchive, state === "writable" ? 0o644 : 0o444);
		}
	}
	const stub = (name, body) => {
		writeFileSync(join(bin, name), `#!/usr/bin/env node\n${body}`);
		chmodSync(join(bin, name), 0o755);
	};
	stub(
		"curl",
		`
const fs=require('node:fs');const a=process.argv.slice(2);
const url=a.find(x=>x.startsWith('https://'));
const name=url==='https://api.github.com/repos/cli/cli/releases/assets/761188566'?'gh':url==='https://api.github.com/repos/google/go-containerregistry/releases/assets/543544389'?'crane':undefined;
if(!name)process.exit(9);
fs.appendFileSync(${JSON.stringify(requests)}, name+'\\n');
const option = (key) => a.includes(key) ? a[a.indexOf(key) + 1] : undefined;
for (const [key, value] of [['--connect-timeout','10'], ['--max-time','240'], ['--speed-limit','1024'], ['--speed-time','20']]) {
  if (option(key) !== value) process.exit(10);
}
if (!a.includes('--continue-at') || option('--continue-at') !== '-') process.exit(10);
if (a[0] !== '--disable' || !a.includes('--no-show-error')) process.exit(10);
const output = a[a.indexOf('--output') + 1];
const payload = fs.readFileSync(${JSON.stringify(root)}+'/'+name+'.tgz');
const stateFile = ${JSON.stringify(root)}+'/'+name+'.attempt';
const attempt = fs.existsSync(stateFile) ? Number(fs.readFileSync(stateFile, 'utf8')) : 0;
if(${downloadFails}){
  fs.writeFileSync(output, "synthetic-private-tool-download");
  process.stderr.write("synthetic-private-tool-download\\n");
  process.exit(28);
}
if(${resume} && name === 'crane' && attempt === 0) {
  fs.writeFileSync(output, payload.subarray(0, Math.ceil(payload.length / 2)));
  fs.writeFileSync(stateFile, '1');
  process.exit(28);
}
const existing = fs.existsSync(output) ? fs.statSync(output).size : 0;
if(${resume} && name === 'crane' && attempt > 0 && existing === 0) process.exit(34);
if (existing > payload.length) process.exit(33);
fs.appendFileSync(output, payload.subarray(existing));
process.stdout.write('200');
`,
	);
	// The process boundary supplies the checksum result; production still uses coreutils.
	stub(
		"sha256sum",
		`
const fs = require("node:fs");
const f = process.argv.at(-1);
const name = f.includes("gh.tgz") ? "gh" : "crane";
const officialFixture = fs.readFileSync(${JSON.stringify(root)} + "/" + name + ".tgz");
const actual = fs.readFileSync(f);
const trusted = actual.equals(officialFixture) && !${badHash};
process.stdout.write((trusted ? ${JSON.stringify(hashes)}[name] : "0".repeat(64)) + "  " + f + "\\n");
`,
	);
	stub(
		"stat",
		`
const fs = require("node:fs");
const path = process.argv.at(-1);
const st = fs.lstatSync(path);
const owner = path.endsWith("image-cache") ? "0:0:555" : "0:0:" + (st.mode & 0o777).toString(8);
process.stdout.write(owner + "\\n");
`,
	);
	const output = join(root, "github-path");
	return {
		root,
		output,
		requests: () => readFileSync(requests, "utf8").split("\n").filter(Boolean),
		run: () =>
			spawnSync("bash", [installer], {
				encoding: "utf8",
				timeout: 10_000,
				env: {
					...process.env,
					BASH_ENV: "/dev/null",
					PATH: `${bin}:${process.env.PATH}`,
					RUNNER_TEMP: root,
					GITHUB_PATH: output,
				},
			}),
		close: () => rmSync(root, { recursive: true, force: true }),
	};
}

test("mirror tools install pinned assets before publishing their executable path", (t) => {
	const f = fixture();
	t.after(f.close);
	const result = f.run();
	assert.equal(result.status, 0, result.stderr);
	assert.deepEqual(f.requests(), ["crane", "gh"]);
	assert.equal(
		readFileSync(f.output, "utf8").trim(),
		join(f.root, "mirror-tools/bin"),
	);
	for (const name of ["crane", "gh"]) {
		assert.equal(spawnSync(join(f.root, "mirror-tools/bin", name)).status, 0);
	}
});

test("a wrong tool checksum fails before making any downloaded tool available", (t) => {
	const f = fixture({ badHash: true });
	t.after(f.close);
	const result = f.run();
	assert.notEqual(result.status, 0);
	assert.match(result.stderr, /MIRROR_TOOL_CHECKSUM_MISMATCH/u);
	assert.deepEqual(f.requests(), ["crane"]);
	assert.equal(existsSync(f.output), false);
	assert.deepEqual(readdirSync(join(f.root, "mirror-tools/bin")), []);
});

test("an exhausted download returns a named error and publishes no executable path", (t) => {
	const f = fixture({ downloadFails: true });
	t.after(f.close);
	const result = f.run();
	assert.notEqual(result.status, 0);
	assert.match(result.stderr, /MIRROR_TOOL_DOWNLOAD_FAILED/u);
	assert.doesNotMatch(
		result.stderr + result.stdout,
		/synthetic-private-tool-download/u,
	);
	assert.deepEqual(f.requests(), ["crane", "crane", "crane", "crane"]);
	assert.equal(existsSync(f.output), false);
	assert.deepEqual(readdirSync(join(f.root, "mirror-tools")), ["bin"]);
});

test("a slow tool download resumes its partial archive before publishing its path", (t) => {
	const f = fixture({ resume: true });
	t.after(f.close);
	const result = f.run();
	assert.equal(result.status, 0, result.stderr);
	assert.equal(
		readFileSync(f.output, "utf8").trim(),
		join(f.root, "mirror-tools/bin"),
	);
	assert.equal(spawnSync(join(f.root, "mirror-tools/bin", "crane")).status, 0);
	assert.deepEqual(f.requests(), ["crane", "crane", "gh"]);
});

test("mirror tools use the complete Runner archive cache without a network request", (t) => {
	const f = fixture({
		cached: { crane: "valid", gh: "valid" },
		downloadFails: true,
	});
	t.after(f.close);
	const result = f.run();
	assert.equal(result.status, 0, result.stderr);
	assert.deepEqual(f.requests(), []);
	for (const name of ["crane", "gh"]) {
		assert.equal(spawnSync(join(f.root, "mirror-tools/bin", name)).status, 0);
	}
});

for (const [name, cached, requests] of [
	["only gh is cached", { gh: "valid" }, ["crane"]],
	["only crane is cached", { crane: "valid" }, ["gh"]],
	[
		"crane has the wrong digest",
		{ crane: "wrong-digest", gh: "valid" },
		["crane"],
	],
	["gh is truncated", { crane: "valid", gh: "truncated" }, ["gh"]],
	["gh is a symbolic link", { crane: "valid", gh: "symlink" }, ["gh"]],
	["gh is writable by its owner", { crane: "valid", gh: "writable" }, ["gh"]],
]) {
	test(`mirror tools fetch only the unavailable archive when ${name}`, (t) => {
		const f = fixture({ cached });
		t.after(f.close);
		const result = f.run();
		assert.equal(result.status, 0, result.stderr);
		assert.deepEqual(f.requests(), requests);
		for (const tool of ["crane", "gh"]) {
			assert.equal(spawnSync(join(f.root, "mirror-tools/bin", tool)).status, 0);
		}
	});
}
