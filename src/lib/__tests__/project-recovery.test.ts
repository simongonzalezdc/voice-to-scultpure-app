import { describe, it, expect, vi, afterEach } from 'vitest';
import { readFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * The recovery module shipped in static/scripts/project-recovery.js is the
 * documented way to move saved projects out of (and back into) a browser.
 *
 * It is plain browser code with no build step, so it is exercised here by
 * reading the shipped file and running its functions against fake OPFS and
 * IndexedDB doubles. The doubles mimic the real APIs closely enough that a
 * regression in the module (a wrong path, a missing file, a lost metadata
 * record) fails here rather than in a user's browser.
 */

const MODULE_PATH = resolve(process.cwd(), 'static/scripts/project-recovery.js');

async function loadModule() {
	const source = readFileSync(MODULE_PATH, 'utf8');
	// The module is browser ESM with no imports of its own; evaluate it.
	const url = 'data:text/javascript;base64,' + Buffer.from(source).toString('base64');
	return import(/* @vite-ignore */ url);
}

interface FakeFile {
	kind: 'file';
	name: string;
	bytes: Uint8Array;
	/** File handle surface the module uses. */
	getFile(): Promise<{ arrayBuffer(): Promise<ArrayBuffer> }>;
	createWritable(): Promise<{
		write(chunk: Uint8Array): Promise<void>;
		close(): Promise<void>;
	}>;
}

/**
 * An in-memory FileSystemDirectoryHandle. The same object is the handle and
 * the tree, so a caller can both use it and inspect what it holds.
 */
function makeDir(name = 'root') {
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

	const dir = {
		kind: 'directory' as const,
		name,
		children,
		async *keys() {
			for (const key of children.keys()) yield key;
		},
		async getDirectoryHandle(child: string, opts?: { create?: boolean }) {
			const existing = children.get(child);
			if (existing && (existing as { kind: string }).kind === 'directory') return existing;
			if (existing) throw notFound(child);
			if (!opts?.create) throw notFound(child);
			const created = makeDir(child);
			children.set(child, created);
			return created;
		},
		async getFileHandle(child: string, opts?: { create?: boolean }) {
			const existing = children.get(child);
			if (existing && (existing as { kind: string }).kind === 'file') return existing;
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
async function writeFile(dir: ReturnType<typeof makeDir>, name: string, bytes: Uint8Array) {
	const handle = (await dir.getFileHandle(name, { create: true })) as FakeFile;
	handle.bytes = bytes;
}

/** A fake keyval-store over a plain Map, shaped like idb-keyval's database. */
function makeIdb(store: Map<string, unknown>) {
	const open = () => {
		const req: Record<string, unknown> = {};
		queueMicrotask(() => {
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
						onerror: null
					};
					// The caller assigns oncomplete after this returns, so fire it
					// on a later tick.
					setTimeout(() => (tx.oncomplete as (() => void) | null)?.(), 0);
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

describe('project recovery module', () => {
	afterEach(() => {
		vi.unstubAllGlobals();
	});

	it('ships the documented paths', () => {
		expect(existsSync(MODULE_PATH)).toBe(true);
		const src = readFileSync(MODULE_PATH, 'utf8');
		expect(src).toContain('export async function exportProjects');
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
		expect(bundle.projects).toHaveLength(1);
		expect(bundle.projects[0].id).toBe('s1');
		expect(bundle.projects[0].files.map((f) => f.name).sort()).toEqual([
			'audio.wav',
			'sculpture.json'
		]);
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
		expect(written.projects[0].id).toBe('s1');
		expect(written.projects[0].files.sort()).toEqual(['audio.wav', 'sculpture.json']);
		expect(written.metadata).toEqual(['project-metadata-s1']);

		// The restored bytes must equal the original bytes.
		const restored = await exportProjects();
		const originalByName = new Map(bundle.projects[0].files.map((f) => [f.name, f.base64]));
		for (const f of restored.projects[0].files) {
			expect(f.base64).toBe(originalByName.get(f.name));
		}
		expect(restored.metadata).toEqual(bundle.metadata);
	}, 20000);
});
