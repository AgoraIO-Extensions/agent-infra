import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";

const viewer = fileURLToPath(
	new URL("../deploy/ack/accept-viewer.sh", import.meta.url),
);

// Bash substitutions record only operation names. No external Kubernetes, decoder or viewer is run.
const commands = String.raw`
note() { printf '%s\n' "$1" >>"$TRACE"; }
sleep() {
  case "$CASE:$1" in
    *:.25|interrupt:*|terminate:*|vanished:*) /bin/sleep .01;;
  esac
  return 0
}
kill() {
  if [[ $1 != -0 ]]; then note cleanup; fi
  builtin kill "$@"
}
record_forward_prelaunch() {
  if [[ $BASH_SUBSHELL == 0 && $1 == kubectl*'port-forward --address 127.0.0.1'* ]]; then
    local target=$work/forward
    if [[ -f $target && ! -s $target && $(ls -ld -- "$target" 2>/dev/null) == -rw-------* ]]; then
      note private-file-before-launch
    else
      note missing-file-before-launch
    fi
  fi
}
if [[ $CASE == startup-race ]]; then
  # Observe the parent before it starts the background command or any of its redirections.
  trap 'record_forward_prelaunch "$BASH_COMMAND"' DEBUG
fi
kubectl() {
  if [[ $# -lt 5 || $1 != --kubeconfig || $2 != "$SYNTHETIC_CONFIG" ]]; then note wrong-identity; return 1; fi
  shift 2
  local deadline=none
  if [[ $1 == --request-timeout=12s ]]; then deadline=bounded; shift; fi
  if [[ $1 != -n || $2 != agent-infra-accept-123-4 ]]; then note wrong-target; return 1; fi
  shift 2
  case "$*" in
    "get secret viewer-owner -o jsonpath={.data.password}")
      [[ $deadline == bounded ]] || { note wrong-timeout; return 1; }
      note material
      printf '%s\n' SYNTHETIC_PRIVATE_STDERR >&2
      case "$CASE" in
        unavailable) return 1;;
        empty) return 0;;
        malformed) printf 'synthetic-not-base64'; return 0;;
        failed-nonempty) printf '%s' "$SYNTHETIC_ENCODED"; return 1;;
        retry)
          if [[ ! -f $TRACE.ready ]]; then
            : >"$TRACE.ready"
            printf 'stale-synthetic-output'
            return 1
          fi;;
      esac
      printf '%s' "$SYNTHETIC_ENCODED"
      ;;
    "port-forward --address 127.0.0.1 pod/owner :7900")
      [[ $deadline == none ]] || { note wrong-timeout; return 1; }
      note local
      printf '%s\n' SYNTHETIC_PRIVATE_STDERR >&2
      case "$CASE" in
        dead) return 1;;
        bad-bind) printf '%s\n' 'Forwarding from 0.0.0.0:1234 -> 7900';;
        mixed-bind) printf '%s\n' 'Forwarding from 127.0.0.1:1234 -> 7900' 'Forwarding from 0.0.0.0:1234 -> 7900';;
        bad-port) printf '%s\n' 'Forwarding from 127.0.0.1:65536 -> 7900';;
        timeout) :;;
        *) printf '%s\n' 'Forwarding from 127.0.0.1:1234 -> 7900';;
      esac
      # The test releases the synthetic process on normal close or when the script handles the signal.
      trap 'exit 0' TERM
      for ((i=0; i<600; i++)); do
        [[ $CASE != vanished || ! -e $TRACE.opened ]] || return 1
        /bin/sleep .01
      done
      return 1
      ;;
    "get secret/viewer-owner --ignore-not-found -o name")
      [[ $deadline == bounded ]] || { note wrong-timeout; return 1; }
      case "$CASE" in
        interrupt|terminate|vanished)
          if [[ ! -f $TRACE.opened ]]; then : >"$TRACE.opened"; note waiting; fi
          printf '%s' secret/viewer-owner
          ;;
        close-retry)
          if [[ ! -f $TRACE.closed ]]; then
            : >"$TRACE.closed"
            note close-query-failed
            return 1
          fi
          note closed
          ;;
        *) note closed;;
      esac
      ;;
    *) note unexpected; return 1;;
  esac
}
node() {
  if [[ $# != 2 || $1 != -e ]]; then note password-in-arguments; return 1; fi
  local input
  input=$(cat)
  note decode
  printf '%s\n' SYNTHETIC_PRIVATE_STDERR >&2
  [[ $input == "$SYNTHETIC_ENCODED" ]] || return 1
  printf '%s' "$SYNTHETIC_PASSWORD"
}
open() {
  [[ $# == 1 && $1 == 'http://127.0.0.1:1234/vnc.html?autoconnect=1&resize=scale' ]] ||
    { note invalid-url; return 1; }
  note open
  printf '%s\n' SYNTHETIC_PRIVATE_STDERR >&2
  [[ $CASE != open-fails ]]
}
xdg-open() { note unexpected; return 1; }
`;

