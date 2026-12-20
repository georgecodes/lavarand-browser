// Thin wrapper around getUserMedia + a sampling canvas.

export class Camera {
  /** @param {HTMLVideoElement} video */
  constructor(video) {
    this.video = video;
    this.stream = null;
    this.facingMode = 'environment';
    this.canvas = document.createElement('canvas');
    this.ctx = this.canvas.getContext('2d', { willReadFrequently: true });
  }

  get active() {
    return !!this.stream;
  }

  static supported() {
    return !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia);
  }

  async start(facingMode = this.facingMode) {
    this.stop();
    const constraints = {
      audio: false,
      video: {
        facingMode: { ideal: facingMode },
        width: { ideal: 640 },
        height: { ideal: 480 },
        frameRate: { ideal: 30 },
      },
    };
    this.stream = await navigator.mediaDevices.getUserMedia(constraints);
    this.facingMode = facingMode;
    this.video.srcObject = this.stream;
    // iOS Safari needs muted + playsinline (set in markup) and an explicit play().
    await this.video.play();
    const track = this.stream.getVideoTracks()[0];
    track.addEventListener('ended', () => this.stop());
    return track.getSettings();
  }

  stop() {
    if (this.stream) {
      for (const t of this.stream.getTracks()) t.stop();
      this.stream = null;
    }
    this.video.srcObject = null;
  }

  async flip() {
    const next = this.facingMode === 'environment' ? 'user' : 'environment';
    return this.start(next);
  }

  /** How many video inputs exist. Only meaningful after permission was granted. */
  static async videoInputCount() {
    if (!navigator.mediaDevices?.enumerateDevices) return 0;
    const devs = await navigator.mediaDevices.enumerateDevices();
    return devs.filter((d) => d.kind === 'videoinput').length;
  }

  /** True once the video element has a decodable frame. */
  get hasFrame() {
    return this.active && this.video.readyState >= this.video.HAVE_CURRENT_DATA && this.video.videoWidth > 0;
  }

  /**
   * Downsample the current video frame to w×h and return its RGBA pixels.
   * Downsampling averages blocks of sensor pixels, which is fine: we are after
   * the temporal noise in the result, not individual photosites.
   * @returns {ImageData}
   */
  grab(w, h) {
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w;
      this.canvas.height = h;
    }
    this.ctx.drawImage(this.video, 0, 0, w, h);
    return this.ctx.getImageData(0, 0, w, h);
  }
}
