const appDeclaration = "agent-infra.agora.io/production-values-renderer";
const consumerDeclaration = "# agent-infra-production-values-contract:";

function field(value: unknown, key: string): unknown {
	return value && typeof value === "object" && Object.hasOwn(value, key) ? (value as Record<string, unknown>)[key] : undefined;
}

/** The selected chart declares the protocol in its top-level Chart.yaml annotations. */
export function selectProductionValuesProtocol(chart: string, parseChart: (chart: string) => unknown,
	readConsumer: () => string): "1" | undefined {
	// Historical charts can select their original route before the executor has loaded YAML.
	const literal = chart.includes(appDeclaration);
	// A double-quoted key can encode any character through YAML escapes.
	if (!literal && !chart.includes("\\")) return;
	const invalid = () => new Error("DEPLOY_PRODUCTION_RENDER_CONTRACT_INVALID");
	let annotation: unknown;
	try { annotation = field(field(parseChart(chart), "annotations"), appDeclaration); } catch { throw invalid(); }
	if (annotation === undefined && !literal) return;
	if (annotation !== "1") throw invalid();

	const unsupported = () => new Error("DEPLOY_PRODUCTION_RENDER_CONTRACT_UNSUPPORTED");
	let consumer: string;
	try { consumer = readConsumer(); } catch { throw unsupported(); }
	const header = consumer.match(/^(?:[\t ]*#[^\r\n]*\r?\n|[\t ]*\r?\n)*/u)?.[0] ?? "";
	const declarations = consumer.split(consumerDeclaration).length - 1;
	if (declarations !== 1 || !header.split(/\r?\n/u).includes(consumerDeclaration + " 1")) throw unsupported();
	return "1";
}

export function productionValuesMode(args: readonly string[]): "pending" | "selective" | undefined {
	switch (args[0]) {
		case "preflight-manifest":
		case "preflight":
		case "preflight-retained":
			return "pending";
		case "gate":
			return args.includes("--preflight-pending") ? "pending" : "selective";
		case "diff":
		case "deploy":
			return "selective";
	}
}
