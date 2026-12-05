import { execFile as run } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { it } from "vitest";

const execFile = promisify(run);

it("runs the protected forward production CLI against its isolated publication API and Store", async () => {
	const root = fileURLToPath(new URL("../../../", import.meta.url));
	await execFile(
		process.execPath,
		[
			"--test",
			"--test-name-pattern=approved synthetic stage",
			"tests/production-deploy.test.mjs",
		],
		{
			cwd: root,
			env: { ...process.env, FORWARD_INTEGRATION: "1" },
			timeout: 540_000,
		},
	);
}, 550_000);
