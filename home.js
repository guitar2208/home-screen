import {
  constantTimeEqual,
  generateNonce,
  homePeerId,
  iceConfig,
  isHomeReady,
  loadConfig,
  markHomeReady,
  prove,
  sanitizeName,
  stopStream,
  whenConnected,
} from './common.js';
import { createDirectMedia } from './direct.js';

const yaiState = { state: 'idle' };
window.__yai = yaiState;

const idleView = document.getElementById('idleView');
const noSecretView = document.getElementById('noSecretView');
const startOverlay = document.getElementById('startOverlay');
const startBtn = document.getElementById('startBtn');
const clockWrap = document.getElementById('clockWrap');
const clockTime = document.getElementById('clockTime');
const clockDate = document.getElementById('clockDate');
const statusDot = document.getElementById('statusDot');
const statusLabel = document.getElementById('statusLabel');
const ringingView = document.getElementById('ringingView');
const ringingName = document.getElementById('ringingName');
const declineBtn = document.getElementById('declineBtn');
const incallView = document.getElementById('incallView');
const remoteVideo = document.getElementById('remoteVideo');
const selfVideo = document.getElementById('selfVideo');
const callerNameLabel = document.getElementById('callerNameLabel');
const hangupBtn = document.getElementById('hangupBtn');

const config = loadConfig({ preserveHash: false });
const pageLoadedAt = Date.now();
let targetPeerId = null;
let peer = null;
let peerGen = 0;
let reconnectTimer = null;
let disconnectFallbackTimer = null;
let backoffMs = 5000;
let activeSession = null;
let wakeLock = null;
let audioCtx = null;
let chimeTimer = null;
let announceTimer = null;
let announceRun = 0;

const RING_SECONDS = 8;
let lastClockMinute = -1;

const timeFormatter = new Intl.DateTimeFormat('th-TH', {
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

const dateFormatter = new Intl.DateTimeFormat('th-TH', {
  weekday: 'long',
  day: 'numeric',
  month: 'long',
  year: 'numeric',
  calendar: 'buddhist',
});

function setState(nextState) {
  yaiState.state = nextState;
}

function setStatusIndicator(kind, text) {
  statusDot.className = `status-dot ${kind}`;
  statusLabel.textContent = text;
}

function updateClock() {
  const now = new Date();
  clockTime.textContent = timeFormatter.format(now);
  clockDate.textContent = dateFormatter.format(now);

  const minute = now.getMinutes();
  if (minute !== lastClockMinute) {
    lastClockMinute = minute;
    const dx = Math.round((Math.random() - 0.5) * 44);
    const dy = Math.round((Math.random() - 0.5) * 28);
    clockWrap.style.transform = `translate(${dx}px, ${dy}px)`;

    if (
      !activeSession &&
      now.getHours() === 4 &&
      minute === 0 &&
      Date.now() - pageLoadedAt > 90000
    ) {
      safeReload();
    }
  }
}

// Reload only when the site is reachable, so the screen never gets stuck on an error page.
async function safeReload() {
  try {
    const res = await fetch(location.pathname, { cache: 'no-store' });
    if (res.ok && !activeSession) location.reload();
  } catch {
    // Offline: keep the current page
  }
}

async function acquireWakeLock() {
  if (!('wakeLock' in navigator) || document.visibilityState !== 'visible') return;
  try {
    wakeLock = await navigator.wakeLock.request('screen');
    wakeLock.addEventListener('release', () => {
      wakeLock = null;
    });
  } catch {
    // Ignore Wake Lock errors
  }
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') {
    acquireWakeLock();
  }
});

function ensureAudioContext() {
  if (!audioCtx) {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (Ctx) audioCtx = new Ctx();
  }
  if (audioCtx && audioCtx.state === 'suspended') {
    audioCtx.resume().catch(() => {});
  }
  return audioCtx;
}

