# IPC Channel & Preload API Map

Generated directly from `main/*.js` and `preload.js` on `master`.

## Summary

- **Registered channels:** 131 (128 `ipcMain.handle`, 3 `ipcMain.on`) across 8 `main/*.js` files.
- **Exposed `window.electronAPI` keys:** 75 (20 object namespaces, 55 functions) in `preload.js`.
- **`isTrustedIpcSender` call sites:** 24 across 2 files: `main/ipc.js` (23), `main/ipcSecurity.js` (1).

## Channel prefixes

| Prefix | Count | Owning files |
| --- | ---: | --- |
| `speech:` | 23 | `main/speechIpc.js` |
| `(unprefixed)` | 19 | `main/inAppBrowser.js`, `main/ipc.js` |
| `file-navigator:` | 13 | `main/ipcFileNavigator.js` |
| `display:` | 10 | `main/ipc.js` |
| `lyrics:` | 9 | `main/ipc.js`, `main/lyricWatcher.js` |
| `window:` | 8 | `main/ipc.js` |
| `easyworship:` | 6 | `main/ipc.js` |
| `setlist:` | 6 | `main/ipc.js` |
| `presentation:` | 5 | `main/ipc.js` |
| `templates:` | 5 | `main/ipc.js` |
| `bible:` | 5 | `main/ipc.js` |
| `diagnostics:` | 3 | `main/diagnosticsLog.js` |
| `recents:` | 3 | `main/ipc.js` |
| `token-store:` | 3 | `main/ipc.js` |
| `updater:` | 3 | `main/ipc.js` |
| `modal-bridge:` | 2 | `main/modalBridge.js` |
| `service-log:` | 2 | `main/serviceVerseLogIpc.js` |
| `app:` | 1 | `main/ipc.js` |
| `mcp:` | 1 | `main/ipc.js` |
| `performance:` | 1 | `main/ipc.js` |
| `fonts:` | 1 | `main/ipc.js` |
| `output-automation:` | 1 | `main/ipc.js` |
| `http-action:` | 1 | `main/ipc.js` |

## Registered channels by file

### `main/ipc.js` (83)

