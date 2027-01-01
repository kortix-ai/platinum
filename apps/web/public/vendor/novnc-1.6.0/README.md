# noVNC 1.6.0, vendored

The live view's display client for headful browsers (`apps/web/app/dashboard/screen-view.tsx`).

- Source: https://github.com/novnc/noVNC/archive/refs/tags/v1.6.0.tar.gz
  (sha256 `5066103959ef4e9b10f37e5a148627360dd8414e4cf8a7db92bdbd022e728aaa`).
- Copied unmodified: `core/` and `vendor/pako/`, plus `LICENSE.txt`, `LICENSE.MPL-2.0` and `AUTHORS`.
- License: the noVNC core library is MPL-2.0 (`LICENSE.txt`, `LICENSE.MPL-2.0`); pako is MIT
  (`vendor/pako/LICENSE`). These files keep their own notices; the rest of this repository is
  not under the MPL.
- Served as static ES modules and loaded at runtime (`import()` of `/vendor/novnc-1.6.0/core/rfb.js`),
  so no bundler rewrites them.

To move to another version, replace this directory from the release tarball (checked by sha256)
and the path in `screen-view.tsx`.
