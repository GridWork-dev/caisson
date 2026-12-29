import { redactValue as redactData } from "@caisson-sh/kernel/redact";

export {
  REDACTED,
  DEFAULT_REDACT_KEYS,
  isRedactedKey,
  shownKeys,
} from "@caisson-sh/kernel/redact";

/** Copy enumerable JSON data without running getters or serialization hooks. */
export function copyJsonData(value: unknown): unknown {
  if (value === null || typeof value !== "object") {
    if (
      typeof value === "string" ||
      typeof value === "number" ||
      typeof value === "boolean" ||
      value == null
    )
      return value;
    return undefined;
  }
  if (Array.isArray(value)) {
    return Array.from({ length: value.length }, (_, index) =>
      copyJsonData(Object.getOwnPropertyDescriptor(value, index)?.value),
    );
  }
  const data: Record<string, unknown> = Object.create(null);
  for (const key of Object.keys(value)) {
    const property = Object.getOwnPropertyDescriptor(value, key);
    if (
      property &&
      "value" in property &&
      typeof property.value !== "function"
    ) {
      data[key] = copyJsonData(property.value);
    }
  }
  return data;
}

export function redactValue(
  value: unknown,
  keys: ReadonlySet<string>,
): unknown {
  return redactData(copyJsonData(value), keys);
}
