const { ipcMain, BrowserWindow } = require('electron');
const { handleDesktop, onDesktop } = require('./desktop-sender');
const { isTrustedDesktopSender } = require('../room-window');
const mediaService = require('../services/media-service');
const roomVoiceTranscription = require('../services/room-voice-transcription-service');
const replaySubtitles = require('../services/replay-subtitle-service');

function publishRoomVoiceRecognitionState(state) {
    for (const { webContents } of BrowserWindow.getAllWindows()) {
        if (isTrustedDesktopSender(webContents)) webContents.send('room-voice-recognition-state', state);
    }
}

function registerMediaIpc() {
    const observedProxyOwners = new WeakSet();
    const proxyOwner = event => {
        const sender = event.sender;
        if (!observedProxyOwners.has(sender)) {
            observedProxyOwners.add(sender);
            sender.once('destroyed', () => mediaService.stopLiveProxy(sender.id));
        }
        return sender.id;
    };
    const observedCompatOwners = new WeakSet();
    const compatVodOwner = event => {
        const sender = event.sender;
        if (!observedCompatOwners.has(sender)) {
            observedCompatOwners.add(sender);
            sender.once('destroyed', () => mediaService.releaseCompatVodOwner(sender.id));
        }
        return sender.id;
    };
    onDesktop(ipcMain, 'start-record', (event, payload) => mediaService.startRecord(event, payload));
    onDesktop(ipcMain, 'stop-record', (event, payload) => mediaService.stopRecord(event, payload));
    onDesktop(ipcMain, 'finalize-live-record-session', (event, payload) => mediaService.finalizeLiveRecordSession(event, payload));
    onDesktop(ipcMain, 'cancel-download', (event, payload) => mediaService.cancelDownload(event, payload));
    onDesktop(ipcMain, 'clip-vod', (event, payload) => mediaService.clipVod(event, payload));
    onDesktop(ipcMain, 'download-vod', (event, payload) => mediaService.downloadVod(event, payload));
    onDesktop(ipcMain, 'download-danmu', (event, payload) => mediaService.downloadDanmu(event, payload));

    handleDesktop(ipcMain, 'start-live-proxy', (event, remoteUrl) => mediaService.startLiveProxy(remoteUrl, proxyOwner(event)));
    handleDesktop(ipcMain, 'stop-live-proxy', event => mediaService.stopLiveProxy(event.sender.id));
    handleDesktop(ipcMain, 'start-radio-proxy', (event, remoteUrl) => mediaService.startRadioProxy(remoteUrl, proxyOwner(event)));
    handleDesktop(ipcMain, 'prepare-compat-vod', (event, remoteUrl) => mediaService.prepareCompatVod(remoteUrl, compatVodOwner(event)));
    handleDesktop(ipcMain, 'release-compat-vod', (event, fileUrl) => mediaService.releaseCompatVod(compatVodOwner(event), fileUrl));
    handleDesktop(ipcMain, 'save-room-radio-recording', (event, payload) => mediaService.saveRoomRadioRecording(payload));
    handleDesktop(ipcMain, 'start-room-radio-recording', (event, payload) => mediaService.startRoomRadioRecording(payload));
    handleDesktop(ipcMain, 'append-room-radio-recording-chunk', (event, payload) => mediaService.appendRoomRadioRecordingChunk(payload));
    handleDesktop(ipcMain, 'finish-room-radio-recording', (event, payload) => mediaService.finishRoomRadioRecording(payload));
    handleDesktop(ipcMain, 'abort-room-radio-recording', (event, payload) => mediaService.abortRoomRadioRecording(payload));
    handleDesktop(ipcMain, 'get-room-voice-recognition-state', () => roomVoiceTranscription.getRoomVoiceRecognitionState());
    handleDesktop(ipcMain, 'set-room-voice-recognition-enabled', (event, enabled) => {
        const state = roomVoiceTranscription.setRoomVoiceRecognitionEnabled(enabled);
        publishRoomVoiceRecognitionState(state);
        return state;
    });
    handleDesktop(ipcMain, 'set-room-voice-recognition-model', (event, modelId) => {
        const state = roomVoiceTranscription.setRoomVoiceRecognitionModel(modelId);
        publishRoomVoiceRecognitionState(state);
        return state;
    });
    handleDesktop(ipcMain, 'download-room-voice-model', (event, modelId) => roomVoiceTranscription.downloadRoomVoiceModel(publishRoomVoiceRecognitionState, modelId));
    handleDesktop(ipcMain, 'delete-room-voice-model', async (_event, modelId) => {
        if (replaySubtitles.isReplayModelInUse(modelId)) return { error: '该模型正在生成字幕，请稍后再试' };
        try {
            return await roomVoiceTranscription.deleteRoomVoiceModel(publishRoomVoiceRecognitionState, modelId);
        } catch (error) {
            return { error: error.message };
        }
    });
    handleDesktop(ipcMain, 'get-room-voice-transcript', (event, payload) => roomVoiceTranscription.getRoomVoiceTranscript(payload?.url, payload?.modelId));
    handleDesktop(ipcMain, 'get-replay-subtitle-state', (_event, id) => replaySubtitles.getReplaySubtitleState(id));
    handleDesktop(ipcMain, 'generate-replay-subtitles', async ({ sender }, payload) => {
        try {
            return await replaySubtitles.generateReplaySubtitles(payload, sender, progress => {
                if (!sender.isDestroyed()) sender.send('replay-subtitle-progress', progress);
            });
        } catch (error) {
            return { error: error.message };
        }
    });
    handleDesktop(ipcMain, 'cancel-replay-subtitles', ({ sender }, jobId) => replaySubtitles.cancelReplaySubtitles(sender, jobId));
    handleDesktop(ipcMain, 'transcribe-room-voice', async (event, payload) => {
        try {
            return { text: await roomVoiceTranscription.transcribeRoomVoice(payload?.url, payload?.bytes, payload?.modelId) };
        } catch (error) {
            return { error: error.message };
        }
    });
}

module.exports = {
    registerMediaIpc
};
