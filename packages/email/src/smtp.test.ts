import { describe, expect, test } from "bun:test";
import { createServer } from "node:net";
import { createSmtpEmailer } from "./smtp.ts";
import { InternalError } from "@caisson-sh/kernel";

describe("SMTP emailer", () => {
  test("send maps EmailMessage onto a minimal deterministic mail (injected transport, no network)", async () => {
    const sent: unknown[] = [];
    const emailer = createSmtpEmailer({
      host: "smtp.test",
      port: 587,
      user: "u",
      pass: "p",
      from: "a@b.c",
      transport: {
        sendMail: async (msg): Promise<unknown> => {
          sent.push(msg);
          return {};
        },
      },
    });

    await emailer.send({
      to: "x@y.com",
      template: "magic-link",
      data: { url: "https://caisson.sh/verify?token=abc" },
    });

    expect(sent).toHaveLength(1);
    const messages = sent as Array<{
      from: string;
      to: string;
      subject: string;
      html: string;
      text: string;
    }>;
    const msg = messages[0];
    if (!msg) throw new Error("expected a sent message");
    expect(msg.from).toBe("a@b.c");
    expect(msg.to).toBe("x@y.com");
    expect(msg.subject).toBe("Sign in to Caisson");
    expect(msg.html).toContain("https://caisson.sh/verify?token=abc");
    expect(msg.text).toContain("https://caisson.sh/verify?token=abc");
  });

  test("falls back to a generic subject/text mapping for a free-form template (no html)", async () => {
    const sent: unknown[] = [];
    const emailer = createSmtpEmailer({
      host: "smtp.test",
      port: 587,
      user: "u",
      pass: "p",
      from: "a@b.c",
      transport: {
        sendMail: async (msg): Promise<unknown> => {
          sent.push(msg);
          return {};
        },
      },
    });

    await emailer.send({
      to: "ops@example.com",
      template: "alert.system.error_rate_high",
      data: { title: "Error rate spike" },
    });

    expect(sent).toEqual([
      {
        from: "a@b.c",
        to: "ops@example.com",
        subject: "alert.system.error_rate_high",
        text: JSON.stringify({ title: "Error rate spike" }),
      },
    ]);
  });
});

test("requires STARTTLS before sending credentials to a server without TLS", async () => {
  const commands: string[] = [];
  const server = createServer((socket) => {
    socket.setEncoding("utf8");
    socket.write("220 smtp.test ready\r\n");
    let pending = "";
    socket.on("data", (data) => {
      pending += String(data);
      const lines = pending.split("\r\n");
      pending = lines.pop() ?? "";
      for (const line of lines) {
        const verb = line.split(" ", 1)[0] ?? "";
        commands.push(verb);
        if (verb === "EHLO") {
          socket.write("250-smtp.test\r\n250 AUTH PLAIN\r\n");
        } else {
          socket.end("500 command refused\r\n");
        }
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    if (address === null || typeof address === "string") {
      throw new Error("expected a loopback listener");
    }
    const emailer = createSmtpEmailer({
      host: "127.0.0.1",
      port: address.port,
      user: "fixture-user",
      pass: "fixture-password",
      from: "sender@example.test",
    });
    await expect(
      emailer.send({
        to: "recipient@example.test",
        template: "alert.system.error_rate_high",
        data: { title: "Fixture" },
      }),
    ).rejects.toMatchObject({
      message: "email send failed",
      details: { code: "ETLS" },
    });
    expect(commands).toEqual(["EHLO", "STARTTLS"]);
  } finally {
    server.close();
  }
});

test("partial recipient rejection is surfaced without exposing addresses", async () => {
  const refused = "refused@example.test";
  const emailer = createSmtpEmailer({
    host: "smtp.test",
    port: 587,
    user: "u",
    pass: "p",
    from: "sender@example.test",
    transport: {
      async sendMail() {
        return { accepted: ["accepted@example.test"], rejected: [refused] };
      },
    },
  });
  try {
    await emailer.send({
      to: `accepted@example.test, ${refused}`,
      template: "alert.system.error_rate_high",
      data: { title: "Fixture" },
    });
    throw new Error("expected a partial recipient error");
  } catch (error) {
    expect(error).toBeInstanceOf(InternalError);
    const details = (error as InternalError).details;
    expect(details).toEqual({ partial: true, rejected: 1, retryable: false });
    expect(String(error)).not.toContain(refused);
  }
});

test("SMTP server errors expose the numeric status without the raw reply", async () => {
  const reply = "550 <recipient@example.test> refused";
  const emailer = createSmtpEmailer({
    host: "smtp.test",
    port: 587,
    user: "u",
    pass: "p",
    from: "sender@example.test",
    transport: {
      async sendMail() {
        throw Object.assign(new Error(reply), {
          responseCode: 550,
          code: "EUNKNOWNFIXTURE",
        });
      },
    },
  });
  await expect(
    emailer.send({
      to: "recipient@example.test",
      template: "alert.test",
      data: {},
    }),
  ).rejects.toMatchObject({
    message: "email send failed",
    details: { responseCode: 550 },
  });
});
