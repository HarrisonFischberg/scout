# Scout on the App Store

The current en-US product page files for version 1.5.4 are in
[store/apple](../store/apple/). The [original submission kit](app-store-submission.md)
documents launch decisions from October 2026. Use the versioned store files for updates.

| Field | Value | Source |
| --- | --- | --- |
| App Store name | Scout AI Browser Assistant | [Name](../store/apple/metadata/en-US/name.txt) |
| Subtitle | Automate web tasks in Safari | [Subtitle](../store/apple/metadata/en-US/subtitle.txt) |
| Description, promotional text, keywords and release notes | English (US) | [Public copy](../store/apple/metadata/en-US/) |
| iPhone and iPad | Six dark screenshots per display | [iOS images](../store/apple/screenshots/ios/en-US/) |
| Mac | Seven dark screenshots including Compare tabs | [Mac images](../store/apple/screenshots/mac/en-US/) |
| Home screen | Scout | `APP_DISPLAY_NAME` in the iOS target |
| Mac and Safari extension | Scout AI Assistant | macOS target and [manifest](../src/manifest.json) |

## Reproduce the gallery

Run from the repo root on a Mac with Playwright WebKit and Chromium installed.
WebKit renders the release extension using Glasshouse and the system dark appearance.
The capture tests exercise the popup and worker against local example pages, provider
responses and a synthetic native bridge. The compositor adds original landscape artwork
and captions around the captured panels. The illustrations and captions are separate
from the extension. No personal browsing data or real API credentials are needed.

```sh
npm run build:release
npx playwright test -c impeccable-review/tools/appstore.config.ts
node store/apple/art-source/render.mjs
npm run check:screenshots
npm run build
```

For archived releases, set `SCOUT_IOS_RES` and `SCOUT_MAC_RES` to the extension
directories containing the signed builds’ popup and worker files. In that case
skip both build commands. Use `OUT` to choose another panel directory and
`GALLERY` to render a separate candidate gallery.

The ordered [scene list](../store/apple/art-source/shots.json) controls the headings
and the Mac-only comparison. Review the first three images together at thumbnail
size. Check for truncated controls, especially the approval prompt and the last
coupon result. Keep screenshots showing representative examples, and keep the
provider key requirement visible in the promotional text.
