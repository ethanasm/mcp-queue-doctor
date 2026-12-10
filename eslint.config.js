import js from '@eslint/js';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  // agent/ is its own package with its own dependencies; it lints itself with
  // this same config (agent/eslint.config.js), so the server's lint never
  // depends on the agent being installed.
  { ignores: ['dist/**', 'coverage/**', 'node_modules/**', 'agent/**'] },
  js.configs.recommended,
  ...tseslint.configs.recommendedTypeChecked,
  {
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      /**
       * stdout is the JSON-RPC channel for the stdio transport. Anything
       * written there that is not a protocol message corrupts the stream and
       * disconnects the client, so diagnostics go through the stderr logger in
       * src/logger.ts instead.
       */
      'no-console': 'error',
      '@typescript-eslint/consistent-type-imports': 'error',
      '@typescript-eslint/no-floating-promises': 'error',
    },
  },
  {
    // The entry point owns process lifecycle and is the one place allowed to
    // write to a raw stream, because it must report config failures that
    // happen before the logger exists.
    files: ['src/index.ts'],
    rules: { 'no-console': 'off' },
  },
  {
    // The eval harness is a CLI that never speaks stdio MCP on its own stdout
    // (it is the client), so printing progress is fine there.
    files: ['eval/**/*.ts'],
    rules: { 'no-console': 'off' },
  },
  {
    files: ['eslint.config.js', 'vitest.config.ts', 'vitest.integration.config.ts'],
    ...tseslint.configs.disableTypeChecked,
  },
  {
    // Build/demo scripts are plain ESM outside the TypeScript project, and
    // they are CLIs: printing to the console is the point.
    files: ['examples/**/*.mjs', 'scripts/**/*.mjs'],
    ...tseslint.configs.disableTypeChecked,
    languageOptions: {
      ...tseslint.configs.disableTypeChecked.languageOptions,
      globals: { process: 'readonly', console: 'readonly' },
    },
    rules: { ...tseslint.configs.disableTypeChecked.rules, 'no-console': 'off' },
  },
);
