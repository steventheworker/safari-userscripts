# YouTube ad skipping — implementation and debugging handoff

## Status (2026-11-16)

**The user reports that the current implementation works well in normal use.**
Preserve that working baseline; do not restart the investigation with synthetic
clicks or seek-to-end workarounds.

| Evidence | Result |
| --- | --- |
| Native Skip in Safari, using macOS mouse input | Worked; recorded `isTrusted: true` |
| Direct player skip command on another real Safari ad | Worked without a DOM click, seek, or playback-rate change |
| Continued normal use | User subsequently confirmed it works well |
| Automated regression tests | Cover metadata matching, visibility, retries, replacements, consecutive ads, SPA navigation and cleanup |
| Firefox live-ad validation | Not independently recorded in this session; do not claim it was |
| Every ad format / two consecutive real ads / iOS | Not exhaustively verified |

The implementation targets **desktop YouTube** in Safari and Firefox. The
mobile initializer (`m.youtube.com`) does not currently start this controller.
This is not a network ad blocker: it waits for YouTube to make Skip available.
It depends on a small, undocumented YouTube API and deliberately leaves the
native button alone when it cannot identify a safe command.

## Files and commands

- [`src/socials/youtube/skipAd.ts`](../src/socials/youtube/skipAd.ts): controller
  and the narrowly scoped YouTube adapter.
- [`src/socials/youtube/common.ts`](../src/socials/youtube/common.ts): re-exports
  `createAdObserver`; the previous seeking implementation has been removed.
- [`src/socials/youtube/initDesktop.ts`](../src/socials/youtube/initDesktop.ts):
  starts the controller even when the initial page is not `/watch`, so SPA
  navigation from the homepage works.
- [`scripts/youtube-skip-ad.test.mjs`](../scripts/youtube-skip-ad.test.mjs):
  deterministic Node tests using DOM/timer doubles. These test our code, not
  YouTube's server behavior or a real Firefox media pipeline.
- [`scripts/youtube-ad-diagnostics.js`](../scripts/youtube-ad-diagnostics.js):
  passive, bounded event recorder for the page console or AppleScript.
- [`scripts/safari-eval.applescript`](../scripts/safari-eval.applescript):
  run a local JavaScript file in Safari's current tab, optionally checking its URL.

From the repository root:

```sh
pnpm test:youtube
pnpm build
```

`pnpm build` regenerates `Userscripts/youtube.user.js` and type-checks the
project. The generated directory is ignored by Git. The dev watcher also
rebuilds it, so a temporary edit there is **not** a durable fix. Rebuilding does
not replace code already running in an open tab. Reload only after preserving
any valuable ad diagnostic state. Firefox's loader/userscript cache may also
need refreshing; see the [repository setup](../README.md).

## What works

The native button eventually calls:

```js
player.onAdUxClicked("skip-button", currentLayoutId);
```

We invoke that command directly, **only** while `#movie_player.ad-showing`
contains exactly one visible, enabled native Skip button. No synthetic event
is constructed, and no attempt is made to manufacture `isTrusted`.

The difficult part is selecting the **current** layout rather than an old ad
or another member of an ad pod:

1. Subscribe to the player's `onAdUxUpdate` event. Its array entries associate
   DOM component IDs (`id`) with `content.layoutId`. Actions 1/2 add/update;
   action 3 removes. Match a current button's ancestor ID against this map.
   This is the primary route for mid-rolls absent from the initial response.
2. If the update was missed, read the button's
   `visualElement.getAsJson().trackingParams` and search
   `player.getPlayerResponse().adSlots` for an **exact, unique** matching
   `skipAdButtonViewModel` or `skipButtonRenderer`. Resolve the enclosing
   `adLayoutMetadata.layoutId`. The traversal is bounded and refuses ambiguity.
3. If either API or the matching metadata is unavailable, do nothing. Keep
   native Skip usable; do not guess a layout or try every layout in the response.

**Do not derive a layout ID from `skip-button:2`.** That suffix is a generated
component counter, not an ad-layout identifier. Labels such as “Skip” are also
not a safe identity, especially across languages or consecutive ads.

These player methods, events, and visual-element metadata are undocumented.
Feature detection is essential. They need the **page JavaScript context**;
DOM-only access from an isolated userscript world may not expose them. The
repository's Firefox loader defaults to page injection. If a future manager
configuration changes this, check the execution world before changing the
skipping mechanism.

### Lifecycle and safety invariants

- Re-query the current player/button/media source before acting. Observe the
  player, not a permanently cached `.video-ads` container.
- Check existing state on startup; discover late or replaced players by polling.
- Use one cancellable timer. Coalesce mutation storms to at most one check per
  250 ms; poll at 1 s while idle. Do not use a trailing debounce that is
  continually postponed by progress-bar animation.
