const EXPLORER_BASE = 'https://stellar.expert/explorer/testnet';
const THEME_STORAGE = 'omnimux_theme';
const DEFAULT_VAULT_CONTRACT = 'CCGDI2FRMFGFESIZYPYPTDLSYNJRAMSCZ7XJ5YHAGBAAILCCF4BSLQZD';
const UINT64_MAX = 18446744073709551615n;

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const VERSION_BYTE_CONTRACT = 0x10; // C...
const VERSION_BYTE_MUXED_CONTRACT = 0xb0; // W... (CAP-84 / SEP-23)

let activeVaultContractId = DEFAULT_VAULT_CONTRACT;

function crc16XModem(bytes) {
  let crc = 0x0000;
  for (let i = 0; i < bytes.length; i++) {
    crc ^= bytes[i] << 8;
    for (let bit = 0; bit < 8; bit++) {
      if ((crc & 0x8000) !== 0) {
        crc = ((crc << 1) ^ 0x1021) & 0xffff;
      } else {
        crc = (crc << 1) & 0xffff;
      }
    }
  }
  return crc;
}

function base32Decode(str) {
  let bits = 0;
  let value = 0;
  const out = [];
  for (let i = 0; i < str.length; i++) {
    const idx = BASE32_ALPHABET.indexOf(str[i]);
    if (idx === -1) throw new Error('Invalid Base32 character');
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return new Uint8Array(out);
}

function base32Encode(bytes) {
  let bits = 0;
  let value = 0;
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    value = (value << 8) | bytes[i];
    bits += 8;
    while (bits >= 5) {
      out += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) {
    out += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  }
  return out;
}

function decodeContractHash(contractId) {
  const decoded = base32Decode(contractId);
  if (decoded.length !== 35 || decoded[0] !== VERSION_BYTE_CONTRACT) {
    throw new Error('Invalid Soroban C... contract address');
  }
  return decoded.slice(1, 33);
}

function encodeCap84MuxedContract(contractId, muxedIdBigInt) {
  const contractHash = decodeContractHash(contractId);
  const payload = new Uint8Array(43);
  payload[0] = VERSION_BYTE_MUXED_CONTRACT;
  payload.set(contractHash, 1);

  // Write 8-byte big-endian uint64 at offset 33..40
  let v = muxedIdBigInt;
  for (let i = 40; i >= 33; i--) {
    payload[i] = Number(v & 0xffn);
    v >>= 8n;
  }

  const crc = crc16XModem(payload.subarray(0, 41));
  payload[41] = crc & 0xff;
  payload[42] = (crc >>> 8) & 0xff;

  const idHex = muxedIdBigInt.toString(16).padStart(16, '0');
  const crcHex = `${payload[41].toString(16).padStart(2, '0')}${payload[42].toString(16).padStart(2, '0')}`;
  return {
    wAddress: base32Encode(payload),
    idHex,
    crcHex,
  };
}

function shortAddr(addr) {
  if (!addr || addr.length < 14) return addr || '—';
  return `${addr.slice(0, 6)}…${addr.slice(-6)}`;
}

function formatUnits(rawStr, decimals = 7) {
  if (rawStr === null || rawStr === undefined) return '—';
  const n = BigInt(rawStr);
  const neg = n < 0n;
  const abs = neg ? -n : n;
  const factor = 10n ** BigInt(decimals);
  const whole = abs / factor;
  const frac = (abs % factor).toString().padStart(decimals, '0').replace(/0+$/, '');
  return `${neg ? '-' : ''}${whole.toLocaleString('en-US')}${frac ? '.' + frac : ''}`;
}

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function initTheme() {
  try {
    const saved = localStorage.getItem(THEME_STORAGE);
    if (saved === 'dark' || saved === 'light') {
      document.documentElement.setAttribute('data-theme', saved);
    }
  } catch {
    // ignore storage errors
  }
}

function toggleTheme() {
  const current = document.documentElement.getAttribute('data-theme');
  const prefersDark = window.matchMedia('(prefers-color-scheme: dark)').matches;
  const effectiveDark = current ? current === 'dark' : prefersDark;
  const next = effectiveDark ? 'light' : 'dark';
  document.documentElement.setAttribute('data-theme', next);
  try {
    localStorage.setItem(THEME_STORAGE, next);
  } catch {
    // ignore
  }
}

function updateDerivedAddress() {
  const input = document.getElementById('muxed-id-input');
  const outEl = document.getElementById('derived-w-output');
  const errEl = document.getElementById('dw-error');
  const baseEl = document.getElementById('dw-base-vault');
  const idHexEl = document.getElementById('dw-id-hex');
  const crcHexEl = document.getElementById('dw-crc-hex');

  const raw = input.value.trim();
  if (!/^\d+$/.test(raw)) {
    errEl.textContent = 'Enter a non-negative integer between 0 and 18446744073709551615.';
    errEl.hidden = false;
    return;
  }

  const idBig = BigInt(raw);
  if (idBig < 0n || idBig > UINT64_MAX) {
    errEl.textContent = 'Value exceeds uint64 maximum (18446744073709551615).';
    errEl.hidden = false;
    return;
  }

  errEl.hidden = true;
  const { wAddress, idHex, crcHex } = encodeCap84MuxedContract(activeVaultContractId, idBig);
  outEl.classList.add('is-updating');
  requestAnimationFrame(() => {
    outEl.textContent = wAddress;
    baseEl.textContent = shortAddr(activeVaultContractId);
    idHexEl.textContent = idHex;
    crcHexEl.textContent = `0x${crcHex}`;
    outEl.classList.remove('is-updating');
  });
}

async function hydrateLiveVaultFragment() {
  try {
    const [healthRes, vaultRes] = await Promise.all([fetch('/v1/health'), fetch('/v1/vault')]);
    if (!healthRes.ok || !vaultRes.ok) return;
    const health = await healthRes.json();
    const vault = await vaultRes.json();

    if (vault.contractId) {
      activeVaultContractId = vault.contractId;
      const explorerUrl = `${EXPLORER_BASE}/contract/${encodeURIComponent(vault.contractId)}`;
      const contractLink = document.getElementById('lv-contract');
      contractLink.textContent = shortAddr(vault.contractId);
      contractLink.title = vault.contractId;
      contractLink.href = explorerUrl;

      const heroLink = document.getElementById('hero-explorer-link');
      if (heroLink) heroLink.href = explorerUrl;
      updateDerivedAddress();
    }

    const statusEl = document.getElementById('lv-status');
    if (vault.isPaused) {
      statusEl.className = 'lv-pill lv-pill-danger';
      statusEl.innerHTML = '<span class="lv-dot" aria-hidden="true"></span><span>Paused · Circuit Breaker</span>';
    } else {
      statusEl.className = 'lv-pill lv-pill-ok';
      statusEl.innerHTML = `<span class="lv-dot" aria-hidden="true"></span><span>Active · ${escapeHtml(vault.network || 'testnet')}</span>`;
    }

    const ledgerEl = document.getElementById('lv-ledger');
    if (health.latestLedger) {
      ledgerEl.textContent = `Ledger #${health.latestLedger}`;
    }

    const assetsEl = document.getElementById('lv-assets');
    if (Array.isArray(vault.assets) && vault.assets.length > 0) {
      assetsEl.innerHTML = vault.assets
        .map((a) => {
          const onChain = a.onChainBalance !== null ? BigInt(a.onChainBalance) : null;
          const ledgerAsset = BigInt(a.ledger.vaultAssetBalance);
          const unassigned = BigInt(a.ledger.totalUnassigned);
          const div = onChain !== null ? onChain - ledgerAsset : null;
          const ok = div === 0n && a.ledger.balanced;
          const total = ledgerAsset > 0n ? ledgerAsset : 1n;
          const pctUnass = ledgerAsset > 0n ? Number((unassigned * 1000n + total / 2n) / total) / 10 : 0;
          const pctAvail = ledgerAsset > 0n ? Math.max(0, Number((100 - pctUnass).toFixed(1))) : 0;
          const code = escapeHtml(a.code);
          return `
            <div class="lv-asset-row">
              <div class="lv-asset-top">
                <span class="lv-asset-code">${code}</span>
                <span class="lv-asset-bal">${escapeHtml(formatUnits(a.onChainBalance, a.decimals))} <span class="lv-unit">${code}</span></span>
              </div>
              <div class="lv-bar" aria-hidden="true">
                ${pctAvail > 0 ? `<span class="lv-bar-avail" style="width:${pctAvail}%"></span>` : ''}
                ${pctUnass > 0 ? `<span class="lv-bar-warn" style="width:${pctUnass}%"></span>` : ''}
              </div>
              <div class="lv-asset-meta">
                <span>Available ${escapeHtml(formatUnits(a.ledger.totalAvailable, a.decimals))} · Quarantine ${escapeHtml(formatUnits(a.ledger.totalUnassigned, a.decimals))}</span>
                <span class="${ok ? 'lv-ok-text' : ''}">${ok ? '0 divergence' : `div ${escapeHtml(formatUnits(div?.toString() ?? '0', a.decimals))}`}</span>
              </div>
            </div>
          `;
        })
        .join('');
    }
  } catch {
    // Keep clean static fallback snapshot if API is unavailable
  }
}

function setupScrollReveal() {
  if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  document.documentElement.classList.add('js-ready');
  const els = Array.from(document.querySelectorAll('[data-reveal]'));
  if (!('IntersectionObserver' in window)) {
    for (const el of els) el.classList.add('is-visible');
    return;
  }

  const io = new IntersectionObserver(
    (entries) => {
      entries.forEach((entry) => {
        if (entry.isIntersecting) {
          entry.target.classList.add('is-visible');
          io.unobserve(entry.target);
        }
      });
    },
    { threshold: 0.08, rootMargin: '0px 0px -24px 0px' },
  );

  els.forEach((el, idx) => {
    // Stagger only hero elements on initial load; scroll sections reveal cleanly on entry
    if (idx < 4) el.style.transitionDelay = `${idx * 55}ms`;
    io.observe(el);
  });
}

async function copyButtonFeedback(text, btn) {
  await navigator.clipboard.writeText(text);
  const prev = btn.textContent;
  btn.textContent = 'Copied';
  setTimeout(() => {
    btn.textContent = prev;
  }, 1200);
}

function wireEvents() {
  initTheme();
  document.getElementById('btn-theme').addEventListener('click', toggleTheme);

  const input = document.getElementById('muxed-id-input');
  input.addEventListener('input', updateDerivedAddress);

  for (const btn of document.querySelectorAll('[data-preset]')) {
    btn.addEventListener('click', () => {
      input.value = btn.getAttribute('data-preset') || '1001';
      updateDerivedAddress();
    });
  }

  document.getElementById('btn-copy-derived').addEventListener('click', async (e) => {
    const val = document.getElementById('derived-w-output').textContent?.trim();
    if (val) await copyButtonFeedback(val, e.currentTarget);
  });

  document.getElementById('btn-copy-cmd').addEventListener('click', async (e) => {
    const val = document.getElementById('cmd-demo').textContent?.trim();
    if (val) await copyButtonFeedback(val, e.currentTarget);
  });
}

wireEvents();
setupScrollReveal();
updateDerivedAddress();
hydrateLiveVaultFragment();

