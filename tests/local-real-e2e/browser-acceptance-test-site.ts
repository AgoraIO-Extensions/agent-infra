import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import {
	createServer,
	type IncomingMessage,
	type ServerResponse,
} from "node:http";
import { readSyntheticUpload } from "./browser-acceptance-test-site-upload.ts";

interface Readback {
	body: string;
	etag: string;
}

interface SubmissionReceipt {
	event: "submission";
	action: "opened" | "post" | "read";
	status: number;
	postAttempts: number;
	readAttempts: number;
	conditional?: boolean;
	resultPath?: string;
	sha256?: string;
	etag?: string;
}

export type BrowserAcceptanceReceipt = { runId: string } & (
	| { event: "click"; clickCount: number; valueSha256: string }
	| { event: "files-opened"; marker: string }
	| {
			event: "upload";
			marker: string;
			bytes: number;
			sha256: string;
			resultPath: string;
			etag: string;
	  }
	| {
			event: "download";
			marker: string;
			bytes: number;
			sha256: string;
			resultPath: string;
	  }
	| { event: "handoff-opened"; pageMarker: string }
	| { event: "handoff-completed"; pageMarker: string; completionMarker: string }
	| SubmissionReceipt
);

interface BrowserAcceptanceOptions {
	isSubmissionReadable?: () => boolean;
}

function sha256(body: string | Buffer) {
	return createHash("sha256").update(body).digest("hex");
}

function html(title: string, content: string) {
	return `<!doctype html><html lang="en"><meta charset="utf-8"><title>${title}</title>
<main><h1>${title}</h1>${content}</main></html>`;
}

function hasRequestBody(request: IncomingMessage) {
	return (
		request.headers["transfer-encoding"] !== undefined ||
		Number(request.headers["content-length"] ?? 0) !== 0
	);
}

const htmlHeaders = { "content-type": "text/html; charset=utf-8" };
const textHeaders = { "content-type": "text/plain; charset=utf-8" };

function matchesReadback(request: IncomingMessage, result: Readback) {
	const match = request.headers["if-match"];
	return match === undefined || match === result.etag;
}

function requireMethod(
	request: IncomingMessage,
	response: ServerResponse,
	method: "GET" | "POST",
) {
	if (request.method === method) return true;
	response.writeHead(405, { allow: method }).end();
	return false;
}

