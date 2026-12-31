#!/usr/bin/env node

/**
 * Brilliant Directories MCP Server (npm package — stdio transport)
 *
 * Exposes all BD API v2 endpoints as MCP tools. Reads the OpenAPI spec and
 * auto-generates tool definitions. Runs as a child process launched by the
 * user's MCP-capable AI client (Claude Desktop / Cursor / Claude Code).
 *
 * Usage:
 *   brilliant-directories-mcp --api-key YOUR_KEY --url https://your-site.com
 *
 * Or via env vars:
 *   BD_API_KEY=YOUR_KEY BD_SITE_URL=https://your-site.com brilliant-directories-mcp
 *   (BD_API_URL is accepted as a legacy alias for BD_SITE_URL.)
 *
 * =============================================================================
 * DESIGN DECISION — env var name compatibility (intentional, do NOT remove)
 * =============================================================================
 *
 * The site-URL env var has TWO accepted names that both resolve to the same
 * config slot:
 *
 *   BD_SITE_URL  (canonical — clearer customer-facing intent: "your BD site URL")
 *   BD_API_URL   (legacy alias — supported indefinitely so older customer
 *                 configs continue to work after the v6.41.87 rename)
 *
 * Precedence: `BD_SITE_URL` wins when both are set. README leads with
 * `BD_SITE_URL` for new customers; `.mcp.json` (the Claude Code Plugin
 * install manifest) substitutes `${BD_SITE_URL}` for the same reason.
 *
 * BD_API_URL is intentionally NOT deprecated and NOT removed — it ships in
 * existing customer configs (npx wizard wrote it, Cursor Directory installs
 * wrote it, Claude Desktop docs printed it). Removing the alias would
 * silently break working installs. Going-forward strategy: lead with
 * BD_SITE_URL in all docs and new tooling; accept both forever in code.
 *
 * Reference: bd-cursor-config/brilliant-directories-mcp-VISION.md §
 * "Env var compatibility — BD_SITE_URL canonical, BD_API_URL legacy alias"
 *
 * =============================================================================
 * MAINTENANCE HYGIENE — hardcoded constants that mirror the OpenAPI spec
 * =============================================================================
 *
 * This file contains hardcoded constants that must stay in sync with the
 * OpenAPI spec at `mcp/openapi/bd-api.json`. The Worker (`src/index.ts` in
 * `bd-cursor-config/brilliant-directories-mcp-hosted/`) has the same
 * constants. When the spec gains a new field, adds/removes a tool, or renames
 * an operation, these mirrors can silently drift — runtime behavior goes
 * wrong quietly (lean shapers strip a real field, write-echo loses a value,
 * etc.) rather than throwing.
 *
 * Detection: `node scripts/schema-drift-check.js` (runs in ~1 second; exits
 * 0 clean / 1 drift / 2 script error). See `feedback_publish_protocol.md`
 * Step 0 — mandatory pre-publish check.
 *
 * Drift-risk tiers (same tiers documented in the Worker header):
 *
 *   🔴 HIGH risk — BD adds fields routinely; silent-drop on miss.
 *     - WRITE_KEEP_SETS — write-echo keep-lists; a missing field means the
 *       echoed response drops it even though the write succeeded.
 *
 *   🟡 MEDIUM risk — spec additions to resource families change lean-default
 *     shape; customers' include_* opt-ins depend on these lists being
 *     complete.
 *     - USER_LEAN_ALWAYS_STRIP, USER_LEAN_SEO_BUNDLE, USER_LEAN_INCLUDE_FLAGS
 *     - POST_LEAN_ALWAYS_STRIP, POST_LEAN_SEO_BUNDLE, POST_LEAN_INCLUDE_FLAGS,
 *       POST_TYPE_SUMMARY_PROMOTE
 *     - CATEGORY_SCHEMA_BUNDLE, CATEGORY_LEAN_INCLUDE_FLAGS
 *     - POST_TYPE_LEAN_ALWAYS_STRIP, POST_TYPE_CODE_BUNDLE,
 *       POST_TYPE_REVIEW_NOTIFICATIONS, POST_TYPE_LEAN_INCLUDE_FLAGS
 *     - WEB_PAGE_CODE_BUNDLE, WEB_PAGE_LEAN_INCLUDE_FLAGS
 *     - PLAN_ALWAYS_KEEP, PLAN_CONFIG_FIELDS, PLAN_DISPLAY_FLAG_FIELDS,
 *       PLAN_LEAN_INCLUDE_FLAGS
 *     - SLOTS_WITH_DEFAULTS (inside getBrandKit handler) — 20 custom_N slots
 *       + default values; a fourth hidden mirror the drift-check script does
 *       NOT currently validate. If BD adds a new custom_N slot for a brand
 *       color or font, getBrandKit silently won't expose it until this map
 *       is updated. Known gap; no automated check today.
 *
 *   🟢 LOW risk — rarely changes; guards against accidents.
 *     - HIDDEN_TOOLS — tools deliberately NOT surfaced to agents (currently
 *       only `createUserMeta`, hidden because it expects a raw custom_N slot
 *       and agents can't safely pick one). Expansion policy: if another tool
 *       needs hiding, add it here AND update drift-check's mirror (which
 *       counts hidden entries), AND bump `mcp/README.md` + `SKILL.md` if
 *       the hidden surface is agent-visible anywhere. Keep CHANGELOG entry
 *       brief: "HIDDEN_TOOLS += toolX (reason)".
 *     - PACKAGE_VERSION — tracks package.json; never drifts if released
 *       through the publish protocol.
 *
 * POST_READ_EXCLUSIONS lives ONLY in `scripts/schema-drift-check.js` (not
 * in this file). The drift check uses it to skip metadata/photo sub-record
 * ops that don't benefit from applyPostLean. Named here for completeness.
 *
 * When drift is found, fix in THREE files then re-run the drift check:
 *   1. This file (`bd-cursor-config/brilliant-directories-mcp/mcp/index.js`)
 *   2. `bd-cursor-config/brilliant-directories-mcp-hosted/src/index.ts` (Worker)
 *   3. `bd-cursor-config/brilliant-directories-mcp/scripts/schema-drift-check.js` (script's own baseline)
 *
 * Note: EAV routing for `updateWebPage` lives on BOTH transports (npm + Worker).
 * When BD gains a new hero/EAV field on `list_seo`, add it to `EAV_ROUTES`
 * in both `mcp/index.js` and the Worker's `src/index.ts` + the drift script.
 * =============================================================================
 */

const { Server } = require("@modelcontextprotocol/sdk/server/index.js");
const { StdioServerTransport } = require("@modelcontextprotocol/sdk/server/stdio.js");
const {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  McpError,
  ErrorCode,
} = require("@modelcontextprotocol/sdk/types.js");
const { getParseErrorMessage } = require("@modelcontextprotocol/sdk/server/zod-compat.js");
const { z } = require("zod");
const { jsonSchemaToZodShape, acceptsUnknownParams, strictParams, resolveListPage, emptyPageError, wholeList, restOfList, cutPage } = require("./input-validation.js");
const fs = require("fs");
const os = require("os");
const path = require("path");
const https = require("https");
const http = require("http");
const readline = require("readline");
const { URL } = require("url");

// Read package version once at startup (keeps User-Agent + server init in sync
// with package.json). If package.json is somehow unreadable (malformed tarball,
// filesystem permission issue), fall back to the literal string "unknown".
// This is deliberate — hard-failing at startup would be worse (the MCP server
// can still serve all tools without a valid version string). The "unknown"
// value shows up in the User-Agent sent to BD and in the serverInfo echoed
// on initialize; BD treats both as informational only. If you see "unknown"
// in logs, check the npm tarball's package.json is intact.
const PACKAGE_VERSION = (() => {
  try {
    return require("./package.json").version;
  } catch {
    return "unknown";
  }
})();

// Load the MCP instructions block from the shared file. Single source of
// truth: the same file is fetched by the Cloudflare Worker at runtime, so any
// polish to agent directives ships to BOTH transports on the next deploy.
// If the file is missing (developer checkout without the openapi/ subtree,
// or a malformed npm tarball), fall back to empty string — this npm package
// still functions, agents just lose the cross-cutting directives block in
// the initialize response. Tool definitions still work normally.
const INSTRUCTIONS = (() => {
  try {
    return fs.readFileSync(
      path.join(__dirname, "openapi", "mcp-instructions.md"),
      "utf8"
    );
  } catch {
    return "";
  }
})();

// Track in-flight HTTP requests so SIGTERM/SIGINT can drain cleanly.
// Thread-safety note: this is a plain Set mutated from the single Node.js
// event loop. No locking needed because this package runs as a stdio child
// process on the user's machine — single-threaded by design. If someone
// ever wraps this in `worker_threads` to serve multiple MCP clients from
// one process, replace with a concurrent structure (or accept the race in
// the drain count; the destroy loop still works).
const IN_FLIGHT_REQUESTS = new Set();

// ---------------------------------------------------------------------------
// URL helpers
// ---------------------------------------------------------------------------

// Trim + strip trailing slashes. Customer ticket #578506: trailing-slash on
// the env var (`https://site.com/`) was bypassing the strip in setup mode,
// breaking URL composition downstream. Single source of truth used by
// parseArgs, the setup wizard, and the request boundary in makeRequest.
// Whatever protocol the user supplied (`http://`, `https://`, or none) is
// respected as-is; this helper does not coerce.
function normalizeUrl(input) {
  return (input || "").trim().replace(/\/+$/, "");
}

// MIRROR: parseImageHeader must be byte-identical between Worker (src/index.ts)
// and npm (mcp/index.js). Supports JPG/JPEG + PNG only.
function parseImageHeader(buf) {
  // PNG: 89 50 4E 47, IHDR width uint32 BE at byte 16, height at byte 20
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4E && buf[3] === 0x47) {
    if (buf.length < 24) throw new Error("PNG header truncated");
    const dv = new DataView(buf.buffer, buf.byteOffset);
    return { width: dv.getUint32(16), height: dv.getUint32(20), format: "png" };
  }
  // JPEG: FF D8 FF — scan for SOF marker
  if (buf[0] === 0xFF && buf[1] === 0xD8 && buf[2] === 0xFF) {
    let i = 2;
    while (i < buf.length - 9) {
      if (buf[i] !== 0xFF) { i++; continue; }
      const marker = buf[i + 1];
      // Standalone markers (no length field): D0-D9 (RST/SOI/EOI), 01 (TEM), FF (padding)
      if ((marker >= 0xD0 && marker <= 0xD9) || marker === 0x01 || marker === 0xFF) {
        i += 2;
        continue;
      }
      // SOF markers: C0-CF except C4 (DHT), C8 (JPG), CC (DAC)
      if (marker >= 0xC0 && marker <= 0xCF && marker !== 0xC4 && marker !== 0xC8 && marker !== 0xCC) {
        if (i + 9 > buf.length) throw new Error("JPEG SOF truncated");
        const dv = new DataView(buf.buffer, buf.byteOffset);
        return { height: dv.getUint16(i + 5), width: dv.getUint16(i + 7), format: "jpg" };
      }
      // Other markers: 2-byte length field at i+2 (BE), includes itself
      if (i + 4 > buf.length) throw new Error("JPEG segment truncated");
      const len = (buf[i + 2] << 8) | buf[i + 3];
      if (len < 2) throw new Error("JPEG bad segment length");
      i += 2 + len;
    }
    throw new Error("JPEG SOF marker not found in first 64KB");
  }
  throw new Error("unsupported image format (only jpg/png)");
}

// Tools that fetch an address an AI supplies reach only public hosts: no private, loopback, link-local or multicast address,
// checked on every DNS answer and on every redirect hop.
function netPrivateIp(ip) {
  let a = String(ip).toLowerCase().replace(/^\[|\]$/g, "");
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(a);
  if (mapped) a = mapped[1];
  const v4 = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(a);
  if (v4) {
    const [p, q] = [Number(v4[1]), Number(v4[2])];
    return p === 0 || p === 10 || p === 127 || p >= 224 || (p === 100 && q >= 64 && q <= 127) || (p === 169 && q === 254) || (p === 172 && q >= 16 && q <= 31) || (p === 192 && q === 168) || (p === 192 && q === 0 && Number(v4[3]) === 0) || (p === 198 && (q === 18 || q === 19));
  }
  if (a.includes(":")) return a === "::" || a === "::1" || /^f[cd]/.test(a) || /^fe[89ab]/.test(a) || /^ff/.test(a) || /^::ffff:/.test(a);
  return false;
}
async function netPublicUrl(raw) {
  let u;
  try { u = new URL(String(raw)); } catch { return "url must be a full http or https address"; }
  if (u.protocol !== "http:" && u.protocol !== "https:") return "url must be a full http or https address";
  const host = u.hostname.replace(/^\[|\]$/g, "");
  if (/^localhost$|\.localhost$|\.local$|\.internal$/i.test(host) || netPrivateIp(host)) return "url must be a public address: private, loopback and link-local hosts are not fetched";
  if (!/^[\d.]+$/.test(host) && !host.includes(":")) {
    let addrs = [];
    try { addrs = await require("dns").promises.lookup(host, { all: true }); } catch { return `could not resolve ${host}`; }
    if (!addrs.length || addrs.some((x) => netPrivateIp(x.address))) return "url must be a public address: private, loopback and link-local hosts are not fetched";
  }
  return null;
}
async function netFetchPublic(raw, opts) {
  let url = String(raw);
  for (let hop = 0; hop <= 5; hop++) {
    const bad = await netPublicUrl(url);
    if (bad) { const e = new Error(bad); e.netRefused = true; throw e; }
    const r = await bdFetch(url, Object.assign({}, opts, { redirect: "manual" }));
    const loc = r.status >= 300 && r.status < 400 ? r.headers.get("location") : null;
    if (!loc) return r;
    try { await r.body?.cancel(); } catch {}
    url = new URL(loc, url).toString();
  }
  throw new Error("too many redirects");
}

async function fetchImageDimensionsForUrl(url) {
  if (!url || typeof url !== "string") {
    return { status: "error", message: "url parameter required" };
  }
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 5000);
  try {
    const response = await netFetchPublic(url, {
      headers: { Range: "bytes=0-65535", "User-Agent": "brilliant-directories-mcp" },
      signal: ctl.signal,
    });
    if (!response.ok && response.status !== 206) {
      return { status: "error", message: `bad status code: ${response.status}` };
    }
    // Some CDNs (e.g. Pexels) ignore Range and stream the full body.
    // Read up to CAP, slicing the first chunk if oversized, then cancel.
    const CAP = 65536;
    if (!response.body) {
      return { status: "error", message: "empty response body" };
    }
    const reader = response.body.getReader();
    const chunks = [];
    let total = 0;
    while (total < CAP) {
      const { done, value } = await reader.read();
      if (done) break;
      const room = CAP - total;
      const piece = value.length > room ? value.subarray(0, room) : value;
      chunks.push(piece);
      total += piece.length;
    }
    try { await reader.cancel(); } catch {}
    if (total === 0) {
      return { status: "error", message: "empty response body" };
    }
    const buf = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      buf.set(chunk, offset);
      offset += chunk.length;
    }
    const { width, height, format } = parseImageHeader(buf);
    const aspect = width / height;
    const orientation = width > height ? "landscape" : width < height ? "portrait" : "square";
    return {
      status: "success",
      message: {
        width,
        height,
        format,
        aspect_ratio: Math.round(aspect * 1000) / 1000,
        orientation,
      },
    };
  } catch (err) {
    const message = err && err.name === "AbortError"
      ? "fetch timed out after 5000ms"
      : (err.message || String(err));
    return { status: "error", message };
  } finally {
    clearTimeout(timer);
  }
}

// Every top category the site has. Paginated: a site with more than one page of
// categories would otherwise look like it has none beyond the first, and a name
// already in use would be created a second time.
async function _allTopCategories(config) {
  const out = [];
  let page = null;
  for (let i = 0; i < 20; i++) {
    const q = { limit: 100 };
    if (page) q.page = page;
    const r = await makeRequest(config, "GET", "/api/v2/list_professions/get", q, null);
    const body = r && r.body;
    const rows = body && Array.isArray(body.message) ? body.message : [];
    out.push.apply(out, rows);
    page = body && body.next_page ? body.next_page : null;
    if (!page || rows.length === 0) break;
  }
  return out;
}

// Slugs already taken anywhere in the site URL namespace. A top category shares its
// URL space with web pages, sub categories, plans and member profiles, so a collision
// makes which record answers at that path undefined. Probed with one `in` query per
// table (slugs never contain commas), not one per candidate.
async function _takenSlugsFor(config, slugs) {
  const taken = {};
  if (!slugs.length) return taken;
  for (const t of SITE_NAMESPACE_TABLES) {
    try {
      const r = await makeRequest(config, "GET", "/api/v2/" + _tableEndpoint(t.table) + "/get", {
        property: t.field,
        property_value: slugs.join(","),
        property_operator: "in",
        limit: 100,
      }, null);
      const rows = r && r.body && Array.isArray(r.body.message) ? r.body.message : [];
      for (const row of rows) if (row && row[t.field]) taken[String(row[t.field]).toLowerCase()] = true;
    } catch { /* a probe outage must not block the build; suffixing still applies to what we did see */ }
  }
  return taken;
}

// Top categories are created directly (BD returns the new profession_id), then all of a
// group's sub-categories are created in ONE write through a temporary member — BD's only
// bulk path (services CSV auto-creates; `Sub=>SubSub` nests a third tier). The temp member
// is deleted afterwards; the categories survive.
// Never resolve a category by NAME mid-run: BD list reads don't see rows written moments
// earlier, so same-name calls in quick succession silently duplicate. Ids are read once, up
// front, and reused.
// Mirrored in the Worker — keep in step.
function aicSlugify(name) {
  // Fold diacritics first: stripping them outright turns "Cafés" into "caf-s".
  const ascii = String(name).normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60);
  if (ascii) return ascii;
  // A name with no Latin characters percent-encodes, which is what BD itself stores
  // for sub-category slugs — a shared generic fallback would collide across every name.
  // Built one character at a time: truncating the encoded string instead can cut a
  // multi-byte sequence in half and produce a slug the browser cannot decode.
  let enc = "";
  for (const ch of String(name).trim()) {
    const next = enc + encodeURIComponent(ch).toLowerCase();
    if (next.length > 120) break;
    enc = next;
  }
  return enc || "category";
}

async function buildCategoryTree(config, args) {
  const groups = args && Array.isArray(args.groups) ? args.groups : null;
  if (!groups || groups.length === 0) {
    return { status: "error", message: "groups is required and must be a non-empty array of { top_category, sub_categories }." };
  }
  // A run killed for exceeding the request budget never reaches the temp-member cleanup.
  if (groups.length > 25) {
    return { status: "error", message: `groups has ${groups.length} entries; 25 is the maximum per call. Send the first 25, wait for the response, then send the rest — top categories already created are matched by name and reused.` };
  }
  // Validate every name before the first write — a rejected call must leave nothing behind.
  const plan = [];
  for (const g of groups) {
    const top = g && typeof g === "object" ? String(g.top_category === undefined ? "" : g.top_category).trim() : "";
    if (!top) return { status: "error", message: 'every group must be an object with a non-empty top_category, e.g. { "top_category": "Surf Shops", "sub_categories": ["Surfboards"] }.' };
    // A CSV string is BD's own `services` convention, so models pass one; dropping it
    // would report success with the sub-categories silently missing.
    const rawField = g ? g.sub_categories : undefined;
    if (rawField !== undefined && rawField !== null && !Array.isArray(rawField) && typeof rawField !== "string") {
      return { status: "error", message: `sub_categories for "${top}" must be an array of names; received ${typeof rawField}. Nothing was created.` };
    }
    const raw = Array.isArray(rawField)
      ? rawField
      : (typeof rawField === "string" ? rawField.split(",") : []);
    const subs = [];
    for (const item of raw) {
      const s = String(item).trim();
      if (s === "") continue;
      // `services` is comma-separated: an embedded comma silently splits one name into two.
      if (Array.isArray(rawField) && s.indexOf(",") !== -1) {
        return { status: "error", message: 'sub-category "' + s + '" contains a comma, which BD treats as a separator between names. Replace the comma with a hyphen. To create the parts as separate categories instead, send each as its own sub_categories entry.' };
      }
      const parts = s.split("=>");
      if (parts.length > 2) {
        return { status: "error", message: 'sub-category "' + s + '" chains more than one "=>". BD nests exactly two levels here ("Sub=>SubSub"); send the deeper level as "SubSub=>Deeper" in a second call, after this one returns.' };
      }
      if (parts.some((x) => x.trim() === "")) {
        return { status: "error", message: 'sub-category "' + s + '" has an empty name on one side of "=>". Write it as "Sub=>SubSub".' };
      }
      subs.push(parts.map((x) => x.trim()).join("=>"));
    }
    const wantSlug = g && g.filename ? aicSlugify(g.filename) : "";
    plan.push({ top, subs, wantSlug });
  }

  // One read, up front: existing tops by name (case-insensitive, as BD matches) + taken slugs.
  const idByName = {};
  const takenSlugs = {};
  try {
    const rows = await _allTopCategories(config);
    for (const r of rows) {
      if (!r) continue;
      if (r.name) idByName[String(r.name).toLowerCase()] = r.profession_id;
      if (r.filename) takenSlugs[String(r.filename).toLowerCase()] = true;
    }
  } catch {
    return { status: "error", message: "Could not read the site's existing top categories; nothing was created. Retry." };
  }
  // Cross-namespace collision check for the tops we may have to create.
  // Probe the suffix variants too: a collision is resolved by appending -1..-3, and those
  // variants can themselves be taken by a web page, plan or member profile.
  const candidateSlugs = [];
  for (const step of plan) {
    if (idByName[step.top.toLowerCase()] !== undefined) continue;
    const base = step.wantSlug || aicSlugify(step.top);
    candidateSlugs.push(base, base + "-1", base + "-2", base + "-3");
  }
  if (candidateSlugs.length) {
    const foreign = await _takenSlugsFor(config, candidateSlugs);
    for (const k in foreign) takenSlugs[k] = true;
  }

  const results = [];
  for (const step of plan) {
    const key = step.top.toLowerCase();
    if (idByName[key] !== undefined) {
      results.push({ top_category: step.top, profession_id: idByName[key], sub_categories: step.subs, top_status: "existing" });
      continue;
    }
    let slug = step.wantSlug || aicSlugify(step.top);
    if (takenSlugs[slug]) {
      let n = 1;
      while (n <= 3 && takenSlugs[slug + "-" + n]) n++;
      if (n > 3) {
        results.push({ top_category: step.top, sub_categories: step.subs, top_status: "error", message: `the URL slug "${slug}" and its -1, -2 and -3 variants are all in use elsewhere on this site. Give this category a more distinct name, or pass a filename for it.` });
        continue;
      }
      slug = slug + "-" + n;
    }
    const resp = await makeRequest(config, "POST", "/api/v2/list_professions/create", null, { name: step.top, filename: slug });
    const id = resp && resp.body && resp.body.message ? resp.body.message.profession_id : null;
    if (!id) {
      results.push({ top_category: step.top, sub_categories: step.subs, top_status: "error", message: resp && resp.body ? String(resp.body.message) : "top category create failed" });
      continue;
    }
    idByName[key] = id;
    takenSlugs[slug] = true;
    results.push({ top_category: step.top, profession_id: id, sub_categories: step.subs, top_status: "created" });
  }

  const needSubs = results.filter((r) => r.profession_id !== undefined && r.sub_categories.length > 0);
  let cleanup = "";
  if (needSubs.length > 0) {
    let planId = args.subscription_id;
    if (!planId) {
      const plans = await makeRequest(config, "GET", "/api/v2/subscription_types/get", { limit: 1 }, null);
      const rows = plans && plans.body && Array.isArray(plans.body.message) ? plans.body.message : [];
      planId = rows.length && rows[0] ? rows[0].subscription_id : null;
    }
    if (!planId) {
      for (const r of needSubs) { r.sub_status = "error"; r.message = "no membership plan available for the temporary member; pass subscription_id"; }
    } else {
      const stamp = Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
      let muleId = null;
      try {
        // active=1 is BD's "Not Active" — the temp member is never publicly visible.
        const mk = await makeRequest(config, "POST", "/api/v2/user/create", null, {
          email: "mcp-taxonomy-" + stamp + "@example.invalid",
          password: "Tx" + stamp + "!9z",
          subscription_id: planId,
          first_name: "Taxonomy",
          last_name: "Builder",
          active: 1,
        });
        muleId = mk && mk.body && mk.body.message ? mk.body.message.user_id : null;
        if (!muleId) {
          for (const r of needSubs) { r.sub_status = "error"; r.message = "could not create the temporary member used to add sub-categories"; }
        } else {
          for (const r of needSubs) {
            const up = await makeRequest(config, "PUT", "/api/v2/user/update", null, {
              user_id: muleId,
              profession_id: r.profession_id,
              services: r.sub_categories.join(","),
              create_new_categories: 1,
            });
            const ok = !!(up && up.body && up.body.status === "success");
            r.sub_status = ok ? "created" : "error";
            if (!ok) r.message = up && up.body ? String(up.body.message) : "sub-category write failed";
          }
        }
      } finally {
        if (muleId !== null) {
          let removed = false;
          try {
            const del = await makeRequest(config, "DELETE", "/api/v2/user/delete", null, { user_id: muleId });
            removed = !!(del && del.body && del.body.status === "success");
          } catch { removed = false; }
          // A surviving temp member is the only artifact this can leave — never swallow it.
          cleanup = removed ? "temporary member deleted" : "TEMPORARY MEMBER NOT DELETED (user_id=" + muleId + ") — remove it with deleteUser; the categories are unaffected.";
        }
      }
    }
  }

  const failed = results.filter((r) => r.top_status === "error" || r.sub_status === "error");
  return {
    status: failed.length === 0 ? "success" : "error",
    message: {
      groups_requested: plan.length,
      groups_completed: results.length - failed.length,
      sub_categories_created: results.reduce((n, r) => n + (r.sub_status === "created" ? r.sub_categories.length : 0), 0),
      temp_member: cleanup || (needSubs.length ? "no temporary member was created" : "not needed (no sub-categories requested)"),
      groups: results.map((r) => ({
        top_category: r.top_category,
        profession_id: r.profession_id,
        top_status: r.top_status,
        sub_categories: r.sub_categories,
        sub_status: r.sub_categories.length ? (r.sub_status || "not attempted") : "none requested",
        message: r.message,
      })),
    },
  };
}

// ---------------------------------------------------------------------------
// Synthetic tool: updatePageCss — edits individual CSS rules in a page's
// `content_css` by selector. BD's API only takes the whole field, so the tool
// reads it, changes the named rules by character offset, and writes it back;
// every other character is sent back exactly as it was read.
// Mirrored in Worker `src/index.ts` (pcss* functions). Keep in sync.
// ---------------------------------------------------------------------------
const PCSS_MAX_RULES = 40;
const PCSS_MAX_SELECTOR = 600;
const PCSS_NOTES = [
  "This CSS loads on that page only. CSS for a custom section or your copy of a BD widget belongs in that widget's CSS field.",
  "Target a homepage section by its own class, never by .homepage-section-<number>: the number changes when sections are reordered.",
];
const _pcssQueues = new Map();

// Matching form of a selector or an at-rule prelude. Case is kept: class names are case-sensitive.
function pcssNorm(s, isAt) {
  let v = String(s).replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\s+/g, " ").replace(/\s*([>+~,])\s*/g, "$1").trim();
  if (isAt) v = v.replace(/\(\s+/g, "(").replace(/\s+\)/g, ")").replace(/\s*:\s*/g, ":").replace(/^(@[\w-]+)\s*\(/, "$1 (");
  return v;
}

// One pass over the field. Returns { rules, groups } with character offsets, or { error, pos }.
// A rule inside @media/@supports carries that prelude in `at`. @font-face, @page and
// @keyframes blocks are skipped whole. A rule whose body holds a nested `{` is flagged.
function pcssScan(css) {
  const rules = [];
  const groups = [];
  const stack = [];
  const n = css.length;
  let i = 0;
  let segStart = 0;
  while (i < n) {
    const c = css[i];
    if (c === "/" && css[i + 1] === "*") {
      const e = css.indexOf("*/", i + 2);
      if (e < 0) return { error: "unclosed comment", pos: i };
      i = e + 2;
      continue;
    }
    if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < n && css[j] !== c) {
        if (css[j] === "\\") j++;
        j++;
      }
      if (j >= n) return { error: "unclosed string", pos: i };
      i = j + 1;
      continue;
    }
    if (c === "{") {
      const top = stack[stack.length - 1];
      const prelude = css.slice(segStart, i);
      const lead = prelude.length - prelude.replace(/^(\s|\/\*[\s\S]*?\*\/)+/, "").length;
      const p = pcssNorm(prelude, false);
      if (top && (top.kind === "rule" || top.kind === "opaque" || top.kind === "inner")) {
        if (top.kind === "rule") top.nested = true;
        stack.push({ kind: "inner" });
      } else if (p.charAt(0) === "@") {
        if (/^@(font-face|page|(-[a-z]+-)?keyframes)\b/i.test(p)) {
          stack.push({ kind: "opaque" });
        } else {
          const own = pcssNorm(prelude, true);
          const chain = stack.filter((s) => s.kind === "group").map((s) => s.at).concat(own).join(" ");
          const g = { kind: "group", at: own, chain, preStart: segStart + lead, bodyStart: i + 1, bodyEnd: -1, end: -1 };
          g.index = groups.push(g) - 1;
          stack.push(g);
        }
      } else {
        stack.push({ kind: "rule", sel: p, selStart: segStart + lead, bodyStart: i + 1, nested: false });
      }
      i++;
      segStart = i;
      continue;
    }
    if (c === "}") {
      const top = stack.pop();
      if (!top) return { error: "unexpected }", pos: i };
      if (top.kind === "rule") {
        const parents = stack.filter((s) => s.kind === "group");
        rules.push({
          at: parents.map((s) => s.at).join(" "),
          group: parents.length ? parents[parents.length - 1].index : -1,
          sel: top.sel,
          selStart: top.selStart,
          bodyStart: top.bodyStart,
          bodyEnd: i,
          end: i + 1,
          nested: top.nested,
        });
      } else if (top.kind === "group") {
        top.bodyEnd = i;
        top.end = i + 1;
      }
      i++;
      segStart = i;
      continue;
    }
    if (c === ";" && (stack.length === 0 || stack[stack.length - 1].kind === "group")) segStart = i + 1;
    i++;
  }
  if (stack.length) return { error: "unclosed {", pos: n };
  return { rules, groups };
}

// Declarations as a list, split on `;` outside quotes and parentheses. Comments are dropped.
function pcssDecls(body) {
  const src = String(body).replace(/\/\*[\s\S]*?\*\//g, " ");
  const out = [];
  let cur = "";
  let depth = 0;
  let q = "";
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (q) {
      cur += c;
      if (c === "\\") { cur += src[i + 1] || ""; i++; }
      else if (c === q) q = "";
      continue;
    }
    if (c === '"' || c === "'") { q = c; cur += c; continue; }
    if (c === "(") depth++;
    if (c === ")" && depth > 0) depth--;
    if (c === ";" && depth === 0) { out.push(cur); cur = ""; continue; }
    cur += c;
  }
  out.push(cur);
  return out.map((d) => d.replace(/\s+/g, " ").trim()).filter((d) => d !== "");
}

function pcssQuotesBalanced(s) {
  let q = "";
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) {
      if (c === "\\") i++;
      else if (c === q) q = "";
    } else if (c === '"' || c === "'") q = c;
  }
  return q === "";
}

// `content: bi(NAME)` in a rule: the Bootstrap Icons 1.13.1 glyph from the map's icon list, with its font.
function pcssBi(css) {
  if (!/\bbi\(/i.test(css)) return { css };
  let icons = {};
  try { icons = (dsLoad().m.blocks.find((x) => x.id === "hero.search_box").recipe || {}).icons || {}; } catch { icons = {}; }
  let bad = null;
  const out = css.replace(/\bbi\(\s*["']?(?:bi-)?([a-z0-9-]+)["']?\s*\)/gi, (m, n) => {
    const h = icons[n.toLowerCase()];
    if (!h) { bad = bad || n; return m; }
    return `"\\${h}"`;
  });
  if (bad) return { refused: `bi(${String(bad).slice(0, 40)}) is not a Bootstrap Icons 1.13.1 name. Use the name from <i class="bi bi-NAME">.` };
  const rest = out.split(";").map((d) => d.trim()).filter((d) => d && !/^font-family\s*:/i.test(d));
  return { css: rest.concat('font-family: "bootstrap-icons" !important').join("; ") + ";" };
}
// True when a selector part ends on a <select> in the hero, also through :is(select…) or :where(select…); other parenthesised arguments such as :has(...) do not count.
function pcssHeroSelect(p) {
  let q = String(p);
  for (let i = 0; i < 3; i++) q = q.replace(/:(?:is|where|matches|-webkit-any)\(([^()]*)\)/gi, (m, g) => (g.split(",").some((a) => /^\s*select(?![\w-])[^\s>+~]*\s*$/i.test(a)) ? "select" : m)).replace(/\([^()]*\)/g, "");
  return p.includes("#first_container") && !/::?(before|after)/i.test(q) && /(^|[\s>+~])select(?![\w-])[^\s>+~]*$/i.test(q.trim());
}
// The search recipe spaces the hero search bar, its columns and the button and sizes them (values inset, height, title_gap);
// a hand rule on that spacing wins at one width and leaves the others uneven. Returns the properties such a rule sets, or null.
// Corners and the button's own width (padding-left/right, min-width) stay free for a hand rule.
const PCSS_HERO_GEO = /^(?:padding|margin|height|min-height|max-height|line-height|align-items|align-self)(?:-[a-z-]+)?$/i;
function pcssHeroGeometry(selector, css) {
  const props = Array.from(new Set(pcssDecls(css).map((d) => d.slice(0, d.indexOf(":")).trim().toLowerCase()).filter((p) => PCSS_HERO_GEO.test(p))));
  if (!props.length) return null;
  const out = new Set();
  for (const part of pcssSplitCommas(selector)) {
    if (!part.includes("form:has(.btn_home_search)")) continue;
    const fieldPart = /^(?:input|select|textarea)(?![\w-])|(?:input|select)\.form-control|\.select2-choice|\.dropdown-toggle/.test(part.split(/\s|>/).pop() || "") ||/:is\([^()]*(?:\.form-control|\.select2-choice|\.dropdown-toggle)[^()]*\)[^\s>+~]*$/.test(part.trim());
    let q = part;
    for (let i = 0; i < 5; i++) q = q.replace(/\([^()]*\)/g, "");
    q = q.replace(/\s*([>+~])\s*/g, "$1").trim();
    if (q.includes("::")) continue;
    const last = q.split(/[\s>+~]/).pop();
    if (fieldPart) props.filter((p) => /^(?:height|min-height|max-height|line-height)$/.test(p)).forEach((p) => out.add(p));
    else if (/\.btn_home_search(?![\w-])/.test(last)) props.filter((p) => !/^padding-(?:left|right|inline(?:-start|-end)?)$/.test(p)).forEach((p) => out.add(p));
    else if (/^(?:form|\.row|\.form-group)(?![\w-])/.test(last) || /form:has[^\s>+~]*(?:>\.row[^\s>+~]*)?>[^\s>+~]+$/.test(q)) props.forEach((p) => out.add(p));
  }
  return out.size ? Array.from(out) : null;
}
// A stacked bar (under 992px, or the vertical layout) with a corner over 28px turns into an oval; the recipe caps it there.
function pcssHeroBarCorner(selector, css, media) {
  const m = /min-width\s*:\s*(\d+)px/i.exec(media || "");
  if (m && Number(m[1]) >= 992) return false;
  const big = pcssDecls(css).some((d) => /^border(?:-[a-z]+)*-radius\s*:/i.test(d) && Array.from(d.matchAll(/(\d*\.?\d+)(px|%|r?em|v[wh])/gi)).some((x) => (x[2] === "px" ? Number(x[1]) > 28 : /em$/i.test(x[2]) ? Number(x[1]) > 1.75 : Number(x[1]) > 0)));
  if (!big) return false;
  return pcssSplitCommas(selector).some((part) => {
    if (!part.includes("form:has(.btn_home_search)")) return false;
    let q = part;
    for (let i = 0; i < 5; i++) q = q.replace(/\([^()]*\)/g, "");
    return /^(?:form|\.row)(?![\w-])/.test(q.replace(/\s*([>+~])\s*/g, "$1").trim().split(/[\s>+~]/).pop());
  });
}
// The last compound of each selector part that names the hero search form, its .row, or a direct child of either.
function pcssHeroParts(selector) {
  return pcssSplitCommas(selector).filter((p) => p.includes("form:has(.btn_home_search)")).map((p) => {
    let q = p;
    for (let i = 0; i < 5; i++) q = q.replace(/\([^()]*\)/g, "");
    q = q.replace(/\s*([>+~])\s*/g, "$1").trim();
    const bar = /^(?:form|\.row)(?![\w-])/.test(q.split(/[\s>+~]/).pop());
    const child = !bar && /form:has[^\s>+~]*(?:>\.row[^\s>+~]*)?>[^\s>+~]+$/.test(q);
    return { bar, child };
  });
}
// A rule that makes the bar wrap into rows (grid, flex-wrap or full-width children): the recipe still draws a one-row oval.
function pcssHeroBarLayout(selector, decls) {
  const props = decls.map((d) => d.split(":")[0].trim().toLowerCase());
  const val = (p) => (decls.find((d) => d.split(":")[0].trim().toLowerCase() === p) || "").toLowerCase();
  return pcssHeroParts(selector).some(({ bar, child }) =>
    (bar && (props.some((p) => /^(?:grid(?:-[a-z-]+)?|flex-direction|flex-flow)$/.test(p)) || /grid/.test(val("display")) || /(?<!no)wrap/.test(val("flex-wrap")))) ||
    (child && props.some((p) => /^(?:grid-(?:column|row|area)|order)$/.test(p) || ((p === "flex" || p === "flex-basis" || p === "width") && /100%/.test(val(p))))));
}
// A hand rule that sets how the hero search parts flow into rows: wrap or grid on the bar, a part's size or place in its row.
// A recipe call that names joined or button_below takes these out, so the rows on the page are the ones the call asked for.
function pcssHeroRowFlow(selector, decls) {
  const props = decls.map((d) => d.split(":")[0].trim().toLowerCase());
  const display = (decls.find((d) => d.split(":")[0].trim().toLowerCase() === "display") || "").toLowerCase();
  return pcssHeroParts(selector).some(({ bar, child }) =>
    (bar && (props.some((p) => /^(?:grid(?:-[a-z-]+)?|flex-wrap|flex-direction|flex-flow)$/.test(p)) || /grid/.test(display))) ||
    (child && props.some((p) => /^(?:flex|flex-basis|flex-grow|flex-shrink|width|max-width|min-width|order|grid-(?:column|row|area))$/.test(p))));
}
// A line drawn by hand between hero search parts: a side border or a gradient on a part, or a thin ::before/::after on one.
// The recipe's dividers draw one only between fields that share a row, never before the button; a hand line lands there too.
function pcssHeroDivider(selector, decls) {
  const has = (re) => decls.some((d) => re.test(d.trim()));
  const side = has(/^border-(?:left|right|inline-start|inline-end)(?:-width|-style)?\s*:(?!\s*(?:0(?:px)?|none)\s*(?:!important)?\s*$)/i);
  const grad = has(/^background(?:-image)?\s*:[^;]*linear-gradient/i);
  const thin = has(/^width\s*:\s*[12]px/i);
  return pcssSplitCommas(selector).some((part) => {
    if (!part.includes("form:has(.btn_home_search)")) return false;
    const pseudo = /::?(?:before|after)\s*$/i.test(part.trim());
    let q = part.replace(/::?(?:before|after)\s*$/i, "");
    for (let i = 0; i < 5; i++) q = q.replace(/\([^()]*\)/g, "");
    q = q.replace(/\s*([>+~])\s*/g, "$1").trim();
    const last = q.split(/[\s>+~]/).pop() || "";
    const onPart = (/form:has[^\s>+~]*(?:>\.row[^\s>+~]*)?>[^\s>+~]+(?:[+~][^\s>+~]+)*$/.test(q) && !/form:has[^\s>+~]*>\.row[^\s>+~]*$/.test(q)) ||/^(?:input|select)(?![\w-])|\.form-control|\.select2-choice|\.dropdown-toggle|\.btn_home_search/.test(last);
    return onPart && (pseudo ? side || thin : side || grad);
  });
}
// The recipe rounds the bar, its fields and the button from one radius value, each fitting inside the one around it, at
// every width: a hand corner on any of them breaks that fit.
function pcssHeroCorner(selector, decls, media) {
  if (!decls.some((d) => /^border(?:-[a-z]+)*-radius\s*:/i.test(d))) return false;
  return pcssSplitCommas(selector).some((part) => {
    if (!part.includes("form:has(.btn_home_search)")) return false;
    if (/:is\([^()]*(?:\.form-control|\.select2-choice|\.dropdown-toggle)[^()]*\)[^\s>+~]*$/.test(part.trim())) return true;
    let q = part;
    for (let i = 0; i < 5; i++) q = q.replace(/\([^()]*\)/g, "");
    const last = q.replace(/\s*([>+~])\s*/g, "$1").trim().split(/[\s>+~]/).pop();
    return /^(?:form|\.row)(?![\w-])|\.btn_home_search(?![\w-])|^(?:input|select|textarea)(?![\w-])|\.form-control|\.select2-choice|\.dropdown-toggle/.test(last);
  });
}
// Under 992px the recipe sizes the stacked button as calc(100% - 16px) with an 8px margin: a hand width on the button
// that reaches there pushes it past the bar's edge.
function pcssHeroBtnWidth(selector, decls, media) {
  const m = /min-width\s*:\s*(\d+)px/i.exec(media || "");
  if (m && Number(m[1]) >= 992) return false;
  if (!decls.some((d) => d.split(":")[0].trim().toLowerCase() === "width")) return false;
  return pcssSplitCommas(selector).some((part) => {
    if (!part.includes("form:has(.btn_home_search)")) return false;
    let q = part;
    for (let i = 0; i < 5; i++) q = q.replace(/\([^()]*\)/g, "");
    return /\.btn_home_search(?![\w-])/.test(q.replace(/\s*([>+~])\s*/g, "$1").trim().split(/[\s>+~]/).pop());
  });
}
// A rule that sets hero search fields side by side (grid columns on the bar, or a field narrower than the row) and reaches
// phones: under 768px the recipe stacks every field and the button full width.
function pcssHeroPhoneCols(selector, decls, media) {
  const m = /min-width\s*:\s*(\d+)px/i.exec(media || "");
  if (m && Number(m[1]) >= 768) return false;
  const val = (p) => (decls.find((d) => d.split(":")[0].trim().toLowerCase() === p) || "").slice(p.length + 1).replace(/!important/i, "").trim().toLowerCase();
  const cols = val("grid-template-columns");
  const rep = /repeat\(\s*(\d+)/.exec(cols);
  let flat = cols;
  for (let i = 0; i < 5; i++) flat = flat.replace(/\([^()]*\)/g, "");
  const many = rep ? Number(rep[1]) > 1 : !/repeat\(\s*auto-/.test(cols) && flat.split(/\s+/).filter(Boolean).length > 1;
  const part = ["width", "flex-basis", "flex", "max-width"].some((p) => { const x = /(\d*\.?\d+)%/.exec(val(p)); return x && Number(x[1]) > 0 && Number(x[1]) < 100; });
  return pcssHeroParts(selector).some(({ bar, child }) => (bar && many) || (child && part));
}
// What a browser drops without a word: the whole rule for a bad selector, one declaration for a bad declaration.
function pcssBroken(selector, css) {
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(selector + css)) return "it holds an invisible control character (a form feed or the like, often a lost backslash in \\f…), which breaks the rule";
  const sel = selector.replace(/"[^"]*"|'[^']*'/g, "\"\"");
  let d = 0;
  for (const c of sel) { if (c === "(") d++; if (c === ")" && --d < 0) break; }
  if (d !== 0) return "its brackets ( ) do not pair up, so browsers drop the whole rule";
  const args = [];
  const re = /:(is|where|not|has)\(/gi;
  let m;
  while ((m = re.exec(sel))) {
    let k = m.index + m[0].length, depth = 1;
    while (k < sel.length && depth) { if (sel[k] === "(") depth++; else if (sel[k] === ")") depth--; k++; }
    args.push([m[1].toLowerCase(), sel.slice(m.index + m[0].length, k - 1)]);
  }
  if (args.some(([f, a]) => f === "has" && /:has\(/i.test(a))) return "it puts :has() inside :has(), which browsers do not allow, so they drop the whole rule";
  if (args.some(([, a]) => /::[\w-]|:(?:before|after|first-line|first-letter)(?![\w-])/i.test(a))) return "it puts a pseudo-element (::before, ::after…) inside :is(), :where(), :not() or :has(), which browsers do not allow, so they drop the whole rule";
  for (const raw of pcssDecls(css)) {
    const t = raw.trim();
    if (!t) continue;
    const p = /^(--[\w-]+|-?[a-z][a-z-]*)\s*:([\s\S]*)$/i.exec(t);
    if (!p) return "`" + t.slice(0, 60) + "` is not a declaration (property: value), so browsers skip it";
    if (p[1].startsWith("--")) continue;
    const v = p[2].replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, "''");
    let flat = v;
    for (let i = 0; i < 5; i++) flat = flat.replace(/\([^()]*\)/g, "()");
    if (flat.trim() === "" || /^!important$/i.test(flat.trim())) return "`" + t.slice(0, 60) + "` has no value, so browsers skip it";
    if (/!(?!\s*important\s*$)/i.test(flat)) return "`" + t.slice(0, 60) + "` has a `!` that is not a closing !important, so browsers skip it";
    if (/(?:^|\s)-?[a-z][a-z-]*\s*:\s*\S/i.test(flat.replace(/progid:[\w.]+/gi, ""))) return "`" + t.slice(0, 80) + "` holds two declarations: a `;` is missing between them, so browsers skip both";
  }
  return null;
}
// A browser drops the whole rule when anything follows a pseudo-element (`::before:not(#x)`), and saving it would look like success.
// Pseudo-classes after the scrollbar pseudo-elements, ::part() and ::selection are valid (::-webkit-scrollbar-thumb:hover).
function pcssPseudoNotLast(selector) {
  return pcssSplitCommas(selector).find((part) => {
    let q = part;
    for (let i = 0; i < 5; i++) q = q.replace(/\([^()]*\)/g, "");
    const m = /::[\w-]+|:(?:before|after|first-line|first-letter)(?![\w-])/i.exec(q);
    const tail = m ? q.slice(m.index + m[0].length).trim() : "";
    return !!m && tail !== "" && !(/^::(?:-webkit-[\w-]+|part|selection)$/i.test(m[0]) && /^(?::[\w-]+)+$/.test(tail));
  }) || null;
}
// The corners a rule gives, in its own order; null when it leaves them all alone.
function pcssCorners(decls) {
  const c = {};
  const names = { "top-left": "tl", "top-right": "tr", "bottom-right": "br", "bottom-left": "bl", "start-start": "tl", "start-end": "tr", "end-end": "br", "end-start": "bl" };
  for (const d of decls) {
    const m = /^border(?:-([a-z]+-[a-z]+))?-radius\s*:\s*([\s\S]*)$/i.exec(d.trim());
    if (!m) continue;
    const v = m[2].replace(/!\s*important\s*$/i, "").trim().split("/")[0].trim().split(/\s+(?![^(]*\))/);
    if (m[1]) { if (names[m[1].toLowerCase()]) c[names[m[1].toLowerCase()]] = v[0]; continue; }
    const [a, b = a, e = a, f = b] = v;
    Object.assign(c, { tl: a, tr: b, br: e, bl: f });
  }
  return Object.keys(c).length ? c : null;
}
// True when an @media applies only at 992px and wider, where the hero search is one row.
function pcssWide(media) {
  const m = /min-width\s*:\s*(\d+)px/i.exec(media || "");
  return !!m && Number(m[1]) >= 992;
}
// A hero bar, field or button whose corners are not all the same: the recipe draws them even and fits each inside the
// one around it, so a lopsided shape reads as a mistake at every width unless the user asked for it.
function pcssHeroUneven(selector, decls) {
  const c = pcssCorners(decls);
  if (!c || new Set(Object.values(c).map((x) => x.replace(/\s+/g, ""))).size < 2) return false;
  return pcssHeroCorner(selector, decls, "");
}
// An icon drawn by hand in the hero search (content on a ::before/::after), or a field's text moved over to clear one:
// field_icons and button_icon place them, and a hand icon stays on the page when those are turned off.
function pcssHeroIcon(selector, decls) {
  const drawn = decls.some((d) => /^content\s*:/i.test(d) && !/^content\s*:\s*(?:none|normal|""|'')\s*(?:!important)?\s*$/i.test(d.trim()));
  const moved = decls.some((d) => /^padding-(?:left|inline-start)\s*:/i.test(d));
  return pcssSplitCommas(selector).some((part) => {
    if (!part.includes("form:has(.btn_home_search)")) return false;
    if (drawn && /::?(?:before|after)/i.test(part)) return true;
    if (!moved) return false;
    let q = part;
    for (let i = 0; i < 5; i++) q = q.replace(/\([^()]*\)/g, "");
    return /:is\([^()]*(?:\.form-control|\.select2-choice|\.dropdown-toggle)[^()]*\)[^\s>+~]*$/.test(part.trim()) || /^(?:input|select|textarea)(?![\w-])|\.form-control|\.select2-choice|\.dropdown-toggle/.test(q.replace(/\s*([>+~])\s*/g, "$1").trim().split(/[\s>+~]/).pop() || "");
  });
}
// A rule on the bar whose corners are all 28px or less.
function pcssHeroBarRadius(selector, decls) {
  const r = decls.filter((d) => /^border(?:-[a-z]+)*-radius\s*:/i.test(d));
  return r.length > 0 && pcssHeroParts(selector).some((x) => x.bar) && r.every((d) => !Array.from(d.matchAll(/(\d*\.?\d+)(px|%|r?em|v[wh])/gi)).some((x) => (x[2] === "px" ? Number(x[1]) > 28 : /em$/i.test(x[2]) ? Number(x[1]) > 1.75 : Number(x[1]) > 0)));
}
// A hand rule on the hero search ends the part that names the bar, a field or the button with this: 6 ids, more than any
// recipe rule carries (the battery checks it), so the hand rule wins whatever order the rules sit in.
const PCSS_HERO_OWN = ":not(#_#_#_#_#_#_)";
let _pcssRecipeKeys = null;
function pcssRecipeKeys() {
  if (_pcssRecipeKeys) return _pcssRecipeKeys;
  const keys = new Set();
  try {
    const R = dsLoad().m.blocks.find((x) => x.id === "hero.search_box").recipe;
    for (const r of R.rules.concat(...Object.values(R.sets), R.retired || [])) keys.add(pcssNorm(r.selector, false) + "|" + (r.media ? pcssNorm(r.media, true) : ""));
  } catch { return keys; }
  _pcssRecipeKeys = keys;
  return keys;
}
// Measured on a live page: BD prints widget_data with every backslash removed, and widget_javascript with the backslash
// before a quote removed, so "a\"b" ends the string early and the whole <script> stops, with any other code in it.
// A replace edit is judged against the stored field (orig), so code already on the widget never blocks it.
function wdgScriptBackslash(args, orig) {
  const o = orig || {};
  const jsN = (v) => (typeof v === "string" ? v.match(/\\["']/g) || [] : []).length;
  const dataN = (v) => (typeof v === "string" ? (v.match(/<script\b[^>]*>[\s\S]*?<\/script>/gi) || []).join("").split("\\").length - 1 : 0);
  const where = [];
  if (jsN(args.widget_javascript) > jsN(o.widget_javascript)) where.push("widget_javascript has a backslash before a quote");
  if (dataN(args.widget_data) > dataN(o.widget_data)) where.push("a <script> in widget_data has a backslash");
  if (!where.length) return null;
  return `${where.join(" and ")}. BD removes it when it prints the page, so the string ends early and the whole <script> stops running, with any other code in it. Write a quote inside a string with the other quote mark or a backtick string (\`it's\`), and keep scripts that need a backslash (such as a regex \\d) in widget_javascript.`;
}
function pcssSplitCommas(sel) {
  const parts = [];
  let cur = "";
  let depth = 0;
  for (const c of sel) {
    if (c === "(" || c === "[") depth++;
    if ((c === ")" || c === "]") && depth > 0) depth--;
    if (c === "," && depth === 0) { parts.push(cur); cur = ""; continue; }
    cur += c;
  }
  parts.push(cur);
  return parts;
}

// A rule whose selector ends in a bare `*` also matches a widget's own <style>/<script> tags; giving them a display prints their code on the page.
function pcssStarDisplay(css) {
  const re = /([^{}]+)\{([^{}]*)\}/g;
  let m;
  while ((m = re.exec(css))) {
    const sel = m[1].replace(/\s+/g, " ").trim();
    if (sel.startsWith("@") || !/(?:^|;)\s*display\s*:\s*(?!none\b)/i.test(m[2])) continue;
    if (pcssSplitCommas(sel).some((part) => /(?:^|[\s>+~])\*\s*$/.test(part))) {
      return `\`${sel.slice(0, 160)}\` ends in \`*\` and sets display: that also matches a widget's own <style> and <script> tags and prints their code on the page. End it with a class, or with \`*:not(style):not(script)\`.`;
    }
  }
  return null;
}

// The hero's search suggestion lists and dropdowns open below #first_container; overflow on the hero itself cuts them off.
function pcssHeroClip(css) {
  const re = /([^{}]+)\{([^{}]*)\}/g;
  let m;
  while ((m = re.exec(css))) {
    const sel = m[1].replace(/\s+/g, " ").trim();
    if (sel.startsWith("@") || !/(?:^|;)\s*overflow(?:-[xy])?\s*:\s*(?:hidden|clip|auto|scroll)\b/i.test(m[2])) continue;
    if (pcssSplitCommas(sel).some((part) => /#first_container(?:\.[\w-]+|:(?!:)[\w-]+(?:\([^)]*\))?)*\s*$/.test(part))) {
      return `\`${sel.slice(0, 160)}\` sets overflow on the hero (#first_container): that cuts off the search suggestion lists and dropdowns, which open below the hero. Leave the hero's overflow unset. The hero video layer clips itself.`;
    }
  }
  return null;
}

// The first declaration that gives an element a visible surface (background, border or shadow): its property name.
function pcssPaints(decls) {
  const d = decls.map((x) => /^\s*([\w-]+)\s*:\s*(.*?)\s*(?:!important)?\s*$/i.exec(x)).find((x) => x && (
    (/^background(?:-color|-image)?$/i.test(x[1]) && !/^(?:none|transparent|initial|unset|inherit)\b|^rgba?\([^)]*,\s*0(?:\.0+)?\s*\)$|^hsla?\([^)]*,\s*0(?:\.0+)?\s*\)$/i.test(x[2])) ||
    (/^border(?:-(?:top|right|bottom|left))?(?:-width)?$/i.test(x[1]) && !/^(?:0(?:px)?|none|hidden)\b/i.test(x[2])) ||
    (/^box-shadow$/i.test(x[1]) && !/^none\b/i.test(x[2]))
  ));
  return d ? d[1] : null;
}
// The box behind the hero search is drawn by custom_33, custom_32 and search_box_padding; the joined recipe draws none.
// Hand CSS that draws it again is refused; a rule already in `kept` (the stored CSS) is left alone.
function pcssHeroBox(css, kept) {
  const re = /([^{}]+)\{([^{}]*)\}/g;
  const key = (s, b) => s.replace(/\s+/g, "") + "{" + b.replace(/\s+/g, "") + "}";
  const old = new Set();
  let m;
  if (kept) while ((m = re.exec(kept))) old.add(key(m[1], m[2]));
  re.lastIndex = 0;
  while ((m = re.exec(css))) {
    const sel = m[1].replace(/\s+/g, " ").trim();
    if (sel.startsWith("@") || old.has(key(m[1], m[2]))) continue;
    if (!pcssSplitCommas(sel).some((part) => /(?:#first_container|\.homepage_settings|\.hero_section_container)\b.*\.search_box(?![\w-])[^\s>+~]*\s*$/.test(part))) continue;
    const drawn = pcssPaints(m[2].split(";"));
    if (drawn) return `\`${sel.slice(0, 160)}\` draws the box behind the hero search (${drawn}). That box comes from design settings: custom_33 is its color, custom_32 its visibility (0 hides it) and search_box_padding its padding; set them with updateDesignSettings. For a modern search with no box, use updatePageCss {recipe: "hero.search_box"} with the joined look.`;
  }
  return null;
}

// Hero search rules in a page's content_css belong to updatePageCss, whose checks keep the recipe whole; a content_css
// update that adds, changes or drops one would skip them. `kept` is the stored content_css.
function pcssHeroHand(css, kept) {
  const rules = (t) => {
    const out = [];
    const re = /([^{}]+)\{([^{}]*)\}/g;
    let m;
    while ((m = re.exec(t || ""))) {
      const sel = m[1].replace(/\s+/g, " ").trim();
      if (!sel.startsWith("@") && pcssSplitCommas(sel).some((p) => /btn_home_search|(?:#first_container|\.homepage_settings|\.hero_section_container)\b.*\.search_box(?![\w-])/.test(p))) out.push(sel + "{" + m[2].replace(/\s+/g, "") + "}");
    }
    return out.sort();
  };
  const now = rules(css), was = rules(kept);
  if (now.join("\n") === was.join("\n")) return null;
  const sel = (now.find((k) => !was.includes(k)) || was.find((k) => !now.includes(k)) || now[0] || was[0]).split("{")[0];
  return `\`${sel.slice(0, 160)}\` styles the hero search, which content_css does not change: send content_css with the hero search rules exactly as stored. Change the search with updatePageCss on this page: {recipe: "hero.search_box", values: {...}} for its look (joined, radius, height, colours, icons), or rules of your own starting with #first_container form:has(.btn_home_search).`;
}

// Checks 1 to 6 of the tool's contract. Returns { entries } or { refused: [messages] }.
// The hero search form as the homepage prints it: its parts in order (field_icons entry N styles part N), each part's
// fields, and whether the part's own markup draws an icon. null when the page or the form cannot be read.
function pcssHeroFields(html) {
  const s = String(html || "");
  const tagRe = /<(\/?)([a-zA-Z][a-zA-Z0-9-]*)\b([^>]*)>/g;
  const VOID = /^(?:input|img|br|hr|meta|link|source|area|base|col|embed|wbr|track|param)$/i;
  const cls = (a) => ((/\bclass\s*=\s*["']([^"']*)["']/i.exec(a) || [])[1] || "").split(/\s+/);
  const kids = (h) => {
    const out = [];
    let d = 0;
    let cur = null;
    let t;
    const re = new RegExp(tagRe.source, "g");
    while ((t = re.exec(h))) {
      const name = t[2].toLowerCase();
      if (t[1] !== "/") {
        if (d === 0) cur = { name, attrs: t[3], start: t.index };
        if (VOID.test(name) || /\/\s*$/.test(t[3])) { if (d === 0) { cur.end = re.lastIndex; out.push(cur); cur = null; } } else d++;
      } else if (d > 0) {
        d--;
        if (d === 0 && cur) { cur.end = re.lastIndex; out.push(cur); cur = null; }
      }
    }
    return out.map((k) => Object.assign(k, { html: h.slice(k.start, k.end) }));
  };
  const forms = [];
  const formRe = /<form\b[^>]*>/gi;
  let f;
  while ((f = formRe.exec(s))) {
    const end = s.indexOf("</form>", f.index);
    if (end < 0) break;
    const body = s.slice(f.index + f[0].length, end);
    formRe.lastIndex = end;
    if (!body.includes("btn_home_search")) continue;
    let parts = kids(body);
    const row = parts.find((k) => cls(k.attrs).includes("row"));
    if (row) parts = kids(row.html.slice(row.html.indexOf(">") + 1));
    parts = parts.filter((k) => { const c = cls(k.attrs); return !/^(?:script|style)$/.test(k.name) && !c.includes("clearfix") && !(c.includes("hidden-xs") && c.includes("hidden-sm")) && !(k.name === "input" && /type\s*=\s*["']hidden/i.test(k.attrs)); });
    forms.push(parts.map((k, i) => {
      const h = k.html;
      if (h.includes("btn_home_search")) return `${i + 1}: the search button`;
      const ctl = Array.from(h.matchAll(/<(input|select|textarea)\b([^>]*)>/gi)).filter((c) => !/type\s*=\s*["']hidden/i.test(c[2]));
      const names = ctl.map((c) => (/\bname\s*=\s*["']([^"']+)/i.exec(c[2]) || [])[1]).filter(Boolean);
      const ph = ctl.map((c) => (/\bplaceholder\s*=\s*["']([^"']+)/i.exec(c[2]) || [])[1]).filter(Boolean);
      const opt = (/<option\b[^>]*>\s*(?:<i\b[^>]*>\s*<\/i>\s*)?([^<]{1,60})/i.exec(h) || [])[1];
      const ttl = (/<select\b[^>]*\btitle\s*=\s*["']([^"']+)/i.exec(h) || [])[1];
      const label = (ph.length ? ph.join(" / ") : ttl || opt || names[0] || "field").trim();
      const bare = h.replace(/<select\b[\s\S]*?<\/select>/gi, "");
      const own = /<(?:i|span)\b[^>]*class\s*=\s*["'][^"']*(?:\bbi-|\bfa-|glyphicon-)|<svg\b/i.test(bare.replace(/<[^>]*class\s*=\s*["'][^"']*\b(?:input-group-addon|clear_content|fill_location)\b[\s\S]*?<\/(?:span|div|a|button)>/gi, ""));
      const addon = /input-group-addon/.test(h);
      const slider = /_slider/.test(h);
      return `${i + 1}: ${label}${names.length ? " (" + names.join(", ") + ")" : ""}${slider ? ", a slider: no icon" : own ? ", draws its own icon in the search widget's markup" : addon ? ", BD's icon" : ""}`;
    }));
  }
  return forms.length ? forms : null;
}
async function pcssHomeHtml(base) {
  try {
    const r = await bdFetch(String(base || "").replace(/\/+$/, "") + "/", { signal: AbortSignal.timeout(8000), headers: { "user-agent": "brilliant-directories-mcp" } });
    return r.ok ? await r.text() : null;
  } catch {
    return null;
  }
}
// A media value without its @media: one or more complete conditions in brackets, joined by and or a comma, each list entry
// optionally with a media type in front, each condition a known feature with a well-formed value. Only such a value gets "@media " in front; every other one stays as sent and is refused.
function pcssMedia(media) {
  const length = "\\d*\\.?\\d+[a-z]+", number = "\\d*\\.?\\d+";
  const feature = `(?:(?:min-|max-)?(?:device-)?(?:width|height) ?: ?${length}|(?:min-|max-)?(?:device-)?aspect-ratio ?: ?\\d+ ?/ ?\\d+|(?:min-|max-)?resolution ?: ?${length}|-webkit-(?:min-|max-)?device-pixel-ratio ?: ?${number}|orientation ?: ?(?:portrait|landscape)|(?:any-)?(?:hover|pointer)(?: ?: ?[a-z]+)?|prefers-[a-z-]+(?: ?: ?[a-z-]+)?)`;
  const cond = `\\( ?${feature} ?\\)`;
  const one = `(?:(?:(?:only|not) )?(?:screen|print|all) and )?${cond}(?: and ${cond})*`;
  return media.length <= 300 && new RegExp(`^${one}(?: ?, ?${one})*$`, "i").test(media) ? "@media " + media : media;
}
function pcssValidate(args, lim) {
  if (!lim && args && args.recipe_undo === true) lim = { rules: 200, selector: 600 };
  const maxRules = lim ? lim.rules : PCSS_MAX_RULES, maxSel = lim ? lim.selector : PCSS_MAX_SELECTOR;
  const refused = [];
  const rulesIn = args && Array.isArray(args.rules) ? args.rules : null;
  if (!rulesIn || rulesIn.length < 1 || rulesIn.length > maxRules) {
    return { refused: [`Send 1 to ${maxRules} rules, each with a selector and css. To remove a rule, send its css as an empty string.`] };
  }
  const entries = [];
  const seen = new Set();
  for (const r0 of rulesIn) {
    let r = r0;
    // A rule's declarations sent under another name (seen in production: declarations, styles, remove) are its css.
    if (r && typeof r === "object" && !Array.isArray(r) && r.css === undefined) {
      const alt = r.declarations !== undefined ? r.declarations : r.styles !== undefined ? r.styles : r.style !== undefined ? r.style : r.properties;
      let css;
      if (typeof alt === "string") css = alt;
      else if (alt && typeof alt === "object" && !Array.isArray(alt) && Object.values(alt).every((v) => typeof v === "string" || typeof v === "number")) css = Object.keys(alt).map((k) => `${k}: ${alt[k]};`).join(" ");
      else if (alt === undefined && r.remove === true) css = "";
      if (css !== undefined) r = Object.assign({}, r, { css });
    }
    if (!r || typeof r !== "object" || typeof r.selector !== "string" || r.selector.trim() === "" || typeof r.css !== "string") {
      refused.push(`Send 1 to ${maxRules} rules, each with a selector and css. To remove a rule, send its css as an empty string.`);
      continue;
    }
    const selector = String(stripAgentScaffolding(r.selector)).replace(/\s+/g, " ").trim();
    const bi = pcssBi(String(stripAgentScaffolding(r.css)));
    if (bi.refused) { refused.push(bi.refused); continue; }
    const css = bi.css;
    // A complete comment, as a page's own @media line may hold, is no part of the query; the lookup ignores it too.
    const mediaSent = r.media === undefined || r.media === null ? "" : String(stripAgentScaffolding(String(r.media))).replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\s+/g, " ").trim();
    const media = pcssMedia(mediaSent);
    const hasAfter = typeof r.after === "string";
    const after = hasAfter ? pcssNorm(String(stripAgentScaffolding(r.after)), false) : "";
    if (selector.length > maxSel || /[{}<;@]/.test(selector) || selector.includes("/*")) {
      refused.push(`\`${selector.slice(0, 120)}\` is not a plain selector.`);
      continue;
    }
    const reserved = pcssSplitCommas(selector).some((part) =>
      /(?<![\w-])\.(?:container|froala-table)(?:::?[\w-]+(?:\([^)]*\))?)*\s*$/.test(part)
    ) || /\.image-placeholder|\[\s*(?:widget|form)/i.test(selector);
    if (reserved) {
      refused.push(`\`${selector}\` targets a platform-reserved class. Style a class of your own inside it.`);
      continue;
    }
    if (media !== "" && (!/^@media\b/i.test(media) || /[{}<;\\]|\/\*/.test(media))) {
      refused.push(`\`${media.slice(0, 120)}\` is not a media query.`);
      continue;
    }
    const bad = [];
    for (const ch of ["{", "}", "<"]) if (css.includes(ch)) bad.push(ch);
    if (css.includes("/*")) bad.push("/*");
    if (css.includes("//")) bad.push("//");
    if (/@import/i.test(css)) bad.push("@import");
    if (!pcssQuotesBalanced(css)) bad.push("an unclosed quote");
    if (bad.length) {
      refused.push(`The css for \`${selector}\` contains ${bad.map((b) => "`" + b + "`").join(", ")}.` + (bad.includes("//") ? " Use a root-relative /path for images." : ""));
      continue;
    }
    const broken = css.trim() !== "" && pcssBroken(selector, css);
    if (broken) {
      refused.push("`" + selector.slice(0, 160) + "`: " + broken + ". Nothing would change on the page; send it corrected.");
      continue;
    }
    const star = pcssStarDisplay(`${selector}{${css}}`) || pcssHeroClip(`${selector}{${css}}`) || pcssHeroBox(`${selector}{${css}}`);
    if (star) { refused.push(star); continue; }
    // A recipe rule is rewritten whole by the next recipe call, so what a hand edit adds to it is lost then.
    if (!lim && css.trim() !== "" && pcssRecipeKeys().has(pcssNorm(selector, false) + "|" + (media ? pcssNorm(media, true) : ""))) {
      refused.push(`\`${selector.slice(0, 160)}\` is one of the search recipe's own rules: the next recipe call rewrites it and drops what you add. Write a rule of your own: start it with #first_container form:has(.btn_home_search) and end the part that names the bar, a field or the button with ${PCSS_HERO_OWN}.`);
      continue;
    }
    const geo = !lim && css.trim() !== "" && pcssHeroGeometry(selector, css);
    if (geo) {
      refused.push(`\`${selector.slice(0, 160)}\` sets ${geo.join(", ")} on the hero search bar, its columns, its fields or the search button. The search recipe sets that spacing so it stays even at every width: call updatePageCss {recipe: "hero.search_box", values: {...}} with inset (the space inside the joined bar, around the button and between rows), height (fields and button) or title_gap (the space above the search). Corners, colours, fonts and the button's width (padding-left, padding-right, min-width) can go in a rule of your own.`);
      continue;
    }
    if (!lim && css.trim() !== "" && pcssHeroBarCorner(selector, css, media)) {
      refused.push(`\`${selector.slice(0, 160)}\` gives the search bar a corner over 28px outside @media (min-width: 992px). The bar stacks into rows under 992px, and at every width in the vertical layout, where a large corner turns it into an oval. Set the corners with the recipe's radius value (updatePageCss {recipe: "hero.search_box", values: {radius}}): it keeps a stacked bar at 28px or less by itself and fits the fields and the button inside the bar.`);
      continue;
    }
    // A hero field or the button named through any hero wrapper but not the form loses to the recipe's rules, which all
    // start with the form: the rule saves and nothing changes on the page.
    if (!lim && css.trim() !== "" && pcssSplitCommas(selector).some((p) => PCSS_HERO_SCOPE.test(p) && !p.includes("form:has(.btn_home_search)") && /\.btn_home_search|\.select2-choice|\.form-control|\.dropdown-toggle/.test(p))) {
      refused.push(`\`${selector.slice(0, 160)}\` names the hero search without #first_container form:has(.btn_home_search), so the search recipe's rules win over it and nothing would change on the page. Text size, height, corners and spacing come from the recipe's values (updatePageCss {recipe: "hero.search_box", values: {font_size, list_font_size, height, radius, inset, gap}}). Anything else: start the rule with #first_container form:has(.btn_home_search) and end the part that names the bar, a field or the button with ${PCSS_HERO_OWN}.`);
      continue;
    }
    const pseudo = css.trim() !== "" && pcssPseudoNotLast(selector);
    if (pseudo) {
      refused.push("`" + pseudo.trim().slice(0, 160) + "` has something after its pseudo-element (::before, ::after, ::placeholder…). Browsers drop the whole rule, so nothing would change on the page. Move the pseudo-element to the very end of that part, after every class, id and :not().");
      continue;
    }
    // Every recipe rule carries fewer ids than PCSS_HERO_OWN; a hand rule on the hero search form without it can lose to them.
    if (!lim && css.trim() !== "" && pcssSplitCommas(selector).some((p) => p.includes("form:has(.btn_home_search)") && !p.includes(PCSS_HERO_OWN))) {
      refused.push(`\`${selector.slice(0, 160)}\` styles the hero search form without ${PCSS_HERO_OWN}, so the search recipe's rules can win over it. Put ${PCSS_HERO_OWN} on the bar, field or button itself, before any ::before or ::after.`);
      continue;
    }
    // Select2 and Bootstrap-select hide a hero select on first use and show their own control, which the recipe pads.
    if (!lim && /padding|text-indent/i.test(css) && !selector.includes(".select2-choice") && pcssSplitCommas(selector).some((p) => pcssHeroSelect(p))) {
      refused.push(`\`${selector.slice(0, 160)}\` pads a hero select. Select2 and Bootstrap-select hide that select when it is first used and show their own control, so its text moves back under an icon. Pad the visible control in the same rule: add the same field followed by :is(.select2-choice, .bootstrap-select > .dropdown-toggle)${PCSS_HERO_OWN} to the selector.`);
      continue;
    }
    const key = pcssNorm(media, true) + " | " + pcssNorm(selector, false);
    if (seen.has(key)) {
      refused.push(`\`${selector}\` appears twice in this call.`);
      continue;
    }
    seen.add(key);
    entries.push({ selector, media, at: pcssNorm(media, true), sel: pcssNorm(selector, false), decls: pcssDecls(css), hasAfter, after, whole: r.whole === true || r.whole === "true", mediaPut: media !== mediaSent });
  }
  if (!lim && args.user_named === true) for (const e of entries) if (e.decls.length && !e.decls.includes(PCSS_USER_NAMED) && (pcssHeroCorner(e.selector, e.decls, e.media) || pcssHeroUneven(e.selector, e.decls))) e.decls.push(PCSS_USER_NAMED);
  if (!lim && !refused.length) {
    const cols = entries.find((e) => e.decls.length && pcssHeroPhoneCols(e.selector, e.decls, e.media));
    if (cols) refused.push(`\`${cols.selector.slice(0, 160)}\` puts the hero search fields side by side on phones as well: under 768px the search recipe stacks every field and the button full width, one per row. Send the same rule inside media "@media (min-width: 768px)" (or 992px), or use the recipe: button_below puts the fields in one row over a full-width button.`);
    const bw = entries.find((e) => e.decls.length && pcssHeroBtnWidth(e.selector, e.decls, e.media));
    const corner = args.user_named !== true && entries.find((e) => e.decls.length && pcssHeroCorner(e.selector, e.decls, e.media));
    if (corner) refused.push(`\`${corner.selector.slice(0, 160)}\` sets the corners of the hero search bar, a field or the button. If the user asked for that shape on this part only, call updatePageCss with the same rule, its radius marked !important, and user_named: true next to rules. If they asked for it on the whole search bar, use the recipe's radius value instead (updatePageCss {recipe: "hero.search_box", values: {radius}}; 0 is square): it changes the bar, the fields and the button together and keeps them fitting at every width.`);
    // A shape the user named still stops at 992px: under it the bar stacks into a card, and one rounded side makes it lopsided.
    const narrow = args.user_named === true && entries.find((e) => e.decls.length && !pcssWide(e.media) && pcssHeroUneven(e.selector, e.decls));
    if (narrow) refused.push("`" + narrow.selector.slice(0, 160) + "` gives the hero search bar, a field or the button corners of different sizes on screens under 992px, where the search stacks into a card of rows: one side rounded and the other square makes that card lopsided. Send the same rule inside media \"@media (min-width: 992px)\" with user_named: true; the one-row bar takes the shape and the stacked card keeps the recipe's even corners.");
    const uneven = args.user_named !== true && entries.find((e) => e.decls.length && pcssHeroUneven(e.selector, e.decls));
    if (uneven) refused.push("`" + uneven.selector.slice(0, 160) + "` gives the hero search bar, a field or the button corners of different sizes (" + Object.values(pcssCorners(uneven.decls)).join(" ") + "). The search recipe rounds every corner the same and fits the fields and the button inside the bar's corner, so a lopsided shape looks broken. Use the recipe's radius value (updatePageCss {recipe: \"hero.search_box\", values: {radius}}). Send uneven corners only when the user asked for that shape, with user_named: true.");
    const divider = args.user_named !== true && entries.find((e) => e.decls.length && pcssHeroDivider(e.selector, e.decls));
    if (divider) refused.push("`" + divider.selector.slice(0, 160) + "` draws a line between the hero search parts by hand. The lines come from the search recipe: updatePageCss {recipe: \"hero.search_box\", values: {dividers: true}} draws one between fields that share a row, none before the search button and none where the fields wrap into rows, and moves with the layout. Send a hand line only when the user asked for that line, with user_named: true.");
    const icon = entries.find((e) => e.decls.length && pcssHeroIcon(e.selector, e.decls));
    if (icon) refused.push("`" + icon.selector.slice(0, 160) + "` draws an icon in the hero search by hand, or moves a field's text to make room for one. Field icons, their colours and the button icon come from the search recipe: updatePageCss {recipe: \"hero.search_box\", values: {field_icons: [...], button_icon: ...}}. It places each icon and its field's text the same way in every field, and removes them when they are turned off.");
    if (bw) refused.push(`\`${bw.selector.slice(0, 160)}\` sets the hero search button's width under 992px, where the search recipe already sizes it to the bar (calc(100% - 16px) with an 8px margin): the button would stick out past the bar. Leave width out, or send the rule inside media "@media (min-width: 992px)".`);
    const wraps = entries.find((e) => pcssHeroBarLayout(e.selector, e.decls));
    if (wraps && args.user_named !== true && !entries.some((e) => pcssHeroBarRadius(e.selector, e.decls))) {
      refused.push(`\`${wraps.selector.slice(0, 160)}\` lays the hero search out in more than one row, but the search recipe draws the bar as a one-row oval (corners up to 999px). First set the recipe's radius to 28 or less (updatePageCss {recipe: "hero.search_box", values: {radius: 28}}), then send this rule again with user_named: true. A recipe look may already do it: button_below (the button on its own row under the fields), or Search Box Layout custom_29 vertical (one field per row).`);
    }
  }
  if (refused.length) return { refused: Array.from(new Set(refused)) };
  return { entries };
}

function pcssCutStart(css, pos) {
  let p = pos;
  while (p > 0 && (css[p - 1] === " " || css[p - 1] === "\t")) p--;
  if (p >= 2 && css.slice(p - 2, p) === "\r\n") return p - 2;
  if (p >= 1 && css[p - 1] === "\n") return p - 1;
  return pos;
}

// White space a rule's line starts with, or null when the rule does not start its line.
function pcssIndent(css, pos) {
  let p = pos;
  while (p > 0 && (css[p - 1] === " " || css[p - 1] === "\t")) p--;
  return p === 0 || css[p - 1] === "\n" ? css.slice(p, pos) : null;
}

// Where an added rule with `after` goes: { pos, indent, lead } or null (append at the end).
// `skip` holds the rules this call removes; they cannot anchor an insert.
function pcssSpot(R, scan, e, skip) {
  const scope = scan.rules.filter((r) => r.at === e.at && !skip.has(r));
  if (e.after !== "") {
    const anchors = scope.filter((r) => r.sel === e.after);
    if (anchors.length !== 1) return null;
    const ind = pcssIndent(R, anchors[0].selStart);
    return { pos: anchors[0].end, indent: ind === null ? (e.at ? "  " : "") : ind, lead: true };
  }
  let first = scope[0];
  if (e.at !== "") {
    const blocks = scan.groups.filter((g) => g.chain === e.at);
    if (blocks.length !== 1) return null;
    first = scope.find((r) => r.group === blocks[0].index);
  }
  if (!first) return null;
  const ind = pcssIndent(R, first.selStart);
  if (ind === null) return null;
  const cut = pcssCutStart(R, first.selStart);
  return cut < first.selStart ? { pos: cut, indent: ind, lead: true } : { pos: first.selStart, indent: ind, lead: false };
}

// Applies the entries to the field text. Returns { next, results, undo } or { refused }.
// keepOld: a hand edit may not silently drop properties the rule already has (a later corner change wiped a bold button).
// place names a CSS field other than a page's (website_css, a site widget's widget_style). There a selector written more than
// once is edited at its last rule, the one that wins, and a rule already there keeps the properties the entry does not send.
function pcssPlan(R, entries, keepOld, place) {
  if (R.includes("<?")) return { refused: [place ? `${place} contains PHP code; css_rules cannot edit it.` : "This page's CSS contains PHP code. Edit it in the page editor."] };
  const scan = pcssScan(R);
  if (scan.error) {
    return { refused: [place ? `${place} has a syntax problem near character ${scan.pos} (${scan.error}); css_rules cannot edit it until that is fixed.` : `This page's CSS has a syntax problem near character ${scan.pos} (${scan.error}). Fix it in the page editor first.`] };
  }
  const nl = R.includes("\r\n") ? "\r\n" : "\n";
  const refused = [];
  const edits = [];
  const results = [];
  const undo = [];
  const undoPos = [];
  const inserts = new Map();
  const removedByGroup = new Map();
  const removing = new Set();
  for (const e of entries) {
    const hits = e.decls.length === 0 ? scan.rules.filter((r) => r.sel === e.sel && r.at === e.at) : [];
    if (hits.length === 1 && !hits[0].nested) removing.add(hits[0]);
  }
  const ruleText = (sel, decls, ind) => ind + sel + " {" + nl + decls.map((d) => ind + "  " + d + ";").join(nl) + nl + ind + "}";
  let appended = "";
  for (const e of entries) {
    const all = scan.rules.filter((r) => r.sel === e.sel && r.at === e.at);
    const hits = place && all.length > 1 ? all.slice(-1) : all;
    if (hits.length > 1) {
      refused.push(`\`${e.selector}\` has ${hits.length} rules on this page. Merge them in the page editor first.`);
      continue;
    }
    const base = { selector: e.selector, media: e.media };
    const undoBase = e.media ? { selector: e.selector, media: e.media } : { selector: e.selector };
    if (hits.length === 0) {
      if (e.decls.length === 0) {
        results.push({ ...base, action: "not_found" });
        continue;
      }
      const spot = e.hasAfter ? pcssSpot(R, scan, e, removing) : null;
      if (spot) {
        const text = ruleText(e.selector, e.decls, spot.indent);
        inserts.set(spot.pos, (inserts.get(spot.pos) || "") + (spot.lead ? nl + text : text + nl));
        results.push({ ...base, action: "added" });
      } else {
        const rule = ruleText(e.selector, e.decls, e.media ? "  " : "");
        const block = e.media ? e.media + " {" + nl + rule + nl + "}" : rule;
        appended += (R === "" && appended === "" ? "" : nl) + block;
        const emptyStart = e.after === "" && e.at === "" && scan.rules.length === 0 && scan.groups.length === 0;
        results.push(e.hasAfter && !emptyStart ? { ...base, action: "added", placed: "end" } : { ...base, action: "added" });
      }
      undo.push({ ...undoBase, css: "" });
      undoPos.push(-1);
      continue;
    }
    const hit = hits[0];
    if (hit.nested) {
      refused.push(place ? `\`${e.selector}\` holds nested rules in ${place}; css_rules cannot edit it.` : `\`${e.selector}\` holds nested rules on this page. Edit it in the page editor.`);
      continue;
    }
    const oldDecls = pcssDecls(R.slice(hit.bodyStart, hit.bodyEnd));
    if (e.decls.length === 0) {
      edits.push({ start: pcssCutStart(R, hit.selStart), end: hit.end, text: "", group: hit.group, rule: hit });
      if (hit.group >= 0) {
        if (!removedByGroup.has(hit.group)) removedByGroup.set(hit.group, []);
        removedByGroup.get(hit.group).push(hit);
      }
      if (oldDecls.length === 0) {
        results.push({ ...base, action: "removed", note: "the previous rule was empty" });
        continue;
      }
      const before = scan.rules.filter((r) => r.group === hit.group && r.end <= hit.selStart && !removing.has(r)).pop();
      results.push({ ...base, action: "removed" });
      undo.push({ ...undoBase, css: oldDecls.join("; ") + ";", after: before ? R.slice(before.selStart, before.bodyStart - 1).replace(/\s+/g, " ").trim() : "" });
      undoPos.push(hit.selStart);
      continue;
    }
    if (oldDecls.join(";") === e.decls.join(";")) {
      results.push({ ...base, action: "unchanged" });
      continue;
    }
    const prop = (d) => d.split(":")[0].trim().toLowerCase();
    const sent = new Set(e.decls.map(prop));
    const lost = oldDecls.filter((d) => !sent.has(prop(d)));
    if (place && !e.whole && lost.length) {
      const by = new Map(e.decls.map((d) => [prop(d), d]));
      const kept = oldDecls.map((d) => by.get(prop(d)) || d);
      e.decls = kept.concat(e.decls.filter((d) => !oldDecls.some((o) => prop(o) === prop(d))));
      if (oldDecls.join(";") === e.decls.join(";")) {
        results.push({ selector: e.selector, media: e.media, action: "unchanged" });
        continue;
      }
    } else if (keepOld && !e.whole && lost.length) {
      refused.push(`\`${e.selector.slice(0, 160)}\`${e.media ? " in " + e.media : ""} already has ${lost.join("; ")}, which this css leaves out, so they would be lost. To keep them, send css: "${e.decls.concat(lost).join("; ")};". To remove them, send the same css with whole: true.`);
      continue;
    }
    const inner = hit.group >= 0 ? "    " : "  ";
    const close = hit.group >= 0 ? "  " : "";
    edits.push({ start: hit.bodyStart, end: hit.bodyEnd, text: nl + e.decls.map((d) => inner + d + ";").join(nl) + nl + close });
    if (oldDecls.length === 0) {
      results.push({ ...base, action: "replaced", note: "the previous rule was empty" });
      continue;
    }
    results.push({ ...base, action: "replaced" });
    undo.push({ ...undoBase, css: oldDecls.join("; ") + ";", whole: true });
    undoPos.push(-1);
  }
  if (refused.length) return { refused };
  for (const x of results) if (entries.some((e) => e.mediaPut && e.selector === x.selector && e.media === x.media)) x.note = (x.note ? x.note + "; " : "") + "@media was put in front of the media value";
  // A group left with nothing but white space after its rules are removed goes too.
  for (const [gi, removed] of removedByGroup) {
    const g = scan.groups[gi];
    let rest = "";
    let pos = g.bodyStart;
    for (const r of removed.slice().sort((a, b) => a.selStart - b.selStart)) {
      rest += R.slice(pos, r.selStart);
      pos = r.end;
    }
    rest += R.slice(pos, g.bodyEnd);
    if (rest.trim() !== "") continue;
    for (let k = edits.length - 1; k >= 0; k--) if (edits[k].group === gi && edits[k].text === "") edits.splice(k, 1);
    edits.push({ start: pcssCutStart(R, g.preStart), end: g.end, text: "" });
  }
  for (const [pos, text] of inserts) edits.push({ start: pos, end: pos, text });
  // Last position first; where a cut and an insert share a start, the cut goes first.
  edits.sort((a, b) => b.start - a.start || (b.end - b.start) - (a.end - a.start));
  let next = R;
  for (const ed of edits) next = next.slice(0, ed.start) + ed.text + next.slice(ed.end);
  // A cut at the very start leaves the next rule's line break behind; it goes too.
  if (edits.some((ed) => ed.start === 0 && ed.end > 0) && !/^[\r\n]/.test(R)) next = next.replace(/^\r?\n/, "");
  next += appended;
  // Removed rules are listed in field order, so sending the undo puts neighbours back in order.
  const removedInOrder = undo.map((u, k) => ({ u, p: undoPos[k] })).filter((x) => x.p >= 0).sort((a, b) => a.p - b.p);
  let ri = 0;
  return { next, results, undo: undo.map((u, k) => (undoPos[k] >= 0 ? removedInOrder[ri++].u : u)) };
}

function pcssHttpError(result) {
  if (!result) return "No response from the site.";
  if (result.status === 429) return "Rate limit exceeded (HTTP 429). Wait 60 seconds before retrying.";
  if (result.status === 403) return "Permission denied for updatePageCss (HTTP 403). Fix in BD Admin → Developer Hub: edit the API key → Permissions → enable the Web Pages get and update endpoints → Save.";
  if (result.status === 401) return "API key error (HTTP 401). Verify the key in BD Admin → Developer Hub, then retry.";
  return null;
}

async function pcssReadPage(config, seoId) {
  const result = seoId === null
    ? await makeRequest(config, "GET", "/api/v2/list_seo/get", { property: "seo_type", property_value: "home" }, null)
    : await makeRequest(config, "GET", `/api/v2/list_seo/get/${seoId}`, null, null);
  const httpErr = pcssHttpError(result);
  if (httpErr) return { error: httpErr };
  if (result.status >= 500) return { error: `The site answered HTTP ${result.status}.` };
  const body = result.body;
  const rows = body && typeof body === "object" && body.status === "success"
    ? (Array.isArray(body.message) ? body.message : (body.message && typeof body.message === "object" ? [body.message] : []))
    : [];
  if (seoId === null) {
    if (rows.length === 0) return { error: "This site has no home page record." };
    if (rows.length > 1) return { error: "This site has more than one home page record." };
  } else if (rows.length !== 1 || String(rows[0].seo_id) !== String(seoId)) {
    return { error: `No page with seo_id ${seoId}.` };
  }
  const css = rows[0].content_css;
  const foot = rows[0].content_footer_html;
  return { seo_id: String(rows[0].seo_id), css: css === undefined || css === null ? "" : String(css), foot: foot === undefined || foot === null ? "" : String(foot) };
}

// foot is written only when it is not undefined; an empty field is cleared, as the API ignores "".
async function pcssWrite(config, seoId, css, foot) {
  const send = { seo_id: seoId };
  const clear = [];
  for (const [k, v] of [["content_css", css], ["content_footer_html", foot]]) if (v === "") clear.push(k); else if (v !== undefined) send[k] = v;
  const result = await makeRequest(config, "PUT", "/api/v2/list_seo/update", null, send, clear.length ? clear : undefined);
  const httpErr = pcssHttpError(result);
  if (httpErr) return { error: httpErr };
  const body = result.body;
  if (!body || typeof body !== "object" || body.status !== "success") {
    return { error: `The site refused the write: ${typeof body === "string" ? body.slice(0, 300) : JSON.stringify(body && body.message !== undefined ? body.message : body).slice(0, 300)}` };
  }
  return { ok: true };
}

// `recipe` names a map block whose measured rules the tool writes itself, so an assistant cannot save a partial
// or edited copy. `values` replace the block's own tokens (colours, height, radius) and nothing else.
const PCSS_COLOUR = /^(?:rgba?\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}\s*(?:,\s*(?:0|1|0?\.\d+)\s*)?\)|#[0-9a-f]{3}(?:[0-9a-f]{3})?)$/i;
// What the page's CSS already holds for a recipe: the looks that are on, the values the site set, a chosen button icon.
// A call changes only what it names, so asking for one look never undoes the others.
function pcssRecipeState(R, cur) {
  const st = { on: {}, vals: {}, icon: null, fill: false };
  const scan = pcssScan(String(cur || ""));
  if (!scan || scan.error) return st;
  const bodies = new Map();
  for (const r of scan.rules) bodies.set(r.sel + "|" + r.at, String(cur).slice(r.bodyStart, r.bodyEnd));
  const body = (r) => bodies.get(pcssNorm(r.selector, false) + "|" + (r.media ? pcssNorm(r.media, true) : ""));
  for (const k of Object.keys(R.values)) {
    const spec = R.values[k];
    if (!spec.set) continue;
    const set = R.sets[spec.set] || [];
    st.on[k] = set.some((r) => (body(r) || "").trim() !== "");
    if (spec.fill) st.fill = (R.sets[spec.fill] || []).some((r) => (body(r) || "").trim() !== "");
    if (spec.icons && st.on[k]) for (const r of set) { const m = r.css.includes("\\f52a") && /content:\s*"\\([0-9a-f]{4,5})"/i.exec(body(r) || ""); if (m) st.icon = m[1].toLowerCase(); }
  }
  const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const toks = Object.values(R.values).flatMap((s) => (s.set ? [] : [s.token, s.minus2])).filter(Boolean);
  const pool = R.rules.concat(...Object.values(R.sets));
  for (const k of Object.keys(R.values)) {
    const spec = R.values[k];
    if (spec.set || spec.script) continue;
    for (const r of spec.read ? pool.filter((x) => x.selector === spec.read) : pool) {
      const decl = r.css.split(";").find((d) => d.includes(spec.token));
      const b = decl && body(r);
      if (!b) continue;
      const prop = decl.slice(0, decl.indexOf(":")).trim();
      let pat = esc(decl.slice(decl.indexOf(":") + 1).trim()).split(esc(spec.token)).join("\u0000");
      for (const t of toks) if (t !== spec.token) pat = pat.split(esc(t)).join("[^;]+?");
      const m = new RegExp("(?:^|[;{\\s])" + esc(prop) + "\\s*:\\s*" + pat.split("\u0000").join("([^;]+?)") + "\\s*(?:;|$)", "i").exec(b);
      const v = m && m[1].trim();
      if (v && (spec.px ? /^\d+px$/.test(v) && Number.parseInt(v, 10) >= spec.min && Number.parseInt(v, 10) <= spec.max : PCSS_COLOUR.test(v))) { st.vals[k] = spec.px ? Number.parseInt(v, 10) : v; break; }
    }
  }
  return st;
}
// `required` lives in the Home page's content_footer_html as one tagged script; the rest of that field is left alone.
const PCSS_REQ_TAG = /\n?<script data-bd-recipe="hero\.search_box" data-required="([^"]*)">[\s\S]*?<\/script>/g;
function pcssReqNow(foot) {
  const m = new RegExp(PCSS_REQ_TAG.source).exec(String(foot || ""));
  if (!m) return false;
  if (m[1] === "all") return true;
  const n = m[1].split(" ").map(Number);
  return Array.from({ length: Math.max(...n) }, (_, i) => (n.includes(i + 1) ? true : null));
}
function pcssReqFoot(R, foot, req) {
  const rest = String(foot || "").replace(PCSS_REQ_TAG, "");
  const want = req === true ? "all" : (req || []).map((x, i) => (x === true ? i + 1 : 0)).filter(Boolean).join(" ");
  return want ? (rest ? rest + "\n" : "") + R.values.required.script.replace("%REQ%", want) : rest;
}
// The recipe as the page has it now: the looks that are on and every value in use (the default where the site set none).
function pcssRecipeNow(R, cur, foot) {
  const st = pcssRecipeState(R, cur);
  const values = {};
  if (R.values.required) values.required = pcssReqNow(foot);
  for (const k of Object.keys(R.values)) if (!R.values[k].set && !R.values[k].script) values[k] = st.vals[k] !== undefined ? (R.values[k].px ? st.vals[k] + "px" : st.vals[k]) : ((t) => (/^\d+px$/.test(t) || PCSS_COLOUR.test(t) ? t : "default"))(R.values[k].token.replace(/^calc\((\d+px)\)$/, "$1"));
  return { looks_on: Object.keys(st.on).filter((k) => st.on[k]), values };
}
// field_icons as a list: field N's icon replaces the glyph of its own icon, or is added where it has none, and its text
// starts 50px in on every state. false removes them; an entry left null, or a field past the list, keeps its rules.
function pcssFieldIcons(list, cur) {
  if (list !== false && !list.some(Boolean)) return [];
  const n4 = ":not(#_):not(#__):not(#___):not(#____)";
  const out = [];
  for (let n = 1; n <= 8; n++) {
    const e = list === false ? false : list[n - 1];
    if (e === null || e === undefined) continue;
    const of = `:nth-child(${n} of :not(.clearfix, [type="hidden"], script, style, .hidden-xs.hidden-sm))`;
    const slot = [`#first_container form:has(.btn_home_search):not(:has(> .row)) > ${of}`, `#first_container form:has(.btn_home_search) > .row > ${of}`];
    const sel = (suffix) => slot.map((p) => p + suffix).join(", ");
    const glyph = e && e.hex ? `content: "\\${e.hex}" !important; font-family: "bootstrap-icons" !important; font-size: 18px !important; font-weight: normal !important; line-height: 1 !important;` : "";
    if (!e || e.hex) {
      out.push([{ selector: sel(`:not(:has(.input-group-addon))${n4}::before`), css: glyph && `${glyph} position: absolute !important; top: 50% !important; inset-inline-start: 20px !important; transform: translateY(-50%) !important; z-index: 4; pointer-events: none; color: rgb(136, 136, 136);` }, !!glyph]);
      out.push([{ selector: sel(" .input-group-addon i:not(#_):not(#__)::before"), css: glyph }, !!glyph]);
      out.push([{ selector: sel(" .dropdown-menu li .text > i:not(#_):not(#__)::before"), css: glyph && `content: "\\${e.hex}" !important; font-family: "bootstrap-icons" !important;` }, !!glyph]);
      out.push([{ selector: sel(" :is(input.form-control, select.form-control, .bootstrap-select > .dropdown-toggle, .select2-choice):not(#_):not(#__):not(#___)"), css: glyph && "padding-inline-start: 50px !important;" }, !!glyph]);
    }
    if (!e || e.color) for (const s of [` .input-group-addon${n4}:not(#_____)`, `${n4}:not(#_____)::before`]) out.push([{ selector: sel(s), css: e ? `color: ${e.color} !important;` : "" }, !!e]);
  }
  // Slot rules saved before label-only wrappers were skipped in the count: removed when the page still has them.
  for (const r of out.slice()) {
    const old = { ...r[0], selector: r[0].selector.split(", .hidden-xs.hidden-sm)").join(")"), css: "" };
    if (old.selector !== r[0].selector) out.push([old, false]);
  }
  return out.filter(([r, on]) => on || cur.includes(r.selector));
}
function pcssRecipe(args, cur) {
  if (args.recipe === undefined || args.recipe === null) return { args };
  if (args.rules !== undefined) return { refused: ["Send recipe or rules, not both."] };
  if (args.seo_id !== undefined && args.seo_id !== null && args.seo_id !== "") return { refused: ["A recipe is saved on the Home page: leave seo_id out."] };
  const b = dsLoad().m.blocks.find((x) => x.id === String(args.recipe) && x.recipe);
  if (!b) return { refused: [`No recipe named ${String(args.recipe).slice(0, 60)}. The recipe is hero.search_box.`] };
  const R = b.recipe;
  const vals = args.values === undefined || args.values === null ? {} : args.values;
  if (typeof vals !== "object" || Array.isArray(vals)) return { refused: [`values is an object: ${Object.keys(R.values).join(", ")}.`] };
  const wipe = args.remove === true;
  if (args.remove !== undefined && args.remove !== true) return { refused: ["remove is true or left out."] };
  if (wipe && Object.keys(vals).length) return { refused: ["Send remove: true without values."] };
  const swaps = [];
  const lookOn = {};
  let fieldIcons = [];
  let required;
  let fill;
  if (wipe) { fieldIcons = false; required = false; }
  for (const k of Object.keys(vals)) {
    const spec = R.values[k];
    if (!spec) return { refused: [`values takes ${Object.keys(R.values).join(", ")}; ${String(k).slice(0, 40)} is not one of them.`] };
    const v = vals[k];
    if (spec.script) {
      if (v !== true && v !== false && !(Array.isArray(v) && v.length <= 8 && v.every((e) => e === true || e === false || e === null))) return { refused: [`${k} is true for every field, false for none, or a list with one entry per field in order: true, or null to leave that field optional.`] };
      required = v;
      continue;
    }
    if (spec.set) {
      if (spec.fields && Array.isArray(v)) {
        const bad = `${k} is true, false or a list with one entry per field in order: a Bootstrap Icons name, {icon, color}, {color}, or null to leave that field as it is.`;
        if (v.length > 8) return { refused: [bad] };
        for (const e of v) {
          if (e === null || e === "") { fieldIcons.push(null); continue; }
          const o = typeof e === "string" ? { icon: e } : e;
          if (typeof o !== "object" || Array.isArray(o) || Object.keys(o).some((x) => x !== "icon" && x !== "color") || (o.icon === undefined && o.color === undefined)) return { refused: [bad] };
          const hex = o.icon === undefined ? null : R.icons && R.icons[String(o.icon).trim().replace(/^(bi )?bi-/, "")];
          if (o.icon !== undefined && !hex) return { refused: [`${String(o.icon).slice(0, 40)} is not a Bootstrap Icons 1.13.1 name. Use the name from <i class="bi bi-NAME">.`] };
          if (o.color !== undefined && (typeof o.color !== "string" || !PCSS_COLOUR.test(o.color.trim()))) return { refused: [`color is a colour: rgb(R, G, B), rgba(R, G, B, A) or #hex.`] };
          fieldIcons.push({ hex, color: o.color === undefined ? null : o.color.trim() });
        }
        lookOn[k] = true;
        continue;
      }
      if (spec.fields && v === false) fieldIcons = false;
      if (spec.fields && (v === true || v === false)) fill = v;
      if (spec.icons && typeof v === "string") {
        const hex = R.icons && R.icons[v.trim().replace(/^(bi )?bi-/, "")];
        if (!hex) return { refused: [`${k} is true, false or a Bootstrap Icons name such as search or arrow-right; ${String(v).slice(0, 40)} is not one.`] };
        swaps.push(["\\f52a", "\\" + hex]);
        lookOn[k] = true;
        continue;
      }
      if (v !== true && v !== false) return { refused: [`${k} is true or false.`] };
      lookOn[k] = v;
      continue;
    }
    if (v === "default") continue;
    if (spec.px) {
      const n = Number(typeof v === "string" ? v.trim().replace(/px$/i, "") : v);
      if (!Number.isInteger(n) || n < spec.min || n > spec.max) return { refused: [`${k} is a whole number of pixels from ${spec.min} to ${spec.max}, or "default".`] };
      if (k === "title_gap" && n !== 20 && args.user_named !== true && parseInt(String((pcssRecipeNow(R, cur).values || {}).title_gap), 10) !== n) return { refused: ["title_gap is 20. Send another value only with user_named: true, when the user names the space under the sub-title."] };
      swaps.push([spec.token, n + "px"]);
      if (spec.minus2) swaps.push([spec.minus2, n - 2 + "px"]);
    } else {
      if (typeof v !== "string" || !PCSS_COLOUR.test(v.trim())) return { refused: [`${k} is a colour: rgb(R, G, B), rgba(R, G, B, A) or #hex, or "default".`] };
      swaps.push([spec.token, v.trim()]);
    }
  }
  const st = pcssRecipeState(R, cur);
  for (const k of Object.keys(R.values)) {
    if (Object.prototype.hasOwnProperty.call(vals, k)) continue;
    const spec = R.values[k];
    if (spec.script) continue;
    if (spec.set) {
      if (!st.on[k] || wipe) continue;
      lookOn[k] = true;
      if (spec.icons && st.icon && st.icon !== "f52a") swaps.push(["\\f52a", "\\" + st.icon]);
    } else if (st.vals[k] !== undefined) {
      swaps.push([spec.token, spec.px ? st.vals[k] + "px" : st.vals[k]]);
      if (spec.px && spec.minus2) swaps.push([spec.minus2, st.vals[k] - 2 + "px"]);
    }
  }
  // Joined turned on without a word on dividers brings the dividers with it; a page already joined keeps what it has.
  if (vals.joined === true && !st.on.joined && !Object.prototype.hasOwnProperty.call(vals, "dividers") && R.values.dividers) lookOn.dividers = true;
  // Open lists follow the field text size unless the call or the page gives them their own; "default" sends a value back to the recipe's. A token that holds another
  // (the font size holds the height) is swapped first, so the shorter one cannot break it.
  const fontNow = Object.prototype.hasOwnProperty.call(vals, "font_size") ? (vals.font_size === "default" ? undefined : parseInt(String(vals.font_size), 10)) : st.vals.font_size;
  const listOwn = Object.prototype.hasOwnProperty.call(vals, "list_font_size") ? vals.list_font_size !== "default" : (st.vals.list_font_size !== undefined && st.vals.list_font_size !== st.vals.font_size);
  if (R.values.list_font_size && !listOwn) {
    for (let i = swaps.length - 1; i >= 0; i--) if (swaps[i][0] === R.values.list_font_size.token) swaps.splice(i, 1);
    if (fontNow !== undefined) swaps.push([R.values.list_font_size.token, fontNow + "px"]);
  }
  swaps.sort((a, b) => b[0].length - a[0].length);
  // A look that is off, and a rule an earlier version saved (`retired`), is sent with empty css, which removes it.
  const looks = Object.keys(R.values).filter((k) => R.values[k].set);
  const fillOn = !wipe && (fill === undefined ? st.fill : fill);
  const all = R.rules.map((r) => [r, !wipe]).concat(...looks.map((k) => (R.sets[R.values[k].set] || []).map((r) => [r, lookOn[k] === true])), (R.retired || []).map((r) => [r, false]), ((R.values.field_icons && R.values.field_icons.fill && R.sets[R.values.field_icons.fill]) || []).map((r) => [r, fillOn]), pcssFieldIcons(fieldIcons, String(cur || "")));
  // A rule that is off and not on the page is left out: sending it empty would remove nothing.
  const present = new Set();
  const scanned = pcssScan(String(cur || ""));
  if (scanned && !scanned.error) for (const x of scanned.rules) present.add(x.sel + "|" + x.at);
  const key = (r) => pcssNorm(r.selector, false) + "|" + (r.media ? pcssNorm(r.media, true) : "");
  // Every token is swapped in one pass, so a value equal to another token (radius 56 with height 56) is not swapped again.
  const rules = all.filter(([r, on]) => on || present.has(key(r))).map(([r, on]) => {
    let css = on ? r.css : "";
    swaps.forEach(([from], i) => { css = css.split(from).join(`\u0001${i}\u0001`); });
    css = css.replace(/\u0001(\d+)\u0001/g, (m, i) => swaps[Number(i)][1]);
    return r.media ? { selector: r.selector, media: r.media, css } : { selector: r.selector, css };
  });
  const own = new Set(all.map(([r]) => key(r)));
  return { args: { rules }, recipe: b.id, own, font: Object.prototype.hasOwnProperty.call(vals, "font_size"), layout: ["joined", "button_below"].some((k) => Object.prototype.hasOwnProperty.call(vals, k)), wipe, radius: Object.prototype.hasOwnProperty.call(vals, "radius"), looks: looks.filter((k) => lookOn[k] === true), flush_on: lookOn.flush === true && !st.on.flush, ...(required !== undefined ? { foot: (f) => pcssReqFoot(R, f, required) } : {}) };
}
const PCSS_HAND_MSG = "These rules on the page were written by hand and break the hero search: they set the spacing of the bar or the button, which overrides inset, height and radius, or give the bar a corner over 28px where it stacks, which makes it an oval, or put the fields side by side on phones, where they stack, or set the button's width where it stacks, which pushes it past the bar, or set the corners of the bar, a field or the button, which the recipe rounds from its radius value so each fits inside the other (keep those only when the user asked for that shape), or give the bar, a field or the button corners of different sizes (keep those only when the user asked for that shape), or draw a field or button icon by hand, or move a field's text over for one, which field_icons and button_icon do. Remove each one: call updatePageCss with rules, each with its selector, its media when listed, and css set to \"\".";
// Rules on the page, outside the recipe, that set the search bar's or button's spacing: they override inset, height and radius.
function pcssHeroHandRules(css, own) {
  const scan = pcssScan(String(css || ""));
  if (!scan || scan.error) return [];
  const out = [];
  for (const r of scan.rules) {
    if (own.has(r.sel + "|" + r.at)) continue;
    const selector = String(css).slice(r.selStart, r.bodyStart - 1).replace(/\s+/g, " ").trim();
    const body = String(css).slice(r.bodyStart, r.bodyEnd);
    if (pcssHeroBreaks(selector, pcssDecls(body), r.at)) out.push(r.at ? { selector, media: r.at } : { selector });
  }
  return out;
}

// A hand corner the user asked for (user_named) is saved with this, so the list and the cleanup leave its corners alone.
const PCSS_CLEAN_MSG = "These declarations, written by hand on the hero search, broke the search recipe and were taken out of their rules; the rest of each rule stays. Tell the user what changed in plain words. If the user had asked for one of these corner shapes, send that rule again with user_named: true and it is kept from then on.";
// The wrappers BD prints around the homepage hero search.
const PCSS_HERO_SCOPE = /#first_container|\.hero_section_container|\.homepage_settings|\.search_box(?![\w-])/;
const PCSS_USER_NAMED = "--bd-user-named: 1";
// field_icons writes one rule per field slot, each part starting at the form (or its .row) > :nth-child(N of …): the recipe's own.
function pcssHeroBreaks(selector, decls, at) {
  if (pcssSplitCommas(selector).every((p) => ["#first_container form:has(.btn_home_search):not(:has(> .row)) > :nth-child(", "#first_container form:has(.btn_home_search) > .row > :nth-child("].some((x) => p.trim().startsWith(x)))) return false;
  const asked = decls.some((d) => /^--bd-user-named\s*:/i.test(d.trim()));
  const body = decls.join("; ");
  return pcssHeroGeometry(selector, body) || pcssHeroBarCorner(selector, body, at) || pcssHeroPhoneCols(selector, decls, at) || pcssHeroBtnWidth(selector, decls, at) || pcssHeroIcon(selector, decls) || (!asked && (pcssHeroCorner(selector, decls, at) || pcssHeroUneven(selector, decls) || pcssHeroDivider(selector, decls))) || (asked && !pcssWide(at) && pcssHeroUneven(selector, decls));
}
// A recipe write takes out of hand rules the declarations that break the search (spacing, corners, icons drawn by
// hand) and keeps the rest of each rule; a rule or @media group left empty goes. Returns the new text and what went.
// A rule that also names elements outside the search is split, and those keep every declaration. With font_size in
// the call, a font-size written by hand on a field or the button goes too, so the text of all of them changes together.
function pcssHeroClean(css, own, font, layout, wipe, radius) {
  const scan = pcssScan(String(css || ""));
  if (!scan || scan.error) return { css, removed: [] };
  const edits = [];
  const removed = [];
  const gone = new Set();
  const nl = css.includes("\r\n") ? "\r\n" : "\n";
  for (const r of scan.rules) {
    if (r.nested || own.has(r.sel + "|" + r.at)) continue;
    const selector = css.slice(r.selStart, r.bodyStart - 1).replace(/\s+/g, " ").trim();
    const decls = pcssDecls(css.slice(r.bodyStart, r.bodyEnd)).map((d) => d.trim()).filter(Boolean);
    const brk = (ds) => pcssHeroBreaks(selector, ds, r.at) || (!!font && ds.some((d) => /^font-size\s*:/i.test(d)) && pcssHeroCorner(selector, ["border-radius: 0"], "")) || (!!layout && pcssHeroRowFlow(selector, ds)) || (!!wipe && pcssSplitCommas(selector).some((p) => p.includes("form:has(.btn_home_search)"))) || (!!radius && pcssHeroCorner(selector, ds, r.at));
    if (!brk(decls)) continue;
    const named = decls.filter((d) => /^--bd-user-named\s*:/i.test(d));
    let keep = decls.filter((d) => !brk([d].concat(named)));
    if (brk(keep) || (/::?(?:before|after)/i.test(selector) && !keep.some((d) => /^content\s*:/i.test(d)))) keep = [];
    const parts = pcssSplitCommas(selector).map((p) => p.trim());
    const hero = parts.filter((p) => p.includes("form:has(.btn_home_search)"));
    const other = parts.filter((p) => !p.includes("form:has(.btn_home_search)"));
    removed.push({ selector: hero.join(", "), ...(r.at ? { media: r.at } : {}), css: decls.filter((d) => !keep.includes(d)).join("; ") + ";" });
    if (other.length) {
      const pad = r.group >= 0 ? "  " : "";
      const block = (sel, ds) => pad + sel + " {" + nl + ds.map((d) => pad + "  " + d + ";").join(nl) + nl + pad + "}";
      edits.push({ start: r.selStart, end: r.end, text: block(other.join(", "), decls).slice(pad.length) + (keep.length ? nl + block(hero.join(", "), keep) : "") });
    } else if (keep.length) {
      const ind = r.group >= 0 ? "    " : "  ";
      edits.push({ start: r.bodyStart, end: r.bodyEnd, text: nl + keep.map((d) => ind + d + ";").join(nl) + nl + (r.group >= 0 ? "  " : "") });
    } else {
      gone.add(r);
      edits.push({ start: pcssCutStart(css, r.selStart), end: r.end, text: "", rule: r });
    }
  }
  for (const g of scan.groups) {
    const inside = scan.rules.filter((r) => r.selStart > g.bodyStart && r.end <= g.end);
    if (!inside.length || !inside.every((r) => gone.has(r)) || scan.groups.some((h) => h !== g && h.preStart > g.bodyStart && h.end <= g.end)) continue;
    for (let i = edits.length - 1; i >= 0; i--) if (edits[i].rule && inside.includes(edits[i].rule)) edits.splice(i, 1);
    edits.push({ start: pcssCutStart(css, g.preStart), end: g.end, text: "" });
  }
  let out = css;
  for (const e of edits.sort((a, b) => b.start - a.start)) out = out.slice(0, e.start) + e.text + out.slice(e.end);
  return { css: out, removed };
}
// A bar shape the user named on desktop carries the fields and the button with it: each inner corner is the bar's
// corner less the inset, as the recipe draws them, so a pill button never sits in a square end. Removing the shape removes both.
const PCSS_NEST_SEL = "#first_container form:has(.btn_home_search) :is(input.form-control, select.form-control, .bootstrap-select > .dropdown-toggle, .select2-choice, .btn_home_search)" + PCSS_HERO_OWN;
function pcssNestCorners(entries, css) {
  const out = entries.slice();
  let inset = "8px";
  try { const R = dsLoad().m.blocks.find((x) => x.id === "hero.search_box").recipe; const v = pcssRecipeState(R, css).vals.inset; if (v !== undefined) inset = v + "px"; } catch { inset = "8px"; }
  for (const e of entries) {
    if (!pcssWide(e.media) || !pcssHeroParts(e.selector).some((x) => x.bar)) continue;
    const sel = pcssNorm(PCSS_NEST_SEL, false);
    if (out.some((x) => x.sel === sel && x.at === e.at)) continue;
    const c = e.decls.includes(PCSS_USER_NAMED) && pcssHeroUneven(e.selector, e.decls) ? pcssCorners(e.decls) : null;
    const inner = (v) => ((u) => `max(calc(${u} / 4), calc(${u} - 1px - ${inset}))`)(/^[\d.]+$/.test(v) ? v + "px" : v);
    if (c) out.push({ selector: PCSS_NEST_SEL, media: e.media, at: e.at, sel, decls: [`border-radius: ${[c.tl, c.tr, c.br, c.bl].map((v) => inner(v || "0px")).join(" ")} !important`, PCSS_USER_NAMED], hasAfter: false, after: undefined, whole: false });
    else if (css.includes(PCSS_NEST_SEL) && (!e.decls.length || e.whole || e.decls.some((d) => /^border(?:-[a-z]+)*-radius\s*:/i.test(d)))) out.push({ selector: PCSS_NEST_SEL, media: e.media, at: e.at, sel, decls: [], hasAfter: false, after: undefined, whole: false });
  }
  return out;
}
// A page that already holds the search recipe takes its current rules, with the site's own values, on any write, so a
// site whose recipe was saved by an older release gets the later fixes the first time anything touches its CSS.
function pcssRecipeRefresh(css) {
  let R;
  try { R = dsLoad().m.blocks.find((x) => x.id === "hero.search_box").recipe; } catch { return css; }
  if (!R || R.rules.filter((r) => r.css && css.includes(r.selector)).length < 3) return css;
  const rec = pcssRecipe({ recipe: "hero.search_box", values: {} }, css);
  if (rec.refused || !rec.args) return css;
  const v = pcssValidate(rec.args, { rules: 200, selector: 600 });
  if (v.refused || !v.entries) return css;
  const p = pcssPlan(css, v.entries, false);
  return p.refused || p.next === undefined ? css : p.next;
}
const PCSS_REFRESHED_MSG = "The homepage search's recipe rules were from an older release and were brought up to the current one, with every value the site had set kept. Nothing the user sees changes except fixes made since.";
// The joined search bar is filled with the field background; a button in it drawn see-through (glass) or in a colour
// close to its text shows that fill, and its words and icon disappear. Under 1.5:1 they cannot be seen and it is refused;
// a weaker contrast is the owner's colour choice. An image or gradient, or a see-through bar over the photo, is not judged.
function pcssRgb(v) {
  const m = /rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})\s*(?:,\s*([\d.]+)\s*)?\)/i.exec(v);
  if (m) return [Number(m[1]), Number(m[2]), Number(m[3]), m[4] === undefined ? 1 : Number(m[4])];
  const h = /#([0-9a-f]{3}|[0-9a-f]{6})\b/i.exec(v);
  if (!h) return /\bwhite\b/i.test(v) ? [255, 255, 255, 1] : /\bblack\b/i.test(v) ? [0, 0, 0, 1] : /\btransparent\b/i.test(v) ? [0, 0, 0, 0] : null;
  const x = h[1].length === 3 ? h[1].split("").map((c) => c + c).join("") : h[1];
  return [parseInt(x.slice(0, 2), 16), parseInt(x.slice(2, 4), 16), parseInt(x.slice(4, 6), 16), 1];
}
function pcssLum(c) {
  const l = c.slice(0, 3).map((x) => { const y = x / 255; return y <= 0.03928 ? y / 12.92 : Math.pow((y + 0.055) / 1.055, 2.4); });
  return 0.2126 * l[0] + 0.7152 * l[1] + 0.0722 * l[2];
}
function pcssHeroContrast(entries, css) {
  const out = [];
  let fill = null;
  try {
    const R = dsLoad().m.blocks.find((x) => x.id === "hero.search_box").recipe;
    const st = pcssRecipeState(R, css);
    if (!st.on.joined) return out;
    fill = pcssRgb(String(st.vals.field_background || R.values.field_background.token));
  } catch { return out; }
  if (!fill || fill[3] < 1) return out;
  for (const e of entries) {
    if (!e.decls.length || !pcssSplitCommas(e.selector).some((p) => p.includes("form:has(.btn_home_search)") && /\.btn_home_search(?![\w-])[^\s>+~]*$/.test(p.trim().replace(/:has\((?:[^()]|\([^()]*\))*\)/g, "")))) continue;
    if (e.decls.some((d) => /^background(?:-image)?\s*:/i.test(d) && /gradient\(|url\(/i.test(d)) || e.decls.some((d) => /^background-image\s*:/i.test(d) && !/:\s*none\b/i.test(d))) continue;
    const get = (re) => { const d = e.decls.find((x) => re.test(x)); return d ? pcssRgb(d.slice(d.indexOf(":") + 1)) : null; };
    const fg = get(/^color\s*:/i), bg = get(/^background(?:-color)?\s*:/i);
    if (!fg || !bg) continue;
    const a = bg[3];
    const shown = [0, 1, 2].map((i) => Math.round(bg[i] * a + fill[i] * (1 - a)));
    const L1 = pcssLum(fg), L2 = pcssLum(shown);
    const ratio = (Math.max(L1, L2) + 0.05) / (Math.min(L1, L2) + 0.05);
    if (ratio < 1.5) out.push("`" + e.selector.slice(0, 160) + "` gives the search button rgb(" + fg.slice(0, 3).join(", ") + ") text and icon on a background that shows as rgb(" + shown.join(", ") + "), " + (a < 1 ? "because it is see-through over the search bar's rgb(" + fill.slice(0, 3).join(", ") + ") fill, " : "") + "a contrast of " + ratio.toFixed(1) + ":1, so the button's words and icon cannot be seen. Give it a solid background that contrasts with its text, or a text colour that contrasts with the bar; a glass look reads only over a dark photo or video, not inside a light bar.");
  }
  return out;
}
// Only the joined look gives the hero search form (or its .row) corners and a fill; otherwise the form is a square
// container around separate fields and button, and a hand background, border or shadow on it draws a square panel.
// Joined, the bar is the form only when it has no > .row (Property Search has one): a fill on the bare form is square there.
const PCSS_HERO_BAR = "#first_container form:has(.btn_home_search):not(:has(> .row)):not(#_#_#_#_#_#_), #first_container form:has(.btn_home_search) > .row:not(#_#_#_#_#_#_)";
function pcssHeroBare(entries, css) {
  let joined;
  try {
    joined = pcssRecipeState(dsLoad().m.blocks.find((x) => x.id === "hero.search_box").recipe, css).on.joined;
  } catch { return []; }
  const end = joined ? /\bform$/ : /\bform(?:\s*>\s*\.row)?$/;
  const e = entries.find((x) => x.decls.length && pcssPaints(x.decls) && pcssSplitCommas(x.selector).some((p) => p.includes("form:has(.btn_home_search)") && !(joined && /:not\(:has\(\s*>\s*\.row\s*\)\)/.test(p)) && end.test(p.trim().replace(/:(?:has|not)\((?:[^()]|\([^()]*\))*\)/g, ""))));
  if (!e) return [];
  const sel = "`" + e.selector.slice(0, 160) + "` gives the hero search form a " + pcssPaints(e.decls);
  return [joined
    ? sel + ", but in searches whose form holds a .row (Property Search and others) the bar is that .row, not the form, so this draws a square panel behind the rounded bar. Send the rule on the bar, which fits every search layout: `" + PCSS_HERO_BAR + "`."
    : sel + ", but this search is not joined: its fields and button are separate pieces and the form around them has no corners, so this draws a square panel behind them. For one bar (a pill), first call updatePageCss {recipe: \"hero.search_box\", values: {joined: true}}, then send the rule on the bar: `" + PCSS_HERO_BAR + "`. Otherwise colour the fields and the button themselves."];
}
// The recipe's first write brings its whole look (pill fields, sizes, layout). A call that only changes the icons of
// fields whose text label prints BD's icon (Beds fa-bed) gets the glyph swap for those icons instead (60030).
function pcssLabelSwap(a, css, html) {
  const v = a && a.values;
  if (!html || a.user_named === true || /form:has\(\.btn_home_search\)/.test(String(css || "")) || !v || Object.keys(v).join() !== "field_icons" || !Array.isArray(v.field_icons)) return null;
  const R = dsLoad().m.blocks.find((x) => x.id === "hero.search_box").recipe;
  const parts = (pcssHeroFields(html) || [])[0] || [];
  const rules = [];
  for (let i = 0; i < v.field_icons.length; i++) {
    const e = v.field_icons[i];
    if (e === null || e === "" || e === undefined) continue;
    const o = typeof e === "string" ? { icon: e } : e;
    const hex = o && o.icon !== undefined ? R.icons[String(o.icon).trim().replace(/^(bi )?bi-/, "")] : null;
    const names = ((/\(([^)]*)\)/.exec(String(parts[i] || "")) || [])[1] || "").split(", ").filter(Boolean);
    let own = null;
    for (const n of names) {
      const at = html.search(new RegExp(`<select\\b[^>]*\\bname=["']${n.replace(/[^\w-]/g, "\\$&")}["']`, "i"));
      const m = at >= 0 ? /<option\b[^>]*>\s*<i\b[^>]*class=["'][^"']*\b((?:fa|glyphicon|bi)-[a-z0-9-]+)/i.exec(html.slice(at, html.indexOf("</select>", at))) : null;
      if (m) own = m[1];
    }
    if (!hex || !own) return null;
    rules.push(`{selector: "#first_container i.${own}::before", css: 'content: "\\${hex}" !important; font-family: "bootstrap-icons" !important;${o.color ? ` color: ${o.color} !important;` : ""}'}`);
  }
  return rules.length ? `The search recipe is not on this homepage, and turning it on restyles the whole search (field shape, sizes, layout); this call only changes icons, and each of those fields already shows BD's icon from its text label. Swap those icons alone: updatePageCss {rules: [${rules.join(", ")}]}. Send the recipe when the user asks for the search's look to change, or with user_named: true when they asked for the recipe's look.` : null;
}
// A glyph swap written on BD's label icon (`#first_container i.fa-bed::before`, the plain-search path) reaches only the open
// list once the recipe draws the field's icon: it becomes that field's recipe icon and is removed, so both show it (60030).
function pcssLabelFold(css, html, vals) {
  const scan = pcssScan(String(css || ""));
  if (!html || !scan || scan.error) return [];
  const R = dsLoad().m.blocks.find((x) => x.id === "hero.search_box").recipe;
  const hexes = new Set(Object.values(R.icons).map((h) => String(h).toLowerCase()));
  const swaps = new Map();
  for (const r of scan.rules) {
    if (r.at || r.nested) continue;
    const selector = css.slice(r.selStart, r.bodyStart - 1).replace(/\s+/g, " ").trim();
    const m = /^#first_container i\.((?:fa|glyphicon|bi)-[a-z0-9-]+)::?before$/i.exec(selector);
    const body = css.slice(r.bodyStart, r.bodyEnd);
    const hex = /content\s*:\s*["']\\([0-9a-f]{4,5})["']/i.exec(body);
    if (!m || !hex || !/font-family\s*:\s*["']?bootstrap-icons/i.test(body) || !hexes.has(hex[1].toLowerCase())) continue;
    const c = /(?:^|;)\s*color\s*:\s*([^;!]+)/i.exec(body);
    swaps.set(m[1].toLowerCase(), { selector, hex: hex[1].toLowerCase(), color: c && PCSS_COLOUR.test(c[1].trim()) ? c[1].trim() : null });
  }
  if (!swaps.size) return [];
  const given = Array.isArray(vals.field_icons) ? vals.field_icons : [];
  const list = [];
  const drop = new Set();
  ((pcssHeroFields(html) || [])[0] || []).forEach((p, i) => {
    for (const n of ((/\(([^)]*)\)/.exec(String(p)) || [])[1] || "").split(", ").filter(Boolean)) {
      const at = html.search(new RegExp(`<select\\b[^>]*\\bname=["']${n.replace(/[^\w-]/g, "\\$&")}["']`, "i"));
      const own = at >= 0 ? /<option\b[^>]*>\s*<i\b[^>]*class=["'][^"']*\b((?:fa|glyphicon|bi)-[a-z0-9-]+)/i.exec(html.slice(at, html.indexOf("</select>", at))) : null;
      const s = own && swaps.get(own[1].toLowerCase());
      if (!s) continue;
      drop.add(s.selector);
      const e = given[i];
      const o = e && typeof e === "object" ? e : null;
      if ((typeof e === "string" && e.trim()) || (o && o.icon !== undefined)) continue;
      list[i] = { hex: s.hex, color: o && o.color !== undefined ? null : s.color };
    }
  });
  return pcssFieldIcons(list, String(css)).map(([r]) => r).concat([...drop].map((selector) => ({ selector, css: "" })));
}
async function updatePageCss(config, args) {
  const fail = (message, extra) => ({ status: "error", message, ...(extra || {}) });
  const pre = args && args.recipe !== undefined && args.recipe !== null ? await pcssReadPage(config, null) : null;
  if (pre && pre.error) return fail("Nothing was written. " + pre.error);
  // The Home page is the seo_type home record, whatever its id: a recipe call naming that page's own seo_id is the same call.
  if (pre && /^\s*\d+\s*$/.test(String(args.seo_id)) && String(Number(args.seo_id)) === pre.seo_id) { args = { ...args }; delete args.seo_id; }
  const rec = pcssRecipe(args || {}, pre ? pre.css : "");
  if (rec.refused) return fail("Nothing was written. " + rec.refused.join(" "), { refused: rec.refused });
  const html = pre ? await pcssHomeHtml(String(config.apiUrl || "")) : null;
  const swap = pre ? pcssLabelSwap(args, pre.css, html) : null;
  if (swap) return fail("Nothing was written. " + swap, { refused: [swap] });
  const fold = rec.recipe && rec.looks.includes("field_icons") ? pcssLabelFold(pre.css, html, (args && args.values) || {}) : [];
  args = fold.length ? { ...rec.args, rules: rec.args.rules.concat(fold) } : rec.args;
  // The recipe sends BD's own measured rules: it may send more and longer rules than a hand-written call.
  const checked = pcssValidate(args, rec.recipe ? { rules: 200, selector: 600 } : undefined);
  if (checked.refused) return fail("Nothing was written. " + checked.refused.join(" "), { refused: checked.refused });
  let seoId = null;
  if (args.seo_id !== undefined && args.seo_id !== null && args.seo_id !== "") {
    if (!/^\d+$/.test(String(args.seo_id)) || Number(args.seo_id) < 1) {
      return fail(`Nothing was written. No page with seo_id ${String(args.seo_id).slice(0, 40)}.`);
    }
    seoId = String(Number(args.seo_id));
  }
  const siteKey = String(config.apiUrl || "");
  const prior = _pcssQueues.get(siteKey) || Promise.resolve();
  const run = prior.catch(() => {}).then(async () => {
    for (let attempt = 0; attempt < 2; attempt++) {
      const page = await pcssReadPage(config, seoId);
      if (page.error) return fail("Nothing was written. " + page.error);
      const R = page.css;
      const clean = rec.recipe ? pcssHeroClean(R, rec.own, rec.font, rec.layout, rec.wipe, rec.radius) : { css: R, removed: [] };
      const base = rec.recipe ? clean.css : pcssRecipeRefresh(clean.css);
      const unread = rec.recipe ? [] : pcssHeroContrast(checked.entries, base).concat(pcssHeroBare(checked.entries, base));
      if (unread.length) return fail("Nothing was written. " + unread.join(" "), { refused: unread });
      const plan = pcssPlan(base, rec.recipe ? checked.entries : pcssNestCorners(checked.entries, base), !rec.recipe);
      if (plan.refused) return fail("Nothing was written. " + plan.refused.join(" "), { refused: plan.refused });
      const foot = rec.foot ? rec.foot(page.foot) : page.foot;
      const footSent = foot === page.foot ? undefined : foot;
      const out = {
        status: "success",
        seo_id: Number(page.seo_id),
        ...(rec.recipe ? { recipe: rec.recipe, rules_in_recipe: args.rules.filter((r) => r.css).length, looks_on: rec.looks } : {}),
        results: plan.results,
        chars_before: R.length,
        chars_after: plan.next.length,
        ...(rec.foot ? { required: pcssReqNow(foot), required_saved_in: "content_footer_html" } : {}),
      };
      const hand = pcssHeroHandRules(plan.next, rec.recipe ? rec.own : pcssRecipeKeys());
      if (hand.length) out.hand_rules = { message: PCSS_HAND_MSG, rules: hand };
      if (clean.removed.length) out.hand_removed = { message: PCSS_CLEAN_MSG, rules: clean.removed };
      if (base !== clean.css) out.recipe_refreshed = PCSS_REFRESHED_MSG;
      if (plan.next === R && footSent === undefined) {
        return { ...out, written: false, message: "Nothing to change: the page's CSS already matches.", notes: PCSS_NOTES };
      }
      const again = await pcssReadPage(config, page.seo_id);
      if (again.error) return fail("Nothing was written. " + again.error);
      if (again.css !== R || again.foot !== page.foot) continue;
      const slot = await acquireMutateSlot(config.apiKey);
      if (slot.error) return fail("Nothing was written. " + slot.error);
      const wrote = await pcssWrite(config, page.seo_id, plan.next, footSent);
      if (wrote.error) return fail(wrote.error);
      const stored = await pcssReadPage(config, page.seo_id).catch((err) => ({ error: String((err && err.message) || err) }));
      if (!stored.error && (stored.css !== plan.next || stored.foot !== foot)) {
        const back = await pcssWrite(config, page.seo_id, R, footSent === undefined ? undefined : page.foot);
        const check = back.error ? { error: back.error } : await pcssReadPage(config, page.seo_id);
        const restored = !check.error && check.css === R && check.foot === page.foot;
        return fail(
          "The site did not store the CSS as sent. " + (restored ? "The previous CSS was put back." : "Putting the previous CSS back FAILED - read the page's content_css and restore it by hand."),
          { rolled_back: restored, stored_equals_sent: false }
        );
      }
      const refresh = await autoRefreshCache(config, AUTO_REFRESH_SCOPE.updateWebPage);
      out.written = true;
      out.stored_equals_sent = stored.error ? "unverified" : true;
      if (stored.error) out.message = "The site accepted the write, but the page could not be read again to confirm it. " + stored.error;
      annotateAutoRefresh(out, refresh);
      if (plan.undo.length) out.undo = Object.assign({ seo_id: Number(page.seo_id), rules: plan.undo }, rec.recipe ? { recipe_undo: true } : {});
      out.notes = PCSS_NOTES;
      if (rec.flush_on) out.design_settings = await updateDesignSettings(config, { settings: { custom_32: "0" } }).catch((err) => ({ status: "error", message: String((err && err.message) || err) }));
      return out;
    }
    return fail("Nothing was written. This page's CSS changed while it was being read. Call again.");
  });
  _pcssQueues.set(siteKey, run);
  return run;
}

// ---------------------------------------------------------------------------
// Synthetic tool: getDesignSettings — read-only. Serves the site's design settings
// one block at a time through `openapi/design-settings-map.json` (labels, options,
// rules) joined with the stored values. Sends GET requests only.
// Mirrored in Worker `src/index.ts` (ds* functions). Keep in sync.
// ---------------------------------------------------------------------------
const nodeCrypto = require("crypto");
const DS_TTL_MS = 60000;
const DS_TYPES = { sel: "choice", text: "text", area: "multi-line text", html: "rich text", code: "code", embed: "embed", color: "color", font: "font", icon: "icon", img: "image", ids: "ids", hidden: "hidden" };
// The menus a header or main menu setting takes: the same rule as the Design Settings selects and the plan's member menu.
const DS_MENU_PICK = "Accepts a menu whose `menu_name` or `menu_title` contains \"header\" or \"main\" (any case).";
// The name rule alone: a menu_name, and "header" or "main" in its menu_name or menu_title.
function dsMenuNameFits(r) {
  return String(r.menu_name == null ? "" : r.menu_name) !== "" && [r.menu_name, r.menu_title].some((t) => /header|main/.test(String(t == null ? "" : t).toLowerCase()));
}
// What the admin selects offer: the name rule, and the menu is enabled (menu_active 1).
function dsMenuFits(r) {
  return String(r.menu_active) === "1" && dsMenuNameFits(r);
}
const DS_SITE_TOOLS = { post_types: "listPostTypes", plans: "listMembershipPlans", sidebars: "listSidebars", top_categories: "listTopCategories", sub_categories: "listSubCategories", menus: "listMenus" };
const DS_POST_KINDS = { single: "single-image", multi: "multi-image", digital: "digital product" };
const DS_WHY = { refuse: "Never written as a design setting." };
const DS_ADDON_NOTE = "Add-on status cannot be read through the API: a setting or option with needs_addon does nothing unless that add-on is active on the site.";
const DS_ADDON_UNKNOWN = "The site does not report the status of an add-on marked unknown: a setting or option that needs it does nothing unless it is active.";
const DS_PERMISSION = /does not have permission/i;
const DS_CC_REF = /^homepage_content_([2-9]|10)$/;
const DS_CC_FORMAT = "<div>[widget=<site widget name>]</div> or empty; create the widget first with createWidget";
const DS_NOT_STORED = "not yet; writing it creates it";
const _dsCache = new Map();
let _dsLoaded = null;

function dsLoad() {
  if (_dsLoaded) return _dsLoaded;
  const m = JSON.parse(fs.readFileSync(path.join(__dirname, "openapi", "design-settings-map.json"), "utf8"));
  const idx = new Map();
  const names = new Set();
  for (const b of m.blocks) {
    for (const f of b.fields) idx.set(f.n, { f, opts: typeof f.o === "string" ? m.sets[f.o.slice(1)] : f.o });
    for (const n of dsBlockNames(b)) names.add(n);
  }
  _dsLoaded = { m, idx, names };
  return _dsLoaded;
}

// Stored names a block covers; the rows block expands {row} and section_{N}_* to all 15 rows.
function dsBlockNames(b) {
  if (!b.rows) return b.fields.map((f) => f.n);
  const out = [];
  b.rows.forEach((row, i) => {
    for (const f of b.fields) out.push(f.n === "{row}" ? row : f.n.split("{N}").join(String(b.N[0] + i)));
  });
  return out;
}

function dsExpand(m, v) {
  if (typeof v !== "string") return v;
  for (const k of Object.keys(m.pre || {})) if (v.startsWith(k)) return m.pre[k] + v.slice(k.length);
  return v;
}

// A homepage row stores Custom Content 1 as "Homepage Content"; the option value is the widget name.
function dsRowValue(m, v) {
  const s = v === undefined || v === null ? "" : String(v);
  return s === "Homepage Content" ? dsExpand(m, "D:Custom Content 1") : dsExpand(m, s);
}

function dsStrip(v) {
  return String(v).replace(/\\([\s\S]?)/g, (all, c) => (c === "0" ? "\0" : c));
}

// The admin's colour picker turns a hex default into rgb; show it in the form a write takes.
function dsColourShown(f, v) {
  const h = f.t === "color" && typeof v === "string" ? /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(v) : null;
  if (!h) return v;
  const x = h[1].length === 3 ? h[1].split("").map((c) => c + c).join("") : h[1];
  return `rgb(${parseInt(x.slice(0, 2), 16)}, ${parseInt(x.slice(2, 4), 16)}, ${parseInt(x.slice(4, 6), 16)})`;
}

function dsDupWhy(ids) {
  return `Stored more than once on this site (ids ${ids.join(", ")}). Nothing can change it until the extra rows are removed: ask the site owner to have BD support keep one.`;
}

// Port of the map's gen/conditions.cjs with no facts supplied: a site:, addon: or visitor
// clause is "cannot tell" (null). An empty value reads as d; a missing row as dnew, else d.
function dsRead(ds, values, name) {
  if (/^(site:|addon:|visitor)/.test(name)) return undefined;
  const x = ds.idx.get(name);
  let v = values[name];
  if ((v === undefined || v === null) && x && x.f.dnew !== undefined) v = x.f.dnew;
  else if ((v === undefined || v === null || v === "") && x && x.f.d !== undefined) v = x.f.d;
  return dsExpand(ds.m, v === undefined || v === null ? "" : String(v));
}

function dsMeta(ds, values, name, key) {
  const x = ds.idx.get(name);
  if (!x || !x.opts) return undefined;
  const cur = dsRead(ds, values, name);
  const o = x.opts.find((p) => dsExpand(ds.m, p[0]) === cur);
  return o && o[2] ? o[2][key] : undefined;
}

function dsEvaluate(ds, clauses, values) {
  if (!Array.isArray(clauses)) return null;
  const m = ds.m;
  let unknown = false;
  for (const c of clauses) {
    let r;
    if (c[0] === "rows" && c[1] === "has") {
      const rb = m.blocks.find((b) => b.rows);
      const want = dsExpand(m, c[2]);
      r = !!rb && rb.rows.some((n) => dsRowValue(m, values[n]) === want);
    } else if (c[1] === "absent_or_contains") {
      r = null;
    } else if (c[0] === "any") {
      const rs = c[1].map((x) => dsEvaluate(ds, [x], values));
      r = rs.includes(true) ? true : rs.includes(null) ? null : false;
    } else {
      const op = c[1];
      const cur = dsRead(ds, values, c[0]);
      const list = (Array.isArray(c[2]) ? c[2] : [c[2]]).map((v) => dsExpand(m, v));
      if (cur === undefined) r = null;
      else if (op === "=") r = cur === list[0];
      else if (op === "!=") r = cur !== list[0];
      else if (op === "in") r = list.includes(cur);
      else if (op === "not_in") r = !list.includes(cur);
      else if (op === "kind") r = list.includes(dsMeta(ds, values, c[0], "kind"));
      else if (op === "not_kind") r = !list.includes(dsMeta(ds, values, c[0], "kind"));
      else if (op === "pt") r = list.includes(dsMeta(ds, values, c[0], "pt"));
      else r = null;
    }
    if (r === false) return false;
    if (r === null) unknown = true;
  }
  return unknown ? null : true;
}

function dsWording(ds, name, val) {
  if (val === "") return "empty";
  const x = ds.idx.get(name);
  const o = x && x.opts ? x.opts.find((p) => dsExpand(ds.m, p[0]) === val) : null;
  if (o) return o[1];
  if (x && x.f.r) return x.f.unit ? `${val} ${x.f.unit}` : val;
  return JSON.stringify(val);
}

function dsSay(ds, values, c) {
  if (c[0] === "rows" && c[1] === "has") return `no homepage row holds ${dsWording(ds, "{row}", dsExpand(ds.m, c[2]))}`;
  if (c[0] === "any") return c[1].map((x) => dsSay(ds, values, x)).join(" and ");
  const x = ds.idx.get(c[0]);
  if (!x || /^(site:|addon:|visitor)/.test(c[0])) return JSON.stringify(c);
  return `${x.f.l} is ${dsWording(ds, c[0], dsRead(ds, values, c[0]))}`;
}

// A rule in words, only when it is a definite false: the clauses that fail, stated as the current values.
function dsWhile(ds, clauses, values) {
  if (!clauses || dsEvaluate(ds, clauses, values) !== false) return undefined;
  const out = [];
  for (const c of clauses) {
    if (dsEvaluate(ds, [c], values) !== false) continue;
    const s = dsSay(ds, values, c);
    if (!out.includes(s)) out.push(s);
  }
  return out.join(" and ");
}

function dsOptionsFrom(site) {
  if (site === "menus:header_or_main") return `listMenus. ${DS_MENU_PICK}`;
  const i = site.indexOf(":");
  const k = i < 0 ? site : site.slice(0, i);
  const rest = i < 0 ? "" : site.slice(i + 1);
  const tool = DS_SITE_TOOLS[k] || k;
  if (!rest) return tool;
  if (k === "post_types") return `${tool}, ${rest.split("|").map((p) => DS_POST_KINDS[p] || p).join(" or ")} types`;
  return `${tool}, ${rest}`;
}

// One setting. `values` holds the real stored names; `rv` is what the rules read (the rows
// block maps its template names onto one row). `part`: "def" (no value), "val" (no options), or both.
// `notes` collects the add-ons named and carries the stored-twice ids (`dupIds`).
function dsSetting(ds, f, name, label, values, rv, notes, part) {
  const m = ds.m;
  const s = { name, label, type: f.r ? "number-choice" : DS_TYPES[f.t] || f.t };
  if (DS_CC_REF.test(name)) {
    s.type = "widget reference";
    s.format = DS_CC_FORMAT;
  }
  if (part !== "val") {
    const opts = typeof f.o === "string" ? m.sets[f.o.slice(1)] : f.o;
    const list = opts ? opts.map((o) => {
      const e = [dsExpand(m, o[0]), o[1]];
      const meta = o[2] || {};
      const extra = {};
      if (meta.addon) { extra.needs_addon = meta.addon; notes.addon.add(meta.addon); }
      const hid = meta.show && rv ? dsWhile(ds, meta.show, rv) : undefined;
      if (hid) extra.hidden_in_admin_while = hid;
      if (Object.keys(extra).length) e.push(extra);
      else if (e[0] === e[1]) return e[0];
      return e;
    }) : null;
    if (f.r) {
      s.range = { min: f.r[0], max: f.r[1], step: f.r[2] };
      if (f.unit) s.range.unit = f.unit;
      if (list) s.range.also = list;
    } else if (list) s.options = list;
    if (f.site) s.options_from = dsOptionsFrom(f.site);
  }
  if (part !== "def") {
    const has = Object.prototype.hasOwnProperty.call(values, name);
    if (has) {
      s.value = values[name];
      const tl = /^%%%([A-Za-z0-9_]+)(~[a-z]+)?%%%$/.exec(String(values[name]));
      const lt = tl ? dsLabelText(notes && notes.labels, tl[1]) : null;
      if (lt !== null && tl) {
        s.shows = lt;
        s.text_label = `${tl[1]}: this setting prints that text label. A new text for this setting is sent as literal text in this setting.`;
      } else if (tl) s.text_label = `Prints the site's text label ${tl[1]} (no tool reads its text). A new text for this setting is sent as literal text in this setting.`;
    }
    else {
      s.value = "";
      s.stored = DS_NOT_STORED;
    }
    const sees = dsShowHide(f, typeof f.o === "string" ? m.sets[f.o.slice(1)] : f.o);
    const held = has ? String(values[name]) : "";
    if (sees && held === "") s.now = `${sees.empty} by default`;
    else if (sees && (held === sees.shown || held === sees.hidden)) s.now = held === sees.shown ? "shown" : "hidden";
    if (!has || values[name] === "") {
      let shown;
      let from;
      if (!has && f.dnew !== undefined) shown = dsExpand(m, f.dnew);
      else if (!has && f.dnewfrom) from = f.dnewfrom;
      else if (f.d !== undefined) shown = dsExpand(m, f.d);
      else if (f.dfrom) from = f.dfrom;
      if (from) shown = dsRead(ds, values, from);
      if (shown !== undefined && shown !== "") {
        s.shows_as = dsColourShown(f, shown);
        if (from) s.shows_as_from = from;
      }
    }
  }
  if (part !== "val") {
    if (f.t === "color") s.format = name === "post_image_bg_color" ? "rgba(R, G, B, A)" : "rgb(R, G, B)";
    if (f.t === "font") s.format = "one font family name, such as Open Sans";
    if (f.addon) { s.needs_addon = f.addon; notes.addon.add(f.addon); }
  }
  if (part !== "def") {
    const hid = dsWhile(ds, f.show, rv);
    if (hid) s.hidden_in_admin_while = hid;
    const idle = dsWhile(ds, f.used, rv);
    if (idle) s.no_visible_effect_while = idle;
  }
  if (part !== "val") {
    if (f.refuse) { s.writable = false; s.why = DS_WHY.refuse; }
    const note = f.note_by ? dsBy(ds, f.note_by, values) || f.note : f.note;
    if (note) s.note = note;
    if (f.l === "Linked Post Type") s.note = (s.note ? s.note + " " : "") + DS_LINKED;
    if (f.h) s.help = f.h;
    if (f.who) s.visitors = f.who;
    if (f.max) s.max_length = f.max;
  }
  if (part !== "def" && notes.dupIds[name]) { s.writable = false; s.why = dsDupWhy(notes.dupIds[name]); }
  return s;
}

// Each add-on named in the block: "active" / "not active" from the site, "unknown" when the site does not report it.
function dsAddons(out, notes, addons) {
  if (!notes.addon.size) return;
  if (!addons) { out.notes = [DS_ADDON_NOTE]; return; }
  const st = {};
  for (const e of notes.addon) for (const a of e.split(/[,|]/)) st[a] = addons[a] === true ? "active" : addons[a] === false ? "not active" : "unknown";
  out.addons = st;
  if (Object.values(st).includes("unknown")) out.notes = [DS_ADDON_UNKNOWN];
}

// A text chosen by the current value of one setting (the hero type): {n, v: {value: text}, kind: {option kind: text}, else}.
function dsBy(ds, by, values) {
  const cur = dsRead(ds, values, by.n);
  const key = Object.keys(by.v).find((k) => dsExpand(ds.m, k) === cur);
  if (key) return by.v[key];
  const opt = (ds.idx.get(by.n).opts || []).find((o) => dsExpand(ds.m, o[0]) === cur);
  const kind = opt && opt[2] && by.kind ? by.kind[opt[2].kind] : undefined;
  return kind || by.else;
}

// BD's Homepage widget gives each row a class from its stored value (hs-recent-members); a site copy of that widget may not.
function dsRowCss(ds, b, values, css) {
  const want = dsExpand(ds.m, b.widget);
  const rb = ds.m.blocks.find((x) => x.id === "home.rows");
  const n = rb ? rb.rows.find((r) => dsRowValue(ds.m, values[r]) === want) : undefined;
  let v = n ? String(values[n]) : b.id === "content.1" ? "Homepage Content" : want;
  for (const p of ["Bootstrap Theme - Display - ", "Bootstrap Theme - Homepage - "]) v = v.split(p).join("");
  const cls = "hs-" + v.replace(/[A-Z]/g, (c) => c.toLowerCase()).replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  return css.replace(/\.homepage-sections > (div:has\([^()]*\)|\.custom-homepage-content( \([^()]*\))?)/g, `.homepage-sections > .${cls}`);
}

// Display Post Details, shared by every streaming section: the hover reveal and Card View are this setting, not CSS.
const DS_POST_DETAILS = [" Display Post Details (streaming_info_display) is On Hover: each post is a photo whose title, text and button show only on hover. always_show shows them over the photo; card_view makes cards with the photo on top and the title, text and button below. It applies to every streaming section.", " Display Post Details (streaming_info_display) is Always Show: the title, text and button show over the photo. card_view makes cards with the photo on top and the title, text and button below. It applies to every streaming section."];
// A widget that draws a homepage section: its look is the homepage CSS (the block names the selectors); a copy changes what it shows.
function dsSectionOf(name) {
  const ds = dsLoad();
  const b = ds.m.blocks.find((x) => x.widget && /^section./.test(x.id) && dsExpand(ds.m, x.widget) === name);
  return b ? ` "${name}" draws the homepage section ${b.title} (getDesignSettings block ${b.id}): its look is set with updatePageCss on the selectors that block names; a copy is for changing how it draws its own kind of records, and other content in its row is another section.` : "";
}
// Homepage sections: a section's look is the homepage CSS, and a Streaming section shows the kind of post its title names.
const DS_SECTION_CSS = " Style these selectors with updatePageCss (the homepage CSS). Customize the section's widget only to change how it draws its own kind of records (which of their fields, the markup); other content in its row is another section (in_row). A background asked for on a homepage section goes on the Row selector (the row's own div): the row's top and bottom spacing settings are padding on that div, so its colour holds the spacing. A background on an element inside the row leaves the spacing outside the colour and puts the content on the colour's top edge; the fix for that is to move the background to the Row selector and remove it from that element, not to add padding.";
// The row record's note: what a row shows is its content setting, and another kind of content is another section, never this one's widget.
const dsInRow = (title, N, setting) => `${title} is in row ${N} because ${setting} names its widget. Other content in this row (members, events, jobs or posts of any type, reviews, categories, a Custom Content block) is one write: updateDesignSettings with ${setting} set to that section's widget name from choices, such as "Bootstrap Theme - Display - Recent Events": the bare name, without a [widget=] wrapper. Each section reads, sorts and hides its own kind of records, so this section's widget and settings are not changed for it.`;
const DS_LINKED = "Two steps show a kind of post in a homepage row. 1: the row's content setting (in_row) names that kind's Streaming section. 2: that section's Linked Post Type picks which post type of that kind it reads. This setting never changes the section's kind: each section reads, sorts and hides posts its own kind's way.";
// Streaming card columns are Bootstrap col-* divs that stack on a phone (and slides when the carousel is on).
const DS_CARD_COLUMNS = " The cards' columns come from this block's Results Per Row setting and stack one per row on a phone. Set the number of columns with that setting. Do not set display, grid, flex or width on the cards' container or on their col-* column divs: that keeps the cards side by side on a phone and breaks the carousel.";
// The block's selectors for the site's current state: per hero type (css_by), plus the inline title colour and the Card View photo.
function dsCss(ds, b, values) {
  let css = b.css_by ? dsBy(ds, b.css_by, values) : b.css || null;
  if (!css) return null;
  if (b.css_tc && values[b.css_tc]) css += ` Its title colour (${b.css_tc}) is an inline style: override it with !important.`;
  if (b.css_pic) {
    css += dsRead(ds, values, "streaming_info_display") === "card_view"
      ? " Card View is on: the photo is .pic::before, drawn above .pic-caption inside .pic, which hides overflow and is as tall as the two together: a height or min-height on .pic::before or .pic-caption pushes the caption text past the card edge, where it is cut off."
      : " The photo is the inline background-image of .pic; a script sets its height, so a CSS height loses." + DS_POST_DETAILS[dsRead(ds, values, "streaming_info_display") === "always_show" ? 1 : 0];
    css += DS_CARD_COLUMNS;
  }
  if (String(b.id).indexOf("section.") === 0) css += DS_SECTION_CSS;
  if (b.markup_by) {
    const t = dsBy(ds, b.markup_by, values);
    if (t && typeof t === "object") css += ` Markup: ${String(values[b.markup_by.l] || "") === "horizontal" ? t.horizontal : t.vertical}`;
  }
  return css;
}

// Recent Events: the order visitors get. While the recurring_events add-on is off the widget reverses every date sort;
// a value never saved sorts by start date, soonest first.
const DS_EVENT_SORT = { ASC: ["posted", "ASC"], DESC: ["posted", "DESC"], "date-start-asc": ["start date", "ASC"], "date-start-desc": ["start date", "DESC"], "date-end-asc": ["end date", "ASC"], "date-end-desc": ["end date", "DESC"] };
function dsEventsOrder(values, addons) {
  const has = Object.prototype.hasOwnProperty.call(values, "custom_285");
  if (!has) return "Soonest start date first (custom_285 has never been saved).";
  const v = values.custom_285;
  if (v === "RAND()") return "Random.";
  const s = DS_EVENT_SORT[v];
  if (!s) return null;
  const say = (dir) => (s[0] === "posted" ? (dir === "ASC" ? "oldest posted first" : "newest posted first") : `${dir === "ASC" ? "earliest" : "latest"} ${s[0]} first`);
  const flip = s[1] === "ASC" ? "DESC" : "ASC";
  const on = addons ? addons.recurring_events : undefined;
  const cap = (t) => t.charAt(0).toUpperCase() + t.slice(1);
  if (on === true) return `${cap(say(s[1]))} (custom_285 ${v}, recurring_events add-on active).`;
  if (on === false) return `${cap(say(flip))} (custom_285 ${v}: the recurring_events add-on is off, so the widget reverses it).`;
  return `${cap(say(flip))} while the recurring_events add-on is off (the widget reverses date sorts), ${say(s[1])} while it is active; the site does not report that add-on.`;
}

// Hero extra content: the two site widgets the homepage prints inside the hero. One list request, kept as long as the read cache.
const DS_EXTRA = ["Bootstrap Theme - Homepage Search - Extra Content Above", "Bootstrap Theme - Homepage Search - Extra Content Below"];
// Writes that break the homepage hero are refused with the way that works: editing or copying BD's homepage layout widget,
// editing a disabled copy (BD prints no widget named "DISABLED - ..."), and a second shortcode for an Extra Content widget,
// which already prints by itself inside the hero.
const HERO_LAYOUT = "Bootstrap Theme - Homepage";
const HERO_EXTRA_SC = /\[widget=\s*Bootstrap Theme - Homepage Search - Extra Content (Above|Below)\s*\]/i;
const HERO_LAYOUT_NO = `${HERO_LAYOUT} is the homepage layout, which BD keeps current: it is never edited or copied. Content beside the hero text: a site widget named in the design setting secondary_hero_content_homepage (getDesignSettings block hero.secondary). Extra Content Above or Below: change that widget's own widget_style.`;
const HERO_EXTRA_NO = "[widget=Bootstrap Theme - Homepage Search - Extra Content Above] and [widget=... Extra Content Below] print by themselves inside the homepage hero, under both hero columns; a second shortcode prints the widget twice. To place or align one, change that widget's own widget_style (getDesignSettings block hero.secondary).";
async function heroWriteGuard(config, tool, args) {
  if ((tool !== "updateWidget" && tool !== "createWidget") || !args || typeof args !== "object") return null;
  let current = "";
  if (tool === "updateWidget" && /^\d+$/.test(String(args.widget_id ?? ""))) {
    const r = await makeRequest(config, "GET", `/api/v2/data_widgets/get/${Number(args.widget_id)}`, null, null).catch(() => null);
    const row = r && r.body && (Array.isArray(r.body.message) ? r.body.message[0] : r.body.message && typeof r.body.message === "object" ? r.body.message : null);
    const off = r && r.body && typeof r.body.message === "string" ? r.body.message.match(/^The widget "(DISABLED - .+)" is an internal widget/) : null;
    current = row && row.widget_name ? String(row.widget_name) : off ? off[1] : "";
  }
  const named = typeof args.widget_name === "string" ? args.widget_name.trim() : "";
  if ([named, current, typeof args.copy_of === "string" ? args.copy_of.trim() : ""].some((n) => dsfKey(n) === dsfKey(HERO_LAYOUT) || dsfKey(n) === dsfKey("DISABLED - " + HERO_LAYOUT))) return [HERO_LAYOUT_NO];
  // Without widget_id the name sent is the widget that is written to.
  const target = current || (tool === "updateWidget" && !/^\d+$/.test(String(args.widget_id ?? "")) ? named : "");
  if (/^DISABLED - /i.test(target) && (named === "" || /^DISABLED - /i.test(named))) return [`${target} is a disabled copy: BD prints no widget whose name starts with "DISABLED - ", so a change to it shows nowhere. Change the widget the page prints.`];
  if (DS_EXTRA.some((n) => dsfKey(n) === dsfKey(current || named))) return null;
  const text = ["widget_data", "widget_style", "widget_javascript"].map((f) => (typeof args[f] === "string" ? args[f] : "")).join("\n") + (Array.isArray(args.replace) ? args.replace.map((e) => (e && typeof e.with === "string" ? e.with : "")).join("\n") : "");
  return HERO_EXTRA_SC.test(text) ? [HERO_EXTRA_NO] : null;
}
const DS_EXTRA_LINE = "A site widget named exactly \"Bootstrap Theme - Homepage Search - Extra Content Above\" (or \"... Extra Content Below\") prints inside the hero for every hero type except Blank and the maps, in .homepage_settings > .col-md-12 after the title columns; a search box or call to action placed under sits between the two. Use it for hero markup no setting offers.";
const _dsExtraCache = new Map();
async function dsHeroExtra(config) {
  const key = dsCacheKey(config);
  const hit = _dsExtraCache.get(key);
  let found = null;
  if (hit && Date.now() - hit.at < DS_TTL_MS) found = hit.found;
  else {
    try {
      const r = await makeRequest(config, "GET", "/api/v2/data_widgets/get", { property: "widget_name", property_value: "Bootstrap Theme - Homepage Search - Extra Content%", property_operator: "like", limit: 25 }, null);
      const body = r && r.body;
      if (r && r.status === 200 && body && typeof body === "object" && (body.status === "success" || / not found$/.test(String(body.message)))) {
        const rows = Array.isArray(body.message) ? body.message : [];
        found = DS_EXTRA.map((n) => {
          const site = rows.find((w) => w && w.widget_name === n && w.widget_id && !udsYes(w.is_default));
          if (site) return `site ${site.widget_id}`;
          return rows.some((w) => w && w.widget_name === n) ? "bd" : "none";
        });
        _dsExtraCache.set(key, { at: Date.now(), found });
      }
    } catch {
      found = null;
    }
  }
  if (!found) return DS_EXTRA_LINE;
  return `${DS_EXTRA_LINE} On this site: ${dsHookSay(found)}.`;
}
function dsHookSay(found) {
  return DS_EXTRA.map((n, i) => {
    const at = i ? "Below" : "Above";
    const f = found[i];
    if (/^site /.test(f)) return `${at}: site widget ${f.slice(5)}, edit it with updateWidget`;
    if (f === "bd") return `${at}: only BD's empty placeholder, so createWidget with exactly that name (a site widget replaces BD's widget of the same name; not a name clash)`;
    return `${at}: none, so createWidget with exactly that name`;
  }).join("; ");
}

// A label's text from `context.labels`, or null when absent or still holding an unresolved %token%.
function dsLabelText(labels, name) {
  const t = labels && typeof labels === "object" ? labels[name] : undefined;
  return typeof t === "string" && !/%[A-Za-z0-9_~]+%/.test(t) ? t : null;
}

// Homepage text lookup (getDesignSettings `find`) and the widgets the homepage rows name. Shared shape with the
// Worker (`src/index.ts`): `get(path, query)` resolves to {status, body} and never throws.
const DSF_WIDGET_REF = /\[widget=([^[\]%<>]+)\]/g;
const DSF_CODE = ["widget_data", "widget_style", "widget_javascript"];
const DSF_PAGE_FIELDS = ["content", "content_css", "content_head", "content_footer_html", "title", "meta_desc"];
// A find about the search form gets a pointer to the hero's own search: a row widget with a form of its own can match first.
const DSF_SEARCH_WORDS = /\b(search(es|ing)?|fields?|buttons?|location|category|keywords?|drop-?downs?)\b/i;
const DSF_MARKUP = new Set(["widget_data", "content", "content_footer_html", "menu_name", "html", "area", "text"]);
const DSF_TEXT_TYPES = new Set(["text", "area", "html", "code", "embed", "img"]);
const DSF_SETTING_BLOCKS = new Set(["general.header", "general.logo", "general.footer", "general.announcement", "code.css", "code.head", "code.footer"]);
// The home page record's own width option, which no design setting holds.
const DS_FULL_WIDTH = /full[ -]?(screen|width|bleed)|edge[ -]to[ -]edge|page width|boxed/i;
function dsPageOpt(home) {
  return { page: "home", seo_id: Number(home.seo_id), option: "Full Screen Page Width", on: String(home.content_layout) === "1", set: "updateWebPage {seo_id, content_layout}: 1 on, 0 off. On, the homepage's Custom Content sections run edge to edge." };
}
const DSF_MAX_HITS = 10;
const DSF_ALL_SAY = " (several occurrences: add nth from the hit, or all:true for every one)";
const DSF_MAX_WIDGETS = 20;
const DSF_MAX_PAGES = 5;
const DSF_HINT = "No editable text matched. Member, post and category text: their own tools. Section titles, buttons: that section's block. BD text labels (Search Now): admin only. A look the owner describes in their own words (a ring, a circle, a glow, a box): find the CSS properties that draw it, one or several: border outline box-shadow border-radius background.";
const DSF_SLIDE_76 = "As the hero image it shows when custom_77 = 1, the hero type is not Blank or a map, and the slideshow is off, set to 0, or set to 2 on phones (2 means desktop only).";
const DSF_SLIDE_76_OFF = "As the hero image it shows when custom_77 = 1 and the hero type is not Blank or a map (the slideshow add-on is off).";
const DSF_SLIDE_76_ON = "As the hero image it shows when custom_77 = 1, the hero type is not Blank or a map, and custom_78 is 0 (or 2, on phones).";
const DSF_SLIDES_OFF = "The background slideshow add-on is off on this site: these settings have no effect.";
const DSF_SLIDES_ON = "Add-on active: the slideshow runs while custom_78 is 1, or 2 on desktop (phones keep the single hero image), and replaces the single hero image.";
const _dsfWidgetCache = new Map();

function dsfRefs(text) {
  const out = [];
  const s = String(text || "");
  let m;
  DSF_WIDGET_REF.lastIndex = 0;
  while ((m = DSF_WIDGET_REF.exec(s))) out.push(m[1].trim());
  return out;
}

// The Custom Content value as the overview reports it: a widget reference, legacy HTML, or empty.
function dsfCcRef(v) {
  const s = v === undefined || v === null ? "" : String(v).trim();
  if (!s) return { empty: true };
  const m = /^(?:<(?:p|div)>)?\[widget=([^[\]%<>]+)\](?:<\/(?:p|div)>)?$/.exec(s);
  return m ? { name: m[1].trim() } : { html: true };
}

// BD's widget() lowercases the name and the _ci column ignores case and trailing spaces, so [widget=promo video] prints
// "Promo Video". A map of widget names keyed that way; the rows keep the site's own spelling.
const dsfKey = (n) => String(n === undefined || n === null ? "" : n).trim().toLowerCase();
class DsfNames extends Map {
  get(k) { return super.get(dsfKey(k)); }
  has(k) { return super.has(dsfKey(k)); }
  set(k, v) { return super.set(dsfKey(k), v); }
}

// Every site widget (is_default false), name -> row with code. One request per 100 widgets, kept as long as the read cache.
// A page that could not be read (rate limit) leaves the list partial and failed, and is not cached.
async function dsfSiteWidgets(key, get) {
  const hit = _dsfWidgetCache.get(key);
  if (hit && Date.now() - hit.at < DS_TTL_MS) return hit.p;
  const p = (async () => {
    const ok = (r) => r && r.status === 200 && r.body && typeof r.body === "object" && (r.body.status === "success" || / not found$/.test(String(r.body.message)));
    // next_page is a number where pages are numbers, else a cursor; a plain number sent to a cursor list reads as no rows.
    const list = async (q, done) => {
      const first = await get("/api/v2/data_widgets/get", q);
      if (!ok(first)) return null;
      const rows = Array.isArray(first.body.message) ? first.body.message.slice() : [];
      const total = Number(first.body.total_pages) || 1;
      const pages = done && done(rows) ? 1 : Math.min(total, DSF_MAX_PAGES);
      let failed = false;
      if (pages > 1) {
        const page = (n) => (/^\d+$/.test(String(first.body.next_page)) ? n : btoa(`${n}*_*${q.limit}`));
        const more = await Promise.all(Array.from({ length: pages - 1 }, (x, i) => get("/api/v2/data_widgets/get", Object.assign({ page: page(i + 2) }, q))));
        for (const r of more) if (ok(r) && Array.isArray(r.body.message)) rows.push(...r.body.message); else failed = true;
      }
      return { rows, requests: pages, partial: failed || (pages > 1 && total > DSF_MAX_PAGES), failed };
    };
    let got = await list({ property: "is_default", property_value: "false", limit: 100 });
    if (!got) return { error: true, requests: 1 };
    let requests = got.requests;
    if (!got.rows.length) {
      const all = await list({ limit: 100 }, (rows) => rows.some((w) => w && "is_default" in w));
      if (all) { requests += all.requests; got = all; }
    }
    const byName = new DsfNames();
    for (const w of got.rows) if (w && w.widget_id && !udsYes(w.is_default) && !byName.has(w.widget_name)) byName.set(w.widget_name, w);
    return { byName, requests, partial: got.partial, failed: got.failed };
  })().catch(() => ({ error: true, requests: 1 }));
  const entry = { at: Date.now(), p };
  _dsfWidgetCache.set(key, entry);
  p.then((r) => { if ((r.error || r.failed) && _dsfWidgetCache.get(key) === entry) _dsfWidgetCache.delete(key); });
  return p;
}

// The site's copy of a widget, from the site widget list already read (no request), or null.
async function dsfCachedCopy(key, name) {
  const hit = _dsfWidgetCache.get(key);
  if (!hit || Date.now() - hit.at >= DS_TTL_MS) return null;
  const ws = await hit.p;
  const w = ws && ws.byName ? ws.byName.get(name) : null;
  return w ? Number(w.widget_id) : null;
}

// BD's widgets behind the homepage sections, name -> row with code. One list request, kept as long as the read cache.
const _dsfMasterCache = new Map();
async function dsfMasters(key, names, get) {
  if (!names.length) return new Map();
  const k = `${key}\n${names.join("\n")}`;
  const hit = _dsfMasterCache.get(k);
  if (hit && Date.now() - hit.at < DS_TTL_MS) return hit.p;
  const p = (async () => {
    const r = await get("/api/v2/data_widgets/get", { property: "widget_name", property_value: names.join(","), property_operator: "in", limit: 50 });
    if (!r || r.status !== 200 || !r.body || !Array.isArray(r.body.message)) return null;
    const out = new Map();
    for (const w of r.body.message) if (w && udsYes(w.is_default) && names.includes(w.widget_name) && !out.has(w.widget_name)) out.set(w.widget_name, w);
    return out;
  })().catch(() => null);
  const entry = { at: Date.now(), p };
  _dsfMasterCache.set(k, entry);
  p.then((r) => { if (!r && _dsfMasterCache.get(k) === entry) _dsfMasterCache.delete(k); });
  return p;
}

async function dsfHomePage(get) {
  const r = await get("/api/v2/list_seo/get", { property: "seo_type", property_value: "home", limit: 1 });
  const row = r && r.status === 200 && r.body && Array.isArray(r.body.message) ? r.body.message[0] : null;
  return row && typeof row === "object" ? row : null;
}

// Homepage CSS rules that already hit a block's selectors keep styling a customised widget's markup.
const DS_PCSS_WIDE = new Set([".container", ".row", ".clearfix", ".btn", ".form-group", ".form-control", ".form-inline", ".form-horizontal", ".input-group", ".homepage_settings"]);
function dsPageCssOn(blockCss, pageCss) {
  const css = typeof pageCss === "string" ? pageCss : "";
  const toks = [...new Set(String(blockCss).match(/(?<![\w-])[.#][A-Za-z_][\w-]*/g) || [])].filter((t) => !DS_PCSS_WIDE.has(t) && !/^\.col-/.test(t));
  if (!css.trim() || !toks.length) return null;
  const scan = pcssScan(css);
  if (scan.error) return null;
  const has = (sel, t) => {
    for (let i = sel.indexOf(t); i >= 0; i = sel.indexOf(t, i + 1)) if (!/[\w-]/.test(sel.charAt(i + t.length))) return true;
    return false;
  };
  const hits = scan.rules.filter((r) => toks.some((t) => has(r.sel, t)));
  if (!hits.length) return null;
  const imp = hits.filter((r) => /!important/i.test(css.slice(r.bodyStart, r.bodyEnd))).length;
  const sels = [...new Set(hits.map((r) => String(r.sel)))];
  return `The homepage CSS has ${hits.length} rule${hits.length === 1 ? "" : "s"} on this block's selectors${imp ? ` (${imp} with !important)` : ""}; they also apply to a customised widget's markup. Read: getWebPage include_code=1 on the home WebPage; change or remove: updatePageCss. ${sels.slice(0, 6).map((x) => x.slice(0, 120)).join("; ")}${sels.length > 6 ? `; +${sels.length - 6} more` : ""}`;
}

// A site widget's own CSS wins over Design Settings colours, so the overview lists the hued colours each one uses
// (most used first); white, black and greys are left out.
function dsfColors(css) {
  const n = new Map();
  for (const m of String(css || "").matchAll(/(?:rgba?|hsla?)\([^()]*\)|#[0-9a-f]{6}\b|#[0-9a-f]{3}\b/gi)) {
    const c = m[0].toLowerCase().replace(/\s+/g, "");
    const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/.exec(c);
    const v = hex ? (hex[1].length === 3 ? hex[1].split("").map((x) => parseInt(x + x, 16)) : [0, 2, 4].map((k) => parseInt(hex[1].slice(k, k + 2), 16))) : /^rgba?\(/.test(c) ? c.slice(c.indexOf("(") + 1, -1).split(",").slice(0, 3).map(Number) : null;
    if (v && v.length === 3 && v.every((x) => Number.isFinite(x)) && Math.max(...v) - Math.min(...v) <= 12) continue;
    n.set(c, (n.get(c) || 0) + 1);
  }
  return [...n.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10).map((x) => x[0]);
}
// The overview's rows, each Custom Content row naming its widget; plus the hero hooks that exist as site widgets.
async function dsfOverview(ds, got, out, key, get) {
  const rows = out.homepage.rows;
  const ccRows = rows.filter((r) => /^content\.\d+$/.test(r.block || ""));
  for (const r of rows) if (r.block) delete r.label;
  const [ws, home] = await Promise.all([dsfSiteWidgets(key, get), dsfHomePage(get)]);
  if (home) out.homepage.page = dsPageOpt(home);
  const named = (r, name) => {
    r.widget = name;
    const w = ws.byName ? ws.byName.get(name) : null;
    if (w) r.widget_id = Number(w.widget_id);
    else if (ws.byName) r.missing = true;
    const cols = w ? dsfColors(w.widget_style) : [];
    if (cols.length) r.colors = cols;
    if (/^DISABLED - ./.test(name)) r.off = wcOffSay(name.slice(11));
  };
  for (const r of ccRows) {
    if (r.block === "content.1") {
      r.page = "home WebPage content";
      const c = dsfCcRef(home ? home.content : "");
      if (home && c.name) named(r, c.name);
      continue;
    }
    const c = dsfCcRef(got.values[`homepage_content_${r.block.slice(8)}`]);
    if (c.name) named(r, c.name);
    else if (c.html) r.html = true;
    else r.empty = true;
  }
  if (ws.byName) {
    const hero = String(got.values.custom_30 || "");
    const hooks = [hero, ...DS_EXTRA].filter((n, i, all) => n && all.indexOf(n) === i && ws.byName.has(n)).map((n) => {
      const w = ws.byName.get(n);
      const cols = dsfColors(w.widget_style);
      return Object.assign({ widget: n, widget_id: Number(w.widget_id) }, cols.length ? { colors: cols } : {});
    });
    if (hooks.length) out.homepage.hero_site_widgets = hooks;
  } else out.homepage.widget_lookup = "failed";
  return out;
}

// Visible-text index of a markup string: each visible character with the raw span it came from. Tags print nothing
// (block tags and <br> print a space), entities print their character, whitespace runs print one space.
// Loose words: apostrophes inside a word join it (trainer's = trainers), "&" reads as "and", and a plural s / es is
// dropped on both sides, so the owner's wording and the page's wording meet.
const DSF_TOK = /[\p{L}\p{N}]+(?:['\u2019\u2018][\p{L}\p{N}]+)*|&/gu;
function dsfStem(w) {
  const t = w.replace(/['\u2019\u2018]/g, "");
  if (t === "&") return "and";
  if (t.length > 4 && /(s|x|z|ch|sh)es$/.test(t)) return t.slice(0, -2);
  if (t.length > 3 && /s$/.test(t) && !/ss$/.test(t)) return t.slice(0, -1);
  return t;
}
function dsfToks(s) {
  const out = [];
  let m;
  DSF_TOK.lastIndex = 0;
  while ((m = DSF_TOK.exec(s))) out.push({ w: dsfStem(m[0]), s: m.index, e: m.index + m[0].length - 1 });
  return out;
}
const DSF_FILLER = new Set(["the", "a", "an", "my", "our", "this", "that", "on", "in", "of", "section", "part", "area", "block", "box", "boxes", "row", "bit", "homepage", "page"].map(dsfStem));
function dsfCore(words) {
  const out = [];
  words.forEach((w, i) => {
    if (w === "home" && words[i + 1] === dsfStem("page")) return;
    if (!DSF_FILLER.has(w)) out.push(w);
  });
  return out;
}
// PHP in widget code: "<?php" opens no tag, and the ">" of "?>", "->" or "=>" closes none.
function dsfInTag(raw, at) {
  let lt = raw.lastIndexOf("<", at);
  while (lt >= 0 && raw[lt + 1] === "?") lt = lt > 0 ? raw.lastIndexOf("<", lt - 1) : -1;
  if (lt < 0 || !/^<[\/!a-zA-Z]/.test(raw.slice(lt, lt + 2))) return false;
  let gt = raw.lastIndexOf(">", at - 1);
  while (gt > lt && (raw[gt - 1] === "?" || raw[gt - 1] === "=" || (raw[gt - 1] === "-" && raw[gt - 2] !== "-"))) gt = raw.lastIndexOf(">", gt - 1);
  return gt < lt;
}

// A hit inside a %%%label%%% token is the whole token: the code holds the token, and replacing part of it breaks it.
function dsfToken(raw, sp) {
  const s = raw.lastIndexOf("%%%", sp[0]);
  if (s < 0) return null;
  const m = /^%%%([A-Za-z0-9_]+)(~[a-z]+)?%%%/.exec(raw.slice(s, s + 120));
  return m && s + m[0].length >= sp[1] ? { sp: [s, s + m[0].length], name: m[1] } : null;
}

const DSF_BLOCK_TAG = /^<\/?(br|p|div|li|ul|ol|h[1-6]|tr|td|th|section|article|header|footer|table|tbody|blockquote|hr)\b/i;
const DSF_ENT = { amp: "&", nbsp: " ", lt: "<", gt: ">", quot: '"', apos: "'", "#39": "'", ndash: "-", mdash: "-", rsquo: "'", lsquo: "'", rdquo: '"', ldquo: '"', hellip: "...", copy: "(c)" };
function dsfVisible(raw, markup) {
  const ch = [];
  const at = [];
  const to = [];
  const push = (c, s, e) => {
    if (/\s/.test(c)) {
      if (!ch.length || ch[ch.length - 1] === " ") { if (ch.length) to[to.length - 1] = e; return; }
      c = " ";
    }
    ch.push(c.toLowerCase());
    at.push(s);
    to.push(e);
  };
  let i = 0;
  while (i < raw.length) {
    const c = raw[i];
    if (markup && c === "<") {
      const j = raw.indexOf(">", i);
      if (j > i && /^<[\/!a-zA-Z]/.test(raw.slice(i, i + 2))) {
        if (DSF_BLOCK_TAG.test(raw.slice(i, j + 1))) push(" ", i, j + 1);
        i = j + 1;
        continue;
      }
    }
    if (markup && c === "&") {
      const m = /^&(#x[0-9a-f]+|#\d+|[a-z]+\d*);/i.exec(raw.slice(i, i + 12));
      if (m) {
        const n = m[1].toLowerCase();
        const v = DSF_ENT[n] !== undefined ? DSF_ENT[n] : n[0] === "#" ? String.fromCodePoint(n[1] === "x" ? parseInt(n.slice(2), 16) : parseInt(n.slice(1), 10)) : null;
        if (v !== null) {
          for (const x of v) push(x, i, i + m[0].length);
          i += m[0].length;
          continue;
        }
      }
    }
    push(c, i, i + 1);
    i++;
  }
  return { s: ch.join(""), at, to };
}

function dsfNorm(q, markup) {
  return dsfVisible(String(q), markup).s.trim();
}

// Raw spans [start, end) where the needle occurs. mode: raw (tags kept), vis (tags stripped), loose (words in order).
function dsfSpans(raw, needle, mode, words) {
  const spans = [];
  if (mode === "loose") {
    const v = dsfVisible(raw, true);
    const toks = dsfToks(v.s);
    for (let i = 0; i + words.length <= toks.length; i++) {
      if (words.every((w, k) => toks[i + k].w === w)) spans.push([v.at[toks[i].s], v.to[toks[i + words.length - 1].e]]);
    }
    return spans;
  }
  const v = dsfVisible(raw, mode === "vis");
  // Code writes one colour with or without spaces (rgb(1,2,3) / rgb(1, 2, 3)); a colour needle matches both.
  const col = /^(rgba?|hsla?)\(([^()]+)\)$/i.exec(needle || "");
  if (col) {
    const re = new RegExp(col[1] + "\\(\\s*" + col[2].split(",").map((p) => p.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("\\s*,\\s*") + "\\s*\\)", "gi");
    for (let m = re.exec(v.s); m; m = re.exec(v.s)) spans.push([v.at[m.index], v.to[m.index + m[0].length - 1]]);
    return spans;
  }
  let from = 0;
  const word = /^[a-z]+$/i.test(needle || "");
  for (;;) {
    const k = v.s.indexOf(needle, from);
    if (k < 0 || !needle) break;
    if (word && k > 0 && /[a-z]/i.test(v.s[k - 1])) { from = k + 1; continue; }
    spans.push([v.at[k], v.to[k + needle.length - 1]]);
    from = k + needle.length;
  }
  return spans;
}

function dsfCount(raw, s) {
  if (!s) return 0;
  let n = 0;
  let k = raw.indexOf(s);
  while (k >= 0) { n++; k = raw.indexOf(s, k + s.length); }
  return n;
}

function dsfHitText(raw, span) {
  const [s, e] = span;
  const flat = (t) => t.replace(/\s+/g, " ");
  const match = raw.slice(s, e);
  const out = {};
  if (match.length > 200) { out.match = match.slice(0, 200); out.match_cut = true; } else out.match = match;
  out.near = flat((s > 40 ? "…" : "") + raw.slice(Math.max(0, s - 40), s) + match.slice(0, 200) + raw.slice(e, e + 40) + (e + 40 < raw.length ? "…" : ""));
  const n = dsfCount(raw, match);
  if (n > 1) out.count = n;
  return out;
}

// One occurrence for a find hit: the exact raw span (never widened, so it is safe as replace.find), its ordinal among
// the same raw string in the field (nth/of, as replace counts), and for markup the innermost open tag around it.
const DSF_VOID = /^(br|img|hr|input|meta|link|source|wbr|col|area|base|embed|param|track)$/;
function dsfTagAt(raw, at) {
  const st = [];
  const re = /<(\/?)([a-zA-Z][a-zA-Z0-9-]*)\b[^>]*?(\/?)>/g;
  const head = raw.slice(0, at);
  let m;
  while ((m = re.exec(head))) {
    const t = m[2].toLowerCase();
    if (m[1]) { const k = st.lastIndexOf(t); if (k >= 0) st.length = k; }
    else if (!m[3] && !DSF_VOID.test(t)) st.push(t);
  }
  return st.length ? st[st.length - 1] : null;
}
function dsfNthAt(raw, s, nth) {
  let k = raw.indexOf(s);
  for (let i = 1; k >= 0 && i < nth; i++) k = raw.indexOf(s, k + s.length);
  return k;
}
function dsfOrdinal(raw, s, at) {
  if (!s) return 0;
  let k = raw.indexOf(s);
  let i = 1;
  while (k >= 0 && k < at) { k = raw.indexOf(s, k + s.length); i++; }
  return k === at ? i : 0;
}
function dsfOccur(raw, span, markup) {
  const out = dsfHitText(raw, span);
  const i = out.count && !out.match_cut ? dsfOrdinal(raw, out.match, span[0]) : 0;
  if (i) { out.nth = i; out.of = out.count; delete out.count; }
  if (markup) {
    const t = dsfTagAt(raw, span[0]);
    if (t) out.in = t;
  }
  return out;
}

// A look the owner describes (a ring, a circle, a glow) is not text on the page. The caller names the CSS properties that
// draw it and find lists the homepage elements whose own CSS sets them, so it picks from real candidates.
const DSF_LOOK = {
  border: "border(?:-(?:top|right|bottom|left))?(?:-(?:width|style|color))?", outline: "outline(?:-(?:width|style|color))?", "box-shadow": "box-shadow", "text-shadow": "text-shadow",
  "border-radius": "border(?:-(?:top|bottom)-(?:left|right))?-radius", background: "background(?:-color|-image)?", "background-color": "background(?:-color)?", "background-image": "background(?:-image)?",
  opacity: "opacity", filter: "(?:backdrop-)?filter",
};
const DSF_MAX_ELS = 20;
const DSF_LOOK_SAY = "Each entry is one homepage element whose CSS sets this; block says where it sits (hero.* is the hero; content.N and section.* are rows). Keep the entries the owner's words fit. One fits: change it, updateWidget {widget_id, replace:[{field:\"widget_style\", find: <one of sets>, with}]} (home page CSS: updatePageCss). Several fit: change the one that fits best, then name in one line what was changed and what the others are, so the owner can point to another.";
function dsfLook(sources, props) {
  const names = props.map((p) => DSF_LOOK[p]).join("|");
  const re = new RegExp("(?:^|[;{\\s])((?:" + names + ")\\s*:\\s*[^;}]*)", "gi");
  const dead = /:\s*(?:0(?:px)?|none|transparent|inherit|initial|unset)?\s*(?:!important)?\s*$/i;
  const out = [];
  for (const src of sources) {
    const h = src.hit;
    if (!(h.field === "widget_style" || (h.page && h.field === "content_css")) || h.bd_widget || src.shown === false) continue;
    const scan = pcssScan(src.raw);
    if (!scan || scan.error) continue;
    for (const r of scan.rules) {
      const body = src.raw.slice(r.bodyStart, r.bodyEnd);
      const sets = [];
      re.lastIndex = 0;
      for (let m = re.exec(body); m; m = re.exec(body)) {
        const d = m[1].trim();
        if (!dead.test(d) && !sets.includes(d)) sets.push(d);
      }
      if (!sets.length) continue;
      const sel = String(r.sel).replace(/\s+/g, " ").trim();
      const el = sel.split(",")[0].trim().replace(/::?(?:before|after|hover|focus-visible|focus-within|focus|active)\b/gi, "");
      const where = h.page ? { page: "home", field: "content_css" } : { widget_id: h.widget_id, widget: h.widget };
      const key = JSON.stringify(where) + " " + el;
      const have = out.find((o) => o.key === key);
      if (have) { for (const d of sets) if (!have.sets.includes(d) && have.sets.length < 4) have.sets.push(d); continue; }
      out.push({ key, block: h.block || (h.page ? "home page CSS" : null), where, element: el.slice(0, 140), sets: sets.slice(0, 4) });
    }
  }
  return out;
}
async function dsfFind(ds, got, text, key, get) {
  const q = String(text).trim();
  if (q.length < 2 || q.length > 300) return { status: "error", message: "find takes 2 to 300 characters of text from the page." };
  const needle = dsfNorm(q, true);
  const rawNeedle = dsfNorm(q, false);
  const words = dsfToks(needle).map((t) => t.w);
  const m = ds.m;
  const values = got.values;
  const dir = dsDirectory(ds, got);
  const placed = new Map(dir.homepage.rows.filter((r) => r.block).map((r) => [r.block, r.row]));
  const heroShown = !/^(Blank)$/.test(String(values.custom_30 || "")) && !/Map/.test(String(values.custom_30 || ""));
  const t0 = Date.now();
  const secRows = [];
  for (const r of dir.homepage.rows) {
    const b = /^(?:section\.|home\.divider$)/.test(r.block || "") ? m.blocks.find((x) => x.id === r.block) : null;
    if (b && b.widget) secRows.push({ name: dsExpand(m, b.widget), row: r.row, block: r.block });
  }
  const [ws, home, mi, mn, bd] = await Promise.all([
    dsfSiteWidgets(key, get),
    dsfHomePage(get),
    get("/api/v2/menu_items/get", { limit: 100 }),
    get("/api/v2/menus/get", { limit: 100 }),
    dsfMasters(key, Array.from(new Set(secRows.map((x) => x.name))), get),
  ]);
  const sources = [];
  const searched = [];
  for (const b of m.blocks) {
    if (b.rows || !(b.tab === "Homepage" || DSF_SETTING_BLOCKS.has(b.id))) continue;
    for (const f of b.fields) {
      if (!DSF_TEXT_TYPES.has(f.t) || !Object.prototype.hasOwnProperty.call(values, f.n)) continue;
      const v = values[f.n];
      if (v === null || v === undefined || v === "") continue;
      if (DS_CC_REF.test(f.n) && dsfCcRef(v).name) continue;
      const tl = /^%%%([A-Za-z0-9_]+)(~[a-z]+)?%%%$/.exec(String(v));
      const lt = tl ? dsLabelText(got.labels, tl[1]) : null;
      const row = placed.get(b.id);
      const shown = /^(?:section\.|content\.|home\.divider$)/.test(b.id) ? row !== undefined : true;
      sources.push({ hit: Object.assign({ setting: f.n, block: b.id, label: f.l }, row !== undefined ? { row } : {}, lt !== null && tl ? { text_label: tl[1] } : {}), raw: lt !== null ? lt : String(v), markup: f.t !== "code" && f.t !== "img", kind: f.t === "text" || f.t === "area" || f.t === "html" ? "text" : "code", shown });
    }
  }
  searched.push("homepage, header, footer and announcement settings, and the sitewide CSS, HEAD and footer code");
  const widgets = [];
  const missing = [];
  const seen = new Set();
  const want = (name, row, block, via, depth) => {
    if (seen.has(dsfKey(name))) return;
    seen.add(dsfKey(name));
    const w = ws.byName ? ws.byName.get(name) : null;
    if (!w) { if (ws.byName) missing.push(name); return; }
    widgets.push({ w, row, block, via, depth });
  };
  for (const r of dir.homepage.rows) {
    if (!/^content\.\d+$/.test(r.block || "") || r.block === "content.1") continue;
    const c = dsfCcRef(values[`homepage_content_${r.block.slice(8)}`]);
    if (c.name) want(c.name, r.row, r.block, undefined, 0);
  }
  const ccRow = placed.get("content.1");
  if (home) for (const n of dsfRefs(home.content)) want(n, ccRow === undefined ? null : ccRow, "content.1", undefined, 0);
  for (const n of [String(values.custom_30 || ""), ...DS_EXTRA]) if (n && heroShown && (!ws.byName || ws.byName.has(n))) want(n, null, "hero.cta", undefined, 0);
  for (const x of dsHomeSlots(ds, got)) if (!ws.byName || ws.byName.has(x.name)) want(x.name, x.row === undefined ? null : x.row, x.block, undefined, 0);
  const bdw = [];
  for (const x of secRows) {
    if (ws.byName && ws.byName.has(x.name)) want(x.name, x.row, x.block, undefined, 0);
    else if (bd && bd.has(x.name) && !bdw.some((y) => y.w.widget_name === x.name)) bdw.push({ w: bd.get(x.name), row: x.row, block: x.block, master: true });
  }
  for (let i = 0; i < widgets.length; i++) {
    const x = widgets[i];
    if (x.depth >= 2) continue;
    for (const n of dsfRefs(x.w.widget_data)) want(n, x.row, x.block, x.w.widget_name, x.depth + 1);
  }
  const skipped = widgets.length > DSF_MAX_WIDGETS ? widgets.splice(DSF_MAX_WIDGETS).map((x) => x.w.widget_name) : [];
  const addWidget = (x, shown) => {
    x.shown = shown;
    const base = x.master ? { widget: x.w.widget_name, bd_widget: true, row: x.row === undefined ? null : x.row, block: x.block } : { widget_id: Number(x.w.widget_id), widget: x.w.widget_name, row: x.row === undefined ? null : x.row, block: x.block };
    if (x.via) base.via = x.via;
    for (const f of DSF_CODE) if (x.w[f]) sources.push({ hit: Object.assign({}, base, { field: f }), raw: String(x.w[f]), markup: f === "widget_data", kind: f === "widget_data" ? "text" : "code", shown, widget: x });
  };
  for (const x of widgets) addWidget(x, x.row !== null || /^hero\./.test(x.block));
  if (ws.byName) searched.push(`${widgets.length} site widgets on the homepage (rows, hero hooks, nested)`);
  else searched.push("site widgets: the widget list could not be read");
  for (const x of bdw) addWidget(x, true);
  if (bdw.length) searched.push(`${bdw.length} BD section widgets on the homepage (no site copy)`);
  if (home) {
    for (const f of DSF_PAGE_FIELDS) {
      if (!home[f]) continue;
      const shown = f === "content" ? ccRow !== undefined : true;
      sources.push({ hit: Object.assign({ page: "home", seo_id: Number(home.seo_id), field: f }, f === "content" && ccRow !== undefined ? { row: ccRow } : {}), raw: String(home[f]), markup: f === "content" || f === "content_footer_html", kind: /^(content|content_footer_html|title|meta_desc)$/.test(f) ? "text" : "code", shown });
    }
    searched.push("the home WebPage");
  }
  const menus = new Map();
  if (mn && mn.status === 200 && mn.body && Array.isArray(mn.body.message)) for (const x of mn.body.message) { const id = x.menu_id ?? x.default_menu_id; if (id !== null && id !== undefined) menus.set(String(id), x.menu_name); }
  if (mi && mi.status === 200 && mi.body && Array.isArray(mi.body.message)) {
    for (const x of mi.body.message) {
      const base = { menu_item_id: x.menu_item_id === null || x.menu_item_id === undefined ? null : Number(x.menu_item_id), menu: menus.get(String(x.menu_id)) || null, label: String(x.menu_name || "") };
      if (udsYes(x.is_default)) base.bd_default = true;
      for (const f of ["menu_name", "menu_link"]) if (x[f]) sources.push({ hit: Object.assign({}, base, { field: f }), raw: String(x[f]), markup: f === "menu_name", kind: f === "menu_name" ? "text" : "code", shown: true, menu: true });
    }
    searched.push("menu items");
  }
  const run = (list, mode, W = []) => {
    const hits = [];
    for (const src of list) {
      let spans = mode === "loose" ? dsfSpans(src.raw, null, "loose", W) : dsfSpans(src.raw, rawNeedle, "raw");
      if (!spans.length && mode !== "loose" && src.markup && needle) spans = dsfSpans(src.raw, needle, "vis");
      if (!spans.length) continue;
      const tok = new Map();
      if (src.widget) spans = spans.map((sp) => { const t = dsfToken(src.raw, sp); if (!t) return sp; tok.set(t.sp[0], t.name); return t.sp; }).filter((sp, i, all) => all.findIndex((o) => o[0] === sp[0]) === i);
      const texts = spans.filter((sp) => src.kind === "text" && !(src.markup && dsfInTag(src.raw, sp[0])));
      const pick = texts.length ? texts.slice(0, 3) : [spans[0]];
      for (const sp of pick) {
        const h = Object.assign({}, src.hit, dsfOccur(src.raw, sp, texts.length > 0 && src.markup));
        if (tok.has(sp[0])) h.text_label = tok.get(sp[0]);
        if (mode === "loose") h.loose = true;
        if (!src.shown) h.shown = false;
        if (!texts.length && spans.length > 1 && !h.count && !h.of) h.count = spans.length;
        h._tier = texts.length ? (src.menu && h.menu === null ? 1.5 : 0) : 2;
        if (src.widget) h._w = src.widget;
        hits.push(h);
      }
    }
    return hits;
  };
  const wbase = (x) => {
    const b = x.master ? { widget: x.w.widget_name, bd_widget: true, row: x.row === undefined ? null : x.row, block: x.block } : { widget_id: Number(x.w.widget_id), widget: x.w.widget_name, row: x.row === undefined ? null : x.row, block: x.block };
    if (x.via) b.via = x.via;
    if (x.shown === false) b.shown = false;
    return b;
  };
  // Per widget: its visible-text hits; else one hit for the widget, by name or by code (class names, CSS, JS, attributes).
  // Identical other hits (one BD menu item in many menus) merge with items: n; menu items of menus the site does not list rank after names.
  const assemble = (raw, named, looseNames) => {
    const out = [];
    const per = new Map();
    const same = new Map();
    for (const h of raw) {
      if (!h._w) {
        const k = JSON.stringify([h.field, h.label, h.match, h.near, h.setting, h.page]);
        const prev = same.get(k);
        if (prev) { prev.items = (prev.items || 1) + 1; continue; }
        same.set(k, h);
        out.push(h);
        continue;
      }
      if (!per.has(h._w)) per.set(h._w, []);
      per.get(h._w).push(h);
    }
    for (const x of named) if (!per.has(x)) per.set(x, []);
    for (const [x, list] of per) {
      const text = list.filter((h) => h._tier === 0);
      if (text.length) { out.push(...text); continue; }
      const byName = named.includes(x);
      const h = Object.assign(wbase(x), { by: byName ? "name" : "code" });
      if (list.length) {
        h.fields = list.map((y) => y.field);
        h.near = list[0].near;
      }
      if ((byName && looseNames) || (!byName && list[0].loose)) h.loose = true;
      h._tier = byName ? 1 : 2;
      out.push(h);
    }
    out.sort((a, b) => (a.shown === false ? 1 : 0) - (b.shown === false ? 1 : 0) || a._tier - b._tier);
    for (const h of out) { delete h._tier; delete h._w; }
    return out;
  };
  const lname = needle || rawNeedle;
  const core = dsfCore(words);
  const search = (list, wl) => {
    let hits = run(list, "exact");
    if (!hits.length && words.length > 1) hits = run(list, "loose", words);
    let named = wl.filter((x) => x.w.widget_name.toLowerCase().includes(lname));
    let looseNames = false;
    if (!hits.length && !named.length && core.length && core.length < words.length) {
      hits = run(list, "loose", core);
      named = wl.filter((x) => { const t = dsfToks(x.w.widget_name.toLowerCase()).map((o) => o.w); return core.every((w) => t.includes(w)); });
      looseNames = true;
    }
    return assemble(hits, named, looseNames);
  };
  let hits = search(sources, widgets.concat(bdw));
  // A text label also matches its token where BD prints it: any number of %, ~na/~ao/~as/~ut, any case (core's pattern).
  const labs = Array.from(new Set(hits.filter((h) => h.text_label).map((h) => String(h.text_label).toLowerCase())));
  if (labs.length) {
    const hk = (h) => JSON.stringify([h.setting, h.page, h.widget_id, h.widget, h.menu_item_id, h.field, h.match, h.nth]);
    const have = new Set(hits.map(hk));
    const re = new RegExp(`(?<!['0-9])%+(${labs.join("|")})(~na|~ao|~as|~ut)?%+(?:(?!['0-9])|(?='s))`, "gi");
    for (const src of sources) for (const x of String(src.raw).matchAll(re)) {
      const h = Object.assign({}, src.hit, dsfOccur(src.raw, [x.index, x.index + x[0].length], src.kind === "text" && src.markup && !dsfInTag(src.raw, x.index)), { text_label: x[1] });
      if (!src.shown) h.shown = false;
      if (!have.has(hk(h))) { have.add(hk(h)); hits.push(h); }
    }
    hits.sort((a, b) => (a.shown === false ? 1 : 0) - (b.shown === false ? 1 : 0));
  }
  if (!hits.length && ws.byName) {
    const rest = [];
    for (const w of ws.byName.values()) if (/^homepage/i.test(String(w.widget_name)) && !seen.has(dsfKey(w.widget_name))) rest.push({ w, row: null, block: null });
    const extra = rest.slice(0, DSF_MAX_WIDGETS);
    const off = [];
    for (const x of extra) {
      const before = sources.length;
      addWidget(x, false);
      off.push(...sources.slice(before));
    }
    hits = search(off, extra);
    if (extra.length) searched.push(`${extra.length} other site widgets named Homepage… (not on the homepage)`);
  }
  const out = { find: q };
  const asked = q.toLowerCase().split(/[\s,]+/).filter(Boolean);
  const els = asked.length <= 6 && asked.every((p) => Object.prototype.hasOwnProperty.call(DSF_LOOK, p)) ? dsfLook(sources, asked) : [];
  const heroFirst = (x) => (String(x.block || "").indexOf("hero.") === 0 ? 0 : 1);
  els.sort((x, y) => heroFirst(x) - heroFirst(y));
  out.hits = hits.slice(0, DSF_MAX_HITS);
  if (hits.length > DSF_MAX_HITS) out.more = hits.length - DSF_MAX_HITS;
  for (const h of out.hits) if (h.widget !== undefined && !h.in) h.in = /^hero\./.test(h.block || "") ? (h.block === "hero.secondary" ? "hero secondary column, " + dsColPlace(values, false) : /Map/.test(String(values.custom_30 || "")) ? "hero, above the map" : h.block === "hero.primary" || h.block === "hero.cta.text" ? "hero primary column, " + dsColPlace(values, true) : "hero") : h.row !== null && h.row !== undefined ? `row ${h.row}, below the hero` : undefined;
  const heroKind = dsMeta(ds, values, "custom_30", "kind");
  if (heroShown && (heroKind === "member_search" || heroKind === "post_search") && DSF_SEARCH_WORDS.test(q)) out.hero_search = `The search form in the hero, at the top of the homepage, is "${dsRead(ds, values, "custom_30")}" (custom_30). Its fields, button, look, required fields and the hand-written rules that break it: getDesignSettings {block: "hero.search_box"}. A hit "in" a row is a different section lower on the page.`;
  const hl = out.hits.some((h) => /^hero/.test(h.block || "")) ? dsHeroLayout(values) : null;
  if (hl) out.hero_layout = hl;
  const sbs = dsHomeSidebars(ds, got);
  if (sbs.length) out.not_searched = sbs.map((x) => `sidebar "${x.sidebar}" in ${x.at} (${x.block}): its widgets were not searched; a site sidebar lists them in listSidebars widgets, a master default's are in the admin Sidebar Manager`);
  out.searched = searched;
  if (skipped.length) out.skipped = skipped;
  if (missing.length) out.missing_widgets = missing;
  if (ws.partial) out.widget_list = ws.failed ? "a page of the site widget list could not be read, so some site widgets were not searched" : `only the first ${DSF_MAX_PAGES * 100} site widgets were read`;
  if (els.length) {
    out.elements = els.slice(0, DSF_MAX_ELS).map((x) => ({ block: x.block, where: x.where, element: x.element, sets: x.sets }));
    if (els.length > DSF_MAX_ELS) out.more_elements = els.length - DSF_MAX_ELS;
    out.elements_say = DSF_LOOK_SAY;
  }
  if (home && DS_FULL_WIDTH.test(q)) out.page_option = dsPageOpt(home);
  const named = dsFind(ds, q).filter((b) => !hits.length || b.recipe).slice(0, 6);
  if (named.length) {
    out.settings = named.map((b) => `${b.id} ${b.title}`);
    out.settings_say = "Design settings named like this: getDesignSettings {block} lists them with their values.";
  }
  if (!hits.length && !els.length && !named.length && !out.page_option) out.hint = DSF_HINT;
  else if (hits.length) out.edit = dsfEditLine(out.hits);
  out.ms = Date.now() - t0;
  return out;
}

// One line naming the change call for each kind of hit in a find result.
function dsfEditLine(hits) {
  const say = [];
  const w = hits.filter((h) => h.widget_id !== undefined);
  if (w.length) {
    let t = "site widget: updateWidget {widget_id, replace:[{field, find: match, with}]}, no read needed, returns an undo";
    if (w.some((h) => h.of > 1 || h.count > 1)) t += DSF_ALL_SAY;
    if (w.some((h) => !h.match)) t += "; by name or code: getWidget include_code=1 first";
    say.push(t);
  }
  const bw = hits.filter((h) => h.bd_widget);
  if (bw.length) say.push("BD section widget: updateWidget {widget_name, customize:true, replace:[{field, find: match, with}]} makes this site's own copy with the change" + (bw.some((h) => h.of > 1 || h.count > 1) ? DSF_ALL_SAY : ""));
  if (hits.some((h) => h.setting)) say.push("setting: updateDesignSettings {settings: {name: value}}" + (hits.some((h) => h.text_label) ? " (literal text replaces the label)" : ""));
  const pc = hits.filter((h) => h.page && h.field === "content");
  if (pc.length) say.push("home page content: updateWebPage {seo_id, replace:[{find: match, with}]}, no read needed, returns an undo" + (pc.some((h) => h.of > 1 || h.count > 1) ? DSF_ALL_SAY : ""));
  if (hits.some((h) => h.page && h.field !== "content")) say.push("home page CSS, head, title: getWebPage include_code=1, then updateWebPage with the whole field");
  const m = hits.filter((h) => h.menu_item_id !== undefined);
  if (m.some((h) => h.menu_item_id !== null)) say.push("menu item: updateMenuItem {menu_item_id, menu_name or menu_link}");
  if (m.some((h) => h.menu_item_id === null)) say.push("menu_item_id null: the default menu: copyMenu {menu_name: its menu, change_items: [{item: its menu_name, menu_name or menu_link, or menu_display: 0 to hide it}]} makes this site's own copy with the change; a hidden item stays in the copy with menu_display 0 (never remove_items), so undo and a list of hidden items find it");
  return say.join("; ");
}

// hero.background: whether phones have a photo to show in place of a background video (custom_77 on and an image), so the recipe's phone choice is read from the site, not worked out.
const DSF_PHONES_PHOTO = "This hero has a photo for phones: a background video gets data-from=\"769\" with data-src, unless the user asks for it on phones or it already plays there.";
const DSF_PHONES_NONE = "This hero has no photo for phones: a background video plays on phones too (no data-from, src=).";
function dsfPhonePhoto(b, out, values) {
  if (b.id !== "hero.background") return;
  const v = (k) => String(values && values[k] != null ? values[k] : "").trim();
  out.phones = v("custom_77") !== "0" && (v("mobile_custom_76") || v("custom_76")) ? DSF_PHONES_PHOTO : DSF_PHONES_NONE;
}
// Slideshow notes from the add-on status the site reports (absent = unknown: the map's own wording stays).
function dsfSlideNotes(b, out, addons) {
  const on = addons ? addons.homepage_background_slideshow : undefined;
  if (on !== true && on !== false) return;
  if (b.id === "hero.slideshow") out.note = on ? DSF_SLIDES_ON : DSF_SLIDES_OFF;
  if (b.id === "hero.background") for (const s of out.settings || []) if (s.name === "custom_76" && s.note) s.note = s.note.replace(DSF_SLIDE_76, on ? DSF_SLIDE_76_ON : DSF_SLIDE_76_OFF);
}

// updateWidget on BD's own widget: `customize` creates this site's copy under the same name (it then replaces BD's widget on
// this site), as the admin's Customize does: every column of BD's row, with the replacements applied.
const WC_CAS = "Bootstrap Theme - Custom Appearance Settings";
const WC_COPY = ["widget_name", "widget_type", "widget_data", "widget_style", "widget_javascript", "widget_class", "widget_viewport", "short_code", "div_id", "ssl_enabled", "mobile_enabled", "widget_html_element", "widget_settings", "widget_values"];
const WC_CAS_SAY = `${WC_CAS} is never customised or edited: BD updates it often. Override what it prints with CSS.`;
const WC_DONE = "This site's own copy of BD's widget, made with your changes; it no longer receives BD's updates to that widget. undo (deleteWidget) removes the copy and the site shows BD's widget again.";
const WC_NO_ID = "updateWidget needs widget_id; for BD's own widget send widget_name with customize:true and replace entries or whole code fields.";

// updateWidget `replace`: exact substitutions on the stored code fields, all or nothing; `all` changes every occurrence.
// Returns {problems} or {fields: {name: new value}, replaced, undo}. The new values then go through the ordinary updateWidget path.
const DSF_REPLACE_FIELDS = ["widget_data", "widget_style", "widget_javascript"];
function dsfApplyReplace(texts, list) {
  const t = Object.assign({}, texts);
  for (const e of list) {
    const n = e.find ? dsfCount(t[e.field], e.find) : 0;
    if (!n || (n > 1 && !e.all && !e.nth) || (e.nth && n < e.nth)) return null;
    if (e.all) { t[e.field] = t[e.field].split(e.find).join(e.with); continue; }
    const k = dsfNthAt(t[e.field], e.find, e.nth || 1);
    t[e.field] = t[e.field].slice(0, k) + e.with + t[e.field].slice(k + e.find.length);
  }
  return t;
}
// One undo entry for a whole field: the changed stretch, widened to whole words and until it is unique.
function dsfDiffUndo(f, a, b) {
  let p = 0;
  while (p < a.length && p < b.length && a[p] === b[p]) p++;
  let s = 0;
  while (s < a.length - p && s < b.length - p && a[a.length - 1 - s] === b[b.length - 1 - s]) s++;
  let l = p;
  let r = s;
  const mid = (t, L, R) => t.slice(L, t.length - R);
  while (l > 0 && /\w/.test(b[l - 1]) && /\w/.test(a[l - 1])) l--;
  while (r > 0 && /\w/.test(b[b.length - r]) && /\w/.test(a[a.length - r])) r--;
  for (let k = 0; k < 400; k++) {
    const fb = mid(b, l, r);
    if (fb && dsfCount(b, fb) === 1) break;
    if (l > 0) l--;
    if (r > 0) r--;
    if (l === 0 && r === 0) break;
  }
  return { field: f, find: mid(b, l, r), with: mid(a, l, r) };
}
// Spacing-neutral form of a text, with the raw index of each kept character: spaces survive only between two words,
// hex digits are lower case, a leading zero before a decimal point is dropped, \/ reads as / (one character in JSON and JS).
// One pass, no regex over the text.
function dsfFlat(raw) {
  const out = [];
  const at = [];
  const word = (c) => (c >= "0" && c <= "9") || (c >= "a" && c <= "z") || (c >= "A" && c <= "Z") || c === "_" || c === "-";
  const ws = (c) => c === " " || c === "\n" || c === "\t" || c === "\r" || c === "\f";
  const digit = (c) => c >= "0" && c <= "9";
  let hex = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ws(ch)) {
      let j = i;
      while (j < raw.length && ws(raw[j])) j++;
      if (out.length && word(out[out.length - 1]) && j < raw.length && word(raw[j])) { out.push(" "); at.push(i); }
      i = j - 1;
      hex = false;
      continue;
    }
    if (ch === "#") { hex = true; out.push(ch); at.push(i); continue; }
    if (hex && ((ch >= "a" && ch <= "f") || (ch >= "A" && ch <= "F") || digit(ch))) { out.push(ch.toLowerCase()); at.push(i); continue; }
    hex = false;
    if (ch === "0" && raw[i + 1] === "." && digit(raw[i + 2] || "") && !(i > 0 && (digit(raw[i - 1]) || raw[i - 1] === "."))) {
      out.push(".");
      at.push(i);
      i++;
      continue;
    }
    if (ch === "\\" && raw[i + 1] === "/") continue;
    out.push(ch);
    at.push(i);
  }
  return { s: out.join(""), at };
}
// A `find` that is not in the text as typed is matched again in spacing-neutral form (see dsfFlat). The stored spelling
// is what gets replaced. Returns [{ at, text }].
function dsfLooseAll(raw, find) {
  if (find.length < 3 || find.length > 20000) return [];
  const f = dsfFlat(find).s;
  if (f.length < 3) return [];
  const r = dsfFlat(raw);
  const out = [];
  for (let k = r.s.indexOf(f); k >= 0 && out.length <= 200; k = r.s.indexOf(f, k + f.length)) {
    const a = r.at[k];
    const last = r.at[k + f.length - 1];
    const b = raw[last] === "0" && r.s[k + f.length - 1] === "." ? last + 2 : last + 1;
    out.push({ at: a, text: raw.slice(a, b) });
  }
  return out;
}
// For a find that is not in the text: up to two exact slices of the text (one line, or one tag-free run of a long line) that hold
// the most of its words, entities decoded and case ignored, so the call can be sent again without reading the field first.
function dsfNearest(raw, find) {
  const words = (t) => (String(t).replace(/&amp;/g, "&").replace(/&nbsp;/g, " ").replace(/&#0?39;|&apos;/g, "'").replace(/&quot;/g, '"').replace(/&[a-z]+;/g, " ").toLowerCase().match(/[a-z0-9]{2,}/g) || []);
  const want = Array.from(new Set(words(find)));
  if (!want.length || !raw) return [];
  const segs = [];
  let pos = 0;
  for (const line of raw.split("\n")) {
    if (line.length <= 240) segs.push({ at: pos, text: line });
    else { const re = /[^<>]{3,}/g; let m; while ((m = re.exec(line)) && segs.length < 20000) segs.push({ at: pos + m.index, text: m[0] }); }
    pos += line.length + 1;
  }
  const scored = [];
  for (const s of segs) {
    const have = new Set(words(s.text));
    const hit = want.filter((w) => have.has(w)).length;
    if (hit && hit / want.length >= 0.5) scored.push({ score: hit / want.length, len: s.text.trim().length, text: s.text.trim() });
  }
  scored.sort((a, b) => b.score - a.score || a.len - b.len);
  return scored.map((s) => s.text.slice(0, 240)).filter((t, k, all) => t && all.indexOf(t) === k).slice(0, 2);
}
// The CSS rule that holds position p, on one line: what the rule says after an edit.
function dsfRuleAt(css, p) {
  const open = css.lastIndexOf("{", p);
  if (open < 0 || open < css.lastIndexOf("}", p - 1)) return "";
  const end = css.indexOf("}", p);
  if (end < 0) return "";
  const start = Math.max(css.lastIndexOf("}", open), css.lastIndexOf("{", open - 1)) + 1;
  return css.slice(start, end + 1).replace(/\s+/g, " ").trim().slice(0, 600);
}
// An entry with no field is for the one field whose text holds its find. `sent` is what the call also sends whole.
function dsfReplacePlan(row, list, fields = DSF_REPLACE_FIELDS, sent) {
  const problems = [];
  if (!Array.isArray(list) || !list.length || list.length > 20) return { problems: ["replace takes 1 to 20 entries: [{field, find, with, nth?, all?}]."] };
  const orig = {};
  const cur = {};
  const counts = {};
  const steps = [];
  list.forEach((e0, i) => {
    const at = `replace entry ${i + 1}`;
    let e = e0;
    if (!e || typeof e !== "object" || Array.isArray(e)) return problems.push(`${at}: send {field, find, with}.`);
    if (e.field === undefined && typeof e.find === "string" && e.find) {
      const hit = fields.filter((f) => String(f in cur ? cur[f] : row[f] === null || row[f] === undefined ? "" : row[f]).includes(e.find));
      if (hit.length !== 1) return problems.push(hit.length ? `${at}: find is in ${hit.join(" and ")}: add field.` : `${at}: find is in none of ${fields.join(", ")}: copy it exactly from the field as read.`);
      if (sent && typeof sent === "object" && Object.prototype.hasOwnProperty.call(sent, hit[0])) return problems.push(`${hit[0]}: send the whole field or replace entries for it, not both.`);
      e = e0 = Object.assign({ field: hit[0] }, e0);
    }
    if (!fields.includes(e.field)) return problems.push(`${at}: field is ${fields.join(" or ")}.`);
    if (typeof e.find !== "string" || !e.find) return problems.push(`${at}: find is the exact text to change, not empty.`);
    if (typeof e.with !== "string") return problems.push(`${at}: with is a string ("" deletes).`);
    if (e.all !== undefined && typeof e.all !== "boolean") return problems.push(`${at}: all is true or false.`);
    if (e.all && e.find.length < 3) return problems.push(`${at}: with all, find needs at least 3 characters.`);
    if (e.nth !== undefined && (typeof e.nth !== "number" || !Number.isInteger(e.nth) || e.nth < 1)) return problems.push(`${at}: nth is a whole number from 1.`);
    if (e.nth !== undefined && e.all) return problems.push(`${at}: nth or all, not both.`);
    if (!(e.field in cur)) cur[e.field] = orig[e.field] = String(row[e.field] === null || row[e.field] === undefined ? "" : row[e.field]);
    const t0 = cur[e.field];
    let n = dsfCount(t0, e.find);
    if (n === 0) {
      const ms = dsfLooseAll(t0, e.find);
      const texts = ms.map((m) => m.text).filter((t, k, all) => all.indexOf(t) === k);
      if (ms.length && e.all && texts.length > 1) return problems.push(`${at}: found ${ms.length} times in ${e.field} in ${texts.length} spellings: send one entry for each: ${texts.slice(0, 4).map((t) => JSON.stringify(t)).join(", ")}.`);
      if (ms.length && e.nth !== undefined && ms.length < e.nth) return problems.push(`${at}: nth is ${e.nth} but find occurs ${ms.length} ${ms.length === 1 ? "time" : "times"} in ${e.field}.`);
      if (ms.length > 1 && !e.all && e.nth === undefined) return problems.push(`${at}: found ${ms.length} times in ${e.field}: add nth (1..${ms.length}) for one, or all:true for every one.`);
      if (ms.length) {
        const m = e.all ? ms[0] : ms[(e.nth || 1) - 1];
        // The hit starts and ends at a non-space, so spacing that with repeats from the find's ends is already in the text around it;
        // a \/ the find has and the text does not is the same slip in with.
        const lead = (e.find.match(/^\s*/) || [""])[0], tail = (e.find.match(/\s*$/) || [""])[0];
        let w = String(e.with);
        if (e.find.indexOf("\\/") >= 0 && m.text.indexOf("\\/") < 0) w = w.split("\\/").join("/");
        if (lead && w.startsWith(lead)) w = w.slice(lead.length);
        if (tail && w.endsWith(tail)) w = w.slice(0, w.length - tail.length);
        e = Object.assign({}, e, { find: m.text, with: w });
        if (!e.all) { const o = dsfCount(t0, m.text) > 1 ? dsfOrdinal(t0, m.text, m.at) : -1; if (o > 0) e.nth = o; else if (o < 0) delete e.nth; else e = e0; }
        n = dsfCount(t0, e.find);
      }
    }
    if (n === 0) {
      const near = dsfNearest(t0, e.find);
      return problems.push(near.length
        ? `${at}: not found in ${e.field}. Its closest text, exact: ${near.map((t) => JSON.stringify(t)).join(" and ")}. A find copied from that text is found.`
        : `${at}: not found in ${e.field}: read the field${/^(widget|website)_/.test(e.field) ? " or call getDesignSettings find" : ""}.`);
    }
    if (e.nth !== undefined && n < e.nth) return problems.push(`${at}: nth is ${e.nth} but find occurs ${n} ${n === 1 ? "time" : "times"} in ${e.field}.`);
    if (n > 1 && !e.all && e.nth === undefined) return problems.push(`${at}: found ${n} times in ${e.field}: add nth (1..${n}) for one, or all:true for every one.`);
    counts[e.field] = (counts[e.field] || 0) + (e.all ? n : 1);
    if (e.all) {
      const t1 = t0.split(e.find).join(e.with);
      cur[e.field] = t1;
      steps.unshift({ e, n, all: true });
      return;
    }
    const k = dsfNthAt(t0, e.find, e.nth || 1);
    const t1 = t0.slice(0, k) + e.with + t0.slice(k + e.find.length);
    cur[e.field] = t1;
    steps.unshift({ e, k, t0, t1 });
  });
  if (problems.length) return { problems };
  const replaced = [];
  for (const f of Object.keys(cur)) {
    const a = orig[f];
    const b = cur[f];
    if (!b.trim()) { problems.push(fields === POST_TYPE_REPLACE_FIELDS && f !== "comments_code" && f !== "profile_tab" ? `${f} would be empty: send the field itself as a single space (not through replace) to render nothing; _clear_fields puts the field back on the default.` : `${f} would be empty: clear it with _clear_fields instead.`); continue; }
    const long = f === "profile_tab" ? profileTabTooLong(b) : "";
    if (long) problems.push(long);
    const tags = (t, re) => (t.match(re) || []).length;
    if (f === "widget_data" && (tags(b, /<script\b/gi) > tags(a, /<script\b/gi) || tags(b, /<style\b/gi) > tags(a, /<style\b/gi))) problems.push("widget_data cannot gain <script> or <style>: put JS in widget_javascript and CSS in widget_style.");
    if (f === "widget_style" && tags(b, /<\/?style\b/gi) > tags(a, /<\/?style\b/gi)) problems.push("widget_style is raw CSS: no <style> tags.");
    if (f === "widget_javascript" && /<script\b/i.test(a) && !/<script\b/i.test(b)) problems.push("widget_javascript must keep its <script> wrapper.");
    let p = 0;
    while (p < a.length && p < b.length && a[p] === b[p]) p++;
    let s = 0;
    while (s < a.length - p && s < b.length - p && a[a.length - 1 - s] === b[b.length - 1 - s]) s++;
    const snip = (t, L, R) => t.slice(Math.max(0, L - 40), t.length - Math.max(0, R - 40)).slice(0, 300).replace(/\s+/g, " ");
    const rule = f === "widget_style" && counts[f] === 1 ? dsfRuleAt(b, p) : "";
    replaced.push(Object.assign({ field: f, count: counts[f], before: snip(a, p, s), after: snip(b, p, s), chars_before: a.length, chars_after: b.length }, rule ? { rule_now: rule } : {}));
  }
  if (problems.length) return { problems };
  // The undo swaps back exactly what was written, each find unique in the text as it now stands (an nth write whose text
  // repeats is undone by nth, applied in order); when that cannot be replayed exactly, one entry per field.
  const back = steps.map((st) => {
    const e = st.e;
    const fin = cur[e.field];
    if (st.all) return e.with.length >= 3 && dsfCount(fin, e.with) === st.n ? { field: e.field, find: e.with, with: e.find, all: true } : null;
    const { k, t0, t1 } = st;
    const m = e.nth !== undefined && dsfCount(t1, e.with) > 1 ? dsfOrdinal(t1, e.with, k) : 0;
    if (m) return { field: e.field, find: e.with, with: e.find, nth: m };
    let L = 0;
    let R = 0;
    for (;;) {
      const f = t1.slice(k - L, k + e.with.length + R);
      if (f && dsfCount(t1, f) === 1 && dsfCount(fin, f) === 1) break;
      if (k - L <= 0 && k + e.with.length + R >= t1.length) return null;
      if (k - L > 0) L++;
      if (k + e.with.length + R < t1.length) R++;
    }
    return { field: e.field, find: t1.slice(k - L, k + e.with.length + R), with: t0.slice(k - L, k + e.find.length + R) };
  });
  let undo = back.every((x) => x) ? back : null;
  if (undo) {
    const t = dsfApplyReplace(cur, undo);
    if (!t || Object.keys(orig).some((f) => t[f] !== orig[f])) undo = null;
  }
  if (!undo) undo = Object.keys(cur).map((f) => dsfDiffUndo(f, orig[f], cur[f]));
  return { fields: cur, replaced, undo };
}

// `replace` on updateWebPage, updateSingleImagePost and updateMultiImagePost: each touched field is sent whole with the
// substitutions applied, so every guard and sanitiser of the tool runs exactly as if the caller had sent it. An entry with no
// field is for the one field that holds its find; the first one (the body) when none or several do. Empty is not sent: an empty
// list leaves the call as it came, and in an entry an empty field, nth 0 or all false is dropped.
const REPLACE_ON = {
  updateWebPage: { key: "seo_id", path: "list_seo", what: "WebPage", fields: ["content", "content_css", "content_head", "content_footer_html"] },
  updateSingleImagePost: { key: "post_id", path: "data_posts", what: "Post", fields: ["post_content"] },
  updateMultiImagePost: { key: "group_id", path: "users_portfolio_groups", what: "Post", fields: ["group_desc"] },
};
async function bodyReplacePrepare(config, tool, args) {
  const on = REPLACE_ON[tool];
  if (args.replace === null || args.replace === "" || (Array.isArray(args.replace) && !args.replace.length)) { delete args.replace; return null; }
  const id = args[on.key];
  if (id === undefined || id === null || !/^\d+$/.test(String(id))) return { problems: [`replace needs ${on.key}.`] };
  if (!Array.isArray(args.replace)) return { problems: ["replace takes 1 to 20 entries: [{field, find, with, nth?, all?}]."] };
  let r = null;
  try { r = await makeRequest(config, "GET", `/api/v2/${on.path}/get/${id}`, null, null); } catch { r = null; }
  const row = r && r.status === 200 && r.body && r.body.status === "success" ? (Array.isArray(r.body.message) ? r.body.message[0] : r.body.message) : null;
  if (!row || typeof row !== "object" || !row[on.key]) return { problems: [`${on.what} ${id} could not be read; replace needs the stored code.`] };
  const text = (f) => String(row[f] === null || row[f] === undefined ? "" : row[f]);
  const list = args.replace.map((e0) => {
    if (!e0 || typeof e0 !== "object" || Array.isArray(e0)) return e0;
    const e = Object.assign({}, e0);
    for (const k of ["field", "nth", "all"]) if (e[k] === "" || e[k] === null || e[k] === 0 || e[k] === false) delete e[k];
    if (e.field !== undefined) return e;
    const hit = typeof e.find === "string" && e.find ? on.fields.filter((f) => text(f).includes(e.find)) : [];
    return Object.assign({ field: hit.length === 1 ? hit[0] : on.fields[0] }, e);
  });
  for (const f of on.fields) {
    if (!Object.prototype.hasOwnProperty.call(args, f) || !list.some((e) => e && e.field === f)) continue;
    if (args[f] === "" || args[f] === null) { delete args[f]; continue; }
    return { problems: [`${f}: send the whole field or replace entries for it, not both.`] };
  }
  // The clean-ups a whole field gets (scaffolding, image URLs, img-rounded) run on each `with` text here, not on the whole
  // rebuilt field: the parts nobody named go back byte for byte as stored (keepReplaced puts them back after the clean-ups).
  for (const e of list) if (e && typeof e === "object" && typeof e.with === "string" && e.with) e.with = replaceWithCleaned(tool, e.field || on.fields[0], e.with);
  const plan = dsfReplacePlan(row, list, on.fields);
  if (plan.problems) return plan;
  delete args.replace;
  Object.assign(args, plan.fields);
  const orig = {};
  for (const f of Object.keys(plan.fields)) orig[f] = text(f);
  return { replaced: plan.replaced, undo: { [on.key]: Number(id), replace: plan.undo }, fields: Object.keys(plan.fields), sent: plan.fields, orig, body: { key: on.key, path: on.path, id: Number(id) } };
}

// A `with` is a fragment, not a whole field: the whole-field entity unwrap (&lt;div&gt; with no real tag becomes <div>) must
// not fire on it, so a fragment of only escaped markup is cleaned behind a marker that the clean-ups leave alone.
const REPLACE_WITH_SHIELD = "<!--bd-replace-with-->";
function replaceWithCleaned(tool, field, text) {
    const shield = /&lt;|&gt;/.test(text) && !/[<>]/.test(text);
    const t = { [field]: shield ? REPLACE_WITH_SHIELD + text : text };
    sanitizeScaffoldingInArgs(t);
    sanitizeImageUrlsInArgs(tool, t);
    applyImgRoundedToBodyFields(t);
    const out = typeof t[field] === "string" ? t[field] : text;
    return shield ? (out.startsWith(REPLACE_WITH_SHIELD) ? out.slice(REPLACE_WITH_SHIELD.length) : text) : out;
}
// After the clean-ups: a field built by `replace` is sent as built (its `with` texts were cleaned on their own).
function keepReplaced(rp, args) {
    if (rp && rp.body)
        for (const f of rp.fields)
            args[f] = rp.sent[f];
}
// The body field of a tool that changes a page, post, widget or email: sent empty, BD ignores it (it never empties the
// field) while the answer would say the save went through. An empty body is never sent; emptying one is its own wish,
// _clear_fields: [field]. A call left with nothing to change is refused.
const EMPTY_BODY_FIELD = { updateWebPage: "content", updateSingleImagePost: "post_content", updateMultiImagePost: "group_desc", updateWidget: "widget_data", updateEmailTemplate: "email_body" };
const EMPTY_BODY_KEYS = new Set(["seo_id", "post_id", "group_id", "widget_id", "email_id", "email_name", "widget_name", "_clear_fields", "replace"]);
function emptyBodyCheck(tool, args, clearList) {
    const f = EMPTY_BODY_FIELD[tool];
    if (!f || !args || typeof args !== "object" || !Object.prototype.hasOwnProperty.call(args, f))
        return null;
    if (args[f] !== "" && args[f] !== null)
        return null;
    const clear = Array.isArray(clearList) ? clearList : Array.isArray(args._clear_fields) ? args._clear_fields : [];
    if (clear.includes(f) || (Array.isArray(args.replace) && args.replace.length > 0)) {
        delete args[f];
        return null;
    }
    delete args[f];
    const rest = Object.keys(args).some((k) => !EMPTY_BODY_KEYS.has(k) && args[k] !== "" && args[k] !== null && args[k] !== undefined) || (Array.isArray(args.replace) && args.replace.length > 0) || clear.length > 0;
    const how = `To empty it on purpose send _clear_fields: ["${f}"]; to change part of it send replace.`;
    if (!rest)
        return { refused: `${f} was sent empty and nothing else was sent: an empty ${f} is never sent, so nothing was changed. ${how}` };
    return { note: `${f} was sent empty and was not sent: it is unchanged. ${how}` };
}
// Read the record back after a `replace` save: what is said changed is what is stored.
async function replaceReadBack(config, rp) {
    let r = null;
    try {
        r = await makeRequest(config, "GET", `/api/v2/${rp.body.path}/get/${rp.body.id}`, null, null);
    }
    catch {
        r = null;
    }
    const row = r && r.status === 200 && r.body && r.body.status === "success" ? (Array.isArray(r.body.message) ? r.body.message[0] : r.body.message) : null;
    if (!row || typeof row !== "object")
        return { saved: "not read back: the save was sent, but what is stored could not be read, so the change is not confirmed. Read the record to check it." };
    const differs = [];
    const stored = {};
    for (const f of rp.fields) {
        const got = String(row[f] === null || row[f] === undefined ? "" : row[f]);
        stored[f] = got;
        const want = String(rp.sent[f]);
        if (got === want)
            continue;
        let i = 0;
        while (i < got.length && i < want.length && got[i] === want[i])
            i++;
        const cut = (t) => (i > 40 ? "…" : "") + t.slice(Math.max(0, i - 40), i + 80) + (t.length > i + 80 ? "…" : "");
        differs.push({ field: f, at: i, sent: cut(want), stored: cut(got) });
    }
    if (!differs.length)
        return { saved: "read back: stored exactly as sent" };
    const key = rp.body.key;
    const undo = { [key]: rp.body.id, replace: rp.fields.map((f) => { const u = dsfDiffUndo(f, rp.orig[f], stored[f]); if (key === "seo_id")
            delete u.field; return u; }) };
    return { saved: "read back: the platform stored this differently from what was sent; saved_differs shows where. The undo restores the text from before this change.", saved_differs: differs, undo };
}

// updatePostType `replace`: BD's read returns the default code for a field the site never saved, so the entries apply to
// that. Only the replaced fields are sent: BD keeps every unsent field as stored, and a field left on the default
// keeps following it.
async function postTypeReplacePrepare(config, args) {
  const id = args.data_id;
  if (id === undefined || id === null || !/^\d+$/.test(String(id))) return { problems: ["replace needs data_id."] };
  if (Array.isArray(args.replace)) for (const f of POST_TYPE_REPLACE_FIELDS) if (Object.prototype.hasOwnProperty.call(args, f) && args.replace.some((e) => e && e.field === f)) return { problems: [`${f}: send the whole field or replace entries for it, not both.`] };
  let r = null;
  try { r = await makeRequest(config, "GET", `/api/v2/data_categories/get/${id}`, null, null); } catch { r = null; }
  const row = r && r.status === 200 && r.body && r.body.status === "success" ? (Array.isArray(r.body.message) ? r.body.message[0] : r.body.message) : null;
  if (!row || typeof row !== "object" || !row.data_id) return { problems: [`Post type ${id} could not be read; replace needs the stored code.`] };
  const plan = dsfReplacePlan(row, args.replace, POST_TYPE_REPLACE_FIELDS, args);
  if (plan.problems) return plan;
  delete args.replace;
  Object.assign(args, plan.fields);
  const orig = {};
  for (const f of Object.keys(plan.fields)) orig[f] = String(row[f] === null || row[f] === undefined ? "" : row[f]);
  return { replaced: plan.replaced, undo: { data_id: Number(id), replace: plan.undo }, fields: Object.keys(plan.fields), drop: Object.keys(plan.fields), sent: plan.fields, orig };
}

// createFormField on a form the site has no copy of: BD then lists and emails only the new field, while the form people
// fill in keeps BD's fields and never shows the new one. Refused until the site has its own copy of the form.
async function formFieldOnDefaultForm(config, args) {
  const name = typeof args.form_name === "string" ? args.form_name.trim() : "";
  if (!name) return null;
  let r = null;
  try { r = await makeRequest(config, "GET", `/api/v2/form/get?property=form_name&property_value=${encodeURIComponent(name)}&limit=10`, null, null); } catch { r = null; }
  if (!r || r.status !== 200 || !r.body || typeof r.body !== "object") return `Not saved: the form ${name} could not be read (${r ? "HTTP " + r.status : "no answer"}), so it is unknown whether it is the default form. Send this same call again.`;
  const rows = Array.isArray(r.body.message) ? r.body.message : [];
  const mine = rows.filter((x) => x && x.form_name === name);
  if (!mine.length || mine.some((x) => x.form_id)) return null;
  return `Not saved: ${name} is the default form on this site (form_id is null). A field added to a default form replaces BD's fields in lists and emails and does not appear on the form itself. copyForm {form_name: "${name}", add_fields: [this field, with after_field]} makes the site's own copy, every field and setting, under the same name, with this field in place, in one call; to change one membership plan's form only, copyForm with new_form_name and the same add_fields, then updateMembershipPlan signup_form.`;
}

// A guard that rewrote a replaced field (sanitising, class fixes) makes the planned undo stale: undo then covers what
// was actually sent, one entry per field.
function replaceUndoAsSent(rp, args) {
  const changed = rp.fields.filter((f) => args && typeof args[f] === "string" && args[f] !== rp.sent[f]);
  if (!changed.length) return rp.undo;
  const key = Object.keys(rp.undo).find((k) => k !== "replace");
  const list = rp.fields.map((f) => {
    const u = dsfDiffUndo(f, rp.orig[f], typeof args[f] === "string" ? args[f] : rp.sent[f]);
    if (key === "seo_id") delete u.field;
    return u;
  });
  return { [key]: rp.undo[key], replace: list };
}

// More than one site widget has the name: it cannot stand in for widget_id.
function wcMany(name) {
  return `More than one site widget is named ${name}: send the widget_id of the one to change. A site widget's name stands in for widget_id only when one site widget has it; renaming needs widget_id.`;
}
function wcNeeds(name) {
  return `${name} is BD's widget: add customize:true, which creates this site's own copy of BD's widget with your changes; that copy stops receiving BD's updates to it.`;
}
// The widget_id of the one site widget named exactly name; 0 when none or more than one has it. master: only BD's widget has it.
function wcOwn(r, name) {
  const b = r && r.status === 200 ? r.body : null;
  if (!b || typeof b !== "object" || !(b.status === "success" || / not found$/.test(String(b.message)))) return null;
  const rows = Array.isArray(b.message) ? b.message : [];
  const site = rows.filter((w) => w && w.widget_name === name && w.widget_id && !udsYes(w.is_default));
  return { id: site.length === 1 ? Number(site[0].widget_id) : 0, many: site.length > 1, master: !site.length && rows.some((w) => w && w.widget_name === name && udsYes(w.is_default)) };
}
function wcPick(r, name) {
  const b = r && r.status === 200 ? r.body : null;
  if (!b || typeof b !== "object" || !(b.status === "success" || / not found$/.test(String(b.message)))) return null;
  const rows = Array.isArray(b.message) ? b.message : [];
  return { site: rows.find((w) => w && w.widget_name === name && w.widget_id && !udsYes(w.is_default)) || null, master: rows.find((w) => w && w.widget_name === name && udsYes(w.is_default)) || null };
}
// BD's sitewide lazy-load script turns every YouTube embed iframe into a click-to-play thumbnail unless its URL
// carries forceplay=1 or nolazy=1, so an autoplay embed saved without one never plays.
const YT_FIELDS = ["widget_data", "widget_javascript", "content", "content_head", "content_footer_html"];
// A background video must show nothing but the video. The site's thumbnail and YouTube's own play button and title are
// drawn until playback starts; Vimeo removes its controls only with background=1.
function ytBackground(v) {
  if (/youtube(-nocookie)?\.com\/embed/i.test(v) && /autoplay=1/i.test(v) && /controls=0/i.test(v) && !(/nolazy=1/i.test(v) && /enablejsapi=1/i.test(v))) return "a YouTube background video (autoplay=1, controls=0) shows a play button on load: first the site's thumbnail, then YouTube's own, until it plays. getDesignSettings {block: \"hero.background\"} gives the markup, CSS and script that show nothing but the video, for the homepage hero and (with data-here) for a section of any page. Use them as written: a script written by hand misses the start and the video stays hidden, on phones most of all.";
  if (/youtube(-nocookie)?\.com\/embed/i.test(v) && /autoplay=1/i.test(v) && /controls=0/i.test(v) && !/cc_load_policy=[03]/i.test(v)) return "a muted YouTube background video shows captions by itself when the video has them. Add cc_load_policy=3 to the embed URL.";
  if (/player\.vimeo\.com\/video\//i.test(v) && /autoplay=1/i.test(v) && /muted=1/i.test(v) && !/background=1/i.test(v)) return "a Vimeo background video needs background=1 in the player URL: it removes the controls and plays muted in a loop.";
  const tag = (/<video\b[^>]*\bautoplay\b[^>]*>/i.exec(v) || [""])[0];
  if (tag && !(/\bmuted\b/i.test(tag) && /\bplaysinline\b/i.test(tag))) return "a <video> with autoplay starts by itself only when it also has muted, and phones open it full screen unless it has playsinline. Add both to the tag.";
  return "";
}
function ytAutoplayLazy(args, orig) {
  for (const f of YT_FIELDS) {
    const v = args && typeof args[f] === "string" ? args[f] : "";
    const bg = ytBackground(v);
    if (bg && !(orig && typeof orig[f] === "string" && ytBackground(orig[f]) === bg)) return `${f}: ${bg}`;
    if (/youtube(-nocookie)?\.com\/embed/i.test(v) && /autoplay=1/i.test(v) && !/(forceplay|nolazy)=1/i.test(v)) return `${f}: this site turns every YouTube embed iframe into a click-to-play thumbnail, so autoplay=1 never plays. Add forceplay=1 to the embed URL (the site then starts it muted, in place) or nolazy=1 (the iframe is left as written).`;
  }
  return null;
}
// A new background video is often saved in another place than the old one, which then keeps loading and playing
// beside it. After such a save the reply names every other autoplaying video the homepage holds (other). A video saved
// into a widget the homepage does not show never plays there: the reply says so and names the hero's widgets (hidden).
const VID_PAGE_FIELDS = ["content", "content_head", "content_footer_html"];
function vidKind(t) {
  if (typeof t !== "string" || !/autoplay/i.test(t)) return "";
  return /youtube(-nocookie)?\.com\/embed/i.test(t) ? "YouTube" : /player\.vimeo\.com\/video/i.test(t) ? "Vimeo" : /<video\b|\.(mp4|webm)\b/i.test(t) ? "video file" : "";
}
async function vidElsewhere(config, tool, args, orig, newId, row) {
  const has = YT_FIELDS.some((f) => vidKind(args[f]));
  const hadVid = !!(orig && YT_FIELDS.some((f) => vidKind(orig[f])));
  let form = (tool === "updateWidget" || tool === "createWidget") && [args, orig, row].some((o) => o && /btn_home_search/.test(String(o.widget_data || "")));
  if (!form && !has && !hadVid && tool === "updateWidget" && args.widget_data === undefined && /^\d+$/.test(String(args.widget_id))) {
    const r = await makeRequest(config, "GET", `/api/v2/data_widgets/get/${Number(args.widget_id)}`, null, null).catch(() => null);
    const w = r && r.body && (Array.isArray(r.body.message) ? r.body.message[0] : r.body.message && typeof r.body.message === "object" ? r.body.message : null);
    form = !!(w && /btn_home_search/.test(String(w.widget_data || "")));
  }
  if (!has && !hadVid && !form) return null;
  let ds;
  try { ds = dsLoad(); } catch { return null; }
  const get = (path, query) => makeRequest(config, "GET", path, query, null).catch(() => null);
  const key = dsCacheKey(config);
  const got = await dsValues(config, ds);
  if (!got || got.error) return null;
  _dsfWidgetCache.delete(key);
  const [ws, home] = await Promise.all([dsfSiteWidgets(key, get), dsfHomePage(get)]);
  if (!ws || !ws.byName) return null;
  const walk = dsfHomeWalk(ds, got, ws, home);
  const place = (name) => { const p = walk.get(name); return p === "hero secondary column" ? `, in the hero secondary column (${dsColPlace(got.values, false)})` : p === "hero primary column" ? `, in the hero primary column (${dsColPlace(got.values, true)})` : p ? `, in the homepage ${p}` : ""; };
  const isWidget = tool === "updateWidget" || tool === "createWidget";
  const saved = Number(isWidget ? (args.widget_id || newId) : args.seo_id);
  const found = [];
  const seen = new Set();
  let savedOnHome = !isWidget && !!home && Number(home.seo_id) === saved;
  const want = (name) => {
    if (!name || seen.has(name)) return;
    seen.add(name);
    const w = ws.byName.get(name);
    if (!w) return;
    if (isWidget && Number(w.widget_id) === saved) savedOnHome = true;
    else for (const f of ["widget_data", "widget_javascript"]) if (vidKind(w[f])) found.push(`widget ${Number(w.widget_id)} "${name}" ${f} (${vidKind(w[f])})${place(name)}`);
    for (const n of dsfRefs(w.widget_data)) want(n);
  };
  for (const n of [String(got.values.custom_30 || ""), ...(/Map/.test(String(got.values.custom_30 || "")) || got.values.custom_30 === "Blank" ? [] : DS_EXTRA), ...dsHomeSlots(ds, got).map((x) => x.name)]) want(n);
  for (const r of dsDirectory(ds, got).homepage.rows) {
    const m = /^content\.(\d+)$/.exec(r.block || "");
    const b = !m && r.block ? ds.m.blocks.find((x) => x.id === r.block) : null;
    if (m && m[1] !== "1") want(dsfCcRef(got.values[`homepage_content_${m[1]}`]).name);
    else if (m && home) for (const n of dsfRefs(home.content)) want(n);
    else if (b && b.widget) want(dsExpand(ds.m, b.widget));
  }
  if (home && (isWidget || Number(home.seo_id) !== saved)) for (const f of VID_PAGE_FIELDS) if (vidKind(home[f])) found.push(`the home WebPage ${f} (${vidKind(home[f])})`);
  if (isWidget && (has || form) && saved && !savedOnHome && !ws.partial) {
    const hero = String(got.values.custom_30 || "");
    const extra = hero !== "Blank" && !/Map/.test(hero);
    if (!has) return { hidden: `Widget ${saved} is saved, but it is not on the homepage: no homepage section, hero widget or widget nested in them shows it, so this change does not show there. A change the user asked for on the homepage is not done by this save, and is not reported as done.${hero ? ` The hero search is drawn by "${hero}" (custom_30): make the change in that widget, or style it with updatePageCss.` : ""}` };
    return { hidden: `Widget ${saved} is saved, but it is not on the homepage: no homepage section, hero widget or widget nested in them shows it, so its video does not play there. A video the user asked for on the homepage is not there after this save, and is not reported as there.${hero && hero !== "Blank" ? ` The hero is drawn by "${hero}"${extra ? ";" : "."}` : ""}${extra ? ` a site widget named "${DS_EXTRA[0]}" or "${DS_EXTRA[1]}" prints inside the hero.` : ""}` };
  }
  if (!savedOnHome || !found.length || (!has && !hadVid)) return null;
  if (!has) return { other: `This save took a video out, and an autoplaying video is still on the homepage: ${found.slice(0, 4).join("; ")}. It still loads and plays.` };
  return { other: `Another autoplaying video is already on the homepage: ${found.slice(0, 4).join("; ")}. Both load and play. If the video just saved takes its place, remove that one.` };
}
// The whole hero as widget 1335 prints it, each part with the setting and value that decides it. Percents are the admin labels of custom_216.
function dsHeroLayout(v) {
  v = v || {};
  const hero = String(v.custom_30 || "");
  if (!hero) return null;
  const st = (k) => (String(v[k] || "").trim() === "" ? "empty" : "set");
  if (hero === "Blank") return "custom_30 Blank: the hero prints no hero primary column, no hero secondary column, no H1, no H2 and no search.";
  if (/Map/.test(hero)) return `custom_30 ${hero} (needs the clickable_maps add-on): H1 custom_130 (${st("custom_130")}) and H2 custom_131 (${st("custom_131")}) print above the map, each only when set; no hero primary column, no hero secondary column and no search box. custom_49 0 puts the map's sidebar on the left, 1 on the right, any other value prints no sidebar.`;
  const a = String(v.custom_25 || "");
  const w216 = String(v.custom_216 || "");
  const w = w216 === "" ? 7 : Number(w216);
  const bad = !(Number.isInteger(w) && w >= 3 && w <= 12);
  const pct = { 3: 25, 4: 30, 5: 40, 6: 50, 7: 60, 8: 70, 9: 75, 10: 80, 11: 90, 12: 100 }[w] || Math.round((w / 12) * 100);
  const msg = hero === DS_MSG_LINK || hero === DS_MSG_BUTTONS;
  const hide = hero === "Hide Homepage Hero Search";
  const raw = v.search_box_placement === undefined || v.search_box_placement === null ? "under" : String(v.search_box_placement);
  const place = msg ? "inside_primary" : raw;
  const sec = w !== 12 && a !== "center" && (String(v.secondary_hero_content_homepage || "") !== "" || raw === "inside_secondary");
  const box = msg ? "the call to action" : `the search box (with H2 custom_131, ${st("custom_131")})`;
  const login = String(v.custom_267) === "1";
  const shown = !hide || (login && (place === "inside_primary" || (place === "inside_secondary" && sec)));
  const what = hide ? "the member login form (custom_267 1, logged-out visitors only)" : box;
  const has = `H1 custom_130 (${st("custom_130")})` + (msg || hide ? `, H2 custom_131 (${st("custom_131")})` : "") + (hero === DS_MSG_LINK ? `, text editor custom_266 (${st("custom_266")})` : "") + (shown && place === "inside_primary" ? ", " + what : "");
  const why = w === 12 ? "custom_216 is 12" : a === "center" ? "custom_25 is center" : "secondary_hero_content_homepage is empty and search_box_placement is not inside_secondary";
  const swide = w216 === "" ? "full width on its own line (custom_216 is empty, so this column gets no width; save custom_216 to put it beside the primary)" : bad ? "width unknown (custom_216 is not 3 to 12)" : `${12 - w} of 12 columns on desktop (admin label ${100 - pct}%, the rest after custom_216), full width under 992px`;
  const second = sec ? `printed, holds its own text editor secondary_hero_content_homepage (${st("secondary_hero_content_homepage")})${shown && place === "inside_secondary" ? " and " + what : ""}; ${dsColPlace(v, false)}; ${swide}; on desktop the two hero columns are centred vertically on each other (align-items: center; top or bottom alignment is in the hero.secondary block note)` : `not printed (${why})`;
  const where = place === "inside_primary" ? "inside the hero primary column" : place === "inside_secondary" ? (sec ? "inside the hero secondary column" : "not shown: no hero secondary column prints") : place === "under" ? "under both hero columns, full width (inside_primary puts it in the hero primary column instead, as wide as that column: custom_216)" : raw === "" ? "not shown: search_box_placement is stored empty" : `not shown: search_box_placement ${raw} is not under, inside_primary or inside_secondary`;
  const cta = hide ? (shown ? `only ${what}, ${where}` : "none: Hide Homepage Hero Search prints only the H1 and H2") : `${where}${login && /^(inside|under)/.test(where) ? (msg ? "; logged-out visitors see the member login form there instead, with no H1, H2 or custom_266 (custom_267 1)" : "; logged-out visitors see the member login form there instead (custom_267 1)") : ""}`;
  return `Hero primary column (custom_30 is not Blank or a map): holds ${has}, a part printing only when set; ${dsColPlace(v, true)}; ${bad ? `width unknown: custom_216 is ${JSON.stringify(w216)}, not a whole number from 3 to 12 (the admin saves 3 to 12; 7 when empty)` : `${w} of 12 columns on desktop (custom_216 ${w216 === "" ? "empty, reads as 7" : w}, admin label ${pct}%)`}, full width under 992px. Hero secondary column (prints only when custom_25 is not center, custom_216 is not 12, and secondary_hero_content_homepage has content or search_box_placement is inside_secondary): ${second}. ${sec ? "Widths: raise custom_216 to widen the hero primary column, lower it to widen the hero secondary column, 6 (50%) makes them equal. " : ""}${msg ? "Call to action (custom_30 " + hero.replace("Bootstrap Theme - Homepage Search - ", "") + ", always in the hero primary column)" : hide ? "Search (custom_30 Hide Homepage Hero Search)" : "Search box (search_box_placement " + (raw || "empty") + ")"}: ${cta}.`;
}
// Where a hero column sits (widget 1335): custom_25 right puts the hero primary column on the right and the hero secondary column on the left; anything else
// but center keeps the primary on the left. The flex order that swaps them also applies on phones, where the columns stack.
function dsColPlace(v, primary) {
  v = v || {};
  const raw = String(v.custom_25 || "");
  const a = raw === "right" || raw === "center" ? raw : "left";
  const say = raw === "" ? "custom_25 empty (acts as left)" : `custom_25 ${raw}`;
  if (a === "center") return primary ? "custom_25 center: centred, with no hero secondary column" : "not printed: custom_25 is center";
  const side = (a === "right") === primary ? "right" : "left";
  const hidden = String(v.secondary_mobile_display) === "none";
  const sec = String(v.custom_216) !== "12" && (String(v.secondary_hero_content_homepage || "") !== "" || String(v.search_box_placement) === "inside_secondary");
  if (primary) return `${say}: on the ${side} on desktop, ${a === "right" && sec && !hidden ? "below the hero secondary column" : "first"} on phones`;
  return `the side opposite ${say}: on the ${side} on desktop, ${hidden ? "hidden on phones (secondary_mobile_display none)" : a === "right" ? "above the hero primary column on phones" : "below the hero primary column on phones"}`;
}
// Every homepage setting BD prints through replaceChars, which renders a [widget=] placed in it, with when it prints
// (widgets 1335, 2041, 2461, 1381). Each widget named there is a homepage widget like a section's.
const DS_MSG_LINK = "Bootstrap Theme - Homepage Search - Hero Message with Link";
const DS_MSG_BUTTONS = "Bootstrap Theme - Homepage Search - Hero Message with Button Links";
function dsHomeSlots(ds, got) {
  const v = (got && got.values) || {};
  const hero = String(v.custom_30 || "");
  const out = [];
  const add = (field, block, where, row) => { for (const name of dsfRefs(v[field])) out.push(Object.assign({ name, block, where }, row === undefined ? {} : { row })); };
  if (/Map/.test(hero)) {
    add("custom_130", "hero.primary", "hero");
    add("custom_131", "hero.primary", "hero");
  } else if (hero && hero !== "Blank") {
    add("custom_130", "hero.primary", "hero primary column");
    if (hero === "Hide Homepage Hero Search" || hero === DS_MSG_LINK || hero === DS_MSG_BUTTONS) add("custom_131", "hero.primary", "hero primary column");
    if (hero === DS_MSG_LINK) add("custom_266", "hero.cta.text", "hero primary column");
    if (String(v.custom_216) !== "12" && String(v.custom_25) !== "center") add("secondary_hero_content_homepage", "hero.secondary", "hero secondary column");
  }
  const about = dsDirectory(ds, got).homepage.rows.find((r) => r.block === "section.about-website-and-join-offer");
  if (about) for (const fld of ["custom_155", "custom_156"]) add(fld, about.block, `row ${about.row}`, about.row);
  return out;
}
// Sidebars a homepage section prints. The API does not say which widgets a sidebar holds, so these are named, not read.
// The map hero prints its own beside the map when custom_49 is 0 or 1, "Homepage with Map" when none is stored (widget 2291).
function dsHomeSidebars(ds, got) {
  const v = (got && got.values) || {};
  const out = [];
  const m49 = String(v.custom_49);
  if (/Map/.test(String(v.custom_30 || "")) && (m49 === "0" || m49 === "1") && !(got.addons && got.addons.clickable_maps === false)) {
    const n = v.map_homepage_search_sidebar === undefined || v.map_homepage_search_sidebar === null ? "Homepage with Map" : String(v.map_homepage_search_sidebar);
    if (n) out.push({ sidebar: n, block: "hero", at: `the map hero, ${m49 === "0" ? "left" : "right"} of the map (map_homepage_search_sidebar)` });
  }
  for (const r of dsDirectory(ds, got).homepage.rows) {
    const n = r.block === "section.events-calendar" ? (v.homepage_calendarSidebarToggle ? v.homepage_calendarSidebar : "") : r.block === "section.recent-blog-articles-with-sidebar" ? v.custom_269 : r.block === "section.recent-articles-with-sidebar" ? v.custom_271 : "";
    if (n && String(n) !== "0") out.push({ sidebar: String(n), block: r.block, row: r.row, at: `row ${r.row}` });
  }
  return out;
}
// Every site widget name the homepage shows, nested ones included, mapped to where: "hero" (the hero widget and its hooks)
// or "row N".
function dsfHomeWalk(ds, got, ws, home) {
  const at = new DsfNames();
  const want = (name, where) => {
    if (!name || at.has(name)) return;
    at.set(name, where);
    const w = ws.byName.get(name);
    if (w) for (const n of dsfRefs(w.widget_data)) want(n, where);
  };
  const hero = String(got.values.custom_30 || "");
  for (const n of [hero, ...(/Map/.test(hero) || hero === "Blank" ? [] : DS_EXTRA)]) want(n, "hero");
  for (const x of dsHomeSlots(ds, got)) want(x.name, x.where);
  for (const r of dsDirectory(ds, got).homepage.rows) {
    const m = /^content\.(\d+)$/.exec(r.block || "");
    const b = !m && r.block ? ds.m.blocks.find((x) => x.id === r.block) : null;
    const where = `row ${r.row}`;
    if (m && m[1] !== "1") want(dsfCcRef(got.values[`homepage_content_${m[1]}`]).name, where);
    else if (m && home) for (const n of dsfRefs(home.content)) want(n, where);
    else if (b && b.widget) want(dsExpand(ds.m, b.widget), where);
  }
  return at;
}
// Where a widget shows on the homepage, for widget reads and saves: a row section with a form or video of its own was taken
// for the hero on 145 (icons, required, video fixes all landed in row 1).
async function wdgHomeWhere(config, name) {
  let ds;
  try { ds = dsLoad(); } catch { return null; }
  const got = await dsValues(config, ds);
  if (!got || got.error) return null;
  const get = (path, query) => makeRequest(config, "GET", path, query, null).catch(() => null);
  const [ws, home] = await Promise.all([dsfSiteWidgets(dsCacheKey(config), get), dsfHomePage(get)]);
  if (!ws || !ws.byName) return null;
  const where = dsfHomeWalk(ds, got, ws, home).get(name);
  if (!where) return null;
  if (where === "hero") return "In the hero, at the top of the homepage. " + (dsHeroLayout(got.values) || "");
  if (where === "hero secondary column") return `In the hero secondary column (its own text editor, secondary_hero_content_homepage), ${dsColPlace(got.values, false)}.`;
  if (where === "hero primary column") return `In the hero primary column (with the H1; the H2 too when custom_30 is Hide Homepage Hero Search or a Hero Message type; and Message with Link's text editor custom_266), ${dsColPlace(got.values, true)}.`;
  const kind = dsMeta(ds, got.values, "custom_30", "kind");
  const hero = dsRead(ds, got.values, "custom_30");
  const w = ws.byName.get(name);
  const form = !!w && /<form\b|\[form=|<input\b|<select\b/i.test(String(w.widget_data || ""));
  return `In ${where} of the homepage, below the hero.` + (form && (kind === "member_search" || kind === "post_search") && hero ? ` The hero at the top has its own search form, "${hero}" (custom_30): its look, icons and required fields are set with updatePageCss {recipe: "hero.search_box"}, not in this widget. A request about the hero search, or the search at the top of the homepage, means that form.` : "");
}
// A homepage can show two videos: the hero's and a row widget's own. A save that changes the video code of a row widget
// while the hero has a video stops and names both: "the background video" was fixed three times in the wrong one on 145.
// The video code: CSS rules whose selector names an iframe or video, and the iframe and video tags. A script edit is not one.
const wdgVidBits = (o) => {
  const data = String((o && o.widget_data) || "");
  const css = [String((o && o.widget_style) || "")].concat(data.match(/<style\b[^>]*>[\s\S]*?<\/style>/gi) || []).join("\n");
  const rules = css.split("}").filter((c) => { const i = c.lastIndexOf("{"); return i >= 0 && /iframe|video|youtube|vimeo/i.test(c.slice(0, i)); });
  return rules.join("}") + "\u0001" + (data.match(/<(?:iframe|video)\b[^>]*>/gi) || []).join("\u0001");
};
// The hero search recipe sets a hero form's layout with !important and keeps each field at least 220px wide, so layout
// rules in a hero widget's own CSS ("one row" on 60842) save and change nothing.
async function wdgRecipeLayout(config, args, name) {
  const data = String(args.widget_data || "");
  const css = [String(args.widget_style || "")].concat(data.match(/<style\b[^>]*>[\s\S]*?<\/style>/gi) || []).join("\n");
  const hit = css.split("}").some((c) => { const i = c.lastIndexOf("{"); return i >= 0 && /btn_home_search|search_box|(?<![\w-])form(?![\w-])/i.test(c.slice(0, i)) && /(?:^|[;{\s])(?:(?:flex-wrap|flex|flex-basis|grid-template-columns|grid-auto-flow)\s*:|display\s*:\s*(?:inline-)?(?:flex|grid)\b)/i.test(c.slice(i + 1)); });
  if (!hit || !name) return null;
  let ds;
  try { ds = dsLoad(); } catch { return null; }
  const got = await dsValues(config, ds);
  if (!got || got.error) return null;
  const get = (path, query) => makeRequest(config, "GET", path, query, null).catch(() => null);
  const [ws, home] = await Promise.all([dsfSiteWidgets(dsCacheKey(config), get), dsfHomePage(get)]);
  if (!ws || !ws.byName || !home || !/form:has\(\.btn_home_search\)/.test(String(home.content_css || ""))) return null;
  const where = dsfHomeWalk(ds, got, ws, home).get(name);
  if (!where || !/^hero/.test(where)) return null;
  return `The search-form layout in this save (display, flex, flex-wrap, flex-basis or grid) does not apply: the hero search recipe sets that layout with !important on #first_container form:has(.btn_home_search) and keeps each field at least 220px wide, so a request to put the fields in one row is not done and is not reported as done. ${got.values.search_box_placement === "inside_secondary" ? `The search box is in the hero secondary column, ${12 - (Number(got.values.custom_216) || 7)} of 12 columns wide (12 minus custom_216); four or more fields wrap two to a row there. Tell the user, and offer a wider hero secondary column (lower custom_216) or fewer fields.` : got.values.search_box_placement === "inside_primary" ? `The search box is in the hero primary column, custom_216 ${got.values.custom_216 || "7"} of 12 columns wide; four or more fields wrap two to a row there. Tell the user, and offer a wider hero primary column (raise custom_216) or fewer fields.` : "The search box spans the full hero width, under both hero columns; four or more fields still wrap two to a row. Tell the user, and offer fewer fields."}`;
}
// Extra Content Above/Below print inside the hero's content row, so a playing video there covers that row only (a 33px
// strip on 60842). The hero.background kit's script moves its .hero-bg-video layer behind the whole hero.
// Only a save that changes the video tags stops: a text edit of a widget that already holds a video goes through.
// The hero search's field icons, button icon and field size come from the search recipe in the Home page CSS, which wins
// with !important: an icon added in the widget shows beside the recipe's and covers the text, and a size there does nothing (19425).
const WDG_ICON_TAG = /<(?:i|span)\b[^>]*\bclass=["'][^"']*\b(?:bi|fa|glyphicon)\b[^"']*["']|<svg\b/gi;
const WDG_FIELD_PART = /^(?:input|select|textarea)(?![\w-])|\.form-control|\.dropdown-toggle|\.bootstrap-select|\.btn_home_search|\.select2-choice/;
// Beds and Baths print BD's icon from the field's text label (<option><i class='fa fa-bed'></i> Beds:), so an icon added
// beside the select shows next to it (60030). The swap is one glyph rule on that icon; a bi- name must exist to draw.
function wdgLabelIcons(data, old, html) {
  const R = (dsLoad().m.blocks.find((x) => x.recipe) || {}).recipe || {};
  const BI = R.icons || {};
  const had = String(old || "").match(WDG_ICON_TAG) || [];
  const s = String(data || "");
  const re = new RegExp(WDG_ICON_TAG.source, "gi");
  const say = [];
  let m;
  while ((m = re.exec(s))) {
    const k = had.indexOf(m[0]);
    if (k >= 0) { had.splice(k, 1); continue; }
    const tag = s.slice(m.index, s.indexOf(">", m.index) + 1);
    const name = (/\bbi-([a-z0-9-]+)/.exec(tag) || [])[1];
    if (!name || !BI[name]) { if (!say.some((x) => x.startsWith(name ? `bi-${name} ` : "Icons here"))) say.push(name ? `bi-${name} is not a Bootstrap Icons 1.13.1 name, so it draws nothing.` : "Icons here are Bootstrap Icons: <i class=\"bi bi-NAME\">."); continue; }
    const field = (/<select\b[^>]*\bname=["']([^"']+)/i.exec(s.slice(m.index)) || [])[1];
    const at = field && html ? String(html).search(new RegExp(`<select\\b[^>]*\\bname=["']${field.replace(/[^\w-]/g, "\\$&")}["']`, "i")) : -1;
    const opt = at >= 0 ? /<option\b[^>]*>\s*<i\b[^>]*class=["'][^"']*\b((?:fa|glyphicon|bi)-[a-z0-9-]+)[^>]*>\s*<\/i>\s*([^<]{0,40})/i.exec(String(html).slice(at, String(html).indexOf("</select>", at))) : null;
    if (!opt) continue;
    if (!say.some((x) => x.includes(`(${field})`))) say.push(`${opt[2].trim() || field} (${field}) already shows BD's icon ${opt[1]}, printed from the field's text label, so an icon added in the widget shows beside it. Swap that icon instead, with no widget edit: updatePageCss {rules: [{selector: "#first_container i.${opt[1]}::before", css: 'content: "\\${BI[name]}" !important; font-family: "bootstrap-icons" !important;'}]}.`);
  }
  return say.length ? `Nothing was written. ${say.join(" ")}` : null;
}
async function wdgHeroHand(config, tool, args, orig) {
  if (args.own_icons === true || tool !== "updateWidget") return null;
  if (!["widget_data", "widget_style"].some((f) => typeof args[f] === "string")) return null;
  let o = orig;
  if ((!o || !o.widget_name) && /^\d+$/.test(String(args.widget_id))) {
    const r = await makeRequest(config, "GET", `/api/v2/data_widgets/get/${Number(args.widget_id)}`, null, null).catch(() => null);
    o = r && r.body && (Array.isArray(r.body.message) ? r.body.message[0] : r.body.message && typeof r.body.message === "object" ? r.body.message : null);
  }
  if (!o) return null;
  const w = Object.assign({}, o, args);
  if (!/btn_home_search/.test(String(w.widget_data || ""))) return null;
  const count = (x) => (String(x || "").match(WDG_ICON_TAG) || []).length;
  const icons = count(w.widget_data) > count(o.widget_data);
  const rules = (css) => String(css || "").replace(/\/\*[\s\S]*?\*\//g, "").split("}").map((x) => x.replace(/\s+/g, " ").trim()).filter((x) => x.includes("{"));
  const had = new Set(rules(o.widget_style));
  const hand = rules(w.widget_style).filter((x) => !had.has(x)).find((x) => {
    const i = x.lastIndexOf("{");
    const body = x.slice(i + 1);
    return x.slice(0, i).split(",").some((p) => {
      if (/::?(?:before|after)/i.test(p) && /(?:^|;)\s*content\s*:\s*(?!none|normal|""|'')/i.test(body)) return true;
      const last = p.replace(/\([^()]*\)/g, "").replace(/::?[a-z-]+/gi, "").trim().split(/[\s>+~]+/).pop() || "";
      return WDG_FIELD_PART.test(last) && /(?:^|;)\s*(?:(?:min-|max-)?height|padding(?:-left|-right|-inline-start)?|font-size)\s*:/i.test(body);
    });
  });
  if (!icons && !hand) return null;
  const home = await dsfHomePage((path, query) => makeRequest(config, "GET", path, query, null).catch(() => null));
  if (!home) return null;
  if (!/form:has\(\.btn_home_search\)/.test(String(home.content_css || ""))) return icons ? wdgLabelIcons(w.widget_data, o.widget_data, await pcssHomeHtml(String(config.apiUrl || ""))) : null;
  return `Nothing was written. ${icons ? "This save adds icons to the hero search's markup." : `\`${String(hand).slice(0, String(hand).lastIndexOf("{")).trim().slice(0, 160)}\` sets the size, padding or an icon of the hero search's fields or button.`} The search recipe in the Home page CSS draws the field icons and the button icon and sets the size of the fields and the button with !important: an icon added here shows beside the recipe's icon and covers the field's text, and a size set here does not apply. Use updatePageCss {recipe: "hero.search_box", values: {field_icons: [one entry per field in order: a Bootstrap Icons name, {icon, color}, {color} or null], button_icon, height, font_size}}; getDesignSettings {block: "hero.search_box"} shows recipe_now. For an icon the recipe cannot place (a field holding two inputs, such as a price range), send the same call with own_icons: true.`;
}
const WDG_AUTOPLAY = /<video\b[^>]*\bautoplay\b|<iframe\b[^>]*(?:youtube|vimeo|wistia)[^>]*[?&;]autoplay=(?:1|true)\b/i;
const wdgVidTags = (o) => ((String(o.widget_data || "") + "\n" + String(o.widget_javascript || "")).match(/<(?:video|iframe|source)\b[^>]*>/gi) || []).join("\u0001");
async function wdgHeroBgKit(config, tool, args, orig) {
  if (args.own_video === true || (tool !== "updateWidget" && tool !== "createWidget")) return null;
  if (!["widget_data", "widget_javascript"].some((f) => typeof args[f] === "string")) return null;
  let o = orig;
  if (tool === "updateWidget" && (!o || !o.widget_name) && /^\d+$/.test(String(args.widget_id))) {
    const r = await makeRequest(config, "GET", `/api/v2/data_widgets/get/${Number(args.widget_id)}`, null, null).catch(() => null);
    o = r && r.body && (Array.isArray(r.body.message) ? r.body.message[0] : r.body.message && typeof r.body.message === "object" ? r.body.message : null);
  }
  const w = Object.assign({}, o || {}, args);
  if (!DS_EXTRA.some((n) => dsfKey(n) === dsfKey(w.widget_name))) return null;
  const code = String(w.widget_data || "") + "\n" + String(w.widget_javascript || "");
  if (!WDG_AUTOPLAY.test(code)) return null;
  if (/hero-bg-video/.test(code) && !/\bdata-here\b/.test(String(w.widget_data || "")) && /first_container[\s\S]*insertBefore/.test(code)) return null;
  if (o && wdgVidTags(o) === wdgVidTags(w)) return null;
  return `Nothing was written. "${w.widget_name}" prints inside the hero's content row, under the title and search, so a video placed in it covers that row only, not the hero. A background video behind the whole hero is the kit in getDesignSettings {block: "hero.background"}: send its widget_data, widget_style and widget_javascript to this widget together; its script moves the video behind the hero. To keep a video in this row on purpose, send the same call with own_video: true.`;
}
async function wdgVideoWhich(config, tool, args, orig) {
  if (args.own_video === true || tool !== "updateWidget" || !/^\d+$/.test(String(args.widget_id))) return null;
  if (!["widget_data", "widget_style", "widget_javascript"].some((f) => typeof args[f] === "string")) return null;
  let o = orig;
  if (!o || !o.widget_name) {
    const r = await makeRequest(config, "GET", `/api/v2/data_widgets/get/${Number(args.widget_id)}`, null, null).catch(() => null);
    o = r && r.body && (Array.isArray(r.body.message) ? r.body.message[0] : r.body.message && typeof r.body.message === "object" ? r.body.message : null);
    if (!o) return null;
  }
  if (wdgVidBits(Object.assign({}, o, args)) === wdgVidBits(o)) return null;
  let ds;
  try { ds = dsLoad(); } catch { return null; }
  const got = await dsValues(config, ds);
  if (!got || got.error) return null;
  const get = (path, query) => makeRequest(config, "GET", path, query, null).catch(() => null);
  const [ws, home] = await Promise.all([dsfSiteWidgets(dsCacheKey(config), get), dsfHomePage(get)]);
  if (!ws || !ws.byName) return null;
  const at = dsfHomeWalk(ds, got, ws, home);
  const name = String(o.widget_name);
  const where = at.get(name);
  if (!where || /^hero/.test(where)) return null;
  let hv = null;
  for (const [n, w] of at) {
    const x = /^hero/.test(w) && n !== dsfKey(name) ? ws.byName.get(n) : null;
    if (x && ["widget_data", "widget_javascript"].some((f) => vidKind(x[f]))) { hv = x; break; }
  }
  if (!hv) return null;
  const id = Number(hv.widget_id);
  const hand = !["widget_data", "widget_javascript"].some((f) => /hero-bg-video/.test(String(hv[f] || "")));
  return `Nothing was written. The homepage has two videos: the hero video at the top, from widget ${id} "${hv.widget_name}", and the video in widget ${Number(args.widget_id)} "${name}", in ${where} below the hero. This changes the one in ${where}. `
    + (hand ? `The hero video is built by hand: it does not cover the hero on phones and shows YouTube's player. Rebuild it in widget ${id} from getDesignSettings {block: "hero.background"}, which covers the hero at every size, hides the player and can play on computers only. ` : `The hero video is changed in widget ${id}, with the markup from getDesignSettings {block: "hero.background"}. `)
    + `If the user said the hero, the top of the page or the background video, change widget ${id}. If they did not say which, ask them. To change this widget's video anyway, send the same call with own_video: true.`;
}
// The hero video kit shares its widget's fields with other hero design. A save that takes the kit's markup out
// takes its CSS selectors and script out with it, and nothing else: a cleared field holding other content keeps it.
function wdgKitCut(f, t) {
  if (f === "widget_data") return t.replace(/<div\b[^>]*\bclass\s*=\s*["']?(?:[^"'>]*\s)?hero-bg-video(?![\w-])[^>]*>[\s\S]*?<\/div>/gi, "");
  if (f === "widget_javascript") return t.replace(/<script\b[^>]*>(?:(?!<\/script>)[\s\S])*?\.hero-bg-video(?![\w-])[\s\S]*?<\/script>/gi, "");
  const sc = pcssScan(t);
  if (sc.error) return null;
  // At-rule blocks the cut leaves empty go; the owner's own empty blocks stay.
  const EMPTY = /@(?:media|supports)[^{}]*\{\s*\}/g;
  const own = {};
  for (const m of t.match(EMPTY) || []) own[m] = (own[m] || 0) + 1;
  let out = t;
  for (const r of sc.rules.slice().reverse()) {
    if (!/hero-bg-video/.test(r.sel)) continue;
    let s = r.selStart;
    // The scanner ends a statement at an escaped ";" too: an escaped ";" before the selector belongs to it.
    while (out[s - 1] === ";") {
      let b = 0;
      while (out[s - 2 - b] === "\\") b++;
      if (!(b % 2)) break;
      s -= 1 + b;
      while (s > 0 && !"{};".includes(out[s - 1])) s--;
    }
    // An HTML tag typed before the selector (a <style> opener) is not part of it and stays.
    s += (/^(?:\s*<\/?[a-z][^<>]*>)+\s*/i.exec(out.slice(s, r.bodyStart - 1)) || [""])[0].length;
    const keep = wdgKitSel(out.slice(s, r.bodyStart - 1));
    if (keep !== null) out = out.slice(0, s) + keep + out.slice(keep ? r.bodyStart - 1 : r.end);
  }
  let prev;
  do {
    prev = out;
    const left = Object.assign({}, own);
    out = out.replace(EMPTY, (m) => (left[m] ? (left[m]--, m) : ""));
  } while (out !== prev);
  return out;
}
// A selector list without the kit's selectors: "" when none is left, null when it cannot be read for certain (the rule
// then stays as it is). A selector is the kit's when .hero-bg-video, or a class attribute holding it, sits outside :not():
// :not() is kept as written; :is(), :where(), :matches() and :has() keep their other arguments; any other function
// naming the kit, or an unclosed string, comment, bracket or paren, leaves the list unread.
function wdgKitSel(sel) {
  const CLS = /\.((?:[\w-]|[^\x00-\x7f]|\\[\s\S])+)/y, FN = /(::?[\w-]+)?\(/y;
  // CSS whitespace only, and never the space an escape covers ("\ ").
  const trim = (s) => {
    s = s.replace(/^[ \t\r\n\f]+/, "");
    let e = s.length, b = 0;
    while (e && " \t\r\n\f".includes(s[e - 1])) e--;
    while (b < e && s[e - 1 - b] === "\\") b++;
    return s.slice(0, b % 2 && e < s.length ? e + 1 : e);
  };
  let i = 0;
  const list = (inner) => {
    const args = [];
    let raw = "", out = "", kit = false;
    const push = () => { args.push({ raw, out, kit }); raw = out = ""; kit = false; };
    while (i < sel.length) {
      const c = sel[i];
      if (c === ")") { if (!inner) return null; i++; push(); return args; }
      if (c === ",") { i++; push(); continue; }
      if (c === "]") return null;
      FN.lastIndex = i;
      const fn = (c === "(" || c === ":") && FN.exec(sel);
      if (fn) {
        i += fn[0].length;
        const sub = list(true);
        if (!sub) return null;
        const name = (fn[1] || "").toLowerCase(), body = sub.map((a) => a.raw).join(",");
        raw += fn[0] + body + ")";
        if (name === ":not") { out += fn[0] + body + ")"; continue; }
        if (!sub.some((a) => a.kit)) { out += fn[0] + sub.map((a) => a.out).join(",") + ")"; continue; }
        if (!/^:(?:is|where|matches|-webkit-any|-moz-any|has)$/.test(name)) return null;
        const keep = sub.filter((a) => !a.kit);
        if (keep.length) out += fn[0] + keep.map((a) => trim(a.out)).join(", ") + ")";
        else kit = true;
        continue;
      }
      let e = i + 1;
      if (c === "/" && sel[i + 1] === "*") { e = sel.indexOf("*/", i + 2) + 2; if (e < 2) return null; }
      else if (c === '"' || c === "'") { while (e < sel.length && sel[e] !== c) e += sel[e] === "\\" ? 2 : 1; if (e++ >= sel.length) return null; }
      else if (c === "\\") e = i + 2;
      else if (c === "[") {
        while (e < sel.length && sel[e] !== "]") {
          const q = sel[e];
          if (q === '"' || q === "'") { e++; while (e < sel.length && sel[e] !== q) e += sel[e] === "\\" ? 2 : 1; }
          else if (q === "\\") e++;
          e++;
        }
        if (e++ >= sel.length) return null;
        if (/^\[\s*class\s*[~|^$*]?=\s*["']?(?:[^"'\]]*\s)?hero-bg-video(?=["'\s\]])/i.test(sel.slice(i, e))) kit = true;
      } else if (c === ".") {
        CLS.lastIndex = i;
        const m = CLS.exec(sel);
        if (m) { e = i + m[0].length; if (m[1] === "hero-bg-video") kit = true; }
      }
      raw += sel.slice(i, e); out += sel.slice(i, e); i = e;
    }
    if (inner) return null;
    push();
    return args;
  };
  let args;
  try { args = list(false); } catch { return null; }
  if (!args) return null;
  if (args.some((a) => !trim(a.raw.replace(/\/\*[\s\S]*?\*\//g, "")))) return null;
  if (args.every((a) => !a.kit && a.out === a.raw)) return sel;
  return args.filter((a) => !a.kit).map((a) => a.out).join(",").replace(/^[ \t\r\n\f]+/, "");
}
async function wdgClearKeeps(config, tool, args, cl, orig) {
  const gone = cl.indexOf("widget_data") >= 0 || (typeof args.widget_data === "string" && !/hero-bg-video/.test(args.widget_data));
  if (tool !== "updateWidget" || !gone || !/^\d+$/.test(String(args.widget_id))) return null;
  let o = orig;
  if (!o || typeof o.widget_data !== "string") {
    const r = await makeRequest(config, "GET", `/api/v2/data_widgets/get/${Number(args.widget_id)}`, null, null).catch(() => null);
    o = r && r.body && (Array.isArray(r.body.message) ? r.body.message[0] : r.body.message && typeof r.body.message === "object" ? r.body.message : null);
    if (!o) return null;
  }
  if (!/hero-bg-video/.test(String(o.widget_data || "")) || wdgKitCut("widget_data", String(o.widget_data || "")) === String(o.widget_data || "")) return null;
  const kept = [];
  for (const f of ["widget_data", "widget_style", "widget_javascript"]) {
    const inCl = cl.indexOf(f) >= 0;
    const t = !inCl && typeof args[f] === "string" ? args[f] : String(o[f] || "");
    if (!/hero-bg-video/.test(t)) continue;
    const rest = wdgKitCut(f, t);
    if (rest === null) continue;
    if (!rest.replace(/\/\*[\s\S]*?\*\/|<!--[\s\S]*?-->|#first_container\s*\{\s*position\s*:\s*relative\s*;?\s*\}|#first_container\s*>\s*\.container\s*\{\s*position\s*:\s*relative\s*;\s*z-index\s*:\s*1\s*;?\s*\}/g, "").trim()) {
      if (!inCl) { delete args[f]; cl.push(f); }
      continue;
    }
    args[f] = rest;
    if (inCl) cl.splice(cl.indexOf(f), 1);
    kept.push(f);
  }
  return kept.length ? kept : null;
}
// A homepage can show two forms: the hero search and a widget's own (a lead form, say). "Make the location field required"
// fits both, so a save that makes more fields required in a homepage widget while the hero shows a search stops and names both.
// Counted: the required attribute on a field, or a script setting it; a "required" class, label or sentence is not.
const WDG_REQ_RE = /<(?:input|select|textarea)\b[^>]*\srequired\b|\.required\s*=\s*(?:true|!0|1)\b|(?:setAttribute|\.attr|\.prop)\(\s*["']required["']/gi;
const wdgReqN = (o) => ["widget_data", "widget_javascript"].reduce((n, f) => n + (o && typeof o[f] === "string" ? (o[f].match(WDG_REQ_RE) || []).length : 0), 0);
async function wdgRequiredWhich(config, tool, args, orig) {
  if (args.own_form === true || !wdgReqN(args)) return null;
  let o = orig;
  if ((!o || !o.widget_name) && tool === "updateWidget") {
    if (!/^\d+$/.test(String(args.widget_id))) return null;
    const r = await makeRequest(config, "GET", `/api/v2/data_widgets/get/${Number(args.widget_id)}`, null, null).catch(() => null);
    o = r && r.body && (Array.isArray(r.body.message) ? r.body.message[0] : r.body.message && typeof r.body.message === "object" ? r.body.message : null);
    if (!o) return null;
  }
  const after = Object.assign({}, o || {}, args);
  if (wdgReqN(after) <= wdgReqN(o) || /btn_home_search/.test(String(after.widget_data || ""))) return null;
  let ds;
  try { ds = dsLoad(); } catch { return null; }
  const got = await dsValues(config, ds);
  if (!got || got.error) return null;
  const kind = dsMeta(ds, got.values, "custom_30", "kind");
  const hero = dsRead(ds, got.values, "custom_30");
  const names = [o && o.widget_name, args.widget_name].filter(Boolean).map(String);
  if ((kind !== "member_search" && kind !== "post_search") || !hero || names.includes(hero)) return null;
  const get = (path, query) => makeRequest(config, "GET", path, query, null).catch(() => null);
  const [ws, home] = await Promise.all([dsfSiteWidgets(dsCacheKey(config), get), dsfHomePage(get)]);
  if (!ws || !ws.byName) return null;
  const at = dsfHomeWalk(ds, got, ws, home);
  if (!names.some((n) => at.has(n))) return null;
  const forms = [...new Set((String(after.widget_data || "").match(/\[form=([\w-]+)\]/gi) || []).map((x) => x.slice(6, -1)))];
  const fl = forms.map((f) => `"${f}"`).join(", ");
  const label = `widget ${args.widget_id ? Number(args.widget_id) + " " : ""}"${names[names.length - 1]}"`;
  return `Nothing was written. This adds required to ${label}, and the homepage has two forms: the hero search drawn by "${hero}" (custom_30), and ${forms.length ? `the form ${fl} in ${label}` : `a form in ${label}`}. `
    + `A field of the hero search is made required with updatePageCss {recipe: "hero.search_box", values: {required}} (getDesignSettings {block: "hero.search_box"} gives its fields in order). `
    + (forms.length ? `A field of ${fl} is made required on the field itself: updateFormField field_required, with no script. ` : "")
    + `If the user did not say which form, ask them. To add required to this widget's own code anyway, send the same call with own_form: true.`;
}
// A background video that does not exist plays nothing and looks saved. YouTube and the file host are asked before the save;
// no answer, or any answer but "not there" / "not allowed", lets the save through.
async function vidSourceDead(args, orig) {
  const jobs = [];
  const seen = new Set();
  for (const f of YT_FIELDS) {
    const v = args && typeof args[f] === "string" ? args[f] : "";
    if (!vidKind(v)) continue;
    const old = orig && typeof orig[f] === "string" ? orig[f] : "";
    const add = (kind, id, url) => { if (jobs.length < 4 && !seen.has(id) && !old.includes(id)) { seen.add(id); jobs.push({ f, kind, id, url }); } };
    for (const m of v.matchAll(/youtube(?:-nocookie)?\.com\/embed\/([\w-]{11})(?![\w-])/gi)) add("YouTube video", m[1], "https://www.youtube.com/oembed?format=json&url=" + encodeURIComponent("https://www.youtube.com/watch?v=" + m[1]));
    for (const m of v.matchAll(/https?:\/\/[^\s"'`<>)]+\.(?:mp4|webm)\b/gi)) add("video file", m[0], m[0]);
  }
  const bad = await Promise.all(jobs.map(async (j) => {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 5000);
    try {
      const r = await netFetchPublic(j.url, { method: j.kind === "video file" ? "HEAD" : "GET", headers: { "User-Agent": "brilliant-directories-mcp" }, signal: ctl.signal });
      if (r.status === 404 || r.status === 410 || (j.kind === "YouTube video" && r.status === 400)) return `${j.f}: the ${j.kind} ${j.id} does not exist, so nothing would play. Use one that exists.`;
      if (j.kind === "YouTube video" && (r.status === 401 || r.status === 403)) return `${j.f}: the YouTube video ${j.id} is private or does not allow playing on other websites. Use another video.`;
      return null;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }));
  return bad.find(Boolean) || null;
}
const VID_BG_NOTE = "A background video stays under the content when its layer is position:absolute; inset:0; z-index:0; overflow:hidden inside a position:relative section, the tint is its own layer above it, and the content is position:relative with a higher z-index. It fills the section at any height when the layer also has container-type:size and an iframe has position:absolute; top:50%; left:50%; transform:translate(-50%,-50%); width:max(100cqw,177.78cqh); height:max(100cqh,56.25cqw); max-width:none (sizes in vh and vw alone leave black bands when the section is shaped unlike the screen), and a <video> has width:100%; height:100%; object-fit:cover. Behind the homepage hero, and for a YouTube video on any page: getDesignSettings {block: \"hero.background\"} gives the markup, CSS and script that work as written.";
function vidIsBackground(args) {
  return YT_FIELDS.some((f) => { const v = args && typeof args[f] === "string" ? args[f] : ""; return !!vidKind(v) && (/controls=0|background=1/i.test(v) || /<video\b[^>]*\bautoplay\b(?![^>]*\bcontrols\b)/i.test(v)); });
}
// A saved widget's PHP fails only when it runs: render it once and report the error BD prints on the page.
async function widgetRenderError(config, id) {
  let r = null;
  try { r = await makeRequest(config, "POST", "/api/v2/data_widgets/render", null, { widget_id: Number(id) }); } catch { return null; }
  const b = r && r.body;
  if (b && typeof b === "object" && b.status === "success" && typeof b.output === "string") {
    const text = b.output.replace(/<(style|script)\b[\s\S]*?<\/\1>/gi, " ").replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/\s+/g, " ").trim();
    return { prints: text ? (text.length > 300 ? text.slice(0, 300) + " … (cut; renderWidget returns all of it)" : text) : "(no visible text)" };
  }
  if (!b || typeof b !== "object" || b.status !== "error" || typeof b.message !== "string" || !/^Widget error/i.test(b.message)) return null;
  return `Saved, but the widget fails when it runs and visitors see this error: ${b.message.slice(0, 400)}`;
}
// BD never serves a widget whose name starts with "DISABLED - " (the admin's off switch); the name without the prefix switches it on.
function wcOffSay(name) {
  return `A widget named "DISABLED - ${name}" is switched off in the admin and never printed. updateWidget {widget_id, widget_name: "${name}"} switches it on; whole code fields in the same call replace its code.`;
}
// A widget disabled in the admin is renamed "DISABLED - <name>"; BD's API then answers that it is an internal widget.
function wcDisabledSay(message) {
  const m = typeof message === "string" ? message.match(/^The widget "DISABLED - (.+)" is an internal widget/) : null;
  return m ? `The widget "${m[1]}" is disabled on this site (the owner disabled it in the admin; it is stored as "DISABLED - ${m[1]}"). The API cannot read or show it while disabled, and the site does not print it. updateWidget by its widget_id with widget_name "${m[1]}" re-enables it; whole code fields in the same call replace its code.` : null;
}
// Whole code fields sent with customize: BD's CSS or JS field is often empty, where replace has nothing to find.
function wcWhole(args) {
  const whole = {};
  for (const f of DSF_REPLACE_FIELDS) if (args && typeof args[f] === "string") whole[f] = args[f];
  return whole;
}
function wcPlan(master, name, list, args) {
  const whole = wcWhole(args);
  const hasList = Array.isArray(list) && list.length > 0;
  const plan = hasList || !Object.keys(whole).length ? dsfReplacePlan(master, list, undefined, args) : { fields: {}, replaced: undefined };
  if (plan.problems) return plan;
  const fields = {};
  for (const f of WC_COPY) if (master[f] !== null && master[f] !== undefined && master[f] !== "") fields[f] = String(master[f]);
  Object.assign(fields, plan.fields, whole);
  fields.widget_name = name;
  fields.bootstrap_enabled = 4;
  return { customize: { name, fields, replaced: plan.replaced } };
}
// createWidget copy_of: the new widget starts as another widget's code, so a variant of BD's widget is BD's own
// working code plus the edit, not code written from nothing. The widget copied is left as it is.
const WC_COPIED = "A new site widget that starts as a copy of that widget's code, with your changes. The widget copied is unchanged. Put it on a page with <div>[widget=<its widget_name>]</div>.";
async function widgetCopyOf(config, args) {
  const src = String(args.copy_of).trim();
  const name = typeof args.widget_name === "string" ? args.widget_name.trim() : "";
  if (src && name && name.toLowerCase() === src.toLowerCase()) return { problems: [`To change ${src} itself (this site's own copy of it, made from BD's widget when the site has none yet), send the same fields with updateWidget {widget_name: "${src}", customize: true}. copy_of with a different widget_name makes a separate new widget.`] };
  if (!src || !name) return { problems: ["copy_of needs the widget_name of the widget to copy, and a different widget_name for the new widget."] };
  if (src.toLowerCase() === WC_CAS.toLowerCase()) return { problems: [WC_CAS_SAY] };
  if (Array.isArray(args.replace)) for (const f of DSF_REPLACE_FIELDS) if (Object.prototype.hasOwnProperty.call(args, f) && args.replace.some((e) => e && e.field === f)) return { problems: [`${f}: send the whole field or replace entries for it, not both.`] };
  let r = null;
  try { r = await makeRequest(config, "GET", "/api/v2/data_widgets/get", { property: "widget_name", property_value: src, limit: 10 }, null); } catch { r = null; }
  const found = wcPick(r, src);
  const row = found ? found.site || found.master : null;
  if (!found) return { problems: [`Widget ${src} could not be read.`] };
  if (!row) return { problems: [`No site widget or BD widget is named ${src}.`] };
  let r2 = null;
  try { r2 = await makeRequest(config, "GET", "/api/v2/data_widgets/get", { property: "widget_name", property_value: name, limit: 10 }, null); } catch { r2 = null; }
  const taken = wcPick(r2, name);
  if (taken && taken.site) return { problems: [`A site widget named ${name} already exists (widget_id ${taken.site.widget_id}): change it with updateWidget, or give the copy another widget_name.`] };
  if (taken && taken.master) return { problems: [`${name} is the name of one of BD's widgets: give the copy another widget_name.`] };
  const plan = Array.isArray(args.replace) && args.replace.length ? wcPlan(row, name, args.replace, args) : wcPlan(row, name, undefined, Object.assign({ widget_data: String(row.widget_data === null || row.widget_data === undefined ? "" : row.widget_data) }, wcWhole(args)));
  if (plan.customize) plan.customize.copied = src;
  return plan;
}
async function widgetCustomize(config, c) {
  const body = Object.assign({}, c.fields);
  sanitizeScaffoldingInArgs(body);
  stripWidgetWrapperTagsInArgs(body);
  autoDefaultSystemTimestamps("createWidget", body, await getSiteTimezoneCached(config.apiUrl, config.apiKey));
  // BD prints its own widget from a file, which keeps backslashes; a site copy is printed from the database, which removes
  // them. So every backslash in the copy's scripts counts here, not only new ones (a copy of User Search Scripts lost Select2).
  const bs = wdgScriptBackslash(body, {});
  if (bs) {
    const d = String(body.widget_data || ""), at = d.indexOf("\\", d.search(/<script\b/i));
    return { status: "error", message: `The copy was not created. In the copy, ${bs}${at >= 0 ? ` Here: \`${d.slice(Math.max(0, at - 40), at + 20).replace(/\s+/g, " ")}\`.` : ""} BD's own widget keeps it because BD prints it from a file. Send customize again with a replace entry that rewrites that part without a backslash (in a regex, [/] for \\/ and [.] for \\.).` };
  }
  let r = null;
  try { r = await makeRequest(config, "POST", "/api/v2/data_widgets/create", null, body); } catch (e) { return { status: "error", message: `Network error: ${(e && e.message) || String(e)}` }; }
  const b = r && r.body;
  const row = b && typeof b === "object" && b.status === "success" ? (Array.isArray(b.message) ? b.message[0] : b.message) : null;
  const offCopy = b && typeof b === "object" && typeof b.message === "string" ? b.message.match(/^A disabled widget with this name already exists: DISABLED - (.+)$/) : null;
  if (offCopy) return { status: "error", message: `The copy was not created: this site holds a disabled copy, "DISABLED - ${offCopy[1]}". updateWidget {widget_id, widget_name: "${offCopy[1]}"} on that copy switches it on with the code it was saved with, not BD's current widget; whole code fields in the same call replace its code. For a fresh copy of BD's widget: give that copy another widget_name, then send customize again.` + dsSectionOf(offCopy[1]) };
  if (!row || typeof row !== "object" || !row.widget_id) return { status: "error", message: `The copy was not created: ${b && typeof b === "object" && b.message ? (typeof b.message === "string" ? b.message : JSON.stringify(b.message)) : `HTTP ${r && r.status}`}` };
  const wid = Number(row.widget_id);
  const ref = await autoRefreshCache(config, AUTO_REFRESH_SCOPE.createWidget);
  const out = { status: "success", message: { widget_id: wid, widget_name: c.name }, customized: WC_DONE, replaced: c.replaced, undo: { deleteWidget: { widget_id: wid } } };
  if (c.copied) {
    delete out.customized;
    out.copied = WC_COPIED;
    const ran = await widgetRenderError(config, wid);
    if (typeof ran === "string") out.render_error = ran;
    else if (ran && ran.prints) out.prints = ran.prints;
  }
  annotateAutoRefresh(out, ref);
  return out;
}

// getWidget / renderWidget by widget_name alone: BD's get/{id} needs an id and BD's render reads only the site's own
// widgets, so the name is looked up in the merged list. null: BD answers as before.
const WN_RENDER = "BD's own widget renders only on the page that uses it; read its code with getWidget {widget_name, include_code:1}.";
function wnAnswer(found, tool, name, includeFlags) {
  if (tool === "renderWidget") return found && !found.site && found.master ? { status: "error", message: WN_RENDER } : null;
  if (!found) return { status: "error", message: `Widget ${name} could not be read.` };
  const row = found.site || found.master;
  if (!row) return { status: "error", message: `No site widget or BD widget is named ${name}.` };
  return applyWidgetLean({ status: "success", message: [Object.assign({}, row)] }, includeFlags);
}
async function widgetByName(config, tool, name, includeFlags) {
  let r = null;
  try { r = await makeRequest(config, "GET", "/api/v2/data_widgets/get", { property: "widget_name", property_value: name, limit: 10 }, null); } catch { r = null; }
  return wnAnswer(wcPick(r, name), tool, name, includeFlags);
}
const WCR_BD = "css_rules edits the CSS of this site's own widget. BD's own widget takes no css_rules here: its styles go in updateDesignSettings css_rules (every page) or updatePageCss (one page).";
// updateWidget css_rules: this site's own widget's widget_style edited by selector, as updatePageCss edits a page's CSS.
// The result goes on as the whole widget_style, so every guard of a widget write runs on it.
async function widgetCssRulesPrepare(config, args) {
  let rules = args.css_rules;
  if (typeof rules === "string") { try { rules = JSON.parse(rules); } catch (err) {} }
  if (args.widget_style !== undefined || (Array.isArray(args.replace) && args.replace.some((e) => e && e.field === "widget_style"))) return { problems: ["Send css_rules without widget_style or a replace entry for widget_style."] };
  let row = null;
  const id = args.widget_id;
  if ((id === undefined || id === null || id === "") && typeof args.widget_name === "string" && args.widget_name.trim()) {
    let r = null;
    try { r = await makeRequest(config, "GET", "/api/v2/data_widgets/get", { property: "widget_name", property_value: args.widget_name.trim(), limit: 10 }, null); } catch { r = null; }
    const found = wcPick(r, args.widget_name.trim());
    if (!found || !found.site) return { problems: [found && found.master ? WCR_BD : `No site widget is named ${args.widget_name.trim()}.`] };
    row = found.site;
  } else if (id !== undefined && id !== null && /^\d+$/.test(String(id))) {
    let r = null;
    try { r = await makeRequest(config, "GET", `/api/v2/data_widgets/get/${id}`, null, null); } catch { r = null; }
    row = r && r.status === 200 && r.body && r.body.status === "success" ? (Array.isArray(r.body.message) ? r.body.message[0] : r.body.message) : null;
    if (!row || typeof row !== "object" || !row.widget_id) return { problems: [`Widget ${id} could not be read; css_rules needs the stored widget.`] };
    if (udsYes(row.is_default)) return { problems: [WCR_BD] };
  } else return { problems: ["css_rules needs widget_id, or widget_name of this site's own widget."] };
  const checked = pcssValidate({ rules });
  if (checked.refused) return { problems: checked.refused };
  const plan = pcssPlan(String(row.widget_style || ""), checked.entries, true, `widget_style of ${row.widget_name}`);
  if (plan.refused) return { problems: plan.refused };
  args.widget_id = Number(row.widget_id);
  delete args.widget_name;
  delete args.customize;
  delete args.css_rules;
  args.widget_style = plan.next;
  return { results: plan.results };
}

async function widgetReplacePrepare(config, args) {
  const customize = udsYes(args.customize);
  delete args.customize;
  if (Array.isArray(args.replace)) for (const f of DSF_REPLACE_FIELDS) if (Object.prototype.hasOwnProperty.call(args, f) && args.replace.some((e) => e && e.field === f)) return { problems: [`${f}: send the whole field or replace entries for it, not both.`] };
  let id = args.widget_id;
  let row = null;
  if ((id === undefined || id === null || id === "") && typeof args.widget_name === "string" && args.widget_name.trim()) {
    const name = args.widget_name.trim();
    if (name.toLowerCase() === WC_CAS.toLowerCase()) return { problems: [WC_CAS_SAY] };
    let r = null;
    try { r = await makeRequest(config, "GET", "/api/v2/data_widgets/get", { property: "widget_name", property_value: name, limit: 10 }, null); } catch { r = null; }
    const found = wcPick(r, name);
    if (!found) return { problems: [`Widget ${name} could not be read; replace needs the stored widget.`] };
    if (found.site) {
      row = found.site;
      id = row.widget_id;
      args.widget_id = Number(id);
      delete args.widget_name;
      if (args.replace === undefined) return {};
    } else if (found.master) {
      if (!customize) return { problems: [wcNeeds(name)] };
      return wcPlan(found.master, name, args.replace, args);
    } else return { problems: [`No site widget or BD widget is named ${name}.`] };
  }
  if (id === undefined || id === null || !/^\d+$/.test(String(id))) return { problems: ["replace needs widget_id, or widget_name for BD's widget."] };
  if (!row) {
    let r = null;
    try { r = await makeRequest(config, "GET", `/api/v2/data_widgets/get/${id}`, null, null); } catch { r = null; }
    row = r && r.status === 200 && r.body && r.body.status === "success" ? (Array.isArray(r.body.message) ? r.body.message[0] : r.body.message) : null;
  }
  if (!row || typeof row !== "object" || !row.widget_id) return { problems: [`Widget ${id} could not be read; replace needs the stored widget.`] };
  if (udsYes(row.is_default)) return { problems: [`Widget ${id} is a default widget, not a site widget.`] };
  if (String(row.widget_name || "").trim().toLowerCase() === WC_CAS.toLowerCase()) return { problems: [WC_CAS_SAY] };
  const plan = dsfReplacePlan(row, args.replace, undefined, args);
  if (plan.problems) return plan;
  delete args.replace;
  Object.assign(args, plan.fields);
  const orig = {};
  for (const f of Object.keys(plan.fields)) orig[f] = String(row[f] === null || row[f] === undefined ? "" : row[f]);
  return { replaced: plan.replaced, undo: { widget_id: Number(id), replace: plan.undo }, fields: Object.keys(plan.fields), sent: plan.fields, orig };
}

function dsBlock(ds, b, got) {
  const values = got.values;
  const notes = { addon: new Set(), dupIds: got.dupIds, labels: got.labels };
  const out = { block: b.id, title: b.title };
  const rb = b.widget ? udsRowsBlock(ds) : null;
  const at = rb ? rb.rows.findIndex((r) => dsRowValue(ds.m, values[r]) === dsExpand(ds.m, b.widget)) : -1;
  if (at >= 0) out.in_row = { row: rb.N[0] + at, setting: rb.rows[at], note: dsInRow(b.title, rb.N[0] + at, rb.rows[at]), choices: ds.idx.get("{row}").opts.map((p) => dsExpand(ds.m, p[0])).filter((v) => v !== "" && v !== dsExpand(ds.m, b.widget)) };
  if (b.note) out.note = b.note;
  const css = dsCss(ds, b, values);
  if (css) out.css = css;
  if (b.id === "section.recent-events") {
    const order = dsEventsOrder(values, got.addons);
    if (order) out.visitor_order = order;
  }
  const hid = dsWhile(ds, b.show, values);
  if (hid) out.hidden_in_admin_while = hid;
  const addon = !b.rows && b.fields.every((f) => f.addon && f.addon === b.fields[0].addon) ? b.fields[0].addon : null;
  if (addon) { out.needs_addon = addon; notes.addon.add(addon); }
  if (b.rows) {
    out.per_row = b.fields.map((f) => dsSetting(ds, f, f.n, f.l, values, null, notes, "def"));
    const full = (row) => values[row] !== undefined && values[row] !== null && values[row] !== "";
    out.rows = b.rows.map((row, i) => (full(row) ? i : -1)).filter((i) => i >= 0).map((i) => {
      const row = b.rows[i];
      const N = String(b.N[0] + i);
      const real = (f) => (f.n === "{row}" ? row : f.n.split("{N}").join(N));
      const rv = Object.assign({}, values);
      for (const f of b.fields) rv[f.n] = values[real(f)];
      const settings = b.fields.map((f) => dsSetting(ds, f, real(f), f.l.split("{N}").join(N), values, rv, notes, "val"));
      for (const s of settings) {
        if (s.hidden_in_admin_while) s.hidden_in_admin_while = s.hidden_in_admin_while.split("{N}").join(N);
        if (s.no_visible_effect_while) s.no_visible_effect_while = s.no_visible_effect_while.split("{N}").join(N);
      }
      return { row: Number(N), settings };
    });
    const empty = b.rows.map((row, i) => (full(row) ? 0 : b.N[0] + i)).filter((n) => n > 0);
    if (empty.length) out.empty_rows = empty;
  } else {
    out.settings = b.fields.map((f) => dsSetting(ds, f, f.n, f.l, values, values, notes));
    if (addon) for (const x of out.settings) delete x.needs_addon;
  }
  const idle = out.settings && out.settings.length > 1 ? out.settings[0].no_visible_effect_while : undefined;
  if (idle && out.settings.every((x) => x.no_visible_effect_while === idle)) {
    out.no_visible_effect_while = idle;
    for (const x of out.settings) delete x.no_visible_effect_while;
  }
  const colours = (out.settings || []).filter((x) => x.format === "rgb(R, G, B)");
  if (colours.length > 1) {
    out.color_format = "rgb(R, G, B)";
    for (const x of colours) delete x.format;
  }
  for (const x of out.settings || []) {
    if (x.note && x.note === out.note) delete x.note;
    if (x.hidden_in_admin_while && x.hidden_in_admin_while === out.hidden_in_admin_while) delete x.hidden_in_admin_while;
  }
  const dup = dsBlockNames(b).filter((n) => got.dups.includes(n));
  if (dup.length) out.duplicate_names = dup;
  dsAddons(out, notes, got.addons);
  dsfSlideNotes(b, out, got.addons);
  dsfPhonePhoto(b, out, got.values);
  return out;
}

// One setting, when `block` is exactly a stored name. The block's note and hide rule come along: they can matter for the value.
function dsOne(ds, b, name, got) {
  const values = got.values;
  const notes = { addon: new Set(), dupIds: got.dupIds, labels: got.labels };
  let s;
  if (b.rows) {
    const i = dsBlockNames(b).indexOf(name);
    const k = Math.floor(i / b.fields.length);
    const f = b.fields[i % b.fields.length];
    const N = String(b.N[0] + k);
    const rv = Object.assign({}, values);
    for (const g of b.fields) rv[g.n] = values[g.n === "{row}" ? b.rows[k] : g.n.split("{N}").join(N)];
    s = dsSetting(ds, f, name, f.l.split("{N}").join(N), values, rv, notes);
    for (const key of ["hidden_in_admin_while", "no_visible_effect_while"]) if (s[key]) s[key] = s[key].split("{N}").join(N);
  } else {
    const f = b.fields.find((g) => g.n === name);
    s = dsSetting(ds, f, name, f.l, values, values, notes);
  }
  const out = Object.assign({ block: b.id }, s);
  const hid = dsWhile(ds, b.show, values);
  if (hid && !out.hidden_in_admin_while) out.hidden_in_admin_while = hid;
  if (b.note) out.block_note = b.note;
  if (got.dups.includes(name)) out.duplicate_names = [name];
  dsAddons(out, notes, got.addons);
  return out;
}

function dsDirectory(ds, got) {
  const values = got.values;
  const m = ds.m;
  const blocks = {};
  const seen = new Set();
  const content = m.blocks.filter((b) => /^content\.\d+$/.test(b.id)).length;
  const slots = m.blocks.filter((b) => /^banners\.[a-z0-9-]*banner-ad/.test(b.id)).map((b) => b.id.slice(8)).join(", ");
  for (const b of m.blocks) {
    let e = `${b.id} ${b.title}`;
    if (/^content\.\d+$/.test(b.id)) e = `content.1..${content} Custom Content 1 to ${content}`;
    else if (Array.isArray(b.show) && b.show.length === 1 && b.show[0][0] === "rows") e = "section.<name> one per streaming section, see rows";
    else if (/^banners\.[a-z0-9-]*banner-ad/.test(b.id)) e = `banners.<slot>: ${slots}`;
    if (seen.has(e)) continue;
    seen.add(e);
    (blocks[b.tab] = blocks[b.tab] || []).push(e);
  }
  const rb = m.blocks.find((b) => b.rows);
  const rowOpts = ds.idx.get("{row}").opts;
  const heroOpts = ds.idx.get("custom_30").opts;
  const hasHero = Object.prototype.hasOwnProperty.call(values, "custom_30");
  const heroCur = dsRead(ds, values, "custom_30");
  const heroOpt = heroOpts.find((p) => dsExpand(m, p[0]) === heroCur);
  const hero = { value: hasHero ? values.custom_30 : "" };
  if (!hasHero) hero.stored = DS_NOT_STORED;
  if (heroOpt) hero.label = heroOpt[1];
  else hero.known = false;
  const cc = { free: [], legacy_html: [] };
  for (let n = 2; n <= 10; n++) {
    const v = values[`homepage_content_${n}`];
    const s = v === undefined || v === null ? "" : String(v).trim();
    if (!s) cc.free.push(n);
    else if (!/^(?:<(?:p|div)>)?\[widget=[^[\]%<>]+\](?:<\/(?:p|div)>)?$/.test(s)) cc.legacy_html.push(n);
  }
  const rows = [];
  rb.rows.forEach((n, i) => {
    const v = values[n];
    if (v === undefined || v === null || v === "") return;
    const o = rowOpts.find((p) => dsExpand(m, p[0]) === dsRowValue(m, v));
    const sb = m.blocks.find((b) => b.widget && dsExpand(m, b.widget) === dsRowValue(m, v));
    if (o && sb) rows.push({ row: rb.N[0] + i, label: o[1], block: sb.id });
    else if (o) rows.push({ row: rb.N[0] + i, section: v, label: o[1] });
    else rows.push({ row: rb.N[0] + i, section: v, known: false });
  });
  const out = { map_rev: m.rev, blocks, homepage: { hero_type: hero, rows, custom_content: cc } };
  const dup = ["custom_30"].concat(rb.rows).filter((n) => got.dups.includes(n));
  if (dup.length) out.duplicate_names = dup;
  return out;
}

// Search when `block` is not an exact id: exact matches (id, title, label, name) win over partial ones, and the
// whole phrase wins over its words (logo text: the blocks naming most of the words, titles counting double).
function dsFind(ds, q) {
  const s = q.toLowerCase();
  const rowOpts = ((ds.idx.get("{row}") || {}).opts || []);
  const rowName = (b) => { const o = b.widget ? rowOpts.find((p) => dsExpand(ds.m, p[0]) === dsExpand(ds.m, b.widget)) : null; return o ? String(o[1]).toLowerCase() : ""; };
  const exact = [];
  const part = [];
  for (const b of ds.m.blocks) {
    const words = dsBlockNames(b).concat(b.fields.map((f) => f.l), b.recipe ? Object.keys(b.recipe.values) : []).map((w) => String(w).toLowerCase());
    const head = [b.id.toLowerCase(), b.title.toLowerCase(), rowName(b)].filter(Boolean);
    if (head.includes(s) || words.includes(s)) exact.push(b);
    else {
      const score = (head.some((w) => w.includes(s)) ? 2 : 0) + (words.some((w) => w.includes(s)) ? 1 : 0);
      if (score) part.push({ b, score });
    }
  }
  if (exact.length) return exact;
  if (part.length) return part.sort((a, c) => c.score - a.score).map((x) => x.b);
  const ws = s.split(/[^a-z0-9]+/).filter((w) => w.length > 2 && !DSF_FILLER.has(dsfStem(w)) && !/^(and|for|with|update|change|make|set|edit)$/.test(w));
  if (!ws.length) return [];
  for (const b of ds.m.blocks) {
    const head = `${b.id} ${b.title} ${rowName(b)}`.toLowerCase();
    const labels = b.fields.map((f) => String(f.l).toLowerCase()).concat(b.recipe ? Object.keys(b.recipe.values) : []).join(" | ");
    const score = ws.reduce((n, w) => n + (head.includes(w) ? 2 : labels.includes(w) ? 1 : 0), 0);
    if (score) part.push({ b, score, head: ws.some((w) => head.includes(w)) });
  }
  const top = Math.max(0, ...part.map((x) => x.score));
  return part.filter((x) => x.score === top || x.head).sort((a, c) => c.score - a.score).map((x) => x.b);
}

// A 403 is a missing permission only when the body is BD's own permission message; anything else is a firewall block.
function dsHttpError(result) {
  if (result && result.status === 403 && !(result.body && typeof result.body === "object" && DS_PERMISSION.test(String(result.body.message)))) {
    return "The site's firewall blocked the request (HTTP 403). Try again later, or ask the site owner to check the firewall.";
  }
  if (result && (result.status === 403 || (result.status === 404 && (!result.body || typeof result.body !== "object")))) {
    return `Permission denied for getDesignSettings (HTTP ${result.status}). In BD Admin → Developer Hub → your API key → edit Permissions → enable the website_design_settings get endpoint → Save. Works immediately.`;
  }
  return pcssHttpError(result);
}

// Every stored row once (cursor paging). Only names in the map are kept: the site also stores
// unrelated values in this table.
async function dsFetchPaged(config, ds) {
  const best = {};
  const ids = {};
  let page = null;
  for (let i = 0; i < 50; i++) {
    const q = { limit: 100 };
    if (page) q.page = page;
    const result = await makeRequest(config, "GET", "/api/v2/website_design_settings/get", q, null);
    const httpErr = dsHttpError(result);
    if (httpErr) return { error: httpErr };
    const body = result.body;
    if (!body || typeof body !== "object" || body.status !== "success") {
      if (i === 0 && body && typeof body === "object" && / not found$/.test(String(body.message))) break;
      return { error: `The site answered HTTP ${result.status} without the settings list.` };
    }
    const rows = Array.isArray(body.message) ? body.message : [];
    for (const row of rows) {
      const n = String(row.setting_name);
      if (n === "0" || !ds.names.has(n)) continue;
      const id = Number(row.setting_id);
      (ids[n] = ids[n] || []).push(id);
      if (!best[n] || id > best[n].id) best[n] = { id, v: dsStrip(row.setting_value === undefined || row.setting_value === null ? "" : row.setting_value) };
    }
    page = body.next_page || null;
    if (!page || rows.length === 0) break;
  }
  const values = {};
  for (const n of Object.keys(best)) values[n] = best[n].v;
  const dupIds = {};
  for (const n of Object.keys(ids)) if (ids[n].length > 1) dupIds[n] = ids[n].sort((a, c) => a - c);
  return { values, dups: Object.keys(dupIds), dupIds, addons: null };
}

// One `context` call returns every stored value and the add-on status. A key or server without it
// (400/403/404 or no settings in the answer) falls back to the paged list. A name stored twice has
// no value in `context`, so then the paged list supplies the values.
async function dsFetchValues(config, ds) {
  const result = await makeRequest(config, "GET", "/api/v2/website_design_settings/context", null, null);
  const body = result.body;
  const c = body && typeof body === "object" && body.status === "success" && body.message && typeof body.message === "object" ? body.message : null;
  if (!c || !c.values || typeof c.values !== "object") {
    if ([400, 403, 404].includes(result.status) || (result.status === 200 && body && typeof body === "object")) return dsFetchPaged(config, ds);
    const httpErr = dsHttpError(result);
    return { error: httpErr || `The site answered HTTP ${result.status} without the settings list.` };
  }
  const addons = c.addons && typeof c.addons === "object" ? c.addons : null;
  const labels = c.labels && typeof c.labels === "object" && !Array.isArray(c.labels) ? c.labels : null;
  const dupIds = {};
  for (const d of Array.isArray(c.duplicates) ? c.duplicates : []) {
    if (d && ds.names.has(String(d.name))) dupIds[String(d.name)] = (Array.isArray(d.ids) ? d.ids : []).map(Number).sort((a, x) => a - x);
  }
  if (Object.keys(dupIds).length) {
    const paged = await dsFetchPaged(config, ds);
    if (paged.error) return paged;
    for (const n of Object.keys(paged.dupIds)) dupIds[n] = paged.dupIds[n];
    return { values: paged.values, dups: Object.keys(dupIds), dupIds, addons, labels };
  }
  const values = {};
  for (const n of Object.keys(c.values)) if (n !== "0" && ds.names.has(n)) values[n] = String(c.values[n] === null || c.values[n] === undefined ? "" : c.values[n]);
  return { values, dups: [], dupIds, addons, labels };
}

// Per site and per key: a key without the permission must not read another key's cached values.
function dsCacheKey(config) {
  return String(config.apiUrl || "") + "|" + nodeCrypto.createHash("sha256").update(String(config.apiKey || "")).digest("hex").slice(0, 16);
}

function dsValues(config, ds) {
  const key = dsCacheKey(config);
  const hit = _dsCache.get(key);
  if (hit && Date.now() - hit.at < DS_TTL_MS) return hit.p;
  const p = dsFetchValues(config, ds).catch((err) => ({ error: `Network error: ${(err && err.message) || String(err)}` }));
  const entry = { at: Date.now(), p };
  _dsCache.set(key, entry);
  p.then((r) => { if (r.error && _dsCache.get(key) === entry) _dsCache.delete(key); });
  return p;
}

// The hero type's widget (custom_30). The hide types print none; the map types print the maps add-on's widgets instead.
function dsHeroWidget(ds, values) {
  const k = dsMeta(ds, values, "custom_30", "kind");
  return k && k !== "hide" && k !== "map" ? dsRead(ds, values, "custom_30") || null : null;
}

async function getDesignSettings(config, args) {
  let ds;
  try {
    ds = dsLoad();
  } catch (err) {
    return { status: "error", message: `The design settings map could not be read: ${(err && err.message) || String(err)}` };
  }
  const q = args.block === undefined || args.block === null ? "" : String(args.block).trim();
  // Several blocks in one call: one read of the site's values serves them all. Only split when every part names a block or a setting.
  const many = q.includes(",") ? q.split(",").map((x) => x.trim()).filter(Boolean) : [];
  if (many.length > 1 && many.every((x) => ds.names.has(x) || ds.m.blocks.some((k) => k.id === x))) {
    if (args.find !== undefined && args.find !== null && String(args.find).trim() !== "") return { status: "error", message: "Send block or find, not both." };
    if (many.length > 30) return { status: "error", message: `block takes at most 30 blocks in one call (got ${many.length}).` };
    const blocks = [];
    for (const id of many) blocks.push(await getDesignSettings(config, { block: id }));
    return { blocks };
  }
  const get = (path, query) => makeRequest(config, "GET", path, query, null).catch(() => null);
  if (args.find !== undefined && args.find !== null && String(args.find).trim() !== "") {
    if (q) return { status: "error", message: "Send block or find, not both." };
    const got = await dsValues(config, ds);
    if (got.error) return { status: "error", message: got.error };
    return dsfFind(ds, got, args.find, dsCacheKey(config), get);
  }
  let b = null;
  let one = null;
  if (q) {
    b = ds.m.blocks.find((x) => x.id === q) || null;
    if (!b && ds.names.has(q)) one = ds.m.blocks.find((x) => dsBlockNames(x).includes(q));
    if (!b && !one) {
      const hits = dsFind(ds, q);
      if (hits.length !== 1) return hits.length > 8 ? { matches: hits.slice(0, 8).map((x) => `${x.id} ${x.title}`), more: hits.length - 8 } : { matches: hits.map((x) => `${x.id} ${x.title}`) };
      b = hits[0];
    }
  }
  const got = await dsValues(config, ds);
  if (got.error) return { status: "error", message: got.error };
  if (one) return dsOne(ds, one, q, got);
  if (!b) return dsfOverview(ds, got, dsDirectory(ds, got), dsCacheKey(config), get);
  let out = dsBlock(ds, b, got);
  if (out.css && b.widget && !(await dsfCachedCopy(dsCacheKey(config), "Bootstrap Theme - Homepage"))) out.css = dsRowCss(ds, b, got.values, out.css);
  if (out.css && /^hero\./.test(b.id)) {
    const home = await dsfHomePage(get);
    const on = home ? dsPageCssOn(out.css, home.content_css) : null;
    if (on) out.page_css = on;
    const hand = b.recipe && home ? pcssHeroHandRules(home.content_css, pcssRecipeKeys()) : [];
    if (hand.length) out.hand_rules = { message: PCSS_HAND_MSG, rules: hand };
    if (b.recipe && home) out.recipe_now = pcssRecipeNow(b.recipe, home.content_css, home.content_footer_html);
    const parts = b.recipe ? pcssHeroFields(await pcssHomeHtml(String(config.apiUrl || ""))) : null;
    if (parts) out.search_parts = { note: "The search form's parts in order, as the homepage prints them: field_icons entry N styles part N, and a list leaves the parts it gives null as they are. A part that draws its own icon in the search widget's markup keeps it under field_icons: to remove or change that icon, edit the hero search widget (updateWidget), not the recipe.", forms: parts };
  }
  if (/^hero\./.test(b.id)) {
    const hl = dsHeroLayout(got.values);
    if (hl) out.hero_layout = hl;
  }
  const hw = /^hero\.(primary|cta)/.test(b.id) ? b.widget || dsHeroWidget(ds, got.values) : null;
  if ((/^(?:section\.|home\.divider$)/.test(b.id) && b.widget) || hw) {
    const name = dsExpand(ds.m, hw || b.widget);
    out = Object.assign({ block: out.block, title: out.title, widget: name }, out);
    const copy = await dsfCachedCopy(dsCacheKey(config), name);
    if (copy) out.widget_copy = `This site's own copy: widget_id ${copy}; updateWidget edits it; deleteWidget removes it and BD's original widget shows again.`;
  }
  if (b.id === "hero.cta") out.hero_extra_content = await dsHeroExtra(config);
  if (b.id === "hero.primary" || b.id === "hero.background") {
    const hc = await udsHeroContrast(config).catch(() => null);
    if (hc) out.unreadable = hc;
  }
  if (b.id === "general.logo") {
    let si = null;
    try { si = await get("/api/v2/site_info/get", {}); } catch { si = null; }
    const bi = si && si.status === 200 && si.body && si.body.message ? si.body.message.brand_images_relative : null;
    if (bi && typeof bi === "object") out.text_logo = bi.website_logo ? `Not shown: the header shows the uploaded logo image (${bi.website_logo}), which replaces this title, slogan and icon. The image is changed in the admin, General Settings.` : "Shown in the header: this title, slogan and icon are the site's logo.";
  }
  if (out.settings) {
    const wc = await udsWidgetCss(config, out.settings.map((x) => ({ name: x.name, before: null, after: "" }))).catch(() => null);
    for (const r of wc || []) {
      const x = out.settings.find((s) => s.name === r.setting);
      if (!x) continue;
      const lead = r.choice ? "This choice may not show on the page" : "The page shows this rule, not this value";
      const at = udsWhere(r);
      const one = `${at.place} sets ${r.rule} { ${r.sets} }. Change it: ${at.fix}.`;
      x.overridden_by = x.overridden_by ? `${x.overridden_by} Also: ${one}` : `${lead}: ${one}`;
    }
    const wr = wc && /^hero\./.test(b.id) ? udsWidgetRules(wc, wc.cssOf) : [];
    if (wr.length) out.widget_rules = wr;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Synthetic tool: updateDesignSettings — writes design settings by name. Every value is checked
// against the map (and the site's own option lists) before anything is sent; the write is one
// call to the core `apply` endpoint, all or nothing, each entry guarded by `expect`.
// Mirrored in Worker `src/index.ts` (uds* functions). Keep in sync.
// ---------------------------------------------------------------------------
const UDS_MAX = 100;
const UDS_NOTE_PAGE = "A Design Settings page already open in a browser puts back the values it loaded on its next save: reload it before saving there.";
const UDS_CC = "Custom Content holds one widget reference. Create a site widget and send <div>[widget=Name]</div>.";
const UDS_CC_HTML = "This value is editor HTML. Custom Content holds one widget reference: put the HTML in a site widget and send <div>[widget=Name]</div>.";
const UDS_ROW_WRAP = "Row widget: one <section> whose first child is <div class=\"container\">; no negative margin into neighbouring rows. Live counts in its PHP: bd_controller::user(WEBSITE_DB)->getCount('user_id', array(array('column' => 'active', 'value' => 2))); same on data_posts (post_status 1) and list_professions.";
const UDS_ROW_WIDGET = "To show a site widget as a section, set a free Custom Content block (homepage_content_2 to 10) to <div>[widget=Name]</div> and place that block with home_rows.";
const UDS_UNSIGNED = "This undo was not issued by this tool for this site; send settings instead.";
const UDS_LOST = "The site's response was lost; the result was confirmed by reading the settings back.";
const UDS_HERO_FORCED = ["HS:Hero Message with Button Links", "HS:Hero Message with Link"];
const UDS_LISTS = { post_types: "/api/v2/data_categories/get", plans: "/api/v2/subscription_types/get", sidebars: "/api/v2/sidebars/get", menus: "/api/v2/menus/get" };
const UDS_NEED = { post_types: "Post Types GET", plans: "Membership Plans GET", sidebars: "Sidebars GET", menus: "Menus GET" };
const UDS_VOID = ["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "source", "track", "wbr"];
const UDS_PERM = "Design Settings GET, POST, PUT and DELETE";
let _udsIdx = null;

// Every stored name the map knows, with its field, label and (for the 15 homepage rows) its row number.
function udsIndex(ds) {
  if (_udsIdx) return _udsIdx;
  const idx = new Map();
  for (const b of ds.m.blocks) {
    if (!b.rows) {
      for (const f of b.fields) idx.set(f.n, { f, label: f.l, N: null, opts: ds.idx.get(f.n).opts });
      continue;
    }
    b.rows.forEach((row, i) => {
      const N = String(b.N[0] + i);
      for (const f of b.fields) idx.set(f.n === "{row}" ? row : f.n.split("{N}").join(N), { f, label: f.l.split("{N}").join(N), N, opts: ds.idx.get(f.n).opts });
    });
  }
  _udsIdx = idx;
  return idx;
}

// A row setting saved by name: the section that row shows now and its own settings, where the next write for that section goes.
function udsNowShows(ds, idx, plan) {
  const out = [];
  for (const e of plan) {
    const x = idx.get(e.name);
    if (e.gen || !x || x.f.n !== "{row}" || e.value === "") continue;
    const b = ds.m.blocks.find((y) => y.widget && dsExpand(ds.m, y.widget) === dsRowValue(ds.m, e.value));
    if (b) out.push({ row: Number(x.N), block: b.id, title: b.title, settings: b.fields.map((f) => `${f.n} ${f.l}`).join("; ") });
  }
  return out;
}

function udsRowsBlock(ds) {
  return ds.m.blocks.find((b) => b.rows);
}

// The values a row field's rules read: the row block's template names mapped onto that row.
function udsRuleValues(ds, x, R) {
  if (!x.N) return R;
  const rb = udsRowsBlock(ds);
  const rv = Object.assign({}, R);
  for (const g of rb.fields) rv[g.n] = R[g.n === "{row}" ? rb.rows[Number(x.N) - rb.N[0]] : g.n.split("{N}").join(x.N)];
  return rv;
}

function udsClauseNames(ds, clauses, N, out) {
  if (!Array.isArray(clauses)) return;
  const rb = udsRowsBlock(ds);
  for (const c of clauses) {
    if (c[0] === "any") udsClauseNames(ds, c[1], N, out);
    else if (c[0] === "rows") for (const n of rb.rows) out.add(n);
    else if (typeof c[0] === "string") {
      const n = c[0] === "{row}" && N ? rb.rows[Number(N) - rb.N[0]] : N ? c[0].split("{N}").join(N) : c[0];
      if (ds.names.has(n)) out.add(n);
    }
  }
}

// Names the cross-field checks read, whatever the call changes.
function udsCheckNames(ds) {
  const rb = udsRowsBlock(ds);
  const out = ["custom_30", "postIdCategorySelected", "digitalCategorySelected", "search_box_placement", "custom_216", "custom_25", "HL-HSOO-top_level-display"];
  rb.rows.forEach((row, i) => {
    const N = String(rb.N[0] + i);
    out.push(row, `section_${N}_background_enabled`, `section_${N}_background`);
  });
  return out;
}

function udsShow(v) {
  return JSON.stringify(v.length > 60 ? v.slice(0, 57) + "..." : v);
}

function udsCap(list) {
  return list.length > 20 ? `${list.slice(0, 20).join(", ")} … and ${list.length - 20} more; see getDesignSettings` : list.join(", ");
}

function udsYes(v) {
  return v === true || v === 1 || v === "1" || v === "true";
}

// `a,b` needs every add-on, `a|b` any one. Only a definite "off" from core counts; an add-on core does not report is not refused.
function udsAddonOff(expr, addons) {
  const off = (a) => !!addons && addons[a] === false;
  return expr.includes("|") ? expr.split("|").every(off) : expr.split(",").some(off);
}

function udsColour(v, name) {
  const m = /^rgb\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})\s*\)$/.exec(v)
    || (name === "post_image_bg_color" ? /^rgba\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(0|1|0?\.\d+|1\.0+)\s*\)$/.exec(v) : null);
  return !!m && [m[1], m[2], m[3]].every((n) => Number(n) <= 255);
}

// Rich text: no script, style or PHP, and every opened tag closed in order.
function udsHtmlBad(v) {
  if (/<\s*\/?\s*(script|style)\b/i.test(v) || v.includes("<?")) return true;
  const stack = [];
  const re = /<\s*(\/?)\s*([a-zA-Z][a-zA-Z0-9-]*)\b[^>]*?(\/?)\s*>/g;
  let m;
  while ((m = re.exec(v))) {
    const tag = m[2].toLowerCase();
    if (UDS_VOID.includes(tag) || m[3] === "/") continue;
    if (m[1]) {
      if (stack.pop() !== tag) return true;
    } else stack.push(tag);
  }
  return stack.length > 0 || /<\s*\/?\s*[a-zA-Z]/.test(v.replace(re, ""));
}

function udsPostKind(r, p) {
  if (p === "single") return ["20", "9"].includes(String(r.data_type));
  if (p === "multi") return String(r.data_type) === "4";
  return p === "digital" && String(r.is_digital_product) === "1";
}

// A 403 is a missing permission only when the body is BD's own permission message; anything else is a firewall block.
function udsAnswer(status, body, need) {
  if (status >= 300 && status < 400) return { error: `Blocked by an HTTP ${status} redirect. Set your MCP site URL to the site's final host and reconnect.` };
  if (status === 429) return { error: "Rate limit exceeded (HTTP 429). Wait 60 seconds before retrying." };
  if (status === 401) return { error: "API key error (HTTP 401). Verify the key in BD Admin → Developer Hub, then retry." };
  if (status === 403 && !(body && typeof body === "object" && DS_PERMISSION.test(String(body.message)))) {
    return { error: "The site's firewall blocked the request (HTTP 403); nothing was written. Rich text or code in a value can trigger it: change the value, or ask the site owner to check the firewall." };
  }
  if (status === 403 || (status === 404 && (!body || typeof body !== "object"))) {
    return { error: `Permission denied for updateDesignSettings (HTTP ${status}). In BD Admin → Developer Hub → your API key → edit Permissions → enable ${need} → Save. Works immediately.` };
  }
  return { status, body };
}

async function udsFetch(config, method, p, query, form, need) {
  let result;
  try {
    result = await makeRequest(config, method, p, query, form);
  } catch (err) {
    return { error: `Network error: ${(err && err.message) || String(err)}`, lost: true };
  }
  return udsAnswer(result.status, result.body, need);
}

// One list endpoint, every page, fetched at most once per call (`lists` memoises by path and query).
function udsRows(config, lists, p, query, need) {
  const key = p + JSON.stringify(query || {});
  if (!lists[key]) {
    lists[key] = (async () => {
      const rows = [];
      let page = null;
      for (let i = 0; i < 10; i++) {
        const q = Object.assign({ limit: "100" }, query || {});
        if (page) q.page = page;
        const r = await udsFetch(config, "GET", p, q, null, need);
        if (r.error) return { error: r.error };
        const body = r.body;
        if (!body || typeof body !== "object" || body.status !== "success") {
          if (body && typeof body === "object" && / not found$/.test(String(body.message))) break;
          return { error: `The site answered HTTP ${r.status} without the list.` };
        }
        const got = Array.isArray(body.message) ? body.message : body.message && typeof body.message === "object" ? [body.message] : [];
        for (const row of got) rows.push(row);
        page = body.next_page || null;
        if (!page || got.length === 0) break;
      }
      return { rows };
    })();
  }
  return lists[key];
}

// A value for a field whose options come from the site. Returns the problem, or null.
async function udsSiteProblem(config, lists, site, v, R, label) {
  const k = site.split(":")[0];
  const rest = site.slice(k.length + 1);
  const not = (choices) => `${udsShow(v)} is not an option for ${label}.` + (choices ? ` This site's choices: ${udsCap(choices)}.` : "");
  if (k === "top_categories" || k === "sub_categories") {
    if (!/^\d+$/.test(v)) return not(null);
    const top = k === "top_categories";
    const got = await udsRows(config, lists, top ? "/api/v2/list_professions/get" : "/api/v2/list_services/get", { property: top ? "profession_id" : "service_id", property_value: v }, top ? "Top Categories GET" : "Sub Categories GET");
    if (got.error) return `${label} could not be checked: ${got.error}`;
    const parent = String(R["HL-HSOO-top_level-display"] === undefined ? "" : R["HL-HSOO-top_level-display"]);
    return got.rows.some((r) => String(top ? r.profession_id : r.service_id) === v && (top || String(r.profession_id) === parent)) ? null : not(null);
  }
  if (!UDS_LISTS[k]) return null;
  const got = await udsRows(config, lists, UDS_LISTS[k], null, UDS_NEED[k]);
  if (got.error) return `${label} could not be checked: ${got.error}`;
  let choices;
  if (k === "post_types") {
    const kinds = rest.split("|");
    choices = got.rows.filter((r) => kinds.some((p) => udsPostKind(r, p))).map((r) => [String(r.data_id), `${r.data_id} (${r.data_name})`]);
  } else if (k === "plans") {
    choices = got.rows.map((r) => [String(r.subscription_id), `${r.subscription_id} (${r.subscription_name})`]);
  } else if (k === "sidebars") {
    choices = [["", "\"\" (no sidebar)"]].concat(got.rows.map((r) => [String(r.name), JSON.stringify(String(r.name))]));
  } else {
    choices = got.rows.filter((r) => rest === "header_or_main" && dsMenuFits(r)).map((r) => [String(r.menu_name), JSON.stringify(String(r.menu_name))]);
  }
  if (choices.some((c) => c[0] === v)) return null;
  const list = choices.map((c) => c[1]);
  if (k !== "menus") return not(list);
  // A menu that meets the name rule but is switched off gets its own reason, never the rule it already meets.
  if (got.rows.some((r) => String(r.menu_name) === v && dsMenuNameFits(r))) return `${udsShow(v)} is not an option for ${label}. This menu is disabled (menu_active 0).` + (list.length ? ` This site's choices: ${udsCap(list)}.` : "");
  return `${not(list)} ${DS_MENU_PICK}`;
}

function udsRefused(x, name, label) {
  if (name === "homepage_content_1") return `${label} is tied to the Home page record and is not changed by this tool.`;
  if (x.f.t === "embed") return `${label} takes embed code and is not changed by this tool yet.`;
  if (x.f.t === "hidden") return "This divider setting is copied into its row by the settings page; change the row instead.";
  return `${label} is never written as a design setting.` + (x.f.note ? ` ${x.f.note.split(". ")[0].replace(/\.$/, "")}.` : "");
}

// A setting that shows or hides one thing, told by the admin's own wording of its options ("Yes - Display Main Menu",
// "No - Hide Main Menu"): the stored value of each. The stored value alone does not say it: in some, 0 is the one that shows.
// These pages test for a stored 1, so a value never saved hides. Every other such setting is tested for the value that hides.
const DS_EMPTY_HIDES = ["custom_148", "custom_113", "custom_77"];
function dsShowHide(f, opts) {
  if (!f || f.t !== "sel" || !opts) return null;
  const pick = (re) => opts.filter((o) => re.test(String(o[1])));
  const shown = pick(/^((Yes|No)\s*[-,]\s*)?(Display|Show)\b/);
  const hidden = pick(/^((Yes|No)\s*[-,]\s*)?Hide\b/);
  return shown.length === 1 && hidden.length === 1 ? { shown: String(shown[0][0]), hidden: String(hidden[0][0]), empty: DS_EMPTY_HIDES.includes(f.n) ? "hidden" : "shown" } : null;
}

// The admin's wording of a stored option, so an answer says what the value means.
function udsNow(x, v) {
  if (!x || x.f.t !== "sel" || typeof v !== "string") return undefined;
  const at = v === "" && x.f.d !== undefined ? x.f.d : v;
  const o = (x.opts || []).find((y) => y[0] === at);
  return o && o[1] !== o[0] ? o[1] : undefined;
}

// The form the admin would store: ids as "1,2"; a number equal to exactly one option (".9" for "0.9",
// "080" for "80") becomes that option; a whole number in a range loses its leading zeros;
// "shown" or "hidden" becomes the value that does it.
function udsNormal(ds, x, v) {
  if (x.f.t === "ids") return /^\d+(\s*,\s*\d+)*$/.test(v) ? v.split(",").map((s) => s.trim()).join(",") : v;
  if (x.f.t !== "sel") return v;
  const opts = (x.opts || []).map((o) => dsExpand(ds.m, o[0]));
  if (opts.includes(v)) return v;
  const word = /^(shown?|hidden|hide)$/i.exec(v);
  const sees = word && dsShowHide(x.f, x.opts);
  if (sees) return /^s/i.test(word[1]) ? sees.shown : sees.hidden;
  if (!/^[+-]?(\d+\.?\d*|\.\d+)$/.test(v)) return v;
  const same = opts.filter((o) => /^[+-]?(\d+\.?\d*|\.\d+)$/.test(o) && Number(o) === Number(v));
  if (same.length === 1) return same[0];
  return x.f.r && /^\d+$/.test(v) ? String(Number(v)) : v;
}

// One setting against the map. Returns the problem, or null.
async function udsCheck(config, ds, idx, e, R, addons, lists) {
  const x = idx.get(e.name);
  if (!x) return `\`${e.name}\` is not a design setting this tool knows. Call getDesignSettings for the block you want.`;
  const f = x.f;
  const v = e.value;
  const label = `${x.label} (\`${e.name}\`)`;
  const cc = /^homepage_content_([2-9]|10)$/.test(e.name);
  if (f.refuse && !cc) return udsRefused(x, e.name, label);
  if (f.t === "code") return null;
  if (v.includes("\\")) return `${label}: backslashes are removed when the page prints this value.`;
  if (cc) {
    if (v === "") return null;
    const w = /^\[widget=([^[\]%<>]+)\]$/.exec(v) || /^<(?:p|div)>\[widget=([^[\]%<>]+)\]<\/(?:p|div)>$/.exec(v);
    if (!w) return /^\s*</.test(v) ? UDS_CC_HTML : UDS_CC;
    if (/^Bootstrap Theme - Display - Custom Content \d+$/.test(w[1])) return `${label}: a Custom Content block cannot show a Custom Content block.`;
    if (/^DISABLED - ./.test(w[1])) return `${label}: ${wcOffSay(w[1].slice(11))} Then send <div>[widget=${w[1].slice(11)}]</div>.`;
    const got = await udsRows(config, lists, "/api/v2/data_widgets/get", { property: "widget_name", property_value: w[1] }, "Widgets GET");
    if (got.error) return `${label} could not be checked: ${got.error}`;
    return got.rows.some((r) => r.widget_name === w[1] && r.widget_id && !udsYes(r.is_default)) ? null : `No site widget named ${w[1]}. Create it first.`;
  }
  if (f.t === "embed") return `${label} is not changed by this tool yet.`;
  if (f.addon && udsAddonOff(f.addon, addons)) return `${x.label} needs the ${f.addon} add-on, which is not active on this site.`;
  if (f.t === "color") {
    if (v === "" || udsColour(v, e.name)) return null;
    return `${label} takes a colour as rgb(R, G, B)${e.name === "post_image_bg_color" ? " or rgba(R, G, B, A)" : ""}, each 0 to 255, such as rgb(255, 0, 0).`;
  }
  if (f.t === "html" || f.t === "area") {
    return udsHtmlBad(v) ? `${label} takes simple HTML: closed tags, no script, style or PHP. Put a design in a site widget and reference it.` : null;
  }
  if (f.t === "ids") {
    if (v === "") return null;
    const got = await udsRows(config, lists, UDS_LISTS.plans, null, UDS_NEED.plans);
    if (got.error) return `${label} could not be checked: ${got.error}`;
    const plans = got.rows.map((r) => String(r.subscription_id));
    if (/^\d+(,\d+)*$/.test(v) && v.split(",").every((id) => plans.includes(id))) return null;
    return `${label} takes plan ids from this site, comma-separated: ${udsCap(got.rows.map((r) => `${r.subscription_id} (${r.subscription_name})`))}.`;
  }
  if (f.t === "font") return v === "" || /^[A-Za-z0-9 ]{1,60}$/.test(v) ? null : `${label} takes one font family name, such as Open Sans: letters, digits and spaces.`;
  if (f.t === "icon") return /^[A-Za-z0-9 _-]*$/.test(v) ? null : `${label} takes a Font Awesome 4.7 class such as fa-heart: letters, digits, spaces, - and _.`;
  if (f.t === "img") return v === "" || /^(https?:\/\/[A-Za-z0-9.-]+(:\d+)?)?\/[A-Za-z0-9._~%\/+-]*(\?[A-Za-z0-9._~%\/+=&-]*)?$/.test(v) ? null : `${label} takes a site image path such as /images/photo.webp, an https image URL, or "" for none.`;
  if (f.t !== "sel" && /[<"`]|\$\{/.test(v)) return `${label} takes plain text: no <, ", backtick or \${.`;
  const opts = (x.opts || []).map((o) => [dsExpand(ds.m, o[0]), o[1], o[2] || {}]);
  const want = f.n === "{row}" && v === "Homepage Content" ? dsExpand(ds.m, "D:Custom Content 1") : v;
  const hit = opts.find((o) => o[0] === want);
  if (hit) return hit[2].addon && udsAddonOff(hit[2].addon, addons) ? `${hit[1]} (${label}) needs the ${hit[2].addon} add-on, which is not active on this site.` : null;
  if (f.r) {
    const n = /^(0|[1-9]\d*)$/.test(v) ? Number(v) : NaN;
    if (n >= f.r[0] && n <= f.r[1] && (n - f.r[0]) % f.r[2] === 0) return null;
    return `${label} takes ${f.r[0]} to ${f.r[1]} in steps of ${f.r[2]}${opts.length ? ", or " + opts.map((o) => JSON.stringify(o[0])).join(", ") : ""}.`;
  }
  if (f.site && f.site.startsWith("menus") && f.d !== undefined && v === dsExpand(ds.m, f.d)) return null;
  if (f.site) return f.t === "hidden" && v === "" ? null : udsSiteProblem(config, lists, f.site, v, R, label);
  // A number between two steps of a numeric scale (.45 on 0, .1 … 1) is saved as the nearest step, the higher on a tie;
  // a list of whole numbers or codes (1 = Left, 2 = Right) still refuses.
  const nums = opts.length > 2 && opts.every((o) => /^-?(\d+\.?\d*|\.\d+)$/.test(o[0])) && /^-?(\d+\.?\d*|\.\d+)$/.test(v) && opts.some((o) => Number(o[0]) % 1 !== 0) ? opts.map((o) => [Number(o[0]), o[0]]).sort((a, b) => a[0] - b[0]) : null;
  if (nums && Number(v) > nums[0][0] && Number(v) < nums[nums.length - 1][0] && Number(v) % 1 !== 0) {
    const n = Number(v);
    const up = nums.findIndex((o) => o[0] > n);
    const pick = n - nums[up - 1][0] < nums[up][0] - n - 1e-9 ? nums[up - 1] : nums[up];
    e.value = pick[1];
    return null;
  }
  if (opts.length) return `${udsShow(v)} is not an option for ${label}. Options: ${udsCap(opts.map((o) => JSON.stringify(o[0])))}.` + (f.n === "{row}" ? ` ${UDS_ROW_WIDGET}` : "");
  return null;
}

// Checks on the state after this call (stored values overlaid with it). Each runs only when the call
// touches one of the settings it reads, so a call is never refused for a state it leaves alone.
async function udsCross(config, ds, entries, R, lists, refused, rowsView) {
  const m = ds.m;
  const out = [];
  const touched = new Set(entries.map((e) => e.name));
  const add = (name, problem) => { if (!refused.has(name)) out.push({ name, problem }); };
  const heroVal = dsRead(ds, R, "custom_30");
  const hero = ds.idx.get("custom_30").opts.find((o) => dsExpand(m, o[0]) === heroVal);
  const meta = hero && hero[2] ? hero[2] : {};
  if (meta.pt && ["custom_30", "postIdCategorySelected", "digitalCategorySelected"].some((n) => touched.has(n))) {
    const idName = meta.pt === "digital" ? "digitalCategorySelected" : "postIdCategorySelected";
    const id = String(R[idName] === undefined ? "" : R[idName]);
    const got = await udsRows(config, lists, UDS_LISTS.post_types, null, UDS_NEED.post_types);
    if (got.error) add(touched.has("custom_30") ? "custom_30" : idName, `${hero[1]} could not be checked: ${got.error}`);
    else {
      const ok = got.rows.filter((r) => udsPostKind(r, meta.pt));
      if (!ok.some((r) => String(r.data_id) === id)) {
        add(touched.has("custom_30") ? "custom_30" : idName, `${hero[1]} needs ${idName} set to a ${DS_POST_KINDS[meta.pt]} post type id. This site's choices: ${udsCap(ok.map((r) => `${r.data_id} (${r.data_name})`))}.`);
      }
    }
  }
  const searchKind = ["member_search", "post_search"].includes(meta.kind) || (meta.kind === "cta" && !UDS_HERO_FORCED.some((h) => dsExpand(m, h) === heroVal));
  if (searchKind && ["search_box_placement", "custom_216", "custom_25", "custom_30"].some((n) => touched.has(n))) {
    if (dsRead(ds, R, "search_box_placement") === "inside_secondary" && (dsRead(ds, R, "custom_216") === "12" || dsRead(ds, R, "custom_25") === "center")) {
      add("search_box_placement", `With this layout the hero would print no search box: it is placed in the hero secondary column, which ${dsRead(ds, R, "custom_216") === "12" ? "Content Area Width 100%" : "Content Alignment center"} removes.`);
    }
  }
  const rb = udsRowsBlock(ds);
  const cc1 = [dsExpand(m, "D:Custom Content 1"), "Homepage Content"];
  const ccRows = rb.rows.filter((n) => cc1.includes(R[n]));
  if (ccRows.length > 1 && ccRows.some((n) => touched.has(n))) {
    add(ccRows.find((n) => touched.has(n)), `Custom Content 1 can be shown once; rows ${ccRows.map((n) => rb.N[0] + rb.rows.indexOf(n)).join(" and ")} hold it.`);
  }
  rb.rows.forEach((row, i) => {
    const N = String(rb.N[0] + i);
    const on = `section_${N}_background_enabled`;
    const bg = `section_${N}_background`;
    if ((touched.has(on) || touched.has(bg)) && R[on] === "1" && !udsColour(String(R[bg] === undefined ? "" : R[bg]), bg)) {
      const rv = rowsView ? rowsView.find((v) => String(v.row) === N) : null;
      add(bg, rv
        ? `Section ${N} (${rv.block}): its background is switched on with no colour, which prints black. home_rows sets the rows in this call, so section_${N}_* settings are left out: send this row's entry in home_rows as {"block": "${rv.block}", "background": "rgb(R, G, B)"}, or "background": "" for none.`
        : `Section ${N}: a background switched on with no colour prints black. Send ${bg} as rgb(R, G, B), or ${on} "0".`);
    }
  });
  return out;
}

// Changing custom_30 takes the site's own copy of the current hero widget off the homepage; a change inside that search
// (one tab, its fields) belongs in the copy. On 60842 "the search for the events" replaced a two-tab search with Events Search.
async function udsOwnHero(config, cur, R, plan, named) {
  if (named || !plan.some((e) => e.name === "custom_30")) return null;
  const was = String(cur.custom_30 || "");
  if (!was || was === String(R.custom_30 || "") || was === "Blank" || was === "Hide Homepage Hero Search") return null;
  const ws = await dsfSiteWidgets(dsCacheKey(config), (path, query) => makeRequest(config, "GET", path, query, null).catch(() => null));
  const own = ws && ws.byName ? ws.byName.get(was) : null;
  if (!own) return null;
  const tabs = Array.from(String(own.widget_data || "").matchAll(/role=["']tab["'][^>]*>\s*([^<]{1,60}?)\s*</g)).map((m) => m[1]);
  const stem = (t) => t.toLowerCase().split(/[^a-z]+/).filter((x) => x.length > 3 && x !== "search" && x !== "find").map((x) => x.replace(/s$/, ""));
  const asked = stem(String(R.custom_30 || "").replace(/^Bootstrap Theme - Homepage Search - /, ""));
  const tab = tabs.find((t) => stem(t).some((x) => asked.includes(x)));
  return { name: "custom_30", problem: `The hero is drawn by "${was}" (custom_30), and this site has its own copy of that widget (widget_id ${Number(own.widget_id)})${tabs.length ? `: a search with tabs ${tabs.map((t) => JSON.stringify(t)).join(", ")}` : " with its own code"}.${tab ? ` Its "${tab}" tab is already that search on this homepage: a change to it (its fields, their layout, one row) is updateWidget on widget_id ${Number(own.widget_id)}, inside that tab.` : ""} Changing custom_30 takes that copy${tabs.length ? ", with every tab," : ""} off the homepage. A change inside the current hero search is updateWidget on widget_id ${Number(own.widget_id)}. Send custom_30 again with user_named: true only when the user asked to remove the current hero search${tabs.length ? " with all its tabs" : ""}.` };
}
// Advisory notes on the planned state: add-on status, and a section placed in more than one row (the page shows it in each).
function udsAdvice(ds, idx, plan, R, addons) {
  const m = ds.m;
  const notes = [];
  const rb = udsRowsBlock(ds);
  for (const e of plan) {
    const x = idx.get(e.name);
    const need = [];
    if (x.f.addon) need.push(x.f.addon);
    const o = (x.opts || []).find((p) => dsExpand(m, p[0]) === e.value);
    if (o && o[2] && o[2].addon) need.push(o[2].addon);
    for (const a of need.join(",").split(/[,|]/).filter(Boolean)) {
      if (!addons || addons[a] === undefined) notes.push(`${x.label} needs the ${a} add-on; the site does not report whether it is active.`);
      else if (addons[a] === true) notes.push(`${x.label} needs the ${a} add-on, which is active on this site.`);
    }
    if (x.f.n === "{row}" && e.value !== "" && e.value !== "Homepage Content") {
      const also = rb.rows.filter((n) => n !== e.name && dsRowValue(m, R[n]) === dsRowValue(m, e.value)).map((n) => rb.N[0] + rb.rows.indexOf(n));
      if (also.length) notes.push(`${x.label}: the same section is also in row ${also.join(" and ")}; the page shows it in each row.`);
    }
  }
  if (plan.some((e) => DS_CC_REF.test(e.name) && dsfCcRef(e.value).name)) notes.push(UDS_ROW_WRAP);
  return notes;
}

// The undo's signature: first 24 hex of HMAC-SHA256(API key, site host + "\n" + canonical restore JSON).
async function udsSign(config, restore) {
  const host = String(config.domain || "").toLowerCase();
  const canon = JSON.stringify(restore.map((e) => ({ name: e.name, value: e.value, expect: e.expect })));
  return nodeCrypto.createHmac("sha256", String(config.apiKey || "")).update(host + "\n" + canon).digest("hex").slice(0, 24);
}

function udsSame(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

function udsInput(ds, args) {
  const problems = [];
  const add = (name, problem) => problems.push({ name, problem });
  const parse = (v) => {
    if (typeof v !== "string") return v;
    try {
      return JSON.parse(v);
    } catch (err) {
      return v;
    }
  };
  const settings = parse(args.settings);
  // user_named and dry_run sent inside settings (seen in production) are call flags, never design settings.
  if (settings && typeof settings === "object" && !Array.isArray(settings)) {
    args = Object.assign({}, args);
    for (const k of ["user_named", "dry_run"]) {
      if (!Object.prototype.hasOwnProperty.call(settings, k)) continue;
      const v = settings[k];
      delete settings[k];
      if (args[k] === undefined || args[k] === null) args[k] = v === true || v === "true" || v === 1 || v === "1" ? true : v === false || v === "false" || v === 0 || v === "0" ? false : v;
    }
  }
  for (const k of Object.keys(args)) if (!["settings", "home_rows", "undo", "dry_run", "user_named"].includes(k)) add(k, "Unknown key. Send settings and/or home_rows (or undo), dry_run and user_named.");
  if (args.user_named !== undefined && args.user_named !== null && typeof args.user_named !== "boolean") add("user_named", "Send true or false.");
  const undo = parse(args.undo);
  const rows = parse(args.home_rows);
  const hasS = settings !== undefined && settings !== null;
  const hasU = undo !== undefined && undo !== null;
  const hasR = rows !== undefined && rows !== null;
  if (args.dry_run !== undefined && args.dry_run !== null && typeof args.dry_run !== "boolean") add("dry_run", "Send true or false.");
  if ((hasS || hasR) && hasU) add("undo", "Send undo alone, without settings or home_rows.");
  if (!hasS && !hasU && !hasR) add("settings", "Send settings as {name: value}, home_rows, or undo from an earlier result.");
  if (problems.length) return { problems };
  let homeRows = null;
  if (hasR) {
    homeRows = udsHomeRowsInput(rows, add);
    if (problems.length) return { problems };
    if (!hasS) return { problems, settings: [], homeRows, dry_run: args.dry_run === true };
  }
  if (hasU) {
    const ok = undo && typeof undo === "object" && !Array.isArray(undo) && Array.isArray(undo.restore) && Object.keys(undo).every((k) => k === "restore" || k === "sig");
    const list = ok ? undo.restore : null;
    if (!list || list.length < 1 || list.length > UDS_MAX) {
      add("undo", `Send undo as an earlier result returned it: {"restore": [1 to ${UDS_MAX} entries], "sig": "..."}.`);
      return { problems };
    }
    const entries = [];
    const seen = new Set();
    for (const e of list) {
      const good = e && typeof e === "object" && !Array.isArray(e) && Object.keys(e).length === 3 && typeof e.name === "string"
        && (typeof e.value === "string" || e.value === null) && (typeof e.expect === "string" || e.expect === null);
      if (!good) add("undo", "Each restore entry is {name, value, expect}, as returned.");
      else if (!ds.names.has(e.name)) add(e.name, `\`${e.name}\` is not a design setting this tool knows. Call getDesignSettings for the block you want.`);
      else if (seen.has(e.name)) add(e.name, "Named more than once.");
      else {
        seen.add(e.name);
        entries.push({ name: e.name, value: e.value, expect: e.expect });
      }
    }
    return { problems, undo: entries, sig: undo.sig, dry_run: args.dry_run === true };
  }
  if (!settings || typeof settings !== "object" || Array.isArray(settings)) {
    add("settings", "Send settings as {name: value}.");
    return { problems };
  }
  const names = Object.keys(settings);
  if (names.length < 1 || names.length > UDS_MAX) {
    add("settings", `Send 1 to ${UDS_MAX} settings in one call.`);
    return { problems };
  }
  const entries = [];
  for (const n of names) {
    const v = settings[n];
    if (typeof v === "string") entries.push({ name: n, value: v.trim() });
    else if (typeof v === "number" && Number.isFinite(v)) entries.push({ name: n, value: String(v) });
    else add(n, "Send the value as a string.");
  }
  return { problems, settings: entries, homeRows, dry_run: args.dry_run === true, user_named: args.user_named === true };
}

// With the box behind the search hidden, the sub-title and the search text print on the hero: they take the headline colour.
const UDS_HERO_TEXT = ["custom_38", "custom_39"];
function udsHeroText(idx, entries, R, named) {
  const out = { problems: [], notes: [] };
  const val = (n) => String(R[n] === undefined || R[n] === null ? "" : R[n]).trim();
  const flat = (v) => String(v).replace(/\s+/g, "").toLowerCase();
  const shown = () => val("custom_32") !== "0" && val("custom_32") !== "";
  const pad = entries.find((e) => e.name === "search_box_padding");
  if (pad && /^\d+$/.test(pad.value) && Number(pad.value) < 8 && shown() && !entries.some((e) => e.name === "custom_32")) {
    entries.push({ name: "custom_32", value: "0" });
    R.custom_32 = "0";
    out.notes.push("custom_32 set to 0: search_box_padding under 8 puts the fields on the box edge. Send custom_32 in the same call to keep the box.");
  }
  const vis = entries.find((e) => e.name === "custom_32");
  if (vis && (vis.value === "0" || vis.value === "") && !pad && val("search_box_padding") !== "0") {
    entries.push({ name: "search_box_padding", value: "0" });
    R.search_box_padding = "0";
    out.notes.push("search_box_padding set to 0: with custom_32 hiding the box, its padding is only empty space around the search. Send search_box_padding in the same call to keep it.");
  }
  if (!entries.some((e) => e.name === "custom_32") || shown()) return out;
  const head = val("custom_26");
  if (!head) return out;
  const set = [];
  for (const n of UDS_HERO_TEXT) {
    const e = entries.find((x) => x.name === n);
    if (e) {
      if (!named && flat(e.value) !== flat(head)) {
        const x = idx.get(n);
        out.problems.push({ name: n, problem: `${x ? x.label : n} (\`${n}\`) prints on the hero while custom_32 hides the box. Send ${head} (the custom_26 color), or add user_named: true when the user named this color.` });
      }
      continue;
    }
    if (flat(val(n)) !== flat(head)) {
      entries.push({ name: n, value: head });
      R[n] = head;
      set.push(n);
    }
  }
  if (set.length) out.notes.push(`${set.join(" and ")} set to ${head} (the custom_26 color): with custom_32 hiding the box they print on the hero.`);
  return out;
}

const UDS_ROW_LOOK = ["top_spacing", "bottom_spacing", "background"];

// Placed Custom Content rows whose [widget=Name] names no site widget print an empty row. Names sent in this call were checked already.
async function udsRowsMissing(config, blocks, R, sent, lists) {
  const out = [];
  for (const b of blocks) {
    const cc = /^content\.([2-9]|10)$/.exec(b);
    if (!cc || sent.has(`homepage_content_${cc[1]}`)) continue;
    const ref = dsfCcRef(R[`homepage_content_${cc[1]}`]);
    if (!ref.name) continue;
    const got = await udsRows(config, lists, "/api/v2/data_widgets/get", { property: "widget_name", property_value: ref.name }, "Widgets GET");
    if (got.error) continue;
    if (!got.rows.some((r) => r.widget_name === ref.name && r.widget_id && !udsYes(r.is_default))) out.push(`${b} ([widget=${ref.name}])`);
  }
  return out.length ? `${out.join(", ")}: no site widget has that name, so the row prints empty. createWidget with that name, or drop the row.` : null;
}

const UDS_ROWS_SENT = "No section's spacing or background changed. undo lists row-numbered settings only because sections changed rows.";
const UDS_ROWS_SENT_LOOK = "Only the sections in look_changed got a new spacing or background. undo lists row-numbered settings because sections changed rows.";
// home_rows as sent: up to 15 entries, each a block id or {block, top_spacing?, bottom_spacing?, background?}.
function udsHomeRowsInput(rows, add) {
  if (!Array.isArray(rows)) {
    add("home_rows", "Send home_rows as an array of block ids, top to bottom.");
    return null;
  }
  if (rows.length > 15) {
    add("home_rows", `The homepage has 15 rows; home_rows lists ${rows.length} sections.`);
    return null;
  }
  const out = [];
  rows.forEach((r, i) => {
    const at = `home_rows entry ${i + 1}`;
    if (typeof r === "string") return out.push({ block: r.trim() });
    if (!r || typeof r !== "object" || Array.isArray(r) || typeof r.block !== "string") return add("home_rows", `${at}: send a block id, or {"block": id} with top_spacing, bottom_spacing or background.`);
    const extra = Object.keys(r).filter((k) => k !== "block" && !UDS_ROW_LOOK.includes(k));
    if (extra.length) return add("home_rows", `${at}: unknown key ${extra.join(", ")}. Keys: block, ${UDS_ROW_LOOK.join(", ")}.`);
    const e = { block: r.block.trim() };
    for (const k of UDS_ROW_LOOK) {
      if (r[k] === undefined || r[k] === null) continue;
      if (typeof r[k] === "number" && Number.isFinite(r[k])) e[k] = String(r[k]);
      else if (typeof r[k] === "string") e[k] = r[k].trim();
      else add("home_rows", `${at}: send ${k} as a string.`);
    }
    out.push(e);
  });
  return out;
}

// Every name the 15 rows are written with: the content setting and the four look settings of each row.
function udsRowNames(ds) {
  const rb = udsRowsBlock(ds);
  const out = [];
  rb.rows.forEach((row, i) => {
    const N = rb.N[0] + i;
    out.push(row, `section_${N}_top_spacing`, `section_${N}_bottom_spacing`, `section_${N}_background_enabled`, `section_${N}_background`);
  });
  return out;
}

// home_rows to row settings. A section on the homepage now moves with its four look values; a new one gets no
// background and spacing 0 (Custom Content, whose widget pads itself) or 90; rows after the last entry are emptied.
function udsHomeRows(ds, list, cur, R, addons) {
  const m = ds.m;
  const rb = udsRowsBlock(ds);
  const rowOpts = ds.idx.get("{row}").opts;
  const problems = [];
  const add = (problem) => problems.push({ name: "home_rows", problem });
  const optOf = (b) => rowOpts.find((o) => o[0] !== "" && dsExpand(m, o[0]) === dsExpand(m, b.widget));
  const blockOf = (v) => m.blocks.find((b) => b.widget && optOf(b) && dsExpand(m, b.widget) === dsRowValue(m, v));
  const has = (n) => Object.prototype.hasOwnProperty.call(cur, n);
  const look = (N) => ["top_spacing", "bottom_spacing", "background_enabled", "background"].map((k) => (has(`section_${N}_${k}`) ? cur[`section_${N}_${k}`] : null));
  const pool = [];
  rb.rows.forEach((row, i) => {
    const v = has(row) ? cur[row] : "";
    if (v === "") return;
    const b = blockOf(v);
    if (!b) add(`Row ${rb.N[0] + i} holds ${udsShow(v)}, which no block id names; change that row with settings instead.`);
    else pool.push({ block: b.id, raw: v, look: look(rb.N[0] + i), used: false });
  });
  const placed = list.map((e, k) => {
    const at = `home_rows entry ${k + 1} (${e.block})`;
    const b = m.blocks.find((x) => x.widget && (x.id === e.block || dsExpand(m, x.widget) === e.block));
    const o = b ? optOf(b) : null;
    if (!o) return add(`${at}: not a homepage section. Use a block id from getDesignSettings: homepage.rows[].block, section.*, content.1 to content.10 or home.divider. ${UDS_ROW_WIDGET}`);
    if (o[2] && o[2].addon && udsAddonOff(o[2].addon, addons)) return add(`${at}: ${o[1]} needs the ${o[2].addon} add-on, which is not active on this site.`);
    const cc = /^content\.(\d+)$/.exec(b.id);
    if (cc && cc[1] !== "1" && String(R[`homepage_content_${cc[1]}`] === undefined ? "" : R[`homepage_content_${cc[1]}`]) === "") {
      return add(`${at}: Custom Content ${cc[1]} is empty. Set homepage_content_${cc[1]} to <div>[widget=Name]</div> in settings in the same call.`);
    }
    const prev = pool.find((p) => p.block === b.id && !p.used);
    let row;
    if (prev) {
      prev.used = true;
      row = { block: b.id, label: o[1], raw: prev.raw, look: prev.look.slice() };
    } else {
      row = { block: b.id, label: o[1], raw: b.id === "content.1" ? "Homepage Content" : dsExpand(m, b.widget), look: cc ? ["0", "0", "0", ""] : ["90", "90", "0", ""], added: true };
    }
    for (const [k, j] of [["top_spacing", 0], ["bottom_spacing", 1]]) {
      if (e[k] === undefined) continue;
      if (e[k] === "" || (/^(0|[1-9]\d*)$/.test(e[k]) && Number(e[k]) <= 200 && Number(e[k]) % 10 === 0)) row.look[j] = e[k] === "" ? "" : String(Number(e[k]));
      else add(`${at}: ${k} takes 0 to 200 in steps of 10, or "" (40px).`);
    }
    if (e.background !== undefined) {
      if (e.background === "") row.look[2] = "0";
      else if (udsColour(e.background, "")) {
        row.look[2] = "1";
        row.look[3] = e.background;
      } else add(`${at}: background takes rgb(R, G, B), or "" for none.`);
    }
    return row;
  });
  const gone = pool.filter((p) => !p.used).map((p) => p.block);
  if (gone.length && list.some((e) => UDS_ROW_LOOK.some((k) => e[k] !== undefined))) add(`home_rows is the whole homepage, top to bottom: this list leaves out ${gone.join(", ")}, so those sections would be removed. To change a row's spacing or background, send settings section_N_top_spacing, section_N_bottom_spacing, section_N_background_enabled and section_N_background. To remove sections, send home_rows with block ids only.`);
  if (problems.length) return { problems };
  const entries = [];
  const order = [];
  rb.rows.forEach((row, i) => {
    const N = rb.N[0] + i;
    const p = placed[i];
    const want = p ? [p.raw].concat(p.look) : ["", "", "", "0", ""];
    const names = [row, `section_${N}_top_spacing`, `section_${N}_bottom_spacing`, `section_${N}_background_enabled`, `section_${N}_background`];
    names.forEach((n, j) => {
      const v = want[j] === null ? (j === 3 ? "0" : "") : want[j];
      const same = has(n) ? cur[n] === v : v === "" || (j === 3 && v === "0");
      if (!same) entries.push({ name: n, value: v, gen: true });
    });
    if (p) order.push(`${N} ${p.block} (${p.label})${p.added ? " new" : ""}`);
  });
  const removed = pool.filter((p) => !p.used).map((p) => p.block);
  const view = placed.map((p, i) => {
    const v = { row: rb.N[0] + i, block: p.block };
    if (p.added) v.new = true;
    for (const k of UDS_ROW_LOOK) if (list[i][k] !== undefined) v[k] = list[i][k];
    return v;
  });
  return { problems, entries, order, removed, blocks: placed.map((p) => p.block), view };
}

// One GET of `context` for the named settings: { cur, dups (name -> ids), addons } or { error }.
async function udsContext(config, names) {
  const ctx = await udsFetch(config, "GET", "/api/v2/website_design_settings/context", { names: names.join(",") }, null, UDS_PERM);
  if (ctx.error) return { error: ctx.error };
  const c = ctx.body && typeof ctx.body === "object" && ctx.body.status === "success" ? ctx.body.message : null;
  if (!c || !c.values || typeof c.values !== "object") return { error: `The site answered HTTP ${ctx.status} without the current settings.` };
  const dups = {};
  for (const d of Array.isArray(c.duplicates) ? c.duplicates : []) if (d && typeof d.name === "string") dups[d.name] = (Array.isArray(d.ids) ? d.ids : []).map(Number).sort((a, x) => a - x);
  return { cur: c.values, dups, addons: c.addons && typeof c.addons === "object" ? c.addons : null };
}

// One POST to core. Core refusals come back in this tool's refusal shape. A lost response
// (network error, timeout, 5xx, a body that is not JSON) is marked `lost`: the write may have landed.
async function udsApply(config, changes) {
  const r = await udsFetch(config, "POST", "/api/v2/website_design_settings/apply", null, { changes: JSON.stringify(changes) }, UDS_PERM);
  if (r.error) return r.lost ? { status: "error", message: r.error, lost: true } : { status: "error", message: r.error };
  const body = r.body;
  if (body && typeof body === "object" && body.status === "success" && body.message && body.message.status === "applied") return { core: body.message };
  if (body && typeof body === "object" && Array.isArray(body.refused)) {
    return { status: "refused", problems: body.refused.map((x) => ({ name: String(x.item), problem: String(x.reason) })) };
  }
  const out = { status: "error", message: body && typeof body === "object" && body.message ? String(body.message).slice(0, 300) : `The site answered HTTP ${r.status} without a result.` };
  if (body && typeof body === "object" && body.rolled_back !== undefined) {
    out.rolled_back = body.rolled_back;
    out.not_restored = body.not_restored;
  } else if (!body || typeof body !== "object" || r.status >= 500) out.lost = true;
  return out;
}

// BD's settings CSS prints each setting on known selectors (openapi/setting-selectors.json, generated from the settings
// stylesheet widget). A site widget's own rule on the same element and property wins over the setting, so a saved setting
// can leave the page unchanged: the reply names each such rule on the homepage.
const UDS_SITE = { website_css: "Additional CSS", website_head: "Additional HEAD code", website_footer: "Additional footer code" };
function udsWhere(r) {
  const w = r.where;
  if (w.widget_id) return { place: `site widget ${w.widget_id} "${w.widget}"`, fix: `updateWidget {widget_id: ${w.widget_id}, replace:[{field:"${w.field || "widget_style"}", find:"${r.sets}", with}]}` };
  if (w.page && w.field !== "content_css") return { place: `a <style> in the home page's ${w.field}`, fix: `updateWebPage {seo_id: ${w.seo_id}, ${w.field}} with that rule changed` };
  if (UDS_SITE[w.field]) return { place: `the sitewide ${UDS_SITE[w.field]} (${w.field})`, fix: `updateDesignSettings {settings:{${w.field}: <its value with that rule changed>}}` };
  return { place: "the home page CSS", fix: "updatePageCss" };
}
const udsStyles = (html) => [...String(html || "").matchAll(/<style[^>]*>([\s\S]*?)<\/style>/gi)].map((m) => m[1]).join("\n");
// One note per setting and record, naming up to 3 of its rules, so one record's many rules do not crowd out another record's.
function udsWcssNotes(idx, rules) {
  const groups = new Map();
  for (const r of rules) {
    const k = r.setting + "|" + JSON.stringify(r.where);
    const g = groups.get(k) || groups.set(k, { r, list: [] }).get(k);
    const one = `${r.rule} { ${r.sets} }`;
    if (g.list.length < 3 && !g.list.includes(one)) g.list.push(one);
  }
  const lines = [];
  for (const { r, list } of groups.values()) {
    if (lines.length >= 12) break;
    const x = idx.get(r.setting);
    const { place, fix } = udsWhere(r);
    const has = list.length > 1 ? `its own rules on the same elements, ${list.join("; ")}` : `its own rule on the same element, ${list[0]}`;
    const that = list.length > 1 ? "those rules" : "that rule";
    lines.push(r.choice
      ? `MAY NOT SHOW ON THE HOMEPAGE: ${x ? x.label : r.setting} (\`${r.setting}\`) is saved, but ${place} has ${has}. Where the page still looks the same, change ${that}: ${fix}.`
      : `NOT SHOWN ON THE HOMEPAGE: ${x ? x.label : r.setting} (\`${r.setting}\`) is saved, but ${place} has ${has}, and the page shows that value. To change what the page shows, change ${that}: ${fix}.`);
  }
  return lines;
}
let _udsSel = null;
function udsSelMap() {
  if (!_udsSel) { try { _udsSel = JSON.parse(fs.readFileSync(path.join(__dirname, "openapi", "setting-selectors.json"), "utf8")); } catch { _udsSel = {}; } }
  return _udsSel;
}
// BD prints the homepage hero inside all of these; a rule under one overrides a setting printed under another.
const UDS_HERO = new Set([".homepage_settings", ".homepage_title", ".homepage_map", "#first_container"]);
// A selector's parts, split at the spaces and combinators outside parentheses (".x:not(.a .b)" stays one part).
function udsParts(sel) {
  let s = sel, p;
  do { p = s; s = s.replace(/\([^()]*\)/g, "()"); } while (s !== p);
  return s.replace(/\s*([>+~])\s*/g, " ").trim().split(/\s+/);
}
// .btn is too common a key for most properties; Button Corner Style's corners are printed on .btn itself.
function udsSelKey(sel, prop) {
  const wide = (t) => DS_PCSS_WIDE.has(t) && !(prop === "border-radius" && t === ".btn");
  const parts = udsParts(sel);
  const last = (parts[parts.length - 1] || "").replace(/::?[a-z-]+(\([^)]*\))?/gi, "");
  const toks = (last.match(/[.#][A-Za-z_][\w-]*/g) || []).filter((t) => !wide(t));
  const ctx = ((parts[parts.length - 2] || "").match(/[.#][A-Za-z_][\w-]*/g) || []).filter((t) => !wide(t));
  if (toks.length) return { toks, tag: null, anc: null, ctx };
  if (last.includes("[")) return null;
  const tag = /^[a-z][a-z0-9]*/i.exec(last);
  const ancs = parts.slice(0, -1).join(" ").match(/[.#][A-Za-z_][\w-]*/g) || [];
  return tag && ancs.length ? { toks: [], tag: tag[0].toLowerCase(), anc: ancs[ancs.length - 1] } : null;
}
function udsSelHit(key, sel) {
  const parts = udsParts(sel);
  const last = (parts[parts.length - 1] || "").replace(/::?[a-z-]+(\([^)]*\))?/gi, "");
  const has = (hay, t) => { for (let i = hay.indexOf(t); i >= 0; i = hay.indexOf(t, i + 1)) if (!/[\w-]/.test(hay.charAt(i + t.length))) return true; return false; };
  const under = (hay, t) => has(hay, t) || (UDS_HERO.has(t) && [...UDS_HERO].some((a) => has(hay, a)));
  if (key.toks.length) return key.toks.every((t) => has(last, t)) && (key.ctx || []).every((t) => under(parts.slice(0, -1).join(" "), t));
  const tag = /^[a-z][a-z0-9]*/i.exec(last);
  return !!tag && !!key.tag && !!key.anc && tag[0].toLowerCase() === key.tag && under(parts.slice(0, -1).join(" "), key.anc);
}
// The CSS that styles the homepage besides the settings: the hero widget, the hero hooks, every row's widget (nested ones too) and the home page.
async function udsHomeCss(config, ds, got) {
  const get = (path, query) => makeRequest(config, "GET", path, query, null).catch(() => null);
  const key = dsCacheKey(config);
  const [ws, home] = await Promise.all([dsfSiteWidgets(key, get), dsfHomePage(get)]);
  const sources = [];
  const seen = new Set();
  const want = (name) => {
    if (!name || seen.has(name) || !ws || !ws.byName) return;
    seen.add(name);
    const w = ws.byName.get(name);
    if (!w) return;
    if (w.widget_style) sources.push({ where: { widget_id: Number(w.widget_id), widget: name }, css: String(w.widget_style) });
    const inline = udsStyles(w.widget_data);
    if (inline) sources.push({ where: { widget_id: Number(w.widget_id), widget: name, field: "widget_data" }, css: inline });
    for (const n of dsfRefs(w.widget_data)) want(n);
  };
  for (const n of [String(got.values.custom_30 || ""), ...(/Map/.test(String(got.values.custom_30 || "")) || got.values.custom_30 === "Blank" ? [] : DS_EXTRA), ...dsHomeSlots(ds, got).map((x) => x.name)]) want(n);
  for (const r of dsDirectory(ds, got).homepage.rows) {
    const m = /^content\.(\d+)$/.exec(r.block || "");
    const b = !m && r.block ? ds.m.blocks.find((x) => x.id === r.block) : null;
    if (m && m[1] !== "1") want(dsfCcRef(got.values[`homepage_content_${m[1]}`]).name);
    else if (m && home) for (const n of dsfRefs(home.content)) want(n);
    else if (b && b.widget) want(dsExpand(ds.m, b.widget));
  }
  if (home && home.content_css) sources.push({ where: { page: "home", field: "content_css" }, css: String(home.content_css) });
  for (const f of home ? ["content", "content_head", "content_footer_html"] : []) {
    const inline = udsStyles(home[f]);
    if (inline) sources.push({ where: { page: "home", field: f, seo_id: home.seo_id }, css: inline });
  }
  return sources;
}

// A hero with no image, overlay or background of its own sits on the body background: the headline can be unreadable there.
const UDS_HERO_LOOK = ["custom_30", "custom_77", "custom_76", "custom_78", "custom_26", "custom_1", "homepage_bg_overlay_transparency"];
function udsLum(c) {
  const t = String(c || "").trim().toLowerCase();
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/.exec(t);
  const v = hex ? (hex[1].length === 3 ? hex[1].split("").map((x) => parseInt(x + x, 16)) : [0, 2, 4].map((k) => parseInt(hex[1].slice(k, k + 2), 16))) : /^rgba?\(/.test(t) ? t.slice(t.indexOf("(") + 1, -1).split(",").slice(0, 3).map(Number) : null;
  if (!v || v.length !== 3 || !v.every((x) => Number.isFinite(x))) return null;
  const [r, g, b] = v.map((x) => { const u = x / 255; return u <= 0.03928 ? u / 12.92 : Math.pow((u + 0.055) / 1.055, 2.4); });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
async function udsHeroContrast(config, over) {
  let ds;
  try { ds = dsLoad(); } catch { return null; }
  const got = await dsValues(config, ds);
  if (!got || got.error) return null;
  const v = Object.assign({}, got.values, over || {});
  if (!dsHeroWidget(ds, v)) return null;
  if ((String(v.custom_77) === "1" && v.custom_76) || (v.custom_78 && String(v.custom_78) !== "0") || Number(v.homepage_bg_overlay_transparency) > 0) return null;
  const fg = udsLum(v.custom_26), bg = udsLum(v.custom_1);
  if (fg === null || bg === null) return null;
  const ratio = (Math.max(fg, bg) + 0.05) / (Math.min(fg, bg) + 0.05);
  if (ratio >= 2) return null;
  const css = (await udsHomeCss(config, ds, Object.assign({}, got, { values: v }))).map((x) => x.css).concat(String(v.website_css || "")).join("\n");
  if (/hero-bg-video|vegas/i.test(css)) return null;
  for (const m of css.matchAll(/(?:#first_container|\.homepage_settings)\s*(::?(?:before|after))?\s*(?:,[^{}]*)?\{([^}]*)\}/gi)) {
    if (/background(-color|-image)?\s*:/i.test(m[2]) && (!m[1] || /position\s*:\s*(absolute|fixed)/i.test(m[2]))) return null;
  }
  return `The headline cannot be read: the hero shows no background image, so it sits on the body background ${v.custom_1}, and the headline colour ${v.custom_26} is nearly the same (contrast ${ratio.toFixed(1)} to 1). Show a hero image (custom_77 = 1 with custom_76) or set the headline colour (custom_26).`;
}

async function udsWidgetCss(config, changed) {
  const map = udsSelMap();
  const todo = changed.filter((c) => !c.deleted && c.before !== c.after && Array.isArray(map[c.name]));
  if (!todo.length) return null;
  let ds;
  try { ds = dsLoad(); } catch { return null; }
  const got = await dsValues(config, ds);
  if (!got || got.error) return null;
  const sources = await udsHomeCss(config, ds, got);
  for (const f of Object.keys(UDS_SITE)) {
    const css = f === "website_css" ? String(got.values[f] || "") : udsStyles(got.values[f]);
    if (css) sources.push({ where: { field: f }, css });
  }
  const out = [];
  for (const src of sources) {
    const scan = pcssScan(src.css);
    if (!scan || scan.error) continue;
    for (const c of todo) {
      for (const e of map[c.name]) {
        const first = map[c.name][0];
        const keys = e.s.filter((x) => e.c || e === first || !first.s.includes(x)).map((x) => udsSelKey(x, e.p)).filter(Boolean);
        if (!keys.length) continue;
        const side = /^(padding|margin)-(top|right|bottom|left)$/.exec(e.p);
        const prop = e.p === "background" ? "background(?:-color|-image)?" : e.p === "border-radius" ? "border(?:-[a-z]+)*-radius" : e.p === "border" ? "(?:border|outline)(?!-[a-z-]*radius)(?:-[a-z-]+)?" : side ? side[1] + "(?:-" + side[2] + ")?" : e.p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const re = new RegExp("(?:^|[;\\s])(" + prop + ")\\s*:\\s*([^;]*)", "i");
        for (const r of scan.rules) {
          const body = src.css.slice(r.bodyStart, r.bodyEnd);
          const d = re.exec(body);
          if (!d) continue;
          const part = pcssSplitCommas(String(r.sel)).map((x) => x.replace(/\s+/g, " ").trim()).find((x) => !/:(hover|focus|active)[^s]*$/i.test(x) && !/::?(before|after)$/i.test(x) && keys.some((k) => udsSelHit(k, x)));
          if (!part) continue;
          const sets = d[0].slice(d[0].indexOf(d[1])).trim();
          const flat = (v) => String(v == null ? "" : v).replace(/!important/i, "").replace(/\s+/g, "").replace(/^(\d+)px$/i, "$1").toLowerCase();
          if (e.i && !/!important/i.test(d[2])) continue;
          if (!e.c && flat(d[2]) === flat(c.after || got.values[c.name])) continue;
          if (out.some((o) => o.setting === c.name && o.rule === part && JSON.stringify(o.where) === JSON.stringify(src.where))) continue;
          if (sets.length > 140) continue;
          out.push(Object.defineProperty(Object.assign({ setting: c.name }, { where: src.where, rule: part.slice(0, 160), sets }, /!important/i.test(d[2]) ? { important: true } : {}, e.c ? { choice: true } : {}), "hit", { value: keys.find((k) => udsSelHit(k, part)) }));
        }
      }
    }
  }
  out.sort((a, b) => Number(!!b.important) - Number(!!a.important));
  const per = {};
  const kept = out.filter((o) => (per[o.setting] = (per[o.setting] || 0) + 1) <= 40);
  if (kept.length) Object.defineProperty(kept, "cssOf", { value: (where) => (sources.find((s) => JSON.stringify(s.where) === JSON.stringify(where)) || {}).css });
  return kept.length ? kept : null;
}

// A site widget's rule that beats a hero setting: every rule that widget has on the same part (the base rule, its
// :hover/:focus and :active states, inside @media too), exactly as stored, once per widget and part, so one updateWidget
// save can change them all. Whole rules up to UDS_WRULES_MAX characters in all; past that the answer says what it left out.
const UDS_WRULES_MAX = 3000;
function udsWidgetRules(wc, cssOf) {
  const groups = new Map();
  for (const r of wc || []) {
    if (!r.where || !r.where.widget_id) continue;
    // The setting's own selector the winner hit (.btn_home_search in .hero-go.btn_home_search) finds the part's other rules.
    const k0 = r.hit && r.hit.toks.length ? r.hit : udsSelKey(r.rule, "color");
    if (!k0 || !k0.toks.length) continue;
    const field = r.where.field || "widget_style";
    const k = `${r.where.widget_id}|${field}|${k0.toks.slice().sort().join("")}`;
    const g = groups.get(k) || groups.set(k, { r, field, key: { toks: k0.toks, tag: null, anc: null, ctx: [] }, settings: [] }).get(k);
    if (!g.settings.includes(r.setting)) g.settings.push(r.setting);
  }
  const out = [];
  let room = UDS_WRULES_MAX;
  const listed = new Map();
  for (const g of groups.values()) {
    const wf = `${g.r.where.widget_id}|${g.field}`;
    if (!listed.has(wf)) { const css = String(cssOf(g.r.where) || ""); listed.set(wf, { css, scan: css ? pcssScan(css) : null, e: null, rules: new Set() }); }
    const had = listed.get(wf);
    const { css, scan } = had;
    if (!scan || scan.error) continue;
    const all0 = scan.rules
      .filter((x) => pcssSplitCommas(String(x.sel)).some((s) => udsSelHit(g.key, s.replace(/\s+/g, " ").trim())))
      .map((x) => {
        // As stored, from after any PHP or <style> tag in front of the selector; the at-rule it sits in on a label line above.
        const t = css.slice(x.selStart, x.end);
        const m = /^[\s\S]*(?:\?>|<\/?style\b[^>]*>)\s*/i.exec(t.slice(0, t.indexOf("{")));
        return (x.at ? `(inside ${x.at})\n` : "") + (m ? t.slice(m[0].length) : t);
      });
    // A rule already listed for this widget's field (one part reached through another of its selectors) is listed once.
    const all = all0.filter((t) => !had.rules.has(t));
    all0.forEach((t) => had.rules.add(t));
    if (!all.length) { if (had.e) for (const n of g.settings) if (!had.e.settings.includes(n)) had.e.settings.push(n); continue; }
    const shown = [];
    const left = [];
    for (const t of all) { if (t.length + 2 > room) { left.push(t); continue; } shown.push(t); room -= t.length + 2; }
    const id = g.r.where.widget_id;
    const e = {
      widget_id: id,
      widget: g.r.where.widget,
      field: g.field,
      settings: g.settings,
      note: `${left.length ? "The rules" : "Every rule"} site widget ${id} has on ${g.r.rule}${left.length ? " that fit here" : ""}, as stored in its ${g.field}. Its hover, focus and active states belong to the same colour change: change the old colour in all of them in one updateWidget {widget_id: ${id}, replace:[{field:"${g.field}", find, with}, ...]} save, one entry per declaration; a state left out keeps the old colour. Each find must occur once in the ${g.field}: include the property or the selector text, not the colour alone.`,
      rules: shown.join("\n\n"),
    };
    if (left.length) e.not_shown = `${left.length} more rule${left.length > 1 ? "s" : ""} on this part (${left.reduce((n, t) => n + t.length, 0)} characters) not shown here: getWidget {widget_id: ${id}} shows the whole ${g.field}.`;
    if (!had.e) had.e = e;
    out.push(e);
  }
  return out;
}

// The block of the map a field belongs to.
function udsBlockOf(ds, f) {
  return ds.m.blocks.find((b) => b.fields.includes(f));
}

// Settings whose map entry has fb = name: while one of them is filled, the page uses it, not name, for that part.
function udsStandIns(ds, name) {
  const out = [];
  for (const [n, x] of ds.idx) if (x.f.fb === name && !n.includes("{")) out.push(n);
  return out;
}

// A changed setting that a filled stand-in still beats on the page: named on the change and in one note, built
// from the map's labels. No note when the call sends the stand-in too (changed or not), when it is empty, when it
// already holds the new value, or when it is not on the page (its rule or its block's is false). "Empty follows" is
// offered only where the stand-in accepts an empty value.
async function udsOverriddenBy(config, ds, idx, plan, R, addons, lists, sent, dry) {
  const by = new Map();
  const notes = [];
  const inCall = sent || new Set(plan.map((e) => e.name));
  // One colour in any form (#090909, rgb(9, 9, 9), other spacing) is one value.
  const norm = (f, v) => String(dsColourShown(f, v)).replace(/\s+/g, "").toLowerCase();
  // Map labels as they are; a stored or sent value without tags, escaped and capped like every value an answer shows.
  const word = (z, val) => { const now = val === "" ? "" : udsNow(z, val); return val === "" ? "empty" : now ? `"${now}"` : udsShow(String(val).replace(/<[^>]*>?/g, "")); };
  for (const e of plan) {
    const x = idx.get(e.name);
    if (!x || e.gen || e.value === null) continue;
    for (const y of udsStandIns(ds, e.name)) {
      const yx = idx.get(y);
      const v = R[y];
      if (!yx || inCall.has(y) || v === undefined || v === null || v === "" || norm(x.f, e.value) === norm(yx.f, v)) continue;
      // A stand-in that is not on the page beats nothing: its own rule, or its block's, is false.
      const rv = udsRuleValues(ds, yx, R);
      const b = udsBlockOf(ds, yx.f);
      if (dsEvaluate(ds, yx.f.used, rv) === false || (b && dsEvaluate(ds, b.show, rv) === false)) continue;
      // A homepage section's own label ("Background Color") says nothing without the section's title.
      const label = b && /^section\./.test(b.id) && !yx.label.includes(b.title) ? `${b.title} ${yx.label}` : yx.label;
      const emptyOk = (await udsCheck(config, ds, idx, { name: y, value: "" }, R, addons, lists)) === null;
      if (!by.has(e.name)) by.set(e.name, []);
      by.get(e.name).push({ name: y, label, value: v });
      notes.push(`${x.label} ${dry ? "would be" : "is now"} ${word(x, e.value)}, but ${label} (\`${y}\`) holds ${word(yx, v)}, and while it is filled the page uses it instead of ${x.label} for that part, so that part ${dry ? "would not change" : "did not change"}. Set \`${y}\` as well only when the owner meant that part too${emptyOk ? `; empty makes it follow ${x.label}` : ""}.`);
    }
  }
  return { by, notes };
}

async function udsResult(config, idx, status, changedIn, unchanged, notes, extra) {
  const changed = changedIn.map((c) => {
    const x = idx.get(c.name);
    const out = { name: c.name, label: x ? x.label : c.name, before: c.before, after: c.after, created: !!c.created };
    if (c.deleted) out.deleted = true;
    const now = c.deleted ? undefined : udsNow(x, c.after);
    if (now) out.now = now;
    // Never saved before: what visitors saw until now, so a first save of the same state is not told as a change.
    const sees = x && !c.deleted && (c.before === null || c.before === undefined || c.before === "") ? dsShowHide(x.f, x.opts) : null;
    if (sees) out.was = `${sees.empty} by default`;
    const by = extra && extra._over ? extra._over.get(c.name) : undefined;
    if (by && !c.deleted) out.overridden_by = by;
    return out;
  });
  // home_rows: the per-row settings it rewrites stay out of `changed` (the rows view says it in section terms) but stay in the undo.
  const gen = extra ? extra._gen : undefined;
  const res = Object.assign({ status }, extra || {}, { changed: gen ? changed.filter((c) => !gen.has(c.name)) : changed });
  const kept = gen ? unchanged.filter((n) => !gen.has(n)) : unchanged;
  if (kept.length) res.unchanged = kept;
  res.notes = notes;
  const restore = changed.map((c) => ({ name: c.name, value: c.created ? null : c.before, expect: c.deleted ? null : c.after }));
  res.undo = { restore, sig: await udsSign(config, restore) };
  if (status === "applied" || status === "dry_run") {
    const wc = await udsWidgetCss(config, changed.concat(kept.map((n) => ({ name: n, before: null, after: "" })))).catch(() => null);
    if (wc) res.notes = udsWcssNotes(idx, wc).concat(res.notes);
    if (changed.some((c) => UDS_HERO_LOOK.includes(c.name))) {
      const hc = await udsHeroContrast(config, Object.fromEntries(changed.filter((c) => !c.deleted).map((c) => [c.name, c.after]))).catch(() => null);
      if (hc) res.notes = [hc].concat(res.notes);
    }
  }
  return res;
}

// After a lost response: read the planned names back. Every one at its new value: applied; every one
// at its old value: not applied; anything else: unknown, and the planned undo comes with the error.
async function udsConfirm(config, idx, plan, lost, unchanged, notes) {
  const back = await udsContext(config, plan.map((p) => p.name));
  const at = (p, v) => (back.dups[p.name] ? false : v === null ? !Object.prototype.hasOwnProperty.call(back.cur, p.name) : back.cur[p.name] === v);
  if (!back.error && plan.every((p) => at(p, p.after))) {
    notes.push(UDS_LOST, "The site's settings cache may not have been refreshed; call refreshSiteCache.");
    return udsResult(config, idx, "applied", plan.map((p) => ({ name: p.name, before: p.before, after: p.after, created: p.before === null, deleted: p.after === null })), unchanged, notes);
  }
  if (!back.error && plan.every((p) => at(p, p.before))) {
    return { status: "error", message: `${lost.message} Not applied: reading the settings back shows the previous values.` };
  }
  const may = await udsResult(config, idx, "unknown", plan.map((p) => ({ name: p.name, before: p.before, after: p.after, created: p.before === null, deleted: p.after === null })), [], []);
  return { status: "error", message: `${lost.message} The write may have landed: ${back.error ? "the settings could not be read back" : "reading them back shows neither the old nor the new values everywhere"}. Read the settings before changing them again; the undo below puts back what was there.`, undo: may.undo };
}

// An undo: signed by this tool for this site, then applied (or previewed) under the same expect guards.
async function udsUndo(config, ds, idx, input) {
  if (!udsSame(input.sig, await udsSign(config, input.undo))) return { status: "refused", problems: [{ name: "undo", problem: UDS_UNSIGNED }] };
  const stale = (name) => `${idx.get(name).label} (\`${name}\`) was changed after that call; the undo was not applied. Ask the user before changing it.`;
  const plan = input.undo.map((e) => ({ name: e.name, value: e.value, expect: e.expect }));
  if (input.dry_run) {
    const c = await udsContext(config, plan.map((e) => e.name));
    if (c.error) return { status: "error", message: c.error };
    const has = (n) => Object.prototype.hasOwnProperty.call(c.cur, n);
    const problems = [];
    const changed = [];
    const unchanged = [];
    for (const e of plan) {
      const now = has(e.name) ? c.cur[e.name] : null;
      if (c.dups[e.name]) problems.push({ name: e.name, problem: `${idx.get(e.name).label} (\`${e.name}\`): ${dsDupWhy(c.dups[e.name])}` });
      else if (now !== e.expect) problems.push({ name: e.name, problem: stale(e.name) });
      else if (now === e.value || (now === null && e.value === "")) unchanged.push(e.name);
      else changed.push({ name: e.name, before: now, after: e.value, created: now === null, deleted: e.value === null });
    }
    if (problems.length) return { status: "refused", problems };
    if (!changed.length) return { status: "unchanged", unchanged };
    return udsResult(config, idx, "dry_run", changed, unchanged, [UDS_NOTE_PAGE]);
  }
  const slot = await acquireMutateSlot(config.apiKey);
  if (slot.error) return { status: "error", message: slot.error };
  const set = plan.filter((e) => e.value !== null).map((e) => ({ name: e.name, value: e.value, expect: e.expect }));
  const del = plan.filter((e) => e.value === null).map((e) => ({ name: e.name, expect: e.expect }));
  const done = await udsApply(config, { set, delete: del, refresh: true });
  _dsCache.delete(dsCacheKey(config));
  const notes = [UDS_NOTE_PAGE];
  if (done.lost) return udsConfirm(config, idx, plan.map((e) => ({ name: e.name, before: e.expect, after: e.value })), done, [], notes);
  if (done.status === "refused") return { status: "refused", problems: done.problems.map((p) => (idx.has(p.name) && / changed since it was read\./.test(p.problem) ? { name: p.name, problem: stale(p.name) } : p)) };
  if (!done.core) return done;
  if (!done.core.changed.length) return { status: "unchanged", unchanged: done.core.unchanged };
  if (done.core.cache !== "success") notes.push(`The site's settings cache was not refreshed (${done.core.cache}); call refreshSiteCache.`);
  return udsResult(config, idx, "applied", done.core.changed, done.core.unchanged, notes);
}

// A link setting that points inside the site is opened after the checks: one that is missing or sends the visitor back to
// the homepage (/checkout with no plan does) is still saved, since the owner may make that page next, and the reply says so.
async function udsDeadLinks(config, idx, plan) {
  const out = [];
  let site;
  try { site = new URL(String(config.apiUrl || "")); } catch { return out; }
  for (const e of plan) {
    const x = idx.get(e.name);
    if (!x || !/url/i.test(e.name) || typeof e.value !== "string") continue;
    const v = e.value.trim();
    if (!v || v.includes("%%%") || /^(?:#|mailto:|tel:|javascript:)/i.test(v)) continue;
    let u;
    try { u = new URL(v, site); } catch { continue; }
    if (u.hostname.replace(/^www\./, "") !== site.hostname.replace(/^www\./, "") || (u.pathname === "/" && !u.search)) continue;
    let why = "";
    try {
      const r = await bdFetch(u.href, { method: "GET", redirect: "manual", signal: AbortSignal.timeout(5000) });
      if (r.body) r.body.cancel().catch(() => {});
      const to = r.headers.get("location");
      if (r.status === 404 || r.status === 410) why = `is not a page on this site (${r.status})`;
      else if (r.status >= 300 && r.status < 400 && to && new URL(to, u).pathname === "/") why = "sends visitors back to the homepage";
    } catch { why = ""; }
    if (why) out.push({ name: e.name, problem: `${x.label} (\`${e.name}\`): saved as sent, but ${v} ${why} right now, so the button goes nowhere until that page exists. If the user named this link, tell them; if it was chosen for them, BD's sign-up page is /join (or %%%default_signup_url%%%), its member search results page is /search, and listMenuItems shows the links the site's menus already use.` });
  }
  return out;
}
// `replace` on the site-code settings: the stored value with the substitutions applied is sent as that setting,
// so every check and the undo run exactly as if the caller had sent the whole value.
const UDS_CODE_FIELDS = ["website_css", "website_head", "website_footer"];
async function udsReplacePrepare(config, args) {
  const parse = (v) => { if (typeof v !== "string") return v; try { return JSON.parse(v); } catch (err) { return v; } };
  const list = parse(args.replace);
  const settings = parse(args.settings);
  if (args.undo !== undefined && args.undo !== null) return { problems: [{ name: "replace", problem: "Send undo alone." }] };
  if (settings !== undefined && settings !== null && (typeof settings !== "object" || Array.isArray(settings))) return { problems: [{ name: "settings", problem: "Send settings as {name: value}." }] };
  const names = Array.isArray(list) ? Array.from(new Set(list.map((e) => (e && typeof e === "object" ? e.field : null)).filter((f) => UDS_CODE_FIELDS.includes(f)))) : [];
  const both = names.filter((n) => settings && Object.prototype.hasOwnProperty.call(settings, n));
  if (both.length) return { problems: both.map((n) => ({ name: n, problem: "Send the whole value in settings or replace entries, not both." })) };
  const c = await udsContext(config, names.length && list.every((e) => e && e.field) ? names : UDS_CODE_FIELDS);
  if (c.error) return { error: c.error };
  const plan = dsfReplacePlan(c.cur, list, UDS_CODE_FIELDS, settings);
  if (plan.problems) return { problems: plan.problems.map((p) => ({ name: "replace", problem: p })) };
  const out = Object.assign({}, args, { settings: Object.assign({}, settings || {}, plan.fields) });
  delete out.replace;
  return { args: out };
}

// Site code runs on every page. PHP that parses but fails when it runs cuts every page short, so after a change to
// it the homepage is loaded; a cut-short page or a server error puts the change back at once.
async function udsCodeHealth(config, base, changed, res) {
  const names = changed.map((c) => c.name).filter((n) => UDS_CODE_FIELDS.includes(n));
  if (!names.length || !res || !res.undo) return res;
  let r = null, html = "";
  try {
    r = await bdFetch(String(base || "").replace(/\/+$/, "") + "/?bdmcp_check=" + Date.now(), { signal: AbortSignal.timeout(15000), headers: { "user-agent": "brilliant-directories-mcp" } });
    html = await r.text();
  } catch (err) {
    r = null;
  }
  if (!r) return Object.assign({}, res, { notes: (res.notes || []).concat(`The homepage could not be loaded to check ${names.join(", ")}; open it and confirm it still shows in full.`) });
  if (r.status < 500 && /<\/html>/i.test(html)) return res;
  const back = await updateDesignSettings(config, { undo: res.undo });
  const tail = html.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, " ").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().slice(-200);
  const put = back && back.status === "applied" ? "The change was put back." : `Putting it back failed: ${JSON.stringify(back).slice(0, 300)}. Send the undo below.`;
  return { status: "refused", problems: names.map((n) => ({ name: n, problem: `Saved, but every page then stopped part way (HTTP ${r.status}; the page ends: "${tail}"): the code fails when it runs. ${put}` })), undo: res.undo };
}

// css_rules edit website_css by selector, as updatePageCss edits a page's CSS; the result is saved as the whole field,
// so every check, the undo and the cache refresh of a website_css write apply to it.
async function udsCssRulesPrepare(config, args) {
  const parse = (v) => { if (typeof v !== "string") return v; try { return JSON.parse(v); } catch (err) { return v; } };
  const settings = parse(args.settings);
  if ((args.undo !== undefined && args.undo !== null) || (args.replace !== undefined && args.replace !== null)) return { problems: [{ name: "css_rules", problem: "Send css_rules without undo or replace." }] };
  if (settings !== undefined && settings !== null && (typeof settings !== "object" || Array.isArray(settings))) return { problems: [{ name: "settings", problem: "Send settings as {name: value}." }] };
  if (settings && Object.prototype.hasOwnProperty.call(settings, "website_css")) return { problems: [{ name: "css_rules", problem: "Send css_rules or settings.website_css, not both." }] };
  const checked = pcssValidate({ rules: parse(args.css_rules) });
  if (checked.refused) return { problems: checked.refused.map((p) => ({ name: "css_rules", problem: p })) };
  const c = await udsContext(config, ["website_css"]);
  if (c.error) return { error: c.error };
  const plan = pcssPlan(String(c.cur.website_css || ""), checked.entries, true, "website_css");
  if (plan.refused) return { problems: plan.refused.map((p) => ({ name: "css_rules", problem: p })) };
  const out = Object.assign({}, args, { settings: Object.assign({}, settings || {}, { website_css: plan.next }) });
  delete out.css_rules;
  return { args: out, results: plan.results };
}

async function updateDesignSettings(config, args) {
  if (args && args.css_rules !== undefined && args.css_rules !== null) {
    const cr = await udsCssRulesPrepare(config, args);
    if (cr.error) return { status: "error", message: cr.error };
    if (cr.problems) return { status: "refused", problems: cr.problems };
    const res = await updateDesignSettings(config, cr.args);
    return res && typeof res === "object" ? Object.assign({}, res, { css_rules: cr.results }) : res;
  }
  if (args && args.replace !== undefined && args.replace !== null) {
    const rp = await udsReplacePrepare(config, args);
    if (rp.error) return { status: "error", message: rp.error };
    if (rp.problems) return { status: "refused", problems: rp.problems };
    args = rp.args;
  }
  let ds;
  try {
    ds = dsLoad();
  } catch (err) {
    return { status: "error", message: `The design settings map could not be read: ${(err && err.message) || String(err)}` };
  }
  const idx = udsIndex(ds);
  const input = udsInput(ds, args);
  if (input.problems.length) return { status: "refused", problems: input.problems };
  if (input.undo) return udsUndo(config, ds, idx, input);
  const entries = input.settings.map((e) => {
    const x = idx.get(e.name);
    if (!x) return e;
    const v = udsNormal(ds, x, e.value);
    return { name: e.name, value: x.f.n === "{row}" && v === dsExpand(ds.m, "D:Custom Content 1") ? "Homepage Content" : v };
  });
  let rowDup = [];
  const want = new Set(udsCheckNames(ds));
  const rowNames = input.homeRows ? udsRowNames(ds) : [];
  if (input.homeRows) {
    for (const n of rowNames) want.add(n);
    for (let i = 2; i <= 10; i++) want.add(`homepage_content_${i}`);
    rowDup = entries.filter((e) => rowNames.includes(e.name)).map((e) => e.name);
    for (const n of rowDup) entries.splice(entries.findIndex((e) => e.name === n), 1);
  }
  for (const e of entries) {
    const x = idx.get(e.name);
    if (!x) continue;
    want.add(e.name);
    udsClauseNames(ds, x.f.used, x.N, want);
    for (const y of udsStandIns(ds, e.name)) {
      want.add(y);
      const yx = idx.get(y);
      if (!yx) continue;
      udsClauseNames(ds, yx.f.used, yx.N, want);
      const b = udsBlockOf(ds, yx.f);
      if (b) udsClauseNames(ds, b.show, null, want);
    }
  }
  if (entries.some((e) => e.name === "custom_32" || e.name === "search_box_padding")) for (const n of ["custom_32", "custom_26", "search_box_padding"].concat(UDS_HERO_TEXT)) want.add(n);
  const c = await udsContext(config, Array.from(want));
  if (c.error) return { status: "error", message: c.error };
  const cur = c.cur;
  const has = (n) => Object.prototype.hasOwnProperty.call(cur, n);
  const R = Object.assign({}, cur);
  for (const e of entries) if (idx.has(e.name)) R[e.name] = e.value;
  let rows = null;
  if (input.homeRows) {
    rows = udsHomeRows(ds, input.homeRows, cur, R, c.addons);
    if (rows.problems.length) return { status: "refused", problems: rows.problems };
    for (const e of rows.entries) {
      entries.push(e);
      R[e.name] = e.value;
    }
  }
  const heroText = udsHeroText(idx, entries, R, input.user_named);
  if (heroText.problems.length) return { status: "refused", problems: heroText.problems };
  const extra = {};
  if (rows) {
    extra.rows = rows.view;
    extra.look_changed = rows.view.filter((v) => UDS_ROW_LOOK.some((k) => v[k] !== undefined)).map((v) => v.block);
    extra.rows_note = extra.look_changed.length ? UDS_ROWS_SENT_LOOK : UDS_ROWS_SENT;
    Object.defineProperty(extra, "_gen", { value: new Set(rows.entries.map((e) => e.name)), enumerable: false });
    if (rows.removed.length) extra.removed_from_homepage = `${rows.removed.join(", ")}: only the row was cleared; the section's settings and widget are kept.${rows.removed.some((x) => /^content\.([2-9]|10)$/.test(x)) ? " Re-add with home_rows, or remove the site widget with deleteWidget." : ""}`;
  }
  const problems = [];
  for (const e of entries) if (idx.has(e.name) && c.dups[e.name]) problems.push({ name: e.name, problem: `${idx.get(e.name).label} (\`${e.name}\`): ${dsDupWhy(c.dups[e.name])}` });
  // A mapped value equal to the stored one is unchanged and skips the value rules: sending back what is stored never fails.
  const unchanged = [];
  const plan = [];
  for (const e of entries) {
    if (idx.has(e.name) && c.dups[e.name]) continue;
    if (idx.has(e.name) && (has(e.name) ? cur[e.name] === e.value : e.value === "")) unchanged.push(e.name);
    else plan.push(e);
  }
  const lists = {};
  for (const e of plan) {
    const p = (e.name === "website_css" && pcssHeroBox(String(e.value || ""), String(cur.website_css || ""))) || await udsCheck(config, ds, idx, e, R, c.addons, lists);
    if (p) problems.push({ name: e.name, problem: p });
  }
  const cross = await udsCross(config, ds, plan.filter((e) => idx.has(e.name)), R, lists, new Set(problems.map((p) => p.name)), rows ? rows.view : null);
  for (const p of cross) problems.push(p);
  const ownHero = problems.some((p) => p.name === "custom_30") ? null : await udsOwnHero(config, cur, R, plan, input.user_named);
  if (ownHero) problems.push(ownHero);
  if (problems.length) return { status: "refused", problems };
  if (rows) {
    const gone = await udsRowsMissing(config, rows.blocks, R, new Set(entries.filter((e) => !e.gen).map((e) => e.name)), lists);
    if (gone) extra.missing_widgets = gone;
  }
  const shows = udsNowShows(ds, idx, plan);
  if (shows.length) extra.now_shows = shows;
  const same = {};
  for (const e of entries) {
    const now = e.gen || !unchanged.includes(e.name) ? undefined : udsNow(idx.get(e.name), e.value);
    if (now) same[e.name] = now;
  }
  if (Object.keys(same).length) extra.unchanged_now = same;
  if (!plan.length) {
    const wc = await udsWidgetCss(config, unchanged.map((n) => ({ name: n, before: null, after: "" }))).catch(() => null);
    return Object.assign({ status: "unchanged", unchanged }, extra, wc ? { notes: udsWcssNotes(idx, wc) } : {});
  }
  if (plan.length > UDS_MAX) return { status: "refused", problems: [{ name: "settings", problem: `This call changes ${plan.length} settings; one call takes at most ${UDS_MAX}. Split it.` }] };
  const deadLinks = await udsDeadLinks(config, idx, plan.filter((e) => idx.has(e.name)));
  const notes = [UDS_NOTE_PAGE];
  for (const d of deadLinks) notes.push(d.problem);
  for (const n of heroText.notes) notes.push(n);
  if (rowDup.length) notes.push(`${rowDup.join(", ")} left out of settings: home_rows sets the homepage rows in this call.`);
  for (const e of plan) {
    if (e.gen) continue;
    const x = idx.get(e.name);
    const idle = dsWhile(ds, x.f.used, udsRuleValues(ds, x, R));
    if (idle) notes.push(`${x.label} has no visible effect while ${x.N ? idle.split("{N}").join(x.N) : idle}.`);
  }
  for (const n of udsAdvice(ds, idx, plan, R, c.addons)) notes.push(n);
  const over = await udsOverriddenBy(config, ds, idx, plan, R, c.addons, lists, new Set(entries.map((e) => e.name)), !!input.dry_run);
  for (const n of over.notes) notes.push(n);
  if (over.by.size) Object.defineProperty(extra, "_over", { value: over.by, enumerable: false });
  if (input.dry_run) {
    return udsResult(config, idx, "dry_run", plan.map((e) => ({ name: e.name, before: has(e.name) ? cur[e.name] : null, after: e.value, created: !has(e.name) })), unchanged, notes, extra);
  }
  const slot = await acquireMutateSlot(config.apiKey);
  if (slot.error) return { status: "error", message: slot.error };
  const set = plan.map((e) => ({ name: e.name, value: e.value, expect: has(e.name) ? cur[e.name] : null }));
  const done = await udsApply(config, { set, refresh: true });
  _dsCache.delete(dsCacheKey(config));
  if (done.lost) return udsConfirm(config, idx, plan.map((e) => ({ name: e.name, before: has(e.name) ? cur[e.name] : null, after: e.value })), done, unchanged, notes);
  if (!done.core) return done;
  if (!done.core.changed.length) return Object.assign({ status: "unchanged", unchanged: unchanged.concat(done.core.unchanged) }, extra);
  if (done.core.cache !== "success") notes.push(`The site's settings cache was not refreshed (${done.core.cache}); call refreshSiteCache.`);
  return udsCodeHealth(config, config.apiUrl, done.core.changed, await udsResult(config, idx, "applied", done.core.changed, unchanged.concat(done.core.unchanged), notes, extra));
}

// Batch variant: up to 50 URLs probed in parallel (5 axes' pooled candidates),
// each resolving independently — a 404/timeout/parse failure is isolated as that
// URL's own error entry, the rest of the batch unaffected.
async function fetchImageDimensionsBatch(urlsArg) {
  const list = Array.isArray(urlsArg)
    ? urlsArg.map((u) => String(u).trim())
    : typeof urlsArg === "string"
      ? urlsArg.split(",").map((u) => u.trim())
      : [];
  const urls = list.filter(Boolean);
  if (!urls.length) {
    return { status: "error", message: "urls parameter requires at least one URL" };
  }
  if (urls.length > 50) {
    return { status: "error", message: `urls accepts at most 50 URLs (got ${urls.length})` };
  }
  const results = await Promise.all(urls.map(async (u) => {
    const one = await fetchImageDimensionsForUrl(u);
    return { url: u, ...one };
  }));
  return { status: "success", count: results.length, results };
}

// Free stock video for a background: Pexels video pages (or ids) resolved to a playable mp4, with no API key.
// Pexels' download address redirects to the file of the asked width; a width the video has no file for is a 404.
const SV_USE = "Play url in a <video> with autoplay, muted, loop and playsinline and no controls attribute: it starts by itself and shows no player buttons and no captions. Without muted it does not start; without playsinline phones open it full screen. A video element made by a script starts by itself only when the script sets its muted property (video.muted = true) before its src: the muted attribute set by a script does not mute it, and a video that is not muted does not start. As the homepage hero background: getDesignSettings {block: \"hero.background\"} gives the widget markup that works as written.";
const SV_PAGE_HERO = {"about":"A video behind the hero section of a web page (updateWebPage, any seo_type, enable_hero_section 1 or 2). These fields saved in one updateWebPage work as written; nothing else is needed. content_css: this CSS added after what the field holds. content_footer_html: this script added after what the field holds, with VIDEO_URL and POSTER_URL replaced by the chosen video url and poster. hero_content_overlay_color and hero_content_overlay_opacity: the tint. BD draws the tint itself over the whole hero from these two fields, and this CSS places it above the video and under the hero text, so no other overlay element or overlay CSS is added. rgb(0, 0, 0) with 0.5 keeps light text readable; opacity is 0.1 to 0.9. hero_image stays as it is: it shows until the video loads.","content_css":".hero_section_container{position:relative;overflow:hidden;isolation:isolate}.hero_section_container>.bd-hero-video{position:absolute;top:0;left:0;width:100%;height:100%;object-fit:cover;z-index:-2;pointer-events:none}.hero_section_container::before{z-index:-1}","content_footer_html":"<script>(function(){var h=document.querySelector(\".hero_section_container\");if(!h||h.querySelector(\".bd-hero-video\")){return;}var v=document.createElement(\"video\");v.className=\"bd-hero-video\";v.muted=true;v.autoplay=true;v.loop=true;v.playsInline=true;v.setAttribute(\"playsinline\",\"\");v.setAttribute(\"aria-hidden\",\"true\");v.poster=\"POSTER_URL\";v.src=\"VIDEO_URL\";h.insertBefore(v,h.firstChild);})();</script>"};
async function stockVideoOne(ref) {
  const id = (/(\d{4,})\/?(?:[?#].*)?$/.exec(ref) || [])[1];
  if (!id || !(/^\d+$/.test(ref) || /pexels\.com\/(?:[a-z]{2}-[a-z]{2}\/)?video\//i.test(ref))) return { video: ref, error: "not a Pexels video page (https://www.pexels.com/video/<name>-<id>/) or video id" };
  const about = ((/\/video\/([^/?#]+)/i.exec(ref) || [])[1] || "").replace(/-?\d+$/, "").replace(/-/g, " ").trim();
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 9000);
  const head = (u) => fetch(u, { method: "HEAD", redirect: "manual", headers: { "User-Agent": "brilliant-directories-mcp" }, signal: ctl.signal });
  try {
    let file = "";
    for (const w of [1280, 960, 720, 0]) {
      const r = await head(`https://www.pexels.com/download/video/${id}/${w ? "?w=" + w : ""}`);
      const loc = r.headers.get("location") || "";
      if (r.status >= 300 && r.status < 400 && /\.mp4(\?|$)/i.test(loc)) { file = loc; break; }
    }
    if (!file) return { video: ref, error: "Pexels has no video file for this id" };
    const dim = /_(\d{3,4})_(\d{3,4})_/.exec(file);
    const width = dim ? Number(dim[1]) : null, height = dim ? Number(dim[2]) : null;
    const len = Number((await head(file)).headers.get("content-length") || 0);
    const out = { id: Number(id) };
    if (about) out.about = about;
    if (width && height) Object.assign(out, { width, height, orientation: width > height ? "landscape" : width < height ? "portrait" : "square" });
    if (len) out.mb = Math.round(len / 104857.6) / 10;
    out.url = file;
    return out;
  } catch (e) {
    return { video: ref, error: e && e.name === "AbortError" ? "Pexels did not answer in time" : `could not reach Pexels: ${e && e.message}` };
  } finally {
    clearTimeout(timer);
  }
}
async function stockVideos(arg) {
  const list = (Array.isArray(arg) ? arg.map(String) : typeof arg === "string" ? arg.split(",") : []).map((u) => u.trim()).filter(Boolean);
  if (!list.length) return { status: "error", message: "urls takes 1 to 8 Pexels video pages (https://www.pexels.com/video/<name>-<id>/) or video ids, comma-separated." };
  if (list.length > 8) return { status: "error", message: `urls takes at most 8 videos (got ${list.length}).` };
  const got = await Promise.all(list.map(stockVideoOne));
  const videos = got.filter((v) => v.url), failed = got.filter((v) => !v.url);
  if (!videos.length) return { status: "error", message: "No video file found.", failed };
  const out = { status: "success", videos };
  if (failed.length) out.failed = failed;
  out.use = SV_USE;
  out.page_hero = SV_PAGE_HERO;
  return out;
}

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

function parseArgs() {
  const args = process.argv.slice(2);
  // BD_SITE_URL is the canonical env var name (clearer customer-facing intent —
  // "your BD site URL"). BD_API_URL is the legacy alias from earlier versions
  // and remains supported indefinitely so existing customer configs don't break.
  // Precedence: BD_SITE_URL > BD_API_URL.
  const config = {
    apiKey: process.env.BD_API_KEY || "",
    apiUrl: process.env.BD_SITE_URL || process.env.BD_API_URL || "",
    verify: false,
    setup: false,
    help: false,
    debug: process.env.BD_DEBUG === "1" || process.env.BD_DEBUG === "true",
    client: "",   // "cursor" | "claude-desktop" | "windsurf" | "claude-code" | "print" | ""
    yes: false,   // auto-confirm any "continue anyway?" prompts (for non-interactive use)
  };

  for (let i = 0; i < args.length; i++) {
    if ((args[i] === "--api-key" || args[i] === "--apiKey") && args[i + 1]) {
      config.apiKey = args[++i];
    } else if ((args[i] === "--url" || args[i] === "--api-url") && args[i + 1]) {
      config.apiUrl = args[++i];
    } else if (args[i] === "--verify") {
      config.verify = true;
    } else if (args[i] === "--setup") {
      config.setup = true;
    } else if (args[i] === "--client" && args[i + 1]) {
      config.client = args[++i].toLowerCase();
    } else if (args[i] === "--yes" || args[i] === "-y") {
      config.yes = true;
    } else if (args[i] === "--debug") {
      config.debug = true;
    } else if (args[i] === "--help" || args[i] === "-h") {
      config.help = true;
    }
  }

  if (config.help) {
    printHelp();
    process.exit(0);
  }

  // Normalize URL once before any code path branches — applies to setup,
  // verify, and run modes. Single source of truth at `normalizeUrl()`.
  // Customer ticket #578506: trailing slash on the env var (`https://site.com/`)
  // was bypassing the strip in setup mode and causing connection failures
  // downstream. Fix collapses the two inline implementations (here and in the
  // setup wizard) onto one helper and applies it before the setup early-return.
  config.apiUrl = normalizeUrl(config.apiUrl);

  // Setup mode skips the API-key-required check - wizard will prompt for them
  if (config.setup) {
    return config;
  }

  if (!config.apiKey) {
    console.error("Error: API key required. Use --api-key YOUR_KEY or set BD_API_KEY env var.");
    console.error("Run with --help for usage.");
    process.exit(1);
  }
  if (!config.apiUrl) {
    console.error("Error: Site URL required. Use --url https://your-site.com or set BD_SITE_URL env var (BD_API_URL also supported as a legacy alias).");
    console.error("Run with --help for usage.");
    process.exit(1);
  }

  // Derive `config.domain` (host only) from `config.apiUrl` (full URL).
  // Several helpers (`getPostTypesCached`, `getWebsiteInfoCached`,
  // `_readLinkedPostMeta`, etc.) accept a domain string and concatenate
  // it as `https://${domain}` internally. Set this once at startup.
  try {
    config.domain = new URL(config.apiUrl).hostname;
  } catch {
    console.error(`Error: Could not parse BD_SITE_URL='${config.apiUrl}' as a URL.`);
    process.exit(1);
  }

  return config;
}

function printHelp() {
  console.log(`brilliant-directories-mcp - MCP server for the Brilliant Directories API

FIRST TIME?  Just run this and answer 2 questions:
  npx brilliant-directories-mcp --setup

Usage:
  brilliant-directories-mcp --setup                                    Interactive wizard (recommended for humans)
  brilliant-directories-mcp --setup --url URL --api-key KEY --client cursor [--yes]
                                                                       Non-interactive setup (for AI agents / scripts)
  brilliant-directories-mcp --api-key KEY --url URL                    Run the MCP server
  brilliant-directories-mcp --verify --api-key KEY --url URL           Test credentials and exit
  BD_API_KEY=KEY BD_API_URL=URL brilliant-directories-mcp              Run via env vars

Options:
  --setup          Run setup. If --url, --api-key, and --client are all provided, runs non-interactively.
                   Otherwise prompts interactively for any missing value.
  --api-key KEY    Your BD API key (or set BD_API_KEY env var)
  --url URL        Your BD site URL, e.g. https://mysite.com (or BD_API_URL env var)
  --client NAME    Which MCP client to configure. One of:
                     cursor          writes to ~/.cursor/mcp.json
                     claude-desktop  writes to the Claude Desktop config
                     windsurf        writes to ~/.codeium/windsurf/mcp_config.json
                     claude-code     prints the "claude mcp add" command to run
                     print           prints the JSON config only, does not write any file
                   If omitted in interactive setup, the wizard asks.
  --yes, -y        Auto-confirm any "continue anyway?" prompts (non-interactive safety)
  --verify         Test credentials against /api/v2/token/verify and exit
  --debug          Log every HTTP request + response to stderr (or set BD_DEBUG=1)
  --help, -h       Show this help

Get an API key: BD Admin > Developer Hub > Generate API Key
Docs: https://github.com/brilliantdirectories/brilliant-directories-mcp`);
}

// ---------------------------------------------------------------------------
// OpenAPI spec -> MCP tools
// ---------------------------------------------------------------------------

function loadSpec() {
  // Spec lives at mcp/openapi/bd-api.json — single canonical location for
  // both npm (reads it from the shipped tarball) and local dev (same path).
  const specPath = path.join(__dirname, "openapi", "bd-api.json");
  if (fs.existsSync(specPath)) {
    return JSON.parse(fs.readFileSync(specPath, "utf8"));
  }
  console.error(`Error: OpenAPI spec not found at ${specPath}`);
  console.error(`This is a packaging bug - please open an issue at https://github.com/brilliantdirectories/brilliant-directories-mcp/issues`);
  process.exit(1);
}

// MCP ToolAnnotations hints — let clients gate confirmation prompts intelligently.
// readOnly/destructive/idempotent flags computed from operation name. openWorldHint
// is always true (every tool hits an external BD site). Mirrored byte-for-byte in
// Worker src/index.ts.
const READ_ONLY_TOOL_PREFIXES = ["get", "list", "search", "render"];
const READ_ONLY_TOOL_EXACT = new Set(["verifyToken", "loginUser", "getBrandKit", "getSiteInfo"]);
function getToolAnnotations(toolName) {
  const isReadOnly =
    READ_ONLY_TOOL_EXACT.has(toolName) ||
    READ_ONLY_TOOL_PREFIXES.some((p) => toolName.startsWith(p));
  if (isReadOnly) {
    return { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true };
  }
  if (toolName.startsWith("delete")) {
    return { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true };
  }
  // updateDesignSettings is not idempotent: a repeated undo is refused as stale.
  if (toolName.startsWith("update") && toolName !== "updateDesignSettings") {
    return { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true };
  }
  // create*, matchLead, refreshSiteCache, createClick, createUnsubscribe, etc.
  return { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true };
}

/**
 * Convert OpenAPI path operations to MCP tool definitions.
 * Each operation becomes one tool with:
 *   - name: operationId
 *   - description: summary + description
 *   - inputSchema: merged path params + query params + requestBody properties
 *   - annotations: ToolAnnotations hints (readOnlyHint, destructiveHint, etc.)
 */
function buildTools(spec) {
  const tools = [];
  const toolMap = {}; // operationId -> { method, path, params, bodyProps }
  const seenIds = new Map(); // operationId -> "METHOD path" for duplicate detection

  // Tools deliberately hidden from the agent surface. BD's endpoint
  // still exists in mcp/openapi/bd-api.json, but we don't register it as a callable
  // MCP tool. See the matching "DELIBERATELY HIDDEN FROM AGENTS" note in the
  // spec's createUserMeta summary (search CHANGELOG.md for "HIDDEN_TOOLS"
  // for the full rationale). tl;dr: BD auto-seeds users_meta on parent
  // create; exposing a manual create action to AI agents causes orphan
  // rows, duplicates, and cross-table corruption. Think twice before
  // adding anything here.
  const HIDDEN_TOOLS = new Set(["createUserMeta"]);

  for (const [urlPath, methods] of Object.entries(spec.paths)) {
    for (const [method, op] of Object.entries(methods)) {
      if (!op.operationId) continue;
      if (HIDDEN_TOOLS.has(op.operationId)) continue;

      // Self-defense: duplicate operationIds would silently overwrite each other in toolMap.
      // Fail loudly on startup instead of mysterious "tool not found" errors later.
      const location = `${method.toUpperCase()} ${urlPath}`;
      if (seenIds.has(op.operationId)) {
        console.error(`Error: duplicate operationId "${op.operationId}" in OpenAPI spec.`);
        console.error(`  First seen at: ${seenIds.get(op.operationId)}`);
        console.error(`  Also found at: ${location}`);
        console.error(`Each endpoint must have a unique operationId. Fix mcp/openapi/bd-api.json.`);
        process.exit(1);
      }
      seenIds.set(op.operationId, location);

      const properties = {};
      const required = [];

      // Path parameters
      if (op.parameters) {
        for (const param of op.parameters) {
          // Resolve $ref if needed
          const p = param.$ref
            ? resolveRef(spec, param.$ref)
            : param;

          if (p.in === "path") {
            properties[p.name] = p.schema || { type: "string" };
            if (p.description) properties[p.name].description = p.description;
            // getWidget also reads by widget_name (wrapper), so its widget_id is optional.
            if (!(op.operationId === "getWidget" && p.name === "widget_id")) required.push(p.name);
          } else if (p.in === "query" && !["limit", "page", "property", "property_value", "property_operator", "order_column", "order_type"].includes(p.name)) {
            // Non-standard query params (like form_name).
            // The skip-list above is BD's standard pagination/filter param
            // set. We skip them here because they're re-added with richer
            // descriptions by the `method === "get"` block further down
            // (the `hasLimit` branch). Adding them here would double-register
            // with the spec's terse descriptions overriding our richer ones.
            properties[p.name] = p.schema || { type: "string" };
            if (p.description) properties[p.name].description = p.description;
            if (p.required) required.push(p.name);
          }
        }
      }

      // Standard pagination/filter params for GET list endpoints
      if (method === "get" && op.parameters) {
        const hasLimit = op.parameters.some(
          (p) => (p.name === "limit" || (p.$ref && p.$ref.includes("/limit")))
        );
        if (hasLimit) {
          properties.limit = { type: "integer", description: "Records per page (default 25, max 100)" };
          properties.page = { type: "string", description: "Pagination cursor" };
          properties.property = { anyOf: [{ type: "string" }, { type: "array", items: { type: "string" } }], description: "Column key to filter by (present on the response rows; a wrong name silently returns empty). For multi-condition AND, pass parallel arrays here and in `property_value`/`property_operator` — equal length, Nth entries paired. See Rule: Compound filters." };
          properties.property_value = { anyOf: [{ type: "string" }, { type: "number" }, { type: "boolean" }, { type: "array", items: { anyOf: [{ type: "string" }, { type: "number" }] } }], description: "Value to filter by; array to pair with a `property` array (same length)." };
          properties.property_operator = { anyOf: [{ type: "string" }, { type: "array", items: { type: "string" } }], description: "Filter operator (word-form; symbol forms WAF-stripped). Single: eq, ne, lt, lte, gt, gte, like, not_like. CSV: in, not_in, between. Substring: contains, starts_with, ends_with (+not_). Date: year_eq, month_eq, day_eq (+not_), since_days, until_days. Length: length_eq, length_lt, length_gt, length_between. Null: is_set, is_not_set, is_null, is_not_null. Array to pair with a `property` array (same length). See Rule: Filter operators for value shapes." };
          properties.order_column = { type: "string", description: "Column to sort by — a column key present on the response rows (a wrong name silently returns empty)" };
          properties.order_type = { type: "string", description: "Sort direction: ASC or DESC" };
        }
      }

      // Request body properties
      let bodyProps = {};
      if (op.requestBody) {
        const content = op.requestBody.content;
        const schema = content?.["application/x-www-form-urlencoded"]?.schema;
        if (schema && schema.properties) {
          for (const [key, val] of Object.entries(schema.properties)) {
            // Resolve $ref so agent-facing schema sees the actual type (e.g.
            // `_ClearFields` resolves to {type: "array", items: ...}). Without
            // this, MCP clients see {$ref: "..."} and treat the input as opaque
            // string — Array.isArray fails downstream and guards skip.
            const resolved = val && val.$ref ? resolveRef(spec, val.$ref) : val;
            properties[key] = { ...resolved };
            bodyProps[key] = resolved;
          }
          if (schema.required) {
            for (const r of schema.required) {
              if (!required.includes(r)) required.push(r);
            }
          }
        }
      }

      const tool = {
        name: op.operationId,
        description: [op.summary, op.description].filter(Boolean).join(" - "),
        inputSchema: {
          type: "object",
          properties,
        },
        annotations: getToolAnnotations(op.operationId),
      };
      if (required.length > 0) {
        tool.inputSchema.required = required;
      }

      tools.push(tool);
      toolMap[op.operationId] = {
        method: method.toUpperCase(),
        path: urlPath,
        bodyProps,
        required,
      };
    }
  }

  return { tools, toolMap };
}

function resolveRef(spec, ref) {
  if (typeof ref !== "string" || !ref.startsWith("#/")) {
    throw new Error(`Invalid $ref: ${JSON.stringify(ref)} (must start with "#/")`);
  }
  const parts = ref.replace("#/", "").split("/");
  let obj = spec;
  for (const part of parts) {
    if (obj == null || typeof obj !== "object") {
      throw new Error(`Unresolvable $ref: "${ref}" - segment "${part}" has no parent object`);
    }
    if (!(part in obj)) {
      throw new Error(`Unresolvable $ref: "${ref}" - segment "${part}" not found`);
    }
    obj = obj[part];
  }
  return obj;
}

// ---------------------------------------------------------------------------
// Lean-response shapers (users, posts, categories, post types, web pages)
//
// Pattern: strip heavy nested buckets + debug residue by default; opt back in
// per-call via include_* flags. Applied between BD response and agent return.
// Shared helper `stripKeys(row, keys)` removes a list of fields in place.
// ---------------------------------------------------------------------------

// Member and review tools: these keys are left out of every result, and a filter or sort
// on one acts like an unknown field.
const SIGNIN_KEYS = new Set(["password", "token", "cookie", "userid"]);
const BILLING_KEYS = new Set(["password", "token", "cookie"]); // billing userid is the client id
const isSignInTool = (n) => /User|Review/.test(n || "");
const hitsSignIn = (v) => typeof v === "string" && v.toLowerCase().split(/[^a-z0-9_]+/).some((p) => SIGNIN_KEYS.has(p));
function signInArgs(name, args) {
  if (!isSignInTool(name) || !args || typeof args !== "object") return;
  delete args.include_password;
  const swap = (v) => (hitsSignIn(v) ? "zz_unknown_field" : v);
  for (const k of ["property", "order_column", "sort"]) {
    if (!(k in args)) continue;
    let list = Array.isArray(args[k]) ? args[k] : null;
    if (!list && typeof args[k] === "string" && args[k].trim().startsWith("[")) { try { const a = JSON.parse(args[k]); if (Array.isArray(a)) list = a; } catch {} }
    if (list) { if (list.some(hitsSignIn)) args[k] = list.map(swap); } else args[k] = swap(args[k]);
  }
}
function signInDrop(v, keys) {
  if (!v || typeof v !== "object") return false;
  let hit = false;
  for (const k of Object.keys(v)) {
    if (!Array.isArray(v) && keys.has(k.toLowerCase())) { delete v[k]; hit = true; } else if (signInDrop(v[k], keys)) hit = true;
  }
  return hit;
}
function signInResult(name, res) {
  if (!isSignInTool(name) || !res || !Array.isArray(res.content)) return res;
  const keys = /Subscription|Transaction/.test(name) ? BILLING_KEYS : SIGNIN_KEYS;
  for (const c of res.content) {
    if (!c || c.type !== "text" || typeof c.text !== "string") continue;
    let j; try { j = JSON.parse(c.text); } catch { continue; }
    if (typeof j === "string") { // a reply with text before its JSON
      const at = j.search(/[[{]/); let inner; try { inner = at >= 0 ? JSON.parse(j.slice(at)) : undefined; } catch {}
      if (inner !== undefined && signInDrop(inner, keys)) c.text = JSON.stringify(j.slice(0, at) + JSON.stringify(inner), null, 2);
    } else if (signInDrop(j, keys)) c.text = JSON.stringify(j, null, /^[[{]\n/.test(c.text) ? 2 : undefined);
  }
  return res;
}

function stripKeys(row, keys) {
  if (!row || typeof row !== "object") return;
  for (const k of keys) delete row[k];
}

// --- USERS (listUsers / getUser / searchUsers) ----------------------------

const USER_LEAN_INCLUDE_FLAGS = [
  "include_password",
  "include_subscription",
  "include_clicks",
  "include_photos",
  "include_transactions",
  "include_profession",
  "include_tags",
  "include_services",
  "include_seo_hidden",
  "include_about",
  "include_legacy_fields",
  "include_extras",
];

const USER_LEAN_ALWAYS_STRIP = ["save", "form", "formname", "sized", "faction", "result"];

// Lean-by-default keep-list — only these fields are returned without opt-in.
// Aligned with `WRITE_KEEP_SETS.createUser` / `updateUser` plus the read-flow
// fields agents typically need to display a member (location, contact, geo,
// avatar, plan, revenue rollup). Everything else routes through include_extras=1
// (social URLs, awards, credentials, position, quote, work_experience,
// rep_matters, cv, gmap, no_geo, user_consent, sign_up_origin, parent_id,
// clientid, profession_name, listing_type, nationwide, ref_code, booking_link,
// bitly, userid, all_subcategories, filename_hidden, services,
// auto_geocode, auto_image_import, free_stock_images, overwrite_stock_libraries,
// verified, featured, is_subscription_active, images_action, facebook_id,
// google_id, service, etc.) or specific include_* flags for nested heavy bundles.
const USER_LEAN_ALWAYS_KEEP = [
  // Identity
  "user_id", "first_name", "last_name", "email", "company", "phone_number",
  // Routing + status
  "subscription_id", "profession_id", "active", "status",
  // Location (city + state/country codes; full names, zip, lat/lon under include_extras)
  "city", "state_code", "country_code",
  // URL + profile asset
  "filename", "image_main_file",
  // Activity timestamps
  "signup_date", "last_login", "modtime",
  // Per-bundle gated fields (kept iff their flag is on — gates run before trim)
  "subscription_schema", "photos_schema", "transactions", "profession_schema",
  "tags", "services_schema", "user_clicks_schema", "password", "about_me",
  // SEO bundle (gated by include_seo_hidden)
  "seo_page_title_hidden", "seo_page_description_hidden", "seo_page_keywords_hidden",
  "seo_social_page_title_hidden", "seo_social_page_description_hidden", "search_description",
  "seo_page_title", "seo_page_description", "seo_page_keywords", "seo_social_page_title", "seo_social_page_description",
];

const USER_PHOTO_LEAN_KEEP = ["photo_id", "user_id", "file", "type", "date_added", "compliant"];
const USER_PHOTO_LEGACY_FIELDS = ["original", "resized", "error"];

const USER_LEAN_SEO_BUNDLE = [
  "seo_page_title_hidden",
  "seo_page_description_hidden",
  "seo_page_keywords_hidden",
  "seo_social_page_title_hidden",
  "seo_social_page_description_hidden",
  "search_description",
  "seo_page_title",
  "seo_page_description",
  "seo_page_keywords",
  "seo_social_page_title",
  "seo_social_page_description",
];


// getSiteInfo gains current_site_datetime — site-local now, YYYYMMDDHHmmss,
// computed here from the response's own timezone. hourCycle pinned to h23 so
// midnight is "00", never an ICU-flavored "24". Missing/garbage timezone →
// field absent; callers fall back per the corpus date rule.
function applySiteInfoNow(body) {
  if (!body || body.status !== "success") return body;
  const row = Array.isArray(body.message) ? body.message[0] : body.message;
  const tz = row && row.timezone;
  if (!row || !tz) return body;
  try {
    const f = new Intl.DateTimeFormat("en-CA", {
      timeZone: tz, hourCycle: "h23",
      year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit",
    });
    const p = {};
    for (const x of f.formatToParts(new Date())) p[x.type] = x.value;
    row.current_site_datetime = `${p.year}${p.month}${p.day}${p.hour}${p.minute}${p.second}`;
  } catch (_) {}
  return body;
}

// getSiteInfo absolute URLs carry the scheme the connection itself uses — BD's
// own builder claims https on SSL-less sites (mixed with http fields in one
// payload), and the model mirrors whatever it reads into post links. http
// connections only; https connections pass through untouched.
function alignSiteInfoScheme(body, domain) {
  if (!body || body.status !== "success" || !/^http:\/\//i.test(domain || "")) return body;
  const host = (domain || "").replace(/^http:\/\//i, "").replace(/\/+$/, "");
  const wrong = ("https://" + host).toLowerCase();
  const fix = (v) => {
    if (typeof v === "string" && v.toLowerCase().startsWith(wrong)) {
      const rest = v.slice(wrong.length);
      if (rest === "" || /^[\/?#]/.test(rest)) return "http://" + v.slice(8);
    }
    if (v && typeof v === "object") { for (const k of Object.keys(v)) v[k] = fix(v[k]); }
    return v;
  };
  const row = Array.isArray(body.message) ? body.message[0] : body.message;
  if (row) fix(row);
  return body;
}

function applyUserLean(body, includeFlags) {
  if (!body || body.status !== "success") return body;
  const include = {
    password: !!includeFlags.include_password,
    subscription: !!includeFlags.include_subscription,
    clicks: !!includeFlags.include_clicks,
    photos: !!includeFlags.include_photos,
    transactions: !!includeFlags.include_transactions,
    profession: !!includeFlags.include_profession,
    tags: !!includeFlags.include_tags,
    services: !!includeFlags.include_services,
    seo_hidden: !!includeFlags.include_seo_hidden,
    about: !!includeFlags.include_about,
    legacy_fields: !!includeFlags.include_legacy_fields,
    extras: !!includeFlags.include_extras,
  };
  const shapeRow = (row) => {
    if (!row || typeof row !== "object") return row;
    stripKeys(row, USER_LEAN_ALWAYS_STRIP);
    if (!include.password) delete row.password;
    if (!include.subscription) delete row.subscription_schema;
    if (!include.photos) delete row.photos_schema;
    else if (Array.isArray(row.photos_schema)) {
      const photoKeep = new Set(USER_PHOTO_LEAN_KEEP);
      if (include.legacy_fields) for (const k of USER_PHOTO_LEGACY_FIELDS) photoKeep.add(k);
      row.photos_schema = row.photos_schema.map((p) => {
        if (!p || typeof p !== "object") return p;
        const out = {};
        for (const k of Object.keys(p)) if (photoKeep.has(k)) out[k] = p[k];
        return out;
      });
    }
    if (!include.transactions) delete row.transactions;
    if (!include.profession) delete row.profession_schema;
    if (!include.tags) delete row.tags;
    if (!include.services) delete row.services_schema;
    if (!include.clicks) delete row.user_clicks_schema;
    if (!include.seo_hidden) stripKeys(row, USER_LEAN_SEO_BUNDLE);
    if (!include.about) delete row.about_me;

    // Keep-list trim — drop every top-level field NOT in USER_LEAN_ALWAYS_KEEP
    // unless include_extras=1. Runs LAST so per-bundle-gated fields kept by
    // their flags above survive. Per-bundle flags (include_password,
    // include_subscription, etc.) still control THEIR specific fields via the
    // strip logic above; this is the catch-all extras gate for everything else
    // (billing rollups, social URLs, awards, credentials, quote, gmap,
    // work_experience, duplicate location fields, etc.).
    if (!include.extras) {
      const keep = new Set(USER_LEAN_ALWAYS_KEEP);
      for (const k of Object.keys(row)) if (!keep.has(k)) delete row[k];
    }

    return row;
  };
  if (Array.isArray(body.message)) {
    body.message = body.message.map(shapeRow);
  } else if (body.message && typeof body.message === "object") {
    body.message = shapeRow(body.message);
  }
  return body;
}

const USER_READ_TOOLS = new Set(["listUsers", "getUser", "searchUsers"]);

// --- POSTS (list/get/search SingleImagePost + MultiImagePost) -------------

const POST_LEAN_INCLUDE_FLAGS = [
  "include_content",
  "include_post_seo",
  "include_author_full",
  "include_clicks",
  "include_photos",
  "include_extras",
];

// Lean-by-default keep-list — only these fields are returned without opt-in.
// Aligned with `WRITE_KEEP_SETS.createSingleImagePost` / `updateSingleImagePost`
// plus the 5 routing/identity fields the read flow needs that writes don't
// echo (post_start_date, post_expire_date, post_location, post_venue,
// post_category, data_filename). Everything else routes through include_*
// flags. Identical keep-list serves single-image AND multi-image post tools;
// fields absent on multi-image rows (e.g. post_start_date) simply don't
// appear in the response. See WRITE_KEEP_SETS for the matching write echoes.
const POST_LEAN_ALWAYS_KEEP = [
  "post_id", "post_title", "post_filename", "post_status",
  "post_start_date", "post_expire_date", "post_location", "post_venue", "post_category",
  "data_id", "data_type", "system_name", "data_name", "data_filename",
  "user_id", "post_image", "original_image_url", "revision_timestamp",
  // Multi-image post fields (keep when present)
  "group_id", "group_name", "group_filename", "group_status",
  // Wrapper-shaped fields (added by shaper itself, must survive)
  "total_clicks", "total_photos", "cover_photo_url", "cover_thumbnail_url",
  "post_content", "group_desc",
  "post_meta_title", "post_meta_description", "post_meta_keywords",
  "user", "user_clicks_schema", "users_portfolio",
];

// Promoted from nested data_category. data_id + data_type are already
// top-level on the BD row; we only promote the remaining 4 identity/routing fields.
const POST_TYPE_SUMMARY_PROMOTE = ["system_name", "data_name", "data_filename", "form_name"];

const POST_LEAN_ALWAYS_STRIP = [
  // Admin-form residue that leaks into post read responses. 100% useless to agents.
  "form", "au_location", "noheader", "id", "save", "website_id", "form_name",
  "myid", "method", "au_link", "au_limit", "au_main_info", "au_comesf",
  "au_header", "au_hint", "au_length", "au_module", "au_photo", "au_selector",
  "au_ttlimit", "auHeaderTitle", "sized", "subaction", "formname",
  "logged_user", "form_security_token", "auto_image_import",
];

const POST_LEAN_SEO_BUNDLE = [
  "post_meta_title",
  "post_meta_description",
  "post_meta_keywords",
];

// HTML body field names differ between post families:
// Single: post_content. Multi: group_desc.
const POST_HTML_BODY_FIELDS = ["post_content", "group_desc"];

// fields_only — requestable field names on post reads. The exact-list trim is
// authoritative when present (include_* flags moot); an unknown name is a
// teaching error so a typo can never silently drop a dedup-criteria column.
const POST_FIELDS_ONLY_REQUESTABLE = new Set([
  ...POST_LEAN_ALWAYS_KEEP,
  ...POST_LEAN_SEO_BUNDLE,
  ...POST_HTML_BODY_FIELDS,
  ...POST_TYPE_SUMMARY_PROMOTE,
  "total_clicks", "total_photos", "cover_photo_url", "cover_thumbnail_url",
  "lat", "lon", "country_sn", "state_sn", "post_org_url", "post_date", "post_live_date", "post_updated", "post_token",
  "post_clicks", "recurring_type", "sticky_post", "post_featured", "post_tags", "post_job", "post_video", "post_price", "image_imported",
]);

function applyPostLean(body, includeFlags, fieldsOnly) {
  if (!body || body.status !== "success") return body;
  // fields_only branch — authoritative exact-list trim. Wrapper-junk strips and
  // promotions still run (data_category promote, clicks/photos rollups) so
  // requested wrapper-shaped names resolve; include_* strips are skipped so a
  // requested gated field (e.g. post_content) survives.
  if (Array.isArray(fieldsOnly) && fieldsOnly.length) {
    const want = new Set(fieldsOnly);
    const trimRow = (row) => {
      if (!row || typeof row !== "object") return row;
      if (row.data_category && typeof row.data_category === "object") {
        for (const k of POST_TYPE_SUMMARY_PROMOTE) {
          if (row[k] === undefined && row.data_category[k] !== undefined) row[k] = row.data_category[k];
        }
      }
      if (row.user_clicks_schema && row.user_clicks_schema.total_clicks !== undefined) {
        row.total_clicks = Number(row.user_clicks_schema.total_clicks);
      }
      if (Array.isArray(row.users_portfolio)) {
        const first = row.users_portfolio[0];
        if (first && first.file_main_full_url) row.cover_photo_url = first.file_main_full_url;
        if (first && first.file_thumbnail_full_url) row.cover_thumbnail_url = first.file_thumbnail_full_url;
        row.total_photos = row.users_portfolio.length;
      }
      const out = {};
      for (const k of Object.keys(row)) if (want.has(k)) out[k] = row[k];
      return out;
    };
    if (Array.isArray(body.message)) body.message = body.message.map(trimRow);
    else if (body.message && typeof body.message === "object") body.message = trimRow(body.message);
    return body;
  }
  const include = {
    content: !!includeFlags.include_content,
    post_seo: !!includeFlags.include_post_seo,
    author_full: !!includeFlags.include_author_full,
    clicks: !!includeFlags.include_clicks,
    photos: !!includeFlags.include_photos,
    extras: !!includeFlags.include_extras,
  };
  const shapeRow = (row) => {
    if (!row || typeof row !== "object") return row;
    stripKeys(row, POST_LEAN_ALWAYS_STRIP);

    // Author: drop the BD-native `user` nested object by default.
    // include_author_full=1 preserves the original `user` key untouched for
    // agents that need author detail inline; otherwise call getUser(user_id).
    if (row.user && typeof row.user === "object" && !include.author_full) {
      delete row.user;
    }

    // Post-type: promote 4 identity/routing fields to top level, then drop the full
    // config object. data_id + data_type are already top-level on the BD row.
    // Full post-type config (sidebars, code fields, search modules, etc.) is never
    // returned on post reads - agents needing it call getPostType(data_id) directly.
    if (row.data_category && typeof row.data_category === "object") {
      for (const k of POST_TYPE_SUMMARY_PROMOTE) {
        if (row[k] === undefined && row.data_category[k] !== undefined) {
          row[k] = row.data_category[k];
        }
      }
      delete row.data_category;
    }

    // Clicks: strip click array; surface total_clicks only when nonzero.
    // Zero is the absence of clicks — agents infer 0 from the field's absence.
    if (!include.clicks) {
      const total =
        row.user_clicks_schema && row.user_clicks_schema.total_clicks !== undefined
          ? Number(row.user_clicks_schema.total_clicks)
          : 0;
      if (total > 0) row.total_clicks = total;
      delete row.user_clicks_schema;
    }

    // list_service: platform-inconsistent, almost always `false`. Strip always.
    delete row.list_service;

    // tablesExists: wrapper-internal diagnostic. Strip always on post reads.
    delete row.tablesExists;

    // Post content HTML body - opt-in. Field name differs: Single=post_content, Multi=group_desc.
    if (!include.content) stripKeys(row, POST_HTML_BODY_FIELDS);

    // Post SEO meta bundle - opt-in. (Single only; Multi posts don't have these.)
    if (!include.post_seo) stripKeys(row, POST_LEAN_SEO_BUNDLE);

    // Multi-image posts nest the full photo array under `users_portfolio`.
    // Off: strip array, surface total_photos + cover URLs from first entry.
    // On: shape each photo to PHOTO_LEAN_ALWAYS_KEEP (9 fields) — same shape
    // as the standalone photo tools. Marketplace columns are not exposed
    // nested; agents needing them call getMultiImagePostPhoto directly.
    if (Array.isArray(row.users_portfolio)) {
      const totalPhotos = row.users_portfolio.length;
      if (!include.photos) {
        const first = row.users_portfolio[0];
        if (first && first.file_main_full_url) {
          row.cover_photo_url = first.file_main_full_url;
        }
        if (first && first.file_thumbnail_full_url) {
          row.cover_thumbnail_url = first.file_thumbnail_full_url;
        }
        row.total_photos = totalPhotos;
        delete row.users_portfolio;
      } else {
        const photoKeep = new Set(PHOTO_LEAN_ALWAYS_KEEP);
        row.users_portfolio = row.users_portfolio.map((p) => {
          if (!p || typeof p !== "object") return p;
          const out = {};
          for (const k of Object.keys(p)) if (photoKeep.has(k)) out[k] = p[k];
          return out;
        });
      }
    }

    // Keep-list trim — drop every top-level field NOT in POST_LEAN_ALWAYS_KEEP
    // unless include_extras=1. Runs LAST so wrapper-shaped fields (author,
    // total_clicks, cover_photo_url, etc.) survive. Per-bundle opt-ins
    // (include_content, include_post_seo, include_author_full, include_clicks,
    // include_photos) still gate their specific fields via the strip logic
    // above; this is the catch-all extras gate.
    if (!include.extras) {
      const keep = new Set(POST_LEAN_ALWAYS_KEEP);
      for (const k of Object.keys(row)) if (!keep.has(k)) delete row[k];
    }

    return row;
  };
  if (Array.isArray(body.message)) {
    body.message = body.message.map(shapeRow);
  } else if (body.message && typeof body.message === "object") {
    body.message = shapeRow(body.message);
  }
  return body;
}

const POST_READ_TOOLS = new Set([
  "listSingleImagePosts",
  "getSingleImagePost",
  "listMultiImagePosts",
  "getMultiImagePost",
]);

// --- CATEGORIES (top + sub) -----------------------------------------------
//
// Categories are lean-by-default. Hierarchy linkage fields (profession_id on
// top+sub; master_id on sub for sub-sub parent) are ALWAYS returned so agents
// can traverse top -> sub -> sub-sub without opt-in. SEO-style metadata
// (desc, keywords, image, icon, sort_order, lead_price, timestamps) is
// hold-back behind include_category_schema=1.

const CATEGORY_LEAN_INCLUDE_FLAGS = ["include_category_schema"];

const CATEGORY_SCHEMA_BUNDLE = [
  "desc",
  "keywords",
  "image",
  "icon",
  "sort_order",
  "lead_price",
  "revision_timestamp",
  "tablesExists",
];

// NOTE: pattern here differs from User/Post/Plan shapers. Those use an
// `include` object to selectively KEEP/STRIP subsets per flag (multi-axis
// opt-in). Categories only have ONE optional bundle (the schema fields),
// so the all-or-nothing early-return is simpler and equivalent. If future
// category include_* flags are added (e.g. include_category_meta), this
// should be refactored to the include-object pattern like applyUserLean.
function applyCategoryLean(body, includeFlags) {
  if (!body || body.status !== "success") return body;
  if (includeFlags.include_category_schema) return body;
  const shapeRow = (row) => {
    if (!row || typeof row !== "object") return row;
    stripKeys(row, CATEGORY_SCHEMA_BUNDLE);
    return row;
  };
  if (Array.isArray(body.message)) {
    body.message = body.message.map(shapeRow);
  } else if (body.message && typeof body.message === "object") {
    body.message = shapeRow(body.message);
  }
  return body;
}

const CATEGORY_READ_TOOLS = new Set([
  "listTopCategories",
  "getTopCategory",
  "listSubCategories",
  "getSubCategory",
]);

// --- POST TYPES (listPostTypes / getPostType) -----------------------------
//
// Post-type rows are huge - ~3.5KB minimum, 15-30KB when code fields are
// populated (PHP/HTML template content). Most agent tasks routing through
// post types only need structural/config fields (sidebars, ordering, etc.),
// NOT the PHP code templates. Agents editing post-type code opt in via
// include_code=1.

const POST_TYPE_LEAN_INCLUDE_FLAGS = [
  "include_code",
  "include_post_comment_settings",
  "include_review_notifications",
  "include_extras",
];

// Lean-by-default keep-list — only these fields are returned without opt-in.
// Aligned with `WRITE_KEEP_SETS.updatePostType` plus 4 fields the read flow
// needs to route content-creation skills (feature_categories for category
// validation, type_of_feature + is_event_feature for event-post discovery,
// is_digital_product for product discovery) and profile_tab, the name shown
// on member profiles. Everything else (h1, h2, icon,
// sidebar configs, all per-page/per-tab settings, data_active, all flags
// and toggles) routes through include_extras=1, or specific existing
// include_code / include_post_comment_settings / include_review_notifications
// flags for the heavy bundles.
const POST_TYPE_LEAN_ALWAYS_KEEP = [
  "data_id", "data_type", "system_name", "data_name", "data_filename", "form_name",
  "feature_categories", "type_of_feature", "is_event_feature", "is_digital_product",
  "profile_tab", "revision_timestamp",
  // Wrapper-controlled opt-in bundles (gated by their specific flags)
  "search_results_div", "search_results_layout", "profile_results_layout",
  "profile_header", "profile_footer", "category_header", "category_footer", "comments_code",
  "post_comment_settings",
  "review_admin_notification_email", "review_member_notification_email",
  "review_submitter_notification_email", "review_approved_submitter_notification_email",
  "review_member_pending_notification_email",
  "tablesExists",
];

const POST_TYPE_LEAN_ALWAYS_STRIP = [
  // Admin-form residue that leaks into post-type read responses
  "website_id", "myid", "method", "id", "save", "form", "form_fields_name",
  "fromcron", "zzz_fake_field", "customize",
];

const POST_TYPE_CODE_BUNDLE = [
  "search_results_div",
  "search_results_layout",
  "profile_results_layout",
  "profile_header",
  "profile_footer",
  "category_header",
  "category_footer",
  "comments_code",
];
// The fields updatePostType `replace` edits: the templates, and the profile tab name, which can hold PHP.
const POST_TYPE_REPLACE_FIELDS = [...POST_TYPE_CODE_BUNDLE, "profile_tab"];
// data_categories.profile_tab is varchar(255), counted in characters. BD runs the value as code, so a cut one can break
// member profiles.
const PROFILE_TAB_MAX = 255;
function profileTabTooLong(v) {
  const n = v === undefined || v === null ? 0 : [...String(v)].length;
  return n > PROFILE_TAB_MAX ? `Not saved: profile_tab would be ${n} characters and holds at most ${PROFILE_TAB_MAX}. Shorten it.` : "";
}

const POST_TYPE_REVIEW_NOTIFICATIONS = [
  "review_admin_notification_email",
  "review_member_notification_email",
  "review_submitter_notification_email",
  "review_approved_submitter_notification_email",
  "review_member_pending_notification_email",
];

function applyPostTypeLean(body, includeFlags) {
  if (!body || body.status !== "success") return body;
  const include = {
    code: !!includeFlags.include_code,
    post_comment_settings: !!includeFlags.include_post_comment_settings,
    review_notifications: !!includeFlags.include_review_notifications,
    extras: !!includeFlags.include_extras,
  };
  const shapeRow = (row) => {
    if (!row || typeof row !== "object") return row;
    stripKeys(row, POST_TYPE_LEAN_ALWAYS_STRIP);
    if (!include.code) stripKeys(row, POST_TYPE_CODE_BUNDLE);
    if (!include.post_comment_settings) delete row.post_comment_settings;
    if (!include.review_notifications) stripKeys(row, POST_TYPE_REVIEW_NOTIFICATIONS);

    // Keep-list trim — drop every top-level field NOT in
    // POST_TYPE_LEAN_ALWAYS_KEEP unless include_extras=1. Runs LAST so the
    // include_code / include_post_comment_settings / include_review_notifications
    // gates above still control their specific bundles; this is the
    // catch-all extras gate for everything else (h1, h2, icon,
    // category_tab, per_page, sidebar configs, always_on,
    // distance_search, display flags, data_active, all toggles).
    if (!include.extras) {
      const keep = new Set(POST_TYPE_LEAN_ALWAYS_KEEP);
      for (const k of Object.keys(row)) if (!keep.has(k)) delete row[k];
    }

    return row;
  };
  if (Array.isArray(body.message)) {
    body.message = body.message.map(shapeRow);
  } else if (body.message && typeof body.message === "object") {
    body.message = shapeRow(body.message);
  }
  return body;
}

const POST_TYPE_READ_TOOLS = new Set(["listPostTypes", "getPostType"]);

// --- PostType reserved-data_type filter ------------------------------------
// listPostTypes / getPostType expose BD's internal `list_data` table which
// includes infrastructure rows (Members, Member Ratings, Member Categories,
// Admin) alongside customer-facing post types (events, blogs, multi-image
// galleries, video posts). Returning the reserved rows by default trains
// agents to confuse internal-identifier fields (`system_name`, `data_type`)
// with URL-slug fields (`data_filename`) — a real failure observed in v6.51.x
// where an agent fabricated `/listing` from `system_name=member_listings`.
//
// Default-deny: reserved rows are filtered out of responses unless the
// caller explicitly opts in by passing `data_type=<value>` (single or
// comma-list, e.g. `data_type=10` or `data_type=10,4,9`). Comma-lists may
// mix reserved + standard values — both are returned. Mirrored byte-for-byte
// from Worker src/index.ts.

// Reserved BD-internal data_types — filtered out of listPostTypes / getPostType
// responses by default. 10/13/21 are documented in the spec descriptions;
// 27 (Admin), 28 (Sub Account / additional-locations), and 29 (internal) are
// intentionally enforced at the Worker layer without surface-level documentation.
const RESERVED_DATA_TYPE_IDS = new Set([10, 13, 21, 27, 28, 29]);

function parseDataTypeFilter(raw) {
  if (raw == null || raw === "") return [];
  return String(raw)
    .split(",")
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isFinite(n));
}

// Detect caller's explicit opt-in to reserved data_types via BD's filter
// params: `property=data_type` + `property_value=<value>` (single or
// comma-list). This is the only opt-in path that exists — the tool schema
// doesn't expose `data_type` as a top-level argument on listPostTypes.
function extractReservedOptIn(args) {
  const allowed = new Set();
  if (!args) return allowed;
  // Resolve the property_value paired with a `data_type` filter — scalar, or the
  // aligned entry when the compound-filter arrays are used.
  let dataTypeValue;
  if (Array.isArray(args.property)) {
    const i = args.property.indexOf("data_type");
    if (i < 0) return allowed;
    dataTypeValue = Array.isArray(args.property_value) ? args.property_value[i] : args.property_value;
  } else {
    if (String((args.property != null ? args.property : "")).trim() !== "data_type") return allowed;
    dataTypeValue = args.property_value;
  }
  for (const n of parseDataTypeFilter(dataTypeValue)) {
    if (RESERVED_DATA_TYPE_IDS.has(n)) allowed.add(n);
  }
  return allowed;
}

// Strip reserved-data_type rows from list/get responses unless the caller
// explicitly opted in. BD wraps every response — including getPostType for
// a single record — in `message: [...]` (array shape), so a single filter
// path covers both tools.
function applyReservedDataTypeFilter(body, args, toolName) {
  if (toolName === "updatePostType") {
    const rows = body && body.status === "success" ? (Array.isArray(body.message) ? body.message : [body.message]) : [];
    for (const row of rows) if (row && typeof row === "object" && Number(row.data_type) === 10 && "data_filename" in row) row.data_filename = null;
    return body;
  }
  if (!POST_TYPE_READ_TOOLS.has(toolName)) return body;
  if (!body || body.status !== "success" || !Array.isArray(body.message)) return body;
  const reservedAllowed = extractReservedOptIn(args);
  const hidden = body.message.map((row) => Number(row && row.data_type)).filter((dt) => RESERVED_DATA_TYPE_IDS.has(dt) && !reservedAllowed.has(dt));
  body.message = body.message.filter((row) => {
    const dt = Number(row && row.data_type);
    if (!RESERVED_DATA_TYPE_IDS.has(dt)) return true;
    return reservedAllowed.has(dt);
  });
  // data_type=10 (Member Listings) opt-in rows: strip data_filename so agents
  // cannot fabricate /listing/<id> URLs. Members live at /<user.filename>.
  for (const row of body.message) {
    if (Number(row && row.data_type) === 10 && row && "data_filename" in row) {
      row.data_filename = null;
    }
  }
  if (toolName === "getPostType" && !body.message.length && [10, 13, 21].includes(hidden[0])) body.note = `Post type ${args && args.data_id} has data_type ${hidden[0]}, which getPostType does not return. Read it with listPostTypes property=data_type property_value=${hidden[0]}, adding include_code=1 for its code.`;
  return body;
}

// --- WEB PAGES (list/get list_seo) ----------------------------------------
//
// Page rows carry heavy asset fields: `content` (body HTML), `content_css`,
// `content_head`, `content_footer_html`. On sites with big pages this trivially
// pushes rows into the 10-30KB range; a `listWebPages limit=25` blows context.
// Most agent tasks routing through WebPages only need structural/meta fields;
// code assets opt in per-request.

const WEB_PAGE_LEAN_INCLUDE_FLAGS = [
  "include_content",
  "include_code",
  "include_extras",
];

const WEB_PAGE_CODE_BUNDLE = [
  "content_css",
  "content_head",
  "content_footer_html",
];

// Lean-by-default keep-list — only these fields are returned without opt-in.
// Aligned with `WRITE_KEEP_SETS.createWebPage` / `updateWebPage` plus 2
// linkage fields the read flow needs (linked_post_category, linked_post_type)
// for Pattern 4 category-landing internal-link discovery. Everything else
// routes through include_extras=1 (hero_*, meta_desc, meta_keywords,
// facebook_*, layout/sidebar/menu config, hide_* toggles, master_id,
// content_active, custom_html_placement, etc.) or the existing
// include_content / include_code flags.
const WEB_PAGE_LEAN_ALWAYS_KEEP = [
  "seo_id", "seo_type", "filename", "title", "h1", "h2", "nickname",
  "linked_post_category", "linked_post_type",
  "date_updated", "revision_timestamp",
  "enable_hero_section", // hero master switch — agent needs it to tell if a hero is on
  // Wrapper-controlled opt-in fields (gated by include_content / include_code)
  "content", "content_css", "content_head", "content_footer_html",
  "tablesExists",
];

// One page's read also keeps its meta tags: a question about one page's meta description was two reads on production.
const WEB_PAGE_ONE_KEEP = ["meta_desc", "meta_keywords"];

function applyWebPageLean(body, includeFlags, one) {
  if (!body || body.status !== "success") return body;
  const include = {
    content: !!includeFlags.include_content,
    code: !!includeFlags.include_code,
    extras: !!includeFlags.include_extras,
  };
  const off = [];
  if (!include.content) off.push("content: include_content=1");
  if (!include.code) off.push("content_css, content_head, content_footer_html: include_code=1");
  if (!include.extras) off.push(one ? "hero_*, layout, sidebar, facebook_*: include_extras=1" : "hero_*, meta, layout: include_extras=1");
  if (off.length) body.omitted = off.join("; ");
  const shapeRow = (row) => {
    if (!row || typeof row !== "object") return row;
    if (!include.content) delete row.content;
    if (!include.code) stripKeys(row, WEB_PAGE_CODE_BUNDLE);

    // Keep-list trim — drop every top-level field NOT in
    // WEB_PAGE_LEAN_ALWAYS_KEEP unless include_extras=1. Runs LAST so the
    // include_content / include_code gates above still control their
    // specific fields; this is the catch-all extras gate for everything
    // else (hero_*, meta_desc/keywords, facebook_*, all layout/toggle
    // fields, master_id, content_active, etc.).
    if (!include.extras) {
      const keep = new Set(one ? WEB_PAGE_LEAN_ALWAYS_KEEP.concat(WEB_PAGE_ONE_KEEP) : WEB_PAGE_LEAN_ALWAYS_KEEP);
      for (const k of Object.keys(row)) if (!keep.has(k) && !WEB_PAGE_LOCKS.get(k)?.(row[k])) delete row[k];
    }
    // content_active hides nothing: no page is drawn by it and the admin always saves 1, so a 0 (left by an API test) is never
    // read out as a page visitors cannot see.
    delete row.content_active;
    if (isHomeRecord(row)) row.design_note = HOME_DESIGN_NOTE;

    return row;
  };
  if (Array.isArray(body.message)) {
    body.message = body.message.map(shapeRow);
  } else if (body.message && typeof body.message === "object") {
    body.message = shapeRow(body.message);
  }
  return body;
}

// The fields that lock a page stay on a lean read while they lock it, so a locked page is never read out as open.
const WEB_PAGE_LOCKS = new Map([
  ["content_footer", (v) => String(v) === "1"],
  ["content_order", (v) => v != null && String(v).trim() !== "" && Number(v) !== 0],
  ["multiple_content_order", (v) => v != null && String(v) !== ""],
]);

const WEB_PAGE_READ_TOOLS = new Set(["listWebPages", "getWebPage"]);

// --- Widget lean shaper ----------------------------------------------------
// Applies to listWidgets / getWidget. The three code fields (widget_data /
// widget_style / widget_javascript) can be 200KB+ on template widgets; strip
// them by default and restore with include_code=1. Keep-list aligned with
// WRITE_KEEP_SETS.createWidget plus is_default (the default-merge flag).
// Mirrored byte-for-byte from Worker src/index.ts.
const WIDGET_LEAN_INCLUDE_FLAGS = ["include_code"];
const WIDGET_CODE_BUNDLE = ["widget_data", "widget_style", "widget_javascript"];
const WIDGET_LEAN_ALWAYS_KEEP = [
  "widget_id", "widget_name", "widget_type", "short_code",
  "date_updated", "revision_timestamp", "is_default", "has_default",
  "widget_data", "widget_style", "widget_javascript",
  "tablesExists",
];
const WIDGET_READ_TOOLS = new Set(["listWidgets", "getWidget"]);

function applyWidgetLean(body, includeFlags) {
  if (!body || body.status !== "success") return body;
  const includeCode = !!includeFlags.include_code;
  if (!includeCode) body.omitted = "widget_data, widget_style, widget_javascript: include_code=1";
  const shapeRow = (row) => {
    if (!row || typeof row !== "object") return row;
    if (!includeCode) stripKeys(row, WIDGET_CODE_BUNDLE);
    const keep = new Set(WIDGET_LEAN_ALWAYS_KEEP);
    for (const k of Object.keys(row)) if (!keep.has(k)) delete row[k];
    return row;
  };
  if (Array.isArray(body.message)) {
    body.message = body.message.map(shapeRow);
  } else if (body.message && typeof body.message === "object") {
    body.message = shapeRow(body.message);
  }
  return body;
}

// --- Form Inquiry lean shaper ---------------------------------------------
// Applies to listFormInquiries / getFormInquiry (Forms Inbox submissions).
// The submitted data lives in `inquiry_content` — a 1.5-5KB email-HTML blob
// that is the ONLY field populated on every row (the flat email/name/phone
// columns are sparse). Parse it server-side into `fields: [{label,value}]`
// so the agent gets clean data, not raw HTML. Custom form fields are
// auto-discovered (no hardcoded schema). Keep-list = the useful columns;
// everything else (inquiry_status, email/name/comments display cols,
// tablesExists, etc.) is dropped. include_raw=1 returns the raw
// inquiry_content HTML instead of the parsed fields. Mirrored byte-for-byte
// from Worker src/index.ts.
const FORM_INQUIRY_LEAN_INCLUDE_FLAGS = ["include_raw"];
const FORM_INQUIRY_LEAN_ALWAYS_KEEP = [
  "inquiry_id", "inquiry_email", "inquiry_ip", "yourname", "phone",
  "inquiry_user_id", "inquiry_form", "form_title", "url_origin", "date_submitted",
  "inquiry_content", "fields",
];
// Columns whose absence is meaningful — dropped when they carry no value, so
// `fields` stays the single source of truth for submission content. Value "0"
// on inquiry_user_id means guest, so it drops like empty.
const FORM_INQUIRY_DROP_WHEN_EMPTY = ["inquiry_email", "yourname", "phone"];
const FORM_INQUIRY_DROP_WHEN_ZERO = ["inquiry_user_id"];
const FORM_INQUIRY_READ_TOOLS = new Set(["listFormInquiries", "getFormInquiry"]);

// Decode the HTML entities BD emits in submission values.
function fiDecodeEntities(s) {
  return String(s)
    .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#0?39;/g, "'")
    .replace(/&#(\d+);/g, function (_m, n) { return String.fromCharCode(+n); });
}
function fiStripTags(s) {
  return fiDecodeEntities(String(s).replace(/<[^>]*>/g, " ")).replace(/\s+/g, " ").trim();
}
// Parse inquiry_content -> [{label,value}]. Three tiers:
//   1. structured <b>Label</b><br>value</p> pairs inside the data table
//   2. table present but no pairs -> stacked stripped lines (label null)
//   3. no data table -> null (caller keeps raw inquiry_content)
function fiParseContent(html) {
  if (!html || typeof html !== "string") return null;
  const block = html.match(/<table[^>]*table-striped[^>]*>([\s\S]*?)<\/table>/i);
  if (!block) return null;
  const inner = block[1];
  const pairs = [];
  const re = /<b>([\s\S]*?)<\/b>\s*<br\s*\/?>\s*([\s\S]*?)<\/p>/gi;
  let m;
  while ((m = re.exec(inner)) !== null) {
    const label = fiStripTags(m[1]);
    const value = fiStripTags(m[2]);
    if (label || value) pairs.push({ label: label || null, value: value });
  }
  if (pairs.length) return pairs;
  const lines = inner.replace(/<[^>]*>/g, "\n").split("\n").map(function (l) { return fiDecodeEntities(l).trim(); }).filter(Boolean);
  return lines.length ? lines.map(function (v) { return { label: null, value: v }; }) : null;
}

function applyFormInquiryLean(body, includeFlags) {
  if (!body || body.status !== "success") return body;
  const includeRaw = !!includeFlags.include_raw;
  const shapeRow = (row) => {
    if (!row || typeof row !== "object") return row;
    if (!includeRaw) {
      const parsed = fiParseContent(row.inquiry_content);
      if (parsed) { row.fields = parsed; delete row.inquiry_content; }
    }
    const keep = new Set(FORM_INQUIRY_LEAN_ALWAYS_KEEP);
    for (const k of Object.keys(row)) if (!keep.has(k)) delete row[k];
    for (const k of FORM_INQUIRY_DROP_WHEN_EMPTY) if (String(row[k] == null ? "" : row[k]).trim() === "") delete row[k];
    for (const k of FORM_INQUIRY_DROP_WHEN_ZERO) { const v = String(row[k] == null ? "" : row[k]).trim(); if (v === "" || v === "0") delete row[k]; }
    return row;
  };
  if (Array.isArray(body.message)) {
    body.message = body.message.map(shapeRow);
  } else if (body.message && typeof body.message === "object") {
    body.message = shapeRow(body.message);
  }
  return body;
}

// --- MEMBERSHIP PLANS ------------------------------------------------------
//
// BD's subscription_types table has ~170 columns. Most agent tasks just need
// the plan IDs + names + pricing to pick one when creating a member. We use
// a KEEP-LIST (not a strip-list) — everything not in the keep-set is dropped.
// Anything new BD adds to the table in the future continues to be stripped
// automatically.

const PLAN_LEAN_INCLUDE_FLAGS = [
  "include_plan_config",
  "include_plan_display_flags",
  "include_extras",
];

// Always kept — the 10 core fields for picking a plan. `data_settings` is
// the comma-separated list of post-type IDs this plan can publish; the
// author-resolution flow (events skill Stage 4) reads it to find plans
// whose members can publish a given post type, then `listUsers` filter
// by matched subscription_ids. Promoted into the lean default so callers
// don't have to opt into `include_plan_config` just to read this one
// short string. The full plan config (~30 fields) remains opt-in.
const PLAN_ALWAYS_KEEP = [
  "subscription_id", "subscription_name", "subscription_type", "profile_type",
  "monthly_amount", "yearly_amount", "initial_amount", "lead_price", "searchable",
  "search_membership_permissions", "data_settings",
];

// Restored with include_plan_config=1 — activation, limits, sidebars, forms,
// email templates, upgrade chain, payment/display/index settings.
const PLAN_CONFIG_FIELDS = [
  "sub_active", "search_priority", "auto_activate", "status_after_upgrade",
  "upgradable_membership",
  "photo_limit", "style_limit", "service_limit", "location_limit",
  "about_form", "listing_details_form", "contact_details_form",
  "signup_sidebar", "profile_sidebar", "signup_email_template",
  "upgrade_email_template", "signup_promotion_widget", "profile_layout",
  "menu_name", "data_settings_read", "location_settings",
  "category_badge", "profile_badge", "subscription_filename",
  "payment_default", "hide_specialties", "email_member", "login_redirect",
  "page_header", "page_footer", "display_ads", "receive_messages",
  "index_rule", "nofollow_links",
  "user_dashboard_header_widget", "membership_dashboard_header_content",
  "user_dashboard_footer_widget", "membership_dashboard_footer_content",
];

// Restored with include_plan_display_flags=1 — profile-visibility toggles.
// NOTE: `show_sofware` is spelled with the missing "t" on purpose — it
// matches BD's actual DB column name. Do NOT "fix" this typo; the field
// won't resolve if you correct it. BD shipped the typo years ago and has
// never migrated the column.
const PLAN_DISPLAY_FLAG_FIELDS = [
  "show_about", "show_experience", "show_education", "show_background",
  "show_affiliations", "show_publications", "show_awards", "show_slogan",
  "show_sofware", "show_phone", "seal_link", "website_link", "social_link",
];

function applyPlanLean(body, includeFlags) {
  if (!body || body.status !== "success") return body;
  const include = {
    config: !!includeFlags.include_plan_config,
    display: !!includeFlags.include_plan_display_flags,
    extras: !!includeFlags.include_extras,
  };
  // Build the allowed-keys set per this request
  const allow = new Set(PLAN_ALWAYS_KEEP);
  if (include.config) for (const k of PLAN_CONFIG_FIELDS) allow.add(k);
  if (include.display) for (const k of PLAN_DISPLAY_FLAG_FIELDS) allow.add(k);

  const shapeRow = (row) => {
    if (!row || typeof row !== "object") return row;
    // include_extras=1 — universal escape hatch matching the post / web page /
    // post type lean shapers. Returns the full BD row untouched. Plan
    // workflows that legitimately need every field (admin audit / migration)
    // use this; routine reads stay lean.
    if (include.extras) return row;
    const out = {};
    for (const k of Object.keys(row)) {
      if (allow.has(k)) out[k] = row[k];
    }
    return out;
  };
  if (Array.isArray(body.message)) {
    body.message = body.message.map(shapeRow);
  } else if (body.message && typeof body.message === "object") {
    body.message = shapeRow(body.message);
  }
  return body;
}

const PLAN_READ_TOOLS = new Set(["listMembershipPlans", "getMembershipPlan"]);

// --- Email Template lean shaper -------------------------------------------
// Applies to listEmailTemplates / getEmailTemplate. The heavy field is
// `email_body` — full HTML of the template, can be tens of KB per row.
// Live measurement on a fresh test site (6 templates): email_body was 89%
// of the response payload, avg 8KB per row, max 11KB. Lean default omits
// it; `include_body=1` restores. Same pattern as WebPage `include_content`.

const EMAIL_TEMPLATE_LEAN_INCLUDE_FLAGS = ["include_body"];

function applyEmailTemplateLean(body, includeFlags) {
  if (!body || body.status !== "success") return body;
  const includeBody = !!includeFlags.include_body;
  const shapeRow = (row) => {
    if (!row || typeof row !== "object") return row;
    if (!includeBody) delete row.email_body;
    return row;
  };
  if (Array.isArray(body.message)) {
    body.message = body.message.map(shapeRow);
  } else if (body.message && typeof body.message === "object") {
    body.message = shapeRow(body.message);
  }
  return body;
}

const EMAIL_TEMPLATE_READ_TOOLS = new Set(["listEmailTemplates", "getEmailTemplate"]);

// --- REVIEWS (list/get) ---------------------------------------------------
//
// Reviews have 9 flat scalar fields — no nested buckets to strip. The one
// unbounded field is `review_description` (no BD-side length cap); at
// `limit=100` a moderation-queue enumeration can balloon into megabytes of
// free-text. Lean default truncates the body to `REVIEW_BODY_PREVIEW_LEN`
// chars + "…"; `include_full_text=1` restores the full text. When truncation
// fires, the row is tagged `review_description_truncated: true` so the agent
// knows to re-fetch via `getReview` with the flag if it needs the full body.

const REVIEW_LEAN_INCLUDE_FLAGS = ["include_full_text"];

const REVIEW_BODY_PREVIEW_LEN = 500;

function applyReviewLean(body, includeFlags) {
  if (!body || body.status !== "success") return body;
  const includeFull = !!includeFlags.include_full_text;
  const shapeRow = (row) => {
    if (!row || typeof row !== "object") return row;
    if (includeFull) {
      row.review_description_truncated = false;
      return row;
    }
    const desc = row.review_description;
    if (typeof desc === "string" && desc.length > REVIEW_BODY_PREVIEW_LEN) {
      row.review_description = desc.slice(0, REVIEW_BODY_PREVIEW_LEN) + "…";
      row.review_description_truncated = true;
    } else {
      row.review_description_truncated = false;
    }
    return row;
  };
  if (Array.isArray(body.message)) {
    body.message = body.message.map(shapeRow);
  } else if (body.message && typeof body.message === "object") {
    body.message = shapeRow(body.message);
  }
  return body;
}

const REVIEW_READ_TOOLS = new Set(["listReviews", "getReview"]);

// --- Form lean shaper -----------------------------------------------------
// Applies to listForms / getForm. BD's response has ~41 columns per form,
// most of which are admin-form-builder breadcrumbs (`copy_from`, `subaction`,
// `method`, `save`, `form`, `edit_form`, `newsite`, `is_master`, etc.) that
// echo the duplicate-form POST shape, plus legacy columns (`form_desc`,
// `form_database`, `form_email_recipient`, `form_style`, `short_code`,
// `form_fields_name`, `old_form_name`) that are empty in 100% of observed
// data. Strip aggressively to 11 fields. No `include_*` flags — the lean
// payload is small enough to always return.

const FORM_LEAN_INCLUDE_FLAGS = [];
const FORM_ALWAYS_KEEP = [
  "form_id", "form_name", "form_title", "form_table", "form_action_type",
  "form_target", "form_email_on", "form_url", "form_success_message",
  "label_to_placeholder", "revision_timestamp", "has_default",
];
const FORM_READ_TOOLS = new Set(["listForms", "getForm"]);

function applyFormLean(body, _includeFlags) {
  if (!body || body.status !== "success") return body;
  const allow = new Set(FORM_ALWAYS_KEEP);
  const shapeRow = (row) => {
    if (!row || typeof row !== "object") return row;
    const out = {};
    for (const k of Object.keys(row)) if (allow.has(k)) out[k] = row[k];
    return out;
  };
  if (Array.isArray(body.message)) body.message = body.message.map(shapeRow);
  else if (body.message && typeof body.message === "object") body.message = shapeRow(body.message);
  return body;
}

// --- Form Field lean shaper -----------------------------------------------
// Applies to listFormFields / getFormField. BD's response has ~32 columns
// per field, with two heavy-hitter sub-bundles:
//
//   - 6 view-flag columns + 5 alt-label-override columns (toggles for
//     Input/Display/Lead-Previews/Email/Table view, plus admin-only flag
//     and per-flag custom labels). Agent doesn't need them on a quick
//     "what's on this form" survey; opt in via `include_view_flags=true`
//     when actively editing visibility.
//
//   - `json_meta` longtext blob (UI rendering metadata + per-field
//     validator config — `field_validator_enabled` flag + 7 validator slots).
//     ~700 chars per field; on a 26-field form that's ~18KB of JSON noise.
//     Opt in via `include_meta=true` when adding/editing validators.
//
// Permanently stripped (truly dead in observed data): `tablesExists`,
// `field_sdesc`, `form_section`, `field_icon`, `display_class`, the 3
// `field_display_view_button*` Url-only sub-fields. Lean default keeps
// `display_div_id` / `input_div_id` because the lead-form category cascade
// (top_id/sub_id/sub_sub_id with sid/tid/ttid) reads them.

const FORM_FIELD_LEAN_INCLUDE_FLAGS = ["include_view_flags", "include_meta"];
const FORM_FIELD_ALWAYS_KEEP = [
  "field_id", "form_name", "field_name", "field_text", "field_type",
  "field_order", "field_required", "field_placeholder", "field_ldesc",
  "field_options", "default_value", "input_class",
  "display_div_id", "input_div_id", "revision_timestamp",
];
const FORM_FIELD_VIEW_FLAGS_FIELDS = [
  "field_input_view", "field_display_view", "field_search_view",
  "field_email_view", "field_grid_view", "field_input_view_admin_only",
  "input_view_label", "display_view_label", "search_view_label",
  "email_view_label", "grid_view_label",
];
const FORM_FIELD_META_FIELDS = ["json_meta"];
const FORM_FIELD_READ_TOOLS = new Set(["listFormFields", "getFormField"]);

function applyFormFieldLean(body, includeFlags) {
  if (!body || body.status !== "success") return body;
  const include = {
    viewFlags: !!includeFlags.include_view_flags,
    meta: !!includeFlags.include_meta,
  };
  const allow = new Set(FORM_FIELD_ALWAYS_KEEP);
  if (include.viewFlags) for (const k of FORM_FIELD_VIEW_FLAGS_FIELDS) allow.add(k);
  if (include.meta) for (const k of FORM_FIELD_META_FIELDS) allow.add(k);
  const shapeRow = (row) => {
    if (!row || typeof row !== "object") return row;
    const out = {};
    for (const k of Object.keys(row)) if (allow.has(k)) out[k] = row[k];
    return out;
  };
  if (Array.isArray(body.message)) body.message = body.message.map(shapeRow);
  else if (body.message && typeof body.message === "object") body.message = shapeRow(body.message);
  return body;
}

// --- Menu lean shaper ------------------------------------------------------
// Mirrored byte-for-byte from Worker src/index.ts. Applies to listMenus /
// getMenu. Default keep-set covers identity + revision tracking; include_extras=1
// restores styling/target/rel/json_meta for admins editing menu appearance.

const MENU_LEAN_INCLUDE_FLAGS = ["include_extras"];
const MENU_ALWAYS_KEEP = [
  "menu_id", "menu_name", "menu_title", "revision_timestamp", "tablesExists", "has_default",
];
const MENU_READ_TOOLS = new Set(["listMenus", "getMenu"]);

function applyMenuLean(body, includeFlags) {
  if (!body || body.status !== "success") return body;
  const include = { extras: !!includeFlags.include_extras };
  const shapeRow = (row) => {
    if (!row || typeof row !== "object") return row;
    if (include.extras) return row;
    const out = {};
    const allow = new Set(MENU_ALWAYS_KEEP);
    for (const k of Object.keys(row)) if (allow.has(k)) out[k] = row[k];
    return out;
  };
  if (Array.isArray(body.message)) body.message = body.message.map(shapeRow);
  else if (body.message && typeof body.message === "object") body.message = shapeRow(body.message);
  return body;
}

// --- MenuItem lean shaper + empty-link filter -----------------------------
// Mirrored byte-for-byte from Worker src/index.ts. Default lean keep-set
// covers identity + link + ordering + nesting + visibility. Default filter
// drops rows with empty `menu_link` (infrastructure nodes — section headers,
// placeholders that can't be link targets). include_empty_links=1 restores
// them. include_extras=1 restores styling/target/rel/json_meta.

const MENU_ITEM_LEAN_INCLUDE_FLAGS = ["include_extras", "include_empty_links"];
const MENU_ITEM_ALWAYS_KEEP = [
  "menu_item_id", "menu_name", "menu_link", "menu_order", "menu_id",
  "master_id", "menu_display",
];
// An item is hidden from visitors by menu_display (0 hidden, 1 shown), as the admin's own hide box does;
// menu_active counts only on a menu. "1", "0", or null for a value that is neither shown nor hidden.
function menuItemShown(v) {
  if (v === true || v === 1) return "1";
  if (v === false || v === 0) return "0";
  const s = typeof v === "string" ? v.trim().toLowerCase() : "";
  if (["1", "true", "on", "yes"].includes(s)) return "1";
  if (["0", "false", "off", "no"].includes(s)) return "0";
  return null;
}
// createMenuItem / updateMenuItem: menu_display as "1" or "0"; menu_active, which an older client may still send, is
// sent as menu_display. { error } for a value that is neither (nothing is written), { note } when menu_active was taken.
function menuItemActiveToDisplay(name, args) {
  if ((name !== "createMenuItem" && name !== "updateMenuItem") || !args || typeof args !== "object") return null;
  const bad = (f, v) => ({ error: `${f} ${JSON.stringify(v)} is neither shown nor hidden, so nothing was written. A menu item takes menu_display: 1 shown, 0 hidden.` });
  const hasDisplay = args.menu_display !== undefined, hasActive = args.menu_active !== undefined;
  if (hasDisplay) { const d = menuItemShown(args.menu_display); if (d === null) return bad("menu_display", args.menu_display); args.menu_display = d; }
  if (!hasActive) return null;
  const v = args.menu_active;
  delete args.menu_active;
  if (hasDisplay) return { note: "menu_active is not used on a menu item and was not sent; menu_display decides whether visitors see it." };
  const a = menuItemShown(v);
  if (a === null) return bad("menu_active", v);
  args.menu_display = a;
  return { note: a === "0" ? "menu_active is not used on a menu item: sent as menu_display=0, so visitors no longer see it." : "menu_active is not used on a menu item: sent as menu_display=1, so visitors see it." };
}

const MENU_ITEM_READ_TOOLS = new Set(["listMenuItems", "getMenuItem"]);

// single=true for getMenuItem: the caller named the record, so it is returned with or
// without a link. A list also gets no_link (count and names of this page's rows with no link,
// shown or not) and a note when no menu_id filter was sent (args = the call's arguments).
function applyMenuItemLean(body, includeFlags, single, args) {
  if (!body || body.status !== "success") return body;
  const include = {
    extras: !!includeFlags.include_extras,
    emptyLinks: !!includeFlags.include_empty_links || !!single,
  };
  const allow = new Set(MENU_ITEM_ALWAYS_KEEP);
  const hasLink = (row) => {
    const link = row && row.menu_link;
    return typeof link === "string" && link.trim() !== "";
  };
  const shapeRow = (row) => {
    if (!row || typeof row !== "object") return row;
    // menu_active is not used on an item (visitors see it by menu_display): an item "hidden" with it is shown, so it is left out.
    if ("menu_active" in row) { row = Object.assign({}, row); delete row.menu_active; }
    if (include.extras) return row;
    const out = {};
    for (const k of Object.keys(row)) if (allow.has(k)) out[k] = row[k];
    return out;
  };
  if (Array.isArray(body.message) && single) {
    body.message = body.message.map(shapeRow);
  } else if (Array.isArray(body.message)) {
    const before = body.message.length;
    const noLink = body.message.filter((r) => r && typeof r === "object" && !hasLink(r)).map((r) => r.menu_name);
    let filtered = body.message;
    if (!include.emptyLinks) filtered = filtered.filter(hasLink);
    body.message = filtered.map(shapeRow);
    const removed = before - body.message.length;
    if (removed > 0 && body.total != null) {
      const t = Number(body.total);
      if (Number.isFinite(t)) body.total = String(Math.max(0, t - removed));
    }
    body.no_link = { count: noLink.length, names: noLink };
    if (body.next_page) body.no_link.note = "This page only: read every page for the whole menu.";
    if (!body.menu_from_name && ![].concat(args && args.property != null ? args.property : []).some((p) => /\bmenu_id\b/i.test(String(p)))) body.note = "Items of every menu on the site, not one menu. For one menu, filter property=menu_id.";
  } else if (body.message && typeof body.message === "object") {
    body.message = shapeRow(body.message);
  }
  return body;
}

// --- Multi-image post photos read lean -------------------------------------
// listMultiImagePostPhotos + getMultiImagePostPhoto return ~39 fields per
// row; default-strip the marketplace/product columns + admin plumbing.
// `include_marketplace=true` opt-in restores the marketplace columns for
// sites using photos as a shop catalog.
const PHOTO_LEAN_INCLUDE_FLAGS = ["include_marketplace"];
const PHOTO_LEAN_ALWAYS_KEEP = [
  "photo_id", "user_id", "group_id", "file", "file_main_full_url", "file_thumbnail_full_url",
  "original_image_url", "title", "order", "status", "revision_timestamp",
];
const PHOTO_MARKETPLACE_FIELDS = [
  "price", "manufacturer", "availability", "product_category",
  "product_type", "condition", "inv_id", "link", "additional_fields",
];
const PHOTO_READ_TOOLS = new Set(["listMultiImagePostPhotos", "getMultiImagePostPhoto"]);

function applyPhotoLean(body, includeFlags) {
  if (!body || body.status !== "success") return body;
  const include = { marketplace: !!includeFlags.include_marketplace };
  const allow = new Set(PHOTO_LEAN_ALWAYS_KEEP);
  if (include.marketplace) for (const k of PHOTO_MARKETPLACE_FIELDS) allow.add(k);
  const shapeRow = (row) => {
    if (!row || typeof row !== "object") return row;
    const out = {};
    for (const k of Object.keys(row)) if (allow.has(k)) out[k] = row[k];
    return out;
  };
  if (Array.isArray(body.message)) body.message = body.message.map(shapeRow);
  else if (body.message && typeof body.message === "object") body.message = shapeRow(body.message);
  return body;
}

// --- WRITE-RESPONSE LEAN-SHAPING -------------------------------------------
//
// BD's create/update endpoints echo the full updated/created record in the
// response body. That's the same fat shape as a fully-included read — on
// Users it's ~10KB, on populated Post Types ~30-150KB, on content-heavy
// WebPages ~10-30KB. Agents don't need any of that to confirm a write
// landed: primary key + identity fields are enough to say "done, updated
// Mike Matthews (user_id 165)" or "created page 'About Us' at /about-us".
//
// Write responses are ALWAYS lean — no include_* flags to opt into full
// shape. For full record post-write, agent calls the matching get* (where
// include flags DO work).
//
// Keep-set per write family (confirmed from live-data size probes):

const WRITE_KEEP_SETS = {
  // Users
  createUser: ["user_id","first_name","last_name","company","email","filename","active","status","subscription_id","profession_id"],
  updateUser: ["user_id","first_name","last_name","company","email","filename","active","status","subscription_id","profession_id","modtime"],

  // Single-image posts
  createSingleImagePost: ["post_id","post_title","post_filename","post_type","user_id","post_status","data_id","data_type","system_name","data_name","post_image","revision_timestamp"],
  updateSingleImagePost: ["post_id","post_title","post_filename","post_type","user_id","post_status","data_id","data_type","system_name","data_name","post_image","revision_timestamp"],

  // Multi-image posts
  createMultiImagePost: ["group_id","group_name","group_filename","user_id","group_status","data_id","data_type","system_name","data_name","revision_timestamp"],
  updateMultiImagePost: ["group_id","group_name","group_filename","user_id","group_status","data_id","data_type","system_name","data_name","revision_timestamp"],

  // Post types
  // Note: `createPostType` is NOT in the spec (post types are created via
  // the admin UI, not the API). Only update/delete are exposed.
  updatePostType: ["data_id","data_type","system_name","data_name","data_filename","form_name","revision_timestamp"],

  // Top categories
  createTopCategory: ["profession_id","name","filename","revision_timestamp"],
  updateTopCategory: ["profession_id","name","filename","revision_timestamp"],

  // Sub categories
  createSubCategory: ["service_id","name","filename","profession_id","master_id","revision_timestamp"],
  updateSubCategory: ["service_id","name","filename","profession_id","master_id","revision_timestamp"],

  // Web pages
  createWebPage: ["seo_id","seo_type","filename","nickname","title","h1","h2","date_updated","revision_timestamp"],
  updateWebPage: ["seo_id","seo_type","filename","nickname","title","h1","h2","date_updated","revision_timestamp"],

  // Widgets — full echo includes widget_data/widget_style/widget_javascript
  // which can be 200KB+ on large widgets (e.g. Admin - Froala Editor Scripts
  // is 204KB of widget_data alone). Strip the three heavy code fields and
  // echo only identity + classification + timestamps + shortcode.
  createWidget: ["widget_id","widget_name","widget_type","short_code","date_updated","revision_timestamp"],
  updateWidget: ["widget_id","widget_name","widget_type","short_code","date_updated","revision_timestamp"],
  createEmailTemplate: ["email_id","email_name","email_subject","email_type","category_id","notemplate","revision_timestamp"],
  updateEmailTemplate: ["email_id","email_name","email_subject","email_type","category_id","notemplate","revision_timestamp"],

  // Forms
  createForm: ["form_id","form_name","form_title","form_table","form_action_type","revision_timestamp"],
  updateForm: ["form_id","form_name","form_title","form_table","form_action_type","revision_timestamp"],

  // Form fields
  createFormField: ["field_id","form_name","field_name","field_text","field_type","field_order","field_required","revision_timestamp"],
  updateFormField: ["field_id","form_name","field_name","field_text","field_type","field_order","field_required","revision_timestamp"],

  // Menus + menu items
  createMenu: ["menu_id","menu_name","menu_title","revision_timestamp"],
  updateMenu: ["menu_id","menu_name","menu_title","revision_timestamp"],
  createMenuItem: ["menu_item_id","menu_id","menu_name","menu_link","menu_order","master_id","menu_title","menu_display","revision_timestamp"],
  updateMenuItem: ["menu_item_id","menu_id","menu_name","menu_link","menu_order","master_id","menu_title","menu_display","revision_timestamp"],

  // Redirects (BD does not return a timestamp on this resource)
  createRedirect: ["redirect_id","type","old_filename","new_filename"],
  updateRedirect: ["redirect_id","type","old_filename","new_filename"],

  // Membership plans (name, member dashboard header/footer, checkout sidebar and sign-up form)
  updateMembershipPlan: ["subscription_id","subscription_name","user_dashboard_header_widget","membership_dashboard_header_content","user_dashboard_footer_widget","membership_dashboard_footer_content","signup_sidebar","signup_promotion_widget","signup_form"],

  // Smart lists
  createSmartList: ["smart_list_id","smart_list_name","smart_list_type","smart_list_created"],
  updateSmartList: ["smart_list_id","smart_list_name","smart_list_type","smart_list_created"],

  // Leads
  createLead: ["lead_id","lead_name","lead_email","lead_phone","lead_message","lead_location","status","lead_price","top_id","sub_id","token","date_added","revision_timestamp"],
  updateLead: ["lead_id","lead_name","lead_email","lead_phone","lead_message","lead_location","status","lead_price","top_id","sub_id","token","date_added","revision_timestamp"],

  // Reviews — keep set is top-level only. Nested `user_schema` (full member
  // record) gets stripped
  // by omission.
  createReview: ["review_id","user_id","review_title","review_description","review_name","review_email","review_status","rating_overall","rating_service","rating_response","rating_expertise","rating_results","rating_language","recommend","review_added","review_updated","revision_timestamp"],
  updateReview: ["review_id","user_id","review_title","review_description","review_name","review_email","review_status","rating_overall","rating_service","rating_response","rating_expertise","rating_results","rating_language","recommend","review_added","review_updated","revision_timestamp"],

  // Multi-image post photos — return ~39 fields with ~16 null/empty
  // (product/marketplace columns, facebook_photo_id, photo_filename, etc.)
  // Keep set: identity + parent linkage + content + state. CDN URLs
  // derivable from `file` + site URL; agents needing them can call
  // getMultiImagePostPhoto.
  createMultiImagePostPhoto: ["photo_id","user_id","group_id","file","title","order","status","image_imported","revision_timestamp"],
  updateMultiImagePostPhoto: ["photo_id","user_id","group_id","file","title","order","status","image_imported","revision_timestamp"],
};

// Single source of truth: tool → the record field holding its public-facing slug.
// `the_public_url` is named un-BD-like to stay distinct from any current or future BD column.
const PUBLIC_URL_SLUG_FIELD = {
  createUser: "filename", updateUser: "filename", getUser: "filename",
  createWebPage: "filename", updateWebPage: "filename", getWebPage: "filename",
  createSingleImagePost: "post_filename", updateSingleImagePost: "post_filename", getSingleImagePost: "post_filename",
  createMultiImagePost: "group_filename", updateMultiImagePost: "group_filename", getMultiImagePost: "group_filename",
};

// Add `the_public_url` (= <domain>/<slug>) to the shaped record(s). Handles `{message:{}}` and `{message:[]}`.
// Requires a non-empty slug, so listings without a public page stay link-free.
function attachPublicUrl(body, toolName, domain) {
  const slugField = PUBLIC_URL_SLUG_FIELD[toolName];
  if (!slugField || !domain || !body || typeof body !== "object" || !body.message) return;
  const base = domain.replace(/\/+$/, "");
  const set = (row) => {
    if (row && typeof row === "object" && typeof row[slugField] === "string" && row[slugField] !== "") {
      row.the_public_url = base + "/" + String(row[slugField]).replace(/^\/+/, "");
    }
  };
  Array.isArray(body.message) ? body.message.forEach(set) : set(body.message);
}

// Ready image addresses on photo rows. A bare file name in `file` is served from a folder chosen by the photo's kind, so
// an address built from the name alone guesses the folder and can 404. Album photos carry the platform's own
// file_main_full_url / file_thumbnail_full_url (filled here when a list read came without them); a member's photos,
// logo and cover get file_full_url. The platform puts its folder in front of an empty or full-URL `file` too, which
// serves nothing, so those album rows carry no address. image_imported is not shown on reads: 0 is the normal value
// for an uploaded photo.
const MEMBER_PHOTO_FOLDER = { photo: "/pictures/profile/", logo: "/logos/profile/", cover_photo: "/covers/profile/" };
function attachPhotoUrls(body, toolName, domain) {
  if (!domain || !body || typeof body !== "object" || !body.message) return;
  const base = domain.replace(/\/+$/, "");
  const bare = (f) => typeof f === "string" && f !== "" && !/[\/\\]/.test(f);
  // A name goes into the address the way a browser reads it: a space, # or ? is escaped, an escape already there is kept.
  const inUrl = (f) => f.replace(/%(?![0-9a-f]{2})/gi, "%25").replace(/[ "'#()<>?]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());
  const album = (p) => {
    if (!p || typeof p !== "object") return;
    if (!bare(p.file)) { delete p.file_main_full_url; delete p.file_thumbnail_full_url; return; }
    const set = (field, dir) => {
      const sent = p[field];
      if (!sent) p[field] = base + dir + inUrl(p.file);
      else if (typeof sent === "string" && sent.endsWith("/" + p.file)) p[field] = sent.slice(0, -p.file.length) + inUrl(p.file);
    };
    set("file_main_full_url", "/photos/main/");
    set("file_thumbnail_full_url", "/photos/display/");
  };
  const member = (p) => {
    const dir = p && typeof p === "object" ? MEMBER_PHOTO_FOLDER[p.type] : undefined;
    if (dir && bare(p.file)) p.file_full_url = base + dir + inUrl(p.file);
  };
  for (const r of Array.isArray(body.message) ? body.message : [body.message]) {
    if (!r || typeof r !== "object") continue;
    if (PHOTO_READ_TOOLS.has(toolName)) album(r);
    if (Array.isArray(r.users_portfolio)) r.users_portfolio.forEach(album);
    if (Array.isArray(r.photos_schema)) r.photos_schema.forEach(member);
  }
}

// Apply ONLY to success responses. Errors pass through untouched so the
// agent sees the full BD error message.
//
// Known limitation: this shaper handles the two shapes BD actually returns
// on write success — `{status, data: {...record}}` and `{status, data: [row,
// row, ...]}`. It does NOT recurse into deeply nested shapes like
// `{status, message: {created: {...}}}`. If BD ever returns that, the keep
// filter would match zero fields at the top level and the shaper would
// return an empty object — agent would see a confusing "success but no
// fields" echo. Hasn't been observed in any write endpoint; revisit if it
// appears.
// Wrapper-internal names that must NEVER appear in a write response, even
// if they leak into sentKeys via force-injection (content_active) or other
// internal plumbing (_clear_fields directive).
const WRITE_LEAN_NEVER_KEEP = new Set(["_clear_fields", "content_active", "master_id", "updated_by", "hide_from_menu"]);

function applyWriteLean(toolName, body, sentKeys) {
  const keep = WRITE_KEEP_SETS[toolName];
  if (!keep) return body;
  if (!body || body.status !== "success") return body;

  // Agent-sent merge: any field the agent explicitly passed in the request
  // body survives the strip, even if not in the keep set. Self-correcting
  // safety net — if a keep set ever misses a real field, the agent's own
  // input still echoes back. Wrapper internals are excluded.
  const keepSet = new Set(keep);
  if (sentKeys) for (const k of sentKeys) if (!WRITE_LEAN_NEVER_KEEP.has(k)) keepSet.add(k);
  const shapeRow = (row) => {
    if (!row || typeof row !== "object") return row;
    const out = {};
    for (const k of keepSet) {
      if (k in row) out[k] = row[k];
    }
    return out;
  };

  // BD echoes the record as `message` — sometimes an object, sometimes a
  // single-row array. Both handled.
  if (Array.isArray(body.message)) {
    body.message = body.message.map(shapeRow);
  } else if (body.message && typeof body.message === "object") {
    body.message = shapeRow(body.message);
  }
  // Strings (e.g. "record was deleted") pass through unchanged.
  return body;
}

// Auto-refresh cache after cache-gated writes. BD's renderer + widget cache +
// post-type settings are cache-gated, so public surfaces don't reflect writes
// until `/website_settings/refreshCache` fires. Agents skip the post-step
// often, so we do it for them.
//
// Each refresh re-uploads cache files over FTP and counts toward the site's
// bandwidth, so refreshes are coalesced per site: writes in a burst share ONE
// refresh that fires AUTO_REFRESH_DEBOUNCE_MS after the last write (never later
// than AUTO_REFRESH_MAX_WAIT_MS after the first), and two refreshes never run at
// once. A scheduled refresh is reported as auto_cache_refresh: "scheduled" with no
// auto_cache_refreshed key; auto_cache_refreshed: false means a refresh that failed.
// BD_MCP_REFRESH_DEBOUNCE_MS=0 restores refresh-per-write (still serialised).
//
// A failed deferred refresh cannot reach a response already sent; it is logged to
// stderr and the agent can call refreshSiteCache.
const AUTO_REFRESH_DEBOUNCE_MS = (() => {
  const v = Number(process.env.BD_MCP_REFRESH_DEBOUNCE_MS);
  return Number.isFinite(v) && v >= 0 ? v : 15000;
})();
const AUTO_REFRESH_MAX_WAIT_MS = 60000;
const _refreshBursts = new Map();

async function refreshCacheNow(config, scope) {
  try {
    const body = scope ? { scope } : {};
    const result = await makeRequest(
      config,
      "POST",
      "/api/v2/website_settings/refreshCache",
      null,
      body
    );
    const respBody = result && result.body;
    if (respBody && typeof respBody === "object" && respBody.status === "success") {
      return { ok: true };
    }
    return { ok: false, message: (respBody && respBody.message) || `HTTP ${result && result.status}` };
  } catch (e) {
    return { ok: false, message: e && e.message ? String(e.message) : "network error" };
  }
}

// Runs the site's pending scopes as one refresh, after any refresh already in flight.
function runRefreshBurst(key, burst) {
  if (burst.timer) { clearTimeout(burst.timer); burst.timer = null; }
  const scopes = burst.full || burst.scopes.size === 0 ? "" : Array.from(burst.scopes).join(",");
  burst.scopes = new Set();
  burst.full = false;
  burst.firstAt = 0;
  const run = (burst.running || Promise.resolve()).then(() => refreshCacheNow(burst.config, scopes));
  burst.running = run;
  run.then((r) => {
    if (burst.running === run) burst.running = null;
    if (!r.ok) process.stderr.write(`brilliant-directories-mcp: auto cache refresh failed: ${r.message}\n`);
  });
  return run;
}

async function autoRefreshCache(config, scope) {
  const key = config.apiUrl;
  let burst = _refreshBursts.get(key);
  if (!burst) {
    burst = { config, scopes: new Set(), full: false, timer: null, firstAt: 0, running: null };
    _refreshBursts.set(key, burst);
  }
  burst.config = config;
  if (scope) burst.scopes.add(scope); else burst.full = true;
  if (AUTO_REFRESH_DEBOUNCE_MS === 0) return runRefreshBurst(key, burst);
  const now = Date.now();
  if (!burst.firstAt) burst.firstAt = now;
  if (burst.timer) clearTimeout(burst.timer);
  const wait = Math.min(AUTO_REFRESH_DEBOUNCE_MS, Math.max(0, burst.firstAt + AUTO_REFRESH_MAX_WAIT_MS - now));
  burst.timer = setTimeout(() => runRefreshBurst(key, burst), wait);
  return { ok: false, scheduled: true, message: `Refresh scheduled in about ${Math.ceil(wait / 1000)}s and shared with any further writes in this burst; the public site shows these writes after it runs. No call is needed.` };
}

// Runs a refresh that is still waiting, so a tool that reads the public site
// (renderWidget) sees every earlier write.
async function flushPendingRefresh(config) {
  const burst = _refreshBursts.get(config.apiUrl);
  if (burst && burst.timer) await runRefreshBurst(config.apiUrl, burst);
  else if (burst && burst.running) await burst.running;
}

// An explicit refreshSiteCache covers a waiting burst it includes (full, or the same single scope), so that burst is
// dropped rather than run as a second refresh; one it does not cover still runs first.
async function supersedePendingRefresh(config, scope) {
  const burst = _refreshBursts.get(config.apiUrl);
  if (burst && burst.timer && (!scope || (!burst.full && Array.from(burst.scopes).every((x) => x === scope)))) {
    clearTimeout(burst.timer);
    burst.timer = null;
    burst.scopes = new Set();
    burst.full = false;
    burst.firstAt = 0;
  }
  await flushPendingRefresh(config);
}

function annotateAutoRefresh(out, refresh) {
  if (refresh.scheduled) {
    out.auto_cache_refresh = "scheduled";
    out.auto_cache_refresh_note = refresh.message;
    return;
  }
  out.auto_cache_refreshed = refresh.ok;
  if (!refresh.ok) out.auto_cache_refresh_error = refresh.message;
}

// Tool -> refresh scope. "" means full refresh (no scope param); scopes are
// website_settings/refreshCache areas and merge across a burst.
const AUTO_REFRESH_SCOPE = {
  createWebPage: "web_pages",
  updateWebPage: "web_pages",
  createWidget: "data_widgets",
  updateWidget: "data_widgets",
  deleteWidget: "data_widgets",
  updatePostType: "",
  createMenu: "menus",
  updateMenu: "menus",
  deleteMenu: "menus",
  createMenuItem: "menus",
  updateMenuItem: "menus",
  deleteMenuItem: "menus",
};

// Native-column registry for inverse-routing parents. BD admins clone forms
// on these 5 tables and add custom fields freely; the wrapper partitions per
// call by case-sensitive lookup here — name matches → write to the parent
// table; name doesn't match → upsert to users_meta with database=<table>.
// Source of truth: bd-cursor-config/memory/product/_directory-schema.sql.
// Mirrored byte-for-byte in Worker src/index.ts.
const PARENT_TABLE_NATIVE_COLUMNS = {
  users_data: new Set([
    "user_id", "first_name", "last_name", "email", "company", "phone_number",
    "address1", "address2", "city", "zip_code", "state_code", "state_ln",
    "country_code", "country_ln", "website", "twitter", "youtube", "facebook",
    "linkedin", "blog", "quote", "experience", "affiliation", "awards",
    "about_me", "featured", "modtime", "subscription_id", "filename",
    "password", "active", "token", "ref_code", "signup_date", "cookie",
    "last_login", "position", "instagram", "credentials", "bitly",
    "profession_id", "facebook_id", "google_id", "verified", "pinterest",
    "nationwide", "cv", "work_experience", "rep_matters", "gmap",
    "listing_type", "lat", "lon", "no_geo", "user_consent", "search_description",
    "services", // passthrough write-param (BD expands CSV → rel_services links); native so it isn't EAV-diverted
    "profession_name", // same class as services: BD resolves/creates the top category from the name; EAV-diverting it orphaned the categories

  ]),
  data_posts: new Set([
    "post_id", "post_video", "post_title", "post_caption", "post_content",
    "post_category", "post_org_url", "post_filename", "post_image", "post_type",
    "data_type", "post_clicks", "post_price", "feed_id", "blog_id", "post_date",
    "post_tags", "post_status", "post_live_date", "post_author", "post_token",
    "post_updated", "post_featured", "post_image_saved", "twitter_post",
    "user_id", "service_id", "additional_fields", "post_expire_date",
    "post_start_date", "data_id", "lat", "lon", "revision_timestamp",
    "post_job", "recurring_type", "sticky_post", "post_location",
    "sticky_post_expiration_date", "country_sn", "state_sn", "revision_count",
    "image_imported", "original_image_url",
  ]),
  users_portfolio_groups: new Set([
    "group_id", "user_id", "group_name", "group_desc", "group_location",
    "group_date", "date_updated", "group_order", "group_token",
    "group_filename", "group_status", "structure_id", "facebook_id",
    "additional_fields", "group_type", "data_type", "data_id",
    "group_category", "revision_timestamp", "lat", "lon", "post_tags",
    "property_status", "property_type", "property_price", "property_beds",
    "property_baths", "property_sqr_foot", "sticky_post", "post_location",
    "sticky_post_expiration_date", "country_sn", "state_sn", "revision_count",
  ]),
  leads: new Set([
    "lead_id", "lead_name", "lead_email", "lead_phone", "token", "date_added",
    "status", "lead_price", "lead_more", "lead_notes", "revision_timestamp",
    "lead_message", "top_id", "sub_id", "lat", "lng", "swlat", "swlng",
    "nelat", "nelng", "location_type", "lead_location", "utoken", "country_sn",
    "adm_lvl_1_sn", "flow_source", "formname", "contact_type",
    "additional_replies", "url_from", "date", "origin_ip", "user_consent",
  ]),
  users_reviews: new Set([
    "review_id", "user_id", "review_title", "review_description",
    "review_worked", "service_id", "review_name", "review_email", "review_zip",
    "review_status", "review_added", "review_approved", "ip", "cookie",
    "httpr", "member_id", "review_token", "review_updated", "rating_overall",
    "rating_service", "rating_response", "rating_expertise", "rating_results",
    "spoken_language", "gender", "rating_language", "recommend",
    "review_company", "revision_timestamp", "formname", "user_consent",
  ]),
};

// Non-native names that must bypass inverse-route EAV partitioning and
// forward to BD's controller as body params. Mix of wrapper-internal
// directives (`_clear_fields`, `credit_action`, etc.) and BD controller-
// intercept fields (`post_promo` back-fills `post_price` on data_posts;
// `auto_geocode` / `auto_image_import` trigger BD-side handlers;
// `profile_photo` / `logo` / `cover_photo` are the image URLs `auto_image_import` consumes).
// Mirrored byte-for-byte in Worker src/index.ts.
const WRAPPER_INTERACTION_FIELDS = new Set([
  "_clear_fields",
  "credit_action", "credit_amount",
  "images_action",
  "member_tag_action", "member_tags",
  "create_new_categories", "delete_categories",
  "send_email_notifications",
  "auto_geocode", "auto_image_import",
  "post_image",
  "profile_photo", "logo", "cover_photo",
  "subscription_schema", "profession_schema", "photos_schema",
  "tags", "services_schema", "user_clicks_schema",
  "post_promo",
  "auto_match", "users_to_match", "send_lead_email_notification",
  "top_category_name", "sub_category_name", "sub_sub_category_name", "sub_sub_id",
]);

// EAV split-storage routing (mirror of Worker's EAV_ROUTES). Two routing
// modes: legacy "allowlist" (default — enumerated eavFields go EAV, all
// others go to the parent) and "inverse" (default — non-column names go
// EAV via case-sensitive lookup against PARENT_TABLE_NATIVE_COLUMNS).
// Allowlist routes (list_seo hero bundle, single-image-post event times)
// remain narrow by design. Inverse routes cover member/post/lead/review
// surfaces where admins clone forms and add custom fields per site —
// neither the spec nor a hardcoded whitelist could enumerate them.
// Only the legacy entries' eavFields reach the allowlist branch, so typo'd
// keys there can't pollute users_meta (they flow to the parent and BD drops
// them). Inverse entries trust the native-column registry as authoritative.
const EAV_ROUTES = {
  updateWebPage: {
    eavDatabase: "list_seo",
    parentPK: "seo_id",
    eavFields: new Set([
      "hero_section_content", "hero_image",
      "hero_link_url", "hero_link_text", "hero_link_color", "hero_link_size", "hero_link_target_blank",
      "hero_content_font_size", "hero_content_font_color",
      "hero_content_overlay_opacity", "hero_content_overlay_color",
      "hero_column_width", "hero_alignment",
      "hero_top_padding", "hero_bottom_padding",
      "hero_background_image_size",
      "hero_hide_banner_ad",
      "h1_font_size", "h2_font_size",
      "h1_font_weight", "h2_font_weight",
      "h1_font_color", "h2_font_color",
      "linked_post_type", "linked_post_category",
      "disable_css_stylesheets",
    ]),
  },
  // Event-flavored single-image posts store the human-readable time-of-day
  // alongside post_start_date/post_expire_date as separate users_meta rows
  // (database=data_posts, key=start_time/end_time, value like "7:30 AM").
  // BD's data_posts/create controller writes these natively when we pass them
  // as body params; data_posts/update silently drops them so we EAV-upsert
  // after the parent update. Values are wrapper-derived from the 14-digit
  // date fields — agent never passes start_time/end_time directly.
  updateSingleImagePost: {
    eavDatabase: "data_posts",
    parentPK: "post_id",
    eavFields: new Set(["start_time", "end_time"]),
    routingMode: "inverse",
    parentTable: "data_posts",
  },
  // Inverse-routing parents: any field name not in the parent table's native
  // column registry auto-routes to users_meta with database=<table>. Closes
  // the wrapper's silent-drop gap on admin-added custom fields. eavFields
  // overlays are unused here — the registry is the source of truth.
  createSingleImagePost: {
    eavDatabase: "data_posts",
    parentPK: "post_id",
    routingMode: "inverse",
    parentTable: "data_posts",
  },
  createMultiImagePost: {
    eavDatabase: "users_portfolio_groups",
    parentPK: "group_id",
    routingMode: "inverse",
    parentTable: "users_portfolio_groups",
  },
  updateMultiImagePost: {
    eavDatabase: "users_portfolio_groups",
    parentPK: "group_id",
    routingMode: "inverse",
    parentTable: "users_portfolio_groups",
  },
  createUser: {
    eavDatabase: "users_data",
    parentPK: "user_id",
    routingMode: "inverse",
    parentTable: "users_data",
  },
  updateUser: {
    eavDatabase: "users_data",
    parentPK: "user_id",
    routingMode: "inverse",
    parentTable: "users_data",
  },
  createLead: {
    eavDatabase: "leads",
    parentPK: "lead_id",
    routingMode: "inverse",
    parentTable: "leads",
  },
  updateLead: {
    eavDatabase: "leads",
    parentPK: "lead_id",
    routingMode: "inverse",
    parentTable: "leads",
  },
  createReview: {
    eavDatabase: "users_reviews",
    parentPK: "review_id",
    routingMode: "inverse",
    parentTable: "users_reviews",
  },
  updateReview: {
    eavDatabase: "users_reviews",
    parentPK: "review_id",
    routingMode: "inverse",
    parentTable: "users_reviews",
  },
};

// Derive the BD time-of-day dropdown value from a 14-digit YYYYMMDDHHmmss
// string. Used to auto-synthesize start_time and end_time on event-post
// create/update so the agent never has to think about the dual-storage of
// date+time. Returns null on malformed input.
// A 000000 time-of-day (the no-official-time sentinel) derives "N/A" —
// the BD event form's own default option — instead of a fabricated 12:00 AM.
// BD's dropdown only offers quarter-hour options, so minutes round to the
// nearest 15 (23:53+ clamps to 23:45); option values are "H:MM AM/PM" on
// 12-hour sites and zero-padded "HH:MM" when the site's
// calendar_24hour_format is "24h" — an off-format value silently resets the
// form's dropdown to default on every admin edit.
function derivePostEventTime(date14, is24h) {
  if (typeof date14 !== "string" || !/^\d{14}$/.test(date14)) return null;
  if (date14.substring(8) === "000000") return "N/A";
  let hh = parseInt(date14.substring(8, 10), 10);
  const rawMm = parseInt(date14.substring(10, 12), 10);
  if (isNaN(hh) || hh < 0 || hh > 23 || isNaN(rawMm) || rawMm > 59) return null;
  let mm = Math.round(rawMm / 15) * 15;
  if (mm === 60) { mm = 0; hh += 1; }
  if (hh === 24) { hh = 23; mm = 45; }
  const mmStr = String(mm).padStart(2, "0");
  if (is24h) return `${String(hh).padStart(2, "0")}:${mmStr}`;
  const period = hh >= 12 ? "PM" : "AM";
  const h12 = hh === 0 ? 12 : hh > 12 ? hh - 12 : hh;
  return `${h12}:${mmStr} ${period}`;
}

// Fields refused on `_clear_fields`. Three categories:
//   1. Wrapper-managed (auto-injected timestamps + unconditional overwrites) —
//      clearing them violates wrapper invariants.
//   2. Primary keys — clearing a PK corrupts row identity. Listed across every
//      BD resource so a typo on the wrong tool still trips the guard.
//   3. Security-sensitive — clearing `password` locks the user out (or worse
//      if BD treats an empty value specially).
// Mirrored byte-for-byte in Worker src/index.ts.
const WRAPPER_RESERVED_FIELDS = new Set([
  // wrapper-managed
  "revision_timestamp", "date_updated", "date_added",
  "review_added", "review_updated",
  "lead_matched", "lead_updated",
  "modtime",
  "content_active", "master_id",
  "status",
  // primary keys
  "seo_id", "form_id", "field_id", "user_id", "meta_id",
  "lead_id", "lead_match_id", "review_id", "click_id",
  "tag_id", "tag_group_id", "tag_type_id", "tag_rel_id",
  "widget_id", "email_template_id", "subscription_id",
  "menu_id", "menu_item_id", "unsubscribe_id",
  "smart_list_id", "redirect_id", "data_type_id",
  "data_id", "top_id", "sub_id", "link_id",
  "photo_id", "multi_post_id", "single_post_id", "multi_photo_id",
  // security-sensitive
  "password",
]);

function splitEavParams(operation, params) {
  const route = EAV_ROUTES[operation];
  if (!route) return { direct: params, eav: {}, route: null };
  const direct = {};
  const eav = {};
  // Inverse-mode routes consult PARENT_TABLE_NATIVE_COLUMNS for the per-call
  // partition: native column → direct (parent table write); anything else →
  // users_meta upsert. Wrapper-injected interaction fields always pass through
  // to existing handlers. The eavFields Set, when present on an inverse route,
  // acts as an explicit "always-EAV" overlay (used today only for
  // updateSingleImagePost's start_time/end_time derivation).
  //
  // Case-sensitive equality is intentional: BD's parent-table controllers are
  // themselves case-sensitive on column names, so a case-variant ("Awards" vs
  // native "awards") would route to users_meta server-side even if the wrapper
  // tried to canonicalize. Matching BD's own behavior keeps the eav_results
  // receipt honest — when the wrapper says "created" or "updated" with a key,
  // that's the exact key BD landed in users_meta.
  const inverse = route.routingMode === "inverse";
  const nativeSet = inverse ? PARENT_TABLE_NATIVE_COLUMNS[route.parentTable] : null;
  for (const [k, v] of Object.entries(params || {})) {
    let isEav;
    if (inverse) {
      if (route.eavFields && route.eavFields.has(k)) {
        isEav = true;
      } else if (WRAPPER_INTERACTION_FIELDS.has(k)) {
        isEav = false;
      } else {
        isEav = !(nativeSet && nativeSet.has(k));
      }
    } else {
      isEav = route.eavFields.has(k);
    }
    if (isEav) eav[k] = v;
    else direct[k] = v;
  }
  return { direct, eav, route };
}

async function writeEavFields(config, route, parentId, eavParams) {
  const results = [];
  for (const [key, value] of Object.entries(eavParams)) {
    let metaId = null;
    let existingValue = null;
    try {
      // Compound-filter lookup: bind key + database + database_id server-side
      // via BD's property[]/property_value[] array syntax. A naive single-prop
      // filter on `key` would return the first 100 rows site-wide for that
      // key name, then we'd filter in-memory — for popular custom-field names
      // shared across many parents, the row we want may not be in those 100,
      // producing a false "not found" and a duplicate createUserMeta on the
      // next branch. Compound binding makes the lookup definitive.
      const listResult = await makeRequest(
        config,
        "GET",
        "/api/v2/users_meta/get",
        {
          "property[]": ["key", "database", "database_id"],
          "property_value[]": [key, route.eavDatabase, String(parentId)],
          "property_operator[]": ["=", "=", "="],
          limit: 5,
        },
        null
      );
      const listBody = listResult && listResult.body;
      const rows = listBody && Array.isArray(listBody.message) ? listBody.message : [];
      if (rows.length > 0 && rows[0] && rows[0].meta_id) {
        metaId = rows[0].meta_id;
        existingValue = rows[0].value !== undefined ? String(rows[0].value) : null;
      }
    } catch {
      results.push({ key, action: "updated", status: "error", message: "EAV lookup failed" });
      continue;
    }
    if (!metaId) {
      try {
        const createResult = await makeRequest(
          config,
          "POST",
          "/api/v2/users_meta/create",
          null,
          { database: route.eavDatabase, database_id: parentId, key, value: String(value) }
        );
        const ok = createResult && createResult.status >= 200 && createResult.status < 300;
        results.push({ key, action: "created", status: ok ? "success" : "error", http: createResult && createResult.status });
      } catch {
        results.push({ key, action: "created", status: "error", message: "EAV create failed" });
      }
      continue;
    }
    // Empty-string update detection: BD's users_meta/update endpoint silently
    // ignores empty `value` params (URL-encoded `value=` arrives but BD
    // treats it as "no change to value" rather than "set to empty"). If we
    // sent the update naively, the response would lie — saying "updated" for
    // a no-op. Detect upfront and report honestly. To actually reset to
    // BD's default (which IS empty for these fields), use deleteUserMeta
    // to remove the row entirely.
    const targetValue = String(value);
    if (targetValue === "" && existingValue !== null && existingValue !== "") {
      results.push({
        key,
        action: "no_change",
        status: "success",
        message: `BD silently no-ops empty-string updates on users_meta — existing value "${existingValue}" preserved. To reset to default, use deleteUserMeta on this meta_id.`,
        meta_id: metaId,
      });
      continue;
    }
    try {
      const updateResult = await makeRequest(
        config,
        "PUT",
        "/api/v2/users_meta/update",
        null,
        { meta_id: metaId, value: targetValue, database: route.eavDatabase, database_id: parentId }
      );
      const ok = updateResult && updateResult.status >= 200 && updateResult.status < 300;
      results.push({ key, action: "updated", status: ok ? "success" : "error", http: updateResult && updateResult.status });
    } catch {
      results.push({ key, action: "updated", status: "error", message: "EAV update failed" });
    }
  }
  return results;
}

// ---------------------------------------------------------------------------
// Agent-scaffolding sanitizer
// ---------------------------------------------------------------------------
//
// Content fields (HTML / CSS / JS / PHP) are cache-gated and stored verbatim
// by BD. Agents occasionally leak reasoning scaffolding into values — CDATA
// wrappers, function-call markup, whole-value entity-escapes — and BD then
// renders that leakage as literal visible text on the live site, breaking
// layouts (page-wide for content_css, site-wide for widget_style).
//
// Belt + suspenders:
//   - Docs rule tells agents never to emit these tokens in content fields
//   - This sanitizer strips them server-side before forwarding to BD
//
// Scope: only the enumerated SCAFFOLDING_SENSITIVE_FIELDS Set. Strips ANY
// occurrence (not just outer wrappers) because these tokens have no legitimate
// place in BD content and the rule is absolute. Entity-escape unwraps only
// when the WHOLE value is entity-escaped (no real `<` or `>` present) — to
// avoid eating entities inside otherwise-valid markup.

const SCAFFOLDING_SENSITIVE_FIELDS = new Set([
  // WebPage body + assets
  "content", "content_css", "content_head", "content_footer_html", "hero_section_content",
  // Widget body + assets
  "widget_data", "widget_style", "widget_javascript",
  // PostType code templates — single source of truth via POST_TYPE_CODE_BUNDLE
  ...POST_TYPE_CODE_BUNDLE,
  // User long-form HTML
  "about_me",
  // Post body fields
  "post_content", "post_caption", "group_desc",
]);

// Patterns to strip (substring matches — aggressive, any occurrence).
// Ordered with closers first so stripping opener doesn't leave orphan closer.
const SCAFFOLDING_TOKENS = [
  "<![CDATA[",
  "]]>",
  "</function_calls>",
  "<function_calls>",
  "</invoke>",
  "</parameter>",
];
// Tag patterns that carry attributes (e.g. `<parameter name="content">`, `<invoke name="tool">`):
const SCAFFOLDING_TAG_REGEX = /<(?:parameter|invoke)\b[^>]*>/gi;

function stripAgentScaffolding(value) {
  if (typeof value !== "string" || value.length === 0) return value;
  let v = value;
  // Remove literal tokens anywhere.
  for (const tok of SCAFFOLDING_TOKENS) {
    if (v.includes(tok)) v = v.split(tok).join("");
  }
  // Remove opening <parameter ...> / <invoke ...> tags with any attributes.
  v = v.replace(SCAFFOLDING_TAG_REGEX, "");
  // Whole-value entity-escaped HTML: if value contains escaped angle brackets
  // but NO real ones, unescape. Only the whole-value case — leaves inline
  // entity-escapes in otherwise-valid markup untouched.
  if (/&lt;|&gt;/.test(v) && !/[<>]/.test(v)) {
    v = v
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&amp;/g, "&")
      .replace(/&quot;/g, '"')
      .replace(/&#39;|&apos;/g, "'");
  }
  // Broken link-target attribute: `target="blank"` is invalid (breaks new-tab
  // behavior); the valid value is `_blank`. Fix the missing underscore, both
  // quote styles. Correct `target="_blank"` never matches (has the underscore);
  // the `(?<![-\w])` guard leaves `data-target` and similar attributes alone.
  v = v.replace(/(?<![-\w])target=(["'])blank\1/gi, "target=$1_blank$1");
  return v;
}

function sanitizeScaffoldingInArgs(args) {
  if (!args || typeof args !== "object") return args;
  for (const k of Object.keys(args)) {
    if (SCAFFOLDING_SENSITIVE_FIELDS.has(k)) {
      args[k] = stripAgentScaffolding(args[k]);
    }
  }
  return args;
}

// Widget wrapper-tag failsafe — widget_style ONLY.
// Agents occasionally paste a CSS block wrapped in `<style>...</style>` into
// widget_style. BD stores wrappers literally and the renderer then emits
// `<style><style>...</style></style>`, breaking layout. Field description
// already says "no <style> wrapper"; this is the runtime belt.
//
// widget_javascript is DELIBERATELY NOT stripped — BD's renderer requires
// `<script>...</script>` wrapping in widget_javascript for the JS to execute.
// Stripping it would silently break every widget.
//
// widget_data is also untouched — HTML legitimately contains <style>/<script>
// inline.
//
// Surgical: strip ONE outer wrapper only, and only when the value starts with
// `<style>` (whitespace allowed) and ends with the matching `</style>`. Inner
// CSS is preserved byte-for-byte.
//
// Mirrored byte-for-byte in Worker `src/index.ts`. Keep both in sync.
const WIDGET_STYLE_WRAPPER_REGEX = /^\s*<style\b[^>]*>([\s\S]*?)<\/style>\s*$/i;
function stripWidgetWrapperTagsInArgs(args) {
  if (!args || typeof args !== "object") return args;
  const styleVal = args.widget_style;
  if (typeof styleVal === "string") {
    const m = styleVal.match(WIDGET_STYLE_WRAPPER_REGEX);
    if (m) args.widget_style = m[1];
  }
  return args;
}

// Image-URL sanitizer — strips `?query` suffixes before forwarding to BD.
// BD's auto_image_import bakes any `?query` into the stored filename → the
// imported file 404s at CDN. Field descriptions say "bare URL only" but
// agents drift; this is the runtime belt (docs are the suspenders). Also
// trims whitespace in CSV lists (multi-image albums) — BD doesn't trim,
// stray spaces silently fail imports.
//
// SCOPED — do not add fields that aren't in BD's auto_image_import / form-urlencoded
// image-write pipeline. The set below is every field we've confirmed BD processes
// that way and where a query string either bakes into a filename or gets truncated
// by urlencoded parsing. Don't add: `facebook_image` (OG/social — hotlinked by FB
// crawlers, query strings are legitimate for CDN variants), inline image URLs in
// `post_content`/`group_desc` body HTML (Froala stores verbatim; `?w=700` retina
// variants are INTENTIONAL on body images), or any non-URL string field. If BD
// adds a new imported-image field, verify its pipeline behavior with a live test
// before adding it here — over-sanitizing a hotlinked field silently breaks
// retina sharpness on customer content.
//
// Mirrored byte-for-byte in Worker's `src/index.ts`. Keep in sync.
const IMAGE_SINGLE_URL_FIELDS = new Set([
  "post_image",          // single-image posts only; multi handled below
  "hero_image",
  "cover_photo",
  "logo",
  "profile_photo",
  "original_image_url",
]);
const IMAGE_CSV_URL_TOOLS = new Set(["createMultiImagePost", "updateMultiImagePost"]);

// Rich-text body fields where Froala emits <img> tags with fr-dib + fr-fil/fr-fir
// classes. BD's frontend expects `img-rounded` on these images for the corner-
// rounding the rest of the site uses; missing it leaves a single unrounded image
// that visibly breaks the page's visual consistency.
//
// FAILSAFE — the canonical Froala image pattern in the corpus already includes
// `img-rounded` (mcp-instructions.md: `class="fr-dib fr-fil img-rounded"`). This
// auto-add exists for agents pasting raw Froala HTML or migrating content that
// missed the class. Silent on purpose — match-the-platform plumbing, not agent-
// decision territory; do NOT surface as a response echo.
const RICH_TEXT_BODY_FIELDS = new Set(["post_content", "group_desc", "content"]);
function ensureImgRoundedClass(html) {
  if (typeof html !== "string" || !html.includes("<img")) return html;
  // Match <img ...class="...fr-..."...> — only target Froala-style images
  // (those carrying any `fr-*` class). Plain <img> from external paste stays
  // untouched so we don't trample customer markup.
  return html.replace(/<img\b([^>]*?)\bclass\s*=\s*(["'])([^"']*)\2([^>]*)>/gi,
    (match, pre, quote, classes, post) => {
      if (!/\bfr-/.test(classes)) return match; // not Froala-style
      if (/\bimg-rounded\b/.test(classes)) return match; // already present
      const newClasses = (classes + " img-rounded").trim();
      return `<img${pre}class=${quote}${newClasses}${quote}${post}>`;
    });
}
function applyImgRoundedToBodyFields(args) {
  if (!args || typeof args !== "object") return;
  for (const field of RICH_TEXT_BODY_FIELDS) {
    const v = args[field];
    if (typeof v === "string" && v.includes("<img")) {
      const cleaned = ensureImgRoundedClass(v);
      if (cleaned !== v) args[field] = cleaned;
    }
  }
}

function sanitizeSingleImageUrl(url) { return url.trim().split("?")[0]; }
function sanitizeImageUrlsInArgs(toolName, args) {
  if (!args || typeof args !== "object") return;
  // Multi-image post_image is CSV — split, strip each, rejoin.
  if (IMAGE_CSV_URL_TOOLS.has(toolName) && typeof args.post_image === "string") {
    const orig = args.post_image;
    const cleaned = orig.split(",").map(sanitizeSingleImageUrl).filter(Boolean).join(",");
    if (cleaned !== orig) {
      console.error(`[sanitize] ${toolName}: stripped query-string or whitespace from post_image CSV`);
      args.post_image = cleaned;
    }
    return;
  }
  // Everything else: single-URL fields.
  for (const field of IMAGE_SINGLE_URL_FIELDS) {
    const v = args[field];
    if (typeof v === "string" && v.includes("?")) {
      const cleaned = sanitizeSingleImageUrl(v);
      if (cleaned !== v) {
        console.error(`[sanitize] ${toolName}: stripped query-string from ${field}`);
        args[field] = cleaned;
      }
    }
  }
}

// Path-param ID validator — BD's REST API has a SQL-routing bug where any
// /resource/get/{id} call with id<=0 (negative or zero) ignores the filter
// and returns the ENTIRE table. Confirmed live against `/api/v2/list_seo/get/-1`
// and `/api/v2/list_seo/get/0` (each returns all 25 webpages on a fresh site,
// 340KB+ payload). Same risk profile likely affects every numeric-PK GET
// endpoint (34 of them). Reject non-positive integers in path-param position
// before forwarding to BD. Defense-in-depth — also catches typos like
// `seo_id=null` / `seo_id=""` / `seo_id="abc"` that would stringify weirdly
// into the URL. Path-param keys treated as numeric IDs: anything ending in
// `_id` or the bare `id` token. Structural rule = covers current + future
// endpoints automatically. Mirrored in Worker's `src/index.ts`.
function validatePathParamIds(toolPath, args) {
  if (!args || typeof args !== "object") return null;
  const matches = toolPath.match(/\{([^}]+)\}/g) || [];
  for (const tok of matches) {
    const key = tok.slice(1, -1);
    if (!(key.endsWith("_id") || key === "id")) continue;
    if (!(key in args)) continue;
    const v = args[key];
    if (v === null || v === undefined || v === "") {
      return `${key} is required for this operation. Got empty value.`;
    }
    const n = Number(v);
    if (!Number.isFinite(n) || !Number.isInteger(n) || n < 1) {
      return `${key} must be a positive whole integer (>=1, no decimals). Got: ${JSON.stringify(v)}. Negative IDs, 0, and decimals all trigger BD's table-dump bug — wrapper rejects to prevent data leak.`;
    }
  }
  return null;
}

// Hero/h1/h2 enum guard — every enum-typed field on createWebPage /
// updateWebPage that BD persists verbatim to users_meta and renders into CSS
// classes or template logic. BD does NOT validate any of these server-side.
// An invalid value (e.g. hero_alignment="flex-start", h1_font_weight="bold",
// hero_column_width="13") gets stored as-is and breaks rendering. The
// validator rejects anything outside the declared set BEFORE forwarding to
// BD — reject-don't-coerce: silent coercion to defaults masks the agent's
// real intent and produces false-success responses. Discrete-range fields
// (paddings, font sizes) source-of-truth: BD admin form `<select>` options.
// Mirrored in Worker's `src/index.ts`.
const HERO_PADDING_STEPS = Array.from({ length: 21 }, (_, i) => String(i * 10)); // 0..200 step 10
const H1_FONT_SIZE_STEPS = Array.from({ length: 51 }, (_, i) => String(30 + i)); // 30..80 step 1
const H2_FONT_SIZE_STEPS = Array.from({ length: 41 }, (_, i) => String(20 + i)); // 20..60 step 1
const HERO_CONTENT_FONT_SIZE_STEPS = Array.from({ length: 21 }, (_, i) => String(10 + i)); // 10..30 step 1
const HERO_ENUM_FIELDS = {
  enable_hero_section: ["0", "1", "2"],
  hero_link_color: ["primary", "info", "success", "warning", "danger", "default", "secondary"],
  hero_link_size: ["", "btn-lg", "btn-xl"],
  hero_link_target_blank: ["0", "1"],
  hero_alignment: ["left", "center", "right"],
  hero_column_width: ["3", "4", "5", "6", "7", "8", "9", "10", "11", "12"],
  hero_background_image_size: ["mobile-ready", "standard"],
  hero_hide_banner_ad: ["0", "1"],
  hero_content_overlay_opacity: ["0.0", "0.1", "0.2", "0.3", "0.4", "0.5", "0.6", "0.7", "0.8", "0.9", "1"],
  hero_top_padding: HERO_PADDING_STEPS,
  hero_bottom_padding: HERO_PADDING_STEPS,
  h1_font_size: H1_FONT_SIZE_STEPS,
  h2_font_size: H2_FONT_SIZE_STEPS,
  hero_content_font_size: HERO_CONTENT_FONT_SIZE_STEPS,
  h1_font_weight: ["300", "400", "600", "800"],
  h2_font_weight: ["300", "400", "600", "800"],
};
const HERO_ENUM_TOOLS = new Set(["createWebPage", "updateWebPage"]);

// seo_type runtime enum guard. Spec declares the enum on createWebPage /
// updateWebPage but jsonSchemaToZodShape drops enum constraints on string
// properties, so Zod only catches `undefined`. Empty string, literal "null",
// and arbitrary off-enum garbage all pass through and BD stores them verbatim
// — the page is created but routes to a 404 because BD's public renderer
// keys off seo_type. Runtime guard rejects with the documented enum + the
// "use 'content' for generic pages" guidance from the field description.
const SEO_TYPE_ENUM = ["content", "data_category", "profile_search_results", "custom_widget_page", "password_retrieval_page", "unsubscribed"];
function validateSeoTypeInArgs(toolName, args) {
  if (toolName !== "createWebPage" && toolName !== "updateWebPage") return null;
  if (!args || typeof args !== "object") return null;
  const has = Object.prototype.hasOwnProperty.call(args, "seo_type");
  const v = has ? args.seo_type : undefined;
  // createWebPage: seo_type is required. Reject omitted/undefined/empty/null
  // directly here — do NOT rely on Zod's Required check (some client schemas
  // strip undefined fields before Zod sees them, letting the omission slip
  // through and BD store null → public 404).
  // updateWebPage: PATCH semantics. Omitting seo_type means "leave unchanged"
  // and is valid. But if the agent SENT seo_type with empty/null/off-enum,
  // reject (same failure mode as create).
  if (toolName === "createWebPage" && (!has || v === undefined || v === null || v === "" || v === "null")) {
    return `seo_type is required. Must be one of: ${SEO_TYPE_ENUM.map((x) => `"${x}"`).join(", ")}. For landing/static/about/contact/generic pages, use "content".`;
  }
  if (!has) return null; // updateWebPage with omitted seo_type — no-op
  if (v === null || v === "" || v === "null") {
    return `seo_type cannot be empty or null. Must be one of: ${SEO_TYPE_ENUM.map((x) => `"${x}"`).join(", ")}. For landing/static/about/contact/generic pages, use "content".`;
  }
  const s = String(v);
  if (!SEO_TYPE_ENUM.includes(s)) {
    return `seo_type="${s}" is not a valid value. Must be one of: ${SEO_TYPE_ENUM.map((x) => `"${x}"`).join(", ")}. For landing/static/about/contact/generic pages, use "content".`;
  }
  return null;
}

// Reject-don't-coerce on hero enums. Silent coercion (e.g. `#ffffff` →
// `"primary"`, numeric → `"btn-lg"`) is a false-success failure mode: the
// validator passes because the value was already coerced, agent gets
// status:success, their actual intent is discarded. Reject loudly so the
// agent gets a clear actionable error instead of a silent change.
function validateHeroEnumsInArgs(toolName, args) {
  if (!HERO_ENUM_TOOLS.has(toolName) || !args || typeof args !== "object") return null;
  for (const [field, allowed] of Object.entries(HERO_ENUM_FIELDS)) {
    const v = args[field];
    if (v === undefined || v === null) continue;
    // Empty strings are allowed only when "" is in the field's enum
    // (e.g. hero_link_size: "" means "Normal" size). Otherwise treat
    // empty as an invalid value — reject like any other bad input
    // rather than silently slipping through (which would produce a
    // false-success where the agent's empty input "succeeds" but no
    // change is written).
    const s = String(v);
    if (!allowed.includes(s)) {
      return `${field} must be one of: ${allowed.map((x) => `"${x}"`).join(", ")} (you sent: "${s}"). Invalid values are persisted verbatim — BD does not validate server-side, so the value renders as a broken CSS class or breaks the hero layout.`;
    }
  }
  return null;
}

// The home page record (seo_type "home"). The homepage never renders its h1, h2 or hero fields: the
// homepage hero, titles and sections are design settings. Mirrored in Worker src/index.ts.
const HOME_UNUSED_FIELD = /^(h1|h2|enable_hero_section|hero_.*|h1_font_.*|h2_font_.*)$/;
const HOME_SETTING_FOR = { h1: "custom_130", h2: "custom_131", hero_image: "custom_76" };
const HOME_DESIGN_NOTE = "The homepage's visible content is built from Design Settings, not this WebPage: hero title `custom_130`, hero subtitle `custom_131`, sections and their order = homepage row settings; change them with updateDesignSettings. updateWebPage on the home WebPage changes only the SEO title / meta description / keywords, social share tags, page HEAD / footer JS and `content`. The homepage never displays the home WebPage's `h1`, `h2` or `hero_*` fields.";

function isHomeRecord(row) {
  return !!row && typeof row === "object" && String(row.seo_type) === "home";
}

// updateWebPage on the home record with any field the homepage does not show: the refusal text, or null.
// For h1/h2 the text gives the one updateDesignSettings call that does what was asked.
function homeRecordRefusal(toolName, args, currentRecord) {
  if (toolName !== "updateWebPage" || !isHomeRecord(currentRecord) || !args || typeof args !== "object") return null;
  const unused = Object.keys(args).filter((k) => args[k] !== undefined && HOME_UNUSED_FIELD.test(k));
  if (!unused.length) return null;
  const retry = {};
  for (const k of unused) if (HOME_SETTING_FOR[k] && args[k] !== null) retry[HOME_SETTING_FOR[k]] = String(args[k]);
  const instead = Object.keys(retry).length ? ` Send instead: updateDesignSettings ${JSON.stringify({ settings: retry })}.` : "";
  return `Nothing was written. The homepage never displays the home WebPage's ${unused.join(", ")}.${instead} The homepage hero, titles, sections and layout are Design Settings (getDesignSettings blocks hero.*, home.*; updateDesignSettings); updateWebPage on the home WebPage changes only SEO tags, social share tags, page HEAD / footer JS and \`content\`.`;
}

// getWebPage on the home record: where its `content` shows now, from the design settings read cache or
// one `context` call. Null on any failure or doubt: the note then stays static.
async function homeContentPlacement(config) {
  try {
    const ds = dsLoad();
    const hit = _dsCache.get(dsCacheKey(config));
    let values = null;
    if (hit && Date.now() - hit.at < DS_TTL_MS) {
      const got = await hit.p;
      if (got && !got.error && got.values) values = got.values;
    }
    const rb = ds.m.blocks.find((b) => b.rows);
    if (!values) {
      const r = await makeRequest(config, "GET", "/api/v2/website_design_settings/context", null, null);
      const c = r && r.status === 200 && r.body && typeof r.body === "object" && r.body.status === "success" ? r.body.message : null;
      if (!c || !c.values || typeof c.values !== "object") return null;
      const dup = Array.isArray(c.duplicates) ? c.duplicates.map((d) => String(d && d.name)) : [];
      if (rb.rows.some((n) => dup.includes(n))) return null;
      values = c.values;
    }
    const cc1 = dsExpand(ds.m, "D:Custom Content 1");
    const rows = rb.rows.map((n, i) => ({ n, N: rb.N[0] + i, v: dsRowValue(ds.m, values[n]) }));
    return { shown: rows.filter((r) => r.v === cc1), empty: rows.find((r) => r.v === "") || null };
  } catch {
    return null;
  }
}

function homeDesignNote(p) {
  if (!p || !Array.isArray(p.shown)) return HOME_DESIGN_NOTE;
  if (p.shown.length) return `${HOME_DESIGN_NOTE} Now the homepage displays \`content\` in homepage row ${p.shown.map((r) => `${r.N} (setting \`${r.n}\`)`).join(" and ")}.`;
  const none = `${HOME_DESIGN_NOTE} Now the homepage does not display \`content\`: no homepage row setting has the value \`Homepage Content\`.`;
  if (p.empty) return `${none} To display \`content\` in homepage row ${p.empty.N} (empty now): updateDesignSettings ${JSON.stringify({ settings: { [p.empty.n]: "Homepage Content" } })}.`;
  return `${none} All 15 homepage rows hold a section; setting one row setting (block home.rows) to \`Homepage Content\` with updateDesignSettings replaces that row's section.`;
}

// Hero readability bundle. When `enable_hero_section` transitions from
// off (0/unset) to on (1/2), BD's field-level defaults render an unreadable
// hero (10px text, 0.4 transparent overlay, 0px padding, etc). The corpus
// rule at mcp-instructions.md "Hero section readability safe-defaults"
// names a 9-field recipe that overrides those defaults with values that
// actually look readable. Agents drift on this constantly — they enable
// the hero, set 1-2 fields they care about, and the response says 200 OK
// while the public hero renders broken. Validator below auto-fills any
// omitted bundle field with the canonical default on hero transition,
// echoing what was filled in `_hero_bundle_autofilled`. User-supplied
// values pass through untouched. `hero_image` is required (no default —
// reject if a hero is being enabled without an image).
const HERO_BUNDLE_DEFAULTS = {
  hero_top_padding: "100",
  hero_bottom_padding: "100",
  hero_column_width: "5",
  hero_content_overlay_color: "rgb(0, 0, 0)",
  hero_content_overlay_opacity: "0.5",
  hero_content_font_color: "rgb(255, 255, 255)",
  hero_content_font_size: "18",
  h1_font_color: "rgb(255, 255, 255)",
  h2_font_color: "rgb(255, 255, 255)",
};

function _heroIsOn(v) {
  if (v === undefined || v === null) return false;
  const s = String(v);
  return s === "1" || s === "2";
}

// Returns one of:
//   { error: <message> }                                  — hero turning on without hero_image
//   { autofilled: [<field names>] }                       — bundle gaps were filled
//   null                                                  — no-op (no transition, or already complete)
// Mutates `args` in place: missing bundle fields are set to canonical defaults.
function applyHeroBundleAutofill(toolName, args, currentRecord) {
  if (toolName !== "createWebPage" && toolName !== "updateWebPage") return null;
  if (!args || typeof args !== "object") return null;
  const incomingHero = args.enable_hero_section;
  // On createWebPage, transition is whenever incoming is on.
  // On updateWebPage, transition is incoming on AND current is off/unset.
  let isTransition = false;
  if (toolName === "createWebPage") {
    isTransition = _heroIsOn(incomingHero);
  } else {
    if (incomingHero === undefined) return null;
    if (!_heroIsOn(incomingHero)) return null;
    const currentHero = currentRecord && typeof currentRecord === "object" ? currentRecord.enable_hero_section : undefined;
    isTransition = !_heroIsOn(currentHero);
  }
  if (!isTransition) return null;
  // hero_image is required on transition. No safe default — reject so the
  // agent supplies one (or falls back to seo_type=content if no image).
  const incomingImage = args.hero_image;
  const currentImage = currentRecord && typeof currentRecord === "object" ? currentRecord.hero_image : undefined;
  const haveImage = (typeof incomingImage === "string" && incomingImage !== "") ||
                    (typeof currentImage === "string" && currentImage !== "");
  if (!haveImage) {
    return { error: `Cannot enable hero section without hero_image. Pass hero_image=<URL> in this same call. If the user didn't supply one, walk the image-sourcing ladder (user URL → subject's own web presence → Pexels stock fallback for generic topic-page heroes) and pass the chosen URL. To leave the hero off, set enable_hero_section=0.` };
  }
  const filled = [];
  for (const [field, def] of Object.entries(HERO_BUNDLE_DEFAULTS)) {
    const incoming = args[field];
    if (incoming !== undefined && incoming !== null && incoming !== "") continue;
    // Don't overwrite a value the user previously customized on this record.
    // BD preserves stored hero values across off→on toggles, so on a second
    // transition the field already has the user's last-known value. Only
    // fill when both args AND the current record have nothing.
    const stored = currentRecord && typeof currentRecord === "object" ? currentRecord[field] : undefined;
    if (stored !== undefined && stored !== null && stored !== "") continue;
    args[field] = def;
    filled.push(field);
  }
  return filled.length > 0 ? { autofilled: filled } : null;
}

// data_category page support — validators, autofills, pair-uniqueness guard.
// See Worker `src/index.ts` for full design rationale. Mirrored byte-for-byte.
const POST_TYPES_CACHE = new Map();
const POST_TYPES_TTL_MS = 5 * 60 * 1000;

async function getPostTypesCached(domain, apiKey) {
  const cached = POST_TYPES_CACHE.get(domain);
  if (cached && (Date.now() - cached.fetchedAt) < POST_TYPES_TTL_MS) return cached.rows;
  try {
    const url = new URL(`/api/v2/data_categories/get`, `https://${domain}`);
    url.searchParams.set("limit", "100");
    const resp = await bdFetch(url.toString(), { method: "GET", headers: { "X-Api-Key": apiKey, Accept: "application/json" } });
    if (!resp.ok) return null;
    const body = await resp.json().catch(() => null);
    const rows = (body && Array.isArray(body.message)) ? body.message : [];
    POST_TYPES_CACHE.set(domain, { rows, fetchedAt: Date.now() });
    return rows;
  } catch { return null; }
}

const WEBSITE_INFO_CACHE = new Map();
async function getWebsiteInfoCached(domain, apiKey) {
  const cached = WEBSITE_INFO_CACHE.get(domain);
  if (cached && (Date.now() - cached.fetchedAt) < POST_TYPES_TTL_MS) return cached.website_id;
  try {
    const url = new URL(`/api/v2/site_info/get`, `https://${domain}`);
    const resp = await bdFetch(url.toString(), { method: "GET", headers: { "X-Api-Key": apiKey, Accept: "application/json" } });
    if (!resp.ok) return null;
    const body = await resp.json().catch(() => null);
    const msg = body && body.message;
    const row = Array.isArray(msg) ? msg[0] : msg;
    const wid = row && row.website_id;
    if (!wid) return null;
    const websiteId = String(wid);
    WEBSITE_INFO_CACHE.set(domain, { website_id: websiteId, fetchedAt: Date.now() });
    return websiteId;
  } catch { return null; }
}

// Centralized admin is always ww2.managemydirectory.com; the scheme mirrors
// the customer site's (http or https), derived from config.apiUrl.
function _adminBase() {
  let scheme = "https";
  try { if (new URL(config.apiUrl).protocol === "http:") scheme = "http"; } catch {}
  return `${scheme}://ww2.managemydirectory.com/admin`;
}

function _buildWebPageAdminEditUrl(websiteId, seoId) {
  return `${_adminBase()}/contentManage.php?template_type=&faction=edittemplate&seo_id=${encodeURIComponent(String(seoId))}&newsite=${encodeURIComponent(websiteId)}`;
}

function _buildWidgetAdminEditUrl(websiteId, widgetId) {
  return `${_adminBase()}/formViewWidgets.php?website_id=${encodeURIComponent(websiteId)}&form_name=widgets&myid=${encodeURIComponent(String(widgetId))}&method=Edit`;
}

// formBuilder.php keys by form_name, not form_id.
function _buildFormAdminEditUrl(websiteId, formName) {
  return `${_adminBase()}/formBuilder.php?form_name=${encodeURIComponent(String(formName))}&newsite=${encodeURIComponent(websiteId)}`;
}

function _buildMenuAdminEditUrl(websiteId, menuId) {
  return `${_adminBase()}/menuBuilder.php?newsite=${encodeURIComponent(websiteId)}&menu_id=${encodeURIComponent(String(menuId))}&method=Edit&is_master=0`;
}

const ADMIN_EDIT_STAMPS = [
  { write: ["createWebPage", "updateWebPage"], read: ["getWebPage", "listWebPages"], id: "seo_id", build: _buildWebPageAdminEditUrl },
  { write: ["createWidget", "updateWidget"], read: ["getWidget", "listWidgets"], id: "widget_id", build: _buildWidgetAdminEditUrl },
  { write: ["createForm", "updateForm"], read: ["getForm", "listForms"], id: "form_name", build: _buildFormAdminEditUrl },
  { write: ["createMenu", "updateMenu"], read: ["getMenu", "listMenus"], id: "menu_id", build: _buildMenuAdminEditUrl },
];

function _parseFeatureCategories(raw) {
  if (typeof raw !== "string" || raw === "") return [];
  return raw.split(",").map(s => s.trim()).filter(Boolean);
}

async function _readLinkedPostMeta(domain, apiKey, seoId) {
  try {
    const url = new URL(`/api/v2/users_meta/get`, `https://${domain}`);
    url.searchParams.append("property[]", "database");
    url.searchParams.append("property[]", "database_id");
    url.searchParams.append("property_value[]", "list_seo");
    url.searchParams.append("property_value[]", String(seoId));
    url.searchParams.append("property_operator[]", "=");
    url.searchParams.append("property_operator[]", "=");
    url.searchParams.set("limit", "100");
    const resp = await bdFetch(url.toString(), { method: "GET", headers: { "X-Api-Key": apiKey, Accept: "application/json" } });
    if (!resp.ok) return {};
    const body = await resp.json().catch(() => null);
    const rows = (body && Array.isArray(body.message)) ? body.message : [];
    const out = {};
    for (const r of rows) {
      if (r && r.key === "linked_post_type") out.linked_post_type = String(r.value || "");
      if (r && r.key === "linked_post_category") out.linked_post_category = String(r.value || "");
    }
    return out;
  } catch { return null; }
}

async function _findPagesByLinkedPostType(domain, apiKey, linkedPostType) {
  try {
    const url = new URL(`/api/v2/users_meta/get`, `https://${domain}`);
    url.searchParams.append("property[]", "database");
    url.searchParams.append("property[]", "key");
    url.searchParams.append("property[]", "value");
    url.searchParams.append("property_value[]", "list_seo");
    url.searchParams.append("property_value[]", "linked_post_type");
    url.searchParams.append("property_value[]", linkedPostType);
    url.searchParams.append("property_operator[]", "=");
    url.searchParams.append("property_operator[]", "=");
    url.searchParams.append("property_operator[]", "=");
    url.searchParams.set("limit", "100");
    const resp = await bdFetch(url.toString(), { method: "GET", headers: { "X-Api-Key": apiKey, Accept: "application/json" } });
    if (!resp.ok) return null;
    const body = await resp.json().catch(() => null);
    const rows = (body && Array.isArray(body.message)) ? body.message : [];
    const seoIds = rows
      .filter(r => r && r.database === "list_seo" && r.key === "linked_post_type" && String(r.value) === linkedPostType)
      .map(r => String(r.database_id));
    const pairs = await Promise.all(seoIds.map(async (sid) => {
      const [meta, parentSeoType] = await Promise.all([
        _readLinkedPostMeta(domain, apiKey, sid),
        _readSeoTypeForId(domain, apiKey, sid),
      ]);
      if (parentSeoType !== "data_category") return null;
      return { seo_id: sid, linked_post_category: (meta && meta.linked_post_category) || "post_main_page" };
    }));
    return pairs.filter(p => p !== null);
  } catch { return null; }
}

async function _readSeoTypeForId(domain, apiKey, seoId) {
  try {
    const url = new URL(`/api/v2/list_seo/get/${encodeURIComponent(String(seoId))}`, `https://${domain}`);
    const resp = await bdFetch(url.toString(), { method: "GET", headers: { "X-Api-Key": apiKey, Accept: "application/json" } });
    if (!resp.ok) return null;
    const body = await resp.json().catch(() => null);
    const row = body && body.message && (Array.isArray(body.message) ? body.message[0] : body.message);
    if (!row || typeof row !== "object") return null;
    return row.seo_type ? String(row.seo_type).toLowerCase() : null;
  } catch { return null; }
}

async function _stripLinkedPostMetaOrphans(domain, apiKey, seoId) {
  const deleted = [];
  try {
    const url = new URL(`/api/v2/users_meta/get`, `https://${domain}`);
    url.searchParams.append("property[]", "database");
    url.searchParams.append("property[]", "database_id");
    url.searchParams.append("property_value[]", "list_seo");
    url.searchParams.append("property_value[]", String(seoId));
    url.searchParams.append("property_operator[]", "=");
    url.searchParams.append("property_operator[]", "=");
    url.searchParams.set("limit", "100");
    const resp = await bdFetch(url.toString(), { method: "GET", headers: { "X-Api-Key": apiKey, Accept: "application/json" } });
    if (!resp.ok) return { probed_ok: false, deleted, reason: `probe HTTP ${resp.status}` };
    const body = await resp.json().catch(() => null);
    if (!body || body.status !== "success") return { probed_ok: false, deleted, reason: (body && body.message) || "probe non-success body" };
    const rows = Array.isArray(body.message) ? body.message : [];
    const targets = rows.filter(r => r && (r.key === "linked_post_type" || r.key === "linked_post_category") && r.meta_id);
    await Promise.all(targets.map(async (r) => {
      try {
        const delUrl = new URL(`/api/v2/users_meta/delete`, `https://${domain}`);
        const form = new URLSearchParams();
        form.set("meta_id", String(r.meta_id));
        form.set("database", "list_seo");
        form.set("database_id", String(seoId));
        const dr = await bdFetch(delUrl.toString(), {
          method: "DELETE",
          headers: {
            "X-Api-Key": apiKey,
            Accept: "application/json",
            "Content-Type": "application/x-www-form-urlencoded",
          },
          body: form.toString(),
        });
        if (dr.ok) {
          const drBody = await dr.json().catch(() => null);
          if (drBody && drBody.status === "success") deleted.push(String(r.meta_id));
        }
      } catch { /* swallow per-row */ }
    }));
    return { probed_ok: true, deleted };
  } catch (e) { return { probed_ok: false, deleted, reason: e.message }; }
}

// Generic users_meta cascade cleanup (mirror of Worker's `_cascadeStripUsersMeta`).
// Used after a parent record is deleted to wipe ALL meta rows pointing at it.
// Strict (database, database_id) pair invariant: every probe + every delete
// asserts BOTH columns. Defends against drift to unrelated rows that share a
// `database_id` value across different parent tables.
// One-by-one deletion with 50ms gap to stay under BD's 100/min rate limiter
// on bulk cleanups.
async function _cascadeStripUsersMeta(domain, apiKey, database, databaseId) {
  const deleted = [];
  if (!database || databaseId === undefined || databaseId === null || databaseId === "" || databaseId === 0 || databaseId === "0") {
    return { probed_ok: false, deleted, reason: "invariant: both database and database_id required (non-empty, non-zero)" };
  }
  try {
    const url = new URL(`/api/v2/users_meta/get`, `https://${domain}`);
    url.searchParams.append("property[]", "database");
    url.searchParams.append("property[]", "database_id");
    url.searchParams.append("property_value[]", String(database));
    url.searchParams.append("property_value[]", String(databaseId));
    url.searchParams.append("property_operator[]", "=");
    url.searchParams.append("property_operator[]", "=");
    url.searchParams.set("limit", "100");
    const resp = await bdFetch(url.toString(), { method: "GET", headers: { "X-Api-Key": apiKey, Accept: "application/json" } });
    let body = null;
    try { body = await resp.json(); } catch {}
    if (!body) return { probed_ok: false, deleted, reason: `probe returned non-JSON (HTTP ${resp.status})` };
    // BD returns HTTP 400 + status:error on legitimate empty results — that's
    // a clean "no orphans" not a probe failure.
    if (body.status === "error" && typeof body.message === "string" && /not found/i.test(body.message)) {
      return { probed_ok: true, deleted };
    }
    if (body.status !== "success") return { probed_ok: false, deleted, reason: body.message || `probe HTTP ${resp.status}` };
    const rows = Array.isArray(body.message) ? body.message : [];
    // Defense-in-depth: re-check every row matches BOTH database and database_id
    // before issuing the delete. If BD ever silently widens the filter, we
    // still refuse to delete rows that don't match the pair.
    const targets = rows.filter(r => r && r.meta_id && r.database === database && String(r.database_id) === String(databaseId));
    for (const r of targets) {
      try {
        const delUrl = new URL(`/api/v2/users_meta/delete`, `https://${domain}`);
        const form = new URLSearchParams();
        form.set("meta_id", String(r.meta_id));
        form.set("database", String(database));
        form.set("database_id", String(databaseId));
        const dr = await bdFetch(delUrl.toString(), {
          method: "DELETE",
          headers: { "X-Api-Key": apiKey, Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded" },
          body: form.toString(),
        });
        if (dr.ok) {
          const drBody = await dr.json().catch(() => null);
          if (drBody && drBody.status === "success") deleted.push(String(r.meta_id));
        }
        await new Promise((res) => setTimeout(res, 50));
      } catch { /* swallow per-row */ }
    }
    return { probed_ok: true, deleted };
  } catch (e) { return { probed_ok: false, deleted, reason: e.message }; }
}

// Map of delete operations → (database, idArgKey) for cascade cleanup.
// `database` is the LITERAL string BD writes into `users_meta.database`
// (verified via live probe). `idArgKey` is the arg name
// carrying the parent row's PK on the delete tool. Strict pair invariant
// is enforced in `_cascadeStripUsersMeta`.
const USERS_META_CASCADE_DELETES = {
  deleteWebPage: { database: "list_seo", idArgKey: "seo_id" },
  deleteTopCategory: { database: "list_professions", idArgKey: "profession_id" },
  deleteSubCategory: { database: "list_services", idArgKey: "service_id" },
  deletePostType: { database: "data_categories", idArgKey: "data_id" },
  deleteSingleImagePost: { database: "data_posts", idArgKey: "post_id" },
  deleteMultiImagePost: { database: "users_portfolio_groups", idArgKey: "group_id" },
  deleteUser: { database: "users_data", idArgKey: "user_id" },
};

const DATA_CATEGORY_FILENAME_LEN = 10;
const DATA_CATEGORY_FILENAME_RE = /^[a-z0-9]{10}$/;
function _generateDataCategoryFilename() {
  const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789";
  const buf = new Uint8Array(DATA_CATEGORY_FILENAME_LEN);
  globalThis.crypto.getRandomValues(buf);
  let out = "";
  for (let i = 0; i < DATA_CATEGORY_FILENAME_LEN; i++) out += alphabet[buf[i] % alphabet.length];
  return out;
}

function _buildDataCategoryDestination(postType, linkedPostCategory) {
  if (!postType) return null;
  const dataFilename = postType.data_filename ? String(postType.data_filename) : null;
  if (!dataFilename) return null;
  if (linkedPostCategory === "post_main_page") return dataFilename;
  return `${dataFilename}?category[]=${encodeURIComponent(linkedPostCategory).replace(/%20/g, "%2B")}`;
}

// A site's own widget is a data_widgets row with a widget_id; a master-only name comes back with widget_id null.
// Returns true, false, or null when BD could not be asked.
async function _siteWidgetExists(domain, apiKey, widgetName) {
  try {
    const url = new URL(`/api/v2/data_widgets/get`, `https://${domain}`);
    url.searchParams.append("property[]", "widget_name");
    url.searchParams.append("property_value[]", widgetName);
    url.searchParams.append("property_operator[]", "=");
    url.searchParams.set("limit", "5");
    const resp = await bdFetch(url.toString(), { method: "GET", headers: { "X-Api-Key": apiKey, Accept: "application/json" } });
    if (!resp.ok) return null;
    const body = await resp.json().catch(() => null);
    if (!body) return null;
    const rows = Array.isArray(body.message) ? body.message : [];
    return rows.some(r => r && r.widget_name === widgetName && r.widget_id !== null && r.widget_id !== undefined && r.widget_id !== "");
  } catch { return null; }
}

// A sidebar name the site's sidebar list returns: one of its own or a master default. Returns true, false, or null when BD could not be asked.
// A form listForms returns: the site's own or a BD master form (each is read with its is_default). true, false, or null when BD could not be asked.
async function _formExists(domain, apiKey, name) {
  try {
    for (const def of ["false", "true"]) {
      const url = new URL(`/api/v2/form/get`, `https://${domain}`);
      for (const [p, v] of [["form_name", name], ["is_default", def]]) { url.searchParams.append("property[]", p); url.searchParams.append("property_value[]", v); url.searchParams.append("property_operator[]", "="); }
      url.searchParams.set("limit", "5");
      const resp = await bdFetch(url.toString(), { method: "GET", headers: { "X-Api-Key": apiKey, Accept: "application/json" } });
      if (!resp.ok && resp.status !== 404) return null;
      const body = await resp.json().catch(() => null);
      if (!body) return null;
      if ((Array.isArray(body.message) ? body.message : []).some((r) => r && r.form_name === name)) return true;
    }
    return false;
  } catch { return null; }
}

async function _sidebarExists(domain, apiKey, name) {
  try {
    const url = new URL(`/api/v2/sidebars/get`, `https://${domain}`);
    url.searchParams.append("property[]", "name");
    url.searchParams.append("property_value[]", name);
    url.searchParams.append("property_operator[]", "=");
    url.searchParams.set("limit", "5");
    const resp = await bdFetch(url.toString(), { method: "GET", headers: { "X-Api-Key": apiKey, Accept: "application/json" } });
    if (!resp.ok) return null;
    const body = await resp.json().catch(() => null);
    if (!body) return null;
    return (Array.isArray(body.message) ? body.message : []).some(r => r && r.name === name);
  } catch { return null; }
}

// A placement of a widget in a sidebar is a data_widgets_rel row: data_id is the sidebar_id, widget_id holds the widget NAME.
// Master defaults are not in the site's database, so the API cannot write them; a site sidebar named like one overrides it.
const SIDEBAR_MASTER_NAMES = ["Global Website Search", "Member Profile Page", "Member Search Result", "Personal Post Feed", "Post Search Result", "Post Single Page"];
const SIDEBAR_NAME_RE = /^[ A-Za-z0-9@&_-]+$/;

function _sbBody(result) {
  return result && result.body && typeof result.body === "object" ? result.body : null;
}

// The site's own sidebars and the master default names. Returns { own, masters } or { error }.
async function _sidebarList(config) {
  const res = await makeRequest(config, "GET", "/api/v2/sidebars/get", { limit: 100 }, null);
  const body = _sbBody(res);
  if (!body || body.status !== "success" || !Array.isArray(body.message)) return { error: `could not read the site's sidebars (${(body && body.message) || "HTTP " + (res && res.status)})` };
  const own = [];
  const masters = new Set(SIDEBAR_MASTER_NAMES.map((n) => n.toLowerCase()));
  const masterRows = {};
  for (const r of body.message) {
    if (!r || !r.name) continue;
    if (r.is_default === true || r.sidebar_id === null || r.sidebar_id === undefined || r.sidebar_id === "") {
      masters.add(String(r.name).toLowerCase());
      masterRows[String(r.name).toLowerCase()] = r;
    } else own.push(r);
  }
  return { own, masters, masterRows };
}

// A master default sidebar's widget names, top to bottom: its placements carry its default_sidebar_id in data_id.
// Returns { byMaster: {id: [names]} } or { error }.
async function _masterSidebarWidgets(config, ids) {
  const q = { property: ["data_id"], property_value: [ids.join(",")], property_operator: [ids.length === 1 ? "=" : "in"], limit: 100 };
  const body = _sbBody(await makeRequest(config, "GET", "/api/v2/data_widgets_rel/get", q, null));
  const empty = body && body.status === "error" && / not found$/.test(String(body.message));
  if (!empty && (!body || body.status !== "success" || !Array.isArray(body.message))) return { error: "could not read the default sidebar's widgets" };
  const byMaster = {};
  for (const id of ids) byMaster[String(id)] = [];
  for (const r of (empty ? [] : body.message).filter((x) => x && x.is_default === true && String(x.active) === "1" && x.widget_id).sort((a, b) => (Number(a.display_order) || 0) - (Number(b.display_order) || 0))) {
    if (byMaster[String(r.data_id)]) byMaster[String(r.data_id)].push(String(r.widget_id));
  }
  return { byMaster };
}

// true when this site's BD API lists sidebar widget placements: the same core release (bd-core-files PR 7100) gives master sidebar rows
// default_sidebar_id. Before it, the API lists no placements at all. rows: sidebar rows already read; masters among them decide without a call.
async function _siteListsSidebarWidgets(config, rows) {
  const m = (rows || []).filter((r) => r && r.is_default === true);
  if (m.length) return m.some((r) => Number(r.default_sidebar_id) > 0);
  const body = _sbBody(await makeRequest(config, "GET", "/api/v2/sidebars/get", { property: ["is_default"], property_value: ["true"], property_operator: ["="], limit: 1 }, null));
  return !!(body && body.status === "success" && Array.isArray(body.message) && body.message.some((r) => r && Number(r.default_sidebar_id) > 0));
}

// A widget a sidebar can hold: one of the site's own widgets or a master default listWidgets returns. true, false, or null when BD could not be asked.
async function _widgetNameExists(domain, apiKey, widgetName) {
  try {
    const url = new URL(`/api/v2/data_widgets/get`, `https://${domain}`);
    url.searchParams.append("property[]", "widget_name");
    url.searchParams.append("property_value[]", widgetName);
    url.searchParams.append("property_operator[]", "=");
    url.searchParams.set("limit", "5");
    const resp = await bdFetch(url.toString(), { method: "GET", headers: { "X-Api-Key": apiKey, Accept: "application/json" } });
    if (!resp.ok) return null;
    const body = await resp.json().catch(() => null);
    if (!body) return null;
    return (Array.isArray(body.message) ? body.message : []).some((r) => r && r.widget_name === widgetName);
  } catch { return null; }
}

// Columns a site copy of a master default sidebar takes from the master, as BD admin's Customize copies the row.
const SIDEBAR_COPY_COLUMNS = ["desc", "active", "separator", "css", "script", "short_code", "type", "div_id", "div_class"];

// The site's own placements in these sidebars, in display order. Master rows (is_default, rel_id null) are left out.
// Returns { bySidebar: {id: [rows]} } or { error }.
// A cross-site (super) key, as Butler's: BD lists only the site's own sidebars for it, never the defaults, so the default-row
// check above is always false for it. Its own sidebars' placements are still listed: they are read for it without that check.
function _sidebarSuperKey(config) {
  return /^super_/.test(String(config.apiKey || ""));
}

async function _sidebarPlacements(config, ids) {
  const q = ids.length === 1
    ? { property: ["data_id"], property_value: [String(ids[0])], property_operator: ["="], limit: 100 }
    : { property: ["data_id"], property_value: [ids.join(",")], property_operator: ["in"], limit: 100 };
  const res = await makeRequest(config, "GET", "/api/v2/data_widgets_rel/get", q, null);
  const body = _sbBody(res);
  const empty = body && body.status === "error" && / not found$/.test(String(body.message));
  if (!empty && (!body || body.status !== "success" || !Array.isArray(body.message))) return { error: `could not read the sidebar's widgets (${(body && body.message) || "HTTP " + (res && res.status)})` };
  const bySidebar = {};
  for (const id of ids) bySidebar[String(id)] = [];
  for (const r of empty ? [] : body.message) {
    if (!r || r.is_default === true || r.rel_id === null || r.rel_id === undefined || r.rel_id === "") continue;
    const k = String(r.data_id);
    if (bySidebar[k]) bySidebar[k].push(r);
  }
  for (const k of Object.keys(bySidebar)) bySidebar[k].sort((a, b) => (Number(a.display_order) || 0) - (Number(b.display_order) || 0) || Number(a.rel_id) - Number(b.rel_id));
  return { bySidebar, complete: empty || !(Number(body.total) > body.message.length) };
}

function _sidebarWidgetNames(rows) {
  return rows.filter((r) => String(r.active) === "1" && r.widget_id).map((r) => String(r.widget_id));
}

// The placements after a call, top to bottom, and the ones that come off. Each listed widget takes a row it already has (an
// active one first) or a new one. An inactive row nobody named stays, hidden, where it was: right after the shown widget that
// came before it. Off: an active row the list leaves out, and an inactive row named in remove.
function _sidebarPlan(rows, widgets, remove) {
  const on = (r) => String(r.active) === "1";
  const taken = new Set();
  const slotOf = new Map();
  const slots = widgets.map((w, i) => {
    const row = rows.find((r) => on(r) && String(r.widget_id) === w && !taken.has(r.rel_id)) || rows.find((r) => !on(r) && String(r.widget_id) === w && !taken.has(r.rel_id)) || null;
    if (row) { taken.add(row.rel_id); slotOf.set(row.rel_id, i); }
    return { row, widget: w, active: true };
  });
  const drop = [];
  const hiddenRemoved = [];
  const after = widgets.map(() => []);
  const lead = [];
  let last = -1;
  for (const r of rows) {
    if (taken.has(r.rel_id)) { last = slotOf.get(r.rel_id); continue; }
    if (on(r)) { drop.push(r); continue; }
    if (remove.includes(String(r.widget_id))) { drop.push(r); hiddenRemoved.push(String(r.widget_id)); continue; }
    (last < 0 ? lead : after[last]).push({ row: r, widget: String(r.widget_id), active: false });
  }
  const order = lead.slice();
  slots.forEach((s, i) => { order.push(s); for (const h of after[i]) order.push(h); });
  return { order, drop, hiddenRemoved };
}

// The placements as one string, to see whether another save changed them since they were read.
function _sidebarRowsKey(rows) {
  return rows.map((r) => [r.rel_id, r.widget_id, r.display_order, r.active].join(":")).sort().join("|");
}

// Synthetic tool: setSidebarWidgets — makes a site sidebar's placements exactly the given widgets, in order.
async function setSidebarWidgets(config, args) {
  const fail = (message) => ({ status: "error", message: "Nothing was written. " + message });
  const name = typeof args.name === "string" ? args.name.trim() : "";
  if (!name) return fail("name is required: the sidebar's exact name.");
  const widgets = Array.isArray(args.widgets) ? args.widgets.map((w) => (typeof w === "string" ? w.trim() : "")) : null;
  if (!widgets || widgets.length < 1 || widgets.length > 20) return fail("widgets takes 1 to 20 widget names, top to bottom.");
  if (widgets.some((w) => !w)) return fail("Each entry of widgets is a widget_name string.");
  const sup = _sidebarSuperKey(config);
  const remove = sup && Array.isArray(args.remove) ? args.remove.map((w) => (typeof w === "string" ? w.trim() : "")).filter((w) => w) : [];
  const dup = widgets.filter((w, i) => widgets.indexOf(w) !== i);
  if (dup.length && !sup) return fail(`A widget is listed twice: ${Array.from(new Set(dup)).join(", ")}.`);

  const list = await _sidebarList(config);
  if (list.error) return fail(list.error + ". Send the same call again.");
  let sidebar = list.own.find((r) => r.name === name) || list.own.find((r) => String(r.name).toLowerCase() === name.toLowerCase()) || null;
  const create = !sidebar;
  const master = create ? (list.masterRows[name.toLowerCase()] || null) : null;
  if (create && list.masters.has(name.toLowerCase()) && !master && sup) return fail(`"${name}" is a built-in sidebar of the platform: this key cannot read its widgets, so it cannot be changed or copied here. What works: in the admin, Sidebar Manager, open "${name}", make the change there and save; that saves this site's own copy, which shows everywhere the built-in one did, and its widgets can then be changed here.`);
  if (create && list.masters.has(name.toLowerCase()) && !master) return fail(`"${name}" is a default sidebar this API does not list for this site.`);
  if (master && args.create !== true) return fail(`"${name}" is a default sidebar. A default is never changed: send create: true to make this site's own copy of it, with the same name, holding these widgets. The copy replaces the master on this site.`);
  if (create && !master) {
    if (args.create !== true) return fail(`"${name}" is not a sidebar of this site. Send create: true to create it.`);
    if (!SIDEBAR_NAME_RE.test(name) || name.length > 100) return fail("A sidebar name takes letters, digits, spaces and - @ & _ only, up to 100 characters.");
  }
  if (create && dup.length) return fail(`A widget is listed twice: ${Array.from(new Set(dup)).join(", ")}.`);
  if ((!create || master) && !(sup && !create) && !(await _siteListsSidebarWidgets(config, Object.values(list.masterRows)))) return fail(`This site's BD API does not list sidebar widgets, so setSidebarWidgets only creates new sidebars on this site. "${name}" was not changed.`);

  const checks = await Promise.all(widgets.map((w) => _widgetNameExists(config.domain, config.apiKey, w)));
  if (checks.some((c) => c === null)) return fail("Could not check the widget names (BD did not answer). Send the same call again.");
  const bad = widgets.filter((w, i) => !checks[i]);
  if (bad.length) return fail(`Not widgets of this site: ${bad.join(", ")}. Use exact widget_name values from listWidgets.`);

  let masterWidgets = null;
  if (master) {
    const mw = master.default_sidebar_id ? await _masterSidebarWidgets(config, [String(master.default_sidebar_id)]) : { error: "no default_sidebar_id" };
    if (mw.error) return fail(`Could not read the widgets of the default "${master.name}" (${mw.error}). Send the same call again.`);
    masterWidgets = mw.byMaster[String(master.default_sidebar_id)];
    if (masterWidgets.join("\n") === widgets.join("\n")) return fail(`These are the widgets of the default "${master.name}" in its order, so no copy is made.`);
  }

  let rows = [];
  if (create) {
    const row = { name: master ? String(master.name) : name, active: 1 };
    if (master) for (const c of SIDEBAR_COPY_COLUMNS) if (master[c] !== undefined && master[c] !== null) row[c] = master[c];
    const res = await makeRequest(config, "POST", "/api/v2/sidebars/create", null, row);
    const body = _sbBody(res);
    const rec = body && body.status === "success" ? (Array.isArray(body.message) ? body.message[0] : body.message) : null;
    let id = rec && typeof rec === "object" ? rec.sidebar_id : null;
    if (!id && body && body.status === "success") {
      const again = await _sidebarList(config);
      const hit = again.own ? again.own.find((r) => r.name === row.name) : null;
      id = hit ? hit.sidebar_id : null;
    }
    if (!id) return fail(`The sidebar was not created (${(body && body.message && typeof body.message === "string" ? body.message : "HTTP " + (res && res.status))}).`);
    sidebar = { sidebar_id: String(id), name: row.name };
  } else {
    const read = await _sidebarPlacements(config, [sidebar.sidebar_id]);
    if (read.error) return fail(read.error + ". Send the same call again.");
    rows = read.bySidebar[String(sidebar.sidebar_id)];
    if (sup) {
      // Only on a whole read, and nothing comes off that the call did not name in remove.
      if (!read.complete) return fail(`Could not read all of the widgets of "${sidebar.name}", so it was not changed.`);
      const had = _sidebarWidgetNames(rows);
      const left = had.slice();
      for (const w of widgets) { const i = left.indexOf(w); if (i >= 0) left.splice(i, 1); }
      const over = Array.from(new Set(widgets.filter((w) => widgets.filter((x) => x === w).length > Math.max(1, had.filter((x) => x === w).length))));
      if (over.length) return fail(`A widget is listed more times than the sidebar shows it: ${over.join(", ")}.`);
      const unnamed = Array.from(new Set(left.filter((w) => !remove.includes(w))));
      if (unnamed.length) return fail(`This would take ${unnamed.join(", ")} off "${sidebar.name}", and the call did not name ${unnamed.length > 1 ? "them" : "it"} in remove. Send every widget the sidebar keeps in widgets, in the new order; a widget the user asked to take off goes in remove. Its widgets now, top to bottom: ${had.join(", ")}.`);
      const hidden = rows.filter((r) => String(r.active) !== "1").map((r) => String(r.widget_id));
      const extra = remove.filter((w) => !left.includes(w) && !(hidden.includes(w) && !widgets.includes(w)));
      if (extra.length) return fail(`remove names ${extra.join(", ")}, which ${extra.length > 1 ? "stay" : "stays"} in widgets or ${extra.length > 1 ? "are" : "is"} not in the sidebar. Its widgets now, top to bottom: ${had.join(", ")}.`);
    }
  }
  const id = String(sidebar.sidebar_id);
  const before = _sidebarWidgetNames(rows);

  // Read again right before writing: another save since the first read means nothing is written (two saves at once would
  // otherwise leave a widget twice at one place). No lock: the window is the time from this read to the writes.
  if (!create) {
    const again = await _sidebarPlacements(config, [id]);
    if (again.error || _sidebarRowsKey((again.bySidebar)[id]) !== _sidebarRowsKey(rows)) return fail(`The widgets of "${sidebar.name}" changed while this call ran, so it was not changed. Read the sidebar again and send the call again.`);
  }

  const failed = [];
  const plan = _sidebarPlan(rows, widgets, remove);
  for (let i = 0; i < plan.order.length; i++) {
    const p = plan.order[i];
    if (!p.row) {
      const b = _sbBody(await makeRequest(config, "POST", "/api/v2/data_widgets_rel/create", null, { widget_id: p.widget, data_id: id, sidebar_id: id, active: 1, display_order: i + 1 }));
      if (!b || b.status !== "success") failed.push(`add ${p.widget}`);
      continue;
    }
    if (Number(p.row.display_order) === i + 1 && (!p.active || String(p.row.active) === "1")) continue;
    const b = _sbBody(await makeRequest(config, "PUT", "/api/v2/data_widgets_rel/update", null, p.active ? { rel_id: p.row.rel_id, display_order: i + 1, active: 1 } : { rel_id: p.row.rel_id, display_order: i + 1 }));
    if (!b || b.status !== "success") failed.push(`move ${p.widget}`);
  }
  for (const r of plan.drop) {
    const b = _sbBody(await makeRequest(config, "DELETE", "/api/v2/data_widgets_rel/delete", null, { rel_id: r.rel_id }));
    if (!b || b.status !== "success") failed.push(`remove ${r.widget_id}`);
  }

  const refresh = await autoRefreshCache(config, "sidebars");
  const after = await _sidebarPlacements(config, [id]);
  const out = {
    status: failed.length ? "partial" : "success",
    sidebar: Object.assign({ sidebar_id: Number(id), name: sidebar.name, created: create }, master ? { copy_of_master: true, master_widgets: masterWidgets } : {}),
    widgets: after.error ? null : _sidebarWidgetNames(after.bySidebar[id]),
    cache_refresh: refresh.scheduled ? "scheduled" : refresh.ok ? "done" : `failed: ${refresh.message}. Call refreshSiteCache with scope sidebars.`,
  };
  if (failed.length) out.failed = failed;
  if (plan.hiddenRemoved.length) out.hidden_removed = `Already hidden in this sidebar (inactive), now removed: ${plan.hiddenRemoved.join(", ")}.`;
  if (after.error) out.message = "The widgets were written but could not be read back.";
  if (before.length) out.undo = { name: sidebar.name, widgets: before };
  return out;
}

// A form copy takes every column of its source except these: the copy gets its own id, name and timestamp.
const FORM_COPY_SKIP = ["tablesExists", "form_id", "field_id", "form_name", "revision_timestamp", "is_default"];
const FORM_NAME_RE = /^[A-Za-z0-9_-]{1,100}$/;

// One form's row and fields in field_order: the site's own (isDefault false) or BD's master (true). { form, fields }, { form: null } or { error }.
async function _formWithFields(config, name, isDefault) {
  const q = (limit) => ({ property: ["form_name", "is_default"], property_value: [name, isDefault ? "true" : "false"], property_operator: ["=", "="], limit });
  const fb = _sbBody(await makeRequest(config, "GET", "/api/v2/form/get", q(10), null));
  const fEmpty = !!fb && fb.status === "error" && / not found$/.test(String(fb.message));
  if (!fEmpty && (!fb || fb.status !== "success" || !Array.isArray(fb.message))) return { error: `could not read the form "${name}"` };
  const form = fEmpty ? null : (fb.message.find((r) => r && r.form_name === name) || null);
  if (!form) return { form: null };
  const lb = _sbBody(await makeRequest(config, "GET", "/api/v2/form_fields/get", q(100), null));
  const lEmpty = !!lb && lb.status === "error" && / not found$/.test(String(lb.message));
  if (!lEmpty && (!lb || lb.status !== "success" || !Array.isArray(lb.message))) return { error: `could not read the fields of "${name}"` };
  if (!lEmpty && Number(lb.total) > lb.message.length) return { error: `"${name}" has more than 100 fields` };
  const fields = (lEmpty ? [] : lb.message.filter((r) => r && r.form_name === name)).sort((a, b) => (Number(a.field_order) || 0) - (Number(b.field_order) || 0));
  return { form, fields };
}

// Every request to a site or service has a time limit: 90 s, longer than the 62 s stalls seen, so no request that
// works today is cut off, and one that never gets an answer ends instead of holding the tool call. A caller's own signal stays.
const SITE_TIMEOUT_MS = 90000;
// copyMenu's one more look for a late double, after its answer.
const SECOND_LOOK_MS = 60000;
function bdFetch(input, init = {}, ms = SITE_TIMEOUT_MS) {
  return fetch(input, init.signal ? init : Object.assign({}, init, { signal: AbortSignal.timeout(ms) }));
}

// A copy's write sends "" as the source holds it; makeRequest leaves "" out of every body. Returns BD's JSON body, or null when
// no answer came within ms (the write may still have been stored); an answer that is not JSON is an error with its HTTP status.
async function _formWrite(config, method, path, body, ms = SITE_TIMEOUT_MS) {
  try {
    const resp = await bdFetch((config.apiUrl || "").replace(/\/+$/, "") + path, { method, headers: { "X-Api-Key": config.apiKey, Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(body).toString() }, ms);
    const text = await resp.text();
    try { return JSON.parse(text); } catch { return { status: "error", message: `HTTP ${resp.status}` }; }
  } catch { return null; }
}

function _formCopyBody(row, set) {
  const b = {};
  for (const [k, v] of Object.entries(row)) if (!FORM_COPY_SKIP.includes(k) && v !== null && v !== undefined) b[k] = typeof v === "object" ? JSON.stringify(v) : String(v);
  return Object.assign(b, set);
}

// Columns of a copy that differ from what was written: the source's columns, and each added field's. seq lists the copy's
// fields in order ({ src } or { add }); with added fields every field is renumbered, so field_order is not compared.
function _formCopyDiff(src, copy, titleSet, seq) {
  const out = [];
  const same = (a, b) => JSON.stringify(a === undefined ? null : a) === JSON.stringify(b === undefined ? null : b);
  const added = seq.length !== src.fields.length || seq.some((s) => s.add);
  for (const k of Object.keys(src.form)) if (!FORM_COPY_SKIP.includes(k) && !(titleSet && k === "form_title") && !same(src.form[k], copy.form[k])) out.push(`form ${k}`);
  if (seq.length !== copy.fields.length) out.push(`${seq.length} fields written, ${copy.fields.length} in the copy`);
  seq.forEach((s, i) => {
    const c = copy.fields[i] || {};
    if (s.src) { for (const k of Object.keys(s.src)) if (!FORM_COPY_SKIP.includes(k) && !(added && k === "field_order") && !(s.set && k in s.set ? String(s.set[k]) === String(c[k] ?? "") : same(s.src[k], c[k]))) out.push(`field ${i + 1} (${s.src.field_name || s.src.field_type}) ${k}`); }
    else { for (const [k, v] of Object.entries(s.add)) if (String(v) !== String(c[k] ?? "")) out.push(`added field ${i + 1} (${s.add.field_name || s.add.field_type}) ${k}`); }
  });
  return out;
}

// The copy's fields in order ({ src } or { add }) with add_fields placed, each checked as createFormField checks a field:
// { seq, added } or { error }. after_field: a number (0 = first, N = after the source's Nth field) or the field_name of a source
// field or of an earlier entry, the entry going after its anchor and the entries already placed right after it; left out or
// empty on any entry but the first: right after the entry before it.
async function _formAddFields(config, list, fields, src, removeList, changeList) {
  const seq = fields.map((f) => ({ src: f }));
  const named = () => `The fields of "${src}", numbered: ${fields.map((s, k) => `${k + 1} ${s.field_name || "(no field_name)"}${String(s.field_text || "").trim() ? ` "${String(s.field_text).trim()}"` : ""}`).join(", ")}.`;
  // A field is named by field_name, else by its label as the form shows it (field_text), so no read is needed first.
  const ref = (r) => {
    if (r && typeof r === "object" && !Array.isArray(r)) r = r.field ?? r.field_name ?? r.field_text;
    if (typeof r === "number" || (typeof r === "string" && /^\d+$/.test(r.trim()))) { const n = Number(r); return n >= 1 && n <= fields.length ? n - 1 : -1; }
    if (typeof r !== "string" || !r.trim()) return -1;
    const t = r.trim();
    let hits = fields.map((f, k) => (f.field_name === t ? k : -1)).filter((k) => k > -1);
    if (!hits.length) hits = fields.map((f, k) => (String(f.field_text || "").trim().toLowerCase() === t.toLowerCase() ? k : -1)).filter((k) => k > -1);
    return hits.length === 1 ? hits[0] : -1;
  };
  if (removeList !== undefined && !Array.isArray(removeList)) return { error: "remove_fields takes a list of the source's fields, each by field_name, label or number." };
  if (changeList !== undefined && !Array.isArray(changeList)) return { error: "change_fields takes a list of entries, each with field (a field_name, label or number of the source's fields) and the columns to change." };
  const gone = new Set();
  for (const [i, r] of (removeList || []).entries()) {
    const k = ref(r);
    if (k < 0) return { error: `remove_fields[${i}] ${JSON.stringify(r)} names no one field of "${src}". ${named()} Send this same call again with those numbers or names.` };
    gone.add(k);
  }
  for (const [i, raw] of (changeList || []).entries()) {
    const k = raw && typeof raw === "object" ? ref(raw.field) : -1;
    if (k < 0) return { error: `change_fields[${i}].field ${JSON.stringify(raw && raw.field)} names no one field of "${src}". ${named()} Send this same call again with those numbers or names.` };
    if (gone.has(k)) return { error: `change_fields[${i}] changes field ${k + 1}, which remove_fields leaves out.` };
    const set = {};
    for (const [c, v] of Object.entries(raw)) if (!["field", "form_name", "field_id", "field_order", "revision_timestamp"].includes(c) && v !== null && v !== undefined) set[c] = typeof v === "object" ? JSON.stringify(v) : String(v);
    const merged = Object.assign({}, fields[k], set);
    const why = validateFieldType("createFormField", merged) || validateHiddenFieldRequirements("createFormField", merged) || validateBinaryFlags("createFormField", merged);
    if (why) return { error: `change_fields[${i}]: ${why}` };
    seq[k].set = Object.assign(seq[k].set || {}, set);
  }
  if (list === undefined) return { seq: seq.filter((s, k) => !gone.has(k)), added: 0, renumber: gone.size > 0 };
  if (!Array.isArray(list) || list.length > 50) return { error: "add_fields takes a list of up to 50 fields." };
  let prev = null;
  for (const [i, raw] of list.entries()) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { error: `add_fields[${i}] is not a field.` };
    const f = {};
    for (const [k, v] of Object.entries(raw)) if (!["after_field", "form_name", "field_id", "field_order", "revision_timestamp"].includes(k) && v !== null && v !== undefined) f[k] = typeof v === "object" ? JSON.stringify(v) : String(v);
    if (!f.field_type) return { error: `add_fields[${i}]${f.field_name ? ` (field_name "${f.field_name}")` : ""} has no field_type, which every entry takes (Custom for HTML). Send this same call again with field_type added to that entry.` };
    const why = validateFieldType("createFormField", f) || validateHiddenFieldRequirements("createFormField", f) || validateBinaryFlags("createFormField", f) || await validateRequiredFieldType(config.domain, config.apiKey, "createFormField", f);
    if (why) return { error: `add_fields[${i}]: ${why}` };
    if (i > 0 && (raw.after_field === undefined || raw.after_field === null || String(raw.after_field).trim() === "")) { const p = seq.findIndex((s) => s.add === prev); seq.splice(p + 1, 0, { add: f }); prev = f; continue; }
    const a = raw.after_field, n = typeof a === "number" || (typeof a === "string" && /^\d+$/.test(a.trim())) ? Number(a) : null;
    let at;
    if (n !== null) {
      if (n > fields.length) return { error: `add_fields[${i}].after_field ${n}: "${src}" has ${fields.length} fields. Send 0 (first), a number up to ${fields.length}, or a field_name.` };
      at = n === 0 ? -1 : seq.findIndex((s) => s.src === fields[n - 1]);
    } else {
      const name = typeof a === "string" ? a.trim() : "";
      const hits = name ? seq.map((s, x) => ((s.src || s.add).field_name === name ? x : -1)).filter((x) => x > -1) : [];
      if (hits.length !== 1) return { error: `add_fields[${i}].after_field ${JSON.stringify(a ?? null)}: ${hits.length ? "more than one field" : "no field"} of "${src}" or of the entries before it has that field_name. The fields of "${src}", numbered: ${fields.map((s, k) => `${k + 1} ${s.field_name || "(no field_name)"}`).join(", ")}. Send this same call again with after_field set to one of those numbers (0 = first) or names.` };
      at = hits[0];
    }
    let x = at + 1;
    while (x < seq.length && seq[x].add) x++;
    seq.splice(x, 0, { add: f });
    prev = f;
  }
  return { seq: seq.filter((s) => !s.src || !gone.has(fields.indexOf(s.src))), added: list.length, renumber: true };
}

// Synthetic tool: copyForm — the site's copy of a form, every column of the form and of each field, under the same or a new name.
async function copyForm(config, args) {
  const fail = (message) => ({ status: "error", message: "Nothing was written. " + message });
  const src = typeof args.form_name === "string" ? args.form_name.trim() : "";
  if (!src) return fail("form_name is required: the form to copy, as listForms returns it.");
  const dst = typeof args.new_form_name === "string" && args.new_form_name.trim() ? args.new_form_name.trim() : src;
  if (!FORM_NAME_RE.test(dst)) return fail("new_form_name takes letters, digits, _ and - only, up to 100 characters.");
  const title = typeof args.form_title === "string" ? args.form_title.trim() : "";
  const site = await _formWithFields(config, src, false);
  if (site.error) return fail(site.error + ". Send the same call again.");
  const master = site.form ? { form: null } : await _formWithFields(config, src, true);
  if (master.error) return fail(master.error + ". Send the same call again.");
  const source = site.form ? site : master;
  if (!source.form) return fail(`"${src}" is not a form listForms returns.`);
  if (dst === src && site.form) return fail(`"${src}" is already this site's own form (form_id ${site.form.form_id}). Change it with updateForm and the form field tools, or send new_form_name to make a second form from it.`);
  const plan = await _formAddFields(config, args.add_fields, source.fields, src, args.remove_fields, args.change_fields);
  if (plan.error) return fail(plan.error);
  const seq = plan.seq;
  if (dst !== src) {
    const taken = await _formWithFields(config, dst, false);
    if (taken.error) return fail(taken.error + ". Send the same call again.");
    if (taken.form) return fail(`A form named "${dst}" already exists on this site (form_id ${taken.form.form_id}, "${taken.form.form_title}"). Ask the user one question with both choices: give this copy another name (send it as new_form_name), or rename the existing form "${dst}" (renameForm, then send this call again).`);
    const mTaken = await _formWithFields(config, dst, true);
    if (mTaken.error) return fail(mTaken.error + ". Send the same call again.");
    if (mTaken.form) return fail(`"${dst}" is the name of a default form, and a site form with that name replaces it on this site. Ask the user for another new_form_name.`);
  }
  const fr = await _formWrite(config, "POST", "/api/v2/form/create", _formCopyBody(source.form, Object.assign({ form_name: dst }, title ? { form_title: title } : {})));
  const rec = fr && fr.status === "success" ? (Array.isArray(fr.message) ? fr.message[0] : fr.message) : null;
  if (!rec || !rec.form_id) return fail(`The form was not created (${(fr && typeof fr.message === "string" && fr.message) || "no answer"}).`);
  const failed = [];
  for (const [i, s] of seq.entries()) {
    const order = plan.renumber ? { field_order: String(i + 1) } : {};
    const b = await _formWrite(config, "POST", "/api/v2/form_fields/create", s.src ? _formCopyBody(s.src, Object.assign({ form_name: dst }, s.set || {}, order)) : Object.assign({}, s.add, { form_name: dst }, order));
    if (s.add) s.add.field_order = String(i + 1);
    if (!b || b.status !== "success") failed.push(`${s.src ? "field" : "added field"} ${(s.src || s.add).field_name || (s.src || s.add).field_type} (place ${i + 1})`);
  }
  const copy = await _formWithFields(config, dst, false);
  const out = {
    status: failed.length ? "partial" : "success",
    form: { form_id: Number(rec.form_id), form_name: dst, form_title: title || source.form.form_title, copied_from: src, source: site.form ? "site form" : "default form" },
    fields: copy.fields ? copy.fields.map((f, i) => (seq[i] && (seq[i].add || seq[i].set) ? Object.assign(Object.fromEntries(Object.entries(f).filter(([k, v]) => v !== null && !["form_name", "revision_timestamp", "tablesExists", "is_default"].includes(k))), { field_id: Number(f.field_id), field_order: Number(f.field_order) }, seq[i].add ? { added: true } : { changed: true }) : { field_id: Number(f.field_id), field_order: Number(f.field_order), field_type: f.field_type, field_name: f.field_name, field_text: String(f.field_text ?? "").slice(0, 80) })) : null,
  };
  if (seq.length < source.fields.length + plan.added) out.removed = source.fields.filter((f) => !seq.some((s) => s.src === f)).map((f) => f.field_name || f.field_type);
  if (copy.error || !copy.form) out.message = "The copy was written but could not be read back.";
  else { const d = _formCopyDiff(source, copy, !!title, seq); out.identical = d.length === 0; if (d.length) out.differences = d; }
  if (failed.length) out.failed = failed;
  const keptSystem = (out.fields || []).filter((f) => /^(ReCaptcha|HoneyPot|Button)$/.test(f.field_type) || /\[widget=[^\]]*Consent/i.test(String(f.field_text || "")));
  if (keptSystem.length) out.kept = `${keptSystem.map((f) => f.field_name || f.field_type).join(", ")} collect no visitor data: a form that collects only some fields keeps them unless the user names them.`;
  if (dst === src) out.note = `This site now uses its own "${dst}" in place of the default form.`;
  return out;
}

// Synthetic tool: renameForm — renames one of the site's own forms and its fields; membership plans that use it keep it under the new name.
async function renameForm(config, args) {
  const fail = (message) => ({ status: "error", message: "Nothing was written. " + message });
  const from = typeof args.form_name === "string" ? args.form_name.trim() : "";
  const to = typeof args.new_form_name === "string" ? args.new_form_name.trim() : "";
  if (!from || !to) return fail("form_name and new_form_name are required.");
  if (!FORM_NAME_RE.test(to)) return fail("new_form_name takes letters, digits, _ and - only, up to 100 characters.");
  if (from === to) return fail("new_form_name is the form's current name.");
  const cur = await _formWithFields(config, from, false);
  if (cur.error) return fail(cur.error + ". Send the same call again.");
  if (!cur.form) return fail(`"${from}" is not one of this site's own forms. A default form keeps its name; copyForm makes the site's copy of it.`);
  for (const def of [false, true]) {
    const t = await _formWithFields(config, to, def);
    if (t.error) return fail(t.error + ". Send the same call again.");
    if (t.form) return fail(`"${to}" is already the name of ${def ? "a default form" : "a form of this site"}. Ask the user for another name.`);
  }
  const mb = _sbBody(await makeRequest(config, "GET", "/api/v2/users_meta/get", { property: ["database", "key", "value"], property_value: ["subscription_types", "signup_form", from], property_operator: ["=", "=", "="], limit: 100 }, null));
  const plans = mb && mb.status === "success" && Array.isArray(mb.message) ? mb.message.filter((m) => m && m.value === from).map((m) => String(m.database_id)) : [];
  const fr = _sbBody(await makeRequest(config, "PUT", "/api/v2/form/update", null, { form_id: cur.form.form_id, form_name: to }));
  if (!fr || fr.status !== "success") return fail(`The form was not renamed (${(fr && typeof fr.message === "string" && fr.message) || "no answer"}).`);
  const failed = [];
  for (const f of cur.fields) {
    const b = _sbBody(await makeRequest(config, "PUT", "/api/v2/form_fields/update", null, { field_id: f.field_id, form_name: to }));
    if (!b || b.status !== "success") failed.push(`field ${f.field_name || f.field_type} (order ${f.field_order})`);
  }
  for (const id of plans) {
    const b = _sbBody(await makeRequest(config, "PUT", "/api/v2/subscription_types/update", null, { subscription_id: id, signup_form: to }));
    if (!b || b.status !== "success") failed.push(`membership plan ${id}`);
  }
  const out = { status: failed.length ? "partial" : "success", form: { form_id: Number(cur.form.form_id), form_name: to, renamed_from: from }, fields: cur.fields.length, plans_moved: plans.map(Number), note: `A page or widget that names the form in a [form=${from}] shortcode is not changed.` };
  if (failed.length) out.failed = failed;
  return out;
}

const MENU_COPY_SKIP = ["tablesExists", "menu_id", "menu_item_id", "master_id", "menu_order", "revision_timestamp", "is_default", "default_menu_id", "default_menu_item_id"];
const MENU_NAME_RE = /^[A-Za-z0-9_-]{1,35}$/;

function _menuCols(row) {
  const b = {};
  for (const [k, v] of Object.entries(row)) if (!MENU_COPY_SKIP.includes(k) && v !== null && v !== undefined) b[k] = typeof v === "object" ? JSON.stringify(v) : String(v);
  return b;
}

// One menu and its items in the order BD's admin copy walks them: each parent before its children, an item under a parent the
// menu lacks left out as BD leaves it out. A BD default menu's ids read null; default_menu_id and default_menu_item_id name them.
// { menu, items: [{ row, parent }] } (parent: index in items, -1 = top level), { menu: null } or { error }.
async function _menuWithItems(config, name, isDefault) {
  const read = async (path, col, val, limit) => {
    const b = _sbBody(await makeRequest(config, "GET", path, { property: [col, "is_default"], property_value: [val, isDefault ? "true" : "false"], property_operator: ["=", "="], limit }, null));
    if (b && b.status === "error" && / not found$/.test(String(b.message))) return [];
    return b && b.status === "success" && Array.isArray(b.message) && !(Number(b.total) > b.message.length) ? b.message : null;
  };
  const menus = await read("/api/v2/menus/get", "menu_name", name, 10);
  if (!menus) return { error: `could not read the menu "${name}"` };
  const menu = menus.find((r) => r && r.menu_name === name) || null;
  if (!menu) return { menu: null };
  const id = isDefault ? menu.default_menu_id : menu.menu_id;
  const idCol = isDefault ? "default_menu_item_id" : "menu_item_id";
  const old = `this site's version reads the default menu "${name}" without its ids, so it cannot be copied through the API yet`;
  if (!id) return { error: old };
  const rows = await read("/api/v2/menu_items/get", "menu_id", String(id), 250);
  if (!rows) return { error: `could not read the items of "${name}" (up to 250)` };
  const kids = new Map();
  for (const r of rows) {
    if (!r || String(r.menu_id) !== String(id)) continue;
    if (!r[idCol]) return { error: old };
    const p = String(Number(r.master_id) || 0);
    if (!kids.has(p)) kids.set(p, []);
    kids.get(p).push(r);
  }
  const items = [];
  const seen = new Set();
  const walk = (pid, parent) => {
    for (const r of (kids.get(pid) || []).sort((a, b) => (Number(a.menu_order) || 0) - (Number(b.menu_order) || 0) || Number(a[idCol]) - Number(b[idCol]))) {
      if (seen.has(String(r[idCol]))) continue;
      seen.add(String(r[idCol]));
      items.push({ row: r, parent });
      walk(String(r[idCol]), items.length - 1);
    }
  };
  walk("0", -1);
  return { menu, items };
}

// The copy's items in order, each { src, set?, parent } or { add, parent }. An item is named by its number in the source's list
// or by its menu_name when one item has it; a removed item takes its children with it. { seq, added, removed, renumber } or { error }.
function _menuPlan(items, addList, removeList, changeList, src) {
  const label = (r) => String(r.menu_name || "").trim();
  const named = () => `The items of "${src}", numbered: ${items.map((it, k) => `${k + 1} ${label(it.row).slice(0, 40) || "(no menu_name)"}${it.parent > -1 ? ` (in ${it.parent + 1})` : ""}`).join(", ")}.`;
  const ref = (r) => {
    if (r && typeof r === "object" && !Array.isArray(r)) r = r.item !== undefined ? r.item : r.menu_name;
    if (typeof r === "number" || (typeof r === "string" && /^\d+$/.test(r.trim()))) { const n = Number(r); return n >= 1 && n <= items.length ? n - 1 : -1; }
    const hits = typeof r === "string" && r.trim() ? items.map((it, k) => (label(it.row) === r.trim() ? k : -1)).filter((k) => k > -1) : [];
    return hits.length === 1 ? hits[0] : -1;
  };
  const bad = (at, r) => ({ error: `${at} ${JSON.stringify(r === undefined ? null : r)} names no one item of "${src}". ${named()} Send this same call again with those numbers or names.` });
  const given = (v) => v !== undefined && v !== null && String(v).trim() !== "";
  const DROP = ["item", "after_item", "parent", "menu_id", "menu_item_id", "master_id", "menu_order", "revision_timestamp"];
  const cols = (raw) => { const o = {}; for (const [c, v] of Object.entries(raw)) if (!DROP.includes(c) && v !== null && v !== undefined) o[c] = typeof v === "object" ? JSON.stringify(v) : String(v); return o; };
  for (const [k, v] of [["remove_items", removeList], ["change_items", changeList], ["add_items", addList]]) if (v !== undefined && !Array.isArray(v)) return { error: `${k} takes a list.` };
  // An item is hidden by menu_display; menu_active counts only on a menu, so sent on an item it is taken as menu_display.
  for (const [k, v] of [["change_items", changeList], ["add_items", addList]]) for (const [i, raw] of (v || []).entries()) if (raw && typeof raw === "object" && !Array.isArray(raw) && (raw.menu_active !== undefined || raw.menu_display !== undefined)) {
    const f = raw.menu_display !== undefined ? "menu_display" : "menu_active", d = menuItemShown(raw[f]);
    if (d === null) return { error: `${k}[${i}].${f} ${JSON.stringify(raw[f])} is neither shown nor hidden, so nothing was written. A menu item takes menu_display: 1 shown, 0 hidden.` };
    raw.menu_display = d; delete raw.menu_active;
  }
  const known = new Set(["menu_name", "menu_link", "menu_target", "menu_class", "menu_icon", "menu_active", "menu_display"].concat(...items.map((it) => Object.keys(it.row || {}))));
  for (const [k, v] of [["change_items", changeList], ["add_items", addList]]) for (const [i, raw] of (v || []).entries()) {
    const uk = raw && typeof raw === "object" && !Array.isArray(raw) ? Object.keys(raw).find((c) => !DROP.includes(c) && !known.has(c)) : undefined;
    if (uk) return { error: `${k}[${i}].${uk} is not a column of a menu item, so nothing was written. The text an item shows is menu_name. Its columns: ${[...known].filter((c) => !DROP.includes(c)).join(", ")}.` };
  }
  const gone = new Set();
  for (const [i, r] of (removeList || []).entries()) { const k = ref(r); if (k < 0) return bad(`remove_items[${i}]`, r); gone.add(k); }
  items.forEach((it, k) => { if (it.parent > -1 && gone.has(it.parent)) gone.add(k); });
  const nodes = items.map((it) => ({ src: it.row, kids: [] }));
  for (const [i, raw] of (changeList || []).entries()) {
    const k = raw && typeof raw === "object" ? ref(raw.item) : -1;
    if (k < 0) return bad(`change_items[${i}].item`, raw && raw.item);
    if (gone.has(k)) return { error: `change_items[${i}] changes item ${k + 1}, which remove_items leaves out.` };
    nodes[k].set = Object.assign(nodes[k].set || {}, cols(raw));
  }
  const top = [];
  items.forEach((it, k) => { if (!gone.has(k)) (it.parent > -1 ? nodes[it.parent].kids : top).push(nodes[k]); });
  for (const [i, raw] of (addList || []).entries()) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { error: `add_items[${i}] is not an item.` };
    const add = Object.assign({ menu_link: "", menu_display: "1" }, cols(raw));
    if (add.menu_name === undefined) return { error: `add_items[${i}] has no menu_name, the item's text. Send this same call again with menu_name in that entry.` };
    if (given(raw.after_item) && given(raw.parent)) return { error: `add_items[${i}] has both after_item and parent: send one.` };
    const node = { add, kids: [] };
    const at = given(raw.parent) ? "parent" : given(raw.after_item) ? "after_item" : "";
    const k = at ? ref(raw[at]) : -1;
    if (at && k < 0) return bad(`add_items[${i}].${at}`, raw[at]);
    if (at && gone.has(k)) return { error: `add_items[${i}].${at} is item ${k + 1}, which remove_items leaves out.` };
    if (at === "parent") nodes[k].kids.push(node);
    else if (at === "after_item") { const list = items[k].parent > -1 ? nodes[items[k].parent].kids : top; let x = list.indexOf(nodes[k]) + 1; while (x < list.length && list[x].add) x++; list.splice(x, 0, node); }
    else top.push(node);
  }
  const seq = [];
  const flat = (list, parent) => { for (const n of list) { seq.push({ src: n.src, set: n.set, add: n.add, parent }); flat(n.kids, seq.length - 1); } };
  flat(top, -1);
  return { seq, added: (addList || []).length, removed: items.filter((it, k) => gone.has(k)).map((it) => label(it.row) || "(no menu_name)"), renumber: gone.size > 0 || (addList || []).length > 0 };
}

// Synthetic tool: copyMenu — the site's copy of a menu, the menu's columns and every item with its nesting, under the same or a new name.
// The read-back compares values trimmed: BD trims each value it saves.
const NAME_LOOKUP_KINDS = [
  { kind: "menu", path: "/api/v2/menus/get", op: "like", id: "menu_id", name: "menu_name", title: "menu_title", whole: true },
  { kind: "form", path: "/api/v2/form/get", op: "like", id: "form_id", name: "form_name", title: "form_title", whole: true },
  { kind: "widget", path: "/api/v2/data_widgets/get", op: "like", id: "widget_id", name: "widget_name", title: null },
  { kind: "sidebar", path: "/api/v2/sidebars/get", op: "like", id: "sidebar_id", name: "name", title: null, whole: true },
  { kind: "page", path: "/api/v2/list_seo/get", op: "contains", id: "seo_id", name: "filename", title: "title", nickname: "nickname" },
  { kind: "email template", path: "/api/v2/email_templates/get", op: "contains", id: "email_id", name: "email_name", title: "email_subject", whole: true },
  { kind: "membership plan", path: "/api/v2/subscription_types/get", op: "contains", id: "subscription_id", name: "subscription_name", title: null, whole: true },
  { kind: "single image post", path: "/api/v2/data_posts/get", op: "contains", id: "post_id", name: "post_filename", title: "post_title" },
  { kind: "multi image post", path: "/api/v2/users_portfolio_groups/get", op: "contains", id: "group_id", name: "group_filename", title: "group_name" },
];
const NAME_KIND_WORDS = { menu: "menu", nav: "menu", navigation: "menu", navbar: "menu", form: "form", widget: "widget", sidebar: "sidebar", page: "page", "email template": "email template", template: "email template", email: "email template", "membership plan": "membership plan", plan: "membership plan", "single image post": "single image post", "multi image post": "multi image post", post: "post", article: "single image post", album: "multi image post", gallery: "multi image post" };
const KIND_WORD_RE = new RegExp("\\s+(" + Object.keys(NAME_KIND_WORDS).sort((a, b) => b.length - a.length).join("|") + ")\\s*$", "i");
const NAME_STOP_WORDS = new Set(["the", "a", "an", "my", "our", "this", "that", "der", "die", "das", "den", "dem", "des", "ein", "eine", "mein", "meine", "le", "la", "les", "un", "une", "el", "los", "las", "mi"]);

function _nameTokens(v) {
  return String(v ?? "").toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((t) => t && !NAME_STOP_WORDS.has(t) && !NAME_KIND_WORDS[t]);
}

function _tokenSim(a, b) {
  if (a === b) return 1;
  if (a.length >= 3 && b.length >= 3 && (a.startsWith(b) || b.startsWith(a))) return 0.9;
  const d = [];
  for (let i = 0; i <= a.length; i++) d[i] = [i];
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++) d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  return 1 - d[a.length][b.length] / Math.max(a.length, b.length);
}

// How close a record's words are to the user's: each user word against its best record word (typos, partial and
// reordered words), and a small share for how many record words the user covered.
function _nameScore(user, rec) {
  if (!user.length || !rec.length) return 0;
  let sum = 0;
  const used = new Set();
  for (const u of user) {
    let best = 0, at = -1;
    rec.forEach((r, i) => { const s = _tokenSim(u, r); if (s > best) { best = s; at = i; } });
    sum += best;
    if (best >= 0.75) used.add(at);
  }
  return Math.round((0.8 * sum / user.length + 0.2 * used.size / rec.length) * 100) / 100;
}

// A name as the owner reads it: no markup (a header item's icon) or entities (NAME_ENTITIES and numeric, as Butler's
// aicNameText reads them), any case, accents as single letters, invisible characters dropped, spaces collapsed. loose also
// reads curly quotes and dashes as plain ones and sets emoji and arrows aside, for a name typed without them.
const NAME_ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", lsquo: "\u2018", rsquo: "\u2019", ldquo: "\u201C", rdquo: "\u201D", ndash: "\u2013", mdash: "\u2014", hellip: "\u2026" };
function _nameKey(v, loose) {
  let s = String(v ?? "").replace(/<\/?[a-z][^<>]*>/gi, "")
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => { if (e[0] !== "#") return NAME_ENTITIES[e.toLowerCase()] ?? m; const n = /^#x/i.test(e) ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10); return n > 0 && n <= 0x10ffff && (n < 0xd800 || n > 0xdfff) ? String.fromCodePoint(n) : m; });
  s = s.normalize("NFC").replace(/[\u200B\u200C\u200E\u200F\u2060\uFEFF\u00AD]/g, "");
  if (loose) s = s.replace(/[\u2018\u2019\u201A\u201B\u2032\u00B4`]/g, "'").replace(/[\u201C-\u201F\u2033]/g, '"').replace(/[\u2010-\u2015\u2212]/g, "-")
    .replace(/[\p{So}\p{Cs}\u2190-\u21FF\u27F0-\u27FF\u2900-\u297F\uFE0E\uFE0F\u200D\u20E3\u{1F3FB}-\u{1F3FF}\u{E0020}-\u{E007F}]+/gu, " ");
  return s.replace(/[\s\u00A0]+/g, " ").trim().toLowerCase();
}

// One lookup of a name the user wrote across the kinds above. like (merged default models) and contains
// match case-insensitively on site rows and defaults alike; eq and in do not, so exact matching is done here.
// A 401 on any of its reads stops the search and answers as the other tools do.
async function searchByName(config, args) {
  const gate = { unauthorized: false };
  const out = await _searchByNameItems(config, args, gate);
  return gate.unauthorized ? { status: "error", message: "API key error (HTTP 401). Verify the key in BD Admin → Developer Hub, then retry." } : out;
}

// searchByName: the menu it names (a match, or closest) carries its items, label and link, so the next step is not a second
// read. items_menu_id is the menu_id listMenuItems takes for those items; id stays null for a default.
const _sbMenuItemsId = new WeakMap();
const SB_MENU_ITEMS_CAP = 25;
async function _searchByNameItems(config, args, gate) {
  const out = await _searchByNameOnce(config, args, gate);
  if (gate.unauthorized || !out || out.status !== "success") return out;
  const menus = (out.matches || []).filter((m) => m && m.kind === "menu");
  if (out.closest && out.closest.kind === "menu" && !menus.includes(out.closest)) menus.push(out.closest);
  if (!menus.length || menus.length > 2) return out;
  await Promise.all(menus.map(async (m) => {
    const ref = _sbMenuItemsId.get(m);
    if (!ref) return;
    const id = ref.id;
    let b = null;
    try { b = _sbBody(await makeRequest(config, "GET", "/api/v2/menu_items/get", { property: ["menu_id", "is_default"], property_value: [id, ref.def ? "true" : "false"], property_operator: ["=", "="], limit: 100 }, null)); } catch { return; }
    const rows = b && b.status === "success" && Array.isArray(b.message) ? b.message.filter((r) => r && String(r.menu_id) === id)
      : b && b.status === "error" && / not found$/.test(String(b.message)) ? [] : null;
    if (!rows) return;
    Object.assign(m, _menuItemsBrief(rows, Number(b && b.total) > rows.length ? Number(b.total) : rows.length, id, ref.def));
  }));
  // closest is also listed in similar: its items once, under closest.
  if (out.closest && Array.isArray(out.similar)) out.similar = out.similar.map((o) => { if (o !== out.closest || !o.items) return o; const c = Object.assign({}, o); delete c.items; delete c.items_total; delete c.items_menu_id; delete c.items_note; return c; });
  return out;
}

// A menu's items in order, parents first with their sub-items after them: label, link, the parent's label for a sub-item,
// hidden for one visitors do not see. At most SB_MENU_ITEMS_CAP, with a note naming the read for the rest.
function _menuItemsBrief(rows, total, menuId, def = false) {
  const ord = (r) => Number(r.menu_order) || 0;
  const top = rows.filter((r) => !(Number(r.master_id) > 0)).sort((a, b) => ord(a) - ord(b));
  const byParent = new Map();
  for (const r of rows) if (Number(r.master_id) > 0) { const k = String(r.master_id); if (!byParent.has(k)) byParent.set(k, []); byParent.get(k).push(r); }
  const list = [];
  const add = (r, under) => {
    const o = { name: r.menu_name, link: r.menu_link == null ? "" : r.menu_link };
    if (under) o.under = under;
    if (menuItemShown(r.menu_display) === "0") o.hidden = true;
    list.push(o);
    const key = r.menu_item_id != null ? String(r.menu_item_id) : r.default_menu_item_id != null ? String(r.default_menu_item_id) : "";
    for (const c of (key && byParent.get(key) || []).sort((a, b) => ord(a) - ord(b))) add(c, r.menu_name);
  };
  for (const r of top) add(r, "");
  const out = { items: list.slice(0, SB_MENU_ITEMS_CAP), items_total: total, items_menu_id: Number(menuId) };
  if (total > out.items.length) out.items_note = `The first ${out.items.length} of ${total}: listMenuItems property=[menu_id,is_default] property_value=[${menuId},${def}] lists them all.`;
  return out;
}

// listMenuItems filtered by menu_name (an item's label) that matches no item, where the value is the name of exactly one
// menu, the site's own or a default, or else its title: that menu's items, as a menu_id filter lists them, with
// menu_from_name saying so. Two or more menus of that name or title: no items, and menu_from_name lists them all.
// listMenus filtered by menu_name that matches no menu: the menus titled so, with menu_from_title saying so.
// get(query) reads menu items or menus by path. null when it is not that case, so the answer stays as it was.
async function _menuNameAsMenu(get, args, body, tool = "listMenuItems") {
  const empty = body && ((body.status === "success" && Array.isArray(body.message) && !body.message.length) || (body.status === "error" && / not found$/.test(String(body.message))));
  if (!empty || Number(args && args.page) > 1) return null;
  const one = (v) => (Array.isArray(v) ? (v.length === 1 ? v[0] : undefined) : v);
  const prop = one(args && args.property), val = one(args && args.property_value), op = one(args && args.property_operator);
  if (String(prop == null ? "" : prop).trim().toLowerCase() !== "menu_name" || typeof val !== "string" || !val.trim()) return null;
  if (op != null && op !== "" && !["eq", "=", "equals"].includes(String(op).trim().toLowerCase())) return null;
  const name = val.trim();
  const menus = async (col) => {
    let m;
    try { m = _sbBody(await get("/api/v2/menus/get", { property: col, property_value: name, property_operator: "eq", limit: 25 })); } catch { return null; }
    if (m && m.status === "error" && / not found$/.test(String(m.message))) return [];
    return m && m.status === "success" && Array.isArray(m.message) ? m.message.filter((r) => r && String(r[col]).trim().toLowerCase() === name.toLowerCase()) : null;
  };
  const byName = tool === "listMenus" ? [] : await menus("menu_name");
  if (byName === null) return null;
  const byTitle = byName.length ? null : await menus("menu_title");
  if (byTitle && tool === "listMenus") {
    if (!byTitle.length) return null;
    return Object.assign({}, body, { status: "success", message: byTitle, total: byTitle.length, menu_from_title: { note: `No menu is named "${name}" (menu_name is a menu's internal name). ${byTitle.length === 1 ? "This menu is" : `These ${byTitle.length} menus are`} titled "${name}".` } });
  }
  const rows = byName.length ? byName : byTitle || [];
  const own = rows.filter((r) => r.menu_id != null && r.menu_id !== "");
  const found = own.length ? own : rows;
  if (!found.length) return null;
  const col = byName.length ? "name" : "title";
  if (found.length > 1) return { status: "success", message: [], total: 0, menu_from_name: { menus: found.map((r) => ({ menu_id: r.menu_id != null && r.menu_id !== "" ? Number(r.menu_id) : null, default_menu_id: Number(r.default_menu_id) > 0 ? Number(r.default_menu_id) : null, is_default: !(r.menu_id != null && r.menu_id !== ""), menu_name: r.menu_name, menu_title: r.menu_title })),
    note: `No menu item is labelled "${name}" (menu_name filters an item's label). ${found.length} menus have the ${col} "${name}": list one's items with listMenuItems property=[menu_id,is_default] property_value=[its menu_id,false], for a default [its default_menu_id,true], or ask the user which one.` } };
  const row = found[0];
  const isDefault = !(row.menu_id != null && row.menu_id !== "");
  const id = isDefault ? (Number(row.default_menu_id) > 0 ? String(row.default_menu_id) : "") : String(row.menu_id);
  if (!id) return null;
  const q = { property: ["menu_id", "is_default"], property_value: [id, isDefault ? "true" : "false"], property_operator: ["=", "="] };
  for (const k of ["limit", "page", "order_column", "order_type"]) if (args[k] !== undefined) q[k] = args[k];
  let b;
  try { b = await get("/api/v2/menu_items/get", q); } catch { return null; }
  b = _sbBody(b);
  if (b && b.status === "error" && / not found$/.test(String(b.message))) b = { status: "success", message: [], total: 0, current_page: 1, total_pages: 1, next_page: "", prev_page: "" };
  if (!b || b.status !== "success" || !Array.isArray(b.message)) return null;
  b.menu_from_name = { menu_name: row.menu_name, menu_title: row.menu_title, menu_id: Number(id), is_default: isDefault,
    note: `No menu item is labelled "${name}" (menu_name filters an item's label). ${byName.length ? `"${row.menu_name}" is the name` : `"${name}" is the title`} of a menu${isDefault ? ", a default the site has no copy of" : ""}, so these are its items, as listMenuItems property=[menu_id,is_default] property_value=[${id},${isDefault}] lists them.` };
  return b;
}

async function _searchByNameOnce(config, args, gate) {
  const raw = typeof args.name === "string" ? args.name.trim().replace(/\s+/g, " ") : "";
  if (!raw) return { status: "error", message: "name is required: the user's words for the record." };
  const alt = typeof args.english_name === "string" ? args.english_name.trim().replace(/\s+/g, " ") : "";
  const forms = (alt && alt.toLowerCase() !== raw.toLowerCase() ? [raw, alt] : [raw]).map((v) => { const t = v.match(KIND_WORD_RE); return { full: v, base: t ? v.slice(0, t.index) : v, kind: t ? NAME_KIND_WORDS[t[1].toLowerCase()] : "" }; });
  const named = typeof args.kind === "string" && args.kind.trim() ? NAME_KIND_WORDS[args.kind.trim().toLowerCase()] : "";
  if (named === undefined) return { status: "error", message: `kind is one of: ${NAME_LOOKUP_KINDS.map((k) => k.kind).join(", ")}, post.` };
  const kindWords = [named].concat(forms.map((f) => f.kind)).filter(Boolean);
  const words = forms.flatMap((f) => (f.base === f.full ? [f.full] : [f.full, f.base]));
  const norm = (v) => _nameKey(v);
  const wanted = new Set(words.map(norm));
  const hit = (v) => v != null && (wanted.has(norm(v)) || wanted.has(norm(String(v).replace(KIND_WORD_RE, ""))));
  const ofKind = (m) => !kindWords.length || kindWords.some((k) => m.kind === k || m.kind.endsWith(" " + k));
  const written = forms.map((f) => f.kind).filter(Boolean);
  const ofWritten = (m) => !written.length || written.some((k) => m.kind === k || m.kind.endsWith(" " + k));
  let limited = "";
  const get = async (k, col, op, val, limit) => {
    if (gate.unauthorized) return { error: "HTTP 401", limit: true };
    if (limited) return { error: limited, limit: true };
    try {
      const q = col ? { property: col, property_value: val, property_operator: op, limit } : { limit };
      const res = await makeRequest(config, "GET", k.path, q, null);
      if (res && res.status === 401) { gate.unauthorized = true; return { error: "HTTP 401", limit: true }; }
      const b = _sbBody(res);
      if (b && b.status === "success" && Array.isArray(b.message)) return { rows: b.message, cut: Number(b.total) > b.message.length };
      if (b && b.status === "error" && / not found$/.test(String(b.message))) return { rows: [] };
      const err = String((b && (b.errors ? b.errors.join(" ") : b.message)) || "no answer");
      if (err.startsWith("Too many API requests per minute")) { limited = err; return { error: err, limit: true }; }
      return { error: err };
    } catch (e) {
      return { error: String((e && e.message) || e) };
    }
  };
  const find = async (k, col, val, limit) => {
    const r = await get(k, col, k.op, val, limit);
    return r.error && r.error.indexOf("requires a SQL wildcard") > -1 ? get(k, col, "contains", val, limit) : r;
  };
  const limitKinds = new Set();
  const fail = (k, r) => { if (!errors[k.kind]) errors[k.kind] = String(r.error); if (r.limit) limitKinds.add(k.kind); };
  const matches = [], others = new Map(), errors = {}, seen = new Set();
  const take = (k, row, exact) => {
    const id = row[k.id] == null || row[k.id] === "" ? null : Number(row[k.id]);
    const key = k.kind + ":" + (id === null ? "d:" + row[k.name] : id);
    if (seen.has(key)) return;
    const o = { kind: k.kind, id, name: row[k.name] };
    if (k.title) o.title = row[k.title];
    if (k.nickname) o.nickname = row[k.nickname];
    if (row.is_default !== undefined) o.is_default = row.is_default === true || String(row.is_default) === "1" || row.is_default === "true";
    if (row.has_default !== undefined) o.has_default = row.has_default === true;
    if (k.kind === "menu") { const own = id !== null ? id : Number(row.default_menu_id); if (own > 0) _sbMenuItemsId.set(o, { id: String(own), def: id === null }); }
    if (exact && (hit(row[k.name]) || (k.title && hit(row[k.title])) || (k.nickname && hit(row[k.nickname])))) { seen.add(key); matches.push(o); return; }
    if (!exact || !others.has(key)) others.set(key, o);
  };
  const pass = (list) => Promise.all(list.map(async (k) => {
    for (const col of [k.nickname, k.title, k.name].filter(Boolean)) {
      const rs = await Promise.all(forms.map((f) => find(k, col, f.base, 20)));
      const bad = rs.find((r) => r.error);
      if (bad) { fail(k, bad); return; }
      const rows = [].concat(...rs.map((r) => r.rows));
      if (rs.some((r) => r.cut) && !words.some((w) => w.includes(","))) {
        const x = await get(k, col, "in", words.join(","), 20);
        if (x.error) fail(k, x);
        if (x.rows) rows.push(...x.rows);
      }
      for (const row of rows) take(k, row, true);
    }
  }));
  await pass(NAME_LOOKUP_KINDS.filter(ofKind));
  const out = { status: "success", name: raw };
  out.matches = matches.filter(ofKind);
  const kinds = [...new Set(out.matches.map((m) => m.kind))];
  if (!out.matches.length) {
    const users = forms.map((f) => _nameTokens(f.base));
    const probe = [...new Set(users.flat())].filter((t) => t.length >= 3).sort((a, b) => b.length - a.length).slice(0, 2 * forms.length);
    await Promise.all(NAME_LOOKUP_KINDS.filter((k) => !errors[k.kind] && ofKind(k)).map(async (k) => {
      if (k.whole) { await Promise.all([get(k, null, null, null, 100), k.op === "like" ? get(k, "is_default", "eq", "true", 100) : { rows: [], error: "" }]).then((rs) => rs.forEach((r, i) => { if (r.error && (i === 0 || r.limit)) fail(k, r); for (const row of r.rows || []) take(k, row, false); })); return; }
      for (const col of [k.nickname, k.title || k.name].filter(Boolean)) for (const t of probe) { const r = await find(k, col, t, 20); if (r.error) { fail(k, r); return; } for (const row of r.rows || []) take(k, row, false); }
    }));
    const owned = new Set([...others.values()].concat(matches).filter((o) => o.id !== null).map((o) => o.kind + ":" + norm(o.name)));
    // A site copy also answers to its default's title, which users keep calling it after the copy is renamed.
    const aka = new Map();
    for (const o of others.values()) if (o.id === null && owned.has(o.kind + ":" + norm(o.name))) aka.set(o.kind + ":" + norm(o.name), [o.title, o.nickname]);
    // A record the probe found that has the name as written; else one that has it with quotes, dashes and emoji set aside,
    // marked loose: the one such record is the one named, and several are asked about, never acted on.
    const looseWanted = new Set(words.map((w) => _nameKey(w, true)).filter(Boolean));
    const looseHit = (v) => v != null && (looseWanted.has(_nameKey(v, true)) || looseWanted.has(_nameKey(String(v).replace(KIND_WORD_RE, ""), true)));
    const namedBy = (h) => [...others.values()].filter((o) => ofKind(o) && !(o.id === null && owned.has(o.kind + ":" + norm(o.name))) && [o.name, o.title, o.nickname].some(h));
    const asNamed = namedBy(hit);
    const loose = asNamed.length ? [] : namedBy(looseHit);
    // Nothing has the name either way: a record whose full name reads the same with each underscore as a space.
    const spaced = (v) => norm(String(v ?? "").replace(/_/g, " "));
    const full = forms.map((f) => spaced(f.full)).filter(Boolean);
    const exact = asNamed.length || loose.length ? asNamed : namedBy((v) => full.includes(spaced(v)));
    if (exact.length) {
      out.matches = exact;
      const also = [...new Set(exact.map((m) => m.kind))];
      if (also.length > 1) out.message = `"${raw}" names a ${also.join(" and a ")}: ask the user which one.`;
      if (Object.keys(errors).length) out.not_checked = errors;
      return out;
    }
    if (loose.length) {
      out.matches = loose;
      out.loose = true;
      if (loose.length > 1) out.message = `"${raw}" names ${loose.length} records once quotes, dashes, emoji and arrows are set aside: ask the user which one.`;
      if (Object.keys(errors).length) out.not_checked = errors;
      return out;
    }
    // The kind named has no record of that name: the other kinds are asked, so one that has it is listed first in similar.
    if (kindWords.length) await pass(NAME_LOOKUP_KINDS.filter((k) => !ofKind(k)));
    const scored = [...others.values()].filter((o) => ofKind(o) && !(o.id === null && owned.has(o.kind + ":" + norm(o.name)))).map((o) => Object.assign(o, { score: Math.max(...users.map((u) => Math.max(...[o.name, o.title, o.nickname].concat(o.id === null ? [] : aka.get(o.kind + ":" + norm(o.name)) || []).map((v) => _nameScore(u, _nameTokens(v)))))) }));
    const near = scored.filter((o) => o.score >= 0.5 && ofWritten(o)).sort((a, b) => b.score - a.score);
    if (near.length && near[0].score >= 0.8 && (near.length === 1 || near[1].score <= near[0].score - 0.15)) out.closest = near[0];
    out.similar = matches.map((m) => Object.assign(m, { score: 1 })).concat(near).slice(0, 5);
    const looked = NAME_LOOKUP_KINDS.filter((k) => !errors[k.kind] && ofKind(k)).map((k) => k.kind);
    out.message = `No ${looked.length > 1 ? looked.slice(0, -1).join(", ") + " or " + looked[looked.length - 1] : looked[0] || "record"} on this site is named "${raw}".` + (out.closest ? " closest is the one record clearly closest to the words." : out.similar.length ? " similar holds the closest records, best first." : "");
    // A kind asked for that was not searched: why, and no "no record" for it. Only the request limit is worth a retry.
    const stopped = NAME_LOOKUP_KINDS.filter((k) => errors[k.kind] && ofKind(k)).map((k) => k.kind);
    const list = (ks) => (ks.length > 1 ? ks.slice(0, -1).join(", ") + " and " + ks[ks.length - 1] : ks[0]);
    const lim = stopped.filter((kd) => limitKinds.has(kd)), perm = stopped.filter((kd) => !limitKinds.has(kd) && DS_PERMISSION.test(errors[kd]));
    const other = stopped.filter((kd) => !lim.includes(kd) && !perm.includes(kd));
    const why = [lim.length ? `the site's request limit stopped it before ${list(lim)} ${lim.length > 1 ? "were" : "was"} searched (try again in a minute)` : "",
      perm.length ? `this API key may not read ${list(perm)}` : "", other.length ? `the site did not answer for ${list(other)}` : ""].filter(Boolean);
    if (stopped.length) out.message = `The search was not finished: ${why.join("; ")}. Never say there is no record of that name.` + (looked.length ? " " + out.message : "");
  } else if (kinds.length > 1) {
    out.message = `"${raw}" names a ${kinds.join(" and a ")}: ask the user which one.`;
  }
  if (Object.keys(errors).length) out.not_checked = errors;
  return out;
}

// The rows of copy menu menuId, or null when they cannot be read whole.
async function _menuCopyRows(config, menuId) {
  let b = null;
  try { b = _sbBody(await makeRequest(config, "GET", "/api/v2/menu_items/get", { property: "menu_id", property_value: menuId, limit: 250 }, null)); } catch { return null; }
  if (b && b.status === "error" && / not found$/.test(String(b.message))) return [];
  return b && b.status === "success" && Array.isArray(b.message) && !(Number(b.total) > b.message.length) ? b.message.filter((r) => r && String(r.menu_id) === menuId) : null;
}

// The same menu item: parent, name, link and order, with HTML escapes decoded and spaces trimmed.
function _menuItemSame(r, b) {
  const txt = (v) => String(v ?? "").replace(/&(amp|quot|lt|gt|#0?39);/g, (x, e) => ({ amp: "&", quot: '"', lt: "<", gt: ">" })[e] || "'").trim();
  return !!r && String(Number(r.master_id) || 0) === String(Number(b.master_id) || 0) && txt(r.menu_name) === txt(b.menu_name)
    && txt(r.menu_link) === txt(b.menu_link) && String(Number(r.menu_order) || 0) === String(Number(b.menu_order) || 0);
}


// copyMenu's one more look, after its answer: for each item written twice whose held row is still there, at most one
// row of the copy menu that repeats it exactly and that the copy did not hold is a late first write, and is taken away. An
// item whose held row is gone (deleted or re-made since) is left alone. Returns how many were taken away.
async function _menuSecondLook(config, look) {
  const rows = await _menuCopyRows(config, String(look.menu_id));
  if (!rows) { console.error(`copyMenu second look: menu ${look.menu_id} could not be read, nothing taken away`); return 0; }
  const present = new Set(rows.map((r) => String(r.menu_item_id)));
  const held = new Set((look.held || []).map(String));
  const want = (look.items || []).filter((x) => present.has(String(x.id))).map((x) => x.body);
  let gone = 0;
  for (const r of rows) {
    if (held.has(String(r.menu_item_id))) continue;
    const k = want.findIndex((b) => !!b && _menuItemSame(r, b));
    if (k < 0) continue;
    want[k] = null;
    let d = null;
    try { d = _sbBody(await makeRequest(config, "DELETE", "/api/v2/menu_items/delete", null, { menu_item_id: String(r.menu_item_id) })); } catch {}
    if (d && d.status === "success") gone++;
    else console.error(`copyMenu second look: menu ${look.menu_id} item ${r.menu_item_id} is a late double, but the delete was refused`);
  }
  if (gone) { try { await autoRefreshCache(config, "menus"); } catch {} }
  return gone;
}

async function copyMenu(config, args, later) {
  const fail = (message) => ({ status: "error", message: "Nothing was written. " + message });
  const src = typeof args.menu_name === "string" ? args.menu_name.trim() : "";
  if (!src) return fail("menu_name is required: the menu to copy, as listMenus returns it.");
  const dst = typeof args.new_menu_name === "string" && args.new_menu_name.trim() ? args.new_menu_name.trim() : src;
  if (!MENU_NAME_RE.test(dst)) return fail("new_menu_name takes letters, digits, _ and - only, up to 35 characters.");
  const title = typeof args.menu_title === "string" ? args.menu_title.trim() : "";
  // A site request over 8 s is named in slow, so a stalled request is told apart from the rest of the copy.
  const slow = [];
  const timed = async (label, p) => { const t = Date.now(); const r = await p; if (Date.now() - t > 8000) slow.push(`${label} ${Date.now() - t}ms`); return r; };
  const site = await timed("read menu", _menuWithItems(config, src, false));
  if (site.error) return fail(site.error + ". Send the same call again.");
  const master = site.menu ? { menu: null } : await timed("read default menu", _menuWithItems(config, src, true));
  if (master.error) return fail(master.error + ".");
  const source = site.menu ? site : master;
  if (!source.menu) return fail(`"${src}" is not a menu listMenus returns.`);
  if (dst === src && site.menu) return fail(`"${src}" is already this site's own menu (menu_id ${site.menu.menu_id}). Change it with updateMenu and the menu item tools, or send new_menu_name to make a second menu from it.`);
  const plan = _menuPlan(source.items, args.add_items, args.remove_items, args.change_items, src);
  if (plan.error) return fail(plan.error);
  const seq = plan.seq;
  if (dst !== src) {
    const taken = await _menuWithItems(config, dst, false);
    if (taken.error) return fail(taken.error + ". Send the same call again.");
    if (taken.menu) return fail(`A menu named "${dst}" already exists on this site (menu_id ${taken.menu.menu_id}, "${taken.menu.menu_title}"). Ask the user for another new_menu_name.`);
    const mTaken = await _menuWithItems(config, dst, true);
    if (mTaken.menu || /without its ids/.test(mTaken.error || "")) return fail(`"${dst}" is the name of a default menu, and a site menu with that name replaces it on this site. Ask the user for another new_menu_name.`);
    if (mTaken.error) return fail(mTaken.error + ". Send the same call again.");
  }
  const fr = await timed("create menu", _formWrite(config, "POST", "/api/v2/menus/create", Object.assign(_menuCols(source.menu), { menu_name: dst }, title ? { menu_title: title } : {})));
  const rec = fr && fr.status === "success" ? (Array.isArray(fr.message) ? fr.message[0] : fr.message) : null;
  if (!rec || !rec.menu_id) return fail(`The menu was not created (${(fr && typeof fr.message === "string" && fr.message) || "no answer"}).`);
  const failed = new Map();
  const ids = seq.map(() => null);
  // Now and then one item write got no answer for about 60 s, and then was stored. Each write has 15 s. With no answer
  // the copy looks first whether the item is there (never two of the same), and writes it once more only when it is not.
  const ITEM_MS = 15000;
  const again = [];
  const unanswered = new Set();
  const sent = seq.map(() => null);
  // Each row of the copy belongs to one place of the plan: a row is claimed in the same tick it is taken, so two places never
  // take the same row.
  const claimed = new Set();
  const rowOf = (b) => (b && b.status === "success" ? (Array.isArray(b.message) ? b.message[0] : b.message) : null);
  const same = _menuItemSame;
  const copyRows = () => _menuCopyRows(config, String(rec.menu_id));
  const claim = (i, row) => {
    const id = row && row.menu_item_id ? String(row.menu_item_id) : "";
    if (!id || claimed.has(id)) return false;
    claimed.add(id);
    ids[i] = id;
    failed.delete(i);
    return true;
  };
  const adopt = (i, rows) => claim(i, rows.find((r) => !claimed.has(String(r.menu_item_id)) && same(r, sent[i])));
  const write = async (i) => {
    const s = seq[i], it = s.add || s.src;
    const lost = `item ${it.menu_name || i + 1} (place ${i + 1})`;
    const parentId = s.parent > -1 ? ids[s.parent] : "0";
    if (!parentId) { failed.set(i, `${lost}: its parent was not written`); return; }
    const body = Object.assign(s.add ? Object.assign({}, s.add) : Object.assign(_menuCols(s.src), s.set || {}), { menu_id: String(rec.menu_id), master_id: String(parentId), menu_order: plan.renumber || !s.src ? String(i + 1) : String(s.src.menu_order ?? i + 1) });
    sent[i] = body;
    const b = await timed(`write item ${i + 1}`, _formWrite(config, "POST", "/api/v2/menu_items/create", body, ITEM_MS));
    if (b !== null) {
      // An answered write: its row, unless another place took that row from a look (two items alike), then the one left.
      if (claim(i, rowOf(b))) return;
      const rows = rowOf(b) ? await copyRows() : null;
      if (!(rows && adopt(i, rows))) failed.set(i, lost);
      return;
    }
    unanswered.add(i);
    const rows = await copyRows();
    if (rows && adopt(i, rows)) return;
    failed.set(i, lost);
    if (!rows) return;
    again.push(i + 1);
    const b2 = await timed(`write item ${i + 1} again`, _formWrite(config, "POST", "/api/v2/menu_items/create", body, ITEM_MS));
    if (b2 === null) unanswered.add(i);
    else claim(i, rowOf(b2));
  };
  // A level at a time, so every parent's new id exists before its items are written; up to 5 writes at once.
  for (let level = seq.map((s, i) => i).filter((i) => seq[i].parent === -1); level.length; level = seq.map((s, i) => i).filter((i) => level.includes(seq[i].parent))) {
    for (let x = 0; x < level.length; x += 5) await Promise.all(level.slice(x, x + 5).map(write));
  }
  // A write with no answer can still be stored later. Once, at the end: every place still without its row takes a matching row
  // of this copy that no place holds; then a row of this copy's own new menu that repeats a held item and that no place
  // holds is a double, and is taken away (sub-items hang under the held one). Nothing outside this new menu is touched.
  let doubles = 0;
  if (unanswered.size) {
    const rows = await copyRows();
    if (rows) {
      for (let i = 0; i < seq.length; i++) if (!ids[i] && sent[i]) adopt(i, rows);
      for (const r of rows) {
        if (claimed.has(String(r.menu_item_id)) || !sent.some((b, i) => !!b && !!ids[i] && same(r, b))) continue;
        let d = null;
        try { d = _sbBody(await makeRequest(config, "DELETE", "/api/v2/menu_items/delete", null, { menu_item_id: String(r.menu_item_id) })); } catch {}
        if (d && d.status === "success") doubles++;
      }
    }
  }
  const copy = await timed("read back", _menuWithItems(config, dst, false));
  const out = {
    status: failed.size ? "partial" : "success",
    menu: { menu_id: Number(rec.menu_id), menu_name: dst, menu_title: title || source.menu.menu_title, copied_from: src, source: site.menu ? "site menu" : "default menu" },
    items: copy.items ? copy.items.map((x, i) => {
      const r = x.row, s = seq[i] || {};
      const o = { menu_item_id: Number(r.menu_item_id), master_id: Number(r.master_id) || 0, menu_order: Number(r.menu_order), menu_name: String(r.menu_name ?? "").slice(0, 80), menu_link: r.menu_link };
      for (const k of Object.keys(s.add || s.set || {})) if (!(k in o)) o[k] = r[k];
      return s.add ? Object.assign(o, { added: true }) : s.set ? Object.assign(o, { changed: true }) : o;
    }) : null,
  };
  if (plan.removed.length) out.removed = plan.removed;
  if (copy.error || !copy.menu) out.message = "The copy was written but could not be read back.";
  else {
    const d = [];
    for (const [k, v] of Object.entries(_menuCols(source.menu))) if (!(title && k === "menu_title") && k !== "menu_name" && String(v).trim() !== String(copy.menu[k] ?? "").trim()) d.push(`menu ${k}`);
    if (seq.length !== copy.items.length) d.push(`${seq.length} items written, ${copy.items.length} in the copy`);
    seq.forEach((s, i) => {
      const c = copy.items[i];
      if (!c) return;
      const lab = `${s.add ? "added item" : "item"} ${i + 1} (${String((s.add || s.src).menu_name || "").slice(0, 30)})`;
      if (c.parent !== s.parent) d.push(`${lab} parent`);
      for (const [k, v] of Object.entries(s.add || Object.assign(_menuCols(s.src), s.set || {}))) if (String(v).trim() !== String(c.row[k] ?? "").trim()) d.push(`${lab} ${k}`);
      if (!plan.renumber && s.src && String(s.src.menu_order) !== String(c.row.menu_order)) d.push(`${lab} menu_order`);
    });
    out.identical = d.length === 0;
    if (d.length) out.differences = d;
  }
  if (failed.size) out.failed = [...failed.keys()].sort((x, y) => x - y).map((k) => failed.get(k));
  if (again.length) out.written_again = { items: again, note: `${again.length === 1 ? "This item" : "These items"} got no answer in ${ITEM_MS / 1000} s and ${again.length === 1 ? "was" : "were"} not in the copy yet, so written once more${again.some((n) => !ids[n - 1]) ? " (any still without its row is in failed)" : ""}${doubles ? `; ${doubles} double${doubles === 1 ? "" : "s"} taken away` : ""}.` };
  // A first write the site stores only after the copy answered (a stall ends about 62 s after the write began) would leave
  // the item twice: one more look, SECOND_LOOK_MS after the answer, so the copy does not wait (_menuSecondLook).
  const lookFor = again.map((n) => n - 1).filter((i) => ids[i] && sent[i]);
  if (lookFor.length) {
    const look = { menu_id: String(rec.menu_id), held: [...claimed], items: lookFor.map((i) => ({ id: String(ids[i]), body: sent[i] })) };
    if (later) later(look);
    else {
      const t = setTimeout(() => { _menuSecondLook(config, look).catch(() => 0); }, SECOND_LOOK_MS);
      if (t && t.unref) t.unref();
    }
    out.second_look = `In about ${SECOND_LOOK_MS / 1000} s the copy reads this menu once more and takes away a late double of ${lookFor.length === 1 ? "the item" : "the items"} written twice, if one has landed.`;
  }
  if (dst === src) out.note = `This site now uses its own "${dst}" in place of the default menu.`;
  const refresh = await timed("cache refresh", autoRefreshCache(config, "menus"));
  out.cache_refresh = refresh.scheduled ? "scheduled" : refresh.ok ? "done" : `failed: ${refresh.message}. Call refreshSiteCache with scope menus.`;
  if (slow.length) return Object.assign({ slow }, out);
  return out;
}

// updateMembershipPlan: a widget field takes " ", its own side's custom constant, or a site widget name; signup_sidebar takes ""
// (sent to BD as a clear, which ignores an empty value) or a sidebar the site lists; signup_promotion_widget takes 1 to 6; signup_form takes a form
// listForms returns. Returns an error message, or "".
async function _checkPlanDashboardArgs(domain, apiKey, args) {
  if (args.signup_promotion_widget !== undefined && args.signup_promotion_widget !== null && !/^[1-6]$/.test(String(args.signup_promotion_widget).trim())) {
    return `Not changed: signup_promotion_widget takes 1 (Left Slim), 2 (Right Slim), 3 (Left Wide), 4 (Right Wide), 5 (Do Not Display) or 6 (Use Default Setting).`;
  }
  if (args.signup_sidebar !== undefined && args.signup_sidebar !== null) {
    const sb = String(args.signup_sidebar).trim();
    if (sb === "") {
      delete args.signup_sidebar;
      const cl = Array.isArray(args._clear_fields) ? args._clear_fields : [];
      if (cl.indexOf("signup_sidebar") < 0) cl.push("signup_sidebar");
      args._clear_fields = cl;
    } else {
      const found = await _sidebarExists(domain, apiKey, sb);
      if (found === null) return `Not changed: could not check that "${sb}" is one of the site's sidebars (BD did not answer). Send the same call again.`;
      if (!found) return `Not changed: "${sb}" is not a sidebar of this site. signup_sidebar takes "" (No Sidebar) or the exact name of a sidebar from listSidebars (the site's own and the master defaults).`;
      args.signup_sidebar = sb;
    }
  }
  if (args.signup_form !== undefined && args.signup_form !== null) {
    const fm = String(args.signup_form).trim();
    const found = fm === "" ? false : await _formExists(domain, apiKey, fm);
    if (found === null) return `Not changed: could not check that "${fm}" is a form of this site (BD did not answer). Send the same call again.`;
    if (!found) return `Not changed: signup_form takes the exact form_name of a form listForms returns (the site's own or a default form); "${fm}" is not one.`;
    args.signup_form = fm;
  }
  for (const side of ["header", "footer"]) {
    const field = `user_dashboard_${side}_widget`;
    if (args[field] === undefined || args[field] === null) continue;
    const v = String(args[field]);
    if (v.trim() === "") { args[field] = " "; continue; }
    const other = side === "header" ? "dashboard_footer_custom" : "dashboard_header_custom";
    if (v === `dashboard_${side}_custom`) continue;
    if (v === other) return `Not changed: ${field} takes dashboard_${side}_custom, not ${other}.`;
    const found = await _siteWidgetExists(domain, apiKey, v);
    if (found === null) return `Not changed: could not check that "${v}" is one of the site's widgets (BD did not answer). Send the same call again.`;
    if (!found) return `Not changed: "${v}" is not one of the site's own widgets. ${field} takes " " (nothing), dashboard_${side}_custom, or the exact widget_name of a widget from listWidgets property=is_default property_value=false.`;
  }
  return "";
}

async function _findRedirectByOldFilename(domain, apiKey, oldFilename) {
  try {
    const url = new URL(`/api/v2/redirect_301/get`, `https://${domain}`);
    url.searchParams.append("property[]", "old_filename");
    url.searchParams.append("property_value[]", oldFilename);
    url.searchParams.append("property_operator[]", "=");
    url.searchParams.set("limit", "1");
    const resp = await bdFetch(url.toString(), { method: "GET", headers: { "X-Api-Key": apiKey, Accept: "application/json" } });
    if (!resp.ok) return null;
    const body = await resp.json().catch(() => null);
    const rows = (body && Array.isArray(body.message)) ? body.message : [];
    const row = rows.find(r => r && r.old_filename === oldFilename);
    if (!row || !row.redirect_id) return null;
    return { redirect_id: String(row.redirect_id), new_filename: String(row.new_filename || "") };
  } catch { return null; }
}

async function _createDataCategoryRedirect(domain, apiKey, oldFilename, newFilename, seoId) {
  try {
    const existing = await _findRedirectByOldFilename(domain, apiKey, oldFilename);
    if (existing && existing.new_filename === newFilename) {
      return { ok: true, redirect_id: existing.redirect_id };
    }
    if (existing) {
      return await _updateRedirectDestination(domain, apiKey, existing.redirect_id, newFilename);
    }
    const url = new URL(`/api/v2/redirect_301/create`, `https://${domain}`);
    const form = new URLSearchParams();
    form.set("old_filename", oldFilename);
    form.set("new_filename", newFilename);
    form.set("type", "custom");
    form.set("db_id", String(seoId));
    const resp = await bdFetch(url.toString(), {
      method: "POST",
      headers: { "X-Api-Key": apiKey, Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded" },
      body: form.toString(),
    });
    if (!resp.ok) return { ok: false, reason: `HTTP ${resp.status}` };
    const body = await resp.json().catch(() => null);
    if (!body || body.status !== "success") return { ok: false, reason: (body && body.message) || "non-success body" };
    const created = body.message;
    const rid = created && (created.redirect_id || (Array.isArray(created) && created[0] && created[0].redirect_id));
    return { ok: true, redirect_id: rid ? String(rid) : undefined };
  } catch (e) { return { ok: false, reason: e.message }; }
}

async function _updateRedirectDestination(domain, apiKey, redirectId, newFilename) {
  try {
    const url = new URL(`/api/v2/redirect_301/update`, `https://${domain}`);
    const form = new URLSearchParams();
    form.set("redirect_id", redirectId);
    form.set("new_filename", newFilename);
    const resp = await bdFetch(url.toString(), {
      method: "PUT",
      headers: { "X-Api-Key": apiKey, Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded" },
      body: form.toString(),
    });
    if (!resp.ok) return { ok: false, redirect_id: redirectId, reason: `HTTP ${resp.status}` };
    return { ok: true, redirect_id: redirectId };
  } catch (e) { return { ok: false, redirect_id: redirectId, reason: e.message }; }
}

async function _deleteRedirectByOldFilename(domain, apiKey, oldFilename) {
  try {
    const existing = await _findRedirectByOldFilename(domain, apiKey, oldFilename);
    if (!existing) return { ok: true };
    const url = new URL(`/api/v2/redirect_301/delete`, `https://${domain}`);
    const form = new URLSearchParams();
    form.set("redirect_id", existing.redirect_id);
    const resp = await bdFetch(url.toString(), {
      method: "DELETE",
      headers: { "X-Api-Key": apiKey, Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded" },
      body: form.toString(),
    });
    if (!resp.ok) return { ok: false, redirect_id: existing.redirect_id, reason: `HTTP ${resp.status}` };
    return { ok: true, redirect_id: existing.redirect_id };
  } catch (e) { return { ok: false, reason: e.message }; }
}

async function applyDataCategoryGuard(domain, apiKey, toolName, args, currentRecord) {
  if (toolName !== "createWebPage" && toolName !== "updateWebPage") return null;
  if (!args || typeof args !== "object") return null;

  let effective = args.seo_type;
  if (effective === undefined && currentRecord) effective = currentRecord.seo_type;
  const seoType = String(effective || "").toLowerCase();

  if (toolName === "createWebPage" && seoType !== "data_category") {
    const fn = args.filename;
    if (fn === undefined || fn === null || fn === "") {
      return { error: `filename is required when seo_type=${seoType || "content"}. Pass a URL slug (e.g. "about-us"). Only seo_type=data_category creates allow filename to be omitted (the wrapper generates a 10-char placeholder; the public URL routes via the post type's data_filename + category).` };
    }
    // A new content page is full width unless 0 is sent; off is stored empty, as the admin stores it.
    if (seoType === "content" && (args.content_layout === undefined || args.content_layout === null || args.content_layout === "")) args.content_layout = 1;
    else if (String(args.content_layout) === "0") delete args.content_layout;
  }

  if (seoType !== "data_category") {
    if (
      toolName === "updateWebPage" &&
      currentRecord && String(currentRecord.seo_type || "").toLowerCase() === "data_category" &&
      args.seo_id !== undefined && args.seo_id !== null
    ) {
      const oldFilename = currentRecord && typeof currentRecord.filename === "string" ? currentRecord.filename : "";
      const incomingFilename = typeof args.filename === "string" ? args.filename.trim() : undefined;
      const incomingFilenameSet = incomingFilename !== undefined && incomingFilename !== "";
      if (DATA_CATEGORY_FILENAME_RE.test(oldFilename) && !incomingFilenameSet) {
        return { error: `Transitioning seo_id=${args.seo_id} from seo_type=data_category to seo_type=${seoType} requires a new filename. The current filename '${oldFilename}' is a wrapper-managed placeholder and won't render correctly on the new seo_type. Pass filename=<new-slug> on this update — for seo_type=profile_search_results use a BD-router slug like 'country/state/city/top/sub' (apply **Rule: Member search SEO pages**); for seo_type=content use a human slug like 'about-us'.` };
      }
      return {
        strip_orphans: {
          seo_id: String(args.seo_id),
          retire_redirect_for_filename: oldFilename || undefined,
        },
      };
    }
    return null;
  }

  let currentMeta = {};
  if (toolName === "updateWebPage" && args.seo_id !== undefined && args.seo_id !== null) {
    const m = await _readLinkedPostMeta(domain, apiKey, args.seo_id);
    if (m) currentMeta = m;
  }

  const rawIncomingType = args.linked_post_type;
  const rawIncomingCategory = args.linked_post_category;
  const incomingType = typeof rawIncomingType === "string" ? rawIncomingType.trim() : rawIncomingType;
  const incomingCategory = typeof rawIncomingCategory === "string" ? rawIncomingCategory.trim() : rawIncomingCategory;
  if (typeof rawIncomingType === "string" && rawIncomingType !== incomingType) args.linked_post_type = incomingType;
  if (typeof rawIncomingCategory === "string" && rawIncomingCategory !== incomingCategory) args.linked_post_category = incomingCategory;
  const effectiveType = (incomingType !== undefined && incomingType !== null && incomingType !== "")
    ? String(incomingType) : currentMeta.linked_post_type;
  if (!effectiveType) {
    return { error: `seo_type=data_category requires linked_post_type (the post type's data_id). Pass linked_post_type=<data_id>. Discover values via listPostTypes — the data_id field on each row.` };
  }

  const postTypes = await getPostTypesCached(domain, apiKey);
  if (!postTypes) return null;
  const matchedPT = postTypes.find(pt => String(pt.data_id) === effectiveType);
  if (!matchedPT) {
    const sampleIds = postTypes.slice(0, 6).map(pt => `${pt.data_id}=${pt.data_name || pt.system_name || "?"}`).join(", ");
    return { error: `linked_post_type=${effectiveType} doesn't match any post type's data_id on this site. Run listPostTypes to discover valid values (sample: ${sampleIds}${postTypes.length > 6 ? ", ..." : ""}).` };
  }

  let effectiveCategory = (incomingCategory !== undefined && incomingCategory !== null && incomingCategory !== "")
    ? String(incomingCategory) : currentMeta.linked_post_category;
  const autofilled = [];
  if (!effectiveCategory) {
    effectiveCategory = "post_main_page";
    args.linked_post_category = "post_main_page";
    autofilled.push("linked_post_category");
  }

  if (effectiveCategory !== "post_main_page") {
    const cats = _parseFeatureCategories(matchedPT.feature_categories);
    if (cats.length === 0) {
      return { error: `Post type ${matchedPT.data_name || matchedPT.system_name || effectiveType} (data_id=${effectiveType}) has no feature_categories defined. linked_post_category must be 'post_main_page' for this post type, or add categories first via updatePostType.` };
    }
    if (!cats.includes(effectiveCategory)) {
      return { error: `linked_post_category='${effectiveCategory}' isn't a valid category for post type ${matchedPT.data_name || matchedPT.system_name || effectiveType}. Valid options: post_main_page, ${cats.join(", ")}. Categories are case-sensitive and must match exactly.` };
    }
  }

  const claimingPages = await _findPagesByLinkedPostType(domain, apiKey, effectiveType);
  if (claimingPages) {
    const ownSeoId = (args.seo_id !== undefined && args.seo_id !== null) ? String(args.seo_id) : null;
    const conflict = claimingPages.find(p => p.linked_post_category === effectiveCategory && p.seo_id !== ownSeoId);
    if (conflict) {
      return { error: `Pair (linked_post_type=${effectiveType}, linked_post_category=${effectiveCategory}) is already claimed by web page seo_id=${conflict.seo_id}. Each post type + category combo can only host ONE data_category page. To re-pin: updateWebPage seo_id=${conflict.seo_id} seo_type=content (releases the slot), then retry. To repurpose the existing page: updateWebPage seo_id=${conflict.seo_id} with new content.` };
    }
  }

  const destination = _buildDataCategoryDestination(matchedPT, effectiveCategory);
  let filenameGenerated;
  let redirectPending;
  if (destination) {
    if (toolName === "createWebPage") {
      const incomingFilename = typeof args.filename === "string" ? args.filename.trim() : "";
      const conforming = DATA_CATEGORY_FILENAME_RE.test(incomingFilename);
      const finalFilename = conforming ? incomingFilename : _generateDataCategoryFilename();
      args.filename = finalFilename;
      if (!conforming) filenameGenerated = finalFilename;
      redirectPending = { old_filename: finalFilename, new_filename: destination };
    } else if (toolName === "updateWebPage") {
      const currentFilename = currentRecord && typeof currentRecord.filename === "string" ? currentRecord.filename : "";
      const incomingFilenameRaw = args.filename;
      const incomingFilename = typeof incomingFilenameRaw === "string" ? incomingFilenameRaw.trim() : undefined;
      const filenameTouched = incomingFilename !== undefined;
      const candidate = filenameTouched ? incomingFilename : currentFilename;
      const conforming = DATA_CATEGORY_FILENAME_RE.test(candidate);
      if (!conforming) {
        const fresh = _generateDataCategoryFilename();
        args.filename = fresh;
        filenameGenerated = fresh;
        redirectPending = {
          old_filename: fresh,
          new_filename: destination,
          old_filename_replaced: currentFilename || undefined,
        };
      } else if (filenameTouched && incomingFilename !== currentFilename) {
        redirectPending = {
          old_filename: candidate,
          new_filename: destination,
          old_filename_replaced: currentFilename || undefined,
        };
      } else {
        redirectPending = { old_filename: candidate, new_filename: destination };
      }
    }
  }

  return {
    autofilled: autofilled.length > 0 ? autofilled : undefined,
    pair_validated: { linked_post_type: effectiveType, linked_post_category: effectiveCategory },
    redirect_pending: redirectPending,
    filename_generated: filenameGenerated,
  };
}

// Free-form RGB color fields on createWebPage / updateWebPage. BD's hero
// templates expect `rgb(R, G, B)` literally — hex codes (#ffffff), named
// colors (white), and rgba(...) all break the CSS variable interpolation
// BD uses to render these values. The spec descriptions say "RGB format
// ONLY" but agents pass hex anyway. Reject anything that isn't `rgb(R, G, B)`
// with channels in [0, 255]. Whitespace inside the parens is permitted
// (rgb(0,0,0) and rgb(0, 0, 0) both render correctly). Reject-don't-coerce
// to keep parity with the enum validator.
const HERO_RGB_FIELDS = new Set([
  "h1_font_color",
  "h2_font_color",
  "hero_content_font_color",
  "hero_content_overlay_color",
]);
const RGB_PATTERN = /^rgb\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})\s*\)$/i;
function validateRgbColorsInArgs(toolName, args) {
  if (!HERO_ENUM_TOOLS.has(toolName) || !args || typeof args !== "object") return null;
  for (const field of HERO_RGB_FIELDS) {
    const v = args[field];
    if (v === undefined || v === null || v === "") continue;
    const s = String(v).trim();
    const m = s.match(RGB_PATTERN);
    if (!m) {
      return `${field} must be in rgb(R, G, B) format (e.g. "rgb(0, 0, 0)" or "rgb(255,255,255)") — you sent: "${s}". BD's hero templates only accept rgb() — hex codes, named colors, and rgba() all break rendering.`;
    }
    for (let i = 1; i <= 3; i++) {
      const channel = Number(m[i]);
      if (!Number.isFinite(channel) || channel < 0 || channel > 255) {
        return `${field} channel ${i} out of range (0-255): "${m[i]}" in "${s}".`;
      }
    }
  }
  return null;
}

// Widget name format validator. BD does not enforce uniqueness OR character
// sanity on widget_name, but `[widget=Name]` shortcode resolution gets fragile
// fast with special chars (URL parsing, HTML attribute escaping, BD's own
// shortcode parser). Restrict to a safe character class up front:
//   [A-Za-z0-9 \-+_]+   alphanumeric + space + hyphen + plus + underscore.
// `+` and `_` are allowed because some legacy BD widgets carry them in names.
// Mirrored byte-for-byte in Worker `src/index.ts`. Keep in sync.
const WIDGET_NAME_PATTERN = /^[A-Za-z0-9 \-+_]+$/;
const WIDGET_NAME_TOOLS = new Set(["createWidget", "updateWidget"]);
function validateWidgetNameInArgs(toolName, args) {
  if (!WIDGET_NAME_TOOLS.has(toolName) || !args || typeof args !== "object") return null;
  const v = args.widget_name;
  if (v === undefined || v === null || v === "") return null;
  const s = String(v).trim();
  if (!WIDGET_NAME_PATTERN.test(s)) {
    return `widget_name must contain only letters, numbers, spaces, hyphens, plus, and underscores — you sent: "${s}". Special characters (slashes, quotes, dots, ampersands, brackets, etc.) break [widget=Name] shortcode resolution. Pick a name like "Mortgage Calculator", "Service-Card-v2", or "C++ Course".`;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Money / price field validator
// ---------------------------------------------------------------------------
//
// All BD price/amount fields are USD-denominated, non-negative, max 2
// decimals (cents). BD does NOT validate format server-side: negatives slip
// through (undefined billing-engine behavior), and 3+ decimals get truncated
// or stored verbatim and break downstream rounding.
//
// To extend coverage when BD adds new price fields, just append the field
// name to MONEY_FIELDS — the validator runs on every dispatch and only acts
// on fields actually present in args.
const MONEY_FIELDS = new Set([
  "lead_price",          // top/sub category and membership plan
  "monthly_amount",      // membership plan — billed every 30 days
  "quarterly_amount",    // membership plan — billed every 3 months
  "semiyearly_amount",   // membership plan — billed every 6 months
  "yearly_amount",       // membership plan — billed every 12 months
  "biennially_amount",   // membership plan — billed every 2 years
  "triennially_amount",  // membership plan — billed every 3 years
  "initial_amount",      // membership plan — one-time setup fee
]);
function validateMoneyInArgs(args) {
  if (!args || typeof args !== "object") return null;
  for (const field of MONEY_FIELDS) {
    const v = args[field];
    if (v === undefined || v === null || v === "") continue;
    const n = Number(v);
    if (!Number.isFinite(n)) {
      return `${field} must be a number (got "${v}").`;
    }
    if (n < 0) {
      return `${field} must be >= 0 (got ${v}). BD's billing engine has undefined behavior on negative prices.`;
    }
    // Reject 3+ decimal places. Use string check, not Number arithmetic
    // (floating-point can lose digits — 1.005 -> 1.005 stored as 1.00499...).
    const s = String(v);
    const dot = s.indexOf(".");
    if (dot >= 0 && s.length - dot - 1 > 2) {
      return `${field} must have at most 2 decimal places (got "${v}"). BD stores prices as cents — extra decimals are silently truncated, breaking downstream rounding.`;
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Filter-value SQL-injection-shape guard
// ---------------------------------------------------------------------------
//
// BD's filter parser silently DROPS filters whose `property_value` matches
// a pattern its sanitizer chokes on, then returns the FULL (unfiltered)
// table — same data-leak shape as path-param `id=-1`. Verified live: a
// value of `' OR 1=1--` returned all 26 rows on a 1-row-expected query.
//
// Trade-off: legitimate filter values can contain apostrophes (`O'Brien`,
// `Bob's Burgers`) and we don't want to break those. So we reject only the
// canonical SQL-injection patterns (`OR 1=1`, `; DROP`, `UNION SELECT`,
// `-- ` followed by content, `/* ... */` comments). Plain apostrophes pass.
// If BD silently drops a legit-apostrophe filter, the agent will see empty
// results and can switch to `LIKE` or fuzzy search — visible failure path.
const SQLI_PATTERNS = [
  /\bOR\s+\d+\s*=\s*\d+/i,    // OR 1=1
  /\bAND\s+\d+\s*=\s*\d+/i,   // AND 1=1
  /\bUNION\s+SELECT\b/i,
  /\bDROP\s+(?:TABLE|DATABASE)\b/i,
  /\bINSERT\s+INTO\b/i,
  /;\s*(?:DROP|DELETE|UPDATE|INSERT)\b/i,
  /--\s/,                       // -- followed by space (SQL line comment)
  /\/\*[\s\S]*?\*\//,           // /* ... */ block comment
];
// BD reads a comma in an eq value as a list and refuses it, so a title with a comma could not be matched exactly. The
// filter is sent as contains on the value's longest comma-free part; commaEqFilter then keeps the rows equal to the whole value.
function commaEqRewrite(q) {
  const sfx = Array.isArray(q["property[]"]) ? "[]" : "";
  const P = "property" + sfx, V = "property_value" + sfx, O = "property_operator" + sfx;
  const arr = Array.isArray(q[P]);
  const props = arr ? q[P] : q[P] !== undefined ? [q[P]] : [];
  const vals = arr ? (Array.isArray(q[V]) ? q[V] : []) : [q[V]];
  const ops = arr ? (Array.isArray(q[O]) ? q[O] : []) : [q[O]];
  const exact = [];
  props.forEach((p, i) => {
    const v = vals[i];
    const op = String(ops[i] === undefined || ops[i] === null ? "=" : ops[i]).toLowerCase();
    if (typeof v !== "string" || v.indexOf(",") < 0 || (op !== "=" && op !== "eq")) return;
    const part = v.split(",").map((s) => s.trim()).sort((a, b) => b.length - a.length)[0];
    if (!part || part.length < 3) return;
    exact.push({ field: String(p), value: v });
    if (arr) {
      q[V][i] = part;
      if (!Array.isArray(q[O])) q[O] = props.map(() => "=");
      q[O][i] = "contains";
    } else {
      q[V] = part;
      q[O] = "contains";
    }
  });
  return exact.length ? exact : null;
}
function commaEqFilter(result, exact) {
  const b = result && result.body;
  if (!b || typeof b !== "object" || b.status !== "success" || !Array.isArray(b.message)) return;
  b.message = b.message.filter((r) => r && exact.every((x) => String(r[x.field] === undefined || r[x.field] === null ? "" : r[x.field]) === x.value));
  b.total = b.message.length;
  b.exact_match = `${exact.map((x) => x.field).join(", ")} matched exactly; BD reads a comma as a list, so this page was searched by part of the value and filtered here.`;
}

function validateFilterValuesInArgs(args) {
  if (!args || typeof args !== "object") return null;
  const check = (label, val) => {
    if (val === undefined || val === null || val === "") return null;
    if (Array.isArray(val)) {
      for (let i = 0; i < val.length; i++) { const e = check(`${label}[${i}]`, val[i]); if (e) return e; }
      return null;
    }
    const s = String(val);
    for (const pat of SQLI_PATTERNS) {
      if (pat.test(s)) {
        return `${label} contains SQL-injection-shape pattern. BD's filter parser silently drops these and returns the FULL unfiltered result set, which is a data-leak risk. Got: "${s.slice(0, 80)}". If you intended to search for text containing operators or comments, use property_operator=LIKE with a simpler value.`;
      }
    }
    return null;
  };
  const e1 = check("property_value", args.property_value);
  if (e1) return e1;
  const arr = args["property_value[]"];
  if (Array.isArray(arr)) {
    for (let i = 0; i < arr.length; i++) {
      const e = check(`property_value[${i}]`, arr[i]);
      if (e) return e;
    }
  }
  return null;
}

// Filter operator enum guard. BD's filter parser silently substitutes
// unsupported operators (`!=`, `<>`, `IN`, `NOT IN`, `LIKE BINARY`, etc.)
// with `=` semantics and returns the wrong result set with no warning. Same
// false-success class as the SQLi-shape filter bug. The OpenAPI spec declares
// the valid set in `components.parameters.property_operator.enum`, but Zod's
// generated tool schema strips enum constraints from string properties, so
// runtime enforcement is the only line of defense. Reject with the documented
// enum so the agent can switch to a supported operator (`LIKE`, range ops).
// Verified live 2026-04-30 against find-fitness-pros.directoryup.com. BD's WAF
// strips `<`, `>`, `<>`, `%` from URL params before PHP sees them, so symbol
// inequality forms are unreachable on this endpoint — word-form aliases are
// canonical. `=` and `!=` survive the WAF and are accepted server-side; kept
// for back-compat. PR 5166 hardening: BD returns clean errors for unknown
// operators, CSV-on-single-value, between range/cardinality violations, and
// like-without-wildcard — no more silent fallback to `=`. PR 5183 adds the
// substring/calendar/relative/length/null operators below and fixes `is_null`.
// Date filtering: use `year_eq`/`month_eq`/`day_eq` (+`not_`) or
// `since_days`/`until_days`; `gt`/`gte`/`lt`/`lte`/`between` mis-compare
// ISO-stored dates and `since_date`/`until_date`/`between_dates` are
// BD-broken, so they are excluded for date use.
const FILTER_OPERATOR_ALLOWED = new Set([
  "eq", "ne", "neq", "lt", "lte", "gt", "gte",
  "=", "!=",
  "in", "not_in",
  "between",
  "like", "not_like", "LIKE",
  "is_null", "is_not_null", "is_set", "is_not_set",
  "contains", "not_contains", "starts_with", "not_starts_with", "ends_with", "not_ends_with",
  "year_eq", "not_year_eq", "month_eq", "not_month_eq", "day_eq", "not_day_eq",
  "since_days", "until_days",
  "length_eq", "length_lt", "length_gt", "length_between",
]);

// The filter triplet — a single value, or parallel arrays for multi-condition AND.
const FILTER_TRIPLET_KEYS = new Set(["property", "property_value", "property_operator"]);

// A long text with no line break of its own and several written-out \n was escaped twice by the AI client. Saved as
// sent, a BD site strips the backslash and prints each one as a stray "n". Mutates args in place.
function unescapeDoubledLineBreaks(args) {
  if (!args || typeof args !== "object") return;
  for (const k of Object.keys(args)) {
    const v = args[k];
    if (typeof v !== "string" || v.length <= 200 || v.includes("\n") || v.split("\\n").length <= 3) continue;
    args[k] = v.replace(/\\([rnt])/g, (_m, c) => (c === "n" ? "\n" : c === "t" ? "\t" : ""));
  }
}

// getAddOnInfo("<add-on>","<id>") in site code names an add-on widget by a 32-character id. Retyped a character short
// or long, BD finds no widget and the add-on prints nothing (an empty phone button, an empty [widget=]).
function addOnIdProblem(args) {
  if (!args || typeof args !== "object") return "";
  for (const k of Object.keys(args)) {
    const v = args[k];
    if (typeof v !== "string" || !v.includes("getAddOnInfo(")) continue;
    for (const m of v.matchAll(/getAddOnInfo\(\s*["']([A-Za-z0-9_]+)["']\s*,\s*["']([^"']*)["']/g)) {
      if (!/^[a-f0-9]{32}$/.test(m[2])) return `Not saved: in ${k}, getAddOnInfo("${m[1]}", "${m[2]}") has an id of ${m[2].length} characters. That id is 32 characters and is copied unchanged from the stored code; with any other value the add-on prints nothing. Read the stored code and send the id as it is there, or change the code with replace.`;
    }
  }
  return "";
}

// Some MCP clients JSON-stringify array args (a `["a","b"]` array arrives as the
// literal string). Parse a stringified array back on the filter triplet so the
// compound-filter path sees a real array, and coerce numeric values to strings
// (ids arrive as numbers; BD's query layer is string-typed). Mutates args in place.
function coerceStringifiedFilterArrays(args) {
  if (!args || typeof args !== "object") return;
  for (const k of FILTER_TRIPLET_KEYS) {
    const v = args[k];
    if (typeof v === "string" && v.length > 1 && v[0] === "[" && v[v.length - 1] === "]") {
      try {
        const parsed = JSON.parse(v);
        if (Array.isArray(parsed)) args[k] = parsed.map((x) => String(x));
      } catch (e) { /* leave as-is; validators handle a genuine string */ }
    } else if (Array.isArray(v)) {
      args[k] = v.map((x) => String(x));
    } else if (typeof v === "number" || typeof v === "boolean") {
      // BD's query layer is string-typed; numbers and booleans stringify to match.
      args[k] = String(v);
    }
  }
}

// BD pairs the triplet positionally (Nth property <-> Nth value <-> Nth operator), so
// array legs must be equal length. Returns an error string, or null if OK.
function validateFilterArrayParity(args) {
  if (!args) return null;
  const lens = ["property", "property_value", "property_operator"]
    .map((k) => (Array.isArray(args[k]) ? args[k].length : null))
    .filter((n) => n !== null);
  if (lens.length === 0) return null;
  if (new Set(lens).size > 1) {
    return "property, property_value, and property_operator arrays must be the same length — each condition needs one of each, paired by position. Each slot holds ONE condition's value; a CSV OR-list (contains/in) stays inside its single slot.";
  }
  return null;
}

// The six merged list tools (Rule: Default-merge models): one like / contains value finds a substring, one not_like /
// not_contains value excludes it. One BD read matches a substring with like, the other only with contains (there like needs
// a % the WAF strips, and a value with _ runs as a pattern): like is sent, and contains when the read is the second one.
const MERGED_LIST_TOOLS = new Set(["listWidgets", "listForms", "listFormFields", "listSidebars", "listMenus", "listMenuItems"]);
function mergedListOperators(tool, args) {
  const a = args, ops = Array.isArray(a.property_operator) ? a.property_operator : [a.property_operator], vals = Array.isArray(a.property_value) ? a.property_value : [a.property_value];
  if (vals.length > ops.length && ops.length === 1 && /^(not_)?in$/i.test(String(ops[0]))) { a.property_value = vals.join(","); return null; }
  if (vals.length > ops.length) return `property_value has ${vals.length} values for ${ops.length} property_operator on ${tool}: send one value per call, or a comma list with in / not_in.`;
  for (let k = 0; k < ops.length; k++) {
    const l = String(ops[k]).toLowerCase();
    if (l !== "contains" && l !== "not_contains" && l !== "like" && l !== "not_like") continue;
    if (String(vals[k] === undefined ? "" : vals[k]).indexOf(",") > -1) return `property_operator ${l} with a comma in property_value is not supported on ${tool}: send one value per call, without a comma.`;
    ops[k] = l === "contains" || l === "like" ? "like" : "not_like";
  }
  if (Array.isArray(a.property_operator)) a.property_operator = ops; else if (a.property_operator !== undefined) a.property_operator = ops[0];
  return null;
}
// Returns a copy of q with like / not_like as contains / not_contains, or null when q has neither.
function likeAsContains(q) {
  let n = 0;
  const swap = (o) => { const l = String(o).toLowerCase(); if (l === "like" || l === "not_like") n++; return l === "like" ? "contains" : l === "not_like" ? "not_contains" : o; };
  const alt = Object.assign({}, q, { property_operator: Array.isArray(q.property_operator) ? q.property_operator.map(swap) : swap(q.property_operator) });
  return n ? alt : null;
}
// One-row like with a plain value on the same column: BD refuses it only on the read where contains matches substrings.
function likeProbe(q) {
  const i = [].concat(q.property_operator).findIndex((o) => /^(not_)?like$/i.test(String(o)));
  return { property: [].concat(q.property)[i], property_value: "a", property_operator: "like", limit: 1 };
}
function validateFilterOperatorInArgs(args) {
  if (!args || typeof args !== "object") return null;
  const check = (label, val) => {
    if (val === undefined || val === null || val === "") return null;
    if (Array.isArray(val)) {
      for (let i = 0; i < val.length; i++) { const e = check(`${label}[${i}]`, val[i]); if (e) return e; }
      return null;
    }
    const s = String(val);
    // BD's operator parser is case-insensitive — match the same way to avoid
    // rejecting `EQ` / `Between` etc. that BD itself accepts.
    const lower = s.toLowerCase();
    const ok = FILTER_OPERATOR_ALLOWED.has(s) || FILTER_OPERATOR_ALLOWED.has(lower);
    if (!ok) {
      return `${label}='${s}' is not a supported filter operator. Allowed (case-insensitive): eq, ne/neq, lt, lte, gt, gte, in, not_in, between, like, not_like, is_null, is_not_null, is_set, is_not_set, contains, not_contains, starts_with, not_starts_with, ends_with, not_ends_with, year_eq, not_year_eq, month_eq, not_month_eq, day_eq, not_day_eq, since_days, until_days, length_eq, length_lt, length_gt, length_between. Symbol forms <, >, <>, % are stripped by BD's WAF — use word-form aliases. For date columns use year_eq/month_eq/day_eq or since_days/until_days; gt/gte/lt/lte/between mis-compare ISO-stored dates.`;
    }
    return null;
  };
  const e1 = check("property_operator", args.property_operator);
  if (e1) return e1;
  const arr = args["property_operator[]"];
  if (Array.isArray(arr)) {
    for (let i = 0; i < arr.length; i++) {
      const e = check(`property_operator[${i}]`, arr[i]);
      if (e) return e;
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// 0/1 integer-enum validator
// ---------------------------------------------------------------------------
//
// 48 BD fields declare `enum: [0, 1]` in the schema but BD's runtime accepts
// arbitrary integers (verified live: `specialty=42` stored as-is). Front-end
// logic that branches on `=== 1` then silently treats 42 as truthy, and
// analytics counting `= 1` rows miss it. List auto-derived from the spec
// (excluding `active` which is multi-value `1`-`6` on users + `[0,1]` on
// other tables — too ambiguous to validate without per-tool routing).
// Excluded by user-confirmed semantics:
// - active: multi-value 1-6 on users (not [0,1])
// - status: wrapper-managed below (always 1 on createMultiImagePostPhoto)
// - content_layout: 1 = on; empty or 0 = off (the admin stores empty, an API update cannot store empty)
// - post_status / group_status: 0, 1, OR 3 (3 = pending admin moderation)
const BOOLEAN_INT_FIELDS = new Set([
  "auto_geocode", "auto_image_import", "auto_match",
  "category_active", "category_ignore_search_priority",
  "create_new_categories", "data_active", "definitive",
  "enable_search_results_map", "field_required", "form_email_on", "full",
  "hero_hide_banner_ad", "hero_link_target_blank",
  "hide_biennially_amount", "hide_billing_links", "hide_footer",
  "hide_from_menu", "hide_header", "hide_header_links",
  "hide_initial_amount", "hide_monthly_amount", "hide_notifications",
  "hide_parent_accounts", "hide_quarterly_amount", "hide_reviews_rating_options",
  "hide_semiyearly_amount", "hide_specialties", "hide_top_right",
  "hide_triennially_amount", "hide_yearly_amount",
  "limit_available", "menu_active",
  "post_type_cache_system",
  "recommend", "searchable", "send_email_notifications",
  "send_lead_email_notification", "show_form", "signature",
  "specialty", "sub_active", "unsubscribe_link",
]);
function validateBooleanIntInArgs(args) {
  if (!args || typeof args !== "object") return null;
  for (const field of BOOLEAN_INT_FIELDS) {
    const v = args[field];
    if (v === undefined || v === null || v === "") continue;
    const s = String(v);
    if (s !== "0" && s !== "1") {
      return `${field} must be 0 or 1 (got "${s}"). BD does NOT validate this server-side — it stores arbitrary integers verbatim, which silently break front-end branching and analytics that expect 0/1.`;
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// YYYYMMDDHHmmss datetime field validator
// ---------------------------------------------------------------------------
//
// BD's datetime columns (`date_updated`, `signup_date`, `last_login`, etc.)
// are 14-char varchars expecting `YYYYMMDDHHmmss` packed digits. BD does NOT
// validate format server-side — it silently truncates anything longer to fit
// the column, producing garbage like "2026-04-25 10:" from the agent's
// "2026-04-25 10:00:00" ISO input. Admin UI's "Last Update" sort then breaks
// because the truncated value isn't sortable as a real timestamp.
//
// The set of fields below is the union of all BD endpoints declaring
// `Format: YYYYMMDDHHmmss` in their parameter descriptions. Validating only
// when the field is provided (these are usually optional / auto-maintained;
// agents pass them for migration/backfill).
const DATETIME_14_FIELDS = new Set([
  "date_updated", "date_added", "date_created", "date",
  "signup_date", "last_login",
  "post_live_date", "post_start_date", "post_expire_date",
  "lead_matched", "lead_updated",
]);
function validateDatetime14InArgs(args) {
  if (!args || typeof args !== "object") return null;
  for (const field of DATETIME_14_FIELDS) {
    const v = args[field];
    if (v === undefined || v === null || v === "") continue;
    const s = String(v);
    if (!/^\d{14}$/.test(s)) {
      return `${field} must be 14 digits in YYYYMMDDHHmmss format (e.g. "20260425143022"). Got: "${s}". BD does NOT validate this server-side — it silently truncates longer values to fit the 14-char column, producing corrupted timestamps that break admin-UI sort and cache invalidation.`;
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Form-write invariant validators.
//
// 5 silent-failure paths the wrapper actively refuses on createForm /
// updateForm / createFormField / updateFormField. See Rule: Forms §
// Wrapper-enforced invariants for the agent-facing contract. Each returns
// a non-null error string when the call should be refused; null = pass.
//
// Mirrored byte-for-byte from Worker src/index.ts. Keep in sync.
// ---------------------------------------------------------------------------

const FIELD_REQUIRED_FORBIDDEN = new Set(["HoneyPot", "HTML", "Tip", "Button"]);
// Note: Hidden is intentionally NOT in this set; its value comes from field_text
// at render time, so the requirement is always satisfied. See Rule: Forms §
// Field anatomy → Hidden field_type.

// Authoritative field_type enum mirrored from bd-api.json (createFormField /
// updateFormField). Strict case match — BD's form renderer switches on exact
// spelling; "button" vs "Button" can produce subtly different output.
// `textarea` is the lone lowercase value (BD legacy).
const FIELD_TYPE_ENUM = new Set([
  "Checkbox", "Select", "Radio", "YesNo",
  "Custom", "Email", "HTML", "Button", "Textbox", "textarea", "Url",
  "Date", "DateTimeLocal", "File",
  "FroalaEditor", "FroalaEditorUserUpload", "FroalaEditorUserUploadPreMadeElem", "FroalaEditorAdmin",
  "Tip", "Hidden", "Country", "State", "Number", "Password",
  "Phone", "CountryCodePhone", "Pricebox", "ReCaptcha", "HoneyPot", "Category", "Years",
]);

// Binary 0/1 flag fields on createFormField / updateFormField. Empty/absent
// passes through (BD applies its own per-field default — varies, e.g. grid
// defaults 1, search defaults 0). Refuse only when present-and-not-binary.
const FORM_FIELD_BINARY_FLAGS = [
  "field_required", "field_input_view", "field_display_view",
  "field_email_view", "field_search_view", "field_grid_view",
  "field_input_view_admin_only",
];

// Truthy-string normalization for the `field_required` flag. Agents may send
// the value as integer (1), string ("1"), boolean (true), or word ("yes").
// Coerce all permissive truthy values to "1" so the case-sensitive forbidden-
// type check below cannot be bypassed via type coercion.
function _normalizeRequiredFlag(v) {
  if (v === undefined || v === null || v === "") return "0";
  if (v === 1 || v === "1" || v === true) return "1";
  if (v === 0 || v === "0" || v === false) return "0";
  const s = String(v).trim().toLowerCase();
  if (s === "true" || s === "yes" || s === "y" || s === "on") return "1";
  if (s === "false" || s === "no" || s === "n" || s === "off") return "0";
  const n = Number(s);
  if (!Number.isNaN(n)) return n === 0 ? "0" : "1";
  return "0";
}

function validateRedirectFormPair(toolName, args) {
  if (toolName !== "createForm" && toolName !== "updateForm") return null;
  if (!args || typeof args !== "object") return null;
  // Case-insensitive — BD accepts "redirect" / "REDIRECT" / "Redirect" the
  // same way; case-sensitive compare here would let mixed-case inputs slip.
  const actionType = String(args.form_action_type ?? "").trim().toLowerCase();
  if (actionType !== "redirect") return null;
  const target = String(args.form_target ?? "").trim();
  if (!target) {
    return "form_action_type=redirect requires a non-empty form_target URL. Without form_target, BD accepts the call but submissions silently go nowhere on submit. See Rule: Forms § Form-level recipe.";
  }
  return null;
}

// Strict case-sensitive enum check on field_type. Spec ships the enum but
// jsonSchemaToZodShape doesn't translate JSON `enum` arrays into Zod
// constraints, so without this guard typos like "button"/"buttons"/"text"
// pass to BD which then renders unpredictably. Only enforced on create
// (update may omit field_type).
function validateFieldType(toolName, args) {
  if (toolName !== "createFormField" && toolName !== "updateFormField") return null;
  if (!args || typeof args !== "object") return null;
  const v = args.field_type;
  if (v === undefined || v === null || v === "") return null;
  if (typeof v !== "string") {
    return `field_type must be a string. See Rule: Forms § Field anatomy.`;
  }
  const fieldType = v.trim();
  if (!FIELD_TYPE_ENUM.has(fieldType)) {
    return `field_type=${fieldType} is not a valid value. Use one of: ${Array.from(FIELD_TYPE_ENUM).join(", ")}. Note: most are TitleCase but \`textarea\` is lowercase. See Rule: Forms § Field anatomy.`;
  }
  // Write canonical (trimmed) value back so BD's case-sensitive renderer sees
  // the exact enum string, not " Button " with stray whitespace.
  args.field_type = fieldType;
  return null;
}

// Refuse Hidden field_type with empty field_name OR empty field_text. Hidden
// has no UI to fill the value at submit — it posts whatever sits in
// field_text under the field_name key. Without both, BD stores a row that
// posts nothing. Per Rule: Forms § Field anatomy → Hidden field_type.
function validateHiddenFieldRequirements(toolName, args) {
  if (toolName !== "createFormField" && toolName !== "updateFormField") return null;
  if (!args || typeof args !== "object") return null;
  if (typeof args.field_type !== "string" || args.field_type.trim() !== "Hidden") return null;
  const fieldName = typeof args.field_name === "string" ? args.field_name.trim() : "";
  const fieldText = typeof args.field_text === "string" ? args.field_text.trim() : "";
  if (!fieldName) {
    return "field_type=Hidden requires a non-empty string field_name (the form posts the value under this key). See Rule: Forms § Field anatomy → Hidden field_type.";
  }
  if (!fieldText) {
    return "field_type=Hidden requires a non-empty string field_text (its value comes from field_text at render time, NOT default_value). See Rule: Forms § Field anatomy → Hidden field_type.";
  }
  // Hidden field_text renders inside <input value="..."> — `<`, `>`, `"` break
  // attribute escaping and expose the rest as raw HTML (stored XSS).
  if (/[<>"]/.test(fieldText)) {
    return "field_type=Hidden field_text must be attribute-safe — no `<`, `>`, or `\"` characters. For richer content use field_type=Custom. See Rule: Forms § Field anatomy → Hidden field_type.";
  }
  return null;
}

// Refuse non-binary values on the 7 view-flag / required fields. Empty /
// absent passes through (BD applies per-field defaults). Catches typos like
// `field_input_view=2` that produce unpredictable rendering.
function validateBinaryFlags(toolName, args) {
  if (toolName !== "createFormField" && toolName !== "updateFormField") return null;
  if (!args || typeof args !== "object") return null;
  for (const flag of FORM_FIELD_BINARY_FLAGS) {
    const v = args[flag];
    if (v === undefined || v === null || v === "") continue;
    if (v === 0 || v === 1 || v === "0" || v === "1") continue;
    return `${flag}=${String(v)} is not a valid value — must be 0 or 1 (or omitted to accept BD's per-field default). See Rule: Forms § Field anatomy.`;
  }
  return null;
}

async function validateRequiredFieldType(domain, apiKey, toolName, args) {
  if (toolName !== "createFormField" && toolName !== "updateFormField") return null;
  if (!args || typeof args !== "object") return null;
  const required = _normalizeRequiredFlag(args.field_required);
  if (required !== "1") return null;
  // On updateFormField, agent often omits field_type (only changing the
  // required flag on an existing field). The wrapper needs to know the
  // CURRENT field_type to enforce the forbidden-list. Look it up.
  let fieldTypeRaw = String(args.field_type ?? "").trim();
  if (!fieldTypeRaw && toolName === "updateFormField") {
    const fieldId = String(args.field_id ?? "").trim();
    const existing = await _getFormFieldRecordById(domain, apiKey, fieldId);
    if (existing === "not_found") {
      return `field_id=${fieldId} not found — cannot update a non-existent form field. See Rule: Forms § Field anatomy.`;
    }
    if (existing) fieldTypeRaw = String(existing.field_type ?? "").trim();
  }
  if (!fieldTypeRaw) return null; // can't validate; let schema/BD catch
  // Case-insensitive forbidden-type check: agent may send "button" or "BUTTON";
  // the canonical enum is TitleCase ("Button") but BD's API accepts the value
  // as the agent provides it. Defending the wrapper here means agents can't
  // sneak past the forbidden list by lowercasing.
  const fieldTypeLower = fieldTypeRaw.toLowerCase();
  for (const forbidden of FIELD_REQUIRED_FORBIDDEN) {
    if (forbidden.toLowerCase() === fieldTypeLower) {
      return `field_required=1 is forbidden on field_type=${fieldTypeRaw} — submitters cannot fill this field_type, so marking it required bricks the form on submit. See Rule: Forms § Field anatomy.`;
    }
  }
  return null;
}

// Fetch the full form-field record from BD via field_id. Used on updateFormField
// when the agent omits `field_type` (only field_id + field_required sent), so the
// forbidden-type validator can look up the existing record's field_type.
// Returns null on failure or non-existent field_id.
async function _getFormFieldRecordById(domain, apiKey, fieldId) {
  if (!fieldId) return null;
  const url = `https://${domain}/api/v2/form_fields/get?field_id=${encodeURIComponent(fieldId)}`;
  // 5s bounded fetch. Returns "not_found" when BD says the row doesn't exist,
  // null when the fetch itself failed (timeout/network). Caller distinguishes:
  // not_found → refuse the call; null → can't tell, skip the check.
  const ctl = new AbortController();
  const timeout = setTimeout(() => ctl.abort(), 5000);
  try {
    const resp = await bdFetch(url, {
      headers: { "X-Api-Key": apiKey, Accept: "application/json" },
      signal: ctl.signal,
    });
    const body = await resp.json().catch(() => null);
    // BD's empty-result quirk: HTTP 400 + { status: "error", message: "<table> not found" }
    // means the row doesn't exist (NOT a wrapper failure). See reference_bd_empty_result_quirk.
    if (body && body.status === "error") return "not_found";
    if (!resp.ok) return null;
    const msg = body?.message;
    if (Array.isArray(msg)) return msg[0] ?? "not_found";
    if (msg && typeof msg === "object") return msg;
    return null;
  } catch (err) {
    if (err?.name === "AbortError") {
      console.warn(`[_getFormFieldRecordById] BD form_fields/get fetch timed out (5s) for field_id=${fieldId}`);
    }
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

// ---------------------------------------------------------------------------
// System-timestamp wire-injection infrastructure.
//
// Why this exists: Phase 1 audit (2026-04-29) confirmed BD's behavior on
// system timestamps is inconsistent across endpoints — some auto-fill cleanly
// (`createReview.review_added`), some leave the column zero (`createTag.created_at`),
// some stamp Eastern time labeled as `+00:00` (`createLead.date_added`), and
// `revision_timestamp` / `modtime` / `widget.date_updated` are NEVER bumped on
// `update*` calls across every table verified — they freeze at create time.
//
// Wrapper-side strategy: for each (tool, field) entry derived from
// TIMESTAMP_TABLE_RULES, write the current site-tz time (resolved via
// getSiteTimezoneCached → getSiteInfo, 10-min TTL, UTC fallback) in the
// declared format directly into bodyParams AFTER the args→params dispatch loop.
// These fields are NOT in input schema — agents never see them, never pass
// them. Wire-level injection means:
//
//   - BD receives a fresh, correctly-formatted timestamp pinned to the site's
//     own timezone (matches what BD admin "Last Update" displays).
//   - No agent-tz leakage; no freeze-on-update bug.
//   - Zero ambiguity: agents have no override path; the field exists only on
//     the wire, controlled by this one registry.
//
// If a backfill / migration use case ever needs an agent override path for a
// specific field, expose it as a separate explicit Bucket-B field in the spec
// — don't try to make this helper dual-purpose. Clean separation: input schema
// is the agent contract; this helper is the wire-level invariant.
//
// Mirrored byte-for-byte from Worker `brilliant-directories-mcp-hosted/src/index.ts`.
// Keep in sync.
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Per-table timestamp rules — DRY source of truth.
//
// Each entry: { tools: { create, update }, fields: [{ field, format, when }] }
// where `when` is one of:
//   "create"    — wrapper writes on create only (set-once: lead_matched, date_created, created_at)
//   "update"    — wrapper writes on update only (BD's DEFAULT fills on create, but BD doesn't bump on update)
//   "both"      — wrapper writes on both create and update (BD doesn't fill OR bump)
//
// Source of truth: live BD probes 2026-04-29 verifying actual create + update
// behavior on every table. Schema declarations (`ON UPDATE current_timestamp()`)
// are NOT reliable — BD's PHP layer doesn't trigger MySQL's auto-bump.
//
// Format key:
//   "14" → varchar(14) packed `YYYYMMDDHHmmss`
//   "19" → datetime/timestamp `YYYY-MM-DD HH:MM:SS`
//
// Mirrored byte-for-byte from Worker `brilliant-directories-mcp-hosted/src/index.ts`.
// ---------------------------------------------------------------------------

const TIMESTAMP_TABLE_RULES = [
  { create: "createWebPage", update: "updateWebPage", fields: [
    { field: "date_updated",        format: "14", when: "both" },
    { field: "revision_timestamp", format: "19", when: "both" },
  ]},
  { create: "createWidget", update: "updateWidget", fields: [
    { field: "date_updated",        format: "14", when: "both" },
    { field: "revision_timestamp", format: "19", when: "both" },
  ]},
  { create: "createForm",         update: "updateForm",         fields: [{ field: "revision_timestamp", format: "19", when: "both" }] },
  { create: "createFormField",    update: "updateFormField",    fields: [{ field: "revision_timestamp", format: "19", when: "both" }] },
  { create: "createMenu",         update: "updateMenu",         fields: [{ field: "revision_timestamp", format: "19", when: "both" }] },
  { create: "createMenuItem",     update: "updateMenuItem",     fields: [{ field: "revision_timestamp", format: "19", when: "both" }] },
  { create: "createTopCategory",  update: "updateTopCategory",  fields: [{ field: "revision_timestamp", format: "19", when: "both" }] },
  { create: "createSubCategory",  update: "updateSubCategory",  fields: [{ field: "revision_timestamp", format: "19", when: "both" }] },
  { create: "createDataType",     update: "updateDataType",     fields: [{ field: "revision_timestamp", format: "19", when: "both" }] },
  { update: "updatePostType",                                   fields: [{ field: "revision_timestamp", format: "19", when: "update" }] },

  { create: "createSingleImagePost", update: "updateSingleImagePost", fields: [
    { field: "revision_timestamp", format: "19", when: "both" },
  ]},
  { create: "createMultiImagePost", update: "updateMultiImagePost", fields: [
    { field: "date_updated",        format: "14", when: "both" },
    { field: "revision_timestamp", format: "19", when: "both" },
  ]},
  { create: "createMultiImagePostPhoto", update: "updateMultiImagePostPhoto", fields: [
    { field: "photo_date_added",   format: "14", when: "create" },
    { field: "photo_date_updated", format: "14", when: "both" },
    { field: "revision_timestamp", format: "19", when: "both" },
  ]},
  { create: "createEmailTemplate", update: "updateEmailTemplate", fields: [
    { field: "date_created",       format: "14", when: "create" },
    { field: "revision_timestamp", format: "19", when: "both" },
  ]},
  { create: "createTag", update: "updateTag", fields: [
    { field: "created_at", format: "19", when: "create" },
    { field: "updated_at", format: "19", when: "both" },
  ]},
  { create: "createTagGroup", update: "updateTagGroup", fields: [
    { field: "created_at", format: "19", when: "create" },
    { field: "updated_at", format: "19", when: "both" },
  ]},
  { create: "createTagRelationship", fields: [
    { field: "created_at", format: "19", when: "create" },
  ]},
  { create: "createSmartList", fields: [
    { field: "smart_list_created", format: "19", when: "create" },
  ]},
  { update: "updateReview", fields: [
    { field: "review_updated",     format: "14", when: "update" },
    { field: "revision_timestamp", format: "19", when: "update" },
  ]},
  { update: "updateLead", fields: [
    { field: "revision_timestamp", format: "19", when: "update" },
  ]},
  { create: "createLeadMatch", update: "updateLeadMatch", fields: [
    { field: "lead_matched", format: "14", when: "create" },
    { field: "lead_updated", format: "14", when: "both" },
  ]},
  { update: "updateUser", fields: [
    { field: "modtime", format: "19", when: "update" },
  ]},
  { update: "updateUserMeta", fields: [
    { field: "revision_timestamp", format: "19", when: "update" },
  ]},
  { create: "createUserPhoto", fields: [
    { field: "date_added", format: "14", when: "create" },
  ]},
];

// Lookup table generated from TIMESTAMP_TABLE_RULES at module load.
const SYSTEM_TIMESTAMP_FIELDS = (() => {
  const out = {};
  for (const rule of TIMESTAMP_TABLE_RULES) {
    if (rule.create) {
      const fields = rule.fields.filter(f => f.when === "create" || f.when === "both").map(f => ({ field: f.field, format: f.format }));
      if (fields.length > 0) out[rule.create] = fields;
    }
    if (rule.update) {
      const fields = rule.fields.filter(f => f.when === "update" || f.when === "both").map(f => ({ field: f.field, format: f.format }));
      if (fields.length > 0) out[rule.update] = fields;
    }
  }
  return out;
})();

// Site-timezone resolver with module-scope cache. All wrapper-owned timestamps
// render in this site's local time so values stored in BD match what the
// customer's admin UI will display — no UTC↔local skew. TTL: 10 minutes.
// Fallback to "UTC" only on `getSiteInfo` fetch failure (warn logged).
const _siteTzCache = new Map();
const _SITE_TZ_TTL_MS = 10 * 60 * 1000;
async function _getSiteMetaCached(baseUrl, apiKey) {
  const cacheKey = baseUrl;
  const cached = _siteTzCache.get(cacheKey);
  if (cached && Date.now() - cached.fetchedAt < _SITE_TZ_TTL_MS) return cached;
  // Normalize: ensure base ends without trailing slash, has protocol.
  let normalized = baseUrl;
  if (!/^https?:\/\//i.test(normalized)) normalized = `https://${normalized}`;
  normalized = normalized.replace(/\/+$/, "");
  let tz = "UTC";
  let is24h = false;
  try {
    const resp = await bdFetch(`${normalized}/api/v2/site_info/get`, {
      method: "GET",
      headers: { "X-Api-Key": apiKey, Accept: "application/json" },
    });
    if (resp.ok) {
      const body = await resp.json();
      const fetched = body?.message?.timezone;
      if (typeof fetched === "string" && fetched.length > 0) tz = fetched;
      else console.warn(`[getSiteTimezoneCached] ${cacheKey}: getSiteInfo returned no timezone, falling back to UTC`);
      is24h = body?.message?.calendar_24hour_format === "24h";
    } else {
      console.warn(`[getSiteTimezoneCached] ${cacheKey}: getSiteInfo HTTP ${resp.status}, falling back to UTC`);
    }
  } catch (err) {
    console.warn(`[getSiteTimezoneCached] ${cacheKey}: getSiteInfo failed (${err?.message || err}), falling back to UTC`);
  }
  const entry = { tz, is24h, fetchedAt: Date.now() };
  _siteTzCache.set(cacheKey, entry);
  return entry;
}
async function getSiteTimezoneCached(baseUrl, apiKey) {
  return (await _getSiteMetaCached(baseUrl, apiKey)).tz;
}
async function getSite24hCached(baseUrl, apiKey) {
  return (await _getSiteMetaCached(baseUrl, apiKey)).is24h;
}

// Format current time as 14-char `YYYYMMDDHHmmss` in the given IANA timezone.
function _formatNow14InTz(tz) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: tz,
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit",
    hour12: false,
  }).formatToParts(new Date());
  const get = (t) => parts.find(p => p.type === t)?.value || "00";
  const hh = get("hour") === "24" ? "00" : get("hour");
  return `${get("year")}${get("month")}${get("day")}${hh}${get("minute")}${get("second")}`;
}

// Format current time as 19-char `YYYY-MM-DD HH:mm:ss` in the given IANA timezone.
function _formatNow19InTz(tz) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: tz,
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit",
    hour12: false,
  }).formatToParts(new Date());
  const get = (t) => parts.find(p => p.type === t)?.value || "00";
  const hh = get("hour") === "24" ? "00" : get("hour");
  return `${get("year")}-${get("month")}-${get("day")} ${hh}:${get("minute")}:${get("second")}`;
}

// Wrapper-side wire-injector. For every (field, format) declared in
// SYSTEM_TIMESTAMP_FIELDS[toolName], write the current site-local time directly
// into bodyParams. Always overwrites — these fields are not in input schema,
// so agents have no override path. Caller passes the resolved tz string; this
// function does not fetch.
function autoDefaultSystemTimestamps(toolName, bodyParams, tz) {
  const entries = SYSTEM_TIMESTAMP_FIELDS[toolName];
  if (!entries || !bodyParams || typeof bodyParams !== "object") return bodyParams;
  for (const { field, format } of entries) {
    bodyParams[field] = format === "14" ? _formatNow14InTz(tz) : _formatNow19InTz(tz);
  }
  return bodyParams;
}

// ---------------------------------------------------------------------------
// Slug uniqueness — universal helper
// ---------------------------------------------------------------------------
//
// BD does NOT enforce slug uniqueness server-side, and the public router
// uses ONE site-wide URL namespace shared by web pages, top categories,
// sub categories, and plan public URLs. A duplicate in any of those four
// tables produces non-deterministic render order. Plan checkout URLs and
// post slugs have their own scoped pools.
//
// `reserveSiteUrlSlug` is called once per create/update on slug-bearing
// resources. It probes the right tables in parallel, then either:
//   - returns ok:true with the original slug (no collision)
//   - returns ok:true with a suffixed slug + adjusted info (categories only,
//     when collision found — auto-suffix `-1`, `-2`, ... up to MAX)
//   - returns ok:false with an actionable error (everything else, or when
//     auto-suffix exhausts MAX attempts)
//
// Mirrored byte-for-byte in the Worker `src/index.ts`. Keep in sync.

const SITE_NAMESPACE_TABLES = [
  { table: "list_seo",           field: "filename",              ownIdField: "seo_id",          label: "web page" },
  { table: "list_professions",   field: "filename",              ownIdField: "profession_id",   label: "top category" },
  { table: "list_services",      field: "filename",              ownIdField: "service_id",      label: "sub category" },
  { table: "subscription_types", field: "subscription_filename", ownIdField: "subscription_id", label: "membership plan" },
  { table: "users_data",         field: "filename",              ownIdField: "user_id",         label: "member profile" },
];

// BD-table → REST-endpoint translation. BD's public REST API exposes some
// tables under different path segments than the underlying SQL table name.
// Verified live: `users_data` is `/api/v2/user/*`, NOT `/api/v2/users_data/*`
// (which 404s). Any helper that builds `/api/v2/<table>/...` URLs MUST
// translate via this map first. Wrapper-managed; agents never see it.
//
// One source of truth — add new mismatches here as BD adds tables/endpoints.
// Tables NOT in the map default to using their literal name as the endpoint.
const TABLE_TO_ENDPOINT = {
  users_data: "user",
};
function _tableEndpoint(table) {
  return TABLE_TO_ENDPOINT[table] || table;
}
const SLUG_AUTO_SUFFIX_MAX = 20;
const SLUG_AUTO_SUFFIX_QUIET_THRESHOLD = 4; // suffixes 1-3 are silent; 4+ surfaces _slug_adjusted

// Per-tool routing. Static map = no pattern-matching surprises if BD adds tools.
//   slugField:    which arg holds the slug
//   scope:        'site' | 'post-type'
//   ownTable:     the resource's own table (excluded from collision scan on update)
//   ownIdField:   the primary-key arg name (for update self-exclusion)
//   autoSuffix:   true = categories (auto -1, -2, ...); false = everything else (reject)
//   postTypeField: required when scope='post-type' (the data_id arg)
//   allowSlash:   true = nested-path slugs allowed (web pages "parent/child",
//                 posts "posttype/post-slug"); false = single-segment only
//                 (categories + plans). Backslash is universally blocked.
//   allowEmpty:   true = empty string is a valid passthrough (membership plans
//                 only — BD allows plans without a public URL); false = empty
//                 is a hard reject (slug is required on these resources).
const SLUG_TOOL_CONFIG = {
  createWebPage:        { slugField: "filename",              scope: "site",            ownTable: "list_seo",          ownIdField: null,           autoSuffix: false, allowSlash: true,  allowEmpty: false },
  updateWebPage:        { slugField: "filename",              scope: "site",            ownTable: "list_seo",          ownIdField: "seo_id",       autoSuffix: false, allowSlash: true,  allowEmpty: false },
  createTopCategory:    { slugField: "filename",              scope: "site",            ownTable: "list_professions",  ownIdField: null,           autoSuffix: true,  allowSlash: false, allowEmpty: false },
  updateTopCategory:    { slugField: "filename",              scope: "site",            ownTable: "list_professions",  ownIdField: "profession_id", autoSuffix: true,  allowSlash: false, allowEmpty: false },
  createSubCategory:    { slugField: "filename",              scope: "site",            ownTable: "list_services",     ownIdField: null,           autoSuffix: true,  allowSlash: false, allowEmpty: false },
  updateSubCategory:    { slugField: "filename",              scope: "site",            ownTable: "list_services",     ownIdField: "service_id",   autoSuffix: true,  allowSlash: false, allowEmpty: false },
  // member profile filename — site-wide URL namespace (cross-collides with
  // web pages, categories, plans). Path-style slug (state/city/cat/name).
  // BD auto-generates if absent; agents rarely pass it but when they do it
  // must not collide. allowEmpty:true so omitting is fine.
  createUser:           { slugField: "filename",              scope: "site",            ownTable: "users_data",        ownIdField: null,           autoSuffix: false, allowSlash: true,  allowEmpty: true  },
  updateUser:           { slugField: "filename",              scope: "site",            ownTable: "users_data",        ownIdField: "user_id",      autoSuffix: false, allowSlash: true,  allowEmpty: true  },
  // post slugs are scoped per-post-type; pass the post-type's data_id alongside the slug
  updateSingleImagePost: { slugField: "post_filename",  scope: "post-type", ownTable: "data_posts",                ownIdField: "post_id",  postTypeField: "data_id", autoSuffix: false, allowSlash: true,  allowEmpty: false },
  updateMultiImagePost:  { slugField: "group_filename", scope: "post-type", ownTable: "users_portfolio_groups",    ownIdField: "group_id", postTypeField: "data_id", autoSuffix: false, allowSlash: true,  allowEmpty: false },
};

/** Normalize a slug for comparison — match BD's URL router behavior.
 *  BD's `=` filter on slug columns is case-insensitive and trims whitespace,
 *  AND BD's public URL router treats `/foo`, `/Foo`, and `/FOO` as the same
 *  page (`/foo`, `/Foo`, `/FOO` all render the same record). A duplicate-
 *  detection check must therefore match case-insensitively + whitespace-
 *  trimmed; otherwise a "Restaurants" probe against existing "restaurants"
 *  would falsely report no collision and BD would create a routing-conflict
 *  duplicate. */
function _normalizeSlug(s) {
  return String(s).trim().toLowerCase();
}

/** Validate slug format. Rejects:
 *  (a) whitespace OR zero-width / invisible characters (\s plus the
 *      explicit class for soft-hyphen, ZWSP/ZWNJ/ZWJ, format-control,
 *      BOM — invisible chars NOT covered by \s).
 *  (b) backslash and URL-reserved/structural chars (?, #, &, %, <, >, ")
 *      that always break BD routing.
 *  (c) forward slash unless allowSlash=true. When slash IS allowed, the
 *      path structure is validated: no leading or trailing slash, no
 *      empty segments (double slash). Caller must pre-coerce to string;
 *      non-string handling lives at the call site for clearer errors.
 *  Emoji and unicode (CJK, Cyrillic, Arabic, etc.) are deliberately allowed
 *  — BD supports them in URLs. */
// Length caps for slugs. 200 chars total, 100 per segment. Matches CMS/CDN
// conventions; prevents runaway-long URLs that break browsers/email clients.
const SLUG_MAX_LENGTH = 200;
const SLUG_SEGMENT_MAX_LENGTH = 100;
const SLUG_MAX_SEGMENTS = 10;

// BD reserved-route prefixes — slugs whose FIRST segment matches one of
// these would shadow built-in BD routes. Reject upfront. Add new entries
// as BD reserves more top-level routes; comparison is case-insensitive
// (matches BD router behavior).
const SLUG_RESERVED_FIRST_SEGMENTS = new Set([
  "admin",     // BD admin panel
  "account",   // member account / billing pages
  "checkout",  // signup + plan checkout flow
  "api",       // BD REST API at /api/v2/*
  "photos",    // member photo gallery routes
]);

// Caller-bug fingerprint literals — strings that almost always represent
// `String(null)` / `String(undefined)` / `String(NaN)` upstream coercion
// in a buggy caller, not a real intent. JSON-schema `type:string` doesn't
// catch these because they ARE valid strings. Whole-segment match,
// case-insensitive — so `null` rejects but `null-experience` and `null-result`
// still pass.
const SLUG_CALLER_BUG_LITERALS = new Set([
  "null",
  "undefined",
  "nan",
]);

// Decode an `xn--*` Punycode label into its Unicode form for validation
// purposes. Returns the decoded string, or null if the label is malformed
// (in which case the caller falls back to validating the raw label).
// Node's `URL` constructor decodes IDN host labels automatically; we wrap
// the segment as a fake hostname to leverage that without pulling in the
// (deprecated) `punycode` module.
function _tryPunycodeDecode(label) {
  try {
    const u = new URL(`http://${label}.invalid`);
    const host = u.hostname; // already lowercased + IDN-decoded
    const idx = host.lastIndexOf(".invalid");
    return idx > 0 ? host.slice(0, idx) : null;
  } catch {
    return null;
  }
}

function _validateSlugFormat(slug, fieldLabel, allowSlash) {
  if (typeof slug !== "string") return null;
  // Length cap (full slug). Browsers/CDNs typically cap URLs ~2000 chars;
  // most CMSes cap slugs ~200. Hard cap before any other check to avoid
  // wasting cycles on a deliberately massive payload.
  if (slug.length > SLUG_MAX_LENGTH) {
    return `${fieldLabel} is ${slug.length} chars (max ${SLUG_MAX_LENGTH}). BD URL slugs over this length break browsers, CDNs, and email clients.`;
  }
  // Reject NFKC-non-canonical slugs. NFKC compatibility-decomposes
  // Unicode chars that visually look like other chars (e.g. `ﬃ`
  // U+FB03 → `ffi`, full-width digits → ASCII digits, etc.). Two
  // slugs that decompose to the same canonical form should be the
  // SAME slug; allowing both creates phishing-equivalent duplicates
  // that bypass the duplicate-pair guard. We reject the non-
  // canonical form and tell the agent to use the decomposed version.
  const normalized = slug.normalize("NFKC");
  if (normalized !== slug) {
    return `${fieldLabel} '${slug}' contains characters that decompose to a different form under Unicode NFKC normalization (canonical: '${normalized}'). Use the canonical form to avoid creating phishing-equivalent duplicates.`;
  }
  if (/[\s­​-‏⁠-⁤﻿]/.test(slug)) {
    return `${fieldLabel} '${slug}' contains whitespace or invisible characters, which are not allowed in BD URLs. Use hyphens instead (e.g. 'my-page' not 'my page').`;
  }
  // Control + bidi chars (\p{C} = control + format + private-use, covers
  // RTL override U+202E + every C0/C1 control + ZWSP-class redundantly).
  // Future-proof: new Unicode releases that add bidi-control or format
  // chars are auto-rejected without spec maintenance.
  if (/\p{C}/u.test(slug)) {
    return `${fieldLabel} '${slug}' contains control or bidi-override characters (e.g. RTL override U+202E). These enable phishing-display attacks where a slug visually renders differently than its actual content.`;
  }
  // Trailing dot: some routers (IIS, Windows) normalize trailing dots
  // away, making `about.` a duplicate-equivalent of `about`. Reject so
  // both can't coexist on platforms with that quirk.
  if (slug.endsWith(".")) {
    return `${fieldLabel} '${slug}' ends with a dot. Some web servers (IIS, Windows) silently strip trailing dots, making the slug a duplicate of the same name without the dot. Remove the trailing dot.`;
  }
  // URL-reserved chars + RFC 3986 reserved chars + chars that enable
  // phishing-link shapes (`javascript:alert(1)` via `:` + `(` + `)`).
  // Asymmetric reject of `'` vs `"` in earlier versions left an SQLi-shape
  // gap. Now both blocked.
  // BD URL slugs (`filename`, `subscription_filename`, `post_filename`,
  // `group_filename`) never use these characters in practice — social-link
  // fields like `instagram`/`twitter`/`facebook` are SEPARATE fields with
  // their own validation, so rejecting `@` here doesn't affect those.
  if (/[\\?#&%<>"':@;|\[\]{}=()]/.test(slug)) {
    return `${fieldLabel} '${slug}' contains URL-reserved or unsafe characters. Use only letters, digits, hyphens, underscores, and dots (and slashes for nested paths where allowed).`;
  }
  // Structural rules:
  //   (a) cannot start with `-` (anti-pattern; many CMS validators reject)
  //   (b) cannot start with `.` (dotfile shape; could shadow .htaccess)
  //   (c) must contain at least one alphanumeric or unicode letter — pure
  //       punctuation slugs like `---` or `...` route but are useless URLs
  //       and indicate accidental input.
  //   (d) per-segment length cap.
  //   (e) homoglyph guard: each segment must use a SINGLE Unicode script
  //       for letter chars (Latin only OR Cyrillic only OR CJK only,
  //       not Latin + Cyrillic mixed = phishing). ASCII digits, hyphens,
  //       dots, and emoji are script-neutral and don't trigger the rule.
  // Per-segment: applied to the WHOLE slug for non-slash case, and to
  // EACH segment for nested paths (so `valid-slug/-bad` is rejected on
  // the second segment).
  const checkSegment = (seg, label) => {
    if (seg.length > SLUG_SEGMENT_MAX_LENGTH) {
      return `${fieldLabel} '${slug}' has a ${seg.length}-char segment (${label}, max ${SLUG_SEGMENT_MAX_LENGTH}). Each path segment must stay under the cap to avoid CDN/browser truncation.`;
    }
    if (seg.startsWith("-")) {
      return `${fieldLabel} '${slug}' has a segment starting with '-' (${label}). BD URL slugs cannot start with a hyphen.`;
    }
    if (seg.startsWith(".")) {
      return `${fieldLabel} '${slug}' has a segment starting with '.' (${label}). Leading-dot filenames could shadow Apache config and aren't valid BD URL slugs.`;
    }
    // Trailing dot on a segment: IIS/Windows strip trailing dots, making
    // `parent/middle../child` collide with `parent/middle/child`. Whole-slug
    // trailing dot is already rejected above; this catches the per-segment
    // case for nested paths.
    if (seg.endsWith(".")) {
      return `${fieldLabel} '${slug}' has a segment ending with '.' (${label}). Some web servers strip trailing dots from path segments, creating duplicate-equivalent collisions. Remove trailing dots from each segment.`;
    }
    // Punycode (IDN) prefix: `xn--<ascii>` is the wire encoding for Unicode
    // labels. International customers (Asian/RTL/Cyrillic markets) pass
    // legitimate Punycode-encoded slugs through external import pipelines;
    // rejecting on prefix would block them. Instead, decode transparently
    // so the script-uniformity check below sees the actual Unicode chars
    // and the homoglyph guard validates the real label, not the ASCII wire.
    // The stored slug stays in its original form (we don't rewrite); we
    // only decode for the purpose of validation.
    let segForChecks = seg;
    if (/^xn--/i.test(seg)) {
      const decoded = _tryPunycodeDecode(seg);
      if (decoded !== null) segForChecks = decoded;
    }
    // Require at least one alphanumeric ASCII char OR unicode letter (CJK, emoji, accented).
    if (!/[a-zA-Z0-9]/.test(segForChecks) && !/\p{L}/u.test(segForChecks) && !/\p{Extended_Pictographic}/u.test(segForChecks)) {
      return `${fieldLabel} '${slug}' has a segment with no letters or digits (${label}). Each path segment must contain at least one alphanumeric character.`;
    }
    // Homoglyph guard: detect mixed-script segments.
    // Letters in two distinct non-Common scripts within one segment are
    // almost always a homoglyph attack (Cyrillic 'а' vs Latin 'a'). Walk
    // each letter, collect its Script property; if >1 script appears,
    // reject. Common script (digits, punctuation, emoji) doesn't count.
    const scripts = new Set();
    for (const ch of segForChecks) {
      // Only inspect letters. Numbers, hyphens, dots, emoji are neutral.
      if (!/\p{L}/u.test(ch)) continue;
      // Map char to its primary script via regex tests against named
      // Script properties. Order matters — most specific first.
      let scriptName = null;
      if (/\p{Script=Latin}/u.test(ch)) scriptName = "Latin";
      else if (/\p{Script=Cyrillic}/u.test(ch)) scriptName = "Cyrillic";
      else if (/\p{Script=Greek}/u.test(ch)) scriptName = "Greek";
      else if (/\p{Script=Han}/u.test(ch)) scriptName = "Han"; // CJK Chinese
      else if (/\p{Script=Hiragana}/u.test(ch)) scriptName = "Hiragana";
      else if (/\p{Script=Katakana}/u.test(ch)) scriptName = "Katakana";
      else if (/\p{Script=Hangul}/u.test(ch)) scriptName = "Hangul"; // Korean
      else if (/\p{Script=Arabic}/u.test(ch)) scriptName = "Arabic";
      else if (/\p{Script=Hebrew}/u.test(ch)) scriptName = "Hebrew";
      else if (/\p{Script=Thai}/u.test(ch)) scriptName = "Thai";
      else if (/\p{Script=Devanagari}/u.test(ch)) scriptName = "Devanagari";
      else scriptName = "Other";
      // Treat Hiragana+Katakana+Han as compatible (Japanese mixes them).
      if (scriptName === "Hiragana" || scriptName === "Katakana" || scriptName === "Han") {
        scripts.add("CJK");
      } else {
        scripts.add(scriptName);
      }
    }
    if (scripts.size > 1) {
      return `${fieldLabel} '${slug}' has a segment mixing multiple writing systems (${label}: ${[...scripts].join(" + ")}). Mixed-script slugs are usually homoglyph phishing attacks (e.g. Cyrillic 'а' visually impersonating Latin 'a'). Use a single script per segment.`;
    }
    return null;
  };
  if (slug.includes("/")) {
    if (!allowSlash) {
      return `${fieldLabel} '${slug}' contains a slash, which is not allowed for this resource (categories and plans must be single-segment slugs). Use hyphens instead.`;
    }
    // Slash IS allowed (web pages, posts) — validate path structure: no
    // leading slash, no trailing slash, no empty segments (double slash).
    if (slug.startsWith("/")) {
      return `${fieldLabel} '${slug}' starts with a slash. Slugs cannot have a leading slash — write 'parent/child' not '/parent/child'.`;
    }
    if (slug.endsWith("/")) {
      return `${fieldLabel} '${slug}' ends with a slash. Slugs cannot have a trailing slash — write 'parent/child' not 'parent/child/'.`;
    }
    if (slug.includes("//")) {
      return `${fieldLabel} '${slug}' contains a double slash. Each path segment must be non-empty — write 'parent/child' not 'parent//child'.`;
    }
    // Per-segment checks: dot-segment guard + structural rules.
    const segments = slug.split("/");
    // Path-depth cap. BD's deepest legitimate hierarchy is country/state/
    // city/category/subcategory/post (~6 segments); 10 leaves headroom for
    // unusual taxonomies and rejects DoS-shape paths (router recursive
    // segment lookup blowup).
    if (segments.length > SLUG_MAX_SEGMENTS) {
      return `${fieldLabel} '${slug}' has ${segments.length} path segments (max ${SLUG_MAX_SEGMENTS}). Deep paths slow the BD router and rarely reflect real hierarchies. Flatten the structure.`;
    }
    // Reserved-route guard — only the FIRST segment shadows a built-in
    // route. Case-insensitive to match BD's router (which is itself case-
    // insensitive on path matching).
    if (SLUG_RESERVED_FIRST_SEGMENTS.has(segments[0].toLowerCase())) {
      return `${fieldLabel} '${slug}' starts with the reserved BD route '${segments[0]}'. This shadows a built-in BD route (admin panel, account, checkout, api, photos) and breaks page routing. Pick a different first segment.`;
    }
    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i];
      if (seg === "." || seg === "..") {
        return `${fieldLabel} '${slug}' contains a '${seg}' path segment. Dot-segments are not allowed — BD URLs use plain alphanumeric/hyphen segments.`;
      }
      // Caller-bug literal guard — `null`/`undefined`/`nan` as a whole
      // segment is almost always upstream `String(<bad value>)` coercion,
      // not real intent. Hyphenated forms like `null-experience` pass.
      if (SLUG_CALLER_BUG_LITERALS.has(seg.toLowerCase())) {
        return `${fieldLabel} '${slug}' has a segment that is the literal string '${seg}'. This usually means an upstream caller passed null/undefined/NaN and JS coerced it to a string. Pass a real slug instead.`;
      }
      const segErr = checkSegment(seg, `segment ${i + 1}`);
      if (segErr) return segErr;
    }
  } else {
    // Single-segment slug: dot-segment guard + structural rules + reserved.
    if (slug === "." || slug === "..") {
      return `${fieldLabel} '${slug}' is a dot-segment. Use plain alphanumeric/hyphen slugs.`;
    }
    if (SLUG_RESERVED_FIRST_SEGMENTS.has(slug.toLowerCase())) {
      return `${fieldLabel} '${slug}' is a reserved BD route. This shadows a built-in BD route (admin panel, account, checkout, api, photos) and breaks page routing. Pick a different name.`;
    }
    if (SLUG_CALLER_BUG_LITERALS.has(slug.toLowerCase())) {
      return `${fieldLabel} '${slug}' is the literal string '${slug}'. This usually means an upstream caller passed null/undefined/NaN and JS coerced it to a string. Pass a real slug instead.`;
    }
    const segErr = checkSegment(slug, "whole slug");
    if (segErr) return segErr;
  }
  return null;
}

// profile_search_results segment-binding validator. BD's dynamic router
// resolves /seo_type=profile_search_results URLs only when each slug segment
// maps to a real BD record at a position-valid hierarchy slot
// (country/state/city/top/sub, strict order, any subset valid as long as
// relative order is preserved). Without this guard the wrapper accepts
// arbitrary slugs and BD silent-404s the public URL — agent gets `success`
// but the page renders no member results. Walk segments left-to-right;
// each segment must match a slot at-or-after the previously locked floor.
// Falls open with a soft warning on transient probe failure (same fail-open
// pattern as slug-uniqueness probes — block real rejects, not flakes).
async function _validateProfileSearchResultsSegments(config, args, effectiveSeoType) {
  const seoType = String((effectiveSeoType !== undefined ? effectiveSeoType : args.seo_type) || "").toLowerCase();
  if (seoType !== "profile_search_results") return null;
  if (typeof args.filename !== "string" || args.filename === "") return null;

  const segments = args.filename.split("/").filter(Boolean);
  if (segments.length === 0) return null;

  // Pre-fetch countries once (no country_filename column — derive slug from name)
  // A country's URL segment is its name through BD's sanitize(): punctuation dropped, spaces to dashes, lowercase.
  const countrySlug = (name) => String(name || "").replace(/[~`!@#$%^&*()_=+\[\]{}\\|;:"',<.>\/?]/g, "").trim().replace(/\s+/g, "-").replace(/---/g, "-").replace(/--/g, "-").toLowerCase();
  let countries = null;
  let countryProbeFailed = false;
  const tryCountry = async (seg) => {
    if (countries === null && !countryProbeFailed) {
      try {
        // BD returns at most 100 rows a page and has about 250 countries: read every page. A page that fails or the 10-page cap
        // makes the list incomplete, so the check counts as not run (write allowed with a warning) rather than refusing a real country.
        const all = [];
        let page = "";
        for (let n = 0; ; n++) {
          if (n === 10) throw new Error("country list longer than 10 pages");
          const r = await makeRequest(config, "GET", "/api/v2/list_countries/get", page ? { limit: 100, page } : { limit: 100 }, null);
          const body = r && r.body;
          if (!body || !Array.isArray(body.message)) throw new Error("country list page missing");
          for (const c of body.message) all.push(countrySlug(c.country_name));
          page = typeof body.next_page === "string" ? body.next_page : "";
          if (!page) break;
        }
        countries = all;
      } catch {
        countryProbeFailed = true;
        countries = [];
      }
    }
    return countries.includes(seg.toLowerCase());
  };

  const slots = ["country", "state", "city", "top", "sub"];
  let floor = 0;
  const validated = [];

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    let matched = -1;
    let segProbeFailures = 0;
    let segProbeAttempts = 0;
    for (let s = floor; s < slots.length; s++) {
      let hit = false;
      let probeFailed = false;
      segProbeAttempts++;
      try {
        if (slots[s] === "country") {
          hit = await tryCountry(seg);
          if (countryProbeFailed) probeFailed = true;
        } else {
          let table, field;
          if (slots[s] === "state")     { table = "location_states";   field = "state_filename"; }
          else if (slots[s] === "city") { table = "location_cities";   field = "city_filename"; }
          else if (slots[s] === "top")  { table = "list_professions";  field = "filename"; }
          else if (slots[s] === "sub")  { table = "list_services";     field = "filename"; }
          const rows = await _slugProbeTable(config, table, field, seg, 1);
          if (rows === null) probeFailed = true;
          else hit = rows.length > 0;
        }
      } catch {
        probeFailed = true;
      }
      if (probeFailed) segProbeFailures++;
      if (hit) { matched = s; break; }
    }
    if (matched < 0) {
      // Fall open only if EVERY probe attempt for THIS segment failed
      // transiently (BD outage / per-key permission gating). Per-segment
      // counters — accumulating across segments would mask real rejects.
      if (segProbeAttempts > 0 && (segProbeFailures === segProbeAttempts || (floor === 0 && countryProbeFailed))) {
        return { ok: true, segment_warning: `profile_search_results segment validation could not run on '${args.filename}' — BD probes failed transiently. Page write allowed; verify the slug renders publicly post-write.` };
      }
      return {
        error: `Slug '${args.filename}' isn't a valid profile_search_results page — segment ${i + 1} ('${seg}') doesn't map to any country/state/city/top-category/sub-category at this position (order: country/state/city/top/sub). A state or city segment is valid only when the site has its record: listStates (state_filename), listCities (city_filename). BD writes a missing state and city record when a member with that city, state_code and country_code is saved (createUser, updateUser); this slug is valid after that. A top or sub category segment is that category's filename (listTopCategories, listSubCategories). A seo_type 'content' page at this slug is a different page with no member results.`,
      };
    }
    validated.push({ slot: slots[matched], value: seg });
    floor = matched + 1;
  }
  return { ok: true, segments_validated: validated };
}

/** Look up rows in one BD table whose `field` equals the slug. */
async function _slugProbeTable(config, table, field, slug, limit) {
  try {
    // BD-table → REST-endpoint translation (e.g. users_data → user). See
    // TABLE_TO_ENDPOINT for the source of truth. Without this, the probe
    // hits a non-existent path, falls into transient-failure handling,
    // and lets cross-namespace collisions through silently.
    const endpoint = _tableEndpoint(table);
    const result = await makeRequest(
      config,
      "GET",
      `/api/v2/${endpoint}/get`,
      { property: field, property_value: String(slug), property_operator: "=", limit: limit || 5 },
      null
    );
    // BD's empty-result quirk: a property-filtered /get with zero matches
    // returns HTTP 400 with `{status: "error", message: "<table> not found"}`.
    // That's NOT a probe failure — it's a confirmed "no rows." Treat as [].
    // Genuine probe failures (5xx, network, parse fail, unrelated 4xx) still
    // return null so the caller can fall open with a warning.
    if (result && result.status === 400 &&
        result.body && result.body.status === "error" &&
        typeof result.body.message === "string" &&
        / not found$/.test(result.body.message)) {
      return [];
    }
    if (result && result.status >= 400) return null;
    const rows = result && result.body && Array.isArray(result.body.message) ? result.body.message : [];
    // Client-side filter mirrors BD's case-insensitive + whitespace-trimmed
    // matching. Without normalization here, a row BD returned (because BD's
    // own filter case-insensitively matched it) could be incorrectly
    // discarded by us, leading to false-negative collision detection.
    const target = _normalizeSlug(slug);
    return rows.filter((r) => r && _normalizeSlug(r[field]) === target);
  } catch {
    return null; // signals probe-failure to caller
  }
}

/**
 * Reserve a slug for the given tool call.
 * Returns one of:
 *   { ok: true, slug: <final>, adjusted?: { from, to, reason } }
 *   { ok: false, error: <message> }
 *   null (tool isn't slug-managed; caller proceeds normally)
 */
async function reserveSiteUrlSlug(config, toolName, args) {
  const cfg = SLUG_TOOL_CONFIG[toolName];
  if (!cfg || !args || typeof args !== "object") return null;
  const proposed = args[cfg.slugField];
  // Field absent — agent didn't pass it. No-op (let BD do whatever it does).
  if (proposed === undefined || proposed === null) return null;
  // Type check: must be a string. Without this, an array silently coerces
  // to "a,b" and a number to "12345" — both store wrong data without warning.
  if (typeof proposed !== "string") {
    return { ok: false, error: `${cfg.slugField} must be a string (got ${Array.isArray(proposed) ? "array" : typeof proposed}). Pass the slug as a plain string (e.g. "my-page").` };
  }
  // Empty string — only valid for resources where allowEmpty=true (membership
  // plans). For everything else (web pages, categories, posts) the slug is
  // required and an empty string is a hard reject.
  if (proposed === "") {
    if (cfg.allowEmpty) return null;
    return { ok: false, error: `${cfg.slugField} is required and cannot be empty for ${toolName}.` };
  }

  // Format validation: reject whitespace/invisible/URL-reserved chars,
  // 4-byte chars, and bad slash placement before any network work.
  const formatErr = _validateSlugFormat(proposed, cfg.slugField, cfg.allowSlash);
  if (formatErr) return { ok: false, error: formatErr };

  const ownId = cfg.ownIdField && args[cfg.ownIdField] !== undefined && args[cfg.ownIdField] !== null
    ? String(args[cfg.ownIdField])
    : null;

  // Track probe failures so we can surface them on the response. A failed
  // probe is treated as "no collision detected on that table" so we don't
  // block writes on transient BD errors — but the agent should know we
  // couldn't fully verify, so they can re-check post-write if needed.
  const probeFailures = [];
  // Build collision-detection function based on scope.
  const isCollision = async (slug) => {
    if (cfg.scope === "site") {
      // Probe all 5 site-namespace tables. SERIAL not parallel — BD's PHP-FPM
      // / LiteSpeed setup drops 4 of 5 simultaneous requests from the same
      // client (verified live: parallel probes consistently surface
      // _slug_probe_warning across 4 tables; serial probes succeed). The
      // ~800ms total latency only applies to slug-bearing writes (12 tools)
      // and is the price of the cross-namespace collision safety net
      // actually running. limit=25 not 5 — handles the historical case
      // where BD has multiple same-slug rows in one table; with limit=5 +
      // ownId-self-exclusion we could miss a collision on row 6+.
      const probes = [];
      for (const t of SITE_NAMESPACE_TABLES) {
        const rows = await _slugProbeTable(config, t.table, t.field, slug, 25);
        probes.push({ ...t, rows });
      }
      // Find first non-self conflict.
      for (const p of probes) {
        if (p.rows === null) {
          probeFailures.push(p.table);
          continue; // probe failed; non-fatal but recorded
        }
        for (const row of p.rows) {
          // Self-exclusion: only on update, only same table + same id.
          if (ownId && p.table === cfg.ownTable && String(row[p.ownIdField]) === ownId) continue;
          // profile_search_results override pattern: web pages with seo_type=
          // profile_search_results are intentionally meant to shadow a
          // category's auto-generated search-results URL (e.g. a richer
          // pillar page at /strength-training that overrides the auto-page
          // for service_id=3). For this specific seo_type, a slug match in
          // list_services / list_professions is the *intended* relationship,
          // not a collision. Real collisions (another web page, a member,
          // a plan) still reject. Other seo_types still reject category
          // overlaps.
          if (
            (toolName === "createWebPage" || toolName === "updateWebPage") &&
            String(args.seo_type || "").toLowerCase() === "profile_search_results" &&
            (p.table === "list_services" || p.table === "list_professions")
          ) {
            continue;
          }
          // Inverse override pattern: when renaming/creating a category and
          // the colliding row is a profile_search_results web page in
          // list_seo, that's the intentional pairing (page + category share
          // slug so BD's router resolves to the page and the page queries
          // the category's members). Real list_seo collisions (other
          // seo_types) still reject. Mirrors the create/update WebPage
          // exception above the other direction.
          if (
            (toolName === "createSubCategory" || toolName === "updateSubCategory" ||
             toolName === "createTopCategory" || toolName === "updateTopCategory") &&
            p.table === "list_seo" &&
            String(row.seo_type || "").toLowerCase() === "profile_search_results"
          ) {
            continue;
          }
          return { table: p.table, label: p.label, id: row[p.ownIdField], idField: p.ownIdField };
        }
      }
      return null;
    }
    if (cfg.scope === "post-type") {
      const postType = args[cfg.postTypeField];
      if (postType === undefined || postType === null || postType === "") return null;
      const rows = await _slugProbeTable(config, cfg.ownTable, cfg.slugField, slug, 25);
      if (rows === null) {
        probeFailures.push(cfg.ownTable);
        return null;
      }
      for (const row of rows) {
        if (ownId && String(row[cfg.ownIdField]) === ownId) continue;
        if (String(row.data_id) !== String(postType)) continue; // different post type — different namespace
        return { table: cfg.ownTable, label: "post (same post-type)", id: row[cfg.ownIdField], idField: cfg.ownIdField };
      }
      return null;
    }
    return null;
  };

  // Map BD table → the update-tool that owns it. Used so cross-namespace
  // collision errors suggest the RIGHT update tool (not just the one that
  // matches the caller's resource type). Was a real bug: createWebPage
  // colliding with a top category said "use updateWebPage on profession_id=X"
  // when it should say "use updateTopCategory(profession_id=X)".
  const TABLE_TO_UPDATE_TOOL = {
    list_seo: "updateWebPage",
    list_professions: "updateTopCategory",
    list_services: "updateSubCategory",
    users_data: "updateUser",
    data_posts: "updateSingleImagePost",
    users_portfolio_groups: "updateMultiImagePost",
  };

  // Build a probe-failure annotation only when EVERY namespace probe failed.
  // Per-site permission gating means partial failures are expected noise.
  const buildProbeFailureNote = () => {
    const uniq = new Set(probeFailures).size;
    return (uniq > 0 && uniq === SITE_NAMESPACE_TABLES.length)
      ? ` (probe-failure: couldn't verify uniqueness — all ${SITE_NAMESPACE_TABLES.length} namespace probes failed; re-check post-write)`
      : "";
  };

  // Derive corresponding update-tool name for create-error suggestions.
  // Used as a fallback when collision.table isn't in TABLE_TO_UPDATE_TOOL —
  // e.g. SITE_NAMESPACE_TABLES grows but the static map doesn't keep pace.
  // Without the fallback the error message embeds literal "undefined".
  const correspondingUpdateTool = toolName.startsWith("create")
    ? toolName.replace(/^create/, "update")
    : toolName;

  // Single check (most paths) OR loop with auto-suffix (categories).
  const baseSlug = String(proposed);
  if (!cfg.autoSuffix) {
    const collision = await isCollision(baseSlug);
    if (collision) {
      // Suggest the update-tool that OWNS the colliding record's table —
      // not the caller's resource type. createWebPage colliding with a
      // top category should suggest updateTopCategory, not updateWebPage.
      const updateTool = TABLE_TO_UPDATE_TOOL[collision.table] || correspondingUpdateTool;
      const action = toolName.startsWith("create")
        ? `Pick a different ${cfg.slugField}, or use ${updateTool} on the existing record (${collision.idField}=${collision.id}).`
        : `Pick a different ${cfg.slugField} for this record, or rename/delete the conflicting one first.`;
      return {
        ok: false,
        error: `${cfg.slugField} '${baseSlug}' already exists as ${collision.label} (${collision.idField}=${collision.id}). ${action} Duplicate URLs break BD's router and are not permitted.${buildProbeFailureNote()}`,
      };
    }
    // Only surface the warning when EVERY probe failed (genuine outage).
    // Per-site API-key permission gating means individual probe failures are
    // expected baseline noise, not "transient" — surfacing them every call
    // trains agents to ignore the warning when it actually matters.
    const totalProbes = SITE_NAMESPACE_TABLES.length;
    const uniqueFailures = new Set(probeFailures).size;
    if (uniqueFailures > 0 && uniqueFailures === totalProbes) {
      return { ok: true, slug: baseSlug, probe_warning: `Slug uniqueness could not be verified — all ${totalProbes} namespace probes failed (BD outage or auth issue). Re-check post-write if uniqueness is critical.` };
    }
    return { ok: true, slug: baseSlug };
  }

  // Auto-suffix path (categories): try base, then -1, -2, ... up to MAX.
  let attempt = 0;
  let candidate = baseSlug;
  while (attempt <= SLUG_AUTO_SUFFIX_MAX) {
    const collision = await isCollision(candidate);
    if (!collision) {
      args[cfg.slugField] = candidate; // mutate so the forwarded request uses the resolved slug
      const result = { ok: true, slug: candidate };
      if (attempt > 0) {
        result.adjusted = {
          from: baseSlug,
          to: candidate,
          suffix_n: attempt,
          reason: `${cfg.slugField} '${baseSlug}' was taken in the site URL namespace; auto-suffixed to '${candidate}'.`,
        };
        // Quiet for -1..-3 (silent suffix), surface for -4+ (unusual).
        if (attempt < SLUG_AUTO_SUFFIX_QUIET_THRESHOLD) delete result.adjusted;
      }
      const uniqueFails = new Set(probeFailures).size;
      if (uniqueFails > 0 && uniqueFails === SITE_NAMESPACE_TABLES.length) {
        result.probe_warning = `Slug uniqueness could not be verified — all ${SITE_NAMESPACE_TABLES.length} namespace probes failed (BD outage or auth issue). Re-check post-write if uniqueness is critical.`;
      }
      return result;
    }
    attempt++;
    candidate = `${baseSlug}-${attempt}`;
  }
  return {
    ok: false,
    error: `${cfg.slugField} '${baseSlug}' and all suffix variants up to '${baseSlug}-${SLUG_AUTO_SUFFIX_MAX}' are taken in the site URL namespace. Pick a meaningfully different name.${buildProbeFailureNote()}`,
  };
}

// ---------------------------------------------------------------------------
// MUTATE THROTTLE — sliding-window token bucket per API key.
//
// BD enforces ~100 API requests / 60 seconds default. Hitting that returns
// HTTP 429. The throttle absorbs bursts: if the in-flight + queued count
// for an API key would exceed the limit, new mutate calls wait their turn
// rather than 429-failing.
//
// Scope:
//   - Mutate calls only (create/update/delete prefixes). Reads pass through.
//   - Keyed by API key. Each customer site has its own bucket.
//   - Process-scoped Map. The npm package is stdio (one process per Claude
//     Desktop / Cursor session), so this is best-effort within that
//     session. Cross-process coordination isn't possible without an
//     external service. BD's per-key limiter is the authoritative ceiling.
//   - Surfaces `_request_queued_for_ms: N` on the response when delayed.
//
// Window: 60s rolling, capped at 100 mutates per window per key (matches
// BD's 100/60s). Max wait: 30s — past that, the call fails with a clear
// error rather than holding indefinitely.
//
// Mirrored byte-for-byte from Worker's `src/index.ts`. Keep in sync.
const MUTATE_WINDOW_MS = 60_000;
const MUTATE_MAX_PER_WINDOW = 100;
const MUTATE_MAX_WAIT_MS = 30_000;
const _mutateTimestamps = new Map();

function isMutateTool(toolName) {
  return /^(create|update|delete)/.test(toolName);
}

async function acquireMutateSlot(apiKey) {
  const now = Date.now();
  const arr = _mutateTimestamps.get(apiKey) || [];
  const cutoff = now - MUTATE_WINDOW_MS;
  let i = 0;
  while (i < arr.length && arr[i] < cutoff) i++;
  if (i > 0) arr.splice(0, i);

  if (arr.length < MUTATE_MAX_PER_WINDOW) {
    arr.push(now);
    _mutateTimestamps.set(apiKey, arr);
    return { delayMs: 0 };
  }

  const oldest = arr[0];
  const waitUntil = oldest + MUTATE_WINDOW_MS;
  const waitMs = waitUntil - now;
  if (waitMs > MUTATE_MAX_WAIT_MS) {
    return { error: `Rate limit queue full — would wait ${Math.round(waitMs / 1000)}s for a slot. BD allows ${MUTATE_MAX_PER_WINDOW} mutate calls per ${MUTATE_WINDOW_MS / 1000}s per API key. Slow down the bulk operation, batch fewer at a time, or wait 60s.` };
  }
  await new Promise((res) => setTimeout(res, Math.max(0, waitMs)));
  const now2 = Date.now();
  const arr2 = _mutateTimestamps.get(apiKey) || [];
  const cutoff2 = now2 - MUTATE_WINDOW_MS;
  let j = 0;
  while (j < arr2.length && arr2[j] < cutoff2) j++;
  if (j > 0) arr2.splice(0, j);
  arr2.push(now2);
  _mutateTimestamps.set(apiKey, arr2);
  return { delayMs: now2 - now };
}

// ---------------------------------------------------------------------------
// HTTP client
// ---------------------------------------------------------------------------

function makeRequest(config, method, urlPath, queryParams, bodyParams, clearFields) {
  return new Promise((resolve, reject) => {
    // Defensive trailing-slash strip at the request boundary — guarantees
    // no trailing slash on the base URL even if a future code path sets
    // config.apiUrl directly without going through parseArgs/normalizeUrl.
    // Customer ticket #578506.
    const baseUrl = (config.apiUrl || "").replace(/\/+$/, "");
    const fullUrl = new URL(urlPath, baseUrl);

    // Add query params. BD builds a multi-condition array from bracket keys
    // (property[]=X&property[]=Y), so the filter triplet appends under `${key}[]`;
    // other array params use the bare key. .append() per item (not .set(), which
    // joins as "a,b").
    if (queryParams) {
      for (const [key, val] of Object.entries(queryParams)) {
        if (val === undefined || val === null || val === "") continue;
        if (Array.isArray(val)) {
          const wireKey = FILTER_TRIPLET_KEYS.has(key) ? `${key}[]` : key;
          for (const item of val) {
            if (item === undefined || item === null || item === "") continue;
            fullUrl.searchParams.append(wireKey, String(item));
          }
        } else {
          fullUrl.searchParams.set(key, String(val));
        }
      }
    }

    const isHttps = fullUrl.protocol === "https:";
    const transport = isHttps ? https : http;

    let bodyStr = "";
    const hasClear = clearFields && clearFields.length > 0;
    if ((bodyParams && Object.keys(bodyParams).length > 0) || hasClear) {
      const params = new URLSearchParams(
        Object.entries(bodyParams || {}).filter(([, v]) => v !== undefined && v !== null && v !== "")
      );
      // BD update controllers gate clears on:
      //   isset($arguments[$column]) && ($value !== "" || in_array($column, $clearFields))
      // Both halves required on the wire: `col=` (so isset is true) AND
      // `__clear_fields=csv` (so BD treats the empty as intentional, not
      // just an unset value to drop).
      if (hasClear) {
        for (const name of clearFields) params.append(name, "");
        params.append("__clear_fields", clearFields.join(","));
      }
      bodyStr = params.toString();
    }

    const options = {
      hostname: fullUrl.hostname,
      port: fullUrl.port || (isHttps ? 443 : 80),
      path: fullUrl.pathname + fullUrl.search,
      method: method,
      headers: {
        "X-Api-Key": config.apiKey,
        "Accept": "application/json",
        "User-Agent": `brilliant-directories-mcp/${PACKAGE_VERSION} (node/${process.version})`,
      },
    };

    if (bodyStr) {
      options.headers["Content-Type"] = "application/x-www-form-urlencoded";
      options.headers["Content-Length"] = Buffer.byteLength(bodyStr);
    }

    if (config.debug) {
      // Redact API key from logged headers
      const safeHeaders = { ...options.headers, "X-Api-Key": "***REDACTED***" };
      // Redact sensitive body keys — debug mode only. Production requests
      // are NEVER logged (the `if (config.debug)` guard above). This list
      // exists so `--debug` output doesn't accidentally dump credentials
      // into stderr / log files during local troubleshooting.
      const SENSITIVE_KEYS = new Set(["password", "passwd", "pwd", "token", "api_key", "apikey", "cookie", "secret", "auth"]);
      const safeBody = bodyStr
        ? bodyStr.split("&").map((pair) => {
            const idx = pair.indexOf("=");
            if (idx === -1) return pair;
            const key = decodeURIComponent(pair.slice(0, idx));
            return SENSITIVE_KEYS.has(key.toLowerCase()) ? `${pair.slice(0, idx)}=***REDACTED***` : pair;
          }).join("&")
        : "";
      console.error(`[debug] -> ${method} ${fullUrl.href}`);
      console.error(`[debug]   headers: ${JSON.stringify(safeHeaders)}`);
      if (safeBody) console.error(`[debug]   body: ${safeBody}`);
    }

    const req = transport.request(options, (res) => {
      let data = "";
      res.on("data", (chunk) => (data += chunk));
      res.on("end", () => {
        if (config.debug) {
          console.error(`[debug] <- ${res.statusCode} ${method} ${fullUrl.href}`);
          console.error(`[debug]   body: ${data.length > 500 ? data.slice(0, 500) + "...[truncated]" : data}`);
        }
        // A redirect on a write downgrades the method to GET, dropping the
        // create/update/delete. The Location distinguishes the two causes.
        if (res.statusCode >= 300 && res.statusCode < 400 && method !== "GET") {
          resolve({ status: res.statusCode, body: { status: "error", message: `Write blocked by an HTTP ${res.statusCode} redirect to ${(res.headers.location || "").split("?")[0] || "(no Location header)"}. Different host: set your MCP site URL to that host and reconnect. Same host, different path: the site is rewriting API URLs - report it to BD support. Retrying will not help.` } });
          return;
        }
        const retryAfter = res.headers && res.headers["retry-after"];
        try {
          resolve({ status: res.statusCode, body: JSON.parse(data), retryAfter });
        } catch {
          resolve({ status: res.statusCode, body: data, retryAfter });
        }
      });
    });
    IN_FLIGHT_REQUESTS.add(req);
    req.on("close", () => IN_FLIGHT_REQUESTS.delete(req));

    req.on("error", (err) => {
      if (config.debug) console.error(`[debug] ✗ ${method} ${fullUrl.href} - ${err.message}`);
      reject(err);
    });
    // 30s matches BD's PHP `max_execution_time` (see CLAUDE.md server config).
    // Any BD API response will either arrive or the server-side will have
    // already killed the script — longer timeouts would just leak sockets.
    req.setTimeout(30000, () => {
      req.destroy();
      reject(new Error("Request timed out after 30s"));
    });

    if (bodyStr) req.write(bodyStr);
    req.end();
  });
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Setup wizard
// ---------------------------------------------------------------------------

function prompt(question, { hidden = false } = {}) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    if (hidden && process.stdin.isTTY) {
      // Mask input for API key
      process.stdout.write(question);
      const onData = (char) => {
        const c = char.toString("utf8");
        if (c === "\n" || c === "\r" || c === "\r\n" || c === "\u0004") {
          process.stdin.removeListener("data", onData);
          process.stdout.write("\n");
        } else if (c === "\u0003") {
          // Ctrl+C
          process.exit(130);
        } else {
          process.stdout.write("*");
        }
      };
      process.stdin.on("data", onData);
      rl.question("", (answer) => {
        rl.close();
        resolve(answer.trim());
      });
    } else {
      rl.question(question, (answer) => {
        rl.close();
        resolve(answer.trim());
      });
    }
  });
}

function getClientConfigPath(client) {
  const home = os.homedir();
  switch (client) {
    case "cursor":
      return path.join(home, ".cursor", "mcp.json");
    case "claude-desktop":
      if (process.platform === "darwin") {
        return path.join(home, "Library", "Application Support", "Claude", "claude_desktop_config.json");
      } else if (process.platform === "win32") {
        return path.join(process.env.APPDATA || path.join(home, "AppData", "Roaming"), "Claude", "claude_desktop_config.json");
      } else {
        return path.join(home, ".config", "Claude", "claude_desktop_config.json");
      }
    case "windsurf":
      return path.join(home, ".codeium", "windsurf", "mcp_config.json");
    case "claude-code":
      return null; // Claude Code uses `claude mcp add` CLI - we print instructions instead
    default:
      return null;
  }
}

function buildMcpServerEntry(apiKey, apiUrl) {
  return {
    command: "npx",
    args: ["-y", "brilliant-directories-mcp", "--api-key", apiKey, "--url", apiUrl],
  };
}

function writeClientConfig(configPath, serverName, entry) {
  const dir = path.dirname(configPath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

  let existing = { mcpServers: {} };
  if (fs.existsSync(configPath)) {
    try {
      const raw = fs.readFileSync(configPath, "utf8").trim();
      if (raw) existing = JSON.parse(raw);
      if (!existing.mcpServers || typeof existing.mcpServers !== "object") {
        existing.mcpServers = {};
      }
    } catch (err) {
      console.error(`\nCould not parse existing config at ${configPath}`);
      console.error(`Error: ${err.message}`);
      console.error("Skipping write to avoid overwriting. Fix the file manually and rerun --setup.");
      return false;
    }
  }

  existing.mcpServers[serverName] = entry;
  fs.writeFileSync(configPath, JSON.stringify(existing, null, 2) + "\n");
  return true;
}

async function runSetup(cliConfig) {
  cliConfig = cliConfig || {};
  const flagUrl = cliConfig.apiUrl || "";
  const flagKey = cliConfig.apiKey || "";
  const flagClient = (cliConfig.client || "").toLowerCase();
  const autoYes = !!cliConfig.yes;

  // Non-interactive when all three required values are provided via flags or env
  const nonInteractive = !!(flagUrl && flagKey && flagClient);

  console.log("");
  console.log("Brilliant Directories MCP - Setup Wizard");
  console.log("=========================================");
  if (nonInteractive) {
    console.log("(non-interactive mode - all values supplied via flags)");
  }
  console.log("");

  // URL
  let apiUrl = flagUrl;
  if (apiUrl) {
    apiUrl = normalizeUrl(apiUrl);
  } else {
    while (!apiUrl) {
      const raw = await prompt("Your BD site URL (e.g. https://mysite.com): ");
      if (!raw) {
        console.log("  Please enter your site URL.");
        continue;
      }
      apiUrl = normalizeUrl(raw);
    }
  }

  // API Key
  let apiKey = flagKey;
  if (!apiKey) {
    console.log("");
    console.log("Get an API key from: BD Admin > Developer Hub > Generate API Key");
    while (!apiKey) {
      const raw = await prompt("Your BD API key: ", { hidden: true });
      if (!raw) {
        console.log("  Please paste your API key.");
        continue;
      }
      apiKey = raw;
    }
  }

  // Verify
  console.log("");
  process.stdout.write("Testing connection... ");
  try {
    const result = await makeRequest({ apiKey, apiUrl, debug: false }, "GET", "/api/v2/token/verify", null, null);
    if (result.status >= 200 && result.status < 300 && result.body?.status === "success") {
      console.log("OK");
    } else {
      console.log("FAILED");
      console.log(`  HTTP ${result.status}: ${JSON.stringify(result.body)}`);
      console.log("");
      console.log("Setup will still write the config, but your AI agent won't be able to call the API until this is fixed.");
      if (autoYes || nonInteractive) {
        console.log("Continuing because --yes or --url/--api-key/--client were all provided.");
      } else {
        const proceed = await prompt("Continue anyway? (y/N): ");
        if (!/^y/i.test(proceed)) {
          console.log("Setup cancelled.");
          process.exit(1);
        }
      }
    }
  } catch (err) {
    console.log("FAILED");
    console.log(`  ${err.message}`);
    if (autoYes || nonInteractive) {
      console.log("Continuing because --yes or --url/--api-key/--client were all provided.");
    } else {
      const proceed = await prompt("Continue anyway? (y/N): ");
      if (!/^y/i.test(proceed)) {
        console.log("Setup cancelled.");
        process.exit(1);
      }
    }
  }

  // Client selection
  const entry = buildMcpServerEntry(apiKey, apiUrl);
  const serverName = "brilliant-directories";

  // Map from `--client` flag value → { key, label }.
  // `print` and `other` both resolve to key "other" (same setup-generation
  // code path — we don't know how to auto-configure their IDE, so we just
  // print the snippet). The distinct labels are UX clarity: `--client=print`
  // was chosen by a user who wants *just* the snippet and will paste it
  // themselves; `--client=other` is the catch-all for IDEs we haven't
  // specifically added support for. Both print the same thing under the
  // hood; only the label in the banner differs. Not a bug.
  const CLIENT_MAP = {
    cursor:          { key: "cursor",         label: "Cursor" },
    "claude-desktop":{ key: "claude-desktop", label: "Claude Desktop" },
    windsurf:        { key: "windsurf",       label: "Windsurf" },
    "claude-code":   { key: "claude-code",    label: "Claude Code" },
    print:           { key: "other",          label: "Print-only" },
    other:           { key: "other",          label: "Other" },
  };

  let clientKey, clientLabel;
  if (flagClient) {
    const picked = CLIENT_MAP[flagClient];
    if (!picked) {
      console.error(`Error: unknown --client value "${flagClient}". Expected one of: cursor, claude-desktop, windsurf, claude-code, print.`);
      process.exit(1);
    }
    clientKey = picked.key;
    clientLabel = picked.label;
  } else {
    console.log("");
    console.log("Where are you using this?");
    console.log("  1) Cursor");
    console.log("  2) Claude Desktop");
    console.log("  3) Windsurf");
    console.log("  4) Claude Code (CLI)");
    console.log("  5) Other / just show me the config");
    const choice = await prompt("Choice [1-5]: ");
    switch ((choice || "").trim()) {
      case "1": clientKey = "cursor"; clientLabel = "Cursor"; break;
      case "2": clientKey = "claude-desktop"; clientLabel = "Claude Desktop"; break;
      case "3": clientKey = "windsurf"; clientLabel = "Windsurf"; break;
      case "4": clientKey = "claude-code"; clientLabel = "Claude Code"; break;
      default: clientKey = "other"; clientLabel = "Other";
    }
  }

  console.log("");

  if (clientKey === "claude-code") {
    console.log("For Claude Code, run this command in your terminal:");
    console.log("");
    console.log(`  claude mcp add ${serverName} -- npx -y brilliant-directories-mcp --api-key ${apiKey} --url ${apiUrl}`);
    console.log("");
    console.log("Then restart Claude Code and ask: \"List members on my BD site\"");
  } else if (clientKey === "other") {
    console.log("Add this to your MCP client's config file:");
    console.log("");
    console.log(JSON.stringify({ mcpServers: { [serverName]: entry } }, null, 2));
    console.log("");
    console.log("Then restart your client and ask: \"List members on my BD site\"");
  } else {
    const configPath = getClientConfigPath(clientKey);
    const wrote = writeClientConfig(configPath, serverName, entry);
    if (wrote) {
      console.log(`Config written to:`);
      console.log(`  ${configPath}`);
      console.log("");
      console.log(`Done! Restart ${clientLabel} and ask Claude:`);
      console.log(`  "List members on my BD site"`);
    }
  }

  console.log("");
  process.exit(0);
}

async function runVerify(config) {
  try {
    const result = await makeRequest(config, "GET", "/api/v2/token/verify", null, null);
    if (result.status >= 200 && result.status < 300 && result.body?.status === "success") {
      console.log(`OK - credentials verified against ${config.apiUrl}`);
      if (result.body.data) {
        console.log(JSON.stringify(result.body.data, null, 2));
      }
      process.exit(0);
    } else {
      console.error(`FAIL - HTTP ${result.status}`);
      console.error(typeof result.body === "string" ? result.body : JSON.stringify(result.body, null, 2));
      process.exit(2);
    }
  } catch (err) {
    console.error(`FAIL - ${err.message}`);
    process.exit(2);
  }
}

async function main() {
  const config = parseArgs();

  if (config.setup) {
    await runSetup(config);
    return;
  }

  if (config.verify) {
    await runVerify(config);
    return;
  }

  const spec = loadSpec();
  const { tools, toolMap } = buildTools(spec);

  const server = new Server(
    {
      name: "brilliant-directories-mcp",
      version: PACKAGE_VERSION,
    },
    {
      capabilities: {
        tools: {},
      },
      instructions: INSTRUCTIONS,
    }
  );

  // List tools
  server.setRequestHandler(ListToolsRequestSchema, async () => {
    return { tools };
  });

  // Same argument check, error text and unknown-key handling as the Worker's SDK.
  const inputValidators = {};
  for (const tool of tools) {
    const shape = jsonSchemaToZodShape(z, tool.inputSchema.properties, new Set(tool.inputSchema.required || []), tool.name.startsWith("create"));
    const routingMode = EAV_ROUTES[tool.name] && EAV_ROUTES[tool.name].routingMode;
    inputValidators[tool.name] = acceptsUnknownParams(tool.name, routingMode) ? z.object(shape).passthrough() : strictParams(z, tool.name, shape) || z.object(shape);
  }

  // Call tool
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    signInArgs(request.params.name, request.params.arguments);
    return signInResult(request.params.name, await callToolInner(request));
  });
  const callToolInner = async (request) => {
    const { name } = request.params;
    let args = request.params.arguments;
    if (inputValidators[name]) {
      const parsed = await inputValidators[name].safeParseAsync(args || {});
      if (!parsed.success) {
        const message = new McpError(ErrorCode.InvalidParams, `Input validation error: Invalid arguments for tool ${name}: ${getParseErrorMessage(parsed.error)}`).message;
        return { content: [{ type: "text", text: message }], isError: true };
      }
      args = parsed.data;
    }
    coerceStringifiedFilterArrays(args);
    unescapeDoubledLineBreaks(args);
    const addOnErr = addOnIdProblem(args);
    if (addOnErr) return { content: [{ type: "text", text: JSON.stringify({ status: "error", code: -32602, message: addOnErr }) }], isError: true };

    // Synthetic tool: getBrandKit - intercept BEFORE the toolMap lookup so the handler
    // is independent of whether the spec entry happens to be registered in toolMap.
    // BD stores design settings across multiple `layout_group`s (e.g. default_layout,
    // theme_1), and the admin UI reads whichever row has the saved value regardless
    // of group. BD's admin AI Companion also queries by setting_name only, taking
    // whichever layout_group row comes back. We match that behavior: N parallel calls
    // (one per slot in our mapping), each filtered by setting_name only.
    // Rate limit: 20 parallel reads is comfortably under BD's 100 req/60s default.
    // Synthetic tool: createCategoryTree — wrapper-native, orchestrates BD writes.
    if (name === "createCategoryTree") {
      const tree = await buildCategoryTree(config, args || {});
      return {
        content: [{ type: "text", text: JSON.stringify(tree, null, 2) }],
        isError: tree.status === "error",
      };
    }

    // Synthetic tool: updatePageCss — reads, edits and rewrites one page's content_css.
    if (name === "updatePageCss") {
      const edited = await updatePageCss(config, args || {});
      return {
        content: [{ type: "text", text: JSON.stringify(edited, null, 2) }],
        isError: edited.status === "error",
      };
    }

    if (name === "setSidebarWidgets") {
      const set = await setSidebarWidgets(config, args || {});
      return {
        content: [{ type: "text", text: JSON.stringify(set, null, 2) }],
        isError: set.status === "error",
      };
    }

    if (name === "copyForm" || name === "renameForm") {
      const done = name === "copyForm" ? await copyForm(config, args || {}) : await renameForm(config, args || {});
      if (done.form && done.form.form_name) { const websiteId = await getWebsiteInfoCached(config.domain, config.apiKey); if (websiteId) done.form._admin_edit_url = _buildFormAdminEditUrl(websiteId, done.form.form_name); }
      return {
        content: [{ type: "text", text: JSON.stringify(done, null, 2) }],
        isError: done.status === "error",
      };
    }

    if (name === "searchByName") {
      const found = await searchByName(config, args || {});
      return { content: [{ type: "text", text: JSON.stringify(found) }], isError: found.status === "error" };
    }

    if (name === "copyMenu") {
      const done = await copyMenu(config, args || {});
      return {
        content: [{ type: "text", text: JSON.stringify(done, null, 2) }],
        isError: done.status === "error",
      };
    }

    // Synthetic tool: getDesignSettings — read-only, one block of design settings at a time.
    if (name === "getDesignSettings") {
      const settings = await getDesignSettings(config, args || {});
      return {
        content: [{ type: "text", text: JSON.stringify(settings) }],
        isError: settings.status === "error",
      };
    }

    // Synthetic tool: updateDesignSettings — checks every value against the map, then one all-or-nothing write.
    if (name === "updateDesignSettings") {
      const heroSet = args && args.settings && typeof args.settings === "object" ? args.settings : {};
      if (Object.keys(heroSet).some((k) => typeof heroSet[k] === "string" && HERO_EXTRA_SC.test(heroSet[k]))) return { content: [{ type: "text", text: JSON.stringify({ status: "refused", problems: [HERO_EXTRA_NO] }) }], isError: true };
      const changed = await updateDesignSettings(config, args || {});
      return {
        content: [{ type: "text", text: JSON.stringify(changed) }],
        isError: changed.status === "error" || changed.status === "refused",
      };
    }

    // Synthetic tool: getImageDimensions — wrapper-native, does NOT proxy to BD.
    if (name === "getImageDimensions") {
      if (args && args.urls !== undefined) {
        const batch = await fetchImageDimensionsBatch(args.urls);
        return {
          content: [{ type: "text", text: JSON.stringify(batch, null, 2) }],
          isError: batch.status === "error",
        };
      }
      const one = await fetchImageDimensionsForUrl(args && args.url);
      if (one.status === "error") {
        return {
          content: [{ type: "text", text: JSON.stringify(one) }],
          isError: true,
        };
      }
      return {
        content: [{ type: "text", text: JSON.stringify(one, null, 2) }],
      };
    }

    if (name === "getStockVideo") {
      const sv = await stockVideos(args && args.urls);
      return { content: [{ type: "text", text: JSON.stringify(sv, null, 2) }], isError: sv.status === "error" };
    }

    if (name === "getBrandKit") {
      const SLOTS_WITH_DEFAULTS = {
        custom_1:   "rgb(255,255,255)",
        custom_2:   "rgb(51,51,51)",
        custom_3:   "Inter",
        custom_58:  "rgb(39,108,207)",
        custom_59:  "rgb(255,255,255)",
        custom_60:  "rgb(24,46,69)",
        custom_61:  "rgb(255,255,255)",
        custom_62:  "rgb(3,138,114)",
        custom_63:  "rgb(255,255,255)",
        custom_64:  "rgb(240,173,78)",
        custom_65:  "rgb(255,255,255)",
        custom_66:  "rgb(217,83,79)",
        custom_67:  "rgb(255,255,255)",
        custom_71:  "rgb(255,255,255)",
        custom_72:  "rgb(230,232,236)",
        custom_73:  "rgb(24,46,69)",
        custom_74:  "rgb(242,243,245)",
        custom_75:  "rgb(24,46,69)",
        custom_134: "rgb(24,46,69)",
        // custom_208 = heading_font (optional override). null means "if the
        // site hasn't set a distinct heading font, fall back to custom_3 (the
        // body font)" — the fallback is applied in the getBrandKit response
        // construction below at `heading_font: pick("custom_208", ...)`.
        // Most sites leave heading + body the same, so null is the common case.
        custom_208: null,
      };
      try {
        const slots = Object.keys(SLOTS_WITH_DEFAULTS);
        // Parallel per-slot fetch - each call is filtered by setting_name only
        // (no layout_group filter, matching BD's handler.php behavior).
        const results = await Promise.all(
          slots.map((slot) =>
            makeRequest(
              config,
              "GET",
              "/api/v2/website_design_settings/get",
              {
                property: "setting_name",
                property_value: slot,
                property_operator: "=",
              },
              null
            ).catch((err) => ({ status: 0, body: null, error: err }))
          )
        );
        const bySlot = {};
        const failedSlots = [];
        for (let i = 0; i < slots.length; i++) {
          const slot = slots[i];
          const res = results[i];
          if (res && res.status === 200 && res.body && res.body.status === "success") {
            const rows = Array.isArray(res.body.message) ? res.body.message : [];
            // Take the first row BD returns (BD's admin AI Companion does the same  - 
            // takes whichever layout_group row happens to come first for this setting_name).
            if (rows[0] && rows[0].setting_value !== undefined) {
              bySlot[slot] = rows[0].setting_value;
            }
            // Missing row (empty message array) is normal - slot just isn't set on this site;
            // fallback applies silently, not a failure.
          } else {
            // Non-200 / non-success / network error - BD fetch actually failed for this slot
            failedSlots.push(slot);
          }
        }
        // Butler canonical mapping (18 color slots + 2 fonts) with BD-default fallbacks
        const pick = (slot, fallback) => {
          const v = bySlot[slot];
          return (v === undefined || v === null || v === "") ? fallback : v;
        };
        const kit = {
          body: {
            background: pick("custom_1",  "rgb(255,255,255)"),
            text:       pick("custom_2",  "rgb(51,51,51)"),
            font:       pick("custom_3",  "Inter"),
          },
          primary: {
            color:   pick("custom_58", "rgb(39,108,207)"),
            text_on: pick("custom_59", "rgb(255,255,255)"),
          },
          dark: {
            color:   pick("custom_60", "rgb(24,46,69)"),
            text_on: pick("custom_61", "rgb(255,255,255)"),
          },
          muted: {
            color:   pick("custom_74", "rgb(242,243,245)"),
            text_on: pick("custom_75", "rgb(24,46,69)"),
          },
          success_accent: {
            color:   pick("custom_62", "rgb(3,138,114)"),
            text_on: pick("custom_63", "rgb(255,255,255)"),
          },
          warm_accent: {
            color:   pick("custom_64", "rgb(240,173,78)"),
            text_on: pick("custom_65", "rgb(255,255,255)"),
          },
          alert_accent: {
            color:   pick("custom_66", "rgb(217,83,79)"),
            text_on: pick("custom_67", "rgb(255,255,255)"),
          },
          card: {
            background: pick("custom_71",  "rgb(255,255,255)"),
            border:     pick("custom_72",  "rgb(230,232,236)"),
            text:       pick("custom_73",  "rgb(24,46,69)"),
            title:      pick("custom_134", "rgb(24,46,69)"),
          },
          heading_font: pick("custom_208", pick("custom_3", "Inter")),
          usage_guidance: {
            primary:        "Brand color - main CTA buttons, key interactive elements, dominant accents.",
            dark:           "High-contrast sections, strong backgrounds, or text when appropriate to the theme.",
            muted:          "Subtle section backgrounds, dividers, low-emphasis UI areas, badges, pills or tags.",
            success_accent: "Confirmations, positive states, growth indicators, or a complementary design accent when layout benefits from a second color voice.",
            warm_accent:    "Attention accent - badges, highlights, tags, warm visual punctuation when design needs a pop of energy.",
            alert_accent:   "Urgency accent - errors, warnings, sale badges, limited-time callouts, elements that command immediate attention.",
            tint_rule:      "Derive lighter or darker tints from any palette color for backgrounds, hover states, borders, or low-emphasis UI layers. Do NOT introduce new unrelated hues.",
            font_rule:      "body.font and heading_font are already globally loaded on the site - do NOT redefine them in content_css. To switch to a different family on a specific page, load the font in the WebPage's content_head field as a <link rel='stylesheet' href='https://fonts.googleapis.com/...'> tag, then use the font-family in content_css. NEVER @import fonts inside content_css - @import is render-blocking and causes FOUC/CLS (content shifts as the font loads). Same rule applies to external stylesheets: link-tag in content_head, never @import in content_css.",
          },
        };
        // If any BD fetches failed outright (network / non-200), surface it so the
        // agent knows some values are fallbacks, not live site data. A missing row
        // on a successful fetch (slot just isn't set) is NOT a failure - fallback
        // silently applies; that's the documented design.
        if (failedSlots.length > 0) {
          kit._warnings = [
            `${failedSlots.length} of ${slots.length} brand-kit slots failed to fetch from BD (network or non-200 response): ${failedSlots.join(", ")}. Those slots fell back to BD defaults, which may not match the site's actual branding. Retry the tool in a few seconds; if the list persists, the BD API may be having issues.`,
          ];
        }
        return {
          content: [{ type: "text", text: JSON.stringify(kit, null, 2) }],
        };
      } catch (err) {
        return {
          content: [{ type: "text", text: `getBrandKit error: ${err.message || String(err)}` }],
          isError: true,
        };
      }
    }

    // Generic tool dispatch for OpenAPI-backed tools
    const toolDef = toolMap[name];
    if (!toolDef) {
      return {
        content: [{ type: "text", text: `Unknown tool: ${name}` }],
        isError: true,
      };
    }

    try {
      // Extract lean-response include flags (user/post/category read tools); these are
      // MCP-wrapper params, not BD API params - never forward to BD.
      const includeFlags = {};
      const isUserReadTool = USER_READ_TOOLS.has(name);
      const isPostReadTool = POST_READ_TOOLS.has(name);
      const isCategoryReadTool = CATEGORY_READ_TOOLS.has(name);
      const isPostTypeReadTool = POST_TYPE_READ_TOOLS.has(name);
      const isWebPageReadTool = WEB_PAGE_READ_TOOLS.has(name);
      const isWidgetReadTool = WIDGET_READ_TOOLS.has(name);
      const isFormInquiryReadTool = FORM_INQUIRY_READ_TOOLS.has(name);
      const isPlanReadTool = PLAN_READ_TOOLS.has(name);
      const isEmailTemplateReadTool = EMAIL_TEMPLATE_READ_TOOLS.has(name);
      const isReviewReadTool = REVIEW_READ_TOOLS.has(name);
      const isFormReadTool = FORM_READ_TOOLS.has(name);
      const isFormFieldReadTool = FORM_FIELD_READ_TOOLS.has(name);
      const isMenuReadTool = MENU_READ_TOOLS.has(name);
      const isMenuItemReadTool = MENU_ITEM_READ_TOOLS.has(name);
      const isPhotoReadTool = PHOTO_READ_TOOLS.has(name);
      const leanFlagList = isUserReadTool
        ? USER_LEAN_INCLUDE_FLAGS
        : isPostReadTool
          ? POST_LEAN_INCLUDE_FLAGS
          : isCategoryReadTool
            ? CATEGORY_LEAN_INCLUDE_FLAGS
            : isPostTypeReadTool
              ? POST_TYPE_LEAN_INCLUDE_FLAGS
              : isWebPageReadTool
                ? WEB_PAGE_LEAN_INCLUDE_FLAGS
                : isWidgetReadTool
                  ? WIDGET_LEAN_INCLUDE_FLAGS
                  : isFormInquiryReadTool
                  ? FORM_INQUIRY_LEAN_INCLUDE_FLAGS
                  : isPlanReadTool
                  ? PLAN_LEAN_INCLUDE_FLAGS
                  : isEmailTemplateReadTool
                    ? EMAIL_TEMPLATE_LEAN_INCLUDE_FLAGS
                    : isReviewReadTool
                      ? REVIEW_LEAN_INCLUDE_FLAGS
                      : isFormReadTool
                        ? FORM_LEAN_INCLUDE_FLAGS
                        : isFormFieldReadTool
                          ? FORM_FIELD_LEAN_INCLUDE_FLAGS
                          : isMenuReadTool
                            ? MENU_LEAN_INCLUDE_FLAGS
                            : isMenuItemReadTool
                              ? MENU_ITEM_LEAN_INCLUDE_FLAGS
                              : isPhotoReadTool
                                ? PHOTO_LEAN_INCLUDE_FLAGS
                                : null;
      if (leanFlagList) {
        for (const flag of leanFlagList) {
          if (args && flag in args) {
            includeFlags[flag] = args[flag];
            delete args[flag];
          }
        }
      }

      // fields_only — exact-list response trim on post reads (authoritative
      // over include_* flags). Consumed wrapper-side; validated upfront so a
      // typo fails loud before any BD call instead of silently dropping a
      // dedup-criteria column.
      let fieldsOnly = null;
      if (name === "listSingleImagePosts" && args && args.fields_only !== undefined) {
        const raw = String(args.fields_only);
        delete args.fields_only;
        fieldsOnly = raw.split(",").map((s) => s.trim()).filter(Boolean);
        const unknown = fieldsOnly.filter((f) => !POST_FIELDS_ONLY_REQUESTABLE.has(f));
        if (unknown.length) {
          return { content: [{ type: "text", text: JSON.stringify({ status: "error", message: `fields_only contains unknown field name(s): [${unknown.join(", ")}]. Each name must be a requestable post field (check spelling against the tool's field list); the trim keeps exactly the named fields per row.` }) }], isError: true };
        }
        if (!fieldsOnly.length) fieldsOnly = null;
      }

      // HARD CAP — clamp `limit > 100` to 100 silently (BD's server-side
      // max). BD itself silently clamps but doesn't tell the agent, so a
      // limit=99999 call returns ~100 records with no signal that the
      // request was capped. Surface `_limit_clamped` so the agent knows to
      // paginate via `next_page` for the rest.
      let _limitClamped = null;
      if (args && typeof args === "object") {
        const requestedLimit = Number(args.limit);
        if (Number.isFinite(requestedLimit) && requestedLimit > 100) {
          _limitClamped = `limit reduced from ${requestedLimit} to 100 (BD's server-side maximum). To get more rows, paginate via the next_page cursor returned in this response.`;
          args.limit = 100;
        }
      }

      // TRANSPORT STABILITY GUARD — auto-throttle heavy reads.
      //
      // When ANY include_* flag is true, each row balloons (users: ~5-10KB
      // with subscription/services/photos/transactions schemas; web pages:
      // 14-41KB with content+code blobs). At limit=50 a single response can
      // exceed 300KB-2MB, which the MCP transport (stdio buffer, Streamable
      // HTTP, SSE) intermittently truncates without a clean error — agents
      // see silent timeouts. Cap progressively and add a `_throttled` warning.
      // Adjustment, not rejection: agent always gets results; the warning
      // teaches them to paginate or drop heavy includes.
      //
      // Throttle tiers:
      //   USER_READ_TOOLS + any include_* flag                → cap limit at 25
      //   listWebPages + any include_* flag                   → cap limit at 25
      //   listWebPages + include_content AND include_code     → cap limit at 10 (worst case — both heavy buckets)
      let _throttleWarning = null;
      const _menuItemFix = menuItemActiveToDisplay(name, args);
      if (_menuItemFix && _menuItemFix.error) return { content: [{ type: "text", text: JSON.stringify({ status: "error", code: -32602, message: _menuItemFix.error }) }] };
      const _menuDisplayNote = _menuItemFix && _menuItemFix.note;
      if (args && typeof args === "object") {
        const heavyActive = Object.values(includeFlags).some((v) => v === true || v === "1" || v === 1);
        const requested = Number(args.limit);
        if (isUserReadTool && heavyActive && Number.isFinite(requested) && requested > 25) {
          _throttleWarning = `limit reduced from ${requested} to 25 because heavy include_* flag is set. To get more rows: (1) paginate with next_page, (2) drop include_* for a lean enumeration first then call getUser per-record for the few you need enriched, or (3) call without include_* and re-query specific user_ids individually.`;
          args.limit = 25;
          console.error(`[throttle] ${name}: ${_throttleWarning}`);
        } else if (name === "listWebPages" && heavyActive && Number.isFinite(requested)) {
          const bothHeavy = (includeFlags.include_content === true || includeFlags.include_content === "1" || includeFlags.include_content === 1) &&
                            (includeFlags.include_code === true || includeFlags.include_code === "1" || includeFlags.include_code === 1);
          const cap = bothHeavy ? 10 : 25;
          if (requested > cap) {
            _throttleWarning = `limit reduced from ${requested} to ${cap} because ${bothHeavy ? "BOTH include_content AND include_code are set (heaviest combo — pages can be 30-40KB each)" : "a heavy include_* flag is set"}. To get more rows: (1) paginate with next_page, (2) drop include_* for a lean enumeration first then call getWebPage per-record for the few you need enriched, or (3) split the read — separate calls with include_content=true and include_code=true.`;
            args.limit = cap;
            console.error(`[throttle] ${name}: ${_throttleWarning}`);
          }
        }
      }

      // A plain page number is not the API's cursor (see resolveListPage). After the limit caps, whose size goes into the cursor.
      let _pageNumber;
      if (name.startsWith("list") && args && args.page !== undefined) {
        const resolved = resolveListPage(name, args, false);
        if (resolved.error) {
          return { content: [{ type: "text", text: JSON.stringify({ status: "error", code: -32602, message: resolved.error }) }] };
        }
        _pageNumber = resolved.numbered;
        if (resolved.page === undefined) delete args.page;
        else args.page = resolved.page;
      }
      const _cut = wholeList(name, args);
      // searchUsers — force structured-array output. BD's default is an HTML
      // markup blob agents can't parse; force `array` so the wrapper always
      // gets records. Spec already removed the html option from the input
      // schema; this is defense-in-depth. BD-mandatory plumbing — do NOT
      // surface as a response echo.
      if (name === "searchUsers" && args && typeof args === "object") {
        args.output_type = "array";
      }

      // createRedirect / updateRedirect — wrapper-managed `type`. Spec hides
      // `type` from input. BD's other type values (`profile`, `post`,
      // `category`) are reserved for system auto-redirects. Force `custom`.
      if ((name === "createRedirect" || name === "updateRedirect") && args && typeof args === "object") {
        args.type = "custom";
      }

      if (name === "updateMembershipPlan" && args && typeof args === "object") {
        const planErr = await _checkPlanDashboardArgs(config.domain, config.apiKey, args);
        if (planErr) {
          return { content: [{ type: "text", text: JSON.stringify({ status: "error", code: -32602, message: planErr }) }] };
        }
      }

      // createTag / updateTag — wrapper-managed audit fields. `added_by`
      // and `updated_by` are audit-trail columns BD never FK-enforces;
      // hardcode to 0 (AI-as-system-actor semantics). Spec hides from input.
      if (name === "createTag" && args && typeof args === "object") {
        args.added_by = 0;
      }
      if (name === "updateTag" && args && typeof args === "object") {
        args.updated_by = 0;
      }

      // getPostTypeCustomFields — accept `system_name` as alternative to
      // numeric `data_id`. Resolve via post-types cache. Refuse on neither,
      // both, or unknown system_name.
      if (name === "getPostTypeCustomFields" && args && typeof args === "object") {
        const hasDataId = args.data_id !== undefined && args.data_id !== null && args.data_id !== "";
        const hasSysName = typeof args.system_name === "string" && args.system_name.trim().length > 0;
        if (!hasDataId && !hasSysName) {
          return { content: [{ type: "text", text: JSON.stringify({ status: "error", code: -32602, message: "getPostTypeCustomFields requires exactly one of `data_id` (numeric) or `system_name` (string, e.g. `website_blog_article`). Use `listPostTypes` to discover both." }) }] };
        }
        if (hasDataId && hasSysName) {
          return { content: [{ type: "text", text: JSON.stringify({ status: "error", code: -32602, message: "getPostTypeCustomFields accepts `data_id` OR `system_name`, not both. Pick one." }) }] };
        }
        if (hasSysName) {
          const target = String(args.system_name).trim();
          const rows = await getPostTypesCached(config.domain, config.apiKey);
          if (!rows) {
            return { content: [{ type: "text", text: JSON.stringify({ status: "error", code: -32603, message: `Could not resolve system_name='${target}' — post-types lookup failed (BD unreachable or rate-limited). Retry, or pass numeric data_id directly.` }) }] };
          }
          const match = rows.find((r) => (r.system_name || "").trim().toLowerCase() === target.toLowerCase());
          if (!match) {
            const known = rows.map((r) => r.system_name).filter(Boolean).slice(0, 12).join(", ");
            return { content: [{ type: "text", text: JSON.stringify({ status: "error", code: -32602, message: `system_name='${target}' not found on this site. Known system_names include: ${known}. Use \`listPostTypes\` to see the full list.` }) }] };
          }
          args.data_id = Number(match.data_id);
          delete args.system_name;
        }
      }


      // MUTATE THROTTLE — for create/update/delete only. Absorbs bursts
      // inside BD's 100/60s rate limit so power-user bulk operations
      // don't trip 429s. Reads pass through unthrottled. Process-scoped
      // bucket; see `acquireMutateSlot` for mechanics.
      let _requestQueuedForMs = 0;
      if (isMutateTool(name)) {
        const slot = await acquireMutateSlot(config.apiKey);
        if (slot && slot.error) {
          return { content: [{ type: "text", text: JSON.stringify({ status: "error", code: -32000, message: slot.error }) }] };
        }
        _requestQueuedForMs = (slot && slot.delayMs) || 0;
      }

      // SAFETY GUARD: users_meta writes must pass compound identity.
      // Protects against cross-table destruction/corruption - the same `database_id`
      // belongs to UNRELATED rows on different parent tables. Acting on meta_id or
      // database_id alone risks mutating/deleting/corrupting an unrelated table.
      //
      // createUserMeta is also guarded here as defense-in-depth. The tool is
      // currently hidden from the agent tool surface (see HIDDEN_TOOLS), so
      // this branch is dead code today. If it's ever re-exposed, the guard still
      // fires. Rationale for keeping both layers: removing from HIDDEN_TOOLS should
      // require a second change to remove the guard too - two steps = two chances
      // to notice it's a destructive decision.
      //
      // Hardening details:
      //   - Case-insensitive tool name match
      //   - Safely handles undefined/non-object args (no TypeError)
      //   - Rejects numeric/string zero for meta_id + database_id (BD AUTO_INCREMENT starts at 1)
      const lname = typeof name === "string" ? name.toLowerCase() : "";
      const isUsersMetaWrite =
        lname === "deleteusermeta" ||
        lname === "updateusermeta" ||
        lname === "createusermeta";
      if (isUsersMetaWrite) {
        const a = (args && typeof args === "object") ? args : {};
        const isCreate = lname === "createusermeta";
        const missing = [];
        const invalid = [];
        // meta_id required only for update/delete; createUserMeta assigns it.
        if (!isCreate) {
          if (a.meta_id === undefined || a.meta_id === null || a.meta_id === "") {
            missing.push("meta_id");
          } else if (a.meta_id === 0 || a.meta_id === "0") {
            invalid.push("meta_id (zero is not a valid row id)");
          }
        }
        // database required always. Must be non-empty string.
        if (!a.database || typeof a.database !== "string" || a.database.trim() === "") {
          missing.push("database");
        }
        // database_id required always. Reject zero.
        if (a.database_id === undefined || a.database_id === null || a.database_id === "") {
          missing.push("database_id");
        } else if (a.database_id === 0 || a.database_id === "0") {
          invalid.push("database_id (zero is not a valid parent row id)");
        }
        if (missing.length > 0 || invalid.length > 0) {
          const parts = [];
          if (missing.length > 0) parts.push(`missing: ${missing.join(", ")}`);
          if (invalid.length > 0) parts.push(`invalid: ${invalid.join(", ")}`);
          return {
            content: [{
              type: "text",
              text: `${name} SAFETY GUARD: users_meta writes require compound identity (${isCreate ? "database + database_id" : "meta_id + database + database_id"}). ${parts.join(". ")}. WHY: the same numeric database_id can belong to unrelated rows on different parent tables. Always pass the full compound identity together.`
            }],
            isError: true,
          };
        }
        // Cross-table identity verification: pre-fetch the meta_id and confirm
        // the (database, database_id) the agent passed actually matches the
        // row. Without this, BD's update/delete with a wrong identity pair
        // hangs the connection until the 4-minute MCP transport timeout
        // (BD does a multi-condition UPDATE that finds zero rows and stalls).
        // Skip on createUserMeta (no meta_id yet) and skip the verify call's
        // own probe failures (treat as soft — let BD reject if it must).
        if (!isCreate) {
          try {
            const verify = await makeRequest(
              config,
              "GET",
              `/api/v2/users_meta/get/${encodeURIComponent(String(a.meta_id))}`,
              null,
              null
            );
            // BD returns `message` as an array containing one row; unwrap it.
            const msg = verify && verify.body && verify.body.message;
            const row = Array.isArray(msg) ? msg[0] : msg;
            const realDb = row && (row.database != null ? String(row.database) : null);
            const realPid = row && (row.database_id != null ? String(row.database_id) : null);
            const sentDb = String(a.database);
            const sentPid = String(a.database_id);
            if (realDb !== null && realPid !== null && (realDb !== sentDb || realPid !== sentPid)) {
              return {
                content: [{
                  type: "text",
                  text: `${name} CROSS-TABLE GUARD: meta_id=${a.meta_id} actually belongs to (database="${realDb}", database_id=${realPid}), not (database="${sentDb}", database_id=${sentPid}) you passed. Refusing to forward — BD's response on cross-table mismatch is a 4-minute hang. Use listUserMeta with database="${sentDb}" and database_id=${sentPid} to find the correct meta_id for your target, OR pass database="${realDb}" and database_id=${realPid} if you intended this row.`
                }],
                isError: true,
              };
            }
          } catch {
            // Verify call failed (transient) — proceed and let BD handle it.
          }
        }
      }

      // SAFETY GUARD (parallel to Worker's validateUsersMetaRead): listUserMeta
      // queries must include at least 2 of (database, database_id, key), counting
      // both first-class params and `property`/`property_value`-encoded equivalents.
      // Single-filter queries return cross-table noise (same numeric database_id
      // belongs to unrelated rows on different parent tables). getUserMeta is
      // exempt — `meta_id` in the path already provides identity.
      if (name === "listUserMeta") {
        const a = (args && typeof args === "object") ? args : {};
        const hit = new Set();
        for (const f of ["database", "database_id", "key"]) {
          if (a[f] !== undefined && a[f] !== null && String(a[f]).trim() !== "") hit.add(f);
        }
        if (typeof a.property === "string" && ["database", "database_id", "key"].includes(a.property) &&
            a.property_value !== undefined && String(a.property_value).trim() !== "") {
          hit.add(a.property);
        }
        if (Array.isArray(a.property)) {
          for (const p of a.property) if (["database", "database_id", "key"].includes(p)) hit.add(p);
        }
        if (hit.size < 2) {
          return {
            content: [{
              type: "text",
              text: `${name} SAFETY GUARD: queries must include at least 2 of: database, database_id, key. You sent: ${hit.size === 0 ? "none" : [...hit].join(", ")}. WHY: one alone returns cross-table noise. Targeted pairs: (database + database_id) = all EAV fields for one parent; (database + key) = one field across parents; (database_id + key) = almost always one row.`
            }],
            isError: true,
          };
        }
        // Mixed-style filter guard: first-class identity params (database/
        // database_id/key) PLUS a non-identity property/property_value filter
        // on the same call returns empty silently — BD's REST endpoint can't
        // merge both styles, drops the non-identity filter, and the agent
        // can't tell whether the empty result is genuine or a parse failure.
        const hasFirstClass = hit.size > 0;
        const hasNonIdentityProperty =
          typeof a.property === "string" &&
          a.property_value !== undefined && String(a.property_value).trim() !== "" &&
          !["database", "database_id", "key"].includes(a.property);
        if (hasFirstClass && hasNonIdentityProperty) {
          return {
            content: [{
              type: "text",
              text: `${name} MIXED-STYLE GUARD: don't combine first-class params (database/database_id/key) with a property/property_value filter on a different field. BD silently drops one and returns misleading empty results. Pick one style: use first-class identity to scope to a parent row, then filter the response client-side, OR use property[]/property_value[] arrays to express multi-condition filters explicitly.`
            }],
            isError: true,
          };
        }
      }

      // Peel off `_clear_fields` (agent-facing, single underscore) before any
      // distribution loop runs. ALWAYS strip first, THEN parse — malformed
      // shapes must not leak to BD as a regular form param (would create a
      // spurious users_meta row). See **Rule: Clearing fields**.
      let clearFields;
      let rawClear;
      let hadClearKey = false;
      if (args && Object.prototype.hasOwnProperty.call(args, "_clear_fields")) {
        rawClear = args._clear_fields;
        hadClearKey = true;
        delete args._clear_fields;
      }
      // (A) Shape guard — strict array-only. Any non-array shape (object,
      // string, number, null, boolean) is refused loudly. Defensive parse
      // branches were the source of past silent-clear bugs; canonical shape
      // is unambiguous and stable.
      if (hadClearKey && !Array.isArray(rawClear)) {
        return { content: [{ type: "text", text: `_clear_fields must be a JSON array of column names. Got: ${rawClear === null ? "null" : typeof rawClear}. Example: ["h2", "hero_link_url"].` }], isError: true };
      }
      if (Array.isArray(rawClear)) {
        clearFields = rawClear
          .filter((n) => typeof n === "string" && n.trim().length > 0)
          .map((n) => n.trim());
      }
      // Three guards run on validated array (B reserved, C overlap, D unknown).
      // Shape guard A runs above before this block. BD v6.45.0+ natively handles
      // clears on base AND EAV-routed fields via __clear_fields=csv on the wire.
      if (clearFields && clearFields.length > 0) {
        // (B) Wrapper-managed fields (auto-injected timestamps + unconditional
        // overwrites). Clearing them violates wrapper invariants.
        const reservedHits = clearFields.filter((n) => WRAPPER_RESERVED_FIELDS.has(n));
        if (reservedHits.length > 0) {
          return { content: [{ type: "text", text: `_clear_fields cannot clear wrapper-managed field(s) [${reservedHits.join(", ")}] — BD-mandatory plumbing.` }], isError: true };
        }
        // An empty body sent beside a clear of the same body is that clear (emptyBodyCheck), as in the Worker: not an overlap.
        const emptyBody = EMPTY_BODY_FIELD[name];
        if (emptyBody && clearFields.includes(emptyBody) && (args[emptyBody] === "" || args[emptyBody] === null)) delete args[emptyBody];
        // (C) Overlap: a name in _clear_fields also passed as a regular arg
        // creates ambiguous intent. BD's behavior on overlap is value-wins;
        // we refuse upfront so the agent picks one explicitly.
        const overlap = clearFields.filter((n) => Object.prototype.hasOwnProperty.call(args, n));
        if (overlap.length > 0) {
          return { content: [{ type: "text", text: `_clear_fields conflict: field(s) [${overlap.join(", ")}] also passed as value(s). Use one or the other.` }], isError: true };
        }
        // (D) Unknown column names — refuse. With the v6.45.2 wire fix
        // (col=&__clear_fields=col), an unknown name passes BD's isset() check
        // and gets routed to users_meta as a spurious EAV row. Validate against
        // the tool's bodyProps OR EAV_ROUTES.eavFields (legitimate EAV-routed
        // columns not in base bodyProps). Any unknown → refuse the whole call
        // so the agent fixes the typo and retries — never partial success.
        const routeForClear = EAV_ROUTES[name];
        const eavSet = routeForClear?.eavFields;
        const inverseClear = routeForClear?.routingMode === "inverse";
        // Inverse-routing tools accept any non-reserved name as a clear target:
        // native columns are valid clears (handled by BD's clear-fields path)
        // and non-native names route to users_meta where clearing means
        // deleting the EAV row. The reserved-name guard (B) above already
        // refused wrapper-managed fields, so any survivor is fair game.
        const isKnown = (n) => (toolDef.bodyProps && n in toolDef.bodyProps)
          || (eavSet ? eavSet.has(n) : false)
          || inverseClear;
        const unknownNames = clearFields.filter((n) => !isKnown(n));
        if (unknownNames.length > 0) {
          return { content: [{ type: "text", text: `_clear_fields contains unknown column name(s) for ${name}: [${unknownNames.join(", ")}]. Check spelling against the tool schema or EAV-routed field list.` }], isError: true };
        }
      }

      // Build URL path with path params substituted
      let urlPath = toolDef.path;
      const queryParams = {};
      const bodyParams = {};

      // listUserMeta/getUserMeta first-class filter translation.
      // Agents pass database/database_id/key as friendly top-level params (the
      // tool schema exposes them explicitly). BD's REST API only honors these
      // as multi-condition filters via property[]/property_value[]/property_operator[]
      // array syntax — plain ?database=X is silently ignored and returns
      // cross-table noise. Translate here before building the query.
      const isUsersMetaRead = name === "listUserMeta" || name === "getUserMeta";
      let metaFilterPairs = null;
      if (isUsersMetaRead && args) {
        const workingArgs = { ...args };
        const pairs = [];
        const seenKeys = new Set();
        for (const k of ["database", "database_id", "key"]) {
          if (workingArgs[k] !== undefined && workingArgs[k] !== null && workingArgs[k] !== "") {
            pairs.push([k, workingArgs[k]]);
            seenKeys.add(k);
            delete workingArgs[k];
          }
        }
        // Also consume property-style filters if they target one of the
        // identity fields. Agents sometimes pass database via property/
        // property_value instead of the first-class arg; without this the
        // guard sees 2 hits (counting both forms) but only one gets
        // translated to the array-syntax filter, and BD silently drops
        // the property-style form, returning cross-table noise.
        if (
          typeof workingArgs.property === "string" &&
          ["database", "database_id", "key"].includes(workingArgs.property) &&
          !seenKeys.has(workingArgs.property) &&
          workingArgs.property_value !== undefined &&
          workingArgs.property_value !== null &&
          String(workingArgs.property_value).trim() !== ""
        ) {
          pairs.push([workingArgs.property, workingArgs.property_value]);
          seenKeys.add(workingArgs.property);
          delete workingArgs.property;
          delete workingArgs.property_value;
          delete workingArgs.property_operator;
        }
        // Optional `value` first-class param (listUserMeta only): narrows
        // the result to rows whose stored `value` exactly matches. Appended
        // as a 4th pair to the same array-syntax filter — same wire form
        // BD already supports for the identity fields. NOT counted toward
        // the 2-of-3 safety guard (which requires identity); `value` alone
        // would still cross-table-noise. Use case: image-dedup lookups
        // where (database, key) scopes to "all hero_image rows on this
        // site" and `value` narrows to "where the URL equals X" — turns
        // a paginated client-filter into a single 0-or-1-row response.
        if (
          name === "listUserMeta" &&
          workingArgs.value !== undefined &&
          workingArgs.value !== null &&
          String(workingArgs.value).trim() !== ""
        ) {
          pairs.push(["value", workingArgs.value]);
          delete workingArgs.value;
        }
        if (pairs.length > 0) {
          metaFilterPairs = pairs;
          args = workingArgs;
        }
      }

      // updateWidget `replace`: the stored field with the substitutions applied is written exactly as if the
      // agent had sent the whole field, so every guard below still runs on it.
      const heroNo = await heroWriteGuard(config, name, args);
      if (heroNo) return { content: [{ type: "text", text: JSON.stringify({ status: "refused", problems: heroNo }) }], isError: true };
      if (name === "createWidget" && args && typeof args === "object" && typeof args.copy_of === "string") {
        const cp = await widgetCopyOf(config, args);
        if (cp.problems) return { content: [{ type: "text", text: JSON.stringify({ status: "refused", problems: cp.problems }) }], isError: true };
        const res = await widgetCustomize(config, cp.customize);
        return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }], isError: res.status !== "success" };
      }
      // The name a call without widget_id gave, said back with the id it was saved to (css_rules, replace and the name path below).
      const _wcAsked = name === "updateWidget" && args && typeof args === "object" && (args.widget_id === undefined || args.widget_id === null || args.widget_id === "") && typeof args.widget_name === "string" ? args.widget_name.trim() : "";
      // With customize the name only says which BD widget to copy. Beside a widget_id BD reads it as a rename,
      // and a renamed widget drops off every page that prints it by name.
      if (name === "updateWidget" && args && typeof args === "object" && udsYes(args.customize) && /^\d+$/.test(String(args.widget_id ?? ""))) delete args.widget_name;
      if (name === "updateWidget" && args && typeof args === "object" && args.css_rules !== undefined && args.css_rules !== null) {
        const cr = await widgetCssRulesPrepare(config, args);
        if (cr.problems) return { content: [{ type: "text", text: JSON.stringify({ status: "refused", problems: cr.problems }) }], isError: true };
      }
      let _widgetReplace = null;
      // The site widget a name without widget_id was saved to, said in the reply.
      let _wcNamed = "";
      // An empty body is never sent (emptyBodyCheck); a call left with nothing to change is refused.
      let _emptyBodyNote = null;
      {
        const eb = emptyBodyCheck(name, args, clearFields);
        if (eb && eb.refused) return { content: [{ type: "text", text: JSON.stringify({ status: "refused", problems: [eb.refused] }) }], isError: true };
        if (eb && eb.note) _emptyBodyNote = eb.note;
      }
      let _clearKept = null;
      if (name === "updateWidget" && args && typeof args === "object" && (args.replace !== undefined || (udsYes(args.customize) && (args.widget_id === undefined || args.widget_id === null || args.widget_id === "")))) {
        const rp = await widgetReplacePrepare(config, args);
        if (rp.problems) return { content: [{ type: "text", text: JSON.stringify({ status: "refused", problems: rp.problems }) }], isError: true };
        if (rp.customize) {
          const res = await widgetCustomize(config, rp.customize);
          return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }], isError: res.status !== "success" };
        }
        _widgetReplace = rp.fields ? rp : null;
      } else if (name === "updateWidget" && args && typeof args === "object") {
        delete args.customize;
        if (args.widget_id === undefined || args.widget_id === null || args.widget_id === "") {
          // Without an id, a name is the site's own widget only when exactly one site widget has it; it is never sent as a rename.
          const wn = typeof args.widget_name === "string" ? args.widget_name.trim() : "";
          // _clear_fields is already taken out of args here: a field cleared by name is a change too.
          const change = (Array.isArray(clearFields) && clearFields.length > 0) || Object.keys(args).some((k) => k !== "widget_name" && k !== "widget_id" && args[k] !== "" && args[k] !== null && args[k] !== undefined);
          if (!change) return { content: [{ type: "text", text: JSON.stringify({ status: "refused", problems: [WC_NO_ID] }) }], isError: true };
          if (wn.toLowerCase() === WC_CAS.toLowerCase()) return { content: [{ type: "text", text: JSON.stringify({ status: "refused", problems: [WC_CAS_SAY] }) }], isError: true };
          let r = null;
          if (wn) { try { r = await makeRequest(config, "GET", "/api/v2/data_widgets/get", { property: "widget_name", property_value: wn, limit: 10 }, null); } catch { r = null; } }
          const own = wn ? wcOwn(r, wn) : null;
          if (!own || !own.id) return { content: [{ type: "text", text: JSON.stringify({ status: "refused", problems: [own && own.master ? wcNeeds(wn) : own && own.many ? wcMany(wn) : WC_NO_ID] }) }], isError: true };
          args.widget_id = own.id;
          _wcNamed = `${wn} (widget_id ${own.id})`;
          delete args.widget_name;
        }
      }
      if (!_wcNamed && _wcAsked && /^\d+$/.test(String(args.widget_id ?? ""))) _wcNamed = `${_wcAsked} (widget_id ${args.widget_id})`;
      if (name === "renderWidget") await flushPendingRefresh(config);
      else if (name === "refreshSiteCache") await supersedePendingRefresh(config, args && typeof args === "object" && args.scope ? String(args.scope) : "");
      if ((name === "getWidget" || name === "renderWidget") && args && typeof args === "object") {
        const noId = args.widget_id === undefined || args.widget_id === null || args.widget_id === "";
        const wn = typeof args.widget_name === "string" ? args.widget_name.trim() : "";
        if (name === "getWidget" && !noId) delete args.widget_name;
        else if (noId && wn) {
          const res = await widgetByName(config, name, wn, includeFlags);
          if (res) return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }], isError: res.status !== "success" };
        } else if (name === "getWidget") return { content: [{ type: "text", text: JSON.stringify({ status: "refused", problems: ["getWidget needs widget_id or widget_name."] }) }], isError: true };
      }
      if (REPLACE_ON[name] && args && typeof args === "object" && args.replace !== undefined) {
        const rp = await bodyReplacePrepare(config, name, args);
        if (rp && rp.problems) return { content: [{ type: "text", text: JSON.stringify({ status: "refused", problems: rp.problems }) }], isError: true };
        _widgetReplace = rp;
      }
      if (name === "updatePostType" && args && typeof args === "object" && args.replace !== undefined) {
        const rp = await postTypeReplacePrepare(config, args);
        if (rp.problems) return { content: [{ type: "text", text: JSON.stringify({ status: "refused", problems: rp.problems }) }], isError: true };
        _widgetReplace = rp;
      }
      if (name === "updatePostType" && args && typeof args === "object") {
        const why = profileTabTooLong(args.profile_tab);
        if (why) return { content: [{ type: "text", text: JSON.stringify({ status: "refused", problems: [why] }) }], isError: true };
      }
      if (name === "createFormField" && args && typeof args === "object") {
        const why = await formFieldOnDefaultForm(config, args);
        if (why) return { content: [{ type: "text", text: JSON.stringify({ status: "refused", problems: [why] }) }], isError: true };
      }
      if (/^(create|update)(Widget|WebPage)$/.test(name) && args && typeof args === "object") {
        const yt = ytAutoplayLazy(args, _widgetReplace && _widgetReplace.orig);
        if (yt) return { content: [{ type: "text", text: JSON.stringify({ status: "refused", problems: [yt] }) }], isError: true };
        const dead = await vidSourceDead(args, _widgetReplace && _widgetReplace.orig);
        if (dead) return { content: [{ type: "text", text: JSON.stringify({ status: "refused", problems: [dead] }) }], isError: true };
      }
      if ((name === "createWebPage" || name === "updateWebPage") && args && typeof args.content_css === "string") {
        let kept = _widgetReplace && _widgetReplace.orig ? _widgetReplace.orig.content_css : undefined;
        if (kept === undefined && name === "updateWebPage" && /^\d+$/.test(String(args.seo_id))) {
          let r = null;
          try { r = await makeRequest(config, "GET", `/api/v2/list_seo/get/${args.seo_id}`, null, null); } catch { r = null; }
          const row = r && r.status === 200 && r.body && r.body.status === "success" ? (Array.isArray(r.body.message) ? r.body.message[0] : r.body.message) : null;
          if (row && row.seo_id) kept = String(row.content_css || "");
        }
        const star = pcssStarDisplay(args.content_css) || pcssHeroClip(args.content_css) || (kept === undefined ? null : pcssHeroHand(args.content_css, kept));
        if (star) return { content: [{ type: "text", text: JSON.stringify({ status: "refused", problems: [star] }) }], isError: true };
      }

      // Sanitize agent-scaffolding tokens from content-field values before
      // they reach BD. Belt-and-suspenders with the docs rule (which tells
      // agents not to emit them in the first place). Applies to every tool
      // call — EAV fields below also flow through so hero_section_content
      // etc. are covered.
      sanitizeScaffoldingInArgs(args);
      stripWidgetWrapperTagsInArgs(args);
      sanitizeImageUrlsInArgs(name, args);
      applyImgRoundedToBodyFields(args);
      keepReplaced(_widgetReplace, args);
      const heroEnumErr = validateHeroEnumsInArgs(name, args);
      if (heroEnumErr) {
        return {
          content: [{ type: "text", text: heroEnumErr }],
          isError: true,
        };
      }
      const seoTypeErr = validateSeoTypeInArgs(name, args);
      if (seoTypeErr) {
        return {
          content: [{ type: "text", text: seoTypeErr }],
          isError: true,
        };
      }
      // Free-form RGB color fields: must be `rgb(R, G, B)` literally —
      // hex/rgba/named colors break BD's hero template CSS interpolation.
      const rgbErr = validateRgbColorsInArgs(name, args);
      if (rgbErr) {
        return {
          content: [{ type: "text", text: rgbErr }],
          isError: true,
        };
      }
      // widget_name format guard: alphanumeric + space + hyphen only.
      // Special chars in widget names break [widget=Name] shortcode resolution.
      const widgetNameErr = validateWidgetNameInArgs(name, args);
      if (widgetNameErr) {
        return {
          content: [{ type: "text", text: widgetNameErr }],
          isError: true,
        };
      }
      // Path-param ID validator: reject seo_id=-1 / user_id=0 etc. before
      // forwarding to BD (BD treats these as "ignore filter, dump table").
      const pathIdErr = validatePathParamIds(toolDef.path, args);
      if (pathIdErr) {
        return {
          content: [{ type: "text", text: pathIdErr }],
          isError: true,
        };
      }

      // 14-digit datetime field validator: BD silently truncates wrong-format
      // values to fit the column, corrupting timestamps. Reject upfront.
      const dtErr = validateDatetime14InArgs(args);
      if (dtErr) {
        return {
          content: [{ type: "text", text: dtErr }],
          isError: true,
        };
      }

      // Money / price field validator: non-negative, max 2 decimals across
      // all known BD price columns (lead_price, monthly/yearly/initial_amount).
      const moneyErr = validateMoneyInArgs(args);
      if (moneyErr) {
        return {
          content: [{ type: "text", text: moneyErr }],
          isError: true,
        };
      }

      // 0/1 boolean-int validator: 47 BD fields declare enum:[0,1] but BD
      // accepts arbitrary integers verbatim, breaking front-end branching.
      const boolErr = validateBooleanIntInArgs(args);
      if (boolErr) {
        return {
          content: [{ type: "text", text: boolErr }],
          isError: true,
        };
      }

      // Filter-value SQL-injection-shape guard: BD's filter parser silently
      // drops dangerous-shape values and returns the FULL unfiltered table
      // (same data-leak class as path-param id=-1). Reject upfront.
      const filterErr = validateFilterValuesInArgs(args);
      if (filterErr) {
        return {
          content: [{ type: "text", text: filterErr }],
          isError: true,
        };
      }

      // Filter-operator enum guard: BD silently substitutes unsupported
      // operators (`!=`, `<>`, `IN`, `NOT IN`) with `=`, returning wrong
      // result sets with no warning. Same false-success class as above.
      const opErr = validateFilterOperatorInArgs(args);
      if (opErr) {
        return {
          content: [{ type: "text", text: opErr }],
          isError: true,
        };
      }
      const mergedErr = MERGED_LIST_TOOLS.has(name) && args ? mergedListOperators(name, args) : null;
      if (mergedErr) {
        return {
          content: [{ type: "text", text: mergedErr }],
          isError: true,
        };
      }

      // Multi-condition AND: filter-triplet array legs must be equal length.
      const parityErr = validateFilterArrayParity(args);
      if (parityErr) {
        return {
          content: [{ type: "text", text: parityErr }],
          isError: true,
        };
      }

      // Form-write invariants. See Rule: Forms § Wrapper-enforced invariants.
      // 5 synchronous arg-shape checks refused before the call hits BD.
      const redirectErr = validateRedirectFormPair(name, args);
      if (redirectErr) {
        return { content: [{ type: "text", text: redirectErr }], isError: true };
      }
      const fieldTypeErr = validateFieldType(name, args);
      if (fieldTypeErr) {
        return { content: [{ type: "text", text: fieldTypeErr }], isError: true };
      }
      const hiddenErr = validateHiddenFieldRequirements(name, args);
      if (hiddenErr) {
        return { content: [{ type: "text", text: hiddenErr }], isError: true };
      }
      const binaryErr = validateBinaryFlags(name, args);
      if (binaryErr) {
        return { content: [{ type: "text", text: binaryErr }], isError: true };
      }
      const reqTypeErr = await validateRequiredFieldType(config.domain, config.apiKey, name, args);
      if (reqTypeErr) {
        return { content: [{ type: "text", text: reqTypeErr }], isError: true };
      }
      // NOTE: field_name uniqueness + single-submit invariant are NOT
      // enforced wrapper-side. Both required pre-fetching the form's
      // existing fields, which proved fragile (BD's listFormFields probe
      // could time out and produce misleading errors). Both invariants
      // are now agent-side rules in Rule: Forms — the agent runs
      // `listFormFields` itself before the create/update.

      // Force `status=1` on createMultiImagePostPhoto. BD only ever uses
      // status=1 for users_portfolio rows (album/gallery photos); other values
      // don't render. Same pattern as content_active=1 above. BD-mandatory
      // plumbing — do NOT surface as a response echo.
      if (name === "createMultiImagePostPhoto" && args && typeof args === "object") {
        args.status = 1;
      }

      // Force content_active=1 on createWebPage / updateWebPage.
      // BD's content_active has only one valid value (1 = live); 0 doesn't
      // exist server-side. Removed from the input schema so agents don't see
      // or think about it. Always overwrite — never `??=` or only-if-unset.
      // This is BD-mandatory plumbing, not agent-decision territory; do NOT
      // surface as a response echo (it's noise, not signal).
      //
      // date_updated for web pages is wrapper-owned via TIMESTAMP_TABLE_RULES
      // (site-tz, both create+update). Agents never pass it.
      if ((name === "createWebPage" || name === "updateWebPage") && args && typeof args === "object") {
        args.content_active = 1;
        args.master_id = 0;         // unconditional overwrite — list_seo_template only
        args.updated_by = "API";    // unconditional overwrite — audit label, not agent-decision territory
        args.hide_from_menu = 0;    // unconditional overwrite — deprecated BD column, always 0
      }

      // Customer sites run software version 4 only; neither field is in the input schema.
      if ((name === "createWidget" || name === "updateWidget") && args && typeof args === "object") {
        args.bootstrap_enabled = 4;
        delete args.widget_viewport;
        const bs = wdgScriptBackslash(args, _widgetReplace && _widgetReplace.orig);
        if (bs) return { content: [{ type: "text", text: JSON.stringify({ status: "error", message: "Nothing was written. " + bs }) }], isError: true };
        const which = await wdgRequiredWhich(config, name, args, _widgetReplace && _widgetReplace.orig).catch(() => null);
        if (which) return { content: [{ type: "text", text: JSON.stringify({ status: "error", message: which }) }], isError: true };
        const handIcons = await wdgHeroHand(config, name, args, _widgetReplace && _widgetReplace.orig).catch(() => null);
        if (handIcons) return { content: [{ type: "text", text: JSON.stringify({ status: "error", message: handIcons }) }], isError: true };
        const kit = await wdgHeroBgKit(config, name, args, _widgetReplace && _widgetReplace.orig).catch(() => null);
        if (kit) return { content: [{ type: "text", text: JSON.stringify({ status: "error", message: kit }) }], isError: true };
        const vwhich = await wdgVideoWhich(config, name, args, _widgetReplace && _widgetReplace.orig).catch(() => null);
        if (vwhich) return { content: [{ type: "text", text: JSON.stringify({ status: "error", message: vwhich }) }], isError: true };
        if (!clearFields) clearFields = [];
        _clearKept = await wdgClearKeeps(config, name, args, clearFields, _widgetReplace && _widgetReplace.orig).catch(() => null);
        delete args.own_form;
        delete args.own_video;
        delete args.own_icons;
      }

      // Slug uniqueness guard — universal helper. BD does NOT enforce unique
      // slugs server-side on most resources, and the public router treats
      // web pages, top categories, sub categories, and plan public URLs as
      // a single namespace (cross-table collisions break routing). Plan
      // checkout URLs and post slugs have their own scoped pools.
      //
      // The helper below handles all three scope shapes via a single
      // function `reserveSiteUrlSlug` defined elsewhere in this file. Per
      // call site:
      //   - reject (most cases)  → return error response
      //   - auto-suffix (categories) → mutate args, optionally annotate
      //                                with `_slug_adjusted` if suffix>=4
      const slugGuard = await reserveSiteUrlSlug(config, name, args);
      if (slugGuard && !slugGuard.ok) {
        return { content: [{ type: "text", text: slugGuard.error }], isError: true };
      }
      let _slugAdjusted = null;
      let _slugProbeWarning = null;
      let _segmentsValidated = null;
      let _segmentWarning = null;
      if (slugGuard && slugGuard.adjusted) _slugAdjusted = slugGuard.adjusted;
      if (slugGuard && slugGuard.probe_warning) _slugProbeWarning = slugGuard.probe_warning;

      // profile_search_results segment-binding guard + hero bundle autofill +
      // data_category page guard. All three need the current `list_seo` row on
      // updateWebPage (for effective seo_type, current hero state, current
      // linked_post_* state). One fetch, three consumers.
      let _heroBundleAutofilled = null;
      let _dataCategoryAutofilled = null;
      let _dataCategoryPair = null;
      let _dataCategoryStripPending = null;
      let _dataCategoryRedirectPending = null;
      let _dataCategoryFilenameGenerated = null;
      if ((name === "createWebPage" || name === "updateWebPage") && args && typeof args === "object") {
        let effectiveSeoType = args.seo_type;
        let currentRecord = null;
        if (name === "updateWebPage" && args.seo_id !== undefined && args.seo_id !== null) {
          try {
            const cur = await makeRequest(config, "GET", `/api/v2/list_seo/get/${encodeURIComponent(String(args.seo_id))}`, null, null);
            const row = cur && cur.body && (Array.isArray(cur.body.message) ? cur.body.message[0] : cur.body.message);
            if (row && typeof row === "object") {
              currentRecord = row;
              if (effectiveSeoType === undefined) effectiveSeoType = row.seo_type;
            }
          } catch { /* fetch failed; validators fall open via existing paths */ }
        }
        const homeRefusal = homeRecordRefusal(name, args, currentRecord);
        if (homeRefusal) {
          return { content: [{ type: "text", text: homeRefusal }], isError: true };
        }
        const segGuard = await _validateProfileSearchResultsSegments(config, args, effectiveSeoType);
        if (segGuard && segGuard.error) {
          return { content: [{ type: "text", text: segGuard.error }], isError: true };
        }
        if (segGuard && segGuard.segments_validated) _segmentsValidated = segGuard.segments_validated;
        if (segGuard && segGuard.segment_warning) _segmentWarning = segGuard.segment_warning;

        const heroResult = applyHeroBundleAutofill(name, args, currentRecord);
        if (heroResult && heroResult.error) {
          return { content: [{ type: "text", text: heroResult.error }], isError: true };
        }
        if (heroResult && heroResult.autofilled) _heroBundleAutofilled = heroResult.autofilled;

        const dataCatResult = await applyDataCategoryGuard(config.domain, config.apiKey, name, args, currentRecord);
        if (dataCatResult && dataCatResult.error) {
          return { content: [{ type: "text", text: dataCatResult.error }], isError: true };
        }
        if (dataCatResult && dataCatResult.autofilled) _dataCategoryAutofilled = dataCatResult.autofilled;
        if (dataCatResult && dataCatResult.pair_validated) _dataCategoryPair = dataCatResult.pair_validated;
        if (dataCatResult && dataCatResult.strip_orphans) _dataCategoryStripPending = dataCatResult.strip_orphans;
        if (dataCatResult && dataCatResult.redirect_pending) _dataCategoryRedirectPending = dataCatResult.redirect_pending;
        if (dataCatResult && dataCatResult.filename_generated) _dataCategoryFilenameGenerated = dataCatResult.filename_generated;
      }

      // deleteWebPage pre-probe: capture filename of seo_type=data_category page
      // so the post-write hook can cascade-delete the matching 301 redirect.
      let _dataCategoryDeleteCascade = null;
      if (
        name === "deleteWebPage" &&
        args && typeof args === "object" &&
        args.seo_id !== undefined && args.seo_id !== null
      ) {
        try {
          const cur = await makeRequest(config, "GET", `/api/v2/list_seo/get/${encodeURIComponent(String(args.seo_id))}`, null, null);
          const row = cur && cur.body && (Array.isArray(cur.body.message) ? cur.body.message[0] : cur.body.message);
          if (row && String(row.seo_type || "").toLowerCase() === "data_category" && row.filename) {
            _dataCategoryDeleteCascade = { filename: String(row.filename) };
          }
        } catch { /* probe failure — skip cascade silently */ }
      }

      // Defensive: if any old client still sends the removed bypass flag.
      if (args && typeof args === "object" && "force_duplicate_filename" in args) delete args.force_duplicate_filename;

      // Category rename/delete bound-page guard. A `seo_type=profile_search_results`
      // web page binds to a category by exact filename match on ANY path segment
      // — bare slugs (`/ballet`) AND multi-tier hierarchies (`/dance-schools/ballet`,
      // `/california/los-angeles/ballet`) all use BD's router to find the matching
      // category. Pull all profile_search_results pages once, segment-match the
      // old category filename against each. seo_type=content pages at the same
      // path don't bind — they're just static pages, no router→category lookup.
      if (
        (name === "updateSubCategory" || name === "updateTopCategory" ||
         name === "deleteSubCategory" || name === "deleteTopCategory") &&
        args && typeof args === "object"
      ) {
        const isTop = name === "updateTopCategory" || name === "deleteTopCategory";
        const idField = isTop ? "profession_id" : "service_id";
        const idVal = args[idField];
        if (idVal !== undefined && idVal !== null && idVal !== "") {
          const isDelete = name.startsWith("delete");
          const isFilenameChange = !isDelete && typeof args.filename === "string" && args.filename !== "";
          if (isDelete || isFilenameChange) {
            try {
              const endpoint = isTop ? "list_professions" : "list_services";
              const catResp = await makeRequest(config, "GET", `/api/v2/${endpoint}/get/${encodeURIComponent(String(idVal))}`, null, null);
              const catMsg = catResp && catResp.body && catResp.body.message;
              const catRow = Array.isArray(catMsg) ? catMsg[0] : catMsg;
              const oldFilename = catRow && catRow.filename;
              if (typeof oldFilename === "string" && oldFilename !== "" &&
                  (isDelete || oldFilename !== args.filename)) {
                const pageResp = await makeRequest(config, "GET", "/api/v2/list_seo/get",
                  { property: "seo_type", property_value: "profile_search_results", property_operator: "=", limit: 100 },
                  null
                );
                const pageRows = pageResp && pageResp.body && Array.isArray(pageResp.body.message) ? pageResp.body.message : [];
                const boundPage = pageRows.find((r) => {
                  if (!r || typeof r.filename !== "string") return false;
                  return r.filename.split("/").includes(oldFilename);
                });
                if (boundPage) {
                  const action = isDelete ? "delete" : "rename";
                  const recovery = isDelete
                    ? `Delete or repurpose the bound page first (deleteWebPage seo_id=${boundPage.seo_id}, OR updateWebPage seo_id=${boundPage.seo_id} seo_type=content), then retry this delete.`
                    : `Rename the bound page first (updateWebPage seo_id=${boundPage.seo_id} filename=<new-slug-with-'${args.filename}'-as-the-matching-segment>), or change its seo_type, then retry this rename. Consider createRedirect from '${boundPage.filename}' to the new page slug for SEO continuity.`;
                  return {
                    content: [{ type: "text", text: `${name} BOUND-PAGE GUARD: cannot ${action} category (${idField}=${idVal}, filename='${oldFilename}') — web page seo_id=${boundPage.seo_id} (filename='${boundPage.filename}', seo_type=profile_search_results) has '${oldFilename}' as a path segment and binds to this category. ${action === "delete" ? "Deleting" : "Renaming"} this category would orphan that page (BD router resolves the URL but the page can't query the missing category, renders empty). ${recovery}` }],
                    isError: true,
                  };
                }
              }
            } catch {
              // Probe failure is transient — let BD handle it.
            }
          }
        }
      }

      // createMemberSubCategoryLink (rel_services) — FK + duplicate-pair guard.
      // Without this, BD silently creates orphan rows pointing at nonexistent
      // user_id or service_id, AND allows duplicate (user_id, service_id)
      // pairs which double-count members in any "show this user's services"
      // query. Both pre-checks run in parallel for one round-trip's latency.
      if (name === "createMemberSubCategoryLink" && args && typeof args === "object" &&
          args.user_id !== undefined && args.user_id !== null && args.user_id !== "" &&
          args.service_id !== undefined && args.service_id !== null && args.service_id !== "") {
        const userIdStr = String(args.user_id);
        const serviceIdStr = String(args.service_id);
        try {
          const [userResp, svcResp, pairResp] = await Promise.all([
            // BD's public-API path for users_data is `/api/v2/user/*` (the
            // table is `users_data` but the endpoint is `user`). Same for
            // list_services → `/api/v2/list_services/*` (those match).
            makeRequest(config, "GET", `/api/v2/user/get/${encodeURIComponent(userIdStr)}`, null, null),
            makeRequest(config, "GET", `/api/v2/list_services/get/${encodeURIComponent(serviceIdStr)}`, null, null),
            makeRequest(config, "GET", "/api/v2/rel_services/get", { property: "user_id", property_value: userIdStr, property_operator: "=", limit: 100 }, null),
          ]);
          // BD returns `message` as an array on get-by-id; unwrap to first row.
          const userMsg = userResp && userResp.body && userResp.body.message;
          const userRow = Array.isArray(userMsg) ? userMsg[0] : userMsg;
          const userOk = userResp && userResp.body && userResp.body.status === "success" && userRow && userRow.user_id;
          const svcMsg = svcResp && svcResp.body && svcResp.body.message;
          const svcRow = Array.isArray(svcMsg) ? svcMsg[0] : svcMsg;
          const svcOk = svcResp && svcResp.body && svcResp.body.status === "success" && svcRow && svcRow.service_id;
          if (!userOk) {
            return { content: [{ type: "text", text: `createMemberSubCategoryLink FK GUARD: user_id=${userIdStr} does not exist. Verify via getUser before linking.` }], isError: true };
          }
          if (!svcOk) {
            return { content: [{ type: "text", text: `createMemberSubCategoryLink FK GUARD: service_id=${serviceIdStr} does not exist. Verify via getSubCategory before linking.` }], isError: true };
          }
          // Duplicate-pair check
          const links = pairResp && pairResp.body && Array.isArray(pairResp.body.message) ? pairResp.body.message : [];
          const dup = links.find(r => r && String(r.service_id) === serviceIdStr);
          if (dup) {
            return { content: [{ type: "text", text: `createMemberSubCategoryLink DUPLICATE GUARD: (user_id=${userIdStr}, service_id=${serviceIdStr}) is already linked (rel_id=${dup.rel_id}). Duplicates double-count the member in service queries — use updateMemberSubCategoryLink to modify the existing row instead.` }], isError: true };
          }
        } catch {
          // Pre-check probe failed (transient). Let BD handle it; surface a
          // soft warning on the response so the agent can re-verify.
        }
      }

      // Breadcrumb is a derived display field — BD generates it from
      // parent/child filename relationships at render time. Manually setting
      // it on createWebPage/updateWebPage stores a stale literal that
      // diverges from the live structure as soon as parents/children move.
      if ((name === "createWebPage" || name === "updateWebPage")
          && args && typeof args === "object"
          && args.breadcrumb !== undefined && args.breadcrumb !== null && String(args.breadcrumb).trim() !== "") {
        return {
          content: [{ type: "text", text: `${name} BREADCRUMB GUARD: breadcrumb is a derived display field — BD generates it from the parent/child filename hierarchy at render time. Manually-set values go stale the moment the page tree changes. Omit this field; the rendered breadcrumb stays accurate automatically.` }],
          isError: true,
        };
      }

      // Homepage uniqueness guard: BD enforces "one home per site" via
      // router precedence, not schema. Two records with `seo_type=home` are
      // physically allowed; whichever the router resolves first becomes
      // the homepage and the other is permanently shadowed. Pre-check on
      // any write that sets `seo_type=home` and reject if a different
      // seo_id already holds that role. Same pattern as filename uniqueness.
      if ((name === "createWebPage" || name === "updateWebPage")
          && args && typeof args === "object"
          && String(args.seo_type || "").toLowerCase() === "home") {
        try {
          const existing = await makeRequest(
            config,
            "GET",
            "/api/v2/list_seo/get",
            { property: "seo_type", property_value: "home", property_operator: "=", limit: 5 },
            null
          );
          const rows = existing && existing.body && Array.isArray(existing.body.message) ? existing.body.message : [];
          const incomingSeoId = args.seo_id !== undefined && args.seo_id !== null ? String(args.seo_id) : null;
          // For createWebPage there's no incoming seo_id, so any existing
          // home-row blocks. For updateWebPage, only block if the existing
          // home is on a DIFFERENT seo_id than the one being updated.
          const conflict = rows.find((r) => {
            if (!r || !r.seo_id) return false;
            if (name === "createWebPage") return true;
            return incomingSeoId !== null && String(r.seo_id) !== incomingSeoId;
          });
          if (conflict) {
            const action = name === "createWebPage" ? "create another" : "convert this page to";
            return {
              content: [{ type: "text", text: `${name} HOMEPAGE GUARD: cannot ${action} seo_type=home — seo_id=${conflict.seo_id} (filename='${conflict.filename || ""}') already holds that role. BD's router resolves only one homepage per site; a second home-row would be permanently shadowed. To modify the homepage, call updateWebPage on seo_id=${conflict.seo_id}. To make this a regular page, use seo_type=content instead.` }],
              isError: true,
            };
          }
        } catch {
          // Pre-check probe failed (transient). Let BD handle it.
        }
      }

      // Thin-content soft warning: createWebPage with NO title, h1, meta_desc,
      // or content (and no override) leaves a publicly-live blank page that
      // Google may index as thin content. Don't reject — there are legit
      // placeholder/draft flows. Just attach a `_thin_content_warning` to the
      // response body so the agent and human user notice. Only fires for
      // seo_type=content (homepage / search-results / data_category have
      // their own template-driven content).
      let _thinContentWarning = null;
      if (name === "createWebPage" && args && typeof args === "object" && args.seo_type === "content") {
        const has = (k) => args[k] !== undefined && args[k] !== null && String(args[k]).trim() !== "";
        if (!has("title") && !has("h1") && !has("meta_desc") && !has("content")) {
          _thinContentWarning = `Page created with no title, h1, meta_desc, or content — and is publicly live. Risk: Google indexes a blank page. Fix: updateWebPage to add at least one of those fields now, or deleteWebPage if the create was premature.`;
        }
      }

      // Hero double-render soft warning: when the hero section is on (1 or 2)
      // it already renders an H1 (the page's `h1` field). An additional
      // `<h1>` inside the body `content` paints a second H1 on the same page,
      // which fails most accessibility audits and dilutes SEO. H2s aren't
      // flagged — multiple H2s are valid on a page with a single H1.
      let _heroH1Warning = null;
      if ((name === "createWebPage" || name === "updateWebPage") && args && typeof args === "object") {
        const heroOn = args.enable_hero_section === 1 || args.enable_hero_section === 2 ||
                       args.enable_hero_section === "1" || args.enable_hero_section === "2";
        const body = typeof args.content === "string" ? args.content : "";
        if (heroOn && /<h1\b/i.test(body)) {
          _heroH1Warning = `Hero section is enabled AND content body contains <h1>. The hero already renders an H1 from the page's h1 field — your body H1 paints a second H1 on the same page (accessibility fail, SEO dilution). Either remove the body H1 or disable the hero.`;
        }
      }

      // Event-post time-of-day derivation: when post_start_date /
      // post_expire_date is on the args for createSingleImagePost or
      // updateSingleImagePost, synthesize the matching start_time / end_time
      // (e.g. "7:30 AM") into args. BD stores those alongside the 14-digit
      // date as separate users_meta rows (database=data_posts) — without this
      // wrapper step the form's time-of-day dropdown would reset to default
      // on every edit. Agent never has to think about it. Skip if the agent
      // already supplied an explicit time value.
      if ((name === "createSingleImagePost" || name === "updateSingleImagePost") && args) {
        if ((args.post_start_date && !args.start_time) || (args.post_expire_date && !args.end_time)) {
          const is24h = await getSite24hCached(config.apiUrl, config.apiKey);
          if (args.post_start_date && !args.start_time) {
            const derived = derivePostEventTime(String(args.post_start_date), is24h);
            if (derived) args.start_time = derived;
          }
          if (args.post_expire_date && !args.end_time) {
            const derived = derivePostEventTime(String(args.post_expire_date), is24h);
            if (derived) args.end_time = derived;
          }
        }
      }

      // Feature-image swap unlock. BD's `/data_posts/update` silently drops
      // `post_image` changes when `original_image_url` is already populated —
      // the new URL is accepted on the wire but the import job re-imports
      // the existing URL. Unlock recipe (verified live): one PUT clearing
      // post_image + original_image_url + setting image_imported=0, then
      // the agent's normal update runs and BD imports the new URL.
      // Fires only when the agent is sending a different URL on an already-
      // imported post; no-op on creates, same-URL re-saves, never-imported.
      if (
        name === "updateSingleImagePost" &&
        args && args.post_id !== undefined &&
        typeof args.post_image === "string" && args.post_image !== "" &&
        (args.auto_image_import === 1 || args.auto_image_import === "1")
      ) {
        try {
          const cur = await makeRequest(
            config, "GET",
            `/api/v2/data_posts/get/${encodeURIComponent(String(args.post_id))}`,
            null, null,
          );
          const row = (cur && cur.body && cur.body.message)
            ? (Array.isArray(cur.body.message) ? cur.body.message[0] : cur.body.message)
            : null;
          const existingUrl = row && row.original_image_url ? String(row.original_image_url) : "";
          if (existingUrl && existingUrl !== args.post_image) {
            await makeRequest(
              config, "PUT",
              "/api/v2/data_posts/update",
              null,
              { post_id: args.post_id, image_imported: 0 },
              ["post_image", "original_image_url"],
            );
          }
        } catch {
          // Fall-open: proceed with the normal update on probe/unlock failure.
        }
      }

      // EAV split: peel hero/EAV fields off updateWebPage args before the
      // parent update. Flushed via users_meta after the parent succeeds.
      const { direct: eavDirect, eav: eavQueued, route: eavRoute } = splitEavParams(name, args || {});
      if (eavRoute) args = eavDirect;

      for (const [key, val] of Object.entries(args || {})) {
        // EMPTY_STRING_CREATE_OMISSION (parity: hosted src/index.ts): on create* an
        // optional numeric/boolean "" or any optional null is omission intent — dropped.
        if (
          name.startsWith("create") && !toolDef.required.includes(key) &&
          (val === null || (
            val === "" &&
            toolDef.bodyProps[key] &&
            ["integer", "number", "boolean"].includes(toolDef.bodyProps[key].type)
          ))
        ) continue;
        // Check if this is a path parameter (appears in URL template)
        if (urlPath.includes(`{${key}}`)) {
          urlPath = urlPath.replace(`{${key}}`, encodeURIComponent(String(val)));
        } else if (toolDef.method === "GET") {
          queryParams[key] = val;
        } else if (key in toolDef.bodyProps) {
          bodyParams[key] = val;
        } else {
          // Could be a query param on a non-GET (like limit on search)
          // or a body param not in the spec - send as body
          bodyParams[key] = val;
        }
      }

      // System-timestamp wire-injection: tools listed in SYSTEM_TIMESTAMP_FIELDS
      // get their wrapper-owned timestamps written to bodyParams in site-local
      // time. Only runs on writes (GET has no body) and only when a registry
      // entry exists. The tz fetch is cached per-baseUrl (10 min TTL).
      if (toolDef.method !== "GET" && SYSTEM_TIMESTAMP_FIELDS[name]) {
        const tz = await getSiteTimezoneCached(config.apiUrl, config.apiKey);
        autoDefaultSystemTimestamps(name, bodyParams, tz);
      }

      // Static-column wire-injection: data_posts.post_type is NOT NULL with no
      // default and BD's API does not set it; non-strict sql_mode inserts ''
      // when omitted. Wrapper owns the constant — agents never see the field.
      if (name === "createSingleImagePost" && bodyParams.post_type === undefined) {
        bodyParams.post_type = "Account";
      }

      // Apply the translated users_meta filter pairs as array-syntax
      // query params. Done after the normal loop so the arrays are
      // definitive (no collision with any pre-existing property[]).
      if (metaFilterPairs) {
        queryParams["property[]"] = metaFilterPairs.map(([k]) => k);
        queryParams["property_value[]"] = metaFilterPairs.map(([, v]) => v);
        queryParams["property_operator[]"] = metaFilterPairs.map(() => "=");
      }

      const commaEq = toolDef.method === "GET" && /^list/.test(name) ? commaEqRewrite(queryParams) : null;
      let result = await makeRequest(config, toolDef.method, urlPath, queryParams, bodyParams, clearFields);
      if (_cut) result = await restOfList(result, (page) => makeRequest(config, "GET", urlPath, { ...queryParams, page }, null));
      if (commaEq) commaEqFilter(result, commaEq);
      const alt = MERGED_LIST_TOOLS.has(name) ? likeAsContains(queryParams) : null;
      let refused = !!alt && JSON.stringify(result.body || "").indexOf("requires a SQL wildcard") > -1;
      if (alt && !refused && [].concat(queryParams.property_value).some((v) => String(v).indexOf("_") > -1)) {
        refused = JSON.stringify((await makeRequest(config, "GET", urlPath, likeProbe(queryParams), null)).body || "").indexOf("requires a SQL wildcard") > -1;
      }
      if (refused) result = await makeRequest(config, toolDef.method, urlPath, alt, bodyParams, clearFields);

      // EAV follow-up: parent update succeeded AND we had EAV fields queued.
      // Resolve parent PK (agent always supplies it on updateWebPage) and
      // flush each queued EAV field via users_meta upsert.
      if (
        eavRoute &&
        Object.keys(eavQueued).length > 0 &&
        result.body &&
        typeof result.body === "object" &&
        result.body.status === "success"
      ) {
        const parentId =
          (eavDirect[eavRoute.parentPK] !== undefined ? eavDirect[eavRoute.parentPK] : undefined) ||
          (result.body.message && typeof result.body.message === "object"
            ? result.body.message[eavRoute.parentPK]
            : undefined);
        if (parentId) {
          const eavResults = await writeEavFields(config, eavRoute, parentId, eavQueued);
          result.body.eav_results = eavResults;
          // BD fetches the echoed record BEFORE the EAV flush — refresh written
          // keys so agents don't misread the stale echo as a failed write.
          // `no_change` keeps the old echo: the DB really does still hold it.
          // BD echoes the record as an object or as a single-row array — refresh both shapes.
          if (result.body.message && typeof result.body.message === "object") {
            const rows = Array.isArray(result.body.message) ? result.body.message : [result.body.message];
            for (const r of eavResults) {
              if (r && r.status === "success" && (r.action === "created" || r.action === "updated") && eavQueued[r.key] !== undefined) {
                for (const row of rows) if (row && typeof row === "object") row[r.key] = String(eavQueued[r.key]);
              }
            }
          }
          // Partial-write surfacing: if any individual EAV write failed (e.g.
          // BD rate-limited mid-bundle with HTTP 429), the top-level response
          // is still "success" but the hero/EAV state is half-written.
          // Surface the failed keys so the agent can retry those specifically
          // instead of trusting the success envelope.
          const failed = eavResults.filter((r) => r && r.status === "error");
          if (failed.length > 0) {
            result.body._eav_partial_write_warning = `${failed.length} EAV field(s) did not persist: ${failed.map((r) => r.key).join(", ")}. Retry these via updateWebPage with the same values, or check eav_results[] for per-field http status.`;
          }
        }
      }

      const emptyPage = emptyPageError(_pageNumber, result.body);
      if (emptyPage) {
        return { content: [{ type: "text", text: JSON.stringify({ status: "error", code: -32602, message: emptyPage }) }] };
      }

      // Rewrite BD's misleading "<table> not found" 404s class-wide. BD
      // returns this string for both single-record misses (real 404) and
      // empty filtered lists (where the query worked, just matched 0 rows).
      // Agents misread it as a system-level "the table is missing" failure.
      // Distinguish + rephrase:
      //   - get*  → keep status:error, rephrase to "No <table> record with
      //     <pk>=N" so it's clear the record is missing, not the table.
      //   - list*/search* → empty filter result is success, not error.
      //     Normalize to status:success, message:[], total:0.
      if (
        result.body &&
        typeof result.body === "object" &&
        result.body.status === "error" &&
        typeof result.body.message === "string" &&
        / not found$/.test(result.body.message)
      ) {
        const isList = typeof name === "string" && (name.startsWith("list") || name.startsWith("search"));
        const isGet = typeof name === "string" && name.startsWith("get");
        if (isList) {
          result.body.status = "success";
          result.body.message = [];
          result.body.total = result.body.total || 0;
          result.body.current_page = result.body.current_page || 1;
          result.body.total_pages = result.body.total_pages || 0;
        } else if (isGet) {
          // Find the path-param value the agent sent so the error names it.
          const pkMatch = (toolDef.path || "").match(/\{([^}]+)\}/);
          const pkName = pkMatch ? pkMatch[1] : null;
          const pkVal = pkName && args && args[pkName] !== undefined ? args[pkName] : "?";
          const tableMatch = result.body.message.match(/^(.+) not found$/);
          const table = tableMatch ? tableMatch[1] : "record";
          result.body.message = pkName
            ? `No ${table} record with ${pkName}=${pkVal}.`
            : `No ${table} record found.`;
        }
      }

      // Each sidebar's widgets: the site's own by sidebar_id, a master default by its default_sidebar_id.
      if ((name === "getSidebar" || name === "listSidebars") && result.body && result.body.status === "success" && Array.isArray(result.body.message) && (_sidebarSuperKey(config) || await _siteListsSidebarWidgets(config, result.body.message))) {
        const own = result.body.message.filter((r) => r && r.sidebar_id !== null && r.sidebar_id !== undefined && r.sidebar_id !== "" && r.is_default !== true);
        if (own.length && own.length <= 50) {
          const read = await _sidebarPlacements(config, own.map((r) => String(r.sidebar_id)));
          if (!read.error && read.complete) for (const r of own) r.widgets = _sidebarWidgetNames(read.bySidebar[String(r.sidebar_id)] || []);
        }
        const mast = result.body.message.filter((r) => r && r.is_default === true && Number(r.default_sidebar_id) > 0);
        if (mast.length && mast.length <= 50) {
          const mw = await _masterSidebarWidgets(config, mast.map((r) => String(r.default_sidebar_id)));
          if (!mw.error) for (const r of mast) r.widgets = mw.byMaster[String(r.default_sidebar_id)] || [];
        }
      }

      // BD sends this parameter error for a member with no billing account, even when user_id was passed.
      if ((name === "getUserTransactions" || name === "getUserSubscriptions") && result.body && typeof result.body === "object") {
        const m = result.body.message;
        if (result.body.status === "error" && m === "user_id or client_id is required" && (args?.user_id || args?.client_id)) {
          result.body.message = "No billing account for this member: 0 subscriptions, 0 transactions. An unknown user_id returns the same response; confirm the member with getUser.";
        } else if (m && typeof m === "object") {
          for (const s of m.subscriptions || []) if (s) delete s.password;
          for (const i of m.invoices || []) if (i && i.subscription_details) delete i.subscription_details.password;
        }
      }

      // Strip BD's pagination metadata leak from single-record get* responses.
      // BD's REST returns total/current_page/total_pages/next_page on every
      // /get/{id} call — meaningless on a single-record fetch. Silent noise that
      // misleads agents into thinking they need to paginate. Strip on get* tools
      // only; leave intact on list*/search* where the metadata is real.
      if (result.body && typeof result.body === "object" && typeof name === "string" && name.startsWith("get")) {
        delete result.body.total;
        delete result.body.current_page;
        delete result.body.total_pages;
        delete result.body.next_page;
        delete result.body.prev_page;
      }

      if (name === "listMenuItems" || name === "listMenus") {
        const asMenu = await _menuNameAsMenu((path, q) => makeRequest(config, "GET", path, q, null), args || {}, result.body, name);
        if (asMenu) result.body = asMenu;
      }

      // Apply lean-response shaping. Reads honor include_* flags; writes
      // are always lean (create/update echoes trimmed to a small keep-set).
      if (result.body) {
        if (isUserReadTool) result.body = applyUserLean(result.body, includeFlags);
        else if (isPostReadTool) result.body = applyPostLean(result.body, includeFlags, fieldsOnly);
        else if (isCategoryReadTool) result.body = applyCategoryLean(result.body, includeFlags);
        else if (isPostTypeReadTool) result.body = applyPostTypeLean(result.body, includeFlags);
        else if (isWebPageReadTool) result.body = applyWebPageLean(result.body, includeFlags, name === "getWebPage");
        else if (isWidgetReadTool) result.body = applyWidgetLean(result.body, includeFlags);
        else if (isFormInquiryReadTool) result.body = applyFormInquiryLean(result.body, includeFlags);
        else if (isPlanReadTool) result.body = applyPlanLean(result.body, includeFlags);
        else if (isEmailTemplateReadTool) result.body = applyEmailTemplateLean(result.body, includeFlags);
        else if (isReviewReadTool) result.body = applyReviewLean(result.body, includeFlags);
        else if (isFormReadTool) result.body = applyFormLean(result.body, includeFlags);
        else if (isFormFieldReadTool) result.body = applyFormFieldLean(result.body, includeFlags);
        else if (isMenuReadTool) result.body = applyMenuLean(result.body, includeFlags);
        else if (isMenuItemReadTool) result.body = applyMenuItemLean(result.body, includeFlags, name === "getMenuItem", args);
        else if (isPhotoReadTool) result.body = applyPhotoLean(result.body, includeFlags);
        else if (name === "getSiteInfo") result.body = alignSiteInfoScheme(applySiteInfoNow(result.body), config.apiUrl);
        else if (WRITE_KEEP_SETS[name]) result.body = applyWriteLean(name, result.body, Object.keys(bodyParams || {}).concat(Object.keys(eavQueued || {})));
        attachPublicUrl(result.body, name, config.apiUrl);
        attachPhotoUrls(result.body, name, config.apiUrl);

        // Default-deny reserved data_types on listPostTypes / getPostType.
        // Caller opts in via explicit data_type=<value> (single or comma-list).
        result.body = applyReservedDataTypeFilter(result.body, args, name);
      }
      if (_cut) {
        cutPage(result.body, _cut);
        const pastEnd = emptyPageError(_pageNumber, result.body);
        if (pastEnd) return { content: [{ type: "text", text: JSON.stringify({ status: "error", code: -32602, message: pastEnd }) }] };
      }
      if (name === "getWebPage" && result.body && typeof result.body === "object") {
        const homeRow = Array.isArray(result.body.message) ? result.body.message[0] : result.body.message;
        if (isHomeRecord(homeRow) && homeRow.design_note) homeRow.design_note = homeDesignNote(await homeContentPlacement(config));
      }

      // Attach throttle warning if we lowered the limit. Visible to the agent
      // so it can paginate or drop heavy includes on the next call.
      if (_throttleWarning && result.body && typeof result.body === "object") {
        result.body._throttled = _throttleWarning;
      }
      if (_menuDisplayNote && result.body && typeof result.body === "object") {
        result.body.menu_display_note = _menuDisplayNote;
      }
      // Attach limit-clamp warning when caller exceeded BD's hard cap of 100.
      if (_limitClamped && result.body && typeof result.body === "object") {
        result.body._limit_clamped = _limitClamped;
      }
      // Attach mutate-throttle delay so the agent sees queueing happen
      // and can self-pace bulk operations.
      if (_requestQueuedForMs > 0 && result.body && typeof result.body === "object") {
        result.body._request_queued_for_ms = _requestQueuedForMs;
      }
      // Attach thin-content warning on createWebPage if no SEO/title fields
      // were set (page goes live but Google may index as thin content).
      if (_thinContentWarning && result.body && typeof result.body === "object") {
        result.body._thin_content_warning = _thinContentWarning;
      }
      if (_heroH1Warning && result.body && typeof result.body === "object") {
        result.body._hero_h1_warning = _heroH1Warning;
      }
      // Attach slug-adjusted notice when category auto-suffix went deep
      // enough to suggest something unusual (>=4). Silent on -1, -2, -3.
      if (_slugAdjusted && result.body && typeof result.body === "object") {
        result.body._slug_adjusted = _slugAdjusted;
      }
      // Probe-failure warning: we couldn't fully verify uniqueness due to a
      // transient BD error on one of the namespace tables. Write was allowed
      // through (don't block legitimate work on a flake) but agent should
      // know to verify post-write if uniqueness matters for their use case.
      if (_slugProbeWarning && result.body && typeof result.body === "object") {
        result.body._slug_probe_warning = _slugProbeWarning;
      }
      // profile_search_results segment-binding feedback — agent confirmation
      // that each slug segment mapped to a real BD record (or transient warning).
      if (_segmentsValidated && result.body && typeof result.body === "object") {
        result.body._segments_validated = _segmentsValidated;
      }
      if (_segmentWarning && result.body && typeof result.body === "object") {
        result.body._segment_warning = _segmentWarning;
      }
      if (name === "getWidget" && result.body && typeof result.body === "object" && result.body.status === "success") {
        const row0 = Array.isArray(result.body.message) ? result.body.message[0] : result.body.message;
        if (row0 && typeof row0.widget_name === "string" && /^DISABLED - ./.test(row0.widget_name)) result.body.off = wcOffSay(row0.widget_name.slice(11));
      }
      if (result.body && typeof result.body === "object" && result.body.status === "error") {
        const off = wcDisabledSay(result.body.message);
        if (off) result.body.message = off;
      }
      if (_emptyBodyNote && result.body && typeof result.body === "object" && result.body.status === "success") result.body.not_sent = _emptyBodyNote;
      if (_wcNamed && result.body && typeof result.body === "object" && result.body.status === "success") result.body.saved_widget = _wcNamed;
      if (_widgetReplace && result.body && typeof result.body === "object" && result.body.status === "success") {
        const drop = (row) => { if (row && typeof row === "object") for (const f of _widgetReplace.drop || _widgetReplace.fields) delete row[f]; };
        if (Array.isArray(result.body.message)) result.body.message.forEach(drop);
        else drop(result.body.message);
        result.body.replaced = _widgetReplace.replaced;
        result.body.undo = replaceUndoAsSent(_widgetReplace, args);
        if (_widgetReplace.body) Object.assign(result.body, await replaceReadBack(config, _widgetReplace));
      }
      if (_clearKept && result.body && typeof result.body === "object" && result.body.status === "success") result.body.kept = `Only the hero video kit was removed from ${_clearKept.join(", ")}; the rest of ${_clearKept.length > 1 ? "those fields" : "that field"} stays as it was.`;
      if ((name === "createWidget" || name === "updateWidget") && args && typeof args.widget_data === "string" && args.widget_data.includes("<?") && result.body && typeof result.body === "object" && result.body.status === "success") {
        const row = Array.isArray(result.body.message) ? result.body.message[0] : result.body.message;
        const wid = (row && typeof row === "object" && row.widget_id) || args.widget_id;
        const bad = wid ? await widgetRenderError(config, wid) : null;
        if (typeof bad === "string") result.body.render_error = bad;
        else if (bad && bad.prints) result.body.prints = bad.prints;
      }
      if ((name === "createWidget" || name === "updateWidget" || name === "updateWebPage") && args && typeof args === "object" && result.body && typeof result.body === "object" && result.body.status === "success") {
        const vidRow = Array.isArray(result.body.message) ? result.body.message[0] : result.body.message;
        const vid = await vidElsewhere(config, name, args, _widgetReplace && _widgetReplace.orig, vidRow && typeof vidRow === "object" ? vidRow.widget_id : undefined, vidRow && typeof vidRow === "object" ? vidRow : null).catch(() => null);
        if (vid && vid.other) result.body.other_video = vid.other;
        const lay = (name === "createWidget" || name === "updateWidget") && vidRow && typeof vidRow === "object" && vidRow.widget_name ? await wdgRecipeLayout(config, args, String(vidRow.widget_name)).catch(() => null) : null;
        if (lay) { const rest = Object.assign({}, result.body); for (const k of Object.keys(rest)) delete result.body[k]; Object.assign(result.body, { layout_not_applied: lay }, rest); }
        // First key of the reply, so a reader that stops at status: success still meets it.
        if (vid && vid.hidden) { const rest = Object.assign({}, result.body); for (const k of Object.keys(rest)) delete result.body[k]; Object.assign(result.body, { not_on_homepage: vid.hidden }, rest); }
      }
      if ((name === "getWidget" || name === "updateWidget") && result.body && typeof result.body === "object" && result.body.status === "success") {
        const m = result.body.message;
        const row = Array.isArray(m) ? (m.length === 1 ? m[0] : null) : m && typeof m === "object" ? m : null;
        const where = row && row.widget_name ? await wdgHomeWhere(config, String(row.widget_name)).catch(() => null) : null;
        if (where) result.body.homepage = where;
      }
      if (/^(create|update)(Widget|WebPage)$/.test(name) && result.body && typeof result.body === "object" && result.body.status === "success" && vidIsBackground(args)) result.body.background_video = VID_BG_NOTE;
      // Hero readability bundle autofill — agent feedback listing which
      // bundle fields the wrapper filled with canonical defaults on a
      // hero off→on transition. User-supplied values are not listed here.
      if (_heroBundleAutofilled && result.body && typeof result.body === "object") {
        result.body._hero_bundle_autofilled = _heroBundleAutofilled;
      }
      // data_category page guard feedback. Echoes the validated pair and
      // any wrapper-autofilled defaults (currently only linked_post_category
      // → "post_main_page" on omitted-on-create / no-prior-meta switch).
      if (_dataCategoryAutofilled && result.body && typeof result.body === "object") {
        result.body._data_category_autofilled = _dataCategoryAutofilled;
      }
      if (_dataCategoryPair && result.body && typeof result.body === "object") {
        result.body._data_category_pair = _dataCategoryPair;
      }
      // data_category → other-seo_type transition: strip the now-orphan
      // linked_post_type / linked_post_category users_meta rows. Otherwise
      // they keep claiming the pair-uniqueness slot indefinitely. Best-
      // effort: failure is reported as annotation but does NOT fail the
      // parent write (the seo_type change already committed).
      if (
        _dataCategoryStripPending &&
        result.body && typeof result.body === "object" &&
        result.body.status === "success"
      ) {
        const stripResult = await _stripLinkedPostMetaOrphans(config.domain, config.apiKey, _dataCategoryStripPending.seo_id);
        if (stripResult.probed_ok) {
          result.body._data_category_orphans_stripped = stripResult.deleted;
        } else {
          result.body._data_category_orphans_strip_probe_failed = stripResult.reason || "unknown";
        }
        const retireSlug = _dataCategoryStripPending.retire_redirect_for_filename;
        if (retireSlug) {
          const del = await _deleteRedirectByOldFilename(config.domain, config.apiKey, retireSlug);
          if (del.ok && del.redirect_id) {
            result.body._data_category_redirect_retired = del.redirect_id;
          } else if (!del.ok) {
            result.body._data_category_redirect_retire_failed = del.reason || "unknown";
          }
        }
      }
      // data_category auto-redirect lifecycle. The wrapper-managed placeholder
      // filename (10-char alphanum slug) needs a 301 redirect to the canonical
      // post-type URL. Best-effort: never blocks the parent write.
      if (
        _dataCategoryRedirectPending &&
        result.body && typeof result.body === "object" &&
        result.body.status === "success"
      ) {
        const seoIdRaw = (() => {
          const m = result.body.message;
          if (m && typeof m === "object" && m.seo_id) return m.seo_id;
          if (Array.isArray(m) && m[0] && m[0].seo_id) return m[0].seo_id;
          return args.seo_id;
        })();
        const r = _dataCategoryRedirectPending;
        if (r.old_filename_replaced && r.old_filename_replaced !== r.old_filename) {
          await _deleteRedirectByOldFilename(config.domain, config.apiKey, r.old_filename_replaced);
        }
        const created = await _createDataCategoryRedirect(config.domain, config.apiKey, r.old_filename, r.new_filename, seoIdRaw);
        if (created.ok) {
          result.body._data_category_redirect = {
            source: r.old_filename,
            destination: r.new_filename,
            redirect_id: created.redirect_id || null,
          };
        } else {
          result.body._data_category_redirect_failed = created.reason || "unknown";
        }
      }
      if (
        _dataCategoryFilenameGenerated &&
        result.body && typeof result.body === "object" &&
        result.body.status === "success"
      ) {
        result.body._data_category_filename_generated = _dataCategoryFilenameGenerated;
      }
      // Best-effort — website_id via cached site_info probe (5min TTL); skipped silently when unresolved.
      if (result.body && typeof result.body === "object" && result.body.status === "success") {
        const stamp = ADMIN_EDIT_STAMPS.find((s) => s.write.includes(name) || s.read.includes(name));
        if (stamp) {
          const m = result.body.message;
          if (stamp.write.includes(name)) {
            const writtenId = (m && typeof m === "object" && !Array.isArray(m) && m[stamp.id]) ? m[stamp.id]
              : (Array.isArray(m) && m[0] && m[0][stamp.id]) ? m[0][stamp.id]
              : args[stamp.id];
            if (writtenId !== undefined && writtenId !== null && writtenId !== "") {
              const websiteId = await getWebsiteInfoCached(config.domain, config.apiKey);
              if (websiteId) {
                result.body._admin_edit_url = stamp.build(websiteId, writtenId);
              }
            }
          } else {
            const rows = Array.isArray(m) ? m : (m && typeof m === "object" ? [m] : []);
            if (rows.some((r) => r && r[stamp.id])) {
              const websiteId = await getWebsiteInfoCached(config.domain, config.apiKey);
              if (websiteId) {
                for (const r of rows) {
                  if (r && r[stamp.id]) r._admin_edit_url = stamp.build(websiteId, r[stamp.id]);
                }
              }
            }
          }
        }
      }
      // deleteWebPage cascade — wipe the 301 redirect that pointed at the
      // deleted data_category page's slug.
      if (
        _dataCategoryDeleteCascade &&
        result.body && typeof result.body === "object" &&
        result.body.status === "success"
      ) {
        const del = await _deleteRedirectByOldFilename(config.domain, config.apiKey, _dataCategoryDeleteCascade.filename);
        if (del.ok && del.redirect_id) {
          result.body._data_category_redirect_deleted = del.redirect_id;
        } else if (!del.ok) {
          result.body._data_category_redirect_delete_failed = del.reason || "unknown";
        }
      }

      // users_meta cascade — strip ALL meta rows for the deleted parent.
      // Webpages/posts/categories/users/plans accumulate EAV/overflow rows
      // in `users_meta`; without cascade they orphan and accumulate. Strict
      // (database, database_id) pair invariant — see `_cascadeStripUsersMeta`.
      // Never blocks the parent delete response; surfaces deleted-count
      // or skip reason as `_users_meta_orphans_deleted` /
      // `_users_meta_cascade_skipped`.
      {
        const cascade = USERS_META_CASCADE_DELETES[name];
        if (
          cascade &&
          result.body && typeof result.body === "object" &&
          result.body.status === "success"
        ) {
          const parentId = args && args[cascade.idArgKey];
          if (parentId !== undefined && parentId !== null && parentId !== "" && parentId !== 0 && parentId !== "0") {
            const cleanup = await _cascadeStripUsersMeta(config.domain, config.apiKey, cascade.database, parentId);
            if (cleanup.probed_ok) {
              result.body._users_meta_orphans_deleted = cleanup.deleted.length;
              if (cleanup.deleted.length > 0) {
                result.body._users_meta_orphans_meta_ids = cleanup.deleted;
              }
            } else {
              result.body._users_meta_cascade_skipped = cleanup.reason || "probe failed";
            }
          }
        }
      }

      // Auto-refresh site cache after successful cache-gated writes.
      // Lenient: annotation-only on failure; never fails the parent response.
      if (
        name in AUTO_REFRESH_SCOPE &&
        result.body &&
        typeof result.body === "object" &&
        result.body.status === "success"
      ) {
        const refresh = await autoRefreshCache(config, AUTO_REFRESH_SCOPE[name]);
        annotateAutoRefresh(result.body, refresh);
      }

      const httpError = result.status === 429 ? "Rate limit exceeded (HTTP 429). Wait 60 seconds before retrying."
        : result.status === 403 ? `Permission denied for ${name} (HTTP 403). Fix in BD Admin → Developer Hub: edit the API key → Permissions → enable this endpoint → Save.`
        : result.status === 401 ? "API key error (HTTP 401). Verify the key in BD Admin → Developer Hub, then retry." : null;
      if (httpError) return { content: [{ type: "text", text: httpError }], isError: true };

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(result.body, null, 2),
          },
        ],
      };
    } catch (err) {
      return {
        content: [
          {
            type: "text",
            text: `Error calling ${name}: ${err.message}`,
          },
        ],
        isError: true,
      };
    }
  };

  // Graceful shutdown: run waiting cache refreshes and drain in-flight HTTP requests before exit
  let shuttingDown = false;
  const shutdown = (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    const bursts = [];
    for (const [key, burst] of _refreshBursts) {
      if (burst.timer) bursts.push(runRefreshBurst(key, burst));
      else if (burst.running) bursts.push(burst.running);
    }
    let refreshed = !bursts.length;
    if (bursts.length) Promise.all(bursts).then(() => { refreshed = true; });
    const inflight = IN_FLIGHT_REQUESTS.size;
    if (inflight > 0 || !refreshed) {
      console.error(`[${signal}] Draining ${inflight} in-flight request(s) and ${bursts.length} cache refresh(es)...`);
      // 5000ms drain window on SIGTERM/SIGINT. Enough for most BD calls to
      // complete cleanly (BD median response is <500ms). Hard abort after
      // 5s so the user's MCP client doesn't hang waiting for us to exit.
      // Matches the grace period most init systems give before SIGKILL.
      const drainTimeout = setTimeout(() => {
        console.error(`[${signal}] Drain timeout - aborting ${IN_FLIGHT_REQUESTS.size} remaining.`);
        for (const req of IN_FLIGHT_REQUESTS) req.destroy();
        process.exit(0);
      }, 5000);
      const checkDrained = setInterval(() => {
        if (IN_FLIGHT_REQUESTS.size === 0 && refreshed) {
          clearTimeout(drainTimeout);
          clearInterval(checkDrained);
          process.exit(0);
        }
      }, 100);
    } else {
      process.exit(0);
    }
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));

  // Start
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  console.error("Fatal error:", err);
  process.exit(1);
});
