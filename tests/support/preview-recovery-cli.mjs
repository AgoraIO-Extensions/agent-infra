import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
	appendFileSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { registerHooks, syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { appSourceExports } from "../../deploy/ack/app-executor.ts";
import { unpack } from "../../deploy/ack/preflight-results.ts";
import { publishInputs } from "../../deploy/ack/preview-deployment-inputs.ts";
import { applyPreviewHelm as applyProductionPreviewHelm } from "../../deploy/ack/preview-helm-write.ts";
import { renderPreviewValues } from "../../deploy/ack/preview-render-values.ts";
import { updateSlot } from "../../deploy/ack/preview-slot-writer.ts";
import { previewCandidateAdoptionCoordinator } from "../../packages/model-catalog/src/preview-candidate-adoption.ts";
import { candidateReleaseManifests } from "./preview-candidate-archive.mjs";

export function servePreviewRecovery(path) {
	const fixture = JSON.parse(readFileSync(path));
	const {
		live,
		marker,
		installation,
		input,
		github,
		mode,
		listKinds,
		branch,
		candidate,
		candidateScope,
		withdrawing,
		clock,
		privateRepo,
		candidateInstallation,
		coordinator,
		verificationRun,
		principal,
	} = fixture;
	if (clock) Date.now = () => clock;
	let actualHelm;
	const trace = (value) =>
		appendFileSync(path + ".trace", JSON.stringify(value) + "\n");
	const ns = live.metadata.name;
	const key = "agent-infra.agora.io/";
	const namespacePath = "/api/v1/namespaces/" + ns;
	const retained = (name, uid) => ({
		metadata: { namespace: ns, name, uid, resourceVersion: "10" },
	});
	const configMap = retained(
		"kube-root-ca.crt",
		"20164df3-4fed-48e8-8a69-7b3b343d9103",
	);
	const serviceAccount = retained(
		"default",
		"fef13494-04e2-4745-8d27-390988e1c406",
	);
	const pullSecret = {
		...retained("harbor-pull", "2529fa67-d25d-46dd-ad90-15ebbc0041ee"),
		type: "kubernetes.io/dockerconfigjson",
		data: {
			".dockerconfigjson": Buffer.from("fixture-pull-credential").toString(
				"base64",
			),
		},
	};
	Object.assign(pullSecret.metadata, {
		labels: { "app.kubernetes.io/managed-by": "Helm" },
		annotations: {
			"meta.helm.sh/release-name": "agent-infra",
			"meta.helm.sh/release-namespace": ns,
		},
	});
	const occupied = {
		daemonsets: {
			template: { spec: { nodeSelector: { fixture: "no-match" } } },
		},
		cronjobs: { suspend: true },
		replicationcontrollers: { replicas: 0 },
	};
	let admissions = 0;
	let uncertain = false;

	function kubectl(args, stdin) {
		const flags = new Set(["--kubeconfig", "-n"]);
		const position = args.findIndex(
			(arg, index) => !arg.startsWith("-") && !flags.has(args[index - 1]),
		);
		const [operation, kind, name] = args.slice(position);
		trace({ operation, kind, name });
		if (operation === "auth") {
			return kind === "whoami"
				? { status: { userInfo: { username: principal } } }
				: "yes";
		}
		if (operation === "get" && kind === "--raw") {
			if (name === "/api/v1/namespaces/kube-system") {
				admissions++;
				if (admissions === 2 && mode === "late-marker")
					marker.metadata.resourceVersion = "124";
				return {
					kind: "Namespace",
					metadata: { name: "kube-system", uid: fixture.clusterUid },
				};
			}
			if (name === namespacePath) return live;
			if (name === namespacePath + "/secrets/preview-slot-status")
				return marker;
			if (name.endsWith("/status")) {
				return {
					metadata: {
						name: name.split("/").at(-2),
						namespace: ns,
						generation: 1,
					},
					spec: { replicas: 1 },
					status: { readyReplicas: 1, observedGeneration: 1 },
				};
			}
			const resource = name.split("/").at(-1);
			assert(listKinds[resource]);
			if (mode === "forbidden-" + resource) throw new Error("Forbidden");
			const items =
				{
					secrets: [marker, installation, pullSecret],
					configmaps: [configMap],
					serviceaccounts: [serviceAccount],
				}[resource] ?? [];
			if (admissions === 2) {
				if (resource === "secrets" && mode === "late-pull-deleted") items.pop();
				if (resource === "secrets" && mode === "late-pull-replaced") {
					pullSecret.metadata.uid = "34e1a0c1-8326-4c1c-88f4-9f824442d090";
				}
				if (resource === "secrets" && mode === "late-pull-updated")
					pullSecret.metadata.resourceVersion = "11";
				if (resource === "configmaps" && mode === "late-configmap")
					configMap.metadata.resourceVersion = "11";
				if (resource === "serviceaccounts" && mode === "late-serviceaccount")
					items.pop();
			}
			if (mode === "occupied-" + resource)
				items.push({
					metadata: { name: "held", namespace: ns },
					spec: occupied[resource],
				});
			if (
				resource === "persistentvolumeclaims" &&
				(mode === "occupied" || (mode === "late-pvc" && admissions === 2))
			) {
				items.push({ metadata: { name: "held", namespace: ns } });
			}
			return {
				kind: listKinds[resource] + "List",
				metadata: { resourceVersion: String(1000 + admissions) },
				items,
			};
		}
		if (privateRepo && name === "p2-input-source" && operation === "get")
			return {
				type: "Opaque",
				metadata: {
					namespace: "agent-infra-preview-control",
					name,
					resourceVersion: "1",
				},
				data: Object.fromEntries(
					Object.entries({
						"helm-repository": "ssh://fixture.invalid/private",
						"helm-deploy-key": "synthetic",
						"known-hosts": "synthetic",
					}).map(([key, value]) => [
						key,
						Buffer.from(value).toString("base64"),
					]),
				),
			};
		if (privateRepo && name === "p2-deploy-input" && operation === "patch") {
			const patch = JSON.parse(
				readFileSync(args[args.indexOf("--patch-file") + 1], "utf8"),
			);
			assert.equal(
				patch.metadata.resourceVersion,
				input.metadata.resourceVersion,
			);
			input.data = patch.data;
			trace({ protectedInputsPublished: true });
			return "secret/p2-deploy-input";
		}
		if (operation === "get") {
			const output = args[args.indexOf("-o") + 1];
			if (kind === "namespace" && name === "kube-system") {
				return output.startsWith("jsonpath")
					? fixture.clusterUid
					: { metadata: { uid: fixture.clusterUid } };
			}
			if (kind === "namespace" && name === ns) {
				if (uncertain && mode === "lost-unreadable")
					throw new Error("read failed");
				return output.startsWith("jsonpath") ? live.metadata.uid : live;
			}
			if (name === "p2-deploy-input") return input;
			if (name === "preview-slot-status") return marker;
			if (name === previewCandidateAdoptionCoordinator)
				return coordinator ?? "";
			if (name === "preview-installation-material") return installation;
			if (args.includes("--ignore-not-found") || kind === "secrets") return "";
		}
		if (operation === "patch" && kind === "namespace") {
			assert.equal(name, ns);
			const patch = JSON.parse(args[args.indexOf("-p") + 1]);
			const metadata = live.metadata;
			assert.deepEqual(patch.slice(0, 2), [
				{ op: "test", path: "/metadata/uid", value: metadata.uid },
				{
					op: "test",
					path: "/metadata/resourceVersion",
					value: metadata.resourceVersion,
				},
			]);
			const hold = !patch.some((change) =>
				change.path.startsWith("/metadata/labels/"),
			);
			trace({
				fence: hold ? "hold" : "ready",
				uid: metadata.uid,
				version: metadata.resourceVersion,
			});
			for (const change of patch.slice(2)) {
				const [field, label] = change.path
					.slice("/metadata/".length)
					.split("/");
				if (label) metadata[field][label.replace("~1", "/")] = change.value;
				else metadata[field] = change.value;
			}
			metadata.resourceVersion = String(Number(metadata.resourceVersion) + 1);
			if (hold && mode.startsWith("lost-")) {
				if (mode === "lost-mismatch")
					metadata.annotations[key + "unexpected"] = "stale";
				uncertain = true;
				throw new Error("response lost");
			}
			return "namespace/" + ns;
		}
		if (operation === "create" && args.includes("--dry-run=client"))
			return JSON.parse(stdin);
		if (operation === "apply") return "applied";
		if (operation === "create" && args.includes(ns + "-logs"))
			return "log-secret";
		throw new Error("Unexpected kubectl " + args.join(" "));
	}

	const child = process.getBuiltinModule("node:child_process");
	const { execFileSync, spawnSync } = child;
	function run(tool, args, options, fallback) {
		let value;
		if (tool === "kubectl") value = kubectl(args, options.input);
		else if (tool === "helm") {
			if (actualHelm) value = actualHelm(args.slice(2));
			else {
				assert(args.includes("list"));
				value = [];
			}
		} else if (tool === "gh") {
			const route = args.at(-1).split("/agent-infra/").at(-1);
			trace({ github: route });
			assert(Object.hasOwn(github, route), route);
			value = route.endsWith("/zip")
				? Buffer.from(github[route], "base64")
				: github[route];
		} else if (tool === "pnpm") {
			// The real step writes to the private log descriptor and fails without captured output.
			if (mode === "dependency-failed" && args.includes("build")) {
				writeSync(
					options.stdio[1],
					"Error: PREVIEW_FIXTURE_BUILD_FAILED: preview.internal.example password=SECRET_X\n",
				);
				throw Object.assign(new Error("Command failed: pnpm run build"), {
					status: 1,
					stdout: null,
					stderr: null,
				});
			}
			value = "";
		} else if (
			tool === process.execPath &&
			args[0]?.endsWith("/template-model-preflight.mjs")
		) {
			trace({ newModelMeasurement: true });
			throw new Error("Unexpected model preflight during candidate withdrawal");
		} else if (
			tool === "git" &&
			privateRepo &&
			["ls-remote", "archive"].includes(args[0])
		) {
			const request = args.map((arg) =>
				arg === "ssh://fixture.invalid/private"
					? privateRepo
					: arg === "--remote=ssh://fixture.invalid/private"
						? "--remote=" + privateRepo
						: arg,
			);
			return execFileSync("git", request, options);
		} else {
			assert(
				tool === "unzip" ||
					tool === "tar" ||
					(tool === "git" && args[0] === "get-tar-commit-id") ||
					(tool === "git" && args[0] === "check-ref-format"),
				tool + " " + args.join(" "),
			);
			return fallback();
		}
		const buffer = Buffer.isBuffer(value)
			? value
			: Buffer.from(typeof value === "string" ? value : JSON.stringify(value));
		return options.encoding ? buffer.toString(options.encoding) : buffer;
	}
	child.execFileSync = (tool, args, options = {}) =>
		run(tool, args, options, () => execFileSync(tool, args, options));
	child.spawnSync = (tool, args, options = {}) => {
		try {
			const result = run(tool, args, options, () =>
				spawnSync(tool, args, options),
			);
			return result?.status !== undefined
				? result
				: { stdout: result, status: 0 };
		} catch (error) {
			trace({ toolError: error.message });
			return { stdout: "", stderr: error.message, status: 1 };
		}
	};
	syncBuiltinESMExports();

	const stubs = {
		"./source-checkout.ts": `export { checkoutSource } from "${import.meta.url}";`,
		"./preview-deploy-materials.ts":
			"export const projectPreviewDeployMaterials = () => () => {};",
		"./preview-platform-access.ts":
			"export const verifyPreviewPlatformAccess = () => false;",
		"./preview-certificate.ts":
			"export const runPreviewCertificate = () => {};",
	};
	registerHooks({
		resolve(specifier, context, next) {
			return Object.hasOwn(stubs, specifier)
				? next(
						"data:text/javascript," + encodeURIComponent(stubs[specifier]),
						context,
					)
				: next(specifier, context);
		},
	});
	if (privateRepo) {
		const { commit } = publishInputs(process.env);
		assert.equal(commit, process.env.PREVIEW_PRIVATE_SHA);
	}

	async function candidateHelm(options) {
		assert.equal(options.namespaceUid, live.metadata.uid);
		assert.equal(
			typeof options.assertCandidateMaterialsCurrent,
			withdrawing ? "undefined" : "function",
		);
		options.assertCandidateMaterialsCurrent?.();
		if (mode === "candidate-expired")
			assert.match(options.expiredCandidateScopeSha256, /^[a-f0-9]{64}$/u);
		const { archive, files, manifest, roles, original } = candidateInstallation;
		const { env } = options;
		const target = JSON.parse(
			readFileSync(env.AGENT_INFRA_RELEASE_FILE, "utf8"),
		);
		target.manifests = candidateReleaseManifests(
			candidate,
			candidateInstallation.images,
		);
		writeFileSync(env.AGENT_INFRA_RELEASE_FILE, JSON.stringify(target));
		const encode = (value) => Buffer.from(String(value)).toString("base64");
		let deployed = mode !== "candidate-before-helm";
		let installed = original;
		let nativeArchive;
		let gate = coordinator;
		const selected = () => (nativeArchive ? 4 : deployed ? 3 : 2);
		let nativeConfig;
		const roleRoot = mkdtempSync(join(options.work, "candidate-role-"));
		if (withdrawing) {
			for (const [role, configuration] of Object.entries(files)) {
				const mount = join(roleRoot, role);
				mkdirSync(mount);
				for (const [name, bytes] of Object.entries(configuration)) {
					const content = Buffer.from(bytes, "base64");
					const mounted =
						mode === "candidate-withdrawal-policy-drift" &&
						role === "worker" &&
						name === "configuration.mjs"
							? content.toString() +
								'\nworkloadInput.policy.resources.limits.cpu = "2";'
							: content;
					writeFileSync(join(mount, name), mounted, { mode: 0o600 });
				}
			}
		}
		const helm = (args) => {
			if (args.includes("list"))
				return args.includes("json")
					? JSON.stringify([
							{
								name: "agent-infra",
								namespace: ns,
								revision: selected(),
								status: "deployed",
							},
						])
					: "agent-infra";
			if (args.includes("history"))
				return JSON.stringify([
					{ revision: 2, status: deployed ? "superseded" : "deployed" },
					...(deployed
						? [
								{
									revision: 3,
									status: nativeArchive ? "superseded" : "deployed",
								},
							]
						: []),
					...(nativeArchive ? [{ revision: 4, status: "deployed" }] : []),
				]);
			if (args.includes("manifest")) return manifest;
			if (args.includes("values"))
				return JSON.stringify(
					deployed
						? {
								previewSlot: {
									slot: "p2",
									branch,
									sourceSha: candidate,
									...installed,
								},
								deploymentRelease: target,
								deploymentPreflightResults: nativeArchive ?? archive,
								configuration: nativeArchive ? nativeConfig : files,
							}
						: {
								previewSlot: {
									slot: "p2",
									branch,
									sourceSha: candidate,
									...original,
								},
								deploymentRelease: target,
								configuration: {},
							},
				);
			if (args.includes("test")) {
				trace({ helmSmoke: selected() });
				return "";
			}
			assert.ok(args.includes("upgrade"));
			assert.equal(deployed, Boolean(withdrawing));
			const archiveFile = args.find((arg) =>
				arg.startsWith("deploymentPreflightResults="),
			);
			const supplied = readFileSync(archiveFile.split("=")[1], "utf8");
			if (withdrawing) {
				assert.equal(gate.data.open, "false");
				assert.equal(gate.data.retired, "true");
				assert.equal(
					JSON.parse(gate.data.gate).scopeSha256,
					JSON.parse(
						Buffer.from(marker.data.previousClaudePaseoAdoption, "base64"),
					).scopeSha256,
				);
				assert.equal(
					unpack(supplied)[0].files[
						"worker/claude-paseo-candidate-binding.json"
					],
					undefined,
				);
				nativeArchive = supplied;
			} else assert.equal(supplied, archive);
			trace({ helmUpgrade: true });
			installed = { runId: env.GITHUB_RUN_ID, attempt: env.GITHUB_RUN_ATTEMPT };
			deployed = true;
			return "";
		};
		const kube = (args) => {
			const [operation, kind, name] = args;
			if (operation === "create" && kind === "--raw") {
				assert.match(name, /selfsubjectaccessreviews$/u);
				return JSON.stringify({
					apiVersion: "authorization.k8s.io/v1",
					kind: "SelfSubjectAccessReview",
					status: { allowed: false },
				});
			}
			if (withdrawing && operation === "get" && kind === "deployment")
				return JSON.stringify({
					metadata: { namespace: ns, uid: fixture.clusterUid, generation: 1 },
					spec: { replicas: 1, strategy: { type: "Recreate" } },
					status: {
						updatedReplicas: 1,
						readyReplicas: 1,
						observedGeneration: 1,
					},
				});
			if (
				withdrawing &&
				operation === "get" &&
				kind === "pods" &&
				args.find((arg) => arg.endsWith("component=platform-api"))
			)
				return JSON.stringify({ items: [candidateInstallation.pods.api] });
			if (withdrawing && operation === "get" && kind === "pods")
				return JSON.stringify({
					items: [
						{
							metadata: {
								name: "old-worker",
								namespace: ns,
								uid: fixture.clusterUid,
								ownerReferences: [
									{
										controller: true,
										kind: "ReplicaSet",
										name: "old-worker-set",
										uid: fixture.clusterUid,
									},
								],
							},
							spec: candidateInstallation.pods.worker.spec,
							status: {
								conditions: [{ type: "Ready", status: "True" }],
								containerStatuses: [
									{
										name: "platform-worker",
										containerID: "containerd://old",
										state: { running: { startedAt: "2026-12-01T00:00:00Z" } },
									},
								],
							},
						},
					],
				});
			if (withdrawing && operation === "get" && kind === "replicaset")
				return JSON.stringify({
					metadata: {
						namespace: ns,
						uid: fixture.clusterUid,
						ownerReferences: [
							{ controller: true, kind: "Deployment", uid: fixture.clusterUid },
						],
					},
				});
			if (
				withdrawing &&
				operation === "get" &&
				kind === "secret" &&
				[
					"agent-infra-api-configuration",
					"agent-infra-worker-configuration",
				].includes(name)
			) {
				const role = name.includes("-api-") ? "api" : "worker";
				return JSON.stringify({
					kind: "Secret",
					immutable: true,
					metadata: { name, namespace: ns, uid: fixture.installationUid },
					data: files[role],
				});
			}
			if (
				withdrawing &&
				operation === "exec" &&
				args.includes("--input-type=module")
			) {
				const role =
					args[args.indexOf("-c") + 1] === "platform-api" ? "api" : "worker";
				const mount = join(roleRoot, role);
				const token = join(mount, "claude-paseo-adoption-token");
				const [script, ...scriptArgs] = args.slice(args.indexOf("-e") + 1);
				const launch = spawnSync(
					process.execPath,
					[
						"--import",
						fileURLToPath(
							new URL("./preview-candidate-role.mjs", import.meta.url),
						),
						"--input-type=module",
						"-e",
						script,
						...scriptArgs,
					],
					{
						encoding: "utf8",
						env: {
							PATH: process.env.PATH,
							FIXTURE_ROLE_MOUNT: mount,
							PLATFORM_API_CONFIGURATION_MODULE: pathToFileURL(
								join(mount, "configuration.mjs"),
							).href,
							PLATFORM_API_DEPLOYMENT_MODULE: new URL(
								"../../apps/platform-api/dist/deployment.mjs",
								import.meta.url,
							).href,
							PLATFORM_WORKER_DEPLOYMENT_MODULE: new URL(
								"../../apps/platform-worker/dist/deployment.mjs",
								import.meta.url,
							).href,
							PLATFORM_API_PROXY_TOKEN_FILE: token,
							PLATFORM_API_NATIVE_METADATA_WORKER_ORIGIN:
								"http://platform-worker-native-metadata",
							PLATFORM_API_NATIVE_METADATA_WORKER_SERVICE_TOKEN_FILE: token,
							PLATFORM_WORKER_NAMESPACE: ns,
							PLATFORM_DATABASE_URL:
								"postgresql://fixture:fixture@127.0.0.1:1/platform",
							PLATFORM_API_NATIVE_METADATA_INSTANCE_UID:
								fixture.installationUid,
							PLATFORM_WORKER_CANDIDATE_INSTANCE_UID: fixture.installationUid,
							PLATFORM_API_CLAUDE_PASEO_TARGET: readFileSync(
								join(mount, "claude-paseo-adoption-target"),
								"utf8",
							),
							PLATFORM_WORKER_CLAUDE_PASEO_TARGET: readFileSync(
								join(mount, "claude-paseo-adoption-target"),
								"utf8",
							),
						},
					},
				);
				if (launch.status !== 0) {
					// The exec boundary reports the exit status, never private process output.
					const reason = launch.stderr.match(
						/WorkloadDeploymentErrorV1: ([A-Z_]+)/u,
					)?.[1];
					if (reason) trace({ roleRejection: role, reason });
					throw new Error("PREVIEW_LIVE_CLAUDE_PASEO_MISMATCH");
				}
				trace({ roleAssembly: role });
				return launch.stdout;
			}
			if (withdrawing && operation === "exec")
				return createHash("sha256")
					.update(
						Buffer.from(
							files.worker["browser-conformance-candidate.json"],
							"base64",
						),
					)
					.digest("hex");
			if (
				operation === "get" &&
				kind === "secret" &&
				name === "preview-slot-status"
			)
				return JSON.stringify(marker);
			if (
				operation === "get" &&
				kind === "configmap" &&
				name === previewCandidateAdoptionCoordinator
			)
				return gate ? JSON.stringify(gate) : "";
			if (operation === "get" && kind === "ingress")
				return JSON.stringify({ items: [] });
			if (operation === "patch" && kind === "secret") {
				const patch = JSON.parse(
					readFileSync(args[args.indexOf("--patch-file") + 1], "utf8"),
				);
				assert.deepEqual(patch.metadata, {
					uid: marker.metadata.uid,
					resourceVersion: marker.metadata.resourceVersion,
				});
				marker.metadata.resourceVersion = String(
					Number(marker.metadata.resourceVersion) + 1,
				);
				marker.data = Object.fromEntries(
					Object.entries(patch.stringData).map(([key, value]) => [
						key,
						encode(value),
					]),
				);
				if (
					fixture.interruptChanging === "lost-response" &&
					patch.stringData.state === "changing"
				) {
					writeFileSync(
						path + ".interrupted",
						JSON.stringify({ marker, coordinator: gate }),
						{ mode: 0o600 },
					);
					throw new Error(
						"the first changing CAS committed but its response was lost",
					);
				}
				return marker.metadata.resourceVersion;
			}
			if (operation === "replace" || operation === "create") {
				const proposal = JSON.parse(readFileSync(name, "utf8"));
				assert.equal(
					proposal.metadata.name,
					previewCandidateAdoptionCoordinator,
				);
				if (operation === "replace")
					assert.equal(
						proposal.metadata.resourceVersion,
						gate.metadata.resourceVersion,
					);
				gate = {
					...proposal,
					metadata: {
						...proposal.metadata,
						uid: fixture.clusterUid,
						resourceVersion: String(
							Number(gate?.metadata.resourceVersion ?? 0) + 1,
						),
					},
				};
				return JSON.stringify(gate);
			}
			const output = kubectl(args);
			return typeof output === "string" ? output : JSON.stringify(output);
		};
		const invoke = (tool, args) => {
			if (tool === "helm") return helm(args.slice(2));
			if (tool === "kubectl") return kube(args.slice(2));
			const match = /runs\/(\d+)\/attempts\/(\d+)$/u.exec(args.at(-1));
			assert.ok(match);
			return JSON.stringify({
				id: Number(match[1]),
				run_attempt: Number(match[2]),
				status: "completed",
				repository: { full_name: env.GITHUB_REPOSITORY },
				head_repository: { full_name: env.GITHUB_REPOSITORY },
				path: ".github/workflows/deploy-preview.yml",
				event: "workflow_dispatch",
				head_branch: "main",
				display_title: "deploy-preview | p2 | deploy",
			});
		};
		const remote = (message) => () => trace({ remote: message });
		if (withdrawing) actualHelm = helm;
		const result = await applyProductionPreviewHelm(
			{ ...options, helm, kube },
			{
				verifyPreviewPlatformAccess: () => false,
				readPreviewClaudePaseoCandidate: async () => candidateScope,
				deployedPreviewRevision: selected,
				renderPreviewChart: async ({ slot, release, options: render }) => {
					const values = withdrawing
						? await renderPreviewValues(slot, release, render)
						: {
								claudePaseoCandidate: candidateScope,
								values: {
									deploymentRelease: target,
									configuration: render.pending ? {} : files,
								},
							};
					if (withdrawing && !render.pending) {
						nativeConfig = values.values.configuration;
						for (const role of ["api", "worker"]) {
							assert.ok(nativeConfig[role]["configuration.mjs"]);
							for (const key of [
								"browser-conformance-candidate.json",
								"claude-paseo-candidate-binding.json",
								"claude-paseo-adoption-token",
								"claude-paseo-adoption-target",
							])
								assert.equal(nativeConfig[role][key], undefined);
						}
						trace({ renderedWithdrawal: true });
					}
					return {
						values,
						manifest,
						documents: [],
						manifestPath: "",
						valuesArgs: [],
					};
				},
				verifyRenderedPreviewRegistry: remote("registry"),
				verifyPreviewPullImages: remote("images"),
				runPreviewNetworkPolicy: remote("network"),
				previewClusterInventory: () => ({ objects: [] }),
				verifyPreviewCandidateRecordProtection: remote("admission protection"),
				verifyPreviewClaudePaseoTarget: () => 7,
				...(!withdrawing && {
					verifyLivePreviewClaudePaseo: async () => roles,
				}),
				verifyPreviewWorkers: remote("Worker proof"),
				verifyPreviewPreflight: (_slot, revision, path) => {
					assert.equal(revision, selected());
					assert.equal(readFileSync(path, "utf8"), nativeArchive ?? archive);
				},
				runPreviewCertificate() {},
				bootstrapPreviewRegistryPull() {},
				previewSingleAgentRelease: async () => ({ prepare() {}, publish() {} }),
				watchClaudePaseoSignerExit: () => ({
					result: Promise.resolve("2026-12-13T00:00:00Z"),
					stop() {},
				}),
				readClaudePaseoWithdrawalHosts: (record, _kube, verify) => {
					assert.equal(
						record.scope.identitySha256,
						JSON.parse(gate.data.gate).scopeSha256,
					);
					const digest = "e".repeat(64);
					if (verify) assert.equal(record.hostSet, digest);
					return digest;
				},
				...(!withdrawing && {
					measurePreviewTemplatePreflight: () => {
						throw new Error("Candidate continuation cannot measure again");
					},
				}),
				updateSlot: (phase, namespace, release, runtime, _unused, ...rest) => {
					trace({ slotPhase: phase });
					const version = updateSlot(
						phase,
						namespace,
						release,
						runtime,
						invoke,
						...rest,
					);
					if (
						fixture.interruptChanging === "after-response" &&
						phase === "changing"
					) {
						writeFileSync(
							path + ".interrupted",
							JSON.stringify({ marker, coordinator: gate }),
							{ mode: 0o600 },
						);
						throw new Error("PREVIEW_STATE_UNAVAILABLE");
					}
					return version;
				},
			},
		).catch((error) => {
			trace({
				adoptionFixtureFailure: true,
				pendingDecisions: Object.keys(gate?.data ?? {}).filter((field) =>
					field.startsWith("decision."),
				).length,
			});
			throw error;
		});
		trace({
			adoptionContinuation: true,
			registrationOpen: gate?.data.open,
			retiredScope: gate && JSON.parse(gate.data.gate).scopeSha256,
		});
		return result;
	}

	return {
		checkout(dir) {
			const ack = join(dir, "deploy", "ack");
			mkdirSync(join(ack, "chart"), { recursive: true });
			// #5506: the App source modules a preview deploy loads from its selected source.
			writeFileSync(join(ack, "chart", "Chart.yaml"), "");
			// The second script is refused after the first one loads.
			for (const [script, names] of Object.entries(appSourceExports))
				writeFileSync(
					join(dir, script),
					mode === "app-scripts-unsupported" &&
						script === "deploy/ack/template-validation.mjs"
						? "// no exports\n"
						: names.map((name) => `export function ${name}() {}\n`).join(""),
				);
			writeFileSync(
				join(ack, "preview-material.ts"),
				"export const verifyPreviewSlotMaterial = () => {}, verifyPreviewMaterialProjection = () => ({});",
			);
			writeFileSync(
				join(ack, "preview-registry-pull.ts"),
				mode === "pull-failed"
					? 'export const verifyPreviewPullImages = () => { throw new Error("PREVIEW_FIXTURE_PULL_FAILED"); };'
					: "export const verifyPreviewPullImages = () => {};",
			);
			writeFileSync(
				join(ack, "preview-claude-paseo-withdrawal.ts"),
				"export const readPendingClaudePaseoWithdrawal = () => undefined;",
			);
			if (candidateScope || withdrawing) {
				if (withdrawing) {
					const validator = new URL(
						"../../deploy/ack/template-validation.mjs",
						import.meta.url,
					);
					writeFileSync(
						join(ack, "template-validation.mjs"),
						`export * from "${validator.href}";`,
					);
					const catalog = join(dir, "packages/model-catalog/dist");
					mkdirSync(catalog, { recursive: true });
					const library = new URL(
						"../../packages/model-catalog/dist/index.mjs",
						import.meta.url,
					);
					writeFileSync(
						join(catalog, "index.mjs"),
						`export * from "${library.href}";`,
					);
				}
				writeFileSync(
					join(ack, "app-executor.ts"),
					mode === "candidate-old-app"
						? 'export const loadAppSourceModule = () => { throw new Error("PREVIEW_APP_SOURCE_UNSUPPORTED"); };'
						: "export const loadAppSourceModule = () => ({});",
				);
				writeFileSync(
					join(ack, "preview-render-values.ts"),
					`export { readExpiredPreviewClaudePaseoScope } from "${new URL("../../deploy/ack/preview-render-values.ts", import.meta.url).href}";
export const readPreviewClaudePaseoCandidate = () => (${JSON.stringify(candidateScope)});`,
				);
				writeFileSync(
					join(ack, "preview-verify.ts"),
					"export const verifyPreviewClaudePaseoTarget = () => 7;",
				);
				const contracts = join(dir, "packages/contracts/src/runtime");
				mkdirSync(contracts, { recursive: true });
				for (const filename of [
					"browser-capability.ts",
					"browser-release-adoption.ts",
				]) {
					const target = new URL(
						"../../packages/contracts/src/runtime/" + filename,
						import.meta.url,
					);
					writeFileSync(
						join(contracts, filename),
						`export * from "${target.href}";`,
					);
				}
			}

			writeFileSync(
				join(ack, "preview-helm-write.ts"),
				`export { applyPreviewHelm } from "${import.meta.url}";`,
			);
		},
		helm(options) {
			const { recovery, namespaceUid, env } = options;
			if (candidateScope || withdrawing)
				return candidateHelm(options).catch((error) => {
					trace({
						adoptionFixtureError: String(error.stack ?? error)
							.split("\n")
							.slice(0, 4),
					});
					throw error;
				});
			trace({ helm: recovery, namespaceUid, marker: marker.data });
			assert.equal(namespaceUid, live.metadata.uid);
			marker.metadata.resourceVersion = "125";
			const published = {
				state: "deployed",
				revision: "1",
				slot: "p2",
				namespaceUid,
				branch,
				sourceSha: candidate,
				runId: verificationRun?.runId ?? env.GITHUB_RUN_ID,
				attempt: verificationRun?.attempt ?? env.GITHUB_RUN_ATTEMPT,
				...(verificationRun
					? { installedRunId: "981", installedAttempt: "3" }
					: {}),
			};
			marker.data = Object.fromEntries(
				Object.entries(published).map(([name, val]) => [
					name,
					Buffer.from(val).toString("base64"),
				]),
			);
			return { revision: 1, verificationRun };
		},
	};
}

let tools;
export function installPreviewRecoveryFixture(path) {
	tools = servePreviewRecovery(path);
}
export function checkoutSource(_sha, dir) {
	tools.checkout(dir);
}
export function applyPreviewHelm(options) {
	return tools.helm(options);
}
