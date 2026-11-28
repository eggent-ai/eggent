"use client";

/**
 * One view running in its sandbox: the proxy frame, the bridge to it, and the
 * questions the view's requests raise for the person (a tool that changes
 * something, a link to open, a browser permission). Drawn in the card, beside
 * the chat or full screen; each place makes a frame of its own.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useI18n } from "@/i18n/provider";
import { allowAttribute, proxyFrameSandbox, requestedPermissions } from "@/lib/mcp-apps/csp";
import { BridgeRefusal, hostStyleVariables, McpAppHostBridge, type DisplayMode, type HostContext } from "@/lib/mcp-apps/host-bridge";
import { useMcpApps, viewConsent, viewContext, viewRpc } from "@/store/mcp-apps";
import type { McpAppViewPayload, McpUiPermission } from "@/lib/mcp-apps/types";

export type FramePlace = "inline" | "beside" | "fullscreen";

type Question =
  | { kind: "tool"; tool: string; args: unknown; answer: (choice: "once" | "always" | "deny") => void }
  | { kind: "link"; url: string; answer: (open: boolean) => void };

const INLINE_MIN = 120;

/** What the view is told: beside the chat it has a fixed full-height place, which views treat as full screen. */
function modeOf(place: FramePlace): DisplayMode {
  return place === "inline" ? "inline" : "fullscreen";
}

function inlineMax(): number {
  return Math.max(320, Math.round(window.innerHeight * 0.7));
}

function currentTheme(): "light" | "dark" {
  return document.documentElement.classList.contains("dark") ? "dark" : "light";
}

