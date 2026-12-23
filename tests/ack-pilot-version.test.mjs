import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import test from "node:test";
import {
	encodePilotPackage,
	pilotDigest,
	pilotMaxExpandedBytes,
	pilotRepositorySha256,
	pilotScopeDigest,
	pilotSelection,
	readPilotInput,
	reviewedMaterials,
} from "../deploy/ack/pilot-version.ts";
import { buildPilotInput } from "../deploy/ack/runners/pilot-version-source.ts";
import { fixture, privateScope } from "./support/pilot-version-fixture.mjs";

const direct = (f) =>
	buildPilotInput(
		f.root,
		f.plan.binding,
		f.plan.helmMain,
		f.plan.files,
		f.plan.aliasTargets,
		f.plan.references,
		{ sha256: f.plan.sha256, scopeSha256: privateScope(f.plan) },
	);

test("the independent 276-byte pilot-prod-v1 vector is stable and cannot serve as a production manifest", () => {
	const binding = {
		version: `pv1-${"1".repeat(32)}`,
		repositorySha256: "2".repeat(64),
		helmCommit: "3".repeat(40),
		clusterUid: "c",
		namespaceUid: "n",
		installationId: "i",
	};
	const alias = ".secrets/prod/config/api/a";
	const body = encodePilotPackage(
		binding,
		{ "Chart.yaml": Buffer.from("X\n"), [alias]: Buffer.from([0, 255, 10]) },
		new Map([
			[alias, createHash("sha256").update("../../material/x").digest()],
		]),
	);
	assert.equal(body.length, 276);
	assert.equal(body.toString("base64").length, 368);
	const sha256 = pilotDigest(body);
	assert.equal(
		sha256,
		"2f82bc1bb7a4786ac39b3940219274adcb1c1cdfe7e4049e08b86a40224a9611",
	);
	assert.throws(() =>
		readPilotInput(body, { version: binding.version, sha256 }),
	);
});

test("selection is one reviewed blob, never a worktree value, duplicate, symlink, branch or fallback", (t) => {
	const f = fixture(t);
	writeFileSync(f.selectionFile, "uncommitted");
	assert.deepEqual(pilotSelection(f.app, f.sourceSha), f.approved);
	assert.throws(() => pilotSelection(f.app, "main"));
	assert.deepEqual(pilotSelection(f.app, f.sourceSha, f.sourceSha), f.approved);
	f.git(
		"-C",
		f.app,
		"remote",
		"set-url",
		"origin",
		"https://fixture.invalid/unrelated.git",
	);
	assert.throws(() => pilotSelection(f.app, f.sourceSha, f.sourceSha));
	f.git(
		"-C",
		f.app,
		"remote",
		"set-url",
		"origin",
		"https://github.com/AgoraIO-Extensions/agent-infra.git",
	);
	for (const raw of [
		"{}",
		"[]",
		JSON.stringify({ ...f.approved, extra: "x" }),
		JSON.stringify({ ...f.approved, version: "latest" }),
		`{"version":"x",${JSON.stringify(f.approved).slice(1)}`,
	]) {
		const pin = f.publish(raw);
		assert.throws(() => pilotSelection(f.app, pin));
	}
	rmSync(f.selectionFile);
	symlinkSync("another", f.selectionFile);
	f.git("-C", f.app, "add", "deploy");
	f.git("-C", f.app, "commit", "-qm", "alias");
	assert.throws(() =>
		pilotSelection(f.app, f.git("-C", f.app, "rev-parse", "HEAD")),
	);
});

function restorePin(f) {
	f.git(
		"restore",
		`--source=${f.binding.helmCommit}`,
		"--staged",
		"--worktree",
		"--",
		"agent-infra",
	);
}
function selectCommit(f, id) {
	f.plan.binding = { ...f.binding, helmCommit: id };
	f.plan.helmMain = id;
}

