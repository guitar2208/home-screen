import { iceConfig } from './common.js';

// Sets up video and sound over the data connection that is already open and authenticated, so the
// free signalling server is not needed a second time when the call is answered.
// The object has peerConnection and close(), like a PeerJS call.

// PeerJS refuses JSON messages over about 16 KB, and a phone's description can be long.
const PART_LENGTH = 4000;

export function createDirectMedia({ conn, stream, extraTurn, onStream, onFail }) {
  const pc = new RTCPeerConnection(iceConfig(extraTurn));
  const earlyCandidates = [];
  let parts = [];
  let closed = false;

  const send = (msg) => {
    if (!closed && conn.open) conn.send(msg);
  };

  const fail = () => {
    if (!closed) onFail();
  };

  const sendDescription = async (description) => {
    await pc.setLocalDescription(description);
    const { type, sdp } = pc.localDescription;
    const total = Math.ceil(sdp.length / PART_LENGTH);
    for (let i = 0; i < total; i++) {
      send({ type, index: i, total, text: sdp.slice(i * PART_LENGTH, (i + 1) * PART_LENGTH) });
    }
  };

  const addTracks = () => {
    for (const track of stream.getTracks()) pc.addTrack(track, stream);
  };

  const addCandidate = (candidate) => {
    // One unusable candidate must not end the call
    pc.addIceCandidate(candidate).catch(() => {});
  };

  const receiveDescription = async (type, sdp) => {
    await pc.setRemoteDescription({ type, sdp });
    earlyCandidates.splice(0).forEach(addCandidate);
    if (type === 'offer') {
      addTracks();
      await sendDescription(await pc.createAnswer());
    }
  };

  pc.addEventListener('icecandidate', (event) => {
    if (event.candidate) send({ type: 'ice', candidate: event.candidate.toJSON() });
  });
  pc.addEventListener('track', (event) => {
    if (!closed && event.streams[0]) onStream(event.streams[0]);
  });
  pc.addEventListener('connectionstatechange', () => {
    if (pc.connectionState === 'failed') fail();
  });

  return {
    peerConnection: pc,

    async start() {
      try {
        addTracks();
        await sendDescription(await pc.createOffer());
      } catch {
        fail();
      }
    },

    async handle(msg) {
      if (closed) return;
      if (msg.type === 'ice') {
        if (!msg.candidate || typeof msg.candidate !== 'object') return;
        if (pc.remoteDescription) addCandidate(msg.candidate);
        else if (earlyCandidates.length < 100) earlyCandidates.push(msg.candidate);
        return;
      }
      if (typeof msg.text !== 'string' || msg.index !== parts.length || !(msg.total <= 50)) return;
      parts.push(msg.text);
      if (parts.length < msg.total) return;
      const sdp = parts.join('');
      parts = [];
      try {
        await receiveDescription(msg.type, sdp);
      } catch {
        fail();
      }
    },

    close() {
      closed = true;
      pc.close();
    },
  };
}
