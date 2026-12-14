import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { parse } from "yaml";

const dockerfiles = new Map([
	["web", "apps/web/Dockerfile"],
	["platform-api", "apps/platform-api/Dockerfile"],
	["platform-worker", "apps/platform-worker/Dockerfile"],
	["custom-agent-base", "deploy/images/custom-agent-base/Dockerfile"],
]);

const digestPattern = /@sha256:[a-f0-9]{64}$/;

test("Platform Worker typecheck builds dist-backed workspace dependencies through Turbo", async () => {
	const manifest = JSON.parse(
		await readFile("apps/platform-worker/package.json", "utf8"),
	);
	const turbo = JSON.parse(await readFile("turbo.json", "utf8"));

	assert.equal(manifest.scripts["check-types"], "tsc --noEmit");
	assert.deepEqual(
		turbo.tasks["check-types"].dependsOn,
		["^build", "^check-types"],
		"typechecks must build workspace dependencies before reading their dist exports",
	);
});

test("deployment image Dockerfiles use the available Alpine OpenSSL revision", async () => {
	const paths = [
		"apps/agents-anywhere-adapter/Dockerfile",
		"apps/enterprise-directory-sync/Dockerfile",
		"apps/platform-api/Dockerfile",
		"apps/platform-worker/Dockerfile",
		"deploy/images/custom-agent-base/Dockerfile",
	];

	for (const path of paths) {
		const dockerfile = await readFile(path, "utf8");
		assert.doesNotMatch(
			dockerfile,
			/lib(?:crypto|ssl)3=3\.5\.9-r1/,
			`${path} must not use the unavailable Alpine 3.5.9-r1 OpenSSL packages`,
		);
		assert.match(
			dockerfile,
			/libcrypto3=3\.5\.10-r0/,
			`${path} must pin libcrypto3 to the available Alpine revision`,
		);
		assert.match(
			dockerfile,
			/libssl3=3\.5\.10-r0/,
			`${path} must pin libssl3 to the available Alpine revision`,
		);
	}
});

test("deployment images pin every base image by digest", async () => {
	for (const [service, path] of dockerfiles) {
		const dockerfile = await readFile(path, "utf8");
		const images = [...dockerfile.matchAll(/^FROM\s+(\S+)/gm)].map(
			(match) => match[1],
		);

		assert.ok(images.length > 0, `${service} must declare a base image`);
		for (const image of images) {
			assert.match(
				image,
				digestPattern,
				`${service} must pin ${image} by digest`,
			);
		}
	}
});

test("deployment images select an explicit non-root runtime user", async () => {
	const expectedUsers = new Map([
		["web", "nginx"],
		["platform-api", "node"],
		["platform-worker", "node"],
		["custom-agent-base", "node"],
	]);

	for (const [service, path] of dockerfiles) {
		const dockerfile = await readFile(path, "utf8");
		const runtimeStage = dockerfile.slice(
			dockerfile.lastIndexOf("\nFROM ") + 1,
		);
		assert.match(
			runtimeStage,
			new RegExp(`^USER ${expectedUsers.get(service)}$`, "m"),
			`${service} must select its non-root runtime user in the final stage`,
		);
	}
});

test("Runtime Host image exposes a numeric non-root user to Kubernetes", async () => {
	const dockerfile = await readFile(
		"apps/agent-runtime-host/Dockerfile",
		"utf8",
	);
	const runtimeStage = dockerfile.slice(
		dockerfile.indexOf(
			"\nFROM node:24-bookworm-slim",
			dockerfile.indexOf("\nFROM node:24-bookworm-slim") + 1,
		),
		dockerfile.indexOf(
			"\n# Test tools and source stay outside",
			dockerfile.indexOf("\nFROM node:24-bookworm-slim") + 1,
		),
	);
	assert.match(runtimeStage, /^USER 1000:1000$/m);
});

