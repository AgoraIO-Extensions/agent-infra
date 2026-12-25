import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fixedP3App } from "./support/p3-model-egress.mjs";
import {
	checkReads,
	reviewedInstall,
} from "./support/p3-reviewed-preflight.mjs";

for (const fault of ["complete", "pending", "expired", "material", "final"]) {
	test(
		"reviewed P3 install verifies the protected inputs before image requests: " +
			fault,
		async (t) => {
			const root = mkdtempSync(
				join(realpathSync(tmpdir()), "reviewed-install-"),
			);
			t.after(() => rmSync(root, { recursive: true, force: true }));
			const app = await fixedP3App(root);
			if (!app)
				return t.skip("fixed p3 App source absent from shallow checkout");
			const { apply, requests, phases, stop } = await reviewedInstall(
				t,
				root,
				app,
				fault,
			);
			await assert.rejects(
				apply(),
				fault === "complete"
					? (error) => error === stop
					: fault === "expired"
						? /PREVIEW_P3_SCOPE_UNVERIFIED/
						: fault === "material"
							? /PREVIEW_INITIAL_NETWORK_INVALID/
							: /PREVIEW_HELM_TARGET_CHANGED/,
			);
			const model = fault === "complete" || fault === "final";
			assert.deepEqual(phases, model ? ["pending", "bootstrap", "model"] : []);
			checkReads(root, Array(model ? 3 : 2).fill("writer"));
			assert.equal(
				requests.length,
				model ? (fault === "final" ? 21 : 42) : fault === "expired" ? 1 : 0,
			);
		},
	);
}
