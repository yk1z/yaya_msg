const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { spawn } = require('node:child_process');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { app, utilityProcess } = require('electron');
const { ffmpegConfig } = require('./media-service');
const settingsService = require('./settings-service');
const { DEFAULT_MODEL_ID, models, modelsById } = require('./room-voice-models');

const SETTING_KEY = 'roomVoiceRecognitionEnabled';
const MODEL_SETTING_KEY = 'roomVoiceRecognitionModel';
const SAMPLE_RATE = 16000;
const AUDIO_BYTES_LIMIT = 12 * 1024 * 1024;
const AUDIO_SECONDS_LIMIT = 120;
const TRANSCRIPT_CLEANUP_INTERVAL_MS = 24 * 60 * 60 * 1000;
const TRANSCRIPT_MAX_BYTES = 10 * 1024 * 1024;
const TRANSCRIPT_FILENAME = /^[a-f0-9]{64}\.txt$/;
let enabled;
let selectedModel;
let modelDownload;
let deletingModelId = null;
let recognitionJob;
let transcriptWrites = Promise.resolve();
let transcriptEntries = new Map();
let nextTranscriptCleanup = 0;

function storageDir(modelId) {
    return path.join(app.getPath('userData'), 'room-voice-recognition', modelId);
}

function hasModelFile(model, file) {
    const stats = fs.statSync(path.join(storageDir(model.id), file.name), { throwIfNoEntry: false });
    return stats?.isFile() && stats.size === file.size;
}

function hasModel(model) {
    return deletingModelId !== model.id && model.files.every(file => hasModelFile(model, file));
}

function getSelectedModel() {
    selectedModel ??= modelsById.get(settingsService.getSettingValue(MODEL_SETTING_KEY).value) ?? modelsById.get(DEFAULT_MODEL_ID);
    return selectedModel;
}

function getReplayRecognitionModel() {
    const model = getSelectedModel();
    return { id: model.id, name: model.name, directory: storageDir(model.id), ready: hasModel(model) };
}

function isEnabled() {
    if (enabled === undefined) {
        const { found, value } = settingsService.getSettingValue(SETTING_KEY);
        enabled = !found || value === true;
    }
    return enabled;
}

function getRoomVoiceRecognitionState() {
    scheduleTranscriptCleanup();
    const selected = getSelectedModel();
    const downloading = modelDownload?.modelId === selected.id;
    const deleting = deletingModelId === selected.id;
    const ready = hasModel(selected);
    return {
        enabled: isEnabled(),
        modelId: selected.id,
        model: deleting ? 'deleting' : downloading ? 'downloading' : ready ? 'ready' : 'missing',
        models: models.map(({ id, name, size }) => ({ id, name, size })),
        downloadingModelId: modelDownload?.modelId ?? null,
        deletingModelId,
        progress: modelDownload?.progress ?? (ready ? 100 : 0),
        maxAudioBytes: AUDIO_BYTES_LIMIT
    };
}

function setRoomVoiceRecognitionEnabled(value) {
    enabled = settingsService.setSettingValue(SETTING_KEY, value === true);
    return getRoomVoiceRecognitionState();
}

function setRoomVoiceRecognitionModel(modelId) {
    const model = modelsById.get(modelId);
    if (!model) throw new Error('语音识别模型无效');
    settingsService.setSettingValue(MODEL_SETTING_KEY, model.id);
    selectedModel = model;
    return getRoomVoiceRecognitionState();
}

async function saveModelFile(destination, file, url, signal, onBytes) {
    const temporary = destination + '.part';
    try {
        const response = await fetch(url, { signal });
        if (!response.ok || !response.body) throw new Error('下载失败');
        const hash = createHash('sha256');
        let size = 0;
        await pipeline(
            Readable.fromWeb(response.body),
            async function* (source) {
                for await (const chunk of source) {
                    size += chunk.length;
                    if (size > file.size) throw new Error('模型文件大小有误');
                    hash.update(chunk);
                    onBytes(size);
                    yield chunk;
                }
            },
            fs.createWriteStream(temporary),
            { signal }
        );
        if (size !== file.size || hash.digest('hex') !== file.sha256) throw new Error('模型文件校验失败');
        await fsp.rename(temporary, destination);
    } finally {
        await fsp.rm(temporary, { force: true });
    }
}

