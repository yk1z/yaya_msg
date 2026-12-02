const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { pathToFileURL } = require('node:url');
const { getStoragePaths } = require('../../common/storage-paths');
const { reportIgnoredError } = require('../../common/error-utils');
const { getSettingValue, setSettingValue, removeSettingValue } = require('./settings-service');

const BACKGROUND_SETTING = 'customBackgroundFile';
const BACKGROUND_NAME = /^custom_background(?:-[0-9a-f-]{36})?\.[a-z0-9]{1,8}$/i;
const extensions = new Map([
    ['image/jpeg', '.jpg'], ['image/jpg', '.jpg'], ['image/gif', '.gif'],
    ['image/webp', '.webp'], ['image/bmp', '.bmp'], ['image/svg+xml', '.svg']
]);

function getDesktopBackgroundUrl() {
    const fileName = getSettingValue(BACKGROUND_SETTING).value;
    if (typeof fileName !== 'string' || !BACKGROUND_NAME.test(fileName)) return '';
    const filePath = path.join(getStoragePaths().internalDataDir, fileName);
    try {
        const stat = fs.statSync(filePath, { throwIfNoEntry: false });
        return stat?.isFile() ? `${pathToFileURL(filePath).href}?v=${stat.mtimeMs}` : '';
    } catch (error) {
        reportIgnoredError(error, 'desktop-background:read');
        return '';
    }
}

function removeBackgroundFile(filePath) {
    try {
        fs.rmSync(filePath, { force: true });
    } catch (error) {
        reportIgnoredError(error, 'desktop-background:remove');
    }
}

function removeUnusedBackgroundFiles(directory, keep = '') {
    try {
        const entries = fs.readdirSync(directory, { withFileTypes: true });
        for (const entry of entries) {
            if (entry.isFile() && entry.name !== keep && BACKGROUND_NAME.test(entry.name)) {
                removeBackgroundFile(path.join(directory, entry.name));
            }
        }
    } catch (error) {
        if (error.code !== 'ENOENT') reportIgnoredError(error, 'desktop-background:cleanup');
    }
}

function saveDesktopBackground(dataUrl) {
    const match = String(dataUrl || '').match(/^data:([^;,]+)?(?:;charset=[^;,]+)?;base64,(.+)$/);
    const buffer = match && Buffer.from(match[2], 'base64');
    if (!buffer?.length) throw new Error('无效的背景图片数据');

    const extension = extensions.get(String(match[1] || '').toLowerCase()) || '.png';
    const fileName = `custom_background-${randomUUID()}${extension}`;
    const { internalDataDir } = getStoragePaths();
    const filePath = path.join(internalDataDir, fileName);
    fs.mkdirSync(internalDataDir, { recursive: true });
    try {
        fs.writeFileSync(filePath, buffer, { flag: 'wx' });
        setSettingValue(BACKGROUND_SETTING, fileName);
    } catch (error) {
        if (error.code !== 'EEXIST') removeBackgroundFile(filePath);
        throw error;
    }
    removeUnusedBackgroundFiles(internalDataDir, fileName);
    return getDesktopBackgroundUrl();
}

function clearDesktopBackground() {
    removeSettingValue(BACKGROUND_SETTING);
    removeUnusedBackgroundFiles(getStoragePaths().internalDataDir);
    return '';
}

module.exports = { clearDesktopBackground, getDesktopBackgroundUrl, saveDesktopBackground };
