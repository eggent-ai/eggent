import { viewContentSecurityPolicy } from "@/lib/mcp-apps/csp";
import type { McpUiResourceMeta } from "@/lib/mcp-apps/types";

/**
 * The sandbox proxy: the outer frame of a view (SEP-1865 "Sandbox proxy").
 *
 * It tells the chat it is ready, takes the view's HTML from it exactly once,
 * writes it into its inner frame - which inherits this page's
 * Content-Security-Policy, built from the resource's own declaration - and
 * passes messages between the two, except the `ui/notifications/sandbox-*`
 * ones, which are between the chat and the proxy only. It talks to one window:
 * the chat's origin, named in its signed address. A second "ready" would mean
 * the view navigated this page; the chat answers that by closing the frame.
 */

export function proxyPageHtml(host: string, separateOrigin: boolean): string {
  // The inner frame keeps the proxy's origin so the proxy can write into it.
  // With no origin of its own the proxy is opaque already; with one, that
  // origin is the view's and nobody else's.
  // Downloads too: a frame passes on only what its parent allows, and the proxy frame allows them.
  const innerSandbox = "allow-scripts allow-same-origin allow-forms allow-downloads";
  const config = JSON.stringify({ host, innerSandbox, separateOrigin }).replace(/</g, "\\u003c");
  return `<!doctype html>
<html><head><meta charset="utf-8"><meta name="color-scheme" content="light dark"><title>View</title>
<style>html,body{margin:0;padding:0;height:100%;width:100%;background:transparent;overflow:hidden}iframe{display:block;border:0;width:100%;height:100%;background:transparent;color-scheme:inherit}</style>
</head><body><script>
(function () {
  var C = ${config};
  var PREFIX = "ui/notifications/sandbox-";
  if (window.parent === window) return;
  var inner = document.createElement("iframe");
  inner.setAttribute("sandbox", C.innerSandbox);
  inner.setAttribute("title", "view");
  document.body.appendChild(inner);
  var loaded = false;
  function isSandboxMessage(data) {
    return data && typeof data === "object" && typeof data.method === "string" && data.method.indexOf(PREFIX) === 0;
  }
  window.addEventListener("message", function (event) {
    var data = event.data;
    if (event.source === window.parent) {
      if (event.origin !== C.host) return;
      if (isSandboxMessage(data)) {
        if (data.method !== "ui/notifications/sandbox-resource-ready" || loaded) return;
        var params = data.params || {};
        if (typeof params.html !== "string") return;
        loaded = true;
        if (typeof params.allow === "string" && params.allow) inner.setAttribute("allow", params.allow);
        var doc = inner.contentDocument;
        if (doc) { doc.open(); doc.write(params.html); doc.close(); }
        else inner.srcdoc = params.html;
        return;
      }
      if (inner.contentWindow) inner.contentWindow.postMessage(data, "*");
    } else if (event.source === inner.contentWindow) {
      if (isSandboxMessage(data)) return;
      window.parent.postMessage(data, C.host);
    }
  });
  window.parent.postMessage({ jsonrpc: "2.0", method: "ui/notifications/sandbox-proxy-ready", params: {} }, C.host);
})();
</script></body></html>`;
}

export function proxyPageHeaders(meta: McpUiResourceMeta, host: string): Record<string, string> {
  return {
    "Content-Type": "text/html; charset=utf-8",
    "Content-Security-Policy": `${viewContentSecurityPolicy(meta.csp)}; frame-ancestors ${host}`,
    "Cache-Control": "no-store",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
    "Cross-Origin-Resource-Policy": "cross-origin",
  };
}