async function downloadModelFile(model, file, signal, onBytes) {
    const destination = path.join(storageDir(model.id), file.name);
    await fsp.mkdir(path.dirname(destination), { recursive: true });
    for (const [index, source] of model.sources.entries()) {
        try {
            onBytes(0);
            const name = index === 0 ? file.modelScopeName ?? file.name : file.name;
            await saveModelFile(destination, file, new URL(name, source), signal, onBytes);
            return;
        } catch (error) {
            if (signal.aborted || source === model.sources.at(-1)) throw error;
        }
    }
}

function downloadRoomVoiceModel(onState, modelId = getSelectedModel().id) {
    const model = modelsById.get(modelId);
    if (!model) throw new Error('语音识别模型无效');
    if (deletingModelId === modelId) throw new Error('模型正在删除，请稍后下载');
    if (hasModel(model)) return Promise.resolve(getRoomVoiceRecognitionState());
    if (modelDownload?.modelId === modelId) return modelDownload.promise;
    if (modelDownload) throw new Error('正在下载另一个语音识别模型');
    const task = { modelId, progress: 0 };
    modelDownload = task;
    task.promise = (async () => {
        try {
            const signal = AbortSignal.timeout(60 * 60 * 1000);
            const missing = model.files.filter(file => !hasModelFile(model, file));
            let downloaded = model.size - missing.reduce((total, file) => total + file.size, 0);
            for (const file of missing) {
                await downloadModelFile(model, file, signal, bytes => {
                    const progress = Math.min(99, Math.floor((downloaded + bytes) / model.size * 100));
                    if (progress === task.progress) return;
                    task.progress = progress;
                    onState(getRoomVoiceRecognitionState());
                });
                downloaded += file.size;
            }
        } catch (error) {
            console.warn('[room-voice-model]', error.message);
            throw new Error('模型下载失败，请检查网络或磁盘空间后重试');
        } finally {
            modelDownload = null;
            onState(getRoomVoiceRecognitionState());
        }
        return getRoomVoiceRecognitionState();
    })();
    onState(getRoomVoiceRecognitionState());
    return task.promise;
}

async function deleteRoomVoiceModel(onState, modelId) {
    const model = modelsById.get(modelId);
    if (!model) throw new Error('语音识别模型无效');
    if (deletingModelId) throw new Error('正在删除模型，请稍后再试');
    if (modelDownload?.modelId === modelId) throw new Error('该模型正在下载，请稍后再试');
    if (recognitionJob?.modelId === modelId) throw new Error('该模型正在识别语音，请稍后再试');

    const realpathIfPresent = filename => fsp.realpath(filename).catch(error => {
        if (error.code === 'ENOENT') return null;
        throw error;
    });
    deletingModelId = modelId;
    try {
        onState(getRoomVoiceRecognitionState());
        const directory = await realpathIfPresent(storageDir(model.id));
        if (directory) {
            const userData = await fsp.realpath(app.getPath('userData'));
            const expected = path.join(userData, 'room-voice-recognition', model.id);
            if (path.relative(expected, directory) !== '') throw new Error('语音识别模型目录无效');
            const folders = new Set(model.files.map(file => path.dirname(file.name)));
            for (const folder of folders) {
                if (folder === '.') continue;
                const parent = path.join(expected, folder);
                const resolved = await realpathIfPresent(parent);
                if (resolved && path.relative(parent, resolved) !== '') throw new Error('语音识别模型子目录无效');
            }
            for (const file of model.files) {
                const filename = path.join(expected, file.name);
                await fsp.rm(filename, { force: true });
                await fsp.rm(filename + '.part', { force: true });
            }
        }
    } catch (error) {
        console.warn('[room-voice-model-delete]', error.code || error.message);
        throw new Error('模型删除失败，请重试');
    } finally {
        deletingModelId = null;
        onState(getRoomVoiceRecognitionState());
    }
    return getRoomVoiceRecognitionState();
}

