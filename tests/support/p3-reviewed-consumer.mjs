import assert from "node:assert/strict";
import child from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import { join } from "node:path";
import { compareMeasurementTrials } from "../../deploy/ack/preview-initial-trial.ts";
import { readReviewedP3Scope } from "../../deploy/ack/preview-p3-scope.ts";
import { provideReviewedMeasurement } from "../../deploy/ack/preview-reviewed-measurement.ts";
import { historyFixture } from "./p3-executor-history.mjs";
import {
	interruptedFile,
	measurementFile,
	mockMeasurementCheckout,
	overlapFixture,
	reservedMeasurement,
	takeoverFixture,
} from "./p3-reviewed-scope.mjs";

// Called with --import by a fresh CLI process, never using the supplier's
// in-memory assembly or its two writing callbacks. fd 3 carries only the
// simulated control-plane state back to the test.
{
	assert.equal(typeof compareMeasurementTrials, "function");
	const configuration = process.argv[1].endsWith(
		"/preview-configuration-package.ts",
	);
	const { state, files, source, material, readers, lose, now } = JSON.parse(
		fs.readFileSync(0, "utf8"),
	);
	const {
		clusterUid,
		namespaceUid,
		installationId,
		configurationVersion,
		materialVersion,
	} = state.taken.binding;
	const options = {
		clusterUid,
		namespaceUid,
		installationId,
		configurationVersion,
		materialVersion,
	};
	const original = reservedMeasurement(options);
	const f =
		state.reviewId ===
		readReviewedP3Scope(
			original.get,
			original.executorSha,
			"probe",
			original.now,
		).reviewId
			? original
			: state.issuer.previousTrialSha256 === state.issuer.trialSha256
				? overlapFixture(options)
				: takeoverFixture(options);
	f.reads.length = 0;
	const temp = fs.mkdtempSync(join(process.env.HOME, "reader-"));
	const git = historyFixture(temp, f, { standalone: true });
	const read = fs.readFileSync;
	const prior = new URL("../../" + interruptedFile, import.meta.url);
	const extra = new URL("../../" + measurementFile, import.meta.url);
	const previous = new URL(
		"../../.github/p3-remaining-6045.json",
		import.meta.url,
	);
	mockMeasurementCheckout(undefined, f.bytes, f.interrupted.bytes);
	fs.readFileSync = (file, ...args) => {
		if (file?.href === previous.href) return f.previous.bytes;
		if (file?.href === prior.href) return f.interrupted.bytes;
		if (file?.href === extra.href) return f.bytes;
		return read(file, ...args);
	};
	Date.now = () => now;
	const writes = [];
	let current = configuration ? source : material;
	let readBack = 0;
	process.on("exit", () =>
		fs.writeFileSync(3, JSON.stringify({ current, writes, readBack })),
	);
	child.execFileSync = (bin, args, options) => {
		if (bin === "git") return git.run(args, options);
		if (bin === "/usr/bin/curl") {
			const route = args.at(-1).split("/agent-infra/")[1];
			return (
				JSON.stringify(f.get(route)) + "\n200 core 60 " + (60 - f.reads.length)
			);
		}
		assert.equal(bin, "kubectl");
		assert.equal(args[1], process.env.AGENT_INFRA_KUBECONFIG);
		const [verb, kind, name] = args.slice(3);
		if (verb === "replace") {
			const next = JSON.parse(options.input);
			assert.equal(next.metadata.name, current.metadata.name);
			assert.equal(next.metadata.uid, current.metadata.uid);
			assert.equal(
				next.metadata.resourceVersion,
				current.metadata.resourceVersion,
			);
			assert.equal(writes.length, 0);
			writes.push(next.metadata.name);
			next.metadata.resourceVersion = String(
				Number(current.metadata.resourceVersion) + 1,
			);
			current = next;
			if (lose === next.metadata.name) throw Error("lost response");
			return "secret/" + next.metadata.name;
		}
		assert.equal(verb, "get");
		if (kind === "namespace")
			return name === "kube-system" ? clusterUid : namespaceUid;
		if (kind !== "secret") {
			assert(Object.hasOwn(readers, kind));
			return JSON.stringify(readers[kind]);
		}
		if (!configuration && name === "p3-input-source")
			return JSON.stringify(source);
		assert.equal(name, current.metadata.name);
		if (writes.length) readBack++;
		return JSON.stringify(current);
	};
	// The post-install reader uses the account's home instead of $HOME.
	// Keep its negative lookup inside this isolated installer too.
	os.userInfo = () => ({ homedir: process.env.HOME });
	syncBuiltinESMExports();
	provideReviewedMeasurement({
		installer: {
			originals: () => files,
			current: ({ executorSha, reviewId, action }) => ({
				executorSha,
				reviewId,
				action,
				...state.current,
			}),
		},
		publisher: (review) => ({ ...review, ...state.publisher }),
		issuer: (review) => ({ ...review, ...state.issuer }),
		supplier: {
			lookup: (operation) => {
				assert.equal(operation, state.taken.binding.operation);
				return state.taken;
			},
			retained: ({ operation, ...request }) => {
				assert.equal(operation, state.taken.binding.operation);
				assert.equal(request.reviewId, state.reviewId);
				assert.equal(
					request.action,
					configuration ? "configuration" : "materials",
				);
				return { ...request, ...state.retained };
			},
		},
	});
}
