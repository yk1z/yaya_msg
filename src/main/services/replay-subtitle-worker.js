const { CircularBuffer, OfflineRecognizer, Vad } = require('sherpa-onnx-node');
const { modelsById, getModelConfig } = require('./room-voice-models');
const { splitReplaySubtitleText, splitReplaySubtitleCues } = require('../../common/replay-subtitle-text');

const VAD_WINDOW = 512;
const MAX_SEGMENT_SECONDS = 20;
const VAD_BUFFER_SECONDS = 60;
const LEAD_IN_SECONDS = 0.30;
const NON_SPEECH_EVENTS = new Set(['music', 'applause', 'nospeech', 'laughter', 'cry', 'sneeze', 'breath', 'cough']);
const SUBTITLE_LANGUAGES = new Set([
    'zh', 'yue', 'zh-cn', 'zh-tw', 'zh-hk', 'chinese', 'mandarin', 'cantonese',
    'en', 'en-us', 'en-gb', 'english'
]);

function subtitleCues(result, start, end, useTimestamps) {
    const text = result.text?.trim();
    const language = result.lang?.replace(/^<\||\|>$/g, '').trim().toLowerCase();
    if (!text || (language && !SUBTITLE_LANGUAGES.has(language))) return [];
    const { tokens, timestamps } = result;
    if (!useTimestamps || !tokens?.length || tokens.length !== timestamps?.length) return splitReplaySubtitleCues(text, start, end);
    const first = start + timestamps[0];
    const last = start + timestamps[timestamps.length - 1];
    if (!Number.isFinite(first) || !Number.isFinite(last) || first < start || last < first || first >= end) {
        return splitReplaySubtitleCues(text, start, end);
    }
    const tokenParts = splitReplaySubtitleText(tokens.join(''));
    const timedStarts = [];
    let offset = 0;
    let partIndex = 0;
    for (let index = 0; index < tokens.length && partIndex < tokenParts.length; index++) {
        offset += tokens[index].length;
        while (partIndex < tokenParts.length && tokenParts[partIndex].offset < offset) {
            timedStarts.push(start + timestamps[index]);
            partIndex++;
        }
    }
    return splitReplaySubtitleCues(text, first, Math.min(end, last + 0.35), timedStarts);
}

let recognizer;
let vad;
let audioHistory;
let useTimestamps;
let samplesReceived = 0;
let previousSegmentEnd = 0;
process.parentPort.on('message', ({ data }) => {
    if (data.modelId) {
        const model = modelsById.get(data.modelId);
        const modelConfig = getModelConfig(model, data.modelDir);
        useTimestamps = Boolean(modelConfig.senseVoice || modelConfig.zipformerCtc);
        recognizer = new OfflineRecognizer({ featConfig: { sampleRate: data.sampleRate, featureDim: 80 }, modelConfig });
        vad = new Vad({
            sileroVad: {
                model: data.vadModelPath,
                threshold: 0.60,
                minSpeechDuration: 0.40,
                minSilenceDuration: 0.55,
                windowSize: VAD_WINDOW,
                maxSpeechDuration: 12
            },
            sampleRate: data.sampleRate,
            numThreads: 1,
            provider: 'cpu'
        }, VAD_BUFFER_SECONDS);
        audioHistory = new CircularBuffer((VAD_BUFFER_SECONDS + MAX_SEGMENT_SECONDS + 1) * data.sampleRate);
        process.parentPort.postMessage(null);
        return;
    }
    const { samples, sampleRate, final } = data;
    samplesReceived += samples.length;
    if (samples.length) audioHistory.push(samples);
    for (let offset = 0; offset < samples.length; offset += VAD_WINDOW) {
        const window = samples.subarray(offset, offset + VAD_WINDOW);
        if (window.length === VAD_WINDOW) {
            vad.acceptWaveform(window);
        } else {
            const padded = new Float32Array(VAD_WINDOW);
            padded.set(window);
            vad.acceptWaveform(padded);
        }
    }
    if (final) vad.flush();
    const cues = [];
    const maxSamples = MAX_SEGMENT_SECONDS * sampleRate;
    while (!vad.isEmpty()) {
        const segment = vad.front(false);
        vad.pop();
        const segmentEnd = Math.min(segment.start + segment.samples.length, samplesReceived);
        const leadInStart = Math.max(audioHistory.head(), previousSegmentEnd, segment.start - Math.round(LEAD_IN_SECONDS * sampleRate));
        previousSegmentEnd = segmentEnd;
        for (let start = segment.start; start < segmentEnd; start += maxSamples) {
            const end = Math.min(start + maxSamples, segmentEnd);
            const inputStart = start === segment.start ? Math.min(start, leadInStart) : start;
            const input = inputStart < audioHistory.head()
                ? segment.samples.subarray(start - segment.start, end - segment.start)
                : audioHistory.get(inputStart, end - inputStart, false);
            const stream = recognizer.createStream();
            stream.acceptWaveform({ samples: input, sampleRate });
            recognizer.decode(stream);
            const result = recognizer.getResult(stream);
            const event = result.event?.replace(/[^a-z]/gi, '').toLowerCase();
            if (NON_SPEECH_EVENTS.has(event)) continue;
            const cueStart = useTimestamps ? inputStart : start;
            cues.push(...subtitleCues(result, cueStart / sampleRate, end / sampleRate, useTimestamps));
        }
    }
    const excess = audioHistory.size() - VAD_BUFFER_SECONDS * sampleRate;
    if (excess > 0) audioHistory.pop(excess);
    process.parentPort.postMessage(cues);
});
