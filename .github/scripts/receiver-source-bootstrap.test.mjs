import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import YAML from "yaml";

const exec = promisify(execFile);
const workflow = YAML.parse(
  await readFile(
    new URL("../workflows/restore-ack-4438-receivers.yml", import.meta.url),
    "utf8",
  ),
);
const bootstrap = workflow.jobs.receiver.steps[0];
const repository = "/AgoraIO-Extensions/agent-infra";
const sha = "a".repeat(40);
const archivePath = `${repository}/tar.gz/${sha}`;
const metadataPath = `/repos${repository}/git/commits/${sha}`;

function scaledMaxTime(seconds) {
  return Math.max(2, seconds / 30);
}

async function fixture(t, respond) {
  const root = await mkdtemp(join(tmpdir(), "receiver-source-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, "source");
  await mkdir(source);
  await writeFile(join(source, "fixture"), randomBytes(48 * 1024));
  const git = (...args) => execFileSync("git", ["-C", source, ...args]);
  git("init", "--quiet");
  git("add", "--", "fixture");
  const tree = git("write-tree").toString().trim();
  const tar = (
    await exec("tar", ["-czf", "-", "-C", root, "source/fixture"], {
      encoding: "buffer",
    })
  ).stdout;

  const cert = join(root, "cert.pem");
  const key = join(root, "key.pem");
  const config = join(root, "cert.conf");
  await writeFile(
    config,
    [
      "[req]",
      "distinguished_name=dn",
      "prompt=no",
      "x509_extensions=extensions",
      "[dn]",
      "CN=codeload.github.com",
      "[extensions]",
      "subjectAltName=DNS:codeload.github.com,DNS:api.github.com",
    ].join("\n"),
  );
  await exec("openssl", [
    "req",
    "-x509",
    "-newkey",
    "rsa:2048",
    "-nodes",
    "-days",
    "1",
    "-config",
    config,
    "-keyout",
    key,
    "-out",
    cert,
  ]);
  const requests = [];
  const server = createServer(
    { cert: await readFile(cert), key: await readFile(key) },
    (request, response) => {
      requests.push(request.url);
      respond(request.url, response, { tar, tree, requests });
    },
  );
  t.after(() => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  const workspace = join(root, "workspace");
  const environment = join(root, "environment");
  const githubPath = join(root, "path");
  await mkdir(workspace);
  await writeFile(environment, "");
  await writeFile(githubPath, "");

  const script = bootstrap.run
    .replace(
      /^curl (--disable )?/gmu,
      "curl $1--noproxy 'codeload.github.com,api.github.com' --cacert \"$FIXTURE_CA\" " +
        '--connect-to "codeload.github.com:443:127.0.0.1:$FIXTURE_PORT" ' +
        '--connect-to "api.github.com:443:127.0.0.1:$FIXTURE_PORT" ',
    )
    .replace(
      /--max-time (\d+)/gu,
      (_, seconds) => `--max-time ${scaledMaxTime(Number(seconds))}`,
    )
    .replace("--speed-time 60", "--speed-time 1")
    .replaceAll("--retry-delay 2", "--retry-delay 1")
    .replaceAll("/home/runner/externals/node24/bin", dirname(process.execPath));
  const env = {
    ...process.env,
    BASH_ENV: "",
    https_proxy: "http://127.0.0.1:1",
    FIXTURE_CA: cert,
    FIXTURE_PORT: String(port),
    RUNNER_TEMP: root,
    GITHUB_WORKSPACE: workspace,
    GITHUB_ENV: environment,
    GITHUB_PATH: githubPath,
  };
  return {
    requests,
    tree,
    environment,
    githubPath,
    run: (stepSeconds = 20, sourceSha = sha) =>
      exec(
        "timeout",
        [String(stepSeconds), "bash", "--noprofile", "--norc", "-c", script],
        { env: { ...env, EXECUTOR_SOURCE_SHA: sourceSha } },
      ),
  };
}

function metadata(response, tree, source = sha) {
  response.end(JSON.stringify({ sha: source, tree: { sha: tree } }));
}

test("the receiver verifies an archive that keeps progressing beyond the old attempt window", async (t) => {
  const chunkCount = 11;
  const attempts = [];
  const f = await fixture(t, (url, response, { tar, tree }) => {
    if (url === metadataPath) {
      metadata(response, tree);
      return;
    }
    response.writeHead(200, { "content-length": tar.length });
    // Send data immediately, then four times per scaled low-speed window.
    // Ten gaps keep the body itself in flight beyond the old 60s limit.
    const started = performance.now();
    const writes = [];
    attempts.push(writes);
    const chunkSize = Math.ceil(tar.length / chunkCount);
    let timer;
    const sendChunk = () => {
      const offset = writes.length * chunkSize;
      response.write(tar.subarray(offset, offset + chunkSize));
      writes.push(Math.round(performance.now() - started));
      if (writes.length === chunkCount) response.end();
      else timer = setTimeout(sendChunk, 250);
    };
    response.once("close", () => clearTimeout(timer));
    sendChunk();
  });

  await f.run();
  t.diagnostic(`Archive body writes in ms per request: ${JSON.stringify(attempts)}`);
  assert.deepEqual(f.requests, [archivePath, metadataPath]);
  const [writes] = attempts;
  assert.equal(writes.length, chunkCount);
  assert.ok(writes.at(-1) - writes[0] > scaledMaxTime(60) * 1000);
  assert.equal(
    await readFile(f.environment, "utf8"),
    `ACK_4438_SOURCE_TREE=${f.tree}\n`,
  );
});

test("a stalled archive is aborted by the low-speed window and retried", async (t) => {
  const f = await fixture(t, (url, response, { tar, tree, requests }) => {
    if (url === metadataPath) {
      metadata(response, tree);
    } else if (requests.length === 1) {
      response.writeHead(200, { "content-length": tar.length });
      response.write(tar.subarray(0, 1));
    } else {
      response.end(tar);
    }
  });

  const { stderr } = await f.run();
  assert.match(stderr, /operation too slow/i);
  assert.deepEqual(f.requests, [archivePath, archivePath, metadataPath]);
  assert.equal(
    await readFile(f.environment, "utf8"),
    `ACK_4438_SOURCE_TREE=${f.tree}\n`,
  );
});

test("a transport failure exhausts the archive retry without requesting metadata", async (t) => {
  const f = await fixture(t, (_url, response) => {
    // Close TLS without an HTTP reply (curl 52). A reset can instead fail TLS (56).
    response.socket.end();
  });

  await assert.rejects(f.run(), { code: 52 });
  assert.deepEqual(f.requests, [archivePath, archivePath]);
  assert.equal(await readFile(f.environment, "utf8"), "");
});

test("the scaled step budget covers archive retry and a subsequent hung metadata request", async (t) => {
  const f = await fixture(t, (url, response, { tar, requests }) => {
    if (url === metadataPath) return;
    if (requests.length === 1) {
      response.writeHead(503).end();
    } else {
      response.end(tar);
    }
  });

  // Give the whole shell one third of a second per configured workflow minute.
  // 124 is the local deadline exiting while curl is still waiting for metadata.
  await assert.rejects(f.run(bootstrap["timeout-minutes"] / 3), { code: 124 });
  assert.deepEqual(f.requests, [archivePath, archivePath, metadataPath]);
  assert.equal(await readFile(f.environment, "utf8"), "");
  assert.equal(await readFile(f.githubPath, "utf8"), "");
});

test("only a matching commit and matching, uncorrupted archive publish the verified tree", async (t) => {
  for (const [name, source, expectedTree, corrupt, error] of [
    [
      "wrong commit",
      "b".repeat(40),
      undefined,
      false,
      /EXECUTOR_SOURCE_COMMIT_MISMATCH/u,
    ],
    [
      "wrong tree",
      sha,
      "b".repeat(40),
      false,
      /EXECUTOR_SOURCE_TREE_MISMATCH/u,
    ],
    ["corrupt archive", sha, undefined, true, /tar:/u],
  ]) {
    await t.test(name, async (subtest) => {
      const f = await fixture(subtest, (url, response, { tar, tree }) => {
        if (url === metadataPath) {
          metadata(response, expectedTree ?? tree, source);
        } else {
          response.end(corrupt ? "corrupt archive" : tar);
        }
      });

      await assert.rejects(f.run(), error);
      assert.deepEqual(f.requests, [archivePath, metadataPath]);
      assert.equal(await readFile(f.environment, "utf8"), "");
      assert.equal(await readFile(f.githubPath, "utf8"), "");
    });
  }
});

test("a short source SHA stops the bootstrap before any transfer", async (t) => {
  const f = await fixture(t, (_url, response) => response.writeHead(500).end());
  await assert.rejects(
    f.run(20, sha.slice(0, 12)),
    /EXECUTOR_SOURCE_SHA_INVALID/u,
  );
  assert.deepEqual(f.requests, []);
  assert.equal(await readFile(f.environment, "utf8"), "");
});
