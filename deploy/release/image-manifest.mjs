import { createHash } from "node:crypto";

export const imageDockerfiles = {
  web: "apps/web/Dockerfile",
  "platform-api": "apps/platform-api/Dockerfile",
  "platform-worker": "apps/platform-worker/Dockerfile",
  "enterprise-directory-sync": "apps/enterprise-directory-sync/Dockerfile",
  "agent-runtime-host": "apps/agent-runtime-host/Dockerfile",
  "custom-agent-base": "deploy/images/custom-agent-base/Dockerfile",
  "ack-4438-receiver": "deploy/images/ack-4438-receiver/Dockerfile",
  "agents-anywhere-adapter": "apps/agents-anywhere-adapter/Dockerfile",
};

export const imageNames = Object.keys(imageDockerfiles);
export const sha256 = (value) => createHash("sha256").update(value).digest("hex");
