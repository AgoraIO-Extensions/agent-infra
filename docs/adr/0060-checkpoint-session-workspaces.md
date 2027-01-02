# ADR-0060：分离会话工作区与 Session Sandbox

## 状态

检查点设计已随 [#4995](https://github.com/AgoraIO-Extensions/agent-infra/pull/4995) 合入。先在 [Pi 试点](https://github.com/AgoraIO-Extensions/agent-infra/issues/4993)验证，不能推定已替换其他模板或存量 PVC。设计依据 [会话工作区试点](https://github.com/AgoraIO-Extensions/agent-infra/issues/4981)。

## 背景

每个会话独占的 RWO 块盘按申请容量计费，计算回收后仍需付费。新建和冷续接都要等待 ECI
挂盘。会话仍需独占工作区，原生会话和执行侧记录也要能从已确认状态恢复。

## 备选方案

| 方案 | 收益 | 代价 |
| --- | --- | --- |
| 每会话保留独立块盘 | 继续使用现有文件系统和持久化路径。 | 空闲会话持续按申请容量计费，新建和冷续接等待挂盘。 |
| Runtime 直接挂载 OSS | 存储随实际用量计费，省去块盘挂载。 | 运行过程依赖远端 I/O，须重新验证文件系统语义，并为每个实例提供受控的存储访问。 |
| ECI 本地盘运行，向平台写检查点 | 运行期保留本地文件系统语义，工作区跨 Sandbox 生命周期保存，归档按实际用量计费。 | 增加轮末上传与续接恢复的开销，须维护检查点序号和增量链。 |

## 决策与代价

采用本地盘加检查点。Session Sandbox 承担计算、路由和运行身份，工作区按会话独立归属，并按轮次写入
检查点。由平台文件数据面对接部署指定的对象存储，正式试点的后端选型与资格见
[文件存储部署合同](../architecture/FILE-storage-deployment.md#会话工作区检查点)。
Runtime 沿现有受控网络访问平台。先用 Pi 验证实际存储费用、
冷续接耗时、轮末开销和 Pod 丢失时的执行恢复。会话独占、授权及平台执行权威继续遵循
[ADR-0017](0017-session-owned-sandbox-isolation.md)。将来若提供共享工作区，需独立评审其授权和归属。

Pod 意外丢失时，进行中的那轮可能丢失未保存改动。10 GiB 上限也意味着超限轮次的可见结果可能没有
对应的持久工作区。用户承诺与超限处理以 [Platform PRD §3](../prd/PRD-agent-platform-M1.md#3-agent-运行方式)
为准。存储形态、序号、传输和恢复合同见
[工程 Spec §10.1.1](../architecture/SPEC-agent-infra-M1-engineering-architecture.md#1011-session-owned-sandbox-权威与资源绑定)，
执行侧记录和结果核实见 [Runtime HLD §6–§7.3](../architecture/HLD-agent-runtime-M1.md#6-数据归属与标识)。
