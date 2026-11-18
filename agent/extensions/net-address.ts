/**
 * Which network addresses count as this computer or the local network. The
 * guard refuses such addresses when the model types them, and safe-fetch.ts
 * refuses to connect to them, whatever name or redirect led there.
 */

import { BlockList, isIP } from "node:net";

// One list per family: a list holding ::ffff:0:0/96 would also match every IPv4 address.
const LOCAL_V4 = new BlockList();
const LOCAL_V6 = new BlockList();
for (const [network, prefix] of [
	["0.0.0.0", 8], // "this network"
	["10.0.0.0", 8],
	["100.64.0.0", 10], // carrier-grade NAT; also Tailscale
	["127.0.0.0", 8],
	["169.254.0.0", 16], // link-local
	["172.16.0.0", 12],
	["192.0.0.0", 24],
	["192.168.0.0", 16],
	["198.18.0.0", 15], // benchmarking
	["224.0.0.0", 4], // multicast
	["240.0.0.0", 4], // reserved, and broadcast
] as const) {
	LOCAL_V4.addSubnet(network, prefix, "ipv4");
}
for (const [network, prefix] of [
	["::", 128],
	["::1", 128],
	["::ffff:0:0", 96], // IPv4-mapped: the IPv4 address inside could be anything
	["64:ff9b::", 96], // NAT64, which also wraps an IPv4 address
	["fc00::", 7], // unique local
	["fe80::", 10], // link-local
	["ff00::", 8], // multicast
] as const) {
	LOCAL_V6.addSubnet(network, prefix, "ipv6");
}

/** Whether an IP address is on this computer or the local network. Not an IP address: false. */
export function isPrivateAddress(address: string): boolean {
	const ip = address.replace(/^\[|\]$/g, "");
	const version = isIP(ip);
	if (version === 0) return false;
	return version === 4 ? LOCAL_V4.check(ip, "ipv4") : LOCAL_V6.check(ip, "ipv6");
}

/**
 * Whether a URL's host is plainly local: a local IP address, or a name that
 * only exists on this computer or network. A public-looking name can still
 * lead to a local address; safe-fetch.ts catches that when it connects.
 */
export function isPrivateHost(hostname: string): boolean {
	const host = hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
	if (host === "localhost" || host.endsWith(".localhost")) return true;
	if (/\.(local|internal|lan|home\.arpa)$/.test(host)) return true;
	return isPrivateAddress(host);
}
