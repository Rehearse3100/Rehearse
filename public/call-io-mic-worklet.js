/**
 * call-io-mic-worklet.js
 * Runs on the browser's audio thread for the live call's microphone capture
 * (lib/call-io-mic.ts): hands each block of microphone samples to the page, which turns
 * them into 16 kHz frames. It writes no sound of its own. Plain JavaScript in public/
 * because a worklet is loaded by its address and cannot be bundled with the app.
 */

class CallIOMicProcessor extends AudioWorkletProcessor {
  /**
   * @param {Float32Array[][]} inputs - The microphone, one channel
   * @returns {boolean} true: keep running for the whole call
   */
  process(inputs) {
    const channel = inputs[0] ? inputs[0][0] : undefined;
    if (channel && channel.length > 0) {
      // A copy: the browser reuses the block's memory for the next one.
      this.port.postMessage(channel.slice(0));
    }
    return true;
  }
}

registerProcessor("call-io-mic", CallIOMicProcessor);
