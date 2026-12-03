"use client";

/**
 * A view kept beside the chat, in a column on the right. Opened from a view's
 * card; closing it puts the view back in its card. Nothing is drawn while no
 * view is open here.
 *
 * Unlike the files and browser panels this one is never a modal sheet: the
 * point of "beside the chat" is to work in the view and keep talking to the
 * agent at once, and a sheet below 1280 px covered the conversation and locked
 * the page (`pointer-events: none` on the body) - which read as a hang. From
 * tablet width up it docks and the chat narrows, keeping at least 24rem
 * beside the left menu while there is room; on a phone, where there is no
 * room for both, it covers the screen without locking anything and its header
 * puts the view back.
 *
 * Its left edge drags (and takes the arrow keys) to make it wider or narrower;
 * the width is kept per browser. Unset, it is what the column was before the
 * edge could move. While dragging, the view's frame takes no pointer events:
 * a frame swallows them, and the drag stopped wherever the pointer crossed it.
 */
import { useCallback, useEffect, useState, type KeyboardEvent, type PointerEvent } from "react";
import { useI18n } from "@/i18n/provider";
import { useMcpApps } from "@/store/mcp-apps";
import { McpAppSurface } from "@/components/mcp-apps/mcp-app-card";

const WIDTH_KEY = "eggent.mcpAppPanelWidth";
const MIN_WIDTH = 320;
const MAX_WIDTH = 1600;
const KEYBOARD_STEP = 32;

function clampWidth(width: number): number {
  return Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, Math.round(width)));
}

function readWidth(): number | null {
  try {
    const stored = Number.parseInt(window.localStorage.getItem(WIDTH_KEY) ?? "", 10);
    return Number.isFinite(stored) ? clampWidth(stored) : null;
  } catch {
    return null;
  }
}

function rememberWidth(width: number): void {
  try {
    window.localStorage.setItem(WIDTH_KEY, String(width));
  } catch {
    // A browser that keeps nothing still resizes for this page.
  }
}

export function McpAppPanel() {
  const { t } = useI18n();
  const ref = useMcpApps((state) => state.besideRef);
  const [width, setWidth] = useState<number | null>(null);
  const [resizing, setResizing] = useState(false);

  // After mount: the server renders this too, and knows no stored width.
  useEffect(() => setWidth(readWidth()), []);

  const startResize = useCallback((event: PointerEvent<HTMLDivElement>) => {
    event.preventDefault();
    const handle = event.currentTarget;
    const panel = handle.closest("aside");
    if (!panel) return;
    handle.setPointerCapture(event.pointerId);
    const startX = event.clientX;
    // What is drawn, not what is stored: the column may be capped by the screen.
    const startWidth = panel.getBoundingClientRect().width;
    setResizing(true);
    const previousSelect = document.body.style.userSelect;
    document.body.style.userSelect = "none";
    const move = (moved: globalThis.PointerEvent) => {
      setWidth(clampWidth(startWidth + (startX - moved.clientX)));
    };
    const finish = () => {
      handle.removeEventListener("pointermove", move);
      document.body.style.userSelect = previousSelect;
      setResizing(false);
      // Past the cap the column stops growing: keep what it shows, not what the pointer asked for.
      const shown = clampWidth(panel.getBoundingClientRect().width);
      setWidth(shown);
      rememberWidth(shown);
    };
    handle.addEventListener("pointermove", move);
    handle.addEventListener("pointerup", finish, { once: true });
    handle.addEventListener("pointercancel", finish, { once: true });
  }, []);

  const resizeWithKeys = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    event.preventDefault();
    const panel = event.currentTarget.closest("aside");
    const current = width ?? panel?.getBoundingClientRect().width ?? 704;
    const next = clampWidth(current + (event.key === "ArrowLeft" ? KEYBOARD_STEP : -KEYBOARD_STEP));
    setWidth(next);
    rememberWidth(next);
  };

  if (!ref) return null;

  return (
    <aside
      aria-label={t("mcpApp.panel.title")}
      data-slot="side-panel"
      data-mcp-app-panel={ref.viewId}
      data-resizing={resizing ? "true" : "false"}
      style={width ? { ["--mcp-panel-width" as string]: `${width}px` } : undefined}
      className={[
        "shrink-0 overflow-hidden border-l bg-background",
        "max-md:fixed max-md:inset-x-0 max-md:bottom-0 max-md:top-[var(--header-height,3.5rem)] max-md:z-40",
        "md:sticky md:top-[var(--header-height,3.5rem)] md:h-[calc(100svh-var(--header-height,3.5rem))]",
        // The chat keeps 24rem beside the left menu whatever width was chosen.
        width
          ? "md:w-[min(var(--mcp-panel-width),max(20rem,calc(100vw-var(--sidebar-width,16rem)-24rem)))]"
          : "md:w-[clamp(20rem,calc(100vw-var(--sidebar-width,16rem)-24rem),44rem)]",
        "data-[resizing=true]:[&_iframe]:pointer-events-none",
      ].join(" ")}
    >
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label={t("mcpApp.panel.resize")}
        aria-valuenow={width ?? undefined}
        tabIndex={0}
        onPointerDown={startResize}
        onKeyDown={resizeWithKeys}
        className="absolute inset-y-0 left-0 z-10 hidden w-1.5 cursor-col-resize touch-none transition-colors hover:bg-primary/30 focus-visible:bg-primary/40 focus-visible:outline-none data-[active=true]:bg-primary/40 md:block"
        data-active={resizing ? "true" : "false"}
      />
      <div className="flex h-full w-full flex-col">
        <McpAppSurface key={ref.viewId} app={ref} place="beside" />
      </div>
    </aside>
  );
}
