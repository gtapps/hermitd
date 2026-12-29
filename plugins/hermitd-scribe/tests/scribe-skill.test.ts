#!/usr/bin/env bun

// Structural lint for skills/hermit-scribe/SKILL.md + agents/issue-sanitizer.md —
// grep-level checks, no runtime skill execution. Regression coverage for #949:
// the sanitizer redacts `proposal={id}` as operator-project detail, which is
// exactly the anchor `file-issue.ts --check` matches on, so the footer must be
// appended after sanitization, never before it. Also pins the sanitizer's
// inline-only input contract, added so an off-contract dispatch (e.g. a file
// path instead of an inline draft) fails loud instead of fabricating.

import { readFileSync } from "node:fs";
import path from "node:path";

const SKILL = path.join(import.meta.dir, "..", "skills", "hermit-scribe", "SKILL.md");
const SANITIZER = path.join(import.meta.dir, "..", "agents", "issue-sanitizer.md");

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

function region(text: string, startPattern: RegExp, endPattern: RegExp): string {
  const start = text.search(startPattern);
  if (start === -1) throw new Error(`region start not found: ${startPattern}`);
  const rest = text.slice(start);
  const endInRest = rest.search(endPattern);
  return endInRest === -1 ? rest : rest.slice(0, endInRest);
}

const skillText = readFileSync(SKILL, "utf8");
const sanitizerText = readFileSync(SANITIZER, "utf8");

const step1 = region(skillText, /^\*\*Step 1: resolve content\.\*\*/m, /^\*\*Step 1b:/m);
const step3 = region(skillText, /^\*\*Step 3: sanitize\.\*\*/m, /^\*\*Step 4: operator preview\.\*\*/m);
const filingFlow = region(skillText, /^## How to file$/m, /^## How to comment$/m);

test("footer is not constructed in Step 1 (would expose proposal={id} to the sanitizer)", () => {
  assertTrue(!step1.includes("Filed via hermit-scribe"), "Step 1 region carries no footer template");
});

test("footer is appended after sanitization in Step 3", () => {
  assertTrue(step3.includes("Filed via hermit-scribe"), "Step 3 region carries the footer template");
});

test("issue-sanitizer has an inline-only input contract with a refusal output", () => {
  assertTrue(sanitizerText.includes("TITLE: (refused)"), "refusal literal present");
});

// ── issue-template detection ────────────────────────────────────────────────
// Detection hits the GitHub API against the target repo (file-issue.ts
// --templates), not a local filesystem glob — the local repo isn't guaranteed
// to be the HERMIT_GH_REPO target. Guards against reverting to that heuristic.

test("issue-template detection calls file-issue.ts --templates, not a local glob", () => {
  assertTrue(filingFlow.includes('file-issue.ts" --templates'), "invokes the --templates script mode");
  assertTrue(!filingFlow.includes("Glob '.github"), "does not fall back to a local-filesystem glob of .github/");
});

// Every `bun ... file-issue.ts ...` command line in the skill.
function skillInvocations(): string[] {
  const lines = readFileSync(SKILL, "utf-8").split("\n");
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (!/file-issue\.ts/.test(lines[i])) continue;
    let command = lines[i].trim();
    while (command.endsWith("\\") && i + 1 < lines.length) {
      command = command.slice(0, -1).trim() + " " + lines[++i].trim();
    }
    out.push(command);
  }
  return out;
}

test("publish and comment invocations use --stdin with a single-quoted heredoc", () => {
  const invocations = skillInvocations();
  const writes = invocations.filter((cmd) => / --publish\b| --comment\b/.test(cmd));
  assertTrue(writes.length >= 4, `found publish/comment invocations (${writes.length})`);
  for (const command of writes) {
    assertTrue(command.includes("--stdin"), `uses --stdin: ${command}`);
    assertTrue(/<<'[^']+'/.test(command), `uses single-quoted heredoc: ${command}`);
  }
});

test("skill waits for explicit operator confirmation after preview and uses no temp-file publish step", () => {
  assertTrue(filingFlow.includes("wait for the operator's confirmation"), "filing pauses after preview");
  assertTrue(filingFlow.includes("Never `task block` an open source proposal record"), "avoids consent_required collision");
  assertTrue(!skillText.includes("mktemp -d"), "no mktemp temp-file publish step remains");
});

test("on a channel turn both previews go out as their record's notice, and a yes covers only the preview shown", () => {
  const commentFlow = skillText.slice(skillText.indexOf("## How to comment"));
  for (const flow of [filingFlow, commentFlow]) {
    assertTrue(flow.includes("send the whole preview as its notice"), "the preview is the question's notice");
    assertTrue(flow.includes("could not be sent and publish nothing until it was"), "an incomplete preview is never published");
    assertTrue(flow.includes("a reminder without the whole preview, publish nothing: close that record"), "a yes to a summary publishes nothing");
  }
  assertTrue(filingFlow.includes("a yes to the old preview never covers the new one"), "an edit needs its own yes");
});

console.log("");
console.log(`${pass} passed, ${fail} failed`);
process.exit(fail > 0 ? 1 : 0);
