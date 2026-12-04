import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, posix } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { gunzipSync, gzipSync } from "node:zlib";
import { prefixPattern } from "../release/image-mirror.ts";
import { oidcKubeconfig } from "./github-oidc-credential.ts";
import { previewPiCheckpointSample, previewPiCheckpointSelection } from "./pi-checkpoint-pod-loss.ts";
import { piCheckpointSqlKey, piCheckpointSqlPath, previewPiCheckpointSqlProfile } from "./pi-checkpoint-readonly.ts";
import { previewSlot, type PreviewSlot } from "./preview-slot.ts";

const repository = "AgoraIO-Extensions/agent-infra";
const control = "agent-infra-preview-control";
const maxBytes = 12 * 1024 * 1024;
const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

function check(value: unknown): asserts value {
	if (!value) throw new Error("PREVIEW_DEPLOY_INPUT_INVALID");
}

function slotPaths(slot: PreviewSlot) {
	const secrets = `.secrets/${slot}/`;
	const environment = `environments/${slot}/`;
	const fixed = ["deploy.sh", "values.schema.json", `values-${slot}.yaml`, `values-generic-chart-${slot}.yaml`];
	const directories = ["scripts/", "files/", environment, secrets];
	const required = [...fixed, environment + "lane.json", secrets + "secrets.json"];
	function allowed(path: string) {
		const parts = path.split("/");
		return parts.every(part => part.length > 0 && part !== ".." && part !== "." &&
			part.toLowerCase() !== ".git" && !/[\\\p{C}]/u.test(part)) &&
			(fixed.includes(path) || directories.some(prefix => path.startsWith(prefix)));
	}
	return { secrets, required, allowed, gitPaths: [...fixed, ...directories] };
}

function run(command: string, args: string[], env: NodeJS.ProcessEnv, input?: string) {
	return execFileSync(command, args, { env, input, timeout: 120_000, maxBuffer: maxBytes, stdio: ["pipe", "pipe", "pipe"] });
}

// Read Git blobs from one commit. Resolve aliases only inside the same delivery subtree.
// Neither the checkout nor Git metadata are included in the slot's input.
export function packInputs(repo: string, commit: string, slot: PreviewSlot = "p1", acceptance?: Record<string, unknown>, checkpoint?: string): Buffer {
	const paths = slotPaths(previewSlot(slot));
	check(/^[a-f0-9]{40}$/u.test(commit));
	const git = (...args: string[]) => run("git", ["-C", repo, ...args], process.env);
	const rows = git("ls-tree", "-r", "-z", commit, "--", ...paths.gitPaths.map(path => "agent-infra/" + path)).toString("utf8").split("\0").filter(Boolean);
	const blobs = new Map<string, { mode: string; object: string }>();
	for (const row of rows) {
		const match = /^(100644|100755|120000) blob ([a-f0-9]{40})\tagent-infra\/(.+)$/u.exec(row);
		check(match && paths.allowed(match[3]!) && match[3] !== piCheckpointSqlPath);
		blobs.set(match[3]!, { mode: match[1]!, object: match[2]! });
	}
	check(paths.required.every(path => blobs.has(path)));
	let size = 0;
	const files: Record<string,string> = Object.create(null);
	for (const [path, blob] of blobs) {
		let entry = blob;
		let current = path;
		const seen = new Set<string>();
		while (entry.mode === "120000") {
			check(path.startsWith(paths.secrets) && !seen.has(current));
			seen.add(current);
			const target = git("cat-file", "blob", entry.object).toString("utf8");
			check(target && !posix.isAbsolute(target) && !/[\\\p{C}]/u.test(target));
			current = posix.join(posix.dirname(current), target);
			const next = blobs.get(current);
			check(current.startsWith(paths.secrets) && next);
			entry = next;
		}
		const bytes = git("cat-file", "blob", entry.object);
		size += bytes.length;
		check(size <= maxBytes / 2);
		files[path] = bytes.toString("base64");
	}
	if (acceptance) {
		for (const [key, path] of Object.entries({
			"oidc-acceptance.json": `environments/${slot}/oidc-acceptance.json`,
			"task-acceptance.json": `.secrets/${slot}/material/task-acceptance.json`,
		})) {
			if (!Object.hasOwn(acceptance, key)) continue;
			check(!Object.keys(files).some(file => file.startsWith(path + "/") || path.startsWith(file + "/")));
			const bytes = decode(acceptance[key]);
			check(bytes.length <= maxBytes / 2);
			size += bytes.length - Buffer.byteLength(files[path] ?? "", "base64");
			try {
				const input: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes));
				check(input && typeof input === "object" && !Array.isArray(input));
			} catch {
				throw new Error("PREVIEW_DEPLOY_INPUT_INVALID");
			}
			files[path] = bytes.toString("base64");
		}
		check(size <= maxBytes / 2);
	}
	if (checkpoint !== undefined) {
		check(slot === "p1" && acceptance && Object.hasOwn(acceptance, "task-acceptance.json") &&
			!Object.keys(files).some(file => file.startsWith(piCheckpointSqlPath + "/") || piCheckpointSqlPath.startsWith(file + "/")));
		previewPiCheckpointSample(JSON.parse(decode(acceptance["task-acceptance.json"]).toString("utf8")), checkpoint);
		const material = decode(acceptance[piCheckpointSqlKey]);
		previewPiCheckpointSqlProfile(material);
		files[piCheckpointSqlPath] = material.toString("base64");
	}
	const json = JSON.stringify(files);
	check(Buffer.byteLength(json) <= maxBytes);
	const packed = gzipSync(json);
	check(packed.length < 1024 * 1024 - 1024);
	return packed;
}

