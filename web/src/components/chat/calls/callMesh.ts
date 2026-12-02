import type { CallData } from '../../../services/chatCallProtocol.ts';

export interface CallPeer {
  close: () => void;
  receive: (data: CallData) => Promise<void>;
  track: (kind: 'audio' | 'video', track: MediaStreamTrack | null) => Promise<void>;
  resume: () => void;
}

export function createCallPeer(options: {
  polite: boolean; iceServers: RTCIceServer[]; send: (data: CallData) => void;
  stream: (stream: MediaStream) => void; reconnecting: (value: boolean) => void; timeout: () => void;
}): CallPeer {
  const pc = new RTCPeerConnection({ iceServers: options.iceServers });
  const remote = new MediaStream();
  const senders = new Map<string, RTCRtpSender>();
  let makingOffer = false;
  let ignoreOffer = false;
  let settingAnswer = false;
  let candidates: RTCIceCandidateInit[] = [];
  let operations = Promise.resolve();
  let closed = false;
  let timer = setTimeout(options.timeout, 15_000);
  let repairing = false;
  const run = (action: () => Promise<void>) => {
    operations = operations.then(async () => { if (!closed) await action(); }).catch(() => {
      if (!closed && !repairing) restart();
    });
    return operations;
  };
  const description = () => {
    const local = pc.localDescription;
    if (local?.type === 'offer' || local?.type === 'answer') options.send({ type: local.type, sdp: local.sdp });
  };
  const restart = () => {
    if (closed || repairing) return;
    repairing = true;
    options.reconnecting(true);
    clearTimeout(timer);
    timer = setTimeout(options.timeout, 15_000);
    pc.restartIce();
  };
  pc.onnegotiationneeded = () => void run(async () => {
    if (pc.signalingState !== 'stable') return;
    try {
      makingOffer = true;
      await pc.setLocalDescription();
      description();
    } finally { makingOffer = false; }
  });
  pc.onicecandidate = ({ candidate }) => {
    if (candidate) options.send({ type: 'ice', candidate: candidate.toJSON() });
  };
  pc.ontrack = ({ track }) => {
    remote.addTrack(track);
    options.stream(remote);
  };
  pc.oniceconnectionstatechange = () => {
    if (pc.iceConnectionState === 'connected' || pc.iceConnectionState === 'completed') {
      clearTimeout(timer);
      repairing = false;
      options.reconnecting(false);
    } else if (pc.iceConnectionState === 'disconnected' || pc.iceConnectionState === 'failed') restart();
  };

  return {
    resume: () => {
      if (!repairing && pc.signalingState === 'stable' && ['connected', 'completed'].includes(pc.iceConnectionState)) return;
      void run(async () => {
        if (pc.signalingState === 'have-local-offer') await pc.setLocalDescription({ type: 'rollback' });
        if (repairing) pc.restartIce();
        else restart();
      });
    },
    close: () => {
      closed = true;
      clearTimeout(timer);
      pc.close();
      remote.getTracks().forEach(track => track.stop());
    },
    track: (kind, track) => run(async () => {
      const sender = senders.get(kind);
      if (sender) await sender.replaceTrack(track);
      else if (track) senders.set(kind, pc.addTrack(track));
    }),
    receive: data => run(async () => {
      if (data.type === 'restart') { restart(); return; }
      if (data.type === 'ice') {
        if (ignoreOffer) return;
        if (!pc.remoteDescription) {
          if (candidates.length < 128) candidates.push(data.candidate);
        } else {
          await pc.addIceCandidate(data.candidate).catch(() => undefined);
        }
        return;
      }
      const ready = !makingOffer && (pc.signalingState === 'stable' || settingAnswer);
      ignoreOffer = data.type === 'offer' && !ready && !options.polite;
      if (ignoreOffer) {
        candidates = [];
        return;
      }
      if (data.type === 'answer' && pc.signalingState !== 'have-local-offer') return;
      settingAnswer = data.type === 'answer';
      try { await pc.setRemoteDescription({ type: data.type, sdp: data.sdp }); }
      finally { settingAnswer = false; }
      for (const candidate of candidates) await pc.addIceCandidate(candidate).catch(() => undefined);
      candidates = [];
      if (data.type === 'offer') {
        await pc.setLocalDescription();
        description();
      }
    }),
  };
}
