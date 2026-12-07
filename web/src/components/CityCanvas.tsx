/**
 * REDACT — web/src/components/CityCanvas.tsx
 *
 * Mounts the imperative CityEngine on a single <canvas ref>. The engine owns the
 * 60 FPS loop entirely; React never re-renders on animation frames. Callbacks are
 * read through a ref so the engine effect runs exactly once.
 */

import { useEffect, useRef } from "react";
import { CityEngine } from "../engine/CityEngine";
import type { CameraMode, CityEngineCallbacks } from "../engine/CityEngine";
import type { LedgerRecord } from "@shared/protocol";

export interface CityCanvasProps {
  onEngineReady: (engine: CityEngine) => void;
  onSelect: (record: LedgerRecord | null) => void;
  onHover?: (record: LedgerRecord | null) => void;
  onCameraModeChange: (mode: CameraMode) => void;
  onAudioChange: (enabled: boolean) => void;
  onEraLimitChange: (limit: number) => void;
}

export function CityCanvas(props: CityCanvasProps): React.JSX.Element {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const propsRef = useRef(props);

  useEffect(() => {
    propsRef.current = props;
  });

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    const callbacks: CityEngineCallbacks = {
      onSelect: (record) => propsRef.current.onSelect(record),
      onHover: (record) => propsRef.current.onHover?.(record),
      onCameraModeChange: (mode) => propsRef.current.onCameraModeChange(mode),
      onAudioChange: (enabled) => propsRef.current.onAudioChange(enabled),
      onEraLimitChange: (limit) => propsRef.current.onEraLimitChange(limit),
    };

    const engine = new CityEngine(canvas, callbacks);
    engine.start();
    propsRef.current.onEngineReady(engine);

    return () => {
      engine.dispose();
    };
  }, []);

  return <canvas ref={canvasRef} className="city-canvas" />;
}
