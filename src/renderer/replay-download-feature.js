(function () {
    const statusDots = window.desktop?.platform === 'web' ? '...' : '';
    window.YayaRendererFeatures = window.YayaRendererFeatures || {};

    window.YayaRendererFeatures.createReplayDownloadFeature = function createReplayDownloadFeature(deps) {
        const {
            fetchPocketAPI,
            getCurrentMode,
            getDownloadStatus,
            getFilteredVODList,
            getMemberIdFromQuery,
            getPlayLiveStream,
            getPreferredExternalPlayerName,
            getVodState,
            ipcRenderer,
            openExternal,
            openMediaInExternalPlayer,
            renderVODListUI,
            setDownloadStatus,
            deleteDownloadStatus,
            showToast,
            switchView,
            fetchVODPageInternal
        } = deps;
        const pendingDanmuDownloads = new Map();
        const pendingVodDownloads = new Set();
        const currentVodTasks = new Map();
        let danmuRequestId = 0;

        function readStringSetting(key, fallbackValue = '') {
            if (typeof window.readStoredStringSetting === 'function') {
                return window.readStoredStringSetting(key, fallbackValue);
            }
            const legacyValue = localStorage.getItem(key);
            return legacyValue === null ? fallbackValue : String(legacyValue);
        }

        async function fetchDanmuNative(url) {
            let requestUrl = url;
            if (window.desktop?.platform === 'web') {
                const apiUrl = window.yayaWebApiUrl ? window.yayaWebApiUrl('/api/text-proxy') : '/api/text-proxy';
                requestUrl = `${apiUrl}?url=${encodeURIComponent(url)}`;
            } else if (new URL(url).protocol !== 'https:') {
                throw new Error('弹幕文件地址无效');
            }

            const response = await fetch(requestUrl, { credentials: 'same-origin' });
            if (!response.ok) throw new Error(`弹幕文件读取失败: ${response.status}`);
            return response.text();
        }

        function getStreamUrlFromLiveResponse(content, source = 'pocket') {
            if (!content) return '';
            if (source === 'meet48') {
                if (content.playStreamPath) return content.playStreamPath;
                if (content.streamPath) return content.streamPath;
                if (Array.isArray(content.playStreams)) {
                    const stream = content.playStreams.find(item => item && item.streamPath) || content.playStreams[0];
                    return stream?.streamPath || '';
                }
                return '';
            }
            return content.playStreamPath || '';
        }

        function isMobileWebDevice() {
            return window.desktop?.platform === 'web'
                && document.documentElement.classList.contains('web-mobile-device');
        }

        async function directToPotPlayer(e, liveId, source = 'pocket') {
            if (isMobileWebDevice()) return false;
            if (e && typeof e.stopPropagation === 'function') e.stopPropagation();
            const targetEl = (e && (e.currentTarget || e.target)) || null;
            if (targetEl) targetEl.style.cursor = 'wait';

            const titleEl = document.getElementById('live-view-title') || document.getElementById('live-modal-title');
            const originalTitle = titleEl ? titleEl.textContent : '';
            const normalizedSource = source === 'meet48' || source === 'meet-live' || source === 'meet-vod'
                ? 'meet48'
                : 'pocket';
            const isWeb = window.desktop && window.desktop.platform === 'web';
            let pendingWebWindow = null;

            if (titleEl) titleEl.textContent = window.YayaRendererUtils.t(`⌛ 正在解析外部播放器地址${statusDots}`);
            if (isWeb) {
                pendingWebWindow = window.open('', '_blank');
                if (pendingWebWindow) {
                    pendingWebWindow.document.title = window.YayaRendererUtils.t('正在解析播放地址');
                    pendingWebWindow.document.body.innerHTML = '<div style="font:16px system-ui,sans-serif;padding:24px;">正在解析播放地址...</div>';
                }
            }

            try {
                const res = normalizedSource === 'meet48'
                    ? await ipcRenderer.invoke('fetch-meet48-live-one', { liveId })
                    : await fetchPocketAPI('/live/api/v1/live/getLiveOne', JSON.stringify({ liveId }));
                const streamUrl = getStreamUrlFromLiveResponse(res?.content, normalizedSource);
                if (res && (res.status === 200 || res.success) && streamUrl) {
                    if (titleEl) titleEl.textContent = window.YayaRendererUtils.t(`正在唤起 ${getPreferredExternalPlayerName()}${statusDots}`);
                    let opened = false;
                    if (pendingWebWindow) {
                        pendingWebWindow.location.href = streamUrl;
                        opened = true;
                    } else {
                        opened = await openMediaInExternalPlayer(streamUrl, { silent: true });
                    }
                    if (!opened) {
                        const message = `无法唤起 ${getPreferredExternalPlayerName()}`;
                        if (titleEl) titleEl.textContent = `${message}`;
                        showToast(message);
                    }
                } else {
                    const message = res?.msg || '无法获取流地址，可能已失效或登录态不可用';
                    if (pendingWebWindow) pendingWebWindow.close();
                    if (titleEl) titleEl.textContent = `${message}`;
                    showToast(message);
                }
            } catch (err) {
                if (pendingWebWindow) pendingWebWindow.close();
                if (titleEl) titleEl.textContent = window.YayaRendererUtils.t('网络请求失败');
                showToast(`网络请求失败: ${err.message || err}`);
            } finally {
                if (targetEl) targetEl.style.cursor = 'pointer';
                if (titleEl) {
                    setTimeout(() => {
                        if (document.body.contains(titleEl)) {
                            titleEl.textContent = window.YayaRendererUtils.t(originalTitle || (getCurrentMode() === 'live' ? '正在直播' : '录播回放'));
                        }
                    }, 2000);
                }
            }
        }

        function openInBrowser(url) {
            try {
                openExternal(url);
            } catch (e) {
                window.open(url, '_blank');
            }
        }

        function playArchiveFromMessage(liveId, nickname, timeStr, title) {
            switchView('media', 'vod');

            let ts = new Date(timeStr).getTime();
            if (Number.isNaN(ts)) ts = 0;

            const temp = {
                liveId,
                userInfo: {
                    nickname
                },
                title: title || '直播回放',
                startTime: ts,
                ctime: ts,
                liveType: 1
            };

            setTimeout(() => {
                const playLiveStream = getPlayLiveStream();
                if (typeof playLiveStream === 'function') {
                    playLiveStream(temp, 'vod');
                }
            }, 300);
        }

        async function matchReplayByTime(memberName, timeStr) {
            switchView('media', 'vod');

            const filterInput = document.getElementById('vod-member-filter');
            if (filterInput) {
                filterInput.value = getMemberIdFromQuery(memberName) || memberName;
            }

            const vodState = getVodState();
            if (vodState) {
                vodState.currentPage = 1;
            }

            const loadingDiv = document.getElementById('vod-loading');
            if (loadingDiv) loadingDiv.style.display = 'block';

            if (vodState) {
                vodState.list = [];
                vodState.nextPageTokens[vodState.currentGroup] = 0;
                vodState.hasMore = true;
                vodState.searchPageToken = 0;
                vodState.isSearchActive = true;
            }

            const targetTime = new Date(timeStr).getTime();
            if (Number.isNaN(targetTime)) {
                showToast('消息时间格式无法解析。');
                if (loadingDiv) loadingDiv.style.display = 'none';
                return;
            }

            let found = false;
            let pageCount = 0;

            while (vodState && vodState.hasMore && !found && vodState.isSearchActive) {
                pageCount += 1;
                if (loadingDiv) {
                    loadingDiv.innerHTML = `🔍 正在深度搜索第 ${pageCount} 页 请耐心等待<br><span style="font-size:12px;color:#999">目标: ${timeStr}</span>`;
                }

                await fetchVODPageInternal();
                const currentList = getFilteredVODList();

                let bestMatch = null;
                let minDiff = Infinity;
                let oldest = Infinity;

                for (const item of currentList) {
                    const vodTime = parseInt(item.startTime || item.ctime, 10);
                    if (!vodTime) continue;

                    if (vodTime < oldest) oldest = vodTime;
                    const diff = Math.abs(vodTime - targetTime);
                    if (diff < 300000 && diff < minDiff) {
                        minDiff = diff;
                        bestMatch = item;
                    }
                }

                if (bestMatch) {
                    const playLiveStream = getPlayLiveStream();
                    if (typeof playLiveStream === 'function') {
                        playLiveStream(bestMatch, 'vod');
                    }
                    found = true;
                    if (loadingDiv) loadingDiv.style.display = 'none';
                    break;
                }

                if (oldest < targetTime - 86400000 && oldest !== Infinity) break;
                await new Promise(resolve => setTimeout(resolve, 100));
            }

            if (!found && vodState && vodState.isSearchActive) {
                if (loadingDiv) loadingDiv.innerText = window.YayaRendererUtils.t(`未找到匹配回放 (已搜索 ${pageCount} 页)`);
                renderVODListUI();
            }

            if (vodState) {
                vodState.isSearchActive = false;
            }
        }

        async function handleDownloadDanmu(event, item) {
            event.stopPropagation();
            const btn = event.currentTarget;
            const originalText = btn.textContent;

            if (btn.disabled) return;

            btn.textContent = window.YayaRendererUtils.t(`获取中${statusDots}`);
            btn.disabled = true;

            const nickname = item.userInfo ? item.userInfo.nickname : (item.nickname || '未知成员');

            let timeStr = '00000000_00.00.00';
            const rawTime = item.startTime || item.ctime;
            if (rawTime) {
                const d = new Date(Number(rawTime));
                const pad = (n) => String(n).padStart(2, '0');
                const datePart = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}`;
                const timePart = `${pad(d.getHours())}.${pad(d.getMinutes())}.${pad(d.getSeconds())}`;
                timeStr = `${datePart}_${timePart}`;
            }

            const fileName = `【${nickname}】${timeStr}.lrc`;
            const customSavePath = readStringSetting('yaya_path_danmu', '');
            const requestId = ++danmuRequestId;

            try {
                const res = await fetchPocketAPI('/live/api/v1/live/getLiveOne', JSON.stringify({
                    liveId: item.liveId
                }));

                if (res.status === 200 && res.content && res.content.msgFilePath) {
                    let danmuUrl = res.content.msgFilePath;
                    if (danmuUrl.startsWith('http://')) {
                        danmuUrl = danmuUrl.replace('http://', 'https://');
                    }

                    btn.textContent = window.YayaRendererUtils.t(`下载中${statusDots}`);
                    pendingDanmuDownloads.set(requestId, { btn, originalText });
                    ipcRenderer.send('download-danmu', {
                        requestId,
                        url: danmuUrl,
                        fileName,
                        savePath: customSavePath
                    });
                } else {
                    showToast('该录播没有弹幕文件 (可能已过期或未生成)');
                    btn.textContent = originalText;
                    btn.disabled = false;
                }
            } catch (e) {
                pendingDanmuDownloads.delete(requestId);
                console.error(e);
                showToast('获取弹幕地址失败');
                btn.textContent = originalText;
                btn.disabled = false;
            }
        }

        const DOWNLOAD_HISTORY_STORAGE_KEY = 'yaya_download_history_v1';
        const DOWNLOAD_HISTORY_MAX_ITEMS = 100;
        let activeDownloadsTab = 'active';
        let activeHistoryFilter = 'all';
        let downloadHistoryItems = [];

        function getHistoryEntryCategory(entry) {
            const type = String(entry?.taskType || '').trim();
            const meta = String(entry?.meta || '');
            if (type === 'live-clip' || meta.startsWith('直播切片')) return 'live-clip';
            if (type === 'live-record' || meta.startsWith('直播录制')) return 'live-record';
            if (type === 'clip' || meta.startsWith('回放切片') || meta.startsWith('视频切片')) return 'clip';
            return 'vod';
        }

        function getDownloadCategoryLabel(category) {
            const labels = {
                vod: '回放下载',
                clip: '回放切片',
                'live-record': '直播录制',
                'live-clip': '直播切片'
            };
            return labels[category] || '回放下载';
        }

        function cleanDownloadMetaText(meta) {
            return String(meta || '').replace(/^(?:回放下载|回放切片|视频切片|直播录制|直播切片)\s*(?:·\s*)?/, '').trim();
        }

        function escapeDownloadHtml(value) {
            return String(value ?? '')
                .replace(/&/g, '&amp;')
                .replace(/</g, '&lt;')
                .replace(/>/g, '&gt;')
                .replace(/"/g, '&quot;')
                .replace(/'/g, '&#39;');
        }

        function formatDownloadBytes(bytes) {
            const size = Number(bytes) || 0;
            if (size <= 0) return '';
            if (size >= 1024 * 1024 * 1024) return `${(size / (1024 * 1024 * 1024)).toFixed(2)} GB`;
            if (size >= 1024 * 1024) return `${(size / (1024 * 1024)).toFixed(1)} MB`;
            if (size >= 1024) return `${(size / 1024).toFixed(0)} KB`;
            return `${Math.round(size)} B`;
        }

        function formatDownloadSpeed(bps) {
            const speed = Number(bps) || 0;
            if (speed <= 0) return '';
            if (speed >= 1024 * 1024) return `${(speed / (1024 * 1024)).toFixed(1)} MB/s`;
            if (speed >= 1024) return `${(speed / 1024).toFixed(0)} KB/s`;
            return `${Math.round(speed)} B/s`;
        }

        function formatDownloadClock(totalSeconds) {
            const secs = Math.max(0, Math.floor(Number(totalSeconds) || 0));
            const h = Math.floor(secs / 3600);
            const m = Math.floor((secs % 3600) / 60);
            const s = secs % 60;
            const pad = (n) => String(n).padStart(2, '0');
            return h > 0 ? `${pad(h)}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
        }

        function formatHistoryTimestamp(ts) {
            const d = new Date(Number(ts) || Date.now());
            const pad = (n) => String(n).padStart(2, '0');
            return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
        }

        function loadDownloadHistory() {
            try {
                const raw = localStorage.getItem(DOWNLOAD_HISTORY_STORAGE_KEY);
                const parsed = raw ? JSON.parse(raw) : [];
                downloadHistoryItems = Array.isArray(parsed) ? parsed.slice(0, DOWNLOAD_HISTORY_MAX_ITEMS) : [];
            } catch (_) {
                downloadHistoryItems = [];
            }
        }

        function saveDownloadHistory() {
            try {
                localStorage.setItem(DOWNLOAD_HISTORY_STORAGE_KEY, JSON.stringify(downloadHistoryItems.slice(0, DOWNLOAD_HISTORY_MAX_ITEMS)));
            } catch (_) {}
        }

        function getActiveDownloadItems() {
            const downloadList = document.getElementById('downloadList');
            if (!downloadList) return [];
            return Array.from(downloadList.children).filter(el => el.classList?.contains('download-item'));
        }

        function ensureActiveDownloadEmptyState() {
            const downloadList = document.getElementById('downloadList');
            if (!downloadList) return;
            const items = getActiveDownloadItems();
            const existingEmpty = downloadList.querySelector('.downloads-empty-state');
            if (items.length === 0) {
                if (!existingEmpty) {
                    downloadList.innerHTML = '<div class="downloads-empty-state">暂无正在下载的任务</div>';
                }
            } else {
                Array.from(downloadList.children).forEach((el) => {
                    if (!el.classList?.contains('download-item')) el.remove();
                });
            }
        }

        function updateDownloadBadge(taskEl, label, variant) {
            if (!taskEl) return;
            const badge = taskEl.querySelector('.download-status-badge');
            if (!badge) return;
            badge.textContent = label;
            badge.className = `download-status-badge${variant ? ` is-${variant}` : ''}`;
        }

        function syncDownloadManagerUi() {
            ensureActiveDownloadEmptyState();
            const activeCountEl = document.getElementById('downloads-active-count');
            const historyCountEl = document.getElementById('downloads-history-count');
            const clearBtn = document.getElementById('btn-clear-download-history');
            const filtersEl = document.getElementById('downloads-history-filters');
            const activeCount = getActiveDownloadItems().length;
            const historyCount = downloadHistoryItems.length;
            const isHistory = activeDownloadsTab === 'history';
            if (activeCountEl) activeCountEl.textContent = String(activeCount);
            if (historyCountEl) historyCountEl.textContent = String(historyCount);
            if (filtersEl) filtersEl.style.display = isHistory ? 'inline-flex' : 'none';
            if (clearBtn) {
                clearBtn.style.display = isHistory ? '' : 'none';
                clearBtn.disabled = historyCount === 0;
            }
        }

        function setDownloadsTab(tab) {
            activeDownloadsTab = tab === 'history' ? 'history' : 'active';
            const activeTabBtn = document.getElementById('downloads-tab-active');
            const historyTabBtn = document.getElementById('downloads-tab-history');
            const panelHost = document.getElementById('downloads-panel-host');
            const historyList = document.getElementById('downloadHistoryList');
            const isHistory = activeDownloadsTab === 'history';
            if (activeTabBtn) {
                activeTabBtn.classList.toggle('active', !isHistory);
                activeTabBtn.setAttribute('aria-selected', String(!isHistory));
            }
            if (historyTabBtn) {
                historyTabBtn.classList.toggle('active', isHistory);
                historyTabBtn.setAttribute('aria-selected', String(isHistory));
            }
            if (panelHost) panelHost.style.display = isHistory ? 'none' : '';
            if (historyList) historyList.style.display = isHistory ? 'flex' : 'none';
            if (isHistory) renderDownloadHistory();
            syncDownloadManagerUi();
        }

        function renderDownloadHistory() {
            const historyList = document.getElementById('downloadHistoryList');
            if (!historyList) return;
            const visibleItems = activeHistoryFilter === 'all'
                ? downloadHistoryItems
                : downloadHistoryItems.filter(entry => getHistoryEntryCategory(entry) === activeHistoryFilter);
            if (!visibleItems.length) {
                const emptyMsg = downloadHistoryItems.length ? '该分类暂无历史下载记录' : '暂无历史下载记录';
                historyList.innerHTML = `<div class="downloads-empty-state">${emptyMsg}</div>`;
                syncDownloadManagerUi();
                return;
            }
            historyList.innerHTML = visibleItems.map((entry) => {
                const statusMap = {
                    success: { label: '已完成', cls: 'success' },
                    error: { label: '已失败', cls: 'error' },
                    canceled: { label: '已取消', cls: 'canceled' }
                };
                const st = statusMap[entry.status] || statusMap.success;
                const category = getHistoryEntryCategory(entry);
                const typeLabel = getDownloadCategoryLabel(category);
                const sizeText = formatDownloadBytes(entry.fileSize);
                const finishedText = formatHistoryTimestamp(entry.finishedAt);
                const rightMeta = [sizeText, finishedText].filter(Boolean).join(' · ');
                const subMeta = cleanDownloadMetaText(entry.meta);
                const openBtn = entry.status === 'success' && entry.outputPath
                    ? `<button type="button" class="download-mini-btn" data-history-action="open" data-history-id="${escapeDownloadHtml(entry.id)}">打开位置</button>`
                    : '';
                const errorLine = entry.status === 'error' && entry.msg
                    ? `<div class="download-footer-row"><span class="download-status-text" style="color: #ff5b5e;">${escapeDownloadHtml(entry.msg)}</span></div>`
                    : '';
                return `
                    <div class="download-item download-history-item" data-history-id="${escapeDownloadHtml(entry.id)}">
                        <div class="download-title-row">
                            <div class="download-title-group">
                                <div class="download-title-line" title="${escapeDownloadHtml(entry.title)}">${escapeDownloadHtml(entry.title)}</div>
                                <span class="download-type-badge">${escapeDownloadHtml(typeLabel)}</span>
                                <span class="download-status-badge is-${st.cls}">${st.label}</span>
                            </div>
                            <div class="download-card-actions">
                                ${openBtn}
                                <button type="button" class="download-mini-btn is-danger" data-history-action="delete" data-history-id="${escapeDownloadHtml(entry.id)}">清除</button>
                            </div>
                        </div>
                        <div class="download-detail-row">
                            <span class="download-meta-text">${escapeDownloadHtml(subMeta)}</span>
                            <span class="download-metrics-text">${escapeDownloadHtml(rightMeta)}</span>
                        </div>
                        ${errorLine}
                    </div>
                `;
            }).join('');
            syncDownloadManagerUi();
        }

        function recordDownloadHistoryFromElement(taskEl, { status, msg = '', outputPath = '', fileSize = 0 } = {}) {
            if (!taskEl || taskEl.dataset.historyRecorded === 'true') return;
            taskEl.dataset.historyRecorded = 'true';
            const title = taskEl.dataset.downloadTitle || taskEl.querySelector('.download-title-line')?.textContent?.trim() || '未命名任务';
            const meta = taskEl.dataset.downloadMeta || taskEl.querySelector('.download-meta-text')?.textContent?.trim() || '';
            const taskType = taskEl.dataset.taskType || 'vod';
            const entry = {
                id: `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
                taskId: taskEl.id || '',
                title,
                meta,
                taskType,
                status: status || 'success',
                msg: String(msg || ''),
                outputPath: String(outputPath || ''),
                fileSize: Number(fileSize) || 0,
                finishedAt: Date.now()
            };
            downloadHistoryItems.unshift(entry);
            if (downloadHistoryItems.length > DOWNLOAD_HISTORY_MAX_ITEMS) {
                downloadHistoryItems.length = DOWNLOAD_HISTORY_MAX_ITEMS;
            }
            saveDownloadHistory();
            renderDownloadHistory();
        }

        function bindDownloadManagerControls() {
            if (window.__yayaDownloadManagerBound) return;
            window.__yayaDownloadManagerBound = true;
            loadDownloadHistory();
            renderDownloadHistory();

            document.getElementById('downloads-tab-active')?.addEventListener('click', () => setDownloadsTab('active'));
            document.getElementById('downloads-tab-history')?.addEventListener('click', () => setDownloadsTab('history'));
            document.getElementById('downloads-history-filters')?.addEventListener('click', (event) => {
                const btn = event.target.closest('[data-history-filter]');
                if (!btn) return;
                const nextFilter = btn.dataset.historyFilter || 'all';
                if (nextFilter === activeHistoryFilter) return;
                activeHistoryFilter = nextFilter;
                document.querySelectorAll('#downloads-history-filters [data-history-filter]').forEach((el) => {
                    el.classList.toggle('active', el.dataset.historyFilter === activeHistoryFilter);
                });
                renderDownloadHistory();
            });
            document.getElementById('btn-clear-download-history')?.addEventListener('click', () => {
                if (!downloadHistoryItems.length) return;
                downloadHistoryItems = [];
                saveDownloadHistory();
                renderDownloadHistory();
                showToast('已清空历史下载记录');
            });
            document.getElementById('downloadHistoryList')?.addEventListener('click', async (event) => {
                const btn = event.target.closest('[data-history-action]');
                if (!btn) return;
                const action = btn.dataset.historyAction;
                const id = btn.dataset.historyId;
                const index = downloadHistoryItems.findIndex(item => item.id === id);
                if (index < 0) return;
                if (action === 'delete') {
                    downloadHistoryItems.splice(index, 1);
                    saveDownloadHistory();
                    renderDownloadHistory();
                } else if (action === 'open') {
                    const item = downloadHistoryItems[index];
                    try {
                        const res = await ipcRenderer.invoke('open-download-location', {
                            filePath: item.outputPath,
                            savePath: readStringSetting('yaya_path_video', '')
                        });
                        if (res && res.success === false && res.msg) showToast(res.msg);
                    } catch (_) {
                        showToast('无法打开文件位置');
                    }
                }
            });

            const downloadList = document.getElementById('downloadList');
            if (downloadList && typeof MutationObserver === 'function') {
                const observer = new MutationObserver(() => syncDownloadManagerUi());
                observer.observe(downloadList, { childList: true });
            }
            syncDownloadManagerUi();
        }

        window.YayaDownloadManager = {
            sync: syncDownloadManagerUi,
            setTab: setDownloadsTab,
            recordCanceledTask: (taskEl) => recordDownloadHistoryFromElement(taskEl, { status: 'canceled', msg: '已取消' })
        };

        function cancelPendingVodDownload(taskId, liveId) {
            if (currentVodTasks.get(liveId) === taskId) currentVodTasks.delete(liveId);
            return pendingVodDownloads.delete(taskId);
        }

        function markDownloadTaskFailed(taskEl, message) {
            if (!taskEl) return;
            taskEl.dataset.downloadFailed = 'true';
            recordDownloadHistoryFromElement(taskEl, { status: 'error', msg: message });
            taskEl.remove();
            syncDownloadManagerUi();
        }

        async function handleDownloadVOD(event, item) {
            if (event) event.stopPropagation();
            const btn = event.currentTarget;
            const liveId = item.liveId;
            const liveKey = String(liveId);

            if (getDownloadStatus(liveId) === 'downloading' || getDownloadStatus(liveId) === 'success') return;

            setDownloadStatus(liveId, 'downloading');
            btn.textContent = window.YayaRendererUtils.t('下载中');
            btn.className = `btn btn-secondary btn-downloading vod-btn-${liveId}`;
            btn.disabled = true;

            const nickname = item.userInfo ? item.userInfo.nickname : (item.nickname || '未知成员');
            const title = item.liveTitle || item.title || '无标题';

            let timeLabel = '未知时间';
            let fileTimestamp = '';
            const rawTime = item.startTime || item.ctime;
            if (rawTime) {
                const d = new Date(Number(rawTime));
                const pad = (n) => String(n).padStart(2, '0');
                timeLabel = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
                fileTimestamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_${pad(d.getHours())}.${pad(d.getMinutes())}.${pad(d.getSeconds())}`;
            }

            const taskId = `task_${window.crypto?.randomUUID?.() || `${Date.now()}_${Math.random().toString(36).slice(2)}`}`;
            currentVodTasks.set(liveKey, taskId);
            const downloadList = document.getElementById('downloadList');
            if (downloadList && downloadList.innerText.includes('暂无下载任务')) {
                downloadList.replaceChildren();
            }

            if (downloadList) {
                Array.from(downloadList.children).forEach((el) => {
                    if (!el.classList?.contains('download-item')) el.remove();
                });
                const metaText = `${nickname} · ${timeLabel}`;
                downloadList.insertAdjacentHTML(
                    'afterbegin',
                    `<div class="download-item" id="${taskId}" data-liveid="${escapeDownloadHtml(liveId)}" data-task-type="vod" data-download-title="${escapeDownloadHtml(title)}" data-download-meta="${escapeDownloadHtml(metaText)}"><div class="download-title-row"><div class="download-title-group"><div class="download-title-line" title="${escapeDownloadHtml(title)}">${escapeDownloadHtml(title)}</div><span class="download-type-badge">回放下载</span><span class="download-status-badge is-downloading">准备中</span></div><button class="btn-cancel" onclick="cancelDownloadTask('${taskId}')">取消</button></div><div class="download-detail-row"><span class="download-meta-text">${escapeDownloadHtml(metaText)}</span><b class="download-percent">0%</b></div><div class="progress-container"><div class="progress-fill"></div></div><div class="download-footer-row"><span class="download-status-text">正在请求下载地址${statusDots}</span><span class="download-metrics-text"></span></div></div>`
                );
                syncDownloadManagerUi();
            }

            pendingVodDownloads.add(taskId);
            const failAddressLookup = () => {
                if (currentVodTasks.get(liveKey) !== taskId) return;
                currentVodTasks.delete(liveKey);
                setDownloadStatus(liveId, 'error');
                const currentButton = document.querySelector(`.vod-btn-${liveId}`) || btn;
                currentButton.textContent = window.YayaRendererUtils.t('视频下载');
                currentButton.className = `btn btn-secondary vod-btn-${liveId}`;
                currentButton.disabled = false;
                const message = '无法获取下载地址';
                markDownloadTaskFailed(document.getElementById(taskId), message);
                showToast(message);
            };

            try {
                const customSavePath = readStringSetting('yaya_path_video', '');
                const res = await fetchPocketAPI('/live/api/v1/live/getLiveOne', JSON.stringify({ liveId }));
                if (currentVodTasks.get(liveKey) !== taskId) return;
                if (res?.status === 200 && res.content?.playStreamPath) {
                    const safeName = `【${nickname}】${fileTimestamp}`.replace(/[\\/:*?"<>|]/g, '_');
                    ipcRenderer.send('download-vod', {
                        url: res.content.playStreamPath,
                        fileName: safeName,
                        taskId,
                        savePath: customSavePath
                    });
                } else {
                    failAddressLookup();
                }
            } catch (_) {
                failAddressLookup();
            } finally {
                pendingVodDownloads.delete(taskId);
            }
        }

        function bindDownloadIpcEvents() {
            if (window.__yayaReplayDownloadEventsBound) return;
            window.__yayaReplayDownloadEventsBound = true;

            ipcRenderer.on('danmu-download-reply', (_event, data) => {
                const task = pendingDanmuDownloads.get(data?.requestId);
                if (!task) return;
                pendingDanmuDownloads.delete(data.requestId);
                const { btn, originalText } = task;

                if (data.success) {
                    btn.textContent = window.YayaRendererUtils.t('已保存');
                    btn.classList.remove('btn-secondary');
                    btn.classList.add('btn-primary');

                    setTimeout(() => {
                        btn.textContent = originalText;
                        btn.classList.add('btn-secondary');
                        btn.classList.remove('btn-primary');
                        btn.disabled = false;
                    }, 3000);
                } else {
                    showToast(`下载失败: ${data.msg}`);
                    btn.textContent = originalText;
                    btn.disabled = false;
                }
            });

            ipcRenderer.on('download-progress', (event, data) => {
                const taskEl = document.getElementById(data.taskId);
                if (!taskEl || taskEl.dataset.downloadCanceled === 'true') return;

                const rawPercent = Number(data.percent);
                const percent = Number.isFinite(rawPercent)
                    ? Math.max(0, Math.min(100, Math.floor(rawPercent)))
                    : 0;
                const fillEl = taskEl.querySelector('.progress-fill');
                const textEl = taskEl.querySelector('.download-percent');
                const statusTextEl = taskEl.querySelector('.download-status-text');
                const metricsEl = taskEl.querySelector('.download-metrics-text');

                if (data.phase === 'downloading') {
                    updateDownloadBadge(taskEl, '下载中', 'downloading');
                    fillEl?.classList.remove('is-processing');
                    if (metricsEl) {
                        const parts = [];
                        const speedText = formatDownloadSpeed(data.speedBps);
                        if (speedText) parts.push(speedText);
                        if (Number(data.totalSegments) > 0) {
                            parts.push(`${Number(data.completedSegments) || 0}/${Number(data.totalSegments)} 分片`);
                        }
                        const bytesText = formatDownloadBytes(data.downloadedBytes);
                        if (bytesText) parts.push(bytesText);
                        metricsEl.textContent = parts.join(' · ');
                    }
                } else if (data.phase === 'remuxing' || data.phase === 'repairing' || data.phase === 'clipping') {
                    const badgeLabel = data.phase === 'repairing'
                        ? '修复音画中'
                        : data.phase === 'clipping'
                            ? '切片中'
                            : '封装中';
                    updateDownloadBadge(taskEl, badgeLabel, 'processing');
                    fillEl?.classList.add('is-processing');
                    if (metricsEl && data.timemark) {
                        const cur = String(data.timemark).split('.')[0];
                        const total = Number(data.totalDuration) > 0 ? formatDownloadClock(data.totalDuration) : '';
                        metricsEl.textContent = total ? `${cur} / ${total}` : cur;
                    }
                }

                if (percent > 0) {
                    if (textEl) textEl.textContent = `${percent}%`;
                    if (fillEl) fillEl.style.width = `${percent}%`;
                    if (statusTextEl && data.msg) {
                        statusTextEl.textContent = data.msg;
                    } else if (statusTextEl && statusTextEl.textContent.includes('已下载时长')) {
                        statusTextEl.textContent = window.YayaRendererUtils.t(`正在下载${statusDots}`);
                    }
                } else if (data.timemark) {
                    if (fillEl) {
                        fillEl.style.width = '100%';
                        fillEl.style.opacity = '0.3';
                    }
                    if (textEl) textEl.textContent = '';
                    const cleanTime = data.timemark.split('.')[0];
                    if (statusTextEl) statusTextEl.textContent = window.YayaRendererUtils.t(`已下载时长: ${cleanTime}`);
                } else if (statusTextEl && data.msg) {
                    statusTextEl.textContent = data.msg;
                }
            });

            ipcRenderer.on('download-status', (event, data) => {
                const taskEl = document.getElementById(data.taskId);
                if (!taskEl || taskEl.dataset.downloadCanceled === 'true') return;

                const liveId = taskEl.getAttribute('data-liveid');
                if (liveId && currentVodTasks.get(liveId) !== data.taskId) return;
                const statusText = taskEl.querySelector('.download-status-text');
                const fillEl = taskEl.querySelector('.progress-fill');
                const isTerminal = data.status === 'success'
                    || data.status === 'error'
                    || data.status === 'canceled';

                if (!isTerminal) {
                    if (statusText && data.msg) {
                        statusText.textContent = data.msg;
                        statusText.style.color = '';
                    }
                    if (data.status === 'processing') {
                        const isClip = taskEl.dataset.taskType === 'clip';
                        const isRepair = String(data.msg || '').includes('修复');
                        updateDownloadBadge(taskEl, isClip ? '切片中' : isRepair ? '修复音画中' : '封装中', 'processing');
                        fillEl?.classList.add('is-processing');
                    } else if (data.status === 'downloading') {
                        updateDownloadBadge(taskEl, '下载中', 'downloading');
                        fillEl?.classList.remove('is-processing');
                    }
                    return;
                }
                if (liveId) currentVodTasks.delete(liveId);

                if (liveId && data.status === 'success') {
                    setDownloadStatus(liveId, 'success');
                } else if (liveId && (data.status === 'error' || data.status === 'canceled')) {
                    setDownloadStatus(liveId, 'error');
                }

                const listBtn = liveId ? document.querySelector(`.vod-btn-${liveId}`) : null;

                if (data.status === 'success') {
                    taskEl.dataset.downloadFinished = 'true';
                    recordDownloadHistoryFromElement(taskEl, {
                        status: 'success',
                        msg: data.msg || '下载完成',
                        outputPath: data.outputPath || '',
                        fileSize: data.fileSize || 0
                    });
                    const cancelButton = taskEl.querySelector('.btn-cancel');
                    if (cancelButton) cancelButton.disabled = true;
                    updateDownloadBadge(taskEl, '已完成', 'success');
                    if (statusText) {
                        statusText.textContent = window.YayaRendererUtils.t(data.msg || '完成');
                        statusText.style.color = '#28a745';
                    }
                    const percentEl = taskEl.querySelector('.download-percent');
                    if (fillEl) {
                        fillEl.classList.remove('is-processing');
                        fillEl.style.width = '100%';
                        fillEl.style.background = '#28a745';
                    }
                    if (percentEl) percentEl.textContent = '100%';

                    if (listBtn) {
                        listBtn.textContent = window.YayaRendererUtils.t('已完成');
                        listBtn.className = `btn btn-success vod-btn-${liveId}`;
                        listBtn.disabled = true;
                        listBtn.style.opacity = '1';
                        listBtn.blur();
                    }

                    setTimeout(() => {
                        taskEl.style.transition = 'all 0.35s ease';
                        taskEl.style.opacity = '0';
                        setTimeout(() => {
                            taskEl.remove();
                            syncDownloadManagerUi();
                        }, 350);
                    }, 900);
                } else if (data.status === 'error' || data.status === 'canceled') {
                    if (listBtn) {
                        listBtn.textContent = window.YayaRendererUtils.t('视频下载');
                        listBtn.className = `btn btn-secondary vod-btn-${liveId}`;
                        listBtn.disabled = false;
                    }

                    if (data.status === 'canceled') {
                        recordDownloadHistoryFromElement(taskEl, { status: 'canceled', msg: '已取消' });
                        taskEl.remove();
                        syncDownloadManagerUi();
                    } else {
                        markDownloadTaskFailed(taskEl, data.msg || '下载失败');
                    }

                    if (liveId) deleteDownloadStatus(liveId);
                }
            });
        }

        bindDownloadIpcEvents();
        bindDownloadManagerControls();

        return {
            directToPotPlayer,
            fetchDanmuNative,
            handleDownloadDanmu,
            handleDownloadVOD,
            cancelPendingVodDownload,
            matchReplayByTime,
            openInBrowser,
            playArchiveFromMessage
        };
    };
}());
