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
	const events = join(root, "events");
	writeFileSync(events, "");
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
		writeFileSync(join(bin, name), `#!/bin/sh\n${body}`, { mode: 0o755 });
	};
	stub(
		"curl",
		String.raw`
[ "$1" = --disable ] || exit 10
while [ "$#" -gt 0 ]; do
	case "$1" in
		https://api.github.com/repos/cli/cli/releases/assets/761188566) name=gh ;;
		https://api.github.com/repos/google/go-containerregistry/releases/assets/543544389) name=crane ;;
		--connect-timeout) connect_timeout=$2; shift ;;
		--max-time) max_time=$2; shift ;;
		--speed-limit) speed_limit=$2; shift ;;
		--speed-time) speed_time=$2; shift ;;
		--continue-at) resume_at=$2; shift ;;
		--no-show-error) quiet=yes ;;
		--output) output=$2; shift ;;
	esac
	shift
done
[ -n "$name" ] || exit 9
printf '%s\n' "$name" >> "$MIRROR_TOOL_TEST_ROOT/events"
[ "$connect_timeout" = 10 ] && [ "$max_time" = 240 ] &&
	[ "$speed_limit" = 1024 ] && [ "$speed_time" = 20 ] &&
	[ "$resume_at" = - ] && [ "$quiet" = yes ] || exit 10

archive="$MIRROR_TOOL_TEST_ROOT/$name.tgz"
if ${downloadFails}; then
	printf '%s' synthetic-private-tool-download > "$output"
	printf '%s\n' synthetic-private-tool-download >&2
	exit 28
fi
if ${resume} && [ "$name" = crane ]; then
	state="$MIRROR_TOOL_TEST_ROOT/$name.attempt"
	if [ ! -e "$state" ]; then
		dd if="$archive" of="$output" bs=1 count=32 2>/dev/null || exit 9
		: > "$state"
		exit 28
	fi
	[ -s "$output" ] || exit 34
	existing=$(wc -c < "$output")
	dd if="$archive" bs=1 skip="$existing" 2>/dev/null >> "$output" || exit 9
else
	cp "$archive" "$output" || exit 9
fi
printf 200
`,
	);
	// The process boundary supplies the checksum result; production still uses coreutils.
	stub(
		"sha256sum",
		String.raw`
case "$1" in
	*gh.tgz*) name=gh; expected=${hashes.gh} ;;
	*) name=crane; expected=${hashes.crane} ;;
esac
if ${badHash} || ! cmp -s "$MIRROR_TOOL_TEST_ROOT/$name.tgz" "$1"; then
	expected=${"0".repeat(64)}
fi
printf '%s  %s\n' "$expected" "$1"
`,
	);
	stub(
		"stat",
		String.raw`
case "$3" in
	*/image-cache) permissions=555 ;;
	*) permissions=$(/usr/bin/stat ${process.platform === "darwin" ? "-f '%Lp'" : "-c '%a'"} "$3") || exit 9 ;;
esac
printf '0:0:%s\n' "$permissions"
`,
	);
	// Keep the installer retry schedule observable without wall-clock sleeps.
	stub("sleep", `printf 'sleep %s\\n' "$*" >> "$MIRROR_TOOL_TEST_ROOT/events"`);
	const output = join(root, "github-path");
	return {
		root,
		output,
		events: () => readFileSync(events, "utf8").split("\n").filter(Boolean),
		run: () => {
			const result = spawnSync("bash", [installer], {
				encoding: "utf8",
				timeout: 10_000,
				env: {
					...process.env,
					BASH_ENV: "/dev/null",
					PATH: `${bin}:${process.env.PATH}`,
					RUNNER_TEMP: root,
					GITHUB_PATH: output,
					MIRROR_TOOL_TEST_ROOT: root,
				},
			});
			if (result.error) throw result.error;
			return result;
		},
		close: () => rmSync(root, { recursive: true, force: true }),
	};
}

test("mirror tools install pinned assets before publishing their executable path", (t) => {
	const f = fixture();
	t.after(f.close);
	const result = f.run();
	assert.equal(result.status, 0, result.stderr);
	assert.deepEqual(f.events(), ["crane", "gh"]);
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
	assert.deepEqual(f.events(), ["crane"]);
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
	assert.deepEqual(f.events(), [
		"crane",
		"sleep 1",
		"crane",
		"sleep 2",
		"crane",
		"sleep 4",
		"crane",
	]);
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
	assert.deepEqual(f.events(), ["crane", "sleep 1", "crane", "gh"]);
});

test("mirror tools use the complete Runner archive cache without a network request", (t) => {
	const f = fixture({
		cached: { crane: "valid", gh: "valid" },
		downloadFails: true,
	});
	t.after(f.close);
	const result = f.run();
	assert.equal(result.status, 0, result.stderr);
	assert.deepEqual(f.events(), []);
	for (const name of ["crane", "gh"]) {
		assert.equal(spawnSync(join(f.root, "mirror-tools/bin", name)).status, 0);
	}
});

for (const [name, cached, events] of [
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
		assert.deepEqual(f.events(), events);
		for (const tool of ["crane", "gh"]) {
			assert.equal(spawnSync(join(f.root, "mirror-tools/bin", tool)).status, 0);
		}
	});
}
