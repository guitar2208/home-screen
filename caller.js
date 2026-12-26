import {
  homePeerId,
  iceConfig,
  loadConfig,
  loadSavedName,
  prove,
  sanitizeName,
  saveName,
  stopStream,
  whenConnected,
} from './common.js';
import { createDirectMedia } from './direct.js';

const yaiState = { state: 'idle' };
window.__yai = yaiState;

const lobbyView = document.getElementById('lobbyView');
const callView = document.getElementById('callView');
const statusText = document.getElementById('statusText');
const nameInput = document.getElementById('nameInput');
const callBtn = document.getElementById('callBtn');
const remoteVideo = document.getElementById('remoteVideo');
const selfVideo = document.getElementById('selfVideo');
const callBadge = document.getElementById('callBadge');
const muteBtn = document.getElementById('muteBtn');
const switchCamBtn = document.getElementById('switchCamBtn');
const hangupBtn = document.getElementById('hangupBtn');

const config = loadConfig({ preserveHash: true });
let activeSession = null;

function setState(nextState, message = '', tone = '') {
  yaiState.state = nextState;
  statusText.textContent = message;
  statusText.className = 'caller-status' + (tone ? ` is-${tone}` : '');
  if (message) {
    callBadge.textContent = message;
  }
}

nameInput.value = loadSavedName();
nameInput.addEventListener('input', () => {
  saveName(nameInput.value);
});

if (!config.k) {
  setState('denied', 'ลิงก์ไม่ถูกต้อง', 'error');
  callBtn.disabled = true;
}

function clearSessionTimers(session) {
  if (!session) return;
  if (session.connectTimer) clearTimeout(session.connectTimer);
  if (session.mediaTimer) clearTimeout(session.mediaTimer);
  if (session.retryTimer) clearTimeout(session.retryTimer);
  if (session.countdownTimer) clearInterval(session.countdownTimer);
  if (session.pingTimer) clearInterval(session.pingTimer);
  if (session.watchdogTimer) clearInterval(session.watchdogTimer);
  session.connectTimer = null;
  session.retryTimer = null;
  session.mediaTimer = null;
  session.countdownTimer = null;
  session.pingTimer = null;
  session.watchdogTimer = null;
}

function endCall(session, nextState, message, tone, sendBye) {
  if (!session || activeSession !== session) return;
  activeSession = null;
  clearSessionTimers(session);

  if (sendBye && session.conn && session.conn.open) {
    try {
      session.conn.send({ type: 'bye' });
    } catch {
      // Ignore send errors on hangup
    }
  }

  try {
    if (session.mediaCall) session.mediaCall.close();
  } catch {
    // Ignore close errors
  }

  const connToClose = session.conn;
  const peerToDestroy = session.peer;
  if (sendBye && connToClose) {
    setTimeout(() => {
      try {
        connToClose.close();
      } catch {
        // Ignore
      }
      try {
        if (peerToDestroy && !peerToDestroy.destroyed) peerToDestroy.destroy();
      } catch {
        // Ignore
      }
    }, 150);
  } else {
    try {
      if (connToClose) connToClose.close();
    } catch {
      // Ignore
    }
    try {
      if (peerToDestroy && !peerToDestroy.destroyed) peerToDestroy.destroy();
    } catch {
      // Ignore
    }
  }

  stopStream(session.localStream);
  session.localStream = null;
  remoteVideo.srcObject = null;
  selfVideo.srcObject = null;

  muteBtn.textContent = 'ปิดไมค์';
  muteBtn.classList.remove('is-active');
  switchCamBtn.disabled = false;

  callView.classList.add('hidden');
  lobbyView.classList.remove('hidden');
  callBtn.disabled = !config.k;

  setState(nextState, message, tone);
}

