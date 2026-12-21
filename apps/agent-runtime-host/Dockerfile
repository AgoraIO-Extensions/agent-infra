FROM ghcr.io/getpaseo/paseo:0.17.4@sha256:b39a2edc3eac6f1777617535fe6f685be7326f9a24b370da6db24b35c57462cb AS paseo

FROM node:24-bookworm-slim@sha256:d6aa754f16b3197301076f047b5def2f02ea1dbbc2ca920407d46d7ec7f87b20 AS builder
ARG TARGETARCH
# #3217：ripgrep 供 OpenCode 与 Pi 的原生搜索工具在本地使用，不在运行时下载。
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl unzip util-linux procps ripgrep \
	&& rm -rf /var/lib/apt/lists/* /var/log/* \
	&& npm install --global npm@11.19.1 \
	&& npm install --global pnpm@11.20.0
WORKDIR /app

COPY deploy/runtime/install-codex.mjs ./deploy/runtime/install-codex.mjs
COPY packages/agent-runtime/src/codex-release.json ./packages/agent-runtime/src/codex-release.json
COPY deploy/runtime/codex-models.mjs ./deploy/runtime/
COPY packages/agent-runtime/src/codex-models.json ./packages/agent-runtime/src/codex-models.json
RUN node --use-env-proxy deploy/runtime/install-codex.mjs "$TARGETARCH" /opt/codex
COPY deploy/runtime/install-opencode.mjs ./deploy/runtime/install-opencode.mjs
COPY packages/agent-runtime/src/opencode-release.json ./packages/agent-runtime/src/opencode-release.json
COPY packages/agent-runtime/third-party/opencode-LICENSE ./packages/agent-runtime/third-party/opencode-LICENSE
RUN node --use-env-proxy deploy/runtime/install-opencode.mjs "$TARGETARCH" /opt/opencode gnu
COPY deploy/runtime/install-chromium.mjs ./deploy/runtime/install-chromium.mjs
COPY packages/agent-runtime/src/browser-release.json ./packages/agent-runtime/src/browser-release.json
RUN node --use-env-proxy deploy/runtime/install-chromium.mjs "$TARGETARCH" /opt/agent-infra/browser
COPY . .
RUN pnpm --fetch-timeout=300000 install --frozen-lockfile --store-dir /pnpm-store

ENV NODE_ENV=production
RUN pnpm --filter @agent-infra/agent-runtime-host... build
RUN pnpm --config.store-dir=/pnpm-store --config.inject-workspace-packages=true --filter @agent-infra/agent-runtime-host deploy --prod /prod/agent-runtime-host
RUN rm /prod/agent-runtime-host/pnpm-lock.yaml \
    /prod/agent-runtime-host/pnpm-workspace.yaml \
    /prod/agent-runtime-host/node_modules/.modules.yaml \
    /prod/agent-runtime-host/node_modules/.package-map.json \
    /prod/agent-runtime-host/node_modules/.pnpm-workspace-state-v1.json
RUN find /prod/agent-runtime-host -type f \( -name '*.d.ts' -o -name '*.d.ts.map' -o -name '*.d.mts' -o -name '*.d.mts.map' -o -name '*.d.cts' -o -name '*.d.cts.map' \) -delete
RUN cp -R /prod/agent-runtime-host /prod/agent-runtime-host-normalized \
    && rm -r /prod/agent-runtime-host \
    && mv /prod/agent-runtime-host-normalized /prod/agent-runtime-host

RUN cd /prod/agent-runtime-host && node --input-type=module -e 'import {verifyClaudeInstallation} from "@agent-infra/agent-runtime"; import {execFileSync} from "node:child_process"; const p = await verifyClaudeInstallation(); if (execFileSync(p.executable, ["--version"], {encoding:"utf8"}).trim() !== `${p.nativeVersion} (Claude Code)`) throw new Error("RUNTIME_CLAUDE_PROVENANCE_MISMATCH");'

RUN cd /prod/agent-runtime-host && node --input-type=module -e 'import {verifyPiInstallation} from "@agent-infra/agent-runtime"; import {execFileSync} from "node:child_process"; const p = await verifyPiInstallation(); if (execFileSync(p.executable, [p.cli, "--version"], {encoding:"utf8"}).trim() !== p.nativeVersion) throw new Error("RUNTIME_PI_PROVENANCE_MISMATCH");'

RUN cd /prod/agent-runtime-host && node --input-type=module -e 'import {verifyOpenCodeInstallation} from "@agent-infra/agent-runtime"; import {execFileSync} from "node:child_process"; const p = await verifyOpenCodeInstallation("/opt/opencode/bin/opencode"); if (execFileSync(p.executable, ["--version"], {encoding:"utf8"}).trim() !== p.nativeVersion) throw new Error("RUNTIME_OPENCODE_PROVENANCE_MISMATCH");'

FROM builder AS runtime-deployment
# Split the normalized copy in one RUN so the directories can be renamed in the writable layer.
RUN cp -a /prod/agent-runtime-host /prod/agent-runtime-host-app \
    && node scripts/split-pnpm-deployment.mjs /prod/agent-runtime-host-app /prod/agent-runtime-host-dependencies

# Compile the runtime-owned control code with the workspace-pinned compiler.
FROM builder AS paseo-stdio-build
RUN pnpm --filter @agent-infra/agent-runtime-host exec tsc -p ../../deploy/runtime/paseo/stdio/tsconfig.json --outDir /paseo-stdio

# Seal the emitted modules in the shared image stage.
FROM node:24-bookworm-slim@sha256:d6aa754f16b3197301076f047b5def2f02ea1dbbc2ca920407d46d7ec7f87b20 AS paseo-stdio
ARG SOURCE_COMMIT=unknown
COPY --from=paseo-stdio-build --chown=0:0 --chmod=0444 /paseo-stdio/ /opt/paseo/stdio/
RUN chmod 0555 /opt/paseo /opt/paseo/stdio \
 && SOURCE_COMMIT="$SOURCE_COMMIT" node --input-type=module -e '\
  import {createHash} from "node:crypto"; \
  import {readFileSync, writeFileSync} from "node:fs"; \
  import {verifyPaseoStdioRelay, verifyPaseoP3StdioRelay} from "/opt/paseo/stdio/verify.mjs"; \
  const directory = "/opt/paseo/stdio"; \
  const sourceRevision = process.env.SOURCE_COMMIT; \
  const sha256 = createHash("sha256").update(readFileSync(directory + "/relay.mjs")).digest("hex"); \
  const protectionSha256 = createHash("sha256").update(readFileSync(directory + "/protection.mjs")).digest("hex"); \
  writeFileSync(directory + "/build.json", JSON.stringify({schemaVersion:1, sourceRevision, sha256, protectionSha256}) + "\n", {mode:0o444}); \
  const relaySha256 = createHash("sha256").update(readFileSync(directory + "/p3-relay.mjs")).digest("hex"); \
  const launcherSha256 = createHash("sha256").update(readFileSync("/usr/bin/env")).digest("hex"); \
  writeFileSync(directory + "/p3-build.json", JSON.stringify({schemaVersion:1, sourceRevision, relaySha256, launcherSha256, protectionSha256}) + "\n", {mode:0o444}); \
  await verifyPaseoStdioRelay(sourceRevision); \
  await verifyPaseoP3StdioRelay(sourceRevision);'

FROM node:24-bookworm-slim@sha256:d6aa754f16b3197301076f047b5def2f02ea1dbbc2ca920407d46d7ec7f87b20 AS runtime
ARG SOURCE_COMMIT=unknown
ARG SOURCE_DATE_EPOCH=0
LABEL org.opencontainers.image.revision=$SOURCE_COMMIT
LABEL org.opencontainers.image.source="https://github.com/AgoraIO-Extensions/agent-infra"
ARG STANDARD_BROWSER_FRAGMENT=
# Browser declarations are supplied only by the dedicated acceptance publish.
LABEL io.agora.agent.runtime.manifest="{\"schemaVersion\":1,\"interactionMode\":\"platform-adapter\",\"protocol\":\"acp\",\"service\":{\"port\":3003},\"health\":{\"path\":\"/healthz\"},\"capabilities\":{\"modelSelection\":true,\"attachments\":true,\"resultFiles\":true,\"connection\":false,\"supplementaryInstruction\":false${STANDARD_BROWSER_FRAGMENT}}}"
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates bubblewrap util-linux tini ripgrep procps tmux vim-tiny \
	&& rm -rf /var/lib/apt/lists/* /var/log/* /var/cache/ldconfig/aux-cache \
	&& npm install --global npm@11.19.1 --logs-max=0 \
	&& rm -rf /root/.npm /tmp/node-compile-cache \
	&& SOURCE_DATE_EPOCH="$SOURCE_DATE_EPOCH" node --input-type=module -e '\
  const epoch = Number(process.env.SOURCE_DATE_EPOCH); \
  if (!Number.isSafeInteger(epoch) || epoch < 0) throw new Error("RUNTIME_IMAGE_TIMESTAMP_INVALID"); \
  const {utimesSync} = await import("node:fs"); \
  utimesSync("/usr/local", epoch, epoch);'
ENV NODE_ENV=production
ENV AGENT_INFRA_RUNTIME_DATA_DIR=/var/lib/agent-runtime
ENV PATH=/opt/codex/bin:/usr/local/bin:/usr/bin:/bin
WORKDIR /app
# Keep the upstream server with its ABI-matched Node and native npm dependencies.
COPY --from=paseo /usr/local/bin/node /opt/paseo/bin/node
COPY --from=paseo /usr/local/lib/node_modules/@getpaseo /opt/paseo/node_modules/@getpaseo
# OpenCode creates this marker on first use. Ship it for read-only Pod filesystems.
RUN mkdir -p /opt/paseo/opencode-home /opt/paseo/opencode-config/opencode \
 && touch /opt/paseo/opencode-config/opencode/.gitignore
COPY deploy/runtime/paseo/daemon.mjs deploy/runtime/paseo/config.mjs deploy/runtime/paseo/companion.mjs /opt/paseo/
COPY --from=paseo-stdio /opt/paseo/stdio /opt/paseo/stdio
RUN cd /opt/paseo && bin/node --input-type=module -e 'import {createPaseoDaemon} from "@getpaseo/server"; import {readFileSync} from "node:fs"; if (typeof createPaseoDaemon !== "function" || JSON.parse(readFileSync("node_modules/@getpaseo/server/package.json")).version !== "0.17.4") process.exit(1);'
RUN --mount=type=tmpfs,target=/tmp --mount=type=bind,source=deploy/runtime/paseo/daemon.smoke.mjs,target=/paseo-smoke.mjs \
    /opt/paseo/bin/node /paseo-smoke.mjs /opt/paseo/daemon.mjs
COPY --from=builder /opt/codex/ /opt/codex/
COPY --from=builder /opt/opencode/ /opt/opencode/
COPY --from=builder /opt/agent-infra/browser/ /opt/agent-infra/browser/
COPY --from=builder --chown=0:0 /app/deploy/runtime/skills/workspace-summary/ /opt/codex/agent-infra-skills/workspace-summary/
COPY --from=builder --chown=0:0 /app/deploy/runtime/skills/workspace-summary.manifest.json /opt/codex/agent-infra-skills/workspace-summary.manifest.json
RUN SOURCE_COMMIT="$SOURCE_COMMIT" node --input-type=module -e '\
  import {readFileSync, readdirSync, writeFileSync} from "node:fs"; \
  import {createHash} from "node:crypto"; \
  const hash = bytes => createHash("sha256").update(bytes).digest("hex"); \
  const sourceRevision = process.env.SOURCE_COMMIT; \
  if (!/^[a-f0-9]{40}$/.test(sourceRevision) || sourceRevision === "0".repeat(40)) throw new Error("RUNTIME_IMAGE_SOURCE_INVALID"); \
  const root = "/opt/codex/agent-infra-skills"; \
  const bytes = readFileSync(`${root}/workspace-summary.manifest.json`); \
  const manifest = JSON.parse(bytes); \
  const entry = readFileSync(`${root}/workspace-summary/SKILL.md`); \
  const file = {path:"SKILL.md", sizeBytes:entry.length, sha256:hash(entry)}; \
  const inventory = JSON.stringify({domain:"agent-infra.skill-package.v1", files:[[file.path, file.sizeBytes, file.sha256]]}) + "\n"; \
  if (JSON.stringify(readdirSync(`${root}/workspace-summary`)) !== JSON.stringify(["SKILL.md"]) \
      || JSON.stringify(manifest.files) !== JSON.stringify([file]) \
      || manifest.packageDigest.sha256 !== hash(inventory)) throw new Error("RUNTIME_SKILL_PACKAGE_INVALID"); \
  writeFileSync("/opt/codex/share/workspace-summary-build.json", JSON.stringify({schemaVersion:1, sourceRevision, manifestSha256:hash(bytes), packageSha256:hash(inventory)}) + "\n");'
RUN chown -R 0:0 /opt/codex/agent-infra-skills \
    && chown 0:0 /opt/codex/share/workspace-summary-build.json \
    && chmod 0555 /opt/codex /opt/codex/bin /opt/codex/share \
       /opt/codex/agent-infra-skills /opt/codex/agent-infra-skills/workspace-summary \
    && chmod 0444 /opt/codex/agent-infra-skills/workspace-summary/SKILL.md \
       /opt/codex/agent-infra-skills/workspace-summary.manifest.json /opt/codex/share/workspace-summary-build.json
ENV AGENT_INFRA_RUNTIME_INSTALLED_SKILL=workspace-summary-v1
COPY --from=runtime-deployment --chown=node:node /prod/agent-runtime-host-dependencies/ ./
COPY --from=runtime-deployment --chown=node:node /prod/agent-runtime-host-app/ ./
RUN printf 'Acquire::Retries "3";\n' > /tmp/chromium-apt.conf \
    && APT_CONFIG=/tmp/chromium-apt.conf node --input-type=module -e 'import {createRequire} from "node:module"; import {dirname,join} from "node:path"; import {execFileSync} from "node:child_process"; const runtimeRequire=createRequire(import.meta.resolve("@agent-infra/agent-runtime")); const cli=join(dirname(runtimeRequire.resolve("playwright-core/package.json")),"cli.js"); execFileSync(process.execPath,[cli,"install-deps","chromium"],{stdio:"inherit"});' \
    && rm -rf /tmp/chromium-apt.conf /var/lib/apt/lists/* /var/log/* \
       /var/cache/ldconfig/aux-cache /var/cache/fontconfig/*.cache-*
RUN command -v bwrap && bwrap --version
COPY --from=builder /app/deploy/runtime/browser-launch-probe.mjs ./browser-launch-probe.mjs
COPY apps/agent-runtime-host/maintenance-tmux.conf /app/maintenance-tmux.conf
COPY --from=builder --chown=node:node /app/apps/agent-runtime-host/start-runtime-host.sh ./start-runtime-host.sh
RUN chmod 0755 ./start-runtime-host.sh \
    && chmod 0555 /opt/agent-infra/browser
RUN mkdir -p /var/lib/agent-runtime && chown node:node /var/lib/agent-runtime
# Kubernetes mounts only .agents; seal its image-owned parent as well.
RUN mkdir -p /opt/agent-infra-skill-hub/.agents \
    && chmod 0555 /opt/agent-infra-skill-hub /opt/agent-infra-skill-hub/.agents
RUN mkdir -p /etc/agent-infra/legacy-migration \
    && chown root:root /etc/agent-infra /etc/agent-infra/legacy-migration \
    && chmod 0555 /etc/agent-infra /etc/agent-infra/legacy-migration
# npm's global install updates this directory after the base image timestamp is
# fixed. Reapply the build epoch after all runtime-stage writes so two OCI
# reproducibility passes cannot diverge on the directory metadata alone.
RUN SOURCE_DATE_EPOCH="$SOURCE_DATE_EPOCH" node --input-type=module -e '\
  const epoch = Number(process.env.SOURCE_DATE_EPOCH); \
  if (!Number.isSafeInteger(epoch) || epoch < 0) throw new Error("RUNTIME_IMAGE_TIMESTAMP_INVALID"); \
  const {utimesSync} = await import("node:fs"); \
  utimesSync("/usr/local", epoch, epoch);'
# The preview candidate has a separate image-owned root and no discovery configuration.
COPY --chown=0:0 --chmod=0444 deploy/runtime/skills/connection-result/ /opt/agent-infra-paseo-skills/connection-result/
COPY --chown=0:0 --chmod=0444 packages/agent-runtime/src/paseo-fixed-skill.manifest.json /opt/agent-infra-paseo-skills/manifest.json
RUN SOURCE_COMMIT="$SOURCE_COMMIT" node --input-type=module -e '\
  import {createHash} from "node:crypto"; \
  import {readFileSync, writeFileSync} from "node:fs"; \
  const root = "/opt/agent-infra-paseo-skills"; \
  const manifest = readFileSync(root + "/manifest.json"); \
  const manifestSha256 = createHash("sha256").update(manifest).digest("hex"); \
  const {packageSha256} = JSON.parse(manifest); \
  writeFileSync(root + "/build.json", JSON.stringify({schemaVersion:1, sourceRevision:process.env.SOURCE_COMMIT, manifestSha256, packageSha256}) + "\n", {mode:0o444});' \
  && chmod 0555 /opt/agent-infra-paseo-skills /opt/agent-infra-paseo-skills/connection-result \
  && mkdir -p /opt/paseo/claude-skill-workspace /opt/paseo/claude-fixed-skill/.claude/skills \
  && ln -s /opt/agent-infra-paseo-skills/connection-result /opt/paseo/claude-fixed-skill/.claude/skills/connection-result \
  && chmod 0555 /opt/paseo/claude-skill-workspace /opt/paseo/claude-fixed-skill /opt/paseo/claude-fixed-skill/.claude /opt/paseo/claude-fixed-skill/.claude/skills
VOLUME ["/var/lib/agent-runtime"]
USER 1000:1000
RUN SOURCE_COMMIT="$SOURCE_COMMIT" node --input-type=module -e '\
  import {verifyPaseoFixedSkill} from "@agent-infra/agent-runtime"; \
  await verifyPaseoFixedSkill("codex", process.env.SOURCE_COMMIT);'
CMD ["/bin/sh", "./start-runtime-host.sh"]

# Test tools and source stay outside the default production image. The fixed
# installation is copied from this same production stage, never installed twice.
FROM builder AS installed-skill-test
ARG SOURCE_COMMIT=unknown
LABEL org.opencontainers.image.revision=$SOURCE_COMMIT
LABEL org.agora.agent-infra.runtime-stage=installed-skill-test
COPY --from=runtime /opt/codex/ /opt/codex/
ENV AGENT_INFRA_RUNTIME_INSTALLED_SKILL=workspace-summary-v1
USER 1000:1000

# Template images share the verified RuntimeHost installation. Registry/Worker
# supplies the required Driver; these artifact labels do not select a Driver.
# The manifest capabilities are the template Registry declaration that the
# Worker intersects with the Driver probe. #3375: only Codex has passed the
# supplementary instruction (turn/steer) conformance; the other templates
# inherit the runtime stage declaration with supplementaryInstruction=false.
FROM runtime AS codex
LABEL io.agora.agent.standard-template=codex
LABEL io.agora.agent.runtime.manifest='{"schemaVersion":1,"interactionMode":"platform-adapter","protocol":"acp","service":{"port":3003},"health":{"path":"/healthz"},"capabilities":{"modelSelection":true,"attachments":true,"resultFiles":true,"connection":false,"supplementaryInstruction":true}}'

FROM runtime AS claude
LABEL io.agora.agent.standard-template=claude

FROM runtime AS opencode
LABEL io.agora.agent.standard-template=opencode

FROM runtime AS pi
LABEL io.agora.agent.standard-template=pi

FROM runtime AS runner
