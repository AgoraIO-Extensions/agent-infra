import { realpath } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { createAcceptanceFeatureFiles } from "./acceptance-feature-files.ts";
import { prepareAcceptanceIdentityBinding, verifiedBindingChange, withAcceptanceCompatibilityBinding } from "./acceptance-identity-binding.ts";
import { readAcceptanceInputs } from "./acceptance-inputs.ts";
import { createAcceptanceJourneys } from "./acceptance-journeys.ts";
import { acceptanceCancellation, type AcceptanceCancellation } from "./acceptance-lifecycle.ts";
import { withAcceptanceLogin } from "./acceptance-login.ts";
import { openP3Applications, p3Templates } from "./acceptance-p3-applications.ts";
import { runAcceptanceOutput } from "./acceptance-output.ts";
import { runAcceptance, type AcceptanceRunReceipt } from "./acceptance-run.ts";
import { pinAcceptanceInputFile } from "./acceptance-source.ts";
import { verifyAcceptanceTarget } from "./acceptance-target.ts";
import { isPreviewSlot } from "./preview-slot.ts";

type Input = Awaited<ReturnType<typeof readAcceptanceInputs>>;
type BoundAccess = Extract<Parameters<Parameters<typeof withAcceptanceLogin>[1]>[0], { state: "bound" }>;
type CompatibleAccess = Parameters<Parameters<typeof withAcceptanceCompatibilityBinding>[1]>[0];
type OwnerAccess = BoundAccess | CompatibleAccess;
type Installation = ReturnType<typeof verifyAcceptanceTarget>;
type OutputContext = Parameters<Parameters<typeof runAcceptanceOutput>[0]["execute"]>[0];

const invalidSelection = "ACCEPTANCE_SELECTION_INVALID";
const invalidTarget = "ACCEPTANCE_TARGET_INVALID";
const cancelled = "ACCEPTANCE_CANCELLED";
const changed = "bound the Owner in deployment-identities.json; commit it, run deploy, then accept again";
const options = new Set(["deployment-root", "env", "templates", "features", "browser", "bind-identities", "keep-agents", "stop-agents", "prepare-p3-applications", "use-p3-applications"]);
const fixed = new Set([
	invalidSelection, invalidTarget, cancelled, "ACCEPTANCE_P3_PLAN_MISMATCH", "ACCEPTANCE_P3_PLAN_STORAGE_FAILED",
	"ACCEPTANCE_CLUSTER_MISMATCH", "ACCEPTANCE_HISTORY_UNAVAILABLE", "ACCEPTANCE_INSTALLATION_MISMATCH",
	"ACCEPTANCE_MODEL_SETTINGS_INVALID", "ACCEPTANCE_IDENTITY_INPUT_INVALID", "ACCEPTANCE_OWNER_CREDENTIALS_INVALID",
	"ACCEPTANCE_RELAY_KEY_INVALID", "ACCEPTANCE_LOGIN_SOURCE_CHANGED", "ACCEPTANCE_BROWSER_PACKAGE_INVALID",
	"ACCEPTANCE_BROWSER_CONNECT_FAILED", "ACCEPTANCE_BROWSER_EXITED", "ACCEPTANCE_BROWSER_FORWARD_FAILED",
	"ACCEPTANCE_BROWSER_FORWARD_TIMEOUT", "ACCEPTANCE_BROWSER_INPUT_INVALID", "ACCEPTANCE_BROWSER_LOGIN_ALREADY_STARTED",
	"ACCEPTANCE_BROWSER_LOGIN_UNAVAILABLE", "ACCEPTANCE_BROWSER_PULL_UNAVAILABLE", "ACCEPTANCE_BROWSER_READY_FAILED",
	"ACCEPTANCE_BROWSER_SETUP_FAILED", "ACCEPTANCE_COMPANY_SIGN_IN_INCOMPLETE", "ACCEPTANCE_EMPLOYEE_MISMATCH",
	"ACCEPTANCE_EXPECTED_EMPLOYEE_REQUIRED", "ACCEPTANCE_HOSTED_CONFIGURATION_INVALID", "ACCEPTANCE_NAMESPACE_CHANGED",
	"ACCEPTANCE_NAMESPACE_UID_MISSING", "ACCEPTANCE_OWNER_LOGIN_FAILED", "ACCEPTANCE_OWNER_MISMATCH",
	"ACCEPTANCE_OWNER_OIDC_UNVERIFIED", "ACCEPTANCE_OWNER_SESSION_INVALID", "ACCEPTANCE_OWNER_UNVERIFIED",
	"ACCEPTANCE_IDENTITY_BINDING_CHANGED", "ACCEPTANCE_IDENTITY_BINDING_FILE_INVALID",
	"ACCEPTANCE_IDENTITY_BINDING_OWNER_UNVERIFIED", "ACCEPTANCE_IDENTITY_BINDING_TARGET_INVALID",
	"ACCEPTANCE_IDENTITY_BINDING_WRITE_FAILED",
	"ACCEPTANCE_OUTPUT_TARGET_INVALID", "ACCEPTANCE_OUTPUT_DIRECTORY_FAILED", "ACCEPTANCE_OUTPUT_RUN_FAILED",
	"ACCEPTANCE_OUTPUT_RECEIPT_INVALID", "ACCEPTANCE_OUTPUT_WRITE_FAILED", "ACCEPTANCE_OUTPUT_STDOUT_FAILED",
	"deployment-identities.json does not bind the Owner",
]);

