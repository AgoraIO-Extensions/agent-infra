const assert = require("node:assert/strict");
const { appendFileSync, readFileSync } = require("node:fs");
const { join } = require("node:path");

module.exports = function postgres(databaseUrl, options) {
	assert.equal(databaseUrl, "postgres://fixture.invalid/catalog");
	assert.deepEqual(options, { max: 1, connect_timeout: 5, idle_timeout: 2 });
	const fixture = JSON.parse(
		readFileSync(process.env.RECOVERY_FIXTURE, "utf8"),
	);
	const state = JSON.parse(readFileSync(fixture.stateFile, "utf8"));
	const pod = process.env.RECOVERY_POD_NAME;
	const trace = (...events) =>
		appendFileSync(
			join(fixture.root, "publication-reader.log"),
			JSON.stringify([pod, ...events]) + "\n",
		);
	return {
		async begin(mode, transaction) {
			assert.equal(mode, "isolation level repeatable read read only");
			trace("begin", mode);
			let limits = 0;
			return transaction(async (parts, ...params) => {
				const command = parts.join("?").replace(/\s+/gu, " ").trim();
				if (limits === 0) {
					assert.equal(command, "set local statement_timeout = '6s'");
					assert.deepEqual(params, []);
					limits++;
					return [];
				}
				if (limits === 1) {
					assert.equal(command, "set local lock_timeout = '2s'");
					assert.deepEqual(params, []);
					limits++;
					return [];
				}
				assert.match(
					command,
					/^select c\.publication_id as "catalogId", p\.binding->>'validationRef' as "approvedRef" from platform\.template_publications p left join platform\.template_publication_catalog c on c\.template_id = p\.template_id where p\.id = \? and p\.template_id = \?$/u,
				);
				const [id, templateId] = params;
				assert.equal(params.length, 2);
				const row = fixture.records.find(
					({ binding }) =>
						binding.templateId === templateId && binding.publicationId === id,
				);
				trace("read", id, templateId);
				if (!row) return [];
				const catalogId =
					state[id] === "prepared"
						? row.binding.expectedPreviousPublicationId
						: id;
				return [
					{
						approvedRef: row.binding.validationRef,
						catalogId:
							process.env.RECOVERY_DRIFT === "catalog" &&
							pod.endsWith("-2") &&
							templateId === "pi"
								? "wrong-predecessor"
								: catalogId,
					},
				];
			});
		},
		async end(options) {
			assert.deepEqual(options, { timeout: 1 });
			trace("end");
		},
	};
};
