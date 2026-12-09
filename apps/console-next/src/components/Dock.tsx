/**
 * The workspace dock (#522): one panel at a time (Files | Preview), a close
 * button and a pointer drag handle. The width is per session and never
 * persisted — the settings key holds four enum values only (invariant 9).
 */
import { type PointerEvent, type ReactElement, type ReactNode, useRef, useState } from 'react';
import type { DockPanel } from '../settings/store';

export interface DockProps {
  panel: DockPanel;
  onPanel: (panel: DockPanel) => void;
  onClose: () => void;
  children: ReactNode;
}

const MIN_WIDTH = 300;

export function Dock({ panel, onPanel, onClose, children }: DockProps): ReactElement {
  const [width, setWidth] = useState(380);
  const dragging = useRef(false);

  const onPointerDown = (event: PointerEvent<HTMLButtonElement>): void => {
    dragging.current = true;
    event.currentTarget.setPointerCapture(event.pointerId);
  };
  const onPointerMove = (event: PointerEvent<HTMLButtonElement>): void => {
    if (!dragging.current) return;
    const max = Math.max(MIN_WIDTH, Math.round(window.innerWidth * 0.6));
    const next = Math.min(Math.max(MIN_WIDTH, window.innerWidth - event.clientX), max);
    setWidth(next);
  };
  const onPointerUp = (event: PointerEvent<HTMLButtonElement>): void => {
    dragging.current = false;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
  };

  return (
    <>
      <button
        type="button"
        className="dock-handle"
        aria-label="Resize the panel"
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
      />
      <aside className="dock" style={{ width: `${width}px` }} aria-label="Files and preview">
        <div className="dock-head">
          <button
            type="button"
            className="btn btn-quiet btn-small"
            aria-pressed={panel === 'files'}
            onClick={() => onPanel('files')}
          >
            Files
          </button>
          <button
            type="button"
            className="btn btn-quiet btn-small"
            aria-pressed={panel === 'preview'}
            onClick={() => onPanel('preview')}
          >
            Preview
          </button>
          <span className="grow" />
          <button
            type="button"
            className="btn btn-quiet btn-small"
            aria-label="Close the panel"
            onClick={onClose}
          >
            ×
          </button>
        </div>
        <div className="dock-body">{children}</div>
      </aside>
    </>
  );
}
