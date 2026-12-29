# @caisson-sh/email

One `send` function for account emails in TypeScript apps, with drivers for Resend, SMTP and Amazon SES, and one that only records messages for tests. The four built-in templates carry the name Caisson, not yours.

## Install

```sh
npm install @caisson-sh/email
```

Runs on a server (Node or Bun), not in a browser.

## Example

Your code asks for an `Emailer`, so a test can pass in the recording one:

```ts
import { createCaptureEmailer, type Emailer } from "@caisson-sh/email";

async function sendSignInLink(emailer: Emailer, to: string, token: string) {
  const url = `https://app.example.com/sign-in?token=${token}`;
  await emailer.send({ to, template: "magic-link", data: { url } });
}

const emailer = createCaptureEmailer();
await sendSignInLink(emailer, "ada@example.com", "t0ken");

const [message] = emailer.sent;
console.log(message?.to, message?.template);
console.log(message?.data.url);
```

Prints:

```text
ada@example.com magic-link
https://app.example.com/sign-in?token=t0ken
```

In production, pass a real driver. This one needs an SMTP account:

```ts
import { createSmtpEmailer, renderEmailTemplate } from "@caisson-sh/email";

const user = process.env.SMTP_USER;
const pass = process.env.SMTP_PASS;
if (!user || !pass) throw new Error("SMTP_USER and SMTP_PASS are not set");

const emailer = createSmtpEmailer({
  host: "smtp.example.com",
  port: 465,
  secure: true, // TLS from the first byte
  user,
  pass,
  from: "no-reply@example.com",
});

const url = "https://app.example.com/sign-in?token=t0ken";
const preview = await renderEmailTemplate("magic-link", { url });
console.log(preview.subject); // Sign in to Caisson
await emailer.send({
  to: "ada@example.com",
  template: "magic-link",
  data: { url },
});
```

## What it gives you

- `Emailer`: the type your code depends on. It has one method, `send({ to, template, data })`.
- `createResendEmailer`: sends over HTTPS with a key you pass in.
- `createSmtpEmailer`: sends through any SMTP server with nodemailer.
- `createSesEmailer`: the SMTP driver, set to the Amazon SES address of your region. It needs SES SMTP credentials, not normal AWS keys.
- `createCaptureEmailer`: records messages in `sent` and sends nothing. For tests.
- `renderEmailTemplate`: returns the subject, HTML and plain text of a built-in template: `magic-link`, `password-reset`, `verify-email` or `credits-expiring`.
- `isEmailTemplateId`, `EMAIL_TEMPLATE_IDS`: check whether a name is a built-in template.

## What it does not do

- It does not use your brand. The built-in templates say "Sign in to Caisson" and similar, with a Caisson footer, and no option changes that. You cannot add your own template either.
- It has no templates of your own: an unknown name or wrong data throws before anything is sent. Names that start with `alert.` are the exception and are sent as JSON text.
- `createCaptureEmailer` does not render, so a test with it does not notice that mistake.
- It does not retry or queue. Resend calls stop after 10 seconds and throw. A retry after a timeout can send the message twice. For retries, see [jobs](../jobs/README.md).
- It does not tell you why Resend refused a message. You get "email send failed" without the answer, so no address or key leaks into your logs. SMTP errors leave the answer of the server out.
- SMTP and SES need encryption: without `secure: true` the server must offer STARTTLS, or `send` throws before it signs in.
- It does not check addresses. A comma in `to` can add a recipient, for example over SMTP, and that person gets the sign-in link too. Validate user input first. If an SMTP server refuses only some recipients, `send` throws, and the others may already have the message.
- It has no attachments, copies (cc, bcc) or headers of your own. Only the Resend driver has a reply address, `replyTo`.
- It does not track bounces, complaints or unsubscribes. Set up your sender domain (SPF, DKIM) with your provider.

## Where it runs

- `@caisson-sh/email`: Node 20.12 or newer, and Bun. It does not work in a browser bundle.
- It installs `react`, `react-dom`, `react-email` and `nodemailer`.
- You need an account with Resend or Amazon SES, or an SMTP server. The package reads no environment variables, so you pass in the keys.

## Status

Version 2.0.0, not released yet. npm has 1.0.0, which may differ from this page. Early software, maintained as time allows. Part of [Caisson](../../README.md). License: [Apache-2.0](LICENSE).
