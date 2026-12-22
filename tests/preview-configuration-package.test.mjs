import assert from "node:assert/strict";
import test from "node:test";
import {
  decodePreviewConfigurationPackage,
  encodePreviewConfigurationPackage,
  parsePreviewConfigurationPackage,
  previewConfigurationBindingKey,
  previewConfigurationPackageBinding,
  previewConfigurationPackageKey,
  provisionPreviewConfigurationPackage,
} from "../deploy/ack/preview-configuration-package.ts";

const base = () => ({
  schemaVersion: 1,
  slot: "p3",
  version: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
  sourceSha: "b".repeat(40),
  namespace: "agent-infra-preview-p3",
  installationId: "cccccccc-cccc-cccc-cccc-cccccccccccc",
  files: {
    "values-p3.yaml": Buffer.from("values").toString("base64"),
    "values-generic-chart-p3.yaml": Buffer.from("generic").toString("base64"),
    "environments/p3/lane.json": Buffer.from(JSON.stringify({ environment: "p3", namespace: "agent-infra-preview-p3", release: "agent-infra" })).toString("base64"),
    ".secrets/p3/secrets.json": Buffer.from("{}\n").toString("base64"),
    ".secrets/p3/material/installation.json": Buffer.from(JSON.stringify({ schemaVersion: 1, environment: "p3", namespace: "agent-infra-preview-p3", installationId: "cccccccc-cccc-cccc-cccc-cccccccccccc" })).toString("base64"),
  },
});

test("p3 configuration packages are canonical, versioned and reject unsafe content", () => {
  const value = base();
  const bytes = encodePreviewConfigurationPackage(value);
  const parsed = parsePreviewConfigurationPackage(bytes.toString("base64"));
  assert.deepEqual(parsed, value);
  assert.equal(decodePreviewConfigurationPackage(bytes.toString("base64")).binding.packageSha256, previewConfigurationPackageBinding(value, bytes).packageSha256);
  for (const [name, change] of [
    ["wrong slot", { slot: "p2" }],
    ["path traversal", { files: { ...value.files, "environments/p3/../p2/lane.json": "eA==" } }],
    ["script", { files: { ...value.files, "environments/p3/run.sh": "eA==" } }],
    ["material content", { files: { ...value.files, ".secrets/p3/material/relay-key": "eA==" } }],
    ["wrong installation", { files: { ...value.files, ".secrets/p3/material/installation.json": Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(value.files[".secrets/p3/material/installation.json"], "base64")), installationId: "dddddddd-dddd-dddd-dddd-dddddddddddd" })).toString("base64") } }],
  ]) assert.throws(() => parsePreviewConfigurationPackage({ ...value, ...change }), { name: "AssertionError" }, name);
});

test("the protected p3 source is conditionally replaced and a stale version is rejected", () => {
  const value = base();
  let current;
  let nextUid = 0;
  const kube = (args, input) => {
    if (args[0] === "get") return current ? JSON.stringify(current) : "";
    if (args[0] === "create" || args[0] === "replace") {
      const object = JSON.parse(input);
      current = { ...object, metadata: { ...object.metadata, uid: object.metadata.uid ?? `uid-${++nextUid}`, resourceVersion: String(Number(object.metadata.resourceVersion ?? 0) + 1) } };
      return "secret/p3-input-source";
    }
    throw new Error("unexpected kube call");
  };
  const first = provisionPreviewConfigurationPackage(value, kube);
  assert.equal(first.version, value.version);
  const changed = { ...value, version: "eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee" };
  assert.throws(() => provisionPreviewConfigurationPackage(changed, kube), /AssertionError/);
  const updated = provisionPreviewConfigurationPackage(changed, kube, { version: value.version });
  assert.equal(updated.version, changed.version);
  assert.ok(current.data[previewConfigurationPackageKey]);
  assert.ok(current.data[previewConfigurationBindingKey]);
});
