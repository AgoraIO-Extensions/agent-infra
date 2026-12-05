import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { dirname, isAbsolute } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import {
	installPreviewPiCheckpointSqlClient,
	type PiCheckpointSqlReference,
	previewPiCheckpointSqlReader,
	readPreviewPiCheckpointSqlMaterial,
} from "./pi-checkpoint-readonly.ts";

const namespace = "agent-infra-preview-p1";
const label = "agent-infra.agora.io/";
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const id = /^[a-zA-Z0-9][a-zA-Z0-9._:@-]{0,127}$/u;
const maximumWaitMs = 115_000;
const deleteTimeoutMs = 4000;

type Binding = {
	namespaceUid: string;
	agentId: string;
	actorId: string;
	sessionId: string;
	sandboxId: string;
	podUid: string;
	sessionGeneration: number;
	resourceFence: number;
	executionId: string;
	sequence: number;
	baseSequence: number;
	sourceSha: string;
	revision: number;
	hostImageDigest: string;
	boundary: "midturn" | "after-confirm";
};

type Round = {
	status: string;
	currentSequence: number;
	outcome: string;
	modelStarted: boolean;
	agentCreationChannel: string;
	agentCreatorType: string | null;
	agentCreatorId: string | null;
	sessionPrincipalType: string;
	sessionPrincipalId: string;
};

type Deletion = Binding & {
	oldPodResourceVersion: string;
	confirmedSequence: number;
	statusBeforeDelete: string;
	terminalHeldUntil?: number;
};

type IO = {
	kube(args: string[], input?: string, timeoutMs?: number): string;
	readRound(binding: Binding): Round | null;
	beforeDelete(receipt: Deletion): void;
	now?: () => number;
	wait?: (ms: number) => Promise<void>;
};

function requireFact(ok: unknown, code: string): asserts ok {
	if (!ok) throw new Error(`PI_CHECKPOINT_POD_LOSS_${code}`);
}

function parseBinding(input: unknown): Binding {
	requireFact(input && typeof input === "object", "BINDING_INVALID");
	const b = input as Binding;
	const safeCounter = (n: unknown, min = 1) =>
		typeof n === "number" && Number.isSafeInteger(n) && n >= min;
	requireFact(
		Object.keys(b).length === 15 &&
			[b.namespaceUid, b.sessionId, b.sandboxId, b.podUid].every(
				(value) => typeof value === "string" && uuid.test(value),
			) &&
			[b.agentId, b.actorId, b.executionId].every(
				(value) => typeof value === "string" && id.test(value),
			) &&
			[b.sessionGeneration, b.resourceFence, b.sequence, b.revision].every(
				(value) => safeCounter(value),
			) &&
			safeCounter(b.baseSequence, 0) &&
			b.baseSequence < b.sequence &&
			(b.boundary === "after-confirm" ||
				(b.boundary === "midturn" && b.baseSequence > 0)) &&
			typeof b.sourceSha === "string" &&
			/^[a-f0-9]{40}$/u.test(b.sourceSha) &&
			typeof b.hostImageDigest === "string" &&
			/^sha256:[a-f0-9]{64}$/u.test(b.hostImageDigest),
		"BINDING_INVALID",
	);
	return b;
}

