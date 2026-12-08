import {
	openProtectedSupplierRuntime,
	type ProtectedRuntime,
} from "./protected-runtime.ts";
import { supplierRepository, supplierWorkflow } from "./protected-inputs.ts";
import { checkCandidate, publish } from "./publisher.ts";

export async function runWorkflow(
	env: NodeJS.ProcessEnv,
	runtime?: ProtectedRuntime,
	openRuntime?: typeof openProtectedSupplierRuntime,
) {
	if (
		env.GITHUB_REPOSITORY !== supplierRepository ||
		env.GITHUB_EVENT_NAME !== "workflow_dispatch" ||
		env.GITHUB_REF !== "refs/heads/main" ||
		env.GITHUB_REF_PROTECTED !== "true" ||
		env.GITHUB_WORKFLOW_REF !== supplierWorkflow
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
	const input = { privateCommit, candidateDigest, executor };
	const protectedRuntime =
		runtime ?? (await openRuntime?.(input, command, env));
	if (!protectedRuntime) throw new Error("SUPPLIER_EXECUTION_UNAVAILABLE");
	if (command === "prepare") {
		const candidate = await protectedRuntime.approvedCandidate(privateCommit);
		checkCandidate(candidate, input);
		const materials = await protectedRuntime.prepare(candidate);
		return {
			candidate: candidateDigest,
			materials: {
				secret: materials.secret.name,
				pvc: materials.pvc.name,
				phase: materials.pvc.phase,
			},
		};
	}
	return publish(command, input, protectedRuntime);
}

if (import.meta.main) {
	try {
		const result = await runWorkflow(
			process.env,
			undefined,
			openProtectedSupplierRuntime,
		);
		process.stdout.write(`${JSON.stringify(result)}\n`);
	} catch (error) {
		const message = error instanceof Error ? error.message : "";
		const publicErrors = [
			"UNTRUSTED_SUPPLIER_WORKFLOW",
			"INVALID_SUPPLIER_DISPATCH",
			"SUPPLIER_EXECUTION_UNAVAILABLE",
			"SUPPLIER_AUTHORIZATION_MISMATCH",
			"SUPPLIER_RELEASE_EVIDENCE_MISSING",
			"SUPPLIER_CHART_SOURCE_NOT_BOUND",
			"SUPPLIER_JOURNAL_INCOMPATIBLE",
			"SUPPLIER_WRITE_WINDOW_UNCONFIRMED",
			"SUPPLIER_WRITE_WINDOW_CHANGED",
			"PORTAL_IDENTITY_MISMATCH",
			"PORTAL_PERMISSIONS_MISMATCH",
			"SUPPLIER_RELEASE_OCCUPIED",
			"HCI_TARGET_MISMATCH",
			"HCI_MATERIAL_MISSING",
			"DEPLOYMENT_UNCONFIRMED",
		];
		process.stderr.write(
			`${publicErrors.includes(message) ? message : "SUPPLIER_EXECUTION_FAILED"}\n`,
		);
		process.exitCode = 1;
	}
}
