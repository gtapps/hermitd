#!/usr/bin/env bun

import { createSign } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";

type Json = any;

// A failure whose message is already the `{"error"}` token; anything else is
// reported as `failed:<message>`.
class Fail extends Error {}

function print(data: Json) {
  process.stdout.write(JSON.stringify(data) + "\n");
}

function b64url(input: Buffer | string): string {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input);
  return buf.toString("base64url");
}

function makeJWT(appId: string, pem: string): string {
  const now = Math.floor(Date.now() / 1000);
  const header = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const payload = b64url(JSON.stringify({ iat: now - 60, exp: now + 540, iss: String(appId) }));
  const input = `${header}.${payload}`;
  const sig = b64url(createSign("RSA-SHA256").update(input).sign(pem));
  return `${input}.${sig}`;
}

// fetch, not node:https: Bun's fetch honours HTTPS_PROXY / NO_PROXY, so the
// script works on hosts whose only egress is a proxy. A proxy that refuses the
// tunnel answers in GitHub's place, so its errors are labelled separately:
// only GitHub's own responses carry x-github-request-id.
async function ghRequest(method: string, path: string, auth: string, body?: Json): Promise<Json> {
  // Mirrors Bun 1.4's NO_PROXY matching: "*", the exact host, or a parent domain.
  const bypass = (process.env.NO_PROXY || process.env.no_proxy || "")
    .split(",")
    .map((h) => h.trim().replace(/^\./, ""))
    .some((h) => h === "*" || h === "api.github.com" || "api.github.com".endsWith(`.${h}`));
  const proxied = Boolean(process.env.HTTPS_PROXY || process.env.https_proxy) && !bypass;
  const data = body ? JSON.stringify(body) : undefined;
  const res = await fetch(`https://api.github.com${path}`, {
    method,
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: auth,
      "User-Agent": "hermit-scribe/1",
      "X-GitHub-Api-Version": "2022-11-28",
      ...(data ? { "Content-Type": "application/json" } : {}),
    },
    body: data,
  }).catch((err) => {
    // Bun 1.4.5+ rejects a refused CONNECT; earlier Bun returns the proxy's response (handled below).
    if (proxied && err?.code === "ERR_PROXY_TUNNEL") throw new Fail(`proxy_refused:${`${err.status} ${err.statusText}`.trimEnd()}`);
    throw proxied ? new Fail(`proxy_unreachable:${err.message}`) : err;
  });
  if (res.status >= 400 && proxied && !res.headers.has("x-github-request-id")) {
    const status = `${res.status} ${res.statusText}`.trimEnd();
    throw new Fail(`proxy_refused:${status}`);
  }
  const raw = await res.text();
  let json: Json;
  try { json = JSON.parse(raw); } catch { json = { message: raw }; }
  if (res.status >= 400) throw new Fail(`gh_${res.status}:${json.message || raw}`);
  return json;
}

// A 301 on a renamed repo turns the POST into a GET that returns 2xx, so a
// missing html_url is the only sign nothing was written.
function requireUrl(res: Json): string {
  if (!res?.html_url) throw new Fail("no_html_url");
  return res.html_url;
}

function loadEnv(): Json {
  const {
    HERMIT_GH_APP_ID,
    HERMIT_GH_APP_INSTALL_ID,
    HERMIT_GH_APP_KEY_FILE,
    HERMIT_GH_REPO = "gtapps/hermitd",
  } = process.env;

  for (const [name, val] of [
    ["HERMIT_GH_APP_ID", HERMIT_GH_APP_ID],
    ["HERMIT_GH_APP_INSTALL_ID", HERMIT_GH_APP_INSTALL_ID],
    ["HERMIT_GH_APP_KEY_FILE", HERMIT_GH_APP_KEY_FILE],
  ]) {
    if (!val) throw new Fail(`missing_env:${name}`);
  }

  const repoParts = HERMIT_GH_REPO.split("/");
  if (repoParts.length !== 2) throw new Fail(`invalid_repo:${HERMIT_GH_REPO}`);

  const [owner, repo] = repoParts;
  return { HERMIT_GH_APP_ID, HERMIT_GH_APP_INSTALL_ID, HERMIT_GH_APP_KEY_FILE, owner, repo };
}

async function getInstallToken({ HERMIT_GH_APP_ID, HERMIT_GH_APP_INSTALL_ID, HERMIT_GH_APP_KEY_FILE }: Json): Promise<string> {
  let pem: string;
  try {
    pem = readFileSync(HERMIT_GH_APP_KEY_FILE, "utf8");
  } catch {
    throw new Fail(`missing_key_file:${HERMIT_GH_APP_KEY_FILE}`);
  }
  const jwt = makeJWT(HERMIT_GH_APP_ID, pem);
  const { token } = await ghRequest(
    "POST",
    `/app/installations/${HERMIT_GH_APP_INSTALL_ID}/access_tokens`,
    `Bearer ${jwt}`
  );
  return token;
}

