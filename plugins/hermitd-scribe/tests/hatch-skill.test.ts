#!/usr/bin/env bun

// Structural lint for the core preflight check and version stamp.

import { readFileSync } from "node:fs";
import path from "node:path";

const HATCH_SKILL = path.join(import.meta.dir, "..", "skills", "hatch", "SKILL.md");

let pass = 0;
let fail = 0;

function test(name: string, fn: () => void) {
  try {
    fn();
    pass++;
    console.log(`  ok    ${name}`);
  } catch (err: any) {
    fail++;
    console.log(`  FAIL  ${name}`);
    console.log(`        ${err.message}`);
  }
}

function assertTrue(actual: boolean, label: string) {
  if (!actual) throw new Error(`${label}: expected true`);
}

const text = readFileSync(HATCH_SKILL, "utf8");

test("stamps _hermit_versions[\"hermitd-scribe\"] into config.json", () => {
  assertTrue(text.includes('_hermit_versions["hermitd-scribe"]'), 'contains the stamp key');
});

test("runs core preflight before stamping and does not seed native permissions", () => {
  const preflight = text.indexOf('domain-hatch preflight hermitd-scribe');
  const stamp = text.indexOf('### 2. Stamp version');
  assertTrue(preflight > 0 && preflight < stamp, 'preflight precedes version stamp');
  assertTrue(text.includes('If it prints `error`'), 'stops on preflight error');
  assertTrue(!text.includes('scripts/native-permissions.ts'), 'no longer installs native permission asks');
});

console.log("");
console.log(`${pass} passed, ${fail} failed`);
process.exit(fail > 0 ? 1 : 0);
