import { describe, it, expect, vi, afterEach } from 'vitest';
import { readFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { runInNewContext } from 'node:vm';

/**
 * The recovery module shipped in static/scripts/project-recovery.js is the
 * documented way to move saved projects out of (and back into) a browser.
 *
 * It is plain browser code with no build step, so it is exercised here by
 * reading the shipped file and running its functions against fake OPFS and
 * IndexedDB doubles. The doubles mimic the real APIs closely enough that a
 * regression in the module (a wrong path, a missing file, a lost metadata
 * record) fails here rather than in a user's browser.
 *
 * The second group of tests is the regression guard for the review finding on
 * this module: an export that cannot read everything must fail, never return
 * a bundle that looks normal. The real-browser runs of the same failure
 * cases are in docs/ROLLBACK-RECOVERY.md.
 */

const MODULE_PATH = resolve(process.cwd(), 'static/scripts/project-recovery.js');
const DOC_PATH = resolve(process.cwd(), 'docs/ROLLBACK-RECOVERY.md');

interface ExportedFile {
	name: string;
	size: number;
	base64: string;
}

interface BundleSummary {
	projects: number;
	files: number;
	bytes: number;
	metadataRecords: number;
}

/** The bundle shape exportProjects() returns, as the document describes it. */
interface ExportedBundle {
	version: number;
	complete: boolean;
	origin: string;
	exportedAt: string;
	storeEmpty: boolean;
	projects: { id: string; files: ExportedFile[] }[];
	metadata: { key: string; value: unknown }[];
	summary: BundleSummary;
}

/** What the shipped module exports. It is loaded from a data: URL, so it arrives untyped. */
interface RecoveryModule {
	exportProjects(): Promise<ExportedBundle>;
	saveExportToFile(
		bundle: ExportedBundle,
		options?: { filename?: string; allowEmpty?: boolean }
	): Promise<{ filename: string; bytes: number; summary: BundleSummary }>;
	importProjects(data: unknown): Promise<{
		projects: { id: string; files: string[] }[];
		metadata: string[];
	}>;
}

async function loadModule(): Promise<RecoveryModule> {
	const source = readFileSync(MODULE_PATH, 'utf8');
	// The module is browser ESM with no imports of its own; evaluate it.
	const url = 'data:text/javascript;base64,' + Buffer.from(source).toString('base64');
	return import(/* @vite-ignore */ url) as Promise<RecoveryModule>;
}

interface FakeFile {
	kind: 'file';
	name: string;
	bytes: Uint8Array;
	/** File handle surface the module uses. */
	getFile(): Promise<{ arrayBuffer(): Promise<ArrayBufferLike> }>;
	createWritable(): Promise<{
		write(chunk: Uint8Array): Promise<void>;
		close(): Promise<void>;
	}>;
}

interface FakeDir {
	kind: 'directory';
	name: string;
	children: Map<string, unknown>;
	keys(): AsyncGenerator<string, void, undefined>;
	getDirectoryHandle(child: string, opts?: { create?: boolean }): Promise<FakeDir>;
	getFileHandle(child: string, opts?: { create?: boolean }): Promise<FakeFile>;
}

/**
 * An in-memory FileSystemDirectoryHandle. The same object is the handle and
 * the tree, so a caller can both use it and inspect what it holds.
 */
function makeDir(name = 'root'): FakeDir {
	const children = new Map<string, unknown>();

	const notFound = (what: string) => {
		const err = new Error(`NotFoundError: ${what}`);
		err.name = 'NotFoundError';
		return err;
	};

	const makeFile = (child: string): FakeFile => {
		const file: FakeFile = {
			kind: 'file',
			name: child,
			bytes: new Uint8Array(0),
			async getFile() {
				return {
					async arrayBuffer() {
						return file.bytes.buffer.slice(
							file.bytes.byteOffset,
							file.bytes.byteOffset + file.bytes.byteLength
						);
					}
				};
			},
			async createWritable() {
				let pending = new Uint8Array(0);
				return {
					async write(chunk: Uint8Array) {
						const merged = new Uint8Array(pending.length + chunk.length);
						merged.set(pending, 0);
						merged.set(chunk, pending.length);
						pending = merged;
					},
					async close() {
						file.bytes = pending;
					}
				};
			}
		};
		return file;
	};

	const dir: FakeDir = {
		kind: 'directory',
		name,
		children,
		async *keys() {
			for (const key of children.keys()) yield key;
		},
		async getDirectoryHandle(child: string, opts?: { create?: boolean }) {
			const existing = children.get(child);
			if (existing && (existing as { kind: string }).kind === 'directory') {
				return existing as FakeDir;
			}
			if (existing) throw notFound(child);
			if (!opts?.create) throw notFound(child);
			const created = makeDir(child);
			children.set(child, created);
			return created;
		},
		async getFileHandle(child: string, opts?: { create?: boolean }) {
			const existing = children.get(child);
			if (existing && (existing as { kind: string }).kind === 'file') {
				return existing as FakeFile;
			}
			if (existing) throw notFound(child);
			if (!opts?.create) throw notFound(child);
			const created = makeFile(child);
			children.set(child, created);
			return created;
		}
	};

	return dir;
}

/** Add a file with known bytes to a fake directory. */
async function writeFile(dir: FakeDir, name: string, bytes: Uint8Array) {
	const handle = (await dir.getFileHandle(name, { create: true })) as FakeFile;
	handle.bytes = bytes;
}

/**
 * A fake keyval-store over a plain Map, shaped like idb-keyval's database.
 * `failOpen` makes open() fail; `abortReads` aborts the read transaction.
 */
function makeIdb(
	store: Map<string, unknown>,
	opts: { failOpen?: boolean; abortReads?: boolean } = {}
) {
	const open = () => {
		const req: Record<string, unknown> = {};
		queueMicrotask(() => {
			if (opts.failOpen) {
				req.error = Object.assign(new Error('The database cannot be opened.'), {
					name: 'UnknownError'
				});
				(req.onerror as (() => void) | null)?.();
				return;
			}
			req.result = {
				objectStoreNames: { contains: () => true },
				close() {},
				transaction() {
					const tx: Record<string, unknown> = {
						objectStore() {
							return {
								getAllKeys() {
									return { result: [...store.keys()] };
								},
								getAll() {
									return { result: [...store.values()] };
								},
								put(value: unknown, key: string) {
									store.set(key, value);
								}
							};
						},
						oncomplete: null,
						onerror: null,
						onabort: null
					};
					// The caller assigns oncomplete after this returns, so fire it
					// on a later tick.
					setTimeout(() => {
						if (opts.abortReads) (tx.onabort as (() => void) | null)?.();
						else (tx.oncomplete as (() => void) | null)?.();
					}, 0);
					return tx;
				}
			};
			(req.onsuccess as (() => void) | null)?.();
		});
		return req;
	};
	return {
		async databases() {
			return [{ name: 'keyval-store' }];
		},
		open
	};
}

interface RecoveryErrorLike extends Error {
	code?: string;
}

/** What a call returned: a value, or an error. Never both. */
type Outcome = { resolved: true; value: unknown } | { resolved: false; error: RecoveryErrorLike };

async function outcome(p: Promise<unknown>): Promise<Outcome> {
	return p.then(
		(value) => ({ resolved: true as const, value }),
		(error: RecoveryErrorLike) => ({ resolved: false as const, error })
	);
}

/** The error of a call that was expected to reject. Fails the test if it did not reject. */
function failure(result: Outcome): RecoveryErrorLike {
	if (result.resolved) throw new Error('the call was expected to reject, but it returned a value');
	return result.error;
}

const denied = () =>
	Object.assign(new Error('The user denied permission to access the database.'), {
		name: 'NotAllowedError'
	});

const stubStorage = (getDirectory: () => Promise<unknown>) =>
	vi.stubGlobal('navigator', { storage: { getDirectory } });

const metadataRecords = () =>
	new Map<string, unknown>([
		['project-metadata-s1', { id: 's1', name: 'Test', createdAt: 1, sculptureId: 's1' }]
	]);

/** One saved project in a fresh tree, returned with its own directory handle. */
async function savedProject() {
	const tree = makeDir();
	const app = await tree.getDirectoryHandle('voice-to-sculpture', { create: true });
	const projects = await app.getDirectoryHandle('projects', { create: true });
	const project = await projects.getDirectoryHandle('s1', { create: true });
	await writeFile(project, 'sculpture.json', new TextEncoder().encode('{"id":"s1"}'));
	await writeFile(project, 'audio.wav', new Uint8Array([1, 2, 3, 4, 5]));
	return { tree, project };
}

const fullFile = (): ExportedFile => ({
	name: 'sculpture.json',
	size: 11,
	base64: 'eyJpZCI6InMxIn0='
});

/** A complete, non-empty bundle in the shape exportProjects() returns. */
const fullBundle = (): ExportedBundle => ({
	version: 2,
	complete: true,
	origin: 'http://localhost:3000',
	exportedAt: '2026-12-07T00:00:00.000Z',
	storeEmpty: false,
	projects: [
		{ id: 's1', files: [{ name: 'sculpture.json', size: 11, base64: 'eyJpZCI6InMxIn0=' }] }
	],
	metadata: [{ key: 'project-metadata-s1', value: { id: 's1' } }],
	summary: { projects: 1, files: 1, bytes: 11, metadataRecords: 1 }
});

/** A page with one anchor, so a download can be counted. */
function stubDownloadPage() {
	const link = { href: '', download: '', click: vi.fn(), remove: vi.fn() };
	vi.stubGlobal('document', { body: { appendChild: vi.fn() }, createElement: () => link });
	return link;
}

describe('project recovery module', () => {
	afterEach(() => {
		vi.unstubAllGlobals();
	});

	it('ships the documented paths', () => {
		expect(existsSync(MODULE_PATH)).toBe(true);
		const src = readFileSync(MODULE_PATH, 'utf8');
		expect(src).toContain('export async function exportProjects');
		expect(src).toContain('export async function saveExportToFile');
		expect(src).toContain('export async function importProjects');
		// The paths the app writes must be the paths the module reads.
		expect(src).toContain("'voice-to-sculpture'");
		expect(src).toContain("'projects'");
		expect(src).toContain('project-metadata-');
	});

	it('exports project files and metadata, and re-imports them byte-identically', async () => {
		const { exportProjects, importProjects } = await loadModule();

		const json = new TextEncoder().encode(
			JSON.stringify({ id: 's1', layers: [{ data: [0.25, 0.85] }] })
		);
		const audio = new Uint8Array([1, 2, 3, 4, 5]);

		const tree = makeDir();
		const app = await tree.getDirectoryHandle('voice-to-sculpture', { create: true });
		const projects = await app.getDirectoryHandle('projects', { create: true });
		const project = await projects.getDirectoryHandle('s1', { create: true });
		await writeFile(project, 'sculpture.json', json);
		await writeFile(project, 'audio.wav', audio);

		const store = new Map<string, unknown>([
			['project-metadata-s1', { id: 's1', name: 'Test', createdAt: 1, sculptureId: 's1' }]
		]);

		vi.stubGlobal('location', { origin: 'http://localhost:3000' });
		vi.stubGlobal('navigator', {
			storage: {
				async getDirectory() {
					return tree;
				}
			}
		});
		vi.stubGlobal('indexedDB', makeIdb(store));

		const bundle = await exportProjects();
		expect(bundle.origin).toBe('http://localhost:3000');
		expect(bundle.complete).toBe(true);
		expect(bundle.storeEmpty).toBe(false);
		expect(bundle.summary).toEqual({
			projects: 1,
			files: 2,
			bytes: json.length + 5,
			metadataRecords: 1
		});
		expect(bundle.projects).toHaveLength(1);
		const [exported] = bundle.projects;
		expect(exported?.id).toBe('s1');
		expect(exported?.files.map((f) => f.name).sort()).toEqual(['audio.wav', 'sculpture.json']);
		expect(bundle.metadata.map((m) => m.key)).toEqual(['project-metadata-s1']);

		// Round trip: import into a clean tree and export again.
		const clean = makeDir();
		vi.stubGlobal('navigator', {
			storage: {
				async getDirectory() {
					return clean;
				}
			}
		});

		const written = await importProjects(bundle);
		expect(written.projects).toHaveLength(1);
		const [writtenProject] = written.projects;
		expect(writtenProject?.id).toBe('s1');
		expect(writtenProject?.files.slice().sort()).toEqual(['audio.wav', 'sculpture.json']);
		expect(written.metadata).toEqual(['project-metadata-s1']);

		// The restored bytes must equal the original bytes.
		const restored = await exportProjects();
		const originalByName = new Map(exported?.files.map((f) => [f.name, f.base64]));
		for (const f of restored.projects[0]?.files ?? []) {
			expect(f.base64).toBe(originalByName.get(f.name));
		}
		expect(restored.metadata).toEqual(bundle.metadata);
	}, 20000);
});

describe('project recovery module: an export that cannot read everything fails, it never returns a partial bundle', () => {
	afterEach(() => {
		vi.unstubAllGlobals();
	});

	it('throws instead of returning an empty bundle when the browser refuses OPFS (review finding on PR #65)', async () => {
		const { exportProjects } = await loadModule();
		vi.stubGlobal('location', { origin: 'http://localhost:3000' });
		stubStorage(async () => {
			throw denied();
		});
		vi.stubGlobal('indexedDB', makeIdb(new Map()));

		const result = await outcome(exportProjects());
		expect(failure(result)).toMatchObject({ name: 'RecoveryError', code: 'opfs-unreadable' });
		expect(failure(result).message).toContain('NotAllowedError');
		expect(failure(result).message).toContain('No backup was made');
	});

	it('throws opfs-unsupported when the browser or the address hides navigator.storage.getDirectory', async () => {
		const { exportProjects } = await loadModule();
		vi.stubGlobal('location', { origin: 'http://192.168.1.10:5173' });
		vi.stubGlobal('navigator', {});
		const noStorage = await outcome(exportProjects());
		expect(noStorage).toMatchObject({ resolved: false, error: { code: 'opfs-unsupported' } });

		vi.stubGlobal('navigator', { storage: {} });
		const noGetDirectory = await outcome(exportProjects());
		expect(noGetDirectory).toMatchObject({ resolved: false, error: { code: 'opfs-unsupported' } });
	});

	it('throws when one saved file cannot be read, instead of returning the other projects', async () => {
		const { exportProjects } = await loadModule();
		const { tree, project } = await savedProject();
		const audio = (await project.getFileHandle('audio.wav')) as FakeFile;
		audio.getFile = async () => {
			throw Object.assign(new Error('A disk read failed.'), { name: 'UnknownError' });
		};
		vi.stubGlobal('location', { origin: 'http://localhost:3000' });
		stubStorage(async () => tree);
		vi.stubGlobal('indexedDB', makeIdb(metadataRecords()));

		const result = await outcome(exportProjects());
		expect(failure(result).code).toBe('opfs-unreadable');
		expect(failure(result).message).toContain('UnknownError');
	});

	it('throws idb-unreadable when the project list cannot be opened', async () => {
		const { exportProjects } = await loadModule();
		const { tree } = await savedProject();
		vi.stubGlobal('location', { origin: 'http://localhost:3000' });
		stubStorage(async () => tree);
		vi.stubGlobal('indexedDB', makeIdb(metadataRecords(), { failOpen: true }));

		const result = await outcome(exportProjects());
		expect(result).toMatchObject({ resolved: false, error: { code: 'idb-unreadable' } });
	});

	it('throws idb-unreadable when the project list read is aborted', async () => {
		const { exportProjects } = await loadModule();
		const { tree } = await savedProject();
		vi.stubGlobal('location', { origin: 'http://localhost:3000' });
		stubStorage(async () => tree);
		vi.stubGlobal('indexedDB', makeIdb(metadataRecords(), { abortReads: true }));

		const result = await outcome(exportProjects());
		expect(result).toMatchObject({ resolved: false, error: { code: 'idb-unreadable' } });
	});

	it('keeps "nothing saved yet" apart from a failure: an empty store is a complete, empty bundle', async () => {
		const { exportProjects } = await loadModule();
		vi.stubGlobal('location', { origin: 'http://localhost:3000' });
		stubStorage(async () => makeDir());
		vi.stubGlobal('indexedDB', makeIdb(new Map()));

		const bundle = await exportProjects();
		expect(bundle).toMatchObject({
			complete: true,
			storeEmpty: true,
			projects: [],
			metadata: [],
			summary: { projects: 0, files: 0, bytes: 0, metadataRecords: 0 }
		});
	});
});

describe('project recovery module: saveExportToFile', () => {
	afterEach(() => {
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
		vi.useRealTimers();
	});

	it('downloads a complete bundle and reports the file name and its size', async () => {
		const { saveExportToFile } = await loadModule();
		vi.useFakeTimers();
		const link = stubDownloadPage();
		const createUrl = vi.spyOn(URL, 'createObjectURL');

		const saved = await saveExportToFile(fullBundle());
		expect(saved).toEqual({
			filename: 'voice-to-sculpture-projects-2026-12-07T00-00-00-000Z.json',
			bytes: new Blob([JSON.stringify(fullBundle())]).size,
			summary: { projects: 1, files: 1, bytes: 11, metadataRecords: 1 }
		});
		expect(createUrl).toHaveBeenCalledTimes(1);
		expect(link.href).toMatch(/^blob:/);
		expect(link.download).toBe(saved.filename);
		expect(link.click).toHaveBeenCalledTimes(1);
	});

	it('refuses an empty store by default, so an empty file cannot pass for a backup', async () => {
		const { saveExportToFile } = await loadModule();
		vi.useFakeTimers();
		const link = stubDownloadPage();

		const empty = {
			...fullBundle(),
			storeEmpty: true,
			projects: [],
			metadata: [],
			summary: { projects: 0, files: 0, bytes: 0, metadataRecords: 0 }
		};
		const refused = failure(await outcome(saveExportToFile(empty)));
		expect(refused.code).toBe('store-empty');
		expect(refused.message).toContain('http://localhost:3000');
		expect(link.click).not.toHaveBeenCalled();

		await saveExportToFile(empty, { allowEmpty: true });
		expect(link.click).toHaveBeenCalledTimes(1);
	});

	it('refuses the bundle shape the first draft of this module produced (version 1 with opfsError)', async () => {
		const { saveExportToFile, importProjects } = await loadModule();
		vi.useFakeTimers();
		const link = stubDownloadPage();
		const firstDraft = {
			version: 1,
			origin: 'http://localhost:3000',
			exportedAt: '2026-12-07T00:00:00.000Z',
			projects: [],
			metadata: [],
			opfsError: 'NotAllowedError'
		};

		const download = failure(
			await outcome(saveExportToFile(firstDraft as unknown as ExportedBundle))
		);
		expect(download.code).toBe('not-a-bundle');
		expect(download.message).toContain('NotAllowedError');
		expect(link.click).not.toHaveBeenCalled();

		const restore = await outcome(importProjects(firstDraft));
		expect(restore).toMatchObject({ resolved: false, error: { code: 'not-a-bundle' } });
	});
});

describe('project recovery module: importProjects checks the whole bundle before it writes', () => {
	afterEach(() => {
		vi.unstubAllGlobals();
	});

	/** Import into a clean tree, then report what the tree holds. */
	async function importIntoCleanStore(bundle: unknown) {
		const { exportProjects, importProjects } = await loadModule();
		const clean = makeDir();
		vi.stubGlobal('location', { origin: 'http://localhost:3000' });
		stubStorage(async () => clean);
		vi.stubGlobal('indexedDB', makeIdb(new Map()));
		const result = await outcome(importProjects(bundle as object));
		const after = clean.children.has('voice-to-sculpture') ? await exportProjects() : null;
		return { result, after };
	}

	it('refuses a file that was cut short, and writes nothing', async () => {
		const cut: ExportedBundle = {
			...fullBundle(),
			projects: [{ id: 's1', files: [{ ...fullFile(), base64: 'eyJpZCI' }] }]
		};
		const { result, after } = await importIntoCleanStore(cut);
		expect(failure(result).code).toBe('damaged-bundle');
		expect(failure(result).message).toContain('records 11');
		expect(after).toBeNull();
	});

	it('refuses a project id or file name that is not a plain name', async () => {
		const bundle = fullBundle();
		const slash = { ...bundle, projects: [{ id: '../escape', files: [] }] };
		expect(await importIntoCleanStore(slash)).toMatchObject({
			result: { resolved: false, error: { code: 'not-a-bundle' } },
			after: null
		});
	});

	it('refuses a metadata record outside project-metadata-*', async () => {
		const bundle = fullBundle();
		const other = { ...bundle, metadata: [{ key: 'settings', value: {} }] };
		expect(await importIntoCleanStore(other)).toMatchObject({
			result: { resolved: false, error: { code: 'not-a-bundle' } },
			after: null
		});
	});
});

describe('the recovery document and the shipped helper agree', () => {
	const moduleSource = () => readFileSync(MODULE_PATH, 'utf8');
	const doc = () => readFileSync(DOC_PATH, 'utf8');

	it('the helper can be pasted into a String.raw template literal unchanged', () => {
		const src = moduleSource();
		expect(src).not.toContain('`');
		expect(src).not.toContain('${');
		// The paste the document describes: the file text inside backticks.
		const pasted = runInNewContext('String.raw`' + src + '`', { String });
		expect(pasted).toBe(src);
	});

	it('the document no longer carries a hand copy of the helper', () => {
		expect(doc()).not.toContain('async function exportProjects()');
		expect(doc()).toContain("await import('/scripts/project-recovery.js')");
	});

	it('every failure the helper can raise is named in the document', () => {
		const codes = [...moduleSource().matchAll(/RecoveryError\(\s*'([a-z-]+)'/g)].map((m) => m[1]);
		expect([...new Set(codes)].sort()).toEqual([
			'damaged-bundle',
			'idb-unreadable',
			'not-a-bundle',
			'opfs-unreadable',
			'opfs-unsupported',
			'store-empty'
		]);
		for (const code of new Set(codes)) {
			expect(doc()).toContain(code);
		}
	});
});
