// The site's Content-Security-Policy. A static export has no server to send headers, so they ship
// in public/_headers, which static hosts such as Netlify and Cloudflare read. This constant is the
// readable source, and lib/security-headers.test.ts pins public/_headers to it so the two cannot
// drift. The /demos/* block carries apps/demos' own policy, pinned from that side by
// apps/demos/lib/security-headers.test.ts.
//
// `frame-src 'self'` is needed because frame-src does not fall back to default-src when present:
// without it the browser would block the same-origin /demos frames on the module pages.
// `'unsafe-inline'` covers the inline script Next.js writes to start the page, which cannot carry
// a per-request nonce in a static export.
export const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "base-uri 'self'",
  "object-src 'none'",
  "frame-ancestors 'none'",
  "form-action 'self'",
  "img-src 'self' data:",
  "font-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "script-src 'self' 'unsafe-inline'",
  "frame-src 'self'",
  "connect-src 'self'",
].join("; ");
