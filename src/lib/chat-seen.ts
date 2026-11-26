"use client";

import { useSyncExternalStore } from "react";

/*
 * Which chats this browser has seen since they last changed. A chat that ran while nobody watched it
 * (a turn started by a message from outside, a scheduled run) keeps a mark in the sidebar until the
 * person opens it. Per browser, in localStorage: what "seen" means is what this person saw here.
 *
 * A chat never seen counts from the moment this browser first kept the record, so the chats that were
 * already there do not all light up at once.
 */

const KEY = "eggent.chatSeen";
const MAX = 400;

interface Record_ {
  since: number;
  seen: Record<string, number>;
}

let cache: Record_ | null = null;
const listeners = new Set<() => void>();

function read(): Record_ {
  if (cache) return cache;
  let value: Record_ | null = null;
  try {
    const raw = localStorage.getItem(KEY);
    const parsed = raw ? (JSON.parse(raw) as Partial<Record_>) : null;
    if (parsed && typeof parsed.since === "number" && parsed.seen && typeof parsed.seen === "object") {
      value = { since: parsed.since, seen: parsed.seen };
    }
  } catch {
    // Storage unavailable or broken: start a fresh record below.
  }
  if (!value) {
    value = { since: Date.now(), seen: {} };
    write(value);
  }
  cache = value;
  return value;
}

function write(value: Record_) {
  try {
    localStorage.setItem(KEY, JSON.stringify(value));
  } catch {
    // Private window or full storage: the marks last as long as the page.
  }
}

/** The person has the chat open: everything in it up to `at` is seen. */
export function markChatSeen(chatId: string, at: number) {
  const current = read();
  if ((current.seen[chatId] ?? 0) >= at) return;
  const seen = { ...current.seen, [chatId]: at };
  const ids = Object.keys(seen);
  if (ids.length > MAX) {
    for (const id of ids.sort((a, b) => seen[a]! - seen[b]!).slice(0, ids.length - MAX)) delete seen[id];
  }
  cache = { since: current.since, seen };
  write(cache);
  for (const l of listeners) l();
}

/** True when the chat changed after the person last had it open here. */
export function chatUnseen(record: Record_, chatId: string, updatedAt: string): boolean {
  const changed = Date.parse(updatedAt);
  if (!Number.isFinite(changed)) return false;
  return changed > (record.seen[chatId] ?? record.since);
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  const onStorage = (e: StorageEvent) => {
    if (e.key !== KEY) return;
    cache = null;
    listener();
  };
  window.addEventListener("storage", onStorage);
  return () => {
    listeners.delete(listener);
    window.removeEventListener("storage", onStorage);
  };
}

const EMPTY: Record_ = { since: Number.POSITIVE_INFINITY, seen: {} };

/** The record, live: re-renders when a chat is marked seen here or in another tab. */
export function useChatSeen(): Record_ {
  return useSyncExternalStore(subscribe, read, () => EMPTY);
}
