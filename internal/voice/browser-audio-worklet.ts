export const PCM_AUDIO_WORKLET = String.raw`
const TARGET_RATE = 24000;
const CAPTURE_FRAME_SAMPLES = 480;
const PLAYBACK_INITIAL_SAMPLES = 6000;
const PLAYBACK_LIMIT_SAMPLES = TARGET_RATE * 60;
// Small jitter cushions (60ms start / 40ms post-underrun) prevent micro-dropouts over LAN/Wi-Fi
// without noticeable turn-taking latency; bypassed immediately when draining.
const PLAYBACK_START_SAMPLES = TARGET_RATE * 0.06;
const PLAYBACK_RECOVERY_SAMPLES = TARGET_RATE * 0.04;
const PLAYBACK_START_MAX_WAIT_SECONDS = 0.09;
const PLAYBACK_RECOVERY_MAX_WAIT_SECONDS = 0.06;
const FADE_DURATION_SECONDS = 0.003;

class GrokAudioProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.capturePosition = 1;
    this.capturePrevious = 0;
    this.capture = new Int16Array(CAPTURE_FRAME_SAMPLES);
    this.captureLength = 0;
    this.captureEpoch = 0;
    this.captureMono = new Float32Array(129);
    this.inputMuted = false;
    this.levelSamples = 0;
    this.levelPeak = 0;
    this.quiet = false;
    this.playback = new Float32Array(PLAYBACK_INITIAL_SAMPLES);
    this.playbackRead = 0;
    this.playbackLength = 0;
    this.playing = false;
    this.recovering = false;
    this.idleSamples = 0;
    this.prebufferWaitSamples = 0;
    this.playbackPhase = 0;
    this.lastOutput = 0;
    this.fadeSamples = Math.max(16, Math.round(sampleRate * FADE_DURATION_SECONDS));
    this.fadeInRemaining = 0;
    this.fadeInStart = 0;
    this.fadeOutRemaining = 0;
    this.fadeOutStart = 0;
    this.speakerSuppressed = false;
    this.drains = [];
    this.port.onmessage = (event) => this.handleMessage(event.data);
  }

  process(inputs, outputs) {
    const input = inputs[0];
    if (!this.inputMuted && input?.[0]) this.captureInput(input);
    const output = outputs[0]?.[0];
    // Report on the next quantum after the final samples were rendered.
    if (!this.playing && this.playbackLength === 0 && !this.fadeOutRemaining && this.drains.length) {
      for (const id of this.drains) this.port.postMessage({type:'drained',id,time:currentTime});
      this.drains = [];
    }
    if (output) this.renderPlayback(output);
    return true;
  }

  captureInput(channels) {
    const inputLength = channels[0].length;
    if (this.captureMono.length <= inputLength) this.captureMono = new Float32Array(inputLength + 1);
    const mono = this.captureMono;
    mono[0] = this.capturePrevious;
    for (let index = 0; index < inputLength; index++) {
      let sample = 0;
      for (const channel of channels) sample += channel[index] || 0;
      mono[index + 1] = sample / channels.length;
    }
    const step = sampleRate / TARGET_RATE;
    while (this.capturePosition < inputLength) {
      const base = Math.floor(this.capturePosition);
      const fraction = this.capturePosition - base;
      const sample = mono[base] + (mono[base + 1] - mono[base]) * fraction;
      const clamped = Math.max(-1, Math.min(1, sample));
      this.capture[this.captureLength++] = clamped < 0 ? clamped * 32768 : clamped * 32767;
      // GipPity lan/browser-session.ts MicrophoneLevelMonitor: one second
      // at 24 kHz, detectable peak 82 and healthy peak 655 (PCM16).
      const peak = Math.abs(clamped * 32768);
      if (peak >= 655) {
        this.levelSamples = 0; this.levelPeak = 0; this.setQuiet(false);
      } else {
        this.levelSamples++; this.levelPeak = Math.max(this.levelPeak,peak);
        if (this.levelSamples >= TARGET_RATE) {
          if (this.levelPeak >= 82) this.setQuiet(true);
          this.levelSamples = 0; this.levelPeak = 0;
        }
      }
      this.capturePosition += step;
      if (this.captureLength === CAPTURE_FRAME_SAMPLES) {
        const frame = new ArrayBuffer(CAPTURE_FRAME_SAMPLES * 2);
        const view = new DataView(frame);
        for (let index = 0; index < CAPTURE_FRAME_SAMPLES; index++) view.setInt16(index * 2, this.capture[index], true);
        this.port.postMessage({ type:'capture', epoch:this.captureEpoch, pcm:frame }, [frame]);
        this.capture = new Int16Array(CAPTURE_FRAME_SAMPLES);
        this.captureLength = 0;
      }
    }
    this.capturePosition -= inputLength;
    this.capturePrevious = mono[inputLength];
  }

  handleMessage(value) {
    if (value?.type === 'input_muted' && typeof value.muted === 'boolean' && Number.isSafeInteger(value.epoch)) {
      this.captureEpoch = value.epoch;
      this.inputMuted = value.muted;
      this.resetCapture();
      return;
    }
    if (value?.type === 'speaker_suppressed' && typeof value.suppressed === 'boolean') {
      if (this.speakerSuppressed !== value.suppressed) {
        this.speakerSuppressed = value.suppressed;
        this.clearPlayback();
      }
      return;
    }
    if (value?.type === 'clear') { this.clearPlayback(); return; }
    if (value?.type === 'drain' && (Number.isSafeInteger(value.id) || typeof value.id === 'string')) { this.drains.push(value.id); return; }
    this.queuePlayback(value);
  }

  resetCapture() {
    this.levelSamples = 0; this.levelPeak = 0; this.setQuiet(false);
    this.capturePosition = 1;
    this.capturePrevious = 0;
    this.capture = new Int16Array(CAPTURE_FRAME_SAMPLES);
    this.captureLength = 0;
  }

  setQuiet(quiet) {
    if (this.quiet === quiet) return;
    this.quiet = quiet;
    this.port.postMessage({type:'microphone',quiet});
  }

  queuePlayback(value) {
    if (this.speakerSuppressed) return;
    if (!(value instanceof ArrayBuffer) || value.byteLength % 2 !== 0) {
      this.port.postMessage({type:'playback_error',message:'Invalid playback PCM'});
      return;
    }
    if (value.byteLength === 0) return;
    const samples = new DataView(value);
    const required = this.playbackLength + value.byteLength / 2;
    if (required > PLAYBACK_LIMIT_SAMPLES) {
      this.clearPlayback();
      this.drains = [];
      this.port.postMessage({type:'playback_error',message:'Browser playback fell too far behind'});
      return;
    }
    if (required > this.playback.length) {
      const capacity = Math.min(PLAYBACK_LIMIT_SAMPLES, Math.max(required, this.playback.length * 2));
      const next = new Float32Array(capacity);
      const tail = Math.min(this.playbackLength, this.playback.length - this.playbackRead);
      next.set(this.playback.subarray(this.playbackRead, this.playbackRead + tail));
      next.set(this.playback.subarray(0, this.playbackLength - tail), tail);
      this.playback = next;
      this.playbackRead = 0;
    }
    for (let i = 0; i < value.byteLength; i += 2) {
      const sample = samples.getInt16(i, true);
      this.playback[(this.playbackRead + this.playbackLength) % this.playback.length] = sample / (sample < 0 ? 32768 : 32767);
      this.playbackLength += 1;
    }
  }

  beginFadeOut() {
    if (Math.abs(this.lastOutput) > 1e-5) {
      this.fadeOutStart = this.lastOutput;
      this.fadeOutRemaining = this.fadeSamples;
    } else {
      this.lastOutput = 0;
      this.fadeOutRemaining = 0;
    }
    this.fadeInRemaining = 0;
  }

  clearPlayback() {
    this.playbackRead = 0;
    this.playbackLength = 0;
    this.playing = false;
    this.recovering = false;
    this.idleSamples = 0;
    this.prebufferWaitSamples = 0;
    this.playbackPhase = 0;
    this.beginFadeOut();
  }

  renderFadeOut(output, startIndex) {
    let index = startIndex;
    while (index < output.length && this.fadeOutRemaining > 0) {
      this.fadeOutRemaining -= 1;
      const sample = this.fadeOutStart * (this.fadeOutRemaining / this.fadeSamples);
      output[index++] = sample;
      this.lastOutput = sample;
    }
    if (this.fadeOutRemaining === 0) this.lastOutput = 0;
  }

  renderPlayback(output) {
    output.fill(0);
    if (!this.playing) {
      if (this.playbackLength === 0) {
        this.prebufferWaitSamples = 0;
        if (this.recovering) {
          this.idleSamples += output.length;
          if (this.idleSamples >= sampleRate * 0.5) {
            this.recovering = false;
            this.idleSamples = 0;
          }
        }
        if (this.fadeOutRemaining > 0) this.renderFadeOut(output, 0);
        return;
      }
      this.idleSamples = 0;
      const targetSamples = this.recovering ? PLAYBACK_RECOVERY_SAMPLES : PLAYBACK_START_SAMPLES;
      const maxWait = Math.round(
        sampleRate * (this.recovering ? PLAYBACK_RECOVERY_MAX_WAIT_SECONDS : PLAYBACK_START_MAX_WAIT_SECONDS),
      );
      if (!this.drains.length && this.playbackLength < targetSamples && this.prebufferWaitSamples < maxWait) {
        this.prebufferWaitSamples += output.length;
        if (this.fadeOutRemaining > 0) this.renderFadeOut(output, 0);
        return;
      }
      this.playing = true;
      this.recovering = false;
      this.prebufferWaitSamples = 0;
      this.fadeOutRemaining = 0;
      this.fadeInStart = this.lastOutput;
      this.fadeInRemaining = this.fadeSamples;
      this.playbackPhase = 0;
    }
    const step = TARGET_RATE / sampleRate;
    for (let index = 0; index < output.length; index++) {
      const current = this.playback[this.playbackRead];
      const next = this.playbackLength > 1 ? this.playback[(this.playbackRead + 1) % this.playback.length] : current;
      let sample = current + (next - current) * this.playbackPhase;
      if (this.fadeInRemaining > 0) {
        const gain = 1 - this.fadeInRemaining-- / this.fadeSamples;
        sample = this.fadeInStart * (1 - gain) + sample * gain;
      }
      output[index] = sample;
      this.lastOutput = sample;
      this.playbackPhase += step;
      while (this.playbackPhase >= 1) {
        this.playbackPhase -= 1;
        this.playbackRead = (this.playbackRead + 1) % this.playback.length;
        if (--this.playbackLength === 0) {
          this.playing = false;
          this.recovering = !this.drains.length;
          this.beginFadeOut();
          this.renderFadeOut(output, index + 1);
          return;
        }
      }
    }
  }
}

registerProcessor('grok-audio', GrokAudioProcessor);
`;
