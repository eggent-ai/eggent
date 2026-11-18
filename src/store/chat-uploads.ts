"use client";

/**
 * Files on their way into a chat.
 *
 * The upload used to live inside the composer as a `fetch` with no progress, so
 * a 14 MB document on a slow line sat as a greyed-out name for a minute with
 * nothing moving, and people left the chat or reloaded thinking it had hung -
 * which is what ended it. Here an upload belongs to the tab, not to the screen:
 * it goes on when the person opens another chat, reports how far it got, can be
 * stopped or tried again, and the composer of whichever chat it is for picks up
 * the finished file whenever it is on screen. Leaving the page while one is
 * still going asks first, since a reload is the one thing that does end it.
 */
import { create } from "zustand";
import type { ChatFile } from "@/lib/types";

export type ChatUploadStatus = "uploading" | "failed" | "done";

export interface ChatUpload {
  id: string;
  chatId: string;
  name: string;
  size: number;
  loaded: number;
  status: ChatUploadStatus;
  /** The stored file, once the server has it. */
  file?: ChatFile;
  /** What the server said when it refused, if it said anything. */
  error?: string;
}

interface ChatUploadsState {
  uploads: ChatUpload[];
  /** Resolves with the stored file, or null when it failed or was stopped. */
  start: (chatId: string, file: File) => Promise<ChatFile | null>;
  cancel: (id: string) => void;
  retry: (id: string) => void;
  /** Forget an entry: a failed one the person waved away, or a finished one its chat has taken. */
  dismiss: (id: string) => void;
}

// What an entry needs that does not belong in state: the request to stop, and
// the file itself, kept so a failed upload can be sent again.
const handles = new Map<string, { xhr: XMLHttpRequest | null; file: File }>();

function newId(): string {
  return typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

function serverError(xhr: XMLHttpRequest): string | undefined {
  try {
    const body = JSON.parse(xhr.responseText) as { error?: unknown };
    if (typeof body.error === "string" && body.error.trim()) return body.error.trim();
  } catch {
    // not JSON
  }
  return undefined;
}

export const useChatUploads = create<ChatUploadsState>((set, get) => {
  const patch = (id: string, change: Partial<ChatUpload>) =>
    set((state) => ({ uploads: state.uploads.map((u) => (u.id === id ? { ...u, ...change } : u)) }));

  const send = (id: string): Promise<ChatFile | null> => {
    const entry = get().uploads.find((u) => u.id === id);
    const handle = handles.get(id);
    if (!entry || !handle) return Promise.resolve(null);
    patch(id, { status: "uploading", loaded: 0, error: undefined });

    return new Promise((resolve) => {
      const xhr = new XMLHttpRequest();
      handle.xhr = xhr;
      const form = new FormData();
      form.append("chatId", entry.chatId);
      form.append("file", handle.file);

      xhr.upload.onprogress = (event) => {
        if (event.lengthComputable) patch(id, { loaded: Math.min(event.loaded, entry.size) });
      };
      xhr.onload = () => {
        handle.xhr = null;
        if (xhr.status >= 200 && xhr.status < 300) {
          try {
            const file = (JSON.parse(xhr.responseText) as { file: ChatFile }).file;
            handles.delete(id);
            patch(id, { status: "done", loaded: entry.size, file });
            resolve(file);
            return;
          } catch {
            // falls through to failed
          }
        }
        patch(id, { status: "failed", error: serverError(xhr) });
        resolve(null);
      };
      xhr.onerror = () => {
        handle.xhr = null;
        patch(id, { status: "failed" });
        resolve(null);
      };
      xhr.onabort = () => {
        handle.xhr = null;
        resolve(null);
      };
      xhr.open("POST", "/api/chat/files");
      xhr.send(form);
    });
  };

  return {
    uploads: [],
    start: (chatId, file) => {
      const id = newId();
      handles.set(id, { xhr: null, file });
      set((state) => ({
        uploads: [...state.uploads, { id, chatId, name: file.name, size: file.size, loaded: 0, status: "uploading" }],
      }));
      return send(id);
    },
    cancel: (id) => {
      handles.get(id)?.xhr?.abort();
      handles.delete(id);
      set((state) => ({ uploads: state.uploads.filter((u) => u.id !== id) }));
    },
    retry: (id) => {
      void send(id);
    },
    dismiss: (id) => {
      handles.delete(id);
      set((state) => ({ uploads: state.uploads.filter((u) => u.id !== id) }));
    },
  };
});

if (typeof window !== "undefined") {
  window.addEventListener("beforeunload", (event) => {
    if (!useChatUploads.getState().uploads.some((u) => u.status === "uploading")) return;
    event.preventDefault();
    // Older browsers show the prompt only when this is set.
    event.returnValue = "";
  });
}
