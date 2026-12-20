import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { SkillProviderIdV1Schema } from "../../packages/contracts/src/skill-hub.ts";
import { AcceptanceSseError, type AcceptanceSseDiagnostics } from "./acceptance-session-stream.ts";
import {
	bindingsPath, encode, FeatureFailure, opaque, positive, record, reject, responseError, seconds,
	type FeatureOperations, type FeatureOwner,
} from "./acceptance-features-protocol.ts";

type LimitResult = { revision: number; expires: string; action: "kept" | "renewed" | "created" };
type CommonReceipt = { stage: string; passed?: boolean; seconds?: number; error?: string; sse?: AcceptanceSseDiagnostics;
	sessionReadySeconds?: number; completedSeconds?: number; replyMatched?: boolean };
type FileReceipt = CommonReceipt & { limits?: Record<"deployment" | "agent" | "channel", LimitResult> };
type SkillReceipt = CommonReceipt & {
	publishSeconds?: number; version?: { state: string; provider: string }; syncedSeconds?: number; targetPath?: string; agentReadySeconds?: number;
};
const day = 86_400_000;
const elapsed = (now: () => number, started: number) => seconds(now() - started);
const mediaType = "text/plain";
const media = (value: unknown): value is string[] =>
	Array.isArray(value) && value.every(type => typeof type === "string" && /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/iu.test(type));
const inFuture = (value: unknown, now: number): value is string =>
	typeof value === "string" && Number.isFinite(Date.parse(value)) && Date.parse(value) > now;
const grant = { schemaVersion: 1, tools: [], connections: [], fileRoots: [], networkOrigins: [], scripts: false };

function outcome<User extends FeatureOwner>(ops: FeatureOperations<User>, result: CommonReceipt, error: unknown) {
	ops.cancellation.signal.throwIfAborted();
	result.passed = false;
	if (error instanceof AcceptanceSseError) {
		result.error = error.message;
		result.sse = error.sse;
	} else {
		result.error = error instanceof FeatureFailure ? error.message : "ACCEPTANCE_FEATURE_FAILED";
	}
}

function filePolicy(value: unknown) {
	const policy = record(value);
	if (!media(policy?.mediaTypes) || !policy.mediaTypes.length || !positive(policy.maxBytes) ||
		!positive(policy.validityDays) || typeof policy.renewWithinDays !== "number" ||
		!Number.isSafeInteger(policy.renewWithinDays) || policy.renewWithinDays < 0 ||
		policy.renewWithinDays >= policy.validityDays)
		return reject("ACCEPTANCE_FILE_LIMITS_INVALID");
	return { mediaTypes: [...new Set(policy.mediaTypes.map(item => item.toLowerCase()))].sort(),
		maxBytes: policy.maxBytes, validityDays: policy.validityDays, renewWithinDays: policy.renewWithinDays };
}

async function ensureFileLimits<User extends FeatureOwner>(
	ops: FeatureOperations<User>, user: User, agentId: string, path: string, policy: ReturnType<typeof filePolicy>,
): Promise<LimitResult> {
	const current = await ops.read(user, path);
	if (![200, 404].includes(current.status)) responseError("file limits read", current);
	const previous = current.status === 200 ? record(record(current.json)?.declaration) : undefined;
	const now = ops.now();
	if (current.status === 200 && (!previous || !positive(previous.revision) || !media(previous.mediaTypes) ||
		!positive(previous.maxBytes) || typeof previous.expiresAt !== "string" || !Number.isFinite(Date.parse(previous.expiresAt))))
		return reject("ACCEPTANCE_FILE_LIMITS_INVALID");
	if (previous && previous.maxBytes === policy.maxBytes && isDeepStrictEqual(previous.mediaTypes, policy.mediaTypes) &&
		inFuture(previous.expiresAt, now + policy.renewWithinDays * day))
		return { revision: previous.revision as number, expires: previous.expiresAt.slice(0, 10), action: "kept" };
	const expiry = new Date(now + policy.validityDays * day);
	if (!Number.isFinite(expiry.getTime())) return reject("ACCEPTANCE_FILE_LIMITS_INVALID");
	if (!path.startsWith("/api/v2/admin/")) await ops.requireAgent(user, agentId);
	const written = await ops.write(user, "PUT", path, {
		headers: { "idempotency-key": ops.uuid() },
		body: { schemaVersion: 1, expectedRevision: previous?.revision ?? null,
			declaration: { expiresAt: expiry.toISOString(), mediaTypes: policy.mediaTypes, maxBytes: policy.maxBytes } },
	});
	if (written.status !== 200) responseError("file limits write", written);
	const next = record(record(written.json)?.declaration);
	if (!positive(next?.revision) || !inFuture(next.expiresAt, ops.now())) return reject("ACCEPTANCE_FILE_LIMITS_INVALID");
	return { revision: next.revision, expires: next.expiresAt.slice(0, 10), action: previous ? "renewed" : "created" };
}

