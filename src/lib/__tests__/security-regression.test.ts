import { describe, it, expect, beforeEach, vi } from 'vitest';

/**
 * Security regression guards (card t_8e2d7107):
 * - No Whisper upload path may be reintroduced in src/: the removed
 *   `transcribeWithWhisper` was dead code that would POST the user's audio
 *   blob to OpenAI with no consent gate.
 * - API keys must never be written to localStorage: the old btoa round-trip
 *   was encoding, not encryption. Keys are session-only state.
 */

describe('voice upload removal', () => {
	it('src contains no transcribeWithWhisper or OpenAI transcriptions endpoint', async () => {
		const { readFileSync, readdirSync } = await import('node:fs');
		const { join } = await import('node:path');
		const offenders: string[] = [];
		const walk = (dir: string): void => {
			for (const entry of readdirSync(dir, { withFileTypes: true })) {
				if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
				const p = join(dir, entry.name);
				if (entry.isDirectory()) {
					if (entry.name === '__tests__') continue; // this guard's own regexes live here
					walk(p);
				} else if (/\.(ts|js|svelte)$/.test(entry.name)) {
					const src = readFileSync(p, 'utf8');
					if (/transcribeWithWhisper|v1\/audio\/transcriptions/.test(src)) {
						offenders.push(p);
					}
				}
			}
		};
		walk(join(process.cwd(), 'src'));
		expect(offenders).toEqual([]);
	});
});

describe('API key storage', () => {
	beforeEach(() => {
		localStorage.clear();
	});

	it('updateSettings holds keys in memory but never writes them to localStorage', async () => {
		vi.resetModules();
		const { appSettings, updateSettings } = await import('../stores/appSettingsStore.svelte');
		updateSettings({ apiKeys: { openai: 'sk-unit-test-not-a-real-key' } });
		expect(appSettings.apiKeys?.openai).toBe('sk-unit-test-not-a-real-key');
		const stored = localStorage.getItem('voice-to-sculpture-settings') ?? '';
		expect(stored).not.toContain('sk-unit-test-not-a-real-key');
		expect(stored).not.toContain('apiKey');
	});

	it('scrubs previously persisted keys from localStorage on load, keeping other settings', async () => {
		localStorage.setItem(
			'voice-to-sculpture-settings',
			JSON.stringify({
				graphicsQuality: 'high',
				// btoa('sk-unit-test-not-a-real-key') — a fake key, as persisted by older builds
				apiKeyEncrypted: 'c2stdW5pdC10ZXN0LW5vdC1hLXJlYWwta2V5',
				apiKeys: { openai: 'sk-unit-test-not-a-real-key' }
			})
		);
		vi.resetModules();
		await import('../stores/appSettingsStore.svelte');
		const stored = localStorage.getItem('voice-to-sculpture-settings') ?? '';
		expect(stored).not.toContain('sk-unit-test-not-a-real-key');
		expect(stored).not.toContain('apiKeyEncrypted');
		expect(stored).not.toContain('c2stdW5pdC10ZXN0');
		expect(JSON.parse(stored).graphicsQuality).toBe('high');
	});
});
