/**
 * fetch for web pages the model asks for. It refuses to connect to this
 * computer or the local network, checked on the address each connection
 * actually goes to: a public name that resolves to a local address, or a
 * redirect to one, is refused as well as a local address typed outright.
 */

import { type LookupAddress, type LookupAllOptions, type LookupOneOptions, lookup } from "node:dns";
import { Agent, buildConnector, fetch as undiciFetch } from "undici";
import { isPrivateAddress, isPrivateHost } from "./net-address.ts";

const REFUSED = "Addresses on this computer or the local network cannot be opened.";

function refused(host: string): NodeJS.ErrnoException {
	const error: NodeJS.ErrnoException = new Error(`${REFUSED} (${host})`);
	error.code = "EACCES";
	return error;
}

type LookupCallback = (error: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void;

/** dns.lookup, failing when any address the name resolves to is local. */
function checkedLookup(hostname: string, options: LookupOneOptions | LookupAllOptions, callback: LookupCallback): void {
	lookup(hostname, { ...options, all: true }, (error, addresses) => {
		if (error) return callback(error, []);
		if (addresses.length === 0 || addresses.some((entry) => isPrivateAddress(entry.address))) return callback(refused(hostname), []);
		if (options.all) return callback(null, addresses);
		const [first] = addresses as [LookupAddress];
		callback(null, first.address, first.family);
	});
}

const connect = buildConnector({ lookup: checkedLookup });

const dispatcher = new Agent({
	connect(options, callback) {
		// An IP address is connected to without a lookup, so check it here.
		if (isPrivateHost(options.hostname)) {
			callback(refused(options.hostname), null);
			return;
		}
		connect(options, callback);
	},
});

/** Like fetch, but never reaches this computer or the local network, also through redirects. */
export function safeFetch(url: string | URL, init: RequestInit = {}): Promise<Response> {
	return undiciFetch(url, { ...(init as object), dispatcher }) as unknown as Promise<Response>;
}

/** Whether a fetch failed because it led to a local address. */
export function isRefusedAddress(error: unknown): boolean {
	for (let current = error; current instanceof Error; current = current.cause) {
		if (current.message.startsWith(REFUSED)) return true;
	}
	return false;
}
