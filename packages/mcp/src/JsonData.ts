import type { JsonValue } from "@gasboost/tool";

export class JsonData {
  public static isObject(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
  }

  // Snapshot plain JSON data to avoid coercion, custom toJSON methods, or accessor side effects.
  public static snapshot(value: unknown, ancestors = new Set<object>()): JsonValue {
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
          return JsonData.snapshot(entry.value, ancestors);
        });
      }

      const prototype = Object.getPrototypeOf(value);
      if (prototype !== Object.prototype && prototype !== null) {
        throw new Error("Expected a plain JSON object.");
      }
      return Object.fromEntries(Object.keys(value).map((key) => {
        const entry = Object.getOwnPropertyDescriptor(value, key);
        if (!entry || !("value" in entry)) throw new Error("Expected a JSON property.");
        return [key, JsonData.snapshot(entry.value, ancestors)];
      }));
    } finally {
      ancestors.delete(value);
    }
  }
}
