# Build only from the installation owner's isolated, reviewed build context.
# The three named contexts are credential-free public checkouts and pinned tools.
ARG PILOT_BASE
FROM ${PILOT_BASE}
USER root
WORKDIR /opt/pilot
COPY --from=pilot-tools --chown=0:0 --chmod=0555 /kubectl /helm /usr/local/bin/
COPY --from=pilot-tools --chown=0:1002 --chmod=0440 /control.json /client.json /etc/agent-infra/pilot-control/
COPY --from=pilot-tools --chown=0:0 --chmod=0444 /ca.crt /etc/agent-infra/kube-ca/ca.crt
COPY --from=pilot-code --chown=0:0 /deploy ./deploy
COPY --from=pilot-code --chown=0:0 /apps/platform-worker ./apps/platform-worker
COPY --from=pilot-code --chown=0:0 /node_modules ./node_modules
COPY --from=pilot-code --chown=0:0 /packages ./packages
COPY --from=pilot-code --chown=0:0 /package.json ./package.json
RUN install -d -o 1002 -g 1002 -m 0755 /opt/pilot/app
COPY --from=pilot-app --chown=1002:1002 / ./app/
RUN test -x /home/runner/externals/node24/bin/node && test -x /usr/bin/openssl && test -x /usr/bin/git && \
    test -f deploy/ack/pilot-deploy.ts && test -d app/.git && \
    test -f app/packages/model-catalog/dist/index.mjs && test -f app/deploy/ack/pilot-selection.json && \
    install -m 0444 deploy/ack/runners/pilot-process.ts pilot-process.ts
ENV HOME=/tmp PATH=/home/runner/externals/node24/bin:/usr/local/bin:/usr/bin:/bin
USER 1002:1002
RUN --network=none result="$(/home/runner/externals/node24/bin/node deploy/ack/runners/pilot-image-check.ts)" && test "$result" = PILOT_IMAGE_CHECKED
ENTRYPOINT ["/home/runner/externals/node24/bin/node","deploy/ack/pilot-deploy.ts"]
