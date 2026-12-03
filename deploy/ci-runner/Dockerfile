# CI runner for the ECI pool (scale set ack-eci in the deployment repository's agent-infra/runners).
# The upstream runner plus Node.js 24 in the tool cache: actions/setup-node finds it there instead of
# downloading it across the unreliable link from ECI to github.com. It is CI infrastructure, not a
# deployment image, so it lives outside deploy/images and is built by .github/workflows/ci-runner-image.yml.
# ghcr.io/actions/actions-runner:2.338.2, linux/amd64 manifest.
FROM ghcr.io/actions/actions-runner:2.338.2@sha256:4037925f16bd0626196684aff1853dabd242675c82efe08f0a2d376694738d19

# Checksum of node-v24.23.0-linux-x64.tar.gz from https://nodejs.org/dist/v24.23.0/SHASUMS256.txt
# (the runner image has gzip but no xz).
ARG NODE_VERSION=24.23.0
ARG NODE_SHA256=87245483164e626bcc267117435d5642609c53df37a26cc51d9545cc9956b49a
ENV RUNNER_TOOL_CACHE=/opt/hostedtoolcache

USER root
# The tool cache layout of @actions/tool-cache: <tool>/<version>/<arch> and a <arch>.complete marker.
RUN set -eu; \
    target="$RUNNER_TOOL_CACHE/node/$NODE_VERSION/x64"; \
    archive=/tmp/node.tar.gz; \
    curl -fsSL --retry 5 --retry-all-errors -o "$archive" \
      "https://nodejs.org/dist/v$NODE_VERSION/node-v$NODE_VERSION-linux-x64.tar.gz"; \
    echo "$NODE_SHA256  $archive" | sha256sum -c -; \
    mkdir -p "$target"; \
    tar -xzf "$archive" -C "$target" --strip-components=1; \
    rm "$archive"; \
    touch "$target.complete"; \
    chown -R runner:runner "$RUNNER_TOOL_CACHE"
USER runner

LABEL org.opencontainers.image.source="https://github.com/AgoraIO-Extensions/agent-infra"
