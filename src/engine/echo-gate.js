/**
 * Client-side echo gate for speaker-mode Gemini Live.
 *
 * Phone speakers leak the model's own voice back into the microphone; when OS echo cancellation
 * does not remove all of it, server-side voice activity detection hears "speech" and interrupts the
 * model mid-sentence. While model audio is playing, this gate forwards silence instead of the mic
 * signal unless the mic is clearly louder than the learned echo level (a real barge-in).
 */

const RMS_FLOOR = 0.03;
const BARGE_CHUNKS = 2;
const BACKLOG_CHUNKS = 3;
const REF_WINDOW_MS = 500;
const PLAY_LOG_MS = 3000;
const INITIAL_ECHO_GAIN = 0.6;

export function rmsInt16(int16) {
  if (!int16 || !int16.length) return 0;
  let sum = 0;
  for (let i = 0; i < int16.length; i += 1) {
    const v = int16[i] / 32768;
    sum += v * v;
  }
  return Math.sqrt(sum / int16.length);
}

export class EchoGate {
  constructor({ now = () => performance.now() } = {}) {
    this.now = now;
    this.reset();
  }

  /** New session or new microphone: forget the learned echo level. */
  reset() {
    this.playLog = [];
    this.echoGain = INITIAL_ECHO_GAIN;
    this.overCount = 0;
    this.bargeOpen = false;
    this.backlog = [];
  }

  /** Records one scheduled model-audio chunk: wall-clock start/end (ms) and its RMS (0..1). */
  notePlayback(t0, t1, rms) {
    this.playLog.push({ t0, t1, rms });
    const cutoff = this.now() - PLAY_LOG_MS;
    while (this.playLog.length && this.playLog[0].t1 < cutoff) this.playLog.shift();
  }

  /** Playback was flushed: nothing scheduled after "now" will be heard. */
  flushPlayback() {
    const t = this.now();
    this.playLog = this.playLog
      .filter((p) => p.t0 < t)
      .map((p) => (p.t1 > t ? { t0: p.t0, t1: t, rms: p.rms } : p));
  }

  #referenceRms() {
    const t = this.now();
    let ref = 0;
    for (const p of this.playLog) {
      if (p.t1 >= t - REF_WINDOW_MS && p.t0 <= t) ref = Math.max(ref, p.rms);
    }
    return ref;
  }

  /**
   * @param {Int16Array} int16 one 16 kHz mic chunk
   * @param {boolean} speaking model audio is audible right now (including a short tail)
   * @returns {{ chunks: Int16Array[], barge: boolean }} chunks to send; `barge` is true once, on the
   *   chunk where a real barge-in was detected (caller should stop local playback).
   */
  process(int16, speaking) {
    if (!speaking) {
      this.overCount = 0;
      this.bargeOpen = false;
      this.backlog = [];
      return { chunks: [int16], barge: false };
    }
    if (this.bargeOpen) return { chunks: [int16], barge: false };

    const mic = rmsInt16(int16);
    const ref = this.#referenceRms();
    const threshold = Math.max(RMS_FLOOR, 2.5 * this.echoGain * ref + 0.01);
    if (mic > threshold) {
      this.overCount += 1;
      if (this.overCount >= BARGE_CHUNKS) {
        this.bargeOpen = true;
        const chunks = [...this.backlog, int16];
        this.backlog = [];
        return { chunks, barge: true };
      }
    } else {
      this.overCount = 0;
      if (ref > 0.01) {
        this.echoGain = Math.min(1.5, Math.max(0.02, 0.9 * this.echoGain + 0.1 * (mic / ref)));
      }
    }
    this.backlog.push(int16);
    if (this.backlog.length > BACKLOG_CHUNKS) this.backlog.shift();
    return { chunks: [new Int16Array(int16.length)], barge: false };
  }
}
