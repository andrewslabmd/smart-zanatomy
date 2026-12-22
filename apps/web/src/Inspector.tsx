import { X } from "lucide-react";
import type { StructureEntry } from "./modelRegistry";

interface InspectorProps {
  entry: StructureEntry | null;
  /** Selected names that are not shown in detail (multi-selection). */
  extraCount: number;
  onFocus: () => void;
  onIsolate: () => void;
  onFade: () => void;
  onHide: () => void;
  onClose: () => void;
}

/** Compact Raw Structure Inspector. Every label is the untouched raw node name. */
export function Inspector({ entry, extraCount, onFocus, onIsolate, onFade, onHide, onClose }: InspectorProps) {
  if (!entry) return null;
  return (
    <aside className="glass-strong inspector" aria-label="Raw Structure Inspector">
      <div className="inspector-title">
        <span className="muted small">Raw node</span>
        <span className="mono selectable">{entry.name}</span>
        {extraCount > 0 && <span className="muted small">+{extraCount} more selected</span>}
      </div>
      <dl className="inspector-stats">
        <dt>Parent</dt>
        <dd className="mono selectable">{entry.parentName ?? "—"}</dd>
        <dt>Vertices</dt>
        <dd>{entry.vertexCount.toLocaleString("en-US")}</dd>
        <dt>Triangles</dt>
        <dd>{entry.triangleCount.toLocaleString("en-US")}</dd>
      </dl>
      <div className="inspector-actions">
        <button type="button" onClick={onFocus}>Focus</button>
        <button type="button" onClick={onIsolate}>Isolate</button>
        <button type="button" onClick={onFade}>Fade</button>
        <button type="button" onClick={onHide}>Hide</button>
        <button type="button" className="inspector-close" aria-label="Close inspector" title="Close" onClick={onClose}>
          <X size={14} aria-hidden="true" />
        </button>
      </div>
    </aside>
  );
}
