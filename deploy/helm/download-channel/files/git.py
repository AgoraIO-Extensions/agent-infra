{{- $advanced := ne .version "gitV1" -}}
{{- $restore := eq .version "gitV3" -}}
#!/usr/bin/python3 -I
"""{{ .Values.client.runner.clientAlias }} CI. Keep the first Git operation direct. Route one failed PR checkout read via {{ .Values.client.runner.egressAlias }}."""
import os
import sys

GIT = "/usr/bin/git"
REPO = "{{ .Values.client.runner.repository }}"
BASE = "https://github.com/" + REPO
PROXY = "{{ include "channel.service" . }}"
NOTE = b"{{ .Values.client.runner.clientAlias }} CI: direct Git transfer stalled; retrying this checkout read once via {{ .Values.client.runner.egressAlias }} CONNECT\n"


{{ if $advanced }}ARTIFACT_ARGS = ["-c", "fetch.negotiationAlgorithm=noop", "fetch", "--quiet", "--no-tags",
                 "--no-write-fetch-head", "--no-recurse-submodules", "--filter=blob:none", "--stdin", "origin"]


def in_scope(env):
    return (env.get("GITHUB_ACTIONS") == "true"
            and env.get("GITHUB_EVENT_NAME") == "pull_request"
            and env.get("GITHUB_SERVER_URL") == "https://github.com"
            and env.get("GITHUB_REPOSITORY") == REPO
            and not env.get("GIT_SSL_NO_VERIFY")
            and not any(env.get(k) for k in ("https_proxy", "HTTPS_PROXY", "all_proxy", "ALL_PROXY")))


def artifact_download(args, env):
    # compatibility.mjs prepares specific missing merge-base blobs after checkout.
    return (args == ARTIFACT_ARGS and in_scope(env)
            and env.get("GITHUB_JOB") == "{{ .Values.client.runner.artifactJob }}"
            and not env.get("GITHUB_ACTION_REPOSITORY"))


def eligible(args, env):
    if not (in_scope(env) and env.get("GITHUB_ACTION_REPOSITORY", "") in ("", "actions/checkout")
            and "(github-actions-checkout)" in env.get("GIT_HTTP_USER_AGENT", "")):
{{ else }}def eligible(args, env):
    # Bind to the checkout action, not a build step, a global Git setting or a CI job name.
    if not (env.get("GITHUB_ACTIONS") == "true"
            and env.get("GITHUB_EVENT_NAME") == "pull_request"
            and env.get("GITHUB_SERVER_URL") == "https://github.com"
            and env.get("GITHUB_REPOSITORY") == REPO
            and env.get("GITHUB_ACTION_REPOSITORY", "") in ("", "actions/checkout")
            and "(github-actions-checkout)" in env.get("GIT_HTTP_USER_AGENT", "")
            and not env.get("GIT_SSL_NO_VERIFY")
            and not any(env.get(k) for k in ("https_proxy", "HTTPS_PROXY", "all_proxy", "ALL_PROXY"))):
{{ end }}        return False
    import re
    if args[:6] == ["-c", "protocol.version=2", "fetch", "--no-tags", "--prune", "--no-recurse-submodules"]:
        rest = args[6:]
        if "origin" not in rest:
            return False
        i = rest.index("origin")
        return (all(flag in ("--progress", "--filter=blob:none", "--depth=1", "--unshallow") for flag in rest[:i])
                and bool(rest[i+1:])
                and all(re.fullmatch(r"\+?(?:refs/[A-Za-z0-9_/.*-]+|[0-9a-f]{40})(?::refs/[A-Za-z0-9_/.*-]+)?", x)
                        for x in rest[i+1:]))
    # checkout of a partial clone can fetch missing blobs, outside the action's fetch retry.
    return (len(args) == 4 and args[:3] == ["checkout", "--progress", "--force"]
            and bool(re.fullmatch(r"(?:refs/remotes/pull/[0-9]+/(?:merge|head)|[0-9a-f]{40})", args[3])))


def expected_origin():
    import subprocess
    try:
        p = subprocess.run([GIT, "config", "--local", "--get-regexp", "^remote\\.origin\\.url$",
                            "^https://github\\.com/{{ .Values.client.runner.repository }}(\\.git)?/?$"],
                           stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                           stderr=subprocess.DEVNULL, timeout=3, check=False)
    except (OSError, subprocess.TimeoutExpired):
        return None
    if p.returncode == 0:
        for url in (BASE, BASE + ".git"):
            if p.stdout in (("remote.origin.url " + url + "\n").encode(),
                            ("remote.origin.url " + url + "/\n").encode()):
                return url
    return None


