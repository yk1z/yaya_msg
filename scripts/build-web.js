const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const esbuild = require('esbuild');
const postcss = require('postcss');
const tailwindcss = require('@tailwindcss/postcss');
const { brotliCompressSync, gzipSync, constants: zlibConstants } = require('zlib');
const { buildRendererEntry } = require('./build-renderer-entry');

const scopeDatabaseTailwind = {
    postcssPlugin: 'scope-database-tailwind',
    Once(root) {
        const baseRules = new Set();
        root.walkAtRules('layer', layer => {
            if (layer.params === 'base') layer.walkRules(rule => baseRules.add(rule));
            if (['theme', 'base', 'components', 'utilities'].includes(layer.params) && layer.nodes) {
                layer.replaceWith(...layer.nodes);
            }
        });
        root.walkRules(rule => {
            for (let parent = rule.parent; parent; parent = parent.parent) {
                if (parent.type === 'rule' || (parent.type === 'atrule' && /keyframes$/i.test(parent.name))) return;
            }
            const scoped = rule.selectors.flatMap(selector => {
                const trimmed = selector.trim();
                if ([':root', 'html', ':host', 'body'].includes(trimmed)) return ['#database-root'];
                if (trimmed === '*') return ['#database-root', '#database-root *'];
                if (/^::?(?:before|after|backdrop)$/.test(trimmed)) {
                    return [`#database-root${trimmed}`, `#database-root *${trimmed}`];
                }
                return [`#database-root ${trimmed}`];
            });
            rule.selectors = [...new Set(baseRules.has(rule)
                ? scoped.map(selector => selector.replace('#database-root', ':where(#database-root)'))
                : scoped)];
        });
    }
};

const projectRoot = path.join(__dirname, '..');
const outputDir = path.join(projectRoot, 'web-dist');
const buildDesktopRuntimeOnly = process.argv.includes('--database-runtime-only')
    || process.argv.includes('--desktop-runtime-only');
const excludedWebScripts = new Set([
    'src/renderer/invoice-feature.js', 'src/renderer/pocket-social-login-feature.js',
    'src/renderer/deep-link-feature.js', 'src/renderer/desktop-live-gift-animation.js',
    'src/renderer/desktop-cloud-home-feature.js',
    'src/renderer/home-workspace-feature.js',
    'src/renderer/private-message-notifications.js', 'src/renderer/desktop-startup-features.mjs',
    'src/renderer/room-radio-feature.js', 'src/renderer/live-gift-feature.js',
    'src/renderer/room-window-feature.js', 'src/renderer/live-window-feature.js',
    'src/renderer/private-messages-feature.js', 'src/renderer/yk1z-home-feature.js',
    'src/common/deep-link.js'
]);
const localWebScript = /(<script\b[^>]*?\ssrc=")(\.\/src\/[\w./-]+\.m?js)(\?[^"\s]*)?"/g;
const standaloneWebRendererScripts = ['src/renderer/followed-chat-feature.js'];

function copyFile(relativePath, targetRelativePath = relativePath) {
    const source = path.join(projectRoot, relativePath);
    const target = path.join(outputDir, targetRelativePath);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(source, target);
}

function copyDir(relativePath, shouldCopy = () => true) {
    const sourceDir = path.join(projectRoot, relativePath);
    if (!fs.existsSync(sourceDir)) return;
    for (const entry of fs.readdirSync(sourceDir, { withFileTypes: true })) {
        const child = path.join(relativePath, entry.name);
        if (entry.isDirectory()) copyDir(child, shouldCopy);
        if (entry.isFile() && shouldCopy(child.replaceAll(path.sep, '/'))) copyFile(child);
    }
}

function collectFiles(relativePath, root = projectRoot) {
    const absolutePath = path.join(root, relativePath);
    if (!fs.existsSync(absolutePath)) return [];
    const stat = fs.statSync(absolutePath);
    if (stat.isFile()) return [absolutePath];
    return fs.readdirSync(absolutePath, { withFileTypes: true })
        .flatMap((entry) => collectFiles(path.join(relativePath, entry.name), root));
}

