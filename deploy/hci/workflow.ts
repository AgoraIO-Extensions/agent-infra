import type { prepareMaterials } from "./materials.ts";
import {
	type Candidate,
	checkCandidate,
	publish,
	type PublisherRuntime,
} from "./publisher.ts";

const repo = "AgoraIO-Extensions/agent-infra";
const workflowRef = `${repo}/.github/workflows/deploy-agents-anywhere-hci.yml@refs/heads/main`;

type ProtectedRuntime = PublisherRuntime & {
	// The binding must verify the supplier window before using the material writer.
	prepare(candidate: Candidate): ReturnType<typeof prepareMaterials>;
};

export async function runWorkflow(
	env: NodeJS.ProcessEnv,
	runtime?: ProtectedRuntime,
) {
	if (
		env.GITHUB_REPOSITORY !== repo ||
		env.GITHUB_EVENT_NAME !== "workflow_dispatch" ||
		env.GITHUB_REF !== "refs/heads/main" ||
		env.GITHUB_REF_PROTECTED !== "true" ||
		env.GITHUB_WORKFLOW_REF !== workflowRef
	)
		throw new Error("UNTRUSTED_SUPPLIER_WORKFLOW");

	const {
		HCI_COMMAND: command,
		HCI_CANDIDATE: privateCommit,
		HCI_CANDIDATE_DIGEST: candidateDigest,
		GITHUB_SHA: executor,
	} = env;
	if (
		(command !== "status" &&
			command !== "prepare" &&
			command !== "plan" &&
			command !== "apply" &&
			command !== "verify") ||
		!privateCommit ||
		!/^[0-9a-f]{40}$/u.test(privateCommit) ||
		!candidateDigest ||
		!/^[0-9a-f]{64}$/u.test(candidateDigest) ||
		!executor ||
		!/^[0-9a-f]{40}$/u.test(executor)
	)
		throw new Error("INVALID_SUPPLIER_DISPATCH");
	if (!runtime) throw new Error("SUPPLIER_EXECUTION_UNAVAILABLE");

	const input = { privateCommit, candidateDigest, executor };
	if (command === "prepare") {
		const candidate = await runtime.approvedCandidate(privateCommit);
		checkCandidate(candidate, input);
		const materials = await runtime.prepare(candidate);
		return {
			candidate: candidateDigest,
			materials: {
				secret: materials.secret.name,
				pvc: materials.pvc.name,
				phase: materials.pvc.phase,
			},
		};
	}
	return publish(command, input, runtime);
}

if (import.meta.main) {
	try {
		// Activation depends on a reviewed binding to the supplier's protected execution channel.
		const result = await runWorkflow(process.env);
		process.stdout.write(`${JSON.stringify(result)}\n`);
	} catch (error) {
		const message = error instanceof Error ? error.message : "";
		const publicErrors = [
			"UNTRUSTED_SUPPLIER_WORKFLOW",
			"INVALID_SUPPLIER_DISPATCH",
			"SUPPLIER_EXECUTION_UNAVAILABLE",
		];
		process.stderr.write(
			`${publicErrors.includes(message) ? message : "SUPPLIER_EXECUTION_FAILED"}\n`,
		);
		process.exitCode = 1;
	}
}
