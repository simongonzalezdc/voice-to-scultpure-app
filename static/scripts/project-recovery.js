#!/usr/bin/env node
/**
 * Export and restore saved voice-to-sculpture projects.
 *
 * A saved project lives in the browser: OPFS
 * voice-to-sculpture/projects/<id>/sculpture.json plus audio.wav, and an
 * IndexedDB keyval-store record project-metadata-<id>. This script reads
 * those stores and writes a single JSON bundle, and can put a bundle back.
 *
 * Run it in the page, on the app's origin, from the DevTools console:
 *
 *   const { exportProjects, saveExportToFile } = await import('/scripts/project-recovery.js');
 *   const bundle = await exportProjects();
 *   await saveExportToFile(bundle);
 *
 * Or drive it from a test with Playwright: see docs/ROLLBACK-RECOVERY.md.
 *
 * Rules this module keeps:
 *
 * 1. exportProjects() returns a COMPLETE bundle or throws a RecoveryError.
 *    It never returns a bundle with a project, a file or a metadata record
 *    missing, so nothing incomplete can pass for a backup.
 * 2. An empty store is not a read failure. The bundle then says
 *    storeEmpty: true, and saveExportToFile() refuses to make a file from
 *    it unless asked with { allowEmpty: true }.
 * 3. importProjects() accepts a complete bundle only, checks every file
 *    against its recorded size before it writes, and writes nothing when
 *    a check fails.
 *
 * The bundle holds base64 file contents, so keep it somewhere outside the
 * browser profile.
 *
 * On a build that does not serve this file it is pasted into the console
 * inside a String.raw template literal (docs/ROLLBACK-RECOVERY.md). Keep
 * the file free of backticks and of the two-character sequence dollar-brace:
 * a unit test in src/lib/__tests__/project-recovery.test.ts checks both.
 */

/**
 * The export or import did not run to the end, so nothing was made or
 * changed. The code property is one of:
 *
 *   opfs-unsupported  the browser cannot open the project storage here
 *   opfs-unreadable   the storage or a saved file refused to be read
 *   idb-unreadable    the project list (IndexedDB) refused to be read
 *   store-empty       there is nothing saved to back up
 *   not-a-bundle      the data is not a complete export
 *   damaged-bundle    a file in the bundle does not match its record
 */
export class RecoveryError extends Error {
	constructor(code, message, cause) {
		super(message);
		this.name = 'RecoveryError';
		this.code = code;
		if (cause !== undefined) this.cause = cause;
	}
}

const APP_DIR = 'voice-to-sculpture';
const PROJECTS_DIR = 'projects';
const METADATA_PREFIX = 'project-metadata-';
const DB_NAME = 'keyval-store';
const STORE_NAME = 'keyval';

const describeError = (e) => {
	if (e && typeof e === 'object' && typeof e.name === 'string') {
		return e.message ? e.name + ': ' + e.message : e.name;
	}
	return String(e);
};

/** The one error that means "nothing saved yet": the folder does not exist. */
const isMissing = (e) => !!e && typeof e === 'object' && e.name === 'NotFoundError';

const toBase64 = (bytes) => {
	let s = '';
	for (let i = 0; i < bytes.length; i += 0x8000) {
		s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
	}
	return btoa(s);
};

const fromBase64 = (s) => {
	const bin = atob(s);
	const bytes = new Uint8Array(bin.length);
	for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
	return bytes;
};

const requireOpfs = (action) => {
	if (
		typeof navigator === 'undefined' ||
		!navigator.storage ||
		typeof navigator.storage.getDirectory !== 'function'
	) {
		throw new RecoveryError(
			'opfs-unsupported',
			action +
				' did not run: this browser cannot open the project storage on this address ' +
				'(navigator.storage.getDirectory is missing). Saved projects need a secure address ' +
				'(https://, http://localhost or http://127.0.0.1) and a current Chromium or Firefox. ' +
				'Open the app at the address it was saved on, in the same browser profile. Nothing was changed.'
		);
	}
};

const assertCompleteBundle = (bundle, action) => {
	if (!bundle || typeof bundle !== 'object') {
		throw new RecoveryError('not-a-bundle', action + ' did not run: no export bundle was given.');
	}
	if (bundle.complete !== true) {
		const readError = bundle.opfsError || bundle.idbError;
		const detail = readError ? ' It carries a read error (' + String(readError) + ').' : '';
		throw new RecoveryError(
			'not-a-bundle',
			action +
				' did not run: this is not a complete export.' +
				detail +
				' Export again with the current helper; a bundle that may be missing projects is not a backup.'
		);
	}
};

const assertPlainName = (value, what) => {
	if (
		typeof value !== 'string' ||
		value.length === 0 ||
		value === '.' ||
		value === '..' ||
		/[/\\\0]/.test(value)
	) {
		throw new RecoveryError(
			'not-a-bundle',
			'Import did not run: ' + what + ' ' + JSON.stringify(value) + ' is not a plain name.'
		);
	}
};

/**
 * Read the project-metadata-* records from the idb-keyval store.
 * Rejects on any failure: a list that cannot be read must not look like "no projects".
 */