export function McpAppFrame({
  payload,
  place,
  onDisplayMode,
  onBroken,
}: {
  payload: McpAppViewPayload;
  place: FramePlace;
  /** The view asked for a mode; returns the mode it is in afterwards. */
  onDisplayMode: (mode: DisplayMode) => DisplayMode;
  onBroken: (reason: string) => void;
}) {
  const { t, locale } = useI18n();
  const frameRef = useRef<HTMLIFrameElement | null>(null);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const bridgeRef = useRef<McpAppHostBridge | null>(null);
  const [height, setHeight] = useState<number | null>(null);
  const [ready, setReady] = useState(false);
  const [question, setQuestion] = useState<Question | null>(null);
  const [granted, setGranted] = useState<McpUiPermission[]>(payload.granted);
  const placeRef = useRef(place);
  placeRef.current = place;
  const displayRef = useRef(onDisplayMode);
  displayRef.current = onDisplayMode;
  const brokenRef = useRef(onBroken);
  brokenRef.current = onBroken;

  const { view } = payload;
  const asked = useMemo(() => requestedPermissions(payload.meta), [payload.meta]);
  const missing = asked.filter((name) => !granted.includes(name));
  const allow = allowAttribute(asked, granted);
  // The frame is made again when what it may do changes (`allow` is read only when it loads) and
  // when its address does (a reload mints a new sandbox token): a frame that navigates under the
  // same bridge says "ready" twice, which the bridge must treat as broken.
  // Going full screen keeps it (the card is laid over the page, the frame stays where it is).
  const frameKey = `${view.viewId}:${allow}:${payload.sandboxUrl}`;

  const dimensions = useCallback((): Record<string, number> => {
    const width = Math.round(wrapRef.current?.clientWidth ?? 0);
    if (placeRef.current === "inline") return { ...(width ? { width } : {}), maxHeight: inlineMax() };
    const box = wrapRef.current?.getBoundingClientRect();
    return { width, height: Math.round(box?.height ?? 0) };
  }, []);

  const hostContext = useCallback((): HostContext => ({
    toolInfo: { id: view.toolCallId, tool: view.tool },
    theme: currentTheme(),
    styles: { variables: hostStyleVariables() },
    displayMode: modeOf(placeRef.current),
    availableDisplayModes: ["inline", "fullscreen"],
    containerDimensions: dimensions(),
    locale,
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    userAgent: "eggent",
    platform: window.matchMedia("(max-width: 767px)").matches ? "mobile" : "web",
    deviceCapabilities: {
      touch: window.matchMedia("(pointer: coarse)").matches,
      hover: window.matchMedia("(hover: hover)").matches,
    },
  }), [dimensions, locale, view.tool, view.toolCallId]);

  const ask = useCallback(<T,>(make: (answer: (value: T) => void) => Question) =>
    new Promise<T>((resolve) => {
      setQuestion(make((value: T) => {
        setQuestion(null);
        resolve(value);
      }));
    }), []);

  const serverRequest = useCallback(async (method: string, params: unknown): Promise<unknown> => {
    let reply = await viewRpc(view.viewId, method, params);
    if (reply.error?.reason === "confirm" && method === "tools/call") {
      const p = (params ?? {}) as { name?: unknown; arguments?: unknown };
      const tool = typeof p.name === "string" ? p.name : "";
      const choice = await ask<"once" | "always" | "deny">((answer) => ({ kind: "tool", tool, args: p.arguments ?? {}, answer }));
      if (choice === "deny") throw new BridgeRefusal(-32000, t("mcpApp.confirm.denied"));
      if (choice === "always") await viewConsent(view.viewId, { tool, allow: true });
      reply = await viewRpc(view.viewId, method, params, true);
    }
    if (reply.error) throw new BridgeRefusal(reply.error.code, reply.error.message);
    return reply.result;
  }, [ask, t, view.viewId]);

  useEffect(() => {
    const frame = frameRef.current;
    if (!frame) return;
    setReady(false);
    const bridge = new McpAppHostBridge({
      frame,
      proxyOrigin: payload.separateOrigin ? new URL(payload.sandboxUrl).origin : "*",
      html: payload.html,
      allow,
      toolInput: view.args ?? {},
      toolResult: view.result,
      ...(view.cancelled ? { cancelled: view.cancelled } : {}),
      hostContext,
      hostCapabilities: {
        openLinks: {},
        serverTools: {},
        serverResources: {},
        logging: {},
        sandbox: {
          csp: payload.meta.csp ?? {},
          permissions: Object.fromEntries(asked.filter((name) => granted.includes(name)).map((name) => [name, {}])),
        },
      },
      serverRequest,
      onMessage: async (text) => {
        const sender = useMcpApps.getState().sender;
        if (!sender) throw new BridgeRefusal(-32000, t("mcpApp.message.noChat"));
        await sender(text);
      },
      onModelContext: async ({ content, structuredContent }) => {
        await viewContext(view.viewId, content, structuredContent);
      },
      onOpenLink: async (url) => {
        const open = await ask<boolean>((answer) => ({ kind: "link", url, answer }));
        if (open) window.open(url, "_blank", "noopener,noreferrer");
        return open;
      },
      onDisplayMode: (mode) => displayRef.current(mode === "fullscreen" ? "fullscreen" : "inline"),
      onSize: ({ height: next }) => {
        if (next === undefined) return;
        setHeight(Math.min(inlineMax(), Math.max(INLINE_MIN, Math.ceil(next))));
      },
      onLog: (params) => console.debug(`[view ${view.server}]`, params),
      onBroken: (reason) => brokenRef.current(reason),
      onReady: () => setReady(true),
    });
    bridgeRef.current = bridge;
    return () => {
      bridgeRef.current = null;
      void bridge.teardown("closed").finally(() => bridge.dispose());
    };
    // One bridge per frame: the frame key covers what it is made from.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [frameKey]);

  // The chat's theme and the frame's size, as they change.
  useEffect(() => {
    const send = () => bridgeRef.current?.hostContextChanged({
      theme: currentTheme(),
      styles: { variables: hostStyleVariables() },
      containerDimensions: dimensions(),
      displayMode: modeOf(placeRef.current),
    });
    const themeWatch = new MutationObserver(send);
    themeWatch.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });
    let last = "";
    const sizeWatch = new ResizeObserver(() => {
      const next = JSON.stringify(dimensions());
      if (next !== last) {
        last = next;
        send();
      }
    });
    if (wrapRef.current) sizeWatch.observe(wrapRef.current);
    return () => {
      themeWatch.disconnect();
      sizeWatch.disconnect();
    };
  }, [dimensions, frameKey]);

  // Into or out of full screen: same frame, new size and mode.
  useEffect(() => {
    bridgeRef.current?.hostContextChanged({
      displayMode: modeOf(place),
      containerDimensions: dimensions(),
    });
  }, [place, dimensions]);

  const inline = place === "inline";
  const frameHeight = inline ? `${height ?? 240}px` : "100%";

  return (
    <div ref={wrapRef} className={`relative flex min-h-0 flex-col ${inline ? "" : "h-full flex-1"}`}>
      {missing.length > 0 ? (
        <div className="flex flex-wrap items-center justify-between gap-2 border-b px-3 py-1.5 text-xs">
          <span className="text-muted-foreground">
            {t("mcpApp.permissions.title", { list: missing.map((name) => t(`mcpApp.permissions.${name}` as const)).join(", ") })}
          </span>
          <Button
            size="xs"
            variant="outline"
            onClick={async () => {
              for (const permission of missing) await viewConsent(view.viewId, { permission, allow: true }).catch(() => undefined);
              setGranted([...granted, ...missing]);
            }}
          >
            {t("mcpApp.permissions.allow")}
          </Button>
        </div>
      ) : null}
      {/* Above the view, not over it: a short card has no room for a question laid on top. */}
      {question ? <QuestionBlock question={question} server={view.server} /> : null}
      <div className={`relative min-h-0 flex-1 ${question ? "pointer-events-none opacity-50" : ""}`} aria-hidden={question ? true : undefined}>
        <iframe
          key={frameKey}
          ref={frameRef}
          src={payload.sandboxUrl}
          title={t("mcpApp.card.frame", { title: view.tool.title || view.tool.name, server: view.server })}
          // Without a sandbox origin of our own the proxy runs with no origin at all.
          sandbox={proxyFrameSandbox(payload.separateOrigin)}
          allow={allow || undefined}
          referrerPolicy="no-referrer"
          className="block w-full border-0 bg-transparent"
          style={{ height: frameHeight }}
          data-mcp-app-view={view.viewId}
          data-ready={ready ? "1" : "0"}
        />
        {!ready ? (
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center gap-2 text-sm text-muted-foreground">
            <Loader2 className="size-4 animate-spin motion-reduce:animate-[spin_2s_linear_infinite]" aria-hidden />
            <span role="status">{t("mcpApp.card.loading")}</span>
          </div>
        ) : null}
      </div>
    </div>
  );
}