test("Node runtime images contain only production deployment artifacts", async () => {
	const deployCommands = new Map([
		[
			"platform-api",
			"pnpm --config.inject-workspace-packages=true --filter @agent-infra/platform-api deploy --prod /prod/platform-api",
		],
		[
			"platform-worker",
			"pnpm --config.inject-workspace-packages=true --filter @agent-infra/platform-worker deploy --prod /prod/platform-worker",
		],
	]);
	for (const service of ["platform-api", "platform-worker"]) {
		const path = dockerfiles.get(service);
		const dockerfile = await readFile(path, "utf8");
		const manifest = JSON.parse(
			await readFile(`apps/${service}/package.json`, "utf8"),
		);
		const runtimeStage = dockerfile.slice(
			dockerfile.lastIndexOf("\nFROM ") + 1,
		);

		assert.equal(manifest.main, "dist/index.mjs");
		assert.deepEqual(manifest.files, ["dist"]);
		assert.ok(
			dockerfile.includes(deployCommands.get(service)),
			`${service} must prepare a production-only deployment`,
		);
		const deploymentCopy = `COPY --from=builder --chown=node:node /prod/${service}/ ./`;
		assert.ok(runtimeStage.split("\n").includes(deploymentCopy));
		assert.doesNotMatch(runtimeStage, /^COPY \. \.$/m);
		if (service === "platform-worker") {
			assert.deepEqual(runtimeStage.match(/^COPY .+$/gm), [
				"COPY --from=builder --chown=node:node /prod/platform-worker-dependencies/ ./",
				deploymentCopy,
			]);
			const builderInstructions = dockerfile
				.slice(0, dockerfile.lastIndexOf("\nFROM "))
				.replace(/\\\n[ \t]*/g, "")
				.split("\n");
			assert.ok(
				builderInstructions.includes(
					[
						"RUN cp -R /prod/platform-worker /prod/platform-worker-normalized",
						"&& rm -r /prod/platform-worker",
						"&& mv /prod/platform-worker-normalized /prod/platform-worker",
						"&& node scripts/split-pnpm-deployment.mjs /prod/platform-worker /prod/platform-worker-dependencies",
					].join(" "),
				),
				"the Worker must move package directories in the RUN that creates them",
			);
			assert.match(runtimeStage, /'libssl3=3\.5\.10-r0' tar \\$/m);
			assert.match(runtimeStage, /^ENV NODE_ENV=production$/m);
			assert.match(runtimeStage, /^WORKDIR \/app$/m);
			assert.match(runtimeStage, /^CMD \["node", "dist\/index\.mjs"\]$/m);
		}
	}
});

test("injected Platform runtime images discard compile-time metadata", async () => {
	for (const service of [
		"platform-api",
		"platform-worker",
		"agent-runtime-host",
	]) {
		const dockerfile = await readFile(`apps/${service}/Dockerfile`, "utf8");
		assert.match(
			dockerfile,
			new RegExp(`find /prod/${service} -type f .+ -delete`),
			`${service} must remove TypeScript declarations from its runtime deployment`,
		);
		for (const path of [
			`/prod/${service}/pnpm-lock.yaml`,
			`/prod/${service}/pnpm-workspace.yaml`,
			`/prod/${service}/node_modules/.package-map.json`,
		]) {
			assert.ok(
				dockerfile.includes(path),
				`${service} must remove ${path} from its runtime deployment`,
			);
		}
	}
});

test("Agents Anywhere adapter deployment discards compile-time metadata", async () => {
	const dockerfile = await readFile(
		"apps/agents-anywhere-adapter/Dockerfile",
		"utf8",
	);
	assert.match(
		dockerfile,
		/find \/prod\/adapter -type f .+ -delete/,
		"agents-anywhere-adapter must remove TypeScript declarations from its runtime deployment",
	);
	for (const path of [
		"/prod/adapter/pnpm-lock.yaml",
		"/prod/adapter/pnpm-workspace.yaml",
		"/prod/adapter/node_modules/.modules.yaml",
		"/prod/adapter/node_modules/.package-map.json",
		"/prod/adapter/node_modules/.pnpm-workspace-state-v1.json",
	]) {
		assert.ok(
			dockerfile.includes(path),
			`agents-anywhere-adapter must remove ${path} from its runtime deployment`,
		);
	}
	assert.match(
		dockerfile,
		/\/prod\/adapter-normalized/,
		"agents-anywhere-adapter must normalize the copied deployment tree",
	);
});

