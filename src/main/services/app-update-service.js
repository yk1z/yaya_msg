const axios = require('axios');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Transform } = require('stream');
const { pipeline } = require('stream/promises');

const RELEASE_API = 'https://api.github.com/repos/yk1z/yaya_msg/releases/latest';
const RELEASE_PAGE = 'https://github.com/yk1z/yaya_msg/releases';
const UPDATE_LINKS_URL = 'https://data.gnz.hk/app-update.json';
const SHA256_DIGEST = /^[a-f0-9]{64}$/;
const INSTALLER_FILENAME = /^yaya_msg-[A-Za-z0-9._-]+\.(exe|dmg|deb)$/;
const NJU_BOX_DOWNLOAD_PATH = /^\/seafhttp\/f\/[a-f0-9]{20}\/$/;
const PLATFORM_EXTENSION = { win32: '.exe', darwin: '.dmg', linux: '.deb' };

function isMirrorHost(hostname = '') {
    return hostname === 'gnz.hk' || hostname.endsWith('.gnz.hk');
}

function isMirrorDownloadUrl(value, assetName) {
    if (typeof value !== 'string' || !URL.canParse(value)) return false;
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.port || url.username || url.password || url.hash) return false;
    if (isMirrorHost(url.hostname)) return url.pathname.endsWith('/' + assetName);
    return url.hostname === 'box.nju.edu.cn' && NJU_BOX_DOWNLOAD_PATH.test(url.pathname) && url.search === '?op=download';
}

function isGitHubDownloadUrl(value, assetName) {
    if (typeof value !== 'string' || !value.startsWith(RELEASE_PAGE + '/download/') || !value.endsWith('/' + assetName)) return false;
    const tag = value.slice(RELEASE_PAGE.length + '/download/'.length, -assetName.length - 1);
    return tag !== '' && encodeURIComponent(decodeTag(tag)) === tag;
}

function decodeTag(value) {
    try {
        const tag = decodeURIComponent(value);
        return /^[A-Za-z0-9][A-Za-z0-9._+-]*$/.test(tag) ? tag : '';
    } catch {
        return '';
    }
}

function githubDownloadUrl(releaseTag, assetName) {
    return RELEASE_PAGE + '/download/' + encodeURIComponent(releaseTag) + '/' + assetName;
}

function checkDownloadRedirect({ protocol, hostname, port, auth }) {
    const releaseHosts = ['github.com', 'release-assets.githubusercontent.com', 'objects.githubusercontent.com'];
    if (protocol !== 'https:' || (port && String(port) !== '443') || auth
        || (!isMirrorHost(hostname) && !releaseHosts.includes(hostname))) {
        throw new Error('安装包跳转地址无效');
    }
}