function playChimeBurst() {
  const ctx = ensureAudioContext();
  if (!ctx) return;
  const now = ctx.currentTime;
  const notes = [523.25, 659.25, 783.99];
  notes.forEach((freq, idx) => {
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(freq, now + idx * 0.16);
    gain.gain.setValueAtTime(0.001, now + idx * 0.16);
    gain.gain.exponentialRampToValueAtTime(0.6, now + idx * 0.16 + 0.03);
    gain.gain.exponentialRampToValueAtTime(0.001, now + idx * 0.16 + 0.45);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(now + idx * 0.16);
    osc.stop(now + idx * 0.16 + 0.48);
  });
}

function startChime() {
  stopChime();
  playChimeBurst();
  chimeTimer = setInterval(playChimeBurst, 1300);
}

function stopChime() {
  if (chimeTimer) {
    clearInterval(chimeTimer);
    chimeTimer = null;
  }
}

// Voices on the device first: online ones sometimes never start.
function thaiVoices() {
  if (!('speechSynthesis' in window)) return [];
  return window.speechSynthesis
    .getVoices()
    .filter((v) => v.lang.toLowerCase().startsWith('th'))
    .sort((a, b) => Number(b.localService) - Number(a.localService));
}

function stopAnnouncement() {
  announceRun += 1;
  if (announceTimer) clearTimeout(announceTimer);
  announceTimer = null;
  if ('speechSynthesis' in window) window.speechSynthesis.cancel();
}

// Says who is calling, over and over until the call is answered. The chime is silent while the voice
// speaks and keeps ringing when there is no Thai voice.
function startAnnouncement(name) {
  stopAnnouncement();
  const run = announceRun;
  const failed = new Set();
  const speak = () => {
    if (run !== announceRun) return;
    // Read the list every time: the voice on the device can turn up later than the online ones.
    const voice = thaiVoices().find((v) => !failed.has(v.voiceURI));
    if (!voice) {
      announceTimer = setTimeout(speak, 500);
      return;
    }
    let settled = false;
    const next = (worked, delayMs) => {
      if (settled || run !== announceRun) return;
      settled = true;
      if (!worked) failed.add(voice.voiceURI);
      if (!chimeTimer) startChime();
      if (announceTimer) clearTimeout(announceTimer);
      announceTimer = setTimeout(speak, delayMs);
    };
    const line = new SpeechSynthesisUtterance(`มีสายเข้าค่ะ ${name} โทรมา`);
    line.voice = voice;
    line.lang = voice.lang;
    line.rate = 0.9;
    line.volume = 1;
    line.onstart = () => {
      if (settled || run !== announceRun) return;
      if (announceTimer) clearTimeout(announceTimer);
      announceTimer = null;
      stopChime();
      yaiState.announced = line.text;
    };
    line.onend = () => next(true, 1200);
    line.onerror = () => next(false, 100);
    announceTimer = setTimeout(() => {
      next(false, 100);
      window.speechSynthesis.cancel();
    }, 2500);
    window.speechSynthesis.speak(line);
  };
  announceTimer = setTimeout(speak, 1200);
}

function clearSessionTimers(session) {
  if (!session) return;
  if (session.ringTimer) clearTimeout(session.ringTimer);
  if (session.mediaTimer) clearTimeout(session.mediaTimer);
  if (session.pingTimer) clearInterval(session.pingTimer);
  if (session.watchdogTimer) clearInterval(session.watchdogTimer);
  session.ringTimer = null;
  session.mediaTimer = null;
  session.pingTimer = null;
  session.watchdogTimer = null;
}

