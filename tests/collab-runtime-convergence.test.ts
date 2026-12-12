import { describe, expect, it } from "vitest";
import { author, project } from "../src/collaboration/crdt-eval/models";
import { fixture, incarnation, scenarios, workload } from "../src/collaboration/crdt-eval/workload";
import { MemoryInvitations, type Session } from "../src/collaboration/invitations";
import { locate, nodeText } from "../src/collaboration/runtime/document";
import { createHybridPage, type PageEdit } from "../src/collaboration/runtime/hybrid-session";
import { validDocument } from "../src/shared/validation";
import type { Doc } from "../src/shared/types";

const pageId = incarnation;
const owner = { role: "owner", commenter: true } as const;
const move = { kind: "block.move", blockId: "body", parentId: null, beforeId: "title" } as const;
const row = { kind: "table.row.insert", tableId: "grid", rowId: "r3", beforeId: null } as const;
const column = { kind: "table.column.insert", tableId: "grid", columnId: "c3", beforeId: null } as const;
const split = (offset: number, newId = "tail"): PageEdit => ({
  kind: "block.split",
  blockId: "body",
  offset,
  newId,
});
const replace = (from: number, to: number, text: string, blockId = "body"): PageEdit => ({
  kind: "replace",
  blockId,
  from,
  to,
  text,
});
const block = (document: Doc, id = "body") => locate(document, id).node;
const ids = (document: Doc) => document.content!.map((node) => node.attrs!.id);

function setup(role: "viewer" | "editor" = "editor", document = fixture().document) {
  const clock = { now: 1 };
  const invitations = MemoryInvitations.create(
    {
      orgId: "org",
      workspaceId: "ws",
      generation: 1,
      users: [
        {
          kind: "member",
          userId: "alice",
          deviceIds: ["mac", "phone"],
          organization: owner,
          workspace: owner,
        },
      ],
      pages: [
        { id: pageId, parentId: null, limits: [] },
        { id: "private", parentId: null, limits: [] },
      ],
    },
    { enabled: true, now: () => clock.now },
  )!;
  const session = (actorId: string, deviceId = "mac"): Session => ({
    orgId: "org",
    workspaceId: "ws",
    generation: invitations.snapshot().generation,
    actorId,
    deviceId,
  });
  const ticket = invitations.issue(session("alice"), {
    destination: { kind: "link" },
    expiresAt: 100,
    access: { kind: "guest", role, roots: [pageId], commenter: true },
  })!;
  expect(invitations.accept(session("bob"), ticket.fragment)).toBe(true);
  const options = { invitations, document, pageId };
  const server = createHybridPage({ ...options, enabled: true })!;
  const alice = server.connect(session("alice"));
  const bob = server.connect(session("bob"));
  return { alice, bob, server, options, invitations, session, clock };
}
type Client = ReturnType<typeof setup>["alice"];
const body = (client: Client, id = "body") => nodeText(block(client.snapshot().document, id));

