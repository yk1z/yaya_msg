import { readStoredStringSetting } from './app-preferences.mjs';
import { showToast } from './renderer-dialogs.mjs';

const MEDIA_DOWNLOAD_CHUNK_SIZE = 1024 * 1024;
const MEDIA_DOWNLOAD_IDLE_MS = 45_000;
const MEDIA_HEADER_SIZE = 64;
const voiceExtensionsByMimeType = new Map([
    ['audio/aac', 'aac'], ['audio/aacp', 'aac'], ['audio/mpeg', 'mp3'], ['audio/mp4', 'm4a'], ['audio/x-m4a', 'm4a'],
    ['audio/wav', 'wav'], ['audio/x-wav', 'wav'], ['audio/ogg', 'ogg'], ['audio/opus', 'opus'], ['audio/amr', 'amr'],
    ['audio/flac', 'flac'], ['audio/webm', 'webm']
]);
const imageExtensionsByMimeType = new Map([
    ['image/jpeg', 'jpg'], ['image/png', 'png'], ['image/gif', 'gif'], ['image/webp', 'webp'],
    ['image/bmp', 'bmp'], ['image/x-ms-bmp', 'bmp'], ['image/avif', 'avif']
]);

function getVoiceFilename(filename, header, contentType) {
    const signature = String.fromCharCode(...header);
    let extension;
    if (header[0] === 0xff && (header[1] & 0xf6) === 0xf0 && header.length >= 7 && ((header[2] & 0x3c) >> 2) <= 12) {
        extension = 'aac';
    } else if (signature.startsWith('ID3') || (header[0] === 0xff && (header[1] & 0xe0) === 0xe0 && (header[1] & 0x06) !== 0)) {
        extension = 'mp3';
    } else if (signature.startsWith('ftyp', 4)) {
        extension = 'm4a';
    } else if (signature.startsWith('RIFF') && signature.startsWith('WAVE', 8)) {
        extension = 'wav';
    } else if (signature.startsWith('OggS')) {
        extension = signature.includes('OpusHead') ? 'opus' : 'ogg';
    } else if (signature.startsWith('#!AMR')) {
        extension = 'amr';
    } else if (signature.startsWith('fLaC')) {
        extension = 'flac';
    } else {
        extension = voiceExtensionsByMimeType.get(String(contentType || '').split(';')[0].trim().toLowerCase());
    }
    return extension ? filename.replace(/\.[a-z0-9]+$/i, '') + `.${extension}` : filename;
}

function getImageFilename(filename, header, contentType) {
    const signature = String.fromCharCode(...header);
    let extension;
    if (header[0] === 0x89 && signature.startsWith('PNG\r\n\x1a\n', 1)) {
        extension = 'png';
    } else if (header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff) {
        extension = 'jpg';
    } else if (/^GIF8[79]a/.test(signature)) {
        extension = 'gif';
    } else if (signature.startsWith('RIFF') && signature.startsWith('WEBP', 8)) {
        extension = 'webp';
    } else if (signature.startsWith('BM')) {
        extension = 'bmp';
    } else if (signature.startsWith('ftyp', 4) && /avi[fs]/.test(signature.slice(8))) {
        extension = 'avif';
    } else {
        extension = imageExtensionsByMimeType.get(String(contentType || '').split(';')[0].trim().toLowerCase());
    }
    return extension ? filename.replace(/\.[a-z0-9]+$/i, '') + `.${extension}` : filename;
}

async function saveDesktopMedia(response, downloads, metadata, detectFilename, waitForMedia) {
    if (!response.body) throw new Error('下载文件为空');
    const reader = response.body.getReader();
    let id;
    try {
        const buffered = [];
        let next;
        let filename = metadata.filename;
        if (detectFilename) {
            const header = new Uint8Array(MEDIA_HEADER_SIZE);
            let length = 0;
            while (length < header.length) {
                next = await waitForMedia(() => reader.read());
                if (next.done) break;
                buffered.push(next.value);
                const portion = next.value.subarray(0, header.length - length);
                header.set(portion, length);
                length += portion.length;
            }
            if (!length) throw new Error('下载文件为空');
            filename = detectFilename(filename, header.subarray(0, length), response.headers.get('content-type'));
        }
        ({ id } = await downloads.begin({ ...metadata, filename, contentLength: response.headers.get('content-length') }));
        const append = async value => {
            if (value.length <= MEDIA_DOWNLOAD_CHUNK_SIZE) {
                await downloads.append({ id, bytes: value });
                return;
            }
            for (let offset = 0; offset < value.length; offset += MEDIA_DOWNLOAD_CHUNK_SIZE) {
                const bytes = value.slice(offset, offset + MEDIA_DOWNLOAD_CHUNK_SIZE);
                await downloads.append({ id, bytes });
            }
        };
        for (const chunk of buffered) await append(chunk);
        while (!next?.done) {
            next = await waitForMedia(() => reader.read());
            if (!next.done) await append(next.value);
        }
        await downloads.finish({ id });
    } catch (error) {
        await Promise.allSettled([
            reader.cancel(),
            id ? downloads.abort({ id }) : undefined
        ]);
        throw error;
    } finally {
        reader.releaseLock();
    }
}

