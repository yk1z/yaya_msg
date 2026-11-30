const BROWSER_FORBIDDEN_HEADERS = new Set(['host', 'user-agent', 'accept-language', 'origin', 'referer', 'cookie']);

function isBrowserFetchRuntime() {
    return typeof window !== 'undefined' && typeof document !== 'undefined';
}

function buildGetFetchInit(headers) {
    const signal = AbortSignal.timeout(15000);
    if (!isBrowserFetchRuntime()) return { headers, signal };
    const cleanHeaders = {};
    for (const [key, value] of Object.entries(headers || {})) {
        if (value == null || BROWSER_FORBIDDEN_HEADERS.has(key.toLowerCase())) continue;
        cleanHeaders[key] = value;
    }
    return { mode: 'cors', credentials: 'omit', referrerPolicy: 'no-referrer', headers: cleanHeaders, signal };
}

export function createNetfaceMethods({ postJson, createHeaders, apiError, onDiagnostic }) {
    const base = 'https://pocketapi.48.cn/netface/api/v1/';
    let sequence = 0;
    const diagnostic = (event, details) => { try { onDiagnostic?.({ event, ...details }); } catch {} };
    const id = (value, name) => {
        const result = String(value ?? '').trim();
        if (!/^\d{1,32}$/.test(result)) throw new Error(`无效的${name}`);
        return result;
    };
    async function request(path, payload, body, method = 'POST', attachAppInfo = false) {
        if (!payload.token) return { success: false, msg: '请先登录口袋48账号' };
        const headers = createHeaders(payload.token, payload.pa);
        headers.token = payload.token;
        if (attachAppInfo) body = { ...body, appInfo: headers.appInfo };
        const started = Date.now();
        const details = { requestId: `http-${started}-${++sequence}`, url: base + path, method };
        diagnostic('http-request', { ...details, request: { headers, body } });
        try {
            let response;
            let serverTime;
            if (method === 'GET') {
                const res = await fetch(base + path, buildGetFetchInit(headers));
                if (typeof res.text === 'function') {
                    const text = await res.text();
                    diagnostic('http-raw-response', { ...details, status: res.status,
                        headers: res.headers?.entries ? Object.fromEntries(res.headers.entries()) : undefined, responseText: text });
                    response = { status: res.status, data: JSON.parse(text) };
                } else response = { status: res.status, data: await res.json() };
                if (isBrowserFetchRuntime() && (res.status === 403 || res.status === 405 || res.status === 429 || res.status >= 500)) {
                    const httpError = new Error(`HTTP ${res.status}`);
                    httpError.httpStatus = res.status;
                    throw httpError;
                }
            } else {
                response = await postJson(base + path, body, headers, { largeNumbers: true, timeoutMs: 15000,
                    onResponse: raw => {
                        diagnostic('http-raw-response', { ...details, ...raw });
                        if ((path === 'user/reservation/info' || path === 'user/tp/balance') && Number(raw.headers?.age ?? 0) === 0) {
                            const time = Date.parse(raw.headers?.date || '');
                            if (Number.isSafeInteger(time) && time > 0) serverTime = time;
                        }
                    } });
            }
            diagnostic('http-response', { ...details, response, elapsedMilliseconds: Date.now() - started });
            if (response.status === 200 && response.data?.status === 200) {
                return { success: true, content: response.data.content, ...(serverTime ? { serverTime } : {}) };
            }
            const failure = apiError(response, '云握手请求失败');
            if (path === 'user/reservation' && response.status === 200 && response.data?.status != null
                && Number.isInteger(Number(response.data.status)) && Number(response.data.status) !== 200) {
                const notOpen = /^(?:(?:当前|该场次|本场|云握手)?(?:预约|预约时间|预约通道|场次)?(?:尚未|暂未|还未|还没|未)(?:开放(?:预约)?|开始(?:预约)?|到预约时间)|(?:还)?未到预约时间|预约时间未到)(?:[，,。！!\s]|$)/.test(failure.msg);
                if (notOpen) return { ...failure, code: 'NETFACE_RESERVATION_NOT_OPEN' };
            }
            return failure;
        } catch (error) {
            diagnostic('http-error', { ...details, error, elapsedMilliseconds: Date.now() - started });
            throw error;
        }
    }
    return {
        fetchNetfaceActivities: (p = {}) => request('user/tp/ticket_info', p, {}),
        fetchNetfaceEvents: (p = {}) => request('user/reservation/info', p, { ticketId: id(p.ticketId ?? '0', '活动 ID') }),
        fetchNetfaceBalance: (p = {}) => request('user/tp/balance', p, { ticketId: id(p.ticketId ?? '0', '活动 ID') }),
        fetchNetfaceWait: (p = {}) => {
            if (!Array.isArray(p.eventIds) || !p.eventIds.length || p.eventIds.length > 100) throw new Error('请选择有效的预约');
            return request('user/batch/balancetime', p, { eventIds: p.eventIds.map(v => id(v, '场次 ID')) });
        },
        reserveNetface: (p = {}) => {
            if (!Number.isInteger(p.tpNum) || p.tpNum < 1 || p.tpNum > 999) throw new Error('握手资格数量须为 1–999 的整数');
            return request('user/reservation', p, { eventId: id(p.eventId, '场次 ID'), tpNum: p.tpNum });
        },
        cancelNetface: (p = {}) => request('user/reservation/cancel', p, { eventId: id(p.eventId, '场次 ID') }),
        joinNetface: (p = {}) => request('user/join/room', p, { eventId: id(p.eventId, '场次 ID') }),
        quitNetface: (p = {}) => request('user/quit', p, { eventId: id(p.eventId, '场次 ID') }),
        activateNetfaceKey: (p = {}) => {
            const tpKey = String(p.tpKey || '').trim();
            if (!tpKey || tpKey.length > 256) throw new Error('请输入有效的兑换码');
            return request('user/act/key', p, { ticketId: id(p.ticketId ?? '0', '活动 ID'), tpKey }, 'POST', true);
        },
        fetchNetfaceHistory: (p = {}) => request('user/act/log', p, { ticketId: id(p.ticketId ?? '0', '活动 ID'), next: Math.max(0, Math.trunc(Number(p.next) || 0)) }),
        fetchNetfaceRtcConfig: (p = {}) => request('zego/config?sdkVer=v2', p, null, 'GET')
    };
}