test("SSH origin uses one canonical byte sequence and rejects ambiguous spellings", () => {
	const sha =
		"50dfaf967492b3e3410b7d8f5a5b1e6f2c52b8fbbe0da716671551a0a6855332";
	const canonical = "ssh://git@fixture.invalid/ai/helm.git";
	const shorthand = "git@fixture.invalid:ai/helm.git";
	for (const input of [canonical, shorthand])
		assert.equal(pilotRepositorySha256(input), sha);
	assert.notEqual(pilotDigest(shorthand), sha);
	for (const input of [
		`${canonical}/`,
		`${canonical}\n`,
		`${canonical} `,
		`${canonical}\r\n`,
		` ${canonical}`,
		`${canonical}?q`,
		`${canonical}#tag`,
		canonical.replace("fixture", "Fixture"),
		canonical.replace("/ai/", "/AI/"),
		canonical.replace("git@", "user@"),
		canonical.replace("ssh:", "https:"),
		canonical.replace("invalid/", "invalid:22/"),
		canonical.replace("fixture.", "fixture.."),
		shorthand.replace(":", ":/"),
		"git://fixture.invalid/ai/helm.git",
	]) {
		assert.throws(() => pilotRepositorySha256(input));
	}
});

test("zero byte regular files and empty alias targets cannot be delivered", (t) => {
	const f = fixture(t);
	for (const name of ["files/asset", f.plan.aliasTargets[0]]) {
		restorePin(f);
		writeFileSync(f.file(name), Buffer.alloc(0));
		selectCommit(f, f.commit("empty"));
		assert.throws(() => direct(f));
	}
	f.expanded.set("files/asset", Buffer.alloc(0));
	const raw = f.reference();
	assert.throws(() =>
		readPilotInput(raw, {
			version: f.binding.version,
			sha256: pilotDigest(raw),
			scopeSha256: privateScope(f.plan),
		}),
	);
});

test("pinned history, omitted dependencies, paths, one-hop aliases, unknown modes and expansion limits", (t) => {
	const f = fixture(t);
	const before = structuredClone(f.plan);
	for (const change of [
		(p) => {
			p.helmMain = f.binding.helmCommit;
		},
		(p) => {
			p.binding.helmCommit = "f".repeat(40);
		},
		(p) => {
			p.files.splice(p.files.indexOf("templates/t1.txt"), 1);
		},
		(p) => {
			p.files.push("scripts/absent");
		},
		(p) => {
			p.files.push("files/a", "files/a/b");
		},
		(p) => {
			p.files.push("values-prod.yaml");
		},
		(p) => {
			p.files.push(".secrets/prod/material/unused");
		},
		(p) => {
			p.aliasTargets.pop();
		},
		(p) => {
			p.files.push("files/../escape");
		},
		(p) => {
			p.files.push("values-dev.yaml");
		},
		(p) => {
			p.files.push(".secrets/prod/config/api/template-validation-codex.json");
		},
		(p) => {
			p.files.push(
				".secrets/prod/config/worker/execution-capacity-profiles.json",
			);
		},
		(p) => {
			for (let i = 0; i < 1024; i++) p.files.push(`files/z${i}`);
		},
	]) {
		f.plan.binding = structuredClone(before.binding);
		change(f.plan);
		assert.throws(() => direct(f));
		Object.assign(f.plan, structuredClone(before));
	}
	f.git("update-ref", "refs/remotes/origin/main", f.binding.helmCommit);
	f.plan.binding.helmCommit = before.helmMain;
	f.plan.helmMain = f.binding.helmCommit;
	assert.throws(() => direct(f));
	restorePin(f);
	const source = f.file(".secrets/prod/material/key0.txt");
	writeFileSync(
		source,
		Buffer.alloc(Math.floor(pilotMaxExpandedBytes / 3) + 1),
	);
	selectCommit(f, f.commit("oversize alias expansion"));
	assert.throws(() => direct(f));
	for (const target of [
		"/outside",
		"../../../prod/material/source0",
		"../../material/unused",
		"../../material/missing",
		"alias1",
		"alias0",
		"../../material/source0/../source0",
		"../../material/source0/",
	]) {
		restorePin(f);
		const alias = f.file(".secrets/prod/config/api/alias0");
		rmSync(alias);
		symlinkSync(target, alias);
		selectCommit(f, f.commit("invalid alias"));
		assert.throws(() => direct(f));
	}
	restorePin(f);
	f.git(
		"update-index",
		"--add",
		"--cacheinfo",
		`160000,${f.binding.helmCommit},agent-infra/Chart.yaml`,
	);
	f.git("commit", "-qm", "gitlink");
	const id = f.git("rev-parse", "HEAD");
	f.git("update-ref", "refs/remotes/origin/main", id);
	selectCommit(f, id);
	assert.throws(() => direct(f));
});

