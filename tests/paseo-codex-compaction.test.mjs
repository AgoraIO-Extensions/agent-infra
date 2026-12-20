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

const cwd = "/workspace/current";
const command = {
	token: "skill-operation",
	thread,
	skill: {
		name: "connection-result",
		path: "/opt/agent-infra-paseo-skills/connection-result/SKILL.md",
		parameter: "format=bullets",
	},
};
const { name, path, parameter } = command.skill;
const catalogEntry = { name, path, enabled: true };
const selectedInput = [
	{ type: "skill", name, path },
	{ type: "text", text: `$${name} ${parameter}`, text_elements: [] },
];

function skillFixture() {
	const events = [];
	const observer = createCodexCompactionObserver(
		(event) => events.push(event),
		cwd,
	);
	const child = observer.openProcess("execution-process");
	const discovery = observer.openProcess("discovery-process");
	child.sent(request(1, "thread/loaded/list", {}));
	child.received({ id: 1, result: { data: [thread] } });
	observer.arm(command);
	return { child, discovery, events, observer };
}

function catalog(child, rows = [catalogEntry], directory = cwd) {
	child.sent(request(2, "skills/list", { cwds: [directory] }));
	child.received({
		id: 2,
		result: { data: [{ cwd: directory, skills: rows }] },
	});
}

test("accepts the selected Skill only after the exact native request is acknowledged", () => {
	const { child, discovery, events } = skillFixture();
	catalog(child);
	child.sent(
		request(3, "turn/start", { threadId: thread, input: selectedInput }),
	);
	child.received(turnEvent("turn/completed", previous, "completed"));
	discovery.received({ id: 3, result: { turn: { id: previous } } });
	assert.deepEqual(
		events.map(({ type }) => type),
		["armed"],
	);
	child.received({
		id: 3,
		result: { turn: { id: turn, status: "inProgress" } },
	});
	assert.deepEqual(events[1], {
		type: "skill-accepted",
		token: command.token,
		process: "execution-process",
		thread,
		turn,
	});
	assert.equal(events.length, 2);
	child.received(turnEvent("turn/completed", previous, "completed"));
	discovery.received(turnEvent("turn/completed", turn, "completed"));
	assert.equal(events.length, 2);
	child.received(turnEvent("turn/completed", turn, "interrupted"));
	assert.deepEqual(events[2], {
		type: "skill-terminal",
		token: command.token,
		process: "execution-process",
		thread,
		turn,
		status: "interrupted",
	});
});

for (const [reason, change] of [
	["missing catalog", ({ child }) => ({ child })],
	[
		"missing Skill",
		({ child }) => {
			catalog(child, []);
			return { child };
		},
	],
	[
		"same name even with the approved path first",
		({ child }) => {
			catalog(child, [
				catalogEntry,
				{ ...catalogEntry, path: "/workspace/fake/SKILL.md" },
			]);
			return { child };
		},
	],
	[
		"disabled Skill",
		({ child }) => {
			catalog(child, [{ ...catalogEntry, enabled: false }]);
			return { child };
		},
	],
	[
		"foreign catalog",
		({ child }) => {
			catalog(child, [catalogEntry], "/workspace/foreign");
			return { child };
		},
	],
	[
		"wrong native process",
		({ child, discovery }) => {
			catalog(child);
			return { child: discovery };
		},
	],
	[
		"wrong thread",
		({ child }) => {
			catalog(child);
			return { child, threadId: "other-thread" };
		},
	],
	[
		"text-only fallback",
		({ child }) => {
			catalog(child);
			return { child, input: selectedInput.slice(1) };
		},
	],
	[
		"wrong path",
		({ child }) => {
			catalog(child);
			return {
				child,
				input: [
					{ ...selectedInput[0], path: "/workspace/fake/SKILL.md" },
					selectedInput[1],
				],
			};
		},
	],
	[
		"wrong parameter",
		({ child }) => {
			catalog(child);
			return {
				child,
				input: [
					selectedInput[0],
					{ ...selectedInput[1], text: `$${name} format=brief` },
				],
			};
		},
	],
]) {
	test(`refuses the native Skill request before write (${reason})`, () => {
		const fixture = skillFixture();
		const { child, threadId = thread, input = selectedInput } = change(fixture);
		assert.throws(
			() => child.sent(request(3, "turn/start", { threadId, input })),
			/SKILL_UNPROVEN/,
		);
		assert.equal(fixture.events.at(-1).type, "unproven");
	});
}

