import { MCP_UI_PERMISSIONS, type McpUiCsp, type McpUiPermission, type McpUiResourceMeta } from "@/lib/mcp-apps/types";

/**
 * The Content-Security-Policy a view runs under, built only from what its
 * resource declared (`_meta.ui.csp`). Nothing undeclared is allowed: with no
 * declaration the view may load nothing from anywhere and connect nowhere.
 *
 * One deliberate narrowing of the spec's example: `connect-src` carries no
 * `'self'`. The proxy page is served from the workspace's own origin when no
 * sandbox origin is configured, and `'self'` there would let a view reach the
 * workspace's API (without the session cookie, but still).
 */

/**
 * A declared source is one origin, optionally with a `*.` subdomain wildcard:
 * no spaces, quotes, semicolons or newlines that would let it inject another
 * directive or keyword, and no bare scheme or `*`.
 */
export function cleanSource(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const source = value.trim();
  if (!source || source.length > 253 + 16) return null;
  if (/[\s;,'"\\]/.test(source)) return null;
  const match = /^(https?|wss?):\/\/(\*\.)?([a-z0-9-]+(?:\.[a-z0-9-]+)*)(:\d{1,5})?\/?$/i.exec(source);
  if (!match) return null;
  return source.replace(/\/$/, "");
}

function sources(list: unknown): string[] {
  if (!Array.isArray(list)) return [];
  const out: string[] = [];
  for (const entry of list.slice(0, 64)) {
    const source = cleanSource(entry);
    if (source && !out.includes(source)) out.push(source);
  }
  return out;
}

export function cleanCsp(csp: unknown): McpUiCsp {
  const record = csp && typeof csp === "object" && !Array.isArray(csp) ? (csp as Record<string, unknown>) : {};
  return {
    connectDomains: sources(record.connectDomains),
    resourceDomains: sources(record.resourceDomains),
    frameDomains: sources(record.frameDomains),
    baseUriDomains: sources(record.baseUriDomains),
  };
}

/** The policy of the proxy page; the view's frame inherits it. */
export function viewContentSecurityPolicy(csp: McpUiCsp | undefined): string {
  const clean = cleanCsp(csp);
  const join = (list: string[] | undefined) => (list && list.length ? ` ${list.join(" ")}` : "");
  const resources = join(clean.resourceDomains);
  return [
    "default-src 'none'",
    `script-src 'self' 'unsafe-inline'${resources}`,
    `style-src 'self' 'unsafe-inline'${resources}`,
    `img-src 'self' data: blob:${resources}`,
    `font-src 'self' data:${resources}`,
    `media-src 'self' data: blob:${resources}`,
    `connect-src${clean.connectDomains?.length ? join(clean.connectDomains) : " 'none'"}`,
    `frame-src${clean.frameDomains?.length ? join(clean.frameDomains) : " 'none'"}`,
    "object-src 'none'",
    `base-uri${clean.baseUriDomains?.length ? join(clean.baseUriDomains) : " 'self'"}`,
    "form-action 'none'",
    "worker-src 'self' blob:",
  ].join("; ");
}

/** The permissions a resource asks for, in the spec's names. */
export function requestedPermissions(meta: McpUiResourceMeta | undefined): McpUiPermission[] {
  const asked = meta?.permissions;
  if (!asked || typeof asked !== "object") return [];
  return MCP_UI_PERMISSIONS.filter((name) => Object.prototype.hasOwnProperty.call(asked, name));
}

const POLICY_FEATURE: Record<McpUiPermission, string> = {
  camera: "camera",
  microphone: "microphone",
  geolocation: "geolocation",
  clipboardWrite: "clipboard-write",
};

/** An iframe `allow` attribute for what was both asked for and allowed. */
export function allowAttribute(asked: McpUiPermission[], granted: McpUiPermission[]): string {
  return asked.filter((name) => granted.includes(name)).map((name) => POLICY_FEATURE[name]).join("; ");
}

/** `_meta.ui` of a resource, cleaned down to what a host acts on. */
export function cleanResourceMeta(meta: unknown): McpUiResourceMeta {
  const ui = meta && typeof meta === "object" ? (meta as Record<string, unknown>).ui : undefined;
  const record = ui && typeof ui === "object" && !Array.isArray(ui) ? (ui as Record<string, unknown>) : {};
  const out: McpUiResourceMeta = { csp: cleanCsp(record.csp) };
  if (record.permissions && typeof record.permissions === "object" && !Array.isArray(record.permissions)) {
    const permissions: McpUiResourceMeta["permissions"] = {};
    for (const name of MCP_UI_PERMISSIONS) {
      if (Object.prototype.hasOwnProperty.call(record.permissions, name)) permissions[name] = {};
    }
    out.permissions = permissions;
  }
  if (typeof record.prefersBorder === "boolean") out.prefersBorder = record.prefersBorder;
  if (typeof record.domain === "string" && record.domain.length < 256) out.domain = record.domain;
  return out;
}

/**
 * The sandbox of the proxy frame in the chat. With no origin of its own the
 * proxy comes from the workspace's origin, so it must not keep it: without
 * `allow-same-origin` it runs opaque - no cookies, no storage, no reach into
 * the page around it. On a sandbox origin of its own it keeps that origin, as
 * the spec asks. Never popups, top navigation or modals.
 *
 * Downloads are allowed: a view's "Download PDF" makes the file in the page and
 * clicks a link to it, which a sandbox without `allow-downloads` drops without a
 * word. The browser lets a sandboxed frame download only on the person's own
 * click, so a view cannot push a file at anyone.
 */
export function proxyFrameSandbox(separateOrigin: boolean): string {
  return separateOrigin
    ? "allow-scripts allow-same-origin allow-forms allow-downloads"
    : "allow-scripts allow-forms allow-downloads";
}