function getBuildVersion() {
    const hash = crypto.createHash('sha256');
    [
        'index.html',
        'style.css',
        'scripts/build-web.js',
        'scripts/build-renderer-entry.js',
        'src/renderer',
        'src/web',
        'src/common/pocket-pa-format.js',
        'src/common/pocket-runtime.mjs',
        'src/common/pocket-channel-config.js',
        'src/common/pocket-client-context.mjs',
        'src/common/pocket-client-profile.js',
        'src/common/netface-api.mjs',
        'src/common/sender-profile.js'
    ].flatMap(file => collectFiles(file)).sort().forEach((filePath) => {
        hash.update(path.relative(projectRoot, filePath));
        hash.update(fs.readFileSync(filePath));
    });
    return hash.digest('hex').slice(0, 12);
}

function getContentVersion(content) {
    return crypto.createHash('sha256').update(content).digest('hex').slice(0, 12);
}

function getFileVersion(filePath) {
    return getContentVersion(fs.readFileSync(filePath));
}

function versionWebHomePoster() {
    const poster = './src/web/assets/home-feature-20260610-v2-poster.jpg';
    const versioned = `${poster}?v=${getFileVersion(path.join(outputDir, poster))}`;
    const homeScript = path.join(outputDir, 'src/web/pocket-home.js');
    const source = fs.readFileSync(homeScript, 'utf8');
    if (!source.includes(poster)) throw new Error(`Missing static asset reference: ${poster}`);
    fs.writeFileSync(homeScript, source.replaceAll(poster, versioned));
    return versioned;
}

async function buildDatabaseRuntime(sourcePath, runtimePath, banner) {
    const source = fs.readFileSync(sourcePath, 'utf8');
    if (!source.trim()) throw new Error('数据库 JSX 脚本不存在');

    const result = await esbuild.build({
        stdin: {
            contents: source,
            loader: 'jsx',
            resolveDir: path.dirname(sourcePath),
            sourcefile: path.basename(sourcePath)
        },
        bundle: true,
        format: 'esm',
        platform: 'browser',
        target: ['es2020'],
        jsx: 'automatic',
        write: false,
        logLevel: 'silent',
        define: {
            'process.env.NODE_ENV': '"production"'
        }
    });
    const output = result.outputFiles?.[0]?.text;
    if (!output) throw new Error('esbuild 未生成数据库运行时');
    fs.mkdirSync(path.dirname(runtimePath), { recursive: true });
    fs.writeFileSync(runtimePath, `${banner}\n${output}`, 'utf8');
}

async function buildMediaVendors() {
    const outputPath = path.join(projectRoot, 'src', 'renderer', 'vendor', 'media-vendors.js');
    fs.mkdirSync(path.dirname(outputPath), { recursive: true });
    await Promise.all([
        ['media-vendor-loader.js', 'media-vendors.js'],
        ['player-vendor-loader.js', 'player-vendors.js'],
        ['pinyin-vendor-loader.js', 'pinyin-vendor.js']
    ].map(([entry, output]) => esbuild.build({
        entryPoints: [path.join(projectRoot, 'src', 'renderer', entry)],
        outfile: path.join(path.dirname(outputPath), output),
        bundle: true,
        format: 'iife',
        platform: 'browser',
        target: ['es2020'],
        minify: true,
        legalComments: 'none',
        logLevel: 'silent',
        define: {
            'process.env.NODE_ENV': '"production"'
        }
    })));
}

async function buildDatabaseTailwind() {
    const directory = path.join(projectRoot, 'src', 'renderer', 'database');
    const sourcePath = path.join(directory, 'tailwind.input.css');
    const compiled = await postcss([tailwindcss({ optimize: false })]).process(
        fs.readFileSync(sourcePath, 'utf8'), { from: sourcePath }
    );
    const result = await postcss([scopeDatabaseTailwind]).process(compiled.css, { from: sourcePath });
    const minified = await esbuild.transform(result.css, { loader: 'css', minify: true });
    fs.writeFileSync(path.join(directory, 'tailwind.css'), minified.code, 'utf8');
}

function copyDesktopVendorFiles() {
    const source = path.join(projectRoot, 'node_modules', '@yxim', 'nim-web-sdk', 'dist', 'SDK', 'NIM_Web_Chatroom.js');
    const target = path.join(projectRoot, 'src', 'renderer', 'vendor', 'NIM_Web_Chatroom.js');
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(source, target);
}

