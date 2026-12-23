import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	appendFileSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, posix } from "node:path";
import {
	pilotActive,
	pilotDigest,
	pilotOidcUser,
} from "../../deploy/ack/pilot-input.ts";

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
			...paths("templates/t", 28),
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
	const materials = paths("material/key", 19);
	const refs = [...materials, ...materials.slice(0, 2)];
	json(
		`${prod}secrets.json`,
		{
			items: {
				sample: {
					keys: Object.fromEntries(refs.map((file, i) => [`item${i}`, file])),
				},
			},
		},
		2080,
	);
	for (const [index, name] of materials.slice(0, 4).entries())
		regular.set(prod + name, bytes(name, index === 3 ? 398 : 396));
	fill(
		materials.slice(4).map((name) => prod + name),
		10550,
	);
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
	return { regular, aliases, targets, expanded };
}

export function fixture(t, noisy = false) {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "pilot-input-")));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const checkout = join(dir, "source");
	const root = join(checkout, "agent-infra");
	const file = (name) => join(root, name);
	const store = join(dir, "protected");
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
	const { regular, aliases, targets, expanded } = candidate(noisy);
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
		schema: 1,
		workflowSha: "1".repeat(40),
		runId: "111",
		attempt: "2",
		processId: "2".repeat(64),
		tag: "v1.2.3",
		sourceSha: "a".repeat(40),
		helmCommit,
		helmMain,
		repositorySha256: pilotDigest(repository),
		clusterUid: "cluster",
		namespaceUid: "prod-uid",
		installationId: "installation",
		secretUid: "synthetic-uid",
		objectName: "synthetic-dedicated",
		reader: pilotOidcUser,
		previous: null,
		operation: "12345678-1234-4567-89ab-123456789abc",
	};
	const plan = {
		binding,
		installer: "installer",
		resourceVersion: "20",
		capacityBytes: 1048576,
		files: [...expanded.keys()],
		aliasTargets: [...targets.keys()],
	};
	const secret = {
		apiVersion: "v1",
		kind: "Secret",
		type: "Opaque",
		metadata: {
			name: binding.objectName,
			namespace: "agent-infra-deployer",
			uid: binding.secretUid,
			resourceVersion: "20",
		},
		data: { other: b64("unrelated") },
	};
	const shared = {
		data: {
			"helm-repository": b64(repository),
			"helm-deploy-key": b64("fixture-only"),
			"known-hosts": b64("fixture-only"),
			"acceptance.json": b64(
				JSON.stringify({ relayKey: "synthetic-private-relay" }),
			),
		},
	};
	writeFileSync(join(dir, "shared"), JSON.stringify(shared));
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
	const digest = () =>
		readFileSync(join(store, `${plan.binding.operation}.sha256`), "utf8");
	const bin = join(dir, "bin");
	mkdirSync(bin);
	const kubeconfig = join(dir, "config");
	writeFileSync(kubeconfig, "synthetic");
	const shim = join(import.meta.dirname, "pilot-input-client.mjs");
	for (const name of ["kubectl", "helm"])
		writeFileSync(
			join(bin, name),
			'#!/bin/sh\nexec "' +
				process.execPath +
				'" "' +
				shim +
				'" ' +
				name +
				' "$@"\n',
			{ mode: 0o700 },
		);
	function approval(action) {
		return {
			purpose: "deploy-pilot",
			binding: structuredClone(plan.binding),
			installer: plan.installer,
			fullReaders: [plan.installer, plan.binding.reader],
			writers: [plan.installer],
			planSha256: pilotDigest(JSON.stringify(plan)),
			capacityBytes: plan.capacityBytes,
			...(action !== "prepare" && { expectedSha256: digest() }),
		};
	}
	function cli(action, scenario = "normal") {
		save();
		writeFileSync(join(dir, "object"), JSON.stringify(secret));
		writeFileSync(join(dir, "proof"), JSON.stringify(approval(action)));
		const result = spawnSync(
			process.execPath,
			[
				"--input-type=module",
				"-e",
				`
					import { install } from "./deploy/ack/runners/install.ts";
					import { readFileSync } from "node:fs";
					const proof=JSON.parse(readFileSync(process.env.HOME+"/proof","utf8"));
					import { simulatedMaintenance } from "./tests/support/pilot-input-fixture.mjs";
					try{process.stdout.write(await install(process.argv.slice(1),process.env,new AbortController().signal,{approval:proof,maintenance:simulatedMaintenance()}));}
					catch(error){console.error(error.message);process.exitCode=1;}
				`,
				`pilot-${action}`,
				"--deployment-root",
				root,
			],
			{
				env: {
					...env,
					PATH: `${bin}:${env.PATH}`,
					PILOT_INPUT_PLAN: planPath,
					AGENT_INFRA_KUBECONFIG: kubeconfig,
					SCENARIO: scenario,
				},
				encoding: "utf8",
				timeout: 30000,
			},
		);
		Object.assign(
			secret,
			JSON.parse(readFileSync(join(dir, "object"), "utf8")),
		);
		assert.doesNotMatch(
			result.stderr + result.stdout,
			/synthetic-private|fixture\.invalid|material\/|\/\.secrets/,
		);
		return result;
	}
	return {
		dir,
		bin,
		file,
		git,
		commit,
		root,
		expanded,
		secret,
		selection,
		approval,
		shared,
		plan,
		binding,
		save,
		digest,
		cli,
	};
}

