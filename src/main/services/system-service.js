const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn, execFile } = require('child_process');
const { pathToFileURL } = require('url');
const axios = require('axios');
const { BrowserWindow, dialog, nativeImage, Notification: ElectronNotification, screen, session, shell } = require('electron');
const { ensureStoragePaths } = require('../../common/storage-paths');
const { reportIgnoredError } = require('../../common/error-utils');
const { safeFileName } = require('../../common/safe-file-name');
const { getSettingValue } = require('./settings-service');

const IMAGE_THUMB_CACHE_LIMIT_BYTES = 500 * 1024 * 1024;
const IMAGE_THUMB_CLEANUP_MIN_INTERVAL_MS = 60_000;
const IMAGE_THUMB_CLEANUP_WRITE_THRESHOLD = 32;
const imageThumbInflight = new Map();
let imageThumbWritesSinceCleanup = 0;
let imageThumbLastCleanupAt = 0;
let imageThumbCleanupPromise = null;
const activeDesktopToasts = [];
let desktopToastSequence = 0;
const DESKTOP_TOAST_WIDTH = 456;
const DESKTOP_TOAST_HEIGHT = 126;
const DESKTOP_TOAST_GAP = 10;
const DESKTOP_TOAST_MARGIN = 16;
const DESKTOP_TOAST_DURATION_MS = 8000;
const DESKTOP_TOAST_MAX_VISIBLE = 1;
const activeNativeNotifications = new Set();
let cachedForegroundFullscreenState = { checkedAt: 0, isForegroundFullscreen: false };
let pendingForegroundFullscreenCheck = null;

const WINDOWS_FULLSCREEN_CHECK_SCRIPT = String.raw`
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class YayaFullscreenCheck {
    [StructLayout(LayoutKind.Sequential)]
    public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
    [StructLayout(LayoutKind.Sequential)]
    public struct MONITORINFO {
        public uint cbSize;
        public RECT rcMonitor;
        public RECT rcWork;
        public uint dwFlags;
    }
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] public static extern IntPtr GetShellWindow();
    [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
    [DllImport("user32.dll")] public static extern IntPtr MonitorFromWindow(IntPtr hWnd, uint flags);
    [DllImport("user32.dll")] public static extern bool GetMonitorInfo(IntPtr monitor, ref MONITORINFO info);
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);
}
'@
$window = [YayaFullscreenCheck]::GetForegroundWindow()
if ($window -eq [IntPtr]::Zero -or $window -eq [YayaFullscreenCheck]::GetShellWindow()) { Write-Output '0|0'; exit }
$rect = New-Object YayaFullscreenCheck+RECT
if (-not [YayaFullscreenCheck]::GetWindowRect($window, [ref]$rect)) { Write-Output '0|0'; exit }
$monitor = [YayaFullscreenCheck]::MonitorFromWindow($window, 2)
$info = New-Object YayaFullscreenCheck+MONITORINFO
$info.cbSize = [Runtime.InteropServices.Marshal]::SizeOf($info)
if (-not [YayaFullscreenCheck]::GetMonitorInfo($monitor, [ref]$info)) { Write-Output '0|0'; exit }
[uint32]$ownerProcessId = 0
[void][YayaFullscreenCheck]::GetWindowThreadProcessId($window, [ref]$ownerProcessId)
$tolerance = 2
$isFullscreen = $rect.Left -le ($info.rcMonitor.Left + $tolerance) -and
    $rect.Top -le ($info.rcMonitor.Top + $tolerance) -and
    $rect.Right -ge ($info.rcMonitor.Right - $tolerance) -and
    $rect.Bottom -ge ($info.rcMonitor.Bottom - $tolerance)
Write-Output (([int]$isFullscreen).ToString() + '|' + $ownerProcessId.ToString())
`;

function runHiddenPowerShell(script, timeout = 1800) {
    return new Promise((resolve) => {
        execFile('powershell.exe', [
            '-NoLogo',
            '-NoProfile',
            '-NonInteractive',
            '-ExecutionPolicy', 'Bypass',
            '-Command', script
        ], {
            windowsHide: true,
            timeout,
            encoding: 'utf8'
        }, (error, stdout) => resolve(error ? '' : String(stdout || '').trim()));
    });
}

async function getForegroundFullscreenState() {
    if (process.platform !== 'win32') return { isForegroundFullscreen: false };
    const now = Date.now();
    if (now - cachedForegroundFullscreenState.checkedAt < 2500) {
        return cachedForegroundFullscreenState;
    }
    if (!pendingForegroundFullscreenCheck) {
        pendingForegroundFullscreenCheck = runHiddenPowerShell(WINDOWS_FULLSCREEN_CHECK_SCRIPT)
            .then((output) => {
                const [fullscreenFlag] = output.split('|');
                cachedForegroundFullscreenState = {
                    checkedAt: Date.now(),
                    isForegroundFullscreen: fullscreenFlag === '1'
                };
                return cachedForegroundFullscreenState;
            })
            .finally(() => {
                pendingForegroundFullscreenCheck = null;
            });
    }
    return pendingForegroundFullscreenCheck;
}

function getNativeWindowHandleNumber(window) {
    const handle = window.getNativeWindowHandle();
    if (!Buffer.isBuffer(handle) || handle.length < 4) return '';
    return handle.length >= 8
        ? handle.readBigUInt64LE(0).toString()
        : handle.readUInt32LE(0).toString();
}

