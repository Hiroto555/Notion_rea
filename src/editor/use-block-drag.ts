import { closeHistory } from "@tiptap/pm/history";
import type { Editor } from "@tiptap/react";
import {
  useEffect,
  useRef,
  useState,
  type DragEvent,
  type RefObject,
} from "react";
import {
  blockDragScrollSpeed,
  blockDropPlanner,
  blockDropTransaction,
  type BlockDropTarget,
} from "./block-drop";

export const BLOCK_DRAG_TYPE = "application/x-folio-blocks";
type Line = { top: number; left: number; width: number };
export type ReadBlockDropHit = (
  element: Element,
  y: number,
  nested: boolean,
  ids: readonly string[],
) => { target: BlockDropTarget; line: Line } | null;
type DragSession = {
  token: string;
  ids: readonly string[];
  nested: boolean;
  scrollport: HTMLElement | null;
  point: { x: number; y: number } | null;
  frame: number;
  previousFrame: number;
  doc?: Editor["state"]["doc"];
  plan?: ReturnType<typeof blockDropPlanner>;
  validity: Map<string, "move" | "unchanged" | null>;
};

function scrollableAncestor(host: HTMLElement) {
  for (let el = host.parentElement; el; el = el.parentElement) {
    if (
      el.scrollHeight > el.clientHeight &&
      /^(auto|scroll|overlay)$/.test(getComputedStyle(el).overflowY)
    )
      return el;
  }
  return null;
}