async function buildDesktopRuntime() {
    await buildDatabaseRuntime(
        path.join(projectRoot, 'src', 'renderer', 'database', 'app.jsx'),
        path.join(projectRoot, 'src', 'renderer', 'database', 'runtime.js'),
        '// Generated with esbuild by scripts/build-web.js --database-runtime-only. Do not edit directly.'
    );
    await Promise.all([buildMediaVendors(), buildDatabaseTailwind()]);
    copyDesktopVendorFiles();
}

async function writeRendererChunk(label, source, options = {}) {
    const preserveTopLevelNames = options.preserveTopLevelNames === true;
    const result = await esbuild.transform(source, {
        loader: 'js',
        target: 'es2020',
        minify: !preserveTopLevelNames,
        minifyIdentifiers: !preserveTopLevelNames,
        minifySyntax: true,
        minifyWhitespace: true,
        legalComments: 'none',
        sourcefile: `${label}.js`
    });
    const chunkName = `${label}.${getContentVersion(result.code)}.js`;
    const chunkRelativePath = path.join('src', 'renderer', chunkName);
    fs.writeFileSync(path.join(outputDir, chunkRelativePath), result.code, 'utf8');
    return `<script defer src="./src/renderer/${chunkName}"></script>`;
}

async function bundleLegacyRenderer(indexHtml) {
    for (const [file, label, preserveTopLevelNames] of [
        ['bootstrap-shared.js', 'web-bootstrap', true],
        ['app-legacy.js', 'web-app-core', false]
    ]) {
        const relativePath = `src/renderer/${file}`;
        const tag = `<script src="./${relativePath}"></script>`;
        if (!indexHtml.includes(tag)) throw new Error(`Missing legacy renderer script: ${relativePath}`);
        const source = fs.readFileSync(path.join(projectRoot, relativePath), 'utf8');
        const chunkTag = await writeRendererChunk(label, source, { preserveTopLevelNames });
        indexHtml = indexHtml.replace(tag, chunkTag);
    }
    return indexHtml;
}

function configureLazyWebMediaVendors(indexHtml) {
    const mediaVendorsPath = path.join(outputDir, 'src', 'renderer', 'vendor', 'media-vendors.js');
    const mediaVendorsVersion = getFileVersion(mediaVendorsPath);
    const versionedRelativePath = `src/renderer/vendor/media-vendors.${mediaVendorsVersion}.js`;
    fs.copyFileSync(mediaVendorsPath, path.join(outputDir, versionedRelativePath));

    const browserShimTag = '    <script src="./src/web/browser-shim.js?v=__YAYA_BUILD_VERSION__"></script>';
    const lazyBrowserShimTag = `    <script src="./src/web/member-room-client.js?v=__YAYA_BUILD_VERSION__"></script>
    <script src="./src/web/browser-shim.js?v=__YAYA_BUILD_VERSION__" data-media-vendors-url="./${versionedRelativePath}"></script>`;
    return indexHtml
        .replace(/^[ \t]*<script src="\.\/src\/renderer\/vendor\/media-vendors\.js\?v=__YAYA_BUILD_VERSION__"><\/script>\r?\n/m, '')
        .replace(/^[ \t]*<script src="\.\/src\/renderer\/(?:vendor\/pinyin-vendor|desktop-media-loader)\.js\?v=__YAYA_BUILD_VERSION__"><\/script>\r?\n/gm, '')
        .replace(browserShimTag, lazyBrowserShimTag);
}

function configureWebDocumentBase(indexHtml) {
    if (/<base\s/i.test(indexHtml)) return indexHtml;
    const headTag = '<head>';
    if (!indexHtml.includes(headTag)) {
        throw new Error('Web index head tag not found');
    }
    return indexHtml.replace(headTag, `${headTag}\n    <base href="/">`);
}

function configureSolidWebBackground(indexHtml) {
    const defaultBackgroundSource = ' src="https://data.gnz.hk/assets/default-background.jpg?v=20260829"';
    const rendererThemeTag = '    <script src="./src/renderer/theme-init.js?v=__YAYA_BUILD_VERSION__"></script>';
    const webThemeTag = [
        '    <link rel="stylesheet" href="./src/web/theme-topbar.css?v=__YAYA_BUILD_VERSION__">',
        '    <link rel="stylesheet" href="./src/web/pocket-account-topbar.css?v=__YAYA_BUILD_VERSION__">',
        '    <script src="./src/web/theme-sync.js?v=__YAYA_BUILD_VERSION__"></script>',
        '    <script src="./src/web/solid-background.js?v=__YAYA_BUILD_VERSION__"></script>',
    ].join('\n');
    if (!indexHtml.includes(defaultBackgroundSource) || !indexHtml.includes(rendererThemeTag)) {
        throw new Error('Web background bootstrap anchors not found');
    }
    return indexHtml
        .replace(defaultBackgroundSource, '')
        .replace(rendererThemeTag, webThemeTag);
}