async function placeToastBehindForegroundWindow(toastWindow) {
    if (process.platform !== 'win32' || !toastWindow || toastWindow.isDestroyed()) return;
    const toastHandle = getNativeWindowHandleNumber(toastWindow);
    if (!/^\d+$/.test(toastHandle)) return;
    const script = String.raw`
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class YayaToastLayer {
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr window, IntPtr insertAfter, int x, int y, int width, int height, uint flags);
}
'@
$toast = [IntPtr]::new([Int64]::Parse('${toastHandle}'))
$foreground = [YayaToastLayer]::GetForegroundWindow()
if ($foreground -ne [IntPtr]::Zero) {
    [void][YayaToastLayer]::SetWindowPos($toast, $foreground, 0, 0, 0, 0, 0x0053)
}
`;
    await runHiddenPowerShell(script);
}

function truncateNotificationText(value, maxLength) {
    const normalized = String(value || '').replace(/\s+/g, ' ').trim();
    if (normalized.length <= maxLength) return normalized;
    return `${normalized.slice(0, Math.max(1, maxLength - 1))}…`;
}

function getDesktopToastRenderPayload(title, body, avatarUrl, appIconDataUrl, theme) {
    return JSON.stringify({ title, body, avatarUrl, appIconDataUrl, theme })
        .replace(/</g, '\\u003c')
        .replace(/>/g, '\\u003e');
}

function getDesktopToastDisplay(mainWindow) {
    try {
        if (mainWindow && !mainWindow.isDestroyed()) {
            return screen.getDisplayMatching(mainWindow.getBounds());
        }
    } catch (error) { reportIgnoredError(error, 'src/main/services/system-service.js'); }
    return screen.getPrimaryDisplay();
}

function repositionDesktopToasts(mainWindow) {
    const display = getDesktopToastDisplay(mainWindow);
    const workArea = display.workArea;
    const aliveEntries = activeDesktopToasts.filter(entry => !entry.window.isDestroyed());

    aliveEntries.forEach((entry, index) => {
        const distanceFromBottom = aliveEntries.length - index - 1;
        const x = workArea.x + workArea.width - DESKTOP_TOAST_WIDTH - DESKTOP_TOAST_MARGIN;
        const y = workArea.y + workArea.height - DESKTOP_TOAST_HEIGHT - DESKTOP_TOAST_MARGIN
            - distanceFromBottom * (DESKTOP_TOAST_HEIGHT + DESKTOP_TOAST_GAP);
        entry.window.setBounds({
            x: Math.round(x),
            y: Math.round(y),
            width: DESKTOP_TOAST_WIDTH,
            height: DESKTOP_TOAST_HEIGHT
        }, true);
    });
}

function removeDesktopToast(toastWindow, mainWindow) {
    const index = activeDesktopToasts.findIndex(entry => entry.window === toastWindow);
    if (index >= 0) {
        const [entry] = activeDesktopToasts.splice(index, 1);
        if (entry.timer) clearTimeout(entry.timer);
        if (entry.closeTimer) clearTimeout(entry.closeTimer);
    }
    repositionDesktopToasts(mainWindow);
}

function fadeOutDesktopToast(entry) {
    const toastWindow = entry?.window;
    if (!toastWindow || toastWindow.isDestroyed() || entry.closing) return;
    entry.closing = true;
    if (entry.timer) {
        clearTimeout(entry.timer);
        entry.timer = null;
    }

    toastWindow.webContents.executeJavaScript("window.dismissYayaNotification('close')")
        .catch(() => {
            if (!toastWindow.isDestroyed()) toastWindow.close();
        });
    entry.closeTimer = setTimeout(() => {
        if (!toastWindow.isDestroyed()) toastWindow.close();
    }, 360);
}

function openDesktopToastTarget(payload, title, mainWindow) {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
    if (payload.kind === 'private-message') {
        const targetUserId = String(payload.targetUserId || '').trim();
        if (/^\d{1,32}$/.test(targetUserId)) {
            mainWindow.webContents.send('open-private-message-from-notification', {
                targetUserId, memberName: String(payload.memberName || '私信'), iconUrl: String(payload.iconUrl || ''),
                accountGeneration: payload.accountGeneration
            });
        }
        return;
    }
    mainWindow.webContents.send('open-followed-room-from-notification', {
        memberName: String(payload.memberName || title),
        channelId: String(payload.channelId || ''),
        mainChannelId: String(payload.mainChannelId || payload.channelId || ''),
        serverId: String(payload.serverId || ''),
        roomType: payload.roomType === 'small' ? 'small' : 'big'
    });
}

function isWaylandSession() {
    if (process.platform !== 'linux') return false;
    return String(process.env.XDG_SESSION_TYPE || '').toLowerCase() === 'wayland'
        || Boolean(process.env.WAYLAND_DISPLAY);
}

function showNativeLinuxNotification({ title, body, appIcon, payload, mainWindow }) {
    if (!ElectronNotification?.isSupported?.()) return null;

    try {
        const notification = new ElectronNotification({
            title,
            body,
            icon: appIcon && !appIcon.isEmpty() ? appIcon : undefined,
            timeoutType: 'default',
            urgency: 'normal'
        });
        let cleanupTimer = null;
        const cleanup = () => {
            if (cleanupTimer) {
                clearTimeout(cleanupTimer);
                cleanupTimer = null;
            }
            activeNativeNotifications.delete(notification);
        };

        activeNativeNotifications.add(notification);
        notification.once('click', () => {
            openDesktopToastTarget(payload, title, mainWindow);
            cleanup();
        });
        notification.once('close', cleanup);
        notification.once('failed', (_event, error) => {
            console.warn('[软件通知] Linux 原生通知发送失败:', error || 'unknown error');
            cleanup();
        });
        notification.show();
        cleanupTimer = setTimeout(cleanup, 60_000);
        return { success: true, native: true };
    } catch (error) {
        console.warn('[软件通知] Linux 原生通知创建失败:', error.message || error);
        return null;
    }
}

