# TimeFence

Local website time limits for Chrome and Edge. Manifest V3, pure TypeScript, zero accounts, zero backend, zero telemetry. Each browser profile keeps its own limits and usage locally.

## Screenshots

| Facebook (light, collapsed) | YouTube (dark, collapsed) | Expanded (limit, visit cap & options) |
| --- | --- | --- |
| ![TimeFence popup in light mode showing Facebook 3-tab bar and visit count](docs/screenshots/popup-light.png) | ![TimeFence popup in dark mode showing YouTube daily limit and visit count](docs/screenshots/popup-youtube-dark.png) | ![TimeFence popup in dark mode with Limit, Daily visit cap, Options, and Purpose counts expanded](docs/screenshots/popup-dark-expanded.png) |

| Purpose prompt (visit nudge) | 30-second draft warning |
| --- | --- |
| ![TimeFence in-page purpose prompt with visit nudge pill and quick chips](docs/screenshots/intent-modal.png) | ![TimeFence bottom-right toast warning with 18 seconds remaining](docs/screenshots/warning-toast.png) |

| Cooldown overlay | Visit cap overlay |
| --- | --- |
| ![TimeFence cooldown overlay preserving open drafts underneath](docs/screenshots/block-modal.png) | ![TimeFence daily visit cap overlay preserving open drafts underneath](docs/screenshots/visit-block-modal.png) |

| Habit report (light, 7 days) | Habit report (dark, 30 days) |
| --- | --- |
| ![TimeFence habit report dashboard in light mode showing 7-day activity, peak hours, purpose breakdown, weekday vs weekend split, site comparison, groups, and schedules](docs/screenshots/report-light.png) | ![TimeFence habit report dashboard in dark mode showing 30-day activity, peak hours, purpose breakdown, weekday vs weekend split, site comparison, groups, and schedules](docs/screenshots/report-dark.png) |

| Popup with shared group pool chip |
| --- |
| ![TimeFence popup showing YouTube with compact shared group Pool chip](docs/screenshots/popup-pool-light.png) |

*All screenshots were captured from the built unpacked extension in an isolated Microsoft Edge profile.*

## Install and usage

Requires Node 22+ and npm.

```sh
npm ci
npm run build
```

1. Open `chrome://extensions` or `edge://extensions` and enable **Developer mode**.
2. Click **Load unpacked** and select `dist/`.
3. Open TimeFence, click **Grant access** for a preset (or **+** to add any domain), and approve the browser prompt.
4. Reload the extension in `chrome://extensions` after rebuilding.

The toolbar icon shows a live per-tab badge: green while counting (`9:58`, `10m`, `60m`), amber at 30 seconds or when access is missing (`OFF`), red during cooldown or after hitting a daily limit, and blank on untracked sites. Opening the popup auto-selects the active tab's site and keeps the countdown running live.

### Default presets

Fresh installs start with a focused 60 min/day baseline across three tabs (editable anytime; existing profiles keep their saved settings):

| Preset | Counts | Default limit |
| --- | --- | --- |
| Facebook | Trusted foreground interaction (90s idle grace) | 10 min session / 30 min cooldown · 15 min/day · 3 visits/day (06:00 reset) |
| YouTube | Visible, advancing foreground video (including muted) | 30 min/day · unlimited visits (06:00 reset) |
| X | Trusted foreground interaction (90s idle grace) | 10 min session / 30 min cooldown · 15 min/day · 2 visits/day (06:00 reset) |

Visits are separated by leaving for at least the site's cooldown duration (or finishing a session cooldown) and only count after 10 seconds of cumulative active non-exempt time. Reaching the final visit lets that visit finish before blocking until the site's local reset hour. Custom domains added via **+** start with **Daily visit cap** set to **Off** (track-only). Short visits carry over across tab switches and browser restarts. Facebook `/messages` routes and `messenger.com` are exempt.

### Controls

- **Limit** (collapsed by default with inline summary): choose **Session**, **Daily**, or **Both**, adjust durations or reset hour, and set an optional **Daily visit cap** (**Off** = track-only, `1–50` visits/day).
- **Options** (collapsed by default):
  - **Tracking**: switch between **Enabled sites** (all tabs on granted domains) and **Selected tabs only** (track specific tabs via **Track this tab**; new tabs stay excluded, and closing, navigating away, or restarting clears the list).
  - **Counting method**: **When interacting**, **While watching video**, or **While tab is focused**.
  - **Pause after**: idle grace period for interaction mode (30–180 sec).
  - **Ask purpose when opening**: shows a pause-and-reflect prompt with a live visit nudge (`Visit X of Y today`), preset chips, and an optional custom reason input.
  - **Record today's activity**: opt-in per-site toggle (off by default) that keeps a same-day table of sanitized page/video titles, time ranges, and durations in a separate **View log** dialog, automatically cleared at the site's daily reset hour.
