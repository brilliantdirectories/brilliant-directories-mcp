"use strict";
// Tool-argument validation shared by the npm server (index.js) and the hosted Worker
// (src/index.ts imports this file), so both accept and reject exactly the same calls.
// Each caller passes its own `z`; both pin the same zod version (schema-drift-check.js).

// Convert a non-empty all-numeric string to a number; pass everything else through
// untouched so z.number() rejects "", null and "abc" and reports a missing field.
function coerceNumericString(v) {
  if (typeof v === "string") {
    const t = v.trim();
    if (t !== "" && Number.isFinite(Number(t))) return Number(t);
  }
  return v;
}

// An uncapped array lets one call fill the Worker's memory with per-element errors;
// zod 4.6.6+ refuses an array over max() before it reads the elements.
const MAX_ARRAY_ITEMS = 1000;

// JSON Schema `properties` -> zod raw shape. Enums, patterns and lengths are left to
// BD, whose own messages are clearer than zod's. EMPTY_STRING_CREATE_OMISSION (create* tools):
// an optional null, or "" on a numeric/boolean field, is dropped before validation.
function jsonSchemaToZodShape(z, properties, requiredSet, emptyIsOmission) {
  const shape = {};
  for (const [propName, propSchema] of Object.entries(properties)) {
    let zodType;
    if (Array.isArray(propSchema.anyOf)) {
      const branches = propSchema.anyOf;
      const scalarTypes = [z.string()];
      // "integer" is a number to the check as it is everywhere else here; BD and the tool decide the value.
      if (branches.some((b) => b && (b.type === "number" || b.type === "integer"))) scalarTypes.push(z.number());
      if (branches.some((b) => b && b.type === "boolean")) scalarTypes.push(z.boolean());
      const scalar = scalarTypes.length > 1 ? z.union(scalarTypes) : scalarTypes[0];
      // A union reports only "Invalid input"; an array over the cap is named like a plain array param.
      zodType = z.union([scalar, z.array(scalar).max(MAX_ARRAY_ITEMS)], { error: (iss) => (Array.isArray(iss.input) && iss.input.length > MAX_ARRAY_ITEMS ? `Too big: expected array to have <=${MAX_ARRAY_ITEMS} items` : undefined) });
      if (propSchema.description) zodType = zodType.describe(propSchema.description);
      if (!requiredSet.has(propName)) zodType = zodType.optional();
      shape[propName] = zodType;
      continue;
    }
    const type = propSchema.type || "string";
    switch (type) {
      case "integer":
      case "number":
        zodType = z.preprocess(coerceNumericString, z.number());
        break;
      case "boolean":
        zodType = z.boolean();
        break;
      case "array":
        zodType = z.array(z.any()).max(MAX_ARRAY_ITEMS);
        break;
      case "object":
        zodType = z.preprocess((v) => {
          if (typeof v !== "string") return v;
          try { return JSON.parse(v); } catch (e) { return v; }
        }, z.record(z.string(), z.any()));
        break;
      default:
        zodType = z.preprocess((v) => (typeof v === "number" && Number.isFinite(v) ? String(v) : v), z.string());
    }
    // The Worker's tools/list is drawn from this shape, and z.array(z.any()) carries no item schema: an array of objects names its entry keys in the description.
    const it = type === "array" && propSchema.items && propSchema.items.properties ? propSchema.items : null;
    const entries = it ? "Each entry: " + Object.keys(it.properties).map((k) => ((it.required || []).includes(k) ? k + " (required)" : k)).join(", ") + "." : "";
    const desc = [propSchema.description, entries].filter(Boolean).join(" ");
    if (desc) zodType = zodType.describe(desc);
    if (!requiredSet.has(propName)) {
      zodType = zodType.optional();
      if (emptyIsOmission) {
        const emptyDrops = type === "integer" || type === "number" || type === "boolean";
        zodType = z.preprocess((v) => (v === null || (emptyDrops && v === "") ? undefined : v), zodType);
      }
    }
    shape[propName] = zodType;
  }
  return shape;
}

// Inverse EAV tools take custom field names the spec cannot list, and updateDesignSettings
// refuses unknown keys itself; every other tool drops keys its schema does not define.
function acceptsUnknownParams(toolName, routingMode) {
  return routingMode === "inverse" || toolName === "updateDesignSettings";
}