describe("server ordered structure and stable rich-text anchors", () => {
  it("deletes and restores a long code block without counting each atom as a JSON node", () => {
    const code = "a".repeat(100_000);
    const { alice, bob } = setup("editor", {
      type: "doc",
      content: [
        { type: "codeBlock", attrs: { id: "body" }, content: [{ type: "text", text: code }] },
        { type: "paragraph", attrs: { id: "remaining" } },
      ],
    });
    alice.edit({ kind: "block.delete", blockId: "body" });
    expect(ids(bob.snapshot().document)).toEqual(["remaining"]);
    alice.undo();
    expect(body(bob)).toBe(code);
  });

  it("merges authored link marks with equivalent schema-filled defaults", () => {
    const { alice, bob } = setup();
    const link = block(alice.snapshot().document).content![1];
    alice.edit({
      kind: "insert",
      blockId: "body",
      offset: 6,
      run: {
        type: "text",
        text: "追記",
        marks: [{ type: "link", attrs: { href: "https://example.org/folio" } }],
      },
    });
    expect(block(bob.snapshot().document).content![1]).toEqual({ ...link, text: "参追記照先" });
    expect(alice.undo().document).toEqual(fixture().document);
  });

  it("rejects move Undo if replay would delete an image with its old parent", () => {
    const { alice, bob } = setup("editor", {
      type: "doc",
      content: [
        {
          type: "blockquote",
          attrs: { id: "quote" },
          content: [
            { type: "paragraph", attrs: { id: "empty" } },
            { type: "image", attrs: { id: "picture", src: "folio-asset://" + "a".repeat(64) } },
          ],
        },
        { type: "paragraph", attrs: { id: "title" } },
      ],
    });
    alice.edit({ ...move, blockId: "picture" });
    bob.snapshot();
    bob.edit({ kind: "block.delete", blockId: "quote" });
    const before = alice.snapshot();
    expect(() => alice.undo()).toThrow("DEPENDENT_EDIT");
    expect(bob.snapshot()).toEqual(before);
    bob.undo();
    expect(block(alice.undo().document, "quote").content![1].attrs!.id).toBe("picture");
  });

  it.each(scenarios)("matches the hybrid evaluation for %s, including held originals", (scenario) => {
    const clients = setup();
    const { operations } = workload(scenario);
    const expected = project(fixture(), author(operations), "hybrid");
    for (const { actor, edit, base } of operations) {
      const client = clients[actor];
      if (base > 0) client.snapshot();
      if (edit.kind === "undo") client.undo();
      else if (expected.pending.length && edit.kind === "insert") {
        client.disconnect();
        client.edit(edit);
        expect(() => client.reconnect()).toThrow(
          scenario === "delete-delay" ? "DELETED_TARGET" : "SPLIT_BOUNDARY",
        );
        expect(client.drafts()).toEqual([edit]);
      } else client.edit(edit);
    }
    const result = clients.alice.snapshot().document;
    expect(result).toEqual(expected.document);
    expect(validDocument(result)).toBe(true);
    if (!expected.pending.length) expect(clients.bob.snapshot().document).toEqual(result);
  });

  it("orders simultaneous moves on the server and does not replay Redo over the later move", () => {
    const { alice, bob } = setup();
    alice.edit(move);
    bob.edit({ ...move, beforeId: null });
    const order = ["title", "other", "grid", "body"];
    expect(ids(alice.snapshot().document)).toEqual(order);
    alice.undo();
    alice.redo();
    expect(ids(bob.snapshot().document)).toEqual(order);
    bob.undo();
    expect(ids(alice.snapshot().document)[0]).toBe("body");
    expect(alice.snapshot()).toEqual(bob.snapshot());
  });

  it("routes stale suffixes across multiple splits and keeps peer text through join and Redo", () => {
    const { alice, bob } = setup();
    bob.disconnect();
    bob.edit(replace(6, 6, "あと"));
    alice.edit(split(3));
    alice.edit({ kind: "block.split", blockId: "tail", newId: "last", offset: 2 });
    bob.reconnect();
    expect(body(bob, "last")).toBe("参あと照先続き");
    bob.edit(replace(0, 0, "前", "last"));
    alice.undo();
    expect(body(alice, "tail")).toBe("🌸前参あと照先続き");
    alice.undo();
    expect(body(bob)).toBe("日本語🌸前参あと照先続き");
    alice.redo();
    alice.redo();
    expect(body(bob, "last")).toBe("前参あと照先続き");
    expect(alice.snapshot()).toEqual(bob.snapshot());
  });

  it.each([true, false])("fills the intersection in both server orders (row first: %s)", (rowFirst) => {
    const { alice, bob } = setup();
    alice.disconnect();
    bob.disconnect();
    alice.edit(row);
    bob.edit(column);
    const order = rowFirst ? [alice, bob] : [bob, alice];
    for (const client of order) client.reconnect();
    const state = alice.snapshot();
    expect(bob.snapshot()).toEqual(state);
    expect(block(state.document, "grid").content!.map((r) => r.content!.length)).toEqual([3, 3, 3]);
    const intersection = block(state.document, "r3").content![2].content![0].attrs!.id as string;
    bob.edit(replace(0, 0, "共有", intersection));
    expect(() => alice.undo()).toThrow("DEPENDENT_EDIT");
    expect(body(alice, intersection)).toBe("共有");
    bob.undo();
    alice.undo();
    expect(alice.snapshot().tables[0].rowIds).toEqual(["r1", "r2"]);
    alice.redo();
    bob.redo();
    expect(body(alice, intersection)).toBe("共有");
  });

  it("does not let an unrelated split claim a previously generated cell's address", () => {
    const { alice, bob } = setup();
    const result = alice.edit(row);
    const cell = block(result.document, "r3").content![0].content![0].attrs!.id as string;
    bob.snapshot();
    bob.disconnect();
    bob.edit(replace(0, 0, "セル", cell));
    alice.undo();
    expect(() => alice.edit(split(1, cell))).toThrow("RESERVED_ID");
    expect(() => bob.reconnect()).toThrow("DELETED_TARGET");
    alice.redo();
    expect(nodeText(block(bob.reconnect().document, cell))).toBe("セル");
  });

  it("refuses stale row deletion and destructive Redo even for a visually identical replacement", () => {
    const { alice, bob } = setup();
    const remove = { kind: "table.row.delete", tableId: "grid", rowId: "r2" } as const;
    bob.edit(replace(0, 3, "r2a", "r2a-p"));
    expect(() => alice.edit(remove)).toThrow("STALE_DELETE");
    alice.snapshot();
    alice.edit(remove);
    alice.undo();
    bob.snapshot();
    bob.edit(replace(0, 0, "新", "r2b-p"));
    expect(() => alice.redo()).toThrow("STALE_DELETE");
    expect(body(alice, "r2b-p")).toBe("新r2b");
  });
});

