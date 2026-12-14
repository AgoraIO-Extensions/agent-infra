import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	readFileSync,
	renameSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { oidcKubeconfig } from "../github-oidc-credential.ts";
import {
	admissionObjects,
	installedNamespaceUid,
	namespaceBindingLabel,
	namespaceUidPattern,
	policyName,
	positiveInteger,
	writerIdentity,
} from "./bootstrap.ts";
import {
	controllerClass,
	controllerDeployment,
	controllerNamespace,
	type Declaration,
	declaredObjects,
	type Descriptor,
	digest,
	ingressClass,
	ingressControllerDigest,
	issuer,
	namespace,
	qualified,
	repository,
	restPath,
	resourceName,
	resourceTypes,
	routeDefinition,
	workflow,
	workflowPath,
} from "./objects.ts";
import { type PullMaterialReceipt, verifyPullMaterialReceipt } from "./pull-material.ts";
import { collectPullReviews, isolationCheckpointPattern } from "./pull-isolation.ts";
import { receiverRuntime, RuntimeVerificationError } from "./runtime.ts";
import { hostFor, sides } from "./receiver.ts";
import {
	type AuditedCreation,
	createFieldManager,
	type LiveObject,
	type Operation,
	ReceiptError,
	type RestoreReceipt,
	type Run,
	type Version,
	runOperation,
} from "./restore.ts";

const ca = "/etc/agent-infra/kube-ca/ca.crt";
const gitSha = /^[a-f0-9]{40}$/u;
const digestPattern = /^[a-f0-9]{64}$/u;
const runKey = (run: Run) => `${run.runId}-${run.attempt}`;
const mainRef = "refs/heads/main";
const sharedRoutes = [
	"aa4439-mock-1127",
	"agent-infra-web",
	"ext4425-relay-a",
	"ext4425-relay-b",
];
const canonicalHosts = sides.map(hostFor);

function ensure(value: unknown, code: string): asserts value {
	if (!value) throw new ReceiptError(code);
}

type Env = NodeJS.ProcessEnv;

export function workflowInput(env: Env): {
	operation: Operation;
	run: Run;
	original?: Run;
	source: { sha: string; tree: string };
} {
	ensure(
		env.GITHUB_REPOSITORY === repository &&
			env.GITHUB_EVENT_NAME === "workflow_dispatch" &&
			env.GITHUB_REF === mainRef &&
			env.GITHUB_REF_PROTECTED === "true" &&
			env.GITHUB_WORKFLOW_REF === `${repository}/${workflowPath}@${mainRef}` &&
			typeof env.GITHUB_SHA === "string" &&
			gitSha.test(env.GITHUB_SHA) &&
			env.GITHUB_WORKFLOW_SHA === env.GITHUB_SHA &&
			gitSha.test(env.ACK_4438_SOURCE_TREE ?? "") &&
			positiveInteger.test(env.GITHUB_RUN_ID ?? "") &&
			positiveInteger.test(env.GITHUB_RUN_ATTEMPT ?? ""),
		"ACK_4438_UNTRUSTED_SOURCE",
	);
	const operation = env.ACK_4438_OPERATION;
	ensure(
		operation === "restore" ||
			operation === "status" ||
			operation === "cleanup",
		"ACK_4438_OPERATION_INVALID",
	);
	const run = { runId: env.GITHUB_RUN_ID!, attempt: env.GITHUB_RUN_ATTEMPT! };
	const hasOriginal = Boolean(
		env.ACK_4438_ORIGINAL_RUN || env.ACK_4438_ORIGINAL_ATTEMPT,
	);
	const original = hasOriginal
		? {
				runId: env.ACK_4438_ORIGINAL_RUN ?? "",
				attempt: env.ACK_4438_ORIGINAL_ATTEMPT ?? "",
			}
		: undefined;
	ensure(
		(operation !== "cleanup" || original) &&
			(!original ||
				(positiveInteger.test(original.runId) &&
					positiveInteger.test(original.attempt) &&
					(original.runId !== run.runId ||
						Number(original.attempt) < Number(run.attempt)))),
		"ACK_4438_ORIGINAL_RUN_INVALID",
	);
	return {
		operation,
		run,
		original,
		source: { sha: env.GITHUB_SHA, tree: env.ACK_4438_SOURCE_TREE! },
	};
}

