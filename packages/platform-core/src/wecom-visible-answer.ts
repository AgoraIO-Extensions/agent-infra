/*! @license
 * MIT License
 *
 * Copyright (c) 2025 Nous Research
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */
// Hermes ccd8fab2fa1d830a46cfeefe47c155d5d6a9aeea:
// agent/think_scrubber.py, gateway/stream_consumer_think.py and agent/agent_runtime_helpers.py.
const reasoningNames = [
	"think",
	"thinking",
	"reasoning",
	"thought",
	"reasoning_scratchpad",
	"思考",
	"反思",
	"推理",
	"推敲",
	"mm:think",
];
const openingTags = reasoningNames.map((name) => `<${name}>`);
const closingTags = reasoningNames.map((name) => `</${name}>`);
const reasoningTags = [...openingTags, ...closingTags];
const reasoningTag = reasoningNames.join("|");
const closingPattern = closingTags.join("|");
const findClose = new RegExp(closingPattern, "iu");
const findOpen = new RegExp(openingTags.join("|"), "giu");
const findReasoningTag = new RegExp(`<(/?)(${reasoningTag})>`, "giu");
const longestClosingTag = Math.max(...closingTags.map((tag) => tag.length));
const orphanClosingTag = new RegExp(
	`(?:${closingPattern})[ \\t\\n\\r]*`,
	"giu",
);

// Index complete pairs in one pass so unmatched inline openings cannot cause repeated searches.
function pairedReasoningTags(text: string): Map<number, number> {
	const pairEnds = new Map<number, number>();
	const nextClose = new Map<string, number>();
	for (const tag of Array.from(text.matchAll(findReasoningTag)).reverse()) {
		const name = tag[2]?.toLowerCase() ?? "";
		if (tag[1]) {
			nextClose.set(name, tag.index + tag[0].length);
		} else {
			const end = nextClose.get(name);
			if (end !== undefined) pairEnds.set(tag.index, end);
		}
	}
	return pairEnds;
}

function isBlockBoundary(
	visible: string,
	buffer: string,
	index: number,
): boolean {
	const preceding = buffer.slice(0, index);
	const newline = preceding.lastIndexOf("\n");
	if (newline !== -1) return !preceding.slice(newline + 1).trim();
	// Indentation may already have been emitted before the split tag arrives.
	return (
		!visible.slice(visible.lastIndexOf("\n") + 1).trim() && !preceding.trim()
	);
}

/** Replay the original delta boundaries. A trailing possible tag stays hidden until its next delta. */
export function projectWecomVisibleDeltas(deltas: readonly string[]): string {
	let visible = "";
	let held = "";
	let inside = false;
	for (const delta of deltas) {
		let buffer = held + delta;
		held = "";
		const bufferedLength = buffer.length;
		const pairEnds = findClose.test(buffer)
			? pairedReasoningTags(buffer)
			: null;
		while (buffer) {
			if (inside) {
				const close = findClose.exec(buffer);
				if (!close) {
					held = buffer.slice(-longestClosingTag);
					break;
				}
				inside = false;
				buffer = buffer.slice(close.index + close[0].length);
				continue;
			}
			const offset = bufferedLength - buffer.length;
			// The Agent scrubber removes complete pairs even in the middle of a line.
			const open = buffer
				.matchAll(findOpen)
				.find(
					(match) =>
						pairEnds?.has(offset + match.index) ||
						isBlockBoundary(visible, buffer, match.index),
				);
			if (open) {
				const pairEnd = pairEnds?.get(offset + open.index);
				visible += buffer.slice(0, open.index).replace(orphanClosingTag, "");
				inside = pairEnd === undefined;
				buffer = buffer.slice(
					pairEnd === undefined
						? open.index + open[0].length
						: pairEnd - offset,
				);
				continue;
			}
			// The Agent scrubber holds partial tags and removes completed orphan closers.
			const lastAngle = buffer.lastIndexOf("<");
			const suffix = lastAngle < 0 ? "" : buffer.slice(lastAngle).toLowerCase();
			if (
				suffix &&
				reasoningTags.some((tag) => tag !== suffix && tag.startsWith(suffix))
			) {
				visible += buffer.slice(0, lastAngle).replace(orphanClosingTag, "");
				held = buffer.slice(lastAngle);
			} else {
				visible += buffer.replace(orphanClosingTag, "");
			}
			break;
		}
	}
	return visible;
}

const toolNames = [
	"tool_call",
	"tool_calls",
	"tool_result",
	"function_call",
	"function_calls",
	"toolcall",
];
const namespace = "(?:[\\p{L}\\p{N}_.-]+:)?";
const boundary = "(?![\\p{L}\\p{N}_])";
const toolTag = `${namespace}(?:${toolNames.join("|")})`;
const finalPatterns = [
	...reasoningNames.map((name) => new RegExp(`<${name}>.*?</${name}>`, "gisu")),
	...toolNames.map(
		(name) =>
			new RegExp(
				`<${namespace}${name}${boundary}[^>]*>.*?</${namespace}${name}>`,
				"gisu",
			),
	),
	/(?<![^\n\r.!?:])[ \t]*<function\b[^>]*\bname\s*=[^>]*>.*?<\/function>/gisu,
	new RegExp(
		`(?:^|\\n)[ \\t]*<(?:${reasoningTag})${boundary}[^>]*>.*$`,
		"gisu",
	),
	new RegExp(`</?(?:${reasoningTag})>\\s*`, "giu"),
	new RegExp(
		`</${namespace}(?:${[...toolNames, "function"].join("|")})>\\s*`,
		"giu",
	),
	new RegExp(
		`(?:^|\\n)[ \\t]*<${toolTag}${boundary}[^>]*>.*$` +
			"|(?:^|\\n)[ \\t]*[\\p{L}\\p{N}_.:-]*</?arg_(?:key|value)\\b[^\\n]*" +
			"|(?:^|\\n)[^\\n<]*</arg_(?:key|value)>[ \\t\\r]*(?=\\n|$)",
		"gisu",
	),
];

/** Clean the authoritative completed answer in Hermes' final-response order. */
export function cleanWecomFinalAnswer(text: string): string {
	let visible = text;
	for (const pattern of finalPatterns) visible = visible.replace(pattern, "");
	return visible.trim();
}
