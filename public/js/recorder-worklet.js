// Runs on Safari's audio thread: forwards microphone samples to the page in ~40 ms batches.
class GymSyncRecorder extends AudioWorkletProcessor {
  constructor() {
    super();
    this.parts = [];
    this.length = 0;
  }

  process(inputs) {
    const channel = inputs[0] && inputs[0][0];
    if (channel && channel.length) {
      this.parts.push(new Float32Array(channel));
      this.length += channel.length;
      if (this.length >= 2048) {
        const out = new Float32Array(this.length);
        let offset = 0;
        for (const p of this.parts) {
          out.set(p, offset);
          offset += p.length;
        }
        this.port.postMessage(out, [out.buffer]);
        this.parts = [];
        this.length = 0;
      }
    }
    return true;
  }
}

registerProcessor('gymsync-recorder', GymSyncRecorder);
