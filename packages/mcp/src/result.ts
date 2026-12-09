import type { JsonValue } from "@gasboost/tool";
import { isRecord } from "./protocol.js";

export function isThenable(value: unknown): boolean {
  return value != null && typeof (value as { then?: unknown }).then === "function";
}

// Snapshot plain JSON data to avoid silent coercion, custom toJSON methods,
// accessor side effects, or a second read producing a different wire result.
export function snapshotJson(value: unknown, ancestors = new Set<object>()): JsonValue {
  if (
    value === null || typeof value === "string" || typeof value === "boolean" ||
    (typeof value === "number" && Number.isFinite(value))
  ) {
    return value;
  }
  if (typeof value !== "object" || ancestors.has(value)) {
    throw new Error("Expected a JSON value.");
  }

  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      return Array.from({ length: value.length }, (_, index) => {
        const entry = Object.getOwnPropertyDescriptor(value, index);
        if (!entry || !("value" in entry)) throw new Error("Expected a JSON array element.");
        return snapshotJson(entry.value, ancestors);
      });
    }

    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      throw new Error("Expected a plain JSON object.");
    }
    return Object.fromEntries(Object.keys(value).map((key) => {
      const entry = Object.getOwnPropertyDescriptor(value, key);
      if (!entry || !("value" in entry)) throw new Error("Expected a JSON property.");
      return [key, snapshotJson(entry.value, ancestors)];
    }));
  } finally {
    ancestors.delete(value);
  }
}

export function toolResult(value: JsonValue | undefined, structured: boolean) {
  if (value === undefined) return { content: [] };
  const text = typeof value === "string" ? value : JSON.stringify(value);
  const content = [{ type: "text", text }];
  return structured && isRecord(value) ? { content, structuredContent: value } : { content };
}
