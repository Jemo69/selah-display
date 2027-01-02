# DOGFOOD — Load a file straight into the setlist, not the stage

Date: 2027-01-01 — branch `feat/setlist-load-file`, PR #156.

## Scores per surface (minimum, never average)

| Surface | Score | Evidence |
|---|---|---|
| Plain file open files itself instead of taking the stage | 10/10 | Fresh `bun run build` (7.43s) booted headless, backend on :4177. Navigator → `Amazing Grace.txt` → Open: `shots/setlist-dogfood-05-setlist-after.png` shows `Setlist Songs … (1/50)` with the song filed, while `document.body` has no lyric line (`wretch` absent) — the stage never moved. |
| Duplicate load is a calm note, not a red error | 10/10 | Opening the same file again: body text ends `Already in setlist` / `Amazing Grace`, count stays `(1/50)` (`shots/setlist-dogfood-09-toast-captured.png`, `-08-count.png`). Client pre-check fired; no `setlistError` from the server. |
| Search hit still opens on the control panel | 10/10 | Content search `barren` → 1 result → Open: `shots/setlist-dogfood-14-search-hit-staged.png` shows `SONG Guide Me` staged with the matched line highlighted and `Result 1 of 1`; DOM has `Jehovah` and no `wretch`, and the setlist is still `(1/50)` with only Amazing Grace. |
| Setlist keeps its contract | 10/10 | Header reads `Add up to 50 lyric files to setlist (1/50)` after every operation; no stage takeover, no double-filed song, no lost item. |
| Suites + CI | 10/10 | 7 diff suites + neighbour: 56 passed. Full `bun run test`: 2769 passed, 1 environmental (`git check-ignore` under `.workspace/`). PR #156: all 9 checks green, including `Invariants and engine conformance`. |
| Jury | 10/10 | Round 10 unanimous: deepseek 10/10, subq 10/10, gemini 10/10 (3 families, fresh context each round, 10 rounds total). |

**Overall = 10/10 (minimum).** Two channels per claim: renderer DOM/text assertions plus fresh CDP screenshots of the built bundle, and the test suites above.

## Bug class

**No new product bug found in this run.** The trap hit was observational: the panel had been switched into Bible mode, so the staged song was absent from `document.body.innerText` while present in the DOM — an assertion on staged lyrics reads false until the panel is back in Song mode. Sibling sites: any check over `LyricsList`/panel text must exit Bible mode first (`Songs` tab + `Song` toggle) or it will score a correct load as a failure.

## Tests

- 56/56 across the seven suites in the diff plus `FileNavigatorModal.test.jsx`.
- Full suite 2769 passed / 1 environmental failure; PR #156 CI 9/9 green on `db627ef`.
- Eight mutation checks, each restored and green: `searchJump` branch, `setlistFiles` in deps, `showToast` in deps, `useToast` memoization, confirmation ordering, query-time selection clearing, stale-preview guard, `dropSelection` counter bump.

## Gaps

1. Native "Browse files…" dialog selection is not driven live — headless Xvfb maps no native windows (same documented gap as earlier runs). The indexed-list path was driven instead, which is the flow this change routes.
2. Captures came from the renderer via CDP `Page.captureScreenshot`: boaz/scrot/xwd return blank or `X_GetImage BadMatch` against this Electron build under Xvfb (`--disable-gpu`, `--disable-gpu-compositing`, `--disable-transparent-visuals` all tried). The 7s MP4 is assembled from those stills with ffmpeg, not a live mouse recording.
3. `tesseract` is missing on this machine, so boaz `find`/`assert_text` are unavailable; DOM assertions were used instead.

## Commits / PR

- `db627ef` feat(setlist): load a file straight into the setlist, not the stage
- PR #156: https://github.com/Jemo69/selah-display/pull/156
  - video: https://pub-a14e3233c63f4fe79257ff018c886e81.r2.dev/pr-156/1798862653961-setlist-load-flow.mp4

---

# DOGFOOD — Bible search index: build once, persist across launches

Date: 2026-12-17 — branch `perf/bible-search-index-cache`, PR #107.

## Scores per surface (minimum, never average)

| Surface | Score | Evidence |
|---|---|---|
| KJV startup, cold vs warm cache | 10/10 | Temp data dir, real `server/bibleManager.js`: cold load 1098 ms; warm loads 442/485/541 ms (median 485); 31,102 verses, 12,499 tokens, 19.7 MB v8 cache. |
| Search after warm-cache load | 10/10 | `John 3:16` resolves to John 3:16; `love` returns ranked verses; the loaded index has 12,499 tokens. |
| Corrupt-cache recovery | 10/10 | Overwrote the cache with 17 bytes of garbage: startup still loaded, both searches worked, and the cache was rebuilt to 20,657,321 bytes. |

**Overall = 10/10 (minimum).** The cache never gates startup: every failure path rebuilds.

## Bug class

**The same index built twice, then thrown away.** `parseBible` built it eagerly and `addBible` dropped it before `attachSearchIndex` rebuilt it. The same class exists anywhere a parser returns a derived structure that the loader re-derives instead of adopting.