type Installation = {
	namespaceUid: string;
	declarationDigest: string;
	accessReceiptSha256: string;
	networkReceiptSha256: string;
	networkControllerDigest: string;
	materialReceiptSha256: string;
	runtimePolicy?: Version & { generation: number };
	pullMaterial?: PullMaterialReceipt;
	cleanup?: {
		runId: string;
		attempt: string;
		ownershipReceiptSha256: string;
		fieldEvidenceSha256: string;
		auditedCreation?: AuditedCreation;
	};
};

export function readInstallation(
	env: Env,
	operation: Operation,
	original: Run | undefined,
	runtime?: Pick<ReturnType<typeof receiverRuntime>, "image" | "mirrorReceiptSha256">,
) {
	let binding: Installation;
	try {
		binding = JSON.parse(env.ACK_4438_INSTALLATION ?? "");
	} catch {
		throw new ReceiptError("ACK_4438_INSTALLER_EVIDENCE_REQUIRED");
	}
	const withPull = binding?.pullMaterial !== undefined;
	const candidate = declaredObjects(undefined, runtime?.image, withPull);
	ensure(
		binding &&
			namespaceUidPattern.test(binding.namespaceUid) &&
			binding.declarationDigest === candidate.declarationDigest,
		"ACK_4438_INSTALLER_BINDING_REQUIRED",
	);
	if (withPull || operation === "restore")
		ensure(runtime && verifyPullMaterialReceipt(binding.pullMaterial, runtime.image, runtime.mirrorReceiptSha256) &&
			binding.pullMaterial.namespaceUid === binding.namespaceUid,
			"ACK_4438_PULL_MATERIAL_RECEIPT_REQUIRED");
	if (operation !== "status")
		ensure(activationComplete(binding), "ACK_4438_INSTALLER_EVIDENCE_REQUIRED");
	if (operation === "restore")
		ensure(
			binding.cleanup === undefined,
			"ACK_4438_MATERIAL_CLEANUP_IN_PROGRESS",
		);
	if (operation === "cleanup") {
		ensure(
			binding.cleanup &&
				original &&
				runKey(binding.cleanup) === runKey(original) &&
				digestPattern.test(binding.cleanup.ownershipReceiptSha256) &&
				digestPattern.test(binding.cleanup.fieldEvidenceSha256),
			"ACK_4438_CLEANUP_EVIDENCE_REQUIRED",
		);
		const audit = binding.cleanup.auditedCreation;
		if (audit !== undefined) {
			ensure(
				audit &&
					Object.hasOwn(resourceTypes, audit.kind) &&
					/^[a-z0-9-]+$/u.test(audit.name) &&
					namespaceUidPattern.test(audit.uid) &&
					namespaceUidPattern.test(audit.auditId),
				"ACK_4438_AUDIT_EVIDENCE_INVALID",
			);
		}
	}
	return { binding, candidate };
}

function activationComplete(binding: Installation) {
	return [
		binding.accessReceiptSha256,
		binding.networkReceiptSha256,
		binding.networkControllerDigest,
		binding.materialReceiptSha256,
	].every((value) => typeof value === "string" && digestPattern.test(value));
}

async function github<T>(route: string): Promise<T> {
	const response = await fetch(
		`https://api.github.com/repos/${repository}/${route}`,
		{
			headers: {
				authorization: `Bearer ${process.env.GITHUB_TOKEN}`,
				accept: "application/vnd.github+json",
			},
			redirect: "error",
			signal: AbortSignal.timeout(12_000),
		},
	);
	ensure(response.ok, "ACK_4438_GITHUB_READ_FAILED");
	return response.json() as Promise<T>;
}

