/**
 * The chat's side of a view's conversation (SEP-1865 "Communication Protocol"):
 * JSON-RPC 2.0 over postMessage, through the sandbox proxy.
 *
 * Runs in the browser. Accepts messages only from the one frame it was given;
 * sends the HTML once, when the proxy says it is ready (a second "ready" means
 * the view navigated its proxy, and the frame is closed); answers
 * `ui/initialize` with this chat's context, then hands over the tool's input
 * and result; and passes everything else to the callbacks the card supplies,
 * which decide - with the server and the person - what may happen.
 */

import { MCP_APPS_PROTOCOL_VERSION, type McpCallToolResult } from "@/lib/mcp-apps/types";

export type DisplayMode = "inline" | "fullscreen";

export interface HostContext {
  toolInfo?: { id?: string; tool: unknown };
  theme?: "light" | "dark";
  styles?: { variables?: Record<string, string> };
  displayMode?: DisplayMode | "pip";
  availableDisplayModes?: DisplayMode[];
  containerDimensions?: Record<string, number>;
  locale?: string;
  timeZone?: string;
  userAgent?: string;
  platform?: "web" | "desktop" | "mobile";
  deviceCapabilities?: { touch?: boolean; hover?: boolean };
}

export interface BridgeError {
  code: number;
  message: string;
}

export interface HostBridgeOptions {
  frame: HTMLIFrameElement;
  /** Exact origin of the proxy, or "*" when it is opaque (then only `frame` is trusted). */
  proxyOrigin: string;
  html: string;
  allow: string;
  toolInput: Record<string, unknown>;
  toolResult: McpCallToolResult | null;
  cancelled?: string;
  hostContext: () => HostContext;
  hostCapabilities: Record<string, unknown>;
  /** A server request from the view (`tools/call`, `resources/read`). */
  serverRequest: (method: string, params: unknown) => Promise<unknown>;
  onMessage: (text: string) => Promise<void>;
  onModelContext: (params: { content?: unknown; structuredContent?: unknown }) => Promise<void>;
  onOpenLink: (url: string) => Promise<boolean>;
  onDisplayMode: (mode: string) => DisplayMode;
  onSize: (size: { width?: number; height?: number }) => void;
  onLog?: (params: unknown) => void;
  /** The frame has to go: navigated proxy, broken protocol. */
  onBroken: (reason: string) => void;
  onReady?: () => void;
}

const REQUEST_TIMEOUT_MS = 2_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export class BridgeRefusal extends Error {
  readonly code: number;
  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
}

export class McpAppHostBridge {
  private proxyReady = false;
  private initialized = false;
  private nextId = 1;
  private pending = new Map<number, (value: unknown) => void>();
  private disposed = false;
  private readonly listener = (event: MessageEvent) => this.receive(event);
  private readonly options: HostBridgeOptions;

  constructor(options: HostBridgeOptions) {
    this.options = options;
    window.addEventListener("message", this.listener);
  }

  get ready(): boolean {
    return this.initialized;
  }

  dispose(): void {
    this.disposed = true;
    window.removeEventListener("message", this.listener);
    for (const resolve of this.pending.values()) resolve(undefined);
    this.pending.clear();
  }

  /** `ui/resource-teardown`, waiting a moment for the view to save what it must. */
  async teardown(reason: string): Promise<void> {
    if (!this.initialized || this.disposed) return;
    await this.request("ui/resource-teardown", { reason }).catch(() => undefined);
  }

  hostContextChanged(change: Partial<HostContext>): void {
    if (this.initialized) this.notify("ui/notifications/host-context-changed", change);
  }

  /** A new result for the same call (the agent called the tool again, say). */
  toolResult(result: McpCallToolResult): void {
    if (this.initialized) this.notify("ui/notifications/tool-result", result);
  }

  private post(message: Record<string, unknown>): void {
    const target = this.options.frame.contentWindow;
    if (!target || this.disposed) return;
    target.postMessage({ jsonrpc: "2.0", ...message }, this.options.proxyOrigin);
  }

  private notify(method: string, params: unknown): void {
    this.post({ method, params });
  }

