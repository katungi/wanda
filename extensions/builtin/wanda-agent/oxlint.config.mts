import cloudflare from '@cloudflare/oxlint-config';
import { defineConfig } from 'oxlint';

export default defineConfig({
	extends: [cloudflare],
	env: cloudflare.env,
	// media/vendor.js is a bundle of third-party packages (cgmanifest.json).
	ignorePatterns: [...cloudflare.ignorePatterns, 'media/vendor.js'],
	rules: {
		// Its only findings are JSON-RPC error codes (-32603), written as the specification writes them.
		'unicorn/numeric-separators-style': 'off',
	},
	overrides: [
		{
			files: ['**/*.js'],
			rules: {
				// These files are CommonJS. The rule holds for the ones that become TypeScript.
				'typescript/no-require-imports': 'off',
				// JavaScript has no annotation to write.
				'typescript/use-unknown-in-catch-callback-variable': 'off',
			},
		},
		{
			files: ['media/*.js'],
			globals: { acquireVsCodeApi: 'readonly' },
			rules: {
				// A page's script is one function, so that its helpers do not become globals of the page.
				'unicorn/consistent-function-scoping': 'off',
			},
		},
		{ files: ['test/*.test.js'], globals: { Bun: 'readonly' } },
	],
});