// kubectl exec has no UID precondition. Compare the Downward API facts inside
// the named container before creating a claim or reading a confirmation.
const hostCommand = `
const fs = require("node:fs");
const { isDeepStrictEqual } = require("node:util");
const { binding, action, expiresAt } = JSON.parse(fs.readFileSync(0, "utf8"));
const env = process.env;
const { executionId, sequence, ...scope } = binding;
const actual = {
	...JSON.parse(env.AGENT_INFRA_RUNTIME_CHECKPOINT_BINDING),
	agentId: env.AGENT_INFRA_RUNTIME_AGENT_ID,
	podUid: env.AGENT_INFRA_RUNTIME_CHECKPOINT_POD_UID,
};
if (env.AGENT_INFRA_RUNTIME_CHECKPOINT_NAMESPACE !== "${namespace}" ||
	!isDeepStrictEqual(actual, scope)) process.exit(1);
const dir = "/tmp/pi-checkpoint-4992";
if (action === "midturn" || action === "after-confirm") {
	fs.mkdirSync(dir, { mode: 0o700 });
	fs.writeFileSync(dir + "/intent.json", JSON.stringify(
		action === "after-confirm" ? { ...binding, expiresAt } : {}
	), { flag: "wx", mode: 0o600 });
} else if (action === "read") {
	try {
		const parent = fs.lstatSync(dir);
		if (!parent.isDirectory() || (parent.mode & 0o777) !== 0o700) process.exit(1);
		const file = fs.openSync(dir + "/confirmed.json",
			fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
		const info = fs.fstatSync(file);
		if (!info.isFile() || info.size > 1024 || (info.mode & 0o777) !== 0o600) process.exit(1);
		const bytes = Buffer.alloc(1025);
		const read = fs.readSync(file, bytes);
		fs.closeSync(file);
		if (read > 1024) process.exit(1);
		process.stdout.write(JSON.stringify({
			proof: JSON.parse(bytes.toString("utf8", 0, read)),
			observedAt: Date.now(),
		}));
	} catch (error) {
		if (error.code !== "ENOENT") process.exit(1);
	}
} else process.exit(1);
`;

const slotFields =
	'{{.data.state | base64decode}}{{" "}}{{.data.sourceSha | base64decode}}{{" "}}{{.data.revision | base64decode}}';

