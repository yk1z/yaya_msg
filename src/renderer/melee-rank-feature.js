(function () {
    const { escapeHtml } = window.YayaRendererUtils;
    const archiveUrl = 'https://gnz.hk/src/web/gift-week/history.json';
    const referenceWeek = 431;
    const referenceStart = Date.UTC(2026, 10, 16);
    const weekMs = 7 * 86400000;
    const weekRequests = new Map();
    const labels = { contributions: '成员周榜', week: '全团前七', history: '历次上榜' };
    let officialPeriodsRequest;
    let archiveRequest;
    let view;
    let mode = 'contributions';
    let weekId = '';
    let member;
    let revision = 0;
    let searchRevision = 0;
    let renderedKey = '';
    let searchTimer = null;

    function currentViewKey() {
        return mode === 'week' ? `week:${weekId}` : `${mode}:${member?.id || ''}`;
    }

    function validWeekId(value) {
        return /^[1-9]\d*$/.test(String(value)) && Number.isSafeInteger(Number(value));
    }

    function validProfileId(value) {
        return /^[1-9]\d{0,31}$/.test(String(value));
    }

    async function readRank(channel, payload, key) {
        const { success, content } = await window.desktop.ipcRenderer.invoke(channel, payload) || {};
        if (!success || !Array.isArray(content?.[key])) throw new Error(`无法读取 ${key}`);
        return content[key];
    }

    function officialPeriods() {
        return officialPeriodsRequest ||= readRank('fetch-melee-rank-page', {}, 'weekRankList')
            .then(rows => rows.filter(row => validWeekId(row.weekRankId))
                .map(row => ({ id: String(row.weekRankId), label: row.weekRankName, recent: true }))
                .sort((a, b) => Number(b.id) - Number(a.id)))
            .catch(error => {
                officialPeriodsRequest = undefined;
                throw error;
            });
    }

    function archivedPeriods() {
        return archiveRequest ||= fetch(archiveUrl, { credentials: 'omit', signal: AbortSignal.timeout(10000) })
            .then(response => {
                if (!response.ok) throw new Error(`HTTP ${response.status}`);
                return response.json();
            })
            .then(({ weeks }) => {
                if (!weeks || typeof weeks !== 'object') throw new Error('无法读取历史归档');
                return Object.entries(weeks)
                    .filter(([id, value]) => validWeekId(id) && Array.isArray(value?.rows))
                    .map(([id, value]) => ({ id, label: value.label, archived: value.rows }));
            })
            .catch(error => {
                archiveRequest = undefined;
                throw error;
            });
    }

    async function loadPeriods() {
        const [archive, official] = await Promise.allSettled([archivedPeriods(), officialPeriods()]);
        const periods = new Map((archive.value || []).map(period => [period.id, period]));
        for (const period of official.value || []) {
            periods.set(period.id, { ...periods.get(period.id), ...period });
        }
        return {
            sorted: [...periods.values()].sort((a, b) => Number(b.id) - Number(a.id)),
            archiveMissing: archive.status === 'rejected'
        };
    }

    function officialWeek(id) {
        if (!weekRequests.has(id)) {
            weekRequests.set(id, readRank('fetch-melee-week-rank', { rankId: Number(id) }, 'rankUserList')
                .catch(error => {
                    weekRequests.delete(id);
                    throw error;
                }));
        }
        return weekRequests.get(id);
    }

    function loadWeek({ id, archived, recent }) {
        if (!recent && archived) return archived;
        return officialWeek(id).catch(error => {
            if (archived) return archived;
            throw error;
        });
    }

    function periodLabel({ id, label }) {
        const estimate = new Date(referenceStart + (Number(id) - referenceWeek) * weekMs);
        const archived = /^(\d{4})-(\d{2})-(\d{2}) [–-] (\d{2})-(\d{2})/.exec(label || '');
        const recent = /^(\d{1,2})月(\d{1,2})日\s*[-–]\s*(\d{1,2})月(\d{1,2})日$/.exec(label || '');
        if (label && !archived && !recent) return label;
        if (Number.isNaN(estimate.getTime()) && !archived) return label || '';
        const estimatedYear = estimate.getUTCFullYear();
        const estimatedEnd = new Date(estimate.getTime() + weekMs - 86400000);
        const [month, day, endMonth, endDay] = archived ? archived.slice(2).map(Number)
            : recent ? recent.slice(1).map(Number)
                : [estimate.getUTCMonth() + 1, estimate.getUTCDate(), estimatedEnd.getUTCMonth() + 1, estimatedEnd.getUTCDate()];
        let year = archived ? Number(archived[1]) : estimatedYear;
        if (recent) {
            const difference = Date.UTC(estimatedYear, month - 1, day) - estimate.getTime();
            if (Math.abs(difference) > 182 * 86400000) year -= Math.sign(difference);
        }
        const endYear = endMonth < month ? `${year + 1}年 ` : '';
        return `${year}年 ${month}月${day}日-${endYear}${endMonth}月${endDay}日`;
    }

    function assetUrl(value) {
        if (typeof value !== 'string' || !value.trim()) return '';
        try {
            const url = new URL(value, 'https://source.48.cn/');
            if (url.protocol === 'https:' && (url.hostname === '48.cn' || url.hostname.endsWith('.48.cn'))
                && !url.username && !url.password) return url.href;
        } catch {
        }
        return '';
    }

    function personName(user) {
        return user?.nickname || user?.realNickName || user?.starName || '';
    }

    function personCell(user, { isMember = false, period, rank } = {}) {
        const name = String((isMember && user?.starName) || personName(user)).trim();
        if (!name) return '<td>—</td>';
        const id = String(user.userId || user.id || '');
        const hasProfile = name !== '匿名用户' && validProfileId(id);
        const lookup = name !== '匿名用户' && !isMember && !hasProfile && period && validWeekId(rank);
        const tag = hasProfile || lookup ? 'button' : 'div';
        const avatar = assetUrl(user.avatar);
        const logo = isMember ? assetUrl(user.seineTeamLogo || user.teamLogo) : '';
        const attributes = tag === 'button' ? ` type="button" data-profile-name="${escapeHtml(name)}" aria-haspopup="dialog"${hasProfile
            ? ` data-profile-id="${id}"${isMember ? ' data-profile-member' : ''}`
            : ` data-profile-week="${period.id}" data-profile-rank="${rank}"`}` : '';
        return `<td><${tag} class="week-person${isMember ? ' week-member' : ''}"${attributes}>
            <span class="week-avatar" aria-hidden="true">${escapeHtml(Array.from(name)[0])}${avatar
                ? `<img src="${escapeHtml(avatar)}" alt="" loading="lazy">` : ''}</span>
            <span class="week-person-info">
                <span class="week-name" title="${escapeHtml(name)}">${escapeHtml(name)}</span>
                ${hasProfile && !isMember ? `<small class="week-user-id">${id}</small>` : ''}
                ${logo ? `<img class="week-team" src="${escapeHtml(logo)}" alt="队伍标识" loading="lazy">` : ''}
            </span>
        </${tag}></td>`;
    }

    function rankValue(value) {
        return value != null && Number.isFinite(Number(value)) ? Number(value).toLocaleString('zh-CN', { useGrouping: false }) : '—';
    }

    function renderTable(rows, period) {
        const columns = {
            contributions: '<th class="week-rank">排名</th><th>送礼用户</th>',
            week: '<th class="week-rank">排名</th><th class="week-member-column">成员</th><th>榜首用户</th>',
            history: '<th class="week-period">期数</th><th class="week-rank">排名</th><th>榜首用户</th>'
        };
        view.head.innerHTML = `<tr>${columns[mode]}<th class="week-score">鸡腿</th></tr>`;
        view.body.innerHTML = rows.map(entry => {
            const rank = `<td class="week-rank">${rankValue(entry.rankNum)}</td>`;
            const users = mode === 'contributions' ? personCell(entry.userInfo)
                : personCell(entry.topUserInfo, { period: entry.period || period, rank: entry.rankNum });
            const score = rankValue(mode === 'contributions' ? entry.totalCharm : entry.melee);
            let cells = rank + users;
            if (mode === 'week') cells = rank + personCell(entry.baseUserInfo, { isMember: true }) + users;
            if (mode === 'history') {
                cells = `<td><button type="button" class="week-period-link" data-week-id="${entry.period.id}">
                    第 ${entry.period.id} 期<small>${escapeHtml(periodLabel(entry.period))}</small>
                </button></td>${cells}`;
            }
            return `<tr>${cells}<td class="week-score">${score}</td></tr>`;
        }).join('');
        renderedKey = currentViewKey();
    }

    function showStatus(message, retry = false) {
        if (message) renderedKey = '';
        view.message.hidden = !message;
        view.status.textContent = message;
        view.retry.hidden = !retry;
        view.table.hidden = Boolean(message);
    }

    function setSummary(text = '') {
        view.summary.textContent = text;
        view.summary.hidden = !text;
    }

    async function showWeekly(current) {
        const { sorted } = await loadPeriods();
        if (!current()) return;
        let period = sorted.find(entry => entry.id === weekId);
        if (!period && validWeekId(weekId)) {
            period = { id: weekId };
            sorted.push(period);
            sorted.sort((a, b) => Number(b.id) - Number(a.id));
        }
        period ||= sorted[0];
        if (!period) throw new Error('没有可用的期数');
        weekId = period.id;
        view.picker.replaceChildren(...sorted.map(entry => new Option(`第 ${entry.id} 期 · ${periodLabel(entry)}`, entry.id)));
        view.picker.value = weekId;
        view.picker.disabled = false;
        const rows = await loadWeek(period);
        if (!current()) return;
        renderTable(rows, period);
        showStatus(rows.length ? '' : '这一期暂无排名');
    }

    async function showContributions(current, selection) {
        const [rows, periods] = await Promise.all([
            readRank('fetch-person-melee-rank-page', { resId: selection.id }, 'charmInfo'),
            officialPeriods().catch(() => [])
        ]);
        if (!current()) return;
        const total = rows.reduce((sum, row) => sum + (Number(row.totalCharm) || 0), 0);
        const period = periods[0] ? periodLabel(periods[0]) : '';
        setSummary([period && `统计周期 ${period}`, `总鸡腿数 ${rankValue(total)}`].filter(Boolean).join(' · '));
        renderTable(rows);
        showStatus(rows.length ? '' : '该成员暂无贡献榜记录');
    }

    async function showHistory(current, selection) {
        const { sorted, archiveMissing } = await loadPeriods();
        if (!sorted.length) throw new Error('没有可用的期数');
        const hits = [];
        let cursor = 0;
        let unavailable = 0;
        await Promise.all(Array.from({ length: Math.min(3, sorted.length) }, async () => {
            while (current() && cursor < sorted.length) {
                const period = sorted[cursor++];
                try {
                    const rows = await loadWeek(period);
                    const match = rows.find(row => String(row.baseUserInfo?.userId || '') === selection.id);
                    if (match) hits.push({ ...match, period });
                } catch {
                    unavailable++;
                }
            }
        }));
        if (!current()) return;
        if (unavailable === sorted.length) throw new Error('没有读取到历史榜单');
        hits.sort((a, b) => Number(b.period.id) - Number(a.period.id));
        const ranks = hits.map(row => Number(row.rankNum)).filter(rank => Number.isFinite(rank) && rank > 0);
        setSummary([selection.name, `上榜 ${hits.length} 次`, ranks.length && `最高第 ${Math.min(...ranks)} 名`,
            unavailable && `${unavailable} 期暂未读取`, archiveMissing && '历史归档暂未读取'].filter(Boolean).join(' · '));
        renderTable(hits);
        showStatus(hits.length ? '' : '已读取期数中未找到上榜记录', !hits.length && (archiveMissing || unavailable > 0));
    }

    async function refreshView() {
        const request = ++revision;
        const current = () => request === revision;
        setSummary();
        if (mode !== 'week' && !member) {
            showStatus('请选择成员');
            return;
        }
        const loadingTimer = setTimeout(() => {
            if (current()) showStatus(`正在读取${labels[mode]}…`);
        }, 120);
        try {
            if (mode === 'week') await showWeekly(current);
            else if (mode === 'history') await showHistory(current, member);
            else await showContributions(current, member);
        } catch {
            if (current()) showStatus(`暂时无法读取${labels[mode]}`, true);
        } finally {
            clearTimeout(loadingTimer);
        }
    }

    function setMode(next) {
        clearTimeout(searchTimer);
        searchTimer = null;
        mode = next;
        view.root.dataset.weekMode = mode;
        view.suggestions.hidden = true;
        for (const tab of view.tabs) tab.setAttribute('aria-pressed', String(tab.dataset.mode === mode));
        void refreshView();
    }

    async function findMembers(query) {
        const term = query.toLowerCase();
        const members = await window.YayaMemberDataStore.loadMemberData();
        return members.flatMap(entry => {
            const id = String(entry.id || entry.userId || entry.memberId || '');
            const name = entry.ownerName || entry.nickname;
            const pinyin = String(entry.pinyin || '');
            const initials = pinyin.replace(/([A-Z])/g, ' $1').trim().split(/[\s-]+/).map(part => part.charAt(0)).join('');
            const matches = [name, entry.nickname, id, pinyin, initials].some(value => String(value || '').toLowerCase().includes(term));
            return validProfileId(id) && name && matches ? [{ id, name, team: entry.team || entry.groupName, inactive: entry.isInGroup === false }] : [];
        }).sort((a, b) => Number(a.inactive) - Number(b.inactive));
    }

    function selectMember(selection) {
        clearTimeout(searchTimer);
        searchTimer = null;
        member = selection;
        view.input.value = selection.name;
        view.suggestions.hidden = true;
        void refreshView();
    }

    async function searchMembers(submit = false) {
        clearTimeout(searchTimer);
        searchTimer = null;
        const query = view.input.value.trim();
        const request = ++searchRevision;
        if (member?.name === query) {
            if (submit) void refreshView();
            return;
        }
        view.suggestions.hidden = true;
        if (!query) {
            member = undefined;
            if (mode !== 'week') void refreshView();
            return;
        }
        if (submit) {
            member = undefined;
        }
        try {
            const matches = await findMembers(query);
            if (request !== searchRevision || mode === 'week' || view.input.value.trim() !== query) return;
            const exact = matches.find(entry => entry.name === query || entry.id === query);
            if (submit && (exact || matches.length === 1)) {
                selectMember(exact || matches[0]);
                return;
            }
            view.suggestions.replaceChildren(...matches.slice(0, 10).map(entry => {
                const button = document.createElement('button');
                button.type = 'button';
                button.toggleAttribute('data-inactive', entry.inactive);
                button.innerHTML = `<span>${escapeHtml(entry.name)}</span>${entry.team
                    ? `<span class="team-tag" style="${escapeHtml(window.getTeamStyle?.(entry.team, entry.inactive) || '')}">${escapeHtml(entry.team)}</span>` : ''}`;
                button.addEventListener('click', () => selectMember(entry));
                return button;
            }));
            view.suggestions.hidden = !matches.length;
            if (submit) showStatus(matches.length ? '请从搜索结果中选择成员' : '没有找到该成员');
        } catch {
            if (request === searchRevision && mode !== 'week') showStatus('暂时无法读取成员目录');
        }
    }

    async function openProfile(button) {
        const { profileId, profileName, profileWeek, profileRank } = button.dataset;
        const avatar = button.querySelector('.week-avatar img')?.src || '';
        const request = revision;
        try {
            if (profileId) {
                await window.openFollowedUserProfile?.(profileId, profileName, avatar, button.hasAttribute('data-profile-member'));
                return;
            }
            const rows = await officialWeek(profileWeek);
            if (request !== revision || !button.isConnected) return;
            const user = rows.find(row => String(row.rankNum) === profileRank)?.topUserInfo;
            const id = user?.userId || user?.id;
            if (String(personName(user)).trim() === profileName && validProfileId(id)) {
                await window.openFollowedUserProfile?.(String(id), profileName, assetUrl(user.avatar));
            } else window.showToast?.('这条记录暂无用户主页');
        } catch {
            if (request === revision) window.showToast?.('暂时无法读取用户主页');
        }
    }

    function mount(root) {
        root.innerHTML = `<div class="desktop-week-page">
            <div class="week-toolbar">
                <nav class="week-tabs" aria-label="选择榜单">
                    ${Object.entries(labels).map(([key, label]) => `<button type="button" data-mode="${key}" aria-pressed="false">${label}</button>`).join('')}
                </nav>
                <label class="week-picker">期数 <select disabled><option>正在读取期数…</option></select></label>
            </div>
            <div class="week-member-tools">
                <form class="week-member-form" role="search">
                    <input id="melee-rank-member-input" type="search" aria-label="搜索成员" placeholder="搜索成员姓名、拼音或 ID" autocomplete="off">
                    <div class="week-member-results" hidden></div>
                </form>
                <p class="week-summary" aria-live="polite" hidden></p>
            </div>
            <section class="week-board" aria-label="鸡腿榜排名">
                <div class="week-message"><span role="status">请选择成员</span><button type="button" hidden>重试</button></div>
                <table hidden><thead></thead><tbody></tbody></table>
            </section>
        </div>`;
        const find = selector => root.querySelector(selector);
        view = {
            root, tabs: root.querySelectorAll('.week-tabs button'), picker: find('.week-picker select'),
            form: find('.week-member-form'), input: find('#melee-rank-member-input'), suggestions: find('.week-member-results'),
            summary: find('.week-summary'), message: find('.week-message'), status: find('[role="status"]'),
            retry: find('.week-message button'), table: find('table'), head: find('thead'), body: find('tbody')
        };
        for (const tab of view.tabs) tab.addEventListener('click', () => {
            if (tab.dataset.mode !== mode) setMode(tab.dataset.mode);
        });
        view.picker.addEventListener('change', () => {
            weekId = view.picker.value;
            void refreshView();
        });
        view.form.addEventListener('submit', event => {
            event.preventDefault();
            void searchMembers(true);
        });
        view.input.addEventListener('input', () => {
            clearTimeout(searchTimer);
            searchTimer = setTimeout(() => { void searchMembers(); }, 100);
        });
        view.input.addEventListener('focus', () => {
            if (view.input.value && !member) void searchMembers();
        });
        view.input.addEventListener('keydown', event => {
            if (event.key === 'Escape' && !view.suggestions.hidden) {
                view.suggestions.hidden = true;
                event.stopPropagation();
            }
        });
        view.retry.addEventListener('click', () => void refreshView());
        view.body.addEventListener('click', event => {
            const period = event.target.closest('[data-week-id]');
            if (period) window.openMeleeWeekRank(period.dataset.weekId);
            const profile = event.target.closest('[data-profile-name]');
            if (profile) void openProfile(profile);
        });
        view.body.addEventListener('error', event => {
            if (event.target.matches('img')) event.target.remove();
        }, true);
        document.addEventListener('click', event => {
            if (!view.form.contains(event.target)) view.suggestions.hidden = true;
        });
        window.addEventListener('yaya:view-changed', event => {
            if (event.detail.view !== 'melee-rank') {
                clearTimeout(searchTimer);
                searchTimer = null;
                revision++;
                searchRevision++;
            }
        });
    }

    window.initMeleeRankDataPage = function () {
        if (!view) {
            const root = document.getElementById('view-melee-rank');
            if (!root) return;
            mount(root);
            setMode(mode);
            return;
        }
        view.root.dataset.weekMode = mode;
        view.suggestions.hidden = true;
        for (const tab of view.tabs) tab.setAttribute('aria-pressed', String(tab.dataset.mode === mode));
        if (renderedKey && renderedKey === currentViewKey() && !view.table.hidden) return;
        void refreshView();
    };

    window.openMeleeWeekRank = function (rankId) {
        if (!validWeekId(rankId) || !view) return;
        weekId = String(rankId);
        setMode('week');
    };
}());
