import { lookup } from "node:dns/promises";
import { request } from "node:https";
import { BlockList, isIP, type TcpNetConnectOpts } from "node:net";
import type { signWebhook } from "./signature";

const reserved = new BlockList();
for (const cidr of [
  "0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16",
  "172.16.0.0/12", "192.0.0.0/24", "192.0.2.0/24", "192.88.99.0/24", "192.168.0.0/16",
  "198.18.0.0/15", "198.51.100.0/24", "203.0.113.0/24", "224.0.0.0/3",
  "2001::/23", "2001:db8::/32", "2002::/16", "3fff::/20",
]) {
  const [address, bits] = cidr.split("/");
  reserved.addSubnet(address, Number(bits), isIP(address) === 4 ? "ipv4" : "ipv6");
}

// Only global unicast IPv6; exclude mapped IPv4, scopes and transition ranges.
function publicAddress(address: string) {
  if (isIP(address) === 4) return !reserved.check(address);
  return isIP(address) === 6 && /^[23][\da-f]{3}:/i.test(address) && !address.includes("%") &&
    !reserved.check(address, "ipv6");
}

function hostname(url: URL) {
  return url.hostname.replace(/^\[|\]$/g, "");
}

export function webhookUrl(endpoint: string) {
  const url = URL.parse(endpoint);
  if (!url || url.protocol !== "https:" || url.username || url.password || url.hash ||
      /(^|\.)(localhost|local)\.?$/i.test(url.hostname) ||
      (isIP(hostname(url)) && !publicAddress(hostname(url))))
    throw new Error("Unsafe webhook destination");
  return url;
}

type Signed = ReturnType<typeof signWebhook>;

// Resolve on every attempt. Keep the original hostname for TLS and Host, but
// allow connection fallback only within the checked set, without reuse or redirects.
export async function postWebhook(endpoint: string, prepare: () => Promise<Signed | null>) {
  const url = webhookUrl(endpoint);
  const host = hostname(url);
  const signal = AbortSignal.timeout(10_000);
  const deadline = new Promise<never>((_, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
  const addresses = await Promise.race([isIP(host) ? [{ address: host }] : lookup(host, { all: true }), deadline]);
  if (!addresses.length || addresses.some(({ address }) => !publicAddress(address))) return "unsafe";
  const pinned = addresses.map(({ address }) => ({ address, family: isIP(address) }));
  const connect: Pick<TcpNetConnectOpts, "autoSelectFamily" | "lookup"> = {
    autoSelectFamily: true,
    lookup: (_host, options, callback) => {
      if (options.all) process.nextTick(callback, null, pinned);
      else process.nextTick(callback, null, pinned[0].address, pinned[0].family);
    },
  };
  const signed = await Promise.race([prepare(), deadline]);
  if (!signed) return "denied";
  return new Promise<number>((resolve, reject) => {
    const req = request(url, {
      method: "POST", agent: false, rejectUnauthorized: true, ...connect,
      headers: signed.headers, signal,
    }, response => {
      response.destroy();
      resolve(response.statusCode ?? 0);
    });
    req.on("error", reject);
    req.end(signed.body);
  });
}