- Limit requests to two, at least 1 s apart, for the same button/layout/source.
  A request is not proof of success. Exceptions do not trigger media workarounds.
- Rebind listeners and discard stale state on player replacement/navigation.
  Suspend on `pagehide`, resume on `pageshow` for bfcache, and support disposal.
- Never write `currentTime`, `playbackRate`, or mute state; never fake `ended`.
- Do not act on regular content even if old Skip markup remains in the DOM.

### Important visibility finding

A real Safari ad had:

- Skip button: `pointer-events: auto`, `opacity: 0.5`.
- Several overlay ancestors: `pointer-events: none`.

The button was still natively clickable. An early guard incorrectly rejected
it because of those ancestors. The corrected code checks the **button's
computed** `pointer-events` and `visibility`, which descendants may override.
Ancestor `display: none`, zero opacity, `hidden`, `inert`, and relevant ARIA
states are checked separately. Do not require opacity to equal 1. There is a
regression test for the ancestor override case.

### Known late-injection limitation

During debugging, a controller injected into an **already-paused** ad could
not resolve its layout: the current player response had `adPlacements` but no
`adSlots`, and the initial `onAdUxUpdate` had happened before subscription. It
correctly did nothing. The user later reported the installed version working
well in continued use.

A hot-injected controller is therefore not equivalent to the controller
installed before the ad begins. If this happens again, record the live layout
updates from before the next ad. Do not “fix” missing metadata by hardcoding an
ID, guessing from the button suffix, or restoring seeking. Supporting other
response shapes would need separate live evidence and tests.

## Confirmed investigation findings