function runIdentity(env: NodeJS.ProcessEnv) {
	check(env.GITHUB_EVENT_NAME === "workflow_dispatch" && env.GITHUB_REPOSITORY === repository &&
		env.GITHUB_REF === "refs/heads/main" && env.GITHUB_REF_PROTECTED === "true" &&
		env.GITHUB_WORKFLOW_REF === repository + "/.github/workflows/deploy-preview.yml@refs/heads/main" &&
		/^[1-9]\d{0,15}$/u.test(env.GITHUB_RUN_ID ?? "") && /^[1-9]\d{0,8}$/u.test(env.GITHUB_RUN_ATTEMPT ?? ""));
	return { run: env.GITHUB_RUN_ID!, attempt: env.GITHUB_RUN_ATTEMPT! };
}

export function slotKubeconfig(work: string, env: NodeJS.ProcessEnv) {
	check(typeof env.KUBERNETES_OIDC_AUDIENCE === "string" && /^[\w.:-]{1,128}$/u.test(env.KUBERNETES_OIDC_AUDIENCE));
	const file = join(work, "kubeconfig");
	writeFileSync(file, oidcKubeconfig(env.KUBERNETES_OIDC_AUDIENCE, fileURLToPath(new URL("./github-oidc-credential.ts", import.meta.url)),
		"/etc/agent-infra/kube-ca/ca.crt"), {flag:"wx", mode:0o600});
	return file;
}

const client = (config: string, args: string[], env: NodeJS.ProcessEnv, input?: string) =>
	run("kubectl", ["--kubeconfig", config, "--request-timeout=20s", "-n", control, ...args], env, input).toString("utf8");

function decode(value: unknown) {
	check(typeof value === "string");
	const bytes = Buffer.from(value, "base64");
	check(bytes.toString("base64") === value);
	return bytes;
}

function getSecret(config: string, resource: string, env: NodeJS.ProcessEnv) {
	const object = JSON.parse(client(config, ["get", "secret", resource, "-o", "json"], env));
	check(object.type === "Opaque" && object.metadata?.namespace === control && object.metadata.name === resource &&
		typeof object.metadata.resourceVersion === "string" && object.metadata.resourceVersion.length > 0);
	return object;
}