function createDesktopToast(mainWindow, isForegroundFullscreen) {
    const display = getDesktopToastDisplay(mainWindow);
    const workArea = display.workArea;
    const toastWindow = new BrowserWindow({
        x: Math.round(workArea.x + workArea.width - DESKTOP_TOAST_WIDTH - DESKTOP_TOAST_MARGIN),
        y: Math.round(workArea.y + workArea.height - DESKTOP_TOAST_HEIGHT - DESKTOP_TOAST_MARGIN),
        width: DESKTOP_TOAST_WIDTH,
        height: DESKTOP_TOAST_HEIGHT,
        show: false,
        frame: false,
        transparent: true,
        resizable: false,
        movable: false,
        minimizable: false,
        maximizable: false,
        fullscreenable: false,
        skipTaskbar: true,
        alwaysOnTop: !isForegroundFullscreen,
        focusable: true,
        hasShadow: false,
        backgroundColor: '#00000000',
        webPreferences: {
            nodeIntegration: false,
            contextIsolation: true,
            sandbox: true
        }
    });

    if (!isForegroundFullscreen) {
        toastWindow.setAlwaysOnTop(true, 'pop-up-menu');
    }
    toastWindow.setMenuBarVisibility(false);
    const entry = {
        window: toastWindow,
        timer: null,
        closeTimer: null,
        closing: false,
        latest: null,
        rendered: null,
        loaded: Promise.resolve().then(() => toastWindow.loadFile(path.join(__dirname, '../notification-toast.html')))
    };
    activeDesktopToasts.push(entry);
    while (activeDesktopToasts.length > DESKTOP_TOAST_MAX_VISIBLE) {
        fadeOutDesktopToast(activeDesktopToasts.shift());
    }
    repositionDesktopToasts(mainWindow);

    toastWindow.webContents.on('will-navigate', (event, url) => {
        if (!url.startsWith('yaya-notification://')) return;
        event.preventDefault();
        entry.closing = true;
        if (url.startsWith('yaya-notification://open') && entry.rendered) {
            openDesktopToastTarget(entry.rendered.payload, entry.rendered.title, mainWindow);
        }
        if (!toastWindow.isDestroyed()) toastWindow.close();
    });
    toastWindow.on('closed', () => removeDesktopToast(toastWindow, mainWindow));
    return entry;
}

async function showSystemNotification(payload = {}, mainWindow) {
    if (!BrowserWindow || !screen) {
        return { success: false, msg: '当前环境不支持桌面弹窗' };
    }

    const title = truncateNotificationText(payload.title || '牙牙消息', 80);
    const body = truncateNotificationText(payload.body || '收到一条新消息', 220);
    const appIcon = nativeImage.createFromPath(path.join(__dirname, '../../../icon.png'));
    const appIconDataUrl = appIcon.isEmpty() ? '' : appIcon.toDataURL();
    const rawAvatarUrl = String(payload.iconUrl || '').trim();
    const theme = payload.theme === 'dark' ? 'dark' : 'light';
    if (isWaylandSession()) {
        const nativeResult = showNativeLinuxNotification({
            title,
            body,
            appIcon,
            payload,
            mainWindow
        });
        if (nativeResult) return nativeResult;
    }
    const avatarUrl = /^(?:https?:\/\/|data:image\/)/i.test(rawAvatarUrl)
        ? rawAvatarUrl
        : appIconDataUrl;
    const { isForegroundFullscreen } = await getForegroundFullscreenState();
    const renderPayload = getDesktopToastRenderPayload(title, body, avatarUrl, appIconDataUrl, theme);
    const update = { payload, title, sequence: ++desktopToastSequence };
    for (let attempt = 0; attempt < 2; attempt += 1) {
        if (update.sequence !== desktopToastSequence) return { success: true, merged: true };
        const existing = activeDesktopToasts.find(entry => !entry.closing && !entry.window.isDestroyed());
        const entry = existing || createDesktopToast(mainWindow, isForegroundFullscreen);
        const toastWindow = entry.window;
        entry.latest = update;
        if (entry.timer) clearTimeout(entry.timer);
        entry.timer = null;

        try {
            await entry.loaded;
            if (entry.latest !== update) return { success: true, merged: true };
            if (entry.closing) return { success: false, msg: '软件通知弹窗已关闭' };
            if (toastWindow.isDestroyed()) continue;

            const applied = await toastWindow.webContents.executeJavaScript(`window.renderYayaNotification(${renderPayload})`);
            if (applied !== false && (!entry.rendered || entry.rendered.sequence < update.sequence)) entry.rendered = update;
            if (entry.latest !== update) return { success: true, merged: true };
            if (entry.closing) return { success: false, msg: '软件通知弹窗已关闭' };
            if (toastWindow.isDestroyed()) continue;
            if (applied === false) {
                fadeOutDesktopToast(entry);
                continue;
            }
            toastWindow.setAlwaysOnTop(!isForegroundFullscreen, isForegroundFullscreen ? 'normal' : 'pop-up-menu');
            if (isForegroundFullscreen) {
                await placeToastBehindForegroundWindow(toastWindow);
            } else {
                toastWindow.showInactive();
            }
            if (entry.latest === update && !entry.closing && !toastWindow.isDestroyed()) {
                entry.timer = setTimeout(() => fadeOutDesktopToast(entry), DESKTOP_TOAST_DURATION_MS);
            }
            return existing ? { success: true, merged: true } : { success: true };
        } catch (error) {
            if (entry.latest !== update) return { success: true, merged: true };
            if (entry.closing) return { success: false, msg: '软件通知弹窗已关闭' };
            if (toastWindow.isDestroyed()) continue;
            console.warn('[软件通知] 弹窗加载失败:', error.message);
            toastWindow.close();
            return { success: false, msg: '软件通知弹窗加载失败' };
        }
    }
    return { success: false, msg: '软件通知弹窗已关闭' };
}


