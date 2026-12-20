/* ESLint config for the TypeScript app (ESLint 8 legacy format). */
module.exports = {
  root: true,
  parser: '@typescript-eslint/parser',
  parserOptions: { ecmaVersion: 2022, sourceType: 'module' },
  plugins: ['@typescript-eslint'],
  extends: ['eslint:recommended', 'plugin:@typescript-eslint/recommended'],
  env: { node: true, es2022: true },
  ignorePatterns: ['dist/', 'node_modules/', 'coverage/'],
  rules: {
    // A leading underscore marks a deliberately unused binding.
    '@typescript-eslint/no-unused-vars': [
      'error',
      {
        argsIgnorePattern: '^_',
        varsIgnorePattern: '^_',
        caughtErrorsIgnorePattern: '^_',
        destructuredArrayIgnorePattern: '^_',
        ignoreRestSiblings: true,
      },
    ],
    // Warn for now: removing `any` goes with the per-directory `strict`
    // follow-ups from F3, not with the lint gate.
    '@typescript-eslint/no-explicit-any': 'warn',
    // `while (true)` retry and prompt loops are intentional.
    'no-constant-condition': ['error', { checkLoops: false }],
  },
};
