import { isDeepStrictEqual } from "node:util";
import { checkInputs, measureProgram, nodeDigest, patterns } from "./pilot-initial-measure.ts";
import type { InitialAction } from "./pilot-initial-run.ts";

type Status = "checked" | "missing" | "inaccessible" | "conflict" | "not-run";
type Check = {
	id: string; status: Status; producer: string; reader: string; namespace?: string;
	reason: string; affects: readonly InitialAction[];
};
const all = ["pool","prepare","inspect","create","verify","reconcile","readback"] as const;
const current = ["pool","prepare","inspect","create","verify","readback"] as const;
const managed = ["inspect","create","verify","reconcile"] as const;
const writes = ["prepare","create"] as const;
const audited = ["inspect","create","verify","reconcile","readback"] as const;

// Static comparison with stagingWorkloadAuditCovered, tested against the
// proposal declarations. These numbers are not counts of retained events.
export const legacyAuditFilter = {
	cluster:4, material:11, maximum:15, total:17,
	omitted:{kind:"ServiceAccount",namespace:"agent-infra-runners",count:2},
	fullCreateRequestAndResponse:false,
} as const;

// A missing input is a limit of this check. It says nothing about the presence
// of an installation, an old request or an outstanding write in the field.
function externalChecks(): Check[] {
	const checks: Check[] = [];
	function need(id:string, producer:string, reader:string, reason:string, affects:Check["affects"]) {
		checks.push({id,status:"missing",producer,reader,reason,affects});
	}
	function skip(id:string, producer:string, reader:string, reason:string, affects:Check["affects"]) {
		checks.push({id,status:"not-run",producer,reader,reason,affects});
	}
	need("approvedBytes","受审发布方","各原岗","缺独立核准的程序和 Node 摘要，实测值只供比对",all);
	need("request","原业务决定方","各原岗","缺可独立核对的原请求、决定版本和用途原件。业务决定不能授予系统权限",all);
	need("target","部署方","安装方、管理者","缺同一安装、集群和业务空间的受保护声明，管理者读数不能证明安装方获授权",all);
	need("credentials","原权限方","各原岗","缺端点、CA、本人读权和凭据用途范围的独立依据",all);
	need("tools","原权限方","各原岗","缺管理工具核准摘要及原控制工具不适用时的预选通路依据",["pool",...managed,"readback"]);
	need("effect","原权限方","管理者、审计方","缺同目标权限生效至最新状态的连续记录，含未回号、撤销、替代和未决",all);
	need("approval","原独评方","保管方、管理者","缺原请求、动作范围、主体和有效期对应的独立核准",all);
	need("prior","原执行者、审计方","管理者","缺原批、原机账号、原目录身份、原号及意图与实发的连续记录",all);
	need("registration","保管方","独评方、管理者","缺登记全史、不可回退的最新末项和未决依据。首装变更号不能当作登记号，查无不证明零登记",all);
	need("barred","保管方","独评方、管理者","缺永久禁号、查重、独评和禁用决定的原件关联",all);
	need("exclusive","原权限方","管理者、审计方","仅核给定原号不足以证明同目标跨目录唯一，缺覆盖落盘和服务端接收的连续独占依据",writes);
	need("oldRights","原权限方","安装方","缺共用池旧写权、代行、在途和迟到写的当前核销",current);
	need("assignment","安装方、ARC 原记录","原权限方","缺原注册、监听区间与分配关联，三笔例外仅替代获准的旧清理和收权证明",current);
	need("audit","独立审计方、原执行者","管理者、验读三方","缺逐件意图、实发、终态和非试算 201 完整前缀。须核原请求、人组和响应，不能从对象引用补 UID/RV",audited);
	need("clean","安装方、审计方","原安装者","缺原租约、已核销的执行历史与当前清账依据",["readback"]);
	skip("identity","集群认证端","各原岗","目标和本人凭据未证，未查主体与完整组",["pool",...managed,"readback"]);
	skip("access","集群鉴权端","管理者、验读三方","身份未核，未核实逐项应允与应拒权限",["create","readback"]);
	for(const [id,namespace,reason] of [
		["clusterUid","kube-system","未核集群 UID，单个 UID 不能证明本次安装"],
		["namespaceUid","agent-infra-deployer","未核控制空间 UID 与计划外层 namespaceUid"],
		["runnerUid","agent-infra-runners","未单独核对运行空间 UID"],
		["businessUid","agent-infra","未核业务空间 UID、生产标记和安装标识。包内 binding.namespaceUid 与旧池 access.namespaceUid 均指业务空间"],
	]) checks.push({id,namespace,status:"not-run",producer:"原集群",reader:"安装方、管理者",reason,affects:["pool",...managed,"readback"]});
	skip("actions","GitHub Actions","安装方","原用户只读范围未证，未枚举工作流、运行、尝试、作业及步骤",["pool"]);
	skip("runners","GitHub Actions","安装方","原用户只读范围未证，未取注册全表和逐项复读",["pool"]);
	skip("settlement","安装方、业务核账方","原权限方","缺原分配与业务修订历史，未核每次原作业结果",current);
	skip("pool","安装方","管理者、验读三方","未核同一清理范围、登记起点、计划和当次现况的原观察",current);
	skip("auditProject","原云审计端","独立审计方","缺已核目标和读权，未查审计启用状态及日志项目",audited);
	skip("auditRetention","原审计日志","独立审计方","未核保留字段、条数和完整性，旧过滤器的覆盖上限不能证明实际留存",audited);
	skip("auditAccess","原权限方","独立审计方","未核独立审计岗本人的实际读取权限",audited);
	skip("reconcile","管理者、独立审计方","原管理者","未取得同号原件，丢号仅按原请求核对，不能重投",["reconcile"]);
	skip("readback","原集群","保管方、写方、安装方","未核独立审计前缀、双记录、全部 17 件与租约清账",["readback"]);
	return checks;
}

