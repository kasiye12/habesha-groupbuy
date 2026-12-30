import { api, downloadFile } from './api.js?v=18';

function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function fmtMoney(v) {
  return `${Number(v || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ETB`;
}

function fmtDate(d) {
  if (!d) return '—';
  return new Date(d).toLocaleString();
}

function statusBadge(st) {
  const s = String(st || '');
  if (['SETTLED', 'APPROVED', 'MATCHED', 'MATCHED_SIM', 'DISBURSED', 'FILLED', 'active', 'SUCCESS'].includes(s)) return `<span class="badge badge-ok">${esc(s)}</span>`;
  if (['PENDING_APPROVAL', 'ESCROW_HELD', 'CONFIRMED_FOR_DISPATCH', 'OPEN', 'PICKED_UP', 'OUT_FOR_DELIVERY', 'QUEUED', 'REFUND_PENDING'].includes(s)) return `<span class="badge badge-info">${esc(s)}</span>`;
  if (['FAILED_ATTEMPT', 'RETURN_HOLD', 'EXPIRED', 'PENDING_PAYMENT'].includes(s)) return `<span class="badge badge-warn">${esc(s)}</span>`;
  if (['DISPUTED', 'REJECTED', 'REFUND_FAILED', 'MISMATCH', 'suspended', 'PAYOUT_FAILED', 'CANCELLED'].includes(s)) return `<span class="badge badge-danger">${esc(s)}</span>`;
  if (['REFUNDED'].includes(s)) return `<span class="badge badge-muted">${esc(s)}</span>`;
  return `<span class="badge badge-muted">${esc(s)}</span>`;
}

export async function renderAdminPanel(root, state, helpers) {
  const { toast, openGenericDialog, refreshPublicConfig } = helpers;
  if (!state.user || !['admin', 'rider'].includes(state.user.role)) {
    root.innerHTML = `<div class="card empty-state">
      <h2>Admin / Operations Portal</h2>
      <p>Sign in with an Admin account (or Rider account for Delivery OTP handover) to manage settings, approvals, escrow, and reconciliation.</p>
      <button type="button" class="btn btn-primary" id="adminSignInPrompt">Sign In as Admin / Rider</button>
    </div>`;
    root.querySelector('#adminSignInPrompt')?.addEventListener('click', () => helpers.openAuthDialog('login'));
    return;
  }

  const isRider = state.user.role === 'rider';
  if (isRider) state.adminTab = 'logistics';
  const tab = state.adminTab || 'overview';

  const tabs = isRider
    ? [{ id: 'logistics', label: 'Logistics & OTP' }]
    : [
        { id: 'overview', label: 'Overview' },
        { id: 'settings', label: 'ArifPay API Settings' },
        { id: 'approvals', label: 'Product Approvals' },
        { id: 'logistics', label: 'Logistics & OTP' },
        { id: 'groups', label: 'Groups & Auto-Refund' },
        { id: 'reconciliation', label: 'Daily Reconciliation' },
        { id: 'ledger', label: 'Double-Entry Ledger' },
        { id: 'audit', label: 'Audit Logs' },
        { id: 'notifications', label: 'Broadcast Alerts' },
        { id: 'webhooks', label: 'ArifPay Webhooks' },
        { id: 'vendors', label: 'Vendors' },
        { id: 'affiliates', label: 'Affiliates' },
        { id: 'customer_referrals', label: 'Customer Referrals' },
        { id: 'commission_settings', label: 'Commission Settings' },
        { id: 'commission_payouts', label: 'Commissions & Payouts' },
      ];

  root.innerHTML = `
    <div class="row-between" style="margin-block-end:0.65rem">
      <h2 style="margin:0">${isRider ? 'Rider Delivery OTP Terminal' : 'Admin Dashboard — Escrow & ArifPay Control'}</h2>
      <span class="badge ${state.publicConfig?.arifpay_configured ? 'badge-ok' : 'badge-warn'}">
        ${state.publicConfig?.arifpay_configured ? `ArifPay: ${esc(state.publicConfig.arifpay_mode)}` : 'ArifPay Key Not Set'}
      </span>
    </div>
    <div class="subtabs" role="tablist">
      ${tabs.map((t) => `<button type="button" class="subtab" role="tab" data-admintab="${t.id}" aria-selected="${tab === t.id}">${esc(t.label)}</button>`).join('')}
    </div>
    <div id="adminTabContent"><div class="card empty-state">Loading…</div></div>
  `;

  root.querySelectorAll('[data-admintab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.adminTab = btn.dataset.admintab;
      renderAdminPanel(root, state, helpers);
    });
  });

  const target = root.querySelector('#adminTabContent');
  try {
    if (tab === 'overview') await renderOverview(target, helpers);
    else if (tab === 'settings') await renderSettings(target, state, helpers);
    else if (tab === 'approvals') await renderApprovals(target, helpers);
    else if (tab === 'logistics') await renderLogistics(target, state, helpers);
    else if (tab === 'groups') await renderGroups(target, helpers);
    else if (tab === 'reconciliation') await renderReconciliation(target, helpers);
    else if (tab === 'ledger') await renderLedger(target);
    else if (tab === 'audit') await renderAuditLogs(target, helpers);
    else if (tab === 'notifications') await renderNotificationsAdmin(target, helpers);
    else if (tab === 'webhooks') await renderWebhooks(target);
    else if (tab === 'vendors') await renderVendors(target, helpers);
    else if (tab === 'affiliates') await renderAffiliatesAdmin(target, helpers);
    else if (tab === 'customer_referrals') await renderCustomerReferralsAdmin(target);
    else if (tab === 'commission_settings') await renderCommissionSettingsAdmin(target, helpers);
    else if (tab === 'commission_payouts') await renderCommissionPayoutsAdmin(target, helpers);
  } catch (err) {
    target.innerHTML = `<div class="card empty-state"><p style="color:var(--danger)">${esc(err.message)}</p></div>`;
    toast(err.message, 'error');
  }
}

async function renderOverview(target, helpers) {
  const { kpis, gateway } = await api('/api/admin/overview');
  target.innerHTML = `
    <div class="kpi-grid">
      <div class="kpi-card"><div class="kpi-label">Gross Escrow Volume</div><div class="kpi-value">${fmtMoney(kpis.gross_escrow_volume)}</div></div>
      <div class="kpi-card"><div class="kpi-label">Currently Held in Escrow</div><div class="kpi-value">${fmtMoney(kpis.currently_held_escrow)}</div><div class="kpi-sub">Active locks: ${kpis.active_slot_locks}</div></div>
      <div class="kpi-card"><div class="kpi-label">Platform Commission</div><div class="kpi-value">${fmtMoney(kpis.platform_commission_revenue)}</div><div class="kpi-sub">Delivery rev: ${fmtMoney(kpis.delivery_fee_revenue)}</div></div>
      <div class="kpi-card"><div class="kpi-label">Settled Vendor Payouts</div><div class="kpi-value">${fmtMoney(kpis.total_vendor_payouts)}</div></div>
      <div class="kpi-card"><div class="kpi-label">Total Auto-Refunded</div><div class="kpi-value">${fmtMoney(kpis.total_refunded)}</div><div class="kpi-sub">Failed refunds: ${kpis.failed_refunds}</div></div>
      <div class="kpi-card"><div class="kpi-label">Pending Approvals</div><div class="kpi-value">${kpis.pending_product_approvals}</div><div class="kpi-sub">Open disputes: ${kpis.open_disputes}</div></div>
    </div>
    <div class="card">
      <div class="card-header">
        <h3>System Integrity & Gateway Health</h3>
        ${kpis.ledger_balanced ? '<span class="badge badge-ok">Double-Entry Balanced</span>' : '<span class="badge badge-danger">LEDGER IMBALANCE</span>'}
      </div>
      <div class="flex-gap">
        <span><strong>Debits:</strong> ${fmtMoney(kpis.total_ledger_debits)}</span>
        <span><strong>Credits:</strong> ${fmtMoney(kpis.total_ledger_credits)}</span>
        <span><strong>ArifPay Key:</strong> ${gateway.configured ? `Saved (${esc(gateway.masked_key)})` : 'Not Configured'}</span>
        <span><strong>Mode:</strong> ${esc(gateway.mode)}</span>
        <span><strong>Simulator:</strong> ${gateway.simulator_enabled ? 'ON' : 'OFF'}</span>
      </div>
      ${!gateway.configured ? `<div style="margin-top:0.9rem"><button type="button" class="btn btn-accent" id="goArifSettingsBtn">Configure ArifPay API Key Now</button></div>` : ''}
    </div>
  `;
  target.querySelector('#goArifSettingsBtn')?.addEventListener('click', () => {
    document.querySelector('[data-admintab="settings"]')?.click();
  });
}

