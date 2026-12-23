import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { generateKeyPairSync, X509Certificate } from "node:crypto";
import { closeSync, ftruncateSync, openSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { controlClient } from "./runners/pilot-control.ts";
import { session } from "./runners/pilot-session.ts";
import { pilotReaderAccess } from "./runners/pilot-reader-access.ts";
import { currentWindow, pilotReaderSubject, type PilotExecution, type PilotGrant } from "./pilot-access.ts";
import { pilotDigest, pilotJson } from "./pilot-version.ts";

const wait = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,250);

// Only the deployment container owns this memory-backed directory. Neither
// the key nor the certificate goes through a job input, output or shared mount.
export function projectPilotCredential(work:string,execution:PilotExecution) {
	let fd:number|undefined;
	try {
		assert(process.pid===1 && process.getuid?.()===1002);
		const io=controlClient("observer");
		io.isolation();
		const original=session(io);
		const grant:PilotGrant=original.value.grant;
		assert(original.value.state==="started" && grant.useOperation===original.value.operation &&
			grant.purpose==="pilot-read" && grant.createdUid && isDeepStrictEqual(execution,grant.execution));
		currentWindow(grant);
		const {binding}=pilotReaderAccess(grant);
		const name=binding.metadata.name;
		const {privateKey,publicKey}=generateKeyPairSync("ec",{namedCurve:"prime256v1"});
		const key=privateKey.export({format:"pem",type:"pkcs8"});
		const fileKey=join(work,"tls.key");
		writeFileSync(fileKey,key,{flag:"wx",mode:0o600});
		const config=join(work,"request.cnf");
		writeFileSync(config,"[req]\nstring_mask=utf8only\ndistinguished_name=dn\n[dn]\n",{flag:"wx",mode:0o600});
		const csr=execFileSync("/usr/bin/openssl",["req","-new","-sha256","-config",config,"-key",fileKey,
			"-subj","/CN="+pilotReaderSubject(grant)],{env:{},cwd:"/",stdio:["ignore","pipe","pipe"],timeout:5000});
		const body={apiVersion:"certificates.k8s.io/v1",kind:"CertificateSigningRequest",metadata:{name},
			spec:{request:csr.toString("base64"),signerName:"kubernetes.io/kube-apiserver-client",expirationSeconds:600,usages:["client auth"]}};
		const created=pilotJson(io.call(["create","-f","-","-o","json"],JSON.stringify(body)));
		assert(created.metadata.name===name && created.metadata.uid && created.metadata.resourceVersion &&
			created.spec.username===io.config.subjects.observer && created.spec.request===body.spec.request);
		const file=join(work,"pilot-public-request");
		fd=openSync(file,"wx+",0o600);
		unlinkSync(file);
		const handle=fd;
		const mark=(state:string)=>{
			const text=JSON.stringify({pid:process.pid,state,csr:{uid:created.metadata.uid,
				resourceVersion:created.metadata.resourceVersion,sha256:pilotDigest(csr)}});
			ftruncateSync(handle,0);
			assert(writeSync(handle,text,0,"utf8")===text.length);
		};
		mark("request");
		const until=Math.min(Date.now()+120000,grant.expires);
		const observe=(phase:"claimed"|"withdrawn")=>{
			do {
				const {lease,value}=session(io);
				assert(lease.metadata.uid===original.lease.metadata.uid && value.operation===grant.useOperation &&
					isDeepStrictEqual(value.grant,grant) && ["started","issuing","active"].includes(value.state));
				if(value.state==="active" && value.usage===phase)return;
				wait();
			} while(Date.now()<until);
			throw new Error("PILOT_LEASE_UNCONFIRMED");
		};
		observe("claimed");
		let signed;
		do {
			signed=io.get("certificatesigningrequest",name);
			assert(signed.metadata.uid===created.metadata.uid && signed.spec.request===body.spec.request &&
				signed.status?.conditions?.every((v:{type:string})=>v.type==="Approved"));
			if(signed.status.certificate)break;
			wait();
		} while(Date.now()<until);
		const pem=Buffer.from(signed.status.certificate,"base64");
		const certificate=new X509Certificate(pem);
		assert(!certificate.ca && certificate.checkPrivateKey(privateKey) && certificate.publicKey.equals(publicKey) &&
			certificate.subject==="CN="+pilotReaderSubject(grant) && certificate.validFromDate.getTime()>=grant.notBefore &&
			certificate.validFromDate.getTime()<=Date.now() && certificate.validToDate.getTime()>Date.now() &&
			certificate.validToDate.getTime()<=grant.expires);
		const fileCert=join(work,"tls.crt");
		writeFileSync(fileCert,pem,{flag:"wx",mode:0o600});
		let used=false;
		return {grant,fileKey,fileCert,received(){
			assert(!used);used=true;mark("received");observe("withdrawn");
		},close(){
			closeSync(handle);
			unlinkSync(fileKey);
			unlinkSync(fileCert);
		}};
	} catch {
		if(fd!==undefined)closeSync(fd);
		throw new Error("PILOT_PROJECTION_UNCONFIRMED");
	}
}
