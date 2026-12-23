import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pilotDigest } from "../../deploy/ack/pilot-version.ts";
import { pilotAdmission } from "../../deploy/ack/runners/pilot-input-policy.ts";
import * as serviceModule from "./pilot-service.mjs";
import {
	privateScope,
	fixture as versionFixture,
} from "./pilot-version-fixture.mjs";

export { privateScope };
export function fixture(t, noisy = false) {
	const base = versionFixture(t, noisy);
	const {
		dir,
		witness,
		app,
		sourceSha,
		approved,
		plan,
		binding,
		save,
		env,
		shared,
		planPath,
		root,
	} = base;
	const bin = join(dir, "bin");
	mkdirSync(bin);
	const kubeconfig = join(dir, "config");
	writeFileSync(kubeconfig, "synthetic");
	const shim = join(import.meta.dirname, "pilot-input-client.mjs");
	for (const name of ["kubectl", "helm"])
		writeFileSync(
			join(bin, name),
			`#!/bin/sh\nexec "${process.execPath}" "${shim}" ${name} "$@"\n`,
			{ mode: 0o700 },
		);
	const authority = {
		approvedAppSha: sourceSha,
		useOperation: "22222222-1111-4111-8111-111111111111",
		scopeSha256: privateScope(plan),
		selection: approved,
		binding: structuredClone(binding),
		installer: plan.installer,
		operation: plan.operation,
		planSha256: pilotDigest(JSON.stringify(plan)),
		notBefore: plan.notBefore,
		expires: plan.expires,
		policies: pilotAdmission(
			binding.version,
			plan.installer,
			plan.operation,
			pilotDigest(JSON.stringify(plan)),
		),
	};
	const state = {
		witness,
		shared,
		authority,
		objects: {},
		trace: [],
		audit: {},
		scenario: "normal",
		role: "pilot-create",
	};
	const independent = join(dir, "independent");
	mkdirSync(independent);
	const statePath = join(dir, "service.json");
	const flush = () =>
		writeFileSync(statePath, JSON.stringify(state), { mode: 0o600 });
	const reload = () =>
		Object.assign(state, JSON.parse(readFileSync(statePath, "utf8")));
	function cli(action, scenario = "normal", syntheticOwner = true) {
		save();
		state.role =
			action === "prepare"
				? "pilot-prepare"
				: ["status", "observe", "confirm"].includes(action)
					? "pilot-status"
					: action === "revoked"
						? "revoked"
						: "pilot-create";
		state.scenario = scenario;
		flush();
		const { readAuthority } = serviceModule;
		for (const name of [
			"witness.json",
			"control.json",
			...(state.creation ? [`${plan.operation}.creation.json`] : []),
			`${plan.operation}.review.json`,
			`${plan.operation}.${state.role}.json`,
		]) {
			writeFileSync(
				join(independent, name),
				JSON.stringify(readAuthority(state, name)),
				{ mode: 0o600 },
			);
		}
		const result = spawnSync(
			process.execPath,
			[
				"--import",
				join(import.meta.dirname, "pilot-authority-fs.mjs"),
				...(syntheticOwner
					? [
							"--import",
							join(import.meta.dirname, "pilot-delivery-process.mjs"),
						]
					: []),
				"deploy/ack/runners/install.ts",
				`pilot-${action}`,
				"--deployment-root",
				root,
			],
			{
				env: {
					...env,
					PATH: `${bin}:${env.PATH}`,
					PILOT_INPUT_PLAN: planPath,
					PILOT_AUTHORITY_DIR: "/synthetic-authority",
					AGENT_INFRA_SOURCE_WORKTREE: app,
					AGENT_INFRA_KUBECONFIG: kubeconfig,
				},
				encoding: "utf8",
				timeout: 120000,
			},
		);
		reload();
		assert.doesNotMatch(
			result.stderr + result.stdout,
			/synthetic-private|fixture\.invalid|material\/|\/\.secrets/,
		);
		return result;
	}
	return { ...base, independent, bin, cli, state, flush, reload };
}
