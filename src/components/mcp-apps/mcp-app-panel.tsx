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
 */
import { useI18n } from "@/i18n/provider";
import { useMcpApps } from "@/store/mcp-apps";
import { McpAppSurface } from "@/components/mcp-apps/mcp-app-card";

export function McpAppPanel() {
  const { t } = useI18n();
  const ref = useMcpApps((state) => state.besideRef);
  if (!ref) return null;

  return (
    <aside
      aria-label={t("mcpApp.panel.title")}
      data-slot="side-panel"
      data-mcp-app-panel={ref.viewId}
      className={[
        "shrink-0 overflow-hidden border-l bg-background",
        "max-md:fixed max-md:inset-x-0 max-md:bottom-0 max-md:top-[var(--header-height,3.5rem)] max-md:z-40",
        "md:sticky md:top-[var(--header-height,3.5rem)] md:h-[calc(100svh-var(--header-height,3.5rem))] md:w-[clamp(20rem,calc(100vw-var(--sidebar-width,16rem)-24rem),44rem)]",
      ].join(" ")}
    >
      <div className="flex h-full w-full flex-col">
        <McpAppSurface key={ref.viewId} app={ref} place="beside" />
      </div>
    </aside>
  );
}
