function splitReplaySubtitleText(text) {
    const parts = [];
    let start = 0;
    function finish(end) {
        const raw = text.slice(start, end);
        const trimmed = raw.trim();
        if (trimmed) parts.push({ text: trimmed, offset: start + raw.length - raw.trimStart().length });
    }
    for (const match of text.matchAll(/[，。！？；、：…,.!?;:]/gu)) {
        const [mark] = match;
        const index = match.index;
        const before = text[index - 1] || '';
        const after = text[index + 1] || '';
        if (/[.,:]/.test(mark) && /\d/.test(before) && /\d/.test(after)) continue;
        if (mark === '.' && /[a-z]/i.test(before) && /[a-z]/i.test(after)) continue;
        finish(index);
        start = index + mark.length;
    }
    finish(text.length);
    return parts;
}

function visibleSubtitleText(text) {
    const unknown = /<unk>|\[unk\]|\uFFFD/gi;
    const unknownCount = (text.match(unknown) || []).length;
    const visible = text.replace(unknown, '').replace(/\s{2,}/g, ' ').trim();
    const letters = visible.match(/\p{L}/gu) || [];
    if (letters.length <= unknownCount || letters.some(letter => !/[\p{Script=Han}\p{Script=Latin}]/u.test(letter))) return '';
    return visible;
}

function splitReplaySubtitleCues(text, start, end, timedStarts) {
    const parts = splitReplaySubtitleText(text);
    if (!parts.length || !Number.isFinite(start) || !Number.isFinite(end) || end <= start) return [];
    if (parts.length === 1) {
        const text = visibleSubtitleText(parts[0].text);
        return text ? [{ text, start, end }] : [];
    }

    const timestampsMatch = timedStarts?.length === parts.length && timedStarts[0] >= start
        && timedStarts.at(-1) < end
        && timedStarts.every((time, index) => Number.isFinite(time) && (index === 0 || time > timedStarts[index - 1]));
    const duration = end - start;
    const minimum = Math.min(0.25, duration / parts.length);
    const proportionalDuration = duration - minimum * parts.length;
    const totalWeight = parts.reduce((sum, part) => sum + part.text.length, 0);
    let previousEnd = start;
    let weight = 0;
    return parts.map((part, index) => {
        const partStart = timestampsMatch ? timedStarts[index] : previousEnd;
        weight += part.text.length;
        const partEnd = index === parts.length - 1 ? end
            : timestampsMatch ? timedStarts[index + 1] : start + minimum * (index + 1) + proportionalDuration * weight / totalWeight;
        previousEnd = partEnd;
        return { text: visibleSubtitleText(part.text), start: partStart, end: partEnd };
    }).filter(part => part.text);
}

module.exports = { splitReplaySubtitleText, splitReplaySubtitleCues };
