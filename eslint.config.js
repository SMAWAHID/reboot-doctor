import tseslint from 'typescript-eslint';

export default tseslint.config(
  { ignores: ['bin/**', 'node_modules/**'] },
  ...tseslint.configs.recommended,
);