function startHeartbeat(session) {
  session.lastHeard = Date.now();
  session.pingTimer = setInterval(() => {
    if (activeSession !== session) return;
    if (session.conn && session.conn.open) {
      try {
        session.conn.send({ type: 'ping' });
      } catch {
        // Ignore
      }
    }
  }, 3000);

  session.watchdogTimer = setInterval(() => {
    if (activeSession !== session) return;
    if (Date.now() - session.lastHeard > 15000) {
      endCall(session, 'ended', 'วางสายแล้ว', '', false);
    }
  }, 1000);
}

async function startCall() {
  if (!config.k || activeSession) return;

  const callerName = sanitizeName(nameInput.value);
  saveName(nameInput.value);

  const session = {
    peer: null,
    conn: null,
    mediaCall: null,
    direct: null,
    localStream: null,
    facingMode: 'user',
    muted: false,
    lastHeard: Date.now(),
    connectTimer: null,
    mediaTimer: null,
    countdownTimer: null,
    pingTimer: null,
    watchdogTimer: null,
  };
  activeSession = session;
  callBtn.disabled = true;
  setState('connecting', 'ขอใช้กล้อง', 'warn');

  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: session.facingMode },
      audio: true,
    });
  } catch {
    if (activeSession !== session) return;
    activeSession = null;
    callBtn.disabled = false;
    setState('error', 'ไม่ได้อนุญาตกล้อง/ไมค์', 'error');
    return;
  }

  if (activeSession !== session) {
    stopStream(stream);
    return;
  }

  session.localStream = stream;
  selfVideo.srcObject = stream;
  selfVideo.play().catch(() => {});
  lobbyView.classList.add('hidden');
  callView.classList.remove('hidden');
  setState('connecting', 'กำลังเชื่อมต่อ', 'warn');

  let targetHomeId;
  try {
    targetHomeId = await homePeerId(config.k);
  } catch {
    endCall(session, 'error', 'เชื่อมต่อไม่สำเร็จ', 'error', false);
    return;
  }

  if (activeSession !== session) return;

  let peer;
  try {
    peer = new window.Peer(undefined, { config: iceConfig(config.extraTurn) });
  } catch {
    endCall(session, 'error', 'เชื่อมต่อไม่สำเร็จ', 'error', false);
    return;
  }
  session.peer = peer;

  session.connectTimer = setTimeout(() => {
    if (activeSession === session) {
      endCall(session, 'error', 'เชื่อมต่อไม่สำเร็จ', 'error', true);
    }
  }, 25000);

  // The home screen may be reconnecting, so keep looking for a while before giving up.
  const giveUpAt = Date.now() + 15000;
  const lookAgain = () => {
    // One attempt can report this several times; also ignore late reports once connected.
    if (activeSession !== session || session.retryTimer) return;
    if (yaiState.state !== 'connecting' || (session.conn && session.conn.open)) return;
    if (Date.now() >= giveUpAt) {
      endCall(session, 'offline', `จอที่บ้านยายไม่ออนไลน์ (รหัส ${targetHomeId.slice(4, 8)})`, 'error', false);
      return;
    }
    const old = session.conn;
    session.conn = null;
    try {
      if (old) old.close();
    } catch {
      // Ignore
    }
    setState('connecting', 'กำลังหาจอที่บ้านยาย', 'warn');
    // The signalling server stays silent when asked again too soon, so leave a gap.
    session.retryTimer = setTimeout(() => {
      session.retryTimer = null;
      connectHome();
    }, 3000);
  };

  const connectHome = () => {
    if (activeSession !== session) return;
    const myId = peer.id;
    const conn = peer.connect(targetHomeId, {
      reliable: true,
      serialization: 'json',
    });
    session.conn = conn;
    // The offer can get lost, or the server may not report "not found": no answer means look again.
    setTimeout(() => {
      const pc = conn.peerConnection;
      if (session.conn === conn && (!pc || pc.signalingState === 'have-local-offer')) lookAgain();
    }, 6000);

    conn.on('open', () => {
      if (activeSession !== session) return;
      session.lastHeard = Date.now();
    });

    conn.on('data', async (msg) => {
      if (activeSession !== session || !msg || typeof msg !== 'object') return;
      session.lastHeard = Date.now();

      switch (msg.type) {
        case 'challenge': {
          if (typeof msg.nonce !== 'string' || !msg.nonce) {
            endCall(session, 'error', 'เชื่อมต่อไม่สำเร็จ', 'error', false);
            return;
          }
          try {
            const proof = await prove(config.k, msg.nonce, myId);
            if (activeSession !== session) return;
            conn.send({ type: 'auth', proof, name: callerName });
          } catch {
            endCall(session, 'error', 'เชื่อมต่อไม่สำเร็จ', 'error', false);
          }
          break;
        }
        case 'denied':
          endCall(session, 'denied', 'ลิงก์ไม่ถูกต้อง', 'error', false);
          break;
        case 'busy':
          endCall(session, 'busy', 'สายไม่ว่าง', 'warn', false);
          break;
        case 'ringing': {
          if (session.connectTimer) {
            clearTimeout(session.connectTimer);
            session.connectTimer = null;
          }
          let left = Math.max(1, Math.min(15, Number(msg.seconds) || 4));
          setState('ringing', `กำลังเรียก (${left})`, 'warn');
          if (session.countdownTimer) clearInterval(session.countdownTimer);
          session.countdownTimer = setInterval(() => {
            if (activeSession !== session) return;
            left -= 1;
            if (left > 0) {
              setState('ringing', `กำลังเรียก (${left})`, 'warn');
            } else {
              clearInterval(session.countdownTimer);
              session.countdownTimer = null;
              setState('ringing', 'กำลังเรียก', 'warn');
            }
          }, 1000);
          if (!session.pingTimer) startHeartbeat(session);
          break;
        }
        case 'ready': {
          if (session.countdownTimer) {
            clearInterval(session.countdownTimer);
            session.countdownTimer = null;
          }
          if (session.connectTimer) {
            clearTimeout(session.connectTimer);
            session.connectTimer = null;
          }
          if (!session.pingTimer) startHeartbeat(session);

          session.mediaTimer = setTimeout(() => {
            if (activeSession === session && yaiState.state !== 'incall') {
              endCall(session, 'error', 'เชื่อมต่อไม่สำเร็จ', 'error', true);
            }
          }, 25000);

          const showStream = (remoteStream) => {
            if (activeSession !== session) return;
            remoteVideo.srcObject = remoteStream;
            remoteVideo.play().catch(() => {});
          };
          const showIncall = () => {
            if (activeSession !== session) return;
            if (session.mediaTimer) {
              clearTimeout(session.mediaTimer);
              session.mediaTimer = null;
            }
            setState('incall', 'คุยอยู่', 'ok');
          };

          if (msg.direct === true) {
            session.direct = createDirectMedia({
              conn,
              stream: session.localStream,
              extraTurn: config.extraTurn,
              onStream: showStream,
              onFail: () => endCall(session, 'error', 'เชื่อมต่อไม่สำเร็จ', 'error', true),
            });
            session.mediaCall = session.direct;
            whenConnected(session.direct, showIncall);
            session.direct.start();
            break;
          }

          // The home screen still has the previous version of the page
          const call = peer.call(targetHomeId, session.localStream);
          session.mediaCall = call;

          call.on('stream', showStream);
          whenConnected(call, showIncall);

          call.on('close', () => {
            if (activeSession === session) {
              endCall(session, 'ended', 'วางสายแล้ว', '', false);
            }
          });

          call.on('error', () => {
            if (activeSession === session) {
              endCall(session, 'error', 'เชื่อมต่อไม่สำเร็จ', 'error', false);
            }
          });
          break;
        }
        case 'answer':
        case 'ice':
          if (session.direct) session.direct.handle(msg);
          break;
        case 'ping':
          break;
        case 'bye':
          endCall(session, 'ended', 'วางสายแล้ว', '', false);
          break;
        case 'error': {
          const text =
            typeof msg.message === 'string' && msg.message.trim()
              ? msg.message.trim().slice(0, 80)
              : 'เชื่อมต่อไม่สำเร็จ';
          endCall(session, 'error', text, 'error', false);
          break;
        }
        default:
          break;
      }
    });

    conn.on('close', () => {
      if (activeSession === session && session.conn === conn) {
        endCall(session, 'ended', 'วางสายแล้ว', '', false);
      }
    });

    conn.on('error', () => {
      if (activeSession === session && session.conn === conn) {
        endCall(session, 'error', 'เชื่อมต่อไม่สำเร็จ', 'error', false);
      }
    });
  };

  let started = false;
  peer.on('open', () => {
    if (started) return;
    started = true;
    connectHome();
  });

  peer.on('error', (err) => {
    if (activeSession !== session) return;
    yaiState.detail = (err && err.type) || String(err);
    // Losing the signalling server does not matter once the screens are linked to each other.
    if (yaiState.state === 'incall' || (session.conn && session.conn.open)) return;
    if (err && err.type === 'peer-unavailable') {
      lookAgain();
    } else {
      endCall(session, 'error', 'เชื่อมต่อไม่สำเร็จ', 'error', false);
    }
  });
}