  private request(method: string, params: unknown): Promise<unknown> {
    const id = this.nextId++;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        resolve(undefined);
      }, REQUEST_TIMEOUT_MS);
      this.pending.set(id, (value) => {
        clearTimeout(timer);
        resolve(value);
      });
      this.post({ id, method, params });
    });
  }

  private reply(id: unknown, outcome: { result: unknown } | { error: BridgeError }): void {
    if (typeof id !== "number" && typeof id !== "string") return;
    this.post({ id, ...outcome });
  }

  private receive(event: MessageEvent): void {
    if (this.disposed) return;
    // Only the card's own frame; an opaque proxy reports the origin "null".
    if (event.source !== this.options.frame.contentWindow) return;
    if (this.options.proxyOrigin !== "*" && event.origin !== this.options.proxyOrigin) return;
    const data = event.data;
    if (!isRecord(data) || data.jsonrpc !== "2.0") return;
    if (typeof data.method === "string") {
      if ("id" in data && data.id !== undefined && data.id !== null) void this.handleRequest(data.id, data.method, data.params);
      else this.handleNotification(data.method, data.params);
      return;
    }
    if (typeof data.id === "number" && this.pending.has(data.id)) {
      const resolve = this.pending.get(data.id)!;
      this.pending.delete(data.id);
      resolve("error" in data ? undefined : data.result);
    }
  }

  private handleNotification(method: string, params: unknown): void {
    switch (method) {
      case "ui/notifications/sandbox-proxy-ready": {
        if (this.proxyReady) {
          this.options.onBroken("The view reloaded its frame.");
          return;
        }
        this.proxyReady = true;
        this.notify("ui/notifications/sandbox-resource-ready", { html: this.options.html, allow: this.options.allow });
        return;
      }
      case "ui/notifications/initialized": {
        if (this.initialized) return;
        this.initialized = true;
        this.notify("ui/notifications/tool-input", { arguments: this.options.toolInput });
        if (this.options.toolResult) this.notify("ui/notifications/tool-result", this.options.toolResult);
        else if (this.options.cancelled) this.notify("ui/notifications/tool-cancelled", { reason: this.options.cancelled });
        this.options.onReady?.();
        return;
      }
      case "ui/notifications/size-changed": {
        if (!isRecord(params)) return;
        const width = typeof params.width === "number" && Number.isFinite(params.width) ? params.width : undefined;
        const height = typeof params.height === "number" && Number.isFinite(params.height) ? params.height : undefined;
        this.options.onSize({ width, height });
        return;
      }
      case "notifications/message":
        this.options.onLog?.(params);
        return;
      default:
        return;
    }
  }

  private async handleRequest(id: unknown, method: string, params: unknown): Promise<void> {
    try {
      const result = await this.answer(method, params);
      this.reply(id, { result });
    } catch (error) {
      const code = error instanceof BridgeRefusal ? error.code : -32603;
      const message = error instanceof Error ? error.message : String(error);
      this.reply(id, { error: { code, message } });
    }
  }

  private async answer(method: string, params: unknown): Promise<unknown> {
    const p = isRecord(params) ? params : {};
    switch (method) {
      case "ui/initialize": {
        const context = this.options.hostContext();
        return {
          protocolVersion: MCP_APPS_PROTOCOL_VERSION,
          hostInfo: { name: "eggent", version: "1.0.0" },
          hostCapabilities: this.options.hostCapabilities,
          hostContext: context,
        };
      }
      case "ping":
        return {};
      case "tools/call":
      case "resources/read":
        if (!this.initialized) throw new BridgeRefusal(-32000, "The view has not finished initializing.");
        return this.options.serverRequest(method, p);
      case "ui/message": {
        const text = messageText(p);
        if (!text) throw new BridgeRefusal(-32602, "Invalid message format");
        await this.options.onMessage(text);
        return {};
      }
      case "ui/update-model-context":
        await this.options.onModelContext({ content: p.content, structuredContent: p.structuredContent });
        return {};
      case "ui/open-link": {
        const url = typeof p.url === "string" ? p.url : "";
        if (!/^https?:\/\//i.test(url)) throw new BridgeRefusal(-32000, "Invalid URL");
        const opened = await this.options.onOpenLink(url);
        if (!opened) throw new BridgeRefusal(-32000, "Link opening denied by user");
        return {};
      }
      case "ui/request-display-mode":
        return { mode: this.options.onDisplayMode(typeof p.mode === "string" ? p.mode : "") };
      default:
        throw new BridgeRefusal(-32601, `Method not found: ${method}`);
    }
  }
}

