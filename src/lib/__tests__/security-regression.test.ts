import { describe, it, expect, beforeEach, vi } from 'vitest';

/**
 * Security regression guards:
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
	const fixtureKey = 'synthetic browser credential';

	beforeEach(() => {
		localStorage.clear();
	});

	it('updateSettings holds keys in memory but never writes them to localStorage', async () => {
		vi.resetModules();
		const { appSettings, updateSettings } = await import('../stores/appSettingsStore.svelte');
		updateSettings({ apiKeys: { openai: fixtureKey } });
		expect(appSettings.apiKeys?.openai).toBe(fixtureKey);
		const stored = localStorage.getItem('voice-to-sculpture-settings') ?? '';
		expect(stored).not.toContain(fixtureKey);
		expect(stored).not.toContain('apiKey');
	});

	it('scrubs previously persisted keys from localStorage on load, keeping other settings', async () => {
		const encodedKey = btoa(fixtureKey);
		localStorage.setItem(
			'voice-to-sculpture-settings',
			JSON.stringify({
				graphicsQuality: 'high',
				apiKeyEncrypted: encodedKey,
				apiKeys: { openai: fixtureKey }
			})
		);
		vi.resetModules();
		await import('../stores/appSettingsStore.svelte');
		const stored = localStorage.getItem('voice-to-sculpture-settings') ?? '';
		expect(stored).not.toContain(fixtureKey);
		expect(stored).not.toContain('apiKeyEncrypted');
		expect(stored).not.toContain(encodedKey);
		expect(JSON.parse(stored).graphicsQuality).toBe('high');
	});
});