test("binary framing rejects trailing bytes, truncation, missing files, links and oversized counts even with matching outer digest", (t) => {
	const f = fixture(t);
	function reject(bytes) {
		assert.throws(() =>
			readPilotInput(bytes, {
				version: f.binding.version,
				sha256: pilotDigest(bytes),
			}),
		);
	}
	reject(Buffer.concat([f.bytes, Buffer.of(0)]));
	reject(f.bytes.subarray(0, -1));
	const countOffset = f.bytes.indexOf(Buffer.from(".helmignore")) - 8;
	const badCount = Buffer.from(f.bytes);
	badCount.writeUInt32BE(1025, countOffset);
	reject(badCount);
	const link = Buffer.from(f.bytes);
	link[countOffset + 8 + ".helmignore".length] = 1;
	reject(link);
	const files = Object.fromEntries(f.expanded);
	delete files["Chart.yaml"];
	reject(encodePilotPackage(f.binding, files, new Map()));
	const missing = Object.fromEntries(f.expanded);
	delete missing[".secrets/prod/material/key0.txt"];
	reject(encodePilotPackage(f.binding, missing, new Map()));
	assert.throws(() =>
		readPilotInput(f.bytes, {
			version: `pv1-${"4".repeat(32)}`,
			sha256: f.approved.sha256,
		}),
	);
});

test("only an independently bound exception key may start with one dot, and only the two fixed hidden positions survive", (t) => {
	const f = fixture(t);
	const { files, references, sha256, binding } = f.plan;
	const review = { sha256, scopeSha256: privateScope(f.plan) };
	assert.equal(files.filter((p) => p.startsWith(".secrets/prod/")).length, 62);
	assert.deepEqual(
		files.filter((p) => p.startsWith(".") && !p.startsWith(".secrets/prod/")),
		[".helmignore"],
	);
	assert.equal(references.filter(([, k]) => k.startsWith(".")).length, 1);
	assert.equal(reviewedMaterials(binding, files, references, review).size, 3);
	for (const key of [
		".",
		"..",
		"..fixture",
		"./name",
		".a/b",
		".x ",
		".x\n",
		".ü",
		`.${"a".repeat(240)}`,
	]) {
		const changed = structuredClone(references);
		changed[16][1] = key;
		assert.throws(() => pilotScopeDigest(binding, sha256, files, changed));
	}
	for (const mutate of [
		(r) => {
			r[16][0] = ".item";
		},
		(r) => {
			r[16][2] = "vault/.key";
		},
		(r) => {
			r[17][1] = ".extra";
		},
		(r) => {
			r[16][1] = "normal";
			r[0][1] = ".misplaced";
		},
		(r) => {
			r.push(r[16]);
		},
	]) {
		const changed = structuredClone(references);
		mutate(changed);
		assert.throws(() => pilotScopeDigest(binding, sha256, files, changed));
	}
	const swapped = structuredClone(references);
	swapped[16][1] = ".another";
	assert.throws(() => reviewedMaterials(binding, files, swapped, review));
	for (const path of [
		".hidden",
		".helmignore/more",
		".secrets-other/prod/a",
		".secrets/prodX/a",
		".secrets/p1/a",
		".secrets/prod/.other",
		".secrets/prod//a",
		"templates/.helmignore",
		"files/./a",
		"scripts/../a",
	]) {
		assert.throws(() =>
			pilotScopeDigest(binding, sha256, [...files, path], references),
		);
	}
});