async function renderSettings(target, state, helpers) {
  const { toast, refreshPublicConfig } = helpers;
  const s = await api('/api/admin/settings');
  const methodsCatalog = s.catalog?.payment_methods || [];
  const banksCatalog = s.catalog?.banks || [];

  target.innerHTML = `
    <div class="card">
      <div class="card-header">
        <div>
          <h3>ArifPay Payment Gateway & Platform Settings</h3>
          <p class="hint" style="margin:0.2rem 0 0;color:var(--text-muted);font-size:0.84rem">
            No API keys are hardcoded. Keys saved here are encrypted with <strong>AES-256-GCM</strong> in MySQL and loaded dynamically on every payment call.
            Docs: <a href="https://developer.arifpay.net/docs" target="_blank" rel="noopener noreferrer">developer.arifpay.net/docs</a>
          </p>
        </div>
        <button type="button" class="btn btn-outline" id="testArifpayBtn">Test ArifPay Connection</button>
      </div>
      <div id="testResultBox"></div>

      <form id="adminSettingsForm">
        <fieldset>
          <legend>ArifPay API Credentials</legend>
          <div class="form-grid">
            <div class="field">
              <label for="sMode">Environment Mode</label>
              <select id="sMode" name="arifpay_mode">
                <option value="sandbox" ${s.arifpay_mode === 'sandbox' ? 'selected' : ''}>Sandbox (https://gateway.arifpay.org)</option>
                <option value="production" ${s.arifpay_mode === 'production' ? 'selected' : ''}>Production (https://gateway.arifpay.net)</option>
                <option value="custom" ${s.arifpay_mode === 'custom' ? 'selected' : ''}>Custom Base URL</option>
              </select>
            </div>
            <div class="field">
              <label for="sBaseUrl">ArifPay Base URL</label>
              <input id="sBaseUrl" name="arifpay_base_url" type="url" value="${esc(s.arifpay_base_url)}" required autocomplete="off" />
            </div>
          </div>

          <div class="form-grid">
            <div class="field">
              <label for="sApiKey">ArifPay API Key (<code>x-arifpay-key</code>)</label>
              <div class="password-wrap">
                <input id="sApiKey" name="arifpay_api_key" type="password" placeholder="${s.has_arifpay_api_key ? `Saved: ${esc(s.arifpay_api_key_masked)} (leave blank to keep)` : 'Enter your ArifPay API key (e.g. sandbox key from portal)'}" autocomplete="new-password" autocorrect="off" autocapitalize="none" spellcheck="false" />
                <button type="button" data-toggle-pw="sApiKey" aria-pressed="false">Show</button>
              </div>
              <span class="hint">${s.has_arifpay_api_key ? `Currently stored encrypted (${esc(s.arifpay_api_key_masked)}).` : 'Not configured yet.'}</span>
              ${s.has_arifpay_api_key ? `<label class="check-pill" style="margin-top:0.35rem;padding:0.3rem 0.6rem"><input type="checkbox" id="sClearApiKey" /> Remove saved API key</label>` : ''}
            </div>
            <div class="field">
              <label for="sSecretKey">ArifPay Secret Key (Optional)</label>
              <div class="password-wrap">
                <input id="sSecretKey" name="arifpay_secret_key" type="password" placeholder="${s.has_arifpay_secret_key ? `Saved: ${esc(s.arifpay_secret_key_masked)}` : 'Optional webhook/secret key'}" autocomplete="new-password" />
                <button type="button" data-toggle-pw="sSecretKey" aria-pressed="false">Show</button>
              </div>
            </div>
          </div>

          <div class="field">
            <label for="sB2cUrl">Optional Go-Live B2C Payout Endpoint URL</label>
            <input id="sB2cUrl" name="arifpay_b2c_url" type="url" value="${esc(s.arifpay_b2c_url)}" placeholder="Leave blank to use /api/wallet-tobank/transfer" />
            <span class="hint">ArifPay provides a dedicated B2C URL upon production approval & IP whitelisting.</span>
          </div>

          <label class="check-pill" style="background:var(--info-soft);border-color:#93c5fd">
            <input type="checkbox" id="sSimEnabled" name="simulator_enabled" ${s.simulator_enabled ? 'checked' : ''} />
            Enable Sandbox Webhook Simulator (for local end-to-end testing without charging real money)
          </label>
        </fieldset>

        <fieldset>
          <legend>Callback & Webhook URLs</legend>
          <div class="form-grid">
            <div class="field">
              <label for="sNotify">Webhook notifyUrl (raw JSON POST)</label>
              <input id="sNotify" name="notify_url" type="url" value="${esc(s.notify_url)}" required />
            </div>
            <div class="field">
              <label for="sSuccess">Success Redirect URL</label>
              <input id="sSuccess" name="success_url" type="url" value="${esc(s.success_url)}" />
            </div>
            <div class="field">
              <label for="sCancel">Cancel Redirect URL</label>
              <input id="sCancel" name="cancel_url" type="url" value="${esc(s.cancel_url)}" />
            </div>
            <div class="field">
              <label for="sError">Error Redirect URL</label>
              <input id="sError" name="error_url" type="url" value="${esc(s.error_url)}" />
            </div>
          </div>
        </fieldset>

        <fieldset>
          <legend>Enabled Payment Methods & Escrow Beneficiary Account</legend>
          <div class="checkbox-grid" style="margin-block-end:0.9rem">
            ${methodsCatalog.map((m) => `
              <label class="check-pill">
                <input type="checkbox" name="payment_methods" value="${esc(m.code)}" ${s.payment_methods?.includes(m.code) ? 'checked' : ''} />
                ${esc(m.label)}
              </label>
            `).join('')}
          </div>
          <div class="form-grid">
            <div class="field">
              <label for="sEscrowBank">Escrow Bank Short Code</label>
              <select id="sEscrowBank" name="escrow_bank_code">
                <option value="">— None (Default merchant wallet) —</option>
                ${banksCatalog.map((b) => `<option value="${esc(b.code)}" ${s.escrow_bank_code === b.code ? 'selected' : ''}>${esc(b.code)} — ${esc(b.name)}</option>`).join('')}
              </select>
            </div>
            <div class="field">
              <label for="sEscrowAcct">Escrow Account Number</label>
              <input id="sEscrowAcct" name="escrow_account_number" type="text" value="${esc(s.escrow_account_number)}" placeholder="e.g. 1000123456789" />
            </div>
            <div class="field">
              <label for="sEscrowName">Escrow Account Name</label>
              <input id="sEscrowName" name="escrow_account_name" type="text" value="${esc(s.escrow_account_name)}" placeholder="Platform Escrow Account" />
            </div>
          </div>
        </fieldset>

        <fieldset>
          <legend>Escrow, Delivery Zones & Security Rules</legend>
          <div class="form-grid">
            <div class="field">
              <label for="sComm">Default Platform Commission (%)</label>
              <input id="sComm" name="commission_percent" type="number" step="0.1" min="0" max="50" value="${esc(s.commission_percent)}" />
            </div>
            <div class="field">
              <label for="sLock">Slot Lock Duration (minutes)</label>
              <input id="sLock" name="slot_lock_minutes" type="number" min="1" max="15" value="${esc(s.slot_lock_minutes)}" />
            </div>
            <div class="field">
              <label for="sAddisFee">Addis Ababa Delivery Fee (ETB)</label>
              <input id="sAddisFee" name="delivery_fee_addis" type="number" step="1" min="0" value="${esc(s.delivery_fee_addis)}" />
            </div>
            <div class="field">
              <label for="sSebetaFee">Sebeta Hawas Delivery Fee (ETB)</label>
              <input id="sSebetaFee" name="delivery_fee_sebeta" type="number" step="1" min="0" value="${esc(s.delivery_fee_sebeta)}" />
            </div>
            <div class="field">
              <label for="sMaxDel">Max Delivery Attempts → RETURN_HOLD</label>
              <input id="sMaxDel" name="max_delivery_attempts" type="number" min="1" max="5" value="${esc(s.max_delivery_attempts)}" />
            </div>
            <div class="field">
              <label for="sMaxOtp">Max Wrong OTP Attempts → Lock</label>
              <input id="sMaxOtp" name="max_otp_attempts" type="number" min="3" max="10" value="${esc(s.max_otp_attempts)}" />
            </div>
          </div>
        </fieldset>

        <fieldset>
          <legend>Telegram Mini-App Bot & SMS Fallback (Encrypted in MySQL)</legend>
          <div class="form-grid">
            <div class="field">
              <label for="sTgToken">Telegram Bot Token</label>
              <div class="password-wrap">
                <input id="sTgToken" name="telegram_bot_token" type="password" placeholder="${s.has_telegram_bot_token ? `Saved: ${esc(s.telegram_bot_token_masked)}` : '123456:ABC...'}" autocomplete="new-password" />
                <button type="button" data-toggle-pw="sTgToken" aria-pressed="false">Show</button>
              </div>
              <span class="hint">${s.has_telegram_bot_token ? `Saved encrypted (${esc(s.telegram_bot_token_masked)}). Used for Mini-App initData validation & alerts.` : 'Paste your BotFather token to enable Telegram Mini-App login & alerts.'}</span>
            </div>
            <div class="field">
              <label for="sTgPublicUrl">HTTPS Public URL for Telegram Webhook & Menu Button</label>
              <input id="sTgPublicUrl" type="url" placeholder="https://your-domain.com or https://xxxx.ngrok-free.app" />
              <span class="hint">Telegram requires HTTPS (e.g. run <code>ngrok http 3080</code> for testing).</span>
            </div>
          </div>
          <div class="flex-gap" style="margin-block-end:0.85rem">
            <button type="button" class="btn btn-sm btn-outline" id="testTgBtn">Test Bot Token</button>
            <button type="button" class="btn btn-sm btn-accent" id="registerTgWebhookBtn">Register Mini-App Webhook & Menu Button</button>
          </div>
          <div id="tgTestResultBox"></div>
          <div class="form-grid" style="margin-top:0.65rem">
            <div class="field">
              <label for="sSmsUrl">SMS Gateway URL</label>
              <input id="sSmsUrl" name="sms_gateway_url" type="url" value="${esc(s.sms_gateway_url)}" placeholder="https://sms-provider.et/api/send" />
            </div>
            <div class="field">
              <label for="sSmsKey">SMS Gateway API Key</label>
              <input id="sSmsKey" name="sms_api_key" type="password" placeholder="${s.has_sms_api_key ? `Saved: ${esc(s.sms_api_key_masked)}` : 'Optional Bearer API key'}" autocomplete="new-password" />
            </div>
          </div>
        </fieldset>

        <div class="flex-gap" style="justify-content:flex-end">
          <button type="submit" class="btn btn-primary" id="saveSettingsBtn">Save Settings to MySQL</button>
        </div>
      </form>
    </div>
  `;

  // Password visibility toggles
  target.querySelectorAll('[data-toggle-pw]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const inp = target.querySelector(`#${btn.dataset.togglePw}`);
      const show = inp.type === 'password';
      inp.type = show ? 'text' : 'password';
      btn.setAttribute('aria-pressed', String(show));
      btn.textContent = show ? 'Hide' : 'Show';
    });
  });

  // Auto-switch base URL when mode changes
  target.querySelector('#sMode').addEventListener('change', (e) => {
    const urlInp = target.querySelector('#sBaseUrl');
    if (e.target.value === 'sandbox') urlInp.value = 'https://gateway.arifpay.org';
    if (e.target.value === 'production') urlInp.value = 'https://gateway.arifpay.net';
  });

  target.querySelector('#adminSettingsForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const form = e.target;
    const btn = target.querySelector('#saveSettingsBtn');
    btn.disabled = true;
    try {
      const checkedMethods = Array.from(form.querySelectorAll('input[name="payment_methods"]:checked')).map((el) => el.value);
      const payload = {
        arifpay_mode: form.arifpay_mode.value,
        arifpay_base_url: form.arifpay_base_url.value,
        arifpay_api_key: form.arifpay_api_key.value,
        clear_arifpay_api_key: Boolean(form.querySelector('#sClearApiKey')?.checked),
        arifpay_secret_key: form.arifpay_secret_key.value,
        arifpay_b2c_url: form.arifpay_b2c_url.value,
        notify_url: form.notify_url.value,
        success_url: form.success_url.value,
        cancel_url: form.cancel_url.value,
        error_url: form.error_url.value,
        payment_methods: checkedMethods,
        escrow_bank_code: form.escrow_bank_code.value,
        escrow_account_number: form.escrow_account_number.value,
        escrow_account_name: form.escrow_account_name.value,
        simulator_enabled: form.simulator_enabled.checked,
        commission_percent: Number(form.commission_percent.value),
        slot_lock_minutes: Number(form.slot_lock_minutes.value),
        delivery_fee_addis: Number(form.delivery_fee_addis.value),
        delivery_fee_sebeta: Number(form.delivery_fee_sebeta.value),
        max_delivery_attempts: Number(form.max_delivery_attempts.value),
        max_otp_attempts: Number(form.max_otp_attempts.value),
        telegram_bot_token: form.telegram_bot_token.value,
        sms_gateway_url: form.sms_gateway_url.value,
        sms_api_key: form.sms_api_key.value,
      };
      await api('/api/admin/settings', { method: 'PUT', body: payload });
      await refreshPublicConfig();
      toast('Settings encrypted & saved to MySQL!');
      await renderSettings(target, state, helpers);
    } catch (err) {
      toast(err.message, 'error');
    } finally {
      btn.disabled = false;
    }
  });

  target.querySelector('#testArifpayBtn').addEventListener('click', async () => {
    const box = target.querySelector('#testResultBox');
    box.innerHTML = `<div class="gateway-banner sim">Probing ArifPay gateway…</div>`;
    try {
      const res = await api('/api/admin/settings/test-arifpay', { method: 'POST' });
      const cls = res.reachable && res.authenticated ? 'ok' : res.configured ? 'warn' : 'warn';
      box.innerHTML = `
        <div class="gateway-banner ${cls}" style="display:block">
          <strong>${esc(res.message)}</strong>
          ${res.httpStatus ? `<div class="mono" style="margin-top:0.25rem">HTTP ${res.httpStatus} · ${res.latencyMs}ms · ${esc(res.baseUrl)}</div>` : ''}
          ${res.rawResponse ? `<pre class="json-box">${esc(JSON.stringify(res.rawResponse, null, 2))}</pre>` : ''}
        </div>
      `;
    } catch (err) {
      box.innerHTML = `<div class="gateway-banner warn">${esc(err.message)}</div>`;
    }
  });

  target.querySelector('#testTgBtn').addEventListener('click', async () => {
    const box = target.querySelector('#tgTestResultBox');
    box.innerHTML = `<div class="gateway-banner sim">Checking Telegram Bot API…</div>`;
    try {
      const res = await api('/api/admin/settings/test-telegram', { method: 'POST' });
      const cls = res.ok ? 'ok' : 'warn';
      const whUrl = res.webhook?.url ? `Webhook: ${res.webhook.url}` : 'Webhook: Not registered yet';
      box.innerHTML = `
        <div class="gateway-banner ${cls}" style="display:block">
          <strong>${esc(res.message)}</strong>
          <div class="mono" style="margin-top:0.25rem">${esc(whUrl)}</div>
        </div>
      `;
    } catch (err) {
      box.innerHTML = `<div class="gateway-banner warn">${esc(err.message)}</div>`;
    }
  });

  target.querySelector('#registerTgWebhookBtn').addEventListener('click', async () => {
    const box = target.querySelector('#tgTestResultBox');
    const pubUrl = target.querySelector('#sTgPublicUrl').value.trim();
    box.innerHTML = `<div class="gateway-banner sim">Registering webhook & Mini-App menu button…</div>`;
    try {
      const res = await api('/api/admin/settings/telegram-webhook', {
        method: 'POST',
        body: { public_url: pubUrl },
      });
      box.innerHTML = `
        <div class="gateway-banner ${res.ok ? 'ok' : 'warn'}" style="display:block">
          <strong>${res.ok ? 'Telegram Webhook & Mini-App Menu Button registered!' : 'Registration reported an error'}</strong>
          <div class="mono" style="margin-top:0.25rem">Webhook: ${esc(res.webhook_url)}<br>Mini-App: ${esc(res.mini_app_url)}</div>
        </div>
      `;
      if (res.ok) toast('Telegram Mini-App webhook & menu button active!');
    } catch (err) {
      box.innerHTML = `<div class="gateway-banner warn">${esc(err.message)}</div>`;
    }
  });
}

