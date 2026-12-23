const path = require('node:path');
const fs = require('node:fs/promises');
const { createHash } = require('node:crypto');
const { spawn } = require('node:child_process');
const { app, utilityProcess } = require('electron');
const { createTimeoutAbortSignal } = require('../../common/abort-signal');
const { ffmpegConfig } = require('./media-service');
const { getReplayRecognitionModel } = require('./room-voice-transcription-service');

const SAMPLE_RATE = 16000;
const CHUNK_SAMPLES = 20 * SAMPLE_RATE;
const VAD_MODEL_PATH = path.join(app.isPackaged ? process.resourcesPath : path.join(__dirname, '../assets'),
    'silero-vad', 'silero_vad.int8.onnx');
const CACHE_MAX_BYTES = 100 * 1024 * 1024;
const CACHE_FILENAME = /^[a-f0-9]{64}\.srt$/;
let activeJob;
let cachePreparation;

function cachePath(replayId, modelId) {
    if (typeof replayId !== 'string' || !replayId || replayId.length > 200) throw new Error('回放标识无效');
    const key = createHash('sha256').update('vad-v1\0').update(replayId).update('\0').update(modelId).digest('hex');
    return path.join(app.getPath('userData'), 'replay-subtitles', key + '.srt');
}

async function trimSubtitleCache(directory, { replacing, incomingBytes = 0 } = {}) {
    const entries = await fs.readdir(directory, { withFileTypes: true }).catch(error => {
        if (error.code === 'ENOENT') return [];
        throw error;
    });
    const files = [];
    let total = incomingBytes;
    for (const entry of entries) {
        if (!entry.isFile() || !CACHE_FILENAME.test(entry.name) || entry.name === replacing) continue;
        const filename = path.join(directory, entry.name);
        const stats = await fs.stat(filename).catch(error => {
            if (error.code === 'ENOENT') return null;
            throw error;
        });
        if (!stats?.isFile()) continue;
        total += stats.size;
        files.push({ filename, size: stats.size, modified: stats.mtimeMs });
    }
    if (total <= CACHE_MAX_BYTES) return true;
    files.sort((left, right) => left.modified - right.modified);
    for (const file of files) {
        try {
            await fs.rm(file.filename, { force: true });
            total -= file.size;
        } catch (error) {
            console.warn('[replay-subtitles]', error.code);
        }
        if (total <= CACHE_MAX_BYTES) return true;
    }
    return false;
}

function prepareSubtitleCache(directory) {
    cachePreparation ??= trimSubtitleCache(directory).catch(error => {
        cachePreparation = undefined;
        console.warn('[replay-subtitles]', error.code);
    });
    return cachePreparation;
}

async function getReplaySubtitleState(replayId) {
    const model = getReplayRecognitionModel();
    const filename = cachePath(replayId, model.id);
    await prepareSubtitleCache(path.dirname(filename));
    const text = await fs.readFile(filename, 'utf8').catch(error => {
        if (error.code !== 'ENOENT') console.warn('[replay-subtitles]', error.code);
        return '';
    });
    return { modelId: model.id, modelName: model.name, ready: model.ready, text };
}

function callWorker(worker, message, signal) {
    signal.throwIfAborted();
    return new Promise((resolve, reject) => {
        const timeout = createTimeoutAbortSignal(signal, 180000);
        const onAbort = () => finish(reject, new Error('字幕识别中断或超时'));
        const onExit = () => finish(reject, new Error('字幕识别引擎启动或运行失败'));
        const onMessage = result => finish(resolve, result);
        function finish(callback, value) {
            worker.off('message', onMessage);
            worker.off('exit', onExit);
            timeout.signal.removeEventListener('abort', onAbort);
            timeout.cleanup();
            callback(value);
        }
        worker.once('message', onMessage);
        worker.once('exit', onExit);
        if (timeout.signal.aborted) {
            onAbort();
            return;
        }
        timeout.signal.addEventListener('abort', onAbort, { once: true });
        try {
            worker.postMessage(message);
        } catch (error) {
            finish(reject, error);
        }
    });
}

function formatSrtTime(seconds) {
    const millis = Math.max(0, Math.round(seconds * 1000));
    const pad = (value, length = 2) => String(value).padStart(length, '0');
    const hours = pad(Math.floor(millis / 3600000));
    const minutes = pad(Math.floor(millis / 60000) % 60);
    const wholeSeconds = pad(Math.floor(millis / 1000) % 60);
    return `${hours}:${minutes}:${wholeSeconds},${pad(millis % 1000, 3)}`;
}