function normalizeAudioUrl(raw) {
    if (typeof raw !== 'string' || raw.length > 4096) throw new Error('语音地址无效');
    let url;
    try {
        url = new URL(raw);
    } catch {
        throw new Error('语音地址无效');
    }
    if (!['http:', 'https:', 'blob:'].includes(url.protocol) || url.username || url.password) {
        throw new Error('语音地址无效');
    }
    url.hash = '';
    return url;
}

function transcriptDirectory() {
    return path.join(storageDir(DEFAULT_MODEL_ID), 'transcripts');
}

function transcriptPath(url, modelId) {
    const input = modelId === DEFAULT_MODEL_ID ? url.href : `${modelId}\0${url.href}`;
    const key = createHash('sha256').update(input).digest('hex');
    return path.join(transcriptDirectory(), key + '.txt');
}

function reportTranscriptError(error) {
    if (error.code !== 'ENOENT') console.warn('[room-voice-cache]', error.code);
}

async function refreshTranscriptEntries() {
    const directory = transcriptDirectory();
    const files = await fsp.readdir(directory, { withFileTypes: true }).catch(error => {
        if (error.code !== 'ENOENT') throw error;
        return [];
    });
    const entries = new Map();
    for (const file of files) {
        if (!file.isFile()) continue;
        const filename = path.join(directory, file.name);
        try {
            if (file.name.endsWith('.part') && TRANSCRIPT_FILENAME.test(file.name.slice(0, -5))) {
                await fsp.unlink(filename);
            } else if (TRANSCRIPT_FILENAME.test(file.name)) {
                const stats = await fsp.stat(filename);
                entries.set(filename, { filename, size: stats.size, time: stats.mtimeMs });
            }
        } catch (error) {
            reportTranscriptError(error);
        }
    }
    transcriptEntries = entries;
    await pruneTranscripts();
}

async function pruneTranscripts() {
    const entries = [...transcriptEntries.values()];
    let bytes = entries.reduce((total, entry) => total + entry.size, 0);
    if (bytes <= TRANSCRIPT_MAX_BYTES) return;
    entries.sort((left, right) => left.time - right.time);
    for (const entry of entries) {
        if (bytes <= TRANSCRIPT_MAX_BYTES) break;
        try {
            await fsp.rm(entry.filename, { force: true });
            transcriptEntries.delete(entry.filename);
            bytes -= entry.size;
        } catch (error) {
            reportTranscriptError(error);
        }
    }
}

function enqueueTranscriptWrite(operation) {
    transcriptWrites = transcriptWrites.then(operation).catch(reportTranscriptError);
    return transcriptWrites;
}

function scheduleTranscriptCleanup() {
    const now = Date.now();
    if (now < nextTranscriptCleanup) return;
    nextTranscriptCleanup = now + TRANSCRIPT_CLEANUP_INTERVAL_MS;
    void enqueueTranscriptWrite(refreshTranscriptEntries);
}

function saveTranscript(url, modelId, text) {
    const size = Buffer.byteLength(text);
    if (size > TRANSCRIPT_MAX_BYTES) return;
    return enqueueTranscriptWrite(async () => {
        const destination = transcriptPath(url, modelId);
        const temporary = destination + '.part';
        await fsp.mkdir(transcriptDirectory(), { recursive: true });
        try {
            await fsp.writeFile(temporary, text);
            await fsp.rename(temporary, destination);
            const { mtimeMs } = await fsp.stat(destination);
            transcriptEntries.set(destination, { filename: destination, size, time: mtimeMs });
        } finally {
            await fsp.rm(temporary, { force: true });
        }
        await pruneTranscripts();
    });
}

async function readTranscript(url, modelId) {
    scheduleTranscriptCleanup();
    try {
        const filename = transcriptPath(url, modelId);
        const stats = await fsp.stat(filename);
        if (stats.size > TRANSCRIPT_MAX_BYTES) return null;
        return await fsp.readFile(filename, 'utf8');
    } catch (error) {
        reportTranscriptError(error);
        return null;
    }
}

