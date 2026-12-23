import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, posix } from "node:path";
import { pilotDigest } from "../../deploy/ack/pilot-version.ts";

const repository = "ssh://git@fixture.invalid/ai/helm.git";
const prod = ".secrets/prod/";
const b64 = (text) => Buffer.from(text).toString("base64");
export const size = (data) =>
	Object.values(data).reduce(
		(total, value) => total + Buffer.byteLength(value, "base64"),
		0,
	);
export const byteCount = (files) =>
	[...files.values()].reduce((sum, value) => sum + value.length, 0);
const paths = (prefix, count) =>
	Array.from({ length: count }, (_, i) => `${prefix + i}.txt`);
export const namespace = {
	metadata: {
		name: "agent-infra",
		uid: "prod-uid",
		labels: {
			"agent-infra.agora.io/environment": "prod",
			"agent-infra.agora.io/bootstrap-id": "installation",
		},
	},
};
export const who = (username) => ({
	kind: "SelfSubjectReview",
	apiVersion: "authentication.k8s.io/v1",
	status: { userInfo: { username } },
});

// Independent synthetic groups, with exact expanded sizes from the dispatch.
function candidate(noisy) {
	const regular = new Map();
	const aliases = new Map();
	const targets = new Map();
	const bytes = (name, count) =>
		noisy
			? createHash("shake256", { outputLength: count }).update(name).digest()
			: Buffer.from(
					`synthetic-private-${name}\n`
						.repeat(Math.ceil(count / 8))
						.slice(0, count),
				);
	function fill(names, remaining) {
		let total = remaining;
		for (const [index, file] of names.entries()) {
			const length = Math.floor(total / (names.length - index));
			regular.set(file, bytes(file, length));
			total -= length;
		}
	}
	function json(name, value, length) {
		const text = JSON.stringify(value);
		assert(text.length <= length);
		regular.set(name, Buffer.from(text.padEnd(length)));
	}
	fill(
		[
			".helmignore",
			"Chart.yaml",
			"values.yaml",
			"values.schema.json",
			...paths("templates/t", 26),
			"files/template-validation-codex.json",
			"files/execution-capacity-profiles.json",
			"files/asset",
		],
		179010,
	);
	json(
		"values-prod.yaml",
		{
			publicOrigin: "https://prod.invalid",
			ingress: { enabled: true, host: "prod.invalid", tlsSecret: "tls" },
			certificates: [{ secretName: "tls", dnsNames: ["prod.invalid"] }],
			postgres: { enabled: true },
		},
		24000,
	);
	fill(["values-generic-chart-prod.yaml"], 22738);
	fill(
		[
			"scripts/render-values.mjs",
			"scripts/template-preflight.mjs",
			...paths("scripts/lib/helper", 8),
		],
		158004,
	);
	json(
		"environments/prod/lane.json",
		{
			environment: "prod",
			namespace: "agent-infra",
			release: "agent-infra",
			cluster: { kubeSystemUid: "cluster" },
			images: { pullPrefix: "registry.example/prod", pullSecret: "pull" },
			productionHosts: ["prod.invalid"],
		},
		2400,
	);
	json(
		"environments/prod/template-preflight.json",
		{
			templates: { codex: { modelId: "model", configurationRevision: "cfg" } },
		},
		2805,
	);
	json(
		`${prod}material/installation.json`,
		{
			environment: "prod",
			namespace: "agent-infra",
			installationId: "installation",
			namespaceUid: "prod-uid",
		},
		500,
	);
	const materials = [...paths("material/key", 16), ...paths("vault/x", 3)];
	const refs = [...materials, ...materials.slice(0, 2)];
	const usageKey = (i) => (i === 16 ? ".fixture-key" : `item${i}`);
	json(
		`${prod}secrets.json`,
		{
			items: {
				sample: {
					keys: Object.fromEntries(refs.map((file, i) => [usageKey(i), file])),
				},
			},
		},
		2080,
	);
	for (const [index, name] of materials.slice(0, 4).entries())
		regular.set(prod + name, bytes(name, index === 3 ? 398 : 396));
	fill(
		materials.slice(4, 16).map((name) => prod + name),
		10217,
	);
	for (const [i, name] of materials.slice(16).entries())
		regular.set(prod + name, bytes(name, 110 + i));
	const api = `${prod}config/api/`;
	const worker = `${prod}config/worker/`;
	fill([`${api}configuration.mjs`, ...paths(`${api}start`, 15)], 153548 - 1636);
	fill(
		[`${worker}configuration.mjs`, ...paths(`${worker}start`, 9)],
		147027 - 2774,
	);
	for (let i = 0; i < 7; i++) {
		const path = `${prod}material/source${i}`;
		targets.set(path, bytes(path, i === 6 ? 232 : 234));
		aliases.set(`${api}alias${i}`, path);
		aliases.set(`${worker}alias${i}`, prod + materials[i % 4]);
	}
	fill(
		[
			`${prod}config/operations/configuration.json`,
			...paths("environments/prod/directory-source/part", 3),
		],
		4507,
	);
	let index = 0;
	for (const data of regular.values())
		data[data.length - 1] = index++ < 15 ? 65 : 10;
	for (const data of targets.values()) data[data.length - 1] = 10;
	Buffer.from([0xef, 0xbb, 0xbf, 13, 10, 0, 255]).copy(
		regular.get("templates/t0.txt"),
	);
	const expanded = new Map(regular);
	for (const [path, target] of aliases)
		expanded.set(path, regular.get(target) ?? targets.get(target));
	assert.deepEqual(
		[
			regular.size,
			byteCount(regular),
			aliases.size,
			new Set(aliases.values()).size,
			targets.size,
			byteCount(targets),
			expanded.size,
			byteCount(expanded),
		],
		[98, 704345, 14, 11, 7, 1636, 112, 708755],
	);
	assert.equal(
		[...expanded.values()].filter((bytes) => bytes.at(-1) !== 10).length,
		15,
	);
	return {
		regular,
		aliases,
		targets,
		expanded,
		references: refs.map((path, i) => ["sample", usageKey(i), path]),
	};
}