async function recognizeReplay(url, duration, model, signal, onProgress) {
    const worker = utilityProcess.fork(path.join(__dirname, 'replay-subtitle-worker.js'));
    let decoder;
    try {
        await callWorker(worker, { modelId: model.id, modelDir: model.directory, vadModelPath: VAD_MODEL_PATH, sampleRate: SAMPLE_RATE }, signal);
        decoder = spawn(ffmpegConfig.path, [
            '-nostdin', '-v', 'error', '-protocol_whitelist', 'http,https,tcp,tls,crypto,httpproxy',
            '-rw_timeout', '25000000', '-threads', '1', '-i', url,
            '-map', '0:a:0', '-af', `aresample=${SAMPLE_RATE}:async=1:first_pts=0`,
            '-ac', '1', '-t', String(duration), '-f', 'f32le', 'pipe:1'
        ], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'], signal });
        const completed = new Promise(resolve => {
            decoder.once('error', () => resolve(false));
            decoder.once('close', code => resolve(code === 0));
        });
        const target = Buffer.alloc(CHUNK_SAMPLES * 4);
        let pending = 0;
        let offset = 0;
        const cues = [];
        async function decodeChunk(final = false) {
            const bytes = pending - pending % 4;
            const samples = new Float32Array(target.buffer, target.byteOffset, bytes / 4);
            const result = await callWorker(worker, { samples, sampleRate: SAMPLE_RATE, final }, signal);
            cues.push(...result);
            offset += samples.length / SAMPLE_RATE;
            onProgress(Math.min(99, Math.floor(offset / duration * 100)));
            pending = 0;
        }
        for await (const data of decoder.stdout) {
            for (let index = 0; index < data.length;) {
                const count = Math.min(target.length - pending, data.length - index);
                data.copy(target, pending, index, index + count);
                index += count;
                pending += count;
                if (pending === target.length) await decodeChunk();
            }
        }
        if (!await completed) throw new Error('无法读取回放音轨，请重新打开回放后重试');
        await decodeChunk(true);
        if (!cues.length) throw new Error('回放中未识别到清晰的普通话、粤语或英语');
        return cues.map(({ start, end, text }, index) =>
            `${index + 1}\n${formatSrtTime(start)} --> ${formatSrtTime(end)}\n${text.replace(/[\r\n]+/g, ' ')}\n`
        ).join('\n');
    } finally {
        decoder?.kill();
        worker.kill();
    }
}

async function generateReplaySubtitles(payload, owner, onProgress) {
    const { replayId, source, duration, modelId, jobId } = payload ?? {};
    const url = typeof source === 'string' && source.length <= 8192 ? URL.parse(source) : null;
    if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password
        || !Number.isFinite(duration) || duration <= 0 || typeof jobId !== 'string' || !/^[\da-f-]{36}$/i.test(jobId)) {
        throw new Error('请等回放加载完成后重试');
    }
    const model = getReplayRecognitionModel();
    if (modelId !== model.id) throw new Error('语音识别模型已切换，请重试');
    const filename = cachePath(replayId, modelId);
    if (activeJob) throw new Error('正在生成另一场回放的字幕，请稍后重试');
    if (!model.ready) throw new Error(`请先下载 ${model.name} 模型`);
    if (!ffmpegConfig.isAvailable) throw new Error('找不到语音解码组件 FFmpeg');
    const controller = new AbortController();
    activeJob = { owner, jobId, controller, modelId };
    const abort = () => controller.abort();
    owner.once('destroyed', abort);
    const temporary = filename + '.part';
    let lastProgress = -1;
    try {
        const text = await recognizeReplay(url.href, duration, model, controller.signal, progress => {
            if (progress !== lastProgress && !controller.signal.aborted) onProgress({ jobId, progress });
            lastProgress = progress;
        });
        controller.signal.throwIfAborted();
        const incomingBytes = Buffer.byteLength(text);
        if (incomingBytes <= CACHE_MAX_BYTES) {
            const directory = path.dirname(filename);
            await prepareSubtitleCache(directory);
            await fs.mkdir(directory, { recursive: true });
            await fs.writeFile(temporary, text, { signal: controller.signal });
            controller.signal.throwIfAborted();
            const fits = await trimSubtitleCache(directory, { replacing: path.basename(filename), incomingBytes });
            controller.signal.throwIfAborted();
            if (fits) await fs.rename(temporary, filename);
        }
        return { text };
    } catch (error) {
        if (controller.signal.aborted) return { cancelled: true };
        throw error;
    } finally {
        owner.off('destroyed', abort);
        await fs.rm(temporary, { force: true }).catch(error => console.warn('[replay-subtitles]', error.code));
        activeJob = null;
    }
}

function cancelReplaySubtitles(owner, jobId) {
    if (activeJob?.owner === owner && activeJob.jobId === jobId) activeJob.controller.abort();
}

function isReplayModelInUse(modelId) {
    return activeJob != null && activeJob.modelId === modelId;
}

module.exports = { getReplaySubtitleState, generateReplaySubtitles, cancelReplaySubtitles, isReplayModelInUse };
