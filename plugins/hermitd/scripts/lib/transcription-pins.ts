// A pin bump re-runs test-voice-engine.yml.
export const TRANSCRIPTION_PINS = {
  version: '0.4.0',
  engine: {
    'linux-x64': {
      url: 'https://github.com/NVIDIA/NeMo-Speech.cpp/releases/download/v0.4.0/nemo-speech-0.4.0-linux-x86_64-cpu.tar.gz',
      checksum: '1cb7836283671914dc3148dba30ddf56a213a02309db26441856643fa4e82739',
      requiredCpuFlags: ['sse4_2', 'avx', 'avx2', 'fma', 'f16c', 'bmi2'],
    },
    'linux-arm64': { url: 'https://github.com/NVIDIA/NeMo-Speech.cpp/releases/download/v0.4.0/nemo-speech-0.4.0-linux-aarch64-cpu.tar.gz', checksum: 'e8d6b3bf345ff29b2d635429782db5dc1fd47ff54161ec0b1014f9ec26ff7996' },
    'darwin-arm64': { url: 'https://github.com/NVIDIA/NeMo-Speech.cpp/releases/download/v0.4.0/nemo-speech-0.4.0-macos-aarch64-cpu.tar.gz', checksum: '84ba541819788123f6950afa125d37c878c1ddb2e31b533aea66e2e045eb7934' },
  },
  ffmpeg: {
    x64: { url: 'https://github.com/BtbN/FFmpeg-Builds/releases/download/autobuild-2026-08-31-13-27/ffmpeg-n9.0.1-11-ge47273f4d9-linux64-gpl-9.0.tar.xz', checksum: '182c1b509720e939bb47bfb47dc29cc0c298640401128e3dce8627d10707eb5a' },
    arm64: { url: 'https://github.com/BtbN/FFmpeg-Builds/releases/download/autobuild-2026-08-31-13-27/ffmpeg-n9.0.1-11-ge47273f4d9-linuxarm64-gpl-9.0.tar.xz', checksum: 'e2dd447c8a47849c5812d87e54a47b20ae0f3603d38989440f4a5fe1af8755b1' },
  },
} as const;
