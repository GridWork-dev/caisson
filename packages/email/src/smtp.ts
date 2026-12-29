// SMTP production driver for the `Emailer` port, backed by `nodemailer`. This same driver also
// serves AWS SES: SES exposes an SMTP interface, so `ses.ts` just points this at SES's regional
// SMTP endpoint (see `sesSmtpConfig`) instead of a separate `aws-sdk` driver.
import nodemailer from "nodemailer";
import { InternalError } from "@caisson-sh/kernel";
import type { Emailer, EmailMessage } from "./email.ts";
import { renderEmailForDelivery } from "./templates/index.ts";

/**
 * The subset of nodemailer's `Transporter` this driver depends on. Tests inject a fake here so
 * `send` never opens a real SMTP connection.
 */
export interface SmtpTransport {
  sendMail(msg: {
    from: string;
    to: string;
    subject: string;
    text: string;
    html?: string;
  }): Promise<unknown>;
}

export interface SmtpConfig {
  host: string;
  port: number;
  user: string;
  pass: string;
  from: string;
  /** TLS-on-connect (port 465). Defaults to false (STARTTLS on 587/25). */
  secure?: boolean;
  /**
   * Override the underlying transport. Tests inject a fake here instead of host/user/pass so
   * `send` runs fully offline.
   */
  transport?: SmtpTransport;
}

// Only transport categories are safe to expose. Provider reply text and arbitrary codes stay private.
const SAFE_SMTP_CODES = new Set([
  "EAUTH",
  "ECONNECTION",
  "EDNS",
  "EENVELOPE",
  "EMESSAGE",
  "ENOAUTH",
  "EOAUTH2",
  "EPROTOCOL",
  "EREQUIRETLS",
  "ESOCKET",
  "ETIMEDOUT",
  "ETLS",
]);

/**
 * Production `Emailer` backed by SMTP, rendering through the same React-Email template registry
 * as the Resend/Postmark drivers — falling back to a generic subject/text mapping for free-form
 * (non-branded) templates, e.g. `@caisson-sh/alerting`'s operator alerts.
 */
export function createSmtpEmailer(config: SmtpConfig): Emailer {
  const transport: SmtpTransport =
    config.transport ??
    (nodemailer.createTransport({
      host: config.host,
      port: config.port,
      secure: config.secure ?? false,
      requireTLS: !config.secure,
      auth: { user: config.user, pass: config.pass },
    }) as SmtpTransport);

  return {
    async send(msg: EmailMessage): Promise<void> {
      const rendered = await renderEmailForDelivery(msg.template, msg.data);
      let result: unknown;
      try {
        result = await transport.sendMail({
          from: config.from,
          to: msg.to,
          subject: rendered?.subject ?? msg.template,
          ...(rendered ? { html: rendered.html } : {}),
          text: rendered?.text ?? JSON.stringify(msg.data),
        });
      } catch (error) {
        const responseCode =
          error instanceof Error && "responseCode" in error
            ? error.responseCode
            : undefined;
        const code =
          error instanceof Error && "code" in error ? error.code : undefined;
        const safeCode =
          typeof code === "string" && SAFE_SMTP_CODES.has(code)
            ? code
            : undefined;
        const safeResponse =
          typeof responseCode === "number" &&
          Number.isInteger(responseCode) &&
          responseCode >= 400 &&
          responseCode <= 599
            ? responseCode
            : undefined;
        throw new InternalError(
          "email send failed",
          safeCode === undefined && safeResponse === undefined
            ? undefined
            : {
                ...(safeCode === undefined ? {} : { code: safeCode }),
                ...(safeResponse === undefined
                  ? {}
                  : { responseCode: safeResponse }),
              },
        );
      }
      if (
        result &&
        typeof result === "object" &&
        "rejected" in result &&
        Array.isArray(result.rejected) &&
        result.rejected.length > 0
      ) {
        throw new InternalError(
          "SMTP server rejected one or more recipients; other recipients may have received the message",
          { partial: true, rejected: result.rejected.length, retryable: false },
        );
      }
    },
  };
}
