import assert from "node:assert/strict";
import test from "node:test";
import {
	createPreviewOrdinaryDiff,
	ordinaryDiffDigest,
	ordinaryPackageSnapshot,
	parsePreviewOrdinaryDiff,
	previewOrdinaryDiffPath,
	requirePreviewOrdinaryDiffReclaimed,
	verifyPreviewOrdinaryDiff,
	verifyPreviewOrdinaryDiffContinuation,
	verifyPreviewOrdinaryDiffGate,
	verifyPreviewOrdinaryDiffReadback,
	verifyPreviewOrdinaryDiffReclaim,
} from "../deploy/ack/preview-ordinary-diff.ts";
import {
	p3Deadline,
	p3PackageStage,
	p3SequenceError,
	p3Transition,
} from "../deploy/ack/preview-p3-sequence.ts";

const id = "11111111-1111-4111-8111-111111111111";
const namespaceUid = "22222222-2222-4222-8222-222222222222";
const sourceUid = "secret-uid";
const encode = (value) => Buffer.from(value).toString("base64");
const packageValue = (ordinary) => ({
	sourceSha: "a".repeat(40),
	namespace: "agent-infra-preview-p3",
	installationId: id,
	namespaceUid,
	files: {
		"environments/p3/deploy-materials.json": encode('{"files":{}}'),
		".secrets/p3/secrets.json": encode('{"items":{}}'),
		"environments/p3/ordinary.yaml": encode(ordinary),
	},
});

function fixture() {
	const before = packageValue("before");
	const after = packageValue("after");
	const previousApply = {
		run: 42,
		attempt: 1,
		creator: { run: 42, attempt: 1 },
		source: { uid: sourceUid, resourceVersion: "70" },
		snapshot: ordinaryPackageSnapshot(before, 9),
	};
	const descriptor = createPreviewOrdinaryDiff({
		before,
		after,
		previousApply,
		purpose: "p3 ordinary access",
		startsAt: 1000,
		expiresAt: 2000,
	});
	return { before, after, descriptor };
}

test("ordinary diff binds the previous Apply and derives all summaries from package contents", () => {
	const { before, after, descriptor } = fixture();
	assert.equal(descriptor.diffDigest, ordinaryDiffDigest(before, after));
	assert.equal(
		descriptor.previousApply.snapshot.applicationSha,
		before.sourceSha,
	);
	assert.equal(descriptor.previousApply.snapshot.revision, 9);
	assert.equal(
		verifyPreviewOrdinaryDiff({ descriptor, before, after, now: 1500 }).purpose,
		"p3 ordinary access",
	);
	assert.equal(
		verifyPreviewOrdinaryDiffGate({
			phase: "source",
			descriptor,
			before,
			after,
			now: 1500,
		}).kind,
		"p3-ordinary-diff",
	);
});

for (const [name, change] of [
	[
		"a hand-filled package summary",
		(value) => {
			value.previousApply.snapshot.ordinaryPackageSha256 = "f".repeat(64);
		},
	],
	[
		"a hand-filled diff digest",
		(value) => {
			value.diffDigest = "f".repeat(64);
		},
	],
	[
		"a changed predecessor",
		(_, before) => {
			before.files["environments/p3/ordinary.yaml"] = encode("changed");
		},
	],
	[
		"a mismatched source identity",
		(value) => {
			value.previousApply.source.resourceVersion = "71";
		},
	],
]) {
	test(`ordinary diff rejects ${name}`, () => {
		const { before, after, descriptor } = fixture();
		change(descriptor, before);
		assert.throws(
			() =>
				verifyPreviewOrdinaryDiff({
					descriptor,
					before,
					after,
					now: 1500,
					expectedApply: {
						run: 42,
						attempt: 1,
						creator: { run: 42, attempt: 1 },
						source: { uid: sourceUid, resourceVersion: "70" },
					},
				}),
			/PREVIEW_ORDINARY_DIFF_UNAVAILABLE/,
		);
	});
}

