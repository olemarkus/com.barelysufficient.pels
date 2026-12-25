// Builds the standalone web app into `dist-remote/`, laid out as it is published:
//
//   index.html, launcher.js     the Homey list; works for every PELS version
//   sw.js                       the service worker: shows PELS's notifications,
//                               scope /app/; no fetch handler, no cache
//   manifest.webmanifest,       what makes the web app installable
//   webapp-icons/
//   versions.json               the PELS versions that have a build
//   v<version>/                 the settings UI of this PELS version
//
// A build is the same shell and styles as the Homey settings page, with
// Homey's injected `/homey.js` + `script.js` replaced by one `remote.js` that
// brings its own Web API client. The site takes the launcher from main and
// each `v<version>/` from that version's release tag (see
// `scripts/assemble-webapp-site.mjs`); `dist-remote/` holds only the current
// version. It is never copied into the Homey app.
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const packageDir = path.resolve(scriptDir, '..');
const repoDir = path.resolve(packageDir, '..', '..');
const publicDir = path.join(packageDir, 'public');
const distDir = path.join(packageDir, 'dist');
const outDir = path.join(packageDir, 'dist-remote');

const { version } = JSON.parse(await fs.readFile(path.join(repoDir, '.homeycompose', 'app.json'), 'utf8'));
const versionDir = path.join(outDir, `v${version}`);

const HOMEY_SCRIPTS = '<script src="/homey.js" data-origin="settings"></script>\n  <script src="./script.js"></script>';
const SETTINGS_STYLESHEET = '<link rel="stylesheet" href="./style.css">';
// A build page belongs to the installed app too, so it names the manifest one
// level up. Each release adds a near-identical build that shows nothing without
// a Homey, so builds stay out of search results; the launcher at /app/ is the
// page to find.
const BUILD_HEAD = [
  '<meta name="theme-color" content="#0c111b">',
  '<meta name="robots" content="noindex">',
  '<link rel="manifest" href="../manifest.webmanifest">',
  '<link rel="icon" href="../webapp-icons/icon-192.png" type="image/png">',
  '<link rel="apple-touch-icon" href="../webapp-icons/apple-touch-icon.png">',
  SETTINGS_STYLESHEET,
  '<link rel="stylesheet" href="./webapp.css">',
].join('\n  ');

const bundle = (entry, outfile, define = {}) => build({
  entryPoints: [path.join(packageDir, 'src', 'remote', entry)],
  bundle: true,
  outfile,
  format: 'iife',
  target: 'es2020',
  minify: true,
  jsx: 'automatic',
  jsxImportSource: 'preact',
  logLevel: 'warning',
  define,
});

// The stylesheet imports the generated design tokens, so both come from the built dist/.
const copyStyles = async (dir) => {
  for (const file of ['style.css', 'tokens.css']) {
    await fs.copyFile(path.join(distDir, file), path.join(dir, file));
  }
  await fs.copyFile(path.join(publicDir, 'webapp.css'), path.join(dir, 'webapp.css'));
};

await fs.rm(outDir, { recursive: true, force: true });
await fs.mkdir(versionDir, { recursive: true });

await bundle('launcherEntry.ts', path.join(outDir, 'launcher.js'));
// At the root with the launcher, not in a build: its scope is the whole web app,
// and it must work for every PELS version.
await bundle('serviceWorkerEntry.ts', path.join(outDir, 'sw.js'));
await fs.copyFile(path.join(publicDir, 'webapp-launcher.html'), path.join(outDir, 'index.html'));
await copyStyles(outDir);
await fs.copyFile(path.join(publicDir, 'webapp.webmanifest'), path.join(outDir, 'manifest.webmanifest'));
await fs.cp(path.join(publicDir, 'webapp-icons'), path.join(outDir, 'webapp-icons'), { recursive: true });
await fs.writeFile(path.join(outDir, 'versions.json'), `${JSON.stringify([version])}\n`);

await bundle('remoteEntry.ts', path.join(versionDir, 'remote.js'), {
  __PELS_WEB_APP_VERSION__: JSON.stringify(version),
});
const html = await fs.readFile(path.join(publicDir, 'index.html'), 'utf8');
if (!html.includes(HOMEY_SCRIPTS) || !html.includes(SETTINGS_STYLESHEET)) {
  throw new Error('public/index.html no longer loads style.css, /homey.js and script.js as build-remote expects');
}
await fs.writeFile(
  path.join(versionDir, 'index.html'),
  html
    .replace(HOMEY_SCRIPTS, '<script src="./remote.js"></script>')
    .replace(SETTINGS_STYLESHEET, BUILD_HEAD),
);
await copyStyles(versionDir);
