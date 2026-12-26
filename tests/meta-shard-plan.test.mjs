import assert from "node:assert/strict";
import test from "node:test";

import {
	filesForShard,
	listMetaFiles,
	metaCommands,
	metaTestGroups,
} from "../scripts/run-meta-tests.mjs";

test("meta test shards partition both test groups without overlap", () => {
	for (const group of metaTestGroups) {
		const shards = [1, 2, 3].map((index) =>
			filesForShard(group.files, { index, total: 3 }),
		);
		assert.deepEqual(
			shards.flat().toSorted(),
			group.files.toSorted(),
			`${group.name} shard union must contain every test file exactly once`,
		);
		assert.equal(
			new Set(shards.flat()).size,
			group.files.length,
			`${group.name} shards must not overlap`,
		);
	}
});

test("meta test shards forward the same Node option to both commands", () => {
	const commands = metaCommands(["--", "--test-shard=2/3"]);
	assert.equal(commands.length, 2);
	for (const command of commands) {
		assert.equal(command.args.includes("--"), false);
		assert.equal(command.args.includes("--test-shard=2/3"), true);
		assert.equal(
			command.args.indexOf("--test-shard=2/3") < command.args.length - 1,
			true,
		);
	}
});

test("each JavaScript shard runs one production deploy entry", () => {
	const entries = [1, 2, 3].map(
		(index) => `tests/production-deploy-${index}.test.mjs`,
	);
	const actual = [1, 2, 3].map((index) => {
		const args = ["--", `--test-shard=${index}/3`];
		const listed = listMetaFiles(args);
		for (const command of metaCommands(args)) {
			const files = command.args.slice(command.args.indexOf(args[1]) + 1);
			assert.deepEqual(
				files,
				metaTestGroups.find((g) => g.name === command.name).files,
			);
			assert.deepEqual(
				files.toSorted().filter((_, i) => i % 3 === index - 1),
				listed[command.name],
			);
		}
		const selected = listed.javascript.filter((file) => entries.includes(file));
		assert.equal(selected.length, 1);
		return selected[0];
	});
	assert.deepEqual(actual.toSorted(), entries);
});
