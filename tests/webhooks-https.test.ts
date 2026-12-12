import type { RequestOptions } from "node:https";
import { beforeEach, expect, it, vi } from "vitest";
import { postWebhook, webhookUrl } from "../src/webhooks/https";

const { request, lookup } = vi.hoisted(() => ({ request: vi.fn(), lookup: vi.fn() }));
vi.mock("node:https", () => ({ request }));
vi.mock("node:dns/promises", () => ({ lookup }));

const endpoint = "https://hooks.example:9443/events";
const prepare = vi.fn(async () => ({
  headers: { "content-type": "application/json", "webhook-id": "id", "webhook-signature": "mac", "webhook-timestamp": "0" },
  body: "{}",
}));

beforeEach(() => {
  vi.clearAllMocks();
  request.mockImplementation((_url, _options, reply) => ({
    on: vi.fn(), end: () => reply({ statusCode: 302, destroy: vi.fn() }),
  }));
});

it.each([
  "http://hooks.example", "ftp://hooks.example", "file:///etc", "not a URL",
  "https://user:pass@hooks.example", "https://hooks.example/#secret", "https://localhost.",
  "https://abc.localhost", "https://service.local", "https://0", "https://127.1",
  "https://0x7f000001", "https://[::ffff:127.0.0.1]", "https://[fe80::1]", "https://10.0.0.1",
])("rejects invalid or non-public destinations: %s", url => {
  expect(() => webhookUrl(url)).toThrow("Unsafe webhook destination");
});

it.each([
  "0.0.0.0", "127.1.2.3", "10.3.4.5", "172.16.0.1", "172.31.255.255", "192.168.255.255",
  "169.254.169.254", "100.64.0.1", "100.127.255.255", "192.0.2.1", "198.18.1.1", "224.0.0.1",
  "255.255.255.255", "::", "::1", "fc00::1", "fd00::1", "fe80::1", "ff02::1", "::ffff:a00:1",
  "64:ff9b::a00:1", "2002:a00:1::", "2001:db8::1", "2001::1", "2::1", "invalid",
])("blocks all delivery when any DNS answer is unsafe: %s", async address => {
  lookup.mockResolvedValueOnce([{ address: "1.1.1.1" }, { address }]);
  expect(await postWebhook(endpoint, prepare)).toBe("unsafe");
  expect(request).not.toHaveBeenCalled();
  expect(prepare).not.toHaveBeenCalled();
});

it.each([["1.1.1.1", 4], ["2606:4700:4700::1111", 6]] as const)(
  "pins %s while preserving TLS hostname, refuses redirects and rechecks DNS", async (address, family) => {
    lookup.mockResolvedValueOnce([{ address }]).mockResolvedValueOnce([{ address: "10.0.0.1" }]);
    expect(await postWebhook(endpoint, prepare)).toBe(302);
    expect(request).toHaveBeenCalledTimes(1);
    const [url, options] = request.mock.calls[0] as [URL, RequestOptions];
    expect(url.href).toBe(endpoint);
    expect(options).toMatchObject({ method: "POST", agent: false, rejectUnauthorized: true });
    expect(options.signal).toBeInstanceOf(AbortSignal);
    const callback = vi.fn();
    options.lookup!("hooks.example", {}, callback);
    await new Promise<void>(resolve => process.nextTick(resolve));
    expect(callback).toHaveBeenCalledWith(null, address, family);
    expect(lookup).toHaveBeenCalledExactlyOnceWith("hooks.example", { all: true });
    expect(await postWebhook(endpoint, prepare)).toBe("unsafe");
    expect(request).toHaveBeenCalledTimes(1);
  });

it("lets Node fall back from unreachable IPv6 to a checked IPv4 address without resolving again", async () => {
  const addresses = [{ address: "2606:4700:4700::1111", family: 6 }, { address: "1.1.1.1", family: 4 }];
  lookup.mockResolvedValueOnce(addresses);
  await postWebhook(endpoint, prepare);
  const options: RequestOptions = request.mock.calls[0][1];
  expect(options.family).toBeUndefined();
  expect(options).toMatchObject({ autoSelectFamily: true });
  const callback = vi.fn();
  options.lookup!("hooks.example", { all: true }, callback);
  await new Promise<void>(resolve => process.nextTick(resolve));
  expect(callback).toHaveBeenCalledWith(null, addresses);
  expect(lookup).toHaveBeenCalledTimes(1);
});

it("does not perform DNS lookup for a public literal or send on permission denial", async () => {
  expect(await postWebhook("https://[2606:4700:4700::1111]/", async () => null)).toBe("denied");
  expect(lookup).not.toHaveBeenCalled();
  expect(request).not.toHaveBeenCalled();
});

it("bounds a stalled preflight and never posts a late result", async () => {
  const controller = new AbortController();
  const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(controller.signal);
  try {
    let resume!: () => void;
    lookup.mockImplementationOnce(() => new Promise(resolve => {
      resume = () => resolve([{ address: "1.1.1.1" }]);
    }));
    const pending = postWebhook(endpoint, prepare);
    controller.abort();
    await expect(pending).rejects.toThrow();
    resume();
    await Promise.resolve();
    expect(prepare).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
  } finally {
    timeout.mockRestore();
  }
});
