(function () {
    const features = window.YayaRendererFeatures = window.YayaRendererFeatures || {};
    const hiddenTypes = new Set(['PRESENT', 'PRESENT_FULLSCREEN', 'PRESENT_FULLSCREEN_TWO', 'PRESENT_EMOTION', 'TEAM_VOICE']);
    const giftTextTypes = new Set(['GIFT_TEXT', 'CHANNEL_PRESENT_TEXT', 'PRESENT_TEXT']);
    const supportedTypes = new Set(['TEXT', 'IMAGE', 'AUDIO', 'VIDEO', 'REPLY', 'GIFTREPLY', 'EXPRESSIMAGE', 'GIFT_TEXT']);

    function parse(value) {
        if (value && typeof value === 'object' && !Array.isArray(value)) return value;
        try {
            for (let i = 0; i < 2 && typeof value === 'string'; i++) value = JSON.parse(value.replace(/([:\[,]\s*)(\d{16,})(?=\s*[,}\]])/g, '$1"$2"'));
            return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
        } catch (_) { return null; }
    }

    function mediaUrl(value, base = 'https://source.48.cn/') {
        if (!String(value || '').trim()) return '';
        try {
            const url = new URL(String(value), base);
            return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password ? url.href : '';
        } catch (_) { return ''; }
    }

    function aliases(message = {}) {
        return [...new Set([message.msgIdClient, message.msgidClient, message.msgIdServer, message.msgId, message.id]
            .filter(value => value != null && String(value) !== '' && String(value) !== '0').map(String))];
    }

    const archiveTypes = new Set(['LIVEPUSH', 'LIVE_PUSH', 'SHARE', 'LIVE_SHARE', 'SHARE_LIVE', 'FLIPCARD', 'FLIPCARD_AUDIO', 'FLIPCARD_VIDEO']);

    function normalize(message = {}, archive = false) {
        const ext = parse(message.ext || message.extInfo) || {};
        const user = parse(ext.user) || {};
        let content = parse(message.attachment);
        let type = String(content?.messageType || message.msgType || '').toUpperCase();
        if (type === 'TEXT' && !content) content = { text: String(message.body ?? '') };
        const wireType = Number(message.type);
        if (archive && type === 'EXPRESS') type = 'EXPRESSIMAGE';
        if (hiddenTypes.has(type)) return { handled: true, record: null };
        if (giftTextTypes.has(type)) type = 'GIFT_TEXT';
        if (!type && (wireType === 0 || message.type === 'text')) {
            type = 'TEXT';
            content = { text: String(message.body ?? '') };
        } else if (!type && [1, 2, 3].includes(wireType)) {
            type = ({ 1: 'IMAGE', 2: 'AUDIO', 3: 'VIDEO' })[wireType];
            content = parse(message.attachment);
        }
        if (archive === true && type === 'DELETE' && content?.targetId) {
            return { handled: true, record: null, deletedId: String(content.targetId) };
        }
        if (archive === true && type === 'PRESENT_NORMAL') return { handled: true, record: null };
        if ((!supportedTypes.has(type) && !(archive === true && (archiveTypes.has(type) || type.startsWith('RED_PACKET')))) || !content) return { handled: false, record: null };
        content = { ...content };
        if (type === 'GIFT_TEXT' && content.giftInfo) content.giftInfo = parse(content.giftInfo) || {};
        if (type === 'IMAGE' || type === 'AUDIO' || type === 'VIDEO') {
            content.url = mediaUrl(content.url, type === 'IMAGE' ? 'https://source3.48.cn/' : 'https://mp4.48.cn/');
            if (!content.url) return { handled: false, record: null };
        }
        if (type === 'EXPRESSIMAGE') {
            const url = mediaUrl(content.expressImgInfo?.emotionRemote || content.url, 'https://source3.48.cn/');
            if (!url) return { handled: false, record: null };
            content = { ...content, url, expressImgInfo: { ...content.expressImgInfo, emotionRemote: url } };
        }
        if (type === 'REPLY' || type === 'GIFTREPLY') {
            const info = parse(content.replyInfo || content.giftReplyInfo);
            if (!info) return { handled: false, record: null };
            content[type === 'REPLY' ? 'replyInfo' : 'giftReplyInfo'] = info;
        }
        return makeRecord(message, ext, user, type, content);
    }

    function normalizeHistory(message) {
        try {
            const result = normalize(message, true);
            if (result.handled) return result;
        } catch {}
        const ext = parse(message.ext || message.extInfo) || {};
        const user = parse(ext.user) || {};
        const attachment = parse(message.attachment);
        const originalType = String(attachment?.messageType || message.msgType || message.type || 'UNKNOWN').slice(0, 100);
        const preview = typeof attachment?.text === 'string' ? attachment.text : typeof message.body === 'string' ? message.body : '';
        return makeRecord(message, ext, user, 'NIM_UNKNOWN', {
            messageType: 'NIM_UNKNOWN',
            text: ('[未识别消息：' + originalType + '] ' + preview).trim(),
            originalType,
            wireType: message.type,
            rawBody: message.body ?? '',
            rawAttachment: message.attachment ?? ''
        });
    }

    function makeRecord(message, ext, user, type, content) {
        const ids = aliases(message);
        let time = Number(message.time || message.msgTime);
        if ((!ids.length && type !== 'NIM_UNKNOWN') || !Number.isFinite(time) || time <= 0) return { handled: false, record: null };
        if (time < 1e12) time *= 1000;
        const safeUser = { ...user, avatar: mediaUrl(user.avatar) };
        return { handled: true, record: {
            serverId: String(message.serverId || ''), channelId: String(message.channelId || ''),
            msgIdClient: String(message.msgIdClient || message.msgidClient || ''), msgIdServer: String(message.msgIdServer || ''),
            msgId: ids[0], msgTime: time, msgType: type,
            senderName: String(user.nickName || user.nickname || message.fromNick || '用户'),
            senderUserId: String(user.userId || user.id || ''), senderId: String(message.fromAccount || ''),
            extInfo: { ...ext, user: safeUser }, bodys: content
        } };
    }

    function createMemberFilter(getMemberData) {
        let roster;
        let ids;
        window.addEventListener?.('member-data-loaded', () => { roster = null; });
        return (ownerId, senderId, user) => {
            const id = String(senderId || '').trim();
            if (!id || id === '0' || id === '121569667') return false;
            if (id === String(ownerId || '') || Number(user?.roleId ?? user?.role) > 1) return true;
            const members = getMemberData?.() || [];
            if (roster !== members) {
                roster = members;
                ids = new Set(members.flatMap(item => [item.id, item.userId]).filter(Boolean).map(value => String(value).trim()));
            }
            return ids.has(id);
        };
    }

    features.memberRoomRealtime = { normalize, normalizeHistory, aliases, createMemberFilter };
})();
