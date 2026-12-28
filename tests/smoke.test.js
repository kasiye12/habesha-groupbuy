const assert = require('assert');
const { pool } = require('../src/db/pool');
const { markOrderPaidIntoEscrow, runExpirySweep } = require('../src/services/escrowService');

const BASE = 'http://localhost:3080';

async function req(path, { method = 'GET', token = null, body = null } = {}) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body) headers['Content-Type'] = 'application/json';
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
  });
  const ct = res.headers.get('content-type') || '';
  const data = ct.includes('application/json') ? await res.json() : await res.arrayBuffer();
  return { status: res.status, headers: res.headers, data };
}

async function run() {
  console.log('1) Checking health & confirming NO hardcoded ArifPay API key...');
  const health = await req('/api/health');
  assert.strictEqual(health.status, 200);
  const pubCfg = await req('/api/config/public');
  assert.strictEqual(pubCfg.status, 200);
  assert.strictEqual(pubCfg.data.arifpay_configured, false, 'Expected NO hardcoded ArifPay API key on fresh install!');
  console.log('   OK: fresh install has no hardcoded API key.');

  console.log('2) Logging in as Admin, Vendor, Rider, and Buyers...');
  const adminLogin = await req('/api/auth/login', {
    method: 'POST', body: { identifier: 'admin@habeshagroupbuy.et', password: 'Admin@2026' },
  });
  assert.strictEqual(adminLogin.status, 200);
  const adminToken = adminLogin.data.token;

  const buyer1 = await req('/api/auth/login', {
    method: 'POST', body: { identifier: '+251911000005', password: 'Buyer@2026' },
  });
  const buyer2 = await req('/api/auth/login', {
    method: 'POST', body: { identifier: '+251911000006', password: 'Buyer@2026' },
  });
  const rider = await req('/api/auth/login', {
    method: 'POST', body: { identifier: '+251911000004', password: 'Rider@2026' },
  });
  assert.strictEqual(buyer1.status, 200);
  assert.strictEqual(buyer2.status, 200);
  assert.strictEqual(rider.status, 200);
  console.log('   OK: all role logins passed.');

  console.log('3) Testing Admin Settings encrypted ArifPay API key storage (AES-256-GCM)...');
  const testFakeKey = 'test-enc-probe-key-987654';
  const saved = await req('/api/admin/settings', {
    method: 'PUT',
    token: adminToken,
    body: { arifpay_api_key: testFakeKey, arifpay_mode: 'sandbox', simulator_enabled: true },
  });
  assert.strictEqual(saved.status, 200);
  assert.strictEqual(saved.data.has_arifpay_api_key, true);
  assert.strictEqual(saved.data.arifpay_api_key_masked, '••••••••7654');
  assert(!JSON.stringify(saved.data).includes(testFakeKey), 'Raw API key must never leak in GET/PUT response!');

  const [[rawDbRow]] = await pool.query('SELECT arifpay_api_key_enc FROM payment_settings WHERE id = 1');
  assert(rawDbRow.arifpay_api_key_enc && !rawDbRow.arifpay_api_key_enc.includes(testFakeKey), 'API key must be encrypted at rest in MySQL!');

  // Clear dummy key while keeping simulator ON for end-to-end escrow test
  await req('/api/admin/settings', {
    method: 'PUT',
    token: adminToken,
    body: { clear_arifpay_api_key: true, simulator_enabled: true },
  });
  console.log('   OK: encrypted at rest & masked in API.');

  console.log('4) Testing Last-Slot Race Condition (pessimistic SELECT ... FOR UPDATE lock)...');
  const prodRes = await req('/api/products');
  const pressureCooker = prodRes.data.products.find((p) => p.title_en.includes('Pressure Cooker'));
  assert(pressureCooker, 'Demo Pressure Cooker product not found');
  const almostFullGroup = pressureCooker.open_groups.find((g) => g.slots_remaining === 1);
  assert(almostFullGroup, 'Expected demo group with exactly 1 slot left');

  const [r1, r2] = await Promise.all([
    req('/api/orders/checkout', {
      method: 'POST', token: buyer1.data.token,
      body: { product_id: pressureCooker.id, group_id: almostFullGroup.id, delivery_zone: 'addis_ababa', delivery_address: 'Bole' },
    }),
    req('/api/orders/checkout', {
      method: 'POST', token: buyer2.data.token,
      body: { product_id: pressureCooker.id, group_id: almostFullGroup.id, delivery_zone: 'sebeta_hawas', delivery_address: 'Sebeta' },
    }),
  ]);
  const statuses = [r1.status, r2.status].sort();
  assert.deepStrictEqual(statuses, [201, 409], `Race condition failed! Expected [201, 409], got ${JSON.stringify(statuses)}`);
  const winner = r1.status === 201 ? { res: r1.data, token: buyer1.data.token } : { res: r2.data, token: buyer2.data.token };
  console.log(`   OK: exactly 1 buyer locked last slot (201), 1 rejected (409). Order=${winner.res.order.order_number}`);

  console.log('5) Testing Escrow Hold → Group Fill → 6-Digit Delivery OTP Generation...');
  // Confirm simulated payment for winner
  const simPay = await req(`/api/orders/${winner.res.order.id}/simulate-payment`, {
    method: 'POST', token: winner.token,
  });
  assert.strictEqual(simPay.status, 200);
  assert.strictEqual(simPay.data.group_filled, true, '5th paid buyer must fill the group!');
  assert.strictEqual(simPay.data.status, 'CONFIRMED_FOR_DISPATCH');

  const myOrders = await req('/api/orders/my', { token: winner.token });
  const filledOrder = myOrders.data.orders.find((o) => o.id === winner.res.order.id);
  assert(filledOrder && /^\d{6}$/.test(filledOrder.delivery_otp), 'Buyer must see unique 6-digit Delivery OTP!');
  console.log(`   OK: group filled, OTP generated (${filledOrder.delivery_otp}).`);

  console.log('6) Testing OTP rate-limit lockout (5 wrong tries) → Admin unlock → Valid OTP Auto-Split...');
  for (let i = 0; i < 5; i++) {
    const bad = await req(`/api/admin/orders/${filledOrder.id}/verify-otp`, {
      method: 'POST', token: rider.data.token, body: { otp: '000000' === filledOrder.delivery_otp ? '111111' : '000000' },
    });
    assert([400, 423].includes(bad.status), `Expected 400/423 on bad OTP try ${i + 1}, got ${bad.status}`);
  }
  const lockedTry = await req(`/api/admin/orders/${filledOrder.id}/verify-otp`, {
    method: 'POST', token: rider.data.token, body: { otp: filledOrder.delivery_otp },
  });
  assert.strictEqual(lockedTry.status, 423, 'OTP must be locked after 5 failed attempts!');

  const unlock = await req(`/api/admin/orders/${filledOrder.id}/unlock-otp`, { method: 'POST', token: adminToken });
  assert.strictEqual(unlock.status, 200);

  const settle = await req(`/api/admin/orders/${filledOrder.id}/verify-otp`, {
    method: 'POST', token: rider.data.token, body: { otp: filledOrder.delivery_otp },
  });
  assert.strictEqual(settle.status, 200);
  assert.strictEqual(settle.data.status, 'SETTLED');
  assert.strictEqual(settle.data.payout_status, 'DISBURSED');
  console.log(`   OK: OTP locked at 5, unlocked, settled. Vendor net=${settle.data.vendor_payout_amount} ETB, Comm=${settle.data.commission_amount} ETB`);

  console.log('7) Testing Expired Group Auto-Refund Sweep...');
  const expStart = await req('/api/orders/checkout', {
    method: 'POST', token: buyer1.data.token,
    body: { product_id: pressureCooker.id, group_id: null, delivery_zone: 'addis_ababa', delivery_address: 'Kazanchis' },
  });
  assert.strictEqual(expStart.status, 201);
  await req(`/api/orders/${expStart.data.order.id}/simulate-payment`, { method: 'POST', token: buyer1.data.token });
  // Fast-forward group expiration in DB and trigger sweep
  await pool.query(`UPDATE group_buys SET expires_at = DATE_SUB(NOW(), INTERVAL 1 MINUTE) WHERE id = ?`, [expStart.data.group.id]);
  const sweep = await req('/api/admin/groups/sweep', { method: 'POST', token: adminToken });
  assert.strictEqual(sweep.status, 200);
  assert(sweep.data.expiredGroups >= 1 && sweep.data.refundedOrders >= 1);
  const [[refOrd]] = await pool.query('SELECT status FROM orders WHERE id = ?', [expStart.data.order.id]);
  assert.strictEqual(refOrd.status, 'REFUNDED');
  console.log('   OK: expired unfilled group auto-refunded.');

  console.log('8) Testing Double-Entry Ledger Trial Balance & DB Immutability Triggers...');
  const ledger = await req('/api/admin/ledger', { token: adminToken });
  assert.strictEqual(ledger.data.trial_balance.balanced, true, 'Ledger must be balanced!');
  let triggerBlocked = false;
  try {
    await pool.query('UPDATE ledger_entries SET amount = 1 WHERE id = 1');
  } catch (e) {
    triggerBlocked = e.message.includes('immutable');
  }
  assert.strictEqual(triggerBlocked, true, 'MySQL trigger must block UPDATE on ledger_entries!');

  let auditBlocked = false;
  try {
    await pool.query('DELETE FROM audit_logs WHERE id = 1');
  } catch (e) {
    auditBlocked = e.message.includes('immutable');
  }
  assert.strictEqual(auditBlocked, true, 'MySQL trigger must block DELETE on audit_logs!');
  console.log(`   OK: Ledger balanced (DR=CR=${ledger.data.trial_balance.total_debit} ETB) & triggers enforce immutability.`);

  console.log('9) Testing ArifPay raw JSON webhook & CSV/Excel exports...');
  const wh = await req('/api/payments/arifpay/webhook', {
    method: 'POST',
    body: { sessionId: 'TEST-WH', nonce: 'NONCE-UNKNOWN', totalAmount: 100, transactionStatus: 'PENDING' },
  });
  assert.strictEqual(wh.status, 200);

  const csvExp = await req('/api/admin/reconciliation/export?format=csv', { token: adminToken });
  const xlsxExp = await req('/api/admin/reconciliation/export?format=xlsx', { token: adminToken });
  const audXlsx = await req('/api/admin/audit-logs/export?format=xlsx', { token: adminToken });
  assert.strictEqual(csvExp.status, 200);
  assert.strictEqual(xlsxExp.status, 200);
  assert.strictEqual(audXlsx.status, 200);
  console.log('   OK: Webhook returns 200 OK and CSV/XLSX exports succeed.');

  // Also test the clean state: turn simulator OFF so user configures real ArifPay key cleanly (or toggles simulator themselves)
  await req('/api/admin/settings', {
    method: 'PUT', token: adminToken, body: { clear_arifpay_api_key: true, simulator_enabled: false },
  });

  console.log('\nALL 9 END-TO-END SMOKE & SECURITY TESTS PASSED!');
  await pool.end();
}

run().catch(async (err) => {
  console.error('TEST FAILED:', err);
  await pool.end().catch(() => {});
  process.exit(1);
});
