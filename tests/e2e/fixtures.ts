import { test as base } from '@playwright/test';

export { expect } from '@playwright/test';

export const test = base.extend({
	context: async ({ context }, use) => {
		await context.addInitScript(() => {
			Object.defineProperty(navigator.mediaDevices, 'getUserMedia', {
				value: async () => {
					throw new DOMException('Microphone access is disabled in tests', 'NotAllowedError');
				}
			});
		});
		await use(context);
	}
});
