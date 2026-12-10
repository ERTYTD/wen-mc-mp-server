// 语音采集：在音频线程里把麦克风压成 16k 单声道 Int16，按 64ms 一帧送回主线程
class VoiceCaptureProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const target = (options && options.processorOptions && options.processorOptions.targetRate) || 16000;
    this.targetRate = target;
    this.inRate = sampleRate;
    this.ratio = this.inRate / this.targetRate;
    this.acc = [];      // 输入样本累积
    this.out = 0;       // 输出样本计数
    this.frame = 1024;  // 每帧 1024 个 16k 样本 = 64ms
    this.i16 = new Int16Array(this.frame);
    this.n = 0;
  }
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (!ch) return true;
    for (let i = 0; i < ch.length; i++) this.acc.push(ch[i]);
    // 按 ratio 做平均降采样
    while (this.acc.length >= this.ratio) {
      const take = Math.floor(this.ratio);
      let sum = 0;
      for (let j = 0; j < take; j++) sum += this.acc[j];
      const v = sum / take;
      this.acc.splice(0, take);
      const iv = v > 1 ? 32767 : v < -1 ? -32768 : (v < 0 ? v * 32768 : v * 32767);
      this.i16[this.n++] = iv;
      if (this.n >= this.frame) {
        this.port.postMessage(this.i16.slice(0));
        this.n = 0;
      }
    }
    if (this.acc.length > this.ratio * 4) this.acc.splice(0, this.acc.length - Math.floor(this.ratio * 4));
    return true;
  }
}
registerProcessor('voice-capture', VoiceCaptureProcessor);