async function verifiedOriginalRun(original: Run) {
	const [actual, definition] = await Promise.all([
		github<{
			id: number;
			run_attempt: number;
			workflow_id: number;
			path: string;
			event: string;
			head_branch: string;
			head_sha: string;
			status: string;
			head_repository?: { full_name?: string };
		}>(`actions/runs/${original.runId}/attempts/${original.attempt}`),
		github<{ id: number; path: string }>(`actions/workflows/${workflow}`),
	]);
	ensure(
		String(actual.id) === original.runId &&
			String(actual.run_attempt) === original.attempt &&
			actual.workflow_id === definition.id &&
			definition.path === workflowPath &&
			actual.path.split("@")[0] === workflowPath &&
			actual.event === "workflow_dispatch" &&
			actual.status === "completed" &&
			actual.head_branch === "main" &&
			actual.head_repository?.full_name === repository &&
			gitSha.test(actual.head_sha),
		"ACK_4438_ORIGINAL_RUN_UNTRUSTED",
	);
	const commit = await github<{ sha: string; tree?: { sha?: string } }>(
		`git/commits/${actual.head_sha}`,
	);
	ensure(
		commit.sha === actual.head_sha && gitSha.test(commit.tree?.sha ?? ""),
		"ACK_4438_ORIGINAL_SOURCE_UNTRUSTED",
	);
	return { sha: actual.head_sha, tree: commit.tree!.sha! };
}

type ReadResource = {
	metadata: {
		name: string;
		namespace?: string;
		uid: string;
		resourceVersion?: string;
		generation?: number;
		deletionTimestamp?: string;
		labels?: Record<string, string>;
		annotations?: Record<string, string>;
	};
	spec?: Record<string, unknown>;
	data?: Record<string, string>;
	binaryData?: Record<string, string>;
	status?: {
		loadBalancer?: unknown;
		phase?: string;
		conditions?: { type: string; status: string }[];
		observedGeneration?: number;
		typeChecking?: { expressionWarnings?: unknown[] };
	};
};

export function installationBoundaryDigest(
	binding: Installation,
	controller: string,
	liveClass: ReadResource,
	liveIssuer: ReadResource,
) {
	const { cleanup: _cleanup, ...installation } = binding;
	return digest({
		installation,
		controller,
		ingressClass: routeDefinition(liveClass),
		issuer: routeDefinition(liveIssuer),
	});
}

export function receiverPullIsolation(
	writer: string,
	request: (args: string[], body: object) => { status: number | null; stdout: string },
) {
	return collectPullReviews(writer, async (declaration) => {
		// A resource builder can discover CRDs before posting the review. The raw
		// path uses the same kubeconfig and posts directly to these built-in APIs.
		const path = declaration.kind === "SelfSubjectReview"
			? "/apis/authentication.k8s.io/v1/selfsubjectreviews"
			: "/apis/authorization.k8s.io/v1/selfsubjectaccessreviews";
		const result = request(["create", "--raw", path, "-f", "-"], declaration);
		ensure(result.status === 0, "ACK_4438_KUBERNETES_REQUEST_FAILED");
		try {
			return JSON.parse(result.stdout);
		} catch {
			throw new ReceiptError("ACK_4438_PULL_REVIEW_RESPONSE_INVALID");
		}
	});
}

