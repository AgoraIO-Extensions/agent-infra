# Official Actions Runner 2.338.2, linux/amd64 manifest.
FROM ghcr.io/actions/actions-runner:2.338.2@sha256:4037925f16bd0626196684aff1853dabd242675c82efe08f0a2d376694738d19

ENV ACTIONS_RUNNER_ACTION_ARCHIVE_CACHE=/opt/runner-action-archives
USER root
RUN install -d -o root -g root -m 0555 /opt/runner-action-archives /opt/runner-action-archives/actions_upload-artifact

# Runner 2.338.2 copies the original tar.gz before unpacking it in the job's own work area.
ADD --checksum=sha256:d14fb1cada435a236a66b448fbb370cd126564c2c2d6cb52abd14d20bcbb9748 --chown=0:0 --chmod=0444 \
    https://codeload.github.com/actions/upload-artifact/tar.gz/043fb46d1a93c77aae656e7c1c64a875d1fc6a0a \
    /opt/runner-action-archives/actions_upload-artifact/043fb46d1a93c77aae656e7c1c64a875d1fc6a0a.tar.gz
USER runner
