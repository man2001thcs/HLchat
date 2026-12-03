import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';

const hash = value => createHash('sha256').update(value).digest();
const b64 = bytes => bytes.toString('base64url');
const hex = value => Buffer.from(value, 'hex');

// A resident P-256 credential with user presence and verification flags.
export function authenticator(origin) {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const { x, y } = publicKey.export({ format: 'jwk' });
  const credential = randomBytes(32);
  const id = b64(credential);
  const base = { id, rawId: id, type: 'public-key' };
  const rpHash = hash(new URL(origin).hostname);
  const clientData = (type, challenge) => Buffer.from(JSON.stringify({ type, challenge, origin, crossOrigin: false }));
  let counter = 0;
  return {
    register(challenge) {
      // COSE EC2 key {1:2, 3:-7, -1:1, -2:x, -3:y}.
      const cose = Buffer.concat([
        hex('a5010203262001215820'), Buffer.from(x, 'base64url'),
        hex('225820'), Buffer.from(y, 'base64url'),
      ]);
      const data = Buffer.concat([
        rpHash, hex('45'), Buffer.alloc(4), Buffer.alloc(16), hex('0020'), credential, cose,
      ]);
      // CBOR attestation with fmt=none, an empty attStmt and byte-string authData.
      const attestation = Buffer.concat([
        hex('a363666d74646e6f6e656761747453746d74a068617574684461746158'), Buffer.from([data.length]), data,
      ]);
      return { ...base, response: {
        clientDataJSON: b64(clientData('webauthn.create', challenge)), attestationObject: b64(attestation),
      } };
    },
    assert(challenge, userHandle) {
      const count = Buffer.alloc(4);
      count.writeUInt32BE(++counter);
      const data = Buffer.concat([rpHash, hex('05'), count]);
      const client = clientData('webauthn.get', challenge);
      return { ...base, response: {
        clientDataJSON: b64(client), authenticatorData: b64(data),
        signature: b64(sign('sha256', Buffer.concat([data, hash(client)]), privateKey)), userHandle,
      } };
    },
  };
}