function QuestionBlock({ question, server }: { question: Question; server: string }) {
  const { t } = useI18n();
  const args = question.kind === "tool" ? JSON.stringify(question.args, null, 2) : "";
  return (
    <div className="border-b bg-muted/40 px-3 py-3">
      <div role="alertdialog" aria-labelledby="mcp-app-question" className="text-sm">
        {question.kind === "tool" ? (
          <>
            <p id="mcp-app-question" className="font-medium">{t("mcpApp.confirm.title", { server, tool: question.tool })}</p>
            <p className="mt-1 text-muted-foreground">{t("mcpApp.confirm.body", { server })}</p>
            {args && args !== "{}" ? (
              <pre className="mt-2 max-h-40 overflow-auto rounded-md bg-muted p-2 text-xs/5 whitespace-pre-wrap [overflow-wrap:anywhere]">{args}</pre>
            ) : null}
            <div className="mt-3 flex flex-wrap gap-2">
              <Button size="sm" onClick={() => question.answer("once")} autoFocus>{t("mcpApp.confirm.once")}</Button>
              <Button size="sm" variant="outline" onClick={() => question.answer("always")}>{t("mcpApp.confirm.always")}</Button>
              <Button size="sm" variant="ghost" onClick={() => question.answer("deny")}>{t("mcpApp.confirm.deny")}</Button>
            </div>
          </>
        ) : (
          <>
            <p id="mcp-app-question" className="font-medium">{t("mcpApp.link.title")}</p>
            <p className="mt-1 text-muted-foreground [overflow-wrap:anywhere]">{t("mcpApp.link.body", { server, url: question.url })}</p>
            <div className="mt-3 flex gap-2">
              <Button size="sm" onClick={() => question.answer(true)} autoFocus>{t("mcpApp.link.open")}</Button>
              <Button size="sm" variant="ghost" onClick={() => question.answer(false)}>{t("mcpApp.link.cancel")}</Button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