async function getRoomVoiceTranscript(rawUrl, modelId = getSelectedModel().id) {
    if (!isEnabled() || modelId !== getSelectedModel().id) return null;
    try {
        return await readTranscript(normalizeAudioUrl(rawUrl), modelId);
    } catch {
        return null;
    }
}

function decodeAudio(audio) {
    return new Promise((resolve, reject) => {
        const command = spawn(ffmpegConfig.path, [
            '-nostdin', '-v', 'error', '-protocol_whitelist', 'pipe', '-threads', '1', '-i', 'pipe:0',
            '-map', '0:a:0', '-ac', '1', '-ar', String(SAMPLE_RATE), '-t', String(AUDIO_SECONDS_LIMIT + 1),
            '-f', 'f32le', 'pipe:1'
        ], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'], signal: AbortSignal.timeout(15000) });
        const chunks = [];
        command.stdout.on('data', chunk => chunks.push(chunk));
        command.stdin.on('error', () => {});
        command.once('error', reject);
        command.once('close', code => {
            const bytes = Buffer.concat(chunks);
            const alignedLength = bytes.length - (bytes.length % 4);
            if (code !== 0 || alignedLength === 0) return reject(new Error('语音格式无法解码'));
            if (alignedLength > AUDIO_SECONDS_LIMIT * SAMPLE_RATE * 4) return reject(new Error('暂时只能识别两分钟以内的语音'));
            resolve(new Float32Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + alignedLength)));
        });
        command.stdin.end(audio);
    });
}

function recognizeAudio(samples, model) {
    return new Promise((resolve, reject) => {
        const worker = utilityProcess.fork(path.join(__dirname, 'room-voice-transcription-worker.js'));
        const timeout = setTimeout(() => {
            reject(new Error('语音识别超时，请重试'));
            worker.kill();
        }, model.segmentSeconds ? 180000 : 60000);
        worker.once('message', text => {
            clearTimeout(timeout);
            resolve(text);
            worker.kill();
        });
        worker.once('exit', () => {
            clearTimeout(timeout);
            reject(new Error('语音识别引擎启动或运行失败，请重试'));
        });
        worker.postMessage({ modelId: model.id, modelDir: storageDir(model.id), samples, sampleRate: SAMPLE_RATE });
    });
}

async function transcribeRoomVoice(rawUrl, audioBytes, modelId = getSelectedModel().id) {
    if (!isEnabled()) throw new Error('请先在设置中开启语音识别');
    const model = getSelectedModel();
    if (modelId !== model.id) throw new Error('语音识别模型已切换，请重试');
    const url = normalizeAudioUrl(rawUrl);
    const cached = await readTranscript(url, modelId);
    if (!isEnabled()) throw new Error('请先在设置中开启语音识别');
    if (model !== getSelectedModel()) throw new Error('语音识别模型已切换，请重试');
    if (cached !== null) return cached;
    if (recognitionJob?.url === url.href && recognitionJob.modelId === modelId) return recognitionJob.promise;
    if (recognitionJob) throw new Error('正在转换另一条语音，请稍后再试');
    if (!hasModel(model)) throw new Error('请先在设置中下载语音识别模型');
    if (!ffmpegConfig.isAvailable) throw new Error('找不到语音解码组件 FFmpeg');
    if (!(audioBytes instanceof Uint8Array) || audioBytes.byteLength === 0) throw new Error('语音文件为空或读取失败');
    if (audioBytes.byteLength > AUDIO_BYTES_LIMIT) throw new Error('语音文件过大，无法转文字');

    const promise = (async () => {
        const samples = await decodeAudio(audioBytes);
        const text = await recognizeAudio(samples, model);
        if (text) await saveTranscript(url, modelId, text);
        return text;
    })().finally(() => { recognitionJob = null; });
    recognitionJob = { url: url.href, modelId, promise };
    return promise;
}

module.exports = {
    getReplayRecognitionModel,
    getRoomVoiceRecognitionState,
    setRoomVoiceRecognitionEnabled,
    setRoomVoiceRecognitionModel,
    downloadRoomVoiceModel,
    deleteRoomVoiceModel,
    getRoomVoiceTranscript,
    transcribeRoomVoice
};
