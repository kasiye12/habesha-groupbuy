import { api } from './api.js?v=14';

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

function statusBadge(st) {
  const s = String(st || '');
  if (['ACTIVE', 'PAID', 'PAYABLE', 'active', 'APPROVED'].includes(s)) return `<span class="badge badge-ok">${esc(s)}</span>`;
  if (['PENDING', 'OPEN', 'SUPERSEDED'].includes(s)) return `<span class="badge badge-warn">${esc(s)}</span>`;
  if (['SUSPENDED', 'TERMINATED', 'REVERSED', 'REJECTED', 'FAILED', 'suspended'].includes(s)) return `<span class="badge badge-danger">${esc(s)}</span>`;
  return `<span class="badge badge-muted">${esc(s)}</span>`;
}

export async function renderAffiliatePanel(root, state, helpers) {
  const { toast } = helpers;
  if (!state.user || !['affiliate', 'admin'].includes(state.user.role)) {
    root.innerHTML = `<div class="card empty-state">
      <h2>🤝 Affiliate Worker Center</h2>
      <p style="max-width:520px;margin:0 auto 1rem">Recruit vendors to Hibret Gebeya under an official company agreement and earn <strong>continuous commissions</strong> on every OTP-verified sale your referred vendors complete.</p>
      <div class="flex-gap" style="justify-content:center">
        <button type="button" class="btn btn-primary" id="affSignInPrompt">Sign In as Affiliate</button>
        <button type="button" class="btn btn-outline" id="affRegisterPrompt">Apply as Affiliate Worker</button>
      </div>
    </div>`;
    root.querySelector('#affSignInPrompt')?.addEventListener('click', () => helpers.openAuthDialog('login'));
    root.querySelector('#affRegisterPrompt')?.addEventListener('click', () => helpers.openAuthDialog('register', { defaultRole: 'affiliate' }));
    return;
  }

  const subTab = state.affTab || 'vendors';
  const dash = await api('/api/affiliate/dashboard');
  if (!dash.affiliate) {
    root.innerHTML = `<div class="card empty-state">
      <h2>🤝 Affiliate Worker Center</h2>
      <p>${esc(dash.message || 'No affiliate worker profile is linked to this account. Manage all affiliates in the Admin panel.')}</p>
      ${state.user.role === 'admin' ? `<button type="button" class="btn btn-primary" id="goAdminAffBtn">Open Admin → Affiliates</button>` : ''}
    </div>`;
    root.querySelector('#goAdminAffBtn')?.addEventListener('click', () => {
      state.view = 'admin';
      state.adminTab = 'affiliates';
      helpers.renderApp?.();
    });
    return;
  }

  const a = dash.affiliate;
  const w = dash.wallet;
  const s = dash.stats;
  const ag = dash.active_agreement;
  const banks = state.publicConfig?.banks || [];

  root.innerHTML = `
    <div class="row-between" style="margin-block-end:0.85rem">
      <div>
        <h2 style="margin:0">🤝 Affiliate Worker Center</h2>
        <div style="font-size:0.83rem;color:var(--text-muted)">
          Referral Code: <span class="mono" style="font-weight:800;color:var(--primary)">${esc(a.referral_code)}</span>
          · Rate: <strong>${Number(ag?.commission_rate ?? a.commission_rate)}%</strong>
          (${esc(ag?.duration_type || a.commission_duration)})
        </div>
      </div>
      ${statusBadge(a.status)}
    </div>

    ${a.status !== 'ACTIVE' ? `
      <div class="gateway-banner warn" style="margin-block-end:0.9rem">
        <span>⚠️ Your affiliate account is currently <strong>${esc(a.status)}</strong>. ${a.status === 'PENDING' ? 'Once Admin approves your agreement, your vendor referral link will earn commissions.' : 'Contact Admin for details.'}</span>
      </div>
    ` : ''}

    <div class="card ref-link-card">
      <div class="card-header" style="margin-block-end:0.5rem">
        <h3>🔗 Vendor Registration Referral Link</h3>
        <span class="badge badge-ok">Continuous Vendor Tracking</span>
      </div>
      <p style="margin:0 0 0.65rem;font-size:0.84rem;color:var(--text-muted)">
        Share this link with wholesalers &amp; merchants. Every vendor who registers through it is automatically linked to your account and earns you commission on every eligible OTP-confirmed sale during your agreement period.
      </p>
      <div class="field" style="margin-block-end:0.55rem">
        <label for="affWebLink">Web Vendor Registration Link</label>
        <div class="flex-gap">
          <input id="affWebLink" type="text" readonly value="${esc(dash.links.web_url)}" style="flex:1" />
          <button type="button" class="btn btn-primary btn-sm" id="affCopyWebBtn">Copy</button>
          <a class="btn btn-accent btn-sm" target="_blank" rel="noopener noreferrer" href="https://wa.me/?text=${encodeURIComponent(`Register as a vendor on Hibret Gebeya using my affiliate link: ${dash.links.web_url}`)}">WhatsApp</a>
        </div>
      </div>
      ${dash.links.telegram_url ? `
        <div class="field" style="margin-block-end:0">
          <label for="affTgLink">Telegram Mini-App Vendor Link</label>
          <div class="flex-gap">
            <input id="affTgLink" type="text" readonly value="${esc(dash.links.telegram_url)}" style="flex:1" />
            <button type="button" class="btn btn-outline btn-sm" id="affCopyTgBtn">Copy</button>
            <a class="btn btn-outline btn-sm" target="_blank" rel="noopener noreferrer" href="https://t.me/share/url?url=${encodeURIComponent(dash.links.telegram_url)}&text=${encodeURIComponent('Become a verified vendor on Habret Gebeya!')}">Telegram</a>
          </div>
        </div>
      ` : ''}
    </div>

    <div class="kpi-grid">
      <div class="kpi-card"><div class="kpi-label">Referred Vendors</div><div class="kpi-value">${s.referred_vendors}</div><div class="kpi-sub">${s.active_vendors} active/approved</div></div>
      <div class="kpi-card"><div class="kpi-label">Vendor Sales (Settled)</div><div class="kpi-value">${fmtMoney(s.total_vendor_sales)}</div><div class="kpi-sub">${s.total_vendor_orders} OTP-verified orders</div></div>
      <div class="kpi-card"><div class="kpi-label">Available Balance</div><div class="kpi-value" style="color:var(--primary)">${fmtMoney(w.available_balance)}</div><div class="kpi-sub">Reserved: ${fmtMoney(w.reserved_for_payout)}</div></div>
      <div class="kpi-card"><div class="kpi-label">Total Earned</div><div class="kpi-value">${fmtMoney(w.total_earned)}</div><div class="kpi-sub">Reversed: ${fmtMoney(w.total_reversed)}</div></div>
      <div class="kpi-card"><div class="kpi-label">Total Paid Out</div><div class="kpi-value">${fmtMoney(w.total_paid)}</div><div class="kpi-sub">Min withdrawal: ${fmtMoney(dash.settings.min_withdrawal_amount)}</div></div>
    </div>

    ${ag ? `
      <div class="card">
        <div class="card-header" style="margin-block-end:0.4rem">
          <h3>📄 Active Agreement — <span class="mono">${esc(ag.agreement_number)}</span></h3>
          ${statusBadge(ag.status)}
        </div>
        <div class="flex-gap" style="font-size:0.84rem;color:var(--text-muted)">
          <span><strong>${esc(ag.title)}</strong></span>
          <span>· Rate: <strong style="color:var(--primary)">${Number(ag.commission_rate)}%</strong></span>
          <span>· Duration: <strong>${esc(ag.duration_type)}</strong></span>
          <span>· Valid: ${new Date(ag.starts_at).toLocaleDateString()} – ${ag.ends_at ? new Date(ag.ends_at).toLocaleDateString() : 'Open-ended'}</span>
        </div>
        <div style="font-size:0.8rem;color:var(--text-muted);margin-top:0.3rem">${esc(ag.payment_condition)}</div>
      </div>
    ` : ''}

    <div class="subtabs" role="tablist">
      <button type="button" class="subtab" data-afftab="vendors" aria-selected="${subTab === 'vendors'}">Referred Vendors (${s.referred_vendors})</button>
      <button type="button" class="subtab" data-afftab="commissions" aria-selected="${subTab === 'commissions'}">Commission History</button>
      <button type="button" class="subtab" data-afftab="payouts" aria-selected="${subTab === 'payouts'}">Withdrawals &amp; Payout Account</button>
    </div>
    <div id="affTabBody"></div>
  `;

  root.querySelector('#affCopyWebBtn')?.addEventListener('click', async () => {
    await navigator.clipboard?.writeText(dash.links.web_url).catch(() => {});
    toast('Vendor registration referral link copied!');
  });
  root.querySelector('#affCopyTgBtn')?.addEventListener('click', async () => {
    await navigator.clipboard?.writeText(dash.links.telegram_url).catch(() => {});
    toast('Telegram affiliate link copied!');
  });
  root.querySelectorAll('[data-afftab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.affTab = btn.dataset.afftab;
      renderAffiliatePanel(root, state, helpers);
    });
  });

  const body = root.querySelector('#affTabBody');
  if (subTab === 'vendors') {
    const { vendors } = await api('/api/affiliate/vendors');
    body.innerHTML = `<div class="card">
      <div class="card-header"><h3>Referred Vendors</h3></div>
      ${vendors.length === 0 ? `<div class="empty-state"><p>No vendors registered through your referral link yet. Share your link above to recruit vendors!</p></div>` : `
        <div class="table-wrapper"><table>
          <thead><tr><th>Vendor</th><th>Zone</th><th>Status</th><th>Products</th><th>Settled Orders</th><th>Vendor Sales</th><th>Commission Earned</th></tr></thead>
          <tbody>
            ${vendors.map((v) => `<tr>
              <td><strong>${esc(v.business_name || v.full_name)}</strong><br><small style="color:var(--text-muted)">Joined ${new Date(v.linked_at).toLocaleDateString()}</small></td>
              <td>${esc(v.zone)}</td>
              <td>${statusBadge(v.vendor_status)} ${statusBadge(v.referral_status)}</td>
              <td>${v.approved_products}/${v.product_count}</td>
              <td>${v.settled_orders}</td>
              <td>${fmtMoney(v.total_sales)}</td>
              <td style="color:var(--primary);font-weight:800">${fmtMoney(v.commission_earned)}</td>
            </tr>`).join('')}
          </tbody>
        </table></div>
      `}
    </div>`;
  } else if (subTab === 'commissions') {
    const { commissions } = await api('/api/affiliate/commissions');
    body.innerHTML = `<div class="card">
      <div class="card-header"><h3>Commission Transaction History</h3></div>
      ${commissions.length === 0 ? `<div class="empty-state"><p>No commissions earned yet. Commissions appear automatically after Delivery OTP confirmation.</p></div>` : `
        <div class="table-wrapper"><table>
          <thead><tr><th>Order</th><th>Vendor</th><th>Base Amount</th><th>Rate</th><th>Commission</th><th>Duration</th><th>Status</th><th>Date</th></tr></thead>
          <tbody>
            ${commissions.map((c) => `<tr>
              <td class="mono">${esc(c.order_number)}${c.is_simulated ? ' <span class="badge badge-warn">SIM</span>' : ''}</td>
              <td>${esc(c.vendor_name || c.vendor_owner || '—')}</td>
              <td>${fmtMoney(c.base_amount)}</td>
              <td>${Number(c.rate_percent)}%</td>
              <td style="font-weight:800;color:${c.status === 'REVERSED' ? 'var(--danger)' : 'var(--primary)'}">${fmtMoney(c.commission_amount)}</td>
              <td>${esc(c.duration_type)}</td>
              <td>${statusBadge(c.status)}${c.reversed_reason ? `<br><small>${esc(c.reversed_reason)}</small>` : ''}</td>
              <td>${new Date(c.created_at).toLocaleString()}</td>
            </tr>`).join('')}
          </tbody>
        </table></div>
      `}
    </div>`;
  } else {
    const { payouts } = await api('/api/affiliate/payouts');
    body.innerHTML = `
      <div class="card">
        <div class="card-header"><h3>Request Commission Withdrawal</h3><span class="badge badge-info">Mode: ${esc(dash.settings.payout_mode)}</span></div>
        <form id="affWithdrawForm">
          <div class="form-grid">
            <div class="field">
              <label for="awAmt">Withdrawal Amount (ETB) * — Max ${fmtMoney(w.available_balance)}</label>
              <input id="awAmt" name="amount" type="number" step="0.01" min="${dash.settings.min_withdrawal_amount}" max="${Math.max(dash.settings.min_withdrawal_amount, w.available_balance)}" required />
            </div>
            <div class="field">
              <label for="awPhone">telebirr Phone</label>
              <input id="awPhone" name="telebirr_phone" type="tel" value="${esc(a.telebirr_phone || state.user.phone || '')}" />
            </div>
            <div class="field">
              <label for="awBank">Bank Code (optional)</label>
              <select id="awBank" name="bank_short_code">
                <option value="">-- telebirr only --</option>
                ${banks.map((b) => `<option value="${esc(b.shortCode)}" ${a.bank_short_code === b.shortCode ? 'selected' : ''}>${esc(b.name)} (${esc(b.shortCode)})</option>`).join('')}
              </select>
            </div>
            <div class="field">
              <label for="awAcct">Bank Account Number (optional)</label>
              <input id="awAcct" name="account_number" type="text" value="${esc(a.bank_account_number || '')}" />
            </div>
          </div>
          <button type="submit" class="btn btn-primary" ${w.available_balance < dash.settings.min_withdrawal_amount || a.status !== 'ACTIVE' ? 'disabled' : ''}>Submit Withdrawal Request</button>
          ${w.available_balance < dash.settings.min_withdrawal_amount ? `<span style="margin-inline-start:0.6rem;font-size:0.8rem;color:var(--text-muted)">Minimum withdrawal is ${fmtMoney(dash.settings.min_withdrawal_amount)}.</span>` : ''}
        </form>
      </div>

      <div class="card">
        <div class="card-header"><h3>Saved Payout Account</h3></div>
        <form id="affPayoutAcctForm">
          <div class="form-grid">
            <div class="field">
              <label for="apaPhone">telebirr Phone</label>
              <input id="apaPhone" name="telebirr_phone" type="tel" value="${esc(a.telebirr_phone || state.user.phone || '')}" />
            </div>
            <div class="field">
              <label for="apaBank">Bank</label>
              <select id="apaBank" name="bank_short_code">
                <option value="">-- telebirr only --</option>
                ${banks.map((b) => `<option value="${esc(b.shortCode)}" ${a.bank_short_code === b.shortCode ? 'selected' : ''}>${esc(b.name)} (${esc(b.shortCode)})</option>`).join('')}
              </select>
            </div>
            <div class="field">
              <label for="apaAcct">Account Number</label>
              <input id="apaAcct" name="bank_account_number" type="text" value="${esc(a.bank_account_number || '')}" />
            </div>
            <div class="field">
              <label for="apaName">Account Holder Name</label>
              <input id="apaName" name="bank_account_name" type="text" value="${esc(a.bank_account_name || state.user.full_name || '')}" />
            </div>
          </div>
          <button type="submit" class="btn btn-outline">Save Payout Account</button>
        </form>
      </div>

      <div class="card">
        <div class="card-header"><h3>Withdrawal History</h3></div>
        ${payouts.length === 0 ? `<div class="empty-state"><p>No withdrawal requests yet.</p></div>` : `
          <div class="table-wrapper"><table>
            <thead><tr><th>Payout #</th><th>Amount</th><th>Destination</th><th>Mode</th><th>Status</th><th>Requested</th><th>Note</th></tr></thead>
            <tbody>
              ${payouts.map((p) => `<tr>
                <td class="mono">${esc(p.payout_number)}</td>
                <td><strong>${fmtMoney(p.amount)}</strong></td>
                <td>${esc(p.bank_short_code || 'telebirr')} ${esc(p.account_number || p.telebirr_phone || '')}</td>
                <td>${esc(p.payout_mode)}</td>
                <td>${statusBadge(p.status)}${p.is_simulated ? ' <span class="badge badge-warn">SIM</span>' : ''}</td>
                <td>${new Date(p.requested_at).toLocaleString()}</td>
                <td>${esc(p.admin_note || '—')}</td>
              </tr>`).join('')}
            </tbody>
          </table></div>
        `}
      </div>
    `;

    body.querySelector('#affPayoutAcctForm')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const f = e.target;
      try {
        await api('/api/affiliate/payout-account', {
          method: 'PUT',
          body: {
            telebirr_phone: f.telebirr_phone.value.trim() || null,
            bank_short_code: f.bank_short_code.value || null,
            bank_account_number: f.bank_account_number.value.trim() || null,
            bank_account_name: f.bank_account_name.value.trim() || null,
          },
        });
        toast('Payout account saved!');
        renderAffiliatePanel(root, state, helpers);
      } catch (err) { toast(err.message, 'error'); }
    });

    body.querySelector('#affWithdrawForm')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const f = e.target;
      try {
        await api('/api/affiliate/withdraw', {
          method: 'POST',
          body: {
            amount: Number(f.amount.value),
            telebirr_phone: f.telebirr_phone.value.trim(),
            bank_short_code: f.bank_short_code.value || null,
            account_number: f.account_number.value.trim() || null,
          },
        });
        toast('Withdrawal request submitted!');
        renderAffiliatePanel(root, state, helpers);
      } catch (err) { toast(err.message, 'error'); }
    });
  }
}
