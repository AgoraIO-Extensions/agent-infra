import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// Matches the private chart's generate-material.mjs and the two pre-upgrade jobs.
const stores = [
	{ source: "platform", database: "agent_infra_platform", history: "platform_migrations.history",
		hook: "agent-infra-platform-migration", variable: "PLATFORM_DATABASE_URL" },
	{ source: "enterprise-directory", database: "agent_infra_directory", history: "enterprise_directory_migrations.history",
		hook: "agent-infra-directory-migration", variable: "DIRECTORY_MIGRATION_DATABASE_URL" },
];

type Variable = { name: string; valueFrom?: { secretKeyRef?: { name: string; key: string } } };
type Resource = {
	kind: string; metadata: { name: string; annotations?: Record<string, string> }; data?: Record<string, string>;
	spec?: { template?: { spec?: { containers: { name: string; env?: Variable[] }[] } } };
};

// A pre-upgrade hook sees the *previous* Secret. Backing up the local database
// only protects the migration if both revisions actually point to it.
export function pilotMigrationTargets(resources: Resource[], namespace: string) {
	return stores.map(({ hook, variable, database }) => {
		const job = resources.find(doc => doc.kind === "Job" && doc.metadata.name === hook);
		const container = job?.spec?.template?.spec?.containers.find(item => item.name === "migrate");
		const ref = container?.env?.find(item => item.name === variable)?.valueFrom?.secretKeyRef;
		assert(job?.metadata.annotations?.["helm.sh/hook"]?.split(",").includes("pre-upgrade") &&
			ref?.name && ref.key === "url", "PILOT_MIGRATION_TARGET_INVALID");
		const check = (input?: string) => {
			assert(input, "PILOT_MIGRATION_TARGET_INVALID");
			const url = new URL(Buffer.from(input, "base64").toString("utf8"));
			assert(url.protocol === "postgresql:" && url.host === `agent-infra-postgres.${namespace}.svc.cluster.local:5432` &&
				url.pathname === "/" + database && !url.search && !url.hash, "PILOT_MIGRATION_TARGET_INVALID");
		};
		check(resources.find(doc => doc.kind === "Secret" && doc.metadata.name === ref.name)?.data?.url);
		return (kubectl: (args: string[]) => string) =>
			check(kubectl(["get", "secret", ref.name, "-o", "jsonpath={.data.url}"]));
	});
}

const historyQuery = `
export PGPASSWORD="$POSTGRES_PASSWORD"
query() { psql -XqAt -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$db" -c "$1"; }
db=$1
exists=$(query "SELECT to_regclass('$2') IS NOT NULL")
case "$exists" in
  f) echo '[]' ;;
  t) query "SELECT coalesce(json_agg(created_at), '[]') FROM $2" ;;
  *) exit 1 ;;
esac`;

const backup = `
umask 077
export PGPASSWORD="$POSTGRES_PASSWORD"
dir="$PGDATA/pilot-backups"
mkdir -p "$dir"
file="$dir/$2"
test ! -e "$file"
pg_dump --format=custom -U "$POSTGRES_USER" -d "$1" -f "$file.partial"
pg_restore --exit-on-error --file=/dev/null "$file.partial"
mv "$file.partial" "$file"`;

// The database Pod already has matching PostgreSQL clients, local authentication
// and a persistent volume. Neither the credentials nor the dump cross the API.
export function backupPilotMigrations(app: string, attempt: string, kubectl: (args: string[]) => string) {
	assert(/^[1-9]\d*-[1-9]\d*$/u.test(attempt), "PILOT_ATTEMPT_INVALID");
	const exec = (script: string, db: string, arg: string) =>
		kubectl(["exec", "agent-infra-postgres-0", "-c", "postgres", "--", "sh", "-ceu", script, "--", db, arg]);
	for (const {source, database, history} of stores) {
		const { entries } = JSON.parse(readFileSync(join(app, "migrations", source, "meta", "_journal.json"), "utf8"));
		assert(Array.isArray(entries) && entries.length && entries.every(row => Number.isSafeInteger(row.when)), "PILOT_JOURNAL_INVALID");
		const applied = JSON.parse(exec(historyQuery, database, history));
		assert(Array.isArray(applied) && applied.every(Number.isSafeInteger), "PILOT_HISTORY_INVALID");
		// Platform supports filling historical gaps. A high-water mark alone would miss them.
		const seen = new Set(applied);
		if (entries.some(row => !seen.has(row.when))) {
			const file = `${database}-${attempt}.dump`;
			exec(backup, database, file);
			console.info(`Backed up ${source} to the PostgreSQL PVC at $PGDATA/pilot-backups/${file}`);
		}
	}
}
