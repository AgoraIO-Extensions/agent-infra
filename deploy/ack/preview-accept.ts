import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { acceptOutcome } from "./production-deploy.ts";
import {
	deployedPreviewRevision,
	restorePreviewMaterial,
	type PreviewInstallationSlot,
} from "./preview-installation.ts";
import { installedPreviewRelease } from "./preview-release.ts";
import { previewNamespace, previewSlot, type PreviewSlot } from "./preview-slot.ts";
import { main as previewStatus, previewRun } from "./preview-status.ts";
import { parsePreviewTaskInput } from "./preview-task-evidence.ts";
type Context = {
	slot: PreviewInstallationSlot;
	work: string;
	env: NodeJS.ProcessEnv;
	releaseFile: string;
	kube: (args: string[], input?: string) => string;
	command: (phase: string, ...args: string[]) => void;
	prepareAgentSchema?: () => void;
};
export type PreviewAcceptance = ReturnType<typeof acceptOutcome>;

function deployed(context: Context) {
	const selected = previewSlot(context.slot.id);
	const state = previewStatus("status", { ...context.env, PREVIEW_SLOT: selected });
	assert(
		"state" in state &&
			state.state === "deployed" &&
			state.slot === selected &&
			state.revision &&
			state.sourceSha &&
			state.branchSha256 &&
			state.sourceRun,
		"PREVIEW_ACCEPT_SLOT_UNAVAILABLE",
	);
	assert(
		deployedPreviewRevision(context.slot) === state.revision,
		"PREVIEW_ACCEPT_REVISION_CHANGED",
	);
	return {
		revision: state.revision,
		sourceSha: state.sourceSha,
		branchSha256: state.branchSha256,
		sourceRun: state.sourceRun,
		...(state.verificationRun ? { verificationRun: state.verificationRun } : {}),
	};
}

function receiptFrom(work: string, selected: PreviewSlot) {
	const dir = join(work, "state", "acceptance");
	const entries = existsSync(dir)
		? readdirSync(dir, { withFileTypes: true }).filter(
				(e) => e.isDirectory() && e.name.startsWith(selected + "-task-"),
			)
		: [];
	assert(entries.length === 1, "PREVIEW_ACCEPT_RECEIPT_UNAVAILABLE");
	return readFileSync(join(dir, entries[0]!.name, "receipt.json"), "utf8");
}

const services = { deployed, restorePreviewMaterial, installedPreviewRelease };

