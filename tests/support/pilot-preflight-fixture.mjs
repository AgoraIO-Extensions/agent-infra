import { once } from "node:events";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// Only the pilot fixture uses this private mapping. Never probe and release
// a port for a later child to rebind. The forwarding child owns the listener
// until the CLI terminates it. No address is published before listen succeeds.
export async function listenForward(directory, logical, server) {
	if (!/^35\d{3}$/u.test(logical)) throw new Error("INVALID_FORWARD");
	try {
		server.listen(0, "127.0.0.1");
		await once(server, "listening");
	} catch {
		mark(directory, "bind-failed");
		throw new Error("FORWARD_UNAVAILABLE");
	}
	const address = server.address();
	if (address?.address !== "127.0.0.1") throw new Error("INVALID_FORWARD");
	writeFileSync(
		join(directory, "forward.json"),
		JSON.stringify({ logical, port: address.port }),
		{ flag: "wx", mode: 0o600 },
	);
}

export function forwardUrl(directory, input) {
	const url = new URL(input);
	const { logical, port } = JSON.parse(
		readFileSync(join(directory, "forward.json"), "utf8"),
	);
	if (
		url.protocol !== "http:" ||
		url.hostname !== "127.0.0.1" ||
		url.port !== logical ||
		!/^35\d{3}$/u.test(logical) ||
		url.username ||
		url.password ||
		!Number.isInteger(port) ||
		port < 1 ||
		port > 65535
	)
		throw new Error("INVALID_FORWARD");
	url.port = String(port);
	return url;
}

const stages = new Set([
	"prepare",
	"ready",
	"layout",
	"module",
	"module-recheck",
	"forward",
	"bind-failed",
	"bound",
	"health",
	"turn-probe",
	"events-probe",
	"submit",
	"accepted",
	"events",
	"model-facts",
	"session",
	"terminal",
]);
const cleanup = new Set(["lookup", "delete", "wait"]);

export function mark(directory, stage) {
	const file = cleanup.has(stage) ? "cleanup.stage" : "pilot.stage";
	writeFileSync(join(directory, file), stage, { mode: 0o600 });
}

// The child's output, paths, kubectl payloads and exceptions are private.
// Only fixed observations cross the assertion boundary, including when an
// interrupted child left partial, missing or unreadable records.
export function pilotEvidence(directory, output) {
	function observe(file, project) {
		try {
			return project(readFileSync(join(directory, file), "utf8"));
		} catch {
			return null;
		}
	}
	const count = observe("requests.json", (text) => {
		const { accepted, rejected } = JSON.parse(text);
		return [accepted, rejected].every((n) => Number.isSafeInteger(n) && n >= 0)
			? { accepted, rejected }
			: null;
	});
	const resources = observe("kube.json", (text) => {
		const { resources } = JSON.parse(text);
		return resources &&
			typeof resources === "object" &&
			!Array.isArray(resources)
			? Object.keys(resources).length
			: null;
	});
	const present = (name) => existsSync(join(output, name));
	return {
		stage: observe("pilot.stage", (name) => (stages.has(name) ? name : null)),
		cleanup: observe("cleanup.stage", (name) =>
			cleanup.has(name) ? name : null,
		),
		count,
		resources,
		intent: present("submit-intent.json"),
		candidate: present("template-validation-codex.candidate.json"),
		receipt: present("template-model-validation.receipt.json"),
		capacity: present("runtime-capacity.receipt.json"),
	};
}