| Channel | Kind | Line |
| --- | --- | ---: |
| `undo-redo-state` | `ipcMain.on` | 102 |
| `get-dark-mode` | `ipcMain.handle` | 136 |
| `set-dark-mode` | `ipcMain.handle` | 140 |
| `app:get-version` | `ipcMain.handle` | 145 |
| `mcp:get-info` | `ipcMain.handle` | 153 |
| `window:minimize` | `ipcMain.handle` | 165 |
| `window:toggle-maximize` | `ipcMain.handle` | 173 |
| `window:close` | `ipcMain.handle` | 194 |
| `window:toggle-fullscreen` | `ipcMain.handle` | 201 |
| `window:reload` | `ipcMain.handle` | 213 |
| `window:devtools` | `ipcMain.handle` | 220 |
| `window:zoom` | `ipcMain.handle` | 236 |
| `window:get-state` | `ipcMain.handle` | 253 |
| `show-save-dialog` | `ipcMain.handle` | 271 |
| `write-file` | `ipcMain.handle` | 278 |
| `performance:update-hda` | `ipcMain.handle` | 289 |
| `load-lyrics-file` | `ipcMain.handle` | 300 |
| `parse-lyrics-file` | `ipcMain.handle` | 318 |
| `new-lyrics-file` | `ipcMain.handle` | 341 |
| `sync-native-dark-mode` | `ipcMain.handle` | 348 |
| `fonts:list` | `ipcMain.handle` | 358 |
| `get-local-ip` | `ipcMain.handle` | 368 |
| `get-local-ips` | `ipcMain.handle` | 369 |
| `open-in-app-browser` | `ipcMain.handle` | 374 |
| `add-recent-file` | `ipcMain.handle` | 380 |
| `recents:list` | `ipcMain.handle` | 385 |
| `recents:clear` | `ipcMain.handle` | 394 |
| `recents:open` | `ipcMain.handle` | 403 |
| `get-admin-key` | `ipcMain.handle` | 417 |
| `get-desktop-jwt` | `ipcMain.handle` | 431 |
| `token-store:get` | `ipcMain.handle` | 454 |
| `token-store:set` | `ipcMain.handle` | 464 |
| `token-store:clear` | `ipcMain.handle` | 475 |
| `output-automation:fire` | `ipcMain.handle` | 485 |
| `http-action:fire` | `ipcMain.handle` | 538 |
| `get-join-code` | `ipcMain.handle` | 574 |
| `lyrics:providers:list` | `ipcMain.handle` | 592 |
| `lyrics:providers:key:get` | `ipcMain.handle` | 602 |
| `lyrics:providers:key:set` | `ipcMain.handle` | 613 |
| `lyrics:providers:key:delete` | `ipcMain.handle` | 625 |
| `lyrics:search` | `ipcMain.handle` | 636 |
| `lyrics:fetch` | `ipcMain.handle` | 656 |
| `easyworship:validate-path` | `ipcMain.handle` | 668 |
| `easyworship:browse-path` | `ipcMain.handle` | 677 |
| `easyworship:browse-destination` | `ipcMain.handle` | 687 |
| `easyworship:import-song` | `ipcMain.handle` | 697 |
| `easyworship:open-folder` | `ipcMain.handle` | 706 |
| `easyworship:get-user-home` | `ipcMain.handle` | 716 |
| `presentation:browse-files` | `ipcMain.handle` | 726 |
| `presentation:import-file` | `ipcMain.handle` | 750 |
| `presentation:browse-ew` | `ipcMain.handle` | 759 |
| `presentation:import-ew` | `ipcMain.handle` | 787 |
| `presentation:to-text` | `ipcMain.handle` | 799 |
| `setlist:save` | `ipcMain.handle` | 809 |
| `setlist:load` | `ipcMain.handle` | 852 |
| `setlist:load-from-path` | `ipcMain.handle` | 889 |
| `setlist:get-user-home` | `ipcMain.handle` | 904 |
| `setlist:browse-files` | `ipcMain.handle` | 913 |
| `open-output-window` | `ipcMain.handle` | 952 |
| `updater:check` | `ipcMain.handle` | 964 |
| `updater:download` | `ipcMain.handle` | 976 |
| `updater:install` | `ipcMain.handle` | 992 |
| `display:open-settings-modal` | `ipcMain.handle` | 998 |
| `display:get-all` | `ipcMain.handle` | 1019 |
| `display:get-primary` | `ipcMain.handle` | 1029 |
| `display:get-by-id` | `ipcMain.handle` | 1039 |
| `display:save-assignment` | `ipcMain.handle` | 1052 |
| `display:get-assignment` | `ipcMain.handle` | 1084 |
| `display:get-all-assignments` | `ipcMain.handle` | 1094 |
| `display:remove-assignment` | `ipcMain.handle` | 1104 |
| `display:open-output-on-display` | `ipcMain.handle` | 1114 |
| `display:close-output-window` | `ipcMain.handle` | 1163 |
| `setlist:export` | `ipcMain.handle` | 1190 |
| `templates:load` | `ipcMain.handle` | 1244 |
| `templates:save` | `ipcMain.handle` | 1254 |
| `templates:delete` | `ipcMain.handle` | 1264 |
| `templates:update` | `ipcMain.handle` | 1274 |
| `templates:name-exists` | `ipcMain.handle` | 1284 |
| `bible:load-file` | `ipcMain.handle` | 1295 |
| `bible:parse-string` | `ipcMain.handle` | 1320 |
| `bible:save` | `ipcMain.handle` | 1330 |
| `bible:load-all` | `ipcMain.handle` | 1346 |
| `bible:delete` | `ipcMain.handle` | 1395 |

### `main/speechIpc.js` (23)

