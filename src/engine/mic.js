/**
 * Shared 16 kHz PCM16 Microphone Manager for Live & Voice Notes.
 *
 * Keeps one capture pipeline warm across Live exits and voice notes so iOS PWAs do not
 * re-prompt for microphone access on every tap, while still allowing hardStop() when
 * narration plays or the page goes idle.
 */

import { rmsInt16 } from "./echo-gate.js";

const TARGET_SAMPLE_RATE = 16000;
const UTTERANCE_START_RMS = 0.02;
const UTTERANCE_SILENCE_RMS = 0.012;
const UTTERANCE_START_CHUNKS = 2;
const UTTERANCE_PREROLL_CHUNKS = 3;
const UTTERANCE_MIN_MANUAL_SAMPLES = Math.round(TARGET_SAMPLE_RATE * 0.3);
const HIDDEN_HARD_STOP_MS = 30000;

function concatInt16(chunks) {
  let total = 0;
  for (const c of chunks) total += c.length;
  const out = new Int16Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.length;
  }
  return out;
}

export class MicManager extends EventTarget {
  constructor(getPrefs) {
    super();
    this.getPrefs = typeof getPrefs === "function" ? getPrefs : () => ({});
    this.streamFactory = null;

    this.stream = null;
    this.ctx = null;
    this.source = null;
    this.worklet = null;
    this.sink = null;
    this.startPromise = null;
    this.gen = 0;

    this.subscribers = new Set();
    this.releaseTimer = null;
    this.hiddenTimer = null;
    this.activeUtteranceAbort = null;

    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", () => {
        if (document.visibilityState === "hidden") {
          if (this.subscribers.size === 0 && this.isWarm && !this.hiddenTimer) {
            this.hiddenTimer = window.setTimeout(() => {
              this.hiddenTimer = null;
              if (document.visibilityState === "hidden" && this.subscribers.size === 0) {
                this.hardStop();
              }
            }, HIDDEN_HARD_STOP_MS);
          }
        } else if (this.hiddenTimer) {
          window.clearTimeout(this.hiddenTimer);
          this.hiddenTimer = null;
        }
      });
    }
  }

  /** Test seam: provide `async () => MediaStream` instead of navigator.mediaDevices.getUserMedia. */
  setStreamFactory(fn) {
    this.streamFactory = typeof fn === "function" ? fn : null;
  }

  get isWarm() {
    if (!this.stream || !this.ctx || !this.worklet) return false;
    return this.stream.getAudioTracks().some((t) => t.readyState === "live");
  }

  async acquire() {
    if (this.releaseTimer) {
      window.clearTimeout(this.releaseTimer);
      this.releaseTimer = null;
    }
    if (this.hiddenTimer) {
      window.clearTimeout(this.hiddenTimer);
      this.hiddenTimer = null;
    }

    if (this.isWarm) {
      const warmGen = this.gen;
      for (const t of this.stream.getAudioTracks()) {
        t.enabled = true;
      }
      if (this.ctx.state === "suspended") {
        await this.ctx.resume().catch(() => {});
      }
      if (warmGen !== this.gen || !this.isWarm) {
        // hardStop() ran while resuming: start a fresh capture instead.
        return this.acquire();
      }
      try {
        this.worklet.port.postMessage({ type: "reset" });
      } catch (_e) {
        // Ignore
      }
      return true;
    }

    if (this.startPromise) {
      return await this.startPromise;
    }

    if (!this.streamFactory && (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia)) {
      this.#emitError("当前环境不支持麦克风采集，请改用打字拍照提问。");
      return false;
    }

    const myGen = this.gen;
    let startPromise = null;
    startPromise = (async () => {
      let localStream = null;
      let localCtx = null;
      try {
        localStream = this.streamFactory
          ? await this.streamFactory()
          : await navigator.mediaDevices.getUserMedia({
              audio: {
                echoCancellation: true,
                noiseSuppression: true,
                autoGainControl: true,
                channelCount: 1,
              },
              video: false,
            });
        if (!localStream || myGen !== this.gen) {
          if (localStream) localStream.getTracks().forEach((t) => t.stop());
          return false;
        }

        const AudioCtx = window.AudioContext || window.webkitAudioContext;
        localCtx = new AudioCtx();
        if (localCtx.state === "suspended") {
          await localCtx.resume();
        }
        await localCtx.audioWorklet.addModule("./src/engine/audio-worklet.js");
        if (myGen !== this.gen) {
          localStream.getTracks().forEach((t) => t.stop());
          localCtx.close().catch(() => {});
          return false;
        }

        const src = localCtx.createMediaStreamSource(localStream);
        const worklet = new AudioWorkletNode(localCtx, "pcm16-capture-processor");
        const sink = localCtx.createGain();
        sink.gain.value = 0;

        worklet.port.onmessage = (ev) => {
          if (myGen !== this.gen || !this.subscribers.size) return;
          const int16 = new Int16Array(ev.data);
          for (const cb of [...this.subscribers]) {
            try {
              cb(int16);
            } catch (_e) {
              // Ignore subscriber error
            }
          }
        };

        src.connect(worklet);
        worklet.connect(sink);
        sink.connect(localCtx.destination);

        for (const t of localStream.getAudioTracks()) {
          t.enabled = true;
          t.addEventListener("ended", () => {
            if (this.stream === localStream) {
              this.hardStop();
            }
          });
        }

        this.stream = localStream;
        this.ctx = localCtx;
        this.source = src;
        this.worklet = worklet;
        this.sink = sink;
        return true;
      } catch (_err) {
        if (localStream) localStream.getTracks().forEach((t) => t.stop());
        if (localCtx) localCtx.close().catch(() => {});
        if (myGen === this.gen) {
          this.#emitError("麦克风权限被拒绝或无法启动，请检查浏览器权限。");
        }
        return false;
      } finally {
        if (this.startPromise === startPromise) {
          this.startPromise = null;
        }
      }
    })();

    this.startPromise = startPromise;
    return await startPromise;
  }

  subscribe(cb) {
    if (typeof cb !== "function") return () => {};
    this.subscribers.add(cb);
    if (this.releaseTimer) {
      window.clearTimeout(this.releaseTimer);
      this.releaseTimer = null;
    }
    if (this.hiddenTimer) {
      window.clearTimeout(this.hiddenTimer);
      this.hiddenTimer = null;
    }
    if (this.stream) {
      for (const t of this.stream.getAudioTracks()) {
        t.enabled = true;
      }
    }
    if (this.ctx && this.ctx.state === "suspended") {
      this.ctx.resume().catch(() => {});
    }
    return () => {
      this.subscribers.delete(cb);
    };
  }

  release({ keepWarm = true } = {}) {
    if (this.subscribers.size > 0) return;
    const warmSec = Number(this.getPrefs()?.micWarmSeconds ?? 180);
    if (!keepWarm || !Number.isFinite(warmSec) || warmSec <= 0) {
      this.hardStop();
      return;
    }
    if (this.stream) {
      for (const t of this.stream.getAudioTracks()) {
        t.enabled = false;
      }
    }
    if (this.releaseTimer) {
      window.clearTimeout(this.releaseTimer);
    }
    this.releaseTimer = window.setTimeout(() => {
      this.releaseTimer = null;
      if (this.subscribers.size === 0) {
        this.hardStop();
      }
    }, warmSec * 1000);
  }

  hardStop() {
    this.gen += 1;
    this.startPromise = null;
    if (this.releaseTimer) {
      window.clearTimeout(this.releaseTimer);
      this.releaseTimer = null;
    }
    if (this.hiddenTimer) {
      window.clearTimeout(this.hiddenTimer);
      this.hiddenTimer = null;
    }
    if (this.activeUtteranceAbort) {
      const abortFn = this.activeUtteranceAbort;
      this.activeUtteranceAbort = null;
      try {
        abortFn();
      } catch (_e) {
        // Ignore
      }
    }
    if (this.source) {
      try {
        this.source.disconnect();
      } catch (_e) {
        // Ignore
      }
      this.source = null;
    }
    if (this.worklet) {
      try {
        this.worklet.disconnect();
      } catch (_e) {
        // Ignore
      }
      this.worklet = null;
    }
    if (this.sink) {
      try {
        this.sink.disconnect();
      } catch (_e) {
        // Ignore
      }
      this.sink = null;
    }
    if (this.ctx) {
      this.ctx.close().catch(() => {});
      this.ctx = null;
    }
    if (this.stream) {
      this.stream.getTracks().forEach((t) => t.stop());
      this.stream = null;
    }
  }

  startUtterance({ maxMs = 30000, silenceMs = 1500, startTimeoutMs = 8000, onLevel = null } = {}) {
    if (this.activeUtteranceAbort) {
      const prevAbort = this.activeUtteranceAbort;
      this.activeUtteranceAbort = null;
      prevAbort();
    }

    let settled = false;
    let resolveDone = null;
    const done = new Promise((resolve) => {
      resolveDone = resolve;
    });

    const preRoll = [];
    const captured = [];
    const heard = [];
    let heardSamples = 0;
    let totalSamples = 0;
    let speechStarted = false;
    let speechRun = 0;
    let silentMs = 0;
    let unsub = null;
    let startTimer = null;
    let maxTimer = null;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (startTimer) {
        window.clearTimeout(startTimer);
        startTimer = null;
      }
      if (maxTimer) {
        window.clearTimeout(maxTimer);
        maxTimer = null;
      }
      if (unsub) {
        const fn = unsub;
        unsub = null;
        fn();
      }
      if (this.activeUtteranceAbort === abortFn) {
        this.activeUtteranceAbort = null;
      }
      resolveDone(result);
    };

    const resolveCaptured = (reason) => {
      if (speechStarted && totalSamples >= UTTERANCE_MIN_MANUAL_SAMPLES) {
        const int16 = concatInt16(captured);
        finish({ ok: true, int16, durationMs: Math.round((int16.length / TARGET_SAMPLE_RATE) * 1000), reason });
        return;
      }
      // Quiet speech may never trip the level detector: a manual stop still sends what was heard.
      if (reason === "manual" && heardSamples >= UTTERANCE_MIN_MANUAL_SAMPLES) {
        const int16 = concatInt16(heard);
        finish({ ok: true, int16, durationMs: Math.round((int16.length / TARGET_SAMPLE_RATE) * 1000), reason });
        return;
      }
      finish({ ok: false, reason: "nospeech" });
    };

    const abortFn = () => finish({ ok: false, reason: "aborted" });
    this.activeUtteranceAbort = abortFn;

    startTimer = window.setTimeout(() => {
      if (!speechStarted) {
        finish({ ok: false, reason: "nospeech" });
      }
    }, startTimeoutMs);

    maxTimer = window.setTimeout(() => {
      resolveCaptured("max");
    }, maxMs);

    unsub = this.subscribe((int16) => {
      if (settled || !int16 || !int16.length) return;
      const rms = rmsInt16(int16);
      if (typeof onLevel === "function") {
        try {
          onLevel(rms);
        } catch (_e) {
          // Ignore callback errors
        }
      }
      const chunkMs = (int16.length / TARGET_SAMPLE_RATE) * 1000;

      if (!speechStarted) {
        heard.push(int16);
        heardSamples += int16.length;
        preRoll.push(int16);
        while (preRoll.length > UTTERANCE_PREROLL_CHUNKS) {
          preRoll.shift();
        }
        if (rms > UTTERANCE_START_RMS) {
          speechRun += 1;
          if (speechRun >= UTTERANCE_START_CHUNKS) {
            speechStarted = true;
            heard.length = 0;
            heardSamples = 0;
            if (startTimer) {
              window.clearTimeout(startTimer);
              startTimer = null;
            }
            for (const p of preRoll) {
              captured.push(p);
              totalSamples += p.length;
            }
            preRoll.length = 0;
          }
        } else {
          speechRun = 0;
        }
        return;
      }

      captured.push(int16);
      totalSamples += int16.length;

      if (rms < UTTERANCE_SILENCE_RMS) {
        silentMs += chunkMs;
        if (silentMs >= silenceMs) {
          resolveCaptured("silence");
          return;
        }
      } else {
        silentMs = 0;
      }

      if ((totalSamples / TARGET_SAMPLE_RATE) * 1000 >= maxMs) {
        resolveCaptured("max");
      }
    });

    return {
      stop: () => resolveCaptured("manual"),
      abort: abortFn,
      done,
    };
  }

  #emitError(message) {
    this.dispatchEvent(new CustomEvent("error", { detail: { message } }));
  }
}
