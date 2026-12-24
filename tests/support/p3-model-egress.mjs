import assert from "node:assert/strict";
import dns from "node:dns/promises";
import { EventEmitter } from "node:events";
import { syncBuiltinESMExports } from "node:module";
import tls from "node:tls";
import {
	p3Application,
	p3Deadline,
} from "../../deploy/ack/preview-p3-sequence.ts";
import { initialRelayBinding } from "../../deploy/ack/template-model-egress.ts";

export const p3Run = {
	GITHUB_RUN_ID: "421",
	GITHUB_RUN_ATTEMPT: "1",
	GITHUB_SHA: "c".repeat(40),
};
export const addresses = ["192.0.2.10", "2001:db8::1", "192.0.2.11"];
export const resolvers = ["192.0.2.2", "192.0.2.3"];
export const origin = "https://relay.example.test";
export const validationContext = {
	sourceCommit: p3Application,
	namespace: "agent-infra-preview-p3",
	namespaceUid: "fixture-namespace",
	clusterUid: "fixture-cluster",
	installationId: "fixture-installation",
};
export function initialTarget(
	deadline = p3Deadline,
	dnsEgress = resolvers.map((ip) => ({ ip })),
) {
	const target = {
		approvedRelayOrigin: origin,
		modelEgress: addresses.map((ip) => ({ destination: { ip }, port: 443 })),
		dnsEgress,
		validationContext,
	};
	return {
		...target,
		namespace: validationContext.namespace,
		sourceCommit: p3Application,
		initialRelay: {
			...initialRelayBinding(
				target,
				p3Run,
				"a".repeat(64),
				"b".repeat(64),
				deadline,
			),
			pendingAt: deadline - 30_000,
		},
	};
}

// Only this test process substitutes the network built-ins. No DNS or TLS
// call escapes to the machine, including when running the exact exec program.
export function mockPodNetwork(mock, mode = "ok", advance = () => {}) {
	const calls = { questions: [], aliases: [], sockets: [] };
	mock.method(dns, "getServers", () =>
		mode === "resolver" || (mode === "resolver-after" && calls.questions.length)
			? ["192.0.2.9"]
			: resolvers.toReversed(),
	);
	class Resolver {
		constructor(options) {
			assert.equal(options.tries, 1);
			assert(options.timeout > 0 && options.timeout <= 2000);
		}
		setServers(servers) {
			assert.equal(servers.length, 1);
			assert(resolvers.includes(servers[0]));
			this.server = servers[0];
		}
		cancel() {}
		async resolveCname(host) {
			assert.equal(host, "relay.example.test");
			const after = Boolean(this.queried);
			calls.aliases.push([this.server, after]);
			if (this.server === resolvers[0]) return [];
			// resolveCname exposes only names, even for a 30s alias to 300s records.
			if (mode === "cname-short" || (mode === "cname-added" && after))
				return ["alias.example.test"];
			if (mode === "cname-timeout" || mode === "cname-nxdomain")
				throw Object.assign(Error(), {
					code: mode === "cname-timeout" ? "ETIMEOUT" : "ENOTFOUND",
				});
			if (mode === "cname-late" && after) advance();
			throw Object.assign(Error(), { code: "ENODATA" });
		}
		resolve4(host, options) {
			return this.answer(host, options, 4, [addresses[2], addresses[0]]);
		}
		resolve6(host, options) {
			return this.answer(host, options, 6, ["2001:db8:0::1"]);
		}
		async answer(host, options, family, rows) {
			assert.equal(host, "relay.example.test");
			assert.equal(options.ttl, true);
			this.queried = true;
			calls.questions.push([this.server, family]);
			if (this.server === resolvers[1]) {
				if (mode === "dns-timeout") throw Error("ETIMEOUT");
				if (mode === "late-answer" && family === 6) advance();
				if (mode === "no-ttl" && family === 6) throw Error("ENODATA");
				if (mode === "family" && family === 6) rows.push(addresses[0]);
				if (mode === "missing" && family === 4) rows.pop();
				if (mode === "extra" && family === 4) rows.push("192.0.2.20");
				if (mode === "empty" && family === 6) return [];
			}
			const ttl = mode === "zero" ? 0 : family === 6 ? 1 : 60;
			return rows.map((address) => ({
				address,
				ttl: mode === "cname-short" ? 300 : ttl,
			}));
		}
	}
	mock.method(dns, "Resolver", function SyntheticResolver(options) {
		return new Resolver(options);
	});
	mock.method(tls, "connect", (options) => {
		assert(addresses.includes(options.host));
		assert.equal(options.port, 443);
		assert.equal(options.servername, "relay.example.test");
		assert.equal(options.rejectUnauthorized, true);
		assert.equal(options.minVersion, "TLSv1.2");
		const socket = new EventEmitter();
		let reads = 0;
		Object.assign(socket, {
			authorized: mode !== "untrusted",
			servername: mode === "sni" ? "other.example.test" : options.servername,
			remoteAddress: mode === "peer" ? "192.0.2.99" : options.host,
			remotePort: mode === "port" ? 8443 : 443,
			getPeerCertificate() {
				reads++;
				return {
					raw: Buffer.from(
						mode === "certificate" && reads > 1 ? "changed" : "fixture",
					),
					valid_from: "2026-01-01T00:00:00Z",
					valid_to:
						mode === "expired"
							? "2026-01-02T00:00:00Z"
							: "2027-01-01T00:00:00Z",
					subjectaltname:
						mode === "host"
							? "DNS:other.example.test"
							: "DNS:relay.example.test",
				};
			},
			destroy() {
				this.destroyed = true;
			},
		});
		calls.sockets.push(socket);
		queueMicrotask(() => {
			if (mode === "tls-timeout") socket.emit("error", Error("timeout"));
			else {
				if (options.host === addresses.at(-1)) advance();
				socket.emit("secureConnect");
			}
		});
		return socket;
	});
	syncBuiltinESMExports();
	return calls;
}