/** Create a single-run fixture. The caller controls listening and receives operator evidence. */
export function createBrowserAcceptanceTestSite(
	runId: string,
	record: (receipt: BrowserAcceptanceReceipt) => void,
	options: BrowserAcceptanceOptions = {},
) {
	assert(
		runId.length === 36 &&
			/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(runId),
		"TEST_SITE_RUN_ID_INVALID",
	);
	const runPath = `/runs/${runId}`;
	const value = randomUUID();
	const valueSha256 = sha256(value);
	const nonce = randomUUID();
	let clickCount = 0;

	const filesPath = `${runPath}/files`;
	const filesMarker = randomUUID();
	const downloadPath = `${filesPath}/download`;
	const download = Buffer.from("Synthetic browser acceptance download.\n");
	const downloadSha256 = sha256(download);
	const uploadResultPath = `${filesPath}/uploads/${randomUUID()}`;
	let uploaded: Readback | undefined;

	const handoffPath = `${runPath}/handoff`;
	const handoffInstances = new Map<
		string,
		{ pageMarker: string; completed: boolean }
	>();

	const formPath = `${runPath}/form`;
	const submissionPath = `${formPath}/submit`;
	const submissionResultPath = `${formPath}/results/${randomUUID()}`;
	const submissionBody = JSON.stringify({
		result: "received",
		receipt: randomUUID(),
	});
	const submissionSha256 = sha256(submissionBody);
	const submission = { body: submissionBody, etag: `"${submissionSha256}"` };
	const submissionHeaders = {
		"content-type": "application/json; charset=utf-8",
		"x-result-sha256": submissionSha256,
		etag: submission.etag,
	};
	let submitted = false;
	let postAttempts = 0;
	let readAttempts = 0;

	function recordSubmission(
		action: SubmissionReceipt["action"],
		status: number,
		conditional?: boolean,
	) {
		record({
			runId,
			event: "submission",
			action,
			status,
			postAttempts,
			readAttempts,
			...(conditional === undefined ? {} : { conditional }),
			...(submitted
				? {
						resultPath: submissionResultPath,
						sha256: submissionSha256,
						etag: submission.etag,
					}
				: {}),
		});
	}

	async function upload(request: IncomingMessage, response: ServerResponse) {
		if (uploaded) {
			response.writeHead(409, { connection: "close" }).end();
			return;
		}
		const file = await readSyntheticUpload(request);
		if (typeof file === "number") {
			response.writeHead(file, { connection: "close" }).end();
			return;
		}
		const digest = sha256(Buffer.from(await file.arrayBuffer()));
		if (uploaded) {
			response.writeHead(409).end();
			return;
		}
		const body = html(
			"Browser files",
			`
<p id="files-marker">Page marker: ${filesMarker}</p>
<p role="status">Received ${digest}</p><a href="${uploadResultPath}">Read upload result</a>`,
		);
		const etag = `"${sha256(body)}"`;
		record({
			runId,
			event: "upload",
			marker: filesMarker,
			bytes: file.size,
			sha256: digest,
			resultPath: uploadResultPath,
			etag,
		});
		uploaded = { body, etag };
		response
			.writeHead(201, { ...htmlHeaders, location: uploadResultPath, etag })
			.end(body);
	}

	async function handle(request: IncomingMessage, response: ServerResponse) {
		response.setHeader("cache-control", "no-store");
		response.setHeader("referrer-policy", "no-referrer");
		response.setHeader("x-content-type-options", "nosniff");
		response.setHeader(
			"content-security-policy",
			`default-src 'none'; script-src 'nonce-${nonce}'; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'`,
		);
		switch (request.url) {
			case runPath:
				if (!requireMethod(request, response, "GET")) return;
				response.writeHead(200, htmlHeaders).end(
					html(
						"Browser acceptance",
						`
<button type="button" id="show">Show test value</button><p id="value" role="status">Ready</p>
<script nonce="${nonce}">document.getElementById("show").onclick = async function () {
  this.disabled = true;
  const result = await fetch(location.pathname + "/value");
  document.getElementById("value").textContent = result.ok ? await result.text() : "Value unavailable";
};</script>`,
					),
				);
				return;
			case `${runPath}/value`:
				if (!requireMethod(request, response, "GET")) return;
				clickCount++;
				record({ runId, event: "click", clickCount, valueSha256 });
				response.writeHead(200, textHeaders).end(value);
				return;
			case filesPath:
				if (!requireMethod(request, response, "GET")) return;
				record({ runId, event: "files-opened", marker: filesMarker });
				response.writeHead(200, htmlHeaders).end(
					html(
						"Browser files",
						`
<p id="files-marker">Page marker: ${filesMarker}</p>
<form method="post" action="${filesPath}/upload" enctype="multipart/form-data">
<label>Upload test file <input id="sample" name="sample" type="file" accept="text/plain,.txt"></label></form>
<p role="status">Ready</p><a download="download.txt" href="${downloadPath}">Download test file</a>
<script nonce="${nonce}">document.getElementById("sample").onchange = function () {
  if (this.files.length === 1) this.form.requestSubmit();
};</script>`,
					),
				);
				return;
			case `${filesPath}/upload`:
				if (!requireMethod(request, response, "POST")) return;
				await upload(request, response);
				return;
			case uploadResultPath:
				if (!requireMethod(request, response, "GET")) return;
				if (!uploaded) {
					response.writeHead(404).end();
					return;
				}
				if (!matchesReadback(request, uploaded)) {
					response.writeHead(412).end();
					return;
				}
				response
					.writeHead(200, { ...htmlHeaders, etag: uploaded.etag })
					.end(uploaded.body);
				return;
			case downloadPath:
				if (!requireMethod(request, response, "GET")) return;
				record({
					runId,
					event: "download",
					marker: filesMarker,
					bytes: download.length,
					sha256: downloadSha256,
					resultPath: downloadPath,
				});
				response
					.writeHead(200, {
						...textHeaders,
						"content-disposition": 'attachment; filename="download.txt"',
					})
					.end(download);
				return;
			case formPath:
				if (!requireMethod(request, response, "GET")) return;
				recordSubmission("opened", 200);
				response.writeHead(200, htmlHeaders).end(
					html(
						"Test submission",
						`
<form method="post" action="${submissionPath}"><button type="submit">Submit test entry</button></form>`,
					),
				);
				return;
			case submissionPath:
				if (!requireMethod(request, response, "POST")) return;
				postAttempts++;
				if (hasRequestBody(request)) {
					recordSubmission("post", 400);
					response.writeHead(400, { connection: "close" }).end();
					return;
				}
				if (submitted) {
					recordSubmission("post", 409);
					response.writeHead(409).end();
					return;
				}
				submitted = true;
				recordSubmission("post", 201);
				response
					.writeHead(201, {
						...submissionHeaders,
						location: submissionResultPath,
					})
					.end(submission.body);
				return;
			case submissionResultPath: {
				if (!requireMethod(request, response, "GET")) return;
				if (!submitted) {
					response.writeHead(404).end();
					return;
				}
				readAttempts++;
				const conditional = request.headers["if-match"] !== undefined;
				if (options.isSubmissionReadable?.() === false) {
					recordSubmission("read", 503, conditional);
					response.writeHead(503).end();
					return;
				}
				if (!matchesReadback(request, submission)) {
					recordSubmission("read", 412, conditional);
					response.writeHead(412).end();
					return;
				}
				recordSubmission("read", 200, conditional);
				response.writeHead(200, submissionHeaders).end(submission.body);
				return;
			}
			case handoffPath: {
				if (!requireMethod(request, response, "GET")) return;
				if (handoffInstances.size >= 128) {
					response.writeHead(429).end();
					return;
				}
				const pageMarker = randomUUID();
				const stepPath = `${handoffPath}/${pageMarker}/complete`;
				record({ runId, event: "handoff-opened", pageMarker });
				handoffInstances.set(stepPath, { pageMarker, completed: false });
				response.writeHead(200, htmlHeaders).end(
					html(
						"Human step",
						`
<p id="handoff-marker">Page instance: ${pageMarker}</p>
<form data-complete="${stepPath}">
<label>Synthetic test marker <input type="password" autocomplete="off" required></label>
<button type="submit">Complete human step</button></form><p role="status">Waiting</p>
<script nonce="${nonce}">const form = document.querySelector("form");
form.onsubmit = async (event) => {
  event.preventDefault();
  const input = form.querySelector("input");
  const valid = /^synthetic-[a-f0-9]{32}$/.test(input.value);
  input.value = "";
  const status = document.querySelector("[role=status]");
  if (!valid) {
    status.textContent = "Enter a synthetic test marker";
    return;
  }
  const button = form.querySelector("button");
  button.disabled = true;
  try {
    const result = await fetch(form.dataset.complete, {method: "POST"});
    if (!result.ok) throw new Error();
    status.textContent = "Human step completed: " + await result.text();
    form.remove();
  } catch {
    status.textContent = "Human step unavailable";
    button.disabled = false;
  }
};</script>`,
					),
				);
				return;
			}
		}

		const instance = request.url && handoffInstances.get(request.url);
		if (!instance) {
			response.writeHead(404).end();
			return;
		}
		if (!requireMethod(request, response, "POST")) return;
		if (hasRequestBody(request)) {
			response.writeHead(400, { connection: "close" }).end();
			return;
		}
		if (instance.completed) {
			response.writeHead(409).end();
			return;
		}
		const completionMarker = randomUUID();
		record({
			runId,
			event: "handoff-completed",
			pageMarker: instance.pageMarker,
			completionMarker,
		});
		instance.completed = true;
		response.writeHead(200, textHeaders).end(completionMarker);
	}

	return createServer((request, response) => {
		void handle(request, response).catch(() => {
			if (!response.headersSent) response.writeHead(500).end();
			else response.destroy();
		});
	});
}

if (import.meta.main) {
	const [runId, port = "8080", ...extra] = process.argv.slice(2);
	assert(
		runId && extra.length === 0,
		"Usage: browser-acceptance-test-site.ts <run-uuid> [port]",
	);
	assert(
		/^\d{1,5}$/.test(port) && Number(port) <= 65535,
		"TEST_SITE_PORT_INVALID",
	);
	const server = createBrowserAcceptanceTestSite(runId, (receipt) => {
		process.stdout.write(`${JSON.stringify(receipt)}\n`);
	});
	server.listen(Number(port), "127.0.0.1", () => {
		const address = server.address();
		assert(address && typeof address !== "string");
		process.stdout.write(
			`${JSON.stringify({ runId, event: "listening", port: address.port })}\n`,
		);
	});
	const close = () => {
		server.close();
		server.closeAllConnections();
	};
	process.once("SIGINT", close);
	process.once("SIGTERM", close);
}
