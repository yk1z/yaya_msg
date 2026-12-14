const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { fileURLToPath, pathToFileURL } = require('url');
const { contextBridge, ipcRenderer, shell, webFrame } = require('electron');
const { ensureStoragePaths } = require('../common/storage-paths');
const { reportIgnoredError } = require('../common/error-utils');
const { POCKET_CHANNEL_METHODS } = require('../common/pocket-channel-config');
const { createNetfaceLogSanitizer } = require('../common/netface-log-data');
const { invokeChannels, sendChannels, eventChannels } = require('./desktop-ipc-channels');

const appDir = path.join(__dirname, '../../');
const platform = process.platform;

function isDesktopPage() {
    if (!process.isMainFrame || location.protocol !== 'file:') return false;
    try {
        const current = path.resolve(fileURLToPath(location.href));
        const entry = path.join(appDir, 'desktop.html');
        return platform === 'win32' ? current.toLowerCase() === entry.toLowerCase() : current === entry;
    } catch (error) {
        return false;
    }
}

if (!isDesktopPage()) return;
const storagePaths = ensureStoragePaths();

function invokeSettingsSync(action, payload = {}) {
    const result = ipcRenderer.sendSync('settings-sync', { action, payload });
    if (!result || !result.success) {
        throw new Error(result?.msg || '设置读写失败');
    }

    return result.data;
}

function readSettingsSync() {
    return invokeSettingsSync('read');
}

function getBackgroundUrlSync() {
    return invokeSettingsSync('background-get');
}

function saveBackgroundFromDataUrlSync(dataUrl) {
    return invokeSettingsSync('background-save', { dataUrl });
}

function clearBackgroundSync() {
    return invokeSettingsSync('background-clear');
}

function getTokenSync() {
    return invokeSettingsSync('get-token') || '';
}

function setTokenSync(token) {
    return invokeSettingsSync('set-token', { token });
}

function clearTokenSync() {
    return invokeSettingsSync('clear-token') || '';
}

function getSettingValueSync(key, fallbackValue) {
    const result = invokeSettingsSync('get', { key });
    if (result && result.found) {
        return result.value;
    }

    return arguments.length >= 2 ? fallbackValue : '';
}

function setSettingValueSync(key, value) {
    return invokeSettingsSync('set', { key, value });
}

function removeSettingValueSync(key) {
    invokeSettingsSync('remove', { key });
}

function readRuntimeCacheSync() {
    return invokeSettingsSync('cache-read');
}

function getCacheValueSync(key, fallbackValue) {
    const entry = invokeSettingsSync('cache-get', { key });
    if (entry.found) return entry.value;
    return arguments.length >= 2 ? fallbackValue : '';
}

function setCacheValueSync(key, value) {
    return invokeSettingsSync('cache-set', { key, value });
}

function removeCacheValueSync(key) {
    invokeSettingsSync('cache-remove', { key });
}

