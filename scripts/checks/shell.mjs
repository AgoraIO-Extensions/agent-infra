// Minimal shell reading for hook guards: split a command line into simple
// commands and tokenize each one. It recognises quotes, backslash escapes,
// command separators, words that open a compound command and
// `sh -c '<inner>'` wrappers; it is not a full parser.

const separators = new Set(["&&", "||", ";", "|", "&", "\n"]);

export function lex(text) {
	const tokens = [];
	let current = "";
	let started = false;
	let quote = null;
	const push = () => {
		if (started) tokens.push({ word: current });
		current = "";
		started = false;
	};
	for (let index = 0; index < text.length; index += 1) {
		const char = text[index];
		if (quote) {
			if (char === quote) quote = null;
			else if (char === "\\" && quote === '"' && index + 1 < text.length) {
				index += 1;
				current += text[index];
			} else current += char;
			continue;
		}
		if (char === "'" || char === '"') {
			quote = char;
			started = true;
			continue;
		}
		if (char === "\\" && index + 1 < text.length) {
			index += 1;
			if (text[index] !== "\n") {
				current += text[index];
				started = true;
			}
			continue;
		}
		const pair = text.slice(index, index + 2);
		if (pair === "&&" || pair === "||") {
			push();
			tokens.push({ op: pair });
			index += 1;
			continue;
		}
		if (separators.has(char)) {
			push();
			tokens.push({ op: char });
			continue;
		}
		if (/\s/.test(char)) {
			push();
			continue;
		}
		current += char;
		started = true;
	}
	push();
	return tokens;
}

const wrappers = new Set([
	"sh",
	"bash",
	"zsh",
	"/bin/sh",
	"/bin/bash",
	"/bin/zsh",
]);
const prefixes = new Set(["env", "command", "exec", "nohup", "time", "sudo"]);
// Words that open a compound command; a leading `(` may also be glued to
// the first word, as in `(cd a && b)`.
const openers = new Set([
	"!",
	"{",
	"if",
	"then",
	"else",
	"elif",
	"while",
	"until",
	"do",
]);

function stripPrefixes(words) {
	const argv = [...words];
	let compound = false;
	while (argv.length > 0) {
		if (openers.has(argv[0]) || argv[0].startsWith("(")) {
			compound = true;
			argv[0] = openers.has(argv[0]) ? "" : argv[0].replace(/^\(+/, "");
		}
		if (
			argv[0] === "" ||
			/^[A-Za-z_][A-Za-z0-9_]*=/.test(argv[0]) ||
			prefixes.has(argv[0])
		)
			argv.shift();
		else break;
	}
	return { argv, compound };
}

// shellCommands() lists the simple commands of a command line in order, each
// with the operator before it (`op`, "" at the start). Words that open a
// compound command are dropped and the command is marked `compound`. A
// script run through `sh -c` stays one entry whose `script` lists its own
// commands, so a caller can keep, for example, a `cd` inside that shell from
// applying to the commands after it.
export function shellCommands(text) {
	return readCommands(text, 0);
}

function readCommands(text, depth) {
	const commands = [];
	let words = [];
	// A newline right after `&&`, `||` or `|` continues the command, so the
	// first operator since the last command is the one that counts.
	let op = "";
	const flush = () => {
		const { argv, compound } = stripPrefixes(words);
		words = [];
		if (argv.length === 0 && !compound) return;
		const command = { argv, op, ...(compound ? { compound } : {}) };
		op = null;
		const shell = argv[0]?.split("/").at(-1);
		const flag = argv.findIndex((word) => /^-[a-z]*c[a-z]*$/.test(word));
		if (
			(wrappers.has(argv[0]) || wrappers.has(shell)) &&
			flag > 0 &&
			argv[flag + 1] !== undefined &&
			depth < 3
		)
			command.script = readCommands(argv[flag + 1], depth + 1);
		commands.push(command);
	};
	for (const token of lex(text)) {
		if (token.op) {
			flush();
			op ??= token.op;
		} else words.push(token.word);
	}
	flush();
	return commands;
}

export function simpleCommands(text) {
	const flatten = (commands) =>
		commands.flatMap(({ argv, script }) => {
			if (script) return flatten(script);
			return argv.length > 0 ? [argv] : [];
		});
	return flatten(shellCommands(text));
}

export function optionValues(argv, names) {
	const values = [];
	for (let index = 0; index < argv.length; index += 1) {
		const word = argv[index];
		for (const name of names) {
			if (word === name && index + 1 < argv.length)
				values.push(argv[index + 1]);
			else if (name.startsWith("--") && word.startsWith(`${name}=`))
				values.push(word.slice(name.length + 1));
		}
	}
	return values;
}

export function hasFlag(argv, names) {
	return argv.some((word) =>
		names.some((name) => word === name || word.startsWith(`${name}=`)),
	);
}
