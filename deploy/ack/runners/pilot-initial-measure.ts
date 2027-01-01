import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { type BigIntStats, closeSync, constants, fstatSync, globSync, lstatSync, openSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root=fileURLToPath(new URL("../../../",import.meta.url));
const sha256=(bytes:Buffer|string)=>createHash("sha256").update(bytes).digest("hex");

// Recompute the executable's identity and the actual reviewed source set.
// No filename or include list comes from an approval or an installer.
const measured=new Map<string,{identity:string;digest:string}>();
function fileDigest(path:string) {
	const identity=(stat:BigIntStats)=>{
		assert(stat.isFile());
		return [stat.dev,stat.ino,stat.ctimeNs,stat.size].join("/");
	};
	const before=identity(lstatSync(path,{bigint:true}));
	assert(realpathSync(path)===path);
	const previous=measured.get(path);
	if(previous) {
		assert(previous.identity===before);
		return previous.digest;
	}
	const fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
	try {
		assert(before===identity(fstatSync(fd,{bigint:true})));
		const digest=sha256(readFileSync(fd));
		assert(before===identity(fstatSync(fd,{bigint:true})) && before===identity(lstatSync(path,{bigint:true})));
		measured.set(path,{identity:before,digest});
		return digest;
	} finally {closeSync(fd);}
}
export function nodeDigest() {
	return fileDigest(process.execPath);
}

const directories=["deploy/ack","deploy/release","packages/contracts/src","packages/image-registry/src"];
const manifests=["package.json","pnpm-lock.yaml"];
export const patterns=Object.freeze([
	...directories.map(path=>path+(path.startsWith("deploy/")?"/**/*.{ts,mjs}":"/**/*.ts")),
	...manifests,
]);

// globSync can silently omit unreadable or redirected subtrees. A standalone
// observation has no approved digest to catch those omissions.
export function checkInputs() {
	function visit(dir:string) {
		assert(lstatSync(dir).isDirectory() && realpathSync(dir)===dir);
		for(const entry of readdirSync(dir,{withFileTypes:true})) {
			// pnpm links packages under node_modules. Keep the original glob
			// and file identity checks for any files it actually selects there.
			if(entry.name.startsWith(".") || entry.name==="node_modules")continue;
			assert(!entry.isSymbolicLink());
			if(entry.isDirectory())visit(join(dir,entry.name));
		}
	}
	for(const path of directories)visit(join(root,path));
	for(const path of manifests)assert(lstatSync(join(root,path)).isFile());
}

export function measureProgram() {
	const files=globSync([...patterns],{cwd:root}).sort();
	assert(files.includes("deploy/ack/runners/pilot-initial-run.ts"));
	const pairs=files.map(path=>[path,fileDigest(join(root,path))]);
	return {files:files.length,sha256:sha256(JSON.stringify(pairs))};
}
