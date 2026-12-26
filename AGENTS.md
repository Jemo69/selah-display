# Agent Instructions

## Bible import control is a permanent product surface

The app must always provide a visible **Import Bible Translation** button in
`User Preferences > Bible`. Do not remove it, hide it behind an experimental
flag, or replace it with an unreachable import tab.

Keep the shared `src/components/Bible/BibleImportButton.jsx` control wired into
both:

- `src/components/UserPreferencesModal.jsx`
- `src/components/Bible/BibleControlPanel.jsx`

The control must continue to accept `.xml` and `.json` files, parse supported
Bible formats, persist imported translations through `BibleStore`, select the
imported translation, and show success or failure feedback. Any refactor that
touches either surface must retain the button and the regression coverage in
`src/components/Bible/__tests__/BibleImportButton.test.jsx` and
`tests/UserPreferencesModal.test.jsx`.

## Sermon Assist code belongs directly in the app

Everything we control for Sermon Assist must live in this desktop app: `src/`,
`main/`, `shared/`, `speech-engine/`, `tests/` and `docs/`. Do not create an
external plugin project, a separate installer, or a zip of loose executables
that a volunteer has to unzip, locate, copy, configure or run by hand. The app
owns the whole setup in one in-app action, including probing the machine,
verifying downloads, and selecting a model. Runtime assets may be downloaded
and checked by the app, but the code and the orchestration stay in this repo.
No setup step may assume the volunteer knows what an executable, a model file,
a driver or a checksum is. Any agent working on Sermon Assist follows this rule
and does not merge its own work.

## Tool call speed

An audit of this repo's session logs counted 54 hours spent waiting on tool
calls. The two rules below come from that audit.

### Check the documented paths, never scan the filesystem

All runtime assets live under Electron's userData directory:
`~/.config/Selah` on Linux, `%APPDATA%\Selah` on Windows,
`~/Library/Application Support/Selah` on macOS. The layout, as defined in
`main/`:

- `bibles/` holds imported Bible translation files.
- `speech-engine/bin/` holds engine binaries.
- `speech-engine/models/` holds model weights.
- `speech-engine/history/` and its `exports/` hold transcript history.
- `speech-engine/downloads/` holds in-flight model downloads.
- `backend/` holds backend data and service logs (`SELAH_DATA_DIR`).

Check those paths directly. Never run `find /` or `find ~`. In this repo's
history those calls cost 3.2 hours across 51 runs, averaged 3.8 minutes
each, and the longest single call ran 41 minutes.

### Run the test suite as configured

`bun run test` runs the full suite in about 2 minutes on an idle machine.
Do not pass `--pool`, `--maxWorkers`, or `--no-file-parallelism` to vitest.
Measured on this repo, `--pool=threads --maxWorkers=8` took 4m03s and failed
2 tests while the default took 1m50s and passed, and one historical run with
`--maxWorkers=1` took 15 minutes. To run a few files, pass them after `--`:
`bun run test -- tests/presentation.test.js`.
