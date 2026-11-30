const { OfflineRecognizer } = require('sherpa-onnx-node');
const { modelsById, getModelConfig } = require('./room-voice-models');

process.parentPort.once('message', ({ data: { modelId, modelDir, samples, sampleRate } }) => {
    const model = modelsById.get(modelId);
    const recognizer = new OfflineRecognizer({
        featConfig: { sampleRate, featureDim: 80 },
        modelConfig: getModelConfig(model, modelDir)
    });
    const segmentSize = model.segmentSeconds ? model.segmentSeconds * sampleRate : samples.length;
    const texts = [];
    for (let start = 0; start < samples.length; start += segmentSize) {
        const stream = recognizer.createStream();
        stream.acceptWaveform({ samples: samples.subarray(start, start + segmentSize), sampleRate });
        recognizer.decode(stream);
        const text = recognizer.getResult(stream).text?.trim();
        if (text) texts.push(text);
    }
    process.parentPort.postMessage(texts.join('\n'));
});
