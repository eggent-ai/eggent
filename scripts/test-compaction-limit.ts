/**
 * A chat is summarised at the same size whatever the model's window, judged
 * by the runtime's own `shouldCompact` against a real SettingsManager.
 */
import assert from "node:assert/strict";
import { SettingsManager, shouldCompact } from "@earendil-works/pi-coding-agent";
import { applyCompactionLimit, compactAtTokens } from "../src/lib/pi/compaction-limit.ts";

let failed = 0;
function check(name: string, fn: () => void) {
  try { fn(); console.log(`  ok    ${name}`); }
  catch (error) { failed += 1; console.log(`  FAIL  ${name}: ${error instanceof Error ? error.message : error}`); }
}

function sessionWith(contextWindow: number) {
  const session = { model: { contextWindow }, settingsManager: SettingsManager.inMemory({}) };
  applyCompactionLimit(session);
  return session;
}
const compacts = (session: ReturnType<typeof sessionWith>, tokens: number) =>
  shouldCompact(tokens, session.model.contextWindow, session.settingsManager.getCompactionSettings());

delete process.env.EGGENT_COMPACT_AT_TOKENS;
check("the default limit is 150 000", () => assert.equal(compactAtTokens(), 150_000));
check("a 1M model compacts past 150k, not before", () => {
  const s = sessionWith(1_000_000);
  assert.equal(compacts(s, 149_000), false);
  assert.equal(compacts(s, 151_000), true);
});
check("a 272k model compacts past 150k too", () => {
  const s = sessionWith(272_000);
  assert.equal(compacts(s, 149_000), false);
  assert.equal(compacts(s, 151_000), true);
});
check("a 128k model keeps the runtime's own rule", () => {
  const s = sessionWith(128_000);
  assert.equal(compacts(s, 110_000), false);
  assert.equal(compacts(s, 112_000), true);
});
check("a switch of model is followed", () => {
  const s = sessionWith(128_000);
  s.model = { contextWindow: 1_000_000 };
  assert.equal(compacts(s, 140_000), false);
  assert.equal(compacts(s, 160_000), true);
});
check("off restores the runtime's rule", () => {
  process.env.EGGENT_COMPACT_AT_TOKENS = "off";
  const s = sessionWith(1_000_000);
  assert.equal(compacts(s, 600_000), false);
  process.env.EGGENT_COMPACT_AT_TOKENS = "200000";
  assert.equal(compacts(s, 190_000), false);
  assert.equal(compacts(s, 210_000), true);
  delete process.env.EGGENT_COMPACT_AT_TOKENS;
});

console.log(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
