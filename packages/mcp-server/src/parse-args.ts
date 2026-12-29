// How this package checks what a caller sends. The kernel's `parseStrict` names an unknown property in
// its error. Here that name comes from an agent and may be a pasted key, so no error repeats it.
import type { z } from "zod";
import { ValidationError } from "@caisson-sh/kernel";

/**
 * `parseStrict` of the kernel, but without any name the caller made up in the error.
 *
 * `openRecords` lists properties whose keys the caller chooses freely. An issue inside one is
 * reported at the property itself, because the rest of its path is the caller's own text.
 */
export function parseArgs<T extends z.ZodType>(
  schema: T,
  args: unknown,
  openRecords: readonly string[] = [],
): z.infer<T> {
  const result = schema.safeParse(args);
  if (result.success) return result.data;
  throw new ValidationError("Validation failed", {
    issues: result.error.issues.map(({ path, code, message }) => {
      const open = path.findIndex(
        (part) => typeof part === "string" && openRecords.includes(part),
      );
      return {
        path: (open === -1 ? path : path.slice(0, open + 1)).join("."),
        code,
        message: code === "unrecognized_keys" ? "unknown property" : message,
      };
    }),
  });
}