export function acceptPreview(context: Context, io = services) {
	const { slot, work, env, releaseFile, kube, command } = context;
	const selected = previewSlot(slot.id);
	const namespace = previewNamespace(selected);
	const environment = join(slot.laneRoot, "environments", selected);
	const read = (file: string) => {
		try {
			const value = JSON.parse(readFileSync(file, "utf8"));
			assert(value && typeof value === "object" && !Array.isArray(value));
			return value;
		} catch {
			throw new Error("PREVIEW_ACCEPT_INPUT_REQUIRED");
		}
	};
	const inputs = read(join(slot.laneRoot, ".secrets", selected, "material", "task-acceptance.json"));
	const certificate = read(join(environment, "certificate.json"));
	const oidc = read(join(environment, "oidc-acceptance.json"));
	const origin = typeof certificate.publicOrigin === "string" ? URL.parse(certificate.publicOrigin) : null;
	assert(origin?.protocol === "https:" && origin.origin === certificate.publicOrigin && origin.hostname === certificate.ingress?.host &&
		oidc.origin === origin.origin && typeof oidc.receiptSha256 === "string" && /^[a-f0-9]{64}$/u.test(oidc.receiptSha256) &&
		oidc.users?.boundInDeploymentIdentities === true && typeof oidc.users.owner === "string" && /^[a-f0-9]{16}$/u.test(oidc.users.owner),
	"PREVIEW_ACCEPT_INPUT_REQUIRED");
	const state = io.deployed(context);
	const installed = io.restorePreviewMaterial(slot).identity;
	assert(installed, "PREVIEW_ACCEPT_INSTALLATION_MISSING");
	const { runId: run, attempt } = previewRun(
		env.GITHUB_RUN_ID,
		env.GITHUB_RUN_ATTEMPT,
	);
	const expected = {
		version: null,
		sourceSha: state.sourceSha,
		revision: state.revision,
		run,
		attempt,
	};
	io.installedPreviewRelease(releaseFile, state, env);

	// Reserve a fresh admission before POST. A failed runner can only resume the original Tasks.
	const claimName = "preview-accept-" + run + "-started";
	const ownerReferences = [
		{
			apiVersion: "v1",
			kind: "Namespace",
			name: namespace,
			uid: installed.uid,
		},
	];
	const secret = (name: string, data: Record<string, string>) =>
		JSON.stringify({
			apiVersion: "v1",
			kind: "Secret",
			metadata: { name, namespace, ownerReferences },
			type: "Opaque",
			immutable: true,
			data,
		});
	const create = (body: string) =>
		kube(["create", "-n", namespace, "-f", "-", "-o", "name"], body);
	const claim = kube([
		"get",
		"secret",
		claimName,
		"-n",
		namespace,
		"--ignore-not-found",
		"-o",
		"json",
	]);
	if (claim) {
		const saved = JSON.parse(claim);
		const owner = saved.metadata?.ownerReferences;
		assert(
			saved.immutable === true &&
				saved.type === "Opaque" &&
				saved.metadata.name === claimName &&
				saved.metadata.namespace === namespace &&
				!saved.metadata.deletionTimestamp &&
				Array.isArray(owner) &&
				owner.length === 1 &&
				owner[0].apiVersion === "v1" &&
				owner[0].kind === "Namespace" &&
				owner[0].name === namespace &&
				owner[0].uid === installed.uid,
			"PREVIEW_ACCEPT_CLAIM_INVALID",
		);
		const selected = JSON.parse(
			Buffer.from(saved.data?.selection ?? "", "base64").toString("utf8"),
		);
		assert(selected && typeof selected === "object", "PREVIEW_ACCEPT_CLAIM_INVALID");
		previewRun(selected.run, selected.attempt);
		inputs.recheck = selected;
	}
	const { recheck } = parsePreviewTaskInput(inputs, "PREVIEW_ACCEPT_INPUT_REQUIRED", context.prepareAgentSchema);
	if (!claim) {
		const { runId, attempt: originalAttempt } = previewRun(recheck?.run ?? run, recheck?.attempt ?? attempt);
		create(
			secret(claimName, {
				selection: Buffer.from(
					JSON.stringify({ run: runId, attempt: originalAttempt }),
				).toString("base64"),
			}),
		);
	}

	env.AGENT_INFRA_TASK_ACCEPTANCE_FILE = join(work, "task-input.json");
	writeFileSync(env.AGENT_INFRA_TASK_ACCEPTANCE_FILE, JSON.stringify(inputs), {
		flag: "wx",
		mode: 0o600,
	});
	env.DEPLOY_COMMAND = "accept";
	env.AGENT_INFRA_ACCEPTANCE_REVISION = String(state.revision);
	env.AGENT_INFRA_PREVIEW_NAMESPACE_UID = installed.uid;
	env.AGENT_INFRA_PREVIEW_ADMISSIONS_FILE = join(work, "admissions.json");
	assert.deepEqual(
		io.deployed(context),
		state,
		"PREVIEW_ACCEPT_REVISION_CHANGED",
	);
	const name = "preview-accept-" + run + "-" + attempt;
	let evidenceUid: string | undefined;
	if (!recheck) {
		const pending = JSON.stringify({
			apiVersion: "v1",
			kind: "Secret",
			type: "Opaque",
			metadata: { name, namespace, ownerReferences },
		});
		const object = JSON.parse(
			kube(["create", "-n", namespace, "-f", "-", "-o", "json"], pending),
		);
		assert(
			typeof object.metadata?.uid === "string" &&
				object.metadata.uid &&
				kube(["get", "namespace", namespace, "-o", "jsonpath={.metadata.uid}"]) === installed.uid,
			"PREVIEW_ACCEPT_INSTALLATION_CHANGED",
		);
		evidenceUid = object.metadata.uid;
		env.AGENT_INFRA_PREVIEW_ADMISSION_CHECKPOINT = "true";
		env.AGENT_INFRA_PREVIEW_ADMISSION_SECRET_UID = evidenceUid;
	}
	let succeeded = false;
	try {
		command("accept", "--task-api");
		succeeded = true;
	} catch {
		// The private harness also writes a bounded receipt for business failures.
	}
	const raw = receiptFrom(work, selected);
	const receipt = JSON.parse(raw);
	assert(selected === "p1" && receipt.slot === undefined ||
		(receipt.slot === selected && receipt.namespace === namespace &&
			typeof receipt.primarySubjectVerified === "boolean" && receipt.subjectCount === (receipt.primarySubjectVerified ? 1 : 0)),
		"PREVIEW_ACCEPT_RECEIPT_INVALID");
	const outcome = acceptOutcome(receipt, expected);
	assert.deepEqual(
		io.deployed(context),
		state,
		"PREVIEW_ACCEPT_REVISION_CHANGED",
	);
	assert(
		kube(["get", "namespace", namespace, "-o", "jsonpath={.metadata.uid}"]) ===
			installed.uid,
		"PREVIEW_ACCEPT_INSTALLATION_CHANGED",
	);
	if (!recheck) {
		assert(
			receipt.kind === "agent-infra-hosted-task-accept" &&
				receipt.sourceSha === expected.sourceSha &&
				receipt.revision === expected.revision &&
				receipt.run === run &&
				receipt.attempt === attempt,
			"PREVIEW_ACCEPT_RECEIPT_INVALID",
		);
		assert(
			existsSync(env.AGENT_INFRA_PREVIEW_ADMISSIONS_FILE),
			"PREVIEW_ACCEPT_ADMISSIONS_UNAVAILABLE",
		);
		// The harness updates this object after each admission. Seal the same UID at its latest version.
		const object = JSON.parse(
			kube(["get", "secret", name, "-n", namespace, "-o", "json"]),
		);
		assert(
			evidenceUid &&
				object.metadata?.uid === evidenceUid &&
				object.metadata.name === name && object.metadata.namespace === namespace &&
				object.metadata.resourceVersion &&
				!object.metadata.deletionTimestamp,
			"PREVIEW_ACCEPT_INSTALLATION_CHANGED",
		);
		const sealed = {
			apiVersion: "v1",
			kind: "Secret",
			type: "Opaque",
			immutable: true,
			metadata: {
				name,
				namespace,
				ownerReferences,
				uid: object.metadata.uid,
				resourceVersion: object.metadata.resourceVersion,
			},
			data: {
				...(object.data?.["checkpoint.json"] && {
					"checkpoint.json": object.data["checkpoint.json"],
				}),
				"receipt.json": Buffer.from(raw).toString("base64"),
				"tasks.json": readFileSync(
					env.AGENT_INFRA_PREVIEW_ADMISSIONS_FILE,
				).toString("base64"),
			},
		};
		kube(
			["replace", "-n", namespace, "-f", "-", "-o", "name"],
			JSON.stringify(sealed),
		);
	}

	outcome.passed = succeeded && outcome.passed;
	return { revision: state.revision, sourceSha: state.sourceSha, outcome };
}