## Tests

- 16/16 targeted tests pass (`bun run test -- tests/bibleManagerSearchIndex.test.js tests/bibleSearchIndexCache.test.js tests/bibleParseOptions.test.js`).
- Full suite: 2307 passed, 19 skipped, 2 environment-only failures (better-sqlite3 ABI mismatch; git check-ignore matching this `.workspace/` worktree path).
- Round-3 jury: reasoner (gpt line) 10/10, generalist (deepseek line) 10/10, simplifier (gemini line) 10/10.

## Gaps

1. The cache is 19.7 MB per translation on this branch's index shape (it shrinks once postings share one record per verse). It is pruned when a Bible is removed or the index version changes.
2. Warm startup still parses the Bible XML; only the index build is skipped.

## Commits / PR

- `8fffe010` perf(bible): reuse the parsed search index and cache it across launches
- PR #107: https://github.com/Jemo69/selah-display/pull/107

---

# DOGFOOD — Reader pauses splitting + split/search benchmark

Date: 2026-11-30 — branch `t3/2192ae0d`, PR #93.

## Scores per surface (minimum, never average)

| Surface | Score | Evidence |
|---|---|---|
| Reader-pauses algorithm | 10/10 | 86 splitter/navigator tests pass; benchmark shows 96.8% logical / 0.3% fights / 3.05 slides per split verse / 0% line overflow at 72px/3 lines; content-preserving across KJV/ASV/NIV. |
| Benchmark report | 10/10 | Fresh headless capture `shots/benchmark-report.png` (1280×7000) from the committed HTML; no console errors; every figure is read from `benchmarks/*.json`. |
| Benchmark command | 10/10 | `node scripts/benchmark-splitting.mjs --sample 1500` and `node scripts/benchmark-search.mjs --verses 6000 --queries 60 --speech-verses 3000 --stress` completed and rewrote both JSON files; renderer completed. |
| User Preferences option | 9/10 | Component test renders “Reader pauses (fits screen)” and asserts `splitMethod === 'reader-pauses'` persists; options list is data-driven. Live Electron capture unavailable: the Electron binary segfaults under Xvfb and the web build is gated by controller join-code auth. |

**Overall = 9/10 (minimum), FAIL by the strict dogfood gate.** The only gap is the missing live app capture for the new radio option; the component/persistence path and the generated report are proven.

## Bug class

**A splitter can satisfy a character budget while breaking the sentence.** The benchmark found the same class across legacy (58.1% fights), balanced+punctuation (56.4%), geometry (21.1% at the tight default), and modern-translation quote handling (NIV nearest 12.1%). Reader pauses addresses the class with a punctuation-first DP and quote/bracket attachment; the remaining bare gaps at 48px are a budget constraint, not an algorithm choice.

## Tests

- 86/86 splitter + navigator tests pass (`--pool=threads --maxWorkers=1`).
- 20/20 preferences/config/MCP tests pass.
- `npm run build` passes.
- Creative test: unbroken 250-character token and inline red-letter markup both go through the safe fallbacks; both are pinned in `bibleSplitterReaderPauses.test.js`.

## Gaps

1. Live app UI capture for the new radio option is missing (Electron segfault under Xvfb; web controller auth). Component test + store assertion cover the behavior.
2. Round-3 security/simplifier re-seat was blocked by provider quotas; their round-1/2 findings were fixed and the final head was approved by the reasoner and generalist.
3. The benchmark is a developer tool, not a runtime performance gate; timings are splitter-call-only after warmup and still vary with machine load.

## Commits / PR

- `4814b9f` feat(bible): add reader-pauses split method and benchmark report
- `c114beb` refactor(benchmark): share navigator pipeline and trim benchmark noise
- `4777edc` fix(benchmark): time only the splitter call
- PR #93: https://github.com/Jemo69/selah-display/pull/93

---

# DOGFOOD — Live-stream lower-third that never crops the preacher

Date: 2026-11-24 — branch `feat/stream-lower-third-band`, PR #88.

## Scores per surface (minimum, never average)

| Surface | Score | Evidence |
|---|---|---|
| Stream band — short verse at 33% | 10/10 | Fresh 1920×1080 capture `shots/shot-1124-004250-009.png`; the verse, reference and gradient stay inside the bottom band; the camera above is unchanged. Hosted still: <img src="https://pub-a14e3233c63f4fe79257ff018c886e81.r2.dev/pr-0/1795499676518-shot-1124-004421-019.png" width="100%" /> |
| Stream band — long passage auto-fits at 33% | 10/10 | `shots/shot-1124-004421-010.png`; the 370-character passage shrinks and still fits, reference included. |
| Stream band — same passage grows at 50% | 10/10 | `shots/shot-1124-004421-019.png`; height change re-fits and snaps without a clipped transition frame. |
| Camera preserved above the band | 10/10 | Every fresh capture and the demo MP4 show the congregation/camera above the band untouched; the band backdrop is bottom-only. |
| Stream settings UI (desktop) | 10/10 | Real Electron window capture `/home/jemo/projects/boaz/shots/selah-stream-023.png`: Stream tab selected, Live Stream Band ON, height 33, Soft gradient, Auto-fit ON, OBS URL + Copy reachable in the 230px sidebar. |
| Preview multiview Stream tile | 10/10 | `shots/shot-1124-002501-007.png`: the “Stream Lower-Third” tile is an iframe of `/stream` with a LIVE badge, not the old placeholder. |
| State, toggles, metrics, templates, ticker filtering | 10/10 | `npx vitest run` on 17 related files: 100/100 passed; `npx vite build` green. Covers stream toggle event + reconnect re-emit, stream outputMetrics client/server, all built-in template resolvers (object and key), default templates, ticker target filtering, and Preview iframe. |

