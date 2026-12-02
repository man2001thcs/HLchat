import { spawn } from 'node:child_process';
import { invalid } from './chatCore.ts';

export function voiceFormat(bytes: Buffer) {
  if (bytes.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]))) {
    return { format: 'matroska', decoder: 'opus', mime: 'audio/webm', extension: 'webm' };
  }
  if (bytes.length >= 16 && bytes.toString('ascii', 4, 8) === 'ftyp') {
    return { format: 'mov', decoder: 'aac', mime: 'audio/mp4', extension: 'm4a' };
  }
  return invalid();
}

export function assertVoiceDuration(samples: number) {
  if (samples <= 0 || samples > 300 * 8000) invalid();
  return samples / 8000;
}

export async function measureVoice(path: string, format: ReturnType<typeof voiceFormat>) {
  const bytes = await new Promise<number>((resolve, reject) => {
    const process = spawn('ffmpeg', ['-nostdin', '-v', 'error', '-xerror', '-protocol_whitelist', 'file',
      ...(format.format === 'mov' ? ['-enable_drefs', '0'] : []), '-f', format.format, '-c:a', format.decoder, '-i', path,
      '-map', '0:a:0', '-t', '301', '-ac', '1', '-af', 'aresample=8000:async=1:first_pts=0', '-f', 's16le', 'pipe:1'],
    { stdio: ['ignore', 'pipe', 'ignore'], timeout: 10_000, killSignal: 'SIGKILL' });
    let size = 0;
    process.stdout.on('data', (chunk: Buffer) => { size += chunk.length; });
    process.on('error', reject);
    process.on('close', code => code === 0 ? resolve(size) : reject(new Error('Invalid voice media')));
  }).catch(() => invalid());
  return assertVoiceDuration(bytes / 2);
}