function checkoutPreviewData(work: string, config: string, slot: PreviewSlot, env: NodeJS.ProcessEnv) {
	const source = getSecret(config, slot + "-input-source", env).data;
	const remote = decode(source?.["helm-repository"]).toString("utf8").trim();
	check(/^ssh:\/\/[a-zA-Z0-9._@:/-]+$/u.test(remote));
	const key = join(work, "id"), hosts = join(work, "known_hosts");
	writeFileSync(key, decode(source?.["helm-deploy-key"]), {mode:0o600});
	writeFileSync(hosts, decode(source?.["known-hosts"]), {mode:0o600});
	const quote = (path: string) => "'" + path.replaceAll("'", "'\\''") + "'";
	const gitEnv = { PATH: env.PATH, HOME: work, GIT_CONFIG_NOSYSTEM:"1", GIT_TERMINAL_PROMPT:"0",
		GIT_SSH_COMMAND: "ssh -F /dev/null -o IdentitiesOnly=yes -o IdentityAgent=none -o BatchMode=yes -o StrictHostKeyChecking=yes -o UserKnownHostsFile=" + quote(hosts) + " -i " + quote(key) };
	const remoteHead = () => {
		const row = run("git", ["ls-remote", "--exit-code", remote, "refs/heads/main"], gitEnv).toString("utf8").trim();
		const match = /^([a-f0-9]{40})\trefs\/heads\/main$/u.exec(row);
		check(match);
		return match[1]!;
	};
	const commit = remoteHead();
	const repo = join(work, "repo");
	run("git", ["clone", "--quiet", "--bare", "--depth=1", "--single-branch", "--branch", "main", "--no-tags", remote, repo], gitEnv);
	check(run("git", ["-C", repo, "rev-parse", "refs/heads/main"], gitEnv).toString().trim() === commit);
	return { repo, commit, source, remoteHead, gitEnv };
}

function configuredRegistryBinding(data: ReturnType<typeof checkoutPreviewData>, slot: PreviewSlot, id: { run: string; attempt: string }) {
	const error = "PREVIEW_SLOT_REGISTRY_NOT_CONFIGURED";
	try {
		const path = `${data.commit}:agent-infra/environments/${slot}/lane.json`;
		const lane = JSON.parse(run("git", ["-C", data.repo, "show", path], data.gitEnv).toString("utf8"));
		const base = lane.images?.pullPrefix;
		const prefix = lane.images?.releasePullPrefix;
		if (lane.environment !== slot || lane.namespace !== "agent-infra-preview-" + slot ||
			typeof base !== "string" || !prefixPattern.test(base) || prefix !== base + "/preview/" + slot) throw new Error(error);
		return { ...id, slot, prefixSha256: sha(Buffer.from(prefix)) };
	} catch {
		throw new Error(error);
	}
}

export function readPreviewRegistryBinding(slot: PreviewSlot, env: NodeJS.ProcessEnv, id: { run: string; attempt: string }) {
	const work = mkdtempSync(join(env.RUNNER_TEMP!, "preview-registry-target-"));
	try {
		const config = slotKubeconfig(work, env);
		const data = checkoutPreviewData(work, config, slot, env);
		const binding = configuredRegistryBinding(data, slot, id);
		check(data.remoteHead() === data.commit);
		return binding;
	} finally {
		rmSync(work, {recursive:true,force:true});
	}
}