async function ensureAttachmentAllowed<User extends FeatureOwner>(ops: FeatureOperations<User>, agentId: string, user: User) {
	const configuration = record(await ops.cancellation.untilCancelled(async () => ops.files.readDeployment()));
	const rows = configuration?.services;
	if (!Array.isArray(rows) || !rows.length || rows.some(row => {
		const agents = record(row)?.agentIds;
		return !Array.isArray(agents) || !agents.every(opaque);
	})) return reject("ACCEPTANCE_FILE_DEPLOYMENT_INVALID");
	if (rows.some(row => row.agentIds.includes(agentId))) return;
	const updated = structuredClone(configuration)!;
	const services = updated.services as { agentIds: string[] }[];
	services[0]!.agentIds.push(agentId);
	await ops.requireAgent(user, agentId);
	await ops.cancellation.request("PUT", async () => ops.files.writeDeployment(updated, 0o600));
	ops.cancellation.signal.throwIfAborted();
	return reject("listed the feature Agent in file-deployment.json; commit it, run deploy, then accept again");
}

export async function runFilesJourney<User extends FeatureOwner>(ops: FeatureOperations<User>, agentId: string, user: User) {
	const result: FileReceipt = { stage: "allowlist" };
	const started = ops.now();
	try {
		await ops.requireAgent(user, agentId);
		await ensureAttachmentAllowed(ops, agentId, user);
		result.stage = "limits";
		const policy = filePolicy(await ops.cancellation.untilCancelled(async () => ops.files.readLimits()));
		const agent = `/api/v2/agents/${encode(agentId)}`;
		result.limits = {
			deployment: await ensureFileLimits(ops, user, agentId, "/api/v2/admin/deployment/file-limits", policy),
			agent: await ensureFileLimits(ops, user, agentId, `${agent}/file-limits`, policy),
			channel: await ensureFileLimits(ops, user, agentId, `${agent}/channels/web/file-limits`, policy),
		};
		result.stage = "conversation";
		await ops.requireAgent(user, agentId);
		const conversation = await ops.session.openConversation(user, agentId);
		result.sessionReadySeconds = conversation.sessionReadySeconds;
		const filesPath = `/api/v1/conversations/${encode(conversation.conversationId)}/files`;
		const effective = await ops.read(user, filesPath + "/limits");
		if (effective.status !== 200) responseError("effective file limits", effective);
		const limits = record(effective.json);
		const secret = `FILETOKEN-${ops.uuid().slice(0, 8).toUpperCase()}`;
		const bytes = Buffer.from(`The acceptance token is ${secret}\n`, "utf8");
		if (!media(limits?.mediaTypes) || !limits.mediaTypes.includes(mediaType) ||
			!positive(limits.maxBytes) || limits.maxBytes < bytes.length || !inFuture(limits.expiresAt, ops.now()))
			return reject("ACCEPTANCE_FILE_EFFECTIVE_LIMITS_DENIED");

		result.stage = "upload";
		const key = ops.uuid();
		const created = await ops.write(user, "POST", filesPath, { headers: { "idempotency-key": key }, body: { schemaVersion: 1,
			descriptor: { name: "acceptance-token.txt", mediaType, sizeBytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") } } });
		if (created.status !== 201) responseError("file create", created);
		const fileId = record(created.json)?.fileId;
		if (!opaque(fileId)) return reject("ACCEPTANCE_FILE_ID_INVALID");
		const filePath = `${filesPath}/${encode(fileId)}`;
		const access = await ops.write(user, "POST", filePath + "/access", { headers: { "idempotency-key": key + "-access" },
			body: { schemaVersion: 1, operation: "write" } });
		if (access.status !== 200) responseError("file access", access);
		const authorization = record(access.json);
		const token = record(authorization?.grant)?.token;
		if (typeof token !== "string" || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/u.test(token) ||
			!opaque(authorization?.accessId) || authorization.path !== filePath + "/content" ||
			record(authorization.file)?.fileId !== fileId || !inFuture(authorization.expiresAt, ops.now()))
			return reject("ACCEPTANCE_FILE_GRANT_INVALID");
		const content = await ops.write(user, "PUT", filePath + "/content", { raw: bytes,
			headers: { "x-platform-file-grant": token, "content-type": mediaType, "content-length": String(bytes.length) } });
		if (content.status !== 204) responseError("file content", content);
		if (!inFuture(authorization.expiresAt, ops.now())) return reject("ACCEPTANCE_FILE_GRANT_INVALID");
		const completed = await ops.write(user, "POST", filePath + "/complete", { headers: { "x-platform-file-grant": token },
			body: { schemaVersion: 1, accessId: authorization.accessId } });
		if (completed.status !== 200) responseError("file complete", completed);
		const file = record(completed.json);
		if (file?.status !== "available" || file.fileId !== fileId) return reject("ACCEPTANCE_FILE_NOT_AVAILABLE");

		result.stage = "reply";
		const reply = await ops.session.sendAndWait(user, conversation,
			"Read the attached file and reply with exactly the acceptance token inside it, nothing else.", [fileId]);
		ops.cancellation.signal.throwIfAborted();
		result.sse = reply.sse;
		result.completedSeconds = reply.completedSeconds;
		result.replyMatched = reply.text.includes(secret);
		if (!result.replyMatched) return reject("reply does not contain the token from the attachment");
		result.stage = "passed";
		result.passed = true;
	} catch (error) { outcome(ops, result, error); }
	result.seconds = elapsed(ops.now, started);
	return result;
}

async function waitForSkill<User extends FeatureOwner>(ops: FeatureOperations<User>, user: User, agentId: string,
	version: string, revision: number, name: string, skillVersionId: string, packageDigest: string, manifestDigest: string,
) {
	const deadline = ops.now() + 600_000;
	for (;;) {
		const status = await ops.bindingStatus(user, agentId, version);
		const matches = status.entries.map(record).filter(binding => record(binding?.skillVersion)?.skillVersionId === skillVersionId);
		if (matches.length > 1 || status.configurationRevision !== revision) return reject("ACCEPTANCE_SKILL_BINDING_MISMATCH");
		const binding = matches[0];
		if (binding && (binding.agentId !== agentId || binding.agentVersion !== version || binding.skillName !== name ||
			binding.configurationRevision !== revision || !isDeepStrictEqual(binding.grant, grant))) return reject("ACCEPTANCE_SKILL_BINDING_MISMATCH");
		if (binding?.state === "synced") {
			const applied = record(binding.appliedReceipt);
			const targetPath = `.agents/skills/${name}`;
			if (ops.now() > deadline || applied?.targetPath !== targetPath || applied.agentId !== agentId || applied.agentVersion !== version ||
				applied.configurationRevision !== revision || applied.skillVersionId !== skillVersionId || applied.readOnly !== true ||
				!positive(binding.syncRevision) || applied.syncRevision !== binding.syncRevision || applied.skillName !== name ||
				applied.packageDigest !== packageDigest || applied.manifestDigest !== manifestDigest)
				return reject("ACCEPTANCE_SKILL_APPLIED_RECEIPT_MISMATCH");
			return targetPath;
		}
		if (binding?.state === "failed" || binding?.state === "revoked") return reject(`skill binding ${binding.state}`);
		const remaining = deadline - ops.now();
		if (remaining <= 0) return reject("ACCEPTANCE_SKILL_SYNC_TIMEOUT");
		await ops.wait(Math.min(3_000, remaining));
	}
}

export async function runSkillsJourney<User extends FeatureOwner>(ops: FeatureOperations<User>, agentId: string, user: User, token: string, stamp: string) {
	const result: SkillReceipt = { stage: "project" };
	const started = ops.now();
	const operation = (method: "POST" | "PUT", path: string, body: object, timeoutMs?: number) =>
		ops.write(user, method, path, { body, timeoutMs, headers: { "idempotency-key": ops.uuid() } });
	try {
		await ops.requireAgent(user, agentId);
		const name = `acceptance-${stamp.toLowerCase()}`;
		if (!/^acceptance-[a-z0-9][a-z0-9._-]{0,51}$/u.test(name)) return reject("ACCEPTANCE_SKILL_NAME_INVALID");
		const secret = `SKILLTOKEN-${ops.uuid().slice(0, 8).toUpperCase()}`;
		const project = await operation("POST", "/api/v2/skills/projects", { schemaVersion: 1, name, organizationId: null });
		if (![200, 201].includes(project.status)) responseError("skill project", project);
		const projectId = record(project.json)?.projectId;
		if (!opaque(projectId)) return reject("ACCEPTANCE_SKILL_PROJECT_INVALID");
		const path = `/api/v2/skills/projects/${encode(projectId)}`;
		const skill = [
			"---", `name: ${name}`, "description: agent-infra acceptance check. Use it when asked for the agent-infra acceptance token.", "---", "",
			"# agent-infra acceptance token", "", `The agent-infra acceptance token is ${secret}.`,
			"When asked for the acceptance token, reply with exactly this token and nothing else.", "",
		].join("\n");
		const saved = await operation("PUT", path + "/content", {
			schemaVersion: 1, baseRevision: 0, files: [{ path: "SKILL.md", encoding: "utf8", content: skill }],
		});
		if (saved.status !== 200) responseError("skill content", saved);
		const revision = record(saved.json)?.revision;
		if (!positive(revision)) return reject("ACCEPTANCE_SKILL_CONTENT_INVALID");

		result.stage = "publish";
		const publishStarted = ops.now();
		const published = await operation("POST", path + "/versions", {
			schemaVersion: 1, contentRevision: revision, version: "1.0.0", visibility: "PRIVATE",
		}, 180_000);
		if (![200, 201].includes(published.status)) responseError("skill publish", published);
		result.publishSeconds = elapsed(ops.now, publishStarted);
		const version = record(record(published.json)?.version);
		const provider = SkillProviderIdV1Schema.safeParse(version?.provider);
		if (provider.success && (version?.state === "published" || version?.state === "pending_review" ||
			version?.state === "rejected" || version?.state === "revoked"))
			result.version = { state: version.state, provider: provider.data };
		if (version?.state !== "published" || version.visibility !== "PRIVATE" || version.version !== "1.0.0" ||
			!provider.success || !opaque(version.skillVersionId) || typeof version.packageDigest !== "string" ||
			typeof version.manifestDigest !== "string" || ![version.packageDigest, version.manifestDigest].every(digest => /^[a-f0-9]{64}$/u.test(digest)))
			return reject("ACCEPTANCE_SKILL_PRIVATE_PUBLICATION_INVALID");
		const { skillVersionId, packageDigest, manifestDigest } = version;

		result.stage = "install";
		const installed = await operation("POST", "/api/v2/skills/installations", { principalType: "user", principalId: user.userId, skillVersionId });
		if (![200, 201].includes(installed.status)) responseError("skill install", installed);
		const installation = record(record(installed.json)?.installation);
		if (installation?.state !== "installed" || installation.principalType !== "user" ||
			installation.principalId !== user.userId || installation.skillVersionId !== skillVersionId)
			return reject("ACCEPTANCE_SKILL_INSTALLATION_MISMATCH");

		result.stage = "bind";
		const current = await ops.currentVersion(user, agentId);
		await ops.requireAgent(user, agentId);
		const bound = await operation("PUT", bindingsPath(agentId, current.version), {
			schemaVersion: 1, expectedConfigurationRevision: current.configurationRevision,
			bindings: [{ skillVersionId, grant }],
		});
		if (![200, 201].includes(bound.status)) responseError("skill bind", bound);
		const target = record(bound.json);
		if (target?.agentId !== agentId || target.agentVersion !== current.version || !positive(target.configurationRevision))
			return reject("ACCEPTANCE_SKILL_BINDING_MISMATCH");
		result.stage = "sync";
		const syncedAt = ops.now();
		result.targetPath = await waitForSkill(ops, user, agentId, current.version, target.configurationRevision, name,
			skillVersionId, packageDigest, manifestDigest);
		result.syncedSeconds = elapsed(ops.now, syncedAt);
		const rollStarted = ops.now();
		await ops.ready(agentId, token);
		result.agentReadySeconds = elapsed(ops.now, rollStarted);

		result.stage = "reply";
		await ops.requireAgent(user, agentId);
		const conversation = await ops.session.openConversation(user, agentId);
		result.sessionReadySeconds = conversation.sessionReadySeconds;
		const reply = await ops.session.sendAndWait(user, conversation,
			`Use the ${name} skill and reply with exactly the agent-infra acceptance token it defines, nothing else.`);
		ops.cancellation.signal.throwIfAborted();
		result.sse = reply.sse;
		result.completedSeconds = reply.completedSeconds;
		result.replyMatched = reply.text.includes(secret);
		if (!result.replyMatched) return reject("reply does not contain the token from the Skill");
		result.stage = "passed";
		result.passed = true;
	} catch (error) { outcome(ops, result, error); }
	result.seconds = elapsed(ops.now, started);
	return result;
}