async function renderApprovals(target, helpers) {
  const { toast } = helpers;
  const { products } = await api('/api/admin/products');
  target.innerHTML = `
    <div tabindex="0" role="region" aria-label="Product approval queue" class="table-wrapper">
      <table>
        <caption>Product & Pricing Approval Queue (${products.length})</caption>
        <thead><tr><th>Product</th><th>Vendor</th><th>Regular / Group</th><th>Expiry / Warranty</th><th>Status</th><th>Actions</th></tr></thead>
        <tbody>
          ${products.map((p) => `
            <tr>
              <th data-label="Product">${esc(p.title_en)}<div style="font-size:0.75rem;color:var(--text-muted)">${esc(p.title_am)}</div></th>
              <td data-label="Vendor">${esc(p.vendor_name || p.vendor_owner)}</td>
              <td data-label="Pricing"><span style="text-decoration:line-through;color:var(--text-muted)">${fmtMoney(p.regular_price)}</span><br><strong>${fmtMoney(p.group_price)}</strong> (${p.target_group_size} slots)</td>
              <td data-label="Meta">${p.expiry_date ? `Exp: ${esc(String(p.expiry_date).slice(0, 10))}` : p.warranty_months ? `${p.warranty_months} mo warranty` : '—'}</td>
              <td data-label="Status">${statusBadge(p.approval_status)}</td>
              <td data-label="Actions">
                <div class="flex-gap">
                  <button type="button" class="btn btn-sm btn-primary" data-approve="${p.id}">Approve</button>
                  <button type="button" class="btn btn-sm btn-danger" data-reject="${p.id}">Reject</button>
                </div>
              </td>
            </tr>
          `).join('')}
        </tbody>
      </table>
    </div>
  `;
  target.querySelectorAll('[data-approve]').forEach((b) => b.addEventListener('click', async () => {
    await api(`/api/admin/products/${b.dataset.approve}/review`, { method: 'POST', body: { decision: 'APPROVED' } });
    toast('Product approved & published!');
    renderApprovals(target, helpers);
  }));
  target.querySelectorAll('[data-reject]').forEach((b) => b.addEventListener('click', async () => {
    const note = prompt('Rejection reason:', 'Pricing or details need adjustment');
    if (note === null) return;
    await api(`/api/admin/products/${b.dataset.reject}/review`, { method: 'POST', body: { decision: 'REJECTED', note } });
    toast('Product rejected.');
    renderApprovals(target, helpers);
  }));
}

