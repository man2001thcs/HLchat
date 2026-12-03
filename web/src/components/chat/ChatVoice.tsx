import { Mic, Pause, Play, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { useT } from '../../i18n/index.ts';
import { chatApi, type ChatAttachment } from '../../services/chatApi.ts';
import { showAlert } from '../common/dialogs.tsx';

const control = 'inline-flex min-h-10 min-w-10 items-center justify-center rounded-lg hover:bg-slate-100';
const maxMs = 5 * 60_000;

type Recording = {
  cancelled: boolean; started: number; x: number | null;
  stop?: () => void;
};

export function VoiceRecorder({ send }: { send: (file: File, waveform: number[]) => void }) {
  const t = useT();
  const current = useRef<Recording | null>(null);
  const [active, setActive] = useState(false);
  const [elapsed, setElapsed] = useState(0);
  const finish = (cancelled: boolean) => {
    const recording = current.current;
    if (!recording) return;
    current.current = null;
    recording.cancelled = cancelled;
    recording.stop?.();
    setActive(false);
  };
  useEffect(() => () => {
    const recording = current.current;
    current.current = null;
    if (recording) { recording.cancelled = true; recording.stop?.(); }
  }, []);

  const start = async (x: number | null) => {
    if (current.current) return;
    const recording: Recording = { cancelled: false, started: 0, x };
    current.current = recording;
    setElapsed(0);
    setActive(true);
    let stream: MediaStream | undefined;
    let context: AudioContext | undefined;
    try {
      const mimeType = ['audio/webm;codecs=opus', 'audio/mp4;codecs=mp4a.40.2', 'audio/mp4']
        .find(type => typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported(type));
      if (!mimeType) throw new Error();
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (current.current !== recording) { stream.getTracks().forEach(track => track.stop()); return; }
      const recorder = new MediaRecorder(stream, { mimeType });
      context = new AudioContext();
      void context.resume().catch(() => undefined);
      const analyser = context.createAnalyser();
      context.createMediaStreamSource(stream).connect(analyser);
      const buffer = new Uint8Array(analyser.fftSize);
      const chunks: Blob[] = [];
      const amplitudes: number[] = [];
      recording.started = performance.now();
      recorder.ondataavailable = event => { if (event.data.size) chunks.push(event.data); };
      recorder.start(250);
      const interval = setInterval(() => {
        analyser.getByteTimeDomainData(buffer);
        amplitudes.push(Math.min(1, Math.max(...buffer.map(value => Math.abs(value - 128))) / 96));
        setElapsed(Math.floor((performance.now() - recording.started) / 1000));
      }, 100);
      const timeout = setTimeout(() => finish(false), maxMs - 300);
      recording.stop = () => {
        clearInterval(interval);
        clearTimeout(timeout);
        if (recorder.state !== 'inactive') recorder.stop();
        stream?.getTracks().forEach(track => track.stop());
        void context?.close();
      };
      recorder.onerror = () => {
        finish(true);
        void showAlert(t('chat.voiceUnavailable'));
      };
      recorder.onstop = () => {
        if (recording.cancelled || !chunks.length || performance.now() - recording.started < 250) return;
        const window = Math.max(1, Math.ceil(amplitudes.length / 64));
        const waveform = [];
        for (let index = 0; index < amplitudes.length; index += window) {
          waveform.push(Math.max(...amplitudes.slice(index, index + window)));
        }
        send(new File(chunks, mimeType.startsWith('audio/webm') ? 'voice.webm' : 'voice.m4a', { type: mimeType }), waveform);
      };
    } catch {
      stream?.getTracks().forEach(track => track.stop());
      void context?.close();
      if (current.current === recording) {
        finish(true);
        void showAlert(t('chat.voiceUnavailable'));
      }
    }
  };
  return <div className="flex shrink-0 items-center">
    {active && <button type="button" className={control} onClick={() => finish(true)} aria-label={t('common.cancel')}><X size={16} /></button>}
    <button type="button" className={control + ' min-h-11 min-w-11 rounded-full touch-none ' + (active ? 'text-rose-700' : '')} aria-label={t('chat.voiceRecord')} aria-pressed={active}
      title={t('chat.voiceRecord')} onPointerDown={event => {
        if (event.button !== 0) return;
        event.currentTarget.setPointerCapture(event.pointerId);
        void start(event.clientX);
      }} onPointerMove={event => {
        const x = current.current?.x;
        if (x != null && Math.abs(event.clientX - x) > 72) finish(true);
      }} onPointerUp={() => finish(false)} onPointerCancel={() => finish(true)}
      onClick={event => { if (!event.detail) { if (active) finish(false); else void start(null); } }}>
      {active ? <span className="text-xs tabular-nums">{Math.floor(elapsed / 60)}:{String(elapsed % 60).padStart(2, '0')}</span> : <Mic size={18} />}
    </button>
  </div>;
}

export function VoicePlayer({ file, waveform = [] }: { file: ChatAttachment; waveform?: number[] }) {
  const t = useT();
  const audio = useRef<HTMLAudioElement>(null);
  const [playing, setPlaying] = useState(false);
  const [time, setTime] = useState(0);
  const [rate, setRate] = useState(1);
  const [url, setUrl] = useState('');
  const toggle = async () => {
    const element = audio.current;
    if (!element) return;
    if (!element.paused) { element.pause(); return; }
    try {
      if (!url) {
        const link = await chatApi.attachment(file.id);
        element.src = link;
        setUrl(link);
      }
      element.playbackRate = rate;
      await element.play();
    } catch { setUrl(''); void showAlert(t('chat.voiceUnavailable')); }
  };
  return <div className="my-1 w-full min-w-0 rounded-lg bg-white px-1 text-slate-900">
    <audio ref={audio} onPlay={() => setPlaying(true)} onPause={() => setPlaying(false)} onEnded={() => setPlaying(false)}
      onTimeUpdate={event => setTime(event.currentTarget.currentTime)} />
    <div className="flex min-w-0 items-center gap-1">
      <button type="button" className={control} onClick={() => void toggle()} aria-label={t(playing ? 'chat.voicePause' : 'chat.voicePlay')}>
        {playing ? <Pause size={16} /> : <Play size={16} />}
      </button>
      <div className="relative min-w-0 flex-1">
        <div className="flex h-8 items-center gap-px" aria-hidden="true">{waveform.map((level, index) =>
          <span key={index} className={'min-w-0 flex-1 rounded-full ' + (time / (file.duration || 1) > index / waveform.length ? 'bg-sky-700' : 'bg-slate-400')}
            style={{ height: Math.min(100, Math.max(8, level * 100)) + '%' }} />)}</div>
        <input type="range" className="absolute inset-0 w-full opacity-0 focus:opacity-100" aria-label={t('chat.voiceSeek')}
          min={0} max={file.duration || 1} step={0.1} value={time} disabled={!url}
          onChange={event => { if (audio.current) audio.current.currentTime = Number(event.target.value); setTime(Number(event.target.value)); }} />
      </div>
      <button type="button" className={control + ' text-xs tabular-nums'} aria-label={t('chat.voiceRate', { n: rate })} onClick={() => {
        const next = rate === 1 ? 1.5 : rate === 1.5 ? 2 : 1;
        if (audio.current) audio.current.playbackRate = next;
        setRate(next);
      }}>{new Intl.NumberFormat().format(rate)}×</button>
    </div>
    <span className="block px-2 pb-1 text-xs tabular-nums">{Math.floor(time / 60)}:{String(Math.floor(time % 60)).padStart(2, '0')}</span>
  </div>;
}
