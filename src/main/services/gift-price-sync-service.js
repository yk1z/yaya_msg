'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const bundled = require('../../common/gift-prices.snapshot');
const { validateSnapshot, findIdentity } = require('../../common/gift-pricing');
const SOURCE_URL = 'https://gnz.hk/api/gift/prices';

const { catalogRows, withOfficialPrices } = require('../../common/gift-price-catalog');
const HOUR = 3600000;

async function readOfficial(memberId) {
    const settings = require('./settings-service');
    const token = settings.getToken();
    if (!token) return [];
    const { p48ClientProfile: clientProfile, p48ClientDeviceId: deviceId } = settings.readSettings();
    const { generatePa } = await import('../../common/pocket-pa-node.mjs');
    const { fetchOfficialGiftCatalog } = await import('../../common/pocket-runtime.mjs');
    const receiver = /^[1-9]\d{0,19}$/.test(String(memberId)) ? String(memberId) : '113443136';
    const results = await Promise.allSettled([5, 0].map(businessCode => fetchOfficialGiftCatalog({
        token, pa: generatePa(), clientProfile, deviceId, memberId: receiver, businessCode
    })));
    return results.flatMap(result => result.status === 'fulfilled' ? catalogRows(result.value) : []);
}

function createGiftPriceSyncService({ readLocal = () => bundled, readCache = () => null,
    writeCache = () => {}, fetchImpl = globalThis.fetch, fetchOfficial, now = Date.now } = {}) {
    let pending, lastAttempt = 0;
    async function readRemote() {
        const response = await fetchImpl(SOURCE_URL, { credentials: 'omit', redirect: 'error',
            headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(8000) });
        if (!response.ok) throw new Error('价格同步接口暂不可用');
        const raw = await response.text();
        if (raw.length > 5000000) throw new Error('价格数据过大');
        return validateSnapshot(JSON.parse(raw));
    }
    async function sync({ force = false, memberId } = {}) {
        if (pending) return pending;
        pending = (async () => {
            const local = validateSnapshot(readLocal());
            let cache;
            try { cache = readCache(); if (cache) validateSnapshot(cache.snapshot); } catch (_) { cache = null; }
            let snapshot = cache && Date.parse(cache.snapshot.updatedAt) >= Date.parse(local.updatedAt) ? cache.snapshot : local;
            const fallback = () => ({ success: true, snapshot, online: false, source: cache ? 'cache' : 'local',
                msg: '暂未连接到价格同步服务，已使用本地价格库' });
            if (!force && cache?.checkedAt && (!fetchOfficial || cache.version === 2) && now() - cache.checkedAt < HOUR) {
                return { success: true, snapshot, online: true, source: 'cache' };
            }
            if (!force && lastAttempt && now() - lastAttempt < HOUR) return fallback();
            lastAttempt = now();
            const [official, remote] = await Promise.all([
                (async () => catalogRows(await fetchOfficial?.(memberId)))().catch(() => []),
                readRemote().catch(() => null)
            ]);
            if (!remote && !official.length) return fallback();
            if (remote && Date.parse(remote.updatedAt) >= Date.parse(snapshot.updatedAt)) {
                const prior = snapshot.prices.filter(row => row.source === 'official' && !findIdentity(remote.prices, row));
                snapshot = withOfficialPrices(remote, prior, Date.parse(remote.updatedAt));
            }
            if (official.length) snapshot = withOfficialPrices(snapshot, official, now());
            writeCache({ version: 2, checkedAt: now(), snapshot });
            return { success: true, snapshot, online: true, source: official.length ? 'official' : 'remote' };
        })();
        try { return await pending; } finally { pending = null; }
    }
    return { sync };
}

let shared;
function syncGiftPrices(payload) {
    if (!shared) {
        const { internalDataDir } = require('../../common/storage-paths').ensureStoragePaths();
        const cacheFile = path.join(internalDataDir, 'gift-prices-v1.json');
        shared = createGiftPriceSyncService({
            fetchOfficial: readOfficial,
            readLocal() {
                const source = path.join(__dirname, '../../../server/gift/prices.json');
                if (!fs.existsSync(source)) return bundled;
                const prices = JSON.parse(fs.readFileSync(source, 'utf8')).map(row => ({ ...row, source: row.source || 'catalog' }));
                const rules = bundled.rules;
                const revision = crypto.createHash('sha256').update(JSON.stringify({ entries: prices, rules })).digest('hex');
                return revision === bundled.revision ? bundled : { ...bundled, prices, revision, updatedAt: fs.statSync(source).mtime.toISOString() };
            },
            readCache: () => fs.existsSync(cacheFile) ? JSON.parse(fs.readFileSync(cacheFile, 'utf8')) : null,
            writeCache(value) {
                fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
                const tempPath = `${cacheFile}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
                try {
                    fs.writeFileSync(tempPath, JSON.stringify(value), 'utf8');
                    fs.renameSync(tempPath, cacheFile);
                } catch (error) {
                    try {
                        if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath);
                    } catch (_) {
                    }
                    throw error;
                }
            }
        });
    }
    return shared.sync({ force: payload?.force === true, memberId: payload?.memberId });
}
module.exports = { createGiftPriceSyncService, syncGiftPrices, SOURCE_URL };