async function renderLogistics(target, state, helpers) {
  const { toast, openGenericDialog } = helpers;
  const { orders } = await api('/api/admin/orders');
  const isAdmin = state.user.role === 'admin';
  target.innerHTML = `
    <div tabindex="0" role="region" aria-label="Logistics and Delivery OTP orders" class="table-wrapper">
      <table>
        <caption>Orders, Logistics & Delivery OTP Terminal (${orders.length})</caption>
        <thead><tr><th>Order</th><th>Buyer / Zone</th><th>Amount</th><th>Status / Attempts</th><th>Actions & OTP</th></tr></thead>
        <tbody>
          ${orders.length === 0 ? `<tr><td colspan="5" style="text-align:center;padding:1.5rem">No orders yet.</td></tr>` : orders.map((o) => `
            <tr>
              <th data-label="Order">${esc(o.order_number)}<div class="mono" style="color:var(--text-muted)">${esc(o.group_code)} · ${o.paid_count}/${o.target_size}</div></th>
              <td data-label="Buyer">${esc(o.buyer_name)}<div style="font-size:0.75rem">${esc(o.buyer_phone)} · ${esc(o.delivery_zone)}</div></td>
              <td data-label="Amount">${fmtMoney(o.total_amount)}<div style="font-size:0.72rem;color:var(--text-muted)">Comm: ${fmtMoney(o.commission_amount)}</div></td>
              <td data-label="Status">
                ${statusBadge(o.status)}
                ${o.payment_simulated ? '<span class="badge badge-info">SIM</span>' : ''}
                ${o.otp_locked ? '<span class="badge badge-danger">OTP LOCKED</span>' : ''}
                <div style="font-size:0.72rem;color:var(--text-muted)">Del tries: ${o.delivery_attempts} · OTP tries: ${o.otp_attempts}</div>
                ${o.dispute_reason ? `<div style="font-size:0.74rem;color:var(--danger)">Dispute: ${esc(o.dispute_reason)}</div>` : ''}
              </td>
              <td data-label="Actions">
                <div class="flex-gap">
                  ${o.status === 'CONFIRMED_FOR_DISPATCH' ? `<button type="button" class="btn btn-sm btn-outline" data-log="${o.id}:PICKED_UP">Pick Up</button>` : ''}
                  ${['CONFIRMED_FOR_DISPATCH', 'PICKED_UP', 'FAILED_ATTEMPT'].includes(o.status) ? `<button type="button" class="btn btn-sm btn-outline" data-log="${o.id}:OUT_FOR_DELIVERY">Out for Delivery</button>` : ''}
                  ${['CONFIRMED_FOR_DISPATCH', 'PICKED_UP', 'OUT_FOR_DELIVERY', 'FAILED_ATTEMPT'].includes(o.status) ? `<button type="button" class="btn btn-sm btn-accent" data-otp-order="${o.id}" data-otp-num="${esc(o.order_number)}">Verify OTP</button>` : ''}
                  ${['CONFIRMED_FOR_DISPATCH', 'PICKED_UP', 'OUT_FOR_DELIVERY', 'FAILED_ATTEMPT'].includes(o.status) ? `<button type="button" class="btn btn-sm btn-outline" data-log="${o.id}:FAILED_ATTEMPT">Failed Attempt</button>` : ''}
                  ${isAdmin && o.otp_locked ? `<button type="button" class="btn btn-sm btn-outline" data-unlock="${o.id}">Unlock OTP</button>` : ''}
                  ${isAdmin && o.dispute_status === 'OPEN' ? `<button type="button" class="btn btn-sm btn-danger" data-resolve="${o.id}:REFUND">Refund Buyer</button><button type="button" class="btn btn-sm btn-primary" data-resolve="${o.id}:RELEASE">Release Vendor</button>` : ''}
                  ${isAdmin && o.status === 'REFUND_FAILED' ? `<button type="button" class="btn btn-sm btn-danger" data-retry-refund="${o.id}">Retry Refund</button>` : ''}
                </div>
              </td>
            </tr>
          `).join('')}
        </tbody>
      </table>
    </div>
  `;

  target.querySelectorAll('[data-log]').forEach((b) => b.addEventListener('click', async () => {
    const [id, action] = b.dataset.log.split(':');
    try {
      const r = await api(`/api/admin/orders/${id}/logistics`, { method: 'POST', body: { action } });
      toast(`Order updated → ${r.status}`);
      renderLogistics(target, state, helpers);
    } catch (err) { toast(err.message, 'error'); }
  }));

  target.querySelectorAll('[data-otp-order]').forEach((b) => b.addEventListener('click', () => {
    const orderId = b.dataset.otpOrder;
    openGenericDialog(`Verify Delivery OTP — ${b.dataset.otpNum}`, `
      <form id="verifyOtpForm">
        <p style="font-size:0.88rem;color:var(--text-muted)">Ask the buyer for their unique 6-digit Delivery Confirmation OTP. Entering it releases escrow and executes the Auto-Split payout.</p>
        <div class="field">
          <label for="riderOtpInp">6-Digit OTP Code</label>
          <input id="riderOtpInp" type="text" inputmode="numeric" autocomplete="one-time-code" maxlength="6" pattern="\\d{6}" required placeholder="e.g. 482910" autofocus />
        </div>
        <button type="submit" class="btn btn-primary" style="width:100%">Confirm Handover & Release Escrow</button>
      </form>
    `);
    document.querySelector('#verifyOtpForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        const res = await api(`/api/admin/orders/${orderId}/verify-otp`, {
          method: 'POST',
          body: { otp: document.querySelector('#riderOtpInp').value.trim() },
        });
        document.querySelector('#genericDialog').close();
        toast(`Settled! Vendor payout: ${res.vendor_payout_amount} ETB (${res.payout_status})`);
        renderLogistics(target, state, helpers);
      } catch (err) {
        toast(err.message, 'error');
      }
    });
  }));

  target.querySelectorAll('[data-unlock]').forEach((b) => b.addEventListener('click', async () => {
    await api(`/api/admin/orders/${b.dataset.unlock}/unlock-otp`, { method: 'POST' });
    toast('OTP unlocked.');
    renderLogistics(target, state, helpers);
  }));

  target.querySelectorAll('[data-resolve]').forEach((b) => b.addEventListener('click', async () => {
    const [id, resolution] = b.dataset.resolve.split(':');
    const note = prompt(`Admin resolution note (${resolution}):`, '');
    if (note === null) return;
    try {
      await api(`/api/admin/orders/${id}/resolve-dispute`, { method: 'POST', body: { resolution, note } });
      toast(`Dispute resolved: ${resolution}`);
      renderLogistics(target, state, helpers);
    } catch (err) { toast(err.message, 'error'); }
  }));

  target.querySelectorAll('[data-retry-refund]').forEach((b) => b.addEventListener('click', async () => {
    try {
      const res = await api(`/api/admin/orders/${b.dataset.retryRefund}/retry-refund`, { method: 'POST' });
      toast(`Retry result: ${res.status} — ${res.message || ''}`);
      renderLogistics(target, state, helpers);
    } catch (err) { toast(err.message, 'error'); }
  }));
}

async function renderGroups(target, helpers) {
  const { toast } = helpers;
  const { groups } = await api('/api/admin/groups');
  target.innerHTML = `
    <div class="card">
      <div class="card-header">
        <h3>Group-Buy Timers & Auto-Refund Cron</h3>
        <button type="button" class="btn btn-accent" id="runSweepBtn">Run Expiry & Auto-Refund Sweep Now</button>
      </div>
      <div tabindex="0" role="region" aria-label="Group buys" class="table-wrapper">
        <table>
          <thead><tr><th>Code</th><th>Product</th><th>Paid / Locked / Target</th><th>Status</th><th>Expires At</th></tr></thead>
          <tbody>
            ${groups.map((g) => `
              <tr>
                <th data-label="Code">${esc(g.code)}</th>
                <td data-label="Product">${esc(g.title_en)}</td>
                <td data-label="Slots">${g.paid_count} paid / ${g.active_locked_count} locked / ${g.target_size} target</td>
                <td data-label="Status">${statusBadge(g.status)}</td>
                <td data-label="Expires">${fmtDate(g.expires_at)}</td>
              </tr>
            `).join('')}
          </tbody>
        </table>
      </div>
    </div>
  `;
  target.querySelector('#runSweepBtn').addEventListener('click', async () => {
    const res = await api('/api/admin/groups/sweep', { method: 'POST' });
    toast(`Sweep complete: ${res.releasedLocks} locks released, ${res.expiredGroups} groups expired, ${res.refundedOrders} refunded.`);
    renderGroups(target, helpers);
  });
}

async function renderReconciliation(target, helpers) {
  const { toast } = helpers;
  const data = await api('/api/admin/reconciliation');
  target.innerHTML = `
    <div class="card">
      <div class="card-header">
        <div>
          <h3>Daily ArifPay Reconciliation Report</h3>
          <div style="font-size:0.82rem;color:var(--text-muted)">
            Matched: <strong>${data.summary.matched}</strong> · Mismatched: <strong>${data.summary.mismatched}</strong> · Expected: <strong>${fmtMoney(data.summary.total_expected)}</strong> · Ledger Inflow: <strong>${fmtMoney(data.summary.total_ledger_inflow)}</strong>
          </div>
        </div>
        <div class="flex-gap">
          <button type="button" class="btn btn-sm btn-outline" id="expRecCsv">Export CSV</button>
          <button type="button" class="btn btn-sm btn-primary" id="expRecXlsx">Export Excel (.xlsx)</button>
        </div>
      </div>
      <div tabindex="0" role="region" aria-label="Reconciliation table" class="table-wrapper">
        <table>
          <thead><tr><th>Order</th><th>Nonce / Session</th><th>Receipt Tx ID</th><th>Total</th><th>Ledger In/Out</th><th>Status</th></tr></thead>
          <tbody>
            ${data.rows.length === 0 ? `<tr><td colspan="6" style="text-align:center;padding:1.5rem">No settled/escrow transactions yet.</td></tr>` : data.rows.map((r) => `
              <tr>
                <th data-label="Order">${esc(r.order_number)}</th>
                <td data-label="Nonce" class="mono">${esc(r.arifpay_nonce || '—')}<br>${esc(r.arifpay_session_id || '—')}</td>
                <td data-label="Tx ID" class="mono">${esc(r.arifpay_transaction_id || '—')}</td>
                <td data-label="Total">${fmtMoney(r.total_amount)}</td>
                <td data-label="Ledger">${fmtMoney(r.ledger_inflow)} / ${fmtMoney(r.ledger_outflow)}</td>
                <td data-label="Match">${statusBadge(r.reconcile_status)}</td>
              </tr>
            `).join('')}
          </tbody>
        </table>
      </div>
    </div>
  `;
  target.querySelector('#expRecCsv').addEventListener('click', () => downloadFile('/api/admin/reconciliation/export?format=csv', 'arifpay-reconciliation.csv').catch((e) => toast(e.message, 'error')));
  target.querySelector('#expRecXlsx').addEventListener('click', () => downloadFile('/api/admin/reconciliation/export?format=xlsx', 'arifpay-reconciliation.xlsx').catch((e) => toast(e.message, 'error')));
}

async function renderLedger(target) {
  const { entries, balances, trial_balance } = await api('/api/admin/ledger');
  target.innerHTML = `
    <div class="card">
      <div class="card-header">
        <h3>Immutable Double-Entry Ledger</h3>
        ${trial_balance.balanced
          ? `<span class="badge badge-ok">Balanced: ${fmtMoney(trial_balance.total_debit)}</span>`
          : `<span class="badge badge-danger">IMBALANCE! DR ${fmtMoney(trial_balance.total_debit)} vs CR ${fmtMoney(trial_balance.total_credit)}</span>`}
      </div>
      <div class="kpi-grid">
        ${balances.map((b) => `
          <div class="kpi-card">
            <div class="kpi-label">${esc(b.account_code)}</div>
            <div class="kpi-value" style="font-size:1rem">DR ${fmtMoney(b.total_debit)}</div>
            <div class="kpi-sub">CR ${fmtMoney(b.total_credit)}</div>
          </div>
        `).join('')}
      </div>
      <div tabindex="0" role="region" aria-label="Ledger journal entries" class="table-wrapper">
        <table>
          <thead><tr><th>ID</th><th>Order</th><th>Account</th><th>Type</th><th>Amount</th><th>Description</th><th>Time</th></tr></thead>
          <tbody>
            ${entries.length === 0 ? `<tr><td colspan="7" style="text-align:center;padding:1.5rem">No ledger postings yet.</td></tr>` : entries.map((e) => `
              <tr>
                <th data-label="ID">#${e.id}</th>
                <td data-label="Order">${esc(e.order_number || '—')}</td>
                <td data-label="Account" class="mono">${esc(e.account_code)}</td>
                <td data-label="Type">${e.entry_type === 'DEBIT' ? '<span class="badge badge-info">DEBIT</span>' : '<span class="badge badge-ok">CREDIT</span>'}</td>
                <td data-label="Amount">${fmtMoney(e.amount)}</td>
                <td data-label="Desc">${esc(e.description)}</td>
                <td data-label="Time">${fmtDate(e.created_at)}</td>
              </tr>
            `).join('')}
          </tbody>
        </table>
      </div>
    </div>
  `;
}

