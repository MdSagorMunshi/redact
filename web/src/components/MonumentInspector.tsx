/**
 * REDACT — web/src/components/MonumentInspector.tsx
 *
 * Right-side technical architectural dossier shown when a monolith is selected.
 * Every field is decoded from the deterministic 24-byte record; nothing here is
 * invented — the source entropy was destroyed before this record existed.
 */

import {
  ARCHETYPE_LABELS,
  FACADE_LABELS,
  formatShortSig,
  heightMetersFromClass,
} from "@shared/binary-schema";
import { getParcelCoords } from "@shared/grid-layout";
import type { LedgerRecord } from "@shared/protocol";

export interface MonumentInspectorProps {
  record: LedgerRecord | null;
  myMonumentId: number | null;
  onClose: () => void;
  onFocus: (monumentId: number) => void;
}

function formatLedgerId(id: number): string {
  const s = Math.max(0, Math.floor(id)).toString().padStart(6, "0");
  return `${s.slice(0, 3)},${s.slice(3)}`;
}

function formatSigned(n: number): string {
  return (n >= 0 ? "+" : "-") + String(Math.abs(n)).padStart(2, "0");
}

function formatInscribed(unixSeconds: number): string {
  const d = new Date(unixSeconds * 1000);
  const pad = (n: number): string => String(n).padStart(2, "0");
  const date = `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
  const time = `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
  return `${date} ${time} UTC`;
}

export function MonumentInspector(props: MonumentInspectorProps): React.JSX.Element | null {
  const record = props.record;
  if (!record) return null;

  const coords = getParcelCoords(record.monumentId);
  const isMine = props.myMonumentId === record.monumentId;

  const ledgerText =
    record.ledgerStatus === "committed"
      ? `COMMITTED // ${(record.shard ?? "SHARD-000").toUpperCase().replace(/\.BIN$/, "")}`
      : "LIVE BUFFER // PENDING GIT";

  const rows: ReadonlyArray<readonly [string, string]> = [
    ["SECTOR", `[ ${formatSigned(coords.sectorX)}, ${formatSigned(coords.sectorZ)} ]`],
    ["PARCEL", `( ${formatSigned(coords.gx)}, ${formatSigned(coords.gz)} )`],
    ["TYPOLOGY", ARCHETYPE_LABELS[record.archetype] ?? "UNCLASSIFIED"],
    ["FACADE", FACADE_LABELS[record.facadePattern] ?? "UNSCORED SLAB"],
    ["ELEVATION", `${heightMetersFromClass(record.heightClass).toFixed(1)} m`],
    ["INSCRIBED", formatInscribed(record.createdAt)],
    ["LEDGER", ledgerText],
  ];

  return (
    <div className="panel panel--inspector">
      <div className="inspector-head">
        <div className="inspector-title">MONOLITH #{formatLedgerId(record.monumentId)}</div>
        <button type="button" className="inspector-close" onClick={props.onClose}>
          [ X ]
        </button>
      </div>

      <div className="badge-row">
        <span className={`badge ${isMine ? "badge--mine" : ""}`}>
          {formatShortSig(record.shortSig)}
        </span>
        {isMine ? <span className="badge badge--mine">YOUR TRACE</span> : null}
      </div>

      <div className="kv">
        {rows.map(([key, value]) => (
          <div className="kv-row" key={key}>
            <span className="kv-key">{key}</span>
            <span className={`kv-val ${isMine ? "kv-val--mine" : ""}`}>{value}</span>
          </div>
        ))}
      </div>

      <div className="inspector-actions">
        <button
          type="button"
          className="btn btn--accent"
          onClick={() => props.onFocus(record.monumentId)}
        >
          [ FOCUS CAMERA ]
        </button>
      </div>

      <div className="stamp">SOURCE ENTROPY REDACTED — NON-REVERSIBLE</div>
    </div>
  );
}
