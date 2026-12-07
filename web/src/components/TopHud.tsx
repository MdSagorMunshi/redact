/**
 * REDACT — web/src/components/TopHud.tsx
 *
 * Top-left brand + live tabular stats strip, and the top-right Swiss-grid action
 * strip: Locate Mine, Jump #ID, camera-mode segmented buttons, and the audio
 * toggle. Pure presentation — every action is delegated upward to App.tsx which
 * forwards imperative commands to the CityEngine.
 */

import { useState } from "react";
import type { CameraMode } from "../engine/CityEngine";
import type { DataMode, SyncStatus } from "../net/ledgerClient";

export interface TopHudProps {
  totalMonoliths: number;
  onlineCount: number;
  status: SyncStatus;
  mode: DataMode;
  cameraMode: CameraMode;
  audioEnabled: boolean;
  hasMyMonument: boolean;
  onLocateMine: () => void;
  onJump: (monumentId: number) => void;
  onCameraMode: (mode: CameraMode) => void;
  onToggleAudio: () => void;
}

const MODES: readonly CameraMode[] = ["ORBIT", "FLY", "WALK", "CINEMA"];

function formatLedgerId(id: number): string {
  const s = Math.max(0, Math.floor(id)).toString().padStart(6, "0");
  return `${s.slice(0, 3)},${s.slice(3)}`;
}

function statusClass(status: SyncStatus): string {
  if (status === "RECONNECTING") return "stat-value--reconnecting";
  if (status === "OFFLINE") return "stat-value--offline";
  return "stat-value--live";
}

export function TopHud(props: TopHudProps): React.JSX.Element {
  const [jumpValue, setJumpValue] = useState("");

  const submitJump = (): void => {
    const id = Number.parseInt(jumpValue, 10);
    if (Number.isFinite(id) && id > 0) {
      props.onJump(Math.min(id, Math.max(1, props.totalMonoliths)));
      setJumpValue("");
    }
  };

  return (
    <>
      <div className="panel panel--tl">
        <div className="brand-row">
          <div className="brand-bar" />
          <div>
            <div className="brand-title">REDACT</div>
            <div className="brand-sub">// BRUTALIST MONUMENT LEDGER</div>
          </div>
        </div>
        <div className="stat-strip">
          <span className="stat">
            <span className="stat-label">MONOLITHS:</span>
            <span className="stat-value">{formatLedgerId(props.totalMonoliths)}</span>
          </span>
          <span className="stat">
            <span className="stat-label">OBSERVERS:</span>
            <span className="stat-value">
              {props.mode === "LOCAL ARCHIVE" ? "--" : String(props.onlineCount).padStart(2, "0")}
            </span>
          </span>
          <span className="stat">
            <span className="stat-label">SYNC:</span>
            <span className={`stat-value ${statusClass(props.status)}`}>{props.status}</span>
          </span>
          <span className="stat">
            <span className="stat-label">MODE:</span>
            <span className="stat-value">{props.mode}</span>
          </span>
        </div>
      </div>

      <div className="panel panel--tr">
        <div className="hud-row">
          <button
            type="button"
            className={`btn ${props.hasMyMonument ? "btn--accent" : ""}`}
            disabled={!props.hasMyMonument}
            onClick={props.onLocateMine}
          >
            [ LOCATE MINE ]
          </button>
        </div>

        <div className="hud-row">
          <div className="jump">
            <input
              className="num-input"
              type="text"
              inputMode="numeric"
              placeholder="#ID"
              value={jumpValue}
              onChange={(e) => setJumpValue(e.target.value.replace(/[^0-9]/g, ""))}
              onKeyDown={(e) => {
                if (e.key === "Enter") submitJump();
              }}
            />
            <button type="button" className="btn" onClick={submitJump}>
              [ GO ]
            </button>
          </div>
        </div>

        <div className="hud-row">
          {MODES.map((mode) => (
            <button
              key={mode}
              type="button"
              className={`btn ${props.cameraMode === mode ? "btn--active" : ""}`}
              onClick={() => props.onCameraMode(mode)}
            >
              [ {mode} ]
            </button>
          ))}
        </div>

        <div className="hud-row">
          <button
            type="button"
            className={`btn ${props.audioEnabled ? "btn--on" : ""}`}
            onClick={props.onToggleAudio}
          >
            [ AUDIO: {props.audioEnabled ? "ON" : "OFF"} ]
          </button>
        </div>
      </div>
    </>
  );
}