function configureWebContentSecurityPolicy(indexHtml) {
    const originalPolicy = "script-src 'self' 'unsafe-inline' 'unsafe-eval' 'wasm-unsafe-eval' blob:; style-src 'self' 'unsafe-inline'; img-src 'self' file: https: data: blob:; media-src 'self' file: https: http: data: blob:; connect-src 'self' file: https: http: ws: wss: data: blob:; font-src 'self' data:;";
    const webPolicy = "script-src 'self' 'unsafe-inline' 'unsafe-eval' 'wasm-unsafe-eval' blob: https://cdn.jsdelivr.net https://cdn.dingxiang-inc.com; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com https://cdn.jsdelivr.net; img-src 'self' file: https: data: blob:; media-src 'self' file: https: http: data: blob:; connect-src 'self' file: https: http: ws: wss: data: blob:; font-src 'self' data: https://fonts.gstatic.com; frame-src https://*.dingxiang-inc.com; form-action 'self';";
    if (!indexHtml.includes(originalPolicy)) {
        throw new Error('Web Content Security Policy block not found');
    }
    return indexHtml.replace(originalPolicy, webPolicy);
}

function configureEarlyWebLocale(indexHtml) {
    const titleTag = '    <title>牙牙消息</title>';
    if (!indexHtml.includes(titleTag)) {
        throw new Error('Web document title tag not found');
    }
    const localeAssets = Object.fromEntries(['zh-CN', 'zh-TW', 'zh-HK', 'en', 'ko', 'ja'].map(locale => {
        const asset = `src/web/i18n/${locale}.js`;
        return [locale, `./${asset}?v=${getFileVersion(path.join(outputDir, asset))}`];
    }));
    const bootstrap = `    <title></title>
    <script>
        (() => {
            window.YayaWebMultilingualEnabled = false;
            window.YayaLocaleAssets = ${JSON.stringify(localeAssets)};
            const normalizeLocale = (value) => {
                const locale = String(value || '').trim().replace('_', '-');
                if (/^zh-(?:Hant-)?(?:HK|MO)$/i.test(locale)) return 'zh-HK';
                if (/^zh-(?:Hant-)?TW$/i.test(locale) || /^zh-Hant/i.test(locale)) return 'zh-TW';
                if (/^zh/i.test(locale)) return 'zh-CN';
                if (/^en/i.test(locale)) return 'en';
                if (/^ko/i.test(locale)) return 'ko';
                if (/^ja/i.test(locale)) return 'ja';
                return '';
            };
            let urlLocale = '';
            let storedLocale = '';
            try {
                urlLocale = normalizeLocale(new URL(window.location.href).searchParams.get('lang'));
                storedLocale = normalizeLocale(window.localStorage.getItem('yaya_web_locale_v1'));
            } catch (_) {
            }
            const locale = window.YayaWebMultilingualEnabled
                ? urlLocale || storedLocale || normalizeLocale(document.documentElement.dataset.geoLocale)
                    || normalizeLocale(navigator.languages?.[0] || navigator.language) || 'zh-CN'
                : 'zh-CN';
            const titles = {
                'zh-CN': '牙牙消息',
                'zh-HK': '牙牙消息',
                'zh-TW': '牙牙訊息',
                en: 'yaya msg',
                ko: 'yaya msg',
                ja: 'yaya msg'
            };
            document.documentElement.dataset.initialLocale = locale;
            document.documentElement.dataset.platform = 'web';
            document.documentElement.classList.add('web-shell-pending');
            document.documentElement.lang = locale;
            if (locale !== 'zh-CN') document.documentElement.classList.add('web-i18n-pending');
            document.title = titles[locale] || titles['zh-CN'];
            if (locale !== 'zh-CN') {
                const preload = document.createElement('link');
                preload.rel = 'preload';
                preload.as = 'script';
                preload.href = window.YayaLocaleAssets[locale];
                document.head.appendChild(preload);
            }
        })();
    </script>`;
    return indexHtml.replace(titleTag, bootstrap);
}

