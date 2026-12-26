/* global AudioWorkletProcessor, registerProcessor, sampleRate */
/**
 * Same-origin AudioWorkletProcessor for Ailora local voice input (ADR-0095).
 * Downsamples browser-native float32 audio (typically 44.1 kHz / 48 kHz) into
 * 16,000 Hz mono Int16LE PCM chunks (~100 ms / 1,600 samples = 3,200 bytes)
 * on the audio rendering thread and transfers the ArrayBuffer zero-copy.
 */
const TARGET_SAMPLE_RATE = 16000;
const CHUNK_SAMPLES = 1600;

class VoicePcmProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this._ratio = sampleRate / TARGET_SAMPLE_RATE;
    this._phase = 0;
    this._out = new Int16Array(CHUNK_SAMPLES);
    this._outIdx = 0;
  }

  process(inputs) {
    const input = inputs[0];
    if (!input || input.length === 0) return true;
    const channel = input[0];
    if (!channel || channel.length === 0) return true;

    const len = channel.length;
    if (Math.abs(this._ratio - 1) < 0.001) {
      for (let i = 0; i < len; i += 1) {
        const s = Math.max(-1, Math.min(1, channel[i]));
        this._out[this._outIdx] = s < 0 ? Math.round(s * 32768) : Math.round(s * 32767);
        this._outIdx += 1;
        if (this._outIdx >= CHUNK_SAMPLES) {
          this._flush();
        }
      }
      return true;
    }

    let pos = this._phase;
    while (pos < len) {
      const idx = Math.floor(pos);
      const frac = pos - idx;
      const s0 = channel[idx];
      const s1 = idx + 1 < len ? channel[idx + 1] : channel[len - 1];
      const interp = s0 + (s1 - s0) * frac;
      const clamped = Math.max(-1, Math.min(1, interp));
      this._out[this._outIdx] =
        clamped < 0 ? Math.round(clamped * 32768) : Math.round(clamped * 32767);
      this._outIdx += 1;
      if (this._outIdx >= CHUNK_SAMPLES) {
        this._flush();
      }
      pos += this._ratio;
    }
    this._phase = pos - len;
    return true;
  }

  _flush() {
    const buffer = this._out.buffer;
    this.port.postMessage(buffer, [buffer]);
    this._out = new Int16Array(CHUNK_SAMPLES);
    this._outIdx = 0;
  }
}

registerProcessor('voice-pcm-processor', VoicePcmProcessor);
