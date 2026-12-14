const { app, BrowserWindow, ipcMain, net, shell } = require('electron');
const { handleDesktop, onDesktop, onDesktopSync } = require('./desktop-sender');
const { isTrustedDesktopSender } = require('../room-window');
const systemService = require('../services/system-service');
const { saveExportJsonl } = require('../services/message-index-client');
const settingsService = require('../services/settings-service');
const { clearDesktopBackground, getDesktopBackgroundUrl, saveDesktopBackground } = require('../services/desktop-background-service');
const { appendLiveChatDiagnostics } = require('../services/live-chat-diagnostics-service');
const { createSharedMemberDirectory } = require('../services/member-data-service');
const { checkForUpdates, createUpdateDownloader } = require('../services/app-update-service');
const { createUpdateInstaller } = require('../services/app-update-installer');
const { getMainWindow } = require('../window');
function registerSystemIpc() {
    const broadcast = (channel, data, excluded = null) => {
        for (const { webContents } of BrowserWindow.getAllWindows()) {
            if (webContents !== excluded && isTrustedDesktopSender(webContents)) webContents.send(channel, data);
        }
    };
    const memberDirectory = createSharedMemberDirectory({
        fetch: (url, options) => net.fetch(url, options),
        publish: payload => broadcast('member-directory-updated', payload)
    });
    handleDesktop(ipcMain, 'load-member-directory', async (_event, options) => {
        const data = await memberDirectory.load(options?.force === true);
        if (options?.background !== true) return data;
    });
    const installer = createUpdateInstaller({ app, shell });
    const updater = createUpdateDownloader({
        getLatest: () => checkForUpdates(app.getVersion()),
        directory: () => app.getPath('downloads'),
        onProgress: progress => {
            const window = getMainWindow();
            if (window && !window.isDestroyed()) window.webContents.send('app-update-download-progress', progress);
        }
    });
    onDesktopSync(ipcMain, 'settings-sync', (event, payload) => {
        if (['list-pocket-accounts', 'remember-pocket-account', 'get-pocket-account', 'activate-pocket-account', 'forget-pocket-account'].includes(payload?.action)
            && event.sender !== getMainWindow()?.webContents) {
            throw new Error('请从主窗口的账号页操作');
        }
        if (payload?.action === 'background-get') return getDesktopBackgroundUrl();
        if (payload?.action === 'background-save' || payload?.action === 'background-clear') {
            const url = payload.action === 'background-save'
                ? saveDesktopBackground(payload.payload?.dataUrl)
                : clearDesktopBackground();
            broadcast('desktop-background-changed', url, event.sender);
            return url;
        }
        const result = settingsService.handleSyncRequest(payload);
        if (payload?.action === 'set' && payload.payload?.key === 'theme' && (result === 'dark' || result === 'light')) {
            broadcast('desktop-theme-changed', result, event.sender);
        }
        return result;
    });
    onDesktop(ipcMain, 'append-live-chat-diagnostics', (_event, payload) => appendLiveChatDiagnostics(payload));
    handleDesktop(ipcMain, 'save-export-jsonl', (_event, payload) => saveExportJsonl(payload));
    handleDesktop(ipcMain, 'save-media-download', (_event, payload) => systemService.saveMediaDownload(payload));
    handleDesktop(ipcMain, 'begin-media-download', (event, payload) => systemService.beginMediaDownload(event.sender, payload));
    handleDesktop(ipcMain, 'append-media-download', (event, payload) => systemService.appendMediaDownload(event.sender, payload));
    handleDesktop(ipcMain, 'finish-media-download', (event, payload) => systemService.finishMediaDownload(event.sender, payload));
    handleDesktop(ipcMain, 'abort-media-download', (event, payload) => systemService.abortMediaDownload(event.sender, payload));
    handleDesktop(ipcMain, 'dialog-open-directory', () => systemService.openDirectoryDialog(getMainWindow()));
    handleDesktop(ipcMain, 'get-default-download-path', () => app.getPath('downloads'));
    handleDesktop(ipcMain, 'check-app-updates', async () => ({ ...await checkForUpdates(app.getVersion()), installFailed: await installer.hadLastFailure() }));
    handleDesktop(ipcMain, 'download-app-update', () => updater.download());
    handleDesktop(ipcMain, 'open-app-update-installer', () => installer.install(updater.getDownloadedInfo()));
    handleDesktop(ipcMain, 'open-message-data-folder', () => systemService.openMessageDataFolder());
    handleDesktop(ipcMain, 'open-download-location', (_event, payload) => systemService.openDownloadLocation(payload));
    handleDesktop(ipcMain, 'fetch-remote-image-data-url', (event, payload) => systemService.fetchRemoteImageDataUrl(payload));
    handleDesktop(ipcMain, 'cache-image-thumbnail', (event, payload) => systemService.createCachedImageThumbnail(payload));
    handleDesktop(ipcMain, 'show-system-notification', (event, payload) => systemService.showSystemNotification(payload, getMainWindow()));
    handleDesktop(ipcMain, 'check-ip-info', () => systemService.checkIpInfo());
    handleDesktop(ipcMain, 'check-ip-domestic', () => systemService.checkIpDomestic());
    handleDesktop(ipcMain, 'check-ip-foreign', () => systemService.checkIpForeign());
    handleDesktop(ipcMain, 'check-ip-google', () => systemService.checkIpGoogle());
    handleDesktop(ipcMain, 'open-external-player', (event, payload) => systemService.openExternalPlayer(payload));
}

module.exports = {
    registerSystemIpc
};
