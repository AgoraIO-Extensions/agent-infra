// Intercept the native client boundaries before any production module runs.
// Git, tar, file receipts, OCI verification and the publisher stay real.
import assert from "node:assert/strict";
import cp from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import "./pilot-control-boundary.mjs";

const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const digest = (bytes) => `sha256:${sha(bytes)}`;
const json = (data) => Buffer.from(JSON.stringify(data));
const execute = cp.execFileSync;
const stat = fs.lstatSync;
const real = fs.realpathSync;
const read = fs.readFileSync;
const commands = new Map(
	["skopeo", "docker"].map((name) => [`/usr/local/bin/${name}`, name]),
);
fs.realpathSync = Object.assign(
	(name, ...rest) => (commands.has(name) ? name : real(name, ...rest)),
	{ native: real.native },
);
fs.lstatSync = (name, ...rest) =>
	commands.has(name)
		? { uid: 0, isFile: () => true, mode: 0o555 }
		: stat(name, ...rest);
fs.readFileSync = (name, ...rest) =>
	commands.has(name) ? Buffer.from(commands.get(name)) : read(name, ...rest);

let state;
export function simulateImageClients(fixture) {
	state = fixture;
}

function github(args) {
	const path = args.at(-1).replace("repos/AgoraIO-Extensions/agent-infra/", "");

	if (path === "branches/main")
		return json({
			name: "main",
			protected: state.mode !== "unprotected",
			commit: { sha: state.main },
		});
	if (path === `compare/${state.main}...${state.main}`)
		return json({ status: "identical" });
	if (path.startsWith("contents/")) {
		const bytes = json(state.selection);
		return json({
			type: "file",
			path: "deploy/ack/pilot-selection.json",
			size: bytes.length,
			encoding: "base64",
			content: bytes.toString("base64"),
		});
	}
	if (path.includes("/artifacts?")) {
		const name = new URL(`https://synthetic.invalid/${path}`).searchParams.get(
			"name",
		);
		state.member = name.startsWith("mirror-receipt-")
			? "mirror-receipt.json"
			: name.startsWith("published-platform")
				? "published-platform-indexes.jsonl"
				: "published-indexes.jsonl";
		state.archive = Buffer.from(
			state.api.read(
				name.startsWith("mirror-receipt-") ? 321 : 123,
				name,
				state.member,
			),
		);
		return json({
			total_count: 1,
			artifacts: [
				{
					name,
					id: 18,
					size_in_bytes: state.archive.length,
					digest: digest(state.archive),
					expired: false,
				},
			],
		});
	}
	if (path === "actions/artifacts/18/zip") return state.archive;
	return json(state.api.json(path));
}