/** The text of a `ui/message`: one text block, or several joined. */
export function messageText(params: Record<string, unknown>): string {
  if (params.role !== undefined && params.role !== "user") return "";
  const content = params.content;
  const blocks = Array.isArray(content) ? content : [content];
  return blocks
    .map((block) => (isRecord(block) && block.type === "text" && typeof block.text === "string" ? block.text : ""))
    .filter(Boolean)
    .join("\n")
    .trim()
    .slice(0, 20_000);
}

/** Our design tokens under the spec's standard variable names, as the page draws them now. */
export function hostStyleVariables(root: HTMLElement = document.documentElement): Record<string, string> {
  const style = getComputedStyle(root);
  const token = (name: string) => style.getPropertyValue(name).trim();
  const pairs: Array<[string, string]> = [
    ["--color-background-primary", "--background"],
    ["--color-background-secondary", "--card"],
    ["--color-background-tertiary", "--muted"],
    ["--color-background-inverse", "--foreground"],
    ["--color-background-ghost", "--accent"],
    ["--color-background-disabled", "--muted"],
    ["--color-text-primary", "--foreground"],
    ["--color-text-secondary", "--muted-foreground"],
    ["--color-text-tertiary", "--muted-foreground"],
    ["--color-text-inverse", "--background"],
    ["--color-text-info", "--info"],
    ["--color-text-danger", "--destructive"],
    ["--color-text-success", "--success"],
    ["--color-text-warning", "--warning"],
    ["--color-text-disabled", "--muted-foreground"],
    ["--color-text-ghost", "--muted-foreground"],
    ["--color-border-primary", "--border"],
    ["--color-border-secondary", "--border"],
    ["--color-border-tertiary", "--border"],
    ["--color-border-inverse", "--foreground"],
    ["--color-border-ghost", "--border"],
    ["--color-border-info", "--info"],
    ["--color-border-danger", "--destructive"],
    ["--color-border-success", "--success"],
    ["--color-border-warning", "--warning"],
    ["--color-border-disabled", "--border"],
    ["--color-ring-primary", "--ring"],
    ["--color-ring-secondary", "--ring"],
    ["--color-ring-inverse", "--background"],
    ["--color-ring-info", "--info"],
    ["--color-ring-danger", "--destructive"],
    ["--color-ring-success", "--success"],
    ["--color-ring-warning", "--warning"],
  ];
  const variables: Record<string, string> = {};
  for (const [standard, ours] of pairs) {
    const value = token(ours);
    if (value) variables[standard] = value;
  }
  // A state's background is a wash of its colour on the page, as text in that colour sits on it;
  // the full colour behind text would hide the text.
  const page = token("--background");
  for (const [state, ours] of [["info", "--info"], ["danger", "--destructive"], ["success", "--success"], ["warning", "--warning"]] as const) {
    const value = token(ours);
    if (value && page) variables[`--color-background-${state}`] = `color-mix(in oklab, ${value} 14%, ${page})`;
  }
  const sans = token("--font-sans") || style.fontFamily;
  const mono = token("--font-mono");
  if (sans) variables["--font-sans"] = sans;
  if (mono) variables["--font-mono"] = mono;
  const radius = parseFloat(token("--radius")) || 0.75;
  const rem = (value: number) => `${Math.max(0, value).toFixed(3).replace(/\.?0+$/, "")}rem`;
  Object.assign(variables, {
    "--border-radius-xs": rem(radius - 0.5),
    "--border-radius-sm": rem(radius - 0.25),
    "--border-radius-md": rem(radius - 0.125),
    "--border-radius-lg": rem(radius),
    "--border-radius-xl": rem(radius + 0.25),
    "--border-radius-full": "9999px",
    "--border-width-regular": "1px",
    "--font-weight-normal": "400",
    "--font-weight-medium": "500",
    "--font-weight-semibold": "600",
    "--font-weight-bold": "700",
    "--font-text-xs-size": "0.75rem",
    "--font-text-sm-size": "0.875rem",
    "--font-text-md-size": "1rem",
    "--font-text-lg-size": "1.125rem",
    "--font-text-xs-line-height": "1.125rem",
    "--font-text-sm-line-height": "1.375rem",
    "--font-text-md-line-height": "1.5rem",
    "--font-text-lg-line-height": "1.75rem",
  });
  return variables;
}
