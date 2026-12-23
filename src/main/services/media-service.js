const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const net = require('net');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const { pipeline } = require('stream/promises');
const { pathToFileURL, fileURLToPath } = require('url');
const { app } = require('electron');
const axios = require('axios');
let ffmpegModule = null;
let ffmpegPathApplied = false;
let NodeMediaServerCtor = null;
const { reportIgnoredError } = require('../../common/error-utils');
const settingsService = require('./settings-service');

const REMOTE_MEDIA_PROTOCOLS = 'file,http,https,tcp,tls,crypto,rtmp,rtmps,httpproxy';
const activeCommands = new Map();
const recordCommands = new Map();
const liveRecordSessions = new Map();
const compatVodJobs = new Map();
const compatVodCommands = new Map();
const compatVodFiles = new Set();
const compatVodTempFiles = new Set();
const compatVodOwnerRefs = new Map();
const compatVodFileRefs = new Map();
const roomRadioRecordingSessions = new Map();
const LIVE_RECORD_SHUTDOWN_TIMEOUT_MS = 30_000;
const LIVE_RECORD_RECOVERY_MIN_AGE_MS = 15_000;
const LIVE_RECORD_SESSION_IDLE_FINALIZE_MS = 90_000;
const MAX_COMPAT_VOD_FILES = 3;
let mediaShutdownInProgress = false;
let liveRecordRecoveryPromise = null;

const ffmpegName = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
const packagedFfmpegPath = process.resourcesPath ? path.join(process.resourcesPath, ffmpegName) : '';

function resolveDevelopmentFfmpegPath() {
    if (app?.isPackaged) return null;
    try {
        const ffmpegPath = require('ffmpeg-static');
        return typeof ffmpegPath === 'string' ? ffmpegPath : null;
    } catch (error) {
        reportIgnoredError(error, 'media-service:load-development-ffmpeg');
        return null;
    }
}

let resolvedStaticFfmpegPath;
function getStaticFfmpegPath() {
    if (resolvedStaticFfmpegPath === undefined) {
        resolvedStaticFfmpegPath = resolveDevelopmentFfmpegPath();
    }
    return resolvedStaticFfmpegPath;
}

function hasSystemFfmpeg() {
    try {
        const result = spawnSync('ffmpeg', ['-version'], {
            windowsHide: true,
            stdio: 'ignore'
        });

        return !result.error && result.status === 0;
    } catch (error) {
        return false;
    }
}

function resolveFfmpegConfig() {
    if (process.platform === 'linux' && hasSystemFfmpeg()) {
        return { path: 'ffmpeg', source: 'system', isAvailable: true };
    }

    if (app?.isPackaged && packagedFfmpegPath && fs.existsSync(packagedFfmpegPath)) {
        return { path: packagedFfmpegPath, source: 'packaged', isAvailable: true };
    }

    const devFfmpegPath = getStaticFfmpegPath();
    if (devFfmpegPath && fs.existsSync(devFfmpegPath)) {
        return { path: devFfmpegPath, source: 'static', isAvailable: true };
    }

    if (hasSystemFfmpeg()) {
        return { path: 'ffmpeg', source: 'system', isAvailable: true };
    }

    return {
        path: app?.isPackaged && packagedFfmpegPath ? packagedFfmpegPath : (devFfmpegPath || ffmpegName),
        source: 'missing',
        isAvailable: false
    };
}

let resolvedFfmpegConfig = null;
function getFfmpegConfig() {
    if (!resolvedFfmpegConfig) {
        resolvedFfmpegConfig = resolveFfmpegConfig();
        if (!resolvedFfmpegConfig.isAvailable) {
            console.error('CRITICAL: FFmpeg binary not found:', resolvedFfmpegConfig.path);
        }
    }
    return resolvedFfmpegConfig;
}

const ffmpegConfig = new Proxy({}, {
    get(_target, prop) {
        return getFfmpegConfig()[prop];
    },
    has(_target, prop) {
        return prop in getFfmpegConfig();
    },
    ownKeys() {
        return Reflect.ownKeys(getFfmpegConfig());
    },
    getOwnPropertyDescriptor(_target, prop) {
        return Object.getOwnPropertyDescriptor(getFfmpegConfig(), prop);
    }
});

function getFfmpeg() {
    if (!ffmpegModule) {
        ffmpegModule = require('fluent-ffmpeg');
    }
    if (!ffmpegPathApplied) {
        ffmpegModule.setFfmpegPath(getFfmpegConfig().path);
        ffmpegPathApplied = true;
    }
    return ffmpegModule;
}

function ffmpeg(...args) {
    return getFfmpeg()(...args);
}

function getNodeMediaServer() {
    if (!NodeMediaServerCtor) {
        NodeMediaServerCtor = require('node-media-server');
    }
    return NodeMediaServerCtor;
}

const proxySessions = new Map();
let mediaServer = null;
let mediaServerPorts = null;
let mediaServerStartPromise = null;
let mediaServerStopPromise = null;

const MEDIA_SERVER_HOST = '127.0.0.1';
const DEFAULT_RTMP_PORT = 1935;
const DEFAULT_HTTP_PORT = 8888;
const PROXY_START_TIMEOUT_MS = 8000;
const CLIP_READ_TIMEOUT_US = 20_000_000;
const CLIP_NO_PROGRESS_TIMEOUT_MS = 60_000;
const HLS_CLIP_PREROLL_SECONDS = 12;
const LIVE_RECORD_DISK_CHECK_INTERVAL_MS = 30_000;
const LIVE_RECORD_MIN_FREE_BYTES = 512 * 1024 * 1024;
const LIVE_RECORD_FINALIZE_RESERVE_BYTES = 256 * 1024 * 1024;

function stopCommand(command, signal = 'SIGKILL') {
    if (!command) {
        return;
    }

    try {
        command.kill(signal);
    } catch (error) { reportIgnoredError(error, 'src/main/services/media-service.js'); }
}

function isPortAvailable(port) {
    return new Promise((resolve) => {
        const server = net.createServer();

        server.once('error', () => resolve(false));
        server.once('listening', () => {
            server.close(() => resolve(true));
        });
        server.listen(port, MEDIA_SERVER_HOST);
    });
}

async function findAvailablePort(basePort, attempts = 20) {
    for (let offset = 0; offset < attempts; offset += 1) {
        const candidatePort = basePort + offset;
        if (await isPortAvailable(candidatePort)) {
            return candidatePort;
        }
    }

    throw new Error(`媒体代理端口不可用: ${basePort}-${basePort + attempts - 1}`);
}

function getServerObjects(nms) {
    return [
        nms?.httpServer?.httpServer,
        nms?.httpServer?.httpsServer,
        nms?.httpServer?.wsServer,
        nms?.httpServer?.wssServer,
        nms?.rtmpServer?.tcpServer,
        nms?.rtmpServer?.tlsServer
    ].filter(Boolean);
}

function closeServerObject(server) {
    if (!server || typeof server.close !== 'function') {
        return;
    }

    try {
        server.close();
    } catch (error) { reportIgnoredError(error, 'src/main/services/media-service.js'); }
}

async function closeMediaServer(server) {
    const closeListeners = () => getServerObjects(server).forEach(closeServerObject);
    if (typeof server?.stop !== 'function') return closeListeners();
    try {
        await server.stop();
    } catch (error) {
        closeListeners();
        reportIgnoredError(error, 'media-service:stop-media-server');
    }
}

function stopMediaServer() {
    if (!mediaServer) return;

    mediaServerStopPromise = closeMediaServer(mediaServer);
    mediaServer = null;
    mediaServerPorts = null;
}

async function startMediaServer() {
    if (mediaServer && mediaServerPorts) {
        return mediaServerPorts;
    }

    if (mediaServerStartPromise) {
        return mediaServerStartPromise;
    }

    mediaServerStartPromise = (async () => {
        await mediaServerStopPromise;
        mediaServerStopPromise = null;
        const rtmpPort = await findAvailablePort(DEFAULT_RTMP_PORT);
        const httpPort = await findAvailablePort(DEFAULT_HTTP_PORT);
        const NodeMediaServerClass = getNodeMediaServer();
        const nextServer = new NodeMediaServerClass({
            bind: MEDIA_SERVER_HOST,
            webadmin: { enable: false },
            store: { path: path.join(app.getPath('userData'), 'media-proxy') },
            rtmp: { port: rtmpPort, chunk_size: 60000, gop_cache: true, ping: 30, ping_timeout: 60 },
            http: { port: httpPort, allow_origin: '*', mediaroot: './media' }
        });
        nextServer.httpServer.wsServer.on('connection', attachProxySocket);
        const serverObjects = getServerObjects(nextServer);

        return await new Promise((resolve, reject) => {
            let settled = false;
            let pending = serverObjects.length + 1;
            let runPromise;
            const cleanupListeners = [];

            const finish = () => {
                if (settled) return;
                pending -= 1;
                if (pending > 0) return;

                settled = true;
                cleanupListeners.forEach((cleanup) => cleanup());
                mediaServer = nextServer;
                mediaServerPorts = { rtmpPort, httpPort };
                resolve(mediaServerPorts);
            };

            const fail = async (error) => {
                if (settled) return;
                settled = true;
                await runPromise?.catch(() => {});
                cleanupListeners.forEach((cleanup) => cleanup());
                await closeMediaServer(nextServer);
                reject(new Error(`媒体代理启动失败: ${error.message}`));
            };

            serverObjects.forEach((server) => {
                const onListening = () => finish();
                const onError = (error) => fail(error);
                server.once('listening', onListening);
                server.once('error', onError);
                cleanupListeners.push(() => {
                    server.removeListener('listening', onListening);
                    server.removeListener('error', onError);
                });
            });

            try {
                runPromise = Promise.resolve(nextServer.run());
                runPromise.then(finish, fail);
            } catch (error) {
                fail(error);
            }
        });
    })();

    try {
        return await mediaServerStartPromise;
    } finally {
        mediaServerStartPromise = null;
    }
}

function resolveDownloadFolder(customPath) {
    return (customPath && fs.existsSync(customPath)) ? customPath : app.getPath('downloads');
}