function kubernetes(
	config: string,
	writer: string,
	binding: Installation,
	objects: Declaration[],
	run: Run,
) {
	function request(args: string[], input?: object, ns = namespace) {
		return spawnSync(
			"kubectl",
			[
				"--kubeconfig",
				config,
				"--namespace",
				ns,
				"--request-timeout=15s",
				...args,
			],
			{
				input: input && JSON.stringify(input),
				encoding: "utf8",
				timeout: 20_000,
				maxBuffer: 16 * 1024 * 1024,
				stdio: ["pipe", "pipe", "pipe"],
			},
		);
	}
	function call<T>(args: string[], input?: object, ns = namespace): T {
		const result = request(args, input, ns);
		ensure(result.status === 0, "ACK_4438_KUBERNETES_REQUEST_FAILED");
		return (result.stdout.trim() ? JSON.parse(result.stdout) : null) as T;
	}
	const list = (name: string, all = false) =>
		call<{ items: ReadResource[] }>([
			"get",
			name,
			...(all ? ["--all-namespaces"] : []),
			"-o",
			"json",
		]).items;
	const read = (name: string, ns = namespace) =>
		call<ReadResource>(["get", name, "-o", "json"], undefined, ns);
	const actual = call<{ status?: { userInfo?: { username?: string } } }>([
		"auth",
		"whoami",
		"-o",
		"json",
	]);
	ensure(
		actual.status?.userInfo?.username === writer,
		"ACK_4438_OIDC_IDENTITY_MISMATCH",
	);

	const installed = admissionObjects(binding.namespaceUid, writer, objects);
	function verifyAdmission(kind?: string) {
		for (const declaration of installed) {
			if (
				kind &&
				declaration.metadata.name !== policyName(kind as Descriptor["kind"])
			)
				continue;
			const resource = read(
				`${declaration.kind.toLowerCase()}.admissionregistration.k8s.io/${declaration.metadata.name}`,
			);
			const adopted = binding.runtimePolicy;
			if (adopted && declaration.kind === "ValidatingAdmissionPolicy" && declaration.metadata.name === policyName("Deployment")) {
				ensure(resource.metadata.uid === adopted.uid &&
					resource.metadata.generation === adopted.generation &&
					resource.status?.observedGeneration === adopted.generation &&
					positiveInteger.test(resource.metadata.resourceVersion ?? "") &&
					BigInt(resource.metadata.resourceVersion!) >= BigInt(adopted.resourceVersion),
					"ACK_4438_RUNTIME_POLICY_DRIFT");
			}
			ensure(
				digest(resource.spec) === digest(declaration.spec) &&
					!resource.metadata.deletionTimestamp &&
					!resource.status?.typeChecking?.expressionWarnings?.length,
				"ACK_4438_INSTALLED_ADMISSION_DRIFT",
			);
		}
	}
	verifyAdmission();

	function readBoundary() {
		const liveNamespace = read(`namespace/${namespace}`);
		const liveClass = read(`ingressclass/${ingressClass}`);
		const liveIssuer = read(`clusterissuer/${issuer}`);
		const controller = ingressControllerDigest(
			read(`deployment/${controllerDeployment}`, controllerNamespace),
			read(`configmap/${controllerDeployment}`, controllerNamespace),
			read(`service/${controllerDeployment}`, controllerNamespace),
		);
		ensure(
			controller &&
				(!activationComplete(binding) ||
					controller === binding.networkControllerDigest),
			"ACK_4438_NETWORK_EVIDENCE_DRIFT",
		);
		ensure(
			liveNamespace.metadata.uid === binding.namespaceUid &&
				liveNamespace.metadata.labels?.[namespaceBindingLabel] ===
					binding.namespaceUid &&
				liveNamespace.status?.phase === "Active" &&
				!liveNamespace.metadata.deletionTimestamp &&
				!liveClass.metadata.deletionTimestamp &&
				liveClass.spec?.controller === controllerClass &&
				!liveIssuer.metadata.deletionTimestamp &&
				liveIssuer.status?.conditions?.some(
					(condition) =>
						condition.type === "Ready" && condition.status === "True",
				),
			"ACK_4438_INACTIVE_BOUNDARY",
		);
		const ingresses = list("ingresses.networking.k8s.io", true);
		for (const ingress of ingresses) {
			if (
				ingress.metadata.namespace === namespace &&
				sides.some((side) => ingress.metadata.name === resourceName(side))
			)
				continue;
			const rules = ingress.spec?.rules as
				| { host?: string; http?: { paths?: { path?: string }[] } }[]
				| undefined;
			for (const rule of rules ?? []) {
				const found = canonicalHosts.some(
					(host) =>
						rule.host === host ||
						(rule.host?.startsWith("*.") &&
							host.slice(host.indexOf(".") + 1) === rule.host.slice(2)),
				);
				const paths = rule.http?.paths ?? [];
				ensure(
					!found ||
						(paths.length > 0 &&
							paths.every(({ path }) =>
								path?.startsWith("/.well-known/acme-challenge/"),
							)),
					"ACK_4438_INGRESS_HOST_OCCUPIED",
				);
			}
		}
		const shared = ingresses
			.filter(
				({ metadata }) =>
					metadata.namespace === namespace &&
					sharedRoutes.includes(metadata.name),
			)
			.sort((a, b) => a.metadata.name.localeCompare(b.metadata.name));
		ensure(
			shared.length === sharedRoutes.length,
			"ACK_4438_SHARED_ROUTES_MISSING",
		);
		return {
			namespaceUid: liveNamespace.metadata.uid,
			installationDigest: installationBoundaryDigest(
				binding,
				controller,
				liveClass,
				liveIssuer,
			),
			sharedRouteDigest: digest(shared.map(routeDefinition)),
		};
	}
	const get = (resource: Descriptor) =>
		call<LiveObject | null>([
			"get",
			qualified(resource),
			"--ignore-not-found",
			"-o",
			"json",
		]);
	return {
		async pullIsolation() {
			return receiverPullIsolation(writer, request);
		},
		readBoundary,
		get,
		verifyDryRun() {
			const fieldManager = createFieldManager(run);
			const args = [
				"create",
				"--dry-run=server",
				`--field-manager=${fieldManager}`,
				"-f",
				"-",
				"-o",
				"json",
			];
			const auditProbes = [];
			for (const object of objects) {
				const result = call<LiveObject>(args, object);
				if (object.kind !== "ConfigMap" && object.kind !== "Certificate")
					continue;
				ensure(
					result?.kind === object.kind &&
						result.metadata?.name === object.metadata.name &&
						result.metadata.namespace === namespace &&
						namespaceUidPattern.test(result.metadata.uid),
					"ACK_4438_AUDIT_PROBE_INVALID",
				);
				auditProbes.push({
					kind: result.kind,
					name: result.metadata.name,
					uid: result.metadata.uid,
				});
			}
			const map = objects.find((object) => object.kind === "ConfigMap");
			const deployment = objects.find((object) => object.kind === "Deployment");
			const route = objects.find((object) => object.kind === "Ingress");
			ensure(map && deployment && route, "ACK_4438_RESOURCE_DECLARATION");
			const wrongMount = structuredClone(deployment);
			const wrongRoute = structuredClone(route);
			const pod = wrongMount.spec?.template as {
				spec: { volumes: { secret?: { secretName: string } }[] };
			};
			const rules = wrongRoute.spec?.rules as {
				http: { paths: { backend: { service: { name: string } } }[] };
			}[];
			pod.spec.volumes[1]!.secret!.secretName = "aa4438-mock-b-auth";
			rules[0]!.http.paths[0]!.backend.service.name = "aa4438-mock-b";
			const extraSelector = structuredClone(deployment);
			(
				extraSelector.spec!.selector as Record<string, unknown>
			).matchExpressions = [
				{ key: "agent-infra.agora.io/receiver-side", operator: "Exists" },
			];
			const wrongResources = structuredClone(deployment);
			const template = wrongResources.spec!.template as {
				spec: { containers: { resources: { requests: { cpu: string } } }[] };
			};
			template.spec.containers[0]!.resources.requests.cpu = "101m";
			const denied = [
				{
					...map,
					metadata: { ...map.metadata, name: "aa4438-forbidden-dry-run" },
				},
				{ ...map, metadata: { ...map.metadata, namespace: "agent-infra" } },
				wrongMount,
				wrongRoute,
				extraSelector,
				wrongResources,
			];
			for (const object of denied) {
				const result = request(args, object, object.metadata.namespace);
				ensure(
					result.status === 1 &&
						/forbidden/iu.test(result.stderr) &&
						(object.metadata.namespace !== namespace ||
							result.stderr.includes(policyName(object.kind))),
					"ACK_4438_NEGATIVE_DRY_RUN_UNCONFIRMED",
				);
			}
			return {
				positive: objects.length,
				rejected: denied.length,
				identity: writer,
				fieldManager,
				auditProbes,
			};
		},
		previewCreate(object: Declaration) {
			verifyAdmission(object.kind);
			return call<LiveObject>([
				"create",
				"--dry-run=server",
				`--field-manager=${createFieldManager(run)}`,
				"-f",
				"-",
				"-o",
				"json",
			], object);
		},
		create(object: Declaration) {
			verifyAdmission(object.kind);
			return call<LiveObject>(
				[
					"create",
					`--field-manager=${createFieldManager(run)}`,
					"-f",
					"-",
					"-o",
					"json",
				],
				object,
			);
		},
		delete(resource: Descriptor, { uid, resourceVersion }: Version) {
			verifyAdmission(resource.kind);
			call(["delete", "--raw", restPath(resource), "-f", "-"], {
				apiVersion: "v1",
				kind: "DeleteOptions",
				propagationPolicy: "Background",
				preconditions: { uid, resourceVersion },
			});
			const deadline = Date.now() + 30_000;
			for (;;) {
				const current = get(resource);
				if (!current) return;
				ensure(
					current.metadata.uid === uid && Date.now() < deadline,
					"ACK_4438_CLEANUP_UNCONFIRMED",
				);
				Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000);
			}
		},
	};
}

