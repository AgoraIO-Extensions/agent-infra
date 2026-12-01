FROM node:24-alpine@sha256:50c8e8ca1d27439048670df5883f32d57cf81cff6233222c893fd0d9884cbd81 AS builder
WORKDIR /app
RUN npm install --global pnpm@11.20.0
COPY . .
RUN pnpm install --filter @agent-infra/agents-anywhere-adapter... --frozen-lockfile \
    && pnpm --filter @agent-infra/agents-anywhere-adapter... build \
    && pnpm --config.inject-workspace-packages=true --filter @agent-infra/agents-anywhere-adapter deploy --prod /prod/adapter
RUN rm /prod/adapter/pnpm-lock.yaml \
    /prod/adapter/pnpm-workspace.yaml \
    /prod/adapter/node_modules/.modules.yaml \
    /prod/adapter/node_modules/.package-map.json \
    /prod/adapter/node_modules/.pnpm-workspace-state-v1.json
RUN find /prod/adapter -type f \( -name '*.d.ts' -o -name '*.d.ts.map' -o -name '*.d.mts' -o -name '*.d.mts.map' -o -name '*.d.cts' -o -name '*.d.cts.map' \) -delete
RUN cp -R /prod/adapter /prod/adapter-normalized \
    && rm -r /prod/adapter \
    && mv /prod/adapter-normalized /prod/adapter

FROM node:24-alpine@sha256:50c8e8ca1d27439048670df5883f32d57cf81cff6233222c893fd0d9884cbd81
RUN apk add --no-cache --upgrade 'libcrypto3=3.5.10-r0' 'libssl3=3.5.10-r0' \
    && rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx /var/log/apk.log
LABEL org.opencontainers.image.source="https://github.com/AgoraIO-Extensions/agent-infra"
ENV NODE_ENV=production
WORKDIR /app
COPY --from=builder /prod/adapter/dist ./dist
COPY --from=builder /prod/adapter/node_modules ./node_modules
USER node
EXPOSE 8080
ENTRYPOINT ["node", "dist/index.mjs"]
CMD ["/run/agents-anywhere/accounts.json"]
