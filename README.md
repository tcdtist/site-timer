# TimeFence

TimeFence is a local Chrome and Edge extension that limits time on websites you choose. Limits and usage are kept separately in each browser profile.

## Install and use

1. Build the extension with Node 22 or newer using `npm ci` and `npm run build`.
2. Open `chrome://extensions` or `edge://extensions`, enable **Developer mode**, then select **Load unpacked** and choose `dist/`.
3. Open TimeFence and use **Cấp quyền truy cập** for a preset, or **+** to add a domain. Approve the browser prompt for each site you want to track. Reload the extension after rebuilding.

Use **Theo dõi** to choose a scope:

- **Các site đã bật** applies limits to tabs on authorized sites.
- **Chỉ tab đã chọn** applies limits to the browser tabs you explicitly add. Open a tab on an authorized site, then click **Chọn tab này** in the popup. Open the selected-tab list to see or remove entries. New tabs on the same site are excluded. Closing a selected tab, navigating to another hostname, or revoking its site permission removes it. The mode stays selected after a browser restart and the tab list starts empty.

| Preset | Counts | Limit |
| --- | --- | --- |
| Facebook | Trusted interaction in the foreground, with 90 seconds of grace | 10 minutes of use, then 30 minutes of cooldown |
| YouTube | Visible, advancing foreground video, including muted video | 60 minutes per day, reset at 06:00 local time |

Short visits carry over. Facebook Messages routes and Messenger are exempt. Custom sites can use interaction, video, or tab focus, with session limits, daily limits, or both. The optional intent prompt asks why you are opening a site and discards the answer.

Drag pinned tabs or use Alt+Left/Right to reorder. Unpinning keeps the limit active. Use the all-sites menu to restore a pin or remove a limit. TimeFence warns before blocking and uses an in-page dialog to preserve the open document and its drafts. Sites can still expire a draft independently.

## Privacy

TimeFence asks for domain access only when you enable or add a site. It stores site settings, counters and cooldowns locally. It does not store page titles, URL paths, typed input or intent choices. It makes no telemetry requests and uses no accounts or cloud sync.

## Verify and package

```sh
npm ci
npm run check
npx playwright install chromium
npm run test:browser
(cd dist && zip -r ../timefence.zip .)
```

The browser suite loads the built MV3 extension in a separate profile. It checks the original manifest for permission-free startup and uses a separate manifest with preauthorized fixture domains to exercise live accounting and blocking. The fixture workflow does not approve a real site's browser permission prompt.

The worker owns persistence in `src/worker.ts`. Deterministic budget rules live in `src/engine.ts`, and the page observer lives in `src/content.ts`. See [MIT License](LICENSE).