// No authority channel, credentials, network client or installer on this path.
export function initialCheck() {
	const checks: Check[] = [
		{id:"runtime",status:"checked",producer:"本机运行时",reader:"各原岗",
			reason:"已核 Darwin arm64、非 root 且实际 UID 与有效 UID 一致、Node 24 和启动保护。原岗身份仍待独立核实",affects:all},
	];
	function sample<T extends object>(source:{id:string;producer:string;read:()=>T},first?:T):T|null {
		const {id,producer,read}=source;
		const row = {id,producer,reader:"各原岗",affects:all};
		try {
			const value=read();
			if(!first)return value;
			if(!isDeepStrictEqual(first,value)) {
				checks.push({...row,status:"conflict",reason:"复核时受测文件集合或摘要变化"});
				return null;
			}
			checks.push({...row,status:"checked",reason:"已实测文件字节，未核准"});
			return value;
		} catch (error) {
			const code=(error as NodeJS.ErrnoException).code;
			if(code==="ENOENT" && !first)checks.push({...row,status:"missing",reason:"缺少受测文件或目录"});
			else if(code==="ENOENT" || code==="ERR_ASSERTION" || code==="ELOOP" || code==="ENOTDIR")
				checks.push({...row,status:"conflict",reason:"受测路径、类型或文件身份冲突"});
			else checks.push({...row,status:"inaccessible",reason:"无法读取或复核受测文件"});
			return null;
		}
	}
	const checkout={id:"program",producer:"当前程序检出",read:()=>{
		checkInputs();
		return measureProgram();
	}};
	const executable={id:"node",producer:"当前 Node 可执行文件",
		read:()=>({version:process.version,sha256:nodeDigest()})};
	// Read both sets of bytes before rechecking membership and file identity.
	const firstProgram=sample(checkout);
	const firstNode=sample(executable);
	const program=firstProgram && sample(checkout,firstProgram);
	const node=firstNode && sample(executable,firstNode);
	checks.push(...externalChecks());
	const counts:Record<Status,number>={checked:0,missing:0,inaccessible:0,conflict:0,"not-run":0};
	for(const check of checks)counts[check.status]++;
	return {
		action:"check",readOnly:true,writeAuthorized:false,approval:"missing",
		legacyAuditFilter,auditLog:{enabled:null,retainedFields:null,eventCount:null,independentAccess:null},
		measurement:{algorithm:"SHA-256",patterns,program:"相对路径升序，逐件取原字节摘要，对 [相对路径,小写十六进制摘要] 数组的紧凑 JSON 取 UTF-8 摘要",node:"当前可执行文件原字节"},
		platform:{os:process.platform,arch:process.arch,nonRoot:!!process.getuid?.()},program,node,counts,checks,
	};
}