describe("offline text and per-person history", () => {
  it("merges concurrent runs and their descendants independently of reconnect order", () => {
    function merge(reverse: boolean) {
      const { alice, bob } = setup();
      alice.disconnect();
      bob.disconnect();
      alice.edit(replace(0, 0, "私の"));
      alice.edit(replace(1, 1, "🌸"));
      bob.edit(replace(0, 0, "相手"));
      bob.edit(replace(2, 2, "の"));
      for (const client of reverse ? [bob, alice] : [alice, bob]) {
        client.reconnect();
        client.reconnect();
      }
      expect(body(alice)).toBe("私🌸の相手の日本語🌸参照先続き");
      expect(alice.snapshot()).toEqual(bob.snapshot());
      expect(alice.snapshot().revision).toBe(4);
      return alice.snapshot();
    }
    expect(merge(false)).toEqual(merge(true));
  });

  it("keeps peer descendants and independent delete tags across repeated Undo/Redo", () => {
    const { alice, bob } = setup();
    alice.edit(replace(0, 2, "甲乙"));
    bob.edit(replace(1, 3, "B"));
    bob.snapshot();
    bob.edit(replace(1, 1, "🌱"));
    alice.undo();
    expect(body(alice)).toBe("🌱日B🌸参照先続き");
    alice.redo();
    expect(body(bob)).toBe("甲🌱乙B🌸参照先続き");
    bob.undo();
    bob.undo();
    expect(body(alice)).toBe("甲乙語🌸参照先続き");
    alice.undo();
    expect(alice.snapshot().document).toEqual(fixture().document);
  });

  it("does not revive an inserted character on Redo if a peer deleted that ID", () => {
    const { alice, bob } = setup();
    alice.edit(replace(0, 0, "ABC"));
    bob.snapshot();
    bob.edit(replace(1, 2, ""));
    alice.undo();
    alice.redo();
    expect(body(alice)).toMatch(/^AC日/);
    bob.undo();
    expect(body(alice)).toMatch(/^ABC日/);
  });

  it("converges over repeated partitions with causal inserts, overlapping deletes, undo and mixed delivery", () => {
    function simulate(mask: number) {
      const { alice, bob } = setup();
      for (let wave = 0; wave < 4; wave++) {
        alice.disconnect();
        bob.disconnect();
        alice.edit(replace(0, 1, "a" + wave));
        bob.edit(replace(0, 1, "b" + wave));
        alice.edit(replace(1, 1, "甲"));
        bob.edit(replace(1, 1, "乙"));
        bob.undo();
        bob.redo();
        for (const client of mask & (1 << wave) ? [alice, bob] : [bob, alice]) client.reconnect();
        expect(alice.snapshot()).toEqual(bob.snapshot());
        expect(body(alice)).toMatch(new RegExp("^a甲" + wave + "b乙" + wave));
      }
      return alice.snapshot().document;
    }
    const expected = simulate(0);
    for (const mask of [5, 10, 15]) expect(simulate(mask)).toEqual(expected);
  });

  it("shares history by actor, never retargets a stale offline Undo, and clears only own Redo", () => {
    const { alice, bob, session, server } = setup();
    const phone = server.connect(session("alice", "phone"));
    alice.edit(replace(0, 0, "A"));
    phone.snapshot();
    phone.disconnect();
    phone.undo();
    alice.edit(replace(1, 1, "B"));
    expect(() => phone.reconnect()).toThrow("STALE_HISTORY");
    expect(body(alice)).toMatch(/^AB/);
    alice.undo();
    bob.edit(replace(0, 0, "C"));
    alice.redo();
    expect(body(alice)).toMatch(/^ABC/);
    alice.undo();
    alice.edit(replace(0, 0, "D"));
    expect(() => alice.redo()).toThrow("EMPTY_HISTORY");
  });

  it("keeps an entire failed batch local, then retries once after the conflict is resolved", () => {
    const { alice, bob } = setup();
    bob.disconnect();
    bob.edit(replace(0, 0, "B", "title"));
    bob.edit(replace(3, 3, "原文"));
    alice.edit(split(3));
    expect(() => bob.reconnect()).toThrow("SPLIT_BOUNDARY");
    expect(body(alice, "title")).toBe("共同編集");
    expect(bob.drafts()).toHaveLength(2);
    alice.undo();
    bob.reconnect();
    expect(body(alice, "title")).toBe("B共同編集");
    expect(body(alice)).toContain("原文");
    expect(bob.drafts()).toEqual([]);
  });
});