async function renderAuditLogs(target, helpers) {
  const { toast } = helpers;
  const { logs } = await api('/api/admin/audit-logs');
  target.innerHTML = `
    <div class="card">
      <div class="card-header">
        <h3>Immutable Audit Logs (${logs.length})</h3>
        <div class="flex-gap">
          <button type="button" class="btn btn-sm btn-outline" id="expAudCsv">Export CSV</button>
          <button type="button" class="btn btn-sm btn-primary" id="expAudXlsx">Export Excel (.xlsx)</button>
        </div>
      </div>
      <div tabindex="0" role="region" aria-label="Audit logs" class="table-wrapper">
        <table>
          <thead><tr><th>Time</th><th>Action</th><th>Actor</th><th>Entity</th><th>Transaction ID</th><th>Details</th></tr></thead>
          <tbody>
            ${logs.map((l) => `
              <tr>
                <th data-label="Time">${fmtDate(l.created_at)}</th>
                <td data-label="Action" class="mono">${esc(l.action)}</td>
                <td data-label="Actor">${esc(l.actor_name || l.actor_role || 'system')}</td>
                <td data-label="Entity">${esc(l.entity_type)} #${esc(l.entity_id)}</td>
                <td data-label="Tx ID" class="mono">${esc(l.transaction_id || '—')}</td>
                <td data-label="Details" class="mono" style="max-width:260px;word-break:break-all">${esc(typeof l.details_json === 'object' ? JSON.stringify(l.details_json) : l.details_json)}</td>
              </tr>
            `).join('')}
          </tbody>
        </table>
      </div>
    </div>
  `;
  target.querySelector('#expAudCsv').addEventListener('click', () => downloadFile('/api/admin/audit-logs/export?format=csv', 'audit-logs.csv').catch((e) => toast(e.message, 'error')));
  target.querySelector('#expAudXlsx').addEventListener('click', () => downloadFile('/api/admin/audit-logs/export?format=xlsx', 'audit-logs.xlsx').catch((e) => toast(e.message, 'error')));
}

async function renderNotificationsAdmin(target, helpers) {
  const { toast } = helpers;
  const stats = await api('/api/admin/notifications/stats');
  target.innerHTML = `
    <div class="kpi-grid">
      ${(stats.by_role || []).map((r) => `
        <div class="kpi-card">
          <div class="kpi-label">Role: ${esc(String(r.role).toUpperCase())}</div>
          <div class="kpi-value">${r.total}</div>
          <div class="kpi-sub">${r.unread || 0} unread in-app</div>
        </div>
      `).join('')}
    </div>
    <div class="card">
      <div class="card-header"><h3>Send Role-Based Broadcast (In-App + Telegram + SMS)</h3></div>
      <form id="broadcastForm">
        <div class="form-grid">
          <div class="field">
            <label for="bcRole">Target Role *</label>
            <select id="bcRole" name="target_role" required>
              <option value="all">All Users (Everyone)</option>
              <option value="customer">Customers Only</option>
              <option value="vendor">Active Vendors Only</option>
              <option value="rider">Riders Only</option>
              <option value="admin">Admins Only</option>
            </select>
          </div>
          <div class="field">
            <label for="bcCat">Category</label>
            <select id="bcCat" name="category">
              <option value="SYSTEM">SYSTEM</option>
              <option value="GROUP">GROUP</option>
              <option value="ORDER">ORDER</option>
              <option value="DELIVERY">DELIVERY</option>
              <option value="PAYMENT">PAYMENT</option>
              <option value="PAYOUT">PAYOUT</option>
              <option value="APPROVAL">APPROVAL</option>
              <option value="DISPUTE">DISPUTE</option>
            </select>
          </div>
          <div class="field">
            <label for="bcSev">Severity</label>
            <select id="bcSev" name="severity">
              <option value="info">Info</option>
              <option value="success">Success</option>
              <option value="warning">Warning</option>
              <option value="urgent">Urgent</option>
            </select>
          </div>
        </div>
        <div class="form-grid">
          <div class="field"><label for="bcTitle">Title (English) *</label><input id="bcTitle" name="title" required placeholder="e.g. Weekend Wholesale Promo" /></div>
          <div class="field"><label for="bcTitleAm">ርዕስ (Amharic)</label><input id="bcTitleAm" name="title_am" placeholder="ምሳሌ: የሳምንቱ የጅምላ ቅናሽ" /></div>
        </div>
        <div class="form-grid">
          <div class="field"><label for="bcMsg">Message (English) *</label><textarea id="bcMsg" name="message" required placeholder="Announcement details…"></textarea></div>
          <div class="field"><label for="bcMsgAm">መልዕክት (Amharic)</label><textarea id="bcMsgAm" name="message_am" placeholder="ዝርዝር መልዕክት…"></textarea></div>
        </div>
        <button type="submit" class="btn btn-primary" id="bcSendBtn">Send Role-Based Notification</button>
      </form>
    </div>
    <div class="card">
      <div class="card-header"><h3>Recent Notification Delivery Log (${stats.recent.length})</h3></div>
      <div tabindex="0" role="region" aria-label="Notification delivery log" class="table-wrapper">
        <table>
          <thead><tr><th>Time</th><th>Recipient</th><th>Role</th><th>Channel</th><th>Category / Severity</th><th>Title</th><th>Status</th></tr></thead>
          <tbody>
            ${stats.recent.map((n) => `
              <tr>
                <th data-label="Time">${fmtDate(n.created_at)}</th>
                <td data-label="Recipient">${esc(n.recipient_name || '—')}</td>
                <td data-label="Role">${esc(n.target_role || '—')}</td>
                <td data-label="Channel">${esc(n.channel)}</td>
                <td data-label="Type">${esc(n.category)} · ${esc(n.severity)}</td>
                <td data-label="Title">${esc(n.title)}</td>
                <td data-label="Status">${statusBadge(n.status)}</td>
              </tr>
            `).join('')}
          </tbody>
        </table>
      </div>
    </div>
  `;

  target.querySelector('#broadcastForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = e.target;
    const btn = target.querySelector('#bcSendBtn');
    btn.disabled = true;
    try {
      const r = await api('/api/admin/notifications/broadcast', {
        method: 'POST',
        body: {
          target_role: f.target_role.value,
          category: f.category.value,
          severity: f.severity.value,
          title: f.title.value,
          title_am: f.title_am.value,
          message: f.message.value,
          message_am: f.message_am.value,
        },
      });
      toast(`Broadcast delivered to ${r.sent} ${r.target_role} user(s)!`);
      renderNotificationsAdmin(target, helpers);
    } catch (err) {
      toast(err.message, 'error');
      btn.disabled = false;
    }
  });
}

async function renderWebhooks(target) {
  const { webhooks } = await api('/api/admin/webhooks');
  target.innerHTML = `
    <div class="card">
      <div class="card-header"><h3>Incoming ArifPay Webhook Events (${webhooks.length})</h3></div>
      <div tabindex="0" role="region" aria-label="Webhooks" class="table-wrapper">
        <table>
          <thead><tr><th>Time</th><th>Source</th><th>Session / Nonce</th><th>Status</th><th>API Verified</th><th>Note</th></tr></thead>
          <tbody>
            ${webhooks.length === 0 ? `<tr><td colspan="6" style="text-align:center;padding:1.5rem">No webhook callbacks received yet.</td></tr>` : webhooks.map((w) => `
              <tr>
                <th data-label="Time">${fmtDate(w.created_at)}</th>
                <td data-label="Source">${esc(w.source)}</td>
                <td data-label="Session" class="mono">${esc(w.session_id || '—')}<br>${esc(w.nonce || '—')}</td>
                <td data-label="Status">${statusBadge(w.transaction_status)}</td>
                <td data-label="Verified">${w.verified_via_api ? '<span class="badge badge-ok">Yes</span>' : '<span class="badge badge-muted">No</span>'}</td>
                <td data-label="Note">${esc(w.process_note || '—')}</td>
              </tr>
            `).join('')}
          </tbody>
        </table>
      </div>
    </div>
  `;
}

async function renderVendors(target, helpers) {
  const { toast } = helpers;
  const { vendors } = await api('/api/admin/vendors');
  target.innerHTML = `
    <div tabindex="0" role="region" aria-label="Vendors list" class="table-wrapper">
      <table>
        <caption>Registered Vendors (${vendors.length})</caption>
        <thead><tr><th>Business / Owner</th><th>Phone / Zone</th><th>Referred By</th><th>Payout Account</th><th>Products / Payouts</th><th>Status</th><th>Action</th></tr></thead>
        <tbody>
          ${vendors.map((v) => `
            <tr>
              <th data-label="Vendor">${esc(v.business_name || v.full_name)}<div style="font-size:0.75rem;color:var(--text-muted)">${esc(v.full_name)}</div></th>
              <td data-label="Contact">${esc(v.phone)} · ${esc(v.zone)}</td>
              <td data-label="Affiliate">${v.affiliate_code ? `<span class="badge badge-ok">🤝 ${esc(v.affiliate_name || '')} (${esc(v.affiliate_code)})</span>` : `<span style="color:var(--text-muted);font-size:0.78rem">Direct</span>`}</td>
              <td data-label="Bank" class="mono">${esc(v.bank_short_code || '—')} ${esc(v.bank_account_number || '')}</td>
              <td data-label="Stats">${v.product_count} products · ${fmtMoney(v.payout_total)}</td>
              <td data-label="Status">${statusBadge(v.vendor_status)}</td>
              <td data-label="Action">
                ${v.vendor_status === 'active'
                  ? `<button type="button" class="btn btn-sm btn-danger" data-vstat="${v.id}:suspended">Suspend</button>`
                  : `<button type="button" class="btn btn-sm btn-primary" data-vstat="${v.id}:active">Reinstate</button>`}
              </td>
            </tr>
          `).join('')}
        </tbody>
      </table>
    </div>
  `;
  target.querySelectorAll('[data-vstat]').forEach((b) => b.addEventListener('click', async () => {
    const [id, status] = b.dataset.vstat.split(':');
    await api(`/api/admin/vendors/${id}/status`, { method: 'POST', body: { status } });
    toast(`Vendor ${status}.`);
    renderVendors(target, helpers);
  }));
}

