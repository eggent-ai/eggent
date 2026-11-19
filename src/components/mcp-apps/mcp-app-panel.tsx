"use client";

/**
 * A view kept beside the chat, in a panel on the right like the files and the
 * browser. Opened from a view's card; closing it puts the view back in its
 * card. Nothing is drawn while no view is open here.
 */
import { X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { SidePanelFrame } from "@/components/side-panel-frame";
import { useI18n } from "@/i18n/provider";
import { useMcpApps } from "@/store/mcp-apps";
import { McpAppSurface } from "@/components/mcp-apps/mcp-app-card";

export function McpAppPanel() {
  const { t } = useI18n();
  const ref = useMcpApps((state) => state.besideRef);
  const closeBeside = useMcpApps((state) => state.closeBeside);
  const open = Boolean(ref);
  if (!ref) return null;

  return (
    <SidePanelFrame
      open={open}
      onOpenChange={(next) => {
        if (!next) closeBeside();
      }}
      label={t("mcpApp.panel.title")}
      data-slot="side-panel"
      data-state={open ? "open" : "closed"}
      className={[
        "sticky top-[var(--header-height,3.5rem)] h-[calc(100svh-var(--header-height,3.5rem))] shrink-0 overflow-hidden border-l bg-background",
        "max-xl:fixed max-xl:inset-y-0 max-xl:right-0 max-xl:z-50 max-xl:h-auto max-xl:w-[min(100vw,40rem)]",
        "xl:w-[min(44rem,46vw)]",
      ].join(" ")}
    >
      <div className="relative flex h-full w-[min(100vw,40rem)] flex-col xl:w-[min(44rem,46vw)]">
        <McpAppSurface key={ref.viewId} app={ref} place="beside" />
        <Button
          variant="ghost"
          size="icon"
          className="absolute right-1 top-1 size-7 text-muted-foreground hover:text-foreground xl:hidden"
          onClick={closeBeside}
          aria-label={t("mcpApp.panel.close")}
          title={t("mcpApp.panel.close")}
        >
          <X className="size-4" />
        </Button>
      </div>
    </SidePanelFrame>
  );
}