| Channel | Kind | Line |
| --- | --- | ---: |
| `speech:start` | `ipcMain.handle` | 931 |
| `speech:stop` | `ipcMain.handle` | 933 |
| `speech:get-state` | `ipcMain.handle` | 935 |
| `speech:test-network` | `ipcMain.handle` | 940 |
| `speech:cloud:key:get` | `ipcMain.handle` | 963 |
| `speech:cloud:key:set` | `ipcMain.handle` | 992 |
| `speech:cloud:key:clear` | `ipcMain.handle` | 1020 |
| `speech:cloud:consent` | `ipcMain.handle` | 1045 |
| `speech:install` | `ipcMain.handle` | 1064 |
| `speech:install-engine` | `ipcMain.handle` | 1120 |
| `speech:setup-lock` | `ipcMain.handle` | 1221 |
| `speech:gpu-capabilities` | `ipcMain.handle` | 1255 |
| `speech:engine-selftest` | `ipcMain.handle` | 1262 |
| `speech:uninstall` | `ipcMain.handle` | 1296 |
| `speech:select-model` | `ipcMain.handle` | 1395 |
| `speech:benchmark` | `ipcMain.handle` | 1415 |
| `speech:auto-select-model` | `ipcMain.handle` | 1474 |
| `speech:history:list` | `ipcMain.handle` | 1648 |
| `speech:history:get` | `ipcMain.handle` | 1658 |
| `speech:history:search` | `ipcMain.handle` | 1670 |
| `speech:history:export` | `ipcMain.handle` | 1681 |
| `speech:history:erase` | `ipcMain.handle` | 1704 |
| `speech:history:append` | `ipcMain.handle` | 1717 |

### `main/ipcFileNavigator.js` (13)

| Channel | Kind | Line |
| --- | --- | ---: |
| `file-navigator:get-state` | `ipcMain.handle` | 27 |
| `file-navigator:save-destinations` | `ipcMain.handle` | 35 |
| `file-navigator:add-root` | `ipcMain.handle` | 46 |
| `file-navigator:create-lyrics-folder` | `ipcMain.handle` | 68 |
| `file-navigator:remove-root` | `ipcMain.handle` | 76 |
| `file-navigator:reindex` | `ipcMain.handle` | 84 |
| `file-navigator:search` | `ipcMain.handle` | 92 |
| `file-navigator:browse` | `ipcMain.handle` | 100 |
| `file-navigator:preview` | `ipcMain.handle` | 108 |
| `file-navigator:prepare-save` | `ipcMain.handle` | 116 |
| `file-navigator:open` | `ipcMain.handle` | 124 |
| `file-navigator:open-many` | `ipcMain.handle` | 134 |
| `file-navigator:reveal` | `ipcMain.handle` | 161 |

### `main/diagnosticsLog.js` (3)

| Channel | Kind | Line |
| --- | --- | ---: |
| `diagnostics:append` | `ipcMain.handle` | 191 |
| `diagnostics:info` | `ipcMain.handle` | 197 |
| `diagnostics:read` | `ipcMain.handle` | 209 |

### `main/lyricWatcher.js` (3)

| Channel | Kind | Line |
| --- | --- | ---: |
| `lyrics:watch-file` | `ipcMain.handle` | 252 |
| `lyrics:unwatch-file` | `ipcMain.handle` | 261 |
| `lyrics:read-file` | `ipcMain.handle` | 275 |

### `main/inAppBrowser.js` (2)

| Channel | Kind | Line |
| --- | --- | ---: |
| `browser-nav` | `ipcMain.on` | 212 |
| `browser-open-external` | `ipcMain.on` | 236 |

### `main/modalBridge.js` (2)

| Channel | Kind | Line |
| --- | --- | ---: |
| `modal-bridge:resolve` | `ipcMain.handle` | 10 |
| `modal-bridge:reject` | `ipcMain.handle` | 22 |

### `main/serviceVerseLogIpc.js` (2)

| Channel | Kind | Line |
| --- | --- | ---: |
| `service-log:today` | `ipcMain.handle` | 49 |
| `service-log:reveal-today` | `ipcMain.handle` | 58 |

## Top-level `window.electronAPI` keys (`preload.js`)