test("expiry and cross-boundary reads fail closed", () => {
	const { before, after, descriptor } = fixture();
	assert.throws(
		() =>
			verifyPreviewOrdinaryDiffReadback({
				descriptor,
				phase: "reserve",
				source: descriptor.previousApply.source,
				now: 2000,
			}),
		/PREVIEW_ORDINARY_DIFF_UNAVAILABLE/,
	);
	assert.throws(
		() => verifyPreviewOrdinaryDiff({ descriptor, before, after, now: 999 }),
		/PREVIEW_ORDINARY_DIFF_UNAVAILABLE/,
	);
	assert.throws(
		() =>
			verifyPreviewOrdinaryDiffReadback({
				descriptor,
				phase: "deliver",
				source: { ...descriptor.previousApply.source, uid: "replacement" },
				now: 1500,
			}),
		/PREVIEW_ORDINARY_DIFF_UNAVAILABLE/,
	);
	assert.throws(
		() =>
			verifyPreviewOrdinaryDiffReadback({
				descriptor,
				phase: "apply",
				source: { uid: sourceUid, resourceVersion: "71" },
				expectedSource: descriptor.previousApply.source,
				now: 1500,
			}),
		/PREVIEW_ORDINARY_DIFF_UNAVAILABLE/,
	);
});

test("the same approval may be carried through adoption and withdrawal without renewal or rebinding", () => {
	const { after, descriptor } = fixture();
	after.files[previewOrdinaryDiffPath] = encode(JSON.stringify(descriptor));
	assert.equal(
		verifyPreviewOrdinaryDiffContinuation({
			descriptor,
			previousDescriptor: descriptor,
			before: after,
			after,
			now: 1500,
		}).diffDigest,
		descriptor.diffDigest,
	);
	const rebound = {
		...descriptor,
		previousApply: {
			...descriptor.previousApply,
			source: { uid: sourceUid, resourceVersion: "71" },
		},
	};
	for (const replacement of [
		undefined,
		encode(JSON.stringify(descriptor, null, 2)),
		encode(JSON.stringify(rebound)),
	]) {
		const changed = structuredClone(after);
		if (replacement) changed.files[previewOrdinaryDiffPath] = replacement;
		else delete changed.files[previewOrdinaryDiffPath];
		assert.throws(
			() =>
				verifyPreviewOrdinaryDiffContinuation({
					descriptor,
					previousDescriptor: descriptor,
					before: after,
					after: changed,
					now: 1500,
				}),
			/PREVIEW_ORDINARY_DIFF_UNAVAILABLE/,
		);
	}
	assert.throws(
		() =>
			verifyPreviewOrdinaryDiffContinuation({
				descriptor: rebound,
				previousDescriptor: descriptor,
				before: after,
				after,
				now: 1500,
			}),
		/PREVIEW_ORDINARY_DIFF_UNAVAILABLE/,
	);
});