function getCachedImageThumbnailUrlSync(url, width = 520) {
    const remoteUrl = String(url || '').trim();
    if (!/^https?:\/\//i.test(remoteUrl)) return '';

    const targetWidth = Math.max(160, Math.min(900, Math.round(Number(width) || 520)));
    const key = crypto.createHash('sha1').update(`${targetWidth}:${remoteUrl}`).digest('hex');
    const filePath = path.join(storagePaths.internalDataDir, 'image-thumb-cache', `${key}.jpg`);
    try {
        if (fs.existsSync(filePath) && fs.statSync(filePath).size > 128) {
            return pathToFileURL(filePath).href;
        }
    } catch (error) { reportIgnoredError(error, 'src/main/preload.js'); }
    return '';
}

let pendingLegacyMigration = null;
function migrateLegacyHtml() {
    if (process.argv.includes('--yaya-room-window')) return;
    if (!pendingLegacyMigration) {
        const { migrateLegacyMessageHtml } = require('./services/legacy-message-html');
        pendingLegacyMigration = migrateLegacyMessageHtml(storagePaths.htmlDir)
            .finally(() => { pendingLegacyMigration = null; });
    }
    return pendingLegacyMigration;
}

async function readDatabaseStyles() {
    const directory = path.join(appDir, 'src', 'renderer', 'database');
    const styles = await Promise.all(['tailwind.css', 'styles.css']
        .map(file => fs.promises.readFile(path.join(directory, file), 'utf8')));
    return styles.join('\n');
}

function readOfficialMusicCatalog(rawUrl, redirects = 0) {
    const url = new URL(rawUrl);
    if (url.origin !== 'https://www.snh48.com' || url.username || url.password
        || !/^\/js\/json_data_(snh|gnz|bej|ckg|cgt)\.js$/.test(url.pathname)) {
        return Promise.reject(new Error('无效的官网音乐目录地址'));
    }
    return new Promise((resolve, reject) => {
        const request = require('node:https').get(url, { signal: AbortSignal.timeout(12000) }, async response => {
            try {
                const { statusCode, headers } = response;
                if (statusCode >= 300 && statusCode < 400 && headers.location && redirects < 4) {
                    response.resume();
                    resolve(await readOfficialMusicCatalog(new URL(headers.location, url), redirects + 1));
                    return;
                }
                if (statusCode < 200 || statusCode >= 300) {
                    response.resume();
                    throw new Error(`官网返回 ${statusCode}`);
                }
                response.setEncoding('utf8');
                let text = '';
                for await (const chunk of response) text += chunk;
                resolve(text);
            } catch (error) {
                reject(error);
            }
        });
        request.on('error', reject);
    });
}

const desktopIpc = {
    send(channel, payload) {
        if (sendChannels.has(channel)) ipcRenderer.send(channel, payload);
    },
    invoke(channel, payload) {
        const isPocketChannel = Object.hasOwn(POCKET_CHANNEL_METHODS, channel);
        if (!isPocketChannel && !invokeChannels.has(channel)) {
            return Promise.reject(new Error('当前页面不支持该操作'));
        }
        return ipcRenderer.invoke(channel, payload);
    },
    on(channel, listener) {
        if (!eventChannels.has(channel) || typeof listener !== 'function') return;
        const wrapped = (_event, payload) => listener(null, payload);
        ipcRenderer.on(channel, wrapped);
        return () => ipcRenderer.removeListener(channel, wrapped);
    }
};

contextBridge.exposeInMainWorld('desktop', {
    platform,
    isRoomWindow: process.argv.includes('--yaya-room-window'),
    isLiveWindow: process.argv.includes('--yaya-live-window'),
    ipcRenderer: desktopIpc,
    memberDirectory: {
        load: force => desktopIpc.invoke('load-member-directory', { force }),
        check: () => desktopIpc.invoke('load-member-directory', { background: true })
    },
    messageArchive: { migrateLegacyHtml },
    database: { readStyles: readDatabaseStyles },
    officialMusic: { readCatalog: url => readOfficialMusicCatalog(url) },
    mediaDownloads: {
        save: payload => ipcRenderer.invoke('save-media-download', payload),
        begin: payload => ipcRenderer.invoke('begin-media-download', payload),
        append: payload => ipcRenderer.invoke('append-media-download', payload),
        finish: payload => ipcRenderer.invoke('finish-media-download', payload),
        abort: payload => ipcRenderer.invoke('abort-media-download', payload)
    },
    async openExternal(rawUrl) {
        const url = new URL(rawUrl);
        if (!['http:', 'https:', 'mailto:'].includes(url.protocol)) throw new Error('不支持此链接类型');
        return shell.openExternal(url.href);
    },
    openExternalPlayer(url) {
        return ipcRenderer.invoke('open-external-player', { url });
    },
    appSettings: {
        readSync: readSettingsSync,
        getSettingValueSync,
        setSettingValueSync,
        removeSettingValueSync,
        getTokenSync,
        setTokenSync,
        clearTokenSync,
        listPocketAccountsSync: () => invokeSettingsSync('list-pocket-accounts'),
        rememberPocketAccountSync: account => invokeSettingsSync('remember-pocket-account', account),
        getPocketAccountSync: userId => invokeSettingsSync('get-pocket-account', { userId }),
        activatePocketAccountSync: session => invokeSettingsSync('activate-pocket-account', session),
        forgetPocketAccountSync: userId => invokeSettingsSync('forget-pocket-account', { userId }),
        getBackgroundUrlSync,
        saveBackgroundFromDataUrlSync,
        clearBackgroundSync
    },
    appCache: {
        readSync: readRuntimeCacheSync,
        getCacheValueSync,
        setCacheValueSync,
        removeCacheValueSync
    },
    imageCache: {
        getCachedThumbnailUrlSync: getCachedImageThumbnailUrlSync
    }
});

contextBridge.exposeInMainWorld('ipcRenderer', desktopIpc);
contextBridge.exposeInMainWorld('getNetfaceRtcEngine', () => require('./netface-rtc-bridge').getRtcApi());
contextBridge.exposeInMainWorld('sanitizeNetfaceLog', createNetfaceLogSanitizer());
function resetRendererPageZoom() {
    try {
        webFrame.setZoomLevel(0);
        webFrame.setZoomFactor(1);
    } catch (error) { reportIgnoredError(error, 'src/main/preload.js'); }
}

resetRendererPageZoom();

window.addEventListener('wheel', (event) => {
    if (!event.ctrlKey && !event.metaKey) return;

    event.preventDefault();
    resetRendererPageZoom();
}, { passive: false, capture: true });

window.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && !document.fullscreenElement) {
        event.preventDefault();
        event.stopImmediatePropagation();
        return;
    }
    if (!event.ctrlKey && !event.metaKey) return;

    const key = String(event.key || '').toLowerCase();
    if (key === '+' || key === '=' || key === '-' || key === '_' || key === '0') {
        event.preventDefault();
        resetRendererPageZoom();
    }
}, { capture: true });

window.addEventListener('DOMContentLoaded', resetRendererPageZoom, { once: true });
window.addEventListener('pageshow', resetRendererPageZoom);
window.addEventListener('focus', resetRendererPageZoom);