export function useBlockDrag({
  editor,
  host,
  readHit,
  disabled,
  documentId,
  onMoved,
}: {
  editor: Editor | null;
  host: RefObject<HTMLDivElement | null>;
  readHit: RefObject<ReadBlockDropHit | null>;
  disabled: boolean;
  documentId: string;
  onMoved: () => void;
}) {
  const active = useRef<DragSession | null>(null);
  const [line, setLine] = useState<Line | null>(null);
  const canEdit = () =>
    !disabled && !!editor?.isEditable && !editor.isDestroyed;
  function clearPreview(session: DragSession) {
    cancelAnimationFrame(session.frame);
    session.frame = 0;
    session.point = null;
    session.previousFrame = 0;
    setLine(null);
  }
  function end() {
    if (!active.current) return;
    clearPreview(active.current);
    active.current = null;
  }
  function preview(session: DragSession, element: Element | null, y: number) {
    const hit =
      canEdit() && element
        ? readHit.current?.(element, y, session.nested, session.ids)
        : null;
    const doc = editor?.state.doc;
    let next: Line | null = null;
    let acceptable = false;
    if (hit && doc) {
      if (doc !== session.doc) {
        session.doc = doc;
        session.plan = blockDropPlanner(doc);
        session.validity.clear();
      }
      const { target } = hit;
      const key = target.side === "end" ? "end" : `${target.side}:${target.id}`;
      if (!session.validity.has(key)) {
        const move = session.plan?.(session.ids, target);
        session.validity.set(
          key,
          move === "unchanged" ? "unchanged" : move ? "move" : null,
        );
      }
      const validity = session.validity.get(key);
      acceptable = !!validity;
      if (validity === "move") next = hit.line;
    }
    setLine((prev) =>
      prev &&
      next &&
      prev.top === next.top &&
      prev.left === next.left &&
      prev.width === next.width
        ? prev
        : next,
    );
    return acceptable;
  }
  function scrollSpeed(session: DragSession) {
    if (!session.scrollport || !session.point) return 0;
    const { top, bottom, left, right } =
      session.scrollport.getBoundingClientRect();
    const { x, y } = session.point;
    if (x < Math.max(0, left) || x >= Math.min(window.innerWidth, right))
      return 0;
    return blockDragScrollSpeed(
      y,
      Math.max(0, top),
      Math.min(window.innerHeight, bottom),
    );
  }
  function queueScroll(session: DragSession) {
    if (session.frame) return;
    session.frame = requestAnimationFrame((now) => {
      session.frame = 0;
      if (active.current !== session || !canEdit()) return;
      const speed = scrollSpeed(session);
      const { scrollport, point } = session;
      if (!speed || !scrollport || !point) return;
      const elapsed = session.previousFrame
        ? Math.min(32, now - session.previousFrame)
        : 16;
      session.previousFrame = now;
      const before = scrollport.scrollTop;
      const step =
        Math.sign(speed) *
        Math.max(1, Math.round((Math.abs(speed) * elapsed) / 1000));
      scrollport.scrollBy({ top: step, behavior: "instant" });
      preview(session, document.elementFromPoint(point.x, point.y), point.y);
      if (scrollport.scrollTop !== before) queueScroll(session);
    });
  }
  function track(session: DragSession, x: number, y: number) {
    session.point = { x, y };
    if (scrollSpeed(session)) queueScroll(session);
    else {
      cancelAnimationFrame(session.frame);
      session.frame = 0;
      session.previousFrame = 0;
    }
  }

  useEffect(() => {
    if (disabled) end();
    if (!editor || disabled) return;
    const outsideDragOver = (event: globalThis.DragEvent) => {
      const session = active.current;
      if (
        !session ||
        !(event.target instanceof Element) ||
        host.current?.contains(event.target)
      )
        return;
      setLine(null);
      if (session.scrollport?.contains(event.target))
        track(session, event.clientX, event.clientY);
      else clearPreview(session);
    };
    const outsideDrop = (event: globalThis.DragEvent) => {
      if (
        !(event.target instanceof Node) ||
        !host.current?.contains(event.target)
      )
        end();
    };
    const leaveWindow = (event: globalThis.DragEvent) => {
      if (
        active.current &&
        !event.relatedTarget &&
        (event.target === document.documentElement ||
          event.target === document ||
          !document.elementFromPoint(event.clientX, event.clientY))
      )
        clearPreview(active.current);
    };
    const escape = (event: KeyboardEvent) => {
      if (!active.current || event.key !== "Escape") return;
      end();
      event.stopPropagation();
    };
    window.addEventListener("dragover", outsideDragOver, true);
    window.addEventListener("drop", outsideDrop, true);
    window.addEventListener("dragleave", leaveWindow, true);
    window.addEventListener("dragend", end, true);
    window.addEventListener("blur", end);
    window.addEventListener("keydown", escape, true);
    return () => {
      window.removeEventListener("dragover", outsideDragOver, true);
      window.removeEventListener("drop", outsideDrop, true);
      window.removeEventListener("dragleave", leaveWindow, true);
      window.removeEventListener("dragend", end, true);
      window.removeEventListener("blur", end);
      window.removeEventListener("keydown", escape, true);
      end();
    };
  }, [editor, disabled, documentId, host]);

  return {
    line,
    start(event: DragEvent, ids: readonly string[], nested: boolean) {
      end();
      if (!canEdit() || !host.current) {
        event.preventDefault();
        return;
      }
      const token = crypto.randomUUID();
      event.dataTransfer.setData(BLOCK_DRAG_TYPE, token);
      event.dataTransfer.effectAllowed = "move";
      active.current = {
        ids: [...ids],
        nested,
        token,
        scrollport: scrollableAncestor(host.current),
        point: null,
        frame: 0,
        previousFrame: 0,
        validity: new Map(),
      };
    },
    over(event: DragEvent) {
      if (!event.dataTransfer.types.includes(BLOCK_DRAG_TYPE)) return;
      event.stopPropagation();
      const session = active.current;
      if (!session || !canEdit() || !(event.target instanceof Element)) return;
      track(session, event.clientX, event.clientY);
      if (preview(session, event.target, event.clientY)) {
        event.preventDefault();
        event.dataTransfer.dropEffect = "move";
      } else {
        event.dataTransfer.dropEffect = "none";
      }
    },
    drop(event: DragEvent) {
      if (!event.dataTransfer.types.includes(BLOCK_DRAG_TYPE)) return false;
      event.preventDefault();
      event.stopPropagation();
      const session = active.current;
      end();
      if (
        !session ||
        !canEdit() ||
        !editor ||
        !(event.target instanceof Element) ||
        event.dataTransfer.getData(BLOCK_DRAG_TYPE) !== session.token
      )
        return true;
      const hit = readHit.current?.(
        event.target,
        event.clientY,
        session.nested,
        session.ids,
      );
      const tr =
        hit && blockDropTransaction(editor.state, session.ids, hit.target);
      if (tr) {
        const before = editor.state.doc;
        editor.view.dispatch(tr);
        if (editor.state.doc !== before) {
          editor.view.dispatch(closeHistory(editor.state.tr));
          onMoved();
          editor.view.focus();
        }
      }
      return true;
    },
  };
}
