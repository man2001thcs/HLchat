export type CallMedia = 'audio' | 'video';
export type CallStatus = 'ringing' | 'active' | 'ended' | 'missed' | 'declined' | 'busy' | 'failed';
export interface CallParticipant {
  account_id: string; name: string; state: 'invited' | 'joined' | 'declined' | 'busy' | 'left';
  audio: boolean; video: boolean;
}
export interface CallSnapshot {
  type: 'call-ring' | 'call-update';
  callId: string; conv: string; media: CallMedia; status: CallStatus;
  startedBy: string; answeredAt?: string; device?: string; participants: CallParticipant[];
}
export type CallData = { type: 'offer' | 'answer'; sdp: string }
  | { type: 'ice'; candidate: RTCIceCandidateInit } | { type: 'restart' };
export type CallEvent = CallSnapshot
  | { type: 'call-signal'; callId: string; from: string; data: CallData }
  | { type: 'call-media'; callId: string; from: string; audio: boolean; video: boolean }
  | { type: 'call-error'; code: string; request?: string };
export type CallCommand = { type: 'call-start'; conv: string; media: CallMedia }
  | { type: 'call-accept' | 'call-decline' | 'call-end'; callId: string }
  | { type: 'call-signal'; callId: string; to: string; data: CallData }
  | { type: 'call-media'; callId: string; audio: boolean; video: boolean };

export const callDuration = (seconds: number) =>
  [Math.floor(seconds / 60), seconds % 60].map(part => String(part).padStart(2, '0')).join(':');

export function callPhase(call: CallSnapshot, user: string, device: string) {
  if (call.status !== 'ringing' && call.status !== 'active') return 'finished';
  const self = call.participants.find(person => person.account_id === user);
  if (self?.state === 'invited') return 'incoming';
  if (self?.state !== 'joined' || call.device !== device) return 'finished';
  return call.status === 'active' ? 'active' : 'outgoing';
}
