import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/**
 * Hooks for the helpers the agent starts (scheduled tasks among them). Those
 * are sessions pi-subagents builds from the extension files on disk; the bridge
 * file (helper-tools.ts) calls one function on `globalThis` for them, and this
 * keeps that one function calling every hook registered here - file versions,
 * the activity log - by name, so a module loaded twice replaces its own hook
 * instead of adding a second.
 */
const HELPER_HOOKS_KEY = Symbol.for("eggent.helperHooks");
const LIST_KEY = Symbol.for("eggent.helperHookList");

type Hook = (pi: ExtensionAPI) => void;

function list(): Map<string, Hook> {
  const holder = globalThis as unknown as Record<symbol, Map<string, Hook> | undefined>;
  if (!holder[LIST_KEY]) holder[LIST_KEY] = new Map();
  return holder[LIST_KEY]!;
}

export function addHelperHook(name: string, hook: Hook): void {
  list().set(name, hook);
  (globalThis as unknown as Record<symbol, unknown>)[HELPER_HOOKS_KEY] = (pi: ExtensionAPI) => {
    for (const [hookName, run] of list()) {
      try {
        run(pi);
      } catch (error) {
        console.warn(`[helper-hooks] ${hookName}:`, error instanceof Error ? error.message : error);
      }
    }
  };
}