// There is no production carrier. The simulated boundary enforces optimistic
// concurrency independently of the installer's pre-checks.
export function changeObject(object, change) {
	const { metadata, data } = object;
	assert.equal(change.name, metadata.name);
	assert.equal(change.uid, metadata.uid);
	assert.equal(change.resourceVersion, metadata.resourceVersion);
	assert.equal(
		change.previous,
		data[pilotActive]
			? Buffer.from(data[pilotActive], "base64").toString()
			: null,
	);
	assert.ok(!Object.hasOwn(data, change.key));
	assert.equal(
		pilotDigest(Buffer.from(change.payload, "base64")),
		change.digest,
	);
	data[change.key] = change.payload;
	data[pilotActive] = b64(change.digest);
	metadata.resourceVersion = String(Number(metadata.resourceVersion) + 1);
}
export function simulatedMaintenance() {
	const { HOME: dir, SCENARIO: scenario } = process.env;
	const path = join(dir, "object");
	const read = () => JSON.parse(readFileSync(path, "utf8"));
	let sent = false;
	return {
		async readCurrent(name, operation) {
			assert.equal(name, "synthetic-dedicated");
			assert.equal(
				operation,
				JSON.parse(readFileSync(join(dir, "proof"), "utf8")).binding.operation,
			);
			if (sent && scenario === "unavailable")
				throw new Error("synthetic-private");
			const { metadata, data } = read();
			return { ...metadata, data };
		},
		async compareAndSwitch(change) {
			appendFileSync(join(dir, "trace"), "switch\n");
			sent = true;
			const current = read();
			if (scenario === "race") current.metadata.resourceVersion = "999";
			changeObject(current, change);
			writeFileSync(path, JSON.stringify(current));
			if (["lost", "unavailable"].includes(scenario))
				throw new Error("synthetic-private");
		},
	};
}
export function simulatedDelivery(approval, object, dispatch = {}) {
	return {
		approval,
		dispatch: {
			program: "deploy/ack/pilot-deploy.ts",
			workflowSha: "1".repeat(40),
			runId: "111",
			attempt: "2",
			processId: "2".repeat(64),
			...dispatch,
		},
		readVersion(name, key, operation) {
			const { metadata, data } = object;
			assert.equal(metadata.namespace, "agent-infra-deployer");
			assert.equal(name, metadata.name);
			assert.equal(operation, approval.binding.operation);
			assert.ok(!metadata.deletionTimestamp);
			return {
				name,
				uid: metadata.uid,
				operation,
				key,
				occupiedBytes: size(data),
				active: Buffer.from(data[pilotActive], "base64").toString(),
				payload: data[key],
			};
		},
	};
}
