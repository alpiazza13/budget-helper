/**
 * The email's HTML or text, in a box whose height the owner sets by dragging the bar under it (issue #51). The page
 * can't size the box to the email itself: the HTML is in a fully sandboxed frame it can't measure (DESIGN §13). The
 * height starts at 60% of the window and is remembered in this browser (`localStorage`), shared by every email and both
 * the HTML and Text tabs. The bar also takes ↑/↓ from the keyboard.
 */
import { useRef, useState, type ReactNode } from 'react';
import { z } from 'zod';
import { cn } from '../../lib/utils';

export const HEIGHT_KEY = 'budget-helper.email-viewer.height';
export const MIN_HEIGHT = 160;
export const MAX_HEIGHT = 4000;
/** One ↑/↓ press. */
export const KEY_STEP = 40;

const StoredHeight = z.coerce.number().int().min(MIN_HEIGHT).max(MAX_HEIGHT);

function clamp(px: number): number {
  return Math.round(Math.min(MAX_HEIGHT, Math.max(MIN_HEIGHT, px)));
}

/** The remembered height in px, or undefined for the default (60% of the window). */
function readHeight(): number | undefined {
  try {
    const parsed = StoredHeight.safeParse(localStorage.getItem(HEIGHT_KEY) ?? undefined);
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined; // storage blocked: just use the default
  }
}

function saveHeight(px: number): void {
  try {
    localStorage.setItem(HEIGHT_KEY, String(px));
  } catch {
    // storage blocked or full: the height still applies until the box closes
  }
}

/**
 * `fit`: the height is a ceiling, not a size, so short content (a one-line text email) shrinks the box. Only for
 * content the page can measure: the HTML frame can't be, so it always takes the full height. A `fit` child should be
 * `min-h-0 overflow-auto`, so it scrolls once it reaches the ceiling.
 */
export function ResizableBox({ label, fit = false, children }: { label: string; fit?: boolean; children: ReactNode }) {
  const [height, setHeight] = useState<number | undefined>(readHeight);
  // `before`: the height when the drag started (undefined = the 60vh default), put back if the drag is cancelled.
  const drag = useRef<{ startY: number; startHeight: number; before: number | undefined } | null>(null);

  // The box's set height in px, until the first resize the 60vh default. Not the box's measured size: a `fit` box
  // holding short text is shorter than its ceiling, and resizing starts from the ceiling. Only called from handlers.
  const current = () => height ?? clamp(window.innerHeight * 0.6);

  return (
    <div>
      <div
        data-testid="email-box"
        className="flex flex-col overflow-hidden"
        style={{ [fit ? 'maxHeight' : 'height']: height === undefined ? '60vh' : `${String(height)}px` }}
      >
        {children}
      </div>
      <div
        role="separator"
        aria-orientation="horizontal"
        aria-label={`Resize ${label}`}
        aria-valuemin={MIN_HEIGHT}
        aria-valuemax={MAX_HEIGHT}
        aria-valuenow={height}
        tabIndex={0}
        title="Drag to resize"
        className={cn(
          'group flex h-4 w-full cursor-row-resize touch-none items-center justify-center rounded-sm outline-none select-none',
          'focus-visible:ring-ring/70 focus-visible:ring-[3px]',
        )}
        onPointerDown={(e) => {
          if (e.button !== 0) return;
          e.preventDefault();
          // Capture keeps the drag going while the pointer is over the email's frame, which would otherwise take it.
          e.currentTarget.setPointerCapture(e.pointerId);
          drag.current = { startY: e.clientY, startHeight: current(), before: height };
        }}
        onPointerMove={(e) => {
          if (drag.current === null) return;
          setHeight(clamp(drag.current.startHeight + e.clientY - drag.current.startY));
        }}
        onPointerUp={(e) => {
          if (drag.current === null) return;
          const next = clamp(drag.current.startHeight + e.clientY - drag.current.startY);
          drag.current = null;
          setHeight(next);
          saveHeight(next);
        }}
        onPointerCancel={() => {
          if (drag.current === null) return;
          // The browser took the pointer back: put the box back where the drag started (nothing was saved).
          setHeight(drag.current.before);
          drag.current = null;
        }}
        onKeyDown={(e) => {
          const step = e.key === 'ArrowDown' ? KEY_STEP : e.key === 'ArrowUp' ? -KEY_STEP : 0;
          if (step === 0) return;
          e.preventDefault();
          const next = clamp(current() + step);
          setHeight(next);
          saveHeight(next);
        }}
      >
        <span className="bg-muted-foreground/40 group-hover:bg-muted-foreground/70 h-1 w-12 rounded-full" />
      </div>
    </div>
  );
}
