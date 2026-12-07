/**
 * AudioWorkletProcessor: downsamples hardware mic input (e.g. 48kHz) to 16kHz Int16 PCM
 * and emits ~100ms frames (1600 samples) to the main thread for BidiGenerateContent.
 */

class Pcm16CaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.targetRate = 16000;
    this.outBuffer = [];
    this.chunkSamples = 1600; // 100ms at 16kHz
    this.phase = 0;
    this.port.onmessage = (ev) => {
      if (ev.data && ev.data.type === "reset") {
        this.outBuffer = [];
        this.phase = 0;
      }
    };
  }

  process(inputs) {
    const input = inputs[0];
    if (!input || !input[0]) return true;
    const channel = input[0];
    const ratio = sampleRate / this.targetRate;

    // Linear resampling from native sampleRate to 16kHz
    let idx = this.phase;
    while (idx < channel.length) {
      const i0 = Math.floor(idx);
      const i1 = Math.min(i0 + 1, channel.length - 1);
      const frac = idx - i0;
      const sample = channel[i0] * (1 - frac) + channel[i1] * frac;
      const clamped = Math.max(-1, Math.min(1, sample));
      this.outBuffer.push(clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff);
      idx += ratio;
    }
    this.phase = idx - channel.length;

    while (this.outBuffer.length >= this.chunkSamples) {
      const slice = this.outBuffer.splice(0, this.chunkSamples);
      const int16 = new Int16Array(slice);
      this.port.postMessage(int16.buffer, [int16.buffer]);
    }
    return true;
  }
}

registerProcessor("pcm16-capture-processor", Pcm16CaptureProcessor);
