import path from 'path';
import { defineConfig } from 'vitest/config';

export default defineConfig({
    resolve: { alias: { '@': path.resolve(import.meta.dirname, 'src') } },
    test: {
        environment: 'node',
        include: ['tests/**/*.test.ts'],
        setupFiles: ['tests/helpers/setup.ts'],
        coverage: {
            provider: 'v8',
            // Server-side code. React components and pages need a browser-style setup, not covered yet.
            include: ['src/lib/**', 'src/services/**', 'src/app/api/**', 'src/middleware.ts', 'src/config.ts'],
            reporter: ['text-summary', 'json-summary', 'lcov'],
            // A floor that only stops coverage from going backwards. Raise it as tests are added.
            thresholds: { lines: 10, statements: 10, functions: 13, branches: 10 },
        },
    },
});