function configureWebLocalePacks(indexHtml) {
    const shellTag = '    <script src="./src/web/web-shell.js?v=__YAYA_BUILD_VERSION__"></script>';
    const homeTag = '    <script src="./src/web/pocket-home.js?v=__YAYA_BUILD_VERSION__"></script>';
    if (!indexHtml.includes(shellTag) || !indexHtml.includes(homeTag)) {
        throw new Error('Web locale script anchors not found');
    }
    const packTags = ['zh-CN']
        .map((locale) => `    <script src="./src/web/i18n/${locale}.js?v=__YAYA_BUILD_VERSION__"></script>`)
        .join('\n');
    const translatorTag = '    <script src="./src/web/i18n/page-translator.js?v=__YAYA_BUILD_VERSION__"></script>';
    return indexHtml
        .replace(shellTag, `${packTags}\n${shellTag}`)
        .replace(homeTag, `${homeTag}\n${translatorTag}`);
}

function configureDeferredWebScripts(indexHtml) {
    return indexHtml.replace(/<script\b([^>]*\bsrc="([^"]+)"[^>]*)>/g, (tag, attributes, source) => {
        if (/(?:\b(?:defer|async)(?:\s|=|$)|\btype\s*=)/.test(attributes)
            || source.includes('/solid-background.js') || source.includes('/theme-sync.js')) return tag;
        return `<script defer${attributes}>`;
    }).replace("const platform = (window.desktop && window.desktop.platform) || '';",
        "const platform = (window.desktop && window.desktop.platform) || document.documentElement.dataset.platform || '';"
    );
}

async function optimizeWebTextAssets(assets) {
    for (const relativePath of assets.filter(file => /\.(?:m?js|css)$/.test(file))) {
        const target = path.join(outputDir, relativePath);
        let source = fs.readFileSync(target, 'utf8');
        if (relativePath === 'src/web/pocket-home.css') {
            source = source.replace(/^@import[^;]+;\s*/, '');
        }
        if (relativePath === 'src/web/vendor/phosphor/style.css') {
            source = source.replace('font-display: block', 'font-display: swap');
        }
        const result = await esbuild.transform(source, {
            loader: relativePath.endsWith('.css') ? 'css' : 'js',
            minifyWhitespace: true,
            minifyIdentifiers: false,
            minifySyntax: false,
            legalComments: 'none'
        });
        fs.writeFileSync(target, result.code);
    }
}

async function copyReferencedRendererScripts(indexHtml) {
    const scripts = new Set(standaloneWebRendererScripts);
    for (const [, , source] of indexHtml.matchAll(localWebScript)) {
        if (source.startsWith('./src/renderer/')) scripts.add(source.slice(2));
    }
    const missing = [...scripts].filter(file => !fs.existsSync(path.join(outputDir, file)));
    for (const file of missing) copyFile(file);
    await optimizeWebTextAssets(missing);
}

function precompressWebAssets() {
    const walk = directory => fs.readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
        const target = path.join(directory, entry.name);
        return entry.isDirectory() ? walk(target) : [target];
    });
    for (const target of walk(outputDir).filter(file => /\.(?:js|css)$/.test(file))) {
        const source = fs.readFileSync(target);
        if (source.length < 1024) continue;
        fs.writeFileSync(`${target}.br`, brotliCompressSync(source, {
            params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 4 }
        }));
        fs.writeFileSync(`${target}.gz`, gzipSync(source));
    }
}