function parseVersion(value) {
    const match = /^v?(\d+)\.(\d+)(?:\.(\d+))?(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(String(value || '').trim());
    if (!match) throw new Error('版本信息格式无效');
    const numbers = [match[1], match[2], match[3] || '0'].map(Number);
    if (!numbers.every(Number.isSafeInteger)) throw new Error('版本信息格式无效');
    return { numbers, prerelease: match[4] || '' };
}

function evaluateVersion(version, currentVersion) {
    const latest = parseVersion(version);
    const current = parseVersion(currentVersion);
    if (latest.prerelease) throw new Error('未获取到正式发布版本');
    let comparison = 0;
    for (let i = 0; i < 3; i++) {
        if (latest.numbers[i] !== current.numbers[i]) {
            comparison = latest.numbers[i] > current.numbers[i] ? 1 : -1;
            break;
        }
    }
    if (!comparison && current.prerelease) comparison = 1;
    return { success: true, currentVersion, latestVersion: latest.numbers.join('.'), updateAvailable: comparison > 0 };
}

function installerResult(data, releaseTag, asset) {
    return {
        ...data,
        releaseUrl: RELEASE_PAGE + '/tag/' + encodeURIComponent(releaseTag),
        downloadUrl: asset?.url || '',
        assetName: asset?.name || '',
        assetSize: asset?.size || 0,
        assetDigest: asset?.sha256 || '',
        ...(asset?.fallbackUrl ? { fallbackDownloadUrl: asset.fallbackUrl } : {})
    };
}

function isPlatformInstaller(name, platform, arch) {
    const extension = PLATFORM_EXTENSION[platform];
    if (!extension || typeof name !== 'string' || !INSTALLER_FILENAME.test(name) || !name.endsWith(extension)) return false;
    if (platform !== 'darwin') return true;
    const isIntel = name.endsWith('-mac-amd64.dmg');
    return arch === 'x64' ? isIntel : !isIntel;
}

function evaluateRelease(release, currentVersion, platform = process.platform, arch = platform === process.platform ? process.arch : undefined) {
    if (!release || release.draft !== false || release.prerelease !== false) throw new Error('未获取到正式发布版本');
    const data = evaluateVersion(release.tag_name, currentVersion);
    const asset = Array.isArray(release.assets) && release.assets.find(item =>
        isPlatformInstaller(item?.name, platform, arch)
        && item.browser_download_url === githubDownloadUrl(release.tag_name, item.name));
    return installerResult(data, release.tag_name, asset && {
        name: asset.name,
        url: asset.browser_download_url,
        size: Number.isSafeInteger(asset.size) && asset.size > 0 ? asset.size : 0,
        sha256: /^sha256:[a-f0-9]{64}$/i.test(asset.digest || '') ? asset.digest.slice(7).toLowerCase() : ''
    });
}

function evaluateManifest(manifest, currentVersion, platform, arch) {
    const data = evaluateVersion(manifest?.version, currentVersion);
    const tag = manifest.releaseTag ?? 'v' + data.latestVersion;
    if (typeof tag !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._+-]*$/.test(tag)) throw new Error('发布标签无效');
    const result = installerResult(data, tag);
    if (!result.updateAvailable || !PLATFORM_EXTENSION[platform]) return result;
    const downloads = manifest.downloads?.[platform];
    const asset = downloads?.[arch] ?? downloads;
    if (!isPlatformInstaller(asset?.name, platform, arch) || !Number.isSafeInteger(asset.size) || asset.size <= 0
        || typeof asset.sha256 !== 'string' || !SHA256_DIGEST.test(asset.sha256.toLowerCase())) {
        throw new Error('更新安装包信息无效');
    }
    const fallbackUrl = githubDownloadUrl(tag, asset.name);
    const downloadUrl = isMirrorDownloadUrl(asset.directUrl, asset.name) ? asset.directUrl : asset.url;
    const mirror = isMirrorDownloadUrl(downloadUrl, asset.name);
    if (!mirror && downloadUrl !== fallbackUrl) throw new Error('更新下载地址无效');
    return installerResult(data, tag, {
        name: asset.name,
        url: mirror ? new URL(downloadUrl).href : downloadUrl,
        size: asset.size,
        sha256: asset.sha256.toLowerCase(),
        fallbackUrl: mirror ? fallbackUrl : ''
    });
}

async function checkForUpdates(currentVersion, { request = axios.get, platform = process.platform,
    arch = platform === process.platform ? process.arch : undefined } = {}) {
    const manualLinux = platform === 'linux' && (process.env.APPIMAGE
        || (process.platform === 'linux' && !fs.existsSync('/etc/debian_version')));
    const installerPlatform = manualLinux ? '' : platform;
    try {
        const { data } = await request(UPDATE_LINKS_URL, {
            timeout: 4000,
            maxContentLength: 64 * 1024,
            maxRedirects: 0,
            headers: { Accept: 'application/json', 'Cache-Control': 'no-cache' }
        });
        return evaluateManifest(data, currentVersion, installerPlatform, arch);
    } catch {
    }
    try {
        const response = await request(RELEASE_API, {
            timeout: 10000,
            maxContentLength: 1024 * 1024,
            maxRedirects: 0,
            headers: { Accept: 'application/vnd.github+json', 'User-Agent': `YayaMsg/${currentVersion}`, 'Cache-Control': 'no-cache' }
        });
        return evaluateRelease(response.data, currentVersion, installerPlatform, arch);
    } catch (error) {
        if (error.response?.status === 404) {
            return { success: true, currentVersion, latestVersion: '', updateAvailable: false, releaseUrl: RELEASE_PAGE, downloadUrl: '' };
        }
        return { success: false, msg: [403, 429].includes(error.response?.status)
            ? '检查更新过于频繁，请稍后重试' : '检查更新失败，请检查网络后重试' };
    }
}

