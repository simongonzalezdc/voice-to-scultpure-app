#!/usr/bin/env node
/**
 * Export and restore saved voice-to-sculpture projects.
 *
 * A saved project lives in the browser: OPFS
 * `voice-to-sculpture/projects/<id>/sculpture.json` plus `audio.wav`, and an
 * IndexedDB `keyval-store` record `project-metadata-<id>`. This script reads
 * those stores and writes a single JSON bundle, and can put a bundle back.
 *
 * Run it in the page, on the app's origin, from DevTools console:
 *
 *   const { exportProjects, importProjects } = await import('/scripts/project-recovery.js');
 *   const bundle = await exportProjects();
 *   await importProjects(bundle);
 *
 * Or drive it from a test with Playwright: see docs/ROLLBACK-RECOVERY.md.
 *
 * The bundle holds base64 file contents, so keep it somewhere outside the
 * browser profile.
 */

/**
 * Read every saved project and its metadata out of the browser.
 * @returns {Promise<{version: number, origin: string, exportedAt: string, projects: Array<{id: string, files: Array<{name: string, size: number, base64: string}>}>, metadata: Array<{key: string, value: unknown>}>}>}
 */
export async function exportProjects() {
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

/**
 * Write a bundle produced by exportProjects() back into the browser.
 *
 * Creates the OPFS tree and the IndexedDB object store when the profile is
 * new, so it also works on a machine that has never opened the app.
 * @param {{projects?: Array<{id: string, files: Array<{name: string, base64: string}>}>, metadata?: Array<{key: string, value: unknown}>}} data
 * @returns {Promise<{projects: Array<{id: string, files: string[]}>, metadata: string[]}>}
 */
export async function importProjects(data) {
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
