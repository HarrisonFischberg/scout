<p align="center">
  <img src="docs/screenshots/app-icon.png" width="128" height="128" alt="Scout AI Assistant app icon: a green off-road truck on warm sand">
</p>

# Scout AI Assistant

Your AI assistant in the browser: summarize pages, ask questions, compare tabs, fill forms and find coupons with your own AI key.

Get Scout for Safari on Mac, iPhone and iPad from the [App Store](https://apps.apple.com/app/id6826015732).
You can also install it from the [Chrome Web Store](https://chromewebstore.google.com/detail/scout-ai-assistant/caikkmphilipfklcjilcpilcecelbdap)
or [Firefox Add-ons](https://addons.mozilla.org/firefox/addon/scout-ai-assistant/).

## Screenshots

Scout opens in the Glasshouse look. These follow your system's light
or dark setting, so GitHub shows the one that matches yours.

| Ask about the page | Scout mode | Settings > Look |
| --- | --- | --- |
| <picture><source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/mac-dark-answer.png"><img src="docs/screenshots/mac-light-answer.png" width="260" alt="Scout panel answering a question about a product page, with a price table"></picture> | <picture><source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/mac-dark-scout-mode.png"><img src="docs/screenshots/mac-light-scout-mode.png" width="260" alt="Scout panel with Scout mode on and a task typed in"></picture> | <picture><source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/mac-dark-settings.png"><img src="docs/screenshots/mac-light-settings.png" width="260" alt="Settings showing the looks to choose from"></picture> |

On iPhone and iPad, tap the truck at the edge of a permitted webpage or open
Scout from Safari’s page menu. Drag the truck to either side to reposition it.
The composer stays at the bottom as Safari’s sheet changes height. Page actions appear as pills above **Ask anything…**.
Long answers keep the opening lines visible. Use the down arrow to jump to the latest text. YouTube
videos offer a summary and timestamps. On RunPod’s deployment page, choose
**Find coupons**. The **+** menu also offers a manual coupon search.

| Light | Dark |
| --- | --- |
| <img src="docs/screenshots/iphone-light-new-chat.png" width="200" alt="Scout on iPhone, new chat, light"> <img src="docs/screenshots/iphone-light-answer.png" width="200" alt="Scout on iPhone answering, light"> | <img src="docs/screenshots/iphone-dark-new-chat.png" width="200" alt="Scout on iPhone, new chat, dark"> <img src="docs/screenshots/iphone-dark-answer.png" width="200" alt="Scout on iPhone answering, dark"> |

Scout also opens as a full page in its own tab:

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/mac-dark-full-page.png">
  <img src="docs/screenshots/mac-light-full-page.png" width="800" alt="Scout open as a full page in a browser tab">
</picture>

The screenshots show made-up pages and answers. The iPhone new-chat previews were captured in WebKit. The other images were captured in Chromium
on Linux with the repo's review tooling (`impeccable-review/tools/panel.capture.ts`),
so Inter and Nunito stand in for Apple's system fonts.

## What it does

A Web Extension opened from the Scout truck button in the toolbar (on iPhone
and iPad, from the edge tab or page menu). It uses your own Anthropic or OpenAI API key,
kept in your Keychain on Safari and in the browser's local extension storage
on Chrome and Firefox. There is no Scout server.

- **Chat** about anything. When a question is about the page you are on,
  Scout uses the page; otherwise it answers like any chat window.
- **Summarize** a page, or ask across other open tabs.
- **Scout mode**: a supervised agent that carries out a task on the page for
  you, step by step, under a glowing page with a Stop button. Sending
  a task starts it at once; before anything sensitive (buying, sending, signing in,
  deleting, submitting, downloading) it asks, every time.
- **Workflows** in **+ → Workflows** saves named sequences on this device.
  Use **Create with AI** to turn a description into an editable draft, choose
  a template, or type your own steps. Scheduling is a separate approval.
  **Schedule recurring runs** offers hourly, daily, weekday and weekly
  intervals in local time. The scheduled page and input values are saved on
  this device. Runs require Safari to be running and site access to be granted.
  Scout skips closed pages unless you enable background opening. It skips
  duplicate matches and missed occurrences older than five minutes.
  Use **Turn off schedule** to cancel future runs.
  Write one goal per line and use `{{topic}}` for inputs. Type `/name` and
  press Enter to find a saved workflow. Review the expanded steps and the
  current tab, then choose Run workflow. Each run can last 5, 15, 30 or 60
  minutes, with up to 12 steps. Provider charges apply. All steps in a run
  share the limit under **Settings → Scout spending** ($1 by default).
  Each new task, scheduled run or manual resume starts a fresh allowance.
  Scout estimates the next request before sending it and uses provider
  token counts when available. Actual charges can differ. For models
  without known prices, enter the provider’s rates per million tokens.
  The popup can close while Safari and the tab stay open. Open Workflows on
  another regular web tab to find or stop a run. Approvals expire after two
  minutes. Pause after a step to review progress. A checkpoint remembers
  the step number, time and status. After a pause or worker restart, review
  the page and choose where to start. Re-enter inputs and any context needed
  from earlier steps. Results follow chat history settings. Delete all data
  clears saved workflows. Workflows are unavailable in private tabs.
- **Find coupons** on a cart or checkout page: searches the live web for codes
  posted for that store (coupon sites, creators, the store's own pages), keeps
  each code's page as evidence, adds a few common codes marked as guesses,
  tests every code in your cart one at a time, and leaves the best verified
  discount applied. It never checks out.
- **Settings**: pick the model, effort level and look.

Each tab keeps its own conversation. Scout works in Private Browsing; chats in a
private tab are deleted when the tab closes. Settings > Permissions lists every
permission with its default; all of them are enforced on the device.
Shortcut on Mac: Control-Shift-S opens and closes it.

## Checking answers in Scout 1.6

- **Show on page** appears in a citation card when Scout finds a distinctive
  phrase from the answer exactly once in the shared page. Select it to scroll
  to that text and highlight it for 12 seconds. A match locates the wording.
  Check the surrounding passage for meaning. When a page changes, a phrase
  repeats or the browser cannot highlight it, use the source link. Scout
  keeps the page text for matching in memory only. Reopened history retains
  the source links.
- **Visit tabs and compare** appears when a comparison can read the current
  page but Safari cannot read selected tabs in the background. Scout switches
  to the unread tabs, returns to the original tab and starts the comparison.
  Leave the selected tabs open and unchanged. If the panel closes, reopen
  Scout on the original tab. A partial comparison is never sent.
- If a single web page fails to load, choose **Retry**, **Grant access** for
  that site, or **Answer generally** to continue the chat without adding the
  page or enabling browser tools for the answer. Earlier chat turns still
  provide context. Blocked sites cannot be granted access from this prompt.

## Build from source

To build Scout locally, install the dependencies first.

```sh
npm ci
```

### Safari on Mac (macOS 14 or later)

Needs Xcode.

```sh
scripts/build-mac.sh
```

This builds the extension and the Mac app, signs it (with your Apple
Development certificate if you have one, otherwise ad-hoc) and registers it
with Safari. Then turn on Scout AI Assistant in Safari > Settings > Extensions.
With an ad-hoc build, Safari needs "Allow unsigned extensions" (in its
developer settings) turned on again after each restart.

### Safari on iPhone and iPad (iOS 17 or later)

Needs Xcode and an Apple development team. With the device connected:

```sh
scripts/build-ios.sh
```

It builds, signs and installs the app (`SCOUT_IOS_DEVICE` picks a device when
more than one is connected). Then turn Scout on in Settings > Apps > Safari >
Extensions. You can also open `apple/SafariScout.xcodeproj` and run the
"Scout for Safari (iOS)" scheme.

### Chrome and Firefox

- **Chrome** (120 or later): `npm run build:chrome`, then open
  `chrome://extensions`, turn on Developer mode, choose Load unpacked and pick
  the `dist/chrome` folder.
- **Firefox** (140 or later): `npm run build:firefox`, then open
  `about:debugging`, choose This Firefox > Load Temporary Add-on and pick
  `dist/firefox/manifest.json`.

Each build also makes a store zip at `dist/scout-<browser>-<version>.zip`.

Once it's installed, open Scout, add your Anthropic or OpenAI API key in
Settings, and ask away.

## Dark mode

Scout follows your system's light or dark appearance, the same way Safari does.
There is no separate switch: every look (Glasshouse, Pure Apple, Bento, Pebble,
Cinema and Night Ops) has a light and a dark version, and the panel
changes the moment your system does. The toolbar button swaps to a matching
light or dark icon too. Pick a look in Settings > Look. Glasshouse is the
default everywhere (Mac, iPhone, iPad, Chrome and Firefox).

## Build and test

| Check | Command |
| --- | --- |
| Unit tests | `npm test` |
| Types / lint | `npm run typecheck`, `npm run lint` |
| Extension bundle | `npm run build` |
| Chrome / Firefox store packages | `npm run build:chrome`, `npm run build:firefox` (release; `dist/<browser>/` and `dist/scout-<browser>-<version>.zip`) |
| End-to-end (WebKit) | `PLAYWRIGHT_BROWSERS_PATH=.cache/ms-playwright npx playwright test` |
| Release bundle has no debug code | `npm run check:release` |
| Old name fully removed | `npm run check:rename` |
| App Store screenshot sizes | `npm run check:screenshots` |
| Toolbar icons from `design/icons/` | `node scripts/render-toolbar-icons.mjs` |
| Mac app (signed, registered with Safari) | `scripts/build-mac.sh` |
| iPhone / iPad app (installed on a connected device) | `scripts/build-ios.sh` |

Xcode project: `apple/SafariScout.xcodeproj` (schemes "Scout for Safari (macOS)",
"Scout for Safari (iOS)", `SafariScoutTests`, `SafariScoutUITests`). More detail
in `CLAUDE.md`, `prd.md`, and `docs/`.

## Privacy and contact

There is no Scout server: your questions go from your browser straight to the
AI provider whose key you add. Privacy policy:
https://rarecreatures.app/apps/scout/privacy/

Made by Rare Creatures LLC. Questions or feedback: hello@rarecreatures.app ·
https://rarecreatures.app