async function downloadAsset(update, url, folder, request, notify) {
    const destination = path.join(folder, update.assetName);
    const temporaryPath = `${destination}.${crypto.randomUUID()}.part`;
    let response;
    let complete = false;
    try {
        response = await request(url, {
            responseType: 'stream', timeout: 30000, maxRedirects: 5, beforeRedirect: checkDownloadRedirect,
            headers: { 'User-Agent': 'YayaMsg', Accept: 'application/octet-stream' }
        });
        const total = update.assetSize;
        const headerLength = Number(response.headers?.['content-length']) || 0;
        if ((response.status && response.status !== 200) || (headerLength && headerLength !== total)) {
            throw new Error('安装包大小与发布信息不一致');
        }
        const hash = crypto.createHash('sha256');
        let received = 0;
        let lastProgress = 0;
        notify({ version: update.latestVersion, received, total, percent: 0 });
        const measure = new Transform({ transform(chunk, encoding, callback) {
            received += chunk.length;
            if (received > total) return callback(new Error('安装包大小与发布信息不一致'));
            hash.update(chunk);
            if (Date.now() - lastProgress >= 150) {
                lastProgress = Date.now();
                notify({ version: update.latestVersion, received, total, percent: Math.min(99, Math.floor(received / total * 100)) });
            }
            callback(null, chunk);
        } });
        await pipeline(response.data, measure, fs.createWriteStream(temporaryPath, { flags: 'wx' }));
        if (received !== total) throw new Error('安装包下载不完整');
        const digest = hash.digest('hex');
        if (update.assetDigest && digest !== update.assetDigest) throw new Error('安装包校验失败，请重新下载');
        await fs.promises.rename(temporaryPath, destination);
        complete = true;
        return { filePath: destination, size: received, digest, version: update.latestVersion };
    } finally {
        if (!complete) {
            response?.data?.destroy?.();
            await fs.promises.unlink(temporaryPath).catch(() => {});
        }
    }
}

function createUpdateDownloader({ getLatest, directory, request = axios.get, onProgress = () => {} }) {
    let pending = null;
    let downloadedInfo = null;
    function notify(data) {
        try { onProgress(data); } catch {}
    }
    function download() {
        if (pending) return pending;
        pending = (async () => {
            downloadedInfo = null;
            try {
                const update = await getLatest();
                if (!update.success) return update;
                if (!update.updateAvailable) return { success: false, msg: '暂无可用更新，请重新检查版本' };
                if (!INSTALLER_FILENAME.test(update.assetName || '') || !Number.isSafeInteger(update.assetSize) || update.assetSize <= 0) {
                    return { success: false, msg: '新版安装包尚未就绪，请稍后重试' };
                }
                const github = isGitHubDownloadUrl(update.downloadUrl, update.assetName);
                const mirror = SHA256_DIGEST.test(update.assetDigest || '') && isMirrorDownloadUrl(update.downloadUrl, update.assetName);
                if (!github && !mirror) return { success: false, msg: '新版安装包尚未就绪，请稍后重试' };

                const folder = path.join(directory(), 'yaya-updates');
                await fs.promises.mkdir(folder, { recursive: true });
                try {
                    downloadedInfo = await downloadAsset(update, update.downloadUrl, folder, request, notify);
                } catch (error) {
                    if (!mirror || !isGitHubDownloadUrl(update.fallbackDownloadUrl, update.assetName)) throw error;
                    downloadedInfo = await downloadAsset(update, update.fallbackDownloadUrl, folder, request, notify);
                }
                const { size, version } = downloadedInfo;
                notify({ version, received: size, total: size, percent: 100 });
                return { success: true, version, fileName: update.assetName };
            } catch (error) {
                return { success: false, msg: error?.message?.startsWith('安装包') ? error.message : '下载更新失败，请检查网络后重试' };
            }
        })().finally(() => { pending = null; });
        return pending;
    }
    return { download, getDownloadedPath: () => downloadedInfo?.filePath || '', getDownloadedInfo: () => downloadedInfo && { ...downloadedInfo } };
}

module.exports = { checkForUpdates, evaluateRelease, createUpdateDownloader };