describe("composition and Unicode safety (headless)", () => {
  it("pins both views while composing; commits once per IME and preserves the other writer on Undo", () => {
    const { alice, bob } = setup();
    alice.beginComposition("body", 0, 3);
    bob.beginComposition("body", 0);
    expect(() => bob.edit(move)).toThrow("COMPOSING");
    expect(() => bob.undo()).toThrow("COMPOSING");
    expect(() => bob.reconnect()).toThrow("COMPOSING");
    expect(() => alice.beginComposition("body", 3)).toThrow("COMPOSING");
    alice.commitComposition("漢字");
    expect(body(bob)).toMatch(/^日本語/);
    expect(bob.snapshot()).toMatchObject({ revision: 0, composing: true });
    bob.commitComposition("仮名👨‍👩‍👧‍👦");
    expect(() => bob.commitComposition("仮名")).toThrow("NOT_COMPOSING");
    expect(body(alice)).toBe("漢字仮名👨‍👩‍👧‍👦🌸参照先続き");
    expect(alice.snapshot()).toEqual(bob.snapshot());
    alice.undo();
    expect(body(bob)).toBe("仮名👨‍👩‍👧‍👦日本語🌸参照先続き");
    bob.undo();
    expect(alice.snapshot().document).toEqual(fixture().document);
  });

  it("does not publish preedit, empty conversion or cancellation and holds an ambiguous commit", () => {
    const { alice, bob } = setup();
    alice.beginComposition("body", 0, 3);
    alice.commitComposition("");
    alice.beginComposition("body", 3);
    bob.edit(split(3));
    expect(() => alice.commitComposition("未確定")).toThrow("SPLIT_BOUNDARY");
    expect(alice.snapshot()).toMatchObject({ revision: 0, composing: true });
    expect(nodeText(bob.snapshot().document)).not.toContain("未確定");
    alice.cancelComposition();
    expect(alice.snapshot()).toEqual(bob.snapshot());
    expect(() => alice.undo()).toThrow("EMPTY_HISTORY");
  });

  it.each(["🌸", "👩🏽‍💻", "か\u3099", "🇯🇵", "❤️"])("rejects every interior UTF-16 gap of %s", (value) => {
    const { alice } = setup();
    alice.edit(replace(0, 0, value));
    const before = alice.snapshot();
    for (let i = 1; i < value.length; i++) {
      expect(() => alice.edit(split(i))).toThrow("GRAPHEME_BOUNDARY");
      expect(() => alice.edit(replace(0, i, ""))).toThrow("GRAPHEME_BOUNDARY");
      expect(() => alice.beginComposition("body", i)).toThrow("GRAPHEME_BOUNDARY");
    }
    expect(alice.snapshot()).toEqual(before);
    alice.edit(split(value.length));
    expect(body(alice)).toBe(value);
  });

  it("refuses malformed UTF-16 without normalizing or advancing history", () => {
    const { alice, bob } = setup();
    expect(() => alice.edit(replace(0, 0, "\uD83C"))).toThrow("UNICODE");
    alice.beginComposition("body", 0);
    expect(() => alice.commitComposition("\uDF38")).toThrow("UNICODE");
    expect(bob.snapshot().revision).toBe(0);
    alice.commitComposition("🌸");
    expect(body(bob)).toMatch(/^🌸日本語/);
    alice.undo();
    expect(() => alice.undo()).toThrow("EMPTY_HISTORY");
  });

  it("does not sever a grapheme formed since authoring, even via Undo", () => {
    const { alice, bob } = setup();
    alice.edit(replace(0, 0, "か"));
    bob.snapshot();
    bob.edit(replace(1, 1, "\u3099"));
    expect(() => alice.edit(replace(0, 1, ""))).toThrow("GRAPHEME_BOUNDARY");
    expect(() => alice.undo()).toThrow("GRAPHEME_BOUNDARY");
    expect(body(alice)).toMatch(/^か\u3099/);
    bob.undo();
    alice.undo();
    expect(alice.snapshot().document).toEqual(fixture().document);
  });
});