function docker(args) {
	const cmd = args[4];
	const arg = (k) => args[args.indexOf(k) + 1];
	const options = (k) => args.flatMap((x, i) => (x === k ? [args[i + 1]] : []));
	if (cmd === "load") return Buffer.alloc(0);
	if (cmd === "image") {
		if (args.at(-1) === state.base)
			return json([
				{
					RepoDigests: [state.base],
					Os: "linux",
					Architecture: state.mode === "wrong-base" ? "arm64" : "amd64",
				},
			]);
		return json([{ Id: state.configId, Os: "linux", Architecture: "amd64" }]);
	}
	if (cmd === "run") {
		assert.ok(
			args.includes("--network=none") &&
				args.includes("--read-only") &&
				args.includes("--pull=never"),
		);
		assert.equal(arg("--platform"), "linux/amd64");
		if (arg("--entrypoint") === "/bin/sh") {
			assert.equal(args.at(-3), state.base);
			assert.match(args.at(-1), /--offline --frozen-lockfile/);
			const binding = options("--mount").find((item) =>
				item.endsWith("dst=/source"),
			);
			const source = binding.split(",")[1].slice(4);
			assert.equal(fs.existsSync(join(source, ".git")), false);
			if (state.mode === "missing-dependency") throw Error("synthetic-private");
			if (state.mode === "source-drift")
				fs.writeFileSync(join(source, "packages/file"), "changed");
			const dist = join(source, "packages/model-catalog/dist");
			fs.mkdirSync(dist, { recursive: true });
			fs.writeFileSync(join(dist, "index.mjs"), "synthetic catalog");
			return Buffer.alloc(0);
		}
		assert.equal(args.at(-2), state.configId);
		state.probes++;
		return Buffer.from(
			state.mode === "probe" ? "synthetic-private" : "PILOT_IMAGE_CHECKED\n",
		);
	}
	assert.equal(cmd, "buildx");
	assert.equal(args[5], "build");
	assert.ok(
		args.includes("--network=none") &&
			args.includes("--no-cache") &&
			args.includes("--provenance=false"),
	);
	assert.equal(arg("--platform"), "linux/amd64");
	const contexts = Object.fromEntries(
		options("--build-context").map((x) => x.split("=")),
	);
	assert.deepEqual(Object.keys(contexts), [
		"pilot-code",
		"pilot-tools",
		"pilot-app",
	]);
	const code = contexts["pilot-code"];
	const app = contexts["pilot-app"];
	assert.equal(
		fs.readFileSync(join(code, "deploy/ack/pilot-deploy.ts"), "utf8"),
		"actual program",
	);
	assert.ok(!fs.existsSync(join(code, ".git")));
	assert.ok(!fs.existsSync(join(app, "synthetic-private")));
	assert.ok(!fs.existsSync(join(app, ".git", "objects", "info", "alternates")));
	const git = (...a) =>
		execute("/usr/bin/git", ["-C", app, ...a], {
			encoding: "utf8",
			env: {
				PATH: "/usr/bin:/bin",
				GIT_ALLOW_PROTOCOL: "",
				GIT_CONFIG_NOSYSTEM: "1",
				GIT_CONFIG_GLOBAL: "/dev/null",
			},
		}).trim();
	assert.equal(git("rev-parse", "HEAD"), state.source);
	assert.equal(git("remote"), "");
	assert.deepEqual(
		JSON.parse(git("cat-file", "blob", "HEAD:deploy/ack/pilot-selection.json")),
		state.selection,
	);
	const tools = contexts["pilot-tools"];
	assert.deepEqual(fs.readdirSync(tools).sort(), [
		"ca.crt",
		"client.json",
		"control.json",
		"helm",
		"kubectl",
	]);
	assert.doesNotMatch(
		fs.readFileSync(join(tools, "client.json"), "utf8"),
		/synthetic-private|credential|password/,
	);
	state.builds++;
	const labels = Object.fromEntries(
		options("--label").map((x) => x.split("=")),
	);
	if (state.mode === "labels")
		labels["agent-infra.pilot.application"] = state.main;
	const config = json({
		os: "linux",
		architecture: state.mode === "arm" ? "arm64" : "amd64",
		config: {
			User: "1002:1002",
			WorkingDir: "/opt/pilot",
			Labels: labels,
			Entrypoint: [
				"/home/runner/externals/node24/bin/node",
				state.mode === "entry" ? "bad" : "deploy/ack/pilot-deploy.ts",
			],
		},
	});
	state.configId = digest(config);
	const layer = Buffer.from(
		state.mode === "nondeterministic"
			? String(state.builds)
			: "synthetic layer",
	);
	const descriptor = (value, mediaType) => ({
		digest: digest(value),
		mediaType: `application/vnd.oci.image.${mediaType}`,
		size: value.length,
	});
	const manifest = json({
		schemaVersion: 2,
		mediaType: "application/vnd.oci.image.manifest.v1+json",
		config: descriptor(config, "config.v1+json"),
		layers: [descriptor(layer, "layer.v1.tar")],
	});
	const output = arg("--output")
		.split(",")
		.find((x) => x.startsWith("dest="))
		.slice(5);
	const dir = join(output, "..", "reference");
	fs.mkdirSync(dir);
	const entry = descriptor(manifest, "manifest.v1+json");
	fs.writeFileSync(
		join(dir, "index.json"),
		json({
			schemaVersion: 2,
			manifests: state.mode === "index" ? [entry, entry] : [entry],
		}),
	);
	execute("/usr/bin/tar", ["-cf", output, "-C", dir, "index.json"], {
		env: { PATH: "/usr/bin:/bin" },
	});
	fs.writeFileSync(
		arg("--metadata-file"),
		json({ "containerimage.digest": digest(manifest) }),
	);
	state.local = {
		"manifest.json": manifest,
		[sha(config)]: config,
		[sha(layer)]: layer,
	};
	return Buffer.alloc(0);
}

function skopeo(args) {
	assert.equal(args[0], "copy");
	assert.ok(
		args.includes("--preserve-digests") && args.includes("--retry-times=0"),
	);
	const [from, to] = args.slice(-2);
	const named = `docker://${state.repository}@${digest(state.local["manifest.json"])}`;
	if (to.startsWith("docker://")) {
		assert.equal(to, named);
		assert.ok(args.includes("--dest-authfile"));
		state.pushes++;
		if (state.mode === "before") throw Error("synthetic-private");
		state.remote = state.local;
		if (state.mode === "lost") throw Error("synthetic-private");
		return Buffer.alloc(0);
	}
	const remote = from.startsWith("docker://");
	if (remote) {
		assert.equal(from, named);
		assert.ok(args.includes("--src-authfile"));
		state.reads++;
	}
	const files = remote ? state.remote : state.local;
	if (!files || state.mode === "unavailable") throw Error("synthetic-private");
	assert.ok(to.startsWith("dir:"));
	const dir = to.slice(4);
	fs.mkdirSync(dir);
	for (const [name, bytes] of Object.entries(files))
		fs.writeFileSync(
			join(dir, name),
			state.mode === "damaged" && name !== "manifest.json"
				? Buffer.from("tampered")
				: bytes,
		);
	return Buffer.alloc(0);
}

cp.execFileSync = (bin, args, options) => {
	if (bin === "gh") return github(args);
	if (bin === "unzip")
		return args[0] === "-Z1" ? `${state.member}\n` : state.archive.toString();
	if (commands.has(bin)) {
		assert.equal(options.env.GH_TOKEN, undefined);
		assert.equal(options.env.KUBECONFIG, undefined);
		assert.equal(options.env.DOCKER_HOST, undefined);
		return commands.get(bin) === "docker" ? docker(args) : skopeo(args);
	}
	return execute(bin, args, options);
};
syncBuiltinESMExports();
