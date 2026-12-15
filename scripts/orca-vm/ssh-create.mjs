import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { isIP } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";

const configFile = "~/.config/agent-infra/orca-ssh.json";
const configKeys = new Set([
	"host",
	"username",
	"port",
	"identityFile",
	"projectRoot",
]);

function absolutePath(value) {
	return (
		typeof value === "string" &&
		value.startsWith("/") &&
		!/[\r\n\0]/.test(value)
	);
}

function readConfig() {
	let config;
	try {
		config = JSON.parse(
			readFileSync(join(homedir(), configFile.slice(2)), "utf8"),
		);
	} catch {
		throw new Error(`Cannot read SSH configuration from ${configFile}`);
	}
	if (
		!config ||
		typeof config !== "object" ||
		Array.isArray(config) ||
		Object.keys(config).some((key) => !configKeys.has(key))
	) {
		throw new Error(`Invalid SSH configuration in ${configFile}`);
	}
	const { host, username, port = 22, identityFile, projectRoot } = config;
	if (
		typeof host !== "string" ||
		!(isIP(host) || /^[a-z0-9][a-z0-9.-]*$/i.test(host))
	) {
		throw new Error("Configure host as a direct SSH IP address or DNS name");
	}
	if (
		typeof username !== "string" ||
		!/^[a-z0-9_][a-z0-9_.-]*$/i.test(username)
	) {
		throw new Error("Configure a valid SSH username");
	}
	if (!Number.isInteger(port) || port < 1 || port > 65535) {
		throw new Error("Configure SSH port as an integer between 1 and 65535");
	}
	if (identityFile !== undefined && !absolutePath(identityFile)) {
		throw new Error("Configure identityFile as an absolute desktop path");
	}
	if (projectRoot !== undefined && !absolutePath(projectRoot)) {
		throw new Error("Configure projectRoot as an absolute remote path");
	}
	return { host, username, port, identityFile, projectRoot };
}

const checkRepo = `set -eu
unset CDPATH
cd -P "\${1:-$HOME/orca/repos/agent-infra}" || exit 21
root=$(pwd -P)
[ "$(git rev-parse --show-toplevel)" = "$root" ] || exit 22
matches_origin() {
  case "\${1%.git}" in
    git@github.com:AgoraIO-Extensions/agent-infra|ssh://git@github.com/AgoraIO-Extensions/agent-infra|https://github.com/AgoraIO-Extensions/agent-infra) return 0 ;;
    *) return 1 ;;
  esac
}
# Preserve blank URL records that command substitution would otherwise strip.
line_end='
.'
fetch_url=$(git remote get-url origin 2>/dev/null && printf '.') || exit 23
matches_origin "\${fetch_url%"$line_end"}" || exit 23
push_urls=$(git remote get-url --push --all origin 2>/dev/null && printf '.') || exit 24
while IFS= read -r push_url; do
  matches_origin "$push_url" || exit 24
done <<PUSH_URLS
\${push_urls%"$line_end"}
PUSH_URLS
printf '%s\\n' "$root"
`;

function createConnection() {
	const { host, username, port, identityFile, projectRoot } = readConfig();
	const sshArgs = [
		"-F",
		"/dev/null",
		"-T",
		"-o",
		"BatchMode=yes",
		"-o",
		"StrictHostKeyChecking=yes",
		"-o",
		"ForwardAgent=no",
		"-o",
		"ConnectTimeout=10",
		"-p",
		String(port),
		"-l",
		username,
	];
	if (identityFile) {
		sshArgs.push("-o", "IdentitiesOnly=yes", "-i", identityFile);
	}
	// OpenSSH sends the final argument through the remote user's shell.
	const quotedRoot = (projectRoot ?? "").replaceAll("'", "'\\''");
	const remote = spawnSync(
		"ssh",
		[...sshArgs, host, `sh -s -- '${quotedRoot}'`],
		{
			input: checkRepo,
			encoding: "utf8",
		},
	);
	const errors = {
		21: "Remote projectRoot does not exist or cannot be opened",
		22: "Remote projectRoot must be the Git checkout root",
		23: "Remote origin fetch URL must resolve to AgoraIO-Extensions/agent-infra on GitHub",
		24: "Remote origin push URLs must all resolve to AgoraIO-Extensions/agent-infra on GitHub",
	};
	if (remote.status !== 0) {
		throw new Error(
			errors[remote.status] ??
				"SSH preflight failed. Check the target, SSH authentication, and the verified host key in known_hosts.",
		);
	}

	const root = remote.stdout.replace(/\n$/, "");
	if (!absolutePath(root)) {
		throw new Error(
			"SSH preflight did not return an absolute projectRoot. Check the remote shell startup output.",
		);
	}
	const target = { label: "agent-infra SSH", host, port, username };
	if (identityFile) {
		Object.assign(target, { identityFile, identitiesOnly: true });
	}
	return {
		schemaVersion: 1,
		connection: { type: "ssh", projectRoot: root, target },
	};
}

try {
	console.log(JSON.stringify(createConnection()));
} catch (error) {
	console.error(`Orca SSH create: ${error.message}`);
	process.exitCode = 1;
}
