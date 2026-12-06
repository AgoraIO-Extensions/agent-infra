import { execFile as run } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, it } from "vitest";

const execFile = promisify(run);
const root = fileURLToPath(new URL("../../../", import.meta.url));

function runCliTest(
	selection: string,
	timeout: number,
	env: NodeJS.ProcessEnv,
) {
	return execFile(
		process.execPath,
		[
			"--test",
			"--test-reporter=tap",
			`--test-name-pattern=${selection}`,
			"tests/production-deploy.test.mjs",
		],
		{ cwd: root, env, timeout, encoding: "utf8" },
	);
}

function requireCliPass(stdout: string, title: string) {
	// With no matching subtest, Node can count the file itself as a pass.
	const lines = stdout.split(/\r?\n/u);
	const required = [
		`ok 1 - ${title}`,
		"# tests 1",
		"# pass 1",
		"# fail 0",
		"# cancelled 0",
		"# skipped 0",
		"# todo 0",
	];
	if (!required.every((line) => lines.includes(line)))
		throw new Error(
			`Expected one passing CLI test named "${title}".\n${stdout.slice(-4000)}`,
		);
}

it("requires the selected Node TAP subtest to pass", async () => {
	const title =
		"forward publication is a fixed deploy purpose mutually exclusive with all other inputs";
	const matched = await runCliTest(title, 10_000, process.env);
	requireCliPass(matched.stdout, title);

	const absent = "an intentionally unmatched forward CLI test";
	const unmatched = await runCliTest(absent, 10_000, process.env);
	expect(() => requireCliPass(unmatched.stdout, absent)).toThrow(
		/Expected one passing CLI test/u,
	);

	const skippedTitle =
		"the protected forward CLI runs the approved synthetic stage with an unconfirmed original outbox";
	// Exercise the guard against an actual Node skip result.
	const skipped = await runCliTest(skippedTitle, 10_000, {
		...process.env,
		FORWARD_INTEGRATION: "0",
	});
	expect(() => requireCliPass(skipped.stdout, skippedTitle)).toThrow(
		/Expected one passing CLI test/u,
	);
}, 35_000);

// Each isolated case has its own test budget in production-deploy.test.mjs.
// Leave time for the Node test runner to report the result and exit.
for (const [scenario, timeout] of [
	["through signed API and real Store", 690_000],
	["with an unconfirmed original outbox", 510_000],
	["with divergent post-write readbacks", 510_000],
	["with a processing original target", 510_000],
] as const) {
	it(
		`runs the protected forward production CLI ${scenario}`,
		async () => {
			const selection = `approved synthetic stage ${scenario}`;
			const { stdout } = await runCliTest(selection, timeout, {
				...process.env,
				FORWARD_INTEGRATION: "1",
			}).catch((error: unknown) => {
				if (!(error instanceof Error)) throw error;
				const failure = error as Error & {
					code?: string | number;
					signal?: string;
					killed?: boolean;
					stdout?: string;
					stderr?: string;
				};
				throw new Error(
					[
						`CLI ${scenario} failed (exit ${failure.code ?? "none"}, signal ${failure.signal ?? "none"}, killed ${failure.killed ?? false}, process limit ${timeout}ms)`,
						failure.stdout?.slice(-7000),
						failure.stderr?.slice(-4000),
						failure.message.split("\n", 1)[0],
					]
						.filter(Boolean)
						.join("\n"),
				);
			});
			requireCliPass(stdout, `the protected forward CLI runs the ${selection}`);
		},
		timeout + 10_000,
	);
}