export async function runPiCheckpointPodLoss(
	input: unknown,
	io: IO,
	applicationId: string,
	approvedUntil = Number.POSITIVE_INFINITY,
) {
	const b = parseBinding(input);
	requireFact(
		typeof applicationId === "string" &&
			id.test(applicationId) &&
			b.actorId === applicationId,
		"ACCEPTANCE_PROVENANCE_MISMATCH",
	);
	const name = `sandbox-${b.sandboxId}`;
	const now = io.now ?? Date.now;
	const wait = io.wait ?? sleep;
	const deadline = Math.min(now() + maximumWaitMs, approvedUntil);
	requireFact(now() < deadline, "ACCEPTANCE_EXPIRED");
	const maximumTick = performance.now() + maximumWaitMs;
	const stillOpen = () => performance.now() < maximumTick && now() < deadline;
	const holdBinding = {
		agentId: b.agentId,
		sessionId: b.sessionId,
		sandboxId: b.sandboxId,
		podUid: b.podUid,
		sessionGeneration: b.sessionGeneration,
		resourceFence: b.resourceFence,
		executionId: b.executionId,
		sequence: b.sequence,
	};

	function readNamespace() {
		const ns = JSON.parse(
			io.kube(["get", "namespace", namespace, "-o", "json"]),
		);
		requireFact(
			ns.kind === "Namespace" &&
				ns.metadata?.name === namespace &&
				ns.metadata.uid === b.namespaceUid &&
				!ns.metadata.deletionTimestamp &&
				ns.metadata.labels?.[label + "environment"] === "p1" &&
				ns.metadata.labels?.[label + "preview-status"] === "ready" &&
				ns.status?.phase === "Active",
			"NAMESPACE_MISMATCH",
		);
	}
	function readSlot() {
		const slot = io.kube([
			"get",
			"secret",
			"preview-slot-status",
			"-n",
			namespace,
			"-o",
			`go-template=${slotFields}`,
		]);
		requireFact(
			slot === `deployed ${b.sourceSha} ${b.revision}`,
			"DEPLOYMENT_MISMATCH",
		);
	}
	function readOriginalPod() {
		const p = JSON.parse(
			io.kube(["get", "pod", name, "-n", namespace, "-o", "json"]),
		);
		const m = p.metadata;
		type RuntimeContainer = {
			name: string;
			env?: { name: string; value?: string; valueFrom?: unknown }[];
			volumeMounts?: { name: string; mountPath: string }[];
		};
		const containers: RuntimeContainer[] | undefined = p.spec?.containers;
		const hostSpec = containers?.find(({ name }) => name === "runtime");
		const namespaceEnv = hostSpec?.env?.filter(
			({ name }) => name === "AGENT_INFRA_RUNTIME_CHECKPOINT_NAMESPACE",
		);
		const host = p.status?.containerStatuses?.find(
			({ name }: { name: string }) => name === "runtime",
		);
		requireFact(
			p.kind === "Pod" &&
				m?.namespace === namespace &&
				m.name === name &&
				m.uid === b.podUid &&
				!m.deletionTimestamp &&
				typeof m.resourceVersion === "string" &&
				/^\d+$/u.test(m.resourceVersion) &&
				!m.ownerReferences?.length &&
				m.labels?.[label + "managed"] === "session-sandbox-v1" &&
				m.labels[label + "sandbox-id"] === b.sandboxId &&
				m.labels[label + "generation"] === String(b.sessionGeneration) &&
				m.annotations?.[label + "agent-id"] === b.agentId &&
				m.annotations[label + "session-id"] === b.sessionId &&
				m.annotations[label + "fence"] === String(b.resourceFence) &&
				p.spec?.shareProcessNamespace === false &&
				containers?.some(({ name }) => name === "pi-paseo") &&
				containers.every(
					({ name, volumeMounts }) =>
						name === "runtime" ||
						!volumeMounts?.some(({ name }) => name === "runtime-tmp"),
				) &&
				hostSpec?.volumeMounts?.some(
					({ name, mountPath }) =>
						name === "runtime-tmp" && mountPath === "/tmp",
				) &&
				namespaceEnv?.length === 1 &&
				namespaceEnv[0]?.value === undefined &&
				isDeepStrictEqual(namespaceEnv[0]?.valueFrom, {
					fieldRef: { apiVersion: "v1", fieldPath: "metadata.namespace" },
				}) &&
				p.spec.initContainers?.some(
					({ name }: { name: string }) =>
						name === "workspace-checkpoint-restore",
				) &&
				p.status.phase === "Running" &&
				host?.ready === true &&
				Number.isSafeInteger(host?.restartCount) &&
				typeof host.imageID === "string" &&
				host.imageID.endsWith(`@${b.hostImageDigest}`),
			"POD_MISMATCH",
		);
		return {
			rv: m.resourceVersion as string,
			restartCount: host.restartCount as number,
		};
	}
	function control(action: Binding["boundary"] | "read") {
		return io.kube(
			[
				"exec",
				"-i",
				"-n",
				namespace,
				name,
				"-c",
				"runtime",
				"--",
				"/usr/local/bin/node",
				"-e",
				hostCommand,
			],
			JSON.stringify({ binding: holdBinding, action, expiresAt: deadline }),
		);
	}
	function readOpenRound() {
		const round = io.readRound(b);
		requireFact(
			round && (round.status === "unknown" || round.status === "processing"),
			"ROUND_NOT_OPEN",
		);
		requireFact(
			round.agentCreationChannel === "api" &&
				round.agentCreatorType === "application" &&
				round.agentCreatorId === applicationId &&
				round.sessionPrincipalType === "application" &&
				round.sessionPrincipalId === applicationId,
			"ACCEPTANCE_PROVENANCE_MISMATCH",
		);
		return round;
	}
	function checkBoundary(round: Round) {
		if (b.boundary === "midturn") {
			requireFact(
				round.currentSequence === b.baseSequence && !round.outcome,
				"MIDTURN_ALREADY_SAVED",
			);
			return round.modelStarted;
		}
		requireFact(
			(!round.outcome && round.currentSequence === b.baseSequence) ||
				(round.outcome === "saved" && round.currentSequence === b.sequence),
			"CHECKPOINT_MISMATCH",
		);
		return round.outcome === "saved";
	}

	readNamespace();
	readSlot();
	const original = readOriginalPod();
	const initial = readOpenRound();
	requireFact(
		!initial.outcome && initial.currentSequence === b.baseSequence,
		"BOUNDARY_ALREADY_PASSED",
	);
	control(b.boundary);
	let heldUntil: number | undefined;
	while (stillOpen()) {
		if (checkBoundary(readOpenRound())) {
			if (b.boundary === "midturn") break;
			const started = now();
			const sample = control("read");
			if (sample) {
				const { proof, observedAt } = JSON.parse(sample);
				const { releaseAt, ...bound } = proof;
				requireFact(
					isDeepStrictEqual(bound, holdBinding) &&
						Number.isSafeInteger(releaseAt) &&
						Number.isSafeInteger(observedAt) &&
						releaseAt <= deadline &&
						releaseAt - observedAt <= 20_000,
					"CONFIRMATION_MISMATCH",
				);
				// Use the request start as the earliest possible Host observation.
				heldUntil = Math.min(deadline, started + releaseAt - observedAt);
				break;
			}
		}
		await wait(250);
	}
	const current = readOriginalPod();
	requireFact(current.restartCount === original.restartCount, "POD_RESTARTED");
	const round = readOpenRound();
	requireFact(stillOpen() && checkBoundary(round), "BOUNDARY_NOT_REACHED");
	if (b.boundary === "after-confirm")
		requireFact(
			heldUntil && heldUntil - now() > deleteTimeoutMs + 1000,
			"CONFIRMATION_EXPIRED",
		);
	const requested = {
		...b,
		oldPodResourceVersion: current.rv,
		confirmedSequence: round.currentSequence,
		statusBeforeDelete: round.status,
		...(heldUntil !== undefined ? { terminalHeldUntil: heldUntil } : {}),
	};
	io.beforeDelete(requested);
	readNamespace();
	readSlot();
	const finalPod = readOriginalPod();
	requireFact(isDeepStrictEqual(finalPod, current), "POD_CHANGED");
	const finalRound = readOpenRound();
	requireFact(
		checkBoundary(finalRound) && isDeepStrictEqual(finalRound, round),
		"BOUNDARY_CHANGED",
	);
	requireFact(
		stillOpen() &&
			(heldUntil === undefined || heldUntil - now() > deleteTimeoutMs + 1000),
		"BOUNDARY_EXPIRED",
	);
	io.kube(
		[
			"delete",
			"--raw",
			`/api/v1/namespaces/${namespace}/pods/${name}`,
			"-f",
			"-",
		],
		JSON.stringify({
			apiVersion: "v1",
			kind: "DeleteOptions",
			gracePeriodSeconds: 0,
			preconditions: { uid: b.podUid, resourceVersion: current.rv },
		}),
		deleteTimeoutMs,
	);
	return requested;
}

