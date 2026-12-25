import fs from 'node:fs';
import path from 'node:path';
import esbuild from 'esbuild';

const root = process.cwd();
const dist = path.join(root, 'dist');

fs.rmSync(dist, { recursive: true, force: true });
fs.mkdirSync(dist, { recursive: true });

await esbuild.build({
  entryPoints: [path.join(root, 'src/main.jsx')],
  bundle: true,
  minify: true,
  format: 'esm',
  jsx: 'automatic',
  outfile: path.join(dist, 'app.js'),
  define: {
    'process.env.NODE_ENV': '"production"',
  },
});

fs.copyFileSync(path.join(root, 'src/styles.css'), path.join(dist, 'styles.css'));
fs.copyFileSync(path.join(root, 'index.html'), path.join(dist, 'index.html'));