function readProjectMetadata() {
	return new Promise((resolve, reject) => {
		if (typeof indexedDB === 'undefined') {
			reject(new Error('IndexedDB is not available'));
			return;
		}
		let db = null;
		const fail = (e) => {
			if (db) db.close();
			reject(e || new Error('The IndexedDB request failed without an error'));
		};
		const open = () => {
			const req = indexedDB.open(DB_NAME);
			req.onerror = () => fail(req.error);
			req.onsuccess = () => {
				db = req.result;
				if (!db.objectStoreNames.contains(STORE_NAME)) {
					db.close();
					resolve([]);
					return;
				}
				const tx = db.transaction(STORE_NAME, 'readonly');
				const store = tx.objectStore(STORE_NAME);
				const keys = store.getAllKeys();
				const values = store.getAll();
				tx.oncomplete = () => {
					const rows = keys.result.map((key, i) => ({ key, value: values.result[i] }));
					db.close();
					resolve(rows.filter((row) => String(row.key).startsWith(METADATA_PREFIX)));
				};
				tx.onerror = () => fail(tx.error);
				tx.onabort = () => fail(tx.error || new Error('The IndexedDB read was aborted'));
			};
		};
		if (typeof indexedDB.databases === 'function') {
			indexedDB.databases().then(
				(dbs) => {
					if (dbs.some((d) => d.name === DB_NAME)) open();
					else resolve([]);
				},
				(e) => fail(e)
			);
		} else {
			open();
		}
	});
}

function writeMetadata(key, value) {
	return new Promise((resolve, reject) => {
		const req = indexedDB.open(DB_NAME, 1);
		req.onupgradeneeded = () => {
			if (!req.result.objectStoreNames.contains(STORE_NAME))
				req.result.createObjectStore(STORE_NAME);
		};
		req.onerror = () => reject(req.error);
		req.onsuccess = () => {
			const db = req.result;
			if (!db.objectStoreNames.contains(STORE_NAME)) {
				db.close();
				reject(new Error(DB_NAME + ' has no ' + STORE_NAME + ' store'));
				return;
			}
			const tx = db.transaction(STORE_NAME, 'readwrite');
			tx.objectStore(STORE_NAME).put(value, key);
			tx.oncomplete = () => {
				db.close();
				resolve();
			};
			tx.onerror = () => {
				db.close();
				reject(tx.error);
			};
			tx.onabort = () => {
				db.close();
				reject(tx.error || new Error('The IndexedDB write was aborted'));
			};
		};
	});
}

/**
 * Read every saved project and every metadata record into one bundle.
 *
 * @returns {Promise<object>} A complete bundle: { version, complete, origin,
 *   exportedAt, storeEmpty, projects: [{ id, files: [{ name, size, base64 }] }],
 *   metadata: [{ key, value }], summary: { projects, files, bytes, metadataRecords } }
 * @throws {RecoveryError} opfs-unsupported, opfs-unreadable or idb-unreadable.
 *   No bundle is returned in that case.
 */
export async function exportProjects() {
	requireOpfs('Export');
	const bundle = {
		version: 2,
		complete: true,
		origin: location.origin,
		exportedAt: new Date().toISOString(),
		storeEmpty: false,
		projects: [],
		metadata: []
	};

	let root;
	try {
		root = await navigator.storage.getDirectory();
	} catch (e) {
		throw new RecoveryError(
			'opfs-unreadable',
			'Export stopped: the browser would not open the project storage (' +
				describeError(e) +
				'). No backup was made.',
			e
		);
	}

	// Only a missing app folder means "nothing saved yet". Any other refusal
	// or read error stops the export.
	let projectsDir = null;
	try {
		const app = await root.getDirectoryHandle(APP_DIR);
		projectsDir = await app.getDirectoryHandle(PROJECTS_DIR);
	} catch (e) {
		if (!isMissing(e)) {
			throw new RecoveryError(
				'opfs-unreadable',
				'Export stopped: the browser would not open the saved-projects folder (' +
					describeError(e) +
					'). No backup was made.',
				e
			);
		}
	}

	if (projectsDir) {
		try {
			for await (const id of projectsDir.keys()) {
				const dir = await projectsDir.getDirectoryHandle(id);
				const files = [];
				for await (const name of dir.keys()) {
					const handle = await dir.getFileHandle(name);
					const bytes = new Uint8Array(await (await handle.getFile()).arrayBuffer());
					files.push({ name, size: bytes.length, base64: toBase64(bytes) });
				}
				bundle.projects.push({ id, files });
			}
		} catch (e) {
			throw new RecoveryError(
				'opfs-unreadable',
				'Export stopped: a saved project could not be read in full (' +
					describeError(e) +
					'). No backup was made, because a bundle with a project or a file missing is not a backup.',
				e
			);
		}
	}

	try {
		bundle.metadata = await readProjectMetadata();
	} catch (e) {
		throw new RecoveryError(
			'idb-unreadable',
			'Export stopped: the project list (IndexedDB) could not be read in full (' +
				describeError(e) +
				'). No backup was made, because projects restored without their list entries do not show up.',
			e
		);
	}

	let fileCount = 0;
	let byteCount = 0;
	for (const project of bundle.projects) {
		for (const file of project.files) {
			fileCount += 1;
			byteCount += file.size;
		}
	}
	bundle.summary = {
		projects: bundle.projects.length,
		files: fileCount,
		bytes: byteCount,
		metadataRecords: bundle.metadata.length
	};
	bundle.storeEmpty = bundle.summary.projects === 0 && bundle.summary.metadataRecords === 0;
	return bundle;
}