| Key | Type | Line |
| --- | --- | ---: |
| `tokenStore` | namespace | 25 |
| `toggleDarkMode` | function | 30 |
| `getDarkMode` | function | 31 |
| `setDarkMode` | function | 32 |
| `syncNativeDarkMode` | function | 33 |
| `loadLyricsFile` | function | 34 |
| `parseLyricsFile` | function | 35 |
| `getAdminKey` | function | 36 |
| `getJoinCode` | function | 37 |
| `getDesktopJWT` | function | 38 |
| `getConnectionDiagnostics` | function | 39 |
| `newLyricsFile` | function | 40 |
| `getLocalIP` | function | 41 |
| `getLocalIPs` | function | 42 |
| `getSystemFonts` | function | 43 |
| `getPlatform` | function | 44 |
| `getAppVersion` | function | 45 |
| `windowControls` | namespace | 46 |
| `onWindowState` | function | 56 |
| `onTriggerFileLoad` | function | 62 |
| `onNavigateToNewSong` | function | 67 |
| `onDarkModeToggle` | function | 72 |
| `showSaveDialog` | function | 74 |
| `writeFile` | function | 75 |
| `onProgressUpdate` | function | 77 |
| `onLoadingStatus` | function | 82 |
| `onAdminKeyAvailable` | function | 88 |
| `openInAppBrowser` | function | 96 |
| `addRecentFile` | function | 97 |
| `recents` | namespace | 98 |
| `openOutputWindow` | function | 109 |
| `outputAutomation` | namespace | 110 |
| `httpAction` | namespace | 113 |
| `onOpenLyricsFromPath` | function | 116 |
| `checkForUpdates` | function | 123 |
| `onUpdateAvailable` | function | 124 |
| `onUpdateDownloaded` | function | 130 |
| `onUpdateError` | function | 136 |
| `requestUpdateDownload` | function | 142 |
| `requestInstallAndRestart` | function | 143 |
| `displaySettings` | namespace | 144 |
| `onOpenShortcutsHelp` | function | 148 |
| `onOpenQRCodeDialog` | function | 154 |
| `onOpenEasyWorshipImport` | function | 160 |
| `onOpenSupportDevModal` | function | 166 |
| `ndi` | namespace | 173 |
| `onMenuUndo` | function | 185 |
| `onMenuRedo` | function | 191 |
| `notifyUndoRedoState` | function | 197 |
| `onOpenLyricsFromPathError` | function | 198 |
| `onOpenSetlistFromPath` | function | 204 |
| `hardware` | namespace | 212 |
| `browserBack` | function | 255 |
| `browserForward` | function | 256 |
| `browserReload` | function | 257 |
| `browserNavigate` | function | 258 |
| `browserOpenExternal` | function | 259 |
| `onBrowserLocation` | function | 260 |
| `removeAllListeners` | function | 265 |
| `onModalRequest` | function | 269 |
| `resolveModalRequest` | function | 276 |
| `rejectModalRequest` | function | 277 |
| `lyrics` | namespace | 278 |
| `presentation` | namespace | 306 |
| `easyWorship` | namespace | 313 |
| `display` | namespace | 321 |
| `setlist` | namespace | 332 |
| `templates` | namespace | 340 |
| `bible` | namespace | 347 |
| `diagnostics` | namespace | 368 |
| `speech` | namespace | 377 |
| `updateHardwareAcceleration` | function | 428 |
| `fileNavigator` | namespace | 429 |
| `serviceLog` | namespace | 450 |
| `mcp` | namespace | 454 |

## Adding a new IPC channel

1. Register the handler with `ipcMain.handle(channel, ...)` (or `ipcMain.on`) in the owning `main/*.js` file.
2. Guard untrusted senders explicitly using `isTrustedIpcSender` / `untrustedIpcResponse` from `main/ipcSecurity.js` (do not assume another file wraps your handler).
3. Expose the method through `contextBridge.exposeInMainWorld('electronAPI', ...)` in `preload.js`.
4. Update this map if channel ownership or prefixes change, and run targeted Vitest security checks (`bunx vitest run tests/ipcSecurity.test.js tests/ipcRound3Security.test.js`).