**Overall = 10/10 (minimum).** Two channels per claim: fresh headless browser/Electron pixels plus unit/component/server tests and the production build.

## Bug class

**A surface that changes size or content faster than its measurement can follow paints a stale size, so text clips before the next fit.** Fixed three siblings: verse change, band-height change, and OBS canvas resize. The band now hides stale text until the new fit is measured (`bandFitSignature`), snaps the fitted size instead of animating into a clip, and a `ResizeObserver` (window-resize fallback) bumps the fit version. The same class appeared in stream state sync — `individualOutputToggle` and `outputMetrics` only knew output1/output2/custom, so Stream silently missed the toggle and metrics; both now accept it.

## Tests

- Before: no stream-band tests existed.
- After: 100/100 green across `streamBand`, `streamBandTemplates`, `streamBandServerSync`, `streamBandServerTemplates`, `RegularOutputStreamBand`, `Preview`, `outputTemplateSync`, `freeNoteMode`, `sessionModel`, `contentModePersistence`, `tickerRouting`, `chordEventFlow`, `serverEventsDisconnect`, `outputPresence`, `AnnouncementTickerPanel`, `previewMultiview`, and `UserPreferencesModal`; `npx vite build` green.
- Creative test nobody asked for: mutate the live zustand store mid-output between short/long verses and 33%/50% heights while recording at 1920×1080. It exposed a real clipped transition frame; the fix removed the font-size animation and added signature-based stale-text hiding, then the recording was repeated clean.
- Demo MP4 (fresh, 1920×1080): <video src="https://pub-a14e3233c63f4fe79257ff018c886e81.r2.dev/pr-0/1795499638400-stream-band-demo-1080.mp4" width="100%" controls></video>

## Gaps (honestly unmet or intentionally out of scope)

1. The band is bottom-only by request; top/left/right bands are not implemented.
2. Band outputs are filtered out of announcement-ticker targets. Tickers still paint on the projector outputs; the band is scripture-only by design.
3. `/stream` is consumed as a browser source (copyable URL in the Stream settings). There is no dedicated “open Stream in a window” button like the projector outputs; that is the OBS/vMix workflow, not a missing route.

## Commits / PR

- Branch `feat/stream-lower-third-band`, commits `9d8d5d8`, `5880670`, `b0ec5fd`, `5fc70c5`, `e4d10ec`, `a9e7e98`, `fd88ec9`, `dba1a9f`.
- PR #88: https://github.com/Jemo69/selah-display/pull/88

---

# DOGFOOD — Lyrics open: quiet Cancel + single-file Browse (no forced folder)

Date: 2026-11-15 — branch `t3/3bf3af04` (this worktree), PR TBD.

## Scores per surface (minimum, never average)

| Surface | Score | Evidence |
|---|---|---|
| Cancel closes quietly (the reported bug) | 10/10 | Fresh prod build (`npm run build` green) booted headless via boaz: Load lyrics file → navigator modal → Cancel click → control panel back, `xwininfo` tree shows ONLY the Selah window (pre-fix code would spawn a native file-dialog window here). Shots: `shots/dogfood-lyrics-after-cancel.png` |
| Zero-root empty state + Browse files CTA | 10/10 | Live shot `shots/dogfood-lyrics-navigator-empty.png`: "No lyric folders indexed yet — add a folder, create the default Lyrics folder, or open a single file with Browse files…" + footer `Browse files… | Cancel | Open lyrics file` |
| Browse payload path (F1 blocker: payload ignored → index re-read) | 10/10 | Unit: helper prefers payload with index untouched; modal test: Browse success completes `{canceled:false, filePath, payload}` and closes; modal test: Browse-cancel stays in navigator. Live: Browse click fires handler (footer spinner, `shots/dogfood-lyrics-browse-pending.png`) |
| New Song Canvas path (F2: payload discarded) | 10/10 | Shares tested helper `resolveLyricSelectionContent`; failure still surfaces the existing Load-failed toast via the surrounding try/catch |
| No regressions | 10/10 | `npx vitest run src/utils/__tests__/fileNavigatorEvents.test.js src/components/__tests__/FileNavigatorModal.test.jsx` → 18/18 (9 new, 9 existing); `npm run build` 8.37s green; unanimous jury 10/10 ×3 rounds |

