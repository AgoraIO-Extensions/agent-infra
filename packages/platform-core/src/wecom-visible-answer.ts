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
const reasoningTag = reasoningNames.join("|");
const reasoningTagAlternatives = reasoningNames.map((name) => `(${name})`);
const attributeAtom = `(?:[^"'<>]|"[^"]*"|'[^']*')`;
const attributes = `(?:\\s${attributeAtom}*)?`;
const tagEnd = `${attributes}/?>`;
const reasoningNamePrefixes = new Set(
	reasoningNames.flatMap((name) =>
		[`<${name}`, `</${name}`].flatMap((start) =>
			Array.from({ length: start.length }, (_, index) =>
				start.slice(0, index + 1),
			),
		),
	),
);
const incompleteTag = `(?:${[...reasoningNamePrefixes].join("|")}|</?(?:${reasoningTag})(?:\\s${attributeAtom}*(?:"[^"]*|'[^']*)?|/))$`;
const findReasoningTag = new RegExp(
	`<(/?)(?:${reasoningTagAlternatives.join("|")})${tagEnd}|${incompleteTag}`,
	"giu",
);

const boundary = "(?![\\p{L}\\p{N}_])";
const lineReasoningOpening = `(?:^|\\n)[ \\t]*<(?:${reasoningTag})${attributes}(?<!/)>`;
const lineTagBoundary = /(?:^|\n)[ \t]*(?=<)/gu;

type ReasoningRange = { start: number; end: number };
type ReasoningOpening = { start: number; end?: number; firstClose?: number };

function parseReasoningTags(text: string) {
	const openings: ReasoningOpening[] = [];
	const pending = new Map<number, ReasoningRange[]>();
	const firstCloseByName = new Map<number, number>();
	let incompleteStart: number | undefined;
	for (const tag of Array.from(text.matchAll(findReasoningTag)).reverse()) {
		const slash = tag[1];
		if (slash === undefined) {
			incompleteStart = tag.index;
			continue;
		}
		// The matched alternative is the same even for Unicode-equivalent spellings.
		const nameIndex = tag.findIndex(
			(value, index) => index >= 2 && value !== undefined,
		);
		const closers = pending.get(nameIndex) ?? [];
		const end = tag.index + tag[0].length;
		if (slash) {
			closers.push({ start: tag.index, end });
			pending.set(nameIndex, closers);
			firstCloseByName.set(nameIndex, end);
		} else {
			openings.push({
				start: tag.index,
				end: tag[0].endsWith("/>") ? end : closers.pop()?.end,
				firstClose: firstCloseByName.get(nameIndex),
			});
		}
	}
	return {
		openings: openings.reverse(),
		orphanClosers: [...pending.values()]
			.flat()
			.sort((left, right) => left.start - right.start),
		incompleteStart,
	};
}

function mergeReasoningRanges(ranges: ReasoningRange[]): ReasoningRange[] {
	const merged: ReasoningRange[] = [];
	for (const range of ranges.sort((left, right) => left.start - right.start)) {
		const previous = merged.at(-1);
		if (previous && previous.end >= range.start)
			previous.end = Math.max(previous.end, range.end);
		else merged.push({ ...range });
	}
	return merged;
}

function reasoningRanges(
	openings: readonly ReasoningOpening[],
	pendingEnd?: number,
): ReasoningRange[] {
	const ranges: ReasoningRange[] = [];
	for (const opening of openings) {
		// A final with only an inner close still hides the prefix the legacy rule removed.
		const end = opening.end ?? pendingEnd ?? opening.firstClose;
		if (end !== undefined) ranges.push({ start: opening.start, end });
	}
	return mergeReasoningRanges(ranges);
}

function removeReasoningRanges(
	text: string,
	ranges: readonly ReasoningRange[],
): string {
	let visible = "";
	let cursor = 0;
	for (const range of ranges) {
		visible += text.slice(cursor, range.start);
		cursor = range.end;
	}
	return visible + text.slice(cursor);
}

