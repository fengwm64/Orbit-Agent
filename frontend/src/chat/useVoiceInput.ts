import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import { api } from '../app/api';

export type VoiceState = 'idle' | 'recording' | 'transcribing';

const SAMPLE_RATE = 16000;          // DeepSeek 要求 16 位 PCM WAV（8k–48kHz）；16k 时 120 秒约 3.8MB，稳在 8MiB 内
const SILENCE_MS = 3000;            // 用户指定：说完静音 3 秒即自动结束并转写
const MAX_DURATION_MS = 110000;     // API 上限 120 秒，留 10 秒余量
const MAX_AUDIO_BYTES = 8 * 1024 * 1024 - 64 * 1024;
const VOICE_RMS = 0.012;            // 语音/静音能量阈值
const VOICE_CHUNKS = 2;             // 连续超阈值块数，视为已开始说话

interface RecordingSession {
  sampleRate: number; chunks: Float32Array[];
  stop(): void;
}

export interface VoiceControls {
  state: VoiceState;
  toggle(): void;
  /** 结束录音并转写，文本经 onText 交输入框。 */
  stop(): void;
  /** 取消录音，丢弃已录内容。 */
  cancel(): void;
  /** 录音期间的 AnalyserNode，供波形组件逐帧读取实时音量；空闲时为 null。 */
  analyser: RefObject<AnalyserNode | null>;
}

/** 把 Float32 采样合并、按需线性重采样到 16k，编码成 16 位单声道 WAV。 */
function encodeWav(chunks: Float32Array[], sampleRate: number): Blob {
  let total = 0;
  for (const chunk of chunks) total += chunk.length;
  const merged = new Float32Array(total);
  let offset = 0;
  for (const chunk of chunks) { merged.set(chunk, offset); offset += chunk.length; }
  let samples = merged;
  if (sampleRate !== SAMPLE_RATE) {
    const ratio = sampleRate / SAMPLE_RATE;
    const length = Math.max(1, Math.floor(total / ratio));
    samples = new Float32Array(length);
    for (let index = 0; index < length; index++) {
      const position = index * ratio;
      const base = Math.floor(position);
      const next = Math.min(total - 1, base + 1);
      samples[index] = merged[base] + (merged[next] - merged[base]) * (position - base);
    }
  }
  const pcm = new Int16Array(samples.length);
  for (let index = 0; index < samples.length; index++) {
    const value = Math.max(-1, Math.min(1, samples[index]));
    pcm[index] = value < 0 ? value * 0x8000 : value * 0x7fff;
  }
  const header = new ArrayBuffer(44);
  const view = new DataView(header);
  const ascii = (at: number, value: string) => { for (let i = 0; i < value.length; i++) view.setUint8(at + i, value.charCodeAt(i)); };
  ascii(0, 'RIFF'); view.setUint32(4, 36 + pcm.byteLength, true); ascii(8, 'WAVE');
  ascii(12, 'fmt '); view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
  view.setUint32(24, SAMPLE_RATE, true); view.setUint32(28, SAMPLE_RATE * 2, true);
  view.setUint16(32, 2, true); view.setUint16(34, 16, true);
  ascii(36, 'data'); view.setUint32(40, pcm.byteLength, true);
  return new Blob([header, pcm.buffer], { type: 'audio/wav' });
}

/** 语音输入：采集 16k PCM + 静音检测；说完静音 3 秒自动转写，转写文本经 onText 交输入框。 */
export function useVoiceInput({ enabled, onText, onError }: {
  enabled: boolean; onText(text: string): void; onError(message: string): void;
}): VoiceControls {
  const [state, setState] = useState<VoiceState>('idle');
  const session = useRef<RecordingSession | null>(null);
  const analyser = useRef<AnalyserNode | null>(null);

  /** 结束录音；transcribe=false 直接丢弃（取消、卸载与功能关闭时的清理）。 */
  const finish = useCallback(async (transcribe: boolean) => {
    const current = session.current;
    if (!current) return;
    session.current = null;
    analyser.current = null;
    current.stop();
    if (!transcribe) { setState('idle'); return; }
    setState('transcribing');
    try {
      const audio = encodeWav(current.chunks, current.sampleRate);
      if (audio.size > MAX_AUDIO_BYTES) throw new Error('录音过长，请分多次输入。');
      const { text } = await api.asr(audio);
      if (text.trim()) onText(text.trim());
      else onError('未识别到语音内容，请靠近麦克风后重试。');
    } catch (error) {
      onError(error instanceof Error ? error.message : String(error));
    } finally {
      setState('idle');
    }
  }, [onText, onError]);

  const start = useCallback(async () => {
    if (session.current) return;
    let stream: MediaStream;
    try { stream = await navigator.mediaDevices.getUserMedia({ audio: true }); }
    catch { onError('需要麦克风权限才能语音输入，请在浏览器地址栏允许后重试。'); return; }
    try {
      const context = new AudioContext({ sampleRate: SAMPLE_RATE });
      const source = context.createMediaStreamSource(stream);
      const processor = context.createScriptProcessor(4096, 1, 1);
      const meter = context.createAnalyser();
      meter.fftSize = 512;
      source.connect(meter);
      const chunks: Float32Array[] = [];
      const info = { spokenChunks: 0, lastVoiceAt: 0 };
      const startedAt = Date.now();
      processor.onaudioprocess = event => {
        const input = event.inputBuffer.getChannelData(0);
        chunks.push(new Float32Array(input));
        let sum = 0;
        for (let index = 0; index < input.length; index++) sum += input[index] * input[index];
        if (Math.sqrt(sum / input.length) >= VOICE_RMS) { info.spokenChunks++; info.lastVoiceAt = Date.now(); }
        if ((info.spokenChunks >= VOICE_CHUNKS && Date.now() - info.lastVoiceAt >= SILENCE_MS)
          || Date.now() - startedAt >= MAX_DURATION_MS) void finish(true);
      };
      source.connect(processor);
      const mute = context.createGain();
      mute.gain.value = 0;
      processor.connect(mute).connect(context.destination);
      const tracks = stream.getTracks();
      session.current = { sampleRate: context.sampleRate, chunks, stop: () => { tracks.forEach(track => track.stop()); void context.close(); } };
      analyser.current = meter;
      setState('recording');
    } catch (error) {
      stream.getTracks().forEach(track => track.stop());
      onError(error instanceof Error ? error.message : String(error));
    }
  }, [finish, onError]);

  const toggle = useCallback(() => {
    if (session.current) void finish(true);
    else void start();
  }, [finish, start]);

  useEffect(() => () => { session.current?.stop(); }, []);
  useEffect(() => { if (!enabled && session.current) void finish(false); }, [enabled, finish]);

  return {
    state,
    toggle,
    stop: () => void finish(true),
    cancel: () => void finish(false),
    analyser,
  };
}