test("a native Skill request without an explicit permit cannot reach the App Server", () => {
	const { observer, child } = skillFixture();
	observer.disarm(command.token);
	assert.throws(
		() =>
			child.sent(
				request(3, "turn/start", { threadId: thread, input: selectedInput }),
			),
		/SKILL_UNPROVEN/,
	);
});

test("revocation while Paseo is resolving a Skill also blocks a late text fallback", () => {
	const { observer, child, events } = skillFixture();
	child.sent(request(2, "skills/list", { cwds: [cwd] }));
	observer.disarm(command.token);
	assert.throws(
		() =>
			child.sent(
				request(3, "turn/start", {
					threadId: thread,
					input: selectedInput.slice(1),
				}),
			),
		/SKILL_UNPROVEN/,
	);
	assert.deepEqual(
		events.map(({ type }) => type),
		["armed", "unproven"],
	);
});

test("a sent Skill lease without the original ACK cannot be reused or accepted", () => {
	const { observer, events, child } = skillFixture();
	catalog(child);
	child.sent(
		request(3, "turn/start", { threadId: thread, input: selectedInput }),
	);
	child.received(turnEvent("turn/started", turn, "inProgress"));
	observer.disarm(command.token);
	child.received({ id: 3, result: { turn: { id: turn } } });
	observer.arm(command);
	assert.deepEqual(
		events.map(({ type }) => type),
		["armed", "unproven", "unavailable"],
	);
});

test("a rejected or late replacement catalog cannot authorize the selected Skill", () => {
	const { child, events } = skillFixture();
	catalog(child);
	child.sent(request(4, "skills/list", { cwds: [cwd] }));
	child.received({
		id: 2,
		result: { data: [{ cwd, skills: [catalogEntry] }] },
	});
	child.received({ id: 4, error: { code: -32000 } });
	assert.throws(
		() =>
			child.sent(
				request(3, "turn/start", { threadId: thread, input: selectedInput }),
			),
		/SKILL_UNPROVEN/,
	);
	assert.equal(events.at(-1).type, "unproven");
});

test("a second native start or oversized write cannot bypass the armed selection", () => {
	for (const repeat of [true, false]) {
		const { child, events } = skillFixture();
		catalog(child);
		child.sent(
			request(3, "turn/start", { threadId: thread, input: selectedInput }),
		);
		assert.throws(() => {
			if (repeat)
				child.sent(
					request(4, "turn/start", { threadId: thread, input: selectedInput }),
				);
			else child.oversizedWrite();
		}, /SKILL_UNPROVEN/);
		assert.deepEqual(
			events.map(({ type }) => type),
			["armed", "unproven"],
		);
	}
});

test("projects only the approved native Skill on the original App Server directory request", () => {
	for (const [rows, expected] of [
		[[catalogEntry], true],
		[[{ ...catalogEntry, path: "/workspace/substituted/SKILL.md" }], false],
		[[{ ...catalogEntry, pluginId: "unapproved-plugin" }], false],
		[[catalogEntry, catalogEntry], false],
	]) {
		const events = [];
		const observer = createCodexCompactionObserver(
			(event) => events.push(event),
			cwd,
		);
		const bound = observer.openProcess("original");
		bound.sent({ id: 1, method: "thread/loaded/list", params: {} });
		bound.received({ id: 1, result: { data: [thread] } });
		const source = { name: catalogEntry.name, path: catalogEntry.path };
		const ticket = { token: "catalog-selection", thread, source };
		observer.watch(ticket);
		const unrelated = observer.openProcess("unrelated");
		catalog(unrelated);
		assert.deepEqual(
			events.map(({ type }) => type),
			["armed"],
		);
		catalog(bound, rows);
		assert.deepEqual(events[1], {
			type: "skill-catalog",
			token: ticket.token,
			confirmed: expected,
		});
		observer.disarm(ticket.token);
		assert.doesNotThrow(() =>
			bound.sent({
				id: 3,
				method: "turn/start",
				params: {
					threadId: thread,
					input: [{ type: "text", text: "ordinary message" }],
				},
			}),
		);
	}
});