/** Project the available prefix, withholding text after a possible reasoning opener. */
export function projectWecomVisibleDeltas(deltas: readonly string[]): string {
	const text = deltas.join("");
	const { openings, orphanClosers, incompleteStart } = parseReasoningTags(text);
	const ranges = reasoningRanges(openings, text.length);
	const extraRanges: ReasoningRange[] = [];
	if (incompleteStart !== undefined)
		extraRanges.push({ start: incompleteStart, end: text.length });

	let nextRange = 0;
	let nextCloser = 0;
	let deltaEnd = 0;
	for (const delta of deltas) {
		deltaEnd += delta.length;
		let closer = orphanClosers[nextCloser];
		while (closer && closer.end <= deltaEnd) {
			while (
				(ranges[nextRange]?.end ?? Number.POSITIVE_INFINITY) <= closer.start
			)
				nextRange++;
			if (
				(ranges[nextRange]?.start ?? Number.POSITIVE_INFINITY) > closer.start
			) {
				// Preserve whitespace from later deltas after an orphan close.
				const suffix = /^[ \t\n\r]*/u.exec(text.slice(closer.end, deltaEnd));
				extraRanges.push({
					start: closer.start,
					end: closer.end + (suffix?.[0].length ?? 0),
				});
			}
			closer = orphanClosers[++nextCloser];
		}
	}
	return removeReasoningRanges(
		text,
		mergeReasoningRanges([...ranges, ...extraRanges]),
	);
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
const toolTag = `${namespace}(?:${toolNames.join("|")})`;
const completedToolPatterns = [
	...toolNames.map(
		(name) =>
			new RegExp(
				`<${namespace}${name}${boundary}[^>]*>.*?</${namespace}${name}>`,
				"gisu",
			),
	),
	/(?<![^\n\r.!?:])[ \t]*<function\b[^>]*\bname\s*=[^>]*>.*?<\/function>/gisu,
];
const finalPatterns = [
	new RegExp(`${lineReasoningOpening}.*$`, "gisu"),
	new RegExp(`</?(?:${reasoningTag})${tagEnd}\\s*`, "giu"),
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

// Store the offsets of unfinished original line openings covered by removed reasoning.
function coveredLineBoundaries(
	text: string,
	openings: readonly ReasoningOpening[],
	ranges: readonly ReasoningRange[],
): number[] {
	if (ranges.length === 0) return [];
	const unfinished = new Set(
		openings
			.filter(
				(opening) =>
					opening.end === undefined && opening.firstClose === undefined,
			)
			.map((opening) => opening.start),
	);

	const boundaries: number[] = [];
	let nextRange = 0;
	let removed = 0;
	for (const linePrefix of text.matchAll(lineTagBoundary)) {
		const start = linePrefix.index + linePrefix[0].length;
		if (!unfinished.has(start)) continue;
		let range = ranges[nextRange];
		while (range && range.end <= start) {
			removed += range.end - range.start;
			range = ranges[++nextRange];
		}
		if (!range) break;
		if (range.start <= start) {
			const offset = range.start - removed;
			if (boundaries.at(-1) !== offset) boundaries.push(offset);
		}
	}
	return boundaries;
}

function stripCompletedTools(
	initialText: string,
	initialBoundaries: readonly number[],
): { text: string; boundaries: readonly number[] } {
	let text = initialText;
	let boundaries = initialBoundaries;
	for (const pattern of completedToolPatterns) {
		if (boundaries.length === 0) {
			text = text.replace(pattern, "");
			continue;
		}
		let cursor = 0;
		let nextBoundary = 0;
		let removed = 0;
		let visible = "";
		const carried: number[] = [];
		for (const match of text.matchAll(pattern)) {
			const end = match.index + match[0].length;
			visible += text.slice(cursor, match.index);
			let offset = boundaries[nextBoundary];
			while (offset !== undefined && offset < end) {
				if (offset <= match.index) carried.push(offset - removed);
				offset = boundaries[++nextBoundary];
			}
			removed += match[0].length;
			cursor = end;
		}
		for (const offset of boundaries.slice(nextBoundary))
			carried.push(offset - removed);
		text = visible + text.slice(cursor);
		boundaries = carried;
	}
	return { text, boundaries };
}

/** Hide matched reasoning and keep the remaining Hermes completion stages in order. */
export function cleanWecomFinalAnswer(text: string): string {
	const { openings } = parseReasoningTags(text);
	const ranges = reasoningRanges(openings);
	const boundaries = coveredLineBoundaries(text, openings, ranges);
	const cleaned = stripCompletedTools(
		removeReasoningRanges(text, ranges),
		boundaries,
	);
	let visible = cleaned.text.slice(0, cleaned.boundaries[0]);
	for (const pattern of finalPatterns) visible = visible.replace(pattern, "");
	return visible.trim();
}
