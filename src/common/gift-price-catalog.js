'use strict';
const { createHash } = require('node:crypto');
const { validateSnapshot, isScoringGift } = require('./gift-pricing');

function catalogRows(groups) {
    const rows = new Map();
    for (const group of Array.isArray(groups) ? groups : [groups]) {
        if (Number(group?.typeId) === 888) continue;
        const gifts = Array.isArray(group?.giftList) ? group.giftList : [group];
        for (const g of gifts) {
            if (!g || Number(g.typeId) === 888 || Number(g.isPocketGift || 0) !== 0 || isScoringGift(g)) continue;
            const rawId = g.giftId ?? g.id;
            const id = String(rawId ?? '').trim();
            const name = String(g.giftName ?? g.name ?? '').trim();
            const raw = g.money ?? g.cost;
            if (typeof rawId === 'number' && !Number.isSafeInteger(rawId)) continue;
            if (!/^[1-9]\d{0,31}$/.test(id) || !name || name.length > 200 || !/^\d+$/.test(String(raw)) || !Number.isSafeInteger(Number(raw))) continue;
            const key = id + ':' + name;
            const cost = Number(raw);
            if (rows.has(key) && rows.get(key)?.cost !== cost) rows.set(key, null);
            else rows.set(key, { id, name, cost, source: 'official' });
        }
    }
    return [...rows.values()].filter(Boolean);
}

function withOfficialPrices(base, rows, updatedAt) {
    const prices = new Map(base.prices.map(p => [p.id + ':' + p.name, p]));
    let changed = false;
    for (const row of catalogRows(rows)) {
        const key = row.id + ':' + row.name;
        const previous = prices.get(key);
        if (previous?.cost === row.cost) continue;
        prices.set(key, previous ? { ...previous, ...row, requiresDateReview: true } : row);
        changed = true;
    }
    if (!changed) return base;
    const entries = [...prices.values()];
    const revision = createHash('sha256').update(JSON.stringify({ entries, rules: base.rules })).digest('hex');
    const time = Math.max(Date.parse(base.updatedAt), Number(updatedAt));
    return validateSnapshot({ ...base, prices: entries, revision, updatedAt: new Date(time).toISOString() });
}

function createPriceReader(store, base, now = Date.now) {
    let cached = base, nextRead = 0;
    return () => {
        if (now() < nextRead) return cached;
        nextRead = now() + 60000;
        try {
            const state = store.state('giftPrices');
            if (state?.prices?.length && Number.isSafeInteger(state.updatedAt) && state.updatedAt >= Date.parse(base.updatedAt)) {
                cached = withOfficialPrices(base, state.prices, state.updatedAt);
            }
        } catch {
            nextRead = now() + 5000;
        }
        return cached;
    };
}

module.exports = { catalogRows, withOfficialPrices, createPriceReader };