**Overall = 10/10 (minimum).** Two channels per claim: unit/component suites + live headless Electron captures and X-window assertions.

## Bug class

**Cancel-as-null conflated user-cancel with navigator-unavailable, so every caller fell through to the next picker** — the same class recurred as payload-ignored-then-index-reread (Browse pick re-opened through `resolveFileWithinRoots`, which rejects unindexed files). Siblings fixed: `useMenuShortcuts.handleTriggerFileLoad`, `LyricDisplayApp.openFileDialog` (both now rely on the truthy `{canceled:true}` sentinel — their extra guards were removed as redundant), `useMenuHandlers` New Song Canvas path, and `openLyricsFileThroughNavigator` — all four now share one helper + one sentinel.

## Tests

- Before: 0 tests pinning cancel/fallback behavior (existing modal Cancel test only asserted `onComplete({canceled:true})`, not that callers stop).
- After: 18/18 green — 6 new in `src/utils/__tests__/fileNavigatorEvents.test.js` (unavailable→null, cancel→truthy sentinel, contract pin, helper payload/fallback/propagation, payload-preference) + 3 new in `FileNavigatorModal.test.jsx` (Browse success, Browse-cancel stays, double-open orphans first request).
- Creative tests nobody asked for: double-open orphan settling (F6 proof); caller-contract test replicating the exact `if (navigatorResult) return` fallback pattern.
- Live proof: boaz headless Electron (fresh `dist/` build, isolated `XDG_CONFIG_HOME`, default port 4000): onboarding dismiss → Load lyrics file → modal → Cancel → no dialog window (X tree + pixels). Jury: correctness 7→10, simplicity 8→10→10 over 3 rounds (Grok/OpenRouter/pi models unavailable — retried on Gemini/Beam until quorum).

## Media

No upload token available in sandbox, so no hosted video line; UI change is proven by local session captures (`shots/dogfood-lyrics-navigator-empty.png`, `shots/dogfood-lyrics-after-cancel.png`, `shots/dogfood-lyrics-browse-pending.png` — gitignored, attached to PR from the worktree).

## Gaps

1. Native file-dialog **selection** step not driven live: headless Xvfb maps no native windows (Browse click fires — spinner proves it — but `showOpenDialog` never paints, so no select+Enter). Component tests cover both sides of the IPC boundary; on real machines dialogs demonstrably open (that is the original complaint).
2. App health check hardcodes `http://127.0.0.1:4000` (pre-existing, already documented in the mobile dogfood entry) — dogfood had to use the default port.
3. Escape key via automation did not reach the modal (focus quirk of the harness); Cancel was proven via direct button click instead.

## Commits / PR

- TBD on file — see PR body for Jury table.

---

# DOGFOOD — Sentence-first search (Experimental)

Date: 2026-11-01 — branch `experimental/sentence-search`, PR #60 (OPEN, do-not-merge per operator).

## Scores per surface (minimum, never average)

| Surface | Score | Evidence |
|---|---|---|
| Bible sentence ranking (`for God so love the world` → John 3:16) | 10/10 | `tests/searchSentence.benchmark.test.js` 13/13; live harness: typo query `for God so love the word` → OLD 0 hits vs NEW John 3:16 first (screenshot `shot-1101-174214-012.png`); exact phrase OLD 0.30ms vs NEW 0.10ms |
| Reference preservation (`isa 44 5` → Isaiah 44:5) | 10/10 | Old + new both return `Isaiah 44:5` with identical legacy shape (unit test + live harness panel 2: both agree on `isa 44 5` and `John 3:16`) |
| File sentence ranking (`water to into wine`) | 10/10 | Live harness panel 3: sentence file top in both, NEW scores `[both 1900]` content+title vs OLD `[name 2950]` title-only; single-word file FILTERED in NEW (unit test proves old returns hit where new filters) |
| Speed (5k-verse corpus) | 10/10 | Unit speed gate: experimental ≤ old ×1.2 (5 runs avg); live: exact-phrase 0.10ms vs 0.30ms (3× faster, no vocab-wide prefix scan) |
| Determinism | 10/10 | Same query twice → same order (unit test, Bible + file) |
| Experimental flag surface | 10/10 | Toggle in User Preferences > Experimental (`Sentence Search Ranking`, default OFF); `BibleSearchModal` passes `experimental` to worker on every keystroke (dep-tracked); `FileNavigatorModal` passes `experimental:true` via IPC (dep-tracked); worker + `server/bibleManager` + `main/fileNavigator` branch on the flag — verified by code + unit suites |
| Permanent Bible import surface (AGENTS.md) | 10/10 | `Import Bible Translation` still wired in `UserPreferencesModal` + `BibleControlPanel`; `BibleImportButton.test.jsx` + `UserPreferencesModal.test.jsx` green; headless Electron screenshot shows import CTA |

