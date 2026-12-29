# Changelog of @caisson-sh/local-privacy

## 0.3.0

Security release with a breaking change.

### BREAKING

- **Redirects are checked.** Before, a host on your list could pass a request on to any other host, with its headers. Now the target must be on the list too, for `fetchAs` with the same purpose. Only GET and HEAD follow a redirect, and headers that carry a login are not sent to another host. Affected: everyone whose listed host redirects, for example to a download server. What to do: add that server to your list by its exact name. A wildcard such as `*.example.com` throws, and a listed host does not include its subdomains. At most 10 redirects in a row are followed. Send other requests to their final address.

### Also fixed

- `guardedFetch` with a `Request` object lost its method, headers and body, so a POST went out as an empty GET. It now sends the request as you made it.
- Any code in your app could add a host to the shared `ZERO_EGRESS_POLICY`. The list can no longer be changed. What to do if you did that: make your own list with `localOnlyPolicy`.

Earlier versions: see the changelog inside the package on npm.