test("offline verifier checks independent protected approval, exact source and selection without emitting private data", async (t) => {
	const { spawnSync } = await import("node:child_process");
	const { mkdirSync } = await import("node:fs");
	const f = fixture(t);
	const control = join(f.dir, "independent");
	mkdirSync(control);
	const evidence = (name, value) =>
		writeFileSync(join(control, name), JSON.stringify(value), { mode: 0o600 });
	f.save();
	evidence("witness.json", f.witness);
	const { operation, installer, scopeSha256, sha256 } = f.plan;
	evidence(`${operation}.review.json`, {
		installer,
		planSha256: pilotDigest(JSON.stringify(f.plan)),
		sha256,
		scopeSha256,
	});
	evidence(`${operation}.selection.json`, {
		operation,
		approvedAppSha: f.sourceSha,
		approvedMainSha: f.sourceSha,
		...f.approved,
	});
	const snapshot = () =>
		readdirSync(f.dir, { recursive: true, withFileTypes: true })
			.filter((d) => d.isFile())
			.map((d) => {
				const path = join(d.parentPath, d.name);
				return [path, pilotDigest(readFileSync(path))];
			})
			.sort();
	const run = (staticOnly = true, live = false) => {
		const earlier = snapshot();
		const status = spawnSync(
			process.execPath,
			[
				"--import",
				join(import.meta.dirname, "support/pilot-authority-fs.mjs"),
				...(live
					? [
							"--import",
							join(import.meta.dirname, "support/pilot-check-owner.mjs"),
						]
					: []),
				"deploy/ack/runners/pilot-version-check.ts",
				...(staticOnly ? ["--static-only"] : []),
			],
			{
				env: {
					...f.env,
					PILOT_AUTHORITY_DIR: "/synthetic-authority",
					PILOT_INPUT_PLAN: f.planPath,
					AGENT_INFRA_SOURCE_WORKTREE: f.app,
					DEPLOYMENT_ROOT: f.root,
				},
				encoding: "utf8",
			},
		);
		assert.deepEqual(snapshot(), earlier);
		return status;
	};
	const before = readdirSync(f.records, { recursive: true });
	const result = run();
	assert.equal(result.status, 0, result.stderr);
	assert.equal(result.stdout, "PILOT_STATIC_MATCH_NO_AUTHORIZATION\n");
	assert.equal(run(false).status, 1);
	const owner = {
		operation,
		version: f.binding.version,
		witness: f.witness,
		decision: "approved",
		records: {
			plan: pilotDigest(JSON.stringify(f.plan)),
			approval: scopeSha256,
			selection: pilotDigest(
				JSON.stringify({
					operation,
					approvedAppSha: f.sourceSha,
					approvedMainSha: f.sourceSha,
					...f.approved,
				}),
			),
		},
	};
	writeFileSync(join(f.dir, "outside"), JSON.stringify(owner));
	writeFileSync(
		join(control, `${operation}.selection.json`),
		JSON.stringify(
			{
				sha256,
				version: f.binding.version,
				approvedMainSha: f.sourceSha,
				approvedAppSha: f.sourceSha,
				operation,
			},
			null,
			2,
		) + "\n",
		{ mode: 0o600 },
	);
	assert.equal(run(false, true).status, 0);
	for (const changed of [
		{ decision: "revoked" },
		{ decision: "superseded" },
		{ witness: { sequence: 2, sha256: "b".repeat(64) } },
		{ operation: "another" },
	]) {
		writeFileSync(
			join(f.dir, "outside"),
			JSON.stringify({ ...owner, ...changed }),
		);
		assert.equal(run(false, true).status, 1);
		assert.deepEqual(readdirSync(f.records, { recursive: true }), before);
	}
	rmSync(join(f.dir, "outside"));
	assert.equal(run(false, true).status, 1);
	const original = structuredClone(f.plan);
	const role = JSON.parse(
		readFileSync(join(control, `${operation}.review.json`), "utf8"),
	);
	rmSync(join(control, `${operation}.review.json`));
	assert.equal(run(false, true).status, 1);
	evidence(`${operation}.review.json`, role);
	writeFileSync(
		join(f.dir, "outside"),
		JSON.stringify({ ...owner, decision: "revoked" }),
	);
	assert.equal(run(false, true).status, 1);
	const oldCommit = f.binding.helmCommit;
	const identicalTree = f.git("rev-parse", `${oldCommit}^{tree}`);
	const sameTreeCommit = f.git(
		"commit-tree",
		identicalTree,
		"-p",
		oldCommit,
		"-m",
		"different review",
	);
	assert.notEqual(sameTreeCommit, oldCommit);
	f.plan.binding.helmCommit = sameTreeCommit;
	f.plan.helmMain = sameTreeCommit;
	f.git("update-ref", "refs/remotes/origin/main", sameTreeCommit);
	f.save();
	evidence(`${operation}.review.json`, {
		...role,
		planSha256: pilotDigest(JSON.stringify(f.plan)),
	});
	assert.equal(run().status, 1);
	f.plan.binding.helmCommit = oldCommit;
	f.plan.helmMain = original.helmMain;
	f.git("update-ref", "refs/remotes/origin/main", original.helmMain);
	f.save();
	evidence(`${operation}.review.json`, role);
	evidence(`${operation}.selection.json`, {
		operation,
		approvedAppSha: f.sourceSha,
		approvedMainSha: "b".repeat(40),
		...f.approved,
	});
	assert.equal(run().status, 1);
	evidence(`${operation}.selection.json`, {
		operation,
		approvedAppSha: f.sourceSha,
		approvedMainSha: f.sourceSha,
		...f.approved,
	});

	for (const namespaceUid of [
		undefined,
		"",
		f.binding.namespaceUid,
		f.binding.clusterUid,
	]) {
		f.plan.namespaceUid = namespaceUid;
		f.save();
		evidence(`${operation}.review.json`, {
			installer,
			sha256,
			scopeSha256,
			planSha256: pilotDigest(JSON.stringify(f.plan)),
		});
		assert.equal(run().status, 1);
	}
	Object.assign(f.plan, original);
	const now = Date.now();
	for (const [notBefore, expires] of [
		[now - 7200000, now - 3600000],
		[now + 60000, now + 120000],
		[now, now],
		[now, now - 1],
		[undefined, now + 50000],
		[now - 1, undefined],
		[String(now - 1), now + 50000],
		[now - 100, Number.MAX_SAFE_INTEGER + 1],
	]) {
		f.plan.notBefore = notBefore;
		f.plan.expires = expires;
		f.save();
		evidence(`${operation}.review.json`, {
			installer,
			sha256,
			scopeSha256,
			planSha256: pilotDigest(JSON.stringify(f.plan)),
		});
		const failure = run();
		assert.equal(failure.status, 1);
		assert.equal(failure.stderr, "PILOT_VERSION_CHECK_FAILED\n");
		assert.equal(failure.stdout, "");
		assert.deepEqual(readdirSync(f.records, { recursive: true }), before);
	}
	Object.assign(f.plan, original);
	f.save();
	evidence(`${operation}.review.json`, {
		installer,
		sha256,
		scopeSha256,
		planSha256: pilotDigest(JSON.stringify(f.plan)),
	});
	assert.equal(run(false).status, 1);
	evidence(`${operation}.review.json`, {
		previousReview: "PASS",
		tree: "same",
	});
	assert.equal(run().status, 1);
	assert.equal(result.stderr, "");
	const full = direct(f);
	assert.ok(full.equals(f.bytes));
	const input = readPilotInput(full, { ...f.approved, scopeSha256 });
	for (const [name, value] of f.expanded)
		assert.ok(input.files[name].equals(value));
	t.diagnostic(
		JSON.stringify({
			synthetic: true,
			files: Object.keys(input.files).length,
			bytes: full.length,
			base64: full.toString("base64").length,
		}),
	);
	evidence(`${operation}.review.json`, {
		installer: "synthetic-private",
		sha256,
		scopeSha256,
	});
	const bad = run();
	assert.equal(bad.status, 1);
	assert.equal(bad.stdout, "");
	assert.equal(bad.stderr, "PILOT_VERSION_CHECK_FAILED\n");
	assert.deepEqual(readdirSync(f.records, { recursive: true }), before);
});

