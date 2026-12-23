import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';
import { fileURLToPath, URL } from 'node:url';

export default defineConfig({
    plugins: [react() as any],
    test: {
        globals: true,
        environment: 'jsdom',
        setupFiles: ['./src/test/setup.ts'],
        include: [
            'src/**/*.{test,spec}.{js,mjs,cjs,ts,mts,cts,jsx,tsx}',
            'evals/**/*.{test,spec}.{js,mjs,cjs,ts,mts,cts,jsx,tsx}',
        ],
        // Enable module isolation to prevent mock interference between test files
        isolate: true,
        pool: 'forks',
        coverage: {
            provider: 'v8',
            reporter: ['text', 'json', 'html'],
            // Count every source file, so an untested new module lowers the numbers.
            include: ['src/**/*.{ts,tsx}'],
            // Floor set about one point under the 2026-12 baseline (lines 71.3,
            // statements 69.2, functions 69.0, branches 63.7). Raise, do not lower.
            thresholds: { lines: 70, statements: 68, functions: 68, branches: 62 },
            exclude: [
                'node_modules/',
                'src/test/',
                '**/*.d.ts',
                'src/main.tsx',
                'src/vite-env.d.ts',
            ],
        },
    },
    resolve: {
        alias: {
            '@': fileURLToPath(new URL('./src', import.meta.url)),
        },
    },
});
