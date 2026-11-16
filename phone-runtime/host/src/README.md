# Host modules

- client/: protocol v2, screenshot framing, capture commit, native actions and result queries. A lost POST response triggers only a query of the original request ID.
- transport/: device binding and USB forwarding.
- deploy/: the single APK update workflow; installer UI automation stays here.
- mirror/: read-only live display.
- observe.mjs and screenshot.mjs both use capture; the former prints metadata and the latter writes PNG.
