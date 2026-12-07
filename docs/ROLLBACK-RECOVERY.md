# Rollback and recovery of saved projects

A saved project lives in the browser, not on a server. This document states
exactly what happens to that data when the app is rolled back, how to preserve
it, and how to restore it. Every claim below was measured in a real browser
(Chromium 148 and Firefox 150) against the builds named in the tables. The
helper and its failure cases were measured a second time for the version 2
helper this change ships; see "How these results were measured".

## Before you start: where this works

| Needs                                                                  | Why                                                                                                                      | Measured                                                                                                                                                                                                                                                                                             |
| ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A secure address: `https://`, `http://localhost` or `http://127.0.0.1` | On other addresses the browser does not expose `navigator.storage.getDirectory`, so nothing can open the saved projects. | Chromium 148 and Firefox 150, on `http://insecure.test:4331` (a name mapped to this machine): insecure context, no `navigator.storage.getDirectory`, and the helper throws `opfs-unsupported`. The app itself logs `crypto.randomUUID is not a function` on load there, and Ctrl+S shows no message. |
| Chromium or Firefox                                                    | These are the browsers that were measured.                                                                               | Chromium 148 and Firefox 150. Other browsers and versions were not measured.                                                                                                                                                                                                                         |
| The browser profile the app saved in                                   | The storage belongs to the profile.                                                                                      | Not measured: no run moved a profile to another browser.                                                                                                                                                                                                                                             |
| The exact address the app saved on                                     | The storage belongs to the origin (scheme + host + port).                                                                | The same profile on another port: 0 projects, 0 list entries.                                                                                                                                                                                                                                        |

## Where the data lives

Two stores, both scoped to the **origin** (scheme + host + port):

| Store     | Location                                                      | Written by                               |
| --------- | ------------------------------------------------------------- | ---------------------------------------- |
| Sculpture | OPFS `voice-to-sculpture/projects/<id>/sculpture.json`        | `saveProject()`                          |
| Audio     | OPFS `voice-to-sculpture/projects/<id>/audio.wav`             | `saveProject()` (only when audio exists) |
| Metadata  | IndexedDB `keyval-store` → `keyval` → `project-metadata-<id>` | `saveProject()`                          |

`<id>` is `sculpture.id` or a fresh `crypto.randomUUID()`.

The app never calls `navigator.storage.persist()`, so both stores are
**best-effort**: the browser may evict them under storage pressure. There is no
server copy. `Export` writes mesh files (GLB, PLY, STL, blueprint SVG) to
Downloads; it does **not** export the saved project or its audio.

## What a rollback does to saved data

Measured by serving one build, writing a project and audio, then swapping the
server behind the same origin and reading it again.

