/**
 * A file shared from a phone arrives with the share sheet's own line as its
 * caption; that line is dropped, anything the person wrote is kept.
 *
 * npm run test:share-caption
 */
import assert from "node:assert/strict";
import { withoutShareSheetCaption } from "../src/lib/external/share-caption.ts";

const phrases = ["Shared via"];
let failed = 0;
function check(name: string, fn: () => void) {
  try { fn(); console.log(`  ok    ${name}`); } catch (error) { failed += 1; console.log(`  FAIL  ${name}: ${(error as Error).message}`); }
}
check("the share line with the file's name is dropped", () => {
  assert.equal(withoutShareSheetCaption("Shared via Report on tastings.docx", "6850-Report_on_tastings.docx", phrases), "");
  assert.equal(withoutShareSheetCaption("shared via  plan.docx", "plan.docx", phrases), "");
});
check("words after the file's name are an instruction and stay", () => {
  const text = "Shared via plan.docx please format it";
  assert.equal(withoutShareSheetCaption(text, "plan.docx", phrases), text);
});
check("a caption that merely starts like it stays", () => {
  const text = "Shared via email is how we send these";
  assert.equal(withoutShareSheetCaption(text, "plan.docx", phrases), text);
});
check("an ordinary caption stays", () => {
  assert.equal(withoutShareSheetCaption("Format it by the template", "plan.docx", phrases), "Format it by the template");
});
check("the build's own list is used by default", () => {
  assert.equal(withoutShareSheetCaption("Format it", "plan.docx"), "Format it");
});
if (failed) { console.log(`\n${failed} failed`); process.exit(1); }
console.log("\nall passed");
