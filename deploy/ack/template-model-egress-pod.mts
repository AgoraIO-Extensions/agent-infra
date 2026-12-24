// Sent verbatim to Node in the existing runtime container. No HTTP, model
// credential, system lookup fallback, or connection to a DNS-discovered target.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { getServers, Resolver } from "node:dns/promises";
import { isIP, SocketAddress } from "node:net";
import { checkServerIdentity, connect, type TLSSocket } from "node:tls";

type Input = {
	origin: string; addresses: string[]; resolvers: string[];
	bindingSha256: string; pendingAt: number; deadline: number;
};

const hash = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
function ip(value: string, family = isIP(value)) {
	assert(family && isIP(value) === family && !value.includes("%"));
	return family === 4 ? value : new SocketAddress({ address: value, family: "ipv6" }).address;
}

export async function observeRelay(input: Input) {
	const relay = new URL(input.origin);
	const host = relay.hostname;
	const port = Number(relay.port || 443);
	assert(relay.protocol === "https:" && relay.origin === input.origin && !isIP(host) &&
		!host.startsWith("[") && !host.endsWith(".") && port > 0);
	const addresses = input.addresses.map(value => ip(value));
	const servers = input.resolvers.map(value => ip(value)).sort();
	assert(addresses.length && addresses.length <= 16 && new Set(addresses).size === addresses.length &&
		servers.length && servers.length <= 8 && new Set(servers).size === servers.length);
	const checkServers = () => assert.deepEqual(getServers().map(value => ip(value)).sort(), servers);
	checkServers();
	const startedAt = Date.now();
	const started = performance.now();
	let dnsExpiresAt = Infinity;
	const now = () => Math.max(Date.now(), startedAt + Math.floor(performance.now() - started));
	function remaining() {
		const left = Math.min(input.deadline, dnsExpiresAt) - now();
		assert(startedAt >= input.pendingAt && left > 0);
		return left;
	}

	await Promise.all(servers.map(async server => {
		const resolver = new Resolver({ tries: 1, timeout: Math.min(2_000, remaining()) });
		resolver.setServers([server]);
		// A/AAAA answers omit alias TTLs. Require a direct name on this
		// resolver both before and after collecting the two address families.
		const requireDirectName = async () => {
			const before = now();
			remaining();
			const aliases = await resolver.resolveCname(host).catch((error: NodeJS.ErrnoException) => {
				if (error.code !== "ENODATA") throw error;
				return [];
			});
			assert(Array.isArray(aliases) && !aliases.length && now() - before < 2_000);
			remaining();
		};
		const query = async (family: 4 | 6) => {
			const before = now();
			remaining();
			// ENODATA does not expose the negative TTL here. Never infer an
			// empty family from an error, timeout or an answer without a TTL.
			const records = await (family === 4 ? resolver.resolve4(host, { ttl: true }) : resolver.resolve6(host, { ttl: true }));
			assert(records.length && records.length <= 16 && now() - before < 2_000);
			const observed = records.map(({ address, ttl }) => {
				assert(Number.isSafeInteger(ttl) && ttl > 0 && ttl <= 0x7fffffff);
				dnsExpiresAt = Math.min(dnsExpiresAt, before + ttl * 1_000);
				return ip(address, family);
			});
			assert.deepEqual([...new Set(observed)].sort(), addresses.filter(value => isIP(value) === family).sort());
			remaining();
		};
		try {
			await requireDirectName();
			await Promise.all([query(4), query(6)]);
			await requireDirectName();
		}
		finally { resolver.cancel(); }
	}));

	const sockets: TLSSocket[] = [];
	const timers: NodeJS.Timeout[] = [];
	function peer(socket: TLSSocket, address: string) {
		const cert = socket.getPeerCertificate();
		assert(socket.authorized && !socket.destroyed && "servername" in socket && socket.servername === host && ip(socket.remoteAddress!) === address &&
			socket.remotePort === port && !checkServerIdentity(host, cert) && cert.raw?.length &&
			Date.parse(cert.valid_from) <= now() && now() < Date.parse(cert.valid_to));
		return hash(cert.raw);
	}
	try {
		checkServers();
		const certificates = await Promise.all(addresses.map(address => new Promise<string>((resolve, reject) => {
			const budget = Math.min(5_000, remaining());
			const before = now();
			const socket = connect({ host: address, port, servername: host, rejectUnauthorized: true, minVersion: "TLSv1.2" });
			sockets.push(socket);
			timers.push(setTimeout(() => reject(new Error("RELAY_TIMEOUT")), budget));
			socket.once("error", reject);
			socket.once("close", () => reject(new Error("RELAY_CLOSED")));
			socket.once("secureConnect", () => {
				try {
					assert(now() - before < budget);
					resolve(peer(socket, address));
				} catch (error) { reject(error); }
			});
		})));
		// Re-read every live peer in the overlapping window. Preserve the
		// reviewed order for the address-to-certificate association.
		checkServers();
		const peers = addresses.map((address, i) => {
			assert(peer(sockets[i]!, address) === certificates[i]);
			return { addressSha256: hash(input.addresses[i]!), certificateSha256: certificates[i] };
		});
		remaining();
		return { bindingSha256: input.bindingSha256, originSha256: hash(relay.origin), port, startedAt,
			dnsExpiresAt, checkedAt: now(), peers };
	} finally {
		for (const timer of timers) clearTimeout(timer);
		for (const socket of sockets) socket.destroy();
	}
}
