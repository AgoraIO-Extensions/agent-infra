const assert = require("node:assert/strict");
const fs = require("node:fs");
const { join, dirname } = require("node:path");
const { pathToFileURL } = require("node:url");

async function sampleMountedInventory({
	program,
	request,
	data,
	directory,
	drift,
}) {
	const projectedDirectory = "/var/run/agent-infra/deployment";
	const storeModule =
		"/app/node_modules/@agent-infra/platform-store/package.json";
	fs.mkdirSync(directory, { recursive: true });
	for (const [file, bytes] of Object.entries(data))
		fs.writeFileSync(join(directory, file), Buffer.from(bytes, "base64"));
	fs.writeFileSync(
		join(directory, "deployment.mjs"),
		`
		export function readPlatformSessionReserveDeploymentV1() {
			return { sourceSha: ${JSON.stringify(request.context.sourceSha)} };
		}
	`,
	);
	fs.writeFileSync(
		join(directory, "session-demand-images-fixture.mjs"),
		`
		export function projectSessionDemandImagesV1() { return { rows: [] }; }
		export function projectWorkspaceSnapshotDemandImagesV1() { throw new Error("Unexpected snapshot"); }
	`,
	);
	process.env.PLATFORM_WORKER_DEPLOYMENT_MODULE = pathToFileURL(
		join(directory, "deployment.mjs"),
	).href;
	process.env.PLATFORM_WORKER_NAMESPACE = request.context.namespace;

	let stage;
	const projection = {
		// Kubelet bookkeeping is also visible in the directory listing.
		readdirSync: (file) =>
			file === projectedDirectory
				? ["..data", ...Object.keys(data)]
				: fs.readdirSync(file),
		readFileSync: (file) => {
			if (dirname(file) !== projectedDirectory) return fs.readFileSync(file);
			const name = file.slice(projectedDirectory.length + 1);
			if (name === "oidc.json" && stage === drift)
				return Buffer.from("drifted fixture bytes");
			assert.ok(Object.hasOwn(data, name), file);
			return Buffer.from(data[name], "base64");
		},
		realpathSync: (file) => {
			assert.equal(file, storeModule);
			return file;
		},
	};

	const closed = [];
	const close = (name) => async () => {
		closed.push(name);
	};
	const store = {
		PostgresAgentManagementQueryV1: class {
			close = close("management");
			async listAgents() {
				return { items: [], nextAfterId: null };
			}
		},
		PostgresAgentConfigurationQueryV1: class {
			close = close("configuration");
		},
		openPostgresWorkloadStateReaderV1: () => ({ close: close("state") }),
		openPostgresSessionSandboxImageReaderV1: () => ({
			async read() {
				return { items: [], enumerationComplete: true };
			},
			close: close("session"),
		}),
		openPostgresWorkspaceSnapshotMaterializationReaderV1: () => ({
			close: close("snapshot"),
		}),
	};
	const load = (name) => {
		switch (name) {
			case "node:fs":
				return projection;
			case "node:module":
				return {
					createRequire(file) {
						assert.equal(file, storeModule);
						return (dependency) => {
							assert.equal(dependency, "postgres");
							return () => ({
								begin(mode, query) {
									assert.equal(
										mode,
										"isolation level repeatable read read only",
									);
									return query(async () => []);
								},
								end: close("postgres"),
							});
						};
					},
				};
			case "@agent-infra/platform-store":
				return store;
			case "node:crypto":
			case "node:path":
			case "node:url":
				return require(name);
			default:
				assert.ok(
					program.externals.includes(name) && !name.startsWith("node:"),
					name,
				);
				return {};
		}
	};
	const module = { exports: {} };
	new Function("require", "module", "exports", program.code)(
		load,
		module,
		module.exports,
	);
	const result = module.exports.readNormalInventory(
		request,
		undefined,
		(value) => {
			stage = value;
		},
	);
	const readers = [
		"configuration",
		"management",
		"postgres",
		"session",
		"snapshot",
		"state",
	];
	if (drift) {
		await assert.rejects(result, {
			message: "CACHE_NORMAL_ENUMERATION_UNAVAILABLE",
		});
		assert.equal(stage, drift);
		assert.deepEqual(
			closed.sort(),
			drift === "CONFIGURATION_FILES" ? [] : readers,
		);
		return { stage };
	}
	const normal = await result;
	assert.equal(stage, "RESULT");
	assert.deepEqual(closed.sort(), readers);
	return { normal };
}

module.exports = { sampleMountedInventory };
