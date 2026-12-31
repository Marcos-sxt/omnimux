const EXPLORER_BASE = 'https://stellar.expert/explorer/testnet';
const API_KEY_STORAGE = 'omnimux_api_key';
const THEME_STORAGE = 'omnimux_theme';

const state = {
  vault: null,
  beneficiaries: [],
  unassigned: [],
  alerts: [],
  regulatedEvents: [],
  health: null,
  lastUpdated: null,
};

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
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

function humanToStroops(humanStr, decimals = 7) {
  const clean = String(humanStr).trim();
  if (!/^\d+(\.\d+)?$/.test(clean)) throw new Error('Invalid numeric amount');
  const [whole, frac = ''] = clean.split('.');
  if (frac.length > decimals) throw new Error(`Max ${decimals} decimals supported`);
  return (BigInt(whole) * 10n ** BigInt(decimals) + BigInt(frac.padEnd(decimals, '0'))).toString();
}

function shortAddr(addr) {
  if (!addr || addr.length < 14) return addr || '—';
  return `${addr.slice(0, 6)}…${addr.slice(-6)}`;
}

function initialsOf(name) {
  const parts = String(name || '?').trim().split(/\s+/);
  return parts.length >= 2
    ? (parts[0][0] + parts[parts.length - 1][0]).toUpperCase()
    : parts[0].slice(0, 2).toUpperCase();
}

function getStoredApiKey() {
  try {
    return sessionStorage.getItem(API_KEY_STORAGE) || '';
  } catch {
    return '';
  }
}

function setStoredApiKey(val) {
  try {
    const trimmed = String(val || '').trim();
    if (trimmed) sessionStorage.setItem(API_KEY_STORAGE, trimmed);
    else sessionStorage.removeItem(API_KEY_STORAGE);
  } catch {
    // ignore storage restrictions
  }
  updateApiKeyButton();
}

function updateApiKeyButton() {
  const btn = document.getElementById('btn-api-key');
  if (!btn) return;
  const active = Boolean(getStoredApiKey());
  btn.textContent = active ? 'API key (set)' : 'API key';
  btn.className = active ? 'btn btn-primary' : 'btn btn-secondary';
}

