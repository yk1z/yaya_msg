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

        function cancelPendingVodDownload(taskId, liveId) {
            if (currentVodTasks.get(liveId) === taskId) currentVodTasks.delete(liveId);
            return pendingVodDownloads.delete(taskId);
        }

        function markDownloadTaskFailed(taskEl, message) {
            if (!taskEl) return;
            taskEl.dataset.downloadFailed = 'true';
            const statusText = taskEl.querySelector('.download-status-text');
            if (statusText) {
                statusText.textContent = window.YayaRendererUtils.t(message);
                statusText.style.color = '#e81123';
            }
            const button = taskEl.querySelector('.btn-cancel');
            if (button) button.textContent = window.YayaRendererUtils.t('移除');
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
                for (const row of Array.from(downloadList.children)) {
                    if (row.dataset.downloadFailed === 'true' && row.dataset.liveid === String(liveId)) row.remove();
                }
                downloadList.insertAdjacentHTML('afterbegin', `<div class="download-item" id="${taskId}" data-liveid="${liveId}"><div class="download-title-row"><div class="download-title-line" title="${title}" style="flex:1;">${title}</div><button class="btn-cancel" onclick="cancelDownloadTask('${taskId}')">取消</button></div><div class="download-detail-row"><span>${nickname}</span><b class="download-percent">0%</b></div><div class="download-detail-row"><span>${timeLabel}</span></div><div class="progress-container" style="margin: 5px 0;"><div class="progress-fill"></div></div><span class="download-status-text">正在请求下载地址${statusDots}</span></div>`);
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
                const isTerminal = data.status === 'success'
                    || data.status === 'error'
                    || data.status === 'canceled';

                if (!isTerminal) {
                    if (statusText && data.msg) {
                        statusText.textContent = data.msg;
                        statusText.style.color = '';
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
                    const cancelButton = taskEl.querySelector('.btn-cancel');
                    if (cancelButton) cancelButton.disabled = true;
                    if (statusText) {
                        statusText.textContent = window.YayaRendererUtils.t(data.msg || '完成');
                        statusText.style.color = '#28a745';
                    }
                    const fillEl = taskEl.querySelector('.progress-fill');
                    const percentEl = taskEl.querySelector('.download-percent');
                    if (fillEl) {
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
                        taskEl.style.transition = 'all 0.5s ease';
                        taskEl.style.opacity = '0';
                        setTimeout(() => {
                            taskEl.remove();
                            const downloadList = document.getElementById('downloadList');
                            if (downloadList && downloadList.children.length === 0) {
                                downloadList.innerHTML = '<div style="text-align: center; color: var(--text-sub); font-size: 11px; padding: 10px;">暂无下载任务</div>';
                            }
                        }, 500);
                    }, 1000);
                } else if (data.status === 'error' || data.status === 'canceled') {
                    if (listBtn) {
                        listBtn.textContent = window.YayaRendererUtils.t('视频下载');
                        listBtn.className = `btn btn-secondary vod-btn-${liveId}`;
                        listBtn.disabled = false;
                    }

                    if (data.status === 'canceled') {
                        taskEl.remove();
                    } else {
                        markDownloadTaskFailed(taskEl, data.msg || '下载失败');
                    }

                    if (liveId) deleteDownloadStatus(liveId);
                }
            });
        }

        bindDownloadIpcEvents();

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
