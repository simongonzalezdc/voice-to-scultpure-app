import type { Page } from '@playwright/test';
import { expect, test } from './fixtures';

test.describe.configure({ timeout: 60000 });

async function openStudio(page: Page) {
	await page.addInitScript(() => {
		localStorage.setItem('voice-to-sculpture-settings', JSON.stringify({ graphicsQuality: 'low' }));
	});
	await page.goto('/');
	const hasWebGL2 = await page.evaluate(
		() => !!document.createElement('canvas').getContext('webgl2')
	);
	test.skip(!hasWebGL2, 'WebGL2 is required to mount the studio in this browser');
	await expect(page.getByText('Your sculpture is ready!')).toBeVisible({ timeout: 30000 });
}

async function pressSave(page: Page) {
	const notifications = page.getByRole('region', { name: 'Notifications' });
	// Capture the alert when it appears so the toast can dismiss on its normal timer.
	const feedback = await notifications.evaluateHandle((region) => ({
		message: new Promise<string>((resolve) => {
			const observer = new MutationObserver(() => {
				const alert = region.querySelector('[role="alert"]');
				if (alert) {
					observer.disconnect();
					resolve(alert.textContent ?? '');
				}
			});
			observer.observe(region, { childList: true, subtree: true });
		})
	}));
	await page.keyboard.press('ControlOrMeta+s');
	return feedback.evaluate(({ message }) => message);
}

test('the save shortcut writes the sculpture before reporting success', async ({ page }) => {
	await openStudio(page);
	expect(await pressSave(page)).toContain('Saved to this browser');

	const project = await page.evaluate(async () => {
		const root = await navigator.storage.getDirectory();
		const app = await root.getDirectoryHandle('voice-to-sculpture');
		const projects = await app.getDirectoryHandle('projects');
		const ids = await Array.fromAsync(projects.keys());
		const directory = await projects.getDirectoryHandle(ids[0]);
		const handle = await directory.getFileHandle('sculpture.json');
		const file = await handle.getFile();
		return { ids, sculpture: JSON.parse(await file.text()) };
	});

	expect(project.ids).toEqual([project.sculpture.id]);
	expect(project.sculpture.name).toBe('New Ceramic Sculpture');
	expect(project.sculpture.layers[0].data).toHaveLength(128);
	expect(project.sculpture.layers[0].mask).toEqual(Array(128).fill(1));
	expect(project.sculpture).not.toHaveProperty('audioBlob');
});

test('the save shortcut reports a failed browser write', async ({ page }) => {
	await page.addInitScript(() => {
		Object.defineProperty(navigator.storage, 'getDirectory', {
			value: async () => {
				throw new DOMException('Storage unavailable', 'NotAllowedError');
			}
		});
	});
	await openStudio(page);
	expect(await pressSave(page)).toContain('Save failed — use Export to keep your work');
	await expect(page.getByText('Saved to this browser', { exact: true })).toHaveCount(0);
});