const query = `
begin read only;
set local statement_timeout = '2500ms';
select json_build_object(
	'status', e.status,
	'currentSequence', coalesce((a.checkpoint_state->'current'->>'sequence')::bigint, 0),
	'outcome', coalesce(e.checkpoint_result->>'outcome', ''),
	'agentCreationChannel', m.creation_channel,
	'agentCreatorType', m.creator_principal_type,
	'agentCreatorId', m.creator_principal_id,
	'sessionPrincipalType', c.principal_type,
	'sessionPrincipalId', c.actor_id,
	'modelStarted', exists (
		select 1 from platform.conversation_events v
		where v.execution_id = e.execution_id and v.conversation_id = e.conversation_id
			and v.source = 'runtime' and v.event_type = 'text.delta'
	)
)
from platform.conversation_executions e join platform.session_sandbox_allocations a
	on a.conversation_id = e.conversation_id and a.sandbox_id = e.sandbox_id
	and a.agent_id = e.agent_id and a.actor_id = e.actor_id and a.session_generation = e.session_generation
	and a.principal_type = e.principal_type and a.channel_id = e.channel_id
join platform.conversations c on c.id = e.conversation_id and c.agent_id = e.agent_id
	and c.actor_id = e.actor_id and c.principal_type = e.principal_type and c.channel_id = e.channel_id
	and c.session_generation = e.session_generation
join platform.agent_applications m on m.agent_id = c.agent_id
where e.execution_id = :'execution' and e.conversation_id = :'session'
	and e.agent_id = :'agent' and e.actor_id = :'actor' and e.terminal_observed_at is null
	and e.session_generation = :'generation'::bigint and e.original_operation_digest is not null
	and e.required_checkpoint_sequence = :'sequence'::bigint
	and e.checkpoint_admission->>'baseSequence' = :'base'
	and e.checkpoint_admission->>'resourceFence' = :'fence'
	and (e.checkpoint_result is null or e.checkpoint_result->>'sequence' = :'sequence')
	and e.managed_runtime_target->>'sessionPodUid' = :'pod'
	and a.sandbox_id = :'sandbox' and a.resource_fence = :'fence'::bigint
	and a.workspace_storage = 'checkpoint' and a.desired_state = 'running' and a.status = 'ready'
	and a.resource_policy->>'namespace' = '${namespace}'
	and a.resource_observation->'workspaceCheckpointRestore'->>'podUid' = :'pod'
	and current_user = session_user
	and exists (select 1 from pg_roles where rolname = current_user
		and not (rolsuper or rolcreaterole or rolcreatedb or rolbypassrls))
	and not exists (
		select 1 from (values ('platform.conversation_executions'), ('platform.conversation_events'),
			('platform.session_sandbox_allocations'), ('platform.conversations'),
			('platform.agent_applications')) resources(relation)
		where has_table_privilege(relation, 'INSERT,UPDATE,DELETE,TRUNCATE,TRIGGER')
	);
rollback;
`;