test("normal and abort reclaim require the original UID, resourceVersion and creator, and completion gates the next adoption", () => {
	const { descriptor } = fixture();
	for (const mode of ["normal", "abort"]) {
		assert.equal(
			verifyPreviewOrdinaryDiffReclaim({
				descriptor,
				mode,
				readback: {
					uid: sourceUid,
					resourceVersion: "70",
					creator: { run: 42, attempt: 1 },
					complete: true,
				},
			}),
			true,
		);
		assert.equal(
			verifyPreviewOrdinaryDiffReclaim({
				descriptor,
				mode,
				expectedSource: { uid: sourceUid, resourceVersion: "71" },
				readback: {
					uid: sourceUid,
					resourceVersion: "71",
					creator: { run: 42, attempt: 1 },
					complete: true,
				},
			}),
			true,
		);
	}
	assert.throws(
		() =>
			verifyPreviewOrdinaryDiffReclaim({
				descriptor,
				mode: "normal",
				readback: {
					uid: sourceUid,
					resourceVersion: "71",
					creator: { run: 42, attempt: 1 },
					complete: true,
				},
			}),
		/PREVIEW_ORDINARY_DIFF_UNAVAILABLE/,
	);
	assert.throws(
		() =>
			verifyPreviewOrdinaryDiffReclaim({
				descriptor,
				mode: "abort",
				readback: {
					uid: sourceUid,
					resourceVersion: "70",
					creator: { run: 42, attempt: 2 },
					complete: false,
				},
			}),
		/PREVIEW_ORDINARY_DIFF_UNAVAILABLE/,
	);
	assert.throws(
		() => requirePreviewOrdinaryDiffReclaimed({ complete: false }),
		/PREVIEW_ORDINARY_DIFF_UNAVAILABLE/,
	);
	requirePreviewOrdinaryDiffReclaimed({ complete: true });
});

test("descriptor parsing rejects unknown fields and malformed windows", () => {
	const { descriptor } = fixture();
	assert.deepEqual(parsePreviewOrdinaryDiff(descriptor), descriptor);
	assert.throws(
		() => parsePreviewOrdinaryDiff({ ...descriptor, startsAt: 2000 }),
		/PREVIEW_ORDINARY_DIFF_UNAVAILABLE/,
	);
	assert.throws(
		() =>
			parsePreviewOrdinaryDiff({
				...descriptor,
				expiresAt: Date.parse("2026-12-24T13:38:29Z"),
			}),
		/PREVIEW_ORDINARY_DIFF_UNAVAILABLE/,
	);
	assert.throws(
		() => parsePreviewOrdinaryDiff({ ...descriptor, extra: true }),
		/PREVIEW_ORDINARY_DIFF_UNAVAILABLE/,
	);
});

test("p3 admits one ordinary stage after install and keeps the adoption transition separate", (t) => {
	t.mock.timers.enable({ apis: ["Date"], now: p3Deadline - 120_000 });
	const { before, after, descriptor } = fixture();
	const base = {
		schemaVersion: 1,
		slot: "p3",
		version: "11111111-1111-4111-8111-111111111111",
		sourceSha: before.sourceSha,
		namespace: before.namespace,
		installationId: before.installationId,
		namespaceUid: before.namespaceUid,
	};
	const previous = {
		value: { ...base, files: before.files },
		stage: "install",
	};
	const liveDescriptor = {
		...descriptor,
		startsAt: Date.now() - 1000,
		expiresAt: Date.now() + 60_000,
	};
	const ordinary = {
		...base,
		version: "33333333-3333-4333-8333-333333333333",
		files: {
			...after.files,
			"environments/p3/ordinary-diff.json": encode(
				JSON.stringify(liveDescriptor),
			),
		},
	};
	assert.equal(p3PackageStage(ordinary, previous), "ordinary");
	assert.match(
		p3Transition(
			`ordinary/42/${"a".repeat(64)}/${"b".repeat(64)}/${descriptor.diffDigest}`,
			43,
		).ordinaryDigest,
		/^[a-f0-9]{64}$/u,
	);
	assert.throws(
		() =>
			p3Transition(
				`install/42/${"a".repeat(64)}/${"b".repeat(64)}/${descriptor.diffDigest}`,
				43,
			),
		new RegExp(p3SequenceError),
	);
	assert.throws(
		() => p3Transition(`ordinary/42/${"a".repeat(64)}/${"b".repeat(64)}`, 43),
		new RegExp(p3SequenceError),
	);
	const tampered = structuredClone(ordinary);
	tampered.files["environments/p3/ordinary-diff.json"] = encode(
		JSON.stringify({ ...descriptor, diffDigest: "f".repeat(64) }),
	);
	assert.throws(
		() => p3PackageStage(tampered, previous),
		new RegExp(p3SequenceError),
	);
});
