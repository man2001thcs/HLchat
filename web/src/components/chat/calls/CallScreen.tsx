import { useEffect, useRef, useState, type CSSProperties, type PointerEvent } from 'react';
import { createPortal } from 'react-dom';
import { Camera, CameraOff, Maximize, Mic, MicOff, Minimize, PhoneCall, PhoneOff, SwitchCamera, Volume2, X } from 'lucide-react';
import { useT } from '../../../i18n/index.ts';
import { callDuration } from '../../../services/chatCallProtocol.ts';
import type { ChatConversation } from '../../../services/chatApi.ts';
import { ChatAvatar } from '../ChatAvatar.tsx';
import type { CallController } from './useCall.ts';
import { IncomingCall } from './IncomingCall.tsx';

import { callOverlay, callFrame, callHeader, callBody, callFooter, callIcon } from './callStyles.ts';

type SinkVideo = HTMLVideoElement & { setSinkId?: (device: string) => Promise<void> };
type AudioOutputs = MediaDevices & { selectAudioOutput?: () => Promise<MediaDeviceInfo> };

function VideoTile({ id, name, avatar, stream, show, muted, microphone, sink, outputFailed, className }: {
  id: string; name: string; avatar?: string | null; stream?: MediaStream; show: boolean; muted: boolean; microphone: boolean; sink: string; outputFailed?: (value: boolean) => void; className: string;
}) {
  const t = useT();
  const ref = useRef<SinkVideo>(null);
  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    element.srcObject = stream ?? null;
    if (!muted && element.setSinkId) void element.setSinkId(sink).catch(() => outputFailed?.(true));
    if (stream) void element.play().catch(() => undefined);
    return () => { element.srcObject = null; };
  }, [stream, muted, sink, outputFailed]);
  return <div className={'relative flex min-w-0 items-center justify-center overflow-hidden rounded-xl chat-call-stage ' + className}>
    <video ref={ref} playsInline autoPlay muted={muted} className={'absolute inset-0 h-full w-full object-cover ' + (show ? '' : 'opacity-0')} />
    {!show && <ChatAvatar id={id} name={name} source={avatar} />}
    <span className="absolute inset-x-1 bottom-1 flex w-fit max-w-[calc(100%-0.5rem)] min-w-0 items-center gap-1 rounded-lg bg-white px-2 py-1 text-xs text-slate-900">
      <span className="min-w-0 truncate">{name}</span>{!microphone && <MicOff size={14} className="shrink-0" aria-label={t('chat.callMuted')} />}
    </span>
  </div>;
}

