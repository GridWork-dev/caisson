# Changelog of @caisson-sh/ui

## 0.7.0 (not released yet)

- In 0.7.0, secret CopyField values are retrieved through the client-side `getValue` callback at copy time. Passing `value` with `secret` no longer type-checks and throws at runtime. Change `<CopyField secret value={x} />` to `<CopyField secret getValue={() => x} />`.

  Fix mobile drawer focus, keep missing table values last, and leave placeholder selects unselected.

Earlier versions: see the changelog inside the package on npm.
