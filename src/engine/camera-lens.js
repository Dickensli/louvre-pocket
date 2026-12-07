/**
 * Continuous Rear Camera Lens Controller
 *
 * Designed for uninterrupted solo museum walking:
 * - Acquires rear environment camera cleanly on phones, foldables, and tablets.
 * - Handles OS backgrounding & track interruption by auto-resuming when page returns to foreground.
 * - Includes an instant "No-Photo Gallery Lock" shutter for restricted exhibitions.
 * - Downscales frames on an offscreen canvas to <=768px JPEG (~45-120KB) for low-latency Live/Snap.
 */

export async function makeJpegThumb(base64, maxPx = 64) {
  const raw = String(base64 || "").trim();
  if (!raw) return "";
  const src = raw.startsWith("data:") ? raw : `data:image/jpeg;base64,${raw}`;
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      try {
        const w = img.naturalWidth || img.width || maxPx;
        const h = img.naturalHeight || img.height || maxPx;
        const scale = Math.min(1, maxPx / Math.max(w, h, 1));
        const tw = Math.max(16, Math.round(w * scale));
        const th = Math.max(16, Math.round(h * scale));
        const canvas = document.createElement("canvas");
        canvas.width = tw;
        canvas.height = th;
        canvas.getContext("2d").drawImage(img, 0, 0, tw, th);
        resolve(canvas.toDataURL("image/jpeg", 0.6));
      } catch (_err) {
        resolve("");
      }
    };
    img.onerror = () => resolve("");
    img.src = src;
  });
}

