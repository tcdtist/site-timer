# TimeFence (site-timer)

Local website time limits for Chrome and Edge. **Pre-alpha:** the popup is an interactive visual preview; the activity policy has deterministic tests. This version does not track browsing, request host access, save preview settings, or enforce limits.

## Development

Node 22+ and npm. No server, framework, accounts or telemetry are needed.

```sh
npm ci
npm run check
npx playwright install chromium
npm run test:browser
```

On macOS, test the preview in the installed Chrome and Edge instead:

```sh
BROWSER_CHANNELS=chrome,msedge npm run test:browser
```

The browser smoke test covers UI states and screenshots; it does not exercise a loaded extension or live website tracking. Screenshots are written to ignored `.local/screenshots/`. Use `npm run check:all` to run build + unit tests + browser smoke tests.

## Load unpacked

1. Run `npm run build`.
2. Open `chrome://extensions` or `edge://extensions`.
3. Enable Developer mode; select **Load unpacked** and choose `dist/`.
4. Pin TimeFence, open the popup, and reload the extension after rebuilding.

Browser profiles are independent. The current popup is a preview, not an active blocker.

## Layout

- `src/`: activity policy and popup preview logic.
- `public/`: MV3 manifest, popup HTML and CSS.
- `tests/`: deterministic unit and browser-preview tests.
- `dist/`: build output (ignored).
- `.github/workflows/ci.yml`: GitHub Actions clean install, unit check and browser smoke test.

MIT licensed.
