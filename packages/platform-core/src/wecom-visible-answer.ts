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
const findOpen = new RegExp(openingTags.join("|"), "iu");
const findReasoningTag = new RegExp(`<(/?)(${reasoningTag})>`, "giu");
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

/** Project the available prefix, withholding text after a possible reasoning opener. */
export function projectWecomVisibleDeltas(deltas: readonly string[]): string {
	const text = deltas.join("");
	const pairEnds = pairedReasoningTags(text);
	let visible = "";
	let cursor = 0;
	let deltaEnd = 0;
	for (const delta of deltas) {
		deltaEnd += delta.length;
		while (cursor < deltaEnd) {
			const buffer = text.slice(cursor, deltaEnd);
			const open = findOpen.exec(buffer);
			if (open) {
				const pairEnd = pairEnds.get(cursor + open.index);
				visible += buffer.slice(0, open.index).replace(orphanClosingTag, "");
				// Only emit the suffix once a later delta makes it safe to do so.
				if (pairEnd === undefined) return visible;
				cursor = pairEnd;
				continue;
			}
			// Keep the original delta boundaries when removing orphan closing tags.
			const lastAngle = buffer.lastIndexOf("<");
			const suffix = lastAngle < 0 ? "" : buffer.slice(lastAngle).toLowerCase();
			if (
				suffix &&
				reasoningTags.some((tag) => tag !== suffix && tag.startsWith(suffix))
			) {
				visible += buffer.slice(0, lastAngle).replace(orphanClosingTag, "");
				cursor += lastAngle;
			} else {
				visible += buffer.replace(orphanClosingTag, "");
				cursor = deltaEnd;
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