The exact Safari player build inspected was
[`ad8d59ae/en_US/base.js`](https://www.youtube.com/s/player/ad8d59ae/player_es6.vflset/en_US/base.js).
Treat this as evidence for that build, not a permanent YouTube contract.

Both modern and older Skip handlers call a helper equivalent to:

```js
function checkSkipInput(event) {
    return event.isTrusted === false ? 0 : 1;
}
```

When it returns zero, the handler calls `onAbnormalityDetected` **instead of**
the normal skip path. This confirmed that another `.click()` or
`dispatchEvent(new MouseEvent(...))` variation would not solve this build's
behavior. A userscript cannot produce trusted DOM input by dispatching events.

The build also logs ad-media seeks, and one progress check classifies media
progress faster than 2.5x wall-clock time as abnormal. A metadata flag controls
whether that path emits `onAbnormalityDetected`. Thus high-rate playback is
not an established safe fallback either. This source inspection does **not**
prove the cause of the previously reported Safari seek/restart behavior.

### Recorded Safari transitions

1. **Native-input baseline:** paused at 6.815 / 23.0335 seconds. macOS input
   produced trusted pointer/mouse/click events. The ad class disappeared about
   31 ms after the click, and main-content `playing` arrived about 86 ms after
   the click (content duration 2108.941 s).
2. **Direct-command experiment:** a different ad paused at 8.930 / 253.981
   seconds. Matching the visible button's metadata to its layout and issuing
   `onAdUxClicked` removed the ad state and resumed content (1466.321 s).
   `emptied` arrived about 33 ms after the request and `playing` about 118 ms.
   No synthetic click or seek was performed.
3. In these traces, the video element and ad container were **reused** while
   `currentSrc` changed. Do not assume every ad transition replaces the node.

The second response contained multiple ad layouts, but that command ended the
break; this is not a recording of separately skipping two consecutive ads.
Consecutive-ad lifecycle behavior is covered by regression tests, not an
exhaustive live-browser matrix. Firefox's reported successful seek-to-end was
part of the original handoff, not independently reproduced here.

### Why the previous implementation was unsafe

The old `common.ts` implementation permanently disabled its click branch with
`&& 0`, always sought near the video's end, never cancelled its poll timeouts,
and cleared a polling boolean on removal mutations without stopping the
existing loop. That allowed overlapping pollers. It also assumed the initial
ad container existed and survived navigation, tested only inline visibility,
and did not recheck ad state before its delayed seek. A stale callback could
therefore seek the main content. Restoring those fallbacks is not a safe fix.

## Resume debugging with Safari + AppleScript

Safari's **Allow JavaScript from Apple Events** was already enabled for this
session (Develop/developer settings). This gave access to the user's real,
logged-in Safari tab, unlike the browser skill's separate remote Chromium
session, which did not reliably reproduce ads. Ask the user to enable the
setting if AppleScript reports permission denied; do not change browser
security settings silently.

### 1. Preserve the ad opportunity

If the user has paused an ad with Skip visible, **do not refresh or seek**.
First confirm which tab is active:

```sh
osascript -e 'tell application "Safari" to get {URL, name} of current tab of front window'
```

Coordinate with the user before switching tabs, clicking, or resuming playback.
If ads cannot be reproduced, ask them to watch normally until one appears and
pause it. Reloads are not guaranteed to produce an ad; a new video sometimes
did. Avoid repeated blind refreshes.

### 2. Install the passive recorder

From the repository root, substitute the exact current URL:

```sh
YT_URL='https://www.youtube.com/watch?v=VIDEO_ID'
osascript scripts/safari-eval.applescript \
  "$PWD/scripts/youtube-ad-diagnostics.js" "$YT_URL"
```

The optional second argument asserts the tab URL before running JavaScript.
This matters when the user is switching tabs. The helper reads the JS file
as UTF-8 and uses Safari's `do JavaScript`; paths are quoted because this
repository lives in an iCloud directory containing spaces.

The same recorder can be pasted into Firefox's **page** console. It never
clicks, seeks, changes media state, or prevents input. It records:

- Stable node IDs for the player, ad container, videos, and Skip buttons.
- All player videos' time/duration, source, seekable/buffered ranges,
  paused/seeking/ended state, readiness, playback rate, and mute state.
- Media lifecycle events and throttled time updates.
- Skip input events with `isTrusted`, plus player `aduxclicked` skip commands
  when that API is available.

Console API:

```js
window.ytAdDiagnostics.inspect();
window.ytAdDiagnostics.mark("describe the next controlled experiment");
JSON.stringify(window.ytAdDiagnostics.events, null, 2);
window.ytAdDiagnostics.stop();
```

Only the last 600 samples/events are retained. Export promptly. Re-running the
recorder replaces the previous recorder; a page reload removes it entirely.
For an AppleScript export without opening Web Inspector:

```sh
printf '%s\n' 'JSON.stringify(window.ytAdDiagnostics.events, null, 2)' \
  > /tmp/youtube-ad-export.js
osascript scripts/safari-eval.applescript \
  /tmp/youtube-ad-export.js "$YT_URL" > /tmp/youtube-ad-trace.json
```

Keep raw session traces, screenshots, tracking metadata, and downloaded player
code local. Put only sanitized findings in this document.

### 3. Establish native behavior before changing the mechanism

If there is a new Skip regression, first test a physical/native click with
recording enabled. This session used `cliclick` (macOS mouse input) and verified
`isTrusted: true`; that is different from executing `.click()` through
AppleScript. A user clicking the button is equally useful.

Never reuse old screen coordinates. Check the current screenshot/button
rectangle, Safari window position, display scaling, and any docked Web
Inspector. macOS input coordinates are not necessarily screenshot pixels.
Keep Safari frontmost only when deliberately performing native input, and
verify the resulting event target to avoid clicking an advertiser link.

If automatic skipping prevents a native baseline, prepare a temporarily
disabled test build **before** obtaining the next ad. Do not reinstate the old
seeker. Source rebuilds do not stop already-running controllers. For an
isolated developer injection, retain the cleanup function returned by
`startAdSkipper()` and dispose it before reinjecting; do not repeatedly inject
the entire YouTube userscript and duplicate all its other listeners.

### 4. Inspect the current player, not an assumed version

Useful read-only page-console checks:

```js
const player = document.querySelector("#movie_player");
const button = player?.querySelector(
  ".ytp-skip-ad-button, .ytp-ad-skip-button, .ytp-ad-skip-button-modern"
);
({
  classes: player?.className,
  skipCommand: typeof player?.onAdUxClicked,
  buttonMetadata: button?.visualElement?.getAsJson?.(),
  responseHasAdSlots: Array.isArray(player?.getPlayerResponse?.()?.adSlots),
  playerScripts: [...document.scripts].map(s => s.src).filter(s => /\/base\.js/.test(s))
});
```

If the response is missing live metadata, attach the `onAdUxUpdate` listener
before the next ad rather than probing random layouts. Keep command attempts
separate from input and media-seek experiments. Compare class/source changes,
`emptied` → `loadstart` → `loadedmetadata` → `playing`, and the absence of
unexpected seeks/restarts. Test a single ad, delayed Skip, a subsequent ad,
SPA navigation, and restoration of ordinary content playback.

For external research, use the project's `ketch` search/scrape CLI. One recent
candidate inspected was [Meowsbot/auto-skip](https://github.com/Meowsbot/auto-skip)
(commit checked: `04ff88c`, 2026-08-01). Its documented synthetic pointer/mouse
sequence does not solve the trust check in the inspected player build. A
repository's claimed YouTube support is not evidence of Safari/Firefox success.
