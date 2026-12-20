#!/usr/bin/env bash
# Run from an attended deployment workstation with its existing Kubernetes identity.
set +x
set +a
set -euo pipefail
umask 077

if [[ $# != 3 || ! $1 =~ ^[1-9][0-9]{0,19}$ || ! $2 =~ ^[1-9][0-9]{0,4}$ || $3 != owner || ! -t 0 || ! -t 1 ]]; then
  echo 'Usage from a workstation terminal: accept-viewer.sh <run-id> <attempt> owner' >&2
  exit 2
fi
kc=(kubectl --kubeconfig "${AGENT_INFRA_KUBECONFIG:?set AGENT_INFRA_KUBECONFIG on the deployment workstation}" --request-timeout=12s)
namespace=agent-infra-accept-$1-$2
forward=
work=
# shellcheck disable=SC2329
cleanup() {
  if [[ -n $forward ]]; then
    kill "$forward" 2>/dev/null || true
    wait "$forward" 2>/dev/null || true
  fi
  if [[ -n $work ]]; then rm -rf -- "$work"; fi
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

echo 'Waiting for the owner employee desktop.'
unset encoded password
for ((i=0; i<300; i++)); do
  if encoded=$("${kc[@]}" -n "$namespace" get secret viewer-owner -o jsonpath='{.data.password}' 2>/dev/null) &&
    [[ -n $encoded ]]; then
    break
  fi
  encoded=
  sleep 2
done
if [[ -z $encoded ]]; then
  echo 'The employee desktop did not become available.' >&2
  exit 1
fi

# Keep the password in memory and pass it through standard input.
if ! password=$(printf '%s' "$encoded" | node -e '
  const encoded = require("node:fs").readFileSync(0, "utf8");
  const decoded = Buffer.from(encoded, "base64");
  const password = decoded.toString("utf8");
  if (decoded.toString("base64") !== encoded || !/^[A-Za-z0-9+/]{8}$/.test(password)) process.exit(1);
  process.stdout.write(password);
' 2>/dev/null) || [[ -z $password ]]; then
  echo 'The employee desktop password could not be read.' >&2
  exit 1
fi
unset encoded

work=$(mktemp -d)
# The parent can poll before the background shell opens its redirection.
: >"$work/forward"
kubectl --kubeconfig "$AGENT_INFRA_KUBECONFIG" -n "$namespace" port-forward --address 127.0.0.1 pod/owner :7900 >"$work/forward" 2>/dev/null &
forward=$!
forwarding='^Forwarding from 127[.]0[.]0[.]1:([1-9][0-9]{0,4}) -> 7900$'
port=
for ((i=0; i<120; i++)); do
  kill -0 "$forward" 2>/dev/null || { echo 'Workstation forwarding failed.' >&2; exit 1; }
  notice=$(sed -n '/^Forwarding from /p' "$work/forward")
  if [[ -n $notice ]]; then
    if [[ $notice =~ $forwarding ]] && (( BASH_REMATCH[1] <= 65535 )); then
      port=${BASH_REMATCH[1]}
      break
    fi
    echo 'Workstation forwarding did not announce a single local endpoint.' >&2
    exit 1
  fi
  sleep .25
done
[[ -n $port ]] || { echo 'Workstation forwarding timed out.' >&2; exit 1; }
kill -0 "$forward" 2>/dev/null || { echo 'Workstation forwarding failed.' >&2; exit 1; }

url="http://127.0.0.1:$port/vnc.html?autoconnect=1&resize=scale"
printf 'Open %s\nDesktop password: %s\n' "$url" "$password"
unset password
if command -v open >/dev/null; then
  open "$url" >/dev/null 2>&1 || { echo 'The local viewer could not open.' >&2; exit 1; }
elif command -v xdg-open >/dev/null; then
  xdg-open "$url" >/dev/null 2>&1 || { echo 'The local viewer could not open.' >&2; exit 1; }
fi

# Keep the tunnel only while the Owner is completing interactive login.
while kill -0 "$forward" 2>/dev/null; do
  if state=$("${kc[@]}" -n "$namespace" get secret/viewer-owner --ignore-not-found -o name 2>/dev/null) && [[ -z $state ]]; then
    exit 0
  fi
  sleep 2
done
echo 'Workstation forwarding closed before the employee desktop cleared.' >&2
exit 1
