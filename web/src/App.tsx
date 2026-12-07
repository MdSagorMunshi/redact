/**
 * REDACT — web/src/App.tsx
 *
 * The single React composition root. It owns ALL HUD state and orchestrates two
 * fully independent subsystems:
 *   1. `CityEngine` — the imperative Three.js engine (mounted by <CityCanvas>).
 *   2. `LedgerClient` — the network merge (GitHub shards + Worker live-tail + WS).
 *
 * React renders ONLY the crisp 2D HUD overlay. It never participates in the
 * 60 FPS render loop; it passes imperative commands down to the engine and
 * receives its interaction callbacks back up.
 *
 * The own-visitor monument is kept as a LIVE rising group (id tracked in
 * `liveIdsRef`) instead of being baked flat into a static sector, so a first
 * visit actually rises out of the concrete deck.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { ARCHETYPE_LABELS } from "@shared/binary-schema";
import type { LedgerRecord } from "@shared/protocol";
import { CityCanvas } from "./components/CityCanvas";
import { EraScrubber } from "./components/EraScrubber";
import { MonumentInspector } from "./components/MonumentInspector";
import { RedactionToast } from "./components/RedactionToast";
import { TopHud } from "./components/TopHud";
import type { CameraMode, CityEngine } from "./engine/CityEngine";
import { LedgerClient } from "./net/ledgerClient";
import type { DataMode, SyncStatus } from "./net/ledgerClient";

type MyMonumentStatus = "created" | "existing";

interface ToastState {
  monumentId: number;
  status: MyMonumentStatus;
}

const PLAYBACK_TICK_MS = 40;
const PLAYBACK_TICKS = 240;

function formatLedgerId(id: number): string {
  const s = Math.max(0, Math.floor(id)).toString().padStart(6, "0");
  return `${s.slice(0, 3)},${s.slice(3)}`;
}

export default function App(): React.JSX.Element {
  const [total, setTotal] = useState(0);
  const [onlineCount, setOnlineCount] = useState(0);
  const [status, setStatus] = useState<SyncStatus>("OFFLINE");
  const [mode, setMode] = useState<DataMode>("NETWORK");
  const [selected, setSelected] = useState<LedgerRecord | null>(null);
  const [myMonumentId, setMyMonumentId] = useState<number | null>(null);
  const [eraLimit, setEraLimit] = useState(1);
  const [cameraMode, setCameraMode] = useState<CameraMode>("ORBIT");
  const [audioEnabled, setAudioEnabled] = useState(false);
  const [hover, setHover] = useState<LedgerRecord | null>(null);
  const [playing, setPlaying] = useState(false);
  const [toast, setToast] = useState<ToastState | null>(null);

  const engineRef = useRef<CityEngine | null>(null);
  const ledgerRef = useRef<Map<number, LedgerRecord>>(new Map());
  const liveIdsRef = useRef<Set<number>>(new Set());
  const myMonumentIdRef = useRef<number | null>(null);
  const eraLimitRef = useRef(1);
  const totalRef = useRef(0);

  // -------------------------------------------------------------------------
  // Engine reconciliation — bake static sectors, then re-spawn live risers.
  // -------------------------------------------------------------------------

  const syncEngine = useCallback((): void => {
    const engine = engineRef.current;
    if (!engine) return;

    const all = ledgerRef.current;
    const staticMap = new Map<number, LedgerRecord>();
    for (const [id, record] of all) {
      if (!liveIdsRef.current.has(id)) staticMap.set(id, record);
    }

    engine.setRecords(staticMap);
    for (const id of liveIdsRef.current) {
      const record = all.get(id);
      if (record) engine.spawnLiveMonument(record);
    }
    engine.setEraLimit(eraLimitRef.current);
    engine.setMyMonumentId(myMonumentIdRef.current);
  }, []);

  const handleEngineReady = useCallback(
    (engine: CityEngine): void => {
      engineRef.current = engine;
      syncEngine();
    },
    [syncEngine],
  );

  // -------------------------------------------------------------------------
  // Ledger client callbacks
  // -------------------------------------------------------------------------

  const handleRecords = useCallback(
    (records: Map<number, LedgerRecord>, newTotal: number): void => {
      ledgerRef.current = records;
      const prevTotal = totalRef.current;
      totalRef.current = newTotal;
      setTotal(newTotal);

      // If the viewer is parked at the frontier (LIVE), keep following it.
      if (prevTotal === 0 || eraLimitRef.current >= prevTotal) {
        const frontier = Math.max(1, newTotal);
        eraLimitRef.current = frontier;
        setEraLimit(frontier);
      }
      syncEngine();
    },
    [syncEngine],
  );

  const handleMyMonument = useCallback(
    (monumentId: number, myStatus: MyMonumentStatus): void => {
      myMonumentIdRef.current = monumentId;
      setMyMonumentId(monumentId);

      if (myStatus === "created") {
        // Rise from below the deck rather than appearing flat inside a sector.
        liveIdsRef.current.add(monumentId);
        syncEngine();
      }
      engineRef.current?.setMyMonumentId(monumentId);
      setToast({ monumentId, status: myStatus });
    },
    [syncEngine],
  );

  const handleSpawn = useCallback((record: LedgerRecord): void => {
    liveIdsRef.current.add(record.monumentId);
    const engine = engineRef.current;
    if (engine) engine.spawnLiveMonument(record);

    const prevTotal = totalRef.current;
    const newTotal = Math.max(prevTotal, record.monumentId);
    if (newTotal !== prevTotal) {
      totalRef.current = newTotal;
      setTotal(newTotal);
      if (eraLimitRef.current >= prevTotal) {
        eraLimitRef.current = newTotal;
        setEraLimit(newTotal);
        engine?.setEraLimit(newTotal);
      }
    }
  }, []);

  useEffect(() => {
    const client = new LedgerClient({
      onRecords: handleRecords,
      onStatus: setStatus,
      onMode: setMode,
      onOnlineCount: setOnlineCount,
      onMyMonument: handleMyMonument,
      onSpawn: handleSpawn,
    });
    void client.start();
    return () => client.dispose();
  }, [handleRecords, handleMyMonument, handleSpawn]);

  // -------------------------------------------------------------------------
  // Era scrubbing / playback
  // -------------------------------------------------------------------------

  const applyEraLimit = useCallback((limit: number): void => {
    const max = Math.max(1, totalRef.current || 1);
    const clamped = Math.max(1, Math.min(max, Math.round(limit)));
    eraLimitRef.current = clamped;
    setEraLimit(clamped);
    engineRef.current?.setEraLimit(clamped);
  }, []);

  const handleEraLimitChange = useCallback((limit: number): void => {
    eraLimitRef.current = limit;
    setEraLimit(limit);
  }, []);

  useEffect(() => {
    if (!playing) return;
    if (total <= 1) {
      setPlaying(false);
      return;
    }
    const step = Math.max(1, Math.ceil(total / PLAYBACK_TICKS));
    const timer = setInterval(() => {
      const next = Math.min(total, eraLimitRef.current + step);
      applyEraLimit(next);
      if (next >= total) setPlaying(false);
    }, PLAYBACK_TICK_MS);
    return () => clearInterval(timer);
  }, [playing, total, applyEraLimit]);

  const handleScrub = useCallback(
    (limit: number): void => {
      setPlaying(false);
      applyEraLimit(limit);
    },
    [applyEraLimit],
  );

  const handleTogglePlay = useCallback((): void => {
    setPlaying((prev) => !prev);
  }, []);

  const handleLive = useCallback((): void => {
    setPlaying(false);
    applyEraLimit(total);
  }, [applyEraLimit, total]);

  // -------------------------------------------------------------------------
  // Imperative HUD actions
  // -------------------------------------------------------------------------

  const handleLocateMine = useCallback((): void => {
    const id = myMonumentIdRef.current;
    if (id != null) engineRef.current?.flyToMonument(id);
  }, []);

  const handleJump = useCallback((monumentId: number): void => {
    engineRef.current?.flyToMonument(monumentId);
  }, []);

  const handleLocate = useCallback((monumentId: number): void => {
    engineRef.current?.flyToMonument(monumentId);
  }, []);

  const handleCameraMode = useCallback((next: CameraMode): void => {
    engineRef.current?.setCameraMode(next);
    setCameraMode(next);
  }, []);

  const handleToggleAudio = useCallback((): void => {
    const enabled = engineRef.current?.toggleAudio();
    if (typeof enabled === "boolean") setAudioEnabled(enabled);
  }, []);

  const handleFocus = useCallback((monumentId: number): void => {
    engineRef.current?.focusMonument(monumentId);
  }, []);

  const handleCloseInspector = useCallback((): void => {
    engineRef.current?.selectMonument(null);
  }, []);

  const dismissToast = useCallback((): void => {
    setToast(null);
  }, []);

  const hoverLabel =
    hover == null
      ? null
      : `HOVER: MONOLITH #${formatLedgerId(hover.monumentId)} — ${
          ARCHETYPE_LABELS[hover.archetype] ?? "UNCLASSIFIED"
        }`;

  return (
    <div className="redact-root">
      <CityCanvas
        onEngineReady={handleEngineReady}
        onSelect={setSelected}
        onHover={setHover}
        onCameraModeChange={setCameraMode}
        onAudioChange={setAudioEnabled}
        onEraLimitChange={handleEraLimitChange}
      />

      <div className="hud-layer">
        <TopHud
          totalMonoliths={total}
          onlineCount={onlineCount}
          status={status}
          mode={mode}
          cameraMode={cameraMode}
          audioEnabled={audioEnabled}
          hasMyMonument={myMonumentId != null}
          onLocateMine={handleLocateMine}
          onJump={handleJump}
          onCameraMode={handleCameraMode}
          onToggleAudio={handleToggleAudio}
        />

        <MonumentInspector
          record={selected}
          myMonumentId={myMonumentId}
          onClose={handleCloseInspector}
          onFocus={handleFocus}
        />

        <EraScrubber
          totalMonoliths={total}
          eraLimit={eraLimit}
          playing={playing}
          onScrub={handleScrub}
          onTogglePlay={handleTogglePlay}
          onLive={handleLive}
        />

        {hoverLabel ? <div className="hover-readout">{hoverLabel}</div> : null}

        <RedactionToast
          monumentId={toast?.monumentId ?? null}
          status={toast?.status ?? null}
          onLocate={handleLocate}
          onDismiss={dismissToast}
        />
      </div>
    </div>
  );
}