function versionWebIndexAssets(indexHtml, fallbackVersion) {
    const withScriptVersions = indexHtml.replace(localWebScript, (tag, prefix, source, query) => {
        if (query || /\.[0-9a-f]{12}\.m?js$/.test(source)) return tag;
        return `${prefix}${source}?v=__YAYA_BUILD_VERSION__"`;
    });
    const versionedReference = /((?:src|href)="\.\/|(?:src|href)=")([^"?]+)\?v=__YAYA_BUILD_VERSION__(")/g;
    const withPerFileVersions = withScriptVersions.replace(versionedReference, (match, prefix, assetPath, suffix) => {
        const relativePath = assetPath.replace(/^\.\//, '').replaceAll('/', path.sep);
        const filePath = path.join(outputDir, relativePath);
        if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) return match;
        return `${prefix}${assetPath}?v=${getFileVersion(filePath)}${suffix}`;
    });
    return withPerFileVersions.replaceAll('__YAYA_BUILD_VERSION__', fallbackVersion);
}

function configureWebHomeMarkup(indexHtml) {
    const links = JSON.parse(fs.readFileSync(path.join(projectRoot, 'src/web/home-links.json'), 'utf8'));
    links.forEach(({ title, description, url }) => {
        if (!title || !description || new URL(url).protocol !== 'https:') {
            throw new Error('Invalid Web homepage link');
        }
    });
    const mount = '<div id="view-home" class="web-home-view"></div>';
    if (!indexHtml.includes(mount)) throw new Error('Web homepage mount not found');
    const data = JSON.stringify(links).replace(/</g, '\\u003c');
    const home = `<div id="view-home" class="web-home-view">
                <script type="application/json" id="web-home-links">${data}</script>
            </div>`;
    return indexHtml.replace(mount, () => home);
}

function configureWebDesktopDownload(indexHtml) {
    const shell = fs.readFileSync(path.join(projectRoot, 'src/web/web-shell.js'), 'utf8');
    const version = shell.match(/const DESKTOP_VERSION = '([^']+)'/)[1];
    const stamp = shell.match(/Windows: '([^']+)'/)[1];
    const href = `https://gnz.hk/downloads/yaya_msg-${version}-win.exe?v=${stamp}`;
    const pattern = /(<span id="sms-limit-download-links">[\s\S]*?\bhref=")[^"]+/g;
    if ([...indexHtml.matchAll(pattern)].length !== 1) throw new Error('Desktop download fallback link not found');
    return indexHtml.replace(pattern, (_, prefix) => prefix + href);
}

async function buildBrowserShim(targetDir = outputDir) {
    const entry = path.join(projectRoot, 'src', 'web', 'browser-shim-entry.mjs');
    const asyncHooksShim = path.join(projectRoot, 'src', 'web', 'async-hooks-shim.mjs');
    await esbuild.build({
        entryPoints: [entry],
        outfile: path.join(targetDir, 'src', 'web', 'browser-shim.js'),
        bundle: true,
        format: 'iife',
        platform: 'browser',
        target: ['es2020'],
        minifySyntax: true,
        minifyWhitespace: true,
        legalComments: 'none',
        alias: {
            'node:async_hooks': asyncHooksShim
        },
        logLevel: 'silent'
    });
}

