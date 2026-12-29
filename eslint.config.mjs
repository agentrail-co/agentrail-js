import eslintConfigPrettier from 'eslint-config-prettier';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  {
    ignores: [
      '**/dist/**',
      '**/node_modules/**',
      // A CLI oclif loads from disk in a test, written as one would ship it.
      'packages/cli-sdk/test/fixtures/**',
    ],
  },
  ...tseslint.configs.strictTypeChecked,
  ...tseslint.configs.stylisticTypeChecked,
  {
    languageOptions: {
      parserOptions: {
        projectService: { allowDefaultProject: ['*.mjs'] },
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      // Exhaustive switches over closed unions are the house style.
      '@typescript-eslint/switch-exhaustiveness-check': 'error',
      '@typescript-eslint/restrict-template-expressions': [
        'error',
        { allowNumber: true },
      ],
    },
  },
  {
    // What ships runs in customers' runtimes (Workers, Vercel's edge, Node,
    // browsers): the Fetch API and WebCrypto only.
    files: ['packages/{core,edge,browser}/src/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['node:*'],
              message:
                'The SDK runs where Node does not: use the Fetch API and WebCrypto.',
            },
          ],
        },
      ],
    },
  },
  {
    // `agentrail-node/gateway` works without `init`, so it loads neither
    // OpenTelemetry's SDK nor the modules here that do.
    files: ['packages/node/src/gateway.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              regex: '^(?!(?:node:async_hooks|@opentelemetry/api)$)',
              message:
                'The gateway entry point loads only OpenTelemetry’s API and node:async_hooks.',
            },
          ],
        },
      ],
    },
  },
  {
    files: ['**/*.mjs'],
    ...tseslint.configs.disableTypeChecked,
  },
  eslintConfigPrettier,
);