export function CallScreen({ controller, user, rows }: { controller: CallController; user?: string; rows: ChatConversation[] }) {
  const t = useT();
  const { call, phase, minimized, setMinimized } = controller;
  const [now, setNow] = useState(Date.now);
  const [expanded, setExpanded] = useState(true);
  const [sink, setSink] = useState('');
  const [outputError, setOutputError] = useState(false);
  const previewStage = useRef<HTMLDivElement>(null);
  const previewDrag = useRef<{ x: number; y: number; left: number; top: number }>(null);
  const [previewPosition, setPreviewPosition] = useState<{ left: number; top: number }>();
  const frame = useRef<HTMLDivElement>(null);
  const drag = useRef<{ x: number; y: number; left: number; top: number }>(null);
  const [position, setPosition] = useState<{ left: number; top: number }>();
  const answered = call?.answeredAt;
  useEffect(() => {
    if (!answered) return;
    const update = () => setNow(Date.now());
    update();
    const interval = setInterval(update, 1000);
    return () => clearInterval(interval);
  }, [answered]);
  useEffect(() => {
    setExpanded(true);
    setPosition(undefined);
    setPreviewPosition(undefined);
    setSink('');
    setOutputError(false);
  }, [call?.callId]);

  if (!call || !user || !phase || phase === 'finished') return null;
  const row = rows.find(item => item.id === call.conv);
  const avatar = (id: string) => row?.members.find(member => member.id === id)?.avatar;
  const caller = call.participants.find(person => person.account_id === call.startedBy);
  if (phase === 'incoming') return <IncomingCall key={call.callId} controller={controller} name={caller?.name || t('chat.unnamed')} avatar={avatar(call.startedBy)} />;
  const duration = callDuration(answered ? Math.max(0, Math.floor((now - Date.parse(answered)) / 1000)) : 0);
  const status = controller.reconnecting ? t('chat.callReconnecting')
    : phase === 'outgoing' ? t('chat.callRinging')
    : !Object.values(controller.streams).some(stream => stream.getTracks().some(track => track.readyState === 'live'))
      ? t('chat.callConnecting') : t('chat.callOngoing', { duration });
  const title = row?.title || call.participants.filter(person => person.account_id !== user).map(person => person.name).join(', ') || t('chat.title');
  const reopening = minimized && createPortal(<button type="button" onClick={() => setMinimized(false)}
    className="fixed inset-x-3 bottom-[calc(5rem+env(safe-area-inset-bottom))] z-[105] inline-flex min-h-10 items-center justify-center gap-2 rounded-full border border-slate-200 bg-white px-4 text-sm font-semibold shadow-lg sm:left-auto sm:bottom-5">
    <PhoneCall size={17} />{status}
  </button>, document.body);

  const self = call.participants.find(person => person.account_id === user);
  const others = call.participants.filter(person => person.account_id !== user && (person.state === 'joined' || phase === 'outgoing' && person.state === 'invited'));
  const grouped = others.length > 1;
  const beginDrag = (event: PointerEvent<HTMLDivElement>) => {
    if (expanded || !matchMedia('(min-width: 640px)').matches || (event.target as Element).closest('button')) return;
    const bounds = frame.current?.getBoundingClientRect();
    if (!bounds) return;
    drag.current = { x: event.clientX, y: event.clientY, left: bounds.left, top: bounds.top };
    event.currentTarget.setPointerCapture(event.pointerId);
  };
  const moveDrag = (event: PointerEvent<HTMLDivElement>) => {
    const start = drag.current;
    const bounds = frame.current?.getBoundingClientRect();
    if (start && bounds) setPosition({
      left: Math.max(0, Math.min(innerWidth - bounds.width, start.left + event.clientX - start.x)),
      top: Math.max(0, Math.min(innerHeight - bounds.height, start.top + event.clientY - start.y)),
    });
  };
  const outputSupported = typeof (HTMLVideoElement.prototype as SinkVideo).setSinkId === 'function';
  const changeOutput = async () => {
    try {
      const devices = navigator.mediaDevices as AudioOutputs;
      if (sink) setSink('');
      else if (devices.selectAudioOutput) setSink((await devices.selectAudioOutput()).deviceId);
      else {
        const outputs = (await devices.enumerateDevices()).filter(device => device.kind === 'audiooutput');
        const speaker = outputs.find(device => device.deviceId !== 'default' && /speaker|扬声器|loa/i.test(device.label));
        if (!speaker) throw new Error();
        setSink(speaker.deviceId);
      }
      setOutputError(false);
    } catch { setOutputError(true); }
  };

  return <>{reopening}{createPortal(<div className={minimized ? 'hidden' : expanded ? callOverlay + ' w-screen sm:p-0!' : callOverlay + ' sm:pointer-events-none sm:bg-transparent'}
    data-chat-call={call.callId} role="dialog" aria-modal={expanded || !matchMedia('(min-width: 640px)').matches || undefined} aria-label={title}>
    <div ref={frame} style={!expanded && position ? {
      '--call-left': Math.max(0, Math.min(position.left, innerWidth - 512)) + 'px',
      '--call-top': Math.max(0, Math.min(position.top, innerHeight - 320)) + 'px',
    } as CSSProperties : undefined}
      className={callFrame + (expanded ? ' max-w-none sm:h-dvh sm:max-h-dvh sm:rounded-none' : ' max-w-lg sm:pointer-events-auto '
        + (position ? 'sm:fixed sm:left-[var(--call-left)] sm:top-[var(--call-top)]' : 'sm:absolute sm:right-4 sm:bottom-4'))}>
      <div className={callHeader + (!expanded ? ' sm:cursor-move sm:touch-none' : '')} onPointerDown={beginDrag} onPointerMove={moveDrag}
        onLostPointerCapture={() => { drag.current = null; }}>
        <div className="flex-1 min-w-0">
          <h2 className="truncate text-sm font-bold sm:text-base">{title}</h2>
          <p className="truncate text-xs text-slate-600" role="status">{status}</p>
        </div>
        <div className="flex shrink-0 gap-1">
          <div className="hidden sm:block">
            <button type="button" className={callIcon} onClick={() => setExpanded(!expanded)}
              aria-label={t(expanded ? 'chat.callRestore' : 'chat.callExpand')}>{expanded ? <Minimize size={18} /> : <Maximize size={18} />}</button>
          </div>
          <button type="button" className={callIcon} onClick={() => setMinimized(true)} aria-label={t('chat.callMinimize')}><X size={18} /></button>
        </div>
      </div>
      <div className={callBody + ' chat-call-stage'}>
        <div ref={previewStage} className={'relative grid min-h-52 h-full gap-2 overflow-hidden ' + (grouped ? 'grid-cols-2 grid-rows-2' : 'grid-cols-1 sm:min-h-64')}>
          {others.map(person => <VideoTile key={person.account_id} id={person.account_id} name={person.name} avatar={avatar(person.account_id)}
            stream={controller.streams[person.account_id]} show={person.video && !!controller.streams[person.account_id]?.getVideoTracks().length}
            muted={false} microphone={person.audio} sink={sink} outputFailed={setOutputError} className={grouped ? '' : 'h-full'} />)}
          {grouped ? <VideoTile id={user} name={self?.name || t('chat.unnamed')} avatar={avatar(user)} stream={controller.local}
            show={controller.video} muted microphone={controller.audio} sink="" className="" />
            : <div className="absolute right-2 top-2 z-10 h-[var(--preview-h)] w-[var(--preview-w)] cursor-move touch-none overflow-hidden rounded-xl border border-slate-200 shadow-sm [--preview-h:6rem] [--preview-w:6rem] sm:[--preview-h:7rem] sm:[--preview-w:8rem]"
              style={previewPosition ? { left: `clamp(0px, ${previewPosition.left}px, calc(100% - var(--preview-w)))`, top: `clamp(0px, ${previewPosition.top}px, calc(100% - var(--preview-h)))`, right: 'auto' } : undefined}
              onPointerDown={event => {
                if (event.button !== 0) return;
                const tile = event.currentTarget;
                previewDrag.current = { x: event.clientX, y: event.clientY, left: tile.offsetLeft, top: tile.offsetTop };
                tile.setPointerCapture(event.pointerId);
              }}
              onPointerMove={event => {
                const start = previewDrag.current;
                const stage = previewStage.current;
                if (!start || !stage) return;
                setPreviewPosition({
                  left: Math.max(0, Math.min(stage.clientWidth - event.currentTarget.offsetWidth, start.left + event.clientX - start.x)),
                  top: Math.max(0, Math.min(stage.clientHeight - event.currentTarget.offsetHeight, start.top + event.clientY - start.y)),
                });
              }}
              onLostPointerCapture={() => { previewDrag.current = null; }}>
              <VideoTile id={user} name={self?.name || t('chat.unnamed')} avatar={avatar(user)} stream={controller.local}
                show={controller.video} muted microphone={controller.audio} sink="" className="size-full" />
            </div>}
        </div>
        {outputError && <p role="status" className="mt-2 rounded-lg bg-rose-50 p-2 text-sm text-rose-800">{t('chat.callOutputError')}</p>}
      </div>
      <div className={callFooter + ' justify-center gap-2 sm:gap-3'}>
        <button type="button" className={callIcon + ' size-12'} aria-label={t('chat.callMic')} aria-pressed={controller.audio} onClick={controller.toggleAudio}>
          {controller.audio ? <Mic size={19} /> : <MicOff size={19} />}
        </button>
        <button type="button" className={callIcon + ' size-12'} aria-label={t(controller.video ? 'chat.callToAudio' : 'chat.callToVideo')}
          aria-pressed={controller.video} onClick={() => void controller.changeVideo()}>{controller.video ? <Camera size={19} /> : <CameraOff size={19} />}</button>
        {controller.video && <button type="button" className={callIcon + ' size-12'} aria-label={t('chat.callSwitchCamera')} onClick={() => void controller.changeVideo(true)}><SwitchCamera size={19} /></button>}
        {outputSupported && <button type="button" className={callIcon + ' size-12'} aria-label={t('chat.callSpeaker')} aria-pressed={!!sink} onClick={() => void changeOutput()}><Volume2 size={19} /></button>}
        <button type="button" className={'inline-flex size-12 shrink-0 items-center justify-center rounded-full bg-rose-700 text-white hover:bg-rose-800'} aria-label={t('chat.callEnd')} onClick={() => controller.end()}><PhoneOff size={19} /></button>
      </div>
    </div>
  </div>, document.body)}</>;
}