function executeKube(
	args: string[],
	env: NodeJS.ProcessEnv,
	input?: string,
	timeout = 7000,
) {
	const result = spawnSync("kubectl", args, {
		encoding: "utf8",
		input,
		timeout,
		env,
		maxBuffer: 512 * 1024,
	});
	requireFact(result.status === 0, "KUBERNETES_COMMAND_UNCONFIRMED");
	return result.stdout.trim();
}

type PreviewSample = {
	applicationId: string;
	expiresAt: number;
	databaseSecret: PiCheckpointSqlReference;
	binding: Binding;
};

// A queued run keeps its original dispatch inputs across all attempts.
export function previewPiCheckpointSelection(
	inputs:
		| {
				command?: unknown;
				slot?: unknown;
				pi_checkpoint_sample_sha256?: unknown;
		  }
		| undefined,
	attempt: string | undefined,
) {
	const digest = inputs?.pi_checkpoint_sample_sha256;
	if (digest === undefined || digest === "") return undefined;
	requireFact(
		inputs?.command === "accept" &&
			(inputs.slot === "p1" || inputs.slot === undefined) &&
			attempt === "1" &&
			typeof digest === "string" &&
			/^[a-f0-9]{64}$/u.test(digest),
		"DISPATCH_SELECTION_INVALID",
	);
	return digest;
}

function parsePreviewSample(material: unknown, now: number): PreviewSample {
	requireFact(
		material && typeof material === "object" && !Array.isArray(material),
		"ACCEPTANCE_INPUT_INVALID",
	);
	requireFact(!Object.hasOwn(material, "recheck"), "RECHECK_NOT_WRITABLE");
	const sample = (material as { piCheckpointPodLoss?: PreviewSample })
		.piCheckpointPodLoss;
	requireFact(
		sample &&
			typeof sample === "object" &&
			Object.keys(sample).length === 4 &&
			sample.databaseSecret &&
			typeof sample.databaseSecret === "object" &&
			Object.keys(sample.databaseSecret).length === 2 &&
			typeof sample.databaseSecret.uid === "string" &&
			uuid.test(sample.databaseSecret.uid) &&
			typeof sample.databaseSecret.resourceVersion === "string" &&
			/^[1-9][0-9]{0,30}$/u.test(sample.databaseSecret.resourceVersion) &&
			typeof sample.applicationId === "string" &&
			id.test(sample.applicationId) &&
			Number.isSafeInteger(sample.expiresAt) &&
			sample.expiresAt > now &&
			sample.expiresAt <= now + 30 * 60_000,
		"ACCEPTANCE_INPUT_INVALID",
	);
	const binding = parseBinding(sample.binding);
	requireFact(
		binding.actorId === sample.applicationId,
		"ACCEPTANCE_PROVENANCE_MISMATCH",
	);
	return { ...sample, binding };
}

