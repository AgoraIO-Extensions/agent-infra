// Minimal shell reading for hook guards: split a command line into simple
// commands and tokenize each one. It recognises quotes, backslash escapes,
// command separators and `sh -c '<inner>'` wrappers; it is not a full parser.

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

// stripPrefixes() drops the assignments and wrappers in front of a command,
// collecting the assignments: they set the environment of that command only.
function stripPrefixes(words, env = {}) {
	let rest = [...words];
	while (rest.length > 0) {
		const assignment = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s.exec(rest[0]);
		if (assignment) {
			env[assignment[1]] = assignment[2];
			rest = rest.slice(1);
		} else if (prefixes.has(rest[0])) rest = rest.slice(1);
		else break;
	}
	return rest;
}

// commandsWithEnv() is simpleCommands() with the variables assigned in front
// of each command; a wrapped `sh -c` script inherits its wrapper's.
export function commandsWithEnv(text, depth = 0, outer = {}) {
	const commands = [];
	let words = [];
	const flush = () => {
		const env = { ...outer };
		const argv = stripPrefixes(words, env);
		words = [];
		if (argv.length === 0) return;
		const shell = argv[0].split("/").at(-1);
		const flag = argv.findIndex((word) => /^-[a-z]*c[a-z]*$/.test(word));
		if (wrappers.has(argv[0]) || wrappers.has(shell)) {
			if (flag > 0 && argv[flag + 1] !== undefined && depth < 3) {
				commands.push(...commandsWithEnv(argv[flag + 1], depth + 1, env));
				return;
			}
		}
		commands.push({ argv, env });
	};
	for (const token of lex(text)) {
		if (token.op) flush();
		else words.push(token.word);
	}
	flush();
	return commands;
}

export function simpleCommands(text) {
	return commandsWithEnv(text).map((command) => command.argv);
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