// ============================================================
// SECTION 5: AFFILIATE WORKER & CUSTOMER REFERRAL ADMIN TABS
// ============================================================
async function renderAffiliatesAdmin(target, helpers) {
  const { toast, openGenericDialog } = helpers;
  const { affiliates } = await api('/api/admin/affiliates');

  target.innerHTML = `
    <div class="card">
      <div class="card-header">
        <h3>Register &amp; Approve Affiliate Worker</h3>
        <button type="button" class="btn btn-sm btn-primary" id="toggleAddAffBtn">+ New Affiliate Worker</button>
      </div>
      <form id="addAffForm" class="hidden">
        <div class="form-grid">
          <div class="field"><label>Full Name *</label><input name="full_name" required /></div>
          <div class="field"><label>Phone (+251...) *</label><input name="phone" type="tel" required placeholder="+251911223344" /></div>
          <div class="field"><label>Email</label><input name="email" type="email" /></div>
          <div class="field"><label>Password *</label><input name="password" type="password" minlength="6" required /></div>
          <div class="field"><label>Commission Rate (%) *</label><input name="commission_rate" type="number" step="0.1" min="0" max="50" value="5" required /></div>
          <div class="field"><label>Commission Duration</label>
            <select name="commission_duration">
              <option value="CONTINUOUS">CONTINUOUS (Every Sale)</option>
              <option value="AGREEMENT_BASED">AGREEMENT_BASED (Valid Dates)</option>
              <option value="ONE_TIME">ONE_TIME (First Sale Only)</option>
            </select>
          </div>
          <div class="field"><label>Agreement Title</label><input name="agreement_title" placeholder="Standard Vendor Recruitment Agreement" /></div>
          <div class="field"><label>Agreement End Date (optional)</label><input name="agreement_ends_at" type="date" /></div>
          <div class="field"><label>Account Status</label>
            <select name="status">
              <option value="ACTIVE">ACTIVE (Approved immediately)</option>
              <option value="PENDING">PENDING</option>
            </select>
          </div>
          <div class="field"><label>telebirr Payout Phone</label><input name="telebirr_phone" type="tel" placeholder="+2519..." /></div>
        </div>
        <div class="field"><label>Payment Conditions</label><input name="payment_condition" value="Payable after verified payment &amp; Delivery OTP confirmation" /></div>
        <button type="submit" class="btn btn-primary">Create Affiliate &amp; Generate Agreement</button>
      </form>
    </div>

    <div class="table-wrapper" tabindex="0" role="region" aria-label="Affiliate workers list">
      <table>
        <caption>Affiliate Workers (${affiliates.length})</caption>
        <thead><tr><th>Affiliate</th><th>Code &amp; Link</th><th>Rate / Duration</th><th>Agreement</th><th>Vendors / Sales</th><th>Wallet (ETB)</th><th>Status</th><th>Actions</th></tr></thead>
        <tbody>
          ${affiliates.length === 0 ? `<tr><td colspan="8" style="text-align:center;color:var(--text-muted)">No affiliate workers registered yet.</td></tr>` : affiliates.map((a) => `
            <tr>
              <td><strong>${esc(a.full_name)}</strong><br><small>${esc(a.phone)}</small></td>
              <td>
                <span class="mono" style="font-weight:800">${esc(a.referral_code)}</span><br>
                <button type="button" class="btn btn-sm btn-outline" data-copy-aff="${esc(a.links.web_url)}">Copy Link</button>
              </td>
              <td><strong>${Number(a.commission_rate)}%</strong><br><small>${esc(a.commission_duration)}</small></td>
              <td>${esc(a.active_agreement_number || '—')}${a.active_agreement_ends_at ? `<br><small>Ends ${new Date(a.active_agreement_ends_at).toLocaleDateString()}</small>` : ''}</td>
              <td>${a.vendor_count} vendors<br><small>${fmtMoney(a.vendor_sales)} sales</small></td>
              <td>Avail: <strong style="color:var(--primary)">${fmtMoney(a.available_balance)}</strong><br><small>Earned: ${fmtMoney(a.total_earned)} · Paid: ${fmtMoney(a.total_paid)}</small></td>
              <td>${statusBadge(a.status)}</td>
              <td>
                <div class="flex-gap" style="gap:0.25rem">
                  ${a.status === 'PENDING' ? `<button type="button" class="btn btn-sm btn-primary" data-aff-approve="${a.id}">Approve</button>` : ''}
                  <button type="button" class="btn btn-sm btn-outline" data-aff-edit="${a.id}">Edit</button>
                  <button type="button" class="btn btn-sm btn-outline" data-aff-agmt="${a.id}">+ Agreement</button>
                  <button type="button" class="btn btn-sm btn-outline" data-aff-link="${a.id}">+ Vendor</button>
                  <button type="button" class="btn btn-sm btn-accent" data-aff-report="${a.id}">Report</button>
                </div>
              </td>
            </tr>
          `).join('')}
        </tbody>
      </table>
    </div>
  `;

  target.querySelector('#toggleAddAffBtn').addEventListener('click', () => {
    target.querySelector('#addAffForm').classList.toggle('hidden');
  });
  target.querySelector('#addAffForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = e.target;
    try {
      const r = await api('/api/admin/affiliates', {
        method: 'POST',
        body: {
          full_name: f.full_name.value.trim(),
          phone: f.phone.value.trim(),
          email: f.email.value.trim() || null,
          password: f.password.value,
          commission_rate: Number(f.commission_rate.value),
          commission_duration: f.commission_duration.value,
          agreement_title: f.agreement_title.value.trim() || null,
          agreement_ends_at: f.agreement_ends_at.value || null,
          status: f.status.value,
          telebirr_phone: f.telebirr_phone.value.trim() || null,
          payment_condition: f.payment_condition.value.trim(),
        },
      });
      toast(`Affiliate created! Code: ${r.affiliate.referral_code}`);
      renderAffiliatesAdmin(target, helpers);
    } catch (err) { toast(err.message, 'error'); }
  });

  target.querySelectorAll('[data-copy-aff]').forEach((b) => b.addEventListener('click', async () => {
    await navigator.clipboard?.writeText(b.dataset.copyAff).catch(() => {});
    toast('Affiliate vendor registration link copied!');
  }));

  target.querySelectorAll('[data-aff-approve]').forEach((b) => b.addEventListener('click', async () => {
    try {
      const r = await api(`/api/admin/affiliates/${b.dataset.affApprove}/approve`, { method: 'POST' });
      toast(r.agreement_created ? `Affiliate approved! Agreement ${r.agreement_created} activated.` : 'Affiliate approved!');
      renderAffiliatesAdmin(target, helpers);
    } catch (err) { toast(err.message, 'error'); }
  }));

  target.querySelectorAll('[data-aff-link]').forEach((b) => b.addEventListener('click', async () => {
    const aff = affiliates.find((x) => String(x.id) === b.dataset.affLink);
    if (!aff) return;
    const { vendors } = await api('/api/admin/vendors');
    const unlinked = vendors.filter((v) => !v.affiliate_code);
    openGenericDialog(`Link Vendor to ${aff.full_name}`, unlinked.length === 0
      ? `<div class="empty-state"><p>All registered vendors are already linked to an affiliate.</p></div>`
      : `<form id="linkVendorForm">
          <div class="field"><label>Select Unlinked Vendor</label>
            <select name="vendor_id" required>
              ${unlinked.map((v) => `<option value="${v.id}">${esc(v.business_name || v.full_name)} (${esc(v.phone)})</option>`).join('')}
            </select>
          </div>
          <div class="field"><label>Note (optional)</label><input name="note" placeholder="Recruited offline by affiliate" /></div>
          <button type="submit" class="btn btn-primary" style="width:100%">Link Vendor</button>
        </form>`);
    document.querySelector('#linkVendorForm')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        await api(`/api/admin/affiliates/${aff.id}/link-vendor`, {
          method: 'POST',
          body: { vendor_id: Number(e.target.vendor_id.value), note: e.target.note.value.trim() },
        });
        document.querySelector('#genericDialog').close();
        toast('Vendor linked to affiliate!');
        renderAffiliatesAdmin(target, helpers);
      } catch (err) { toast(err.message, 'error'); }
    });
  }));

  target.querySelectorAll('[data-aff-edit]').forEach((b) => b.addEventListener('click', () => {
    const aff = affiliates.find((x) => String(x.id) === b.dataset.affEdit);
    if (!aff) return;
    openGenericDialog(`Edit Affiliate — ${aff.full_name}`, `
      <form id="editAffForm">
        <div class="field"><label>Account Status</label>
          <select name="status">
            ${['PENDING', 'ACTIVE', 'SUSPENDED', 'TERMINATED'].map((s) => `<option value="${s}" ${aff.status === s ? 'selected' : ''}>${s}</option>`).join('')}
          </select>
        </div>
        <div class="field"><label>Individual Commission Rate (%)</label><input name="commission_rate" type="number" step="0.1" min="0" max="50" value="${Number(aff.commission_rate)}" required /></div>
        <div class="field"><label>Commission Duration</label>
          <select name="commission_duration">
            ${['CONTINUOUS', 'AGREEMENT_BASED', 'ONE_TIME'].map((d) => `<option value="${d}" ${aff.commission_duration === d ? 'selected' : ''}>${d}</option>`).join('')}
          </select>
        </div>
        <div class="field"><label>Status / Admin Note</label><input name="status_note" value="${esc(aff.status_note || '')}" /></div>
        <button type="submit" class="btn btn-primary" style="width:100%">Save Changes</button>
      </form>
    `);
    document.querySelector('#editAffForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const f = e.target;
      await api(`/api/admin/affiliates/${aff.id}`, {
        method: 'PUT',
        body: {
          status: f.status.value,
          commission_rate: Number(f.commission_rate.value),
          commission_duration: f.commission_duration.value,
          status_note: f.status_note.value.trim(),
        },
      });
      document.querySelector('#genericDialog').close();
      toast('Affiliate updated!');
      renderAffiliatesAdmin(target, helpers);
    });
  }));

  target.querySelectorAll('[data-aff-agmt]').forEach((b) => b.addEventListener('click', () => {
    const aff = affiliates.find((x) => String(x.id) === b.dataset.affAgmt);
    if (!aff) return;
    openGenericDialog(`New Agreement — ${aff.full_name}`, `
      <form id="newAgmtForm">
        <div class="field"><label>Title *</label><input name="title" required value="Renewal Agreement — ${esc(aff.full_name)}" /></div>
        <div class="field"><label>Commission Rate (%) *</label><input name="commission_rate" type="number" step="0.1" min="0" max="50" value="${Number(aff.commission_rate)}" required /></div>
        <div class="field"><label>Duration Type</label>
          <select name="duration_type">
            ${['CONTINUOUS', 'AGREEMENT_BASED', 'ONE_TIME'].map((d) => `<option value="${d}" ${aff.commission_duration === d ? 'selected' : ''}>${d}</option>`).join('')}
          </select>
        </div>
        <div class="field"><label>Ends At (leave empty for open-ended)</label><input name="ends_at" type="date" /></div>
        <div class="field"><label>Payment Condition</label><input name="payment_condition" value="${esc(aff.payment_condition || 'Payable after Delivery OTP')}" /></div>
        <div class="field"><label>Terms Text</label><textarea name="terms_text" rows="2"></textarea></div>
        <button type="submit" class="btn btn-primary" style="width:100%">Create &amp; Activate Agreement</button>
      </form>
    `);
    document.querySelector('#newAgmtForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const f = e.target;
      const r = await api(`/api/admin/affiliates/${aff.id}/agreements`, {
        method: 'POST',
        body: {
          title: f.title.value.trim(),
          commission_rate: Number(f.commission_rate.value),
          duration_type: f.duration_type.value,
          ends_at: f.ends_at.value || null,
          payment_condition: f.payment_condition.value.trim(),
          terms_text: f.terms_text.value.trim(),
          supersede_active: true,
        },
      });
      document.querySelector('#genericDialog').close();
      toast(`Agreement ${r.agreement_number} created!`);
      renderAffiliatesAdmin(target, helpers);
    });
  }));

  target.querySelectorAll('[data-aff-report]').forEach((b) => b.addEventListener('click', async () => {
    const rep = await api(`/api/admin/affiliates/${b.dataset.affReport}/report`);
    openGenericDialog(`Financial Report — ${rep.affiliate.full_name}`, `
      <div class="kpi-grid" style="grid-template-columns:repeat(2,1fr)">
        <div class="kpi-card"><div class="kpi-label">Available</div><div class="kpi-value">${fmtMoney(rep.wallet?.available_balance)}</div></div>
        <div class="kpi-card"><div class="kpi-label">Total Earned</div><div class="kpi-value">${fmtMoney(rep.wallet?.total_earned)}</div></div>
        <div class="kpi-card"><div class="kpi-label">Total Paid</div><div class="kpi-value">${fmtMoney(rep.wallet?.total_paid)}</div></div>
        <div class="kpi-card"><div class="kpi-label">Reversed</div><div class="kpi-value">${fmtMoney(rep.wallet?.total_reversed)}</div></div>
      </div>
      <h4 style="margin:0.6rem 0 0.35rem">Referred Vendors (${rep.vendors.length})</h4>
      <div class="table-wrapper"><table>
        <thead><tr><th>Vendor</th><th>Orders</th><th>Sales</th><th>Commission</th></tr></thead>
        <tbody>
          ${rep.vendors.length ? rep.vendors.map((v) => `<tr><td>${esc(v.business_name || v.full_name)}</td><td>${v.settled_orders}</td><td>${fmtMoney(v.total_sales)}</td><td><strong>${fmtMoney(v.commission_earned)}</strong></td></tr>`).join('') : `<tr><td colspan="4">None yet</td></tr>`}
        </tbody>
      </table></div>
      <h4 style="margin:0.8rem 0 0.35rem">Agreements (${rep.agreements.length})</h4>
      <ul style="margin:0;padding-left:1.2rem;font-size:0.83rem">
        ${rep.agreements.map((ag) => `<li><span class="mono">${esc(ag.agreement_number)}</span> — ${Number(ag.commission_rate)}% (${esc(ag.duration_type)}) · ${esc(ag.status)}</li>`).join('')}
      </ul>
    `);
  }));
}

