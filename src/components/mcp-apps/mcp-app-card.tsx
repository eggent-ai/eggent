"use client";

/**
 * The card under an answer that carries an MCP tool's interactive view.
 *
 * In the chat it is as tall as the view says it is (up to most of the
 * screen); "beside the chat" moves it into the panel on the right and leaves
 * a placeholder here; full screen lays it over everything. The view itself is
 * the server's own page, in a sandbox that cannot reach the workspace.
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { AppWindow, Maximize2, Minimize2, PanelRight, PanelRightClose, RotateCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useI18n } from "@/i18n/provider";
import type { DisplayMode } from "@/lib/mcp-apps/host-bridge";
import type { McpAppRef, McpAppViewPayload } from "@/lib/mcp-apps/types";
import { loadViewPayload, useMcpApps } from "@/store/mcp-apps";
import { McpAppFrame, type FramePlace } from "@/components/mcp-apps/mcp-app-frame";

export function useViewPayload(viewId: string): { payload: McpAppViewPayload | null; error: string | null; expired: boolean; reload: () => void } {
  const [state, setState] = useState<{ payload: McpAppViewPayload | null; error: string | null; expired: boolean }>({ payload: null, error: null, expired: false });
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let live = true;
    void loadViewPayload(viewId, attempt > 0).then((loaded) => {
      if (!live) return;
      if ("payload" in loaded) setState({ payload: loaded.payload, error: null, expired: false });
      else setState({ payload: null, error: loaded.error, expired: loaded.status === 404 });
    });
    return () => {
      live = false;
    };
  }, [viewId, attempt]);
  return { ...state, reload: () => setAttempt((value) => value + 1) };
}

function IconButton({ label, onClick, children }: { label: string; onClick: () => void; children: ReactNode }) {
  return (
    <Button variant="ghost" size="icon" className="size-7 text-muted-foreground hover:text-foreground" onClick={onClick} aria-label={label} title={label}>
      {children}
    </Button>
  );
}

/** The view's header and frame, wherever it is drawn. */
export function McpAppSurface({ app, place, onClose }: { app: McpAppRef; place: FramePlace; onClose?: () => void }) {
  const { t } = useI18n();
  const { payload, error, expired, reload } = useViewPayload(app.viewId);
  const [broken, setBroken] = useState<string | null>(null);
  const [generation, setGeneration] = useState(0);
  const openBeside = useMcpApps((state) => state.openBeside);
  const closeBeside = useMcpApps((state) => state.closeBeside);
  const setFullscreen = useMcpApps((state) => state.setFullscreen);

  // Beside the chat is the view's full-size place (as hosts with a side panel do, it reports itself as full screen):
  // asking for full screen there keeps it where it is, asking for inline puts it back in its card. Moving it
  // over the whole page is the header's button.
  const onDisplayMode = useCallback((mode: DisplayMode): DisplayMode => {
    if (place === "beside") {
      if (mode === "fullscreen") return "fullscreen";
      closeBeside();
      return "inline";
    }
    if (mode === "fullscreen") {
      // From the chat, a view's "open it big" opens beside the chat where there is room for both (it reads
      // as full size there); the card stays in the chat. On a phone it takes the whole screen.
      if (place === "inline" && window.matchMedia("(min-width: 768px)").matches) {
        openBeside(app);
        return "inline";
      }
      setFullscreen(app.viewId);
      return "fullscreen";
    }
    setFullscreen(null);
    return "inline";
  }, [app, closeBeside, openBeside, place, setFullscreen]);

  const restart = () => {
    setBroken(null);
    setGeneration((value) => value + 1);
    reload();
  };

  return (
    <div className={`flex min-h-0 flex-col ${place === "inline" ? "" : "h-full"}`}>
      <div className="flex items-center justify-between gap-2 border-b px-3 py-1.5">
        <span className="flex min-w-0 items-center gap-1.5 text-sm">
          <AppWindow className="size-4 shrink-0 text-muted-foreground" aria-hidden />
          <span className="truncate font-medium">{app.title}</span>
          <span className="truncate text-muted-foreground">· {app.server}</span>
        </span>
        <span className="flex shrink-0 items-center gap-0.5">
          <IconButton label={t("mcpApp.card.reload")} onClick={restart}><RotateCw className="size-3.5" /></IconButton>
          {place === "beside" ? (
            <IconButton label={t("mcpApp.card.inline")} onClick={() => { closeBeside(); onClose?.(); }}><PanelRightClose className="size-4" /></IconButton>
          ) : (
            <IconButton label={t("mcpApp.card.beside")} onClick={() => openBeside(app)}><PanelRight className="size-4" /></IconButton>
          )}
          {place === "fullscreen" ? (
            <IconButton label={t("mcpApp.card.exitFullscreen")} onClick={() => setFullscreen(null)}><Minimize2 className="size-4" /></IconButton>
          ) : (
            <IconButton label={t("mcpApp.card.fullscreen")} onClick={() => setFullscreen(app.viewId)}><Maximize2 className="size-4" /></IconButton>
          )}
        </span>
      </div>
      {broken ? (
        <div className="flex items-center justify-between gap-2 px-3 py-3 text-sm">
          <span className="text-muted-foreground">{t("mcpApp.card.broken", { reason: broken })}</span>
          <Button size="xs" variant="outline" onClick={restart}>{t("mcpApp.card.reopen")}</Button>
        </div>
      ) : payload ? (
        <McpAppFrame key={generation} payload={payload} place={place} onDisplayMode={onDisplayMode} onBroken={setBroken} />
      ) : error ? (
        <p className="px-3 py-3 text-sm text-muted-foreground">{expired ? t("mcpApp.card.expired") : t("mcpApp.card.failed", { reason: error })}</p>
      ) : (
        <p role="status" className="px-3 py-3 text-sm text-muted-foreground">{t("mcpApp.card.loading")}</p>
      )}
    </div>
  );
}

