import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
	resolve: { alias: { vscode: fileURLToPath(new URL('test/vscode.mjs', import.meta.url)) } },
	test: {
		include: ['test/**/*.test.ts'],
		// The agent's processes are ended for real, and that can take seconds.
		testTimeout: 15_000,
	},
});