const MEDIA_DOWNLOAD_BYTE_LIMIT = 16 * 1024 * 1024;
const MEDIA_DOWNLOAD_CHUNK_LIMIT = 1024 * 1024;
const MEDIA_DOWNLOAD_STREAM_LIMIT = 512 * 1024 * 1024;
const MEDIA_DOWNLOAD_IDLE_MS = 60_000;
const mediaDownloadSessions = new Map();

async function resolveMediaDownload({ filename, dlType, subFolder }) {
    if (!['media', 'flip', 'voice', 'message-video', 'message-image'].includes(dlType)) throw new Error('下载类型无效');
    const fileName = safeFileName(filename, '');
    const extension = path.extname(fileName);
    const audio = /^\.(?:mp3|m4a|aac|wav|amr|ogg|opus|flac|webm)$/i.test(extension);
    const video = /^\.(?:mp4|mov|webm)$/i.test(extension);
    const image = /^\.(?:png|jpe?g|gif|webp|bmp|avif)$/i.test(extension);
    const supported = dlType === 'message-video' ? video : dlType === 'message-image' ? image : audio || (dlType !== 'voice' && (image || video));
    if (!supported) {
        throw new Error('不支持保存此文件类型');
    }
    const pathType = dlType.startsWith('message-') ? 'voice' : dlType;
    const configuredDir = getSettingValue(`yaya_path_${pathType}`).value;
    if (typeof configuredDir !== 'string' || !path.isAbsolute(configuredDir)) {
        throw new Error('请在设置中选择有效的下载目录');
    }

    await fs.promises.mkdir(configuredDir, { recursive: true });
    const root = await fs.promises.realpath(configuredDir);
    const dir = path.join(root, safeFileName(subFolder, ''));
    if (dir !== root) {
        await fs.promises.mkdir(dir).catch(error => {
            if (error.code !== 'EEXIST') throw error;
        });
        if (!(await fs.promises.lstat(dir)).isDirectory()) throw new Error('下载子目录无效');
    }

    return { dir, fileName, extension, base: path.basename(fileName, extension) };
}

async function saveToAvailableMediaPath({ dir, fileName, extension, base }, write) {
    for (let suffix = 0; ; suffix += 1) {
        const destination = path.join(dir, suffix ? `${base}_${suffix}${extension}` : fileName);
        try {
            await write(destination);
            return { success: true };
        } catch (error) {
            if (error.code !== 'EEXIST') throw error;
        }
    }
}

async function saveMediaDownload({ bytes, ...metadata } = {}) {
    if (!(bytes instanceof Uint8Array) || !bytes.length) throw new Error('下载文件数据无效');
    if (bytes.length > MEDIA_DOWNLOAD_BYTE_LIMIT) throw new Error('文件超过单次保存上限，请使用分段下载');
    const target = await resolveMediaDownload(metadata);
    return saveToAvailableMediaPath(target, async destination => {
        const file = await fs.promises.open(destination, 'wx');
        try {
            try { await file.writeFile(bytes); }
            finally { await file.close(); }
        } catch (error) {
            await fs.promises.rm(destination, { force: true });
            throw error;
        }
    });
}

function disposeMediaDownload(download) {
    mediaDownloadSessions.delete(download.id);
    clearTimeout(download.timer);
    download.owner.removeListener('destroyed', download.cancel);
    download.owner.removeListener('render-process-gone', download.cancel);
}

async function removePartialMedia(download) {
    try { await download.file.close(); }
    finally { await fs.promises.rm(download.partial, { force: true }); }
}

function refreshMediaDownloadTimeout(download) {
    clearTimeout(download.timer);
    download.timer = setTimeout(download.cancel, MEDIA_DOWNLOAD_IDLE_MS);
    download.timer.unref();
}

async function beginMediaDownload(owner, { contentLength, ...metadata } = {}) {
    if (Number(contentLength) > MEDIA_DOWNLOAD_STREAM_LIMIT) throw new Error('下载文件超过 512 MiB');
    const target = await resolveMediaDownload(metadata);
    const id = crypto.randomUUID();
    const partial = path.join(target.dir, `.yaya-${id}.part`);
    const download = { id, owner, target, partial, size: 0, busy: false, aborted: false };
    download.file = await fs.promises.open(partial, 'wx');
    if (owner.isDestroyed()) {
        await removePartialMedia(download);
        throw new Error('下载窗口已关闭');
    }
    download.cancel = () => {
        abortMediaDownload(owner, { id }).catch(error => reportIgnoredError(error, 'media-download-cleanup'));
    };
    mediaDownloadSessions.set(id, download);
    owner.once('destroyed', download.cancel);
    owner.once('render-process-gone', download.cancel);
    refreshMediaDownloadTimeout(download);
    return { id };
}

function findMediaDownload(owner, id) {
    const download = mediaDownloadSessions.get(id);
    if (!download || download.owner !== owner || download.busy || download.aborted) throw new Error('下载会话无效或正在写入');
    return download;
}