test("RuntimeHost layers its normalized deployment after the full builder checks", async () => {
	const dockerfile = await readFile(
		"apps/agent-runtime-host/Dockerfile",
		"utf8",
	);
	const stages = dockerfile.split(/(?=^FROM )/m);
	const builder = stages.find((stage) => /^FROM .+ AS builder$/m.test(stage));
	const split = stages.find((stage) =>
		stage.startsWith("FROM builder AS runtime-deployment\n"),
	);
	const runtime = stages.find((stage) => /^FROM .+ AS runtime$/m.test(stage));
	assert.ok(
		builder && split && runtime,
		"builder, runtime-deployment and runtime stages are required",
	);
	assert.doesNotMatch(builder, /split-pnpm-deployment/);
	for (const native of ["Claude", "Pi", "OpenCode"]) {
		assert.match(
			builder,
			new RegExp(
				`^RUN cd /prod/agent-runtime-host && .*verify${native}Installation`,
				"m",
			),
		);
	}
	assert.match(dockerfile, /^FROM builder AS installed-skill-test$/m);
	assert.ok(
		split
			.replace(/\\\n[ \t]*/g, "")
			.split("\n")
			.includes(
				"RUN cp -a /prod/agent-runtime-host /prod/agent-runtime-host-app " +
					"&& node scripts/split-pnpm-deployment.mjs /prod/agent-runtime-host-app /prod/agent-runtime-host-dependencies",
			),
		"RuntimeHost must move package directories in the RUN that creates them",
	);
	const copies = [
		"COPY --from=runtime-deployment --chown=node:node /prod/agent-runtime-host-dependencies/ ./",
		"COPY --from=runtime-deployment --chown=node:node /prod/agent-runtime-host-app/ ./",
	];
	assert.deepEqual(dockerfile.match(/^COPY .* \/prod\/.*$/gm), copies);
	assert.ok(runtime.includes(`${copies.join("\n")}\nRUN printf`));
	assert.match(
		runtime,
		/runtimeRequire\.resolve\("playwright-core\/package\.json"\)/,
	);
});

test("RuntimeHost image normalizes post-install global directory timestamps", async () => {
	const dockerfile = await readFile(
		"apps/agent-runtime-host/Dockerfile",
		"utf8",
	);
	const runtimeStage =
		/^FROM .* AS runtime\n([\s\S]*?)(?=^FROM |$(?![\s\S]))/m.exec(
			dockerfile,
		)?.[1];
	assert.ok(runtimeStage, "RuntimeHost production stage is missing");
	assert.match(runtimeStage, /^ARG SOURCE_DATE_EPOCH=0$/m);
	const normalizers = runtimeStage.match(
		/utimesSync\("\/usr\/local", epoch, epoch\)/g,
	);
	assert.ok(
		normalizers && normalizers.length >= 2,
		"RuntimeHost must normalize /usr/local in the producing layer and at the final boundary",
	);
});

test("Compose runs every deployment image with a read-only root filesystem", async () => {
	const compose = parse(await readFile("docker-compose.yml", "utf8"));

	for (const service of dockerfiles.keys()) {
		assert.equal(
			compose.services[service]?.read_only,
			true,
			`${service} must set read_only: true`,
		);
	}

	assert.ok(
		compose.services.web.tmpfs.some((mount) => mount.startsWith("/tmp:")),
		"web must declare an explicit writable tmpfs for nginx runtime files",
	);
	assert.deepEqual(compose.services.web.healthcheck.test, [
		"CMD",
		"wget",
		"-q",
		"--spider",
		"http://127.0.0.1:8080/",
	]);
});

test("Compose keeps the configured RuntimeHost out of the default application", async () => {
	const compose = parse(await readFile("docker-compose.yml", "utf8"));
	const rootManifest = JSON.parse(await readFile("package.json", "utf8"));

	assert.deepEqual(compose.services["agent-runtime-host"].profiles, [
		"runtime",
	]);
	assert.match(
		rootManifest.scripts["docker:build"],
		/docker compose --profile runtime build$/,
	);
});
