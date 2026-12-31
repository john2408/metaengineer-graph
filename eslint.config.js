import js from '@eslint/js';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  {
    ignores: [
      'dist/**',
      'node_modules/**',
      '.superpowers/**',
      'website/dist/**',
      'website/.astro/**',
      'examples/bike-shop/site/**', // Preserve the bundled demo site as shipped.
      'examples/bike-shop-live/fixtures/page-*/**', // Browser pages in the site's style.
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ['**/*.mjs'],
    languageOptions: {
      globals: {
        process: 'readonly',
        console: 'readonly',
        fetch: 'readonly',
        setTimeout: 'readonly',
        URL: 'readonly',
      },
    },
  },
);
