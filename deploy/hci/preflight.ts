import { object } from "./portal.ts";
import {
	supplierEnvironment,
	supplierRepository,
	supplierWorkflow,
} from "./protected-inputs.ts";

export async function verifySupplierEnvironment(token: string | undefined, request = fetch) {
	const endpoint = `https://api.github.com/repos/${supplierRepository}/environments/${supplierEnvironment}`;
	try {
		if (!token) throw new Error();
		async function read(url: string) {
			const result = await request(url, {
				headers: {
					accept: "application/vnd.github+json",
					authorization: `Bearer ${token}`,
					"x-github-api-version": "2026-03-10",
				},
				redirect: "error",
				cache: "no-store",
				signal: AbortSignal.timeout(10_000),
			});
			if (result.status !== 200 || result.redirected) throw new Error();
			return object(await result.json());
		}
		const env = await read(endpoint);
		const rules = object(env.deployment_branch_policy);
		if (
			env.name !== supplierEnvironment || !Number.isSafeInteger(env.id) ||
			rules.protected_branches !== false || rules.custom_branch_policies !== true
		) throw new Error();

		const policy = await read(`${endpoint}/deployment-branch-policies?per_page=2`);
		const entries = policy.branch_policies;
		if (policy.total_count !== 1 || !Array.isArray(entries) || entries.length !== 1)
			throw new Error();
		const rule = object(entries[0]);
		if (rule.name !== "main" || rule.type !== "branch") throw new Error();
	} catch {
		throw new Error("SUPPLIER_EXECUTION_UNAVAILABLE");
	}
}

if (import.meta.main) {
	try {
		const env = process.env;
		if (
			env.GITHUB_REPOSITORY !== supplierRepository ||
			env.GITHUB_WORKFLOW_REF !== supplierWorkflow ||
			env.GITHUB_EVENT_NAME !== "workflow_dispatch" ||
			env.GITHUB_REF_PROTECTED !== "true" ||
			env.GITHUB_REF !== "refs/heads/main" ||
			!/^[0-9a-f]{40}$/u.test(env.HCI_CANDIDATE ?? "") ||
			!/^[0-9a-f]{64}$/u.test(env.HCI_CANDIDATE_DIGEST ?? "")
		) throw new Error();
		await verifySupplierEnvironment(env.GITHUB_TOKEN);
	} catch {
		process.stderr.write("SUPPLIER_EXECUTION_UNAVAILABLE\n");
		process.exitCode = 1;
	}
}
