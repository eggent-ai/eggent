"use client";

/**
 * "Drop a file" at the top of an empty chat.
 *
 * The people who pay came with a file: a contract to check, tables to merge,
 * a stack of PDFs to total, a document to put into the company's template. The
 * quick-start cards stay under it; this is the shorter way for whoever already
 * has the file in hand. A case picked first says what to do with it; with none
 * the agent looks at the file and offers what it can do.
 */
import { useCallback, useRef, useState } from "react";
import { FileUp, Loader2 } from "lucide-react";
import { useI18n } from "@/i18n/provider";
import { cn } from "@/lib/utils";

export const FILE_START_CASES = ["contract", "tables", "pdfToExcel", "template", "report"] as const;
export type FileStartCase = (typeof FILE_START_CASES)[number] | "look";

export interface FileStartProps {
  /** Uploads the file into this chat and sends the message about it. */
  onFile: (file: File, prompt: string) => Promise<void>;
  disabled?: boolean;
}

export function FileStart({ onFile, disabled }: FileStartProps) {
  const { t } = useI18n();
  const inputRef = useRef<HTMLInputElement>(null);
  const [picked, setPicked] = useState<FileStartCase>("look");
  const [dragging, setDragging] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);

  const take = useCallback(
    async (file: File | undefined) => {
      if (!file || busy || disabled) return;
      setBusy(file.name);
      try {
        await onFile(file, t(`chat.fileStart.prompt.${picked}`, { name: file.name }));
      } finally {
        setBusy(null);
      }
    },
    [busy, disabled, onFile, picked, t]
  );

  return (
    <div className="mt-8">
      <div
        role="button"
        tabIndex={0}
        aria-label={t("chat.fileStart.title")}
        aria-disabled={disabled || Boolean(busy)}
        onClick={() => !busy && inputRef.current?.click()}
        onKeyDown={(event) => {
          if ((event.key === "Enter" || event.key === " ") && !busy) {
            event.preventDefault();
            inputRef.current?.click();
          }
        }}
        onDragOver={(event) => {
          if (!event.dataTransfer.types.includes("Files")) return;
          event.preventDefault();
          setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={(event) => {
          event.preventDefault();
          setDragging(false);
          void take(event.dataTransfer.files?.[0]);
        }}
        className={cn(
          "flex cursor-pointer flex-col items-center gap-2 rounded-2xl border-2 border-dashed px-4 py-7 text-center transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
          dragging ? "border-primary bg-primary/10" : "border-border bg-card hover:border-primary/50 hover:bg-primary/5",
          (disabled || busy) && "cursor-default opacity-80"
        )}
      >
        <div className="flex size-10 items-center justify-center rounded-xl bg-primary/10 text-primary">
          {busy ? <Loader2 className="size-5 animate-spin" /> : <FileUp className="size-5" />}
        </div>
        <div className="font-semibold leading-tight">
          {busy ? t("chat.fileStart.uploading", { name: busy }) : t("chat.fileStart.title")}
        </div>
        <p className="max-w-md text-sm leading-5 text-muted-foreground">{t("chat.fileStart.hint")}</p>
        <input
          ref={inputRef}
          type="file"
          className="hidden"
          onChange={(event) => {
            const file = event.target.files?.[0];
            event.target.value = "";
            void take(file);
          }}
        />
      </div>
      <div className="mt-3 flex flex-wrap items-center justify-center gap-2" role="radiogroup" aria-label={t("chat.fileStart.casesLabel")}>
        {FILE_START_CASES.map((key) => {
          const active = picked === key;
          return (
            <button
              key={key}
              type="button"
              role="radio"
              aria-checked={active}
              disabled={Boolean(busy)}
              onClick={() => setPicked(active ? "look" : key)}
              className={cn(
                "rounded-full border px-3 py-1.5 text-xs font-medium transition-colors",
                active ? "border-primary bg-primary text-primary-foreground" : "bg-background text-muted-foreground hover:border-primary/50 hover:text-foreground"
              )}
            >
              {t(`chat.fileStart.case.${key}`)}
            </button>
          );
        })}
      </div>
    </div>
  );
}
