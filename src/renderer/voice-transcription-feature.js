(function () {
    const ipc = window.desktop?.ipcRenderer;
    if (!ipc) return;

    let state;
    let settings;
    let transcribing = false;
    let transcriptMenu = null;
    const collapsedTranscripts = new Set();

    async function readVoiceBytes(source, limit) {
        const url = new URL(source, document.baseURI);
        if (!['http:', 'https:', 'blob:'].includes(url.protocol) || url.username || url.password) {
            throw new Error('语音地址无效');
        }
        const response = await fetch(url, { credentials: 'omit', signal: AbortSignal.timeout(20000) }).catch(() => {
            throw new Error('语音读取失败，请检查网络后重试');
        });
        if (!response.ok || !response.body) throw new Error('语音读取失败，请重试');
        const reader = response.body.getReader();
        const chunks = [];
        let length = 0;
        try {
            if (Number(response.headers.get('content-length')) > limit) throw new Error('语音文件过大，无法转文字');
            for (;;) {
                const next = await reader.read().catch(() => { throw new Error('语音读取中断，请重试'); });
                if (next.done) break;
                length += next.value.byteLength;
                if (length > limit) throw new Error('语音文件过大，无法转文字');
                chunks.push(next.value);
            }
        } finally {
            await reader.cancel().catch(() => {});
            reader.releaseLock();
        }
        if (!length) throw new Error('语音文件为空');
        const bytes = new Uint8Array(length);
        let offset = 0;
        for (const chunk of chunks) {
            bytes.set(chunk, offset);
            offset += chunk.byteLength;
        }
        return bytes;
    }

    function showText(container, text) {
        const result = container.querySelector('.voice-transcript-result');
        result.textContent = text;
        result.hidden = false;
    }

    function setTranscriptExpanded(container, expanded) {
        const button = container.querySelector('.voice-transcribe-button');
        const result = container.querySelector('.voice-transcript-result');
        if (expanded) collapsedTranscripts.delete(container.dataset.voiceUrl);
        else collapsedTranscripts.add(container.dataset.voiceUrl);
        result.hidden = !expanded;
        button.hidden = expanded;
        button.textContent = '转文字';
        button.setAttribute('aria-expanded', String(expanded));
    }

    function showTranscript(container, text) {
        const result = container.querySelector('.voice-transcript-result');
        result.textContent = text;
        result.tabIndex = 0;
        container.dataset.transcriptReady = 'true';
        setTranscriptExpanded(container, !collapsedTranscripts.has(container.dataset.voiceUrl));
    }

    function closeTranscriptMenu() {
        transcriptMenu?.remove();
        transcriptMenu = null;
    }

    function showTranscriptMenu(event, container) {
        event.preventDefault();
        event.stopPropagation();
        closeTranscriptMenu();
        const menu = document.createElement('div');
        menu.className = 'yaya-context-menu voice-transcript-menu';
        menu.style.cssText = 'position: fixed; z-index: 10010; min-width: 110px;';
        menu.setAttribute('role', 'menu');
        const collapse = document.createElement('button');
        collapse.type = 'button';
        collapse.className = 'yaya-context-menu-item';
        collapse.textContent = '收起文字';
        collapse.setAttribute('role', 'menuitem');
        collapse.addEventListener('click', () => {
            closeTranscriptMenu();
            setTranscriptExpanded(container, false);
            container.querySelector('.voice-transcribe-button').focus({ preventScroll: true });
        });
        menu.append(collapse);
        document.body.append(menu);
        menu.style.left = `${Math.max(0, Math.min(event.clientX, window.innerWidth - menu.offsetWidth))}px`;
        menu.style.top = `${Math.max(0, Math.min(event.clientY, window.innerHeight - menu.offsetHeight))}px`;
        transcriptMenu = menu;
        collapse.focus({ preventScroll: true });
    }

    document.addEventListener('pointerdown', event => {
        if (transcriptMenu && !transcriptMenu.contains(event.target)) closeTranscriptMenu();
    });
    document.addEventListener('contextmenu', closeTranscriptMenu);
    document.addEventListener('scroll', closeTranscriptMenu, true);
    document.addEventListener('keydown', event => {
        if (event.key === 'Escape') closeTranscriptMenu();
    });
    window.addEventListener('resize', closeTranscriptMenu);
    window.addEventListener('yaya:view-changed', closeTranscriptMenu);

    async function showCachedTranscript(container) {
        const modelId = state?.modelId;
        if (!modelId || container.dataset.voiceTranscriptChecked === modelId) return;
        container.dataset.voiceTranscriptChecked = modelId;
        try {
            const text = await ipc.invoke('get-room-voice-transcript', { url: container.dataset.voiceUrl, modelId });
            if (text && state?.modelId === modelId) showTranscript(container, text);
        } catch {
            if (container.dataset.voiceTranscriptChecked === modelId) delete container.dataset.voiceTranscriptChecked;
        }
    }

    function renderSettings() {
        if (!settings || !state) return;
        const { toggle, modelPicker, modelDropdown, download, status } = settings;
        if (!modelPicker.options.length) {
            for (const { id, name } of state.models) modelPicker.add(new Option(name, id));
        }
        toggle.checked = state.enabled;
        modelPicker.value = state.modelId;
        modelPicker.disabled = settings.savingModel || settings.requestingModelAction === 'delete';
        modelDropdown.sync();
        const model = state.models.find(item => item.id === state.modelId);
        const downloadSize = model.size < 1e9 ? `${Math.round(model.size / 1e6)} MB` : `${(model.size / 1e9).toFixed(2)} GB`;
        const downloading = state.model === 'downloading';
        const deleting = state.model === 'deleting';
        const ready = state.model === 'ready';
        const activeDownload = state.models.find(item => item.id === state.downloadingModelId);
        download.disabled = settings.savingModel || !!settings.requestingModelAction || deleting
            || (ready ? !!state.deletingModelId : !!activeDownload);
        download.classList.toggle('room-voice-model-delete', ready || deleting);
        download.textContent = deleting ? '删除中' : ready ? '删除模型' : downloading ? '下载中' : '下载模型';
        status.textContent = deleting ? '正在删除模型' : activeDownload
            ? `正在下载 ${activeDownload.name} · ${state.progress}%`
            : ready ? '模型已就绪' : `下载大小约 ${downloadSize}`;
    }

    function applyState(next) {
        const wasEnabled = state?.enabled;
        const modelChanged = state && state.modelId !== next.modelId;
        state = next;
        document.documentElement.classList.toggle('voice-recognition-enabled', next.enabled);
        if (!next.enabled || modelChanged) closeTranscriptMenu();
        renderSettings();
        if (modelChanged || (next.enabled && !wasEnabled)) {
            document.querySelectorAll('.voice-transcript').forEach(container => {
                if (modelChanged) {
                    delete container.dataset.transcriptReady;
                    delete container.dataset.voiceTranscriptChecked;
                    const result = container.querySelector('.voice-transcript-result');
                    result.hidden = true;
                    result.textContent = '';
                    result.removeAttribute('tabindex');
                    const button = container.querySelector('.voice-transcribe-button');
                    button.hidden = false;
                    button.setAttribute('aria-expanded', 'false');
                }
                if (next.enabled) void showCachedTranscript(container);
            });
        }
    }

    ipc.on('room-voice-recognition-state', (_event, next) => applyState(next));
    ipc.invoke('get-room-voice-recognition-state').then(next => {
        if (!state) applyState(next);
    }).catch(() => {});

    function installSettings(card, createSettingsDropdown) {
        const toggleRow = document.createElement('label');
        toggleRow.className = 'gift-effects-setting-row';
        toggleRow.innerHTML = `<span><strong>语音识别</strong><span>在语音旁显示转文字按钮，在本机识别并转换</span></span>
            <input type="checkbox" id="room-voice-recognition-toggle" class="gift-effects-setting-switch" role="switch" aria-label="语音识别">`;

        const modelRow = document.createElement('div');
        modelRow.className = 'gift-effects-setting-row room-voice-model-setting';
        modelRow.innerHTML = `<span><strong><label for="room-voice-model-picker-trigger">语音识别模型</label></strong><span role="status"></span></span>
            <div class="room-voice-model-actions">
                <select id="room-voice-model-picker" aria-label="语音识别模型" disabled></select>
                <button type="button" id="room-voice-model-download" class="btn btn-secondary btn-sm" disabled>下载模型</button>
            </div>`;
        const toggle = toggleRow.querySelector('input');
        const modelPicker = modelRow.querySelector('select');
        const download = modelRow.querySelector('button');
        const status = modelRow.querySelector('[role="status"]');
        const modelDropdown = createSettingsDropdown(modelPicker, 'room-voice-model-dropdown');
        modelDropdown.picker.classList.add('room-voice-model-picker');
        download.before(modelDropdown.picker);
        settings = { toggle, modelPicker, modelDropdown, download, status };

        toggle.addEventListener('change', async () => {
            toggle.disabled = true;
            try {
                applyState(await ipc.invoke('set-room-voice-recognition-enabled', toggle.checked));
            } catch {
                toggle.checked = state?.enabled === true;
                window.showToast?.('保存语音识别设置失败，请重试');
            } finally {
                toggle.disabled = false;
            }
        });
        modelPicker.addEventListener('change', async () => {
            const modelId = modelPicker.value;
            if (modelId === state.modelId) return;
            settings.savingModel = true;
            modelPicker.disabled = download.disabled = true;
            modelDropdown.sync();
            try {
                applyState(await ipc.invoke('set-room-voice-recognition-model', modelId));
            } catch {
                window.showToast?.('保存语音识别模型失败，请重试');
            } finally {
                settings.savingModel = false;
                renderSettings();
            }
        });
        download.addEventListener('click', async () => {
            const modelId = state.modelId;
            const deleting = state.model === 'ready';
            settings.requestingModelAction = deleting ? 'delete' : 'download';
            renderSettings();
            try {
                if (deleting) {
                    const name = state.models.find(model => model.id === modelId).name;
                    const confirmed = await new Promise(resolve => {
                        window.showCustomConfirm(`删除 ${name} 模型？之后可重新下载。`, () => resolve(true), () => resolve(false));
                    });
                    if (!confirmed) return;
                }
                const channel = deleting ? 'delete-room-voice-model' : 'download-room-voice-model';
                const next = await ipc.invoke(channel, modelId);
                if (next.error) window.showToast?.(next.error);
                else applyState(next);
            } catch {
                window.showToast?.(deleting ? '模型删除失败，请重试' : '模型下载失败，请检查网络或磁盘空间后重试');
            } finally {
                settings.requestingModelAction = null;
                renderSettings();
            }
        });
        card.append(toggleRow, modelRow);
        renderSettings();
    }

    function attachTo(player, actions = null) {
        const audio = player.matches('audio') ? player : player.querySelector('audio');
        const source = audio?.src || audio?.querySelector('source[src]')?.src;
        const url = source && URL.parse(source);
        if (!url || !['http:', 'https:', 'blob:'].includes(url.protocol) || player.closest('.voice-transcript')) return;
        const container = document.createElement('div');
        container.className = 'voice-transcript';
        container.dataset.voiceUrl = url.href;
        const row = actions || document.createElement('div');
        row.classList.add('voice-transcript-actions');
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'voice-transcribe-button';
        button.textContent = '转文字';
        const result = document.createElement('div');
        result.className = 'voice-transcript-result';
        result.setAttribute('role', 'status');
        result.hidden = true;
        result.addEventListener('contextmenu', event => {
            if (container.dataset.transcriptReady && !result.hidden) showTranscriptMenu(event, container);
        });

        button.addEventListener('click', async event => {
            event.stopPropagation();
            if (container.dataset.transcriptReady) {
                setTranscriptExpanded(container, true);
                result.focus({ preventScroll: true });
                return;
            }
            if (state?.model !== 'ready') {
                showText(container, state?.model === 'downloading'
                    ? '语音识别模型正在下载，请下载完成后再试'
                    : '请先在主窗口的设置中下载语音识别模型');
                return;
            }
            if (transcribing) {
                showText(container, '正在转换另一条语音，请稍后再试');
                return;
            }
            transcribing = true;
            const { modelId, maxAudioBytes } = state;
            button.disabled = true;
            button.textContent = '识别中';
            result.hidden = true;
            try {
                const cached = await ipc.invoke('get-room-voice-transcript', { url: url.href, modelId });
                const output = cached ? { text: cached } : await ipc.invoke('transcribe-room-voice', {
                    url: url.href,
                    modelId,
                    bytes: await readVoiceBytes(audio.currentSrc || url.href, maxAudioBytes)
                });
                if (state?.modelId !== modelId) return;
                if (output.text) showTranscript(container, output.text);
                else showText(container, output.error || '未识别到清晰的语音');
            } catch (error) {
                if (state?.modelId === modelId) showText(container, error.message || '语音转文字失败，请重试');
            } finally {
                transcribing = false;
                button.disabled = false;
                if (!container.dataset.transcriptReady) button.textContent = '转文字';
            }
        });

        (actions || player).replaceWith(container);
        if (!actions) row.append(player);
        row.append(button);
        container.append(row, result);
        if (state?.enabled) void showCachedTranscript(container);
    }

    window.YayaRendererFeatures ||= {};
    window.YayaRendererFeatures.voiceTranscription = { attachTo, installSettings };
})();