def direct(args, sink{{if $advanced}}, via=False{{end}}):
    import re
    import subprocess
    # Retain no raw diagnostic, URL or header on disk. Preserve normal Git stderr live.
    transient = re.compile(rb"operation too slow|operation timed out|failed to connect to github\.com port 443|connection reset by peer|rpc failed; curl (?:18|28|52|55|56|92)\b", re.I)
    deny = re.compile(rb"certificate.{0,60}(?:fail|error|problem|invalid|expired|revoked|untrusted|mismatch|not ok)|self[- ]signed certificate|unable to get local issuer|(?:ssl|tls) verification failed|authentication failed|permission denied|repository not found|couldn.t find remote ref|not our ref|rate limit|returned error: [45]\d\d|http(?:/\S+)? [45]\d\d\b|index\.lock|bad object|reference is not a tree|signature verification|could not read username", re.I)
{{ if $restore }}    # Only this checkout's one-use route may fail back on a refused CI bridge.
    lost_bridge = re.compile(rb"failed to connect to " + re.escape(PROXY.split("/")[2].split(":")[0].encode())
                             + rb" port {{ .Values.servicePort }}(?=[\s:])", re.I)
{{ end }}    slow = blocked = False
    tail = b""
    # The runner's 1 kB/s default lets a stalled transfer dribble past two minutes.
    # Tighten the direct leg only. Keep deliberate caller overrides, and leave {{ .Values.client.runner.egressAlias }} untouched.
    child = os.environ.copy()
    if {{if $advanced}}not via and {{end}}(child.get("GIT_HTTP_LOW_SPEED_LIMIT"), child.get("GIT_HTTP_LOW_SPEED_TIME")) == ("1000", "30"):
        child.update(GIT_HTTP_LOW_SPEED_LIMIT="131072", GIT_HTTP_LOW_SPEED_TIME="20")
    with subprocess.Popen([GIT, *args], stderr=subprocess.PIPE, env=child) as proc:
        while True:
            data = proc.stderr.read1(16384)
            if not data:
                break
            sink.write(data)
            sink.flush()
            block = tail + data
            slow |= bool(transient.search(block)){{if $restore}} or (via and bool(lost_bridge.search(block))){{end}}
            blocked |= bool(deny.search(block))
            tail = block[-160:]
        code = proc.wait()
    return code, code == 128 and slow and not blocked


{{ if $advanced }}def through(origin):
    return ["-c", "http." + origin + ".proxy=" + PROXY,
            "-c", "http." + origin + ".sslVerify=true"]


def handoff(origin, remember=False):
    # Empty, one-use hint under the ephemeral runner temp directory. No repository writes.
    # A fresh checkout, another action or another job must first try a direct connection.
    import hashlib
    import stat
    import time
    env = os.environ
    folder = env.get("RUNNER_TEMP", "")
    scope = [env.get(k, "") for k in ("GITHUB_RUN_ID", "GITHUB_RUN_ATTEMPT", "GITHUB_JOB", "GITHUB_ACTION")]
    if not origin or not os.path.isabs(folder) or not all(scope):
        return False
    try:
        scope.extend((os.getcwd(), origin))
        key = hashlib.sha256("\0".join(scope).encode()).hexdigest()
        path = os.path.join(folder, "{{ .Values.client.runner.hintPrefix }}" + key)
        if remember:
            os.mkdir(path, 0o700)
            return True
        info = os.lstat(path)
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.geteuid():
            return False
        os.rmdir(path)
        return 0 <= time.time() - info.st_mtime <= 120
    except OSError:
        return False


def main(args):
    if artifact_download(args, os.environ):
        origin = expected_origin()
        if origin:
            # Post-checkout object download. Pass stdin through untouched; never replay a stream.
            os.execv(GIT, [GIT, *through(origin), *args])
    if not eligible(args, os.environ):
        os.execv(GIT, [GIT, *args])
    origin = expected_origin()
    if not origin:
        os.execv(GIT, [GIT, *args])
    follow = args[0] == "checkout" and handoff(origin)
    if follow:
        sys.stderr.buffer.write(b"{{ .Values.client.runner.clientAlias }} CI: reusing the recovered {{ .Values.client.runner.egressAlias }} route for this checkout's blobs\n")
        sys.stderr.buffer.flush()
    code, retry = direct((through(origin) if follow else []) + args, sys.stderr.buffer, follow)
    if retry:
        if follow:
            sys.stderr.buffer.write(b"{{ .Values.client.runner.clientAlias }} CI: {{ .Values.client.runner.egressAlias }} transfer failed; retrying this checkout once directly\n")
            sys.stderr.buffer.flush()
            os.execv(GIT, [GIT, *args])
        sys.stderr.buffer.write(NOTE)
        sys.stderr.buffer.flush()
        if "--filter=blob:none" in args:
            import subprocess
            code = subprocess.call([GIT, *through(origin), *args])
            if code == 0:
                handoff(origin, remember=True)
        else:
            os.execv(GIT, [GIT, *through(origin), *args])
{{ else }}def main(args):
    if not eligible(args, os.environ):
        os.execv(GIT, [GIT, *args])
    code, retry = direct(args, sys.stderr.buffer)
    if retry:
        origin = expected_origin()
        if origin:
            # Forward only the pinned repository over end-to-end HTTPS. No global proxy or persisted state.
            sys.stderr.buffer.write(NOTE)
            sys.stderr.buffer.flush()
            os.execv(GIT, [GIT, "-c", "http." + origin + ".proxy=" + PROXY,
                           "-c", "http." + origin + ".sslVerify=true", *args])
{{ end }}    return code if code >= 0 else 128 - code


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
