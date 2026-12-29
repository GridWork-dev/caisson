// Background jobs via the `@caisson-sh/jobs` `JobQueue` port. `createInMemoryQueue` runs a task's
// handler inline (synchronous, no daemon) — fine for dev/tests, and every caller only ever depends
// on the `JobQueue` port, so swapping in the durable pg-boss/Trigger.dev driver later is a config
// change, not a rewrite.
import { z } from "zod";
import { createInMemoryQueue, defineTask } from "@caisson-sh/jobs";
import type { JobQueue } from "@caisson-sh/jobs";
import { sendVerificationEmail } from "./email";

const sendVerificationEmailTask = defineTask(
  "send-verification-email",
  z
    .object({
      to: z.string().email(),
      url: z
        .string()
        .max(2048)
        .url()
        .refine((url) => /^https:\/\//i.test(url)),
    })
    .strict(),
  async (payload) => {
    await sendVerificationEmail(payload.to, payload.url);
  },
);

export const queue: JobQueue = createInMemoryQueue([sendVerificationEmailTask]);
