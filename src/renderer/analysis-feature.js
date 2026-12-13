(function () {
    const statusDots = window.desktop?.platform === 'web' ? '...' : '';
    window.YayaRendererFeatures = window.YayaRendererFeatures || {};

    window.YayaRendererFeatures.createAnalysisFeature = function createAnalysisFeature(deps) {
        const {
            applyFilters,
            escapeHtml,
            getAllPosts,
            getCurrentFilteredPosts,
            loadAnalysis,
            prepare,
            getMemberIdSet,
            getMemberNameMap,
            getPocketGiftData,
            selectDateItem,
            setMessageDateRange,
            setFilter
        } = deps;

        let dateStats = [];

        function renderAnalysisRows(container, html, items, select) {
            container.innerHTML = html;
            container.onclick = event => {
                const row = event.target.closest?.('[data-analysis-index]');
                if (!row || !container.contains(row)) return;
                const item = items[Number(row.dataset.analysisIndex)];
                if (item) select(item);
            };
        }

        function selectInteraction(user) {
            const names = user.aliases ? Array.from(user.aliases) : [user.name];
            showInteractions(names.filter(Boolean).map(String));
        }

        function selectGiftSender(user) {
            showUserGifts(user.realUserId || '', user.name || '');
        }

        function selectSpeaker(user) {
            if (user.realUserId) filterByUserId(user.realUserId);
            else filterByUser(user.name || '');
        }

        function getSelectedGroupValue() {
            const groupInput = document.getElementById('groupInput');
            let selectedGroup = groupInput ? groupInput.value : 'all';
            if (selectedGroup === '全部成员' || !selectedGroup) selectedGroup = 'all';
            return selectedGroup;
        }

        function showAnalysisError(container, error) {
            console.error('消息统计失败:', error);
            if (container) {
                container.innerHTML = `<div class="empty-state">统计失败：${escapeHtml(error?.message || '未知错误')}</div>`;
            }
        }

        function openUserAnalysis() {
            const modal = document.getElementById('userModal');
            const container = document.getElementById('userListContainer');

            if (modal) modal.style.display = 'flex';
            if (container) {
                container.innerHTML = `<div class="empty-state">正在分析互动数据${statusDots}</div>`;
                container.scrollTop = 0;
            }

            if (typeof loadAnalysis === 'function') {
                Promise.resolve(loadAnalysis('interaction'))
                    .then(renderPreparedUserAnalysis)
                    .catch(error => showAnalysisError(container, error));
                return;
            }

            setTimeout(() => performUserAnalysis(), 50);
        }

        function closeUserAnalysis() {
            const modal = document.getElementById('userModal');
            if (modal) modal.style.display = 'none';
        }

        function performUserAnalysis() {
            const container = document.getElementById('userListContainer');
            if (!container) return;

            const allPosts = getAllPosts();
            const nameToId = Object.create(null);
            const idToLatest = Object.create(null);

            allPosts.forEach(post => {
                if (!post.userId) return;

                const time = new Date(post.timeStr).getTime();

                if (post.nameStr) {
                    nameToId[post.nameStr] = post.userId;
                }

                if (!idToLatest[post.userId] || time > idToLatest[post.userId].time) {
                    idToLatest[post.userId] = {
                        name: post.nameStr,
                        avatar: post.avatarUrl,
                        time
                    };
                }
            });

            const selectedGroup = getSelectedGroupValue();
            const sourceData = selectedGroup === 'all'
                ? allPosts
                : allPosts.filter(post => post.groupName === selectedGroup);

            const modalTitle = document.querySelector('#userModal .modal-title');
            if (modalTitle) {
                modalTitle.innerText = selectedGroup === 'all'
                    ? '房间消息互动榜 (全部)'
                    : `房间消息互动榜 (${selectedGroup})`;
            }

            const statsMap = Object.create(null);
            let totalInteractions = 0;

            sourceData.forEach(post => {
                const match = post.contentHtml.match(/<blockquote[^>]*>\s*(.*?)[：:]/i);
                if (!match || !match[1]) return;

                const rawName = match[1].replace(/<[^>]+>/g, '').trim();
                if (!rawName) return;

                let uid = rawName;
                let realId = null;

                if (nameToId[rawName]) {
                    uid = nameToId[rawName];
                    realId = uid;
                }

                let displayName = rawName;
                let displayAvatar = '';

                if (realId && idToLatest[realId]) {
                    displayName = idToLatest[realId].name;
                    displayAvatar = idToLatest[realId].avatar;
                }

                if (!statsMap[uid]) {
                    statsMap[uid] = {
                        id: uid,
                        realId,
                        name: displayName,
                        count: 0,
                        avatar: displayAvatar,
                        aliases: new Set()
                    };
                }

                statsMap[uid].aliases.add(rawName);
                if (displayName) statsMap[uid].aliases.add(displayName);

                if (!statsMap[uid].avatar && displayAvatar) {
                    statsMap[uid].avatar = displayAvatar;
                }

                statsMap[uid].count++;
                totalInteractions++;
            });

            const sortedList = Object.values(statsMap).sort((a, b) => b.count - a.count);

            if (sortedList.length === 0) {
                container.innerHTML = '<div class="empty-state">暂无互动数据</div>';
                return;
            }

            let html = `
                <div style="padding: 15px; background: rgba(114, 46, 209, 0.1); border-bottom: 1px solid #d3adf7; margin-bottom: 10px; border-radius: 4px;">
                    <div style="font-weight: bold; color: #722ed1; font-size: 14px; text-align: center;">
                        互动总数: <span style="font-size: 18px;">${totalInteractions}</span> 次
                    </div>
                </div>
            `;

            sortedList.forEach((user, index) => {
                const rClass = index === 0 ? 'rank-1' : (index === 1 ? 'rank-2' : (index === 2 ? 'rank-3' : ''));

                const avatarSrc = escapeHtml(user.avatar || './icon.png');


                html += `
                <div class="list-item" data-analysis-index="${index}" style="cursor: pointer; align-items: center; padding: 10px 8px;">
                    <div class="rank-num ${rClass}">${index + 1}</div>
                    <div style="margin-right: 12px;">
                        <img src="${avatarSrc}" style="width: 40px; height: 40px; border-radius: 50%; object-fit: cover;">
                    </div>
                    <div class="item-main" style="display: flex; flex-direction: column; justify-content: center; flex: 1; min-width: 0;">
                        <span class="item-title" style="font-size: 14px; line-height: 1.4; margin-bottom: 2px;">
                            ${escapeHtml(user.name)}
                            ${user.realId ? `<span style="font-size:10px; color:#aaa; font-weight:normal;">(ID:${escapeHtml(user.realId)})</span>` : ''}
                        </span>
                    </div>
                    <div class="item-count" style="color: #722ed1; font-size: 13px; font-weight:bold;">${user.count} 次</div>
                </div>`;
            });

            renderAnalysisRows(container, html, sortedList, selectInteraction);
        }

        function renderPreparedUserAnalysis(result = {}) {
            const container = document.getElementById('userListContainer');
            if (!container) return;
            const selectedGroup = getSelectedGroupValue();
            const modalTitle = document.querySelector('#userModal .modal-title');
            if (modalTitle) {
                modalTitle.innerText = selectedGroup === 'all'
                    ? '房间消息互动榜 (全部)'
                    : `房间消息互动榜 (${selectedGroup})`;
            }
            const sortedList = Array.isArray(result.items) ? result.items : [];
            if (!sortedList.length) {
                container.innerHTML = '<div class="empty-state">暂无互动数据</div>';
                return;
            }
            let html = `
                <div style="padding: 15px; background: rgba(114, 46, 209, 0.1); border-bottom: 1px solid #d3adf7; margin-bottom: 10px; border-radius: 4px;">
                    <div style="font-weight: bold; color: #722ed1; font-size: 14px; text-align: center;">
                        互动总数: <span style="font-size: 18px;">${Number(result.totalInteractions) || 0}</span> 次
                    </div>
                </div>`;
            sortedList.forEach((user, index) => {
                const rClass = index === 0 ? 'rank-1' : (index === 1 ? 'rank-2' : (index === 2 ? 'rank-3' : ''));
                const avatarSrc = escapeHtml(user.avatarUrl || './icon.png');
                html += `
                    <div class="list-item" data-analysis-index="${index}" style="cursor: pointer; align-items: center; padding: 10px 8px;">
                        <div class="rank-num ${rClass}">${index + 1}</div>
                        <div style="margin-right: 12px;"><img src="${avatarSrc}" style="width: 40px; height: 40px; border-radius: 50%; object-fit: cover;"></div>
                        <div class="item-main" style="display: flex; flex-direction: column; justify-content: center; flex: 1; min-width: 0;">
                            <span class="item-title" style="font-size: 14px; line-height: 1.4; margin-bottom: 2px;">
                                ${escapeHtml(user.name || '未知用户')}
                                ${user.realId ? `<span style="font-size:10px; color:#aaa; font-weight:normal;">(ID:${escapeHtml(user.realId)})</span>` : ''}
                            </span>
                        </div>
                        <div class="item-count" style="color: #722ed1; font-size: 13px; font-weight:bold;">${Number(user.count) || 0} 次</div>
                    </div>`;
            });
            renderAnalysisRows(container, html, sortedList, selectInteraction);
        }

        function showInteractions(names) {
            closeUserAnalysis();

            if (typeof window.applyMessageAnalysisDrilldown === 'function') {
                const normalizedNames = Array.isArray(names) ? names : [names];
                window.applyMessageAnalysisDrilldown('interaction', { names: normalizedNames.filter(Boolean) });
                return;
            }

            const contentInput = document.getElementById('search-content-input');
            const userInput = document.getElementById('search-user-input');

            if (userInput) userInput.value = '';

            if (contentInput) {
                if (Array.isArray(names)) {
                    const escapedNames = names.map(name => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
                    contentInput.value = escapedNames.join('|');
                } else {
                    contentInput.value = names;
                }

                contentInput.dispatchEvent(new Event('input'));
            }
        }

        function openDateAnalysis() {
            const modal = document.getElementById('dateModal');
            const container = document.getElementById('dateListContainer');

            if (modal) modal.style.display = 'flex';
            if (container) container.innerHTML = `<div class="empty-state">正在分析数据${statusDots}</div>`;

            if (typeof loadAnalysis === 'function') {
                Promise.resolve(loadAnalysis('date'))
                    .then(result => {
                        dateStats = Array.isArray(result?.items) ? result.items : [];
                        const selectedGroup = getSelectedGroupValue();
                        const modalTitle = document.querySelector('#dateModal .modal-title');
                        if (modalTitle) {
                            modalTitle.innerText = selectedGroup === 'all'
                                ? '每日消息统计 (全部)'
                                : `每日消息统计 (${selectedGroup})`;
                        }
                        renderDateList();
                    })
                    .catch(error => showAnalysisError(container, error));
                return;
            }

            setTimeout(() => {
                performDateAnalysis();
                renderDateList();
            }, 100);
        }

        function closeDateAnalysis() {
            const modal = document.getElementById('dateModal');
            if (modal) modal.style.display = 'none';
        }

        function performDateAnalysis() {
            const counts = {};
            const selectedGroup = getSelectedGroupValue();
            const allPosts = getAllPosts();
            const memberNameMap = getMemberNameMap();
            const memberIdSet = getMemberIdSet();
            const sourceData = selectedGroup === 'all'
                ? allPosts
                : allPosts.filter(post => post.groupName === selectedGroup);

            const modalTitle = document.querySelector('#dateModal .modal-title');
            if (modalTitle) {
                modalTitle.innerText = selectedGroup === 'all'
                    ? '每日消息统计 (全部)'
                    : `每日消息统计 (${selectedGroup})`;
            }

            sourceData.forEach(post => {
                if (!post.dateFull) return;

                if (!counts[post.dateFull]) {
                    counts[post.dateFull] = { total: 0, member: 0 };
                }

                counts[post.dateFull].total++;

                const isMemberPost =
                    post.isMember ||
                    (post.nameStr === post.groupName) ||
                    post.isReply ||
                    memberNameMap.has(post.nameStr) ||
                    (post.userId && memberIdSet.has(String(post.userId)));

                if (isMemberPost) {
                    counts[post.dateFull].member++;
                }
            });

            dateStats = Object.entries(counts).map(([date, value]) => ({
                date,
                count: value.total,
                memberCount: value.member
            })).sort((a, b) => new Date(b.date) - new Date(a.date));
        }

        function renderDateList() {
            const container = document.getElementById('dateListContainer');
            if (!container) return;

            if (dateStats.length === 0) {
                container.innerHTML = '<div class="empty-state">暂无日期数据</div>';
                return;
            }

            const max = Math.max(...dateStats.map(item => item.count));

            let html = '';
            dateStats.forEach((item, index) => {
                const totalPct = (item.count / max) * 100;
                const memberPct = (item.memberCount / max) * 100;

                html += `
                <div class="list-item" data-analysis-index="${index}">
                    <div class="item-main">
                        <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:2px;">
                            <span class="item-title">${escapeHtml(item.date)}</span>
                            <span style="font-size:11px; color:var(--text-sub);">
                                <span style="color:#FB7299; font-weight:bold;">成员: ${Number(item.memberCount) || 0}</span>
                                <span style="opacity:0.3; margin:0 4px;">|</span>
                                总: ${Number(item.count) || 0}
                            </span>
                        </div>
                        <div class="stat-bar-container" style="position:relative; background:var(--bar-bg); height:6px; border-radius:3px; overflow:hidden;">
                            <div class="stat-bar" style="width: ${totalPct}%; background:var(--text-sub); opacity:0.25; position:absolute; top:0; left:0; height:100%;"></div>
                            <div class="stat-bar" style="width: ${memberPct}%; background:#FB7299; position:absolute; top:0; left:0; height:100%; z-index:2;"></div>
                        </div>
                    </div>
                </div>`;
            });

            renderAnalysisRows(container, html, dateStats, item => filterByDate(item.date));
        }

        function filterByUser(username) {
            closeUserAnalysis();
            closeSpeechAnalysis();

            const userInput = document.getElementById('search-user-input');
            const contentInput = document.getElementById('search-content-input');

            if (userInput) {
                userInput.value = username;
                if (contentInput) contentInput.value = '';

                if (typeof setFilter === 'function') setFilter('all');
                if (typeof selectDateItem === 'function') selectDateItem('year', 'all', '全部');
                if (typeof applyFilters === 'function') applyFilters();
            }
        }

        function filterByUserId(userId) {
            if (window.event) window.event.stopPropagation();
            closeSpeechAnalysis();

            const userInput = document.getElementById('search-user-input');
            const contentInput = document.getElementById('search-content-input');

            if (userInput) {
                userInput.value = String(userId).trim();

                if (contentInput) contentInput.value = '';
                if (typeof setFilter === 'function') setFilter('all');
                if (typeof selectDateItem === 'function') selectDateItem('year', 'all', '全部');
                if (typeof applyFilters === 'function') applyFilters();

                const view = document.getElementById('view-messages');
                if (view) view.scrollTop = 0;

                console.log(`[交互] 已点击 ID Tag: ${userId}，正在筛选...`);
            }
        }

        function filterByDate(dateStr) {
            closeDateAnalysis();
            const normalizedDate = String(dateStr || '').trim();
            setMessageDateRange(normalizedDate, normalizedDate);
        }

        function openGiftAnalysis() {
            const modal = document.getElementById('giftAnalysisModal');
            const container = document.getElementById('giftAnalysisList');

            if (modal) modal.style.display = 'flex';
            if (container) {
                container.innerHTML = `<div class="empty-state">正在分析礼物数据${statusDots}</div>`;
                container.scrollTop = 0;
            }

            if (typeof loadAnalysis === 'function') {
                Promise.resolve(loadAnalysis('gift'))
                    .then(renderPreparedGiftAnalysis)
                    .catch(error => showAnalysisError(container, error));
                return;
            }

            setTimeout(() => performGiftAnalysis(), 50);
        }

        function showUserGifts(uid, name) {
            closeGiftAnalysis();

            if (typeof window.applyMessageAnalysisDrilldown === 'function') {
                window.applyMessageAnalysisDrilldown('gift', { userId: uid, name });
                return;
            }

            const contentInput = document.getElementById('search-content-input');

            if (uid) {
                if (typeof filterByUserId === 'function') filterByUserId(uid);
            } else {
                if (typeof filterByUser === 'function') filterByUser(name);
            }

            if (contentInput) {
                setTimeout(() => {
                    contentInput.value = "送出礼物";

                    contentInput.dispatchEvent(new Event('input'));
                }, 100);
            }
        }

        function closeGiftAnalysis() {
            const modal = document.getElementById('giftAnalysisModal');
            if (modal) modal.style.display = 'none';
        }

        function performGiftAnalysis() {
            const container = document.getElementById('giftAnalysisList');
            if (!container) return;

            const selectedGroup = getSelectedGroupValue();
            const modalTitle = document.querySelector('#giftAnalysisModal .modal-title');
            if (modalTitle) {
                modalTitle.innerText = selectedGroup === 'all'
                    ? '房间礼物贡献榜 (全部)'
                    : `房间礼物贡献榜 (${selectedGroup})`;
            }

            const currentFilteredPosts = getCurrentFilteredPosts();
            const allPosts = getAllPosts();
            const sourceData = Array.isArray(currentFilteredPosts) ? currentFilteredPosts : allPosts;
            const pocketGiftData = getPocketGiftData();

            const userMap = Object.create(null);
            let totalRevenue = 0;
            let unknownRecords = 0;

            sourceData.forEach(post => {
                if (!post.contentHtml.includes('送出礼物：') && !post.contentHtml.includes('🎁')) return;

                const nameMatch = post.contentHtml.match(/送出礼物：([^<]+)/);
                const numMatch = post.contentHtml.match(/数量: x(\d+)/);
                if (!nameMatch || !numMatch) return;

                const giftName = nameMatch[1].trim();
                const count = parseInt(numMatch[1]);
                const uid = post.userId || post.nameStr || '未知用户';
                const postTime = new Date(post.timeStr).getTime();

                const gift = post.giftInfo || { giftName };
                if (window.YayaGiftPricing.isScoringGift(gift)) return;
                const price = window.resolvePocketGiftPrice(gift, { historical: true,
                    ...window.YayaGiftPricing.messageContext(post) }).unitCost;
                if (price === null) unknownRecords++;
                const totalValue = price === null ? 0 : price * count;

                if (!userMap[uid]) {
                    userMap[uid] = {
                        id: uid,
                        realUserId: post.userId,
                        name: post.nameStr || '未知用户',
                        totalCost: 0,
                        totalCount: 0,
                        unknownCount: 0,
                        avatar: post.avatarUrl,
                        latestTime: postTime
                    };
                }

                const user = userMap[uid];
                if (price === null) user.unknownCount++;
                user.totalCost += totalValue;
                user.totalCount += count;
                totalRevenue += totalValue;

                if (postTime > user.latestTime) {
                    user.name = post.nameStr;
                    user.avatar = post.avatarUrl;
                    user.latestTime = postTime;
                    if (post.userId) user.realUserId = post.userId;
                }
            });

            const sortedList = Object.values(userMap).sort((a, b) => b.totalCost - a.totalCost);
            if (sortedList.length === 0) {
                container.innerHTML = '<div class="empty-state">未检测到礼物数据</div>';
                return;
            }

            let html = `
        <div style="padding: 15px; background: rgba(250, 140, 22, 0.1); border-bottom: 1px solid #ffd591; margin-bottom: 10px; border-radius: 4px;">
            <div style="font-weight: bold; color: #d46b08; font-size: 14px; text-align: center;">
                已核价鸡腿: <span style="font-size: 18px;">${totalRevenue}</span> 🍗
                ${unknownRecords ? `<div style="font-size:12px; color:var(--text-sub); margin-top:6px;">${unknownRecords} 条价格待核，未计入鸡腿合计</div>` : ''}
            </div>
        </div>
    `;

            sortedList.forEach((user, index) => {
                const rClass = index === 0 ? 'rank-1' : (index === 1 ? 'rank-2' : (index === 2 ? 'rank-3' : ''));

                const avatarSrc = escapeHtml(user.avatar || './icon.png');


                html += `
        <div class="list-item" data-analysis-index="${index}" style="cursor: pointer; align-items: center; padding: 10px 8px;">
            <div class="rank-num ${rClass}">${index + 1}</div>
            <div style="margin-right: 12px;">
                <img src="${avatarSrc}" style="width: 40px; height: 40px; border-radius: 50%; object-fit: cover;">
            </div>
            <div class="item-main" style="display: flex; flex-direction: column; justify-content: center; flex: 1; min-width: 0;">
                <span class="item-title" style="font-size: 14px; line-height: 1.4; margin-bottom: 2px;">
                    ${escapeHtml(user.name)}
                    ${user.realUserId ? `<span style="font-size:10px; color:#aaa; font-weight:normal;">(ID:${escapeHtml(user.realUserId)})</span>` : ''}
                </span>
                <span style="font-size: 11px; color: #999; line-height: 1.3;">送出 ${user.totalCount} 个礼物${user.unknownCount ? `，${user.unknownCount} 条价格待核` : ''}</span>
            </div>
            <div class="item-count" style="color: #fa8c16; font-size: 13px; font-weight:bold;">${user.totalCost} 🍗</div>
        </div>`;
            });

            renderAnalysisRows(container, html, sortedList, selectGiftSender);
        }

        function renderPreparedGiftAnalysis(result = {}) {
            const container = document.getElementById('giftAnalysisList');
            if (!container) return;
            const selectedGroup = getSelectedGroupValue();
            const modalTitle = document.querySelector('#giftAnalysisModal .modal-title');
            if (modalTitle) {
                modalTitle.innerText = selectedGroup === 'all'
                    ? '房间礼物贡献榜 (全部)'
                    : `房间礼物贡献榜 (${selectedGroup})`;
            }
            const sortedList = Array.isArray(result.items) ? result.items : [];
            if (!sortedList.length) {
                container.innerHTML = '<div class="empty-state">未检测到礼物数据</div>';
                return;
            }
            let html = `
                <div style="padding: 15px; background: rgba(250, 140, 22, 0.1); border-bottom: 1px solid #ffd591; margin-bottom: 10px; border-radius: 4px;">
                    <div style="font-weight: bold; color: #d46b08; font-size: 14px; text-align: center;">
                        已核价鸡腿: <span style="font-size: 18px;">${Number(result.totalRevenue) || 0}</span> 🍗
                        ${result.unknownRecords ? `<div style="font-size:12px; color:var(--text-sub); margin-top:6px;">${Number(result.unknownRecords)} 条价格待核，未计入鸡腿合计</div>` : ''}
                    </div>
                </div>`;
            sortedList.forEach((user, index) => {
                const rClass = index === 0 ? 'rank-1' : (index === 1 ? 'rank-2' : (index === 2 ? 'rank-3' : ''));
                const avatarSrc = escapeHtml(user.avatarUrl || './icon.png');
                html += `
                    <div class="list-item" data-analysis-index="${index}" style="cursor: pointer; align-items: center; padding: 10px 8px;">
                        <div class="rank-num ${rClass}">${index + 1}</div>
                        <div style="margin-right: 12px;"><img src="${avatarSrc}" style="width: 40px; height: 40px; border-radius: 50%; object-fit: cover;"></div>
                        <div class="item-main" style="display: flex; flex-direction: column; justify-content: center; flex: 1; min-width: 0;">
                            <span class="item-title" style="font-size: 14px; line-height: 1.4; margin-bottom: 2px;">
                                ${escapeHtml(user.name || '未知用户')}
                                ${user.realUserId ? `<span style="font-size:10px; color:#aaa; font-weight:normal;">(ID:${escapeHtml(user.realUserId)})</span>` : ''}
                            </span>
                            <span style="font-size: 11px; color: #999; line-height: 1.3;">送出 ${Number(user.totalCount) || 0} 个礼物${user.unknownCount ? `，${Number(user.unknownCount)} 条价格待核` : ''}</span>
                        </div>
                        <div class="item-count" style="color: #fa8c16; font-size: 13px; font-weight:bold;">${Number(user.totalCost) || 0} 🍗</div>
                    </div>`;
            });
            renderAnalysisRows(container, html, sortedList, selectGiftSender);
        }

        function openSpeechAnalysis() {
            const modal = document.getElementById('speechAnalysisModal');
            const container = document.getElementById('speechAnalysisList');

            if (modal) modal.style.display = 'flex';
            if (container) {
                container.innerHTML = `<div class="empty-state">正在统计数据${statusDots}</div>`;
                container.scrollTop = 0;
            }

            if (typeof loadAnalysis === 'function') {
                Promise.resolve(loadAnalysis('speech'))
                    .then(renderPreparedSpeechAnalysis)
                    .catch(error => showAnalysisError(container, error));
                return;
            }

            setTimeout(() => performSpeechAnalysis(), 50);
        }

        function closeSpeechAnalysis() {
            const modal = document.getElementById('speechAnalysisModal');
            if (modal) modal.style.display = 'none';
        }

        function performSpeechAnalysis() {
            const container = document.getElementById('speechAnalysisList');
            if (!container) return;

            const selectedGroup = getSelectedGroupValue();
            const modalTitle = document.querySelector('#speechAnalysisModal .modal-title');
            if (modalTitle) {
                modalTitle.innerText = selectedGroup === 'all'
                    ? '用户发言活跃榜 (全部)'
                    : `用户发言活跃榜 (${selectedGroup})`;
            }

            const currentFilteredPosts = getCurrentFilteredPosts();
            const allPosts = getAllPosts();
            const sourceData = currentFilteredPosts.length > 0 ? currentFilteredPosts : allPosts;

            const userMap = Object.create(null);
            let totalMessages = 0;

            sourceData.forEach(post => {
                if (!post.nameStr) return;
                if (post.contentHtml.includes('送出礼物：') || post.contentHtml.includes('🎁')) return;

                const uid = post.userId || post.nameStr;
                const postTime = new Date(post.timeStr).getTime();

                if (!userMap[uid]) {
                    userMap[uid] = {
                        id: uid,
                        realUserId: post.userId,
                        name: post.nameStr,
                        count: 0,
                        avatar: post.avatarUrl,
                        lastMsg: post.contentHtml,
                        latestTime: postTime
                    };
                }

                const user = userMap[uid];
                user.count++;
                totalMessages++;

                if (postTime > user.latestTime) {
                    user.name = post.nameStr;
                    user.avatar = post.avatarUrl;
                    user.lastMsg = post.contentHtml;
                    user.latestTime = postTime;
                    if (post.userId) user.realUserId = post.userId;
                }
            });

            const sortedList = Object.values(userMap).sort((a, b) => b.count - a.count);
            if (sortedList.length === 0) {
                container.innerHTML = '<div class="empty-state">无纯发言数据</div>';
                return;
            }

            let html = `
        <div style="padding: 15px; background: rgba(24, 144, 255, 0.1); border-bottom: 1px solid #91d5ff; margin-bottom: 10px; border-radius: 4px;">
            <div style="font-weight: bold; color: #096dd9; font-size: 14px; text-align: center;">
                发言总数: <span style="font-size: 18px;">${totalMessages}</span> 条
            </div>
        </div>
    `;

            sortedList.forEach((user, index) => {
                const rClass = index === 0 ? 'rank-1' : (index === 1 ? 'rank-2' : (index === 2 ? 'rank-3' : ''));

                const avatarSrc = escapeHtml(user.avatar || './icon.png');

                let previewTxt = user.lastMsg.replace(/<[^>]+>/g, '').trim();
                if (previewTxt.length > 10) previewTxt = previewTxt.substring(0, 10) + '...';
                if (!previewTxt) previewTxt = '图片/表情';

                const date = new Date(user.latestTime);
                const pad = value => String(value).padStart(2, '0');
                const timeStr = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;


                html += `
        <div class="list-item" data-analysis-index="${index}" style="cursor: pointer; align-items: center; padding: 10px 8px;">
            <div class="rank-num ${rClass}">${index + 1}</div>
            <div style="margin-right: 12px;">
                <img src="${avatarSrc}" style="width: 40px; height: 40px; border-radius: 50%; object-fit: cover;">
            </div>
            <div class="item-main" style="display: flex; flex-direction: column; justify-content: center; flex: 1; min-width: 0;">
                <span class="item-title" style="font-size: 14px; line-height: 1.4; margin-bottom: 2px;">
                    ${escapeHtml(user.name)}
                </span>
                <span style="font-size: 11px; color: #888; line-height: 1.3;">最近一条：${escapeHtml(previewTxt)}</span>
                <span style="font-size: 10px; color: #bbb; line-height: 1.3;">活跃时间：${timeStr}</span>
            </div>
            <div class="item-count" style="color: #1890ff; font-size: 13px; font-weight:bold;">${user.count} 条</div>
        </div>`;
            });

            renderAnalysisRows(container, html, sortedList, selectSpeaker);
        }

        function renderPreparedSpeechAnalysis(result = {}) {
            const container = document.getElementById('speechAnalysisList');
            if (!container) return;
            const selectedGroup = getSelectedGroupValue();
            const modalTitle = document.querySelector('#speechAnalysisModal .modal-title');
            if (modalTitle) {
                modalTitle.innerText = selectedGroup === 'all'
                    ? '用户发言活跃榜 (全部)'
                    : `用户发言活跃榜 (${selectedGroup})`;
            }
            const sortedList = Array.isArray(result.items) ? result.items : [];
            if (!sortedList.length) {
                container.innerHTML = '<div class="empty-state">无纯发言数据</div>';
                return;
            }
            let html = `
                <div style="padding: 15px; background: rgba(24, 144, 255, 0.1); border-bottom: 1px solid #91d5ff; margin-bottom: 10px; border-radius: 4px;">
                    <div style="font-weight: bold; color: #096dd9; font-size: 14px; text-align: center;">
                        发言总数: <span style="font-size: 18px;">${Number(result.totalMessages) || 0}</span> 条
                    </div>
                </div>`;
            sortedList.forEach((user, index) => {
                const rClass = index === 0 ? 'rank-1' : (index === 1 ? 'rank-2' : (index === 2 ? 'rank-3' : ''));
                const avatarSrc = escapeHtml(user.avatarUrl || './icon.png');
                let previewText = String(user.lastText || '').trim();
                if (previewText.length > 10) previewText = `${previewText.substring(0, 10)}...`;
                if (!previewText) previewText = '图片/表情';
                const date = new Date(Number(user.latestTime) || 0);
                const pad = value => String(value).padStart(2, '0');
                const timeStr = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
                html += `
                    <div class="list-item" data-analysis-index="${index}" style="cursor: pointer; align-items: center; padding: 10px 8px;">
                        <div class="rank-num ${rClass}">${index + 1}</div>
                        <div style="margin-right: 12px;"><img src="${avatarSrc}" style="width: 40px; height: 40px; border-radius: 50%; object-fit: cover;"></div>
                        <div class="item-main" style="display: flex; flex-direction: column; justify-content: center; flex: 1; min-width: 0;">
                            <span class="item-title" style="font-size: 14px; line-height: 1.4; margin-bottom: 2px;">${escapeHtml(user.name || '未知用户')}</span>
                            <span style="font-size: 11px; color: #888; line-height: 1.3;">最近一条：${escapeHtml(previewText)}</span>
                            <span style="font-size: 10px; color: #bbb; line-height: 1.3;">活跃时间：${timeStr}</span>
                        </div>
                        <div class="item-count" style="color: #1890ff; font-size: 13px; font-weight:bold;">${Number(user.count) || 0} 条</div>
                    </div>`;
            });
            renderAnalysisRows(container, html, sortedList, selectSpeaker);
        }

        const withPreparedPosts = open => prepare ? async (...args) => {
            await prepare();
            return open(...args);
        } : open;

        return {
            closeDateAnalysis,
            closeGiftAnalysis,
            closeSpeechAnalysis,
            closeUserAnalysis,
            filterByDate,
            filterByUser,
            filterByUserId,
            openDateAnalysis: withPreparedPosts(openDateAnalysis),
            openGiftAnalysis: withPreparedPosts(openGiftAnalysis),
            openSpeechAnalysis: withPreparedPosts(openSpeechAnalysis),
            openUserAnalysis: withPreparedPosts(openUserAnalysis),
            showInteractions
        };
    };
})();