- **Report dashboard (`Report ↗`)**: opens a standalone local `report.html` page with **7 days** / **30 days** filters, **Weekday vs weekend** breakdown, site comparison table, daily minutes/visits bars, `00h–23h` peak-hour strip, daily purpose counts, **Shared site groups**, **Schedules & day overrides**, **Clear history** (preserves active cooldowns), and numeric-only **Export JSON** / **Export CSV** downloads (365-day rolling retention, zero URLs/paths/titles).
- **Shared site groups**: pool daily minutes and/or visit caps across sites (e.g., `Social & Video` at `60 min/day` across Facebook, YouTube, and X). Active foreground time deducts atomically from both the site and matching groups; the popup displays a compact `Pool: Xm left` chip, and removing a site cleans up group membership automatically.
- **Schedules & day overrides** (off by default): configure weekday (Mon–Fri) vs weekend (Sat–Sun) daily/visit overrides resolved by the site or group's local reset day, plus same-day allowed local time windows (`HH:MM-HH:MM`, comma-separated; e.g., `12:00-13:30, 19:30-21:30`). Outside allowed windows, TimeFence blocks with `Opens at HH:MM`, never consumes visits, keeps active cooldowns intact, and leaves `/messages` and `messenger.com` exempt.
- **Reorder & manage**: drag pinned tabs or press `Alt+Left`/`Alt+Right`. **Unpin** hides a tab without removing its limit or history; open the **All sites** menu to restore or remove limits (removing deletes that site's history).

## Privacy

- Requests host access strictly on a user gesture using explicit `http://*.<host>/*` and `https://*.<host>/*` patterns.
- Stores settings, counters, cooldown timestamps, and anonymous purpose category counts locally in `chrome.storage.local` (`TRUSTED_CONTEXTS` only).
- Keeps selected tab IDs and active-visit intent acknowledgements in session storage (`chrome.storage.session`).
- Never stores URL paths, query strings, or typed input — custom reason text is discarded immediately and increments only the `Custom` counter (clearable anytime under **Options**).
- Never stores page titles unless you explicitly enable **Record today's activity** for a site; when enabled, titles are truncated to 80 chars, stored locally for the current day only (max 50 items), clearable anytime, auto-wiped at the site's reset hour (or when toggled off), and **never** included in report exports.
- Makes zero outbound requests and uses no accounts, analytics, or cloud sync.

## Verify and package

```sh
npm ci
npm run check
npx playwright install chromium
npm run test:browser
(cd dist && zip -r ../timefence.zip .)
```

On macOS, include installed Edge and Chromium channels with `BROWSER_CHANNELS=chromium,msedge npm run test:browser`.

The test suite covers deterministic fake-clock boundaries (`599/600s`, `1799/1800s`, `10s` visit grace, cooldown-separated visits, final-visit completion, `maxVisits` bounds, `06:00` local reset, DST transitions, duplicate/lost pulses, `365`-day retention, blocked-episode dedup, sanitized numeric exports, shared group pooling & cleanup, weekday/weekend reset-day overrides, and exact allowed-window boundaries), unmodified permission-free startup, selected-tab observer isolation, active-tab badge updates, closed-shadow purpose-prompt visit nudge and privacy, draft preservation across cooldown/visit/group/schedule blocks, `/messages` exemption, and `report.html` filtering/download/clear-history/group/schedule flows.

## Layout

```text
src/
  activity-log.ts  # Opt-in same-day title sanitization, merging, capping, and daily pruning
  activity.ts      # Pure foreground eligibility check (media playback and interaction idle)
  badge.ts         # 4-character toolbar badge formatting and state colors
  content.ts       # Standalone foreground observer, warning toast, and closed-shadow modals
  engine.ts        # Deterministic interval accounting and local-calendar reset logic
  groups.ts        # Shared site group pools, DST-safe reset, and removal cleanup
  history.ts       # Numeric-only DailyRecord history, 365-day retention, and JSON/CSV export
  intent-session.ts # Session-scoped host acknowledgement for the purpose prompt
  popup-client.ts  # Popup messaging and permission-request helpers
  popup.ts         # macOS-native popup state, live countdown, pool chip, and tab-scope controls
  report.ts        # Standalone local habit report dashboard (charts, groups, schedules, export)
  schedule.ts      # Weekday/weekend limit overrides and same-day allowed local time windows
  sites.ts         # Domain normalization, origin patterns, and purpose bucket types
  tab-scope.ts     # Session-scoped selected-tab registry
  worker.ts        # Single state writer, badge updates, and message routing
public/            # MV3 manifest, popup/report HTML & CSS, and local hourglass icons
tests/             # Unit and unpacked MV3 Chromium/Edge browser tests
docs/screenshots/  # Isolated-profile captures used in this README
llms.txt           # Compact architecture, invariants, and customization guide for AI agents
```

## For AI agents

Read [`llms.txt`](llms.txt) before modifying or installing this extension. It summarizes build/verify commands, single-writer MV3 invariants, the permission-scheme requirement, the standalone content-script rule, privacy boundaries, and common customization points.

## License

MIT — see [LICENSE](LICENSE). Fork and modify freely.
