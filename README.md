# TimeFence

Local website time limits for Chrome and Edge. Manifest V3, pure TypeScript, no accounts, no backend, no telemetry. Limits and usage stay separate in each browser profile.

| Light (default) | Dark (selected-tab scope) |
| --- | --- |
| ![TimeFence popup in light mode showing Facebook session limit](docs/screenshots/popup-light.png) | ![TimeFence popup in dark mode showing YouTube daily limit and selected-tab scope](docs/screenshots/popup-dark.png) |

## Install and usage

Requires Node 22+ and npm.

1. Build the extension:
   ```sh
   npm ci
   npm run build
   ```
2. Open `chrome://extensions` or `edge://extensions`, enable **Developer mode**, select **Load unpacked**, and choose `dist/`.
3. Open TimeFence and click **Grant access** for a preset, or **+** to add a domain. Approve the browser prompt for each site you want to track. Reload the extension after rebuilding.

Use **Tracking** to choose a scope:

- **Enabled sites** applies limits to tabs on authorized sites.
- **Selected tabs only** applies limits to the browser tabs you explicitly add. Open a tab on an authorized site, then click **Select this tab** in the popup. Open the selected-tab list to view or remove entries. New tabs on the same site are excluded. Closing a selected tab, navigating to another hostname, or revoking its site permission removes it. The mode stays selected after a browser restart, and the tab list starts empty.

| Preset | Counts | Default limit |
| --- | --- | --- |
| Facebook | Trusted foreground interaction, with 90s idle grace | 10 min active, then 30 min cooldown |
| YouTube | Visible, advancing foreground video (including muted) | 60 min per day, reset at 06:00 local time |

Short visits carry over. Facebook `/messages` routes and `messenger.com` are exempt. Custom sites can count interaction, advancing video, or focused tab time, with session limits, daily limits, or both. The optional **Ask purpose when opening** prompt discards your choice immediately.

Drag pinned tabs or press `Alt+Left`/`Alt+Right` to reorder. **Unpin** hides a site tab without deleting its limit; use the **All sites** menu to restore or remove a limit. TimeFence warns before blocking and uses an in-page dialog so open documents and drafts stay intact (sites can still expire drafts independently).

## Privacy

- Requests host permission only on a user gesture when you enable or add a site.
- Stores settings, counters, and cooldown timestamps locally via `chrome.storage.local` (trusted contexts only).
- Keeps selected tab IDs in session storage (`chrome.storage.session`).
- Never stores page titles, URL paths, typed input, or prompt choices.
- Makes no outbound network requests and uses no analytics or cloud sync.

## Verify and package

```sh
npm ci
npm run check
npx playwright install chromium
npm run test:browser
(cd dist && zip -r ../timefence.zip .)
```

On macOS, add installed channels with `BROWSER_CHANNELS=chromium,msedge npm run test:browser`.

The browser suite loads the built MV3 extension in a fresh, isolated profile. It verifies permission-free startup with the unmodified manifest and uses a temporary copy with preauthorized fixture domains to exercise live counting, selected-tab isolation, draft preservation, and `/messages` exemption. The screenshots above were captured from that isolated test profile.

## Layout

- `src/engine.ts`: deterministic budget accounting and local-calendar reset logic.
- `src/worker.ts`: single state writer, permission syncing, and message routing.
- `src/content.ts`: foreground observers, warnings, and in-page blocking/intent dialogs.
- `src/tab-scope.ts`: session-scoped selected-tab registry.
- `src/popup.ts`, `src/popup-client.ts`, `public/`: 344 px system-native popup and local icons.
- `tests/`: unit and unpacked MV3 browser tests.
- `.github/workflows/ci.yml`: clean install, private-file guard, unit checks, and Chromium browser suite.

Licensed under the [MIT License](LICENSE).