export function verifyRuntimeForOperation(
	env: Env,
	request: ReturnType<typeof workflowInput>,
	receiptPath: string,
	reader?: Parameters<typeof receiverRuntime>[2],
) {
	const persist = (result: object) => {
		mkdirSync(dirname(receiptPath), { recursive: true, mode: 0o700 });
		writeFileSync(`${receiptPath}.tmp`, JSON.stringify({
			schemaVersion: 1, operation: request.operation, run: request.run, source: request.source, ...result,
		}), { mode: 0o600 });
		renameSync(`${receiptPath}.tmp`, receiptPath);
	};
	try {
		const runtime = receiverRuntime(env, request.source.sha, reader);
		persist({ status: "passed", publication: "passed", mirror: "passed", runtimeImage: runtime.publicImage });
		return runtime;
	} catch (error) {
		if (error instanceof RuntimeVerificationError) {
			persist({ status: "failed", phase: error.phase, result: error.message, publication: error.publication, mirror: error.mirror });
		}
		throw error;
	}
}

export function statusUsesHistoricalDeclaration(env: Env, operation: Operation) {
	if (operation !== "status") return false;
	try {
		const binding = JSON.parse(env.ACK_4438_INSTALLATION ?? "");
		return binding?.namespaceUid === installedNamespaceUid &&
			binding.declarationDigest === declaredObjects().declarationDigest &&
			binding.runtimePolicy === undefined && binding.pullMaterial === undefined;
	} catch {
		return false;
	}
}