async function appendMediaDownload(owner, { id, bytes } = {}) {
    const download = findMediaDownload(owner, id);
    if (!(bytes instanceof Uint8Array) || !bytes.length || bytes.length > MEDIA_DOWNLOAD_CHUNK_LIMIT) {
        throw new Error('下载分段数据无效');
    }
    if (download.size + bytes.length > MEDIA_DOWNLOAD_STREAM_LIMIT) {
        await abortMediaDownload(owner, { id });
        throw new Error('下载文件超过 512 MiB');
    }
    download.busy = true;
    refreshMediaDownloadTimeout(download);
    try {
        await download.file.writeFile(bytes);
        if (download.aborted) throw new Error('下载已取消');
        download.size += bytes.length;
    } catch (error) {
        if (!download.aborted) {
            download.aborted = true;
            disposeMediaDownload(download);
        }
        throw error;
    } finally {
        download.busy = false;
        if (download.aborted) await removePartialMedia(download);
    }
}

async function finishMediaDownload(owner, { id } = {}) {
    const download = findMediaDownload(owner, id);
    disposeMediaDownload(download);
    try {
        if (!download.size) throw new Error('下载文件为空');
        await download.file.close();
        return await saveToAvailableMediaPath(download.target, async destination => {
            try {
                await fs.promises.link(download.partial, destination);
            } catch (error) {
                if (!['ENOSYS', 'ENOTSUP', 'EOPNOTSUPP', 'EPERM', 'EXDEV', 'EINVAL'].includes(error.code)) throw error;
                await fs.promises.copyFile(download.partial, destination, fs.constants.COPYFILE_EXCL);
            }
        });
    } finally {
        await removePartialMedia(download);
    }
}

async function abortMediaDownload(owner, { id } = {}) {
    const download = mediaDownloadSessions.get(id);
    if (!download || download.owner !== owner) return;
    download.aborted = true;
    disposeMediaDownload(download);
    if (download.busy) return;
    await removePartialMedia(download);
}

function normalizeImageContentType(value) {
    const contentType = String(value || '').split(';')[0].trim().toLowerCase();
    return /^image\/[a-z0-9.+-]+$/.test(contentType) ? contentType : 'image/jpeg';
}

async function fetchRemoteImageDataUrl({ url } = {}) {
    const remoteUrl = String(url || '').trim();
    if (!/^https?:\/\//i.test(remoteUrl)) {
        return { success: false, msg: '图片地址无效' };
    }

    try {
        const response = await axios.get(remoteUrl, {
            responseType: 'arraybuffer',
            timeout: 20000,
            maxContentLength: 30 * 1024 * 1024,
            headers: {
                Accept: 'image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8',
                Referer: 'https://h5.48.cn/',
                'User-Agent': 'Mozilla/5.0'
            }
        });

        const contentType = normalizeImageContentType(response.headers?.['content-type']);
        const body = Buffer.from(response.data || []);
        if (!body.length) {
            return { success: false, msg: '图片内容为空' };
        }

        return {
            success: true,
            dataUrl: `data:${contentType};base64,${body.toString('base64')}`
        };
    } catch (error) {
        return {
            success: false,
            msg: error.message || '图片加载失败'
        };
    }
}

function normalizeThumbnailWidth(value) {
    const width = Number(value) || 520;
    return Math.max(160, Math.min(900, Math.round(width)));
}

function getImageThumbnailCachePath(url, width) {
    const { internalDataDir } = ensureStoragePaths();
    const cacheDir = path.join(internalDataDir, 'image-thumb-cache');
    const key = crypto.createHash('sha1').update(`${width}:${url}`).digest('hex');
    return {
        cacheDir,
        filePath: path.join(cacheDir, `${key}.jpg`)
    };
}

function readCachedThumbnail(filePath) {
    try {
        if (fs.existsSync(filePath) && fs.statSync(filePath).size > 128) {
            return {
                success: true,
                cached: true,
                url: pathToFileURL(filePath).href
            };
        }
    } catch (error) { reportIgnoredError(error, 'src/main/services/system-service.js'); }

    return null;
}

async function cleanupImageThumbnailCache(cacheDir) {
    try {
        const names = (await fs.promises.readdir(cacheDir)).filter(name => /\.jpg$/i.test(name));
        const stats = await Promise.all(names.map(async (name) => {
            const filePath = path.join(cacheDir, name);
            try {
                const stat = await fs.promises.stat(filePath);
                return { filePath, size: stat.size, mtimeMs: stat.mtimeMs };
            } catch {
                return null;
            }
        }));
        const entries = stats.filter(Boolean);

        let totalSize = entries.reduce((sum, entry) => sum + entry.size, 0);
        if (totalSize <= IMAGE_THUMB_CACHE_LIMIT_BYTES) return;

        entries.sort((left, right) => left.mtimeMs - right.mtimeMs);
        for (const entry of entries) {
            if (totalSize <= IMAGE_THUMB_CACHE_LIMIT_BYTES) break;
            try {
                await fs.promises.unlink(entry.filePath);
                totalSize -= entry.size;
            } catch (error) { reportIgnoredError(error, 'src/main/services/system-service.js'); }
        }
    } catch (error) { reportIgnoredError(error, 'src/main/services/system-service.js'); }
}

function scheduleImageThumbnailCleanup(cacheDir) {
    imageThumbWritesSinceCleanup += 1;
    const now = Date.now();
    if (imageThumbCleanupPromise) return;
    if (imageThumbWritesSinceCleanup < IMAGE_THUMB_CLEANUP_WRITE_THRESHOLD
        && now - imageThumbLastCleanupAt < IMAGE_THUMB_CLEANUP_MIN_INTERVAL_MS) {
        return;
    }
    imageThumbWritesSinceCleanup = 0;
    imageThumbLastCleanupAt = now;
    imageThumbCleanupPromise = cleanupImageThumbnailCache(cacheDir).finally(() => {
        imageThumbCleanupPromise = null;
    });
}

