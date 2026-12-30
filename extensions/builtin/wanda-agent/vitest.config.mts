import { defineConfig } from 'vitest/config';

export default defineConfig({
	test: {
		include: ['test/**/*.test.{ts,mjs}'],
		// The agent's processes are ended for real, and that can take seconds.
		testTimeout: 15_000,
		// Node loads the CommonJS files: through vitest, a file that a test imports and another requires is there twice.
		server: { deps: { external: [/\/wanda-agent\/[^/]+\.js$/] } },
	},
});
