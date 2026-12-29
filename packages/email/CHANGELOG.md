# Changelog of @caisson-sh/email

## 2.0.0 (not released yet)

- Breaking: SMTP and SES require TLS, and invalid built-in payloads and unknown templates throw. Partial SMTP delivery reports `details.partial`, `details.rejected` and `details.retryable: false`. SMTP errors carry sanitized status and recognized transport codes. Postmark uses its documented endpoint. Resend refuses redirects and isolates rejected quota observers. Use supported templates and inject a test transport for a plaintext fixture. Do not retry the original recipient list after partial delivery. Replace `monthlyRemaining` and `dailyRemaining` with `monthlyUsed` and `dailyUsed`. These values count used mail, so subtract from your plan limit before comparing remaining quota, or reverse your comparison. Upgrade the CLI starter alongside this package.
- Update nodemailer to 10.x for security advisories. nodemailer 10 requires Node.js 20 or newer
  (Bun is supported), and the package now declares that in `engines`. The SMTP driver's options are
  unchanged.
- Require `nodemailer` 10.1.4 or newer, which fixes published security advisories.

Earlier versions: see the changelog inside the package on npm.
