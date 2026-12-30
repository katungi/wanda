import cloudflare from '@cloudflare/oxlint-config';
import { defineConfig } from 'oxlint';

export default defineConfig({
	extends: [cloudflare],
	env: cloudflare.env,
	// media/vendor.js is a bundle of third-party packages (cgmanifest.json).
	ignorePatterns: [...cloudflare.ignorePatterns, 'media/vendor.js'],
	rules: {
		// Not evaluated yet.
		'no-promise-executor-return': 'off',
		'no-redeclare': 'off',
		'no-undef': 'off',
		'no-unused-expressions': 'off',
		'quality/no-array-filter-map': 'off',
		'typescript/no-floating-promises': 'off',
		'typescript/no-require-imports': 'off',
		'typescript/use-unknown-in-catch-callback-variable': 'off',
		'unicorn/consistent-function-scoping': 'off',
		'unicorn/no-hex-escape': 'off',
		'unicorn/numeric-separators-style': 'off',
		'unicorn/prefer-string-raw': 'off',
		'unicorn/prefer-string-replace-all': 'off',
	},
});
