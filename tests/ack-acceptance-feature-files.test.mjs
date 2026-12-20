import assert from "node:assert/strict";
import {
	chmodSync,
	linkSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { createAcceptanceFeatureFiles } from "../deploy/ack/acceptance-feature-files.ts";

const environments = ["prod", "p1", "p2", "p3", "p4", "p5"];
const selected = "synthetic-feature";
const policy = {
	schemaVersion: 1,
	maxBytes: 1024,
	mediaTypes: ["text/plain"],
	validityDays: 7,
	renewWithinDays: 1,
};
const changed = /^(?:Error: )?ACCEPTANCE_FILE_DEPLOYMENT_CHANGED$/;
const invalidUpdate = /^(?:Error: )?ACCEPTANCE_FILE_DEPLOYMENT_UPDATE_INVALID$/;

function fixture(t, environment = "p1", position = "missing") {
	const deploymentRoot = mkdtempSync(join(tmpdir(), "accept-feature-files-"));
	t.after(() => rmSync(deploymentRoot, { recursive: true, force: true }));
	const deploymentPath = join(
		deploymentRoot,
		".secrets",
		environment,
		"config",
		"api",
		"file-deployment.json",
	);
	const limitsPath = join(
		deploymentRoot,
		"environments",
		environment,
		"file-limits.json",
	);
	const document = {
		schemaVersion: 1,
		extra: { enabled: true },
		services: [
			{ serviceId: "first", agentIds: position === "first" ? [selected] : [] },
			{
				serviceId: "second",
				agentIds: position === "second" ? ["other", selected] : ["other"],
			},
		],
	};
	mkdirSync(dirname(deploymentPath), { recursive: true, mode: 0o700 });
	mkdirSync(dirname(limitsPath), { recursive: true, mode: 0o700 });
	writeFileSync(deploymentPath, JSON.stringify(document), { mode: 0o600 });
	writeFileSync(limitsPath, JSON.stringify(policy), { mode: 0o644 });
	chmodSync(limitsPath, 0o644);
	const options = { deploymentRoot, environment, agentId: selected };
	return {
		options,
		deploymentPath,
		limitsPath,
		document,
		files: createAcceptanceFeatureFiles(options),
	};
}

function append(document, id = selected) {
	const updated = structuredClone(document);
	updated.services[0].agentIds.push(id);
	return updated;
}

for (const environment of environments) {
	for (const scenario of ["first", "second", "missing", "recheck"]) {
		test(`${environment} ${scenario} follows the original allowlist and limits order`, (t) => {
			const { files, document, deploymentPath, limitsPath, options } = fixture(
				t,
				environment,
				scenario,
			);
			const limitsBefore = statSync(limitsPath, { bigint: true });
			const limitsBytes = readFileSync(limitsPath);
			if (scenario === "recheck") {
				files.writeDeployment(append(files.readDeployment()), 0o600);
			}
			const session =
				scenario === "recheck" ? createAcceptanceFeatureFiles(options) : files;
			const allowlist = session.readDeployment();
			const before = statSync(deploymentPath, { bigint: true });
			const beforeBytes = readFileSync(deploymentPath);
			if (scenario === "missing") {
				assert.throws(
					() => session.readLimits(),
					/ACCEPTANCE_FILE_DEPLOYMENT_UPDATE_INVALID/,
				);
				session.writeDeployment(append(allowlist), 0o600);
				assert.throws(
					() => session.readLimits(),
					/ACCEPTANCE_FILE_DEPLOYMENT_UPDATE_INVALID/,
				);
				assert.equal(
					readFileSync(deploymentPath, "utf8"),
					`${JSON.stringify(append(document), null, 2)}\n`,
				);
			} else {
				assert.deepEqual(session.readLimits(), policy);
				assert.deepEqual(readFileSync(deploymentPath), beforeBytes);
				assert.equal(
					statSync(deploymentPath, { bigint: true }).ctimeNs,
					before.ctimeNs,
				);
			}
			const after = statSync(deploymentPath);
			assert.equal(after.mode & 0o777, 0o600);
			assert.deepEqual(readFileSync(limitsPath), limitsBytes);
			assert.equal(
				statSync(limitsPath, { bigint: true }).ctimeNs,
				limitsBefore.ctimeNs,
			);
		});
	}
}

test("binds writes to the selected Agent, first service, and private mode", (t) => {
	const { files, deploymentPath, document } = fixture(t);
	const candidate = files.readDeployment();
	const second = structuredClone(candidate);
	second.services[1].agentIds.push(selected);
	const otherField = append(candidate);
	otherField.extra.enabled = false;
	const duplicate = append(append(candidate));
	for (const invalid of [
		append(candidate, "unexpected"),
		second,
		otherField,
		duplicate,
	]) {
		assert.throws(() => files.writeDeployment(invalid, 0o600), invalidUpdate);
	}
	assert.throws(
		() => files.writeDeployment(append(candidate), 0o644),
		invalidUpdate,
	);
	assert.equal(readFileSync(deploymentPath, "utf8"), JSON.stringify(document));
	files.writeDeployment(append(candidate), 0o600);
	assert.throws(
		() => files.writeDeployment(append(candidate), 0o600),
		invalidUpdate,
	);
	assert.throws(
		() => files.writeDeployment(append(files.readDeployment()), 0o600),
		invalidUpdate,
	);
});

test("refuses a stale second writer and an intervening edit", (t) => {
	const { files, options, deploymentPath } = fixture(t);
	const another = createAcceptanceFeatureFiles(options);
	const old = another.readDeployment();
	files.writeDeployment(append(files.readDeployment()), 0o600);
	assert.throws(() => another.writeDeployment(append(old), 0o600), changed);
	assert.equal(
		readFileSync(deploymentPath, "utf8"),
		`${JSON.stringify(append(old), null, 2)}\n`,
	);
	const stored = files.readDeployment();
	stored.extra.enabled = false;
	writeFileSync(deploymentPath, JSON.stringify(stored));
	assert.throws(() => files.readLimits(), changed);
	assert.equal(readFileSync(deploymentPath, "utf8"), JSON.stringify(stored));
});

test("refuses wrong environment, links, broad visibility and aborted writes with fixed errors", (t) => {
	const { files, options, deploymentPath, limitsPath, document } = fixture(t);
	assert.throws(
		() => createAcceptanceFeatureFiles({ ...options, environment: "../other" }),
		/ACCEPTANCE_FILE_MATERIAL_TARGET_INVALID/,
	);
	assert.throws(
		() =>
			createAcceptanceFeatureFiles({
				...options,
				environment: "prod",
			}).readDeployment(),
		/ACCEPTANCE_FILE_DEPLOYMENT_INVALID/,
	);
	chmodSync(deploymentPath, 0o644);
	assert.throws(
		() => files.readDeployment(),
		/ACCEPTANCE_FILE_DEPLOYMENT_INVALID/,
	);
	chmodSync(deploymentPath, 0o600);
	const controller = new AbortController();
	const cancelled = createAcceptanceFeatureFiles({
		...options,
		signal: controller.signal,
	});
	const updated = append(cancelled.readDeployment());
	controller.abort("synthetic private reason");
	assert.throws(
		() => cancelled.writeDeployment(updated, 0o600),
		/^(?:Error: )?ACCEPTANCE_CANCELLED$/,
	);
	assert.equal(readFileSync(deploymentPath, "utf8"), JSON.stringify(document));
	const outsideFile = join(options.deploymentRoot, "other-environment.json");
	writeFileSync(outsideFile, JSON.stringify(append(document)), { mode: 0o600 });
	rmSync(deploymentPath);
	symlinkSync(outsideFile, deploymentPath);
	assert.throws(
		() => files.readDeployment(),
		/^(?:Error: )?ACCEPTANCE_FILE_DEPLOYMENT_INVALID$/,
	);
	assert.equal(
		readFileSync(outsideFile, "utf8"),
		JSON.stringify(append(document)),
	);
	rmSync(deploymentPath);
	writeFileSync(deploymentPath, JSON.stringify(append(document)), {
		mode: 0o600,
	});
	files.readDeployment();
	writeFileSync(limitsPath, "{synthetic private text");
	assert.throws(
		() => files.readLimits(),
		/^(?:Error: )?ACCEPTANCE_FILE_LIMITS_INVALID$/,
	);
});

test("an existing writer lock is left in place and successful staging leaves only the list", (t) => {
	const { files, deploymentPath, document } = fixture(t);
	const lockPath = join(
		dirname(deploymentPath),
		".file-deployment.accept.lock",
	);
	const updated = append(files.readDeployment());
	writeFileSync(lockPath, "synthetic competing lock", { mode: 0o600 });
	assert.throws(
		() => files.writeDeployment(updated, 0o600),
		/^(?:Error: )?ACCEPTANCE_FILE_DEPLOYMENT_WRITE_FAILED$/,
	);
	assert.equal(readFileSync(lockPath, "utf8"), "synthetic competing lock");
	assert.equal(readFileSync(deploymentPath, "utf8"), JSON.stringify(document));
	rmSync(lockPath);
	files.writeDeployment(updated, 0o600);
	assert.deepEqual(readdirSync(dirname(deploymentPath)), [
		"file-deployment.json",
	]);
});

test("refuses a hard-linked list, a redirected policy directory, and an identical replacement inode", (t) => {
	const { files, document, deploymentPath, limitsPath } = fixture(
		t,
		"prod",
		"second",
	);
	const hardLinkPath = join(dirname(deploymentPath), "same-inode");
	linkSync(deploymentPath, hardLinkPath);
	assert.throws(
		() => files.readDeployment(),
		/^(?:Error: )?ACCEPTANCE_FILE_DEPLOYMENT_INVALID$/,
	);
	rmSync(hardLinkPath);
	files.readDeployment();
	const movedDirectory = `${dirname(limitsPath)}-moved`;
	renameSync(dirname(limitsPath), movedDirectory);
	symlinkSync(movedDirectory, dirname(limitsPath));
	assert.throws(
		() => files.readLimits(),
		/^(?:Error: )?ACCEPTANCE_FILE_LIMITS_INVALID$/,
	);
	const replacement = join(dirname(deploymentPath), "new-inode");
	writeFileSync(replacement, JSON.stringify(document), { mode: 0o600 });
	renameSync(replacement, deploymentPath);
	assert.throws(() => files.readLimits(), changed);
});

const limitExceeded = /^(?:Error: )?ACCEPTANCE_FILE_DEPLOYMENT_LIMIT_EXCEEDED$/;
const maxConfigurationBytes = 1024 * 1024;

for (const count of [1023, 1024]) {
	test(`first service with ${count} Agents enforces the platform append limit`, (t) => {
		const { files, deploymentPath, document } = fixture(t);
		document.services[0].agentIds = Array.from(
			{ length: count },
			(_, index) => `existing-${index}`,
		);
		writeFileSync(deploymentPath, JSON.stringify(document));
		const updated = append(files.readDeployment());
		if (count === 1023) {
			files.writeDeployment(updated, 0o600);
			const stored = JSON.parse(readFileSync(deploymentPath, "utf8"));
			assert.equal(stored.services[0].agentIds.length, 1024);
			assert.equal(stored.services[0].agentIds.at(-1), selected);
			return;
		}
		assertLimitLeavesFileUnchanged(files, deploymentPath, updated);
	});
}

test("a full first service allows a read-only match in the second service", (t) => {
	const { files, deploymentPath, document } = fixture(t, "p3", "second");
	document.services[0].agentIds = Array.from(
		{ length: 1024 },
		(_, index) => `existing-${index}`,
	);
	const initial = JSON.stringify(document);
	writeFileSync(deploymentPath, initial);
	assert.deepEqual(files.readDeployment(), document);
	assert.deepEqual(files.readLimits(), policy);
	assert.equal(readFileSync(deploymentPath, "utf8"), initial);
});

test("refuses pretty-printed output over the byte limit even when the source fits", (t) => {
	const { files, deploymentPath, document } = fixture(t);
	document.services = Array.from({ length: 8 }, (_, service) => ({
		serviceId: `service-${service}`,
		agentIds: Array.from({ length: 1000 }, (_, agent) =>
			`s${service}-agent-${agent}`.padEnd(121, "x"),
		),
	}));
	const initial = JSON.stringify(document);
	const candidate = append(document);
	assert(Buffer.byteLength(initial) < maxConfigurationBytes);
	assert(
		Buffer.byteLength(`${JSON.stringify(candidate, null, 2)}\n`) >
			maxConfigurationBytes,
	);
	writeFileSync(deploymentPath, initial);
	assertLimitLeavesFileUnchanged(
		files,
		deploymentPath,
		append(files.readDeployment()),
	);
});

for (const extraByte of [0, 1]) {
	test(`accepts at most 1 MiB of actual UTF-8 output, including newline (+${extraByte})`, (t) => {
		const { files, deploymentPath, document } = fixture(t);
		document.extra.padding = "";
		const baseBytes = Buffer.byteLength(
			`${JSON.stringify(append(document), null, 2)}\n`,
		);
		const paddingBytes = maxConfigurationBytes - baseBytes + extraByte;
		document.extra.padding =
			"é".repeat(Math.floor(paddingBytes / 2)) + "a".repeat(paddingBytes % 2);
		writeFileSync(deploymentPath, JSON.stringify(document));
		const updated = append(files.readDeployment());
		const output = `${JSON.stringify(updated, null, 2)}\n`;
		assert(output.length < maxConfigurationBytes);
		assert.equal(Buffer.byteLength(output), maxConfigurationBytes + extraByte);
		if (extraByte) {
			assertLimitLeavesFileUnchanged(files, deploymentPath, updated);
		} else {
			files.writeDeployment(updated, 0o600);
			assert.equal(readFileSync(deploymentPath, "utf8"), output);
			assert.equal(statSync(deploymentPath).size, maxConfigurationBytes);
		}
	});
}

function assertLimitLeavesFileUnchanged(files, deploymentPath, updated) {
	const before = statSync(deploymentPath, { bigint: true });
	const original = readFileSync(deploymentPath);
	assert.throws(() => files.writeDeployment(updated, 0o600), limitExceeded);
	assert.deepEqual(readFileSync(deploymentPath), original);
	const after = statSync(deploymentPath, { bigint: true });
	assert.equal(after.ino, before.ino);
	assert.equal(after.ctimeNs, before.ctimeNs);
	assert.equal(after.mode, before.mode);
	assert.deepEqual(readdirSync(dirname(deploymentPath)), [
		"file-deployment.json",
	]);
}
