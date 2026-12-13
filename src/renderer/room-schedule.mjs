export function installRoomSchedule({ ipcRenderer, getCurrentUserId, getRoom, getMemberData, showToast }) {
    const desktop = window.desktop;
    if (!desktop || desktop.platform === 'web' || desktop.isRoomWindow || desktop.isLiveWindow) return;
    const bell = document.getElementById('btn-toggle-followed-notification');
    if (!bell || document.getElementById('btn-room-schedule')) return;

    const button = document.createElement('button');
    button.id = 'btn-room-schedule';
    button.className = 'followed-notification-toggle';
    button.type = 'button';
    button.title = '定时发送';
    button.setAttribute('aria-label', button.title);
    button.setAttribute('aria-haspopup', 'dialog');
    button.innerHTML = `<svg class="followed-notification-icon" viewBox="0 0 24 24" aria-hidden="true">
        <circle cx="12" cy="12" r="9"/><path d="M12 6.8V12l3.7 2.3"/></svg>`;
    bell.after(button);
    const dialog = document.createElement('dialog');
    dialog.className = 'room-schedule';
    dialog.setAttribute('closedby', 'any');
    dialog.setAttribute('aria-labelledby', 'room-schedule-title');
    dialog.innerHTML = `
        <header><strong id="room-schedule-title">定时发送</strong>
        <button type="button" data-close aria-label="关闭"><span class="ui-glyph ui-glyph-close" aria-hidden="true"></span></button></header>
        <form>
            <div class="rs-modes" role="group" aria-label="发送频率">
                <label><input type="radio" name="mode" value="once" checked><span>单次</span></label>
                <label><input type="radio" name="mode" value="daily"><span>每日</span></label>
                <label><input type="radio" name="mode" value="interval"><span>间隔</span></label>
            </div>
            <div data-mode="once" class="message-date-wrapper">
                发送时间<input type="hidden" name="date">
                <button type="button" class="btn btn-secondary flip-date-trigger" aria-haspopup="dialog" title="选择发送日期和时间">
                    <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 2v4M16 2v4M3 10h18"/><rect x="3" y="4" width="18" height="18" rx="2"/></svg><span></span>
                </button>
            </div>
            <div data-mode="daily" class="message-date-wrapper" hidden>
                每日发送时间<input type="hidden" name="time">
                <button type="button" class="btn btn-secondary flip-date-trigger" aria-haspopup="dialog" title="选择每日发送时间">
                    <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 6.8V12l3.7 2.3"/></svg><span></span>
                </button>
            </div>
            <label data-mode="interval" hidden>间隔（秒）<input type="number" name="seconds" min="3" max="604800" step="1" value="718" required></label>
            <textarea name="text" aria-label="消息内容" rows="6" maxlength="5000" required placeholder="输入要发送的消息"></textarea>
            <div class="rs-submit"><span role="status"></span><button class="btn btn-primary" type="submit">添加定时发送</button></div>
        </form>
        <div class="rs-heading">本账号的任务 <span></span></div>
        <div class="rs-list"></div>`;
    document.body.appendChild(dialog);

    const form = dialog.querySelector('form');
    const fields = form.elements;
    const submit = form.querySelector('button[type=submit]');
    const status = form.querySelector('[role=status]');
    const list = dialog.querySelector('.rs-list');
    const user = () => String(getCurrentUserId() || '');
    let uid = '';
    let scope = '';
    let revision = 0;
    let target = null;
    let busy = false;
    let retryTimer;
    const pad = n => String(n).padStart(2, '0');
    function localTime(value, precise = false) {
        const date = new Date(value);
        return date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate())
            + 'T' + pad(date.getHours()) + ':' + pad(date.getMinutes()) + (precise ? ':' + pad(date.getSeconds()) : '');
    }

    const picker = document.createElement('dialog');
    picker.className = 'rs-picker';
    picker.setAttribute('closedby', 'any');
    picker.setAttribute('aria-label', '选择发送时间');
    picker.innerHTML = `
        <div class="flip-date-panel">
            <div class="flip-date-field-row">
                <button type="button" class="flip-date-field-card" data-part="date">
                    <span class="flip-date-field-card-label">发送日期</span><span class="flip-date-field-card-value"></span>
                </button>
                <button type="button" class="flip-date-field-card" data-part="time">
                    <span class="flip-date-field-card-label">发送时间</span><span class="flip-date-field-card-value"></span>
                </button>
            </div>
            <div class="flip-calendar-shell">
                <div class="rs-calendar">
                    <div class="flip-calendar-header">
                        <div class="flip-calendar-nav-group">
                            <button type="button" class="flip-calendar-nav flip-calendar-nav-year" data-shift="-12" aria-label="上一年"><span class="ui-glyph ui-glyph-first" aria-hidden="true"></span></button>
                            <button type="button" class="flip-calendar-nav" data-shift="-1" aria-label="上个月"><span class="ui-glyph ui-glyph-prev" aria-hidden="true"></span></button>
                        </div>
                        <div class="flip-calendar-title" aria-live="polite"></div>
                        <div class="flip-calendar-nav-group">
                            <button type="button" class="flip-calendar-nav" data-shift="1" aria-label="下个月"><span class="ui-glyph ui-glyph-next" aria-hidden="true"></span></button>
                            <button type="button" class="flip-calendar-nav flip-calendar-nav-year" data-shift="12" aria-label="下一年"><span class="ui-glyph ui-glyph-last" aria-hidden="true"></span></button>
                        </div>
                    </div>
                    <div class="flip-calendar-weekdays">${Array.from('一二三四五六日', d => '<span>' + d + '</span>').join('')}</div>
                    <div class="flip-calendar-grid"></div>
                </div>
                <div class="rs-clock" hidden>
                    <div>时<div class="rs-options" aria-label="时" role="group"></div></div>
                    <div>分<div class="rs-options" aria-label="分" role="group"></div></div>
                </div>
                <div class="flip-calendar-footer">
                    <button type="button" class="btn btn-secondary flip-date-today">今天</button>
                    <button type="button" class="btn btn-secondary" data-cancel>取消</button>
                    <button type="button" class="btn btn-primary" data-apply>确定</button>
                </div>
            </div>
        </div>`;
    document.body.appendChild(picker);
    const find = selector => picker.querySelector(selector);
    const dateCard = find('[data-part=date]');
    const timeCard = find('[data-part=time]');
    const todayButton = find('.flip-date-today');
    let day, hour, minute, month;
    const dateKey = value => localTime(value).slice(0, 10);
    const clockText = () => pad(hour) + ':' + pad(minute);

    function showValues() {
        for (const trigger of form.querySelectorAll('.flip-date-trigger')) {
            trigger.querySelector('span').textContent = trigger.previousElementSibling.value.replace('T', ' ');
        }
    }

    function drawMonth() {
        const year = month.getFullYear();
        const index = month.getMonth();
        const today = dateKey(Date.now());
        const offset = (month.getDay() + 6) % 7;
        find('.flip-calendar-title').textContent = year + '年' + pad(index + 1) + '月';
        dateCard.lastElementChild.textContent = day;
        const grid = find('.flip-calendar-grid');
        grid.replaceChildren();
        for (let i = 0; i < 42; i++) {
            const date = new Date(year, index, i + 1 - offset);
            const key = dateKey(date);
            const cell = document.createElement('button');
            cell.type = 'button';
            cell.className = 'flip-calendar-day';
            cell.classList.toggle('is-muted', date.getMonth() !== index);
            cell.classList.toggle('is-today', key === today);
            cell.classList.toggle('is-selected', key === day);
            cell.disabled = key < today;
            cell.setAttribute('aria-label', key);
            cell.setAttribute('aria-pressed', String(key === day));
            cell.textContent = date.getDate();
            cell.onclick = () => pickDay(key);
            grid.append(cell);
        }
    }

    function pickDay(value) {
        day = value;
        month = new Date(day.slice(0, 7) + '-01T00:00');
        drawMonth();
    }

    function showPart(time) {
        dateCard.classList.toggle('is-active', !time);
        timeCard.classList.toggle('is-active', time);
        find('.rs-calendar').hidden = time;
        find('.rs-clock').hidden = !time;
        todayButton.hidden = time;
        timeCard.lastElementChild.textContent = clockText();
        if (!time) return;
        picker.querySelectorAll('.rs-options').forEach((column, index) => {
            highlightTime(column, index ? minute : hour);
        });
    }

    function highlightTime(column, value) {
        for (const option of column.children) {
            const selected = Number(option.textContent) === value;
            option.classList.toggle('is-selected', selected);
            option.setAttribute('aria-pressed', String(selected));
            option.tabIndex = selected ? 0 : -1;
        }
        const selected = column.children[value];
        column.scrollTop = selected.offsetTop - (column.clientHeight - selected.offsetHeight) / 2;
    }

    picker.querySelectorAll('.rs-options').forEach((column, index) => {
        for (let n = 0; n < (index ? 60 : 24); n++) {
            const option = document.createElement('button');
            option.type = 'button';
            option.className = 'flip-calendar-day';
            option.textContent = pad(n);
            option.setAttribute('aria-label', n + (index ? '分' : '时'));
            option.onclick = () => {
                if (index) minute = n;
                else hour = n;
                highlightTime(column, n);
                timeCard.lastElementChild.textContent = clockText();
            };
            option.onkeydown = event => {
                if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
                event.preventDefault();
                const next = event.key === 'ArrowUp' ? option.previousElementSibling : option.nextElementSibling;
                next?.click();
                next?.focus();
            };
            column.append(option);
        }
    });

    for (const nav of picker.querySelectorAll('[data-shift]')) {
        nav.onclick = () => {
            month.setMonth(month.getMonth() + Number(nav.dataset.shift));
            drawMonth();
        };
    }
    dateCard.onclick = () => showPart(false);
    timeCard.onclick = () => showPart(true);
    todayButton.onclick = () => pickDay(dateKey(Date.now()));
    find('[data-cancel]').onclick = () => picker.close();
    find('[data-apply]').onclick = () => {
        if (fields.mode.value === 'daily') fields.time.value = clockText();
        else fields.date.value = day + 'T' + clockText();
        showValues();
        picker.close();
    };
    for (const trigger of form.querySelectorAll('.flip-date-trigger')) {
        trigger.onclick = () => {
            const daily = fields.mode.value === 'daily';
            const value = daily ? fields.time.value : fields.date.value.slice(-5);
            [hour, minute] = value.split(':').map(Number);
            dateCard.hidden = daily;
            if (!daily) pickDay(fields.date.value.slice(0, 10));
            picker.showModal();
            showPart(daily);
        };
    }
    dialog.addEventListener('close', () => picker.close());

    function updateMode() {
        for (const label of form.querySelectorAll('[data-mode]')) {
            label.hidden = label.dataset.mode !== fields.mode.value;
            label.querySelector('input').disabled = label.hidden;
        }
        status.textContent = '';
    }

    function render(tasks) {
        const count = tasks.filter(t => t.next && !t.paused).length;
        button.classList.toggle('rs-active', count > 0);
        button.title = count ? '定时发送 · ' + count + ' 项进行中' : '定时发送';
        dialog.querySelector('.rs-heading span').textContent = String(tasks.length);
        list.replaceChildren();
        if (!tasks.length) list.textContent = '还没有定时任务';
        for (const task of tasks.slice().reverse()) {
            const row = document.createElement('article');
            const info = document.createElement('div');
            const title = document.createElement('b');
            const text = document.createElement('div');
            const detail = document.createElement('small');
            const mode = task.mode === 'daily' ? '每日 ' + task.time
                : task.mode === 'interval' ? '每 ' + task.seconds + ' 秒' : '单次';
            title.textContent = task.name + (task.roomType === 'small' ? ' · 小房间' : ' · 大房间') + ' · ' + mode;
            text.textContent = task.text;
            const next = task.paused ? '已暂停' : task.next ? '下次 ' + localTime(task.next, task.mode === 'interval').replace('T', ' ') : '';
            detail.textContent = [task.result, next].filter(Boolean).join(' · ');
            info.append(title, text, detail);
            row.append(info);
            const action = (name, label) => {
                const control = document.createElement('button');
                control.type = 'button';
                control.textContent = label;
                control.disabled = task.sending;
                control.addEventListener('click', () => change({ action: name, id: task.id }));
                row.append(control);
            };
            if (task.next) action(task.paused ? 'resume' : 'pause', task.paused ? '继续' : '暂停');
            action('remove', '删除');
            list.append(row);
        }
    }

    async function refresh(reset = false) {
        const id = user();
        if (reset || id !== uid) {
            revision++;
            scope = '';
            uid = id;
            picker.close();
            dialog.close();
            fields.text.value = '';
            render([]);
        }
        if (!uid) {
            if (reset) await ipcRenderer.invoke('room-schedule', { action: 'detach' });
            return;
        }
        const version = ++revision;
        const result = await ipcRenderer.invoke('room-schedule', { action: scope ? 'list' : reset ? 'restore' : 'sync', uid, scope });
        if (version !== revision || id !== user()) return;
        if (result?.empty) return;
        if (!result?.scope) {
            scope = '';
            throw new Error(result?.error || '读取任务失败');
        }
        scope = result.scope;
        render(result.tasks);
    }

    async function change(payload) {
        if (busy || !scope || uid !== user()) return;
        const session = scope;
        busy = true;
        submit.disabled = true;
        status.textContent = '正在处理';
        try {
            const result = await ipcRenderer.invoke('room-schedule', { ...payload, uid, scope });
            if (session !== scope || uid !== user()) return;
            if (result?.error || !result?.scope) throw new Error(result?.error || '未能保存任务');
            if (payload.action === 'add') fields.text.value = '';
            status.textContent = payload.action === 'add' ? '已添加定时任务' : '任务已更新';
            render(result.tasks);
        } catch (error) {
            if (session === scope) status.textContent = error.message;
        } finally {
            busy = false;
            submit.disabled = false;
        }
    }

    function room() {
        const context = getRoom();
        if (!context?.channelId || !context.serverId) return null;
        const match = getMemberData().find(m => String(m.channelId) === String(context.mainChannelId));
        const memberId = String(context.memberId || match?.id || match?.userId || '');
        if (!memberId || (match?.id && String(match.id) !== memberId)) return null;
        return { memberId, name: context.ownerName || memberId, roomType: context.roomType,
            serverId: String(context.serverId), channelId: String(context.channelId) };
    }

    button.addEventListener('click', async () => {
        if (!user()) return showToast('请先登录口袋48');
        const current = room();
        if (!current) return showToast('请先打开已关注的成员房间');
        const id = user();
        try { await refresh(); }
        catch (error) { return showToast(error.message); }
        if (!scope || id !== user() || current.channelId !== room()?.channelId || dialog.open) return;
        target = current;
        form.reset();
        fields.date.value = localTime(Date.now() + 5 * 60000);
        fields.time.value = fields.date.value.slice(-5);
        showValues();
        updateMode();
        dialog.showModal();
        fields.text.focus();
    });
    const message = fields.text;
    const pasteWarning = `消息超过 ${message.maxLength} 字，已截断`;
    function clearPasteWarning() {
        if (status.textContent === pasteWarning) status.textContent = '';
    }
    message.addEventListener('paste', event => {
        const pasted = event.clipboardData?.getData('text/plain');
        if (!pasted) return;
        const selected = message.selectionEnd - message.selectionStart;
        const remaining = message.maxLength - message.value.length + selected;
        if (pasted.replace(/\r\n?/g, '\n').length > remaining) status.textContent = pasteWarning;
        else clearPasteWarning();
    });
    message.addEventListener('input', event => {
        if (event.inputType !== 'insertFromPaste') clearPasteWarning();
    });
    form.addEventListener('change', event => { if (event.target.name === 'mode') updateMode(); });
    form.addEventListener('submit', event => {
        event.preventDefault();
        const active = room();
        if (!active || active.serverId !== target.serverId || active.channelId !== target.channelId || active.memberId !== target.memberId) {
            status.textContent = '房间已切换，请重新打开';
            return;
        }
        void change({ action: 'add', ...target, text: fields.text.value, mode: fields.mode.value,
            next: new Date(fields.date.value).getTime(), time: fields.time.value, seconds: Number(fields.seconds.value) });
    });
    dialog.querySelector('[data-close]').onclick = () => dialog.close();
    function sync(reset, attempt = 0) {
        clearTimeout(retryTimer);
        const id = user();
        void refresh(reset).catch(error => {
            if (!id || id !== user()) return;
            if (reset && !scope && attempt < 3) {
                retryTimer = setTimeout(() => {
                    if (!scope && id === user()) sync(true, attempt + 1);
                }, [3000, 10000, 30000][attempt]);
            } else if (dialog.open) status.textContent = error.message;
            else showToast(error.message);
        });
    }
    ipcRenderer.on('room-schedule-changed', () => { if (scope) void sync(false); });
    window.addEventListener('yaya:account-state-changed', () => void sync(true));
}
