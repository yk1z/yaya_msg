const fs = require('fs');
const path = require('path');

function renderDesktopDocument(sharedDocument, home, navigation, version = require('../../package.json').version,
    announcement = fs.readFileSync(path.join(__dirname, '../renderer/desktop-announcement.html'), 'utf8')) {
    const appVersion = String(version).replace(/[^0-9A-Za-z.+-]/g, '');
    const allFilter = '<div class="filter-chip active" onclick="setFilter(\'all\')" id="filter-all">全部</div>';
    const favoritesFilter = '<button type="button" class="filter-chip" onclick="setFilter(\'favorites\')" id="filter-favorites" aria-pressed="false">收藏</button>';
    const liveFilter = '<div class="filter-chip" onclick="setFilter(\'live-record\')" id="filter-live-record">直播</div>';
    const messageDownloadPath = `<div class="download-path-row">
                                    <label for="path-voice">消息</label>
                                    <div class="download-path-controls">
                                        <input type="text" id="path-voice" class="input-control" placeholder="默认路径 (未设置)">
                                        <button type="button" class="btn btn-secondary" data-settings-path="path-voice">选择文件夹</button>
                                    </div>
                                </div>`;
    const homeStart = sharedDocument.indexOf('            <div id="view-home"');
    const homeEnd = sharedDocument.indexOf('            <div id="view-followed-rooms"', homeStart);
    const mainTag = '        <main class="main-content home-mode" id="mainContentArea">';
    const rendererTag = '    <script src="./src/renderer/renderer-utils.js?v=__YAYA_BUILD_VERSION__"></script>';
    const oldNavigationStart = sharedDocument.indexOf('            <div class="sidebar-group" id="sb-settings-group">');
    const oldNavigationEnd = sharedDocument.indexOf('            <div class="sidebar-group" id="sb-search"', oldNavigationStart);
    if (homeStart < 0 || homeEnd < homeStart || oldNavigationStart < 0 || oldNavigationEnd < oldNavigationStart
        || !sharedDocument.includes(mainTag) || !sharedDocument.includes(rendererTag)) {
        throw new Error('Desktop document layout anchors were not found');
    }
    const document = sharedDocument.slice(0, oldNavigationStart) + sharedDocument.slice(oldNavigationEnd, homeStart)
        + home.trim() + '\n\n' + sharedDocument.slice(homeEnd);
    return document
        .replace('<head>', `<head>\n    <meta name="yaya-app-version" content="${appVersion}">`)
        .replace(/<span>牙牙消息(?: v[\d.]+)?<\/span>/,
            '<span>牙牙消息</span><script>if (window.desktop?.isRoomWindow) document.currentScript.previousElementSibling.textContent = window.desktop.isLiveWindow ? "牙牙消息 · 直播" : "牙牙消息 · 房间";</script>')
        .replace(/^[ \t]*<script src="\.\/src\/web\/[^"\n]+"><\/script>\r?\n/gm, '')
        .replace(/^[ \t]*<link\b[^>]*\bhref="\.\/src\/web\/[^"\n]+"[^>]*>\r?\n/gm, '')
        .replace('<html ', '<html class="desktop-workspace-pending" data-desktop-shell="true" ')
        .replace('<body class="topbar-page-title-enabled">', '<body class="topbar-page-title-enabled desktop-workspace">')
        .replace('<aside class="sidebar app-sidebar-disabled home-hidden">', '<aside class="sidebar desktop-message-sidebar">')
        .replace(/(data-group-filter="([A-Z]{3})" onclick="setOfficialSiteMusicGroupFilter\('\2'\)">)\2(?:48)(?=<\/button>)/g, '$1$2')
        .replace(/(>\s*(?:软件正在|正在|准备扫描|等待)[^<>\r\n]*?)(?:\.{3}|…)(?=\s*<\/)/g, '$1')
        .replace(/(placeholder="(?:搜索内容|输入成员名字或拼音首字母搜索|在这里写下你想对成员说的话))\.{3}"/g, '$1"')
        .replace(allFilter, '')
        .replace('<div class="filter-group" id="filterGroup">', '<div class="filter-group" id="filterGroup">\n                    ' + allFilter + '\n                    ' + favoritesFilter)
        .replace(liveFilter, liveFilter + '\n                    <div class="filter-chip" onclick="setFilter(\'gift\')" id="filter-gift">礼物</div>')
        .replace(/data-settings-path="path-flip">[^<]*<\/button>\s*<\/div>\s*<\/div>/,
            flipDownloadPathEnd => flipDownloadPathEnd + '\n\n                                ' + messageDownloadPath)
        .replace(mainTag, navigation.trim() + '\n' + mainTag)
        .replace('</body>', () => `${announcement.trimEnd()}\n</body>`)
        .replace(/^[ \t]*<img id="web-background-layer"[^>]*>\r?\n/m, '')
        .replace(rendererTag, '    <link rel="stylesheet" href="./src/renderer/desktop-workspace.css?v=__YAYA_BUILD_VERSION__">\n    <link rel="stylesheet" href="./src/renderer/room-window.css?v=__YAYA_BUILD_VERSION__">\n' + rendererTag);
}

function buildDesktopShell(projectRoot = path.join(__dirname, '../..')) {
    const read = name => fs.readFileSync(path.join(projectRoot, name), 'utf8');
    const document = renderDesktopDocument(
        read('index.html'),
        read('src/renderer/desktop-home.html'),
        read('src/renderer/desktop-navigation.html'),
        JSON.parse(read('package.json')).version,
        read('src/renderer/desktop-announcement.html')
    );
    const outputPath = path.join(projectRoot, 'desktop.html');
    if (!fs.existsSync(outputPath) || fs.readFileSync(outputPath, 'utf8') !== document) {
        fs.writeFileSync(outputPath, document, 'utf8');
    }
    return outputPath;
}

module.exports = { renderDesktopDocument, buildDesktopShell };
