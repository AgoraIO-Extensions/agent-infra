ARG NODE_VERSION
FROM node:${NODE_VERSION}-bookworm-slim
ARG PNPM_VERSION
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates postgresql-client rsync \
    && rm -rf /var/lib/apt/lists/* \
    && npm install --global "pnpm@${PNPM_VERSION}" \
    && npm cache clean --force \
    && install -d -o node -g node /workspace
ENV CI=1
USER node
WORKDIR /workspace
CMD ["sleep", "infinity"]
