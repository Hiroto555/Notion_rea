import { describe, expect, it, vi } from "vitest";
import { sharedRuntimeRequestSchema } from "../src/shared/shared-runtime-ipc";
import { requestSchema } from "../src/shared/types";
import {
  createWebRequestRouter,
  UnsupportedWebRequestError,
  webPrivateRequestPolicy,
  webSharedRequestPolicy,
} from "../src/shared/web-request-policy";

function wireTypes(schema: { options: readonly { shape: { type: unknown } }[] }) {
  return schema.options.flatMap(({ shape }) => {
    const discriminant = shape.type as { value?: string; options?: string[] };
    return discriminant.options ?? [discriminant.value];
  }).sort();
}

describe("Phase 2 Web wire policy", () => {
  it("classifies every private and shared discriminator", () => {
    expect(Object.keys(webPrivateRequestPolicy).sort()).toEqual(wireTypes(requestSchema));
    expect(Object.keys(webSharedRequestPolicy).sort()).toEqual(wireTypes(sharedRuntimeRequestSchema));
    expect(new Set(Object.values(webSharedRequestPolicy))).toEqual(new Set(["unsupported"]));
  });

  it("dispatches only the validated request to its registered local handler", async () => {
    const move = vi.fn(async () => null);
    const load = vi.fn(async () => ({ pages: [] }));
    const route = createWebRequestRouter({ load, move });
    await expect(route({ type: "load" })).resolves.toEqual({ pages: [] });
    expect(load).toHaveBeenCalledExactlyOnceWith({ type: "load" });
    expect(move).not.toHaveBeenCalled();
    await expect(route({ type: "move", id: "page" })).rejects.toBeInstanceOf(TypeError);
    await expect(route({ type: "not-a-wire-type" })).rejects.toBeInstanceOf(TypeError);
    expect(move).not.toHaveBeenCalled();
  });

  it.each(["desktop:capabilities", "storage:rawSalvage", "sync:status", "recovery:list"] as const)(
    "rejects desktop-only %s even if a handler was accidentally passed in",
    async (type) => {
      const desktop = vi.fn(async () => null);
      const route = createWebRequestRouter({ load: vi.fn(), [type]: desktop });
      await expect(route({ type })).rejects.toMatchObject({ code: "UNSUPPORTED_WEB_REQUEST", requestType: type });
      expect(desktop).not.toHaveBeenCalled();
    },
  );

  it("distinguishes an unavailable handler from cancellation and a failed dispatch", async () => {
    const error = new Error("result unconfirmed");
    const attach = vi.fn(async () => null);
    const read = vi.fn(async () => { throw error; });
    const route = createWebRequestRouter({ attach, "recovery:read": read });
    await expect(route({ type: "backup" })).rejects.toBeInstanceOf(UnsupportedWebRequestError);
    await expect(route({ type: "startup:status" })).rejects.toBeInstanceOf(UnsupportedWebRequestError);
    await expect(route({ type: "attach" })).resolves.toBeNull();
    await expect(route({ type: "recovery:read" })).rejects.toBe(error);
    expect(attach).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledTimes(1);
  });
});
