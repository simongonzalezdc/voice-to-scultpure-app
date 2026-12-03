import js from '@eslint/js';
import ts from 'typescript-eslint';
import svelte from 'eslint-plugin-svelte';
import prettier from 'eslint-config-prettier';
import globals from 'globals';

/** Flat-config migration of the former .eslintrc.cjs (eslint v10 dropped eslintrc). */
export default ts.config(
	js.configs.recommended,
	...ts.configs.recommended,
	...svelte.configs['flat/recommended'],
	prettier,
	...svelte.configs['flat/prettier'],
	{
		languageOptions: {
			globals: {
				...globals.browser,
				...globals.node
			}
		}
	},
	{
		files: ['**/*.svelte'],
		languageOptions: {
			parserOptions: {
				parser: ts.parser,
				extraFileExtensions: ['.svelte']
			}
		},
		rules: {
			// Forbid old Svelte syntax
			'no-restricted-syntax': [
				'error',
				{
					selector:
						'ExportNamedDeclaration[declaration.type="VariableDeclaration"] > VariableDeclaration > VariableDeclarator[id.name]',
					message: 'Use Svelte 5 runes: let { prop } = $props() instead of export let prop'
				}
			],
			'svelte/valid-compile': ['error', { ignoreWarnings: true }]
		}
	},
	{
		rules: {
			'@typescript-eslint/no-explicit-any': 'warn',
			'no-unused-vars': 'off',
			'@typescript-eslint/no-unused-vars': [
				'warn',
				{
					argsIgnorePattern: '^_',
					varsIgnorePattern: '^_'
				}
			],
			'prefer-const': 'warn',
			'no-case-declarations': 'warn',
			// New-in-v10 recommended rule; this codebase never linted under it.
			// Kept visible as a warning instead of failing the build.
			'preserve-caught-error': 'warn'
		}
	},
	{
		// Audio worklets run in a dedicated scope with these globals.
		files: ['**/*.worklet.js'],
		languageOptions: {
			globals: {
				AudioWorkletProcessor: 'readonly',
				registerProcessor: 'readonly',
				sampleRate: 'readonly'
			}
		}
	},
	{
		ignores: [
			'.svelte-kit/**',
			'.omx/**',
			'node_modules/**',
			'build/**',
			'test-results/**',
			'playwright-report/**',
			'*.config.js',
			'*.config.ts'
		]
	}
);
