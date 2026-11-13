# Phone observation

`phone_observe` returns the current screenshot and small capture metadata to the Agent. The accessibility tree is captured in the same fused observation for diagnosis, stored in the workbench observation record, and never projected into model context. The diagnostic panel retains the raw tree, screenshot, source timings, and errors.

Screenshots are fitted to the API limits in `backend/harness.config.json` (`image.maxLongEdge`, `image.maxPixels`) with the PiAgent SDK's native `resizeImage`, always emitted as PNG Base64 and never upscaled. The observation reports `image.width`/`image.height`; `phone_tap` takes coordinates in that image space and the host maps them back to device screenshot pixels, so the model never converts coordinates. Context projection keeps only the newest observation screenshot per request.

The device captures accessibility and screenshot sources together, then validates tree semantics, layout, window identity, and screenshot timing. Stability sampling tracks scrolling, image motion, and regional differences. A screenshot is actionable only after commit validates its window, age, and scroll revision. Coordinate taps, swipes, and drags use that screenshot snapshot and validate the target region immediately before dispatch.

Text input follows a screenshot workflow: tap the visible field, use the returned screenshot observation, then call `phone_input_text`. The host resolves the unique focused editable node from the paired diagnostic capture, rejects password fields and ambiguous or stale focus, and submits text through the existing IME path. The tree is not exposed as an Agent action space.

Run one diagnostic capture from the repository root:

```sh
backend/node_modules/.bin/tsx scripts/phone-observe.mts
```

The script creates a directory under `screenshots/phone-observe/` containing `observation.json`, `screenshot.png`, and `accessibility.xml`. The XML is generated from the tree returned by that same capture. Use `--out <new-directory>` to choose a destination, `--serial <device>` to select a USB device, or `--phone <URL>` to use an existing service address. Missing sources are reported and any available diagnostic files are preserved.
