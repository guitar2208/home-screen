import {
  encodeExtraTurn,
  generateSecret,
  loadConfig,
  saveSecretConfig,
} from './common.js';

const turnUrlsInput = document.getElementById('turnUrls');
const turnUserInput = document.getElementById('turnUser');
const turnCredInput = document.getElementById('turnCred');
const generateBtn = document.getElementById('generateBtn');
const linksSection = document.getElementById('linksSection');
const callerLinkInput = document.getElementById('callerLink');
const homeLinkInput = document.getElementById('homeLink');
const callerQrImg = document.getElementById('callerQr');
const copyCallerBtn = document.getElementById('copyCallerBtn');
const copyHomeBtn = document.getElementById('copyHomeBtn');
const copyFeedback = document.getElementById('copyFeedback');

let currentSecret = null;

function buildTurnParam() {
  const rawUrls = turnUrlsInput.value.trim();
  if (!rawUrls) return '';
  const parts = rawUrls
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (parts.length === 0) return '';
  const obj = {
    urls: parts.length === 1 ? parts[0] : parts,
  };
  const username = turnUserInput.value.trim();
  const credential = turnCredInput.value;
  if (username) obj.username = username;
  if (credential) obj.credential = credential;
  return encodeExtraTurn(obj);
}

function renderLinks(secret) {
  currentSecret = secret;
  const t = buildTurnParam();
  saveSecretConfig(secret, t);

  const hash = t ? `#k=${secret}&t=${t}` : `#k=${secret}`;
  const callerUrl = new URL(`index.html?openExternalBrowser=1${hash}`, location.href).href;
  const homeUrl = new URL(`home.html${hash}`, location.href).href;

  callerLinkInput.value = callerUrl;
  homeLinkInput.value = homeUrl;

  if (typeof window.qrcode === 'function') {
    const qr = window.qrcode(0, 'M');
    qr.addData(callerUrl);
    qr.make();
    callerQrImg.src = qr.createDataURL(8, 4);
  }

  linksSection.classList.remove('hidden');
}

async function copyText(text, label) {
  try {
    await navigator.clipboard.writeText(text);
    copyFeedback.textContent = `คัดลอก${label}เรียบร้อยแล้ว`;
  } catch {
    copyFeedback.textContent = 'ไม่สามารถคัดลอกอัตโนมัติได้ กรุณาเลือกข้อความแล้วคัดลอกเอง';
  }
}

generateBtn.addEventListener('click', () => {
  if (currentSecret) {
    const ok = window.confirm(
      'มีลิงก์ครอบครัวเดิมอยู่แล้ว หากสร้างใหม่ ลิงก์เดิมจะใช้งานไม่ได้ ต้องการสร้างลิงก์ใหม่หรือไม่?'
    );
    if (!ok) return;
  }
  const secret = generateSecret();
  copyFeedback.textContent = '';
  renderLinks(secret);
});

for (const el of [turnUrlsInput, turnUserInput, turnCredInput]) {
  el.addEventListener('input', () => {
    if (currentSecret) {
      renderLinks(currentSecret);
    }
  });
}

copyCallerBtn.addEventListener('click', () => {
  copyText(callerLinkInput.value, 'ลิงก์คนในครอบครัว');
});

copyHomeBtn.addEventListener('click', () => {
  copyText(homeLinkInput.value, 'ลิงก์หน้าจอบ้านยาย');
});

const existing = loadConfig({ preserveHash: false });
if (existing.extraTurn) {
  const urls = Array.isArray(existing.extraTurn.urls)
    ? existing.extraTurn.urls.join(', ')
    : existing.extraTurn.urls;
  turnUrlsInput.value = urls || '';
  turnUserInput.value = existing.extraTurn.username || '';
  turnCredInput.value = existing.extraTurn.credential || '';
}
if (existing.k) {
  renderLinks(existing.k);
}
