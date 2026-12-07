/**
 * REDACT — web/src/components/EraScrubber.tsx
 *
 * Bottom full-width chronological time-lapse bar. Scrubbing drives the engine's
 * `uEraLimit` era uniform (O(1) per frame, zero geometry rebuilds). Playback is
 * advanced by App.tsx; this component is presentational + input only.
 */

export interface EraScrubberProps {
  totalMonoliths: number;
  eraLimit: number;
  playing: boolean;
  onScrub: (limit: number) => void;
  onTogglePlay: () => void;
  onLive: () => void;
}

function formatLedgerId(id: number): string {
  const s = Math.max(0, Math.floor(id)).toString().padStart(6, "0");
  return `${s.slice(0, 3)},${s.slice(3)}`;
}

export function EraScrubber(props: EraScrubberProps): React.JSX.Element {
  const max = Math.max(1, props.totalMonoliths);
  const atLive = props.eraLimit >= max;

  return (
    <div className="panel panel--scrubber">
      <button type="button" className="btn" onClick={props.onTogglePlay}>
        [ {props.playing ? "PAUSE" : "PLAY"} ]
      </button>

      <input
        className="range"
        type="range"
        min={1}
        max={max}
        step={1}
        value={Math.min(props.eraLimit, max)}
        disabled={max <= 1}
        onChange={(e) => props.onScrub(Number.parseInt(e.target.value, 10))}
      />

      <span className="scrubber-label">
        ERA REPLAY: #{formatLedgerId(1)} -&gt; #{formatLedgerId(props.eraLimit)}
      </span>

      <button
        type="button"
        className={`btn ${atLive ? "btn--accent" : ""}`}
        onClick={props.onLive}
        disabled={atLive}
      >
        [ LIVE ]
      </button>
    </div>
  );
}
