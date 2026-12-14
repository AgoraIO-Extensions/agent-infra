# Official Actions Runner 2.338.2, linux/amd64 manifest.
FROM ghcr.io/actions/actions-runner:2.338.2@sha256:4037925f16bd0626196684aff1853dabd242675c82efe08f0a2d376694738d19

ENV ACTIONS_RUNNER_ACTION_ARCHIVE_CACHE=/opt/runner-action-archives
USER root
RUN install -d -o root -g root -m 0555 /opt/runner-action-archives /opt/runner-action-archives/actions_upload-artifact /opt/deploy-tool-archives

# Runner 2.338.2 copies the original tar.gz before unpacking it in the job's own work area.
ADD --checksum=sha256:d14fb1cada435a236a66b448fbb370cd126564c2c2d6cb52abd14d20bcbb9748 --chown=0:0 --chmod=0444 \
    https://codeload.github.com/actions/upload-artifact/tar.gz/043fb46d1a93c77aae656e7c1c64a875d1fc6a0a \
    /opt/runner-action-archives/actions_upload-artifact/043fb46d1a93c77aae656e7c1c64a875d1fc6a0a.tar.gz

# Keep the official archives compressed and verify their bytes again before installation.
ADD --checksum=sha256:4c806978ffce1cec70853302a56d70ac6da4f19bae7adca4e1a8ab00633dd91d --chown=0:0 --chmod=0444 \
    https://github.com/cli/cli/releases/download/v2.103.3/gh_2.103.3_linux_amd64.tar.gz \
    /opt/deploy-tool-archives/gh.tgz
ADD --checksum=sha256:504e99410611daa70702362e1b10dc74929df8a912cb3f6b5d21d1ee9d0cb7d9 --chown=0:0 --chmod=0444 \
    https://github.com/databus23/helm-diff/releases/download/v3.15.15/helm-diff-linux-amd64.tgz \
    /opt/deploy-tool-archives/helm-diff.tgz
ADD --checksum=sha256:0ab7a1d6932a213aed964ce97666c3077fe691c8606413674a8b3e0b9ec4cda0 --chown=0:0 --chmod=0444 \
    https://github.com/google/go-containerregistry/releases/download/v0.22.1/go-containerregistry_Linux_x86_64.tar.gz \
    /opt/deploy-tool-archives/mirror-crane.tgz
ADD --checksum=sha256:79e7ab5db738c48777b696e374f8b428f0647debfb424f44d2f426370407fe2f --chown=0:0 --chmod=0444 \
    https://github.com/cli/cli/releases/download/v2.105.0/gh_2.105.0_linux_amd64.tar.gz \
    /opt/deploy-tool-archives/mirror-gh.tgz
USER runner