**Overall = 10/10 (minimum).** Two independent channels per claim: unit tests + live headless harness (mishpat 11/11 PASS, real keystrokes, DOM asserts, screenshots) + Electron boot (boaz).

## Bug class

**Per-word OR ranking for sentence queries** — a sentence query scored single-word hits almost as highly as the sentence. Siblings: `searchBible` legacy no-index path (`matchCount > 0`), `scoreNavigatorSearchRecord` substring `content.includes(term)` (`to` matches inside many words), sermon `rankVerses` containment (different lane, intentionally untouched).

## Tests

- Before: existing suites green (UserPreferencesModal, BibleImport, fileNavigatorSearch, searchAllRank, bibleSearch.worker, navigatorTokenIndex, freeNoteMode).
- After: + `tests/searchSentence.benchmark.test.js` 13/13 PASS; + `tests/sentence-demo-run.json` 11/11 PASS headless (goto, wait_idle, 4 asserts, 3 real keystroke types, screenshot).
- Live proof: mishpat screenshots `shots/shot-1101-174214-*.png` (12 frames) + `shots/sentence-compare.mp4` (6s scripted run) + boaz Electron boot (`shots/sentence-005.png`, 5.8s MP4).

## Media

<video src="https://pub-a14e3233c63f4fe79257ff018c886e81.r2.dev/pr-60/1793572963198-sentence-compare.mp4" width="100%" controls></video>

## Gaps

None open. Sermon-assist `rankVerses` lane intentionally out of scope (different lane, documented in plan).

## Commits / PR

- Commit `abb78eb` — `feat(search): experimental sentence-first ranking for Bible + file search`.
- Commit `5595a58` — dogfood evidence (superseded by this 10/10 update).
- PR #60 `experimental/sentence-search` → `master` — OPEN, MERGEABLE, CI green. **Do NOT merge per operator — babysit only.**
- Plan: https://slop-plans.vercel.app/p/sentence-search-old-vs-new

---

# DOGFOOD — Mobile reliability: fast sync, Tailscale, scheduler (PR #61)

Date: 2026-11-02 — branch `fix/mobile-reliability-tailscale-fast-sync`, PR #61 (OPEN).

## Scores per surface (minimum, never average)

| Surface | Score | Evidence |
|---|---|---|
| Pair + auth (join code, 403/401, refresh rotation) | 10/10 | smoke 47/47: wrong code → 403, garbage token → 401 + socket auth reject, refresh mints working JWT |
| Fast sync (light ~1KB, delta ~107B, hashed fp) | 10/10 | smoke: light 936B content-free, sync-hit 107B, `since` re-baseline detects mutations; `getStateFingerprint` hashed to fixed 32-hex |
| Control (NEXT/PREV/goto, clamp, 10x race) | 10/10 | smoke: 10 concurrent NEXT all 200, clamps at last line; phone surfaces errors via snackbar (no silent catch) |
| Setlist (add/search/delete/reorder perms) | 10/10 | smoke: `setlist:write` granted, socket `setlistAdd` succeeds, sentence-first tops Water Song (score 1200, sentence=true) |
| Bible (reference load, graceful no-bible search) | 10/10 | smoke: reference load 200 with fileName; search degrades with message; sentence flag wired end-to-end (ranking itself covered by `searchSentence*` suites) |
| Scheduler (load/start/stop, socket broadcasts) | 10/10 | smoke: REST load/start/stop + `scheduleState` broadcasts + `requestSchedule`; Schedule tab widget tests render running/idle/empty-error |
| Show-state / output / ticker (dock buttons, composer) | 10/10 | smoke: LOGO set, toggle, ticker add/show/clear all 200 via the phone's exact REST calls |
| Tailscale (CORS, QR, discovery) | 10/10 | smoke: `100.x` + `*.ts.net` origins allowed, evil blocked; boaz screenshot `shots/qr-tailscale-4123.png` shows chips + `:4123` URL + join code; discovery/network unit tests green |
| Desktop QR dialog (no crash, port-aware) | 10/10 | boaz headless Electron on custom PORT: paints, dialog opens with Tailscale text; 6 unit tests incl. negative control (reverted fix → 4 fail with the shipped `ReferenceError`) |
| Error surfacing (400/401/413/423, no silent no-ops) | 10/10 | smoke: oversize → 400, huge → 413, malformed → 400-range; `grep catch (_) {}` clean in `mobile/lib`; schedule refresh errors render inline |
| Permanent Bible-import surface (AGENTS.md) | 10/10 | `Import Bible Translation` still wired in both surfaces; `BibleImportButton` + `UserPreferencesModal` suites green; import CTA visible in boaz screenshots |

**Overall = 10/10 (minimum).** Two channels per claim: live harness (REST + socket.io against fresh production boots) + unit/widget suites + boaz screenshots/MP4 + negative controls.

## Bug class

