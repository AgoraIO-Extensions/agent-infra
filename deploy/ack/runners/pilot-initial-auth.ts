import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { verify, X509Certificate } from "node:crypto";
import { type BigIntStats, closeSync, constants, fstatSync, globSync, lstatSync, openSync, readFileSync, realpathSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { checkPilotWindow } from "../pilot-current.ts";
import { pilotBytes, pilotDigest, pilotJson } from "../pilot-version.ts";
import { commitment, validDigest } from "./pilot-origin.ts";
import type { InitialRequest } from "./pilot-initial-run.ts";

const purpose="pilot-initial/1";
const root=fileURLToPath(new URL("../../../",import.meta.url));
const roles={
	operator:["prepare","inspect","create","reconcile","verify"],
	installer:["pool","readback"],writer:["readback"],custodian:["readback"],
};
export const issuers=["custodian","installer","audit"] as const;
export type Issuer=typeof issuers[number];
type Pin={subject:string;certificateSha256:string;publicKeySha256:string};
type Unavailable={path:string;reason:string;observedAt:number;sourceSha256:string};
export type Grant={
	purpose:string;sequence:number;change:string;host:string;uid:number;role:keyof typeof roles;action:InitialRequest["action"];
	actor:string;codeSha256:string;nodeSha256:string;issuers:Record<Issuer,Pin>;
	target:{installation:string;clusterUid:string;namespaceUid:string;businessUid:string;runnerUid:string;server:string;caSha256:string;kubectlSha256:string};
	unavailable:{kubectl:Unavailable;gh?:Unavailable}|null;
	notBefore:number;expires:number;route:string;stateSha256:string;
};

// Read exactly two forced public records. A normal preference (even with a
// valid certificate) is never an enrollment. There is no user-keychain lookup.
const managedQuery=`ObjC.import("CoreFoundation");
(function(){
 const domain=$("io.agora.agent-infra.pilot");
 function read(name){
   const key=$(name);
   if(!$.CFPreferencesAppValueIsForced(key,domain)) throw Error("unmanaged");
   const text=ObjC.unwrap($.CFPreferencesCopyAppValue(key,domain));
   if(typeof text!=="string" || !$.CFPreferencesAppValueIsForced(key,domain)) throw Error("unavailable");
   return text;
 }
 return JSON.stringify([read("PilotInitialAuthority"),read("PilotInitialAuthorization")]);
})()`;

export function exact(actual:unknown, expected:unknown) {
	assert(isDeepStrictEqual(actual,expected),"PILOT_INITIAL_AUTHORITY_UNAVAILABLE");
}

export function canonical(text:string) {
	assert(typeof text==="string" && text.length);
	const value=pilotJson(text);
	assert(JSON.stringify(value)===text);
	return value;
}

function pin(value:Pin) {
	const {subject,certificateSha256,publicKeySha256}=value;
	assert(typeof subject==="string" && subject && validDigest(certificateSha256) && validDigest(publicKeySha256));
	exact(value,{subject,certificateSha256,publicKeySha256});
}

function checkTool(value:Unavailable,path:string) {
	const {reason,observedAt,sourceSha256}=value;
	exact(value,{path,reason,observedAt,sourceSha256});
	assert(["missing","link","untrusted","incompatible"].includes(reason) && validDigest(sourceSha256) &&
		Number.isSafeInteger(observedAt) && observedAt>0 && observedAt<=Date.now());
}

// The entire certificate and its key are bound *before* the response is read.
// Possession of a key or a generally trusted TLS certificate is insufficient.
export function signedBody(envelope:any, expected:Pin) {
	const {body,certificate,signature}=envelope;
	exact(envelope,{body,certificate,signature});
	const der=pilotBytes(certificate);
	const cert=new X509Certificate(der);
	const key=cert.publicKey;
	assert(cert.raw.equals(der) && key.asymmetricKeyType==="ec" && key.asymmetricKeyDetails?.namedCurve==="prime256v1");
	exact({subject:cert.subject,certificateSha256:pilotDigest(der),
		publicKeySha256:pilotDigest(key.export({type:"spki",format:"der"}))},expected);
	checkPilotWindow(cert.validFromDate.getTime(),cert.validToDate.getTime());
	assert(typeof body==="string" && verify("sha256",Buffer.from(body),key,pilotBytes(signature)));
	return canonical(body);
}

// Recompute the executable's identity and the actual reviewed source set.
// No filename or include list comes from an approval or an installer.
const measured=new Map<string,{identity:string;digest:string}>();
function fileDigest(path:string) {
	const identity=(stat:BigIntStats)=>{
		assert(stat.isFile());
		return [stat.dev,stat.ino,stat.ctimeNs,stat.size].join("/");
	};
	assert(realpathSync(path)===path);
	const before=identity(lstatSync(path,{bigint:true}));
	const previous=measured.get(path);
	if(previous) {
		assert(previous.identity===before);
		return previous.digest;
	}
	const fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
	try {
		assert(before===identity(fstatSync(fd,{bigint:true})));
		const digest=pilotDigest(readFileSync(fd));
		assert(before===identity(fstatSync(fd,{bigint:true})) && before===identity(lstatSync(path,{bigint:true})));
		measured.set(path,{identity:before,digest});
		return digest;
	} finally {closeSync(fd);}
}
function codeDigest() {
	const files=globSync(["deploy/ack/**/*.{ts,mjs}","deploy/release/**/*.{ts,mjs}",
		"packages/contracts/src/**/*.ts","packages/image-registry/src/**/*.ts","package.json","pnpm-lock.yaml"],{cwd:root}).sort();
	assert(files.includes("deploy/ack/runners/pilot-initial-run.ts"));
	return commitment(files.map(path=>[path,fileDigest(join(root,path))]));
}

export function managedGrant(input:InitialRequest) {
	const bytes=execFileSync("/usr/bin/osascript",["-l","JavaScript","-e",managedQuery],{
		cwd:"/",env:{HOME:"/nonexistent",LC_ALL:"C"},timeout:5000,maxBuffer:128*1024,stdio:["ignore","pipe","pipe"],
	});
	const line=new TextDecoder("utf-8",{fatal:true,ignoreBOM:true}).decode(bytes);
	assert(line.endsWith("\n"));
	const pair=canonical(line.slice(0,-1));
	assert(Array.isArray(pair) && pair.length===2);
	const anchor=canonical(pair[0]);
	const {owner,sequence,authorizationSha256,revoked}=anchor;
	exact(anchor,{purpose,owner,sequence,authorizationSha256,revoked});
	pin(owner);
	assert(Number.isSafeInteger(sequence) && sequence>0 && Array.isArray(revoked) && revoked.every(validDigest));
	const envelope=canonical(pair[1]);
	assert(pilotDigest(envelope.body)===authorizationSha256);
	const grant:Grant=signedBody(envelope,owner);
	const {role,actor,target,notBefore,expires,stateSha256,unavailable}=grant;
	const uid=process.getuid?.();
	assert(Object.hasOwn(roles,role) && roles[role].includes(input.action) && typeof actor==="string" &&
		actor && validDigest(stateSha256) && uid && uid===process.geteuid?.());
	if(role==="operator")assert(unavailable===null);
	else {
		assert(unavailable);
		const {kubectl,gh}=unavailable;
		checkTool(kubectl,"/usr/local/bin/kubectl");
		if(input.action==="pool")checkTool(gh!,"/usr/local/bin:/usr/bin:/bin");
		exact(unavailable,{kubectl,...(input.action==="pool"&&{gh})});
	}
	const {installation,clusterUid,namespaceUid,businessUid,runnerUid,server,caSha256,kubectlSha256}=target;
	exact(target,{installation,clusterUid,namespaceUid,businessUid,runnerUid,server,caSha256,kubectlSha256});
	assert([installation,clusterUid,namespaceUid,businessUid,runnerUid].every(v=>typeof v==="string" && /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/u.test(v)) &&
		typeof server==="string" && server.startsWith("https://") && validDigest(caSha256) && validDigest(kubectlSha256));
	exact(Object.keys(grant.issuers).sort(),[...issuers].sort());
	const keys=new Set<string>();
	const subjects=new Set(["CN="+actor]);
	for(const key of [owner,...Object.values(grant.issuers)]) {
		pin(key);
		assert(!subjects.has(key.subject) && !keys.has(key.publicKeySha256) && !revoked.includes(key.certificateSha256) &&
			!revoked.includes(key.publicKeySha256));
		subjects.add(key.subject);
		keys.add(key.publicKeySha256);
	}
	exact(grant,{purpose,sequence,change:input.change,host:hostname(),uid,role,actor,action:input.action,unavailable,
		codeSha256:codeDigest(),nodeSha256:fileDigest(process.execPath),issuers:grant.issuers,target,notBefore,expires,
		route:role==="operator"?"original-manager":"https-required",stateSha256});
	checkPilotWindow(notBefore,expires);
	return {grant,rawSha256:pilotDigest(bytes)};
}