function toggleMute() {
  if (!activeSession || !activeSession.localStream) return;
  activeSession.muted = !activeSession.muted;
  for (const track of activeSession.localStream.getAudioTracks()) {
    track.enabled = !activeSession.muted;
  }
  muteBtn.textContent = activeSession.muted ? 'เปิดไมค์' : 'ปิดไมค์';
  muteBtn.classList.toggle('is-active', activeSession.muted);
}

async function switchCamera() {
  const session = activeSession;
  if (!session || !session.localStream) return;
  const nextFacing = session.facingMode === 'user' ? 'environment' : 'user';
  switchCamBtn.disabled = true;

  let newStream;
  try {
    newStream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: { exact: nextFacing } },
      audio: false,
    });
  } catch {
    try {
      newStream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: nextFacing },
        audio: false,
      });
    } catch {
      if (activeSession === session) switchCamBtn.disabled = false;
      return;
    }
  }

  if (activeSession !== session) {
    stopStream(newStream);
    return;
  }

  const newVideoTrack = newStream.getVideoTracks()[0];
  if (!newVideoTrack) {
    stopStream(newStream);
    switchCamBtn.disabled = false;
    return;
  }

  try {
    const pc = session.mediaCall && session.mediaCall.peerConnection;
    if (pc) {
      const sender = pc
        .getSenders()
        .find((s) => s.track && s.track.kind === 'video');
      if (sender) {
        await sender.replaceTrack(newVideoTrack);
      }
    }

    for (const oldTrack of session.localStream.getVideoTracks()) {
      session.localStream.removeTrack(oldTrack);
      oldTrack.stop();
    }
    session.localStream.addTrack(newVideoTrack);
    session.facingMode = nextFacing;
    selfVideo.srcObject = session.localStream;
    selfVideo.play().catch(() => {});
  } catch {
    newVideoTrack.stop();
  } finally {
    if (activeSession === session) switchCamBtn.disabled = false;
  }
}

callBtn.addEventListener('click', startCall);
muteBtn.addEventListener('click', toggleMute);
switchCamBtn.addEventListener('click', switchCamera);
hangupBtn.addEventListener('click', () => {
  if (activeSession) {
    endCall(activeSession, 'ended', 'วางสายแล้ว', '', true);
  }
});

window.addEventListener('pagehide', () => {
  if (activeSession) {
    endCall(activeSession, 'ended', 'วางสายแล้ว', '', true);
  }
});
