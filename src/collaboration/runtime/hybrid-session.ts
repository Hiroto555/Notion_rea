import type { Doc } from "../../shared/types";
import type { MemoryInvitations, Session } from "../invitations";
import type { PermissionCommand } from "../permissions";
import { clone, demand, identifier } from "./contract";
import { applyIntent, initialPage, prepare, type Intent, type PageEdit, type Request } from "./hybrid-page";
import { selection } from "./hybrid-text";

export type { PageEdit };

type Options = {
  enabled?: boolean;
  invitations: MemoryInvitations;
  pageId: string;
  document: Doc;
};

/** One in-memory authority per shared page. Only the host supplies authenticated sessions. */
export function createHybridPage({ enabled, invitations, pageId, document }: Options) {
  if (enabled !== true) return null;
  let head = initialPage(document, identifier(pageId));
  let connections = 0;
  const listeners = new Set<() => void>();
  const read = { action: "read", surface: "page", pageIds: [pageId] } satisfies PermissionCommand;
  const event = { ...read, surface: "event" } satisfies PermissionCommand;
  const edit = { action: "edit", pageId } satisfies PermissionCommand;

  function connect(session: Session) {
    const identity = structuredClone(session);
    const actor = identity.actorId;
    const replica = ++connections;
    let counter = 0;
    function authorize(command: typeof read | typeof edit) {
      demand(invitations.authorize(identity, command), "ACCESS_DENIED");
    }
    authorize(read);
    const canDraft = invitations.authorize(identity, edit);
    let local = head;
    let online = true;
    let composition: { blockId: string; from: number; to: number } | undefined;
    const pending: Intent[] = [];
    const subscriptions = new Set<() => void>();

    // Invalidate after commit, outside the transaction. The editor pulls a
    // fresh snapshot when ready; notification alone never changes its base.
    function subscribe(onChange: () => void) {
      demand(online, "OFFLINE");
      authorize(read);
      let delivered = local.revision;
      function unsubscribe() {
        subscriptions.delete(deliver);
        listeners.delete(deliver);
      }
      function deliver() {
        if (!listeners.has(deliver) || !online || composition || delivered === head.revision) return;
        if (!invitations.authorize(identity, event)) {
          unsubscribe();
          return;
        }
        delivered = head.revision;
        onChange();
      }
      subscriptions.add(deliver);
      listeners.add(deliver);
      queueMicrotask(deliver);
      return unsubscribe;
    }

    function notify(targets: Set<() => void>) {
      for (const listener of targets) queueMicrotask(listener);
    }

    function publish(batch: Intent[]) {
      let next = head;
      for (const intent of batch) {
        authorize(edit);
        next = applyIntent(next, intent);
      }
      authorize(read);
      head = local = next;
      notify(batch.length ? listeners : subscriptions);
    }

    function editable() {
      if (online) authorize(edit);
      else demand(canDraft, "ACCESS_DENIED");
    }

    function submit(request: Request) {
      editable();
      const id = actor + ":" + replica + ":" + ++counter;
      const intent = prepare(local, { id, actor, clock: local.revision + 1 }, request);
      if (online) publish([intent]);
      else {
        local = applyIntent(local, intent);
        pending.push(intent);
      }
    }

    function editPage(request: Request) {
      demand(!composition, "COMPOSING");
      submit(request);
      return current();
    }

    function current() {
      return {
        ...clone(local.state),
        revision: local.revision,
        online,
        composing: !!composition,
        pending: pending.length,
      };
    }

    return {
      // Offsets always refer to the last delivered view, not a newer server copy.
      snapshot() {
        if (online) authorize(read);
        if (online && !composition) local = head;
        return current();
      },
      subscribe,
      edit: (request: PageEdit) => editPage(request),
      undo: () => editPage({ kind: "undo" }),
      redo: () => editPage({ kind: "redo" }),
      beginComposition(blockId: string, from: number, to = from) {
        demand(!composition, "COMPOSING");
        editable();
        selection(local.view, blockId, from, to);
        composition = { blockId, from, to };
      },
      commitComposition(text: string) {
        demand(composition, "NOT_COMPOSING");
        if (text !== "") submit({ kind: "replace", ...composition, text });
        else if (online) authorize(read);
        composition = undefined;
        if (text === "") notify(subscriptions);
        return current();
      },
      cancelComposition() {
        composition = undefined;
        notify(subscriptions);
      },
      disconnect() {
        online = false;
      },
      reconnect() {
        demand(!composition, "COMPOSING");
        publish(pending);
        pending.length = 0;
        online = true;
        return current();
      },
      // Only locally authored input; a denied or ambiguous batch remains recoverable.
      drafts: () => clone(pending.map((intent) => intent.request)),
    };
  }
  return { connect };
}