function startMediaDownloadTimeout(controller) {
    return setTimeout(() => controller.abort(new Error('下载超时，请检查网络后重试')), MEDIA_DOWNLOAD_IDLE_MS);
}

async function readMediaBlob(response, controller) {
    if (!response.body) throw new Error('下载文件为空');
    let timer = startMediaDownloadTimeout(controller);
    try {
        const body = response.body.pipeThrough(new TransformStream({
            transform(chunk, stream) {
                clearTimeout(timer);
                timer = startMediaDownloadTimeout(controller);
                stream.enqueue(chunk);
            }
        }));
        return await new Response(body, { headers: { 'content-type': response.headers.get('content-type') || '' } }).blob();
    } finally {
        clearTimeout(timer);
    }
}

export async function downloadMediaFileIconMode(url, filename, btnElement, originalIcon, dlType = 'media', subFolder = '') {
    if (btnElement && btnElement.disabled) return false;
    if (btnElement) {
        btnElement.disabled = true;
        btnElement.innerHTML = `
            <svg viewBox="0 0 24 24" width="16" height="16" stroke="currentColor" stroke-width="2" fill="none" style="animation: spin 1s linear infinite;">
                <circle cx="12" cy="12" r="10" stroke-opacity="0.25"></circle>
                <path d="M12 2a10 10 0 0 1 10 10"></path>
            </svg>
        `;
    }

    const controller = new AbortController();
    async function waitForMedia(action) {
        const timer = startMediaDownloadTimeout(controller);
        try {
            return await action();
        } finally {
            clearTimeout(timer);
        }
    }

    async function fetchDownloadMedia(downloadUrl) {
        return waitForMedia(async () => {
            const response = await fetch(downloadUrl, { cache: 'no-store', credentials: 'omit', signal: controller.signal });
            if (!response.ok) {
                void response.body?.cancel().catch(() => {});
                throw new Error(`网络请求失败: ${response.status}`);
            }
            return response;
        });
    }

    function getWebMediaProxyUrl(downloadUrl) {
        if (!window.desktop || window.desktop.platform !== 'web') return '';
        try {
            const parsed = new URL(downloadUrl);
            if (!['http:', 'https:'].includes(parsed.protocol)) return '';
            return `/web-media-proxy?url=${encodeURIComponent(parsed.toString())}`;
        } catch (error) {
            return '';
        }
    }

    try {
        let response;
        try {
            response = await fetchDownloadMedia(url);
        } catch (directError) {
            const proxyUrl = getWebMediaProxyUrl(url);
            if (!proxyUrl || controller.signal.aborted) throw directError;
            response = await fetchDownloadMedia(proxyUrl);
        }

        const pathType = dlType.startsWith('message-') ? 'voice' : dlType;
        const customPath = readStoredStringSetting(`yaya_path_${pathType}`, '');
        const voice = dlType === 'voice' || (dlType === 'flip' && /\.mp3$/i.test(filename));
        const detectFilename = dlType === 'message-image' ? getImageFilename : voice ? getVoiceFilename : null;

        if (customPath && window.desktop?.mediaDownloads) {
            await saveDesktopMedia(response, window.desktop.mediaDownloads, { filename, dlType, subFolder }, detectFilename, waitForMedia);
        } else {
            const blob = await readMediaBlob(response, controller);
            if (!blob.size) throw new Error('下载文件为空');
            if (detectFilename) {
                const header = new Uint8Array(await blob.slice(0, MEDIA_HEADER_SIZE).arrayBuffer());
                filename = detectFilename(filename, header, blob.type);
            }
            const blobUrl = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.style.display = 'none';
            a.href = blobUrl;
            a.download = filename;
            document.body.appendChild(a);
            a.click();
            document.body.removeChild(a);
            URL.revokeObjectURL(blobUrl);
        }

        if (btnElement) {
            btnElement.innerHTML = `<svg viewBox="0 0 24 24" width="16" height="16" stroke="currentColor" stroke-width="2.5" fill="none" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"></polyline></svg>`;
            setTimeout(() => { btnElement.disabled = false; btnElement.innerHTML = originalIcon; }, 2000);
        }
        return true;
    } catch (e) {
        const error = controller.signal.reason || e;
        controller.abort();
        console.error('下载失败:', error);
        if (btnElement) {
            btnElement.innerHTML = `<svg viewBox="0 0 24 24" width="16" height="16" stroke="#ff4d4f" stroke-width="2.5" fill="none" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line></svg>`;
            setTimeout(() => { btnElement.disabled = false; btnElement.innerHTML = originalIcon; }, 2000);
        }
        showToast(`下载失败: ${error.message}`);
        return false;
    }
}
