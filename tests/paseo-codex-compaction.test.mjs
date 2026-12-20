import assert from "node:assert/strict";
import { test } from "node:test";
import { createCodexCompactionObserver } from "../deploy/runtime/paseo/stdio/codex-compaction.mts";

const thread = "native-thread";
const turn = "native-turn-current";
const previous = "native-turn-previous";
const item = "native-compaction";

function request(id, method, params) {
	return { id, method, params };
}

function turnEvent(method, id, status) {
	return { method, params: { threadId: thread, turn: { id, status } } };
}

function itemEvent(method, id = item) {
	return {
		method,
		params: {
			threadId: thread,
			turnId: turn,
			item: { type: "contextCompaction", id },
		},
	};
}

function fixture(mode = "cold") {
	const events = [];
	const observer = createCodexCompactionObserver((event) => events.push(event));
	const child = observer.openProcess("execution-process");
	const discovery = observer.openProcess("discovery-process");
	if (mode === "cold") {
		child.sent(request(1, "thread/resume", { threadId: thread }));
		child.received({ id: 1, result: { thread: { id: thread, turns: [] } } });
	} else {
		child.sent(request(1, "thread/loaded/list", {}));
		child.received({ id: 1, result: { data: [thread] } });
	}
	child.sent(request(2, "turn/start", { threadId: thread }));
	child.received({
		id: 2,
		result: { turn: { id: previous, status: "inProgress" } },
	});
	child.received(turnEvent("turn/started", previous, "inProgress"));
	child.received(turnEvent("turn/completed", previous, "completed"));
	observer.arm({ token: "operation-token", thread });
	child.sent(request(3, "thread/compact/start", { threadId: thread }));
	return { child, discovery, events, observer };
}

for (const mode of ["hot", "cold"]) {
	for (const status of ["completed", "failed", "interrupted"]) {
		test(`proves the original compaction once despite a late previous terminal (${mode}, ${status})`, () => {
			const { child, discovery, events } = fixture(mode);
			child.received({ id: 3, result: {} });
			assert.deepEqual(
				events.map(({ type }) => type),
				["armed"],
			);
			child.received(turnEvent("turn/started", turn, "inProgress"));
			discovery.received(itemEvent("item/started"));
			assert.deepEqual(
				events.map(({ type }) => type),
				["armed"],
			);
			child.received(itemEvent("item/started"));
			assert.deepEqual(events.at(-1), {
				type: "bound",
				token: "operation-token",
				process: "execution-process",
				thread,
				turn,
				item,
			});
			child.received(itemEvent("item/completed"));
			child.received(turnEvent("turn/completed", previous, "completed"));
			discovery.received(turnEvent("turn/completed", turn, "completed"));
			assert.deepEqual(
				events.map(({ type }) => type),
				["armed", "bound"],
			);
			child.received(turnEvent("turn/completed", turn, status));
			assert.equal(events.at(-1).status, status);
			assert.equal(events.at(-1).turn, turn);
			assert.equal(events.at(-1).item, item);
		});
	}
}

for (const evidence of [
	"no ACK",
	"no item completion",
	"wrong item",
	"disconnected",
]) {
	test(`rejects compaction without original evidence (${evidence})`, () => {
		const { child, events } = fixture();
		child.received(turnEvent("turn/started", turn, "inProgress"));
		child.received(itemEvent("item/started"));
		if (evidence !== "no ACK") child.received({ id: 3, result: {} });
		if (evidence === "wrong item")
			child.received(itemEvent("item/completed", "wrong-item"));
		if (evidence === "disconnected") child.close();
		child.received(turnEvent("turn/completed", turn, "completed"));
		assert.equal(events.at(-1).type, "unproven");
		assert(!events.some(({ status }) => status === "completed"));
	});
}