async function renderCustomerReferralsAdmin(target) {
  const { summary, referrals } = await api('/api/admin/customer-referrals');
  target.innerHTML = `
    <div class="kpi-grid">
      <div class="kpi-card"><div class="kpi-label">Referral Relationships</div><div class="kpi-value">${summary.total_relationships}</div></div>
      <div class="kpi-card"><div class="kpi-label">Total Commissions Earned</div><div class="kpi-value">${fmtMoney(summary.total_earned)}</div></div>
      <div class="kpi-card"><div class="kpi-label">Available Customer Balances</div><div class="kpi-value">${fmtMoney(summary.total_available)}</div></div>
      <div class="kpi-card"><div class="kpi-label">Total Paid Out</div><div class="kpi-value">${fmtMoney(summary.total_paid)}</div></div>
    </div>
    <div class="table-wrapper">
      <table>
        <caption>Customer-to-Customer Referrals (${referrals.length})</caption>
        <thead><tr><th>Referrer</th><th>Referred Customer</th><th>Code</th><th>Orders</th><th>Total Spend</th><th>Commission Earned</th><th>Linked</th></tr></thead>
        <tbody>
          ${referrals.length === 0 ? `<tr><td colspan="7" style="text-align:center;color:var(--text-muted)">No customer referrals recorded yet.</td></tr>` : referrals.map((r) => `
            <tr>
              <td><strong>${esc(r.referrer_name)}</strong><br><small>${esc(r.referrer_phone)}</small></td>
              <td><strong>${esc(r.referred_name)}</strong><br><small>${esc(r.referred_phone)}</small></td>
              <td class="mono">${esc(r.referral_code_used)}</td>
              <td>${r.settled_orders}</td>
              <td>${fmtMoney(r.total_spend)}</td>
              <td style="color:var(--primary);font-weight:800">${fmtMoney(r.commission_earned)}</td>
              <td>${new Date(r.linked_at).toLocaleDateString()}</td>
            </tr>
          `).join('')}
        </tbody>
      </table>
    </div>
  `;
}

async function renderCommissionSettingsAdmin(target, helpers) {
  const { toast } = helpers;
  const { settings: s } = await api('/api/admin/referrals/settings');

  target.innerHTML = `
    <div class="card">
      <div class="card-header">
        <h3>Centralized Commission Settings</h3>
        <span class="badge badge-info">Effective-date policy: future orders only</span>
      </div>
      <form id="commSettingsForm">
        <div class="form-grid">
          <div class="field">
            <label><input type="checkbox" name="customer_referral_enabled" ${s.customer_referral_enabled ? 'checked' : ''} /> Enable Customer Referral System</label>
          </div>
          <div class="field">
            <label><input type="checkbox" name="require_payment_verified" ${s.require_payment_verified ? 'checked' : ''} /> Require Verified Payment Before Commission</label>
          </div>
          <div class="field">
            <label for="csCustPct">Customer Referral Commission (%)</label>
            <input id="csCustPct" name="customer_commission_percent" type="number" step="0.1" min="0" max="50" value="${s.customer_commission_percent}" required />
          </div>
          <div class="field">
            <label for="csCustDur">Customer Commission Duration</label>
            <select id="csCustDur" name="customer_commission_duration">
              <option value="CONTINUOUS" ${s.customer_commission_duration === 'CONTINUOUS' ? 'selected' : ''}>CONTINUOUS (Every eligible purchase)</option>
              <option value="ONE_TIME" ${s.customer_commission_duration === 'ONE_TIME' ? 'selected' : ''}>ONE_TIME (First purchase only)</option>
            </select>
          </div>
          <div class="field">
            <label for="csCustMin">Customer Min Commission (ETB)</label>
            <input id="csCustMin" name="customer_min_commission" type="number" step="0.01" min="0" value="${s.customer_min_commission}" />
          </div>
          <div class="field">
            <label for="csCustMax">Customer Max Commission Cap (ETB, optional)</label>
            <input id="csCustMax" name="customer_max_commission" type="number" step="0.01" min="0" value="${s.customer_max_commission ?? ''}" placeholder="No limit" />
          </div>
          <div class="field">
            <label for="csMinOrder">Min Order Amount for Referral (ETB)</label>
            <input id="csMinOrder" name="customer_min_order_amount" type="number" step="0.01" min="0" value="${s.customer_min_order_amount}" />
          </div>
          <div class="field">
            <label for="csAffPct">Default Affiliate Commission (%)</label>
            <input id="csAffPct" name="affiliate_default_percent" type="number" step="0.1" min="0" max="50" value="${s.affiliate_default_percent}" required />
          </div>
          <div class="field">
            <label for="csAffDur">Default Affiliate Duration</label>
            <select id="csAffDur" name="affiliate_default_duration">
              <option value="CONTINUOUS" ${s.affiliate_default_duration === 'CONTINUOUS' ? 'selected' : ''}>CONTINUOUS</option>
              <option value="AGREEMENT_BASED" ${s.affiliate_default_duration === 'AGREEMENT_BASED' ? 'selected' : ''}>AGREEMENT_BASED</option>
              <option value="ONE_TIME" ${s.affiliate_default_duration === 'ONE_TIME' ? 'selected' : ''}>ONE_TIME</option>
            </select>
          </div>
          <div class="field">
            <label for="csMinW">Minimum Withdrawal (ETB)</label>
            <input id="csMinW" name="min_withdrawal_amount" type="number" step="0.01" min="0" value="${s.min_withdrawal_amount}" required />
          </div>
          <div class="field">
            <label for="csPayoutMode">Commission Payout Mode</label>
            <select id="csPayoutMode" name="payout_mode">
              <option value="ADMIN_APPROVED" ${s.payout_mode === 'ADMIN_APPROVED' ? 'selected' : ''}>Admin Approved</option>
              <option value="AUTOMATIC" ${s.payout_mode === 'AUTOMATIC' ? 'selected' : ''}>Automatic Disbursement</option>
            </select>
          </div>
        </div>

        <div class="calc-preview-box">
          <strong>📊 Live Commission Calculation Example (1,000 ETB Eligible Purchase)</strong>
          <div class="calc-preview-grid" id="calcPreviewGrid"></div>
        </div>

        <div style="margin-top:0.9rem">
          <button type="submit" class="btn btn-primary">Save Commission Settings</button>
          <span style="margin-inline-start:0.7rem;font-size:0.78rem;color:var(--text-muted)">Previous completed commission transactions are never modified.</span>
        </div>
      </form>
    </div>
  `;

  const syncPreview = () => {
    const affPct = Number(target.querySelector('#csAffPct').value || 0);
    const custPct = Number(target.querySelector('#csCustPct').value || 0);
    const base = 1000;
    const affAmt = (base * affPct) / 100;
    const custAmt = (base * custPct) / 100;
    target.querySelector('#calcPreviewGrid').innerHTML = `
      <div class="calc-item"><small>Affiliate Worker (${affPct}%)</small><strong>${fmtMoney(affAmt)}</strong></div>
      <div class="calc-item"><small>Referring Customer (${custPct}%)</small><strong>${fmtMoney(custAmt)}</strong></div>
      <div class="calc-item"><small>Total Referral (${(affPct + custPct).toFixed(1)}%)</small><strong>${fmtMoney(affAmt + custAmt)}</strong></div>
    `;
  };
  target.querySelector('#csAffPct').addEventListener('input', syncPreview);
  target.querySelector('#csCustPct').addEventListener('input', syncPreview);
  syncPreview();

  target.querySelector('#commSettingsForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = e.target;
    await api('/api/admin/referrals/settings', {
      method: 'PUT',
      body: {
        customer_referral_enabled: f.customer_referral_enabled.checked,
        require_payment_verified: f.require_payment_verified.checked,
        customer_commission_percent: Number(f.customer_commission_percent.value),
        customer_commission_duration: f.customer_commission_duration.value,
        customer_min_commission: Number(f.customer_min_commission.value || 0),
        customer_max_commission: f.customer_max_commission.value === '' ? null : Number(f.customer_max_commission.value),
        customer_min_order_amount: Number(f.customer_min_order_amount.value || 0),
        affiliate_default_percent: Number(f.affiliate_default_percent.value),
        affiliate_default_duration: f.affiliate_default_duration.value,
        min_withdrawal_amount: Number(f.min_withdrawal_amount.value),
        payout_mode: f.payout_mode.value,
      },
    });
    toast('Centralized commission settings updated!');
    renderCommissionSettingsAdmin(target, helpers);
  });
}

