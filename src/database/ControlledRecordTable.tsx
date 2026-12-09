import { useState, type ReactNode } from "react";
import { ArrowUpRight, ChevronDown, ChevronRight, RefreshCw } from "lucide-react";
import type {
  Property,
  RecordPatch,
  RecordProjection,
} from "../shared/types";
import type { RecordAttachmentActions } from "../shared/assets";
import { PropertyField } from "./PropertyField";
import { possibleRecordParents, type RecordBranch } from "./record-tree";
import "./controlled-record-table.css";

export type RecordTableState = {
  status:
    | "idle"
    | "pending"
    | "saving"
    | "saved"
    | "conflict"
    | "unknown"
    | "blocked"
    | "error";
  error?: string;
  /** False until App has attached this record's read snapshot to a session. */
  editable?: boolean;
};

export type RecordTableExtras = {
  selectionHeader: ReactNode;
  columnHeaders: ReactNode;
  selectCell: (record: RecordProjection) => ReactNode;
  valueCells: (record: RecordProjection) => ReactNode;
  footer: ReactNode;
  hierarchy?: {
    branches: ReadonlyMap<string, RecordBranch>;
    toggle?: (id: string) => void;
    expand: (id: string) => void;
  };
};

export type ControlledRecordTableProps = {
  extras?: RecordTableExtras;
  databasePageId: string;
  /** Parent overlays its retained drafts; this component never owns a copy. */
  records: readonly RecordProjection[];
  properties: readonly Property[];
  attachments?: RecordAttachmentActions;
  states?: Readonly<Record<string, RecordTableState>>;
  inputTexts?: Readonly<Record<string, Readonly<Record<string, string>>>>;
  onInputTextChange?: (
    pageId: string,
    propertyId: string,
    text: string,
  ) => void;
  onPatch: (pageId: string, patch: RecordPatch) => void;
  onDuplicate?: (record: RecordProjection) => void;
  onTrash?: (record: RecordProjection) => void;
  parentCandidates?: readonly RecordProjection[];
  onCreateChild?: (record: RecordProjection) => void;
  onReparent?: (record: RecordProjection, parentRecordId: string | null) => void;
  onOpenRecord: (pageId: string) => void;
  /** Keep a focused row in place while its filter/sort/group values change. */
  onEditingChange?: (pageId: string | null) => void;
  /** Resolve an existing operation. This never means resend with a new ID. */
  onResolve?: (pageId: string) => void;
};

export function RecordTreePrefix({ record, branch, toggle }: {
  record: RecordProjection;
  branch?: RecordBranch;
  toggle?: (id: string) => void;
}) {
  if (!branch) return null;
  const Chevron = branch.expanded ? ChevronDown : ChevronRight;
  return <span className="r3-record-tree-prefix" style={{ paddingInlineStart: Math.min(branch.depth, 12) * 14 }}>
    {branch.hasChildren && (toggle
      ? <button type="button" aria-expanded={branch.expanded}
          aria-label={`${record.title || "無題"}のサブアイテムを${branch.expanded ? "折りたたむ" : "展開"}`}
          onClick={() => toggle(record.pageId)}><Chevron size={14} aria-hidden="true" /></button>
      : <Chevron size={14} aria-hidden="true" />)}
  </span>;
}

const saveLabels: Record<RecordTableState["status"], string> = {
  idle: "",
  pending: "保存待ち",
  saving: "保存中…",
  saved: "保存済み",
  conflict: "競合・入力保持中",
  unknown: "保存結果を確認中",
  blocked: "編集できません",
  error: "保存できません",
};
const editableTypes: readonly Property["type"][] = [
  "text",
  "number",
  "checkbox",
  "select",
  "date",
  "attachment",
];

/** Controlled live-editing surface. Save/session identity, sequence, queue,
 * failures and navigation stay in App's coordinator. No revision is inferred
 * or returned from these controls. Local settings writers are not mounted. */