describe("live invitation authority", () => {
  it("defers event delivery during IME and offline periods and reauthorizes queued events", async () => {
    const { alice, bob, invitations, session } = setup();
    const revisions: number[] = [];
    const unsubscribe = bob.subscribe(() => revisions.push(bob.snapshot().revision));
    alice.edit(move);
    await Promise.resolve();
    expect(revisions).toEqual([1]);
    bob.beginComposition("body", 0);
    alice.edit(column);
    await Promise.resolve();
    expect(revisions).toEqual([1]);
    bob.cancelComposition();
    await Promise.resolve();
    expect(revisions).toEqual([1, 2]);
    bob.disconnect();
    alice.edit(row);
    await Promise.resolve();
    expect(revisions).toEqual([1, 2]);
    bob.reconnect();
    await Promise.resolve();
    expect(revisions).toEqual([1, 2, 3]);
    alice.edit(split(3));
    invitations.remove(session("alice"), "bob");
    await Promise.resolve();
    expect(revisions).toEqual([1, 2, 3]);
    unsubscribe();
  });

  it("is off by default, scopes each session and isolates supplied data", () => {
    const { options, server, session, alice, bob } = setup();
    expect(createHybridPage(options)).toBeNull();
    const restricted = createHybridPage({ ...options, enabled: true, pageId: "private" })!;
    expect(() => restricted.connect(session("bob"))).toThrow("ACCESS_DENIED");
    expect(() => server.connect(session("bob", "unknown"))).toThrow("ACCESS_DENIED");
    expect(() => server.connect({ ...session("alice"), workspaceId: "other" })).toThrow("ACCESS_DENIED");
    options.document.content!.length = 0;
    alice.snapshot().document.content!.length = 0;
    expect(bob.snapshot().document).toEqual(fixture().document);
  });

  it("never treats a commenting viewer as an online or offline editor", () => {
    const { alice, bob, session, server } = setup("viewer");
    const identity = session("bob");
    const viewer = server.connect(identity);
    Object.assign(identity, session("alice"));
    expect(() => viewer.edit(row)).toThrow("ACCESS_DENIED");
    alice.edit(move);
    expect(bob.snapshot()).toEqual(alice.snapshot());
    expect(() => bob.undo()).toThrow("ACCESS_DENIED");
    expect(() => bob.beginComposition("body", 0)).toThrow("ACCESS_DENIED");
    bob.disconnect();
    expect(() => bob.edit(replace(0, 0, "禁止"))).toThrow("ACCESS_DENIED");
    expect(bob.drafts()).toEqual([]);
  });

  it("rechecks removal on commit, history, delivery and reconnect without refreshing a stale generation", () => {
    const { alice, bob, server, session, invitations } = setup();
    const offline = server.connect(session("bob"));
    bob.edit(replace(0, 0, "受理済"));
    offline.disconnect();
    const draft = replace(0, 0, "非公開の下書き");
    offline.edit(draft);
    offline.edit(row);
    bob.beginComposition("body", 0);
    expect(invitations.remove(session("alice"), "bob")).toBe(true);
    expect(() => bob.commitComposition("拒否")).toThrow("ACCESS_DENIED");
    bob.cancelComposition();
    expect(() => bob.undo()).toThrow("ACCESS_DENIED");
    expect(() => bob.redo()).toThrow("ACCESS_DENIED");
    expect(() => bob.edit(move)).toThrow("ACCESS_DENIED");
    expect(() => bob.snapshot()).toThrow("ACCESS_DENIED");
    expect(() => offline.reconnect()).toThrow("ACCESS_DENIED");
    expect(offline.drafts()).toEqual([draft, row]);
    expect(() => alice.edit(column)).toThrow("ACCESS_DENIED");
    expect(() => server.connect(session("bob"))).toThrow("ACCESS_DENIED");
    const fresh = server.connect(session("alice"));
    expect(fresh.snapshot().revision).toBe(1);
    expect(body(fresh)).toMatch(/^受理済日本語/);
    expect(invitations.audit()).toContainEqual(
      expect.objectContaining({ action: "access", reason: "stale" }),
    );
    expect(JSON.stringify(invitations.audit())).not.toMatch(/拒否|下書き|受理済/);
  });

  it("stops at guest expiry without an explicit revocation notification", () => {
    const { bob, clock, invitations } = setup();
    clock.now = 100;
    expect(() => bob.edit(split(3))).toThrow("ACCESS_DENIED");
    expect(() => bob.snapshot()).toThrow("ACCESS_DENIED");
    expect(invitations.audit()).toContainEqual(
      expect.objectContaining({ action: "expire-guest", userId: "bob" }),
    );
  });
});
