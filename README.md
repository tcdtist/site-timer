# Site Timer

Local website time limits for Chrome and Edge. **Pre-alpha:** this scaffold displays a popup and includes a tested activity policy. It does not yet track browsing or enforce limits. No host permissions, accounts or telemetry.

## Development

Use Node 22 and npm. Run `npm install`, then `npm run check`. Open `chrome://extensions` or `edge://extensions`, enable Developer mode and load the unpacked `dist/` folder. After rebuilding, reload the extension. Keep the directory in place. Browser profiles are independent.

`src/` contains the policy, `public/` the MV3 shell and `tests/` deterministic tests. CI builds and tests on pushes and pull requests. MIT licensed.