| Build                             | Reads head-written file                                                                                   | Reads the older numeric-key format                                        | Ctrl+S writes                                   | Audio on load                                   |
| --------------------------------- | --------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- | ----------------------------------------------- | ----------------------------------------------- |
| `020555d` (PR #64 head)           | `Float32Array`, 128 points; renders the saved shape (0.25→0.8453)                                         | converts the numeric-key object → `Float32Array`; renders the saved shape | yes, real save; toast "Saved to this browser"   | keeps `audio.wav`                               |
| `c5e2ea50` (pin, rollback target) | loads, but `data` is a plain `Array`, not `Float32Array`; **still renders the saved shape** (0.25→0.8453) | **loads without exception but renders nothing: 0 profile points**         | **no — toast "Auto-saved", nothing is written** | reads the file but passes no audio to the store |
| `020555d` in **Firefox**          | works                                                                                                     | works                                                                     | works                                           | works                                           |
| `c5e2ea50` in **Firefox**         | **fails: `OPFS not supported`** (the pin's guard tests `showDirectoryPicker`, which Firefox lacks)        | n/a                                                                       | no                                              | n/a                                             |

`020555d` is the merge commit of PR #64; its tree is identical to the PR head
`c1b298ad` (`git diff c1b298ad 020555d` is empty). The change that ships this
document does not touch the app code: it adds this document, the recovery
helper and the helper's unit test on top of `020555d`, so the table holds for
that build as well.

Reading the rows:

- **Rolling back does not destroy the files.** The bytes in OPFS and IndexedDB
  are untouched by a code swap; the same files are still there afterwards
  (every file and metadata record byte-identical after the pin build ran and
  Ctrl+S was pressed on it, and again after the head build was put back).
- **The rolled-back build may not be able to read them.** In Firefox the pin
  build cannot open OPFS at all, and its project list shows the project but
  `Load` raises `Failed to load project: Error: OPFS not supported`.
- **The rolled-back build's Ctrl+S is the fake save.** It toasts "Auto-saved"
  and writes nothing, so work done during a rollback is lost unless it is
  exported by hand.
- **Two on-disk formats exist.** `929809c` (this card's earlier branch) wrote
  typed arrays, which `JSON.stringify` turns into a numeric-key object
  (`{"0":0.25,…}`); `c1b298ad` writes real JSON arrays. `020555d` reads both.
  `c5e2ea50` reads the array form but **not** the numeric-key form: the
  loader does no conversion, so `data` stays a plain object with no `length`,
  and the profile comes out with 0 points — the project opens empty. No
  exception is thrown and nothing is shown to the user; the only trace is two
  `THREE.BufferGeometry` console errors on the first such open (`Computed
radius is NaN`, `Computed min/max have NaN values`).

## Recovery procedure

Do this **before** rolling back. It is the only step that protects data
written by a build you are about to replace.

### 0. Know where the project list is

At both commits the project list has **no UI control that opens it**:
`uiStore.panels.projectList` is only ever set to `false` (on `Escape`), and
the Toolbar carries the comment "Library removed: broken (no modal wrapper)".
The panel renders only when that flag is set, so a saved project cannot be
reached by clicking through the app. The recovery path is therefore the
storage level, not the UI.

### 1. Export everything (before the rollback)

The app serves a ready-made helper for this at
`/scripts/project-recovery.js`. Open DevTools on the app's page, in the
Console, and run:

```js
const { exportProjects, saveExportToFile } = await import('/scripts/project-recovery.js');
const bundle = await exportProjects();
console.log(bundle.summary);
await saveExportToFile(bundle);
```

**What you should see.** The Console prints one line with four counts, and the
browser downloads one file:

```text
{ projects: 1, files: 1, bytes: 8366, metadataRecords: 1 }
```

and one file in Downloads, `voice-to-sculpture-projects-2026-12-07T12-34-16-866Z.json`
(11 653 bytes). That is the measured result for a profile holding one project
saved with Ctrl+S and no audio.

`projects` is the number of saved projects, `files` and `bytes` what was read
from them, `metadataRecords` the number of list entries. If the profile holds
saved work, `projects` is 1 or more.

The file name carries the export time, so a new export does not overwrite an
earlier one. Open it once in a text editor: its first characters are

```text
{"version":2,"complete":true,"origin":…
```

Those first two keys are what make the file a backup: `version` is 2 and
`complete` is true.

Keep the file somewhere outside the browser profile: on disk, not in the
Downloads folder of a profile that might be wiped. It holds the project files
and the audio as base64 text.

**How the helper keeps an incomplete export from passing for a backup.**

- It returns a bundle only after it read every project file and every list
  entry. If the storage or any file cannot be read, it throws and returns
  nothing, so `saveExportToFile` never runs.
- `saveExportToFile` makes a file only from a complete bundle, and refuses an
  empty one. An empty file is not a backup.
- It never writes an error into the bundle. So there are only two things to
  check: did it throw, and do the counts look right?

**If it throws.** The error is a `RecoveryError`; read `error.code`:

| `error.code`       | What it means                                                                                              | What to do                                                                                                                                                                                                                               |
| ------------------ | ---------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `opfs-unsupported` | This browser cannot open the project storage on this address: `navigator.storage.getDirectory` is missing. | Open the app at a secure address (`https://`, `http://localhost` or `http://127.0.0.1`) in the same browser profile, in Chromium or Firefox. Nothing was touched.                                                                        |
| `opfs-unreadable`  | The browser refused to open the storage, or one saved file could not be read.                              | Nothing was made. Check that the app itself can save here (Ctrl+S shows "Saved to this browser"), then run the export again. If it keeps failing the data is still in the profile: do not clear site data and do not remove the profile. |
| `idb-unreadable`   | The project list (IndexedDB) could not be read.                                                            | Same as `opfs-unreadable`. A restore without the list entries would put the files back but leave the projects out of the list.                                                                                                           |
| `store-empty`      | Only from `saveExportToFile`: the profile holds no saved project on this address.                          | Check the address bar and the browser profile. Pass `{ allowEmpty: true }` as the second argument to make the empty file anyway.                                                                                                         |

**No throw, and `storeEmpty` is `true`.** That is not a failure: this profile
holds no saved project on this address. It is not a backup either, so no file
is made.

**On a build that does not serve the helper** (every build before PR #65,
including the rollback target `c5e2ea50`): open
`static/scripts/project-recovery.js` in the repository, copy the whole file,
and paste it in the Console of a page on the app's address, between the two
backticks of the first line:

```js
const src = String.raw`…the whole file…`;
const { exportProjects, saveExportToFile } = await import(
	URL.createObjectURL(new Blob([src], { type: 'text/javascript' }))
);
const bundle = await exportProjects();
console.log(bundle.summary);
await saveExportToFile(bundle);
```

The helper file contains no backtick and no template placeholder, so the paste
is exact: a unit test checks that this literal equals the file. Everything
above, the counts, the download and the error codes, is the same.
Measured in both browsers on the pin build `c5e2ea50`, swapped in behind the
same address: the paste block exported exactly what the head build had
exported from that profile a minute earlier (2 projects, 3 files, 24 463
bytes), and its download equalled the bundle.

The pin's own server answers `/scripts/project-recovery.js` with HTTP 500, so
in a browser that has nothing cached the plain `import()` fails: `Failed to
fetch dynamically imported module`. One thing can blur that. A profile that
ran a newer build moments before may still answer the plain `import()` from
its HTTP cache, so it can seem to work on the pin for a while and then start
failing. Measured: in the last run both browsers answered it from the cache
(zero bytes transferred), and in an earlier run Chromium 148 got the 500
instead. That is caching, not the pin serving the file, so use the paste.

### 2. Roll back

Swap the deployed build. The stored files are not touched by the swap; the
export from step 1 is what protects them.

### 3. Restore (if the browser profile was lost or wiped)

Open the app on the address and in the profile that should hold the projects.
Open the exported file in a text editor, copy all of it, and paste it into
the Console after `const bundle = ` (the file is valid JavaScript). Then:

```js
const bundle = { "version": 2, …the whole exported file… };
const { importProjects, exportProjects } = await import('/scripts/project-recovery.js');
const written = await importProjects(bundle);
const check = await exportProjects();
console.log(written, check.summary);
```

Measured in both browsers: the export was pasted back this way into a wiped
profile. `check.summary` equalled the summary inside the bundle, and every
file came back byte-identical.

`written` lists the projects and the list entries it wrote. `check.summary`
must equal the `summary` inside the bundle: the same number of projects,
files, bytes and list entries.

`importProjects` checks the whole bundle before it writes anything:

- `not-a-bundle` when `complete` is not `true`. This includes bundles made by
  the first draft of the helper, which could carry an `opfsError` instead of
  failing.
- `damaged-bundle` when a file does not decode to its recorded size, which is
  what a changed or cut-short file looks like.
- `opfs-unsupported` when the browser cannot open the storage on this address.

In each case nothing is written.

After importing, reload the page. The project list shows the restored project
and `Load` opens it — but note from step 0 that no UI control opens that
panel, so the restoration is confirmed through the `check.summary` line rather
than by clicking.

### 4. If the project still will not open

- **Firefox on a rolled-back build:** the pin build cannot open OPFS
  (`OPFS not supported`). Put back a build that uses
  `navigator.storage.getDirectory` (`020555d` and later). The helper is not
  affected: it talks to the browser's storage directly, not to the app's code,
  so it exports from the pin build's page as well.
  Measured in Firefox 150 on the pin build's page: the paste block in step 1
  exported the same bytes as the head build had exported from that profile.
- **A project written by `929809c` opened by `c5e2ea50`:** that build cannot
  read the numeric-key format at all — the project opens empty (0 profile
  points) with no error shown. Restore a build with the
  `Float32Array.from(Object.values(...))` conversion (`020555d` and later),
  or convert the file before use: `Float32Array.from(Object.values(layer.data))`.

## Retention limits

- **Origin-bound.** OPFS and IndexedDB are keyed by scheme + host + port.
  The same browser profile on a different origin shows no projects (measured:
  OPFS `NotFoundError`, IndexedDB absent; re-measured with the same profile on
  port 4322: 0 projects, 0 metadata records). Moving the app to another host
  looks like data loss.
- **Best-effort, not durable.** The app never calls
  `navigator.storage.persist()`, so `navigator.storage.persisted()` is `false`
  in both browsers measured. The browser may evict the data under storage
  pressure.
- **Clearing site data destroys it.** `Storage.clearDataForOrigin` with
  `storageTypes: 'all'` removes both stores: OPFS `NotFoundError`, IndexedDB
  absent, `usageBytes` 0. There is no server-side copy to fall back on.
- **No project export in the UI.** The Export panel writes mesh files only.
  The JSON bundle above is the only project-level backup.

## How these results were measured

Chromium 148 and Firefox 150, Playwright 1.60, one browser profile per
scenario, servers swapped behind a fixed origin (`http://127.0.0.1:4319`) so
the profile and origin stayed constant while the build changed. A project's
shape was made distinctive (a 0.25→0.85 ramp) so "the build loaded the saved
shape" is distinguishable from "the build loaded its own default".

Re-measured 2026-12-07 by Engineering on the **production builds** of both
commits. Each was built with `npm run build` and served with `vite preview`
behind one fixed origin (`http://127.0.0.1:4321`) with one browser profile per
browser, swapping the server between phases. On the production builds: the
Ctrl+S toast and write, a byte-for-byte comparison of every OPFS file and
IndexedDB record before and after the pin build ran, and again after the head
build was restored. The reader, geometry and audio rows use the dev servers of
the same two commits, because the production bundle does not expose
`loadProject()` to import.

The shipped helper was also exercised on the head production build: save with
Ctrl+S, export, wipe the origin's storage, import into the same profile,
reload. Every file came back byte-identical, the 16 044-byte `audio.wav`
included (sha256 `a0b0c85becb1e727…`). No microphone was opened in any run:
`getUserMedia` was replaced by a stub that counts the call and refuses.

Re-measured 2026-12-07 for the version 2 helper, the one this change ships.
Same two browsers and the same production build, with this change on top of
`020555d`. Every code block in this document was read from this file at run
time and executed as written. The server was swapped behind one address
(`http://127.0.0.1:4331` in Chromium, `:4332` in Firefox); the pin build
`c5e2ea50` took the address over from the head build. What ran, with the same
result in both browsers:

- **Fresh profile.** Export before any save: `storeEmpty: true`, counts all 0,
  and `saveExportToFile` refused with `store-empty`; no file. After Ctrl+S the
  export block gave the counts above and one download of 11 653 bytes whose
  content equalled the bundle.
- **Wiped storage.** Counts all 0 and the download refused. With
  `{ allowEmpty: true }` the file was made: 213 bytes, `complete: true`,
  `storeEmpty: true`, counts all 0.
- **Storage refused.** `getDirectory()` made to reject with `NotAllowedError`:
  `opfs-unreadable`, no file. `getDirectory` made missing: `opfs-unsupported`,
  no file. The IndexedDB list call made to fail: `idb-unreadable`, no file.
- **Restore.** The export pasted back as step 3 says: `check.summary` equalled
  the bundle's summary. A cut-short file: `damaged-bundle`, and the stored
  file was unchanged. The first draft's bundle: `not-a-bundle`. A 16 044-byte
  `audio.wav` (sha256 `426b5020…`) came back with the same hash and was still
  there after a reload.
- **One saved file made unreadable.** `opfs-unreadable`, no file. After the
  injection was undone the export gave the same bytes as before.
- **A plain `http://` address.** `opfs-unsupported`, no file.
- **The pin build behind the same address.** The paste block exported the same
  bytes as the head build. Ctrl+S on the pin build still says "Auto-saved" and
  changes nothing.

In the "storage refused" and "file made unreadable" runs the failure itself
was injected by the test; the helper code that handles it is the real one.
Every other line is an unmodified browser. The harness is
`recovery-7307.mjs`; its 24 checks passed in both browsers.
