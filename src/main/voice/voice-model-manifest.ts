/**
 * Speech model catalogue (design §5.10).
 *
 * Models are never put in the installer. They are downloaded on demand after
 * the user reads the size, the language list and the licence.
 *
 * Every file carries its own SHA-256, and every URL is pinned to one model
 * revision, so a download either produces the exact bytes recorded here or it
 * is refused. `VoiceModelManager` will not download an entry whose checksum is
 * empty, so an unverified model can never reach a user.
 *
 * Sherpa entries are streaming transducers with the same four roles. Unified
 * audio entries provide their own model files to a separate inference worker.
 * The Sherpa files are stored under fixed local names, whatever they are called upstream.
 *
 * How to record a checksum: download the file from the exact pinned URL and
 * run `shasum -a 256` on it. Never copy a hash from a branch page such as
 * `main`: upstream can change the file after the pinned revision. Do not use
 * the Hugging Face tree API `oid` for small files either: it is a git blob
 * SHA-1. Only `lfs.oid` is a SHA-256. To check the whole catalogue against the
 * network, run:
 *   VOICE_MANIFEST_ONLINE=1 pnpm test:main src/main/voice/voice-model-manifest.online.test.ts
 */

import type { VoiceModelManifestEntry } from '../../shared/voice'

const GB = 1024 * 1024 * 1024

/**
 * Pinned revisions. Never use a branch name here: a moving branch would break
 * every checksum below.
 */
const ZIPFORMER_EN =
  'https://huggingface.co/csukuangfj/sherpa-onnx-streaming-zipformer-en-2023-06-26/resolve/' +
  '672fbf1b30579d6585301139bb363f42a0ad4a24'
const FAST_CONFORMER_EN =
  'https://huggingface.co/csukuangfj/sherpa-onnx-nemo-streaming-fast-conformer-transducer-en-480ms-int8/resolve/' +
  'df8ed95e44a70924450381e610770f9d656d1e15'
const NEMOTRON_EN =
  'https://huggingface.co/csukuangfj2/sherpa-onnx-nemotron-speech-streaming-en-0.6b-560ms-int8-2026-04-25/resolve/' +
  '52056fdc070914a48dcd68b31b44d6a6f5b85902'

/** All entries use these local names, so the worker never has to guess. */
const ROLES = {
  encoder: 'encoder.onnx',
  decoder: 'decoder.onnx',
  joiner: 'joiner.onnx',
  tokens: 'tokens.txt',
} as const