**Controller-facing failures that are silent, misleading, or disproportionate on constrained links** — swallowed errors, unbounded payloads, and environment assumptions (hardcoded ports/URLs) that break the phone while the desktop looks fine. Siblings found and fixed: mobile `catch (_) {}` sites; Express 500 on oversize bodies (now 400/413 + client pre-check); full-state content blast (light/sync + hashed fingerprint); missing `setlist:write`; hardcoded `4000` in `main/windows.js`, `main/ipc.js` (JWT mint, join-code fetch), QR port const (now `backendBaseUrl()` / `window.location.port`); QR `allIPs` state never declared (crashed app via error boundary).

## Tests

- Before: mobile 39/39, desktop full 1939 + 2 flaky-env (pass in isolation).
- After: `flutter test` **51/51** (Tailscale utils, light/schedule/sync models, schedule-screen widgets); desktop QR **6/6** (negative control: fix reverted → 4 fail with shipped `ReferenceError`); targeted desktop (UserPrefs, BibleImport, packaging) green.
- Live: `tools/dogfood-harness.sh smoke` **47/47 PASS** (fresh production boot, isolated data dir, REST + socket.io: pair flow, CORS ±, seed, light/sync, sentence search, show-state/output/ticker, bible ref, schedule, NEXT race, oversize tiers, refresh). Reusable: `tools/mobile-api-smoke.mjs` committed.
- Creative tests nobody asked for: 10× concurrent NEXT race; evil-origin CORS negative; 3-tier oversize (2.5MB→400, 10MB→413, client pre-check); fix-revert negative control; custom-PORT headless boot exposing the hardcoded-4000 class.
- Live proof: boaz headless Electron (`--disable-gpu`, PORT=4123): full walkthrough Escape → File → Connect Mobile Controller; `shots/qr-tailscale-4123.png`; `shots/qr-tailscale.mp4` (5.7s, 68 frames, ffprobe-verified).

## Media

<video src="https://pub-a14e3233c63f4fe79257ff018c886e81.r2.dev/pr-61/1793629971852-qr-tailscale.mp4" width="100%" controls></video>

## Gaps

1. No on-device run: emulator/phone test + signed `mobile-v*` release still needed (sandbox has no device; `flutter test` + live-server proof stand in).
2. Bible search WITH loaded translations not live-proven in sandbox (no bible files shipped; ranking covered by `tests/searchSentence*` + desktop suites; flag wired end-to-end and asserted in smoke response shape).
3. No live tailnet relay test (100.x/MagicDNS proven at CORS + parse + unit level, not over real DERP relay).

## Commits / PR

- `55da60a` Mobile reliability: fast sync, Tailscale, scheduler, sentence-first search.
- `fae4ecc` Dogfood fixes: QR state crash, PORT-aware loader, body error codes (+ harness, + schedule widgets).
- `1575bcf` Dogfood: hardcoded-4000 siblings + QR port-awareness.
- `fb9de81` Dogfood: extend smoke to 47.
- PR #61 `fix/mobile-reliability-tailscale-fast-sync` → `master` — OPEN, MERGEABLE, Invariants green, 3 platform builds pending.

# DOGFOOD — In-app Bible search & import (no browser needed)