function fail(code: string): never { throw new Error(code); }

function failure(error: unknown) {
	return error instanceof Error && fixed.has(error.message) ? error.message : "ACCEPTANCE_RUN_FAILED";
}

function commandSelection(argv: string[]) {
	try {
		const { values, tokens } = parseArgs({
			args: argv, tokens: true, strict: false,
			options: { "deployment-root": { type: "string" }, env: { type: "string" },
				"prepare-p3-applications": { type: "boolean" }, "use-p3-applications": { type: "string" } },
		});
		const root = values["deployment-root"];
		const environment = values.env;
		const seen = new Set<string>();
		for (const token of tokens) {
			if (token.kind !== "option") continue;
			if (!options.has(token.name) || seen.has(token.name)) throw new Error();
			if (token.name === "prepare-p3-applications" && token.value !== undefined) throw new Error();
			seen.add(token.name);
		}
		if (typeof root !== "string" || !isAbsolute(root) || /[\r\n\0]/u.test(root) ||
			typeof environment !== "string" || (environment !== "prod" && !isPreviewSlot(environment))) throw new Error();
		const prepare = values["prepare-p3-applications"] === true;
		const expectedSha = values["use-p3-applications"];
		if ((prepare || expectedSha !== undefined) &&
			(environment !== "p3" || (prepare && expectedSha !== undefined) ||
				(expectedSha !== undefined && (typeof expectedSha !== "string" || !/^[a-f0-9]{64}$/u.test(expectedSha))))) throw new Error();
		const skip = new Set<number>();
		for (const token of tokens) {
			if (token.kind !== "option") continue;
			if (token.name === "prepare-p3-applications") skip.add(token.index);
			if (token.name === "deployment-root" || token.name === "use-p3-applications") {
				skip.add(token.index);
				if (!token.inlineValue) skip.add(token.index + 1);
			}
		}
		const args = argv.filter((_argument, index) => !skip.has(index));
		return { root, environment, args, prepare, expectedSha: typeof expectedSha === "string" ? expectedSha : undefined };
	} catch { return fail(invalidSelection); }
}

async function selectedInstallation(root: string, environment: string, env: NodeJS.ProcessEnv) {
	const kubeconfig = env.AGENT_INFRA_KUBECONFIG;
	if (!kubeconfig || !isAbsolute(kubeconfig) || /[\r\n\0]/u.test(kubeconfig)) return fail(invalidTarget);
	let deploymentRoot: string;
	let kubeconfigPath: string;
	let kubeconfigFile;
	let files;
	try {
		deploymentRoot = await realpath(root);
		if (environment === "p1" && await realpath(env.GITHUB_WORKSPACE ?? "") !==
			await realpath(fileURLToPath(new URL("../..", import.meta.url)))) return fail(invalidTarget);
		kubeconfigPath = await realpath(kubeconfig);
		[kubeconfigFile, ...files] = await Promise.all([
			pinAcceptanceInputFile(kubeconfigPath),
			pinAcceptanceInputFile(join(deploymentRoot, "environments", environment, "lane.json")),
			pinAcceptanceInputFile(join(deploymentRoot, ".secrets", environment, "material", "installation.json")),
		]);
	} catch { return fail(invalidTarget); }
	const verifyKubeconfig = async () => {
		try {
			await kubeconfigFile.verifyCurrent();
			if (await realpath(kubeconfig) !== kubeconfigPath) throw new Error();
		} catch { return fail(invalidTarget); }
	};
	const verifyFiles = async () => {
		try { await Promise.all([verifyKubeconfig(), ...files.map(file => file.verifyCurrent())]); }
		catch { return fail(invalidTarget); }
	};
	const readTarget = async () => {
		await verifyFiles();
		const observed = verifyAcceptanceTarget({ deploymentRoot, environment, kubeconfig }, env);
		await verifyFiles();
		return observed;
	};
	const target = await readTarget();
	return { deploymentRoot, target, verifyKubeconfig, async verifyCurrent() {
		if (!isDeepStrictEqual(await readTarget(), target)) return fail(invalidTarget);
	} };
}

