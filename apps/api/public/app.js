const EXPLORER_BASE = 'https://stellar.expert/explorer/testnet';

const state = {
  vault: null,
  beneficiaries: [],
  unassigned: [],
  alerts: [],
  health: null,
};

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

function showBanner(msg, kind = 'ok') {
  const el = document.getElementById('banner');
  el.textContent = msg;
  el.className = `banner ${kind}`;
  el.hidden = false;
}

async function api(method, path, body, extraHeaders = {}) {
  const res = await fetch(path, {
    method,
    headers: {
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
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
  if (v.isPaused) {
    badge.textContent = 'PAUSED (Circuit Breaker)';
    badge.className = 'badge badge-danger';
    pauseBtn.textContent = 'Unpause Vault (Admin)';
    pauseBtn.className = 'btn btn-primary';
  } else {
    badge.textContent = 'ACTIVE';
    badge.className = 'badge badge-ok';
    pauseBtn.textContent = 'Pause Vault';
    pauseBtn.className = 'btn btn-danger';
  }

  const link = document.getElementById('vault-contract-link');
  link.textContent = v.contractId;
  link.href = `${EXPLORER_BASE}/contract/${v.contractId}`;

  document.getElementById('vault-network-ledger').textContent =
    `${v.network} · checkpoint #${h?.checkpointLedger ?? '—'} · latest #${h?.latestLedger ?? '—'}`;

  document.getElementById('vault-roles').textContent =
    `admin ${shortAddr(v.roles.admin)} · op ${shortAddr(v.roles.operator)} · guard ${shortAddr(v.roles.guardian)}`;

  const grid = document.getElementById('asset-cards');
  grid.innerHTML = '';
  for (const a of v.assets) {
    const onChain = a.onChainBalance !== null ? BigInt(a.onChainBalance) : null;
    const ledgerAsset = BigInt(a.ledger.vaultAssetBalance);
    const div = onChain !== null ? onChain - ledgerAsset : null;
    const ok = div === 0n && a.ledger.balanced;

    const card = document.createElement('article');
    card.className = 'asset-card';
    card.innerHTML = `
      <div class="asset-card-head">
        <div>
          <h3 class="asset-code">${a.code}</h3>
          <a class="mono" href="${EXPLORER_BASE}/contract/${a.sacContractId}" target="_blank" rel="noopener noreferrer">
            SAC ${shortAddr(a.sacContractId)}
          </a>
        </div>
        <span class="badge ${ok ? 'badge-ok' : 'badge-danger'}">
          ${ok ? 'BALANCED (0 div)' : `DIVERGENCE: ${formatUnits(div?.toString() ?? '0', a.decimals)}`}
        </span>
      </div>
      <div class="stat-grid">
        <div class="stat">
          <div class="stat-label">On-Chain Vault Balance</div>
          <div class="stat-value">${formatUnits(a.onChainBalance, a.decimals)} ${a.code}</div>
        </div>
        <div class="stat">
          <div class="stat-label">Ledger Asset Balance</div>
          <div class="stat-value">${formatUnits(a.ledger.vaultAssetBalance, a.decimals)} ${a.code}</div>
        </div>
        <div class="stat">
          <div class="stat-label">Beneficiaries Available</div>
          <div class="stat-value">${formatUnits(a.ledger.totalAvailable, a.decimals)} ${a.code}</div>
        </div>
        <div class="stat">
          <div class="stat-label">Reserved / Unassigned</div>
          <div class="stat-value">${formatUnits(a.ledger.totalReserved, a.decimals)} / ${formatUnits(a.ledger.totalUnassigned, a.decimals)}</div>
        </div>
      </div>
      <div class="policy-row">
        <span><strong>Max / tx:</strong> ${formatUnits(a.policy.maxPayoutPerTx, a.decimals)} ${a.code}</span>
        <span><strong>Velocity cap:</strong> ${formatUnits(a.policy.maxPayoutPerWindow, a.decimals)} ${a.code} / ${a.policy.windowSeconds}s</span>
      </div>
    `;
    grid.appendChild(card);
  }
}

function renderBeneficiaries() {
  const tbody = document.getElementById('beneficiaries-tbody');
  if (!state.beneficiaries.length) {
    tbody.innerHTML = '<tr><td colspan="6" class="empty-cell">No beneficiaries provisioned yet.</td></tr>';
    return;
  }

  tbody.innerHTML = '';
  for (const b of state.beneficiaries) {
    const xlm = b.balances?.XLM ?? { available: '0', reserved: '0' };
    const tusdc = b.balances?.tUSDC ?? { available: '0', reserved: '0' };
    const tr = document.createElement('tr');
    tr.innerHTML = `
      <th scope="row">
        <div>${b.displayName}</div>
        <div class="muted mono">${b.externalRef}</div>
      </th>
      <td class="mono">${b.virtualAccount.muxedId}</td>
      <td>
        <div class="w-cell">
          <span class="mono w-truncate" title="${b.virtualAccount.wAddress}">${b.virtualAccount.wAddress}</span>
          <button type="button" class="btn btn-secondary btn-sm" data-copy="${b.virtualAccount.wAddress}">Copy</button>
        </div>
      </td>
      <td class="mono">${formatUnits(xlm.available)} <span class="muted">(${formatUnits(xlm.reserved)} res)</span></td>
      <td class="mono">${formatUnits(tusdc.available)} <span class="muted">(${formatUnits(tusdc.reserved)} res)</span></td>
      <td>
        <button type="button" class="btn btn-secondary btn-sm" data-withdraw-id="${b.beneficiaryId}">Withdraw</button>
      </td>
    `;
    tbody.appendChild(tr);
  }
}

function renderUnassigned() {
  const tbody = document.getElementById('unassigned-tbody');
  if (!state.unassigned.length) {
    tbody.innerHTML = '<tr><td colspan="5" class="empty-cell">No unassigned deposits.</td></tr>';
    return;
  }

  tbody.innerHTML = '';
  for (const u of state.unassigned) {
    const tr = document.createElement('tr');
    tr.innerHTML = `
      <th scope="row" class="mono">${formatUnits(u.amount)} ${u.asset_code}</th>
      <td class="mono">${u.reason}</td>
      <td><span class="badge ${u.status === 'OPEN' ? 'badge-warn' : 'badge-ok'}">${u.status}</span></td>
      <td class="mono"><a href="${EXPLORER_BASE}/tx/${u.tx_hash}" target="_blank" rel="noopener noreferrer">${shortAddr(u.tx_hash)}</a></td>
      <td>
        ${
          u.status === 'OPEN'
            ? `<button type="button" class="btn btn-secondary btn-sm" data-assign-id="${u.id}">Assign</button>`
            : '<span class="muted">Resolved</span>'
        }
      </td>
    `;
    tbody.appendChild(tr);
  }
}

function renderAlerts() {
  const tbody = document.getElementById('alerts-tbody');
  if (!state.alerts.length) {
    tbody.innerHTML = '<tr><td colspan="4" class="empty-cell">No divergence alerts recorded.</td></tr>';
    return;
  }

  tbody.innerHTML = '';
  for (const al of state.alerts) {
    const tr = document.createElement('tr');
    tr.innerHTML = `
      <th scope="row"><span class="badge badge-danger">${al.severity}</span></th>
      <td class="mono">${al.asset_code}: ${formatUnits(al.divergence)}</td>
      <td><span class="badge ${al.action_taken === 'VAULT_PAUSED' ? 'badge-danger' : 'badge-warn'}">${al.action_taken}</span></td>
      <td class="muted">${al.message}</td>
    `;
    tbody.appendChild(tr);
  }
}

async function refreshAll() {
  try {
    const [health, vault, bens, unassigned, alerts] = await Promise.all([
      api('GET', '/v1/health'),
      api('GET', '/v1/vault'),
      api('GET', '/v1/beneficiaries'),
      api('GET', '/v1/deposits/unassigned'),
      api('GET', '/v1/reconciliation/alerts'),
    ]);
    state.health = health;
    state.vault = vault;
    state.beneficiaries = bens.beneficiaries ?? [];
    state.unassigned = unassigned.unassignedDeposits ?? [];
    state.alerts = alerts.alerts ?? [];

    renderVault();
    renderBeneficiaries();
    renderUnassigned();
    renderAlerts();
  } catch (err) {
    showBanner(`Failed to load console data: ${err.message}`, 'error');
  }
}

function setupDialogFallbacks() {
  // Progressive light-dismiss fallback when closedby="any" is unsupported (Safari)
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
  document.getElementById('btn-refresh').addEventListener('click', () => refreshAll());

  document.getElementById('btn-ingest').addEventListener('click', async () => {
    try {
      const res = await api('POST', '/v1/ingestion/run', {});
      showBanner(
        `Ingestion complete (ledgers ${res.startLedger}..${res.endLedger}): ${res.creditedCount} credited, ${res.unassignedCount} unassigned, ${res.duplicateSkippedCount} duplicates skipped.`,
      );
      await refreshAll();
    } catch (err) {
      showBanner(`Ingestion error: ${err.message}`, 'error');
    }
  });

  document.getElementById('btn-reconcile').addEventListener('click', async () => {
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
    }
  });

  document.getElementById('btn-pause-toggle').addEventListener('click', async () => {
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
    }
  });

  document.getElementById('btn-open-beneficiary').addEventListener('click', () => {
    document.getElementById('form-beneficiary').reset();
    document.getElementById('dialog-beneficiary').showModal();
  });

  document.getElementById('form-beneficiary').addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(e.currentTarget);
    try {
      const created = await api('POST', '/v1/beneficiaries', {
        externalRef: fd.get('externalRef'),
        displayName: fd.get('displayName'),
      });
      document.getElementById('dialog-beneficiary').close();
      showBanner(
        `Provisioned ${created.displayName} (muxedId ${created.virtualAccount.muxedId}): ${created.virtualAccount.wAddress}`,
      );
      await refreshAll();
    } catch (err) {
      showBanner(`Create beneficiary failed: ${err.message}`, 'error');
    }
  });

  document.getElementById('beneficiaries-tbody').addEventListener('click', async (e) => {
    const copyVal = e.target.closest?.('[data-copy]')?.getAttribute('data-copy');
    if (copyVal) {
      await navigator.clipboard.writeText(copyVal);
      showBanner(`Copied CAP-84 address: ${copyVal}`);
      return;
    }

    const wdBenId = e.target.closest?.('[data-withdraw-id]')?.getAttribute('data-withdraw-id');
    if (wdBenId) {
      const ben = state.beneficiaries.find((b) => b.beneficiaryId === wdBenId);
      const form = document.getElementById('form-withdraw');
      form.reset();
      form.querySelector('[name="beneficiaryId"]').value = wdBenId;
      document.getElementById('wd-subtitle').textContent = `Beneficiary: ${ben.displayName} (muxedId ${ben.virtualAccount.muxedId})`;
      const select = document.getElementById('wd-asset-select');
      select.innerHTML = (state.vault?.assets ?? [])
        .map((a) => `<option value="${a.code}">${a.code}</option>`)
        .join('');
      document.getElementById('dialog-withdraw').showModal();
    }
  });

  document.getElementById('form-withdraw').addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(e.currentTarget);
    try {
      const amount = humanToStroops(fd.get('amountHuman'), 7);
      const key = `ui-wd-${Date.now()}`;
      const res = await api(
        'POST',
        '/v1/withdrawals',
        {
          beneficiaryId: fd.get('beneficiaryId'),
          assetCode: fd.get('assetCode'),
          destinationAddress: fd.get('destinationAddress'),
          amount,
        },
        { 'Idempotency-Key': key },
      );
      document.getElementById('dialog-withdraw').close();
      if (res.status === 'CONFIRMED') {
        showBanner(`Payout CONFIRMED on-chain (tx ${shortAddr(res.txHash)}).`);
      } else {
        showBanner(
          `Payout ${res.status}: ${res.failureCode ?? ''} ${res.failureMessage ?? ''}`,
          'error',
        );
      }
      await refreshAll();
    } catch (err) {
      showBanner(`Withdrawal error: ${err.message}`, 'error');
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
      .map((b) => `<option value="${b.beneficiaryId}">${b.displayName} (${b.externalRef} · #${b.virtualAccount.muxedId})</option>`)
      .join('');
    document.getElementById('dialog-assign').showModal();
  });

  document.getElementById('form-assign').addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(e.currentTarget);
    try {
      await api('POST', `/v1/deposits/unassigned/${fd.get('unassignedId')}/assign`, {
        beneficiaryId: fd.get('beneficiaryId'),
      });
      document.getElementById('dialog-assign').close();
      showBanner('Unassigned deposit reclassified via double-entry journal.');
      await refreshAll();
    } catch (err) {
      showBanner(`Assign failed: ${err.message}`, 'error');
    }
  });
}

setupDialogFallbacks();
wireEvents();
refreshAll();

