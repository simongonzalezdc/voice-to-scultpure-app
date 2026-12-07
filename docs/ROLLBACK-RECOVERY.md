# Rollback and recovery of saved projects

A saved project lives in the browser, not on a server. This document states
exactly what happens to that data when the app is rolled back, how to preserve
it, and how to restore it. Every claim below was measured in a real browser
(Chromium 148 and Firefox 150) against the builds named in the table.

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
`c1b298ad` (`git diff c1b298ad 020555d` is empty).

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
`/scripts/project-recovery.js`. Open DevTools on the app's origin and:

```js
const { exportProjects } = await import('/scripts/project-recovery.js');
const bundle = await exportProjects();
// save bundle as JSON somewhere outside the browser profile
const blob = new Blob([JSON.stringify(bundle)], { type: 'application/json' });
const a = document.createElement('a');
a.href = URL.createObjectURL(blob);
a.download = 'voice-to-sculpture-projects.json';
a.click();
```

The module reads OPFS and IndexedDB directly, so it works on any build of the
app, including one whose project list cannot open. It copies raw
bytes, so it does not depend on the on-disk format. A build that does not
serve `static/` (the pin does not) can still run it: load the module text
from a blob URL, or paste the inlined copy below into the console. The same code is inlined
below for the case where the app is served from somewhere that does not ship
`static/`.

```js
// Paste in DevTools console on the app's origin.
async function exportProjects() {
	const b64 = (bytes) => {
		let s = '';
		for (let i = 0; i < bytes.length; i += 0x8000) {
			s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
		}
		return btoa(s);
	};
	const out = {
		version: 1,
		origin: location.origin,
		exportedAt: new Date().toISOString(),
		projects: [],
		metadata: []
	};
	try {
		const root = await navigator.storage.getDirectory();
		const app = await root.getDirectoryHandle('voice-to-sculpture');
		const projects = await app.getDirectoryHandle('projects');
		for await (const id of projects.keys()) {
			const dir = await projects.getDirectoryHandle(id);
			const files = [];
			for await (const name of dir.keys()) {
				const fh = await dir.getFileHandle(name);
				const bytes = new Uint8Array(await (await fh.getFile()).arrayBuffer());
				files.push({ name, size: bytes.length, base64: b64(bytes) });
			}
			out.projects.push({ id, files });
		}
	} catch (e) {
		out.opfsError = String(e && e.message ? e.message : e);
	}
	try {
		const dbs = await indexedDB.databases();
		if (dbs.find((d) => d.name === 'keyval-store')) {
			const rec = await new Promise((resolve, reject) => {
				const req = indexedDB.open('keyval-store');
				req.onerror = () => reject(req.error);
				req.onsuccess = () => {
					const db = req.result;
					if (!db.objectStoreNames.contains('keyval')) {
						db.close();
						resolve([]);
						return;
					}
					const tx = db.transaction('keyval', 'readonly');
					const st = tx.objectStore('keyval');
					const k = st.getAllKeys();
					const v = st.getAll();
					tx.oncomplete = () => {
						const r = k.result.map((key, i) => ({ key, value: v.result[i] }));
						db.close();
						resolve(r);
					};
				};
			});
			out.metadata = rec.filter((r) => String(r.key).startsWith('project-metadata-'));
		}
	} catch (e) {
		out.idbError = String(e && e.message ? e.message : e);
	}
	return out;
}
const bundle = await exportProjects();
console.log(JSON.stringify(bundle));
// Then save that JSON as a file, e.g.:
//   const blob = new Blob([JSON.stringify(bundle)], { type: 'application/json' });
//   const a = document.createElement('a');
//   a.href = URL.createObjectURL(blob);
//   a.download = 'voice-to-sculpture-projects.json';
//   a.click();
```

Save the JSON somewhere outside the browser profile (disk, not Downloads inside
the same profile if the profile may be wiped).

### 2. Roll back

Swap the deployed build. The stored files are not touched by the swap; the
export from step 1 is what protects them.

### 3. Restore (if the browser profile was lost or wiped)

The shipped helper does this too:

```js
const { importProjects } = await import('/scripts/project-recovery.js');
await importProjects(bundle); // bundle = the exported JSON
```

It recreates the OPFS tree and the IndexedDB metadata, including the object
store when the profile is new. The same code is inlined below for the case
where the app is served from somewhere that does not ship `static/`.

```js
// Paste in DevTools console on the app's origin.
async function importProjects(data) {
	const fromB64 = (s) => {
		const bin = atob(s);
		const bytes = new Uint8Array(bin.length);
		for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
		return bytes;
	};
	const written = { projects: [], metadata: [] };
	const root = await navigator.storage.getDirectory();
	const app = await root.getDirectoryHandle('voice-to-sculpture', { create: true });
	const projects = await app.getDirectoryHandle('projects', { create: true });
	for (const p of data.projects || []) {
		const dir = await projects.getDirectoryHandle(p.id, { create: true });
		const names = [];
		for (const f of p.files || []) {
			const fh = await dir.getFileHandle(f.name, { create: true });
			const w = await fh.createWritable();
			await w.write(fromB64(f.base64));
			await w.close();
			names.push(f.name);
		}
		written.projects.push({ id: p.id, files: names });
	}
	for (const m of data.metadata || []) {
		await new Promise((resolve, reject) => {
			const req = indexedDB.open('keyval-store', 1);
			req.onupgradeneeded = () => {
				const db = req.result;
				if (!db.objectStoreNames.contains('keyval')) db.createObjectStore('keyval');
			};
			req.onerror = () => reject(req.error);
			req.onsuccess = () => {
				const db = req.result;
				if (!db.objectStoreNames.contains('keyval')) {
					db.close();
					reject(new Error('no keyval store'));
					return;
				}
				const tx = db.transaction('keyval', 'readwrite');
				tx.objectStore('keyval').put(m.value, m.key);
				tx.oncomplete = () => {
					db.close();
					resolve();
				};
				tx.onerror = () => {
					db.close();
					reject(tx.error);
				};
			};
		});
		written.metadata.push(m.key);
	}
	return written;
}
// const bundle = { version: 1, projects: [...], metadata: [...] };  // paste the exported JSON
// await importProjects(bundle);
```

After importing, reload the page. The project list shows the restored project
and `Load` opens it — but note from step 0 that no UI control opens that panel,
so the restoration is confirmed through the storage API (or by opening the
panel from the store) rather than by clicking.

### 4. If the project still will not open

- **Firefox on a rolled-back build:** the pin build cannot open OPFS
  (`OPFS not supported`). Restore the build that supports
  `navigator.storage.getDirectory`, or use the export snippet, which works
  regardless of the app build.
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