function initTheme() {
  try {
    const saved = localStorage.getItem(THEME_STORAGE);
    if (saved === 'dark' || saved === 'light') {
      document.documentElement.setAttribute('data-theme', saved);
    }
  } catch {
    // ignore storage restrictions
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

function showBanner(msg, kind = 'ok') {
  const el = document.getElementById('banner');
  el.textContent = msg;
  el.className = `banner ${kind}`;
  el.hidden = false;
}

async function copyWithFeedback(text, btnEl) {
  await navigator.clipboard.writeText(text);
  if (btnEl) {
    const orig = btnEl.textContent;
    btnEl.textContent = 'Copied';
    setTimeout(() => {
      btnEl.textContent = orig;
    }, 1200);
  }
  showBanner(`Copied to clipboard: ${text}`);
}

async function api(method, path, body, extraHeaders = {}) {
  const storedKey = method !== 'GET' ? getStoredApiKey() : '';
  const res = await fetch(path, {
    method,
    headers: {
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(storedKey ? { 'X-API-Key': storedKey } : {}),
      ...extraHeaders,
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.message || data.error || `HTTP ${res.status}`);
  }
  return data;
}

function renderVault() {
  const v = state.vault;
  const h = state.health;
  if (!v) return;

  const badge = document.getElementById('vault-status-badge');
  const pauseBtn = document.getElementById('btn-pause-toggle');
  const pqUnpauseBtn = document.getElementById('btn-unpause-pq');

  if (v.isPaused) {
    badge.className = 'status-pill status-danger';
    badge.innerHTML = '<span class="status-dot" aria-hidden="true"></span><span>Paused</span>';
    const hasPq = Boolean(v.roles?.hasPqTreasuryKey);
    // When PQ governance is active, classical admin unpause() is blocked on-chain (PqApprovalRequired)
    pauseBtn.hidden = hasPq;
    pauseBtn.textContent = 'Unpause';
    pauseBtn.className = 'btn btn-secondary';
    pqUnpauseBtn.hidden = !hasPq;
  } else {
    badge.className = 'status-pill status-ok';
    badge.innerHTML = '<span class="status-dot" aria-hidden="true"></span><span>Active</span>';
    pauseBtn.hidden = false;
    pauseBtn.textContent = 'Pause';
    pauseBtn.className = 'btn btn-danger-outline';
    pqUnpauseBtn.hidden = true;
  }

  const link = document.getElementById('vault-contract-link');
  link.textContent = v.contractId;
  link.title = v.contractId;
  link.href = `${EXPLORER_BASE}/contract/${encodeURIComponent(v.contractId)}`;
  const copyVaultBtn = document.getElementById('btn-copy-vault');
  copyVaultBtn.hidden = false;
  copyVaultBtn.setAttribute('data-copy-vault', v.contractId);

  document.getElementById('vault-network-ledger').textContent =
    `${v.network} · checkpoint #${h?.checkpointLedger ?? '—'} · latest #${h?.latestLedger ?? '—'}`;

  document.getElementById('vault-roles').textContent =
    `admin ${shortAddr(v.roles.admin)} · op ${shortAddr(v.roles.operator)} · guard ${shortAddr(v.roles.guardian)}${v.roles.coldWallet ? ` · cold ${shortAddr(v.roles.coldWallet)}` : ''}`;

  const pqEl = document.getElementById('vault-pq-status');
  pqEl.innerHTML = v.roles?.hasPqTreasuryKey
    ? '<span class="status-pill status-ok"><span class="status-dot" aria-hidden="true"></span><span>ML-DSA-44 · Zero bypass</span></span>'
    : '<span class="status-pill status-neutral">Classical only</span>';

  const stamp = document.getElementById('last-updated-stamp');
  if (state.lastUpdated) {
    stamp.textContent = `Synced ${state.lastUpdated.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })}`;
  }

  const grid = document.getElementById('asset-cards');
  grid.innerHTML = '';

  for (const a of v.assets) {
    const onChain = a.onChainBalance !== null ? BigInt(a.onChainBalance) : null;
    const ledgerAsset = BigInt(a.ledger.vaultAssetBalance);
    const available = BigInt(a.ledger.totalAvailable);
    const reserved = BigInt(a.ledger.totalReserved);
    const unassigned = BigInt(a.ledger.totalUnassigned);
    const div = onChain !== null ? onChain - ledgerAsset : null;
    const ok = div === 0n && a.ledger.balanced;

    const totalForBar = ledgerAsset > 0n ? ledgerAsset : 1n;
    const rawRes = Number((reserved * 1000n + totalForBar / 2n) / totalForBar) / 10;
    const rawUnass = Number((unassigned * 1000n + totalForBar / 2n) / totalForBar) / 10;
    const pctRes = ledgerAsset > 0n ? rawRes : 0;
    const pctUnass = ledgerAsset > 0n ? rawUnass : 0;
    const pctAvail = ledgerAsset > 0n ? Math.max(0, Number((100 - pctRes - pctUnass).toFixed(1))) : 0;

    const safeCode = escapeHtml(a.code);
    const safeSac = escapeHtml(a.sacContractId);
    const divHuman = formatUnits(div?.toString() ?? '0', a.decimals);

    const card = document.createElement('article');
    card.className = 'asset-panel';
    card.innerHTML = `
      <div class="asset-head">
        <div class="asset-title-group">
          <h3 class="asset-code">${safeCode}</h3>
          <a class="mono asset-sac" href="${EXPLORER_BASE}/contract/${encodeURIComponent(a.sacContractId)}" target="_blank" rel="noopener noreferrer">
            SAC ${escapeHtml(shortAddr(safeSac))}
          </a>
        </div>
        <span class="status-pill ${ok ? 'status-ok' : 'status-danger'}">
          <span class="status-dot" aria-hidden="true"></span>
          <span>${ok ? 'Balanced · 0 div' : `Divergence ${escapeHtml(divHuman)}`}</span>
        </span>
      </div>

      <div class="asset-hero-metric">
        <div class="hero-figure">
          ${escapeHtml(formatUnits(a.onChainBalance, a.decimals))}<span class="hero-unit">${safeCode}</span>
        </div>
        <span class="hero-caption">On-chain SAC balance</span>
      </div>

      <div class="breakdown-strip">
        <div class="breakdown-item">
          <span class="breakdown-label">Ledger asset</span>
          <span class="breakdown-val">${escapeHtml(formatUnits(a.ledger.vaultAssetBalance, a.decimals))}</span>
        </div>
        <div class="breakdown-item">
          <span class="breakdown-label">Available</span>
          <span class="breakdown-val">${escapeHtml(formatUnits(a.ledger.totalAvailable, a.decimals))}</span>
        </div>
        <div class="breakdown-item">
          <span class="breakdown-label">Reserved</span>
          <span class="breakdown-val ${reserved === 0n ? 'zero-val' : ''}">${escapeHtml(formatUnits(a.ledger.totalReserved, a.decimals))}</span>
        </div>
        <div class="breakdown-item">
          <span class="breakdown-label">Unassigned</span>
          <span class="breakdown-val ${unassigned === 0n ? 'zero-val' : ''}">${escapeHtml(formatUnits(a.ledger.totalUnassigned, a.decimals))}</span>
        </div>
      </div>

      <div class="composition-block">
        <div class="composition-bar" role="img" aria-label="${safeCode} liquidity composition: ${pctAvail.toFixed(1)}% available, ${pctRes.toFixed(1)}% reserved, ${pctUnass.toFixed(1)}% unassigned">
          ${pctAvail > 0 ? `<span class="comp-seg-available" style="width:${pctAvail}%"></span>` : ''}
          ${pctRes > 0 ? `<span class="comp-seg-reserved" style="width:${pctRes}%"></span>` : ''}
          ${pctUnass > 0 ? `<span class="comp-seg-unassigned" style="width:${pctUnass}%"></span>` : ''}
        </div>
        <div class="composition-legend">
          <span class="legend-item"><span class="legend-swatch comp-seg-available"></span>Available ${pctAvail.toFixed(1)}%</span>
          ${reserved > 0n ? `<span class="legend-item"><span class="legend-swatch comp-seg-reserved"></span>Reserved ${pctRes.toFixed(1)}%</span>` : ''}
          ${unassigned > 0n ? `<span class="legend-item"><span class="legend-swatch comp-seg-unassigned"></span>Quarantine ${pctUnass.toFixed(1)}%</span>` : ''}
        </div>
      </div>

      <div class="policy-strip">
        <span class="policy-item">Tier-1 <strong>${escapeHtml(formatUnits(a.policy.maxPayoutPerTx, a.decimals))} ${safeCode}</strong></span>
        <span class="policy-item">Tier-2 PQ <strong>${escapeHtml(formatUnits(a.policy.maxTier2PayoutPerTx, a.decimals))} ${safeCode}</strong></span>
        <span class="policy-item">Window <strong>${escapeHtml(formatUnits(a.policy.maxPayoutPerWindow, a.decimals))} / ${escapeHtml(a.policy.windowSeconds)}s</strong></span>
        <span class="policy-item">Cold sweep <strong>${escapeHtml(formatUnits(a.policy.maxSweepPerWindow ?? '0', a.decimals))} / ${escapeHtml(a.policy.windowSeconds)}s</strong></span>
      </div>
    `;
    grid.appendChild(card);
  }
}

function renderBeneficiaries() {
  const assets = state.vault?.assets ?? [];
  const thead = document.getElementById('beneficiaries-thead');
  const tbody = document.getElementById('beneficiaries-tbody');
  const countEl = document.getElementById('beneficiaries-count');
  countEl.textContent = state.beneficiaries.length ? `${state.beneficiaries.length}` : '';

  const headerCols = [
    '<th scope="col">Beneficiary</th>',
    '<th scope="col" class="num">Muxed ID</th>',
    '<th scope="col">Deposit address (W…)</th>',
    ...assets.map((a) => `<th scope="col" class="num">${escapeHtml(a.code)}</th>`),
    '<th scope="col" class="col-actions">Actions</th>',
  ];
  thead.innerHTML = `<tr>${headerCols.join('')}</tr>`;

  const colCount = 4 + assets.length;
  if (!state.beneficiaries.length) {
    tbody.innerHTML = `<tr><td colspan="${colCount}" class="empty-cell">No beneficiaries provisioned yet. Click "New beneficiary" to allocate a CAP-84 W… address.</td></tr>`;
    return;
  }

  tbody.innerHTML = '';
  for (const b of state.beneficiaries) {
    const tr = document.createElement('tr');
    const safeName = escapeHtml(b.displayName);
    const safeRef = escapeHtml(b.externalRef);
    const safeMuxed = escapeHtml(b.virtualAccount.muxedId);
    const safeW = escapeHtml(b.virtualAccount.wAddress);
    const safeBenId = escapeHtml(b.beneficiaryId);
    const initials = escapeHtml(initialsOf(b.displayName));

    const balanceTds = assets
      .map((a) => {
        const bal = b.balances?.[a.code] ?? { available: '0', reserved: '0' };
        const availBig = BigInt(bal.available);
        const resBig = BigInt(bal.reserved);
        return `
          <td class="num bal-cell" data-label="${escapeHtml(a.code)}">
            <span class="${availBig === 0n ? 'zero-val' : ''}">${escapeHtml(formatUnits(bal.available, a.decimals))}</span>
            ${resBig > 0n ? `<span class="bal-reserved">(${escapeHtml(formatUnits(bal.reserved, a.decimals))} res)</span>` : ''}
          </td>
        `;
      })
      .join('');

    tr.innerHTML = `
      <th scope="row">
        <div class="ben-cell">
          <span class="ben-avatar" aria-hidden="true">${initials}</span>
          <div>
            <div class="ben-name">${safeName}</div>
            <div class="ben-ref mono">${safeRef}</div>
          </div>
        </div>
      </th>
      <td class="mono num" data-label="Muxed ID">#${safeMuxed}</td>
      <td data-label="Address">
        <div class="w-cell">
          <span class="mono w-truncate" title="${safeW}">${safeW}</span>
          <button type="button" class="btn-inline" data-copy="${safeW}">Copy</button>
        </div>
      </td>
      ${balanceTds}
      <td class="col-actions" data-label="Actions">
        <div class="row-actions">
          <button type="button" class="btn btn-secondary btn-sm" data-deposit-w="${safeW}" data-deposit-name="${safeName}">Deposit</button>
          <button type="button" class="btn btn-secondary btn-sm" data-withdraw-id="${safeBenId}">Withdraw</button>
        </div>
      </td>
    `;
    tbody.appendChild(tr);
  }
}

function renderUnassigned() {
  const tbody = document.getElementById('unassigned-tbody');
  const countEl = document.getElementById('unassigned-count');
  const openCount = state.unassigned.filter((u) => u.status === 'OPEN').length;
  countEl.textContent = openCount > 0 ? `${openCount} open` : '';

  if (!state.unassigned.length) {
    tbody.innerHTML = '<tr><td colspan="5" class="empty-cell">No unassigned deposits in quarantine.</td></tr>';
    return;
  }

  tbody.innerHTML = '';
  for (const u of state.unassigned) {
    const tr = document.createElement('tr');
    const safeId = escapeHtml(u.id);
    const isOpen = u.status === 'OPEN';
    tr.innerHTML = `
      <th scope="row" class="num">${escapeHtml(formatUnits(u.amount))} <span class="ben-ref">${escapeHtml(u.asset_code)}</span></th>
      <td class="mono" data-label="Reason">${escapeHtml(u.reason)}</td>
      <td data-label="Status">
        <span class="status-pill ${isOpen ? 'status-warn' : 'status-ok'}">
          <span class="status-dot" aria-hidden="true"></span>
          <span>${isOpen ? 'Open' : 'Resolved'}</span>
        </span>
      </td>
      <td class="mono" data-label="Tx"><a href="${EXPLORER_BASE}/tx/${encodeURIComponent(u.tx_hash)}" target="_blank" rel="noopener noreferrer">${escapeHtml(shortAddr(u.tx_hash))}</a></td>
      <td class="col-actions" data-label="Action">
        ${
          isOpen
            ? `<button type="button" class="btn btn-secondary btn-sm" data-assign-id="${safeId}">Assign</button>`
            : '<span class="zero-val">—</span>'
        }
      </td>
    `;
    tbody.appendChild(tr);
  }
  const footEl = document.getElementById('unassigned-foot');
  if (footEl) {
    footEl.textContent =
      openCount > 0
        ? `${openCount} open item${openCount === 1 ? '' : 's'} · tracked 1:1 in UNASSIGNED_LIABILITY`
        : 'All incoming deposits attributed to beneficiary virtual accounts.';
  }
}

function renderAlerts() {
  const tbody = document.getElementById('alerts-tbody');
  const countEl = document.getElementById('alerts-count');
  const totalCount = state.alerts.length + state.regulatedEvents.length;
  countEl.textContent = totalCount > 0 ? `${totalCount}` : '';

  if (totalCount === 0) {
    tbody.innerHTML = '<tr><td colspan="4" class="empty-cell">No divergence alerts or regulated events recorded.</td></tr>';
    return;
  }

  tbody.innerHTML = '';
  for (const al of state.alerts) {
    const tr = document.createElement('tr');
    const isCrit = al.severity === 'CRITICAL';
    const isPausedAction = al.action_taken === 'VAULT_PAUSED';
    tr.innerHTML = `
      <th scope="row">
        <span class="status-pill ${isCrit ? 'status-danger' : 'status-warn'}">
          <span class="status-dot" aria-hidden="true"></span>
          <span>${isCrit ? 'Critical' : 'Warning'}</span>
        </span>
      </th>
      <td class="num" data-label="Delta">${escapeHtml(formatUnits(al.divergence))} <span class="ben-ref">${escapeHtml(al.asset_code)}</span></td>
      <td data-label="Action">
        <span class="status-pill ${isPausedAction ? 'status-danger' : 'status-warn'}">
          <span>${isPausedAction ? 'Vault paused' : 'Alert opened'}</span>
        </span>
      </td>
      <td class="alert-details" data-label="Details">${escapeHtml(al.message)}</td>
    `;
    tbody.appendChild(tr);
  }

  for (const ev of state.regulatedEvents) {
    const tr = document.createElement('tr');
    tr.innerHTML = `
      <th scope="row">
        <span class="status-pill status-danger">
          <span class="status-dot" aria-hidden="true"></span>
          <span>${escapeHtml(ev.classification)}</span>
        </span>
      </th>
      <td class="num" data-label="Delta">-${escapeHtml(formatUnits(ev.amount))} <span class="ben-ref">${escapeHtml(ev.asset_code)}</span></td>
      <td data-label="Action"><span class="status-pill status-warn">Audited</span></td>
      <td class="alert-details" data-label="Details">
        Regulated asset event in tx
        <a class="mono" href="${EXPLORER_BASE}/tx/${encodeURIComponent(ev.tx_hash)}" target="_blank" rel="noopener noreferrer">${escapeHtml(shortAddr(ev.tx_hash))}</a>
        (ledger #${escapeHtml(ev.ledger_sequence)})
      </td>
    `;
    tbody.appendChild(tr);
  }
}

async function refreshAll() {
  try {
    const [health, vault, bens, unassigned, alerts] = await Promise.all([
      api('GET', '/v1/health'),
      api('GET', '/v1/vault'),
      api('GET', '/v1/beneficiaries?limit=50&offset=0'),
      api('GET', '/v1/deposits/unassigned'),
      api('GET', '/v1/reconciliation/alerts'),
    ]);
    state.health = health;
    state.vault = vault;
    state.beneficiaries = bens.beneficiaries ?? [];
    state.unassigned = unassigned.unassignedDeposits ?? [];
    state.alerts = alerts.alerts ?? [];
    state.regulatedEvents = alerts.regulatedEvents ?? [];
    state.lastUpdated = new Date();

    renderVault();
    renderBeneficiaries();
    renderUnassigned();
    renderAlerts();
  } catch (err) {
    showBanner(`Failed to load console data: ${err.message}`, 'error');
  }
}

function setupDialogFallbacks() {
  if (!('closedBy' in HTMLDialogElement.prototype)) {
    const outside = (e, dialog) => {
      const r = dialog.getBoundingClientRect();
      return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
    };
    for (const dialog of document.querySelectorAll('dialog[closedby="any"]')) {
      let pressedOutside = false;
      dialog.addEventListener('pointerdown', (e) => {
        pressedOutside = outside(e, dialog);
      });
      dialog.addEventListener('pointerup', (e) => {
        if (pressedOutside && outside(e, dialog)) dialog.close();
      });
    }
  }

  for (const dialog of document.querySelectorAll('dialog')) {
    dialog.addEventListener('close', () => {
      dialog.returnValue = '';
    });
  }

  document.addEventListener('click', (e) => {
    const closeId = e.target.closest?.('[data-close-dialog]')?.getAttribute('data-close-dialog');
    if (closeId) {
      document.getElementById(closeId)?.close();
    }
  });
}

function wireEvents() {
  initTheme();
  updateApiKeyButton();

  document.getElementById('btn-theme').addEventListener('click', toggleTheme);

  document.getElementById('btn-copy-vault').addEventListener('click', async (e) => {
    const addr = e.currentTarget.getAttribute('data-copy-vault');
    if (addr) await copyWithFeedback(addr, e.currentTarget);
  });

  document.getElementById('btn-api-key').addEventListener('click', () => {
    const form = document.getElementById('form-apikey');
    form.querySelector('[name="apiKey"]').value = getStoredApiKey();
    document.getElementById('dialog-apikey').showModal();
  });

  document.getElementById('btn-clear-apikey').addEventListener('click', () => {
    setStoredApiKey('');
    document.getElementById('dialog-apikey').close();
    showBanner('Cleared session X-API-Key.');
  });

  document.getElementById('form-apikey').addEventListener('submit', (e) => {
    e.preventDefault();
    const val = new FormData(e.currentTarget).get('apiKey');
    setStoredApiKey(val);
    document.getElementById('dialog-apikey').close();
    showBanner(val ? 'Configured session X-API-Key for mutating operations.' : 'Cleared session X-API-Key.');
  });

  document.getElementById('btn-refresh').addEventListener('click', () => refreshAll());

  document.getElementById('btn-ingest').addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    try {
      const res = await api('POST', '/v1/ingestion/run', {});
      showBanner(
        `Ingestion complete (ledgers ${res.startLedger}..${res.endLedger}): ${res.creditedCount} credited, ${res.unassignedCount} unassigned, ${res.duplicateSkippedCount} duplicates skipped.`,
      );
      await refreshAll();
    } catch (err) {
      showBanner(`Ingestion error: ${err.message}`, 'error');
    } finally {
      btn.disabled = false;
    }
  });

  document.getElementById('btn-reconcile').addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    try {
      const res = await api('POST', '/v1/reconciliation/run', {});
      const summary = res.results
        .map((r) => `${r.assetCode}: ${r.status} (div=${formatUnits(r.divergence)})`)
        .join(' · ');
      const anyDiv = res.results.some((r) => r.status !== 'OK');
      showBanner(`Reconciliation complete — ${summary}`, anyDiv ? 'error' : 'ok');
      await refreshAll();
    } catch (err) {
      showBanner(`Reconciliation error: ${err.message}`, 'error');
    } finally {
      btn.disabled = false;
    }
  });

  document.getElementById('btn-pause-toggle').addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    try {
      if (state.vault?.isPaused) {
        const res = await api('POST', '/v1/vault/unpause', {});
        showBanner(`Vault unpaused by admin (tx ${shortAddr(res.txHash)}).`);
      } else {
        const res = await api('POST', '/v1/vault/pause', { reasonCode: 'UI_MANUAL' });
        showBanner(`Vault paused on-chain (tx ${shortAddr(res.txHash)}).`, 'error');
      }
      await refreshAll();
    } catch (err) {
      showBanner(`Vault toggle error: ${err.message}`, 'error');
    } finally {
      btn.disabled = false;
    }
  });

  document.getElementById('btn-unpause-pq').addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    try {
      const res = await api('POST', '/v1/vault/unpause-pq', {});
      showBanner(`Vault recovered via ML-DSA-44 post-quantum signature (tx ${shortAddr(res.txHash)}).`);
      await refreshAll();
    } catch (err) {
      showBanner(`PQ unpause error: ${err.message}`, 'error');
    } finally {
      btn.disabled = false;
    }
  });

  document.getElementById('btn-open-beneficiary').addEventListener('click', () => {
    document.getElementById('form-beneficiary').reset();
    document.getElementById('dialog-beneficiary').showModal();
  });

  document.getElementById('form-beneficiary').addEventListener('submit', async (e) => {
    e.preventDefault();
    const form = e.currentTarget;
    const submitBtn = form.querySelector('button[type="submit"]');
    submitBtn.disabled = true;
    const fd = new FormData(form);
    try {
      const created = await api('POST', '/v1/beneficiaries', {
        externalRef: fd.get('externalRef'),
        displayName: fd.get('displayName'),
      });
      document.getElementById('dialog-beneficiary').close();
      showBanner(
        `Provisioned ${created.displayName} (muxedId #${created.virtualAccount.muxedId}): ${created.virtualAccount.wAddress}`,
      );
      await refreshAll();
    } catch (err) {
      showBanner(`Create beneficiary failed: ${err.message}`, 'error');
    } finally {
      submitBtn.disabled = false;
    }
  });

  document.getElementById('beneficiaries-tbody').addEventListener('click', async (e) => {
    const copyBtn = e.target.closest?.('[data-copy]');
    if (copyBtn) {
      await copyWithFeedback(copyBtn.getAttribute('data-copy'), copyBtn);
      return;
    }

    const depBtn = e.target.closest?.('[data-deposit-w]');
    if (depBtn) {
      const wAddr = depBtn.getAttribute('data-deposit-w');
      const name = depBtn.getAttribute('data-deposit-name');
      const form = document.getElementById('form-deposit');
      form.reset();
      form.querySelector('[name="wAddress"]').value = wAddr;
      document.getElementById('dep-subtitle').textContent = `Target: ${name} (${shortAddr(wAddr)})`;
      const select = document.getElementById('dep-asset-select');
      select.innerHTML = (state.vault?.assets ?? [])
        .map((a) => `<option value="${escapeHtml(a.code)}">${escapeHtml(a.code)}</option>`)
        .join('');
      document.getElementById('dialog-deposit').showModal();
      return;
    }

    const wdBenId = e.target.closest?.('[data-withdraw-id]')?.getAttribute('data-withdraw-id');
    if (wdBenId) {
      const ben = state.beneficiaries.find((b) => b.beneficiaryId === wdBenId);
      const form = document.getElementById('form-withdraw');
      form.reset();
      form.querySelector('[name="beneficiaryId"]').value = wdBenId;
      form.querySelector('[name="idempotencyKey"]').value = `ui-wd-${crypto.randomUUID().slice(0, 8)}`;
      document.getElementById('wd-subtitle').textContent =
        `Beneficiary: ${ben.displayName} (muxedId #${ben.virtualAccount.muxedId})`;
      const select = document.getElementById('wd-asset-select');
      select.innerHTML = (state.vault?.assets ?? [])
        .map((a) => `<option value="${escapeHtml(a.code)}">${escapeHtml(a.code)}</option>`)
        .join('');
      document.getElementById('dialog-withdraw').showModal();
    }
  });

  document.getElementById('form-deposit').addEventListener('submit', async (e) => {
    e.preventDefault();
    const form = e.currentTarget;
    const submitBtn = document.getElementById('btn-submit-deposit');
    submitBtn.disabled = true;
    submitBtn.textContent = 'Sending on Testnet…';
    const fd = new FormData(form);
    try {
      const amount = humanToStroops(fd.get('amountHuman'), 7);
      const res = await api('POST', '/v1/demo/deposit', {
        wAddress: fd.get('wAddress'),
        assetCode: fd.get('assetCode'),
        amount,
      });
      document.getElementById('dialog-deposit').close();
      showBanner(
        `Live Testnet deposit confirmed (${formatUnits(res.amount)} ${res.assetCode}, tx ${shortAddr(res.txHash)}) and auto-ingested.`,
      );
      await refreshAll();
    } catch (err) {
      showBanner(`Live deposit error: ${err.message}`, 'error');
    } finally {
      submitBtn.disabled = false;
      submitBtn.textContent = 'Send Testnet transaction';
    }
  });

  document.getElementById('form-withdraw').addEventListener('submit', async (e) => {
    e.preventDefault();
    const form = e.currentTarget;
    const submitBtn = document.getElementById('btn-submit-withdraw');
    submitBtn.disabled = true;
    submitBtn.textContent = 'Submitting…';
    const fd = new FormData(form);
    try {
      const amount = humanToStroops(fd.get('amountHuman'), 7);
      const key = String(fd.get('idempotencyKey') || '').trim();
      const tier2PqApproved = fd.get('tier2PqApproved') === 'on';
      const res = await api(
        'POST',
        '/v1/withdrawals',
        {
          beneficiaryId: fd.get('beneficiaryId'),
          assetCode: fd.get('assetCode'),
          destinationAddress: fd.get('destinationAddress'),
          amount,
          tier2PqApproved,
        },
        { 'Idempotency-Key': key },
      );
      document.getElementById('dialog-withdraw').close();
      if (res.status === 'CONFIRMED') {
        showBanner(
          `Payout confirmed on-chain${tier2PqApproved ? ' (ML-DSA-44 Tier-2)' : ''} · tx ${shortAddr(res.txHash)} · key=${key}`,
        );
      } else {
        showBanner(
          `Payout ${res.status}: ${res.failureCode ?? ''} ${res.failureMessage ?? ''}`,
          'error',
        );
      }
      await refreshAll();
    } catch (err) {
      showBanner(`Withdrawal error: ${err.message}`, 'error');
    } finally {
      submitBtn.disabled = false;
      submitBtn.textContent = 'Submit payout';
    }
  });

  document.getElementById('unassigned-tbody').addEventListener('click', (e) => {
    const assignId = e.target.closest?.('[data-assign-id]')?.getAttribute('data-assign-id');
    if (!assignId) return;
    const dep = state.unassigned.find((u) => u.id === assignId);
    const form = document.getElementById('form-assign');
    form.querySelector('[name="unassignedId"]').value = assignId;
    document.getElementById('assign-subtitle').textContent =
      `Amount: ${formatUnits(dep.amount)} ${dep.asset_code} · Reason: ${dep.reason}`;
    const select = document.getElementById('assign-beneficiary-select');
    select.innerHTML = state.beneficiaries
      .map(
        (b) =>
          `<option value="${escapeHtml(b.beneficiaryId)}">${escapeHtml(b.displayName)} (${escapeHtml(b.externalRef)} · #${escapeHtml(b.virtualAccount.muxedId)})</option>`,
      )
      .join('');
    document.getElementById('dialog-assign').showModal();
  });

  document.getElementById('form-assign').addEventListener('submit', async (e) => {
    e.preventDefault();
    const form = e.currentTarget;
    const submitBtn = form.querySelector('button[type="submit"]');
    submitBtn.disabled = true;
    const fd = new FormData(form);
    try {
      await api('POST', `/v1/deposits/unassigned/${fd.get('unassignedId')}/assign`, {
        beneficiaryId: fd.get('beneficiaryId'),
      });
      document.getElementById('dialog-assign').close();
      showBanner('Unassigned deposit reclassified via double-entry journal.');
      await refreshAll();
    } catch (err) {
      showBanner(`Assign failed: ${err.message}`, 'error');
    } finally {
      submitBtn.disabled = false;
    }
  });
}

setupDialogFallbacks();
wireEvents();
refreshAll();