export function publishInputs(env: NodeJS.ProcessEnv) {
	const id = runIdentity(env);
	const { inputs } = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH!, "utf8"));
	const slot = previewSlot(inputs?.slot);
	const checkpoint = previewPiCheckpointSelection(inputs, id.attempt);
	const name = slot + "-deploy-input";
	if (inputs?.command === "destroy" && inputs.confirm_slot !== slot) throw new Error("PREVIEW_DESTROY_CONFIRMATION_REQUIRED");
	check(inputs?.command === "deploy" || inputs?.command === "destroy" || inputs?.command === "accept");
	const work = mkdtempSync(join(env.RUNNER_TEMP!, "preview-inputs-"));
	try {
		const config = slotKubeconfig(work, env);
		const data = checkoutPreviewData(work, config, slot, env);
		const { repo, commit, source, remoteHead } = data;
		const registryBinding = inputs.command === "deploy" ? configuredRegistryBinding(data, slot, id) : undefined;
		const bytes = packInputs(repo, commit, slot, inputs.command === "accept" ? source : undefined, checkpoint);
		const target = getSecret(config, name, env);
		check(remoteHead() === commit);
		const bind = {
			...id, slot, commit, sha256: sha(bytes),
			...(checkpoint === undefined ? {} : { piCheckpointSampleSha256: checkpoint }),
		};
		if (target.data?.["binding.json"] !== undefined) {
			const last = JSON.parse(decode(target.data["binding.json"]).toString("utf8"));
			check(previewSlot(last.slot) === slot);
			check(/^[1-9]\d{0,15}$/u.test(last.run) && /^[1-9]\d{0,8}$/u.test(last.attempt));
			check(BigInt(last.run) < BigInt(id.run) || (last.run === id.run &&
				(BigInt(last.attempt) < BigInt(id.attempt) || (last.attempt === id.attempt &&
					last.commit === commit && last.sha256 === bind.sha256 &&
					last.piCheckpointSampleSha256 === checkpoint))));
		}
		const patch = join(work, "patch.json");
		writeFileSync(patch, JSON.stringify({metadata:{resourceVersion:target.metadata.resourceVersion},data:{
				"inputs.gz":bytes.toString("base64"),"binding.json":Buffer.from(JSON.stringify(bind)).toString("base64")
			}}), { mode: 0o600, flag: "wx" });
		client(config, ["patch", "secret", name, "--type=merge", "--patch-file", patch, "-o", "name"], env);
		const live = getSecret(config, name, env);
		check(decode(live.data["inputs.gz"]).equals(bytes) && decode(live.data["binding.json"]).toString() === JSON.stringify(bind));
		return { commit, registryBinding };
	} finally {
		rmSync(work, {recursive:true,force:true});
	}
}

export function readInputs(work: string, config: string, expectedCommit: string, env: NodeJS.ProcessEnv, expectedSlot: PreviewSlot = "p1") {
	const id = runIdentity(env);
	const { inputs } = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH!, "utf8"));
	check(inputs && typeof inputs === "object");
	const slot = previewSlot(inputs.slot);
	const checkpoint = previewPiCheckpointSelection(inputs, id.attempt);
	check(slot === expectedSlot);
	const paths = slotPaths(slot);
	const data = getSecret(config, slot + "-deploy-input", env).data;
	const bind = JSON.parse(decode(data?.["binding.json"]).toString("utf8"));
	check(previewSlot(bind.slot) === slot && bind.piCheckpointSampleSha256 === checkpoint);
	check(/^[a-f0-9]{40}$/u.test(expectedCommit) && bind.commit === expectedCommit && bind.run === id.run && bind.attempt === id.attempt);
	const packed = decode(data?.["inputs.gz"]);
	check(sha(packed) === bind.sha256);
	const files = JSON.parse(gunzipSync(packed,{maxOutputLength:maxBytes}).toString("utf8"));
	check(files && typeof files === "object" && !Array.isArray(files) && paths.required.every(path=>Object.hasOwn(files,path)));
	check(Object.keys(files).every(paths.allowed) &&
		Object.hasOwn(files, piCheckpointSqlPath) === (checkpoint !== undefined));
	if (checkpoint !== undefined) {
		previewPiCheckpointSample(JSON.parse(decode(files[".secrets/p1/material/task-acceptance.json"]).toString("utf8")), checkpoint);
		previewPiCheckpointSqlProfile(decode(files[piCheckpointSqlPath]));
	}
	const root = join(work, "agent-infra");
	mkdirSync(root, {mode:0o700});
	for (const [path, content] of Object.entries(files)) {
		const file = join(root,path);
		mkdirSync(dirname(file), {recursive:true,mode:0o700});
		writeFileSync(file, decode(content), {flag:"wx",mode:0o600});
	}
	chmodSync(join(root,"deploy.sh"),0o700);
	return root;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	try {
		const { commit, registryBinding } = publishInputs(process.env);
		check(process.env.GITHUB_OUTPUT);
		writeFileSync(process.env.GITHUB_OUTPUT, "private_sha=" + commit + "\n" +
			(registryBinding ? "registry_binding=" + JSON.stringify(registryBinding) + "\n" : ""), { flag:"a" });
	} catch (error) {
		console.error(error instanceof Error && ["PREVIEW_DESTROY_CONFIRMATION_REQUIRED", "PREVIEW_SLOT_REGISTRY_NOT_CONFIGURED"].includes(error.message)
			? error.message : "PREVIEW_INPUT_PUBLICATION_FAILED");
		process.exitCode = 1;
	}
}