export function fixture(t, noisy = false) {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "pilot-input-")));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const checkout = join(dir, "source");
	const root = join(checkout, "agent-infra");
	const file = (name) => join(root, name);
	const records = join(dir, "records");
	mkdirSync(records, { mode: 0o700 });
	const store = join(records, "12345678-1234-4567-89ab-123456789abc");
	mkdirSync(store, { mode: 0o700 });
	mkdirSync(root, { recursive: true });
	const env = {
		PATH: process.env.PATH,
		HOME: dir,
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_CONFIG_GLOBAL: "/dev/null",
		GIT_ALLOW_PROTOCOL: "",
		GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z",
		GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z",
	};
	const git = (...args) =>
		execFileSync("git", args, {
			cwd: checkout,
			env,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
		}).trim();
	git("init", "-q", "-b", "main");
	git("config", "user.name", "fixture");
	git("config", "user.email", "fixture@example.invalid");
	git("remote", "add", "origin", repository);
	const { regular, aliases, targets, expanded, references } = candidate(noisy);
	function write(path, value) {
		mkdirSync(dirname(file(path)), { recursive: true });
		writeFileSync(file(path), value);
	}
	for (const [path, value] of [...regular, ...targets]) write(path, value);
	for (const [path, target] of aliases)
		symlinkSync(posix.relative(posix.dirname(path), target), file(path));
	write(`${prod}config/api/template-validation-codex.json`, "old-result");
	write(
		`${prod}config/worker/execution-capacity-profiles.json`,
		"old-capacity",
	);
	write(`${prod}material/unused`, "excluded");
	function commit(message) {
		git("add", "-f", "agent-infra");
		git("commit", "-qm", message);
		const id = git("rev-parse", "HEAD");
		git("update-ref", "refs/remotes/origin/main", id);
		return id;
	}
	const helmCommit = commit("pinned");
	write("Chart.yaml", "advanced");
	write([...targets.keys()][0], "advanced target");
	const helmMain = commit("main advanced");
	write("values-prod.yaml", "uncommitted");
	const binding = {
		version: `pv1-${"1".repeat(32)}`,
		repositorySha256: pilotDigest(repository),
		helmCommit,
		clusterUid: "cluster",
		namespaceUid: "prod-uid",
		installationId: "installation",
	};
	const plan = {
		binding,
		installer: "installer",
		operation: "12345678-1234-4567-89ab-123456789abc",
		helmMain,
		capacityBytes: 1048576,
		files: [...expanded.keys()],
		aliasTargets: [...targets.keys()],
		references,
	};
	const shared = {
		data: {
			"helm-repository": b64(repository),
			"acceptance.json": b64(
				JSON.stringify({ relayKey: "synthetic-private-relay" }),
			),
		},
	};
	const original = JSON.stringify({
		sequence: 1,
		sha256: "0".repeat(64),
		event: {
			version: binding.version,
			operation: plan.operation,
			state: "reserved",
		},
	});
	writeFileSync(join(records, "pilot-history-000000000001.json"), original, {
		mode: 0o600,
	});
	const witness = { sequence: 1, sha256: pilotDigest(original) };
	const planPath = join(store, "plan");
	const save = () =>
		writeFileSync(planPath, JSON.stringify(plan), { mode: 0o600 });
	const selection = {
		root,
		planPath,
		repository,
		clusterUid: "cluster",
		username: "installer",
	};
	const app = join(dir, "app");
	git("init", "-q", "-b", "main", app);
	git("-C", app, "config", "user.name", "fixture");
	git(
		"-C",
		app,
		"remote",
		"add",
		"origin",
		"https://github.com/AgoraIO-Extensions/agent-infra.git",
	);
	git("-C", app, "config", "user.email", "fixture@example.invalid");
	const selectionFile = join(app, "deploy/ack/pilot-selection.json");
	mkdirSync(dirname(selectionFile), { recursive: true });
	function publish(body) {
		writeFileSync(selectionFile, body);
		git("-C", app, "add", "-f", "deploy");
		git("-C", app, "commit", "-qm", "approved");
		return git("-C", app, "rev-parse", "HEAD");
	}
	// A second implementation computes the approved digest from the fixture's
	// frozen logical files. It never reads a package, receipt or live object.
	function reference() {
		const field = (buf) => {
			const data = Buffer.from(buf);
			return Buffer.concat([word(data.length), data]);
		};
		const word = (n) => Buffer.from([n >>> 24, n >>> 16, n >>> 8, n]);
		const chunks = [
			Buffer.from("pilot-prod-v1\0"),
			...[
				binding.version,
				binding.repositorySha256,
				binding.helmCommit,
				binding.clusterUid,
				binding.namespaceUid,
				binding.installationId,
			].map(field),
			word(expanded.size),
		];
		for (const name of [...expanded.keys()].sort()) {
			chunks.push(field(name), Buffer.of(aliases.has(name) ? 1 : 0));
			if (aliases.has(name)) {
				const relative = posix.relative(posix.dirname(name), aliases.get(name));
				chunks.push(createHash("sha256").update(relative).digest());
			}
			chunks.push(field(expanded.get(name)));
		}
		return Buffer.concat(chunks);
	}
	const bytes = reference();
	const approved = { version: binding.version, sha256: pilotDigest(bytes) };
	const sourceSha = publish(JSON.stringify(approved));
	git("-C", app, "update-ref", "refs/remotes/origin/main", sourceSha);
	selection.app = app;
	plan.sha256 = approved.sha256;
	plan.scopeSha256 = privateScope(plan);
	plan.namespaceUid = "materials-uid";
	plan.notBefore = Date.now() - 60000;
	plan.expires = Date.now() + 600000;
	return {
		dir,
		records,
		witness,
		store,
		app,
		sourceSha,
		selectionFile,
		publish,
		approved,
		reference,
		bytes,
		file,
		git,
		commit,
		root,
		expanded,
		selection,
		plan,
		binding,
		save,
		env,
		shared,
		planPath,
	};
}

export function privateScope(plan) {
	const u = (n) => Buffer.from([n >>> 24, n >>> 16, n >>> 8, n]);
	const l = (s) => Buffer.concat([u(Buffer.byteLength(s)), Buffer.from(s)]);
	const refs = [...plan.references].sort((a, b) =>
		a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : 1,
	);
	const bytes = Buffer.concat([
		Buffer.from("pilot-chart-secrets-v1\0"),
		l(plan.binding.version),
		l(plan.binding.helmCommit),
		l(plan.sha256),
		u(plan.files.length),
		...[...plan.files].sort().map(l),
		u(refs.length),
		...refs.flat().map(l),
	]);
	return pilotDigest(bytes);
}
