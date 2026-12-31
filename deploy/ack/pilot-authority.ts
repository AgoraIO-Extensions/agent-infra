import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { spawnSync } from "node:child_process";
import { type BigIntStats, fstatSync, openSync, closeSync, readFileSync, constants, lstatSync, readlinkSync, realpathSync } from "node:fs";
import { platform } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { pilotDigest, pilotJson } from "./pilot-version.ts";

export const controlRoot = "/etc/agent-infra/pilot-control";
const physicalRoot = "/private/etc/agent-infra/pilot-control";
const directories = ["/", "/private", "/private/etc", "/private/etc/agent-infra", physicalRoot];
const fileName = /^[a-zA-Z0-9][a-zA-Z0-9.-]*$/u;
const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

// Bind repeated reads within one command only. A later command must be able
// to observe a renewed proof or an independently advanced receipt prefix.
const active = new AsyncLocalStorage<Map<string,string>>();
export function withControlFiles<T>(run:()=>T, files = new Map<string,string>()) {
	return platform()==="darwin" && !active.getStore() ? active.run(files,run) : run();
}

// Darwin POSIX modes alone do not exclude grants to replace a child or edit
// its ACL. Numeric principals keep names out of the ACL grammar.
export function checkAcls(paths:string[]) {
	const result=spawnSync("/bin/ls",["-ldne",...paths],{
		cwd:"/",env:{LC_ALL:"C"},encoding:"utf8",timeout:5000,stdio:["ignore","pipe","pipe"],
	});
	assert(result.status===0 && result.stderr==="" && result.stdout.endsWith("\n"));
	let count=0;
	let pending=false;
	for(const line of result.stdout.slice(0,-1).split("\n")){
		if(/^[d-][rwxstST-]{9}[+@ ]/u.test(line)){
			assert(!pending);
			pending=line[10]==="+";
			count++;
			continue;
		}
		const entry=/^\s*\d+: \S+ (?:inherited )?(deny|allow) ([a-z_,]+)$/u.exec(line);
		assert(count && entry);
		pending=false;
		if(entry[1]==="allow")assert(entry[2]!.split(",").every(right=>
			["read","list","search","execute","readattr","readextattr","readsecurity","synchronize"].includes(right)));
	}
	assert(!pending && count===paths.length);
}

function remember(path:string, identity:string) {
	const files=active.getStore();
	if(!files)return;
	if(files.has(path))assert(files.get(path)===identity);
	else files.set(path,identity);
}

// Check the spelling of the system hop itself. Never derive an open path
// from a link target or from an environment-provided authority directory.
function darwinDirectory() {
	const uid=process.getuid?.();
	assert(uid && uid===process.geteuid?.());
	const link=lstatSync("/etc",{bigint:true});
	assert(link.isSymbolicLink() && link.uid===0n && link.nlink===1n && !(link.mode&0o022n));
	const target=readlinkSync("/etc");
	assert(target==="private/etc" || target==="/private/etc");
	const ids=[uid,target,link.dev,link.ino,link.ctimeNs];
	const times=[];
	for(const path of directories) {
		const stat=lstatSync(path,{bigint:true});
		assert(stat.isDirectory() && stat.uid===0n && !(stat.mode&0o022n));
		ids.push(stat.dev,stat.ino,stat.mode,stat.gid);
		times.push(stat.ctimeNs);
	}
	const identity=ids.join("/");
	remember(controlRoot,identity);
	return {identity,change:times.join("/")};
}

function recheckDirectory(before:ReturnType<typeof darwinDirectory>) {
	const after=darwinDirectory();
	assert(after.identity===before.identity);
	// Publishing a sibling receipt also changes its directory's ctime.
	// Recheck ACLs on change; the directory and selected file must stay pinned.
	if(after.change!==before.change) {
		checkAcls(directories);
		assert(darwinDirectory().identity===before.identity);
	}
}

function fileIdentity(stat:BigIntStats) {
	assert(stat.isFile() && stat.uid===0n && stat.nlink===1n && !(stat.mode&0o027n) &&
		stat.size>0n && stat.size<=1048576n);
	return [stat.dev,stat.ino,stat.ctimeNs,stat.size,stat.mode,stat.gid].join("/");
}

function darwinFile(name:string, read:boolean) {
	assert(fileName.test(name));
	const parent=darwinDirectory();
	const file=join(physicalRoot,name);
	const identity=fileIdentity(lstatSync(file,{bigint:true}));
	checkAcls([...directories,file]);
	const fd=openSync(file,flags);
	try {
		const stat=fstatSync(fd,{bigint:true});
		assert(fileIdentity(stat)===identity);
		const raw=read ? readFileSync(fd,"utf8") : "";
		assert(!read || BigInt(Buffer.byteLength(raw))===stat.size);
		recheckDirectory(parent);
		assert(fileIdentity(fstatSync(fd,{bigint:true}))===identity && fileIdentity(lstatSync(file,{bigint:true}))===identity);
		// The unmodified kubeconfig still names its token via the logical root.
		if(name==="token" || name==="client.json")
			assert(fileIdentity(lstatSync(join(controlRoot,name),{bigint:true}))===identity);
		remember(file,identity);
		if(read)remember(file+"#bytes",pilotDigest(raw));
		return {file,raw};
	} finally { closeSync(fd); }
}

// Existing consumers that reopen a file must use the verified physical name.
// A token is checked through the descriptor without copying its contents.
export function controlFilePath(name:string) {
	try {
		assert(fileName.test(name));
		return platform()==="darwin" ? darwinFile(name,false).file : join(controlRoot,name);
	} catch { throw new Error("PILOT_AUTHORITY_UNAVAILABLE"); }
}

// For a directory or an absence check, verify the parent without opening an entry.
export function controlEntry(name:string) {
	assert(fileName.test(name));
	if(platform()!=="darwin")return join(controlRoot,name);
	const parent=darwinDirectory();
	checkAcls(directories);
	recheckDirectory(parent);
	return join(physicalRoot,name);
}

// The installer can only locate authority-owned read-only files. A writable
// copy or a parent the installer can replace cannot stand in for an original.
export function authorityText(name: string, source?: string) {
	try {
		assert(fileName.test(name));
		const root=source===undefined ? process.env.PILOT_AUTHORITY_DIR : source;
		if(platform()==="darwin") {
			if(source===controlRoot)return darwinFile(name,true).raw;
			assert(root!==controlRoot && root!==physicalRoot);
		}
		assert(root && isAbsolute(root) && realpathSync(root) === root);
		const uid = process.getuid?.();
		assert(uid !== undefined && uid !== 0);
		for (let current = root; ; current = dirname(current)) {
			const stat = lstatSync(current);
			assert(stat.isDirectory() && stat.uid === 0 && !(stat.mode & 0o022));
			if (dirname(current) === current) break;
		}
		const fd = openSync(join(root, name), flags);
		try {
			const stat = fstatSync(fd);
			assert(stat.isFile() && stat.uid === 0 && stat.nlink === 1 && !(stat.mode & 0o027) &&
				stat.size > 0 && stat.size <= 1024 * 1024);
			const raw = readFileSync(fd, "utf8");
			assert(Buffer.byteLength(raw) === stat.size && fstatSync(fd).ctimeMs === stat.ctimeMs);
			return raw;
		} finally { closeSync(fd); }
	} catch { throw new Error("PILOT_AUTHORITY_UNAVAILABLE"); }
}

export function readPilotAuthority(name: string, root?: string) {
	try { return pilotJson(authorityText(name, root)); }
	catch { throw new Error("PILOT_AUTHORITY_UNAVAILABLE"); }
}
