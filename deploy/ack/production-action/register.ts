import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	ordinaryReadbackPlanNameV1,
	ordinaryReadbackPlanPrefixV1,
	ordinaryReadbackScopeNameV1,
	type OrdinaryReadbackScopeV1,
} from "../../../packages/contracts/src/pilot/ordinary-production-readback.ts";

export async function registerOrdinaryReadback(scope: OrdinaryReadbackScopeV1) {
	const { DefaultArtifactClient } = await import("@actions/artifact");
	const client = new DefaultArtifactClient();
	const directory = await mkdtemp(join(tmpdir(), "ordinary-readback-"));
	const file = join(directory, "scope.txt");
	const upload = async (name: string) => {
		await writeFile(file, `${name}\n`, { mode: 0o600 });
		const { id } = await client.uploadArtifact(name, [file], directory);
		if (!id) throw new Error("ORDINARY_READBACK_REGISTRATION_UNAVAILABLE");
	};
	try {
		if (scope.phase === "plan" && scope.purpose === "gate") {
			const prefix = ordinaryReadbackPlanPrefixV1(scope.attempt);
			const name = await ordinaryReadbackPlanNameV1(scope);
			const { artifacts } = await client.listArtifacts();
			const candidates = artifacts.filter((artifact) => artifact.name.startsWith(prefix));
			if (candidates.length === 0) await upload(name);
			else if (candidates.length !== 1 || candidates[0].name !== name)
				throw new Error("ORDINARY_READBACK_PLAN_CANDIDATE_CHANGED");
		}
		await upload(await ordinaryReadbackScopeNameV1(scope));
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
}
