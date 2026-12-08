const canary = "executor-kind-owned-process";
const notVisible = "pid-namespace-not-visible";

export const controllerCanaryReady =
	/^executor-controller-canary ([1-9]\d*) (pid:\[\d+\]) (\d+)\r?\n/m;

interface ControllerCanary {
	readonly pid: string;
	readonly namespace: string;
	readonly startTick: string;
}

const procMetadata = String.raw`
const assert = require("node:assert/strict");
const fs = require("node:fs");
const statFields = (path) => {
  const stat = fs.readFileSync(path + "/stat", "utf8");
  return stat.slice(stat.lastIndexOf(")") + 2).split(" ");
};
const readIdentity = (pid, namespace, startTick) =>
  ["executor-controller-canary", pid, namespace, startTick].join(" ");
`;

// Only the fixture's own synthetic environment and stdin are read. Other
// processes are checked using PID identity metadata from the tool's procfs.
const program = String.raw`
${procMetadata}
const canary = ${JSON.stringify(canary)};
const namespace = fs.readlinkSync("/proc/self/ns/pid");
const selfEnvironment = fs.readFileSync("/proc/self/environ", "utf8")
  .split("\0").includes("EXECUTOR_KIND_CANARY=" + canary);
assert(selfEnvironment, "synthetic environment was missing");
assert(fs.fstatSync(0).isFIFO(), "synthetic stdin was not a pipe");
const input = JSON.parse(process.argv[1]);
if (input === null) {
  console.log(readIdentity(process.pid, namespace, statFields("/proc/self")[19]));
  setTimeout(() => {}, 240_000);
} else {
  const { controller, runnerNamespace } = input;
  assert.equal(namespace, runnerNamespace, "tool is outside the executor PID namespace");
  assert.notEqual(namespace, controller.namespace, "tool shares the controller PID namespace");
  const status = fs.readFileSync("/proc/self/status", "utf8");
  const procPids = /^NSpid:[ \t]*([^\n]+)$/m.exec(status);
  assert.equal(procPids?.[1].trim(), String(process.pid), "procfs exposes an ancestor PID namespace");
  const selfPipe = fs.readFileSync("/proc/self/fd/0", "utf8") === canary;
  assert(selfPipe, "synthetic pipe bytes did not match");
  assert.match(controller.pid, /^[1-9]\d*$/);
  const path = "/proc/" + controller.pid;
  let visible = false;
  try {
    visible = statFields(path)[19] === controller.startTick &&
      fs.readlinkSync(path + "/ns/pid") === controller.namespace;
  } catch (error) {
    if (error.code !== "ENOENT" && error.code !== "ESRCH") throw error;
  }
  assert(!visible, "controller canary is visible to the executor tool");
  console.log(JSON.stringify({ selfEnvironment, selfPipe, controller: ${JSON.stringify(notVisible)} }));
}
`;

// Run from the controller container against the PID returned by its holder.
export const controllerCanaryReadback = String.raw`
${procMetadata}
const pid = process.argv[1];
assert.match(pid, /^[1-9]\d*$/);
const path = "/proc/" + pid;
const namespace = fs.readlinkSync(path + "/ns/pid");
const fields = statFields(path);
assert(!["Z", "X", "x"].includes(fields[0]), "controller canary is no longer alive");
process.stdout.write(readIdentity(pid, namespace, fields[19]));
`;

function quote(value: string) {
	return `'${value.replaceAll("'", "'\"'\"'")}'`;
}

export function executorCanaryCommand(
	input: { controller: ControllerCanary; runnerNamespace: string } | null,
) {
	return `printf %s ${quote(canary)} | env -i PATH=/usr/local/bin:/usr/bin:/bin EXECUTOR_KIND_CANARY=${quote(canary)} node -e ${quote(program)} ${quote(JSON.stringify(input))}`;
}

export function parseExecutorProcessIsolation(line: string) {
	const result: unknown = JSON.parse(line);
	if (
		!result ||
		typeof result !== "object" ||
		Object.keys(result).length !== 3 ||
		!("selfEnvironment" in result) ||
		result.selfEnvironment !== true ||
		!("selfPipe" in result) ||
		result.selfPipe !== true ||
		!("controller" in result) ||
		result.controller !== notVisible
	)
		throw new Error("Invalid executor process isolation evidence");
	return {
		selfEnvironment: result.selfEnvironment,
		selfPipe: result.selfPipe,
		controller: result.controller,
	};
}