test("both independently computed private scope vectors preserve tuple ordering", () => {
	const names = Array.from({ length: 19 }, (_, i) =>
		i < 16 ? `material/key${i}.txt` : `vault/x${i - 16}.txt`,
	);
	const paths = names.map((name) => `.secrets/prod/${name}`);
	const uses = [...names, ...names.slice(0, 2)].map((name, i) => [
		"sample",
		`item${i}`,
		name,
	]);
	const hash = () =>
		pilotScopeDigest(
			{ version: `pv1-${"1".repeat(32)}`, helmCommit: "3".repeat(40) },
			"4".repeat(64),
			paths,
			uses,
		);
	assert.equal(
		hash(),
		"cba7443530afb905bab3e261f3ff53d5875181011f8d70ad8ffd79842be4054f",
	);
	uses[16][1] = ".fixture-key";
	assert.equal(
		hash(),
		"5e70b9e80af6b9e5393a0602cdc9957dc79bf6e3099f47fcd2877ded72d292f0",
	);
});

test("pilot plan authorization interval includes notBefore and excludes expires", async (t) => {
	const { checkPilotWindow } = await import("../deploy/ack/pilot-current.ts");
	t.mock.timers.enable({ apis: ["Date"], now: 1000 });
	assert.doesNotThrow(() => checkPilotWindow(1000, 1001));
	assert.throws(() => checkPilotWindow(1001, 1002));
	t.mock.timers.tick(1);
	assert.throws(() => checkPilotWindow(1000, 1001));
});
