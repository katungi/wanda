import cloudflare from '@cloudflare/oxlint-config';
import { recommended as effect } from '@effect/tsgo/oxlint-presets';
import { defineConfig } from 'oxlint';

export default defineConfig({
	extends: [cloudflare, effect],
	env: cloudflare.env,
	// media/vendor.js is a bundle of third-party packages (cgmanifest.json).
	ignorePatterns: [...cloudflare.ignorePatterns, 'media/vendor.js'],
	rules: {
		// Its only findings are JSON-RPC error codes (-32603), written as the specification writes them.
		'unicorn/numeric-separators-style': 'off',
		// It does not follow the `this` that Effect.gen and Effect.fn hand to a generator. TypeScript's noUnusedLocals does.
		'eslint/no-unused-private-class-members': 'off',
	},
	overrides: [
		{
			files: ['**/*.js'],
			rules: {
				// The fake agents of the tests are CommonJS scripts that Node runs as they are.
				'typescript/no-require-imports': 'off',
				// JavaScript has no annotation to write.
				'typescript/use-unknown-in-catch-callback-variable': 'off',
			},
		},
		{
			files: ['media/*.js'],
			globals: { acquireVsCodeApi: 'readonly' },
			rules: {
				// It is how the type of an event's target is told.
				'@nkzw/no-instanceof': 'off',
				// A page's script is one function, so that its helpers do not become globals of the page.
				'unicorn/consistent-function-scoping': 'off',
			},
		},
		{
			files: ['test/**'],
			rules: {
				// @effect/vitest marks all it exports as unstable.
				'effecttsgo/unstable-api-usage': 'off',
			},
		},
	],
});