async function checkMode() {
  const proposalId = process.argv[3];
  if (!proposalId) throw new Fail("usage:--check <proposal-id>");

  const env = loadEnv();
  const token = await getInstallToken(env);
  const { owner, repo } = env;

  let page = 1;
  while (true) {
    const issues = await ghRequest(
      "GET",
      `/repos/${owner}/${repo}/issues?labels=hermit-filed&state=open&per_page=100&page=${page}`,
      `Bearer ${token}`
    );
    if (!Array.isArray(issues) || issues.length === 0) break;
    const match = issues.find((i) => i.body && i.body.includes(`proposal=${proposalId}`));
    if (match) {
      print({ status: "exists", url: match.html_url });
      return;
    }
    if (issues.length < 100) break;
    page++;
  }

  print({ status: "none", reason: "no_match" });
}

async function templatesMode() {
  const env = loadEnv();
  const token = await getInstallToken(env);
  const { owner, repo } = env;

  let entries: Json = [];
  try {
    entries = await ghRequest("GET", `/repos/${owner}/${repo}/contents/.github/ISSUE_TEMPLATE`, `Bearer ${token}`);
  } catch (err: any) {
    if (!err.message.startsWith("gh_404:")) throw err;
  }

  const names = Array.isArray(entries)
    ? entries
        .filter((e) => e.type === "file" && /\.(md|ya?ml)$/.test(e.name) && e.name !== "config.yml")
        .map((e) => e.name)
    : [];

  const forms = await Promise.all(
    names
      .filter((n: string) => /\.ya?ml$/.test(n))
      .map(async (n: string) => {
        try {
          const file = await ghRequest("GET", `/repos/${owner}/${repo}/contents/.github/ISSUE_TEMPLATE/${encodeURIComponent(n)}`, `Bearer ${token}`);
          return summarizeForm(Buffer.from(file.content || "", "base64").toString("utf8"));
        } catch {
          return null;
        }
      })
  );

  print({ templates: names, forms: forms.filter(Boolean) });
}

// What the skill needs to fill an issue form by hand: its labels, and each
// input's heading (GitHub renders answers as `### <label>`) with any options.
// Not a form engine: anything that does not parse is left out.
function summarizeForm(yaml: string): Json {
  let form: Json;
  try { form = Bun.YAML.parse(yaml); } catch { return null; }
  if (!form || !Array.isArray(form.body)) return null;
  const labels = Array.isArray(form.labels)
    ? form.labels
    : typeof form.labels === "string" ? form.labels.split(",").map((l: string) => l.trim()).filter(Boolean) : [];
  const fields = form.body
    .filter((f: Json) => f?.type !== "markdown" && f?.attributes?.label)
    .map((f: Json) => ({
      label: f.attributes.label,
      type: f.type,
      required: Boolean(f.validations?.required),
      ...(Array.isArray(f.attributes.options)
        ? { options: f.attributes.options.map((o: Json) => String(o?.label ?? o)) }
        : {}),
    }));
  return { name: form.name, description: form.description, labels, fields };
}

function parsePublishStdin(raw: string): { title: string; body: string } {
  const normalized = raw.replace(/\r\n/g, "\n");
  const newline = normalized.indexOf("\n");
  const title = (newline === -1 ? normalized : normalized.slice(0, newline)).trim();
  if (!title) throw new Fail("empty_title");
  const body = newline === -1 ? "" : normalized.slice(newline + 1).replace(/^\n+/, "");
  if (!body.trim()) throw new Fail("empty_body");
  return { title, body };
}

async function commentMode() {
  const issueNumber = parseInt(process.argv[3], 10);
  if (!issueNumber || issueNumber <= 0 || process.argv[4] !== "--stdin" || process.argv.length > 5) {
    throw new Fail("usage:--comment <issue-number> --stdin");
  }

  const env = loadEnv();
  const body = await Bun.stdin.text();
  if (!body.trim()) throw new Fail("empty_body");

  const token = await getInstallToken(env);
  const { owner, repo } = env;

  const comment = await ghRequest(
    "POST",
    `/repos/${owner}/${repo}/issues/${issueNumber}/comments`,
    `Bearer ${token}`,
    { body }
  );

  print({ url: requireUrl(comment) });
}

function buildLabels(extra: string[] = []): string[] {
  return [...new Set(["hermit-filed", ...extra])];
}

// --- classify: pure derivation helpers (proposal-backed issues only) ---