async function buildWebAssets() {
    await buildDesktopRuntime();
    fs.rmSync(outputDir, { recursive: true, force: true });
    fs.mkdirSync(outputDir, { recursive: true });
    ['index.html', 'style.css', 'web-icon.png', '_headers']
        .forEach((relativePath) => copyFile(relativePath));
    copyFile('src/web/gift-week/index.html', 'gift-week/index.html');
    copyFile('web-icon.png', 'icon.png');
    copyDir('src/renderer', file => !file.endsWith('.mjs') && file !== 'src/renderer/vendor/renderer-entry.js'
        && file !== 'src/renderer/desktop-announcement.html'
        && (!file.endsWith('.js') || /^src\/renderer\/(?:vendor|database)\//.test(file)));
    copyDir('src/web', file => !/(?:browser-shim-entry|pocket-direct-client|async-hooks-shim)\.mjs$/.test(file));
    copyFile('src/common/gift-pricing.js');
    copyFile('src/common/gift-prices.snapshot.js');
    copyFile('src/common/message-room-filter.js');
    copyFile('src/common/pocket-registration.js');
    copyFile('src/common/netface-model.js');
    copyFile('src/web/service-worker.js', 'service-worker.js');
    copyFile('node_modules/@ffmpeg/ffmpeg/dist/ffmpeg.min.js', 'src/renderer/vendor/ffmpeg/ffmpeg.min.js');
    copyFile('node_modules/@ffmpeg/core/dist/ffmpeg-core.js', 'src/renderer/vendor/ffmpeg/ffmpeg-core.js');
    copyFile('node_modules/@ffmpeg/core/dist/ffmpeg-core.wasm', 'src/renderer/vendor/ffmpeg/ffmpeg-core.wasm');
    copyFile('node_modules/@ffmpeg/core/dist/ffmpeg-core.worker.js', 'src/renderer/vendor/ffmpeg/ffmpeg-core.worker.js');

    await buildDatabaseRuntime(
        path.join(projectRoot, 'src', 'renderer', 'database', 'app.jsx'),
        path.join(outputDir, 'src', 'renderer', 'database', 'runtime.js'),
        '// Generated with esbuild by scripts/build-web.js. Do not edit web-dist output directly.'
    );

    const { prepareWebIconAssets } = require('./web-icon-assets.cjs');
    prepareWebIconAssets(projectRoot, outputDir);
    const poster = versionWebHomePoster();
    const copiedAssets = ['style.css', 'src/web', 'src/renderer']
        .flatMap(file => collectFiles(file, outputDir))
        .map(file => path.relative(outputDir, file).replaceAll(path.sep, '/'));
    await optimizeWebTextAssets(copiedAssets.filter(file => file !== 'src/web/browser-shim.js'));
    await buildBrowserShim(outputDir);
    buildRendererEntry(outputDir, { web: true });

    const buildVersion = getBuildVersion();
    const onlineAssetDir = path.join(outputDir, 'src', 'web');
    const onlineCssPath = path.join(onlineAssetDir, 'online.css');
    const presenceScriptPath = path.join(onlineAssetDir, 'presence-feature.js');
    const ipBlockCssPath = path.join(onlineAssetDir, 'ip-block.css');
    const ipBlockScriptPath = path.join(onlineAssetDir, 'ip-block.js');
    if (fs.existsSync(onlineCssPath)) {
        fs.copyFileSync(onlineCssPath, path.join(onlineAssetDir, `online.${buildVersion}.css`));
    }
    if (fs.existsSync(presenceScriptPath)) {
        fs.copyFileSync(
            presenceScriptPath,
            path.join(onlineAssetDir, `presence-feature.${buildVersion}.js`)
        );
    }
    if (fs.existsSync(ipBlockCssPath)) {
        fs.copyFileSync(ipBlockCssPath, path.join(onlineAssetDir, `ip-block.${buildVersion}.css`));
    }
    if (fs.existsSync(ipBlockScriptPath)) {
        fs.copyFileSync(ipBlockScriptPath, path.join(onlineAssetDir, `ip-block.${buildVersion}.js`));
    }
    for (const extension of ['css', 'js']) {
        const accountAdminAsset = path.join(onlineAssetDir, `account-admin.${extension}`);
        if (fs.existsSync(accountAdminAsset)) {
            fs.copyFileSync(accountAdminAsset, path.join(onlineAssetDir, `account-admin.${buildVersion}.${extension}`));
        }
    }
    const indexPath = path.join(outputDir, 'index.html');
    let indexHtml = fs.readFileSync(indexPath, 'utf8');
    const databaseDir = path.join(outputDir, 'src', 'renderer', 'database');
    const databaseRuntime = path.join(databaseDir, 'runtime.js');
    const versionedDatabaseRuntime = `runtime.${getFileVersion(databaseRuntime)}.js`;
    fs.copyFileSync(databaseRuntime, path.join(databaseDir, versionedDatabaseRuntime));
    indexHtml = indexHtml.replace('<head>', `<head>\n    <meta name="yaya-database-runtime" content="/src/renderer/database/${versionedDatabaseRuntime}">`);
    indexHtml = configureWebDocumentBase(indexHtml);
    indexHtml = configureSolidWebBackground(indexHtml);
    indexHtml = configureWebContentSecurityPolicy(indexHtml);
    indexHtml = configureEarlyWebLocale(indexHtml);
    indexHtml = configureWebLocalePacks(indexHtml);
    indexHtml = configureWebHomeMarkup(indexHtml);
    indexHtml = configureWebDesktopDownload(indexHtml);
    indexHtml = configureLazyWebMediaVendors(indexHtml);
    indexHtml = await bundleLegacyRenderer(indexHtml);
    indexHtml = indexHtml.replace(/^[ \t]*<script\b[^>]*src="\.\/([^"?]+)(?:\?[^"]*)?"[^>]*><\/script>\r?\n/gm,
        (tag, relativePath) => excludedWebScripts.has(relativePath) ? '' : tag);
    await copyReferencedRendererScripts(indexHtml);
    indexHtml = configureDeferredWebScripts(indexHtml);
    indexHtml = indexHtml.replace('<link rel="stylesheet" href="./src/web/pocket-home.css',
        `<link rel="stylesheet" href="./src/web/vendor/phosphor/style.css?v=__YAYA_BUILD_VERSION__">\n    <link rel="preload" as="image" href="${poster}">\n    <link rel="stylesheet" href="./src/web/pocket-home.css`);
    indexHtml = versionWebIndexAssets(indexHtml, buildVersion);
    fs.writeFileSync(indexPath, indexHtml, 'utf8');
    const statusPath = path.join(outputDir, 'src', 'web', 'status-page.txt');
    if (fs.existsSync(statusPath)) {
        const { STATUS_SERVICES, STATUS_HISTORY } = await import('../workers/api-status.mjs');
        const escapeHtml = value => String(value).replace(/[&<>"']/g, char => ({
            '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
        })[char]);
        const bars = '<span class="day-bar" data-state="unknown" aria-hidden="true"></span>'
            .repeat(STATUS_HISTORY.days * 24 / STATUS_HISTORY.intervalHours);
        const placeholder = [...new Set(STATUS_SERVICES.map(service => service.group))].map(group =>
            `<section class="service-group"><h3 class="group-title">${escapeHtml(group)}</h3>`
            + STATUS_SERVICES.filter(service => service.group === group).map(service =>
                `<article class="service"><button class="service-toggle" type="button" disabled aria-expanded="false">`
                + `<span class="service-name"><span class="chevron">›</span><span>${escapeHtml(service.name)}</span></span>`
                + '<span class="service-state" data-state="unknown"><span class="status-dot" data-state="unknown"></span><span>暂无请求记录</span></span></button>'
                + `<div class="history-bars" role="group" aria-label="${escapeHtml(service.name)}最近${STATUS_HISTORY.days}天历史，每格${STATUS_HISTORY.intervalHours}小时">${bars}</div>`
                + `<div class="history-caption"><span>${STATUS_HISTORY.days} 天前</span><span>现在</span></div></article>`
            ).join('') + '</section>'
        ).join('');
        const statusHtml = fs.readFileSync(statusPath, 'utf8').replace('<!-- STATUS_SERVICE_PLACEHOLDER -->', placeholder);
        fs.writeFileSync(statusPath, versionWebIndexAssets(statusHtml, buildVersion), 'utf8');
    }
    const onlinePath = path.join(outputDir, 'src', 'web', 'online-page.txt');
    if (fs.existsSync(onlinePath)) {
        const onlineHtml = fs.readFileSync(onlinePath, 'utf8')
            .replaceAll('__YAYA_BUILD_VERSION__', buildVersion);
        fs.writeFileSync(onlinePath, onlineHtml, 'utf8');
        fs.writeFileSync(
            path.join(outputDir, 'src', 'web', 'online-page-admin-layout-v5.txt'),
            onlineHtml,
            'utf8'
        );
    }
    const ipBlockPagePath = path.join(outputDir, 'src', 'web', 'ip-block-page.txt');
    if (fs.existsSync(ipBlockPagePath)) {
        const ipBlockHtml = fs.readFileSync(ipBlockPagePath, 'utf8')
            .replaceAll('__YAYA_BUILD_VERSION__', buildVersion);
        fs.writeFileSync(ipBlockPagePath, ipBlockHtml, 'utf8');
    }
    precompressWebAssets();
    console.log(`Web assets built with esbuild (${buildVersion}) at ${outputDir}`);
}

async function prepareGiftPriceSnapshot() {
    const syncScript = path.join(__dirname, 'sync-gift-price-catalog.mjs');
    const localCatalog = path.join(projectRoot, 'server', 'gift', 'prices.json');
    if (fs.existsSync(syncScript) && fs.existsSync(localCatalog)) {
        const module = await import('./sync-gift-price-catalog.mjs');
        module.syncGiftPriceCatalog();
    } else {
        const snapshot = require('../src/common/gift-prices.snapshot');
        require('../src/common/gift-pricing').validateSnapshot(snapshot);
    }
}

const buildTask = prepareGiftPriceSnapshot()
    .then(() => buildDesktopRuntimeOnly ? buildDesktopRuntime() : buildWebAssets());
buildTask
    .then(() => console.log(buildDesktopRuntimeOnly ? 'Local runtime assets built' : 'Web build completed'))
    .catch((error) => {
        console.error(error);
        process.exitCode = 1;
    });
