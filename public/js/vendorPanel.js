import { api } from './api.js?v=10';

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

export async function renderVendorPanel(root, state, helpers) {
  const { toast } = helpers;
  if (!state.user || !['vendor', 'admin'].includes(state.user.role)) {
    root.innerHTML = `<div class="card empty-state">
      <h2>Vendor / Merchant Dashboard</h2>
      <p>Sign in with a Vendor account to upload products (auto-compressed WebP &lt;150 KB), track filled groups, verify payout bank accounts via ArifPay, and view earnings.</p>
      <button type="button" class="btn btn-primary" id="vendorSignInPrompt">Sign In as Vendor</button>
    </div>`;
    root.querySelector('#vendorSignInPrompt')?.addEventListener('click', () => helpers.openAuthDialog('login'));
    return;
  }

  const [dash, prodRes, ordRes, payRes, catsRes] = await Promise.all([
    api('/api/vendor/dashboard'),
    api('/api/vendor/products'),
    api('/api/vendor/orders'),
    api('/api/vendor/payouts'),
    api('/api/categories'),
  ]);

  const s = dash.stats;
  const banks = state.publicConfig?.banks || [];

  root.innerHTML = `
    <div class="row-between" style="margin-block-end:0.8rem">
      <div>
        <h2 style="margin:0">Vendor Portal — ${esc(state.user.business_name || state.user.full_name)}</h2>
        <span style="font-size:0.82rem;color:var(--text-muted)">Status: ${esc(state.user.vendor_status || 'active')}</span>
      </div>
      <button type="button" class="btn btn-primary" id="toggleNewProdBtn">+ Upload New Product</button>
    </div>

    <div class="kpi-grid">
      <div class="kpi-card"><div class="kpi-label">Total Products</div><div class="kpi-value">${s.total_products}</div><div class="kpi-sub">${s.approved_products} approved · ${s.pending_products} pending</div></div>
      <div class="kpi-card"><div class="kpi-label">Ready to Dispatch</div><div class="kpi-value">${s.ready_to_dispatch}</div></div>
      <div class="kpi-card"><div class="kpi-label">Pending in Escrow</div><div class="kpi-value">${fmtMoney(s.escrow_pending_amount)}</div></div>
      <div class="kpi-card"><div class="kpi-label">Total Net Earnings</div><div class="kpi-value">${fmtMoney(s.total_earned_net)}</div><div class="kpi-sub">Commission: ${fmtMoney(s.total_commission_paid)}</div></div>
    </div>

    <div class="card hidden" id="newProductCard">
      <div class="card-header"><h3>Upload Product (Requires Admin Approval)</h3></div>
      <form id="newProductForm">
        <div class="form-grid">
          <div class="field">
            <label for="vpCat">Category *</label>
            <select id="vpCat" name="category_id" required>
              ${catsRes.categories.map((c) => `<option value="${c.id}" data-expiry="${c.requires_expiry}" data-warranty="${c.requires_warranty}">${esc(c.icon)} ${esc(c.name_en)} (${esc(c.name_am)})</option>`).join('')}
            </select>
          </div>
          <div class="field">
            <label for="vpTitleEn">Product Name (English) *</label>
            <input id="vpTitleEn" name="title_en" type="text" required />
          </div>
          <div class="field">
            <label for="vpTitleAm">የምርት ስም (Amharic) *</label>
            <input id="vpTitleAm" name="title_am" type="text" required />
          </div>
          <div class="field">
            <label for="vpStock">Stock Quantity *</label>
            <input id="vpStock" name="stock_qty" type="number" min="1" value="50" required />
          </div>
          <div class="field">
            <label for="vpReg">Regular Price (ETB) *</label>
            <input id="vpReg" name="regular_price" type="number" step="0.01" min="1" required />
          </div>
          <div class="field">
            <label for="vpGrp">Group Wholesale Price (ETB) *</label>
            <input id="vpGrp" name="group_price" type="number" step="0.01" min="1" required />
          </div>
          <div class="field">
            <label for="vpSize">Required Group Size *</label>
            <input id="vpSize" name="target_group_size" type="number" min="2" max="50" value="5" required />
          </div>
          <div class="field">
            <label for="vpHrs">Group Countdown (Hours) *</label>
            <input id="vpHrs" name="group_duration_hours" type="number" min="1" max="168" value="24" required />
          </div>
          <div class="field" id="vpExpiryWrap">
            <label for="vpExpiry">Expiry Date (Food/Groceries) *</label>
            <input id="vpExpiry" name="expiry_date" type="date" />
          </div>
          <div class="field hidden" id="vpWarrantyWrap">
            <label for="vpWarranty">Warranty Period (Months) *</label>
            <input id="vpWarranty" name="warranty_months" type="number" min="1" max="60" placeholder="12" />
          </div>
          <div class="field">
            <label for="vpImg">Product Image (auto-compressed WebP &lt;150KB)</label>
            <input id="vpImg" name="image" type="file" accept="image/*" />
          </div>
        </div>
        <div class="field">
          <label for="vpDesc">Description</label>
          <textarea id="vpDesc" name="description_en" placeholder="Product details, specs, delivery notes…"></textarea>
        </div>
        <button type="submit" class="btn btn-primary">Submit for Admin Approval</button>
      </form>
    </div>

    <div class="card">
      <div class="card-header"><h3>My Products (${prodRes.products.length})</h3></div>
      <div tabindex="0" role="region" aria-label="Vendor products" class="table-wrapper">
        <table>
          <thead><tr><th>Product</th><th>Category</th><th>Regular / Group</th><th>Stock</th><th>Status</th></tr></thead>
          <tbody>
            ${prodRes.products.map((p) => `
              <tr>
                <th data-label="Product">${esc(p.title_en)}<div style="font-size:0.74rem;color:var(--text-muted)">${esc(p.title_am)}</div></th>
                <td data-label="Category">${esc(p.category_name_en)}</td>
                <td data-label="Price">${fmtMoney(p.regular_price)} / <strong>${fmtMoney(p.group_price)}</strong></td>
                <td data-label="Stock">${p.stock_qty}</td>
                <td data-label="Status"><span class="badge ${p.approval_status === 'APPROVED' ? 'badge-ok' : p.approval_status === 'REJECTED' ? 'badge-danger' : 'badge-warn'}">${esc(p.approval_status)}</span></td>
              </tr>
            `).join('')}
          </tbody>
        </table>
      </div>
    </div>

    <div class="card">
      <div class="card-header"><h3>Dispatchable & Group Orders (${ordRes.orders.length})</h3></div>
      <div tabindex="0" role="region" aria-label="Vendor orders" class="table-wrapper">
        <table>
          <thead><tr><th>Order / Group</th><th>Product</th><th>Net Payout</th><th>Zone</th><th>Status</th></tr></thead>
          <tbody>
            ${ordRes.orders.length === 0 ? `<tr><td colspan="5" style="text-align:center;padding:1.25rem">No orders yet.</td></tr>` : ordRes.orders.map((o) => `
              <tr>
                <th data-label="Order">${esc(o.order_number)}<div class="mono">${esc(o.group_code)} (${o.paid_count}/${o.target_size})</div></th>
                <td data-label="Product">${esc(o.title_en)}</td>
                <td data-label="Net">${fmtMoney(o.vendor_payout_amount)}</td>
                <td data-label="Zone">${esc(o.delivery_zone)}</td>
                <td data-label="Status"><span class="badge badge-info">${esc(o.status)}</span></td>
              </tr>
            `).join('')}
          </tbody>
        </table>
      </div>
    </div>

    <div class="card">
      <div class="card-header"><h3>Payout Bank Account & ArifPay Verification</h3></div>
      <form id="vendorBankForm">
        <div class="form-grid">
          <div class="field">
            <label for="vbCode">Bank Short Code</label>
            <select id="vbCode" name="bank_short_code">
              <option value="">Select bank…</option>
              ${banks.map((b) => `<option value="${esc(b.code)}" ${state.user.bank_short_code === b.code ? 'selected' : ''}>${esc(b.code)} — ${esc(b.name)}</option>`).join('')}
            </select>
          </div>
          <div class="field">
            <label for="vbAcct">Bank Account Number</label>
            <input id="vbAcct" name="bank_account_number" type="text" value="${esc(state.user.bank_account_number || '')}" />
          </div>
          <div class="field">
            <label for="vbName">Account Holder Name</label>
            <input id="vbName" name="bank_account_name" type="text" value="${esc(state.user.bank_account_name || '')}" />
          </div>
          <div class="field">
            <label for="vbTelebirr">telebirr Phone</label>
            <input id="vbTelebirr" name="telebirr_phone" type="tel" value="${esc(state.user.telebirr_phone || state.user.phone || '')}" />
          </div>
        </div>
        <div class="flex-gap">
          <button type="submit" class="btn btn-primary">Save Payout Account</button>
          <button type="button" class="btn btn-outline" id="verifyBankBtn">Verify Account via ArifPay API</button>
        </div>
        <div id="bankVerifyOut" style="margin-top:0.65rem"></div>
      </form>
    </div>

    <div class="card">
      <div class="card-header"><h3>Payout History (${payRes.payouts.length})</h3></div>
      <div tabindex="0" role="region" aria-label="Vendor payouts" class="table-wrapper">
        <table>
          <thead><tr><th>Order</th><th>Gross</th><th>Commission</th><th>Net Payout</th><th>Status</th></tr></thead>
          <tbody>
            ${payRes.payouts.length === 0 ? `<tr><td colspan="5" style="text-align:center;padding:1.25rem">No payouts yet.</td></tr>` : payRes.payouts.map((p) => `
              <tr>
                <th data-label="Order">${esc(p.order_number)}</th>
                <td data-label="Gross">${fmtMoney(p.gross_amount)}</td>
                <td data-label="Comm">${fmtMoney(p.commission_amount)}</td>
                <td data-label="Net"><strong>${fmtMoney(p.net_amount)}</strong></td>
                <td data-label="Status"><span class="badge ${p.arifpay_status === 'DISBURSED' ? 'badge-ok' : 'badge-warn'}">${esc(p.arifpay_status)}</span>${p.is_simulated ? ' <span class="badge badge-info">SIM</span>' : ''}</td>
              </tr>
            `).join('')}
          </tbody>
        </table>
      </div>
    </div>
  `;

  root.querySelector('#toggleNewProdBtn').addEventListener('click', () => {
    root.querySelector('#newProductCard').classList.toggle('hidden');
  });

  const catSel = root.querySelector('#vpCat');
  const syncCategoryFields = () => {
    const opt = catSel.selectedOptions[0];
    root.querySelector('#vpExpiryWrap').classList.toggle('hidden', opt?.dataset.expiry !== '1');
    root.querySelector('#vpWarrantyWrap').classList.toggle('hidden', opt?.dataset.warranty !== '1');
  };
  catSel.addEventListener('change', syncCategoryFields);
  syncCategoryFields();

  root.querySelector('#newProductForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    try {
      const res = await api('/api/vendor/products', { method: 'POST', body: fd, isFormData: true });
      const kb = res.image_size_bytes ? ` (WebP: ${(res.image_size_bytes / 1024).toFixed(1)} KB)` : '';
      toast(`Product submitted for Admin approval!${kb}`);
      renderVendorPanel(root, state, helpers);
    } catch (err) {
      toast(err.message, 'error');
    }
  });

  root.querySelector('#vendorBankForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = e.target;
    try {
      const res = await api('/api/auth/profile', {
        method: 'PUT',
        body: {
          bank_short_code: f.bank_short_code.value,
          bank_account_number: f.bank_account_number.value,
          bank_account_name: f.bank_account_name.value,
          telebirr_phone: f.telebirr_phone.value,
        },
      });
      state.user = res.user;
      toast('Payout bank details saved.');
    } catch (err) {
      toast(err.message, 'error');
    }
  });

  root.querySelector('#verifyBankBtn').addEventListener('click', async () => {
    const out = root.querySelector('#bankVerifyOut');
    const code = root.querySelector('#vbCode').value;
    const acct = root.querySelector('#vbAcct').value;
    out.innerHTML = `<div class="gateway-banner sim">Querying ArifPay Account Inquiry…</div>`;
    try {
      const res = await api('/api/vendor/verify-bank', { method: 'POST', body: { bank_short_code: code, account_number: acct } });
      out.innerHTML = `<pre class="json-box">${esc(JSON.stringify(res.envelope || res, null, 2))}</pre>`;
    } catch (err) {
      out.innerHTML = `<div class="gateway-banner warn">${esc(err.message)}</div>`;
    }
  });
}