// Conventional-Commits type from proposal category.
function deriveType(category: string): string {
  switch (category) {
    case "bug":
      return "fix";
    case "infrastructure":
    case "investigation":
      return "chore";
    default:
      return "feat"; // improvement/capability/routine/constraint/unknown
  }
}

// Strip the fleet-wide `hermitd-` prefix from a slug.
function stripSlug(slug: string): string {
  return slug.replace(/^hermitd-/, "");
}

// Resolve a single scope token from raw (pre-translation) text, or null.
// slugSet is the keys of `_hermit_versions`. Returns the stripped scope.
function resolveScope(rawText: string, slugSet: string[]): string | null {
  const matched = new Set<string>();
  for (const slug of slugSet) {
    const esc = slug.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const wholeWord = new RegExp(`(?<![\\w-])${esc}(?![\\w-])`);
    const pathRef = new RegExp(`plugins/${esc}/`);
    if (wholeWord.test(rawText) || pathRef.test(rawText)) matched.add(slug);
  }
  if (matched.size === 1) return stripSlug([...matched][0]);
  if (matched.size > 1) return null; // ambiguous: signal present but unresolved — stop
  const fleet = slugSet.filter((s) => /^hermitd-.+$/.test(s) && s !== "hermitd");
  if (fleet.length === 1) return stripSlug(fleet[0]);
  return null;
}

// Type label from category, plus the scope token as an extra label when present.
// `hermit-filed` is added later by buildLabels — not included here.
function deriveLabels(category: string, scope: string | null): string[] {
  const typeLabel =
    category === "bug"
      ? "bug"
      : category === "infrastructure" || category === "investigation"
        ? "chore"
        : "enhancement";
  return scope ? [typeLabel, scope] : [typeLabel];
}

function buildTitleLine(type: string, scope: string | null, title: string): string {
  return scope ? `${type}(${scope}): ${title}` : `${type}: ${title}`;
}

// Walk up from cwd to the nearest `.hermit/config.json` and return
// the keys of `_hermit_versions` (the recognized slug set). Empty if unreadable.
function readSlugSet(): string[] {
  let dir = process.cwd();
  while (true) {
    try {
      const cfg = JSON.parse(readFileSync(path.join(dir, ".hermit", "config.json"), "utf8"));
      const versions = cfg._hermit_versions;
      return versions && typeof versions === "object" ? Object.keys(versions) : [];
    } catch {}
    const parent = path.dirname(dir);
    if (parent === dir) return [];
    dir = parent;
  }
}

function classifyMode() {
  const category = process.argv[3];
  const titleFile = process.argv[4];
  const bodyFile = process.argv[5];
  if (!category || !titleFile || !bodyFile) throw new Fail("usage:classify <category> <title-file> <body-file>");

  const { title, body } = readTitleAndBody(titleFile, bodyFile);

  const type = deriveType(category);
  const scope = resolveScope(`${title}\n${body}`, readSlugSet());
  const labels = deriveLabels(category, scope);
  const title_line = buildTitleLine(type, scope, title);

  print({ type, scope, labels, title_line });
}

function readTitleAndBody(titleFile: string, bodyFile: string): { title: string; body: string } {
  const title = readFileSync(titleFile, "utf8").trim();
  const body = readFileSync(bodyFile, "utf8");
  if (!title) throw new Fail(`empty_title:${titleFile}`);
  return { title, body };
}

async function main() {
  if (process.argv[2] === "--check") {
    await checkMode();
    return;
  }

  if (process.argv[2] === "--comment") {
    await commentMode();
    return;
  }

  if (process.argv[2] === "--templates") {
    await templatesMode();
    return;
  }

  if (process.argv[2] === "classify") {
    classifyMode();
    return;
  }

  // Filing is named and reads stdin directly so the full text travels in the
  // Bash heredoc (visible to the auto-mode classifier) and a read mode is never
  // one typo away from a publish.
  if (process.argv[2] !== "--publish" || process.argv[3] !== "--stdin") {
    throw new Fail("usage:--publish --stdin [label...]");
  }

  const extraLabels = process.argv.slice(4);
  const env = loadEnv();
  const { title, body: issueBody } = parsePublishStdin(await Bun.stdin.text());

  const token = await getInstallToken(env);
  const { owner, repo } = env;

  const issue = await ghRequest(
    "POST",
    `/repos/${owner}/${repo}/issues`,
    `Bearer ${token}`,
    { title, body: issueBody, labels: buildLabels(extraLabels) }
  );

  print({ url: requireUrl(issue) });
}

export { buildLabels, summarizeForm, requireUrl, parsePublishStdin, deriveType, resolveScope, deriveLabels, buildTitleLine };

if (import.meta.main) {
  main().catch((err: any) => {
    print({ error: err instanceof Fail ? err.message : `failed:${err.message}` });
    process.exit(1);
  });
}