function endSession(session, sendBye) {
  if (!session || activeSession !== session) return;
  activeSession = null;
  session.phase = 'ended';
  clearSessionTimers(session);
  stopAnnouncement();
  stopChime();

  if (sendBye && session.conn && session.conn.open) {
    try {
      session.conn.send({ type: 'bye' });
    } catch {
      // Ignore
    }
  }

  try {
    if (session.mediaCall) session.mediaCall.close();
  } catch {
    // Ignore
  }

  const connToClose = session.conn;
  if (sendBye && connToClose) {
    setTimeout(() => {
      try {
        connToClose.close();
      } catch {
        // Ignore
      }
    }, 150);
  } else if (connToClose) {
    try {
      connToClose.close();
    } catch {
      // Ignore
    }
  }

  stopStream(session.localStream);
  session.localStream = null;
  remoteVideo.srcObject = null;
  selfVideo.srcObject = null;

  ringingView.classList.add('hidden');
  incallView.classList.add('hidden');
  idleView.classList.remove('hidden');

  if (!navigator.onLine) {
    setStatusIndicator('offline', 'ไม่มีอินเทอร์เน็ต');
    setState('offline');
  } else if (peer && peer.open) {
    setStatusIndicator('online', `พร้อมรับสาย (รหัส ${targetPeerId.slice(4, 8)})`);
    setState('idle');
  } else {
    setStatusIndicator('connecting', 'กำลังเชื่อมต่อ...');
    setState('connecting');
  }
}

function startSessionHeartbeat(session) {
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
      endSession(session, false);
    }
  }, 1000);
}

async function acquireHomeMedia() {
  try {
    return await navigator.mediaDevices.getUserMedia({ video: true, audio: true });
  } catch {
    return await navigator.mediaDevices.getUserMedia({ video: false, audio: true });
  }
}

async function beginAnswer(session) {
  if (activeSession !== session || session.phase !== 'ringing') return;
  stopAnnouncement();
  stopChime();
  session.phase = 'acquiring';

  let stream;
  try {
    stream = await acquireHomeMedia();
  } catch {
    if (activeSession === session) {
      try {
        if (session.conn && session.conn.open) {
          session.conn.send({
            type: 'error',
            message: 'ไม่สามารถเปิดกล้องและไมค์ที่บ้านยายได้',
          });
        }
      } catch {
        // Ignore
      }
      endSession(session, false);
    }
    return;
  }

  if (activeSession !== session) {
    stopStream(stream);
    return;
  }

  session.localStream = stream;
  selfVideo.srcObject = stream;
  selfVideo.play().catch(() => {});
  session.phase = 'ringing-done';

  session.mediaTimer = setTimeout(() => {
    if (activeSession === session && session.phase !== 'incall') {
      endSession(session, true);
    }
  }, 25000);

  try {
    session.conn.send({ type: 'ready', direct: true });
  } catch {
    endSession(session, false);
  }
}

