"use client";

import { create } from "zustand";
import type { McpAppRef, McpAppViewPayload, McpAppViewPayloadMeta } from "@/lib/mcp-apps/types";

/**
 * Where each view of the chat is drawn - in its card, beside the chat, or full
 * screen - and how a view's message reaches the chat. One view at a time
 * beside the chat and one full screen; the card of a view drawn elsewhere
 * shows a placeholder, so one view never runs in two frames at once.
 */

type Sender = (text: string) => Promise<void>;

interface McpAppsState {
  besideViewId: string | null;
  besideRef: McpAppRef | null;
  fullscreenViewId: string | null;
  sender: Sender | null;
  openBeside: (ref: McpAppRef) => void;
  closeBeside: () => void;
  setFullscreen: (viewId: string | null) => void;
  setSender: (sender: Sender | null) => void;
}

export const useMcpApps = create<McpAppsState>((set) => ({
  besideViewId: null,
  besideRef: null,
  fullscreenViewId: null,
  sender: null,
  openBeside: (ref) => set({ besideViewId: ref.viewId, besideRef: ref, fullscreenViewId: null }),
  closeBeside: () => set({ besideViewId: null, besideRef: null }),
  // Full screen is drawn by the view's card in the chat. A view beside the chat that goes full screen leaves the
  // panel first, or the card - a "shown beside" placeholder - would be what covers the page.
  setFullscreen: (viewId) =>
    set((state) => (viewId && state.besideViewId === viewId
      ? { fullscreenViewId: viewId, besideViewId: null, besideRef: null }
      : { fullscreenViewId: viewId })),
  setSender: (sender) => set({ sender }),
}));

type Loaded = { payload: McpAppViewPayload } | { error: string; status?: number };
const payloads = new Map<string, Promise<Loaded>>();
const pages = new Map<string, Promise<string>>();

/** A view's page by its hash: one download for every view of the same page (the browser keeps it too). */
function loadPage(sha: string): Promise<string> {
  let page = pages.get(sha);
  if (!page) {
    page = fetch(`/api/mcp-apps/resources/${encodeURIComponent(sha)}`).then(async (response) => {
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return ((await response.json()) as { html: string }).html;
    });
    page.catch(() => pages.delete(sha));
    pages.set(sha, page);
  }
  return page;
}

/** A view's payload, asked for once per page (a reload asks again: the sandbox key expires). */
export function loadViewPayload(viewId: string, fresh = false): Promise<Loaded> {
  if (fresh) payloads.delete(viewId);
  let loaded = payloads.get(viewId);
  if (!loaded) {
    loaded = fetch(`/api/mcp-apps/views/${encodeURIComponent(viewId)}`, { cache: "no-store" })
      .then(async (response): Promise<Loaded> => {
        if (!response.ok) return { error: `HTTP ${response.status}`, status: response.status };
        const meta = (await response.json()) as McpAppViewPayloadMeta;
        const { resource, ...rest } = meta;
        return { payload: { ...rest, html: await loadPage(resource) } };
      })
      .catch((error: unknown) => ({ error: error instanceof Error ? error.message : String(error) }));
    loaded.then((value) => {
      if ("error" in value) payloads.delete(viewId);
    });
    payloads.set(viewId, loaded);
  }
  return loaded;
}

async function post(path: string, body: unknown): Promise<unknown> {
  const response = await fetch(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

export function viewRpc(viewId: string, method: string, params: unknown, confirmed = false): Promise<{ result?: unknown; error?: { code: number; message: string; reason?: string } }> {
  return post("/api/mcp-apps/rpc", { viewId, method, params, confirmed }) as Promise<{ result?: unknown; error?: { code: number; message: string; reason?: string } }>;
}

export function viewContext(viewId: string, content: unknown, structuredContent: unknown): Promise<unknown> {
  return post("/api/mcp-apps/context", { viewId, content, structuredContent });
}

export function viewConsent(viewId: string, change: { permission?: string; tool?: string; allow: boolean }): Promise<unknown> {
  return post("/api/mcp-apps/consent", { viewId, ...change });
}
