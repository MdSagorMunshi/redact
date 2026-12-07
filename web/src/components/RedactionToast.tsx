/**
 * REDACT — web/src/components/RedactionToast.tsx
 *
 * Bottom-left transient telemetry readout shown for ~3 seconds when the
 * visitor's own trace is inscribed (new) or matched against the dedup filter
 * (existing). Offers a single [ LOCATE ] action that glides the camera in.
 */

import { useEffect } from "react";

export interface RedactionToastProps {
  monumentId: number | null;
  status: "created" | "existing" | null;
  onLocate: (monumentId: number) => void;
  onDismiss: () => void;
}

const TOAST_DURATION_MS = 3000;

function formatLedgerId(id: number): string {
  const s = Math.max(0, Math.floor(id)).toString().padStart(6, "0");
  return `${s.slice(0, 3)},${s.slice(3)}`;
}

export function RedactionToast(props: RedactionToastProps): React.JSX.Element | null {
  const { monumentId, status, onDismiss } = props;

  useEffect(() => {
    if (monumentId == null) return;
    const timer = setTimeout(onDismiss, TOAST_DURATION_MS);
    return () => clearTimeout(timer);
  }, [monumentId, onDismiss]);

  if (monumentId == null || status == null) return null;

  const line =
    status === "created"
      ? `SIGNAL HASHED -> ENTROPY DESTROYED -> INSCRIBED MONOLITH #${formatLedgerId(monumentId)}`
      : `DUPLICATE HASH FILTERED -> LOCATED EXISTING MONOLITH #${formatLedgerId(monumentId)}`;

  return (
    <div className={`panel toast ${status === "existing" ? "toast--existing" : ""}`}>
      <span className="toast-line">{line}</span>
      <button type="button" className="toast-link" onClick={() => props.onLocate(monumentId)}>
        [ LOCATE ]
      </button>
    </div>
  );
}
