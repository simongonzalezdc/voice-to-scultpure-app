import { afterEach, expect, it, vi } from 'vitest';
import { set } from 'idb-keyval';
import { loadProject, saveProject } from '$lib/storage/opfs';
import type { SculptureDefinition } from '$lib/types';

vi.mock('idb-keyval', () => ({ set: vi.fn() }));

afterEach(() => vi.unstubAllGlobals());

it('saves audio separately and restores the sculpture’s layer buffers', async () => {
	const audioBytes = Uint8Array.of(1, 2, 3);
	const audioBlob = new Blob([audioBytes], { type: 'audio/wav' });
	const sculpture: SculptureDefinition = {
		id: 'project-1',
		name: 'Test sculpture',
		createdAt: 42,
		physical: { height: 150, units: 'mm', orientation: 'vertical' },
		layers: [
			{
				id: 'base',
				name: 'Base',
				type: 'base',
				visible: true,
				locked: false,
				blendMode: 'overwrite',
				opacity: 1,
				data: Float32Array.of(0.5, 1),
				mask: Float32Array.of(1, 1)
			}
		],
		audioBlob
	};
	const files = new Map<string, string | Blob>();
	const directory = {
		getDirectoryHandle: async () => directory,
		getFileHandle: async (name: string) => ({
			createWritable: async () => ({
				write: async (value: string | Blob) => files.set(name, value),
				close: async () => {}
			}),
			getFile: async () => ({
				text: async () => files.get(name),
				arrayBuffer: async () => audioBytes.buffer
			})
		})
	};
	vi.stubGlobal('navigator', { storage: { getDirectory: async () => directory } });

	const id = await saveProject(sculpture, audioBlob);
	const saved = await loadProject(id);

	expect(files.get('audio.wav')).toBe(audioBlob);
	expect(set).toHaveBeenCalledWith('project-metadata-project-1', {
		id: 'project-1',
		name: sculpture.name,
		createdAt: sculpture.createdAt,
		sculptureId: 'project-1'
	});
	expect(saved.sculpture.layers).toEqual(sculpture.layers);
	expect(saved.sculpture).not.toHaveProperty('audioBlob');
	expect(saved.audioBlob).toMatchObject({ size: audioBytes.length, type: 'audio/wav' });

	const { audioBlob: _audioBlob, ...legacySculpture } = sculpture;
	files.set('sculpture.json', JSON.stringify(legacySculpture));
	await expect(loadProject(id)).resolves.toMatchObject({
		sculpture: { layers: sculpture.layers }
	});
});