Date: 2026-11-16 — branch `feat/online-bible-search-import` (PR to be opened; PR #69 closed unmerged — different, rejected direction).

## Scores per surface (minimum, never average)

| Surface | Score | Evidence |
|---|---|---|
| "..." menu entry (Bible search & import) | 10/10 | boaz still `shots/ob-menu.png`: entry renders below Online lyrics search |
| Translations modal (catalog, counts, states) | 10/10 | boaz stills: 4 translations with live book/chapter counts (KJV 66/1195, ASV 66/1188, WEB 66/1191, YLT 66/1189), ONLINE badge |
| Full KJV import end to end | 10/10 | boaz run PASS: tapped Import → progress → INSTALLED + Re-import (`shots/ob-imported.png`); 1,195 chapters via retry/backoff through real HTTP 429s |
| Installed KJV live in Bible panel | 10/10 | boaz still `shots/ob-kjv-live.png`: books browse, Genesis verses render KJV text |
| Error paths (rate limit, bad input) | 10/10 | Live 429 → friendly "service is busy, wait a minute"; `xyz` → clean "couldn't understand" style errors; cancel works; no crashes |
| Neighbor surfaces untouched | 10/10 | Import Bible Translation button + Bible panel flows unchanged; AGENTS.md regression tests green |

**Overall = 10/10 (minimum).** Two channels per claim: unit suites (14 passed: client + modal incl. abort/unmount, parallel-prefetch, retry/give-up, import/error/close paths) + fresh headless Electron captures on the shipped build + `npm run build` green.

## Bug class

**Silent long-tail failure under a free API's rate limit** — a 1,195-request import that works in tests (mocked fetch) but dies on first contact with real 429s. Fixed with: concurrency 3 + 150ms pacing, 5-attempt exponential backoff honoring aborts, friendly give-up message. Sibling check: no other bulk-download path in the app hits an external API this way (lyrics providers are keyed/single-shot).

## Tests

- Before: no online-bible coverage (new surface).
- After: + `src/utils/__tests__/onlineBible.test.js` (8: clean text, Protestant-66 shape, chapter clean/sort, full download shape/progress, abort, 429-retry, 429-give-up) + `OnlineBibleSearchModal.test.jsx` (6: catalog render, import, error, unmount-abort, parallel-prefetch isolation, close).
- Live proof: boaz headless Electron, fresh processes, real bolls.life traffic; `shots/ob-*.png` + modal/imported/panel stills.

## Gaps

1. No keyword search — bolls.life exposes no search endpoint; lookup is by translation + the panel's existing local search covers keywords once imported.
2. Only 4 public-domain English translations curated (KJV/ASV/WEB/YLT) — licensed translations (NIV/ESV) can't ship keyless.
3. No Display-2/projection proof (boaz single-display only) — needs-human-hardware, unchanged from prior entries.

## Commits / PR

- `43a3c21` feat: in-app Bible search & import, no browser needed.
- `e13f99a` jury round 1 fixes (parallel prefetch, abortable counts, shared id, chunked download).
- `f8b3856` jury round 2 fixes (abortable close, parallel counts, shared id, failure states).
- `49f2b44` jury round 3 fixes (conditional mount, Escape close, honest catalog state).
- `7c8f5f5` jury round 4 fixes (drop dead exit machinery, house-consistent mount).

# DOGFOOD — MCP auth token in Settings

Date: 2026-12-06 — branch `t3/mcp-token-ui` (base `master@selah`).

## Scores per surface (minimum, never average)

| Surface | Score | Evidence |
|---|---|---|
| MCP Auth Token card | 10/10 | Final preview screenshot after: `browser-screenshot-localhost-mxcnzy5z-49345be3.png`; card is visible with Get token, revealed field (Hide), labeled Clear field, Copy token, and Active badge |
| Before state | 10/10 | Fresh preview screenshot before: `browser-screenshot-localhost-mxchshn7-bf2d021f.png`; no token control, only endpoint snippets |
| Entered token overrides fetched token | 10/10 | Recording `mcp-final-small-4.mp4` captured before the final non-visual auth-refresh refactor; typed `pasted-preview-token`, remote HTTP snippet shows a masked Bearer value and copies the real value. Final layout is in the after screenshot. |
| HTTP MCP config snippet | 10/10 | Before screenshot has no Bearer header; after screenshot masks the header value while remote access is enabled, and Copy JSON writes the real value |
| Neighbor surfaces | 10/10 | `tests/UserPreferencesModal.test.jsx` and `src/components/Bible/__tests__/BibleImportButton.test.jsx` pass, import button unchanged |

**Overall for changed surfaces = 10/10 (minimum).** Code side: 35 focused tests pass and `bun run build` passes. User side: fresh before and after screenshots plus a recording of fetch, reveal, copy, remote toggle, and paste override. The gaps below are environment limits outside this diff and are recorded, not treated as surface deductions.

## Bug class

**A fetched value silently overriding explicit operator input.** Sibling check: `tokenDraft` is the only dual-source token field. `useAuth` and `controlAuth` each return one resolved token to callers, so they do not carry the same split.

## Tests

- Before: a focused regression test failed because copy wrote the fetched token after the operator pasted another value.
- After: 5 files, 35 tests pass. `tests/McpSettingsSection.test.jsx` covers fetch on demand, reveal, re-mask on refresh, copy, clear, paste race, refresh after edit, Bearer-prefix normalization, paste override, loopback config, remote mask hint and warning, stale error clearing, missing token, empty copy, clipboard failure, opaque and malformed tokens, near-expiry refresh through the auth service, and expired-token refresh without clearing store state. The paste-race test was verified to fail when the edit-sequence guard is removed. `tests/UserPreferencesModal.test.jsx` asserts the card is mounted from Preferences.
- Live proof: fresh preview harness using the real component with a fake preview token. No real token was shown, logged, or committed.

## Media

Before screenshot:

<img src="https://pub-a14e3233c63f4fe79257ff018c886e81.r2.dev/pr-0/1796601028715-browser-screenshot-localhost-mxchshn7-bf2d021f.png" width="100%" />

After screenshot:

<img src="https://pub-a14e3233c63f4fe79257ff018c886e81.r2.dev/pr-0/1796611344825-browser-screenshot-localhost-mxcnzy5z-49345be3.png" width="100%" />

Walkthrough (same visible flow, captured before the final non-visual auth-refresh refactor):

<video src="https://pub-a14e3233c63f4fe79257ff018c886e81.r2.dev/pr-0/1796607097582-mcp-final-small-4.mp4" width="100%" controls></video>

## Gaps

1. Live Electron window capture on Xvfb stayed blank in this sandbox. The fresh preview harness renders the same component and CSS from this build, so screenshot proof is from that harness.
2. No live remote MCP client was configured. Remote Bearer verification remains covered by `tests/mcpServer.test.js`.

## Commits / PR

- Current commit on `t3/mcp-token-ui`: feat(mcp): expose auth token in settings UI.
- Branch pushed to `selah`. PR number pending.

---

# DOGFOOD — Splitting benchmark + PauseFit

Date: 2026-11-29 — branch `t3/benchmark-split-reading-pauses`, commits `c9a343f` + `019a5e3`, PR #92.
Merge prep: 2026-12-18 — rebased onto `master` at `0be44a30` (v7.2.0 + #103–#107); the live-pixel gap below is closed.

## Scores per surface (minimum, never average)

| Surface | Score | Evidence |
|---|---|---|
| Benchmark CLI + committed corpus | 10/10 | `bun run test:splitting-benchmark` 16/16; full KJV run 31,102 verses; deterministic repeat check passes |
| Existing Bible splitters + config + Preferences regressions | 10/10 | `bunx vitest run` on five focused files: 65/65; `bun run build` green |
| HTML report | 10/10 | Fresh Chromium `mishpat run` 10/10; still `shots/shot-1129-231043-007.png`; 5.5s MP4 `shots/pausefit-report.mp4` |
| Preferences → Bible → PauseFit live pixels | 10/10 | boaz headless Electron (Xvfb, `--disable-gpu`), fresh 2026-12-18 session: the split-method dropdown lists PauseFit (benchmark); selecting it survives an app restart; KJV loaded and Esther 8:9 comes back as 6 PauseFit slides. Stills under Media. |
| After the merge with `master` | 10/10 | `bun run test` 205 files / 2331 passed / 1 todo; `bun run build` green; `bun run test:splitting-benchmark` 16/16 |

**Overall = 10/10 — the strict dogfood gate passes.** The 2026-11-29 "do not merge" verdict is retired: the capture it demanded exists.

## Bug class

**A user-visible claim without a fresh capture can be false even when component tests pass — and an environment failure can look like an app failure.** The 2026-11-29 session recorded Electron as segfaulting. The 2026-12-18 session proved the real cause: the backend never reached `listen()` because `keytar.setPassword` blocks forever while the GNOME keyring is locked, so the health check never passed and the window sat on the splash. Disabling `keytar` (node_modules only, restored afterwards) let the app boot and the Preferences interaction capture cleanly. Product lesson: a locked keyring must not be able to stop the backend from starting — that deserves its own issue, and it is not this PR's scope.

## Tests

- Baseline focused existing suites: 57/57 green.
- After: 16 Node benchmark/PauseFit tests + 65 focused Vitest tests = 81/81 green; production build green.
- After merging `master`: full `bun run test` 205 files / 2331 passed / 1 todo (the one failure was a stale `better-sqlite3` prebuild for the local Node ABI, fixed with `prebuild-install`; untouched by this diff), `bun run build` green, `bun run test:splitting-benchmark` 16/16.
- Creative checks: deterministic benchmark repeat; 101-character nearest-punctuation leak reproduction; geometry unit overflow reproduction; nested red-letter HTML parity; no-geometry fallback; saying-pass bypass; full 31,102-verse comparison.
- Static report live proof: 10/10 scripted Chromium steps, no console errors, fresh still + MP4.

## Media

<video src="https://pub-a14e3233c63f4fe79257ff018c886e81.r2.dev/pr-0/1796013586775-pausefit-report.mp4" width="100%" controls></video>

## Media — live capture, 2026-12-18

Split-method dropdown open in Preferences → Bible, PauseFit (benchmark) in the list:

<img src="https://pub-a14e3233c63f4fe79257ff018c886e81.r2.dev/pr-92/1797637142494-pausefit-032.png" width="100%" />

PauseFit selected:

<img src="https://pub-a14e3233c63f4fe79257ff018c886e81.r2.dev/pr-92/1797637143162-pausefit-035.png" width="100%" />

After an app restart: the setting persisted, KJV is loaded, and Esther 8:9 is split into 6 slides by PauseFit:

<img src="https://pub-a14e3233c63f4fe79257ff018c886e81.r2.dev/pr-92/1797637143810-pausefit-088.png" width="100%" />

<img src="https://pub-a14e3233c63f4fe79257ff018c886e81.r2.dev/pr-92/1797637144406-pausefit-097.png" width="100%" />

## Gaps

1. Swarm-review quorum is incomplete: generalist (ernie line) approved 10/10 with no blockers/shoulds; three seats failed for model access/credits and one model was unavailable. No unrequested provider fallback was used. The operator made the merge call on 2026-12-18 with the live capture and the full green suite in hand.
2. PauseFit treats wrapped-line overflow as a soft cost, not a hard geometry guarantee; the report states this explicitly.
3. Headless captures only: single display, no projector/second-monitor proof (boaz cannot claim it).

## Commits / PR

- `c9a343f` feat(bible): add benchmark-driven PauseFit splitting.
- `019a5e3` docs: record PauseFit staging evidence.
- 2026-12-18 merge prep: master merged in, three conflicts resolved, method-count expectations 8 → 9, live capture supplied — PR #92 https://github.com/Jemo69/selah-display/pull/92 is merge-ready.