/**
 * Make the browser download a complete bundle as one JSON file.
 *
 * A bundle that is not complete is refused. An empty store is refused too,
 * unless options.allowEmpty is true: an empty file is not a backup.
 *
 * @param {object} bundle   What exportProjects() returned.
 * @param {object} [options] { filename?: string, allowEmpty?: boolean }
 * @returns {Promise<{ filename: string, bytes: number, summary: object }>}
 * @throws {RecoveryError} not-a-bundle or store-empty. No file is made in that case.
 */
export async function saveExportToFile(bundle, options) {
	const opts = options || {};
	assertCompleteBundle(bundle, 'Export to file');
	if (bundle.storeEmpty && !opts.allowEmpty) {
		throw new RecoveryError(
			'store-empty',
			'No file was made: this browser profile holds no saved projects on ' +
				bundle.origin +
				'. An empty file is not a backup. Check the address bar and the browser profile: ' +
				'projects are stored per address and per profile. Pass { allowEmpty: true } to make the empty file anyway.'
		);
	}
	const text = JSON.stringify(bundle);
	const blob = new Blob([text], { type: 'application/json' });
	const filename =
		opts.filename ||
		APP_DIR + '-projects-' + String(bundle.exportedAt).replace(/[:.]/g, '-') + '.json';
	const url = URL.createObjectURL(blob);
	const link = document.createElement('a');
	link.href = url;
	link.download = filename;
	document.body.appendChild(link);
	link.click();
	link.remove();
	setTimeout(() => URL.revokeObjectURL(url), 60000);
	return { filename, bytes: blob.size, summary: bundle.summary };
}

/**
 * Write a complete bundle back into the browser storage.
 *
 * Every file is decoded and checked against its recorded size before anything
 * is written, so a damaged bundle cannot leave half of it restored.
 *
 * @param {object} data   A bundle made by exportProjects().
 * @returns {Promise<{ projects: [{ id: string, files: string[] }], metadata: string[] }>}
 * @throws {RecoveryError} not-a-bundle, damaged-bundle or opfs-unsupported.
 */
export async function importProjects(data) {
	assertCompleteBundle(data, 'Import');
	requireOpfs('Import');
	if (!Array.isArray(data.projects) || !Array.isArray(data.metadata)) {
		throw new RecoveryError(
			'not-a-bundle',
			'Import did not run: the bundle has no projects list and no metadata list.'
		);
	}

	const plan = [];
	for (const project of data.projects) {
		assertPlainName(project && project.id, 'project id');
		const files = [];
		for (const file of project.files || []) {
			assertPlainName(file && file.name, 'file name');
			let bytes;
			try {
				bytes = fromBase64(file.base64);
			} catch (e) {
				throw new RecoveryError(
					'damaged-bundle',
					'Import did not run: file ' +
						file.name +
						' of project ' +
						project.id +
						' is not valid base64.',
					e
				);
			}
			if (typeof file.size === 'number' && file.size !== bytes.length) {
				throw new RecoveryError(
					'damaged-bundle',
					'Import did not run: file ' +
						file.name +
						' of project ' +
						project.id +
						' decodes to ' +
						bytes.length +
						' bytes, but the bundle records ' +
						file.size +
						'. The bundle was changed or cut short.'
				);
			}
			files.push({ name: file.name, bytes });
		}
		plan.push({ id: project.id, files });
	}

	const records = [];
	for (const record of data.metadata) {
		if (!record || typeof record.key !== 'string' || !record.key.startsWith(METADATA_PREFIX)) {
			throw new RecoveryError(
				'not-a-bundle',
				'Import did not run: a metadata record has a key outside ' + METADATA_PREFIX + '*.'
			);
		}
		records.push({ key: record.key, value: record.value });
	}

	const written = { projects: [], metadata: [] };
	const root = await navigator.storage.getDirectory();
	const app = await root.getDirectoryHandle(APP_DIR, { create: true });
	const projects = await app.getDirectoryHandle(PROJECTS_DIR, { create: true });
	for (const project of plan) {
		const dir = await projects.getDirectoryHandle(project.id, { create: true });
		const names = [];
		for (const file of project.files) {
			const handle = await dir.getFileHandle(file.name, { create: true });
			const writable = await handle.createWritable();
			await writable.write(file.bytes);
			await writable.close();
			names.push(file.name);
		}
		written.projects.push({ id: project.id, files: names });
	}
	for (const record of records) {
		await writeMetadata(record.key, record.value);
		written.metadata.push(record.key);
	}
	return written;
}