function handleIncomingDataConn(conn) {
  let nonce = null;
  let authenticated = false;
  let authTimer = null;

  const closeSoon = () => {
    setTimeout(() => {
      try {
        conn.close();
      } catch {
        // Ignore
      }
    }, 200);
  };

  conn.on('open', () => {
    nonce = generateNonce();
    try {
      conn.send({ type: 'challenge', nonce });
    } catch {
      closeSoon();
      return;
    }

    authTimer = setTimeout(() => {
      if (!authenticated) {
        try {
          conn.close();
        } catch {
          // Ignore
        }
      }
    }, 10000);
  });

  conn.on('data', async (msg) => {
    if (!msg || typeof msg !== 'object') return;

    if (!authenticated) {
      if (msg.type !== 'auth' || !nonce) return;
      const usedNonce = nonce;
      nonce = null;
      if (authTimer) {
        clearTimeout(authTimer);
        authTimer = null;
      }

      let valid = false;
      try {
        const expected = await prove(config.k, usedNonce, conn.peer);
        valid = constantTimeEqual(msg.proof, expected);
      } catch {
        valid = false;
      }

      if (!valid) {
        try {
          conn.send({ type: 'denied' });
        } catch {
          // Ignore
        }
        closeSoon();
        return;
      }

      authenticated = true;

      if (activeSession) {
        try {
          conn.send({ type: 'busy' });
        } catch {
          // Ignore
        }
        closeSoon();
        return;
      }

      const callerName = sanitizeName(msg.name);
      const session = {
        peerId: conn.peer,
        name: callerName,
        conn,
        mediaCall: null,
        direct: null,
        localStream: null,
        phase: 'ringing',
        lastHeard: Date.now(),
        ringTimer: null,
        mediaTimer: null,
        pingTimer: null,
        watchdogTimer: null,
      };
      activeSession = session;
      setState('ringing');

      ringingName.textContent = `${callerName} กำลังโทรมา`;
      idleView.classList.add('hidden');
      ringingView.classList.remove('hidden');

      try {
        conn.send({ type: 'ringing', seconds: RING_SECONDS });
      } catch {
        endSession(session, false);
        return;
      }

      startChime();
      startAnnouncement(callerName);
      startSessionHeartbeat(session);
      session.ringTimer = setTimeout(() => {
        beginAnswer(session);
      }, RING_SECONDS * 1000);
      return;
    }

    if (!activeSession || activeSession.conn !== conn) return;
    activeSession.lastHeard = Date.now();

    if (msg.type === 'bye') {
      endSession(activeSession, false);
    } else if (msg.type === 'offer' || msg.type === 'ice') {
      handleDirectMedia(activeSession, msg);
    }
  });

  conn.on('close', () => {
    if (authTimer) {
      clearTimeout(authTimer);
      authTimer = null;
    }
    if (activeSession && activeSession.conn === conn) {
      endSession(activeSession, false);
    }
  });

  conn.on('error', () => {
    if (authTimer) {
      clearTimeout(authTimer);
      authTimer = null;
    }
    if (activeSession && activeSession.conn === conn) {
      endSession(activeSession, false);
    }
  });
}

function showRemoteStream(session, remoteStream) {
  if (activeSession !== session) return;
  remoteVideo.muted = false;
  remoteVideo.volume = 1;
  remoteVideo.srcObject = remoteStream;
  remoteVideo.play().catch(() => {});
}

function showIncall(session) {
  if (activeSession !== session) return;
  if (session.mediaTimer) {
    clearTimeout(session.mediaTimer);
    session.mediaTimer = null;
  }
  session.phase = 'incall';
  setState('incall');

  callerNameLabel.textContent = session.name;
  ringingView.classList.add('hidden');
  incallView.classList.remove('hidden');
}

// Only reached for the authenticated caller, and only after the call has been answered.
function handleDirectMedia(session, msg) {
  if (!session.direct) {
    if (session.phase !== 'ringing-done' || session.mediaCall) return;
    session.direct = createDirectMedia({
      conn: session.conn,
      stream: session.localStream,
      extraTurn: config.extraTurn,
      onStream: (remoteStream) => showRemoteStream(session, remoteStream),
      onFail: () => endSession(session, true),
    });
    session.mediaCall = session.direct;
    whenConnected(session.direct, () => showIncall(session));
  }
  session.direct.handle(msg);
}

// Callers whose phone still has the previous version of the page
function handleIncomingMediaCall(call) {
  if (
    !activeSession ||
    activeSession.phase !== 'ringing-done' ||
    activeSession.mediaCall ||
    call.peer !== activeSession.peerId
  ) {
    try {
      call.close();
    } catch {
      // Ignore
    }
    return;
  }

  const session = activeSession;
  session.mediaCall = call;

  try {
    call.answer(session.localStream);
  } catch {
    endSession(session, true);
    return;
  }

  call.on('stream', (remoteStream) => showRemoteStream(session, remoteStream));

  whenConnected(call, () => showIncall(session));

  call.on('close', () => {
    if (activeSession === session) {
      endSession(session, false);
    }
  });

  call.on('error', () => {
    if (activeSession === session) {
      endSession(session, false);
    }
  });
}

function scheduleRecreate(delayMs) {
  if (reconnectTimer) clearTimeout(reconnectTimer);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    createPeer();
  }, delayMs);
}