export function McpAppCard({ app }: { app: McpAppRef }) {
  const { t } = useI18n();
  const beside = useMcpApps((state) => state.besideViewId === app.viewId);
  const fullscreen = useMcpApps((state) => state.fullscreenViewId === app.viewId);
  const setFullscreen = useMcpApps((state) => state.setFullscreen);
  const closeBeside = useMcpApps((state) => state.closeBeside);
  const border = app.prefersBorder !== false;

  // Full screen takes the card out of the chat's flow. Without something of its
  // height left behind, the chat got shorter, the scroll position was clamped,
  // and leaving full screen landed at the top of the chat instead of the card.
  // The card's height is kept while it is in the chat, a spacer holds it while
  // it is full screen, and coming back - from full screen or from beside the
  // chat - brings the card into view.
  const holderRef = useRef<HTMLDivElement | null>(null);
  const inlineHeight = useRef(0);
  const [heldHeight, setHeldHeight] = useState<number | null>(null);
  const away = fullscreen || beside;
  const wasAway = useRef(away);
  useEffect(() => {
    const holder = holderRef.current;
    if (!holder || fullscreen) return;
    const watch = new ResizeObserver(() => {
      inlineHeight.current = holder.getBoundingClientRect().height;
    });
    watch.observe(holder);
    return () => watch.disconnect();
  }, [fullscreen]);
  useLayoutEffect(() => {
    setHeldHeight(fullscreen ? inlineHeight.current || null : null);
  }, [fullscreen]);
  useLayoutEffect(() => {
    if (wasAway.current && !away) holderRef.current?.scrollIntoView({ block: "nearest" });
    wasAway.current = away;
  }, [away]);

  // Full screen is `position: fixed` on the card where it stands, so the frame
  // is kept. An ancestor with a transform, filter or containment would trap it
  // inside the chat's scrolling list instead; if the card does not cover the
  // viewport once laid out, it is moved to the page's body (a new frame).
  const sectionRef = useRef<HTMLElement | null>(null);
  const [portal, setPortal] = useState(false);
  useLayoutEffect(() => {
    if (!fullscreen) {
      setPortal(false);
      return;
    }
    const box = sectionRef.current?.getBoundingClientRect();
    if (box && (Math.abs(box.top) > 1 || Math.abs(box.left) > 1 || Math.abs(box.width - window.innerWidth) > 1)) setPortal(true);
  }, [fullscreen]);

  useEffect(() => {
    if (!fullscreen) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setFullscreen(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [fullscreen, setFullscreen]);

  const section = (
    <section
      ref={sectionRef}
      aria-label={t("mcpApp.card.label", { server: app.server })}
      {...(fullscreen ? { role: "dialog", "aria-modal": true } : {})}
      className={
        fullscreen
          ? "fixed inset-0 z-[60] flex flex-col overflow-hidden bg-background"
          : `overflow-hidden rounded-xl ${border ? "border bg-card" : ""}`
      }
      data-mcp-app-card={app.viewId}
    >
      {beside ? (
        <div className="flex items-center justify-between gap-2 px-3 py-2 text-sm">
          <span className="flex min-w-0 items-center gap-1.5">
            <AppWindow className="size-4 shrink-0 text-muted-foreground" aria-hidden />
            <span className="truncate">{app.title} · <span className="text-muted-foreground">{t("mcpApp.card.shownBeside")}</span></span>
          </span>
          <Button size="xs" variant="outline" onClick={closeBeside}>{t("mcpApp.card.inline")}</Button>
        </div>
      ) : (
        // One surface in both places: full screen lays the same frame over the page instead of making a new one.
        <McpAppSurface app={app} place={fullscreen ? "fullscreen" : "inline"} />
      )}
    </section>
  );
  return (
    <div ref={holderRef} style={heldHeight ? { minHeight: heldHeight } : undefined} data-mcp-app-holder={app.viewId}>
      {fullscreen && portal ? createPortal(section, document.body) : section}
    </div>
  );
}
