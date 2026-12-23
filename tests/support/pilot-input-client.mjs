// Isolated process boundary for both CLIs. No upstream connection or credentials.
import assert from "node:assert/strict";
import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pilotOidcUser } from "../../deploy/ack/pilot-input.ts";
import { namespace, who } from "./pilot-input-fixture.mjs";

const [command, ...argv] = process.argv.slice(2);
const { HOME: root, SCENARIO: scenario } = process.env;
const trace = (step) => appendFileSync(join(root, "trace"), `${step}\n`);
const print = (value) =>
	process.stdout.write(
		typeof value === "string" ? value : JSON.stringify(value),
	);
const installing = argv.includes("--request-timeout=30s");
const args = argv.slice(installing ? (argv.includes("--server") ? 7 : 3) : 2);
const selected = args.join(" ");
if (command === "helm") {
	trace(`helm ${argv[0]}`);
	process.exit(1);
}
assert.equal(command, "kubectl");
if (selected === "config view --minify -o json") {
	print({
		apiVersion: "v1",
		kind: "Config",
		"current-context": "fixture",
		contexts: [
			{ name: "fixture", context: { cluster: "local", user: "local" } },
		],
		clusters: [
			{ name: "local", cluster: { server: "https://api.fixture.invalid" } },
		],
		users: [{ name: "local", user: {} }],
	});
} else if (selected === "auth whoami -o json") {
	print(
		who(
			installing
				? scenario === "identity"
					? "other"
					: "installer"
				: pilotOidcUser,
		),
	);
} else if (selected === "get namespace kube-system -o jsonpath={.metadata.uid}")
	print("cluster");
else if (selected === "get namespace agent-infra -o json") print(namespace);
else if (
	!installing &&
	selected.startsWith(
		"get secret production-deployer -n agent-infra-deployer -o jsonpath=",
	)
) {
	assert.doesNotMatch(selected, /pilot-/);
	const source = JSON.parse(readFileSync(join(root, "shared"), "utf8"));
	const fields = args.at(-1).slice("jsonpath=".length).split('{"\\n"}');
	print(
		fields
			.map((field) =>
				field
					.slice(2, -1)
					.split(/(?<!\\)\./)
					.reduce(
						(current, key) => current[key.replaceAll("\\.", ".")],
						source,
					),
			)
			.join("\n"),
	);
} else {
	trace("forbidden");
	throw new Error("synthetic-private");
}
