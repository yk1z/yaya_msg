const path = require('node:path');

function modelScope(repo) {
    return `https://modelscope.cn/models/${repo}/resolve/master/`;
}

function huggingFace(repo, revision) {
    return `https://huggingface.co/${repo}/resolve/${revision}/`;
}

const DEFAULT_MODEL_ID = 'sensevoice-small-int8-2024-07-17';

const models = [
    {
        id: DEFAULT_MODEL_ID,
        name: 'SenseVoice Small',
        sources: [
            modelScope('WEAAEW/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17'),
            huggingFace('csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17', '6a65851692da9706cbddfac66ea9b96ebb1dee21')
        ],
        files: [
            ['tokens.txt', 315894, 'f449eb28dc567533d7fa59be34e2abca8784f771850c78a47fb731a31429a1dc'],
            ['model.int8.onnx', 239233841, 'c71f0ce00bec95b07744e116345e33d8cbbe08cef896382cf907bf4b51a2cd51']
        ],
        configure: file => ({
            tokens: file('tokens.txt'),
            senseVoice: { model: file('model.int8.onnx'), language: 'auto', useInverseTextNormalization: 1 }
        })
    },
    {
        id: 'zipformer-small-zh-int8-2025-07-16',
        name: 'Zipformer Small',
        sources: [
            modelScope('csukuangfj/sherpa-onnx-zipformer-ctc-small-zh-int8-2025-07-16'),
            huggingFace('csukuangfj/sherpa-onnx-zipformer-ctc-small-zh-int8-2025-07-16', '220fccc064f49a904d0db9500e4d7e50a9da2490')
        ],
        files: [
            ['tokens.txt', 13366, '6fed8c6c248516f38e7faa19404b57413e8ce259f1cbc1fa4aebc86eac32fdfd'],
            ['model.int8.onnx', 62666860, '32e5f17cc9a77d480f8d94bda97b7cc7a40965b6651b35385813f561a74129c8']
        ],
        configure: file => ({ tokens: file('tokens.txt'), zipformerCtc: { model: file('model.int8.onnx') } })
    },
    {
        id: 'qwen3-asr-0.6b-int8-2026-03-25',
        name: 'Qwen3-ASR 0.6B',
        sources: [
            modelScope('zengshuishui/Qwen3-ASR-onnx'),
            huggingFace('csukuangfj2/sherpa-onnx-qwen3-asr-0.6B-int8-2026-03-25', '68818b2313fe77bd06f6a7c5068ff3ef59d02b8a')
        ],
        files: [
            ['tokenizer/merges.txt', 1671853, '8831e4f1a044471340f7c0a83d7bd71306a5b867e95fd870f74d0c5308a904d5'],
            ['tokenizer/tokenizer_config.json', 12487, '4942d005604266809309cabc9f4e9cb89ce855d59b14681fdc0e1cc62ea26c4c'],
            ['tokenizer/vocab.json', 2776833, 'ca10d7e9fb3ed18575dd1e277a2579c16d108e32f27439684afa0e10b1440910'],
            ['conv_frontend.onnx', 44148281, 'd22dc4423e0940e49884e903d2ea2f7e5567c14fc1aed97e4e26d6b8f208ef9e', 'model_0.6B/conv_frontend.onnx'],
            ['encoder.int8.onnx', 182491662, '60748d3e6744a57c9c91e1b17424a6c2990567e8adceb0783940c03ed98fa9d9', 'model_0.6B/encoder.int8.onnx'],
            ['decoder.int8.onnx', 755914231, '4f6885be5959ae26af3089d38ee7972c5fafbeeb1cf8d5e76eab6d8b61ca5771', 'model_0.6B/decoder.int8.onnx']
        ],
        segmentSeconds: 25,
        configure: file => ({
            qwen3Asr: {
                convFrontend: file('conv_frontend.onnx'),
                encoder: file('encoder.int8.onnx'),
                decoder: file('decoder.int8.onnx'),
                tokenizer: file('tokenizer')
            }
        })
    },
    {
        id: 'fun-asr-nano-2512-int8',
        name: 'Fun-ASR-Nano-2512',
        sources: [modelScope('zengshuishui/FunASR-nano-onnx')],
        files: [
            ['Qwen3-0.6B/merges.txt', 1671853, '8831e4f1a044471340f7c0a83d7bd71306a5b867e95fd870f74d0c5308a904d5'],
            ['Qwen3-0.6B/vocab.json', 2776833, 'ca10d7e9fb3ed18575dd1e277a2579c16d108e32f27439684afa0e10b1440910'],
            ['Qwen3-0.6B/tokenizer.json', 11422654, 'aeb13307a71acd8fe81861d94ad54ab689df773318809eed3cbe794b4492dae4'],
            ['embedding.int8.onnx', 155583106, 'a05d2816e284fcca29a5dccb2c14b9edeb638fd983a84cd4a447248889b6a408'],
            ['encoder_adaptor.int8.onnx', 238277200, 'd0246c823f2c34133ae0efee395d8a189c8f92643e3432f866939ee34d34492c'],
            ['llm.int8.onnx', 600025527, '80a8f9734595f5e0769ff866775f55965fb9ea68125d6af7b62eba2a70ad24ff', 'llm_int8/llm.int8.onnx']
        ],
        segmentSeconds: 25,
        configure: file => ({
            funasrNano: {
                encoderAdaptor: file('encoder_adaptor.int8.onnx'),
                llm: file('llm.int8.onnx'),
                embedding: file('embedding.int8.onnx'),
                tokenizer: file('Qwen3-0.6B')
            }
        })
    },
    {
        id: 'whisper-large-v3-turbo-int8',
        name: 'Whisper Large V3 Turbo',
        sources: [
            modelScope('pengzhendong/sherpa-onnx-whisper-turbo'),
            huggingFace('csukuangfj/sherpa-onnx-whisper-turbo', '2ca6ff69fc878651b770880507669577ac41c2ff')
        ],
        files: [
            ['turbo-tokens.txt', 816730, 'b34b360dbb493e781e479794586d661700670d65564001f23024971d1f2fa126'],
            ['turbo-encoder.int8.onnx', 674716297, 'b02dcdf54f348741e93fe732b67d933c8dcb6735655f710640143081db38878b'],
            ['turbo-decoder.int8.onnx', 361080764, '20accd02388482eb3a46bd615631adfdc85e1eb2c7db9ea3f02a40ffe6b81547']
        ],
        segmentSeconds: 25,
        configure: file => ({
            tokens: file('turbo-tokens.txt'),
            whisper: { encoder: file('turbo-encoder.int8.onnx'), decoder: file('turbo-decoder.int8.onnx'), task: 'transcribe' }
        })
    }
].map(model => ({
    ...model,
    files: model.files.map(([name, size, sha256, modelScopeName]) => ({ name, size, sha256, modelScopeName })),
    size: model.files.reduce((total, [, size]) => total + size, 0)
}));

const modelsById = new Map(models.map(model => [model.id, model]));

function getModelConfig(model, directory) {
    return {
        tokens: '',
        ...model.configure(name => path.join(directory, name)),
        numThreads: 1,
        provider: 'cpu'
    };
}

module.exports = { DEFAULT_MODEL_ID, models, modelsById, getModelConfig };
