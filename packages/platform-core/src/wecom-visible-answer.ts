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
const findReasoningTag = new RegExp(`<(/?)(${reasoningTag})>`, "giu");
const orphanClosingTag = new RegExp(
	`(?:${closingPattern})[ \\t\\n\\r]*`,
	"giu",
);

type ReasoningRange = { start: number; end: number };
type ReasoningOpening = { start: number; end?: number };

function reasoningRanges(
	text: string,
	hideUnclosed: boolean,
): ReasoningRange[] {
	const openings: ReasoningOpening[] = [];
	const openByName = new Map<string, ReasoningOpening[]>();
	for (const tag of text.matchAll(findReasoningTag)) {
		const name = tag[2]?.toLowerCase() ?? "";
		const stack = openByName.get(name) ?? [];
		if (tag[1]) {
			const matched = stack.pop();
			if (matched) matched.end = tag.index + tag[0].length;
		} else {
			const opening = { start: tag.index };
			openings.push(opening);
			stack.push(opening);
			openByName.set(name, stack);
		}
	}

	// Crossed pairs may overlap. Keep the text hidden until all covering pairs end.
	const ranges: ReasoningRange[] = [];
	for (const opening of openings) {
		if (opening.end === undefined && !hideUnclosed) continue;
		const end = opening.end ?? text.length;
		const previous = ranges.at(-1);
		if (previous && previous.end >= opening.start)
			previous.end = Math.max(previous.end, end);
		else ranges.push({ start: opening.start, end });
	}
	return ranges;
}

/** Project the available prefix, withholding text after a possible reasoning opener. */
export function projectWecomVisibleDeltas(deltas: readonly string[]): string {
	const text = deltas.join("");
	const ranges = reasoningRanges(text, true);
	let visible = "";
	let cursor = 0;
	let deltaEnd = 0;
	let nextRange = 0;
	for (const delta of deltas) {
		deltaEnd += delta.length;
		while (cursor < deltaEnd) {
			const range = ranges[nextRange];
			if (range && range.start < deltaEnd) {
				visible += text
					.slice(cursor, range.start)
					.replace(orphanClosingTag, "");
				cursor = range.end;
				nextRange++;
				continue;
			}
			const buffer = text.slice(cursor, deltaEnd);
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

/** Hide matched reasoning ranges, then retain Hermes' remaining final-response rules. */
export function cleanWecomFinalAnswer(text: string): string {
	let visible = "";
	let cursor = 0;
	for (const range of reasoningRanges(text, false)) {
		visible += text.slice(cursor, range.start);
		cursor = range.end;
	}
	visible += text.slice(cursor);
	for (const pattern of finalPatterns) visible = visible.replace(pattern, "");
	return visible.trim();
}