function dispatchBrowser(environment: string, env: NodeJS.ProcessEnv) {
	const { AGENT_INFRA_SOURCE_WORKTREE: worktree, AGENT_INFRA_SOURCE_SHA: sha } = env;
	return environment !== "p1" && worktree && sha ? { worktree, sha } : undefined;
}

function p3Scope(input: Input, target: Installation, ownerId: string) {
	const { clusterUid, namespaceUid, installationId } = target;
	const { origin, browser, features } = input.selection;
	return { ownerId, origin, clusterUid, namespaceUid, installationId, browser, features, relayKey: input.relayKey };
}

async function executeAcceptance(
	input: Input,
	deploymentRoot: string,
	verifySource: () => Promise<void>,
	verifyIdentity: () => Promise<void>,
	cancellation: AcceptanceCancellation,
	{ evidence, now }: OutputContext,
	planned?: { target: Installation; stateDirectory?: string; expectedSha: string },
): Promise<AcceptanceRunReceipt> {
	const { selection, identity, models, relayKey, login, worktree, source } = input;
	const { env, origin, browser, bindIdentities, stopAgents } = selection;
	const started = now();
	const cleanup: { error?: string; desktopCleanupFailed?: boolean } = {};
	const previousOwnerId = identity.state === "bound" ? identity.boundOwnerId : identity.previousOwnerId;
	let humanOwnerVerified = false;
	let identityChanged = false;
	const verifyCurrent = async () => {
		await verifySource();
		await verifyIdentity().catch(error => {
			identityChanged = true;
			throw error;
		});
		cancellation.signal.throwIfAborted();
	};
	const binding = () => {
		const sourceSha = source?.bindingSourceSha ?? fail(invalidTarget);
		return { deploymentRoot, environment: env, selection, previousOwnerId, sourceSha, signal: cancellation.signal };
	};

	async function exercise(access: OwnerAccess, boundOwnerId: string, active: AcceptanceCancellation, authenticated: Awaited<ReturnType<OwnerAccess["loginOwner"]>>) {
		active.signal.throwIfAborted();
		const p3Applications = planned && openP3Applications({
			...planned, scope: p3Scope(input, planned.target, boundOwnerId),
		});
		const journeys = createAcceptanceJourneys({
			...selection, boundOwnerId, cancellation: active, access, models, now, p3Applications,
			browser: browser && !stopAgents ? { worktree: worktree ?? fail(invalidTarget), evidence } : undefined,
			filesForAgent: input => createAcceptanceFeatureFiles({ ...input, deploymentRoot }),
		});
		let first = true;
		return runAcceptance({
			loginBrowsers: [], ...access, ...selection, ...journeys, boundOwnerId, relayKey, cancellation: active,
			keepAgents: p3Applications ? true : selection.keepAgents,
			loginOwner: async () => authenticated,
			now: () => {
				if (!first) return now();
				first = false;
				return started;
			},
		});
	}

	try {
		if (login.mode === "compatibility" && bindIdentities && !stopAgents) {
			return await withAcceptanceCompatibilityBinding({ ...binding(), login, verifyCurrent }, async access => {
				const current = await access.loginOwner(access.cancellation);
				return exercise(access, previousOwnerId ?? fail(invalidTarget), access.cancellation, current);
			});
		}
		const bindOwner = login.mode === "oidc" && bindIdentities && !stopAgents
			? prepareAcceptanceIdentityBinding({ ...binding(), expectedUserId: login.expectedUserId })
			: undefined;
		return await withAcceptanceLogin({
			target: { environment: env, origin, deploymentRoot, appWorktree: worktree },
			input, cancellation, cleanup, verifyCurrent,
		}, async access => {
			if (access.state === "pending-bind") {
				if (!bindOwner) return fail(invalidTarget);
				const employee = await access.verifyOwner();
				humanOwnerVerified = true;
				await verifyCurrent();
				bindOwner(employee);
				return fail(invalidTarget);
			}
			const current = await access.loginOwner(cancellation);
			if (current.mode === "oidc") {
				humanOwnerVerified = true;
				if (bindOwner) {
					await verifyCurrent();
					bindOwner(current.user);
				}
			}
			return exercise(access, access.boundOwnerId, cancellation, current);
		});
	} catch (error) {
		await cancellation.settleWrites();
		const users = verifiedBindingChange(error);
		const bindingChanged = identityChanged && bindIdentities && !stopAgents;
		return {
			schemaVersion: 1, kind: "agent-infra-acceptance", env, origin,
			startedAt: new Date(started).toISOString(), finishedAt: new Date(now()).toISOString(),
			subjectCount: 0, primarySubjectVerified: false, humanOwnerVerified, templates: {}, passed: false,
			error: users ? changed : cancellation.signal.aborted ? cancelled :
				bindingChanged ? "ACCEPTANCE_IDENTITY_BINDING_CHANGED" : failure(error),
			...(users && { users }),
			...(cleanup.desktopCleanupFailed && { desktopCleanupFailed: true }),
		};
	}
}

