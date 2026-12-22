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
      if (branches.some((b) => b && b.type === "number")) scalarTypes.push(z.number());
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

module.exports = { MAX_ARRAY_ITEMS, coerceNumericString, jsonSchemaToZodShape, acceptsUnknownParams, strictParams };
