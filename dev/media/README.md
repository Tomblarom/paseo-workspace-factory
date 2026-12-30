# Capture the Factory handover

Use a fresh disposable demo root with Paseo, Chromium, Roboto, and FFmpeg
(with `drawtext` and `libx264`). The script uses the real browser and Factory
RPCs. The only agents on this daemon are local scripts. Chromium’s font
configuration applies only to the capture browser.

Run from the repository root. Start with `/tmp/factory-demo` absent.

```sh
clear
export DEMO_ROOT=/tmp/factory-demo
dev/demo/demo setup &&
  dev/demo/demo node "$(readlink -f "$(command -v npm)")" install \
    --prefix "$DEMO_ROOT/browser" --no-save --no-audit --no-fund playwright-core@1.66.1 &&
  dev/demo/demo node dev/media/capture.mjs &&
  dev/demo/demo node dev/media/render.mjs
```

The capture opens Factory beside the steer chat, submits a follow-up that
triggers the scripted provider limit, waits for the real handover, and releases
the CSV worker. Before releasing it, the capture takes the hero screenshot
with the previous agent’s limit, the next agent’s checkpoint, and both workers
still running. The renderer frames that screenshot and labels the demo cuts.

Stop the daemon and discard its state and the intermediate frames after review.

```sh
clear
dev/demo/demo down &&
  dev/demo/demo node -e 'require("node:fs").rmSync(process.env.DEMO_ROOT, { recursive: true })' &&
  node -e 'require("node:fs").rmSync("dev/media/frames.tmp", { recursive: true })'
```