function destroyCurrentPeer() {
  if (disconnectFallbackTimer) {
    clearTimeout(disconnectFallbackTimer);
    disconnectFallbackTimer = null;
  }
  if (peer) {
    const old = peer;
    peer = null;
    // destroy() fires 'disconnected' and 'close'; without this they would schedule another restart, forever.
    peerGen += 1;
    try {
      old.destroy();
    } catch {
      // Ignore
    }
  }
}

function createPeer() {
  if (!targetPeerId) return;
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }

  if (!navigator.onLine) {
    destroyCurrentPeer();
    setStatusIndicator('offline', 'ไม่มีอินเทอร์เน็ต');
    if (!activeSession) setState('offline');
    return;
  }

  destroyCurrentPeer();
  if (typeof window.Peer !== 'function') {
    // Library did not load (network was down at start)
    setStatusIndicator('connecting', 'กำลังเชื่อมต่อ...');
    setState('connecting');
    setTimeout(safeReload, 15000);
    return;
  }
  const gen = ++peerGen;
  setStatusIndicator('connecting', 'กำลังเชื่อมต่อ...');
  if (!activeSession) setState('connecting');

  let nextPeer;
  try {
    nextPeer = new window.Peer(targetPeerId, {
      config: iceConfig(config.extraTurn),
    });
  } catch {
    scheduleRecreate(backoffMs);
    backoffMs = Math.min(30000, backoffMs * 2);
    return;
  }
  peer = nextPeer;

  nextPeer.on('open', () => {
    if (gen !== peerGen) return;
    backoffMs = 5000;
    if (disconnectFallbackTimer) {
      clearTimeout(disconnectFallbackTimer);
      disconnectFallbackTimer = null;
    }
    setStatusIndicator('online', `พร้อมรับสาย (รหัส ${targetPeerId.slice(4, 8)})`);
    if (!activeSession) setState('idle');
  });

  nextPeer.on('connection', (conn) => {
    if (gen !== peerGen) {
      try {
        conn.close();
      } catch {
        // Ignore
      }
      return;
    }
    handleIncomingDataConn(conn);
  });

  nextPeer.on('call', (call) => {
    if (gen !== peerGen) {
      try {
        call.close();
      } catch {
        // Ignore
      }
      return;
    }
    handleIncomingMediaCall(call);
  });

  nextPeer.on('disconnected', () => {
    if (gen !== peerGen) return;
    if (!navigator.onLine) {
      setStatusIndicator('offline', 'ไม่มีอินเทอร์เน็ต');
      if (!activeSession) setState('offline');
      return;
    }
    setStatusIndicator('connecting', 'กำลังเชื่อมต่อ...');
    if (!activeSession) setState('connecting');

    try {
      nextPeer.reconnect();
    } catch {
      // Fallback timer will recreate
    }

    if (disconnectFallbackTimer) clearTimeout(disconnectFallbackTimer);
    disconnectFallbackTimer = setTimeout(() => {
      disconnectFallbackTimer = null;
      if (gen !== peerGen || activeSession) return;
      if (!peer || peer.destroyed || peer.disconnected || !peer.open) {
        createPeer();
      }
    }, 10000);
  });

  nextPeer.on('error', (err) => {
    if (gen !== peerGen) return;
    // A signalling hiccup must not cut a call that is already running; the 30 s check recovers later.
    if (activeSession) return;
    if (err && (err.type === 'peer-unavailable' || err.type === 'webrtc')) return;
    if (err && err.type === 'unavailable-id') {
      setStatusIndicator('connecting', 'กำลังเชื่อมต่อ...');
      if (!activeSession) setState('connecting');
      destroyCurrentPeer();
      scheduleRecreate(5000);
      return;
    }

    if (!navigator.onLine) {
      setStatusIndicator('offline', 'ไม่มีอินเทอร์เน็ต');
      if (!activeSession) setState('offline');
      return;
    }

    setStatusIndicator('connecting', 'กำลังเชื่อมต่อ...');
    if (!activeSession) setState('connecting');
    const wait = backoffMs;
    backoffMs = Math.min(30000, backoffMs * 2);
    destroyCurrentPeer();
    scheduleRecreate(wait);
  });

  nextPeer.on('close', () => {
    if (gen !== peerGen) return;
    if (!navigator.onLine) {
      setStatusIndicator('offline', 'ไม่มีอินเทอร์เน็ต');
      if (!activeSession) setState('offline');
      return;
    }
    const wait = backoffMs;
    backoffMs = Math.min(30000, backoffMs * 2);
    scheduleRecreate(wait);
  });
}

