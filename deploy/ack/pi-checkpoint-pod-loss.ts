import { spawnSync } from "node:child_process";
import { lstatSync, readFileSync, writeFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";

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

export async function runPiCheckpointPodLoss(input: unknown, io: IO) {
	const b = parseBinding(input);
	const name = `sandbox-${b.sandboxId}`;
	const now = io.now ?? Date.now;
	const wait = io.wait ?? sleep;
	const deadline = now() + maximumWaitMs;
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
	readNamespace();
	readSlot();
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
	'modelStarted', exists (
		select 1 from platform.conversation_events v
		where v.execution_id = e.execution_id and v.conversation_id = e.conversation_id
			and v.source = 'runtime' and v.event_type = 'text.delta'
	)
)
from platform.conversation_executions e join platform.session_sandbox_allocations a
	on a.conversation_id = e.conversation_id and a.sandbox_id = e.sandbox_id
	and a.agent_id = e.agent_id and a.actor_id = e.actor_id and a.session_generation = e.session_generation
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
	and exists (select 1 from pg_roles where rolname = current_user
		and not (rolsuper or rolcreaterole or rolcreatedb or rolbypassrls))
	and not exists (
		select 1 from (values ('platform.conversation_executions'), ('platform.conversation_events'),
			('platform.session_sandbox_allocations')) resources(relation)
		where has_table_privilege(relation, 'INSERT,UPDATE,DELETE,TRUNCATE,TRIGGER')
	);
rollback;
`;

function execute(tool: string, args: string[], input?: string, timeout = 7000) {
	const result = spawnSync(tool, args, {
		encoding: "utf8",
		input,
		timeout,
		maxBuffer: 512 * 1024,
	});
	requireFact(
		result.status === 0,
		tool === "psql" ? "STORE_READ_FAILED" : "KUBERNETES_COMMAND_UNCONFIRMED",
	);
	return result.stdout.trim();
}

async function main() {
	const [, , bindingPath, outputDirectory] = process.argv;
	const kubeconfig = process.env.AGENT_INFRA_KUBECONFIG;
	const serviceFile = process.env.PGSERVICEFILE;
	requireFact(
		process.argv.length === 4 &&
			isAbsolute(bindingPath ?? "") &&
			isAbsolute(outputDirectory ?? "") &&
			kubeconfig &&
			isAbsolute(kubeconfig) &&
			serviceFile &&
			isAbsolute(serviceFile) &&
			process.env.PGSERVICE &&
			id.test(process.env.PGSERVICE),
		"PROTECTED_CONFIGURATION_REQUIRED",
	);
	const file = lstatSync(bindingPath);
	const directory = lstatSync(outputDirectory);
	requireFact(
		file.isFile() &&
			file.nlink === 1 &&
			file.size <= 4096 &&
			(file.mode & 0o077) === 0 &&
			directory.isDirectory() &&
			(directory.mode & 0o077) === 0,
		"PRIVATE_PATH_REQUIRED",
	);
	const receipt = await runPiCheckpointPodLoss(
		JSON.parse(readFileSync(bindingPath, "utf8")),
		{
			kube: (args, data, timeout) =>
				execute(
					"kubectl",
					[
						"--kubeconfig",
						kubeconfig,
						`--request-timeout=${timeout ?? 6000}ms`,
						...args,
					],
					data,
					timeout,
				),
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
				const result = execute(
					"psql",
					[
						"-X",
						"-w",
						"-qAt",
						"-v",
						"ON_ERROR_STOP=1",
						...Object.entries(args).flatMap(([key, value]) => [
							"-v",
							`${key}=${value}`,
						]),
					],
					query,
				);
				return result ? JSON.parse(result) : null;
			},
			beforeDelete: (value) =>
				writeFileSync(
					`${outputDirectory}/delete-attempt.json`,
					JSON.stringify(value) + "\n",
					{ flag: "wx", mode: 0o600 },
				),
		},
	);
	writeFileSync(
		`${outputDirectory}/delete-accepted.json`,
		JSON.stringify(receipt) + "\n",
		{ flag: "wx", mode: 0o600 },
	);
}

if (import.meta.main) {
	try {
		await main();
	} catch (error) {
		const code =
			error instanceof Error &&
			/^PI_CHECKPOINT_POD_LOSS_[A-Z_]+$/u.test(error.message)
				? error.message
				: "PI_CHECKPOINT_POD_LOSS_UNCONFIRMED";
		process.stderr.write(code + "\n");
		process.exitCode = 1;
	}
}