async function createCachedImageThumbnail({ url, width, previewUrl, cacheOnly, immediate } = {}) {
    const remoteUrl = String(url || '').trim();
    const targetWidth = normalizeThumbnailWidth(width);

    if (!/^https?:\/\//i.test(remoteUrl)) {
        return { success: false, msg: '图片地址无效' };
    }

    const { cacheDir, filePath } = getImageThumbnailCachePath(remoteUrl, targetWidth);
    const cached = readCachedThumbnail(filePath);
    if (cached) return cached;

    if (previewUrl && targetWidth < 520) {
        const previous = readCachedThumbnail(getImageThumbnailCachePath(remoteUrl, 520).filePath);
        if (previous) return previous;
    }

    if (cacheOnly) return { success: false, cached: false };

    const cacheKey = `${immediate ? 'bytes' : 'file'}:${targetWidth}:${remoteUrl}`;
    if (imageThumbInflight.has(cacheKey)) {
        return imageThumbInflight.get(cacheKey);
    }

    let backgroundWrite;
    const promise = (async () => {
        async function downloadImage(source, timeout) {
            const response = await axios.get(source, {
                responseType: 'arraybuffer',
                timeout,
                signal: previewUrl ? AbortSignal.timeout(timeout) : undefined,
                maxContentLength: 30 * 1024 * 1024,
                headers: {
                    Accept: 'image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8',
                    Referer: 'https://h5.48.cn/',
                    'User-Agent': 'Mozilla/5.0'
                }
            });
            const body = Buffer.isBuffer(response.data) ? response.data : Buffer.from(response.data || []);
            const image = nativeImage.createFromBuffer(body);
            if (image.isEmpty()) {
                if (previewUrl && source === remoteUrl && body.length) {
                    const type = normalizeImageContentType(response.headers?.['content-type']);
                    return { dataUrl: `data:${type};base64,${body.toString('base64')}` };
                }
                throw new Error('图片解码失败');
            }
            if (immediate && body.length > 128 && body.length <= 256 * 1024
                && body[0] === 0xff && body[1] === 0xd8 && image.getSize().width <= targetWidth) {
                return { jpeg: body };
            }
            return image;
        }

        const prefix = remoteUrl.split('#')[0];
        const expected = prefix + (prefix.includes('?') ? '&' : '?') + 'imageView&thumbnail=' + targetWidth + 'x0';
        const image = previewUrl === expected
            ? await downloadImage(previewUrl, 2000).catch(() => downloadImage(remoteUrl, 8000))
            : await downloadImage(remoteUrl, previewUrl ? 8000 : 20000);

        if (image.dataUrl) return { success: true, url: image.dataUrl };
        let bytes = image.jpeg;
        if (!bytes) {
            const size = image.getSize();
            const resizeWidth = Math.min(targetWidth, size.width || targetWidth);
            const resized = resizeWidth === size.width ? image : image.resize({ width: resizeWidth, quality: 'good' });
            bytes = resized.toJPEG(78);
        }
        if (!bytes || bytes.length <= 128) {
            return { success: false, msg: '缩略图生成失败' };
        }

        async function storeThumbnail() {
            await fs.promises.mkdir(cacheDir, { recursive: true });
            const tempPath = `${filePath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
            try {
                await fs.promises.writeFile(tempPath, bytes);
                await fs.promises.rename(tempPath, filePath);
            } catch (error) {
                await fs.promises.unlink(tempPath).catch(() => {});
                if (!fs.existsSync(filePath)) {
                    throw error;
                }
            }

            scheduleImageThumbnailCleanup(cacheDir);
        }

        if (immediate) {
            backgroundWrite = storeThumbnail().catch(error => reportIgnoredError(error, 'weibo:cache-write'));
            return { success: true, cached: false, bytes };
        }

        await storeThumbnail();
        return {
            success: true,
            cached: false,
            url: pathToFileURL(filePath).href
        };
    })().catch((error) => ({
        success: false,
        msg: error.message || '缩略图缓存失败'
    })).finally(() => {
        if (backgroundWrite) backgroundWrite.then(() => imageThumbInflight.delete(cacheKey));
        else imageThumbInflight.delete(cacheKey);
    });

    imageThumbInflight.set(cacheKey, promise);
    return promise;
}


async function openDirectoryDialog(mainWindow) {
    const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow, {
        properties: ['openDirectory', 'createDirectory'],
        title: '选择保存路径'
    });

    if (canceled) {
        return null;
    }

    return filePaths[0];
}

async function openMessageDataFolder() {
    try {
        const { htmlDir } = ensureStoragePaths();
        const result = await shell.openPath(htmlDir);
        if (result) {
            return { success: false, msg: result };
        }

        return { success: true, path: htmlDir };
    } catch (error) {
        return { success: false, msg: error.message };
    }
}

async function openDownloadLocation(payload = {}) {
    try {
        const targetFile = String(payload?.filePath || '').trim();
        if (targetFile && fs.existsSync(targetFile)) {
            shell.showItemInFolder(targetFile);
            return { success: true, path: targetFile };
        }
        const candidates = [
            targetFile ? path.dirname(targetFile) : '',
            String(payload?.savePath || '').trim(),
            app.getPath('downloads')
        ].filter(Boolean);
        const folder = candidates.find(dir => fs.existsSync(dir)) || app.getPath('downloads');
        fs.mkdirSync(folder, { recursive: true });
        const result = await shell.openPath(folder);
        if (result) {
            return { success: false, msg: result };
        }
        return { success: true, path: folder };
    } catch (error) {
        return { success: false, msg: error.message };
    }
}

async function checkIpInfo() {
    try {
        const response = await axios.get('http://ip-api.com/json/?lang=zh-CN', { timeout: 5000 });
        if (response.data && response.data.status === 'success') {
            return { success: true, data: response.data };
        }

        return { success: false, msg: '获取失败' };
    } catch (error) {
        return { success: false, msg: error.message || '网络请求超时' };
    }
}

async function checkIpDomestic() {
    try {
        const response = await axios.get('https://myip.ipip.net', { timeout: 5000 });
        return { success: true, data: response.data.replace(/\s+/g, ' ').trim() };
    } catch (error) {
        return { success: false, msg: '连接失败' };
    }
}

async function checkIpForeign() {
    try {
        const response = await axios.get('http://ip-api.com/json/?lang=zh-CN', { timeout: 8000 });
        if (response.data && response.data.status === 'success') {
            return { success: true, data: response.data };
        }

        return { success: false, msg: '获取失败' };
    } catch (error) {
        return { success: false, msg: '连接失败' };
    }
}

async function fetchGoogleInfo(port, sourceName, host = '127.0.0.1') {
    try {
        const response = await axios.get('http://ip-api.com/json/?lang=zh-CN', {
            timeout: 5000,
            proxy: { host, port }
        });

        if (response.data && response.data.status === 'success') {
            return { success: true, data: response.data, usedProxy: sourceName };
        }
    } catch (error) {
        return { success: false, msg: `端口${port}能通Google，但查IP失败` };
    }

    return {
        success: true,
        data: { query: '连接成功', country: 'Google', regionName: '通畅', isp: 'Google Services' }
    };
}

async function checkIpGoogle() {
    const commonPorts = [
        ...Array.from({ length: 10 }, (_, index) => 7890 + index),
        ...Array.from({ length: 10 }, (_, index) => 10800 + index),
        8888,
        1080
    ];
    const googleTestUrl = 'http://www.google.com/generate_204';

    const checkPort = async (port, host = '127.0.0.1', signal) => {
        try {
            await axios.get(googleTestUrl, {
                timeout: 1500,
                proxy: { host, port },
                validateStatus: (status) => status === 204 || status === 200,
                ...(signal ? { signal } : {})
            });

            return port;
        } catch (error) {
            return null;
        }
    };

    console.log('[Google检测] 开始扫描代理端口...');

    try {
        const proxyStr = await session.defaultSession.resolveProxy(googleTestUrl);
        const match = proxyStr.match(/PROXY\s+([^\s:]+):(\d+)/i);
        if (match) {
            const host = match[1];
            const port = parseInt(match[2], 10);
            if (host && Number.isInteger(port) && port >= 1 && port <= 65535) {
                const result = await checkPort(port, host);
                if (result) {
                    return fetchGoogleInfo(port, '系统代理', host);
                }
            }
        }
    } catch (error) { reportIgnoredError(error, 'src/main/services/system-service.js'); }

    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    try {
        let workingPort;
        try {
            workingPort = await Promise.any(
                commonPorts.map(async (port) => {
                    const result = await checkPort(port, '127.0.0.1', controller?.signal);
                    if (!result) {
                        throw new Error('fail');
                    }

                    return result;
                })
            );
        } finally {
            controller?.abort();
        }

        console.log(`[Google检测] 发现可用端口: ${workingPort}`);
        return fetchGoogleInfo(workingPort, `端口${workingPort}`);
    } catch (error) {
        console.error('所有端口扫描均失败');
        return {
            success: false,
            msg: '连接失败。\n已扫描端口: 7890-7899, 10800-10809\n请确认已开启 HTTP 代理。'
        };
    }
}

const WINDOWS_POTPLAYER_CACHE_TTL_MS = 60_000;
const ALLOWED_EXTERNAL_PLAYER_PROTOCOLS = new Set(['http:', 'https:', 'rtmp:', 'rtmps:', 'rtsp:', 'mms:', 'file:']);
let windowsPotPlayerCache = { checkedAt: 0, paths: [] };

function spawnDetached(command, args) {
    return new Promise((resolve, reject) => {
        const child = spawn(command, args, {
            detached: true,
            stdio: 'ignore'
        });

        let settled = false;

        child.once('error', (error) => {
            if (settled) return;
            settled = true;
            reject(error);
        });

        child.once('spawn', () => {
            if (settled) return;
            settled = true;
            child.unref();
            resolve();
        });
    });
}

function execFileText(command, args, timeout = 3000) {
    return new Promise((resolve, reject) => {
        execFile(command, args, {
            encoding: 'utf8',
            windowsHide: true,
            timeout
        }, (error, stdout) => {
            if (error) {
                reject(error);
                return;
            }
            resolve(String(stdout || ''));
        });
    });
}

function waitForExitSuccess(command, args, timeout = 5000) {
    return new Promise((resolve, reject) => {
        execFile(command, args, {
            encoding: 'utf8',
            windowsHide: true,
            timeout
        }, (error) => {
            if (error) {
                reject(error);
                return;
            }
            resolve();
        });
    });
}

function stripWindowsCommandValue(value) {
    return String(value || '')
        .trim()
        .replace(/^"([^"]+)".*$/, '$1')
        .replace(/\s*"%1".*$/i, '')
        .replace(/^([^"]+?\.exe).*$/i, '$1')
        .trim();
}

function parseRegistryDefaultValue(output) {
    const line = String(output || '').split(/\r?\n/).find(item => /\s+REG_\w+\s+/i.test(item));
    if (!line) return '';
    const parts = line.split(/\s+REG_\w+\s+/i);
    return parts.length > 1 ? parts.slice(1).join(' ').trim() : '';
}

async function queryRegistryDefaultValue(key) {
    try {
        const output = await execFileText('reg', ['query', key, '/ve'], 3000);
        return parseRegistryDefaultValue(output);
    } catch (error) {
        return '';
    }
}

async function getRegisteredWindowsPotPlayerPaths() {
    const now = Date.now();
    if (now - windowsPotPlayerCache.checkedAt < WINDOWS_POTPLAYER_CACHE_TTL_MS) {
        return windowsPotPlayerCache.paths.filter(playerPath => fs.existsSync(playerPath));
    }

    const registryKeys = [
        'HKCU\\Software\\Classes\\potplayer\\shell\\open\\command',
        'HKCR\\potplayer\\shell\\open\\command',
        'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\PotPlayerMini64.exe',
        'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\PotPlayerMini.exe',
        'HKCU\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\PotPlayerMini64.exe',
        'HKCU\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\PotPlayerMini.exe'
    ];

    const values = await Promise.all(registryKeys.map(key => queryRegistryDefaultValue(key)));
    const paths = [...new Set(values
        .map(value => stripWindowsCommandValue(value))
        .filter(playerPath => playerPath && /\.exe$/i.test(playerPath) && fs.existsSync(playerPath)))];
    windowsPotPlayerCache = { checkedAt: Date.now(), paths };
    return paths;
}

async function getExternalPlayerCandidates(mediaUrl) {
    if (process.platform === 'win32') {
        const registeredPlayers = (await getRegisteredWindowsPotPlayerPaths())
            .map(command => ({ command, args: [mediaUrl], needsPathCheck: true }));
        return [
            ...registeredPlayers,
            { command: 'C:\\PotPlayer\\PotPlayerMini64.exe', args: [mediaUrl], needsPathCheck: true },
            { command: 'C:\\PotPlayer\\PotPlayerMini.exe', args: [mediaUrl], needsPathCheck: true },
            { command: 'C:\\Program Files\\DAUM\\PotPlayer\\PotPlayerMini64.exe', args: [mediaUrl], needsPathCheck: true },
            { command: 'C:\\Program Files\\DAUM\\PotPlayer\\PotPlayerMini.exe', args: [mediaUrl], needsPathCheck: true },
            { command: 'C:\\Program Files\\PotPlayer\\PotPlayerMini64.exe', args: [mediaUrl], needsPathCheck: true },
            { command: 'C:\\Program Files (x86)\\DAUM\\PotPlayer\\PotPlayerMini.exe', args: [mediaUrl], needsPathCheck: true },
            { command: 'PotPlayerMini64.exe', args: [mediaUrl] },
            { command: 'PotPlayerMini.exe', args: [mediaUrl] }
        ];
    }

    if (process.platform === 'darwin') {
        return [
            { command: '/Applications/VLC.app/Contents/MacOS/VLC', args: [mediaUrl], needsPathCheck: true },
            { command: path.join(os.homedir(), 'Applications', 'VLC.app', 'Contents', 'MacOS', 'VLC'), args: [mediaUrl], needsPathCheck: true },
            { command: 'open', args: ['-a', 'VLC', mediaUrl], waitForExit: true }
        ];
    }

    return [
        { command: 'vlc', args: [mediaUrl] },
        { command: '/snap/bin/vlc', args: [mediaUrl], needsPathCheck: true },
        {
            command: 'flatpak',
            args: ['run', 'org.videolan.VLC', mediaUrl],
            precheck: { command: 'flatpak', args: ['info', 'org.videolan.VLC'] }
        }
    ];
}

async function openExternalPlayer({ url } = {}) {
    const mediaUrl = String(url || '').trim();
    if (!mediaUrl || mediaUrl.startsWith('-')) {
        return { success: false, msg: mediaUrl ? '媒体地址无效' : '媒体地址不能为空' };
    }

    let parsedUrl;
    try {
        parsedUrl = new URL(mediaUrl);
    } catch (error) {
        return { success: false, msg: '媒体地址无效' };
    }
    if (!ALLOWED_EXTERNAL_PLAYER_PROTOCOLS.has(parsedUrl.protocol)) {
        return { success: false, msg: '不支持使用外置播放器打开该协议地址' };
    }

    const safeMediaUrl = parsedUrl.href;
    const candidates = await getExternalPlayerCandidates(safeMediaUrl);
    const errors = [];

    for (const candidate of candidates) {
        try {
            if (candidate.needsPathCheck && !fs.existsSync(candidate.command)) {
                continue;
            }
            if (candidate.precheck) {
                await waitForExitSuccess(candidate.precheck.command, candidate.precheck.args, 3000);
            }
            if (candidate.waitForExit) {
                await waitForExitSuccess(candidate.command, candidate.args, 5000);
            } else {
                await spawnDetached(candidate.command, candidate.args);
            }
            return {
                success: true,
                player: process.platform === 'win32' ? 'PotPlayer' : 'VLC'
            };
        } catch (error) {
            errors.push(`${candidate.command}: ${error.message}`);
        }
    }

    if (process.platform === 'win32') {
        try {
            await shell.openExternal(`potplayer://${safeMediaUrl}`);
            return { success: true, player: 'PotPlayer' };
        } catch (error) {
            errors.push(`potplayer:// ${error.message}`);
        }
    }

    return {
        success: false,
        msg: process.platform === 'win32'
            ? '未找到可用的 PotPlayer，请先安装 PotPlayer'
            : '未找到可用的 VLC，请先安装 VLC',
        detail: errors.join('\n')
    };
}

module.exports = {
    showSystemNotification,
    saveMediaDownload,
    beginMediaDownload,
    appendMediaDownload,
    finishMediaDownload,
    abortMediaDownload,
    openDirectoryDialog,
    openMessageDataFolder,
    openDownloadLocation,
    fetchRemoteImageDataUrl,
    createCachedImageThumbnail,
    checkIpInfo,
    checkIpDomestic,
    checkIpForeign,
    checkIpGoogle,
    openExternalPlayer
};