function sanitizeFileName(fileName) {
    return String(fileName || '').replace(/[\\/:*?"<>|]/g, '_');
}

function getUniqueMediaPath(folderPath, baseName, extension) {
    const safeBaseName = sanitizeFileName(baseName || `恢复的直播录制_${Date.now()}`);
    let candidatePath = path.join(folderPath, `${safeBaseName}${extension}`);
    let suffix = 1;
    while (fs.existsSync(candidatePath)) {
        candidatePath = path.join(folderPath, `${safeBaseName}_${suffix}${extension}`);
        suffix += 1;
    }
    return candidatePath;
}

function getRecoveredLiveRecordBaseName(fileName) {
    const withoutExtension = String(fileName || '').replace(/\.ts$/i, '');
    return withoutExtension
        .replace(/^未完成_/, '')
        .replace(/_auto_live_record_.+?_\d+$/i, '')
        .replace(/_rec_\d+$/i, '')
        || `恢复的直播录制_${Date.now()}`;
}

function removeMediaFile(filePath) {
    if (!filePath || !fs.existsSync(filePath)) return;

    try {
        fs.unlinkSync(filePath);
    } catch (error) {
        reportIgnoredError(error, 'media-service:remove-media-file');
    }
}

function removeMediaFileWithRetry(filePath) {
    removeMediaFile(filePath);
    if (!filePath || !fs.existsSync(filePath)) return;
    const retryTimer = setTimeout(() => removeMediaFile(filePath), 1000);
    retryTimer.unref?.();
}

function getClipErrorMessage(error, timedOut = false, stderr = '') {
    if (timedOut) {
        return '连接视频源超时，请确认回放仍可播放后重试';
    }

    const message = String(error?.message || '').toLowerCase();
    if (/protocol\s+['"]?httpproxy['"]?\s+not on whitelist/i.test(message + '\n' + stderr)) {
        return 'FFmpeg 未允许 HTTP 代理协议，请检查 HTTP_PROXY 和 HTTPS_PROXY 设置后重试';
    }
    if (/\b(401|403)\b|forbidden|unauthorized/.test(message)) {
        return '视频地址已失效，请重新打开回放后重试';
    }
    if (/\b404\b|not found/.test(message)) {
        return '视频源不存在或已被移除';
    }
    if (/timed? out|timeout|connection reset|network is unreachable/.test(message)) {
        return '读取视频源超时，请检查网络后重试';
    }
    if (/invalid data|could not find codec|unsupported/.test(message)) {
        return '无法解析视频源，请重新打开回放后重试';
    }

    return '切片失败，请重新打开回放后重试';
}

function isRemoteHlsUrl(url) {
    return /^https?:\/\//i.test(url) && /\.m3u8(?:$|[?#])/i.test(url);
}

function resolveHlsUrl(value, baseUrl) {
    return new URL(String(value || '').trim(), baseUrl).href;
}

function absolutizeHlsTagUri(line, baseUrl) {
    return String(line || '').replace(/URI=(?:"([^"]+)"|([^,\s]+))/i, (match, quoted, plain) => {
        const absoluteUrl = resolveHlsUrl(quoted || plain, baseUrl);
        return `URI="${absoluteUrl}"`;
    });
}

async function resolveHlsMediaPlaylist(sourceUrl, signal, depth = 0) {
    if (depth > 3) {
        throw new Error('HLS 播放列表嵌套层级过深');
    }

    const response = await axios.get(sourceUrl, {
        responseType: 'text',
        timeout: 20_000,
        signal,
        headers: { 'User-Agent': 'Mozilla/5.0' }
    });
    const playlistUrl = response.request?.res?.responseUrl || sourceUrl;
    const text = String(response.data || '');
    if (!text.startsWith('#EXTM3U')) {
        throw new Error('视频地址没有返回有效的 HLS 播放列表');
    }

    const lines = text.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
    const variants = [];
    for (let index = 0; index < lines.length; index += 1) {
        if (!lines[index].startsWith('#EXT-X-STREAM-INF')) continue;
        const bandwidth = Number(lines[index].match(/(?:^|,)BANDWIDTH=(\d+)/i)?.[1] || 0);
        const uri = lines.slice(index + 1).find(line => line && !line.startsWith('#'));
        if (uri) variants.push({ bandwidth, url: resolveHlsUrl(uri, playlistUrl) });
    }

    if (variants.length) {
        variants.sort((left, right) => right.bandwidth - left.bandwidth);
        return resolveHlsMediaPlaylist(variants[0].url, signal, depth + 1);
    }

    return { url: playlistUrl, lines };
}

async function prepareHlsClipPlaylist(sourceUrl, clipStartTime, clipDuration, signal) {
    const resolved = await resolveHlsMediaPlaylist(sourceUrl, signal);
    signal.throwIfAborted();
    const segments = [];
    let cursor = 0;
    let pendingDuration = null;
    let pendingDiscontinuity = false;
    let activeKeyLine = '';
    let activeMapLine = '';
    let pendingByteRange = '';
    let targetDuration = 6;
    let versionLine = '#EXT-X-VERSION:3';

    for (const line of resolved.lines) {
        if (line.startsWith('#EXT-X-VERSION:')) {
            versionLine = line;
        } else if (line.startsWith('#EXT-X-TARGETDURATION:')) {
            targetDuration = Math.max(1, Number(line.split(':')[1]) || targetDuration);
        } else if (line === '#EXT-X-DISCONTINUITY') {
            pendingDiscontinuity = true;
        } else if (line.startsWith('#EXT-X-KEY:')) {
            activeKeyLine = absolutizeHlsTagUri(line, resolved.url);
        } else if (line.startsWith('#EXT-X-MAP:')) {
            activeMapLine = absolutizeHlsTagUri(line, resolved.url);
        } else if (line.startsWith('#EXT-X-BYTERANGE:')) {
            pendingByteRange = line;
        } else if (line.startsWith('#EXTINF:')) {
            pendingDuration = Number(line.slice('#EXTINF:'.length).split(',')[0]);
        } else if (!line.startsWith('#')) {
            const duration = Number.isFinite(pendingDuration) && pendingDuration > 0
                ? pendingDuration
                : targetDuration;
            segments.push({
                url: resolveHlsUrl(line, resolved.url),
                duration,
                start: cursor,
                end: cursor + duration,
                discontinuityBefore: pendingDiscontinuity,
                keyLine: activeKeyLine,
                mapLine: activeMapLine,
                byteRangeLine: pendingByteRange
            });
            cursor += duration;
            pendingDuration = null;
            pendingDiscontinuity = false;
            pendingByteRange = '';
        }
    }

    if (!segments.length) {
        throw new Error('HLS 播放列表没有视频分片');
    }
    if (segments.some(segment => segment.byteRangeLine)) {
        throw new Error('暂不支持字节范围型 HLS 切片');
    }

    const clipEndTime = clipStartTime + clipDuration;
    const windowStartTime = Math.max(0, clipStartTime - HLS_CLIP_PREROLL_SECONDS);
    const firstIndex = segments.findIndex(segment => segment.end > windowStartTime);
    const lastIndex = segments.findIndex(segment => segment.start >= clipEndTime + targetDuration);
    const selected = segments.slice(
        Math.max(0, firstIndex),
        lastIndex < 0 ? segments.length : Math.max(firstIndex + 1, lastIndex)
    );
    if (!selected.length || clipStartTime < selected[0].start || clipStartTime >= selected[selected.length - 1].end) {
        throw new Error('所选时间段没有对应的 HLS 分片');
    }

    const playlistLines = [
        '#EXTM3U',
        versionLine,
        '#EXT-X-ALLOW-CACHE:NO',
        `#EXT-X-TARGETDURATION:${Math.ceil(targetDuration)}`,
        '#EXT-X-MEDIA-SEQUENCE:0'
    ];
    let emittedKeyLine = '';
    let emittedMapLine = '';
    for (const segment of selected) {
        if (segment.keyLine && segment.keyLine !== emittedKeyLine) {
            playlistLines.push(segment.keyLine);
            emittedKeyLine = segment.keyLine;
        }
        if (segment.mapLine && segment.mapLine !== emittedMapLine) {
            playlistLines.push(segment.mapLine);
            emittedMapLine = segment.mapLine;
        }
        if (segment.discontinuityBefore) playlistLines.push('#EXT-X-DISCONTINUITY');
        playlistLines.push(`#EXTINF:${segment.duration.toFixed(6)},`);
        playlistLines.push(segment.url);
    }
    playlistLines.push('#EXT-X-ENDLIST');

    const hasMidDiscontinuity = selected.some((segment, index) => index > 0 && segment.discontinuityBefore);
    const tempPlaylistPath = path.join(
        app.getPath('temp'),
        `yaya-clip-${crypto.randomBytes(8).toString('hex')}.m3u8`
    );
    fs.writeFileSync(tempPlaylistPath, playlistLines.join('\n'), 'utf8');
    return {
        inputUrl: tempPlaylistPath,
        seekTime: Math.max(0, clipStartTime - selected[0].start),
        tempPlaylistPath,
        hasMidDiscontinuity
    };
}

function normalizeRemoteMediaUrl(value) {
    const rawUrl = String(value || '').trim();
    try {
        const parsed = new URL(rawUrl);
        return (parsed.protocol === 'http:' || parsed.protocol === 'https:') ? parsed.href : '';
    } catch (error) {
        return '';
    }
}

function pinCompatVodFile(filePath, ownerId) {
    if (ownerId == null) return;
    const ownerKey = String(ownerId);
    let ownedFiles = compatVodOwnerRefs.get(ownerKey);
    if (!ownedFiles) {
        ownedFiles = new Map();
        compatVodOwnerRefs.set(ownerKey, ownedFiles);
    }
    ownedFiles.set(filePath, (ownedFiles.get(filePath) || 0) + 1);
    let owners = compatVodFileRefs.get(filePath);
    if (!owners) {
        owners = new Set();
        compatVodFileRefs.set(filePath, owners);
    }
    owners.add(ownerKey);
}

function evictUnusedCompatVodFiles() {
    while (compatVodFiles.size > MAX_COMPAT_VOD_FILES) {
        let evicted = false;
        for (const candidate of compatVodFiles) {
            const owners = compatVodFileRefs.get(candidate);
            if (owners && owners.size > 0) continue;
            compatVodFiles.delete(candidate);
            removeMediaFile(candidate);
            evicted = true;
            break;
        }
        if (!evicted) break;
    }
}

function touchCompatVodFile(filePath) {
    compatVodFiles.delete(filePath);
    compatVodFiles.add(filePath);
    evictUnusedCompatVodFiles();
}

function resolveCompatVodPath(fileRef) {
    const raw = String(fileRef || '').trim();
    if (!raw) return '';
    try {
        if (/^file:\/\//i.test(raw)) return fileURLToPath(raw);
    } catch {
        return '';
    }
    return raw;
}

function releaseCompatVod(ownerId, fileRef = '') {
    if (ownerId == null) return { success: true };
    const ownerKey = String(ownerId);
    const ownedFiles = compatVodOwnerRefs.get(ownerKey);
    if (!ownedFiles || !ownedFiles.size) return { success: true };
    const targetPath = resolveCompatVodPath(fileRef);
    if (fileRef && !targetPath) return { success: true };
    const targets = targetPath ? [targetPath] : ownedFiles.keys();
    for (const filePath of targets) {
        const count = ownedFiles.get(filePath);
        if (!count) continue;
        if (targetPath && count > 1) {
            ownedFiles.set(filePath, count - 1);
            continue;
        }
        ownedFiles.delete(filePath);
        const owners = compatVodFileRefs.get(filePath);
        if (owners) {
            owners.delete(ownerKey);
            if (!owners.size) compatVodFileRefs.delete(filePath);
        }
    }
    if (!ownedFiles.size) compatVodOwnerRefs.delete(ownerKey);
    evictUnusedCompatVodFiles();
    return { success: true };
}

function releaseCompatVodOwner(ownerId) {
    return releaseCompatVod(ownerId);
}

async function prepareCompatVod(remoteUrl, ownerId = null) {
    const sourceUrl = normalizeRemoteMediaUrl(remoteUrl);
    if (!sourceUrl) {
        throw new Error('视频地址无效');
    }
    if (!ffmpegConfig.isAvailable) {
        throw new Error('FFmpeg 不可用，无法启动兼容播放');
    }

    const cacheKey = crypto.createHash('sha256').update(sourceUrl).digest('hex').slice(0, 20);
    const outputPath = path.join(app.getPath('temp'), `yaya-vod-compat-${cacheKey}.mp4`);

    pinCompatVodFile(outputPath, ownerId);
    try {
        if (fs.existsSync(outputPath) && fs.statSync(outputPath).size > 0) {
            touchCompatVodFile(outputPath);
            return { url: pathToFileURL(outputPath).href, cached: true };
        }

        let job = compatVodJobs.get(sourceUrl);
        if (!job) {
            job = convertCompatVod(sourceUrl, outputPath, cacheKey).finally(() => compatVodJobs.delete(sourceUrl));
            compatVodJobs.set(sourceUrl, job);
        }
        return await job;
    } catch (error) {
        releaseCompatVod(ownerId, outputPath);
        throw error;
    }
}

function convertCompatVod(sourceUrl, outputPath, cacheKey) {
    return new Promise((resolve, reject) => {
        removeMediaFile(outputPath);
        const tempOutputPath = path.join(
            app.getPath('temp'),
            `yaya-vod-compat-${cacheKey}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.part.mp4`
        );
        compatVodTempFiles.add(tempOutputPath);

        const command = ffmpeg(sourceUrl)
            .inputOptions([
                '-rw_timeout', String(CLIP_READ_TIMEOUT_US),
                '-reconnect', '1',
                '-reconnect_streamed', '1',
                '-reconnect_on_network_error', '1',
                '-reconnect_on_http_error', '429,5xx',
                '-reconnect_delay_max', '5',
                '-protocol_whitelist', REMOTE_MEDIA_PROTOCOLS
            ])
            .outputOptions([
                '-y',
                '-map 0:v:0',
                '-map 0:a?',
                '-c copy',
                '-avoid_negative_ts make_zero',
                '-movflags +faststart'
            ])
            .output(tempOutputPath);

        compatVodCommands.set(sourceUrl, command);
        command
            .on('end', () => {
                compatVodCommands.delete(sourceUrl);
                compatVodTempFiles.delete(tempOutputPath);
                try {
                    if (!fs.existsSync(tempOutputPath) || fs.statSync(tempOutputPath).size <= 0) {
                        throw new Error('输出文件为空');
                    }
                    try {
                        fs.renameSync(tempOutputPath, outputPath);
                    } catch (renameError) {
                        if (renameError?.code !== 'EXDEV') throw renameError;
                        fs.copyFileSync(tempOutputPath, outputPath);
                        removeMediaFile(tempOutputPath);
                    }
                    touchCompatVodFile(outputPath);
                    resolve({ url: pathToFileURL(outputPath).href, cached: false });
                } catch (error) {
                    removeMediaFile(tempOutputPath);
                    console.error('[兼容播放] 写入缓存文件失败:', error);
                    reject(new Error('旧版直播兼容处理失败'));
                }
            })
            .on('error', (error) => {
                compatVodCommands.delete(sourceUrl);
                compatVodTempFiles.delete(tempOutputPath);
                removeMediaFile(tempOutputPath);
                console.error('[兼容播放] 视频转封装失败:', error);
                reject(new Error('旧版直播兼容处理失败'));
            })
            .run();
    });
}

function normalizeProxyPayload(payload) {
    if (typeof payload === 'string') {
        return {
            url: payload,
            headers: {}
        };
    }

    if (payload && typeof payload === 'object') {
        return {
            url: String(payload.url || '').trim(),
            headers: payload.headers && typeof payload.headers === 'object' ? payload.headers : {}
        };
    }

    return {
        url: '',
        headers: {}
    };
}

function buildHttpInputOptions(headers = {}) {
    const options = [];
    const userAgent = String(headers['User-Agent'] || headers['user-agent'] || '').trim();

    if (userAgent) {
        options.push('-user_agent', userAgent);
    }

    const headerLines = Object.entries(headers)
        .filter(([key, value]) => !/^user-agent$/i.test(String(key || '')) && String(value || '').trim())
        .map(([key, value]) => `${key}: ${String(value).trim()}`);

    if (headerLines.length > 0) {
        options.push('-headers', `${headerLines.join('\r\n')}\r\n`);
    }

    return options;
}

function createRoomRadioRecordingPaths(fileNameBase, savePath) {
    const safeBaseName = sanitizeFileName(fileNameBase || `房间电台录音_${Date.now()}`);
    const tempFolder = app.getPath('temp');
    const downloadFolder = resolveDownloadFolder(savePath);
    const tempInputPath = path.join(tempFolder, `${safeBaseName}_${Date.now()}.webm`);
    const outputPath = path.join(downloadFolder, `${safeBaseName}.mp3`);
    const fallbackPath = path.join(downloadFolder, `${safeBaseName}.webm`);

    return { tempInputPath, outputPath, fallbackPath };
}

async function convertRoomRadioRecording({ tempInputPath, outputPath, fallbackPath }) {
    const saveFallback = async (message) => {
        try {
            await fs.promises.copyFile(tempInputPath, fallbackPath);
            return {
                success: false,
                fallback: true,
                path: fallbackPath,
                msg: message
            };
        } catch (error) {
            return {
                success: false,
                fallback: false,
                msg: `录音保存失败：${error.message || error}`
            };
        } finally {
            await fs.promises.unlink(tempInputPath).catch(() => { });
        }
    };


    if (!ffmpegConfig.isAvailable) {
        return saveFallback('FFmpeg 不可用，已改为保存 WebM');
    }

    return await new Promise((resolve) => {
        ffmpeg(tempInputPath)
            .audioCodec('libmp3lame')
            .audioBitrate('192k')
            .format('mp3')
            .on('end', async () => {
                await fs.promises.unlink(tempInputPath).catch(() => { });
                resolve({
                    success: true,
                    path: outputPath
                });
            })
            .on('error', async () => {
                await fs.promises.unlink(outputPath).catch(() => { });
                resolve(await saveFallback('转换 MP3 失败，已改为保存 WebM'));
            })
            .save(outputPath);
    });
}

async function saveRoomRadioRecording({ arrayBuffer, fileNameBase, savePath }) {
    const paths = createRoomRadioRecordingPaths(fileNameBase, savePath);
    await fs.promises.writeFile(paths.tempInputPath, Buffer.from(arrayBuffer));
    return convertRoomRadioRecording(paths);
}

async function startRoomRadioRecording({ sessionId, fileNameBase, savePath }) {
    const normalizedSessionId = String(sessionId || '').trim();
    if (!normalizedSessionId || roomRadioRecordingSessions.has(normalizedSessionId)) {
        return { success: false, msg: '录音会话无效或已存在' };
    }

    const paths = createRoomRadioRecordingPaths(fileNameBase, savePath);
    await fs.promises.writeFile(paths.tempInputPath, Buffer.alloc(0));
    roomRadioRecordingSessions.set(normalizedSessionId, {
        ...paths,
        writeChain: Promise.resolve(),
        finalized: false
    });
    return { success: true };
}

async function appendRoomRadioRecordingChunk({ sessionId, arrayBuffer }) {
    const session = roomRadioRecordingSessions.get(String(sessionId || '').trim());
    if (!session || session.finalized) {
        return { success: false, msg: '录音会话不存在或已经结束' };
    }

    const chunk = Buffer.from(arrayBuffer || new ArrayBuffer(0));
    session.writeChain = session.writeChain.then(() => fs.promises.appendFile(session.tempInputPath, chunk));
    try {
        await session.writeChain;
        return { success: true };
    } catch (error) {
        return { success: false, msg: `录音写入失败：${error.message || error}` };
    }
}

async function finishRoomRadioRecording({ sessionId }) {
    const normalizedSessionId = String(sessionId || '').trim();
    const session = roomRadioRecordingSessions.get(normalizedSessionId);
    if (!session || session.finalized) {
        return { success: false, msg: '录音会话不存在或已经结束' };
    }

    session.finalized = true;
    roomRadioRecordingSessions.delete(normalizedSessionId);
    try {
        await session.writeChain;
    } catch (error) {
        await fs.promises.unlink(session.tempInputPath).catch(() => { });
        return { success: false, msg: `录音写入失败：${error.message || error}` };
    }
    return convertRoomRadioRecording(session);
}

async function abortRoomRadioRecording({ sessionId }) {
    const normalizedSessionId = String(sessionId || '').trim();
    const session = roomRadioRecordingSessions.get(normalizedSessionId);
    if (!session) return { success: true };

    session.finalized = true;
    roomRadioRecordingSessions.delete(normalizedSessionId);
    await session.writeChain.catch(() => { });
    await fs.promises.unlink(session.tempInputPath).catch(() => { });
    return { success: true };
}

function getAvailableDiskBytes(folderPath) {
    if (typeof fs.statfsSync !== 'function') return Number.POSITIVE_INFINITY;
    try {
        const stats = fs.statfsSync(folderPath);
        return Number(stats.bavail) * Number(stats.bsize);
    } catch (error) {
        reportIgnoredError(error, 'media-service:live-record-disk-space');
        return Number.POSITIVE_INFINITY;
    }
}

async function getAvailableDiskBytesAsync(folderPath) {
    if (typeof fs.promises?.statfs !== 'function') {
        return getAvailableDiskBytes(folderPath);
    }
    try {
        const stats = await fs.promises.statfs(folderPath);
        return Number(stats.bavail) * Number(stats.bsize);
    } catch (error) {
        reportIgnoredError(error, 'media-service:live-record-disk-space');
        return Number.POSITIVE_INFINITY;
    }
}

function clearLiveRecordTimers(task) {
    if (!task) return;
    if (task.diskCheckTimer) clearInterval(task.diskCheckTimer);
    if (task.forceStopTimer) clearTimeout(task.forceStopTimer);
    if (task.forceFinalizeTimer) clearTimeout(task.forceFinalizeTimer);
    if (task.downloadIdleTimer) clearTimeout(task.downloadIdleTimer);
    task.diskCheckTimer = null;
    task.forceStopTimer = null;
    task.forceFinalizeTimer = null;
    task.downloadIdleTimer = null;
}

function replyMediaEvent(event, channel, payload) {
    try {
        if (!event || typeof event.reply !== 'function' || event.sender?.isDestroyed?.()) return;
        event.reply(channel, payload);
    } catch (error) {
        reportIgnoredError(error, `media-service:reply:${channel}`);
    }
}

function clearLiveRecordSessionFinalizeTimer(session) {
    if (!session?.finalizeTimer) return;
    clearTimeout(session.finalizeTimer);
    session.finalizeTimer = null;
}

function closeLiveRecordSession(task) {
    const session = task?.liveRecordSession;
    if (!session || task.keepLiveRecordSession === true) return;
    clearLiveRecordSessionFinalizeTimer(session);
    if (liveRecordSessions.get(session.sessionId) === session) {
        liveRecordSessions.delete(session.sessionId);
    }
}

function finishLiveRecordTask(event, task, { status, msg, outputPath = '' }) {
    if (!task || task.completed) return;
    task.completed = true;
    clearLiveRecordTimers(task);
    if (recordCommands.get(task.taskId) === task) {
        recordCommands.delete(task.taskId);
    }
    closeLiveRecordSession(task);
    replyMediaEvent(event, 'download-status', {
        taskId: task.taskId,
        msg,
        status,
        path: outputPath,
        resumeRecording: task.resumeAfterUnexpectedEnd === true
    });
    replyMediaEvent(event, 'record-status', {
        taskId: task.taskId,
        msg,
        status,
        resumeRecording: task.resumeAfterUnexpectedEnd === true
    });
    if (typeof task.resolveCompletion === 'function') {
        task.resolveCompletion({ status, msg, outputPath });
        task.resolveCompletion = null;
    }
}

async function moveLiveRecordingFile(sourcePath, targetPath) {
    await fs.promises.unlink(targetPath).catch(() => { });
    try {
        await fs.promises.rename(sourcePath, targetPath);
    } catch (error) {
        if (error?.code !== 'EXDEV') throw error;
        await fs.promises.copyFile(sourcePath, targetPath);
        await fs.promises.unlink(sourcePath).catch(() => { });
    }
}

async function preserveLiveRecordingAsTs(event, task, message) {
    if (task.canceled) {
        await fs.promises.unlink(task.tempPath).catch(() => { });
        await fs.promises.unlink(task.outputPath || '').catch(() => { });
        return;
    }
    const fallbackPath = path.join(task.downloadFolder, `${sanitizeFileName(task.fileName)}.ts`);
    await fs.promises.unlink(task.outputPath || '').catch(() => { });
    try {
        await moveLiveRecordingFile(task.tempPath, fallbackPath);
        finishLiveRecordTask(event, task, {
            status: 'success',
            msg: message,
            outputPath: fallbackPath
        });
    } catch (error) {
        task.resumeAfterUnexpectedEnd = false;
        finishLiveRecordTask(event, task, {
            status: 'error',
            msg: `录制文件保存失败：${error.message || error}`
        });
    }
}

async function appendLiveRecordSessionPart(task) {
    const session = task?.liveRecordSession;
    if (!session || !task.tempPath || task.tempPath === session.aggregatePath) return false;

    let stats;
    try {
        stats = await fs.promises.stat(task.tempPath);
    } catch (error) {
        return false;
    }

    if (!stats.isFile() || stats.size <= 0) {
        await fs.promises.unlink(task.tempPath).catch(() => { });
        return false;
    }

    await fs.promises.mkdir(path.dirname(session.aggregatePath), { recursive: true });
    if (!fs.existsSync(session.aggregatePath)) {
        await moveLiveRecordingFile(task.tempPath, session.aggregatePath);
    } else {
        await pipeline(
            fs.createReadStream(task.tempPath),
            fs.createWriteStream(session.aggregatePath, { flags: 'a' })
        );
        await fs.promises.unlink(task.tempPath).catch(() => { });
    }
    task.tempPath = session.aggregatePath;
    session.partCount += 1;
    return true;
}

function createLiveRecordSessionFinalizationTask(session, event, reason = 'session-finish') {
    const taskId = `auto_live_finalize_${sanitizeFileName(session.sessionId)}_${Date.now()}`;
    let resolveCompletion;
    const completionPromise = new Promise(resolve => {
        resolveCompletion = resolve;
    });
    return {
        taskId,
        command: null,
        tempPath: session.aggregatePath,
        tempFolder: session.tempFolder,
        downloadFolder: session.downloadFolder,
        fileName: session.fileName,
        stopRequested: true,
        stopReason: reason,
        finalizing: false,
        completed: false,
        diskCheckTimer: null,
        forceStopTimer: null,
        forceFinalizeTimer: null,
        canceled: false,
        mediaStarted: true,
        resumeAfterUnexpectedEnd: false,
        event: event || session.event,
        completionPromise,
        resolveCompletion,
        recordType: 'live',
        liveRecordSession: session,
        keepLiveRecordSession: false
    };
}

function finalizeLiveRecordSession(event, { sessionId, reason = 'session-finish' } = {}) {
    const normalizedSessionId = String(sessionId || '').trim();
    const session = liveRecordSessions.get(normalizedSessionId);
    if (!session || session.finalizing) return null;

    clearLiveRecordSessionFinalizeTimer(session);
    const activeTask = session.activeTaskId ? recordCommands.get(session.activeTaskId) : null;
    if (activeTask && !activeTask.completed) {
        requestLiveRecordStop(event || activeTask.event, activeTask, reason);
        return activeTask.completionPromise;
    }

    const task = createLiveRecordSessionFinalizationTask(session, event, reason);
    session.activeTaskId = task.taskId;
    session.finalizing = true;
    recordCommands.set(task.taskId, task);
    finalizeLiveRecording(task.event, task.taskId, { interrupted: false }).catch(error => {
        finishLiveRecordTask(task.event, task, {
            status: 'error',
            msg: `合并直播录制失败：${error.message || error}`
        });
    });
    return task.completionPromise;
}

function scheduleLiveRecordSessionFinalization(session) {
    if (!session || session.finalizing || mediaShutdownInProgress) return;
    clearLiveRecordSessionFinalizeTimer(session);
    session.finalizeTimer = setTimeout(() => {
        session.finalizeTimer = null;
        finalizeLiveRecordSession(session.event, {
            sessionId: session.sessionId,
            reason: 'retry-timeout'
        });
    }, LIVE_RECORD_SESSION_IDLE_FINALIZE_MS);
}

async function finalizeLiveRecording(event, taskId, { interrupted = false, emptyFileMessage = '' } = {}) {
    const task = recordCommands.get(taskId);
    if (!task || task.finalizing || task.completed) return;
    task.finalizing = true;
    clearLiveRecordTimers(task);

    if (task.liveRecordSession) {
        const session = task.liveRecordSession;
        session.event = event || session.event;
        session.activeTaskId = '';
        try {
            await appendLiveRecordSessionPart(task);
        } catch (error) {
            task.keepLiveRecordSession = false;
            finishLiveRecordTask(event, task, {
                status: 'error',
                msg: `录制片段暂存失败：${error.message || error}`
            });
            return;
        }

        if (!task.stopReason) {
            task.keepLiveRecordSession = true;
            task.resumeAfterUnexpectedEnd = task.mediaStarted;
            scheduleLiveRecordSessionFinalization(session);
            finishLiveRecordTask(event, task, {
                status: task.mediaStarted ? 'success' : 'error',
                msg: task.mediaStarted
                    ? '直播流中断，当前内容已暂存，将继续录入同一文件'
                    : (emptyFileMessage || '直播流暂时没有有效数据，将自动重试')
            });
            return;
        }

        task.keepLiveRecordSession = false;
        task.tempPath = session.aggregatePath;
        task.fileName = session.fileName;
        task.downloadFolder = session.downloadFolder;
        session.finalizing = true;
    }

    let tempStats;
    try {
        tempStats = await fs.promises.stat(task.tempPath);
    } catch (error) {
        finishLiveRecordTask(event, task, {
            status: 'error',
            msg: emptyFileMessage || '录制未产生可保存的视频文件'
        });
        return;
    }

    if (!tempStats.isFile() || tempStats.size <= 0) {
        await fs.promises.unlink(task.tempPath).catch(() => { });
        finishLiveRecordTask(event, task, {
            status: 'error',
            msg: emptyFileMessage || '录制未产生有效的视频数据'
        });
        return;
    }

    if (task.recordType === 'room-radio') {
        const finalOutputPath = getUniqueMediaPath(task.downloadFolder, task.fileName, '.mp3');
        task.outputPath = finalOutputPath;
        replyMediaEvent(event, 'download-status', {
            taskId,
            msg: task.stopReason === 'app-quit'
                ? '软件正在退出，正在保存上麦录制'
                : (interrupted ? '上麦音频已断开，正在保存已录部分' : '正在保存上麦录制'),
            status: 'processing'
        });
        try {
            await moveLiveRecordingFile(task.tempPath, finalOutputPath);
            finishLiveRecordTask(event, task, {
                status: 'success',
                msg: task.stopReason === 'app-quit'
                    ? '软件退出前已保存上麦录制'
                    : (interrupted && task.resumeAfterUnexpectedEnd
                        ? '上麦音频中断，已保存当前片段，将自动续录'
                        : '上麦录制已保存'),
                outputPath: finalOutputPath
            });
        } catch (error) {
            task.resumeAfterUnexpectedEnd = false;
            finishLiveRecordTask(event, task, {
                status: 'error',
                msg: `上麦录制保存失败：${error.message || error}`
            });
        }
        return;
    }

    const finalOutputPath = task.liveRecordSession
        ? getUniqueMediaPath(task.downloadFolder, task.fileName, '.mp4')
        : path.join(task.downloadFolder, `${sanitizeFileName(task.fileName)}.mp4`);
    task.outputPath = finalOutputPath;
    const processingMessage = task.stopReason === 'low-disk'
        ? '磁盘剩余空间不足，正在保存已录部分'
        : (task.stopReason === 'app-quit'
            ? '软件正在退出，正在封装录制文件'
            : (interrupted ? '直播已断流，正在保存已录部分' : '录制完成，正在封装'));
    replyMediaEvent(event, 'download-status', {
        taskId,
        msg: processingMessage,
        status: 'processing'
    });

    const freeBytes = getAvailableDiskBytes(task.downloadFolder);
    if (freeBytes < tempStats.size + LIVE_RECORD_FINALIZE_RESERVE_BYTES) {
        task.resumeAfterUnexpectedEnd = false;
        await preserveLiveRecordingAsTs(event, task, '磁盘空间不足以封装 MP4，已保留 TS 文件');
        return;
    }

    const finalizeCommand = ffmpeg(task.tempPath)
        .inputOptions(task.liveRecordSession
            ? ['-fflags', '+genpts+discardcorrupt', '-dts_delta_threshold', '1']
            : [])
        .outputOptions(task.liveRecordSession
            ? ['-c copy', '-movflags faststart', '-avoid_negative_ts make_zero']
            : ['-c copy', '-movflags faststart']);
    task.command = finalizeCommand;

    finalizeCommand
        .on('end', async () => {
            if (task.canceled) {
                await fs.promises.unlink(task.tempPath).catch(() => { });
                await fs.promises.unlink(finalOutputPath).catch(() => { });
                return;
            }
            await fs.promises.unlink(task.tempPath).catch(() => { });
            finishLiveRecordTask(event, task, {
                status: 'success',
                msg: task.stopReason === 'low-disk'
                    ? '磁盘空间不足，已自动停止并保存'
                    : (task.stopReason === 'app-quit'
                        ? '软件退出前已保存录制文件'
                        : (interrupted
                            ? (task.resumeAfterUnexpectedEnd
                                ? '直播断流，已保存当前片段，将自动续录'
                                : '直播断流，已保存已录部分')
                            : '完成')),
                outputPath: finalOutputPath
            });
        })
        .on('error', async () => {
            if (task.canceled) return;
            await preserveLiveRecordingAsTs(event, task, 'MP4 封装失败，已保留 TS 文件');
        })
        .save(finalOutputPath);
}

function getLiveRecordConnectionErrorMessage(task, error, stderr = '') {
    const details = `${error?.message || error || ''}\n${stderr || ''}`;
    const isAutoRecord = /^auto_(?:live|room_radio)_record_/.test(String(task?.taskId || ''));
    const retryHint = isAutoRecord ? '，自动录制将稍后获取新地址重试' : '，请重新打开直播后重试';

    if (/\b(?:401|403)\b|unauthorized|forbidden/i.test(details)) {
        return `直播流地址已失效${retryHint}`;
    }
    if (/\b404\b|not found/i.test(details)) {
        return `直播流暂不可用${retryHint}`;
    }
    if (/timed?\s*out|timeout|rw_timeout/i.test(details)) {
        return `连接直播流超时${retryHint}`;
    }
    if (/invalid data|could not find codec|error when loading first segment/i.test(details)) {
        return `直播流暂时没有有效的视频数据${retryHint}`;
    }
    return `无法连接直播流${retryHint}`;
}

function sanitizeLiveRecordErrorDetails(value) {
    return String(value || '')
        .replace(/(https?:\/\/[^\s?'\"]+)[^\s'\"]*/gi, '$1')
        .slice(-2000);
}

function requestLiveRecordStop(event, task, reason = 'manual') {
    if (!task || task.stopRequested || task.finalizing) return;
    task.stopRequested = true;
    task.stopReason = reason;
    const input = task.command?.ffmpegProc?.stdin;
    if (process.platform === 'win32' && input?.writable) {
        const command = task.command;
        input.once('error', () => stopCommand(command, 'SIGINT'));
        input.end('q');
    } else {
        stopCommand(task.command, 'SIGINT');
    }
    task.forceStopTimer = setTimeout(() => {
        if (recordCommands.get(task.taskId) !== task || task.finalizing) return;
        stopCommand(task.command, 'SIGKILL');
        task.forceFinalizeTimer = setTimeout(() => {
            finalizeLiveRecording(event, task.taskId, {
                interrupted: task.stopReason !== 'manual'
            }).catch(error => {
                finishLiveRecordTask(event, task, {
                    status: 'error',
                    msg: `录制保存失败：${error.message || error}`
                });
            });
        }, 1000);
    }, 15_000);
}

function startRecord(event, {
    url,
    taskId,
    savePath,
    fileName,
    recordType = '',
    recordingSessionId = ''
}) {
    const sourceUrl = String(url || '').trim();
    const normalizedTaskId = String(taskId || '').trim();
    if (mediaShutdownInProgress || !ffmpegConfig.isAvailable || !sourceUrl || !normalizedTaskId || recordCommands.has(normalizedTaskId)) {
        replyMediaEvent(event, 'download-status', {
            taskId: normalizedTaskId,
            msg: mediaShutdownInProgress
                ? '软件正在退出，无法启动新的录制任务'
                : (!ffmpegConfig.isAvailable ? 'FFmpeg 不可用，无法录制直播' : '直播录制参数无效'),
            status: 'error'
        });
        return;
    }

    const downloadFolder = resolveDownloadFolder(savePath);
    const tempFolder = app.getPath('temp');
    const isRoomRadioRecord = recordType === 'room-radio' || normalizedTaskId.startsWith('auto_room_radio_record_');
    const defaultPrefix = isRoomRadioRecord
        ? '房间上麦'
        : (normalizedTaskId.startsWith('auto_live_record_') ? '直播录制' : '直播切片');
    let resolvedFileName = String(fileName || `${defaultPrefix}_${Date.now()}`);
    const normalizedSessionId = !isRoomRadioRecord && normalizedTaskId.startsWith('auto_live_record_')
        ? String(recordingSessionId || '').trim()
        : '';
    let liveRecordSession = normalizedSessionId ? liveRecordSessions.get(normalizedSessionId) : null;
    if (normalizedSessionId && !liveRecordSession) {
        liveRecordSession = {
            sessionId: normalizedSessionId,
            fileName: resolvedFileName,
            tempFolder,
            downloadFolder,
            aggregatePath: path.join(
                tempFolder,
                `未完成_${sanitizeFileName(resolvedFileName)}_auto_live_record_${sanitizeFileName(normalizedSessionId)}_${Date.now()}.ts`
            ),
            activeTaskId: '',
            event,
            finalizeTimer: null,
            finalizing: false,
            partCount: 0
        };
        liveRecordSessions.set(normalizedSessionId, liveRecordSession);
    }
    if (liveRecordSession) {
        clearLiveRecordSessionFinalizeTimer(liveRecordSession);
        liveRecordSession.event = event;
        liveRecordSession.downloadFolder = downloadFolder;
        resolvedFileName = liveRecordSession.fileName;
    }
    const tempTsPath = path.join(
        tempFolder,
        `未完成_${sanitizeFileName(resolvedFileName)}_${sanitizeFileName(normalizedTaskId)}.${isRoomRadioRecord ? 'mp3' : 'ts'}`
    );
    const isRtmpSource = /^rtmps?:\/\//i.test(sourceUrl);
    const recordInputOptions = [
        '-protocol_whitelist', REMOTE_MEDIA_PROTOCOLS,
        '-rw_timeout', String(CLIP_READ_TIMEOUT_US)
    ];
    if (!isRtmpSource) {
        recordInputOptions.unshift(
            '-user_agent', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/114.0.0.0 Safari/537.36',
            '-reconnect', '1',
            '-reconnect_at_eof', '1',
            '-reconnect_on_network_error', '1',
            '-reconnect_on_http_error', '4xx,5xx',
            '-reconnect_streamed', '1',
            '-reconnect_delay_max', '10'
        );
    }
    const command = ffmpeg(sourceUrl).inputOptions(recordInputOptions);
    if (isRoomRadioRecord) {
        command
            .noVideo()
            .audioCodec('libmp3lame')
            .audioBitrate('192k')
            .format('mp3');
    } else {
        command.outputOptions([
            '-c', 'copy',
            '-f', 'mpegts',
            '-avoid_negative_ts', 'make_zero',
            '-fflags', '+genpts'
        ]);
    }
    command.output(tempTsPath);

    let resolveCompletion;
    const completionPromise = new Promise((resolve) => {
        resolveCompletion = resolve;
    });

    const task = {
        taskId: normalizedTaskId,
        command,
        tempPath: tempTsPath,
        tempFolder,
        downloadFolder,
        fileName: resolvedFileName,
        stopRequested: false,
        stopReason: '',
        finalizing: false,
        completed: false,
        diskCheckTimer: null,
        forceStopTimer: null,
        forceFinalizeTimer: null,
        canceled: false,
        mediaStarted: false,
        resumeAfterUnexpectedEnd: false,
        event,
        completionPromise,
        resolveCompletion,
        recordType: isRoomRadioRecord ? 'room-radio' : 'live',
        liveRecordSession,
        keepLiveRecordSession: false
    };
    recordCommands.set(normalizedTaskId, task);
    if (liveRecordSession) liveRecordSession.activeTaskId = normalizedTaskId;

    const markRecordingStarted = () => {
        if (task.mediaStarted || task.finalizing || task.completed) return;
        task.mediaStarted = true;
        replyMediaEvent(event, 'record-status', {
            taskId: normalizedTaskId,
            msg: isRoomRadioRecord ? '正在录制上麦音频' : '正在录制直播',
            status: 'recording'
        });
        let diskChecking = false;
        task.diskCheckTimer = setInterval(async () => {
            if (diskChecking || task.stopRequested || task.finalizing || task.completed) return;
            diskChecking = true;
            try {
                const freeBytes = await getAvailableDiskBytesAsync(task.tempFolder);
                if (task.stopRequested || task.finalizing || task.completed || freeBytes >= LIVE_RECORD_MIN_FREE_BYTES) return;
                replyMediaEvent(event, 'download-status', {
                    taskId: normalizedTaskId,
                    msg: '磁盘剩余空间不足，正在自动停止并保存',
                    status: 'processing'
                });
                requestLiveRecordStop(event, task, 'low-disk');
            } finally {
                diskChecking = false;
            }
        }, LIVE_RECORD_DISK_CHECK_INTERVAL_MS);
        task.diskCheckTimer.unref?.();
    };

    command
        .on('start', () => {
            replyMediaEvent(event, 'record-status', {
                taskId: normalizedTaskId,
                msg: '正在连接直播流',
                status: 'connecting'
            });
        })
        .on('codecData', markRecordingStarted)
        .on('progress', markRecordingStarted)
        .on('error', (error, stdout, stderr) => {
            const currentTask = recordCommands.get(normalizedTaskId);
            if (currentTask !== task || task.finalizing || task.completed) return;
            task.resumeAfterUnexpectedEnd = task.mediaStarted
                && !task.stopReason
                && /^auto_(?:live|room_radio)_record_/.test(normalizedTaskId);
            const emptyFileMessage = getLiveRecordConnectionErrorMessage(task, error, stderr);
            console.error(
                `[直播录制] ${normalizedTaskId} 中断:`,
                sanitizeLiveRecordErrorDetails(error?.message || error),
                sanitizeLiveRecordErrorDetails(stderr)
            );
            finalizeLiveRecording(event, normalizedTaskId, {
                interrupted: task.stopReason !== 'manual',
                emptyFileMessage
            }).catch(error => {
                finishLiveRecordTask(event, task, {
                    status: 'error',
                    msg: `录制保存失败：${error.message || error}`
                });
            });
        })
        .on('end', () => {
            const currentTask = recordCommands.get(normalizedTaskId);
            if (currentTask !== task || task.finalizing || task.completed) return;
            task.resumeAfterUnexpectedEnd = task.mediaStarted
                && !task.stopReason
                && /^auto_(?:live|room_radio)_record_/.test(normalizedTaskId);
            finalizeLiveRecording(event, normalizedTaskId, {
                interrupted: task.stopReason !== 'manual'
            }).catch(error => {
                finishLiveRecordTask(event, task, {
                    status: 'error',
                    msg: `录制保存失败：${error.message || error}`
                });
            });
        });

    try {
        command.run();
    } catch (error) {
        if (liveRecordSession) {
            task.keepLiveRecordSession = true;
            scheduleLiveRecordSessionFinalization(liveRecordSession);
        }
        finishLiveRecordTask(event, task, {
            status: 'error',
            msg: `无法启动直播录制：${error.message || error}`
        });
    }
}

function stopRecord(event, { taskId, fileName }) {
    const task = recordCommands.get(String(taskId || '').trim());
    if (!task) return;
    if (fileName) task.fileName = String(fileName);
    replyMediaEvent(event, 'download-status', {
        taskId: task.taskId,
        msg: '正在停止录制并等待文件写入完成',
        status: 'processing'
    });
    requestLiveRecordStop(event, task, 'manual');
}

function cancelDownload(event, { taskId }) {
    const liveRecordTask = recordCommands.get(taskId);
    const task = activeCommands.get(taskId) || liveRecordTask;
    if (!task) {
        return;
    }

    task.canceled = true;
    clearLiveRecordTimers(task);
    clearTimeout(task.downloadIdleTimer);
    const canceledLiveRecordSession = liveRecordTask?.liveRecordSession || null;
    if (canceledLiveRecordSession) {
        clearLiveRecordSessionFinalizeTimer(canceledLiveRecordSession);
        liveRecordSessions.delete(canceledLiveRecordSession.sessionId);
    }
    activeCommands.delete(taskId);
    recordCommands.delete(taskId);
    task.abortController?.abort();
    stopCommand(task.command);
    if (liveRecordTask && typeof task.resolveCompletion === 'function') {
        task.resolveCompletion({ status: 'canceled', msg: '任务已取消', outputPath: '' });
        task.resolveCompletion = null;
    }

    setTimeout(() => {
        if (task.path && fs.existsSync(task.path)) {
            try {
                fs.unlinkSync(task.path);
            } catch (error) { reportIgnoredError(error, 'src/main/services/media-service.js'); }
        }

        if (task.tempPath && fs.existsSync(task.tempPath)) {
            try {
                fs.unlinkSync(task.tempPath);
            } catch (error) { reportIgnoredError(error, 'src/main/services/media-service.js'); }
        }

        if (task.tempDir && fs.existsSync(task.tempDir)) {
            try {
                fs.rmSync(task.tempDir, { recursive: true, force: true });
            } catch (error) { reportIgnoredError(error, 'src/main/services/media-service.js'); }
        }

        if (canceledLiveRecordSession?.aggregatePath && fs.existsSync(canceledLiveRecordSession.aggregatePath)) {
            try {
                fs.unlinkSync(canceledLiveRecordSession.aggregatePath);
            } catch (error) { reportIgnoredError(error, 'media-service:cancel-live-record-session'); }
        }
    }, 1000);

    replyMediaEvent(event, 'download-status', { taskId, msg: '任务已取消', status: 'canceled' });
}

async function clipVod(event, { url, fileName, startTime, duration, taskId, savePath }) {
    const sourceUrl = String(url || '').trim();
    const clipStartTime = Number(startTime);
    const clipDuration = Number(duration);

    if (!ffmpegConfig.isAvailable) {
        replyMediaEvent(event, 'download-status', {
            taskId,
            msg: 'FFmpeg 不可用，请检查安装文件',
            status: 'error'
        });
        return;
    }

    if (!sourceUrl || !Number.isFinite(clipStartTime) || clipStartTime < 0
        || !Number.isFinite(clipDuration) || clipDuration <= 0) {
        replyMediaEvent(event, 'download-status', {
            taskId,
            msg: '切片参数无效，请重新选择起点和终点',
            status: 'error'
        });
        return;
    }

    let downloadFolder;
    let temporaryPath;
    try {
        downloadFolder = resolveDownloadFolder(savePath);
        fs.mkdirSync(downloadFolder, { recursive: true });
        temporaryPath = path.join(downloadFolder, `.yaya-clip-${crypto.randomUUID()}.part.mp4`);
    } catch (error) {
        replyMediaEvent(event, 'download-status', {
            taskId,
            msg: `无法使用切片保存目录：${error.message}`,
            status: 'error'
        });
        return;
    }

    const remoteHls = isRemoteHlsUrl(sourceUrl);
    const task = {
        path: temporaryPath,
        tempPath: '',
        abortController: remoteHls ? new AbortController() : null,
        command: null,
        canceled: false
    };
    activeCommands.set(taskId, task);

    let clipInputUrl = sourceUrl;
    let accurateOutputSeekTime = 0;
    let clipHasMidDiscontinuity = false;
    const isActive = () => activeCommands.get(taskId) === task && !task.canceled;

    const complete = (status, msg, extra = {}) => {
        if (task.downloadIdleTimer) {
            clearTimeout(task.downloadIdleTimer);
            task.downloadIdleTimer = null;
        }
        removeMediaFile(task.tempPath);
        if (status === 'success') removeMediaFile(temporaryPath);
        else removeMediaFileWithRetry(temporaryPath);
        if (!isActive()) return;
        activeCommands.delete(taskId);
        replyMediaEvent(event, 'download-status', { taskId, msg, status, ...extra });
    };

    const fail = (error, _stdout, stderr) => {
        if (isActive()) console.error('切片下载失败:', error);
        complete('error', getClipErrorMessage(error, false, stderr));
    };

    if (remoteHls) {
        replyMediaEvent(event, 'download-status', {
            taskId,
            msg: '正在解析 HLS 分片时间轴',
            status: 'processing'
        });
        try {
            const prepared = await prepareHlsClipPlaylist(sourceUrl, clipStartTime, clipDuration, task.abortController.signal);
            task.abortController = null;
            task.tempPath = prepared.tempPlaylistPath;
            if (!isActive()) {
                removeMediaFile(task.tempPath);
                return;
            }
            clipInputUrl = prepared.inputUrl;
            accurateOutputSeekTime = prepared.seekTime;
            clipHasMidDiscontinuity = Boolean(prepared.hasMidDiscontinuity);
        } catch (error) {
            fail(error);
            return;
        }
    }

    const finishClip = () => {
        if (!isActive()) {
            complete('success', '切片完成');
            return;
        }

        try {
            const outputStats = fs.statSync(temporaryPath, { throwIfNoEntry: false });
            if (!outputStats?.isFile() || outputStats.size <= 0) {
                complete('error', '所选时间段未读取到视频数据，请确认回放可播放到该位置后重试');
                return;
            }

            const outputPath = getUniqueMediaPath(downloadFolder, fileName || `回放切片_${Date.now()}`, '.mp4');
            fs.renameSync(temporaryPath, outputPath);
            complete('success', '切片完成', { outputPath, fileSize: outputStats.size });
        } catch (error) {
            complete('error', `无法保存切片：${error.message}`);
        }
    };

    replyMediaEvent(event, 'download-status', {
        taskId,
        msg: remoteHls ? '正在连接并定位 HLS 分片' : '正在连接并定位视频',
        status: 'processing'
    });

    const remoteRtmp = /^rtmps?:\/\//i.test(sourceUrl);
    const remoteHttp = /^https?:\/\//i.test(sourceUrl);
    const inputOptions = [
        '-rw_timeout', String(CLIP_READ_TIMEOUT_US),
        '-protocol_whitelist', REMOTE_MEDIA_PROTOCOLS
    ];

    if (!remoteHls) {
        inputOptions.unshift(`-ss ${clipStartTime}`);
    }

    if (remoteHttp && !remoteRtmp && !remoteHls) {
        inputOptions.push(
            '-reconnect', '1',
            '-reconnect_streamed', '1',
            '-reconnect_on_network_error', '1',
            '-reconnect_on_http_error', '429,5xx',
            '-reconnect_delay_max', '5'
        );
    }

    if (remoteHls) {
        inputOptions.push(
            '-http_persistent', '1',
            '-http_multiple', '1',
            '-http_seekable', '1'
        );
        if (!clipHasMidDiscontinuity) {
            inputOptions.push('-copyts', '-start_at_zero');
        }
    }

    const outputOptions = [
        '-y',
        ...(remoteHls ? [`-ss ${accurateOutputSeekTime}`] : []),
        `-t ${clipDuration}`,
        '-map 0:v:0?',
        '-map 0:a:0?',
        '-c:v libx264',
        '-preset veryfast',
        '-crf 20',
        '-c:a aac',
        '-b:a 128k',
        '-af aresample=async=1000:min_hard_comp=0.010:first_pts=0',
        '-fps_mode vfr',
        '-max_interleave_delta 0',
        '-movflags +faststart',
        '-avoid_negative_ts make_zero'
    ];

    const armNoProgressTimer = () => {
        clearTimeout(task.downloadIdleTimer);
        task.downloadIdleTimer = setTimeout(() => {
            if (!isActive()) return;
            stopCommand(task.command);
            complete('error', getClipErrorMessage(null, true));
        }, CLIP_NO_PROGRESS_TIMEOUT_MS);
        task.downloadIdleTimer.unref?.();
    };

    try {
        const command = ffmpeg(clipInputUrl)
            .inputOptions(inputOptions)
            .outputOptions(outputOptions)
            .output(temporaryPath);
        task.command = command;
        command
            .on('start', () => {
                if (!isActive()) {
                    stopCommand(command);
                    return;
                }
                replyMediaEvent(event, 'download-status', {
                    taskId,
                    msg: remoteHls
                        ? '正在读取目标分片并精确定位起点'
                        : '正在读取视频源并定位切片起点',
                    status: 'processing'
                });
            })
            .on('progress', (progress) => {
                if (!isActive()) return;
                armNoProgressTimer();

                let percent = 0;
                if (progress.timemark) {
                    const timeParts = progress.timemark.split(':');
                    const seconds = (+timeParts[0]) * 3600 + (+timeParts[1]) * 60 + (+timeParts[2]);
                    percent = (seconds / clipDuration) * 100;
                }

                replyMediaEvent(event, 'download-progress', {
                    taskId,
                    phase: 'clipping',
                    percent: Math.min(99, Number(percent.toFixed(1))),
                    timemark: progress.timemark || '',
                    totalDuration: clipDuration,
                    msg: '正在截取片段'
                });
            })
            .on('end', finishClip)
            .on('error', fail);
        armNoProgressTimer();
        command.run();
    } catch (error) {
        fail(error);
    }
}

async function startProxy(remotePayload, {
    streamPrefix,
    inputOptions,
    outputOptions,
    errorPrefix,
    waitForInputReady = false,
    readinessFallbackMs = 1200,
    startTimeoutMs = PROXY_START_TIMEOUT_MS,
    ownerId = 'legacy'
}) {
    if (!ffmpegConfig.isAvailable) {
        throw new Error('FFmpeg 不可用，请检查系统环境或打包资源');
    }

    const { url: remoteUrl, headers } = normalizeProxyPayload(remotePayload);
    if (!remoteUrl) {
        return Promise.reject(new Error('缺少直播流地址'));
    }
    stopLiveProxy(ownerId, true);
    const session = { command: null, cancel: null, sockets: new Set(), streamPath: '' };
    proxySessions.set(ownerId, session);
    let ports;
    try { ports = await startMediaServer(); }
    catch (error) {
        if (proxySessions.get(ownerId) === session) proxySessions.delete(ownerId);
        throw error;
    }
    const { rtmpPort, httpPort } = ports;
    if (proxySessions.get(ownerId) !== session) {
        if (!proxySessions.size) stopMediaServer();
        throw new Error('媒体代理已取消');
    }
    const streamId = `${streamPrefix}_${crypto.randomBytes(12).toString('hex')}`;
    const localRtmp = `rtmp://${MEDIA_SERVER_HOST}:${rtmpPort}/live/${streamId}`;
    session.streamPath = `/live/${streamId}.flv`;
    const protocol = streamPrefix === 'live' ? 'ws' : 'http';
    const localFlv = `${protocol}://${MEDIA_SERVER_HOST}:${httpPort}${session.streamPath}`;

    return new Promise((resolve, reject) => {
        let settled = false;
        let command = null;
        let readinessFallbackTimer = null;
        const releaseSession = () => {
            if (proxySessions.get(ownerId) !== session) return;
            releaseProxySession(ownerId);
        };
        const timer = setTimeout(() => {
            if (settled) return;
            settled = true;
            stopCommand(command);
            releaseSession();
            reject(new Error('媒体代理启动超时'));
        }, Math.max(1000, Number(startTimeoutMs) || PROXY_START_TIMEOUT_MS));

        const settleSuccess = () => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            clearTimeout(readinessFallbackTimer);
            resolve(localFlv);
        };

        const settleFailure = (error) => {
            const errorMessage = String(error?.message || error || '');
            const wasStoppedIntentionally = error?.code === 'PROXY_CANCELLED' || /(?:SIGKILL|SIGTERM|was killed)/i.test(errorMessage);
            if (!wasStoppedIntentionally) {
                console.error(`${errorPrefix}:`, errorMessage);
            }
            if (settled) {
                releaseSession();
                return;
            }
            settled = true;
            clearTimeout(timer);
            clearTimeout(readinessFallbackTimer);
            releaseSession();
            reject(new Error(`媒体代理启动失败: ${error.message}`));
        };

        command = ffmpeg(remoteUrl)
            .inputOptions([
                ...buildHttpInputOptions(headers),
                ...inputOptions
            ])
            .outputOptions(outputOptions)
            .output(localRtmp);

        session.command = command
            .on('start', () => {
                if (proxySessions.get(ownerId) !== session) {
                    stopCommand(command);
                    return;
                }
                if (!waitForInputReady) {
                    settleSuccess();
                    return;
                }
                const fallbackDelay = Number(readinessFallbackMs) || 0;
                if (fallbackDelay > 0) {
                    readinessFallbackTimer = setTimeout(settleSuccess, fallbackDelay);
                }
            })
            .on('codecData', () => {
                if (waitForInputReady) settleSuccess();
            })
            .on('end', () => {
                clearTimeout(timer);
                clearTimeout(readinessFallbackTimer);
                releaseSession();
                if (!settled) {
                    settled = true;
                    reject(new Error('媒体代理已结束'));
                }
            })
            .on('error', settleFailure);

        session.cancel = () => settleFailure(Object.assign(new Error('媒体代理已停止'), { code: 'PROXY_CANCELLED' }));
        command.run();
    });
}

function startLiveProxy(remoteUrl, ownerId = 'legacy') {
    return startProxy(remoteUrl, {
        streamPrefix: 'live',
        ownerId,
        inputOptions: ['-re', '-rw_timeout 5000000'],
        outputOptions: ['-c copy', '-f flv'],
        errorPrefix: '直播代理中断',
        waitForInputReady: true,
        readinessFallbackMs: 0,
        startTimeoutMs: 15000
    });
}

function startRadioProxy(remoteUrl, ownerId = 'legacy') {
    return startProxy(remoteUrl, {
        streamPrefix: 'radio',
        ownerId,
        inputOptions: ['-rw_timeout 5000000', '-fflags nobuffer', '-analyzeduration 500000', '-probesize 500000'],
        outputOptions: ['-vn', '-c:a copy', '-f flv'],
        errorPrefix: '电台代理中断',
        waitForInputReady: true
    });
}

function attachProxySocket(socket, request) {
    const streamPath = request.url.split('?', 1)[0];
    for (const session of proxySessions.values()) {
        if (session.streamPath !== streamPath) continue;
        session.sockets.add(socket);
        socket.once('close', () => session.sockets.delete(socket));
        return;
    }
    socket.terminate();
}

function releaseProxySession(ownerId, keepServer = false) {
    const session = proxySessions.get(ownerId);
    if (!session) return;
    proxySessions.delete(ownerId);
    for (const socket of session.sockets) socket.terminate();
    session.sockets.clear();
    if (!keepServer && !proxySessions.size && !mediaServerStartPromise) stopMediaServer();
}

function stopLiveProxy(ownerId = 'legacy', keepServer = false) {
    const session = proxySessions.get(ownerId);
    releaseProxySession(ownerId, keepServer);
    session?.cancel?.();
    stopCommand(session?.command);
}

function remuxRecoveredLiveRecording(inputPath, outputPath) {
    return new Promise((resolve, reject) => {
        ffmpeg(inputPath)
            .outputOptions(['-y', '-c copy', '-movflags faststart'])
            .on('end', resolve)
            .on('error', reject)
            .save(outputPath);
    });
}

async function removeAbandonedCompatVodFiles(tempFolder, entries, minAgeMs) {
    const cacheFilePattern = /^yaya-vod-compat-[a-f0-9]{20}(?:\.\d+\.[a-f0-9]{8}\.part)?\.mp4$/;
    const isTracked = file => compatVodTempFiles.has(file) || compatVodFiles.has(file) || compatVodFileRefs.has(file);
    const cutoff = Date.now() - Math.max(0, Number(minAgeMs) || 0);
    for (const entry of entries) {
        if (!entry.isFile() || !cacheFilePattern.test(entry.name)) continue;
        const file = path.join(tempFolder, entry.name);
        if (isTracked(file)) continue;
        const stat = await fs.promises.stat(file).catch(() => null);
        if (stat?.isFile() && stat.mtimeMs <= cutoff && !isTracked(file)) removeMediaFile(file);
    }
}

async function performInterruptedLiveRecordingRecovery({
    minAgeMs = LIVE_RECORD_RECOVERY_MIN_AGE_MS
} = {}) {
    const tempFolder = app.getPath('temp');
    let entries = [];
    try {
        entries = await fs.promises.readdir(tempFolder, { withFileTypes: true });
    } catch (error) {
        return { recovered: 0, preserved: 0, failed: 0 };
    }

    await removeAbandonedCompatVodFiles(tempFolder, entries, minAgeMs);
    const settings = settingsService.readSettings();
    const clipDownloadFolder = resolveDownloadFolder(String(settings.yaya_path_clip || '').trim());
    const liveDownloadFolder = resolveDownloadFolder(String(settings.yaya_path_live || '').trim());
    await Promise.all([
        fs.promises.mkdir(clipDownloadFolder, { recursive: true }),
        fs.promises.mkdir(liveDownloadFolder, { recursive: true })
    ]);

    const staleFiles = entries
        .filter(entry => entry.isFile() && /^未完成_.*\.ts$/i.test(entry.name))
        .map(entry => ({ name: entry.name, path: path.join(tempFolder, entry.name) }));
    const result = { recovered: 0, preserved: 0, failed: 0 };

    for (const staleFile of staleFiles) {
        const normalizedStalePath = path.resolve(staleFile.path).toLowerCase();
        const belongsToActiveTask = Array.from(recordCommands.values()).some(task => (
            task?.tempPath && path.resolve(task.tempPath).toLowerCase() === normalizedStalePath
        ));
        const belongsToActiveSession = Array.from(liveRecordSessions.values()).some(session => (
            session?.aggregatePath && path.resolve(session.aggregatePath).toLowerCase() === normalizedStalePath
        ));
        if (belongsToActiveTask || belongsToActiveSession) continue;

        let stats;
        try {
            stats = await fs.promises.stat(staleFile.path);
        } catch (error) {
            result.failed += 1;
            continue;
        }
        if (Date.now() - stats.mtimeMs < Math.max(0, Number(minAgeMs) || 0)) continue;
        if (!stats.isFile() || stats.size <= 0) {
            await fs.promises.unlink(staleFile.path).catch(() => { });
            continue;
        }

        const baseName = getRecoveredLiveRecordBaseName(staleFile.name);
        const downloadFolder = baseName.startsWith('直播录制_')
            ? liveDownloadFolder
            : clipDownloadFolder;
        const outputPath = getUniqueMediaPath(downloadFolder, baseName, '.mp4');
        try {
            if (!ffmpegConfig.isAvailable) throw new Error('FFmpeg unavailable');
            await remuxRecoveredLiveRecording(staleFile.path, outputPath);
            await fs.promises.unlink(staleFile.path).catch(() => { });
            result.recovered += 1;
        } catch (error) {
            await fs.promises.unlink(outputPath).catch(() => { });
            const fallbackPath = getUniqueMediaPath(downloadFolder, baseName, '.ts');
            try {
                await moveLiveRecordingFile(staleFile.path, fallbackPath);
                result.preserved += 1;
            } catch (moveError) {
                result.failed += 1;
                reportIgnoredError(moveError, 'media-service:recover-live-recording');
            }
        }
    }

    return result;
}

function recoverInterruptedLiveRecordings(options = {}) {
    if (liveRecordRecoveryPromise) return liveRecordRecoveryPromise;
    liveRecordRecoveryPromise = performInterruptedLiveRecordingRecovery(options)
        .finally(() => {
            liveRecordRecoveryPromise = null;
        });
    return liveRecordRecoveryPromise;
}

async function finalizeLiveRecordingsBeforeQuit(timeoutMs = LIVE_RECORD_SHUTDOWN_TIMEOUT_MS) {
    mediaShutdownInProgress = true;
    Array.from(liveRecordSessions.values()).forEach(session => {
        const activeTask = session.activeTaskId ? recordCommands.get(session.activeTaskId) : null;
        if (!activeTask) {
            finalizeLiveRecordSession(session.event, {
                sessionId: session.sessionId,
                reason: 'app-quit'
            });
        }
    });
    const tasks = Array.from(recordCommands.values());
    if (tasks.length === 0) return { total: 0, completed: 0, timedOut: false };

    tasks.forEach(task => {
        if (task.completed || task.finalizing) return;
        task.stopReason = 'app-quit';
        replyMediaEvent(task.event, 'download-status', {
            taskId: task.taskId,
            msg: '软件正在退出，正在保存录制文件',
            status: 'processing'
        });
        requestLiveRecordStop(task.event, task, 'app-quit');
    });

    let timeoutHandle = null;
    const timeoutPromise = new Promise(resolve => {
        timeoutHandle = setTimeout(() => resolve('timeout'), Math.max(1000, Number(timeoutMs) || LIVE_RECORD_SHUTDOWN_TIMEOUT_MS));
    });
    const completionPromise = Promise.allSettled(tasks.map(task => task.completionPromise)).then(() => 'completed');
    const outcome = await Promise.race([completionPromise, timeoutPromise]);
    if (timeoutHandle) clearTimeout(timeoutHandle);

    if (outcome === 'timeout') {
        tasks.forEach(task => {
            if (task.completed) return;
            clearLiveRecordTimers(task);
            stopCommand(task.command, 'SIGKILL');
        });
    }

    return {
        total: tasks.length,
        completed: tasks.filter(task => task.completed).length,
        timedOut: outcome === 'timeout'
    };
}

function cleanupMediaTasks() {
    for (const ownerId of proxySessions.keys()) stopLiveProxy(ownerId, true);

    activeCommands.forEach((task) => {
        task.canceled = true;
        clearTimeout(task.downloadIdleTimer);
        task.abortController?.abort();
        stopCommand(task.command);
        if (task.tempPath) removeMediaFile(task.tempPath);
        if (task.tempDir) {
            try { fs.rmSync(task.tempDir, { recursive: true, force: true }); } catch {}
        }
    });
    recordCommands.forEach((task) => {
        task.canceled = true;
        clearLiveRecordTimers(task);
        stopCommand(task.command, 'SIGINT');
    });
    compatVodCommands.forEach((command) => stopCommand(command));

    activeCommands.clear();
    recordCommands.clear();
    compatVodCommands.clear();
    compatVodJobs.clear();
    compatVodFiles.forEach(removeMediaFile);
    compatVodFiles.clear();
    compatVodOwnerRefs.clear();
    compatVodFileRefs.clear();
    compatVodTempFiles.forEach(removeMediaFile);
    compatVodTempFiles.clear();
    roomRadioRecordingSessions.forEach((session) => {
        session.finalized = true;
        removeMediaFile(session.tempInputPath);
    });
    roomRadioRecordingSessions.clear();
    liveRecordSessions.forEach(session => clearLiveRecordSessionFinalizeTimer(session));
    liveRecordSessions.clear();
    stopMediaServer();
}

const VOD_HLS_DOWNLOAD_CONCURRENCY = 12;
const vodHttpAgent = new http.Agent({ keepAlive: true, maxSockets: 32 });
const vodHttpsAgent = new https.Agent({ keepAlive: true, maxSockets: 32 });

function formatVodTimemark(totalSeconds) {
    const secs = Math.max(0, Math.floor(Number(totalSeconds) || 0));
    const h = Math.floor(secs / 3600);
    const m = Math.floor((secs % 3600) / 60);
    const s = secs % 60;
    const pad = (n) => String(n).padStart(2, '0');
    return `${pad(h)}:${pad(m)}:${pad(s)}`;
}

function countTsMediaPids(filePath) {
    let fd = null;
    try {
        fd = fs.openSync(filePath, 'r');
        const stat = fs.fstatSync(fd);
        const totalSize = stat.size;
        if (totalSize < 188) return 0;
        const pids = new Set();
        const chunkSize = 65536;
        const buf = Buffer.allocUnsafe(Math.min(chunkSize, totalSize));
        let filePos = 0;
        let synced = false;
        while (filePos < totalSize) {
            const bytesRead = fs.readSync(fd, buf, 0, Math.min(buf.length, totalSize - filePos), filePos);
            if (bytesRead < 188) break;
            let pos = 0;
            if (!synced) {
                while (pos + 188 <= bytesRead && buf[pos] !== 0x47) pos += 1;
                synced = pos + 188 <= bytesRead;
            }
            for (; pos + 188 <= bytesRead; pos += 188) {
                if (buf[pos] !== 0x47) continue;
                const pid = ((buf[pos + 1] & 0x1f) << 8) | buf[pos + 2];
                if (pid >= 0x0020 && pid !== 0x1fff && pid !== 0x1000) {
                    pids.add(pid);
                    if (pids.size >= 2) return pids.size;
                }
            }
            filePos += bytesRead - (bytesRead % 188);
            if (bytesRead < 188) break;
        }
        return pids.size;
    } catch {
        return 0;
    } finally {
        if (fd !== null) {
            try { fs.closeSync(fd); } catch {}
        }
    }
}

async function downloadVodSegmentToFile(url, destPath, signal) {
    let lastError = null;
    for (let attempt = 0; attempt < 3; attempt += 1) {
        if (signal.aborted) throw new Error('canceled');
        try {
            const response = await axios.get(url, {
                responseType: 'stream',
                timeout: 20_000,
                signal,
                httpAgent: vodHttpAgent,
                httpsAgent: vodHttpsAgent,
                headers: { 'User-Agent': 'Mozilla/5.0' }
            });
            await pipeline(response.data, fs.createWriteStream(destPath));
            try {
                return fs.statSync(destPath).size || 0;
            } catch {
                return 0;
            }
        } catch (error) {
            if (signal.aborted) throw error;
            lastError = error;
            try { fs.unlinkSync(destPath); } catch {}
        }
    }
    throw lastError || new Error('分片下载失败');
}

function downloadVod(event, { url, fileName, taskId, savePath }) {
    const sourceUrl = String(url || '').trim();
    const downloadFolder = resolveDownloadFolder(savePath);
    fs.mkdirSync(downloadFolder, { recursive: true });
    const outputPath = path.join(downloadFolder, `${fileName}.mp4`);

    if (!ffmpegConfig.isAvailable) {
        event.reply('download-status', {
            taskId,
            msg: 'FFmpeg 不可用，请检查系统环境或打包资源',
            status: 'error'
        });
        return;
    }

    const runDirectFfmpegDownload = (targetUrl, existingTask = null) => {
        const inputOptions = ['-protocol_whitelist', REMOTE_MEDIA_PROTOCOLS];
        if (isRemoteHlsUrl(targetUrl)) {
            inputOptions.push('-http_persistent', '1', '-http_multiple', '1');
        }
        const command = ffmpeg(targetUrl)
            .inputOptions(inputOptions)
            .outputOptions('-c copy');

        if (existingTask) {
            existingTask.command = command;
        } else {
            activeCommands.set(taskId, { command, path: outputPath });
        }

        command
            .on('start', () => {
                if (!existingTask) {
                    event.reply('download-status', { taskId, msg: '正在解析', status: 'start' });
                }
            })
            .on('progress', (progress) => {
                event.reply('download-progress', {
                    taskId,
                    percent: progress.percent || 0,
                    timemark: progress.timemark
                });
            })
            .on('error', () => {
                if (existingTask?.canceled) return;
                activeCommands.delete(taskId);
                event.reply('download-status', { taskId, msg: '下载失败', status: 'error' });
            })
            .on('end', () => {
                if (existingTask?.canceled) return;
                activeCommands.delete(taskId);
                let fileSize = 0;
                try { fileSize = fs.statSync(outputPath).size || 0; } catch {}
                event.reply('download-status', { taskId, msg: '下载完成', status: 'success', outputPath, fileSize });
            })
            .save(outputPath);
    };

    if (!isRemoteHlsUrl(sourceUrl)) {
        runDirectFfmpegDownload(sourceUrl);
        return;
    }

    const abortController = new AbortController();
    const tempDir = path.join(downloadFolder, `.yaya-vod-${crypto.randomUUID()}`);
    const tempOutputPath = path.join(downloadFolder, `.yaya-vod-${crypto.randomUUID()}.part.mp4`);
    const task = {
        command: null,
        path: outputPath,
        tempPath: tempOutputPath,
        tempDir,
        abortController,
        canceled: false
    };
    activeCommands.set(taskId, task);

    const cleanupTemp = () => {
        try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
        removeMediaFile(tempOutputPath);
    };

    event.reply('download-status', { taskId, msg: '正在解析', status: 'start' });

    (async () => {
        let resolved;
        try {
            resolved = await resolveHlsMediaPlaylist(sourceUrl, abortController.signal);
        } catch (error) {
            if (task.canceled) return;
            cleanupTemp();
            runDirectFfmpegDownload(sourceUrl, task);
            return;
        }
        if (task.canceled) return;

        const hasUnsupportedTag = resolved.lines.some(
            line => line.startsWith('#EXT-X-KEY:') || line.startsWith('#EXT-X-BYTERANGE:')
        );
        if (hasUnsupportedTag) {
            cleanupTemp();
            runDirectFfmpegDownload(resolved.url, task);
            return;
        }

        const segments = [];
        let pendingDuration = 0;
        let pendingDiscontinuity = false;
        let mapUrl = '';
        let versionLine = '#EXT-X-VERSION:3';
        let targetDuration = 6;
        for (const line of resolved.lines) {
            if (line.startsWith('#EXT-X-VERSION:')) {
                versionLine = line;
            } else if (line.startsWith('#EXT-X-TARGETDURATION:')) {
                targetDuration = Math.max(1, Number(line.split(':')[1]) || targetDuration);
            } else if (line === '#EXT-X-DISCONTINUITY') {
                pendingDiscontinuity = true;
            } else if (line.startsWith('#EXT-X-MAP:')) {
                const match = line.match(/URI=(?:"([^"]+)"|([^,\s]+))/i);
                if (match) mapUrl = resolveHlsUrl(match[1] || match[2], resolved.url);
            } else if (line.startsWith('#EXTINF:')) {
                pendingDuration = Math.max(0, Number(line.slice('#EXTINF:'.length).split(',')[0]) || 0);
            } else if (!line.startsWith('#')) {
                segments.push({
                    url: resolveHlsUrl(line, resolved.url),
                    duration: pendingDuration || targetDuration,
                    discontinuityBefore: pendingDiscontinuity
                });
                pendingDuration = 0;
                pendingDiscontinuity = false;
            }
        }

        if (!segments.length) {
            cleanupTemp();
            runDirectFfmpegDownload(resolved.url, task);
            return;
        }

        fs.mkdirSync(tempDir, { recursive: true });
        let localMapName = '';
        if (mapUrl) {
            localMapName = 'init.mp4';
            await downloadVodSegmentToFile(mapUrl, path.join(tempDir, localMapName), abortController.signal);
        }

        const total = segments.length;
        const totalDuration = segments.reduce((sum, seg) => sum + (Number(seg.duration) || 0), 0);
        const segmentNames = segments.map((seg, i) =>
            `seg_${String(i).padStart(5, '0')}${seg.url.includes('.m4s') ? '.m4s' : '.ts'}`
        );
        let nextIndex = 0;
        let completed = 0;
        let downloadedDuration = 0;
        let downloadedBytes = 0;
        const downloadStartedAt = Date.now();
        let lastProgressAt = 0;
        let speedSampleAt = downloadStartedAt;
        let speedSampleBytes = 0;
        let smoothedSpeedBps = 0;
        let maxMediaPidCount = 0;
        let minMediaPidCount = Infinity;

        event.reply('download-status', {
            taskId,
            msg: '正在下载',
            status: 'downloading'
        });

        const workerCount = Math.min(VOD_HLS_DOWNLOAD_CONCURRENCY, total);
        await Promise.all(Array.from({ length: workerCount }, async () => {
            while (nextIndex < total && !task.canceled) {
                const i = nextIndex;
                nextIndex += 1;
                const segPath = path.join(tempDir, segmentNames[i]);
                const segBytes = await downloadVodSegmentToFile(
                    segments[i].url,
                    segPath,
                    abortController.signal
                );
                downloadedBytes += Number(segBytes) || 0;
                if (segmentNames[i].endsWith('.ts')) {
                    const pidCount = countTsMediaPids(segPath);
                    if (pidCount > 0) {
                        if (pidCount > maxMediaPidCount) maxMediaPidCount = pidCount;
                        if (pidCount < minMediaPidCount) minMediaPidCount = pidCount;
                    }
                }
                completed += 1;
                downloadedDuration += segments[i].duration;
                const now = Date.now();
                if (completed === total || now - lastProgressAt >= 220) {
                    lastProgressAt = now;
                    const dt = (now - speedSampleAt) / 1000;
                    if (dt >= 0.45) {
                        const instSpeed = (downloadedBytes - speedSampleBytes) / dt;
                        smoothedSpeedBps = smoothedSpeedBps > 0
                            ? smoothedSpeedBps * 0.65 + instSpeed * 0.35
                            : instSpeed;
                        speedSampleAt = now;
                        speedSampleBytes = downloadedBytes;
                    } else if (smoothedSpeedBps <= 0) {
                        const elapsed = Math.max(0.1, (now - downloadStartedAt) / 1000);
                        smoothedSpeedBps = downloadedBytes / elapsed;
                    }
                    event.reply('download-progress', {
                        taskId,
                        phase: 'downloading',
                        percent: Math.min(85, (completed / total) * 85),
                        timemark: formatVodTimemark(downloadedDuration),
                        totalDuration,
                        downloadedBytes,
                        speedBps: Math.max(0, Math.round(smoothedSpeedBps)),
                        completedSegments: completed,
                        totalSegments: total
                    });
                }
            }
        }));

        if (task.canceled) {
            cleanupTemp();
            return;
        }

        const localLines = [
            '#EXTM3U',
            versionLine,
            `#EXT-X-TARGETDURATION:${Math.ceil(targetDuration)}`,
            '#EXT-X-MEDIA-SEQUENCE:0'
        ];
        if (localMapName) {
            localLines.push(`#EXT-X-MAP:URI="${localMapName}"`);
        }
        for (let i = 0; i < total; i += 1) {
            if (i > 0 && segments[i].discontinuityBefore) {
                localLines.push('#EXT-X-DISCONTINUITY');
            }
            localLines.push(`#EXTINF:${segments[i].duration.toFixed(3)},`);
            localLines.push(segmentNames[i]);
        }
        localLines.push('#EXT-X-ENDLIST');
        const localPlaylistPath = path.join(tempDir, 'local.m3u8');
        fs.writeFileSync(localPlaylistPath, localLines.join('\n'), 'utf8');

        const parseTimemarkSeconds = (timemark) => {
            const m = String(timemark || '').match(/(\d+):(\d+):(\d+(?:\.\d+)?)/);
            return m ? Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) : 0;
        };
        const hasMidDiscontinuity = segments.some((seg, i) => i > 0 && seg.discontinuityBefore);
        const hasMissingTrackSegment = maxMediaPidCount >= 2 && minMediaPidCount < maxMediaPidCount;
        const needsAudioRepair = hasMissingTrackSegment;
        const remuxInputOptions = ['-protocol_whitelist', 'file'];
        if (needsAudioRepair && !hasMidDiscontinuity) {
            remuxInputOptions.push('-copyts', '-start_at_zero');
        }
        const remuxOutputOptions = needsAudioRepair
            ? [
                '-c:v', 'copy',
                '-c:a', 'aac',
                '-b:a', '128k',
                '-af', 'aresample=async=1000:min_hard_comp=0.010:first_pts=0',
                '-avoid_negative_ts', 'make_zero'
            ]
            : ['-c', 'copy', '-avoid_negative_ts', 'make_zero'];

        event.reply('download-status', {
            taskId,
            msg: needsAudioRepair ? '正在修复音画并封装' : '正在封装',
            status: 'processing'
        });

        await new Promise((resolve, reject) => {
            const command = ffmpeg(localPlaylistPath)
                .inputOptions(remuxInputOptions)
                .outputOptions(remuxOutputOptions);
            task.command = command;
            command
                .on('progress', (progress) => {
                    if (task.canceled) return;
                    const sec = parseTimemarkSeconds(progress.timemark);
                    const ratio = downloadedDuration > 0 && sec > 0
                        ? Math.min(1, sec / downloadedDuration)
                        : Math.min(1, Math.max(0, (Number(progress.percent) || 0) / 100));
                    event.reply('download-progress', {
                        taskId,
                        phase: needsAudioRepair ? 'repairing' : 'remuxing',
                        percent: Math.min(99, 85 + ratio * 14),
                        timemark: progress.timemark || formatVodTimemark(downloadedDuration),
                        totalDuration: downloadedDuration || totalDuration
                    });
                })
                .on('error', reject)
                .on('end', resolve)
                .save(tempOutputPath);
        });

        if (task.canceled) {
            cleanupTemp();
            return;
        }
        fs.renameSync(tempOutputPath, outputPath);
        let fileSize = 0;
        try { fileSize = fs.statSync(outputPath).size || 0; } catch {}
        activeCommands.delete(taskId);
        try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
        event.reply('download-progress', {
            taskId,
            phase: 'done',
            percent: 100,
            timemark: formatVodTimemark(downloadedDuration),
            totalDuration: downloadedDuration || totalDuration,
            downloadedBytes: fileSize || downloadedBytes
        });
        event.reply('download-status', {
            taskId,
            msg: '下载完成',
            status: 'success',
            outputPath,
            fileSize,
            totalDuration: downloadedDuration || totalDuration
        });
    })().catch(() => {
        cleanupTemp();
        if (task.canceled) return;
        activeCommands.delete(taskId);
        event.reply('download-status', { taskId, msg: '下载失败', status: 'error' });
    });
}

async function downloadDanmu(event, { url, fileName, savePath, requestId }) {
    let tempPath = '';
    try {
        const sourceUrl = normalizeRemoteMediaUrl(url);
        if (!sourceUrl) {
            throw new Error('弹幕地址无效');
        }
        const downloadFolder = resolveDownloadFolder(savePath);
        await fs.promises.mkdir(downloadFolder, { recursive: true });
        const safeName = sanitizeFileName(fileName || `弹幕_${Date.now()}.lrc`);
        const rawExt = path.extname(safeName);
        const ext = rawExt || '.lrc';
        const baseName = path.basename(safeName, rawExt) || `弹幕_${Date.now()}`;
        tempPath = path.join(downloadFolder, `.yaya-danmu-${crypto.randomUUID()}.part${ext}`);
        const response = await axios.get(sourceUrl, { responseType: 'text', timeout: 20000 });

        await fs.promises.writeFile(tempPath, response.data);
        const outputPath = getUniqueMediaPath(downloadFolder, baseName, ext);
        fs.renameSync(tempPath, outputPath);
        tempPath = '';
        replyMediaEvent(event, 'danmu-download-reply', { requestId, success: true, path: outputPath });
    } catch (error) {
        removeMediaFile(tempPath);
        console.error('Download Danmu Error:', error);
        replyMediaEvent(event, 'danmu-download-reply', { requestId, success: false, msg: error.message });
    }
}

module.exports = {
    ffmpegConfig,
    startRecord,
    stopRecord,
    finalizeLiveRecordSession,
    cancelDownload,
    clipVod,
    startLiveProxy,
    stopLiveProxy,
    downloadVod,
    downloadDanmu,
    startRadioProxy,
    saveRoomRadioRecording,
    startRoomRadioRecording,
    appendRoomRadioRecordingChunk,
    finishRoomRadioRecording,
    abortRoomRadioRecording,
    prepareCompatVod,
    releaseCompatVod,
    releaseCompatVodOwner,
    recoverInterruptedLiveRecordings,
    finalizeLiveRecordingsBeforeQuit,
    cleanupMediaTasks
};
