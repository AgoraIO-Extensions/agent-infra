import { execFile as run } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { it } from "vitest";

const execFile = promisify(run);
const root = fileURLToPath(new URL("../../../", import.meta.url));

// Each isolated case has its own test budget in production-deploy.test.mjs.
// Leave time for the Node test runner to report the result and exit.
for (const [scenario, timeout] of [
	["through signed API and real Store", 690_000],
	["with an unconfirmed original outbox", 510_000],
] as const) {
	it(
		`runs the protected forward production CLI ${scenario}`,
		async () => {
			const { stdout } = await execFile(
				process.execPath,
				[
					"--test",
					"--test-reporter=tap",
					`--test-name-pattern=approved synthetic stage ${scenario}`,
					"tests/production-deploy.test.mjs",
				],
				{
					cwd: root,
					env: { ...process.env, FORWARD_INTEGRATION: "1" },
					timeout,
					encoding: "utf8",
				},
			).catch((error: unknown) => {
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
			if (!/^# pass 1$/mu.test(stdout))
				throw new Error(
					`Expected one passing CLI test.\n${stdout.slice(-4000)}`,
				);
		},
		timeout + 10_000,
	);
}