async function renderCommissionPayoutsAdmin(target, helpers) {
  const { toast } = helpers;
  const fType = target.dataset.commType || 'ALL';
  const fStatus = target.dataset.commStatus || 'ALL';
  const qs = new URLSearchParams();
  if (fType !== 'ALL') qs.set('recipient_type', fType);
  if (fStatus !== 'ALL') qs.set('status', fStatus);

  const [payoutRes, commRes] = await Promise.all([
    api('/api/admin/commission-payouts'),
    api(`/api/admin/commissions${qs.toString() ? `?${qs.toString()}` : ''}`),
  ]);

  target.innerHTML = `
    <div class="card">
      <div class="card-header">
        <h3>Withdrawal / Payout Requests (${payoutRes.payouts.length})</h3>
        <div class="flex-gap">
          <button type="button" class="btn btn-sm btn-outline" id="expPayoutCsv">Export CSV</button>
          <button type="button" class="btn btn-sm btn-outline" id="expPayoutXlsx">Export Excel</button>
        </div>
      </div>
      <div class="table-wrapper"><table>
        <thead><tr><th>Payout #</th><th>Recipient</th><th>Type</th><th>Amount</th><th>Account</th><th>Status</th><th>Action</th></tr></thead>
        <tbody>
          ${payoutRes.payouts.length === 0 ? `<tr><td colspan="7" style="text-align:center;color:var(--text-muted)">No payout requests yet.</td></tr>` : payoutRes.payouts.map((p) => `
            <tr>
              <td class="mono">${esc(p.payout_number)}</td>
              <td><strong>${esc(p.recipient_name)}</strong><br><small>${esc(p.recipient_phone)}</small></td>
              <td>${esc(p.recipient_type)}</td>
              <td><strong>${fmtMoney(p.amount)}</strong></td>
              <td>${esc(p.bank_short_code || 'telebirr')} ${esc(p.account_number || p.telebirr_phone || '')}</td>
              <td>${statusBadge(p.status)}${p.is_simulated ? ' <span class="badge badge-warn">SIM</span>' : ''}</td>
              <td>
                ${['PENDING', 'FAILED'].includes(p.status) ? `
                  <div class="flex-gap" style="gap:0.25rem">
                    <button type="button" class="btn btn-sm btn-primary" data-cp-act="${p.id}:APPROVE_PAY">Approve &amp; Pay</button>
                    <button type="button" class="btn btn-sm btn-danger" data-cp-act="${p.id}:REJECT">Reject</button>
                  </div>
                ` : `<small>${esc(p.admin_note || '—')}</small>`}
              </td>
            </tr>
          `).join('')}
        </tbody>
      </table></div>
    </div>

    <div class="card">
      <div class="card-header">
        <h3>Commission Transactions Ledger (${commRes.commissions.length})</h3>
        <div class="flex-gap">
          <select id="commFilterType" style="width:auto;padding:0.35rem 0.5rem;font-size:0.8rem">
            <option value="ALL" ${fType === 'ALL' ? 'selected' : ''}>All Types</option>
            <option value="AFFILIATE" ${fType === 'AFFILIATE' ? 'selected' : ''}>Affiliate</option>
            <option value="CUSTOMER_REFERRER" ${fType === 'CUSTOMER_REFERRER' ? 'selected' : ''}>Customer Referrer</option>
          </select>
          <select id="commFilterStatus" style="width:auto;padding:0.35rem 0.5rem;font-size:0.8rem">
            <option value="ALL" ${fStatus === 'ALL' ? 'selected' : ''}>All Statuses</option>
            <option value="PAYABLE" ${fStatus === 'PAYABLE' ? 'selected' : ''}>PAYABLE</option>
            <option value="PAID" ${fStatus === 'PAID' ? 'selected' : ''}>PAID</option>
            <option value="REVERSED" ${fStatus === 'REVERSED' ? 'selected' : ''}>REVERSED</option>
          </select>
          <button type="button" class="btn btn-sm btn-outline" id="expCommCsv">CSV</button>
          <button type="button" class="btn btn-sm btn-outline" id="expCommXlsx">Excel</button>
        </div>
      </div>
      <div class="table-wrapper"><table>
        <thead><tr><th>Order</th><th>Recipient</th><th>Type</th><th>Base</th><th>Rate</th><th>Commission</th><th>Duration</th><th>Status</th><th>Date</th></tr></thead>
        <tbody>
          ${commRes.commissions.length === 0 ? `<tr><td colspan="9" style="text-align:center;color:var(--text-muted)">No commission transactions generated yet.</td></tr>` : commRes.commissions.map((c) => `
            <tr>
              <td class="mono">${esc(c.order_number)}</td>
              <td><strong>${esc(c.recipient_name)}</strong><br><small>${esc(c.recipient_phone)}</small></td>
              <td>${esc(c.recipient_type)}</td>
              <td>${fmtMoney(c.base_amount)}</td>
              <td>${Number(c.rate_percent)}%</td>
              <td style="font-weight:800;color:${c.status === 'REVERSED' ? 'var(--danger)' : 'var(--primary)'}">${fmtMoney(c.commission_amount)}</td>
              <td>${esc(c.duration_type)}</td>
              <td>${statusBadge(c.status)}${c.reversed_reason ? `<br><small>${esc(c.reversed_reason)}</small>` : ''}</td>
              <td>${new Date(c.created_at).toLocaleString()}</td>
            </tr>
          `).join('')}
        </tbody>
      </table></div>
    </div>
  `;

  target.querySelector('#expPayoutCsv')?.addEventListener('click', () => downloadFile('/api/admin/commission-payouts/export?format=csv', 'commission-payouts.csv'));
  target.querySelector('#expPayoutXlsx')?.addEventListener('click', () => downloadFile('/api/admin/commission-payouts/export?format=xlsx', 'commission-payouts.xlsx'));
  target.querySelector('#expCommCsv')?.addEventListener('click', () => downloadFile('/api/admin/commissions/export?format=csv', 'commission-transactions.csv'));
  target.querySelector('#expCommXlsx')?.addEventListener('click', () => downloadFile('/api/admin/commissions/export?format=xlsx', 'commission-transactions.xlsx'));
  target.querySelector('#commFilterType')?.addEventListener('change', (e) => {
    target.dataset.commType = e.target.value;
    renderCommissionPayoutsAdmin(target, helpers);
  });
  target.querySelector('#commFilterStatus')?.addEventListener('change', (e) => {
    target.dataset.commStatus = e.target.value;
    renderCommissionPayoutsAdmin(target, helpers);
  });

  target.querySelectorAll('[data-cp-act]').forEach((b) => b.addEventListener('click', async () => {
    const [id, action] = b.dataset.cpAct.split(':');
    try {
      await api(`/api/admin/commission-payouts/${id}/action`, { method: 'POST', body: { action } });
      toast(`Payout ${action === 'APPROVE_PAY' ? 'processed' : 'rejected'}!`);
      renderCommissionPayoutsAdmin(target, helpers);
    } catch (err) { toast(err.message, 'error'); }
  }));
}