async function main() {
	const env = process.env;
	const request = workflowInput(env);
	const checkpoint = env.ACK_4438_ISOLATION_CHECKPOINT;
	if (checkpoint) ensure(request.operation === "status" && !request.original &&
		isolationCheckpointPattern.test(checkpoint), "ACK_4438_PULL_ISOLATION_CHECKPOINT_INVALID");
	if (process.argv[2] === "authorize-original") {
		if (request.original) await verifiedOriginalRun(request.original);
		return;
	}
	ensure(
		env.RUNNER_TEMP &&
			existsSync(ca) &&
			/^[\w.:-]{1,128}$/u.test(env.KUBERNETES_OIDC_AUDIENCE ?? ""),
		"ACK_4438_EXECUTOR_CONFIGURATION",
	);
	const runFolder = join(env.RUNNER_TEMP, `ack4438-${runKey(request.run)}`);
	const runtime = !statusUsesHistoricalDeclaration(env, request.operation) && (env.ACK_4438_RUNTIME || env.ACK_4438_RUNTIME_PREFIX || request.operation === "restore")
		? verifyRuntimeForOperation(env, request, join(runFolder, "receipt", "runtime.json"))
		: undefined;
	const { binding, candidate } = readInstallation(
		env,
		request.operation,
		request.original,
		runtime,
	);
	if (runtime) {
		const adopted = binding.runtimePolicy;
		ensure(adopted && namespaceUidPattern.test(adopted.uid) &&
			positiveInteger.test(adopted.resourceVersion) &&
			Number.isSafeInteger(adopted.generation) && adopted.generation > 2,
			"ACK_4438_RUNTIME_POLICY_RECEIPT_REQUIRED");
	}
	const writer = writerIdentity(
		env.GITHUB_REPOSITORY_OWNER_ID ?? "",
		env.GITHUB_REPOSITORY_ID ?? "",
	);
	const config = join(runFolder, "kubeconfig");
	const receiptPath = join(runFolder, "receipt", "receiver.json");
	let original: RestoreReceipt | undefined;
	if (request.original) {
		const source = await verifiedOriginalRun(request.original);
		const path = join(env.RUNNER_TEMP, "ack4438-original", "receiver.json");
		original = JSON.parse(readFileSync(path, "utf8")) as RestoreReceipt;
		ensure(
			digest(original.source) === digest(source) &&
				runKey(original.run) === runKey(request.original),
			"ACK_4438_ORIGINAL_SOURCE_UNTRUSTED",
		);
	}
	mkdirSync(dirname(receiptPath), { recursive: true, mode: 0o700 });
	writeFileSync(
		config,
		oidcKubeconfig(
			env.KUBERNETES_OIDC_AUDIENCE!,
			fileURLToPath(new URL("../github-oidc-credential.ts", import.meta.url)),
			ca,
		),
		{ mode: 0o600 },
	);
	const kube = kubernetes(
		config,
		writer,
		binding,
		candidate.objects,
		request.run,
	);
	const installationDigest = kube.readBoundary().installationDigest;
	const pullIsolation = request.operation === "status" ? await kube.pullIsolation() : undefined;
	if (request.operation === "status") ensure(pullIsolation, "ACK_4438_PULL_ISOLATION_UNVERIFIED");
	if (pullIsolation && checkpoint) pullIsolation.checkpoint = checkpoint;
	const preflight =
		request.operation === "status" && !activationComplete(binding)
			? kube.verifyDryRun()
			: undefined;
	const receipt = runOperation(
		{
			...request,
			...candidate,
			runtimeImage: runtime?.publicImage,
			original,
			auditedCreation:
				request.operation === "cleanup"
					? binding.cleanup?.auditedCreation
					: undefined,
			namespaceUid: binding.namespaceUid,
			installationDigest,
		},
		kube,
		(record) => {
			writeFileSync(
				`${receiptPath}.tmp`,
				JSON.stringify({ ...record, ...(preflight && { preflight }), ...(pullIsolation && { pullIsolation }) }, null, 2),
				{ mode: 0o600 },
			);
			renameSync(`${receiptPath}.tmp`, receiptPath);
		},
	);
	console.log(
		JSON.stringify({
			run: receipt.run,
			operation: receipt.operation,
			source: receipt.source,
			verifiedResources: receipt.observations.length,
			ready: receipt.observations.filter(({ live }) => live?.ready === true)
				.length,
		}),
	);
}

if (
	process.argv[1] &&
	import.meta.url === pathToFileURL(process.argv[1]).href
) {
	try {
		await main();
	} catch (error) {
		console.error(
			error instanceof ReceiptError
				? error.message
				: "ACK_4438_EXECUTOR_FAILED",
		);
		process.exitCode = 1;
	}
}
