// Call this from trusted signup code with the verification URL issued for that recipient.
import "server-only";

import { queue } from "../../lib/jobs";

export async function notifySignup(
  email: string,
  verificationUrl: string,
): Promise<void> {
  await queue.enqueue("send-verification-email", {
    to: email,
    url: verificationUrl,
  });
}
