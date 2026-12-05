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
const reasoningTagAlternatives = reasoningNames
	.map((name) => `(${name})`)
	.join("|");
// XML 1.0 NameStartChar and NameChar. Case folding applies to tag names only.
// https://www.w3.org/TR/xml/#NT-Name
const xmlNameStartChars = String.raw`:A-Z_a-z\u00C0-\u00D6\u00D8-\u00F6\u00F8-\u02FF\u0370-\u037D\u037F-\u1FFF\u200C-\u200D\u2070-\u218F\u2C00-\u2FEF\u3001-\uD7FF\uF900-\uFDCF\uFDF0-\uFFFD\u{10000}-\u{EFFFF}`;
const xmlNameChars =
	xmlNameStartChars + String.raw`0-9.\u00B7\u0300-\u036F\u203F-\u2040-`;
const xmlNameStart = new RegExp(`[${xmlNameStartChars}]`, "u");
const xmlNameCharacter = new RegExp(`[${xmlNameChars}]`, "u");
const whitespaceCharacter = /\s/u;
const unquotedAttributeCharacter = /[^\s"'<>]/u;
// U+D800–U+DB7F can begin a UTF-16 pair in the XML name range U+10000–U+EFFFF.
const supplementaryNamePrefix = /[\uD800-\uDB7F]/u;
const findReasoningHead = new RegExp(
	`<(/?)(?:${reasoningTagAlternatives})(?=[\\s/>]|$)`,
	"giu",
);
const reasoningNamePrefixes = new Set(
	reasoningNames.flatMap((name) =>
		[`<${name}`, `</${name}`].flatMap((start) =>
			Array.from({ length: start.length }, (_, index) =>
				start.slice(0, index + 1),
			),
		),
	),
);
const trailingNamePrefix = `(?:${[...reasoningNamePrefixes].join("|")})$`;
const findIncompleteName = new RegExp(trailingNamePrefix, "iu");
const possibleReasoningTag = new RegExp(
	`</?(?:${reasoningTag})(?=[\\s/>]|$)|${trailingNamePrefix}`,
	"iu",
);

const boundary = "(?![\\p{L}\\p{N}_])";
const lineTagBoundary = /(?:^|\n)[ \t]*(?=<)/gu;

type ReasoningRange = { start: number; end: number };
type ReasoningToken = ReasoningRange & {
	nameIndex: number;
	kind: "open" | "close" | "selfClosing" | "literal";
};
type ReasoningOpening = { start: number; end?: number; firstClose?: number };

const tailState = {
	afterTagNameOrQuotedValue: 1,
	afterWhitespace: 2,
	inName: 4,
	afterName: 8,
	beforeValue: 16,
	inUnquotedValue: 32,
	afterSlash: 64,
};
const canEndTail =
	tailState.afterTagNameOrQuotedValue |
	tailState.afterWhitespace |
	tailState.inName |
	tailState.inUnquotedValue;

function advanceTagTail(state: number, character: string): number {
	// A character can be both XML NameChar and JavaScript whitespace.
	// Keep the distinct states once each instead of retrying how the prefix was divided.
	let next = 0;
	if (whitespaceCharacter.test(character)) {
		if (state & canEndTail) next |= tailState.afterWhitespace;
		if (state & (tailState.inName | tailState.afterName))
			next |= tailState.afterName;
		if (state & tailState.beforeValue) next |= tailState.beforeValue;
	}
	if (
		(state & tailState.afterWhitespace && xmlNameStart.test(character)) ||
		(state & tailState.inName && xmlNameCharacter.test(character))
	)
		next |= tailState.inName;
	if (character === "=" && state & (tailState.inName | tailState.afterName))
		next |= tailState.beforeValue;
	if (character === "/" && state & canEndTail) next |= tailState.afterSlash;
	if (
		state & (tailState.beforeValue | tailState.inUnquotedValue) &&
		unquotedAttributeCharacter.test(character)
	)
		next |= tailState.inUnquotedValue;
	return next;
}

type TagTail = {
	end?: number;
	quotedThrough?: number;
	incomplete?: boolean;
	unterminatedValueStart?: number;
};

function scanTagTail(text: string, start: number): TagTail {
	let state = tailState.afterTagNameOrQuotedValue;
	let quotedThrough: number | undefined;
	for (let offset = start; offset < text.length; ) {
		const character = String.fromCodePoint(text.codePointAt(offset) ?? 0);
		if (character === ">" && state & (canEndTail | tailState.afterSlash))
			return { end: offset + 1 };
		if (
			(character === '"' || character === "'") &&
			state & tailState.beforeValue
		) {
			// Closed values shield their contents from later head scans.
			const close = text.indexOf(character, offset + 1);
			if (close === -1)
				return {
					quotedThrough,
					incomplete: true,
					unterminatedValueStart: offset + 1,
				};
			quotedThrough = close + 1;
			offset = quotedThrough;
			state = tailState.afterTagNameOrQuotedValue;
			continue;
		}
		const next = advanceTagTail(state, character);
		if (next === 0)
			return {
				quotedThrough,
				incomplete:
					offset + 1 === text.length &&
					Boolean(state & (tailState.afterWhitespace | tailState.inName)) &&
					supplementaryNamePrefix.test(character),
			};
		state = next;
		offset += character.length;
	}
	return { quotedThrough, incomplete: true };
}

type IncompleteReasoningTag = {
	start: number;
	unterminatedOpeningValue?: string;
};

function scanReasoningTags(text: string) {
	const tokens: ReasoningToken[] = [];
	let incomplete: IncompleteReasoningTag | undefined;
	let unresolvedClosingValue: number | undefined;
	let shieldedUntil = 0;
	for (const head of text.matchAll(findReasoningHead)) {
		if (head.index < shieldedUntil) continue;
		const start = head.index;
		const headEnd = start + head[0].length;
		const closing = head[1] === "/";
		const nameIndex =
			head.findIndex((value, index) => index >= 2 && value !== undefined) - 2;
		const tail = scanTagTail(text, headEnd);
		if (tail.end !== undefined) {
			let kind: ReasoningToken["kind"];
			if (closing) {
				kind =
					text.slice(headEnd, tail.end - 1).trim() === "" ? "close" : "literal";
			} else {
				kind = text[tail.end - 2] === "/" ? "selfClosing" : "open";
			}
			tokens.push({ start, end: tail.end, nameIndex, kind });
			shieldedUntil = tail.end;
			continue;
		}
		if (tail.quotedThrough !== undefined) {
			tokens.push({
				start,
				end: tail.quotedThrough,
				nameIndex,
				kind: "literal",
			});
			shieldedUntil = tail.quotedThrough;
		}
		if (!tail.incomplete) continue;
		const valueStart = tail.unterminatedValueStart;
		if (!closing) {
			incomplete ??= {
				start,
				unterminatedOpeningValue:
					valueStart === undefined ? undefined : text.slice(valueStart),
			};
		} else if (
			valueStart !== undefined &&
			unresolvedClosingValue === undefined
		) {
			const possibleTag = possibleReasoningTag.exec(text.slice(valueStart));
			if (possibleTag) unresolvedClosingValue = valueStart + possibleTag.index;
		} else if (text.slice(headEnd).trim() === "") {
			incomplete ??= { start };
		}
	}
	const lastPrefix = findIncompleteName.exec(text);
	if (!incomplete && lastPrefix && lastPrefix.index >= shieldedUntil)
		incomplete = { start: lastPrefix.index };
	return { tokens, incomplete, unresolvedClosingValue };
}

function parseReasoningTags(tokens: readonly ReasoningToken[]) {
	const openings: ReasoningOpening[] = [];
	const pending = new Map<number, ReasoningRange[]>();
	const firstCloseByName = new Map<number, number>();
	for (const { kind, nameIndex, start, end } of tokens.toReversed()) {
		if (kind === "literal") continue;
		const closers = pending.get(nameIndex) ?? [];
		if (kind === "close") {
			closers.push({ start, end });
			pending.set(nameIndex, closers);
			firstCloseByName.set(nameIndex, end);
		} else {
			openings.push({
				start,
				end: kind === "selfClosing" ? end : closers.pop()?.end,
				firstClose: firstCloseByName.get(nameIndex),
			});
		}
	}
	return {
		openings: openings.reverse(),
		orphanClosers: [...pending.values()]
			.flat()
			.sort((left, right) => left.start - right.start),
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
	const { tokens, incomplete, unresolvedClosingValue } =
		scanReasoningTags(text);
	const { openings, orphanClosers } = parseReasoningTags(tokens);
	const ranges = reasoningRanges(openings, text.length);
	const extraRanges: ReasoningRange[] = [];
	if (incomplete)
		extraRanges.push({ start: incomplete.start, end: text.length });
	if (unresolvedClosingValue !== undefined)
		extraRanges.push({ start: unresolvedClosingValue, end: text.length });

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
const finalToolPatterns = [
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

type FinalReasoningMarker = ReasoningRange & { lineStart?: number };
type FinalProjection = {
	text: string;
	markers: readonly FinalReasoningMarker[];
};

function originalReasoningMarkers(
	text: string,
	tokens: readonly ReasoningToken[],
	openings: readonly ReasoningOpening[],
	incomplete: IncompleteReasoningTag | undefined,
): FinalReasoningMarker[] {
	const lineStarts = new Map<number, number>();
	for (const prefix of text.matchAll(lineTagBoundary))
		lineStarts.set(prefix.index + prefix[0].length, prefix.index);

	const unfinished = new Set(
		openings
			.filter(
				({ end, firstClose }) => end === undefined && firstClose === undefined,
			)
			.map(({ start }) => start),
	);
	const markers: FinalReasoningMarker[] = tokens
		.filter(({ kind }) => kind !== "literal")
		.map(({ start, end }) => ({
			start,
			end,
			lineStart: unfinished.has(start) ? lineStarts.get(start) : undefined,
		}));
	if (incomplete?.unterminatedOpeningValue?.includes(">")) {
		const { start } = incomplete;
		const lineStart = lineStarts.get(start);
		if (lineStart !== undefined) markers.push({ start, end: start, lineStart });
	}
	return markers.sort((left, right) => left.start - right.start);
}

// Each offset stream is in source order. Points inside a deletion collapse to its start.
function projectOffsets(ranges: readonly ReasoningRange[]) {
	let next = 0;
	let removed = 0;
	return (offset: number) => {
		let range = ranges[next];
		while (range && range.end <= offset) {
			removed += range.end - range.start;
			range = ranges[++next];
		}
		const covered = range && range.start <= offset ? range : undefined;
		return { offset: (covered?.start ?? offset) - removed, covered };
	};
}

function omitFinalRanges(
	projection: FinalProjection,
	ranges: readonly ReasoningRange[],
	preserveCoveredLineStarts: boolean,
): FinalProjection {
	if (ranges.length === 0) return projection;
	const projectStart = projectOffsets(ranges);
	const projectEnd = projectOffsets(ranges);
	const projectLine = projectOffsets(ranges);
	const markers: FinalReasoningMarker[] = [];
	for (const marker of projection.markers) {
		const { offset: start, covered } = projectStart(marker.start);
		const end = projectEnd(marker.end).offset;
		const lineStart =
			marker.lineStart === undefined
				? undefined
				: projectLine(marker.lineStart).offset;

		if (!covered) {
			markers.push({ start, end, lineStart });
		} else if (lineStart !== undefined && preserveCoveredLineStarts) {
			markers.push({ start, end: start, lineStart: start });
		} else if (
			lineStart !== undefined &&
			marker.start === marker.end &&
			marker.start === covered.start
		) {
			// The collapsed boundary precedes the tool starting at the same output offset.
			markers.push({ start, end: start, lineStart });
		}
	}
	return { text: removeReasoningRanges(projection.text, ranges), markers };
}

function stripCompletedTools(initial: FinalProjection): FinalProjection {
	let projection = initial;
	for (const pattern of completedToolPatterns) {
		const ranges = Array.from(projection.text.matchAll(pattern), (match) => ({
			start: match.index,
			end: match.index + match[0].length,
		}));
		projection = omitFinalRanges(projection, ranges, false);
	}
	return projection;
}

function stripRemainingReasoningTags({
	text,
	markers,
}: FinalProjection): string {
	let cutoff = text.length;
	for (const { lineStart } of markers)
		if (lineStart !== undefined) cutoff = Math.min(cutoff, lineStart);
	const prefix = text.slice(0, cutoff);
	const removed: ReasoningRange[] = [];
	for (const { start, end } of markers) {
		if (start >= cutoff) break;
		if (start === end) continue;
		const whitespace = /^\s*/u.exec(prefix.slice(end))?.[0].length ?? 0;
		removed.push({ start, end: end + whitespace });
	}
	return removeReasoningRanges(prefix, removed);
}

/** Hide matched reasoning and keep the remaining Hermes completion stages in order. */
export function cleanWecomFinalAnswer(text: string): string {
	const { tokens, incomplete } = scanReasoningTags(text);
	const { openings } = parseReasoningTags(tokens);
	const markers = originalReasoningMarkers(text, tokens, openings, incomplete);
	const withoutReasoning = omitFinalRanges(
		{ text, markers },
		reasoningRanges(openings),
		true,
	);
	let visible = stripRemainingReasoningTags(
		stripCompletedTools(withoutReasoning),
	);
	for (const pattern of finalToolPatterns)
		visible = visible.replace(pattern, "");
	return visible.trim();
}
