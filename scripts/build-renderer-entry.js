const fs = require('node:fs');
const path = require('node:path');
const esbuild = require('esbuild');

const projectRoot = path.join(__dirname, '..');
function buildRendererEntry(outputRoot = projectRoot, { web = false } = {}) {
    const nobleDir = path.dirname(require.resolve('@noble/hashes/legacy'));
    const licensePaths = [path.join(nobleDir, 'LICENSE')];
    if (!web) licensePaths.push(path.join(path.dirname(require.resolve('semver/package.json')), 'LICENSE'));
    const licenses = licensePaths.map(file => fs.readFileSync(file, 'utf8').trim()).join('\n\n');
    esbuild.buildSync({
        entryPoints: [path.join(projectRoot, 'src/renderer/index.mjs')],
        outfile: path.join(outputRoot, 'src/renderer/vendor/renderer-entry.js'),
        bundle: true,
        alias: {
            'yaya-platform-features': path.join(projectRoot, 'src/renderer', web
                ? 'web-startup-features.mjs' : 'desktop-startup-features.mjs')
        },
        format: 'iife',
        platform: 'browser',
        target: ['es2020'],
        minify: true,
        legalComments: 'none',
        banner: { js: '/*!\n' + licenses + '\n*/' }
    });
}

module.exports = { buildRendererEntry };