// The signalling link can die without any event (e.g. mobile data ran out) while the screen still
// says "ready". Look ourselves up the way a caller would, and register again if we are not found.
let selfCheckRunning = false;
function selfCheck() {
  if (selfCheckRunning || activeSession || !navigator.onLine) return;
  if (!peer || !peer.open || typeof window.Peer !== 'function') return;
  selfCheckRunning = true;
  const gen = peerGen;
  let probe = null;
  let poll = null;
  let limit = null;
  const finish = (found) => {
    if (!selfCheckRunning) return;
    selfCheckRunning = false;
    clearInterval(poll);
    clearTimeout(limit);
    try {
      if (probe) probe.destroy();
    } catch {
      // Ignore
    }
    if (!found && gen === peerGen && !activeSession) createPeer();
  };
  limit = setTimeout(() => finish(false), 20000);
  try {
    probe = new window.Peer(undefined, { config: iceConfig(config.extraTurn) });
  } catch {
    finish(false);
    return;
  }
  probe.on('error', () => finish(false));
  probe.on('open', () => {
    const conn = probe.connect(targetPeerId, { reliable: true, serialization: 'json' });
    poll = setInterval(() => {
      const pc = conn && conn.peerConnection;
      if (pc && pc.signalingState === 'stable' && pc.remoteDescription) finish(true);
    }, 250);
  });
}

async function bootHome() {
  targetPeerId = await homePeerId(config.k);
  acquireWakeLock();
  thaiVoices(); // the browser loads its voice list on first use
  createPeer();

  window.addEventListener('online', () => {
    backoffMs = 5000;
    if (!activeSession) createPeer();
  });

  window.addEventListener('offline', () => {
    setStatusIndicator('offline', 'ไม่มีอินเทอร์เน็ต');
    if (!activeSession) setState('offline');
  });

  setInterval(() => {
    if (!navigator.onLine) {
      setStatusIndicator('offline', 'ไม่มีอินเทอร์เน็ต');
      if (!activeSession) setState('offline');
      return;
    }
    if (!peer || peer.destroyed || !peer.open || peer.disconnected) {
      if (!activeSession) {
        createPeer();
      }
    }
  }, 30000);

  setInterval(selfCheck, 60000);

  // Refresh the signalling connection hourly while idle, in case it died silently.
  setInterval(() => {
    if (!activeSession && navigator.onLine) createPeer();
  }, 3600000);
}

declineBtn.addEventListener('click', () => {
  if (activeSession) {
    endSession(activeSession, true);
  }
});

hangupBtn.addEventListener('click', () => {
  if (activeSession) {
    endSession(activeSession, true);
  }
});

updateClock();
setInterval(updateClock, 1000);

if (!config.k) {
  idleView.classList.add('hidden');
  noSecretView.classList.remove('hidden');
  setState('error');
} else if (!isHomeReady()) {
  startOverlay.classList.remove('hidden');
  startBtn.addEventListener('click', async () => {
    startBtn.disabled = true;
    try {
      const testStream = await acquireHomeMedia();
      stopStream(testStream);
    } catch {
      // Allow continuing even if permission was denied now
    }
    ensureAudioContext();
    try {
      if (document.documentElement.requestFullscreen) {
        await document.documentElement.requestFullscreen();
      }
    } catch {
      // Ignore fullscreen rejection
    }
    markHomeReady();
    startOverlay.classList.add('hidden');
    bootHome();
  });
} else {
  bootHome();
}
