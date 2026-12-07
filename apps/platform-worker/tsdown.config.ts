import { defineConfig } from "tsdown";

export default defineConfig({
	entry: {
		index: "./src/index.ts",
		grafanaQueryObserver: "./src/grafana-query-observer.ts",
		connectionRegistration: "./src/connection-registration-machine.ts",
		agentVolumeReclamation: "./src/agent-volume-reclamation-cli.ts",
		sessionWorkspaceReclamation: "./src/session-workspace-reclamation-cli.ts",
		deployment: "./src/deployment-entry.ts",
		workspaceSnapshotInit: "./src/workspace-snapshot-init.ts",
		workspaceCheckpointInit: "./src/workspace-checkpoint-init.ts",
		workspaceCheckpointArchive: "./src/workspace-checkpoint-archive-cli.ts",
		workspaceSnapshot: "./src/workspace-snapshot-resolver.ts",
		skillHubInit: "./src/skill-hub-init.ts",
		kubernetesClient: "./src/kubernetes-client.ts",
		runtimeDemandImages: "./src/runtime-demand-images-readonly.ts",
		sessionDemandImages: "./src/session-demand-images-cli.ts",
		agentWorkloadDemandImages: "./src/agent-workload-demand-images-cli.ts",
		hostnameRouteConfiguration: "./src/hostname-route-configuration-cli.ts",
	},
	format: "esm",
	outDir: "./dist",
	clean: true,
});