export const VOICE_MODEL_MANIFEST: VoiceModelManifestEntry[] = [
  {
    id: 'sherpa-streaming-zipformer-en',
    label: 'English — small',
    description: 'Fast and light. Good for task commands and short dictation.',
    languages: ['en'],
    license: 'Apache-2.0',
    licenseUrl: 'https://github.com/k2-fsa/sherpa-onnx/blob/master/LICENSE',
    minMemoryBytes: 2 * GB,
    files: [
      {
        name: ROLES.encoder,
        url: `${ZIPFORMER_EN}/encoder-epoch-99-avg-1-chunk-16-left-128.int8.onnx`,
        sha256: '563fde436d16cf7607cf408cd6b30909819d03162652ef389c2450ced3f45ac1',
        sizeBytes: 71_083_163,
      },
      {
        name: ROLES.decoder,
        url: `${ZIPFORMER_EN}/decoder-epoch-99-avg-1-chunk-16-left-128.onnx`,
        sha256: '7bf787f90b194b307e5a4ad6a34fadb4e748304c35f78a8d66358a05b13ee6ef',
        sizeBytes: 2_092_621,
      },
      {
        name: ROLES.joiner,
        url: `${ZIPFORMER_EN}/joiner-epoch-99-avg-1-chunk-16-left-128.int8.onnx`,
        sha256: 'd944208d660d67c8d72cd2acaeac971fa5ceb8c80e76c1968148846fedd6e297',
        sizeBytes: 259_335,
      },
      {
        name: ROLES.tokens,
        url: `${ZIPFORMER_EN}/tokens.txt`,
        sha256: '49e3c2646595fd907228b3c6787069658f67b17377c60aeb8619c4551b2316fb',
        sizeBytes: 5_048,
      },
    ],
    roles: { ...ROLES },
  },

  {
    id: 'nemo-fast-conformer-en-480ms',
    label: 'English — balanced',
    description: 'NVIDIA FastConformer, 480 ms chunks. Better words for free dictation.',
    languages: ['en'],
    license: 'CC-BY-4.0',
    licenseUrl: 'https://huggingface.co/nvidia/stt_en_fastconformer_hybrid_large_streaming_multi',
    minMemoryBytes: 2 * GB,
    files: [
      {
        name: ROLES.encoder,
        url: `${FAST_CONFORMER_EN}/encoder.int8.onnx`,
        sha256: '100c5616929a131b5b3c8c8ab0d83aaba2cdcae163acd8d190b4e5ffa5f7d051',
        sizeBytes: 131_507_603,
      },
      {
        name: ROLES.decoder,
        url: `${FAST_CONFORMER_EN}/decoder.int8.onnx`,
        sha256: '4f04431988472f8c7b815f942aa6901976929c9e22353029681fcdb262da0164',
        sizeBytes: 3_955_864,
      },
      {
        name: ROLES.joiner,
        url: `${FAST_CONFORMER_EN}/joiner.int8.onnx`,
        sha256: 'd2d8e7290a6a8245a83ed211aa0dd8cdf8effb8a7c64fe392399561111b52f30',
        sizeBytes: 1_408_182,
      },
      {
        name: ROLES.tokens,
        url: `${FAST_CONFORMER_EN}/tokens.txt`,
        sha256: '618dc110fc2213886b52e063ff42329bbdf37a266ca7705184090fa5f39f3131',
        sizeBytes: 11_896,
      },
    ],
    roles: { ...ROLES },
  },

  {
    id: 'nemotron-streaming-en-560ms',
    label: 'English — most accurate',
    description:
      'NVIDIA Nemotron 0.6B, 560 ms chunks. Writes normal capitals and punctuation. Large, and it needs a fast computer.',
    languages: ['en'],
    license: 'NVIDIA Open Model License',
    licenseUrl: 'https://huggingface.co/nvidia/nemotron-speech-streaming-en-0.6b',
    minMemoryBytes: 4 * GB,
    files: [
      {
        name: ROLES.encoder,
        url: `${NEMOTRON_EN}/encoder.int8.onnx`,
        sha256: '7d932213491ad355c6e5576705dc3494731a52af87d7a1b954559340147909d8',
        sizeBytes: 652_916_849,
      },
      {
        name: ROLES.decoder,
        url: `${NEMOTRON_EN}/decoder.int8.onnx`,
        sha256: '0be9702c2f427a2b6bb241d298e0d3836a558de1f5b9fd3018f1cce6e2b3fa98',
        sizeBytes: 7_257_753,
      },
      {
        name: ROLES.joiner,
        url: `${NEMOTRON_EN}/joiner.int8.onnx`,
        sha256: 'a35eac38a22ebceb04d230ed7afe0d68f446ba6914a036b97f14fece95967e23',
        sizeBytes: 1_735_862,
      },
      {
        name: ROLES.tokens,
        url: `${NEMOTRON_EN}/tokens.txt`,
        sha256: 'dc0b4584ab2e4ddbf888425c076c61b736e7356a015250db7d307e6f1a8188ff',
        sizeBytes: 8_952,
      },
    ],
    roles: { ...ROLES },
  },

  {
    id: 'lfm3-audio-2b-mlx-4bit',
    family: 'lfm3-audio-mlx',
    label: 'LFM3 Audio 2B — Apple Silicon',
    description: 'Unified speech input and speech output. When selected, the top-right microphone is a voice conversation with LFM3: chat, ask questions or manage tasks; it answers out loud.',
    languages: ['ar', 'da', 'de', 'el', 'en', 'fi', 'fr', 'he', 'it', 'ja', 'ko', 'nl', 'pl', 'pt', 'es', 'sv', 'tr', 'zh'],
    license: 'LFM Open License v1.0',
    licenseUrl: 'https://huggingface.co/LiquidAI/LFM3-Audio-2B-MLX-4bit/blob/main/LICENSE',
    minMemoryBytes: 8 * GB,
    files: [
      { name: 'model.safetensors', url: 'https://huggingface.co/LiquidAI/LFM3-Audio-2B-MLX-4bit/resolve/f73a8a6666f3160377d20b4119035b23d6533cc6/model.safetensors', sha256: 'ac01db0824e35fcfa15373ea2702ae383450b60c1e8c887f8f528766d21486f7', sizeBytes: 1_584_638_733 },
      { name: 'audio_tokenizer/model.safetensors', url: 'https://huggingface.co/LiquidAI/LFM3-Audio-2B-MLX-4bit/resolve/f73a8a6666f3160377d20b4119035b23d6533cc6/audio_tokenizer/model.safetensors', sha256: '45984a872fdcf0b94cd0ec68822bbf26f0c6fcb580cfaba0f7fa3ee60355137f', sizeBytes: 147_143_540 },
      { name: 'audio_tokenizer/config.json', url: 'https://huggingface.co/LiquidAI/LFM3-Audio-2B-MLX-4bit/resolve/f73a8a6666f3160377d20b4119035b23d6533cc6/audio_tokenizer/config.json', sha256: '13ac10473c6cf45618a3e9603f529c889683c9e28fa77e0d4f0ca6e686d0cbf4', sizeBytes: 801 },
      { name: 'model.safetensors.index.json', url: 'https://huggingface.co/LiquidAI/LFM3-Audio-2B-MLX-4bit/resolve/f73a8a6666f3160377d20b4119035b23d6533cc6/model.safetensors.index.json', sha256: 'ec567254f66b8c577cb163c911e9398fa63f523a017ce68ed9c3ccc9efe4fb92', sizeBytes: 69_858 },
      { name: 'tokenizer.json', url: 'https://huggingface.co/LiquidAI/LFM3-Audio-2B-MLX-4bit/resolve/f73a8a6666f3160377d20b4119035b23d6533cc6/tokenizer.json', sha256: '41927bd314d17d7d7fadb44e10cd0919f7b71528d7741596d8cbd15c6945ec44', sizeBytes: 17_908_634 },
      { name: 'tokenizer_config.json', url: 'https://huggingface.co/LiquidAI/LFM3-Audio-2B-MLX-4bit/resolve/f73a8a6666f3160377d20b4119035b23d6533cc6/tokenizer_config.json', sha256: '42f2b5f6d78447d5643e7390eb1b49e5d4fcacbb8eb4d6652f2dc9760caf1b0e', sizeBytes: 675 },
      { name: 'special_tokens_map.json', url: 'https://huggingface.co/LiquidAI/LFM3-Audio-2B-MLX-4bit/resolve/f73a8a6666f3160377d20b4119035b23d6533cc6/special_tokens_map.json', sha256: '7946f864cbfb62a1b041bda937244210a1a87f4a6cab3a48b791131b2cd57f88', sizeBytes: 92 },
      { name: 'config.json', url: 'https://huggingface.co/LiquidAI/LFM3-Audio-2B-MLX-4bit/resolve/f73a8a6666f3160377d20b4119035b23d6533cc6/config.json', sha256: '13735a2a1f8b3f851b1408b347ad2e7fc4693878a0811f99369dbe1b25b19ae2', sizeBytes: 13_890 },
      { name: 'processor_config.json', url: 'https://huggingface.co/LiquidAI/LFM3-Audio-2B-MLX-4bit/resolve/f73a8a6666f3160377d20b4119035b23d6533cc6/processor_config.json', sha256: 'c5cbf344413ace2f8a8d3518f7eaf1a64c9bea9767999a6ad8266e8d7dca5666', sizeBytes: 773 },
      { name: 'preprocessor_config.json', url: 'https://huggingface.co/LiquidAI/LFM3-Audio-2B-MLX-4bit/resolve/f73a8a6666f3160377d20b4119035b23d6533cc6/preprocessor_config.json', sha256: '6c991f650c2ec718ffe752c78ac2af66b2085b05b25bff3b8fef57310cc100ee', sizeBytes: 466 },
      { name: 'generation_config.json', url: 'https://huggingface.co/LiquidAI/LFM3-Audio-2B-MLX-4bit/resolve/f73a8a6666f3160377d20b4119035b23d6533cc6/generation_config.json', sha256: 'fa4a9e00378a7c93d199787e6a219bdf48d4bbe85f563b6450c461de5f394853', sizeBytes: 382 },
      { name: 'chat_template.jinja', url: 'https://huggingface.co/LiquidAI/LFM3-Audio-2B-MLX-4bit/resolve/f73a8a6666f3160377d20b4119035b23d6533cc6/chat_template.jinja', sha256: '8769fc2ac03684665a009b1908fee359e418329019dd83dbc57152167e448099', sizeBytes: 9_328 },
      { name: 'modeling_lfm3_audio.py', url: 'https://huggingface.co/LiquidAI/LFM3-Audio-2B-MLX-4bit/resolve/f73a8a6666f3160377d20b4119035b23d6533cc6/modeling_lfm3_audio.py', sha256: '8d7225d892b8b09edbe2285a8add883ce46e28c4027edc2b8c59b501eeadb9e0', sizeBytes: 91_241 },
      { name: 'processing_lfm3_audio.py', url: 'https://huggingface.co/LiquidAI/LFM3-Audio-2B-MLX-4bit/resolve/f73a8a6666f3160377d20b4119035b23d6533cc6/processing_lfm3_audio.py', sha256: 'fc87b2d078f292cb45a317395f9dc69aefb98ac383ae68cc16686025e87bbc38', sizeBytes: 18_723 },
      { name: 'modeling_lfm3.py', url: 'https://huggingface.co/LiquidAI/LFM3-Audio-2B-MLX-4bit/resolve/f73a8a6666f3160377d20b4119035b23d6533cc6/modeling_lfm3.py', sha256: 'e8cd5254ea99ce6bd731b57b10908c2e8b5010ce8315341f895a38484885eeab', sizeBytes: 42_359 },
      { name: 'modeling_liquid_codec.py', url: 'https://huggingface.co/LiquidAI/LFM3-Audio-2B-MLX-4bit/resolve/f73a8a6666f3160377d20b4119035b23d6533cc6/modeling_liquid_codec.py', sha256: '5ca87e1b6e0549b40dc90fad5ee9d55620e9defb78c67e19c5937208c8e14f74', sizeBytes: 17_884 },
      { name: 'configuration_lfm3.py', url: 'https://huggingface.co/LiquidAI/LFM3-Audio-2B-MLX-4bit/resolve/f73a8a6666f3160377d20b4119035b23d6533cc6/configuration_lfm3.py', sha256: '176cced35657aedfea7d7002221360582d1c05fcaca882c21508bc3a73b282e5', sizeBytes: 6_113 },
      { name: 'configuration_lfm3_audio.py', url: 'https://huggingface.co/LiquidAI/LFM3-Audio-2B-MLX-4bit/resolve/f73a8a6666f3160377d20b4119035b23d6533cc6/configuration_lfm3_audio.py', sha256: '820dd7b7aaf5c70677569b282ba4e3c31866a03e25c06d5744ba6e0b465e9a32', sizeBytes: 12_973 },
      { name: 'configuration_liquid_codec.py', url: 'https://huggingface.co/LiquidAI/LFM3-Audio-2B-MLX-4bit/resolve/f73a8a6666f3160377d20b4119035b23d6533cc6/configuration_liquid_codec.py', sha256: 'ad89deb17164b8ae9a59d9c86545fd01ad281786c8702850aff9042e5f94a463', sizeBytes: 5_401 },
      { name: 'feature_extraction_lfm3_audio.py', url: 'https://huggingface.co/LiquidAI/LFM3-Audio-2B-MLX-4bit/resolve/f73a8a6666f3160377d20b4119035b23d6533cc6/feature_extraction_lfm3_audio.py', sha256: '494061ef2db58af5fe3d4964afd36e334225b7ca8db546e740272da38841f70d', sizeBytes: 13_394 },
      { name: 'lfm3_conv.py', url: 'https://huggingface.co/LiquidAI/LFM3-Audio-2B-MLX-4bit/resolve/f73a8a6666f3160377d20b4119035b23d6533cc6/lfm3_conv.py', sha256: '80d4a985382a22774212759248a6b4c737bfbf9c2a47b3dd7f797dda748e4bb4', sizeBytes: 8_532 },
      { name: 'LICENSE', url: 'https://huggingface.co/LiquidAI/LFM3-Audio-2B-MLX-4bit/resolve/f73a8a6666f3160377d20b4119035b23d6533cc6/LICENSE', sha256: '4d28ca14dedc0b3d0fcc2b3339f0e79931faa33874f3d24f522183a8fc70068c', sizeBytes: 10_574 },
    ],
  },
]

/** The one installed automatically by the single setup action. */
export const DEFAULT_VOICE_MODEL_ID = VOICE_MODEL_MANIFEST[0].id

export function findManifestEntry(id: string): VoiceModelManifestEntry | undefined {
  return VOICE_MODEL_MANIFEST.find((entry) => entry.id === id)
}

/** True when every file of the entry has a verified checksum. */
export function isManifestVerified(entry: VoiceModelManifestEntry): boolean {
  return entry.files.length > 0 && entry.files.every((f) => /^[a-f0-9]{64}$/.test(f.sha256))
}

export function manifestSizeBytes(entry: VoiceModelManifestEntry): number {
  return entry.files.reduce((total, f) => total + f.sizeBytes, 0)
}
