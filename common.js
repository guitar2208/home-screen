const SECRET_RE = /^[A-Za-z0-9_-]{43}$/;
const STORAGE_K = 'yai.k';
const STORAGE_T = 'yai.t';
const STORAGE_NAME = 'yai.name';
const STORAGE_READY = 'yai.ready';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function toBase64Url(bytes) {
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let binary = '';
  for (let i = 0; i < arr.length; i++) {
    binary += String.fromCharCode(arr[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export function fromBase64Url(str) {
  if (typeof str !== 'string' || !/^[A-Za-z0-9_-]+$/.test(str)) {
    throw new Error('invalid base64url');
  }
  const padLen = (4 - (str.length % 4)) % 4;
  const b64 = str.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat(padLen);
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

export function isValidSecret(k) {
  return typeof k === 'string' && SECRET_RE.test(k);
}

export function generateSecret() {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return toBase64Url(bytes);
}

export function generateNonce() {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return toBase64Url(bytes);
}

export function parseExtraTurn(tStr) {
  if (typeof tStr !== 'string' || !tStr) return null;
  try {
    const raw = decoder.decode(fromBase64Url(tStr));
    const obj = JSON.parse(raw);
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
    const validUrls =
      (typeof obj.urls === 'string' && obj.urls.trim().length > 0) ||
      (Array.isArray(obj.urls) &&
        obj.urls.length > 0 &&
        obj.urls.every((u) => typeof u === 'string' && u.trim().length > 0));
    if (!validUrls) return null;
    const result = { urls: obj.urls };
    if (typeof obj.username === 'string' && obj.username.length > 0) {
      result.username = obj.username;
    }
    if (typeof obj.credential === 'string' && obj.credential.length > 0) {
      result.credential = obj.credential;
    }
    return result;
  } catch {
    return null;
  }
}

export function encodeExtraTurn(obj) {
  if (!obj || !obj.urls) return '';
  const clean = { urls: obj.urls };
  if (obj.username) clean.username = obj.username;
  if (obj.credential) clean.credential = obj.credential;
  return toBase64Url(encoder.encode(JSON.stringify(clean)));
}

export function loadConfig({ preserveHash = false } = {}) {
  let k = null;
  let t = null;
  let fromHash = false;

  const hash = location.hash ? location.hash.slice(1) : '';
  if (hash) {
    const params = new URLSearchParams(hash);
    const hashK = params.get('k');
    if (isValidSecret(hashK)) {
      k = hashK;
      fromHash = true;
      const hashT = params.get('t');
      if (hashT && parseExtraTurn(hashT)) {
        t = hashT;
      }
      try {
        localStorage.setItem(STORAGE_K, k);
        if (t) {
          localStorage.setItem(STORAGE_T, t);
        } else {
          localStorage.removeItem(STORAGE_T);
        }
      } catch {
        // Ignore storage errors
      }
    }
  }

  if (!k) {
    try {
      const savedK = localStorage.getItem(STORAGE_K);
      if (isValidSecret(savedK)) {
        k = savedK;
        const savedT = localStorage.getItem(STORAGE_T);
        if (savedT && parseExtraTurn(savedT)) {
          t = savedT;
        }
      }
    } catch {
      // Ignore storage errors
    }
  }

  if (preserveHash && k && !fromHash) {
    try {
      const nextHash = t ? `#k=${k}&t=${t}` : `#k=${k}`;
      history.replaceState(null, '', `${location.pathname}${location.search}${nextHash}`);
    } catch {
      // Ignore history errors
    }
  }

  return {
    k,
    t,
    extraTurn: t ? parseExtraTurn(t) : null,
  };
}

export function saveSecretConfig(k, t = '') {
  if (!isValidSecret(k)) {
    throw new Error('invalid secret');
  }
  localStorage.setItem(STORAGE_K, k);
  if (t && parseExtraTurn(t)) {
    localStorage.setItem(STORAGE_T, t);
  } else {
    localStorage.removeItem(STORAGE_T);
  }
}

export async function homePeerId(k) {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(`yai-id:${k}`));
  const bytes = new Uint8Array(digest);
  let hex = '';
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i].toString(16).padStart(2, '0');
  }
  return `yai-${hex.slice(0, 40)}`;
}

export async function prove(k, nonce, callerPeerId) {
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(k),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign(
    'HMAC',
    key,
    encoder.encode(`yai-call:${nonce}:${callerPeerId}`)
  );
  return toBase64Url(new Uint8Array(sig));
}

export function constantTimeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const ba = encoder.encode(a);
  const bb = encoder.encode(b);
  if (ba.length !== bb.length) return false;
  let diff = 0;
  for (let i = 0; i < ba.length; i++) {
    diff |= ba[i] ^ bb[i];
  }
  return diff === 0;
}

export function iceConfig(extraTurn = null) {
  const iceServers = [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun.cloudflare.com:3478' },
  ];
  if (extraTurn) {
    iceServers.push(extraTurn);
  }
  const config = { iceServers };
  const params = new URLSearchParams(location.search);
  if (params.get('relay') === '1') {
    config.iceTransportPolicy = 'relay';
  }
  return config;
}

// PeerJS fires 'stream' before the network path exists, so wait for the real connection.
export function whenConnected(call, callback) {
  const pc = call.peerConnection;
  if (!pc) return;
  let done = false;
  const test = () => {
    const up = pc.connectionState === 'connected' ||
      pc.iceConnectionState === 'connected' || pc.iceConnectionState === 'completed';
    if (up && !done) {
      done = true;
      callback();
    }
  };
  pc.addEventListener('connectionstatechange', test);
  pc.addEventListener('iceconnectionstatechange', test);
  test();
}

export function sanitizeName(raw) {
  if (typeof raw !== 'string') return 'ครอบครัว';
  const cleaned = raw.replace(/\s+/g, ' ').trim().slice(0, 24);
  return cleaned || 'ครอบครัว';
}

export function stopStream(stream) {
  if (!stream) return;
  try {
    for (const track of stream.getTracks()) {
      track.stop();
    }
  } catch {
    // Ignore track stop errors
  }
}

export function loadSavedName() {
  try {
    return localStorage.getItem(STORAGE_NAME) || '';
  } catch {
    return '';
  }
}

export function saveName(name) {
  try {
    localStorage.setItem(STORAGE_NAME, name.slice(0, 24));
  } catch {
    // Ignore storage errors
  }
}

export function isHomeReady() {
  try {
    return localStorage.getItem(STORAGE_READY) === '1';
  } catch {
    return false;
  }
}

export function markHomeReady() {
  try {
    localStorage.setItem(STORAGE_READY, '1');
  } catch {
    // Ignore storage errors
  }
}