async function acceptanceCommand(argv: string[]) {
	const { root, environment, args, prepare, expectedSha } = commandSelection(argv);
	const env = { ...process.env };
	const cancellation = acceptanceCancellation();
	process.on("SIGINT", cancellation.cancel);
	process.on("SIGTERM", cancellation.cancel);
	try {
		const installation = await selectedInstallation(root, environment, env);
		const { deploymentRoot } = installation;
		// Pin the actual deployment binding before the input reader derives its Owner.
		const identity = await pinAcceptanceInputFile(
			join(deploymentRoot, ".secrets", environment, "config", "api", "deployment-identities.json"),
		).catch(() => fail("ACCEPTANCE_IDENTITY_INPUT_INVALID"));
		const input = await readAcceptanceInputs({
			deploymentRoot, environment, args, env,
			sourceSelection: { browser: dispatchBrowser(environment, env) },
		});
		const planSelected = prepare || expectedSha !== undefined;
		const { selection, login } = input;
		if (planSelected && (selection.env !== "p3" || selection.stopAgents || selection.bindIdentities ||
			login.mode !== "oidc" || input.identity.state !== "bound" ||
			selection.templates.length !== p3Templates.length || !p3Templates.every(template => selection.templates.includes(template))))
			return fail(invalidSelection);
		const source = input.source ?? fail(invalidTarget);
		const verifySource = async () => {
			cancellation.signal.throwIfAborted();
			await installation.verifyCurrent();
			await source.verifyCurrent();
			await installation.verifyKubeconfig();
			cancellation.signal.throwIfAborted();
		};
		const verifyIdentity = () => identity.verifyCurrent().catch(() => fail("ACCEPTANCE_IDENTITY_BINDING_CHANGED"));
		await verifySource();
		await verifyIdentity();
		cancellation.signal.throwIfAborted();
		const stateDirectory = env.AGENT_INFRA_STATE_DIR;
		if (prepare) {
			const cleanup: { error?: string } = {};
			const result = await withAcceptanceLogin({
				target: { environment, origin: selection.origin, deploymentRoot, appWorktree: input.worktree },
				input, cancellation, cleanup, verifyCurrent: async () => { await verifySource(); await verifyIdentity(); },
			}, async access => {
				if (access.state !== "bound") return fail(invalidSelection);
				const login = await access.loginOwner(cancellation);
				if (login.mode !== "oidc" || login.user.userId !== access.boundOwnerId) return fail(invalidSelection);
				await verifySource();
				await verifyIdentity();
				cancellation.signal.throwIfAborted();
				const plan = openP3Applications({ stateDirectory, scope: p3Scope(input, installation.target, access.boundOwnerId) });
				return { planSha256: plan.planSha256, applicationCount: plan.applications.length };
			});
			cancellation.signal.throwIfAborted();
			if (cleanup.error) return fail(cleanup.error);
			process.stdout.write(JSON.stringify(result) + "\n");
			return 0;
		}
		return await runAcceptanceOutput({
			env: environment, origin: input.selection.origin, stateDirectory,
			signal: cancellation.signal,
			execute: context => executeAcceptance(input, deploymentRoot, verifySource, verifyIdentity, cancellation, context,
				expectedSha === undefined ? undefined : { target: installation.target, stateDirectory, expectedSha }),
		});
	} finally {
		process.off("SIGINT", cancellation.cancel);
		process.off("SIGTERM", cancellation.cancel);
	}
}

if (import.meta.main) {
	try { process.exitCode = await acceptanceCommand(process.argv.slice(2)); }
	catch (error) {
		const code = failure(error);
		process.stderr.write(code + "\n");
		process.exitCode = code === invalidSelection || code === invalidTarget || code === "ACCEPTANCE_CLUSTER_MISMATCH" ||
			code === "ACCEPTANCE_INSTALLATION_MISMATCH" || code === "ACCEPTANCE_HISTORY_UNAVAILABLE" ? 2 : 1;
	}
}
