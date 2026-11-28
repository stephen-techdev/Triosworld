/**
 * Pre-bundle every edge function before the Vercel build.
 *
 * The gateway loads these bundles at runtime. Vercel functions execute from a
 * read-only package, so relying on first-request esbuild writes is unsafe.
 */
import { mkdir, readdir, stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const functionsDir = resolve(root, 'supabase', 'functions');
const buildDir = resolve(root, 'local', '.build');

const npmPlugin = {
  name: 'npm-specifiers',
  setup(build) {
    build.onResolve({ filter: /^npm:/ }, (args) => {
      let specifier = args.path.slice(4);
      const versionAt = specifier.lastIndexOf('@');
      if (versionAt > 0) specifier = specifier.slice(0, versionAt);
      return { path: specifier, external: true };
    });
  },
};

await mkdir(buildDir, { recursive: true });
const entries = await readdir(functionsDir, { withFileTypes: true });
let built = 0;

for (const entry of entries) {
  if (!entry.isDirectory()) continue;
  const input = resolve(functionsDir, entry.name, 'index.ts');
  try {
    await stat(input);
  } catch {
    continue;
  }
  await esbuild.build({
    absWorkingDir: root,
    entryPoints: [input],
    outfile: resolve(buildDir, `${entry.name}.mjs`),
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node20',
    logLevel: 'silent',
    plugins: [npmPlugin],
  });
  built += 1;
}

console.log(`✔ Prebuilt ${built} edge functions into local/.build`);