const pseudoTerminal = `
import base64, errno, json, os, pty, signal, subprocess, sys, tempfile, time
from pathlib import Path

script, mode, args, mocks = sys.argv[1], sys.argv[2], json.loads(sys.argv[3]), sys.argv[4]
with tempfile.TemporaryDirectory(prefix="ack-viewer-") as temporary:
    root = Path(temporary)
    (root / "tmp").mkdir()
    (root / "mocks.bash").write_text(mocks)
    trace = root / "trace"
    trace.touch()
    password = "QvYxAs9k"
    encoded = base64.b64encode(password.encode()).decode()
    env = dict(
        PATH="/usr/bin:/bin", HOME=temporary, TMPDIR=str(root / "tmp"), CASE=mode,
        TRACE=str(trace), BASH_ENV=str(root / "mocks.bash"),
        SYNTHETIC_CONFIG=str(root / "absent"), AGENT_INFRA_KUBECONFIG=str(root / "absent"),
        SYNTHETIC_ENCODED=encoded, SYNTHETIC_PASSWORD=password,
    )
    master, slave = pty.openpty()
    stdin = subprocess.DEVNULL if mode == "tty" else slave
    stdout = subprocess.PIPE if mode == "tty-out" else slave
    arguments = ["/bin/bash"] + (["-x"] if mode == "trace" else []) + [script, *args]
    child = subprocess.Popen(arguments, stdin=stdin, stdout=stdout, stderr=subprocess.PIPE, env=env)
    try:
        if mode in ("interrupt", "terminate"):
            deadline = time.monotonic() + 4
            while "waiting" not in trace.read_text().splitlines() and child.poll() is None and time.monotonic() < deadline:
                time.sleep(.01)
            if "waiting" not in trace.read_text().splitlines():
                raise RuntimeError("synthetic viewer never reached the attended phase: " + trace.read_text())
            child.send_signal(signal.SIGINT if mode == "interrupt" else signal.SIGTERM)
        redirected, errors = child.communicate(timeout=10)
        output = redirected or b""
        os.set_blocking(master, False)
        while True:
            try:
                chunk = os.read(master, 4096)
                if not chunk:
                    break
                output += chunk
            except BlockingIOError:
                break
            except OSError as failure:
                if failure.errno != errno.EIO:
                    raise
                break
        decoded = output.decode()
        diagnostics = errors.decode()
        # Return only booleans about the synthetic terminal contents.
        print(json.dumps({
            "status": child.returncode, "calls": trace.read_text().splitlines(),
            "privateDirectoryRemoved": not list((root / "tmp").iterdir()),
            "passwordInTerminal": password in decoded,
            "safeDiagnostics": all(text not in diagnostics for text in (password, encoded, "SYNTHETIC_PRIVATE_STDERR")),
            "safeOutput": all(text not in decoded for text in (encoded, "SYNTHETIC_PRIVATE_STDERR")),
        }))
    finally:
        os.close(master)
        os.close(slave)
        if child.poll() is None:
            child.terminate()
            child.wait(timeout=5)
`;

const defaultArgs = ["123", "4", "owner"];
const success = ["material", "decode", "local", "open", "closed", "cleanup"];
const queries = Array.from({ length: 300 }, () => "material");
const cases = [
	["good", defaultArgs, 0, success, true],
	[
		"startup-race",
		defaultArgs,
		0,
		[
			"material",
			"decode",
			"private-file-before-launch",
			"local",
			"open",
			"closed",
			"cleanup",
		],
		true,
	],
	["tty", defaultArgs, 2, [], false],
	["tty-out", defaultArgs, 2, [], false],
	["run", ["0", "4", "owner"], 2, [], false],
	["attempt", ["123", "04", "owner"], 2, [], false],
	["other", ["123", "4", "other"], 2, [], false],
	["extra", ["123", "4", "owner", "extra"], 2, [], false],
	["missing", [], 2, [], false],
	["unavailable", defaultArgs, 1, queries, false],
	["empty", defaultArgs, 1, queries, false],
	["failed-nonempty", defaultArgs, 1, queries, false],
	["retry", defaultArgs, 0, ["material", ...success], true],
	["malformed", defaultArgs, 1, ["material", "decode"], false],
	["dead", defaultArgs, 1, ["material", "decode", "local", "cleanup"], false],
	[
		"bad-bind",
		defaultArgs,
		1,
		["material", "decode", "local", "cleanup"],
		false,
	],
	[
		"mixed-bind",
		defaultArgs,
		1,
		["material", "decode", "local", "cleanup"],
		false,
	],
	[
		"bad-port",
		defaultArgs,
		1,
		["material", "decode", "local", "cleanup"],
		false,
	],
	[
		"timeout",
		defaultArgs,
		1,
		["material", "decode", "local", "cleanup"],
		false,
	],
	[
		"open-fails",
		defaultArgs,
		1,
		["material", "decode", "local", "open", "cleanup"],
		true,
	],
	[
		"close-retry",
		defaultArgs,
		0,
		[
			"material",
			"decode",
			"local",
			"open",
			"close-query-failed",
			"closed",
			"cleanup",
		],
		true,
	],
	[
		"vanished",
		defaultArgs,
		1,
		["material", "decode", "local", "open", "waiting", "cleanup"],
		true,
	],
	["trace", defaultArgs, 0, success, true],
	[
		"interrupt",
		defaultArgs,
		130,
		["material", "decode", "local", "open", "waiting", "cleanup"],
		true,
	],
	[
		"terminate",
		defaultArgs,
		143,
		["material", "decode", "local", "open", "waiting", "cleanup"],
		true,
	],
];
for (const [mode, args, status, calls, passwordInTerminal] of cases) {
	test(`attended viewer ${mode} stays in the Owner and workstation boundary`, () => {
		const result = JSON.parse(
			execFileSync(
				"python3",
				["-c", pseudoTerminal, viewer, mode, JSON.stringify(args), commands],
				{
					encoding: "utf8",
					timeout: 17_000,
				},
			),
		);
		assert.deepEqual(result, {
			status,
			calls,
			privateDirectoryRemoved: true,
			passwordInTerminal,
			safeDiagnostics: true,
			safeOutput: true,
		});
	});
}