export class CameraLensEngine extends EventTarget {
  constructor() {
    super();
    this.stream = null;
    this.videoEl = null;
    this.active = false;
    this.noPhotoLocked = false;
    this.wantedActive = false;
    this.canvas = document.createElement("canvas");
    this.ctx = this.canvas.getContext("2d");
    this.frameTimer = null;
    this.startGen = 0;
    this.lastSynthetic = false;
    this.lastSyntheticArtwork = null;

    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible" && this.wantedActive && !this.noPhotoLocked) {
        const track = this.stream?.getVideoTracks()?.[0];
        if (!track || track.readyState !== "live") {
          if (this.lastSynthetic) {
            this.startSyntheticFeed(this.videoEl, this.lastSyntheticArtwork, {
              label: this.lastSyntheticLabel || "",
            });
          } else {
            this.start(this.videoEl);
          }
        }
      }
    });
  }

  attachVideo(videoEl) {
    this.videoEl = videoEl;
    if (this.stream && this.videoEl) {
      this.videoEl.srcObject = this.stream;
      this.videoEl.play().catch(() => {});
    }
  }

  setNoPhotoLock(locked) {
    this.noPhotoLocked = Boolean(locked);
    if (this.noPhotoLocked) {
      this.stop(false);
    }
    this.#emit("lock", { locked: this.noPhotoLocked });
  }

  async start(videoEl = this.videoEl) {
    if (this.noPhotoLocked) {
      this.#emit("error", { message: "已开启「禁拍展厅隐私锁」，请先解锁后再启用镜头。" });
      return false;
    }
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      this.wantedActive = false;
      this.#emit("error", { message: "当前设备不支持浏览器摄像头 API，可直接使用展厅图文与离线讲解。" });
      return false;
    }
    if (videoEl) this.videoEl = videoEl;
    this.lastSynthetic = false;
    this.wantedActive = true;
    const myGen = ++this.startGen;

    try {
      this.stopStreamOnly();
      const stream = await navigator.mediaDevices.getUserMedia({
        video: {
          facingMode: { ideal: "environment" },
          width: { ideal: 1280 },
          height: { ideal: 720 },
        },
        audio: false,
      });

      // Guard against stop(), museum hot-swap, or no-photo lock triggered while permission prompt was open
      if (myGen !== this.startGen || !this.wantedActive || this.noPhotoLocked) {
        stream.getTracks().forEach((t) => t.stop());
        return false;
      }

      this.stream = stream;
      const track = this.stream.getVideoTracks()[0];
      if (track) {
        track.addEventListener("ended", () => {
          if (this.stream !== stream) return;
          this.active = false;
          this.#emit("state", { active: false, reason: "ended" });
        });
      }

      if (this.videoEl) {
        this.videoEl.srcObject = this.stream;
        await this.videoEl.play().catch(() => {});
      }
      if (myGen !== this.startGen || !this.wantedActive || this.noPhotoLocked) {
        this.stopStreamOnly();
        return false;
      }
      this.active = true;
      this.#emit("state", { active: true });
      return true;
    } catch (_err) {
      if (myGen !== this.startGen) return false;
      this.active = false;
      this.wantedActive = false;
      this.#emit("error", { message: "未获取到后置摄像头权限（或设备无摄像头），已切回离线展厅辅助模式。" });
      this.#emit("state", { active: false, reason: "denied" });
      return false;
    }
  }

  stop(clearWanted = true) {
    this.startGen += 1;
    if (clearWanted) this.wantedActive = false;
    this.stopFrameLoop();
    if (this.simTimer) {
      window.clearInterval(this.simTimer);
      this.simTimer = null;
    }
    this.stopStreamOnly();
    this.active = false;
    this.#emit("state", { active: false });
  }

  /**
   * Synthetic rear-camera feed for desktop/headless UI self-testing (?sim=1) without a webcam.
   * Draws an animated gallery viewfinder + artwork frame onto an offscreen canvas and calls captureStream().
   */
  async startSyntheticFeed(videoEl = this.videoEl, artwork = null, { label = "" } = {}) {
    if (this.noPhotoLocked) {
      this.#emit("error", { message: "已开启「禁拍展厅隐私锁」，请先解锁。" });
      return false;
    }
    if (videoEl) this.videoEl = videoEl;
    this.stop(false);
    this.lastSynthetic = true;
    this.lastSyntheticArtwork = artwork;
    this.lastSyntheticLabel = label;
    this.wantedActive = true;
    const myGen = ++this.startGen;

    const simCanvas = document.createElement("canvas");
    simCanvas.width = 640;
    simCanvas.height = 480;
    const sctx = simCanvas.getContext("2d");
    let frame = 0;

    const drawFrame = () => {
      frame += 1;
      // Warm museum gallery wall gradient
      const g = sctx.createLinearGradient(0, 0, 640, 480);
      g.addColorStop(0, "#1C212A");
      g.addColorStop(1, "#0B0E14");
      sctx.fillStyle = g;
      sctx.fillRect(0, 0, 640, 480);

      // Animated subtle hand-held sway frame representing a framed painting on the wall
      const swayX = Math.sin(frame * 0.14) * 8;
      const swayY = Math.cos(frame * 0.11) * 5;
      sctx.strokeStyle = "#C8A45D";
      sctx.lineWidth = 8;
      sctx.strokeRect(160 + swayX, 75 + swayY, 320, 310);
      sctx.fillStyle = "#252B36";
      sctx.fillRect(168 + swayX, 83 + swayY, 304, 294);

      if (label) {
        sctx.fillStyle = "#FFFFFF";
        sctx.font = "bold 132px monospace";
        sctx.textAlign = "center";
        sctx.textBaseline = "middle";
        sctx.fillText(String(label), 320 + swayX, 240 + swayY);
        sctx.textBaseline = "alphabetic";
      } else {
        // Artwork plaque & live frame counter
        sctx.fillStyle = "#E2C07A";
        sctx.font = "bold 20px sans-serif";
        sctx.textAlign = "center";
        sctx.fillText(artwork?.titleZh || "蒙娜丽莎 · 模拟镜头测试画面", 320 + swayX, 215 + swayY);
        sctx.fillStyle = "#ABA497";
        sctx.font = "14px monospace";
        sctx.fillText(`SIMULATED REAR CAMERA · Salle ${artwork?.room || "711"} · f#${frame}`, 320 + swayX, 252 + swayY);
      }
    };

    if (typeof simCanvas.captureStream !== "function") {
      this.wantedActive = false;
      this.#emit("error", { message: "当前浏览器不支持 Canvas captureStream 模拟镜头" });
      return false;
    }

    drawFrame();
    this.simTimer = window.setInterval(drawFrame, 100);

    this.stream = simCanvas.captureStream(10);
    if (this.videoEl) {
      this.videoEl.srcObject = this.stream;
      await this.videoEl.play().catch(() => {});
    }
    if (myGen !== this.startGen || !this.wantedActive || this.noPhotoLocked) {
      if (this.simTimer) {
        window.clearInterval(this.simTimer);
        this.simTimer = null;
      }
      this.stopStreamOnly();
      return false;
    }
    this.active = true;
    this.#emit("state", { active: true, synthetic: true });
    return true;
  }

  stopStreamOnly() {
    if (this.stream) {
      this.stream.getTracks().forEach((t) => t.stop());
      this.stream = null;
    }
    if (this.videoEl) {
      this.videoEl.srcObject = null;
    }
  }

  captureJpegBase64(maxWidth = 768, quality = 0.68) {
    if (!this.active || !this.videoEl || this.videoEl.readyState < 2) return "";
    const vw = this.videoEl.videoWidth || 640;
    const vh = this.videoEl.videoHeight || 480;
    const scale = Math.min(1, maxWidth / vw);
    const w = Math.max(160, Math.round(vw * scale));
    const h = Math.max(120, Math.round(vh * scale));
    this.canvas.width = w;
    this.canvas.height = h;
    this.ctx.drawImage(this.videoEl, 0, 0, w, h);
    const dataUrl = this.canvas.toDataURL("image/jpeg", quality);
    return dataUrl.split(",")[1] || "";
  }

  startFrameLoop(onFrame, intervalMs = 1000) {
    this.stopFrameLoop();
    this.frameTimer = window.setInterval(() => {
      if (!this.active || this.noPhotoLocked || document.visibilityState !== "visible") return;
      const b64 = this.captureJpegBase64(640, 0.62);
      if (b64) onFrame(b64);
    }, intervalMs);
  }

  stopFrameLoop() {
    if (this.frameTimer) {
      window.clearInterval(this.frameTimer);
      this.frameTimer = null;
    }
  }

  #emit(type, detail) {
    this.dispatchEvent(new CustomEvent(type, { detail }));
  }
}