export function ControlledRecordTable({
  attachments,
  databasePageId,
  records,
  properties,
  states = {},
  inputTexts = {},
  onInputTextChange,
  onPatch,
  onDuplicate, onTrash, onOpenRecord,
  parentCandidates = [], onCreateChild, onReparent,
  onEditingChange,
  onResolve, extras,
}: ControlledRecordTableProps) {
  const [parentPicker, setParentPicker] = useState<string>();
  if (
    records.some((record) => record.databasePageId !== databasePageId) ||
    new Set(records.map((record) => record.pageId)).size !== records.length
  )
    return <p role="alert">レコードの所属を確認できないため編集できません。</p>;
  const visible = records.filter((record) => record.deletedAt === null);

  return (
    <section className="r3-db r4-record-table" aria-label="レコードを編集">
      <div className="r3-db-scroll" data-record-table-scroll>
        <table className="r3-table">
          <thead>
            <tr>
              {extras?.selectionHeader}
              <th scope="col">名前</th>
              {properties.map((property) => (
                <th scope="col" key={property.id}>
                  {property.name}
                </th>
              ))}
              {extras?.columnHeaders}
              <th scope="col">保存状態</th>
            </tr>
          </thead>
          <tbody>
            {visible.map((record) => {
              const state = states[record.pageId];
              const status = state?.status ?? "idle";
              const branch = extras?.hierarchy?.branches.get(record.pageId);
              const locked = branch?.context || state?.editable !== true ||
                ["conflict", "unknown", "blocked", "error"].includes(status);
              return (
                <tr
                  key={record.pageId}
                  data-record-id={record.pageId}
                  data-save-state={status}
                  aria-busy={status === "pending" || status === "saving"}
                  onFocusCapture={() => onEditingChange?.(record.pageId)}
                  onBlurCapture={(event) => {
                    if (!event.currentTarget.contains(event.relatedTarget as Node | null))
                      onEditingChange?.(null);
                  }}
                >
                  {branch?.context ? <td /> : extras?.selectCell(record)}
                  <td>
                    <div className="r4-record-name">
                      <RecordTreePrefix record={record} branch={branch} toggle={extras?.hierarchy?.toggle} />
                      {branch?.context && <span className="r3-record-context">祖先</span>}
                      <input
                        className="r3-title-input"
                        aria-label={`名前 ${record.title || "無題"}`}
                        maxLength={500}
                        value={record.title}
                        disabled={locked}
                        placeholder="無題"
                        onChange={(event) =>
                          onPatch(record.pageId, { title: event.target.value })
                        }
                      />
                      <button
                        type="button"
                        className="r4-record-open"
                        aria-label={`開く ${record.title || "無題"}`}
                        data-record-open-id={record.pageId}
                        onClick={() => onOpenRecord(record.pageId)}
                      >
                        <ArrowUpRight size={15} aria-hidden="true" />
                      </button>
                    </div>
                  </td>
                  {properties.map((property) => (
                    <td key={property.id} data-property-id={property.id}>
                      <PropertyField
                        attachments={attachments}
                        property={property}
                        value={record.values[property.id]}
                        ariaLabel={`${property.name} ${record.title || "無題"}`}
                        disabled={locked || !editableTypes.includes(property.type)}
                        inputText={inputTexts[record.pageId]?.[property.id]}
                        onInputTextChange={onInputTextChange ? (text) =>
                          onInputTextChange(record.pageId, property.id, text)
                          : undefined}
                        onChange={(value) =>
                          onPatch(record.pageId, {
                            values: { [property.id]: value },
                          })
                        }
                      />
                    </td>
                  ))}
                  {extras?.valueCells(record)}
                  <td>
                    <div className="r4-record-status">
                      <span role="status" title={state?.error}>
                        {state?.error || saveLabels[status]}
                      </span>
                      {onDuplicate && <button disabled={locked} onClick={() => onDuplicate(record)}>複製</button>}
                      {onTrash && <button disabled={locked} onClick={() => onTrash(record)}>ゴミ箱へ移動</button>}
                      {branch && !branch.context && onCreateChild && <button type="button" disabled={locked || status === "pending" || status === "saving"}
                        aria-label={`${record.title || "無題"}にサブアイテムを追加`}
                        onClick={() => {
                          extras?.hierarchy?.expand(record.pageId);
                          onCreateChild(record);
                        }}>子を追加</button>}
                      {branch && !branch.context && onReparent && <div className="r3-record-parent-controls">
                        <button type="button" disabled={locked} aria-expanded={parentPicker === record.pageId}
                          aria-label={`${record.title || "無題"}の親を変更`}
                          onClick={() => setParentPicker(parentPicker === record.pageId ? undefined : record.pageId)}>親を変更</button>
                        {parentPicker === record.pageId && <>
                          <select aria-label={`${record.title || "無題"}の新しい親`} value="" disabled={locked}
                            onChange={event => {
                              if (!event.target.value) return;
                              setParentPicker(undefined);
                              onReparent(record, event.target.value);
                            }}>
                            <option value="" disabled>親を選択</option>
                            {possibleRecordParents(record, parentCandidates).map(parent =>
                              <option key={parent.pageId} value={parent.pageId}>{parent.title || "無題"}</option>)}
                          </select>
                          {record.parentRecordId && <button type="button" disabled={locked} onClick={() => {
                            setParentPicker(undefined);
                            onReparent(record, null);
                          }}>親を解除</button>}
                        </>}
                      </div>}
                      {status === "unknown" && onResolve && (
                        <button
                          type="button"
                          aria-label={`保存結果を確認 ${record.title || "無題"}`}
                          onClick={() => onResolve(record.pageId)}
                        >
                          <RefreshCw size={13} aria-hidden="true" />
                          確認
                        </button>
                      )}
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
          {extras?.footer}
        </table>
      </div>
      {visible.length === 0 && <p className="r3-empty">レコードがありません。</p>}
      <p className="r3-db-count">{visible.filter(record => !extras?.hierarchy?.branches.get(record.pageId)?.context).length} 件</p>
    </section>
  );
}