// A read given a key it does not define would run unfiltered and answer a question that was not asked, so it refuses.
function strictParams(z, toolName, shape) {
  if (!/^(list|get|search)[A-Z]/.test(toolName)) return null;
  const msg = `Unknown parameter. The parameters of ${toolName}: ${Object.keys(shape).join(", ")}; send each at the top level of the arguments.`;
  return z.strictObject(shape, { error: (iss) => (iss.code === "unrecognized_keys" ? msg : undefined) });
}

// `page` of a list* call. The API takes only its own cursor (next_page), base64 of "{page}*_*{limit}", and answers a plain
// page number like an empty table. So page 0 or 1 is no page, and a higher number becomes the cursor. The tools below
// page by plain numbers themselves: their number is passed on, and a cursor there would always answer page 1. A caller for
// which they take the cursor too passes cursorOnly; listWidgets default_only=1 keeps the number even then.
// Returns { page } (undefined: send none) or { error }. `numbered` is the page number asked for, when it is above 1.
const NUMBER_PAGED_LISTS = new Set(["listWidgets", "listForms", "listFormFields", "listSidebars", "listMenus", "listMenuItems"]);
function resolveListPage(tool, args, cursorOnly) {
  const { page, limit } = args;
  if (page === undefined || page === null || page === "") return { page };
  const text = String(page).trim();
  if (/^\d{1,9}$/.test(text)) {
    const n = Number(text);
    if (n < 2) return { page: undefined };
    const byNumber = !cursorOnly || (tool === "listWidgets" && String(args.default_only).trim() === "1");
    if (byNumber && NUMBER_PAGED_LISTS.has(tool)) return { page: String(n), numbered: n };
    const size = Number(limit);
    return { page: btoa(`${n}*_*${Number.isInteger(size) && size > 0 ? Math.min(size, 100) : 25}`), numbered: n };
  }
  let cursor = "";
  try { cursor = atob(text); } catch {}
  if (/^\d+\*_\*\d+$/.test(cursor)) return { page };
  return { error: "page is not a next_page value or a page number. Call again without page for the first rows, then send each response's next_page unchanged." };
}
// The error for a page number the API answered with no rows ("<table> not found", or an empty success), else null.
function emptyPageError(numbered, body) {
  if (!numbered || !body || typeof body !== "object" || body.next_page) return null;
  const none = body.status === "success" ? Array.isArray(body.message) && !body.message.length : / not found$/.test(String(body.message));
  return !none ? null : `No rows on page ${numbered}: the list has fewer pages, or nothing matches. This does not mean the list is empty. Call again without page for the first rows and the total, then send each response's next_page unchanged.`;
}

// listPostTypes hides rows after the API has cut its pages, so its pages are cut here: wholeList turns the call into a
// read of every row and returns the page asked for (a cursor's own limit wins, as in the API), restOfList adds what is
// past the API's 100 rows, and cutPage keeps that page of the rows left and sets the totals and cursors to match.
function wholeList(tool, args) {
  if (tool !== "listPostTypes" || !args) return null;
  const [page, size] = args.page ? atob(String(args.page).trim()).split("*_*").map(Number) : [1, Number(args.limit)];
  args.limit = 100;
  delete args.page;
  return { page: Math.max(page, 1), limit: Number.isInteger(size) && size > 0 ? Math.min(size, 100) : 25 };
}
// `first` and what `read(cursor)` gives are { body }. Returns `first` with every row, or the first answer that is not a list.
async function restOfList(first, read) {
  const isList = (r) => !!r.body && r.body.status === "success" && Array.isArray(r.body.message);
  let last = first;
  for (let n = 1; n < 20 && isList(last) && last.body.next_page; n++) {
    last = await read(last.body.next_page);
    if (isList(last)) for (const row of last.body.message) first.body.message.push(row);
  }
  return isList(last) ? first : last;
}
function cutPage(body, { page, limit }) {
  if (!body || body.status !== "success" || !Array.isArray(body.message)) return;
  const total = body.message.length;
  const pages = Math.ceil(total / limit);
  body.message = body.message.slice((page - 1) * limit, page * limit);
  delete body.next_page;
  delete body.prev_page;
  Object.assign(body, { total: String(total), current_page: page, total_pages: pages });
  if (page < pages) body.next_page = btoa(`${page + 1}*_*${limit}`);
  if (page > 1) body.prev_page = btoa(`${page - 1}*_*${limit}`);
}

module.exports = { MAX_ARRAY_ITEMS, coerceNumericString, jsonSchemaToZodShape, acceptsUnknownParams, strictParams, resolveListPage, emptyPageError, wholeList, restOfList, cutPage };
