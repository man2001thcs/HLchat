import { useEffect, useRef, useState } from 'react';
import { t } from '../../../i18n/index.ts';
import { chatApi, chatError } from '../../../services/chatApi.ts';
import { callPhase, type CallCommand, type CallEvent, type CallMedia, type CallSnapshot } from '../../../services/chatCallProtocol.ts';
import { chatDevice, sendChatCall, subscribeChatCalls } from '../../../services/chatRealtime.ts';
import { showAlert } from '../../common/dialogs.tsx';
import { createCallPeer, type CallPeer } from './callMesh.ts';

const permissionError = (error: unknown) => {
  const name = error instanceof Error ? error.name : '';
  void showAlert(t(name === 'NotAllowedError' || name === 'SecurityError' ? 'chat.callPermission'
    : name === 'NotFoundError' || name === 'OverconstrainedError' ? 'chat.callNoDevice' : 'chat.callDeviceError'));
};
const capture = (constraints: MediaStreamConstraints) => {
  if (!navigator.mediaDevices?.getUserMedia) return Promise.reject(new DOMException('', 'SecurityError'));
  return navigator.mediaDevices.getUserMedia(constraints);
};
const stop = (stream?: MediaStream) => stream?.getTracks().forEach(track => track.stop());

export function useCall(user?: string) {
  const [call, setCall] = useState<CallSnapshot>();
  const [local, setLocal] = useState<MediaStream>();
  const [audio, setAudio] = useState(true);
  const [video, setVideo] = useState(false);
  const [streams, setStreams] = useState<Record<string, MediaStream>>({});
  const [reconnecting, setReconnecting] = useState(false);
  const [pending, setPending] = useState(false);
  const [minimized, setMinimized] = useState(false);
  const state = useRef<{
    call?: CallSnapshot; stream?: MediaStream; ice?: RTCIceServer[]; request?: string; requestedConv?: string; generation: number;
    peers: Map<string, CallPeer>; repairing: Set<string>; signals: Extract<CallEvent, { type: 'call-signal' }>[];
    closed: Set<string>; endOnReconnect?: string; facing: 'user' | 'environment'; connected: boolean; reconnectTimer?: ReturnType<typeof setTimeout>; requestTimer?: ReturnType<typeof setTimeout>;
  }>({ generation: 0, peers: new Map(), repairing: new Set(), signals: [], closed: new Set(), facing: 'user', connected: true }).current;

  function clearMedia() {
    state.generation++;
    clearTimeout(state.reconnectTimer);
    clearTimeout(state.requestTimer);
    state.request = undefined;
    state.requestedConv = undefined;
    state.peers.forEach(peer => peer.close());
    state.peers.clear();
    state.repairing.clear();
    state.signals = [];
    state.ice = undefined;
    stop(state.stream);
    state.stream = undefined;
    setLocal(undefined);
    setStreams({});
    setReconnecting(false);
    setPending(false);
  }

  function closeView() {
    clearMedia();
    state.call = undefined;
    setCall(undefined);
    setMinimized(false);
  }

  function end(network = false) {
    const id = state.call?.callId;
    if (!id) return;
    rememberClosed(id);
    if (!sendChatCall({ type: 'call-end', callId: id })) state.endOnReconnect = id;
    closeView();
    if (network) void showAlert(t('chat.callConnectionLost'));
  }

  function rememberClosed(id: string) {
    if (state.closed.size >= 100) state.closed.delete(state.closed.values().next().value!);
    state.closed.add(id);
  }

  function sendMedia(id: string) {
    sendChatCall({ type: 'call-media', callId: id,
      audio: state.stream?.getAudioTracks().some(track => track.enabled) ?? false,
      video: state.stream?.getVideoTracks().some(track => track.enabled) ?? false });
  }

  function mesh(snapshot: CallSnapshot) {
    if (!user || !state.stream || !state.ice) return;
    const joined = new Set(snapshot.participants.filter(person => person.state === 'joined' && person.account_id !== user).map(person => person.account_id));
    for (const [id, peer] of state.peers) {
      if (joined.has(id)) continue;
      peer.close();
      state.peers.delete(id);
      state.repairing.delete(id);
      setStreams(current => { const next = { ...current }; delete next[id]; return next; });
    }
    setReconnecting(state.repairing.size > 0 || !state.connected);
    for (const id of joined) {
      if (state.peers.has(id)) continue;
      const peer = createCallPeer({
        polite: user > id, iceServers: state.ice,
        send: data => { sendChatCall({ type: 'call-signal', callId: snapshot.callId, to: id, data }); },
        stream: stream => setStreams(current => ({ ...current, [id]: stream })),
        reconnecting: value => {
          if (value) state.repairing.add(id);
          else state.repairing.delete(id);
          setReconnecting(state.repairing.size > 0 || !state.connected);
        },
        timeout: () => end(true),
      });
      state.peers.set(id, peer);
      for (const track of state.stream.getTracks()) if (track.kind === 'audio' || track.kind === 'video') void peer.track(track.kind, track);
    }
    state.signals = state.signals.filter(signal => {
      if (signal.callId !== snapshot.callId) return false;
      const peer = state.peers.get(signal.from);
      if (peer) void peer.receive(signal.data);
      return !peer;
    });
  }

  const receive = useRef<(event: CallEvent | 'connected' | 'disconnected') => void>(() => {});
  receive.current = event => {
    if (!user) return;
    if (event === 'connected') {
      state.connected = true;
      clearTimeout(state.reconnectTimer);
      state.peers.forEach(peer => peer.resume());
      setReconnecting(state.repairing.size > 0);
      if (state.endOnReconnect && sendChatCall({ type: 'call-end', callId: state.endOnReconnect })) state.endOnReconnect = undefined;
      return;
    }
    if (event === 'disconnected') {
      state.connected = false;
      if (state.call && state.stream && state.call.device === chatDevice()) {
        setReconnecting(true);
        state.reconnectTimer = setTimeout(() => end(true), 15_000);
      }
      return;
    }
    if (event.type === 'call-error') {
      if (event.request === 'call-start' && state.request === 'call-start') {
        clearMedia();
        void showAlert(chatError(t, new Error(event.code)));
      } else if (event.request === 'call-accept' && state.request === 'call-accept') {
        clearMedia();
        void showAlert(chatError(t, new Error(event.code)));
      }
      return;
    }
    if (state.closed.has(event.callId)) {
      if (event.type !== 'call-update' || state.request !== 'call-start' || event.conv !== state.requestedConv ||
        !['outgoing', 'active'].includes(callPhase(event, user, chatDevice()))) return;
      state.closed.delete(event.callId);
    }
    if (event.type === 'call-signal') {
      if (state.call?.callId !== event.callId && !state.request) return;
      const peer = state.peers.get(event.from);
      if (peer) void peer.receive(event.data);
      else if (state.signals.length < 256) state.signals.push(event);
      return;
    }
    if (event.type === 'call-media') {
      if (state.call?.callId !== event.callId) return;
      state.call = { ...state.call, participants: state.call.participants.map(person => person.account_id === event.from
        ? { ...person, audio: event.audio, video: event.video } : person) };
      setCall(state.call);
      return;
    }
    const phase = callPhase(event, user, chatDevice());
    const previous = state.call;
    if (phase === 'finished') {
      if (previous?.callId === event.callId) {
        rememberClosed(event.callId);
        closeView();
        if (event.status === 'missed' && previous.startedBy === user) void showAlert(t('chat.callMissed'));
        if (event.status === 'declined' && previous.startedBy === user) void showAlert(t('chat.callDeclined'));
      } else if (state.request === 'call-start' && event.conv === state.requestedConv && event.startedBy === user && event.device === chatDevice()) {
        clearMedia();
        if (event.status === 'busy' || event.status === 'failed' || event.status === 'missed') {
          void showAlert(t(event.status === 'busy' ? 'chat.callBusy' : event.status === 'missed' ? 'chat.callMissed' : 'chat.callUnavailable'));
        }
      } else if (state.request === 'call-start' && event.conv === state.requestedConv && event.device && event.participants.some(p => p.account_id === user && p.state === 'joined')) {
        clearMedia();
        void showAlert(t('chat.callOtherDevice'));
      }
      return;
    }
    if (previous && previous.callId !== event.callId) return;
    if (!previous) setMinimized(false);
    state.call = event;
    setCall(event);
    if (phase === 'incoming') {
      if (state.request === 'call-start') clearMedia();
      if (!previous) window.npcDesktop?.incomingCall?.();
      return;
    }
    if (!state.stream) { end(); return; }
    if (state.request === 'call-start' || state.request === 'call-accept') {
      clearTimeout(state.requestTimer);
      state.request = undefined;
      state.requestedConv = undefined;
      setPending(false);
      sendMedia(event.callId);
    }
    if (phase === 'active') mesh(event);
  };

  useEffect(() => {
    if (!user) return;
    const unsubscribe = subscribeChatCalls(event => receive.current(event));
    return () => {
      unsubscribe();
      const current = state.call;
      if (current?.device === chatDevice()) sendChatCall({ type: 'call-end', callId: current.callId });
      closeView();
      state.closed.clear();
      state.endOnReconnect = undefined;
    };
    // Call subscriptions are scoped to the signed-in account.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user]);

  async function prepare(command: Extract<CallCommand, { type: 'call-start' }> | { type: 'call-accept'; callId: string }, media: CallMedia) {
    if (state.request) return;
    const generation = ++state.generation;
    state.request = command.type;
    state.requestedConv = command.type === 'call-start' ? command.conv : undefined;
    setPending(true);
    state.facing = 'user';
    try {
      if (typeof RTCPeerConnection === 'undefined') throw new DOMException('', 'NotFoundError');
      const stream = await capture({ audio: true, video: media === 'video' });
      if (generation !== state.generation) { stop(stream); return; }
      state.stream = stream;
      const { iceServers } = await chatApi.callIce();
      if (generation !== state.generation) return;
      state.ice = iceServers;
      setLocal(stream);
      setAudio(true);
      setVideo(media === 'video');
      if (!sendChatCall(command)) throw new Error('CHAT_ERROR');
      state.requestTimer = setTimeout(() => {
        if (state.generation === generation && state.request) {
          clearMedia();
          void showAlert(t('chat.callConnectionLost'));
        }
      }, 8000);
    } catch (error) {
      if (generation !== state.generation) return;
      clearMedia();
      if (error instanceof DOMException) permissionError(error);
      else void showAlert(chatError(t, error));
    }
  }

  function start(conv: string, media: CallMedia) {
    if (state.call?.conv === conv && state.call.device === chatDevice()) { setMinimized(false); return; }
    if (state.call?.conv === conv && callPhase(state.call, user!, chatDevice()) === 'incoming') { accept(media); return; }
    if (state.call) { void showAlert(t('chat.callBusy')); return; }
    void prepare({ type: 'call-start', conv, media }, media);
  }

  function accept(media: CallMedia) {
    if (state.call) void prepare({ type: 'call-accept', callId: state.call.callId }, media);
  }

  function decline() {
    if (state.call && sendChatCall({ type: 'call-decline', callId: state.call.callId })) {
      rememberClosed(state.call.callId);
      closeView();
    }
  }

  function toggleAudio() {
    const track = state.stream?.getAudioTracks()[0];
    if (!track || !state.call) return;
    track.enabled = !track.enabled;
    setAudio(track.enabled);
    sendMedia(state.call.callId);
  }

  async function changeVideo(switchCamera = false) {
    const stream = state.stream;
    const current = state.call;
    if (!stream || !current || state.request) return;
    state.request = 'camera';
    const previous = stream.getVideoTracks()[0];
    try {
      if (previous) {
        stream.removeTrack(previous);
        previous.stop();
        setVideo(false);
        await Promise.all([...state.peers.values()].map(peer => peer.track('video', null)));
      }
      if (!previous || switchCamera) {
        if (switchCamera) state.facing = state.facing === 'user' ? 'environment' : 'user';
        const next = await capture({ video: { facingMode: switchCamera ? { exact: state.facing } : state.facing } });
        if (state.stream !== stream) { stop(next); return; }
        const track = next.getVideoTracks()[0];
        stream.addTrack(track);
        await Promise.all([...state.peers.values()].map(peer => peer.track('video', track)));
        if (state.stream === stream) setVideo(true);
      }
    } catch (error) {
      if (state.stream === stream) permissionError(error);
    } finally {
      if (state.stream === stream) {
        state.request = undefined;
        sendMedia(current.callId);
      }
    }
  }

  return { call, local, audio, video, streams, reconnecting, pending, minimized, setMinimized,
    start, accept, decline, end, toggleAudio, changeVideo, phase: call && user ? callPhase(call, user, chatDevice()) : undefined };
}

export type CallController = ReturnType<typeof useCall>;
