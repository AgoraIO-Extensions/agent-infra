import assert from "node:assert/strict";
import test from "node:test";

import {
	filesForShard,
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