function sampleDigest({
	applicationId,
	expiresAt,
	binding,
	databaseSecret,
}: PreviewSample) {
	const fields = Object.keys(binding).sort() as (keyof Binding)[];
	const canonical = JSON.stringify([
		2,
		applicationId,
		expiresAt,
		[databaseSecret.uid, databaseSecret.resourceVersion],
		fields.map((key) => [key, binding[key]]),
	]);
	return createHash("sha256").update(canonical).digest("hex");
}

export function previewPiCheckpointSampleSha256(
	material: unknown,
	now = Date.now(),
) {
	return sampleDigest(parsePreviewSample(material, now));
}

// Compare protected material against the exact sample selected when the run was queued.
export function previewPiCheckpointSample(
	material: unknown,
	selectedSha256: string,
	now = Date.now(),
) {
	const sample = parsePreviewSample(material, now);
	requireFact(
		sampleDigest(sample) === selectedSha256,
		"ACCEPTANCE_SAMPLE_MISMATCH",
	);
	return sample;
}

type PreviewExecution = {
	env: NodeJS.ProcessEnv;
	kubeconfig: string;
	deployed: { namespaceUid: string; sourceSha: string; revision: number };
	journal: (entry: string) => void;
};

export async function acceptPreviewPiCheckpointPodLoss(
	sample: PreviewSample,
	{ env, kubeconfig, deployed, journal }: PreviewExecution,
) {
	const { binding } = sample;
	requireFact(
		env.GITHUB_REPOSITORY === "AgoraIO-Extensions/agent-infra" &&
			env.GITHUB_REF === "refs/heads/main" &&
			env.GITHUB_REF_PROTECTED === "true" &&
			env.GITHUB_EVENT_NAME === "workflow_dispatch" &&
			env.GITHUB_RUN_ATTEMPT === "1" &&
			env.GITHUB_WORKFLOW_REF ===
				"AgoraIO-Extensions/agent-infra/.github/workflows/deploy-preview.yml@refs/heads/main" &&
			isAbsolute(kubeconfig),
		"UNTRUSTED_PREVIEW_EXECUTOR",
	);
	requireFact(
		binding.namespaceUid === deployed.namespaceUid &&
			binding.sourceSha === deployed.sourceSha &&
			binding.revision === deployed.revision,
		"DEPLOYMENT_MISMATCH",
	);
	const kube: IO["kube"] = (args, data, timeout) =>
		executeKube(
			[
				"--kubeconfig",
				kubeconfig,
				"--request-timeout=" + (timeout ?? 6000) + "ms",
				...args,
			],
			env,
			data,
			timeout,
		);
	const work = dirname(kubeconfig);
	const client = installPreviewPiCheckpointSqlClient(work, env);
	requireFact(sample.expiresAt > Date.now(), "ACCEPTANCE_EXPIRED");
	const sqlMaterial = readPreviewPiCheckpointSqlMaterial(
		kube,
		sample.databaseSecret,
	);
	const receipt = await previewPiCheckpointSqlReader(
		kube,
		sqlMaterial,
		{ work, kubeconfig, env, client },
		(readSql) =>
			runPiCheckpointPodLoss(
				binding,
				{
					kube,
					readRound(b) {
						const args = {
							execution: b.executionId,
							session: b.sessionId,
							agent: b.agentId,
							actor: b.actorId,
							generation: b.sessionGeneration,
							sequence: b.sequence,
							base: b.baseSequence,
							fence: b.resourceFence,
							pod: b.podUid,
							sandbox: b.sandboxId,
						};
						const result = readSql(query, args);
						return result ? JSON.parse(result) : null;
					},
					beforeDelete: (value) =>
						journal(JSON.stringify({ phase: "delete-attempt", ...value })),
				},
				sample.applicationId,
				sample.expiresAt,
			),
	);
	journal(JSON.stringify({ phase: "delete-accepted", ...receipt }));
	return { boundary: binding.boundary, deletion: "accepted" as const };
}
