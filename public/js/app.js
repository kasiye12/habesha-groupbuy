import { api, getToken, setToken } from './api.js?v=18';
import { t } from './i18n.js?v=18';
import { renderAdminPanel } from './adminPanel.js?v=18';
import { renderVendorPanel } from './vendorPanel.js?v=18';
import { renderAffiliatePanel } from './affiliatePanel.js?v=18';

const savedLoc = (() => {
  try { return JSON.parse(localStorage.getItem('hgb_user_loc') || 'null'); } catch { return null; }
})();

const state = {
  lang: localStorage.getItem('hgb_lang') || 'am',
  view: 'shop',
  zone: localStorage.getItem('hgb_zone') || 'addis_ababa',
  userLocation: savedLoc,
  groupSort: 'nearest',
  groupsViewMode: 'list',
  category: 'all',
  search: '',
  user: null,
  publicConfig: null,
  categories: [],
  products: [],
  adminTab: 'overview',
  affTab: 'vendors',
  pendingRefCode: localStorage.getItem('hgb_ref_code') || '',
  pendingRefType: localStorage.getItem('hgb_ref_type') || '',
  isTgMiniApp: false,
  unreadCount: 0,
  notifFilter: 'ALL',
  notifUnreadOnly: false,
};

const ROLE_NOTIF_CATEGORIES = {
  customer: ['PAYMENT', 'GROUP', 'ORDER', 'DELIVERY', 'REFUND', 'DISPUTE', 'REFERRAL', 'COMMISSION', 'SYSTEM'],
  vendor: ['APPROVAL', 'ORDER', 'PAYOUT', 'DISPUTE', 'SYSTEM'],
  affiliate: ['AFFILIATE', 'COMMISSION', 'PAYOUT', 'SYSTEM'],
  rider: ['DELIVERY', 'DISPUTE', 'SYSTEM'],
  admin: ['APPROVAL', 'DISPUTE', 'DELIVERY', 'REFUND', 'PAYOUT', 'GROUP', 'AFFILIATE', 'SYSTEM'],
};

function fmtRelativeTime(dt) {
  const diffSec = Math.max(1, Math.floor((Date.now() - new Date(dt).getTime()) / 1000));
  if (diffSec < 60) return `${diffSec}s`;
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h`;
  return `${Math.floor(diffSec / 86400)}d`;
}

function updateNotifBellUI() {
  const bell = document.querySelector('#notifBellBtn');
  const badge = document.querySelector('#notifBadge');
  if (!bell || !badge) return;
  if (!state.user) {
    bell.classList.add('hidden');
    return;
  }
  bell.classList.remove('hidden');
  const cnt = Number(state.unreadCount || 0);
  if (cnt > 0) {
    badge.classList.remove('hidden');
    badge.textContent = cnt > 99 ? '99+' : String(cnt);
  } else {
    badge.classList.add('hidden');
  }
}

async function refreshUnreadCount() {
  if (!state.user || !getToken()) {
    state.unreadCount = 0;
    updateNotifBellUI();
    return;
  }
  try {
    const r = await api('/api/notifications/unread-count');
    state.unreadCount = Number(r.unread_count || 0);
    updateNotifBellUI();
  } catch (_) {}
}

function renderNotifCardHtml(n) {
  const title = state.lang === 'am' && n.title_am ? n.title_am : n.title;
  const msg = state.lang === 'am' && n.message_am ? n.message_am : n.message;
  const sev = ['info', 'success', 'warning', 'urgent'].includes(n.severity) ? n.severity : 'info';
  return `
    <article class="notif-card sev-${sev} ${n.is_read ? '' : 'unread'}" data-nid="${n.id}">
      <div class="notif-card-meta">
        <span>${n.is_read ? '' : '<span class="notif-dot"></span>'}<span class="notif-cat-tag">${esc(n.category || 'SYSTEM')}</span></span>
        <span>${esc(fmtRelativeTime(n.created_at))}</span>
      </div>
      <div class="notif-title">${esc(title)}</div>
      <div class="notif-msg">${esc(msg)}</div>
      <div class="notif-card-actions">
        ${n.action_view ? `<button type="button" class="btn btn-sm btn-primary" data-notif-open="${n.id}" data-view-target="${esc(n.action_view)}" data-tab-target="${esc(n.action_tab || '')}">${esc(t(state.lang, 'openAlert'))}</button>` : ''}
        ${!n.is_read ? `<button type="button" class="btn btn-sm btn-outline" data-notif-read="${n.id}">✓ Read</button>` : ''}
        <button type="button" class="btn btn-sm btn-outline" data-notif-del="${n.id}">${esc(t(state.lang, 'dismissAlert'))}</button>
      </div>
    </article>
  `;
}

async function openNotificationCenter() {
  if (!state.user) { openAuthDialog('login'); return; }
  haptic('light');
  const dlg = document.querySelector('#notifDialog');
  const body = document.querySelector('#notifDialogBody');
  document.querySelector('#notifDialogTitle').textContent = state.lang === 'am' ? 'ማሳወቂያዎች' : 'Notification Center';
  body.innerHTML = `<div class="empty-state">Loading…</div>`;
  showModal(dlg);
  await renderNotificationCenterContent();
}

async function renderNotificationCenterContent() {
  const body = document.querySelector('#notifDialogBody');
  const qs = new URLSearchParams();
  if (state.notifUnreadOnly) qs.set('unread', '1');
  if (state.notifFilter && state.notifFilter !== 'ALL') qs.set('category', state.notifFilter);
  const data = await api(`/api/notifications?${qs.toString()}`);
  state.unreadCount = Number(data.unread_count || 0);
  updateNotifBellUI();

  const roleCats = ROLE_NOTIF_CATEGORIES[state.user.role] || ROLE_NOTIF_CATEGORIES.customer;

  body.innerHTML = `
    <div class="notif-toolbar">
      <div class="flex-gap">
        <span class="badge badge-ok">${esc(state.user.role.toUpperCase())}</span>
        <span style="font-size:0.82rem;color:var(--text-muted)"><strong>${state.unreadCount}</strong> unread</span>
      </div>
      <div class="flex-gap">
        <button type="button" class="btn btn-sm ${state.notifUnreadOnly ? 'btn-accent' : 'btn-outline'}" id="notifUnreadToggle">${esc(t(state.lang, 'unreadOnly'))}</button>
        <button type="button" class="btn btn-sm btn-outline" id="notifReadAllBtn" ${state.unreadCount === 0 ? 'disabled' : ''}>${esc(t(state.lang, 'markAllRead'))}</button>
      </div>
    </div>
    <div class="notif-filters">
      <button type="button" class="cat-pill" data-ncat="ALL" aria-pressed="${state.notifFilter === 'ALL'}">${esc(t(state.lang, 'allAlerts'))}</button>
      ${roleCats.map((c) => {
        const meta = (data.categories || []).find((x) => x.category === c);
        const u = meta?.unread ? ` (${meta.unread})` : '';
        return `<button type="button" class="cat-pill" data-ncat="${c}" aria-pressed="${state.notifFilter === c}">${c}${u}</button>`;
      }).join('')}
    </div>
    <div id="notifListWrap">
      ${data.notifications.length === 0
        ? `<div class="empty-state" style="padding:1.5rem">${esc(t(state.lang, 'noNotifs'))}</div>`
        : data.notifications.map(renderNotifCardHtml).join('')}
    </div>
  `;

  body.querySelector('#notifUnreadToggle').addEventListener('click', () => {
    state.notifUnreadOnly = !state.notifUnreadOnly;
    renderNotificationCenterContent();
  });
  body.querySelector('#notifReadAllBtn').addEventListener('click', async () => {
    await api('/api/notifications/read-all', { method: 'POST' });
    state.unreadCount = 0;
    updateNotifBellUI();
    renderNotificationCenterContent();
  });
  body.querySelectorAll('[data-ncat]').forEach((b) => b.addEventListener('click', () => {
    state.notifFilter = b.dataset.ncat;
    renderNotificationCenterContent();
  }));
  body.querySelectorAll('[data-notif-read]').forEach((b) => b.addEventListener('click', async () => {
    const r = await api(`/api/notifications/${b.dataset.notifRead}/read`, { method: 'POST' });
    state.unreadCount = Number(r.unread_count || 0);
    updateNotifBellUI();
    renderNotificationCenterContent();
  }));
  body.querySelectorAll('[data-notif-del]').forEach((b) => b.addEventListener('click', async () => {
    const r = await api(`/api/notifications/${b.dataset.notifDel}`, { method: 'DELETE' });
    state.unreadCount = Number(r.unread_count || 0);
    updateNotifBellUI();
    renderNotificationCenterContent();
  }));
  body.querySelectorAll('[data-notif-open]').forEach((b) => b.addEventListener('click', async () => {
    const nid = b.dataset.notifOpen;
    const viewTarget = b.dataset.viewTarget;
    const tabTarget = b.dataset.tabTarget;
    await api(`/api/notifications/${nid}/read`, { method: 'POST' }).catch(() => {});
    document.querySelector('#notifDialog')?.close();
    if (viewTarget) {
      state.view = viewTarget;
      if (viewTarget === 'admin' && tabTarget) state.adminTab = tabTarget;
      await renderApp();
    }
    refreshUnreadCount();
  }));
}

function fmtDistance(km) {
  if (km === null || km === undefined || Number.isNaN(Number(km))) return '';
  const n = Number(km);
  if (n < 1) return `${Math.max(50, Math.round(n * 1000))} m`;
  return `${n.toFixed(n < 10 ? 1 : 0)} km`;
}

function locationQueryString() {
  if (!state.userLocation || !Number.isFinite(Number(state.userLocation.lat))) return '';
  return `lat=${encodeURIComponent(state.userLocation.lat)}&lng=${encodeURIComponent(state.userLocation.lng)}`;
}

function renderGroupLocationHtml(g) {
  const locName = g.location_name || (g.location_zone === 'sebeta_hawas' ? 'Sebeta Hawas' : 'Addis Ababa');
  const distText = fmtDistance(g.distance_km);
  const isNear = g.distance_km !== null && g.distance_km !== undefined && Number(g.distance_km) <= 5;
  const hasCoords = g.latitude !== null && g.latitude !== undefined && g.longitude !== null && g.longitude !== undefined;
  return `<div class="group-loc-row">
    <span>📍 ${esc(locName)}</span>
    ${distText ? `<span class="distance-badge ${isNear ? 'near' : ''}">${esc(distText)} ${esc(t(state.lang, 'distanceAway'))}</span>` : ''}
    ${hasCoords ? `<a class="map-link" href="https://www.google.com/maps?q=${encodeURIComponent(`${g.latitude},${g.longitude}`)}" target="_blank" rel="noopener noreferrer">${esc(t(state.lang, 'viewMap'))}</a>` : ''}
  </div>`;
}

function renderInlineMemberChipsHtml(g) {
  if (!state.user) return '';
  const preview = Array.isArray(g.members_preview) ? g.members_preview : [];
  if (preview.length === 0) return '';
  return `<div class="inline-members-list" aria-label="${esc(t(state.lang, 'groupMembers'))}">
    ${preview.map((m) => `
      <span class="inline-member-chip ${m.is_me ? 'is-me' : ''} ${m.is_paid === false ? 'is-paying' : ''}">
        <span class="avatar-dot av-c${Number(m.color_idx || 0) % 8} ${m.is_me ? 'is-me' : ''} ${m.is_paid === false ? 'is-paying' : ''}">${esc(m.initials)}</span>
        <span class="inline-member-name">${esc(m.is_me ? `${t(state.lang, 'youBadge')} (${m.display_name.split(' ')[0]})` : m.display_name)}</span>
        ${m.is_creator ? `<span title="${esc(t(state.lang, 'creatorBadge'))}">👑</span>` : ''}
        <span class="inline-member-dot ${m.is_paid === false ? 'paying' : 'paid'}" title="${esc(m.is_paid === false ? t(state.lang, 'payingLegend') : t(state.lang, 'paidLegend'))}"></span>
      </span>
    `).join('')}
  </div>`;
}

function renderAvatarStackHtml(g, { compact = false } = {}) {
  const totalOccupied = Number(g.paid_count || 0) + Number(g.active_locked_count || 0);
  if (!state.user) {
    return `<button type="button" class="members-strip-btn ${compact ? 'compact' : ''}" data-open-members="${esc(g.code)}">
      <span class="members-strip-left">
        <span class="members-summary-text">🔒 ${esc(t(state.lang, 'signInToViewMembers'))} (${g.paid_count || 0}/${g.target_size})</span>
      </span>
      <span class="members-strip-cta">${esc(t(state.lang, 'signIn'))} ›</span>
    </button>`;
  }

  const preview = Array.isArray(g.members_preview) ? g.members_preview : [];
  const shown = preview.slice(0, compact ? 3 : 4);
  const overflow = Math.max(0, totalOccupied - shown.length);
  const names = preview.slice(0, 2).map((m) => m.is_me ? t(state.lang, 'youBadge') : m.display_name);
  let summary = '';
  if (names.length > 0) {
    summary = names.join(', ') + (totalOccupied > names.length ? ` +${totalOccupied - names.length}` : '');
  } else {
    summary = `${g.paid_count || 0}/${g.target_size} ${t(state.lang, 'groupMembers')}`;
  }

  return `<button type="button" class="members-strip-btn ${compact ? 'compact' : ''}" data-open-members="${esc(g.code)}" aria-label="${esc(t(state.lang, 'viewMembers'))} ${esc(g.code)}">
    <span class="members-strip-left">
      ${shown.length ? `
        <span class="avatar-stack">
          ${shown.map((m) => `<span class="avatar-dot av-c${Number(m.color_idx || 0) % 8} ${m.is_me ? 'is-me' : ''} ${m.is_paid === false ? 'is-paying' : ''}" title="${esc(m.display_name)}">${esc(m.initials)}</span>`).join('')}
          ${overflow > 0 ? `<span class="avatar-dot is-more">+${overflow}</span>` : ''}
        </span>
      ` : '<span aria-hidden="true">👥</span>'}
      <span class="members-summary-text">${esc(summary)}</span>
    </span>
    <span class="members-strip-cta">${esc(t(state.lang, 'groupMembers'))} ›</span>
  </button>`;
}

function zoneLabel(z) {
  if (!z || z === 'addis_ababa') return t(state.lang, 'zoneAddis');
  if (z === 'sebeta_hawas') return t(state.lang, 'zoneSebeta');
  return String(z).replace(/_/g, ' ');
}

async function openGroupMembersDialog(groupCode) {
  if (!state.user) {
    toast(t(state.lang, 'signInToViewMembers'), 'warn');
    openAuthDialog('login');
    return;
  }
  haptic('light');
  const dlg = document.querySelector('#membersDialog');
  const body = document.querySelector('#membersDialogBody');
  document.querySelector('#membersDialogTitle').textContent = `${t(state.lang, 'membersDialogTitle')} · ${groupCode}`;
  body.innerHTML = `<div class="loading-wrap"><progress aria-label="Loading" class="loading-spinner"></progress><span>${state.lang === 'am' ? 'በመጫን ላይ…' : 'Loading…'}</span></div>`;
  showModal(dlg);

  try {
    const data = await api(`/api/groups/${encodeURIComponent(groupCode)}/members`);
    const g = data.group;
    const members = Array.isArray(data.members) ? data.members : [];
    const legacyCount = Number(data.legacy_filled_count || 0);
    const openSlots = Number(data.open_slots || 0);
    const title = state.lang === 'am' ? g.title_am : g.title_en;
    const paidPct = Math.min(100, (Number(g.paid_count || 0) / Math.max(1, Number(g.target_size || 1))) * 100);
    const payingPct = Math.min(100 - paidPct, (Number(g.active_locked_count || 0) / Math.max(1, Number(g.target_size || 1))) * 100);

    const openSlotRows = Array.from({ length: Math.min(openSlots, 6) }, (_, idx) => {
      const seatNum = Number(g.paid_count || 0) + Number(g.active_locked_count || 0) + idx + 1;
      return `
        <div class="member-row is-open">
          <div class="member-avatar open-slot">+</div>
          <div class="member-info">
            <div class="member-name" style="color:var(--text-muted)">${state.lang === 'am' ? `ቦታ #${seatNum}` : `Slot #${seatNum}`}</div>
            <div class="member-meta-line">${esc(t(state.lang, 'openSlotWaiting'))}</div>
          </div>
          <span class="badge badge-muted">${esc(t(state.lang, 'openSlotLegend'))}</span>
        </div>
      `;
    }).join('');

    const moreOpenCount = Math.max(0, openSlots - 6);

    body.innerHTML = `
      <div class="members-hero">
        ${g.image_path ? `<img src="${esc(g.image_path)}" alt="${esc(title)}" class="members-hero-thumb" />` : ''}
        <div style="min-width:0;flex:1">
          <div class="row-between" style="gap:0.4rem">
            <strong style="font-size:0.95rem;line-height:1.25">${esc(title)}</strong>
            <button type="button" class="btn btn-sm btn-outline" id="refreshMembersBtn" title="${esc(t(state.lang, 'refreshMembers'))}">↻</button>
          </div>
          <div style="font-size:0.78rem;color:var(--text-muted);margin-top:0.2rem">
            <span class="mono" style="font-weight:700">${esc(g.code)}</span> · 📍 ${esc(g.location_name || zoneLabel(g.location_zone))}
          </div>
          <div style="font-size:0.8rem;margin-top:0.2rem;display:flex;align-items:center;gap:0.5rem;flex-wrap:wrap">
            <strong style="color:var(--primary)">${fmtMoney(g.group_price)}</strong>
            <span class="badge ${g.status === 'FILLED' ? 'badge-ok' : g.status === 'OPEN' ? 'badge-info' : 'badge-muted'}">${esc(g.status)}</span>
            ${g.status === 'OPEN' ? `<span class="countdown" data-expires="${esc(g.expires_at)}" style="font-size:0.78rem;font-weight:700">${fmtCountdown(g.expires_at)}</span>` : ''}
          </div>
        </div>
      </div>

      <div class="seg-progress-track" role="progressbar" aria-valuenow="${g.paid_count}" aria-valuemin="0" aria-valuemax="${g.target_size}">
        <div class="seg-fill-paid" style="width:${paidPct}%"></div>
        <div class="seg-fill-paying" style="width:${payingPct}%"></div>
      </div>
      <div class="members-legend">
        <span class="members-legend-item"><span class="legend-dot paid"></span>${g.paid_count} ${esc(t(state.lang, 'paidLegend'))}</span>
        ${g.active_locked_count > 0 ? `<span class="members-legend-item"><span class="legend-dot paying"></span>${g.active_locked_count} ${esc(t(state.lang, 'payingLegend'))}</span>` : ''}
        <span class="members-legend-item"><span class="legend-dot open"></span>${openSlots} ${esc(t(state.lang, 'openSlotLegend'))}</span>
      </div>

      <div class="members-list">
        ${members.map((m) => {
          const badgeTone = ['ok', 'warn', 'info', 'danger'].includes(m.status_tone) ? m.status_tone : 'muted';
          const statusLabel = state.lang === 'am' ? m.status_label_am : m.status_label_en;
          return `
            <article class="member-row ${m.is_me ? 'is-me' : ''} ${!m.is_paid ? 'is-paying' : ''}">
              <div class="member-avatar av-c${Number(m.color_idx || 0) % 8}">
                ${esc(m.initials)}
                ${m.is_creator ? `<span class="member-crown" title="${esc(t(state.lang, 'creatorBadge'))}">👑</span>` : ''}
              </div>
              <div class="member-info">
                <div class="member-name-line">
                  <span class="member-name">${esc(m.display_name)}</span>
                  ${m.is_me ? `<span class="badge badge-ok">${esc(t(state.lang, 'youBadge'))}</span>` : ''}
                  ${m.is_creator ? `<span class="badge badge-warn">${esc(t(state.lang, 'creatorBadge'))}</span>` : ''}
                </div>
                <div class="member-meta-line">
                  <span>📍 ${esc(zoneLabel(m.zone))}</span>
                  <span>· ${esc(fmtRelativeTime(m.joined_at))} ${state.lang === 'am' ? 'በፊት' : 'ago'}</span>
                  ${m.order_number ? `<span class="mono">· ${esc(m.order_number)}</span>` : ''}
                  ${m.contact_phone ? `<span class="mono">· ${esc(m.contact_phone)}</span>` : ''}
                </div>
              </div>
              <div class="member-status-col">
                <span class="badge badge-${badgeTone}">${m.is_paid ? '✓' : '⏳'} ${esc(statusLabel)}</span>
                ${m.lock_expires_at ? `<span class="countdown" data-expires="${esc(m.lock_expires_at)}" style="font-size:0.7rem">${fmtCountdown(m.lock_expires_at)}</span>` : ''}
              </div>
            </article>
          `;
        }).join('')}

        ${legacyCount > 0 ? `
          <div class="member-row" style="background:var(--primary-soft);border-color:var(--primary)">
            <div class="member-avatar av-c0">✓</div>
            <div class="member-info">
              <div class="member-name">+${legacyCount} ${esc(t(state.lang, 'legacySlotsNote'))}</div>
              <div class="member-meta-line">${state.lang === 'am' ? 'በኤስክሮው የተያዙ ቀዳሚ ክፍያዎች' : 'Confirmed earlier escrow slots'}</div>
            </div>
            <span class="badge badge-ok">✓ ${esc(t(state.lang, 'paidLegend'))}</span>
          </div>
        ` : ''}

        ${openSlotRows}
        ${moreOpenCount > 0 ? `<div style="text-align:center;font-size:0.78rem;color:var(--text-muted);padding:0.2rem">+${moreOpenCount} more open slot(s)</div>` : ''}
      </div>

      ${data.privacy_mode === 'masked' ? `<div class="privacy-footer">🔒 ${esc(t(state.lang, 'privacyNote'))}</div>` : `<div class="privacy-footer">🛡️ ${esc(data.privacy_mode === 'full' ? 'Admin operational view: full member order & contact references shown.' : 'Vendor fulfillment view: order numbers & masked buyer phone shown.')}</div>`}

      <div class="members-footer-actions">
        ${g.user_join_status && g.user_join_status !== 'NONE'
          ? `<button type="button" class="btn btn-primary" id="memViewOrderBtn">${esc(t(state.lang, 'viewMyOrder'))}</button>`
          : (g.status === 'OPEN' && openSlots > 0 && state.user.role === 'customer')
            ? `<button type="button" class="btn btn-primary" id="memJoinGroupBtn">${esc(t(state.lang, 'joinGroup'))}</button>`
            : ''}
        <button type="button" class="btn btn-outline" id="memShareBtn">${esc(t(state.lang, 'shareBtn'))}</button>
      </div>
    `;

    body.querySelector('#refreshMembersBtn')?.addEventListener('click', () => openGroupMembersDialog(groupCode));
    body.querySelector('#memViewOrderBtn')?.addEventListener('click', () => {
      dlg.close();
      state.view = 'orders';
      renderApp();
    });
    body.querySelector('#memJoinGroupBtn')?.addEventListener('click', () => {
      dlg.close();
      openCheckoutDialog({ ...g, id: g.product_id }, g);
    });
    body.querySelector('#memShareBtn')?.addEventListener('click', () => {
      openShareDialog(g, g.code);
    });
  } catch (err) {
    body.innerHTML = `<div class="empty-state" style="color:var(--danger)">${esc(err.message)}</div>`;
  }
}

function saveUserLocation(loc) {
  state.userLocation = loc;
  if (loc) {
    localStorage.setItem('hgb_user_loc', JSON.stringify(loc));
    if (loc.zone) {
      state.zone = loc.zone;
      localStorage.setItem('hgb_zone', loc.zone);
    }
  } else {
    localStorage.removeItem('hgb_user_loc');
  }
}

function attachMapLayers(map) {
  const streets = window.L.tileLayer(
    'https://server.arcgisonline.com/ArcGIS/rest/services/World_Street_Map/MapServer/tile/{z}/{y}/{x}',
    {
      maxZoom: 19,
      attribution: 'Tiles &copy; Esri',
    }
  );
  const satellite = window.L.tileLayer(
    'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
    {
      maxZoom: 19,
      attribution: 'Imagery &copy; Esri',
    }
  );
  streets.addTo(map);
  window.L.control.layers({ '🗺️ Street Map': streets, '🛰️ Satellite': satellite }, null, { position: 'topright' }).addTo(map);
}

let activePickerMap = null;
let activeGroupsMap = null;

function openMapLocationPicker({ initialLat, initialLng, initialLabel, initialZone, title, showClear = false, onSelect, onClear } = {}) {
  haptic('light');
  const dlg = document.querySelector('#mapPickerDialog');
  const body = document.querySelector('#mapPickerDialogBody');
  document.querySelector('#mapPickerDialogTitle').textContent = title || (state.lang === 'am' ? 'ቦታ በካርታ ይምረጡ (ያልተገደበ)' : 'Pick Any Location on Map (No Limit)');

  let selLat = Number.isFinite(Number(initialLat)) && Math.abs(Number(initialLat)) > 0.001
    ? Number(initialLat)
    : Number(state.userLocation?.lat || 9.0108);
  let selLng = Number.isFinite(Number(initialLng)) && Math.abs(Number(initialLng)) > 0.001
    ? Number(initialLng)
    : Number(state.userLocation?.lng || 38.7613);
  let selLabel = initialLabel || state.userLocation?.label || 'Addis Ababa Center';
  let selZone = initialZone || state.userLocation?.zone || state.zone || 'addis_ababa';

  body.innerHTML = `
    <form class="map-search-row" id="mpSearchForm">
      <input id="mpSearchInput" type="search" placeholder="${esc(t(state.lang, 'searchAnyPlace'))}" autocomplete="off" />
      <button type="submit" class="btn btn-primary btn-sm">🔍 Search</button>
      <button type="button" class="btn btn-outline btn-sm" id="mpGpsBtn" title="Use GPS">📡 GPS</button>
    </form>
    <div class="map-search-results" id="mpResults"></div>
    <div class="map-presets-scroll" id="mpPresets"></div>
    <div class="map-picker-canvas" id="mpCanvas"></div>
    <div class="map-picked-card">
      <div class="form-grid" style="gap:0.5rem">
        <div class="field" style="margin:0">
          <label for="mpLabelInput">${state.lang === 'am' ? 'የቦታ ስም / መለያ' : 'Location Name / Landmark'}</label>
          <input id="mpLabelInput" type="text" value="${esc(selLabel)}" />
        </div>
        <div class="field" style="margin:0">
          <label for="mpZoneInput">${state.lang === 'am' ? 'ከተማ / ዞን (ማንኛውም)' : 'City / Zone (Unlimited)'}</label>
          <input id="mpZoneInput" type="text" value="${esc(selZone)}" placeholder="e.g. Addis Ababa, Adama, Hawassa..." />
        </div>
      </div>
      <div class="row-between" style="margin-top:0.5rem;font-size:0.78rem;color:var(--text-muted)">
        <span class="mono" id="mpCoordsText">📍 ${selLat.toFixed(5)}, ${selLng.toFixed(5)}</span>
        <span>${state.lang === 'am' ? 'ቦታ ለመቀየር ካርታውን ይንኩ ወይም ምልክቱን ይጎትቱ' : 'Click map or drag pin anywhere'}</span>
      </div>
    </div>
    <div class="flex-gap" style="margin-top:0.75rem">
      <button type="button" class="btn btn-primary" id="mpConfirmBtn" style="flex:1">✅ ${esc(t(state.lang, 'confirmLocation'))}</button>
      ${showClear ? `<button type="button" class="btn btn-outline" id="mpClearBtn">Clear</button>` : ''}
    </div>
  `;

  showModal(dlg);

  const labelInp = body.querySelector('#mpLabelInput');
  const zoneInp = body.querySelector('#mpZoneInput');
  const coordsEl = body.querySelector('#mpCoordsText');
  const resultsEl = body.querySelector('#mpResults');

  const updateFields = (lat, lng, label, zone) => {
    selLat = Number(Number(lat).toFixed(6));
    selLng = Number(Number(lng).toFixed(6));
    coordsEl.textContent = `📍 ${selLat.toFixed(5)}, ${selLng.toFixed(5)}`;
    if (label !== undefined) { selLabel = label; labelInp.value = label; }
    if (zone !== undefined) { selZone = zone; zoneInp.value = zone; }
  };

  let revTimer = null;
  const reverseLookup = (lat, lng) => {
    clearTimeout(revTimer);
    revTimer = setTimeout(async () => {
      try {
        const r = await api(`/api/locations/reverse?lat=${encodeURIComponent(lat)}&lng=${encodeURIComponent(lng)}`);
        if (r?.place) {
          updateFields(r.place.lat, r.place.lng, r.place.name, r.place.zone);
        }
      } catch (_) {}
    }, 280);
  };

  // Load quick-jump Ethiopian cities & neighborhoods (unlimited beyond these!)
  api('/api/locations/presets').then(({ locations }) => {
    const wrap = body.querySelector('#mpPresets');
    if (!wrap) return;
    wrap.innerHTML = (locations || []).map((p, idx) =>
      `<button type="button" class="btn btn-sm btn-outline" data-mp-preset="${idx}">${esc(p.name.split(',')[0])}</button>`
    ).join('');
    wrap.querySelectorAll('[data-mp-preset]').forEach((b) => b.addEventListener('click', () => {
      const p = locations[Number(b.dataset.mpPreset)];
      if (!p) return;
      updateFields(p.lat, p.lng, p.name, p.zone);
      if (activePickerMap) {
        activePickerMap.setView([p.lat, p.lng], 13);
        marker.setLatLng([p.lat, p.lng]);
      }
    }));
  }).catch(() => {});

  // Initialize Leaflet interactive map
  let marker = null;
  if (activePickerMap) {
    try { activePickerMap.remove(); } catch (_) {}
    activePickerMap = null;
  }
  if (typeof window.L !== 'undefined') {
    const canvas = body.querySelector('#mpCanvas');
    activePickerMap = window.L.map(canvas).setView([selLat, selLng], 13);
    attachMapLayers(activePickerMap);
    marker = window.L.marker([selLat, selLng], { draggable: true }).addTo(activePickerMap);

    marker.on('dragend', () => {
      const ll = marker.getLatLng();
      updateFields(ll.lat, ll.lng);
      reverseLookup(ll.lat, ll.lng);
    });
    activePickerMap.on('click', (ev) => {
      marker.setLatLng(ev.latlng);
      updateFields(ev.latlng.lat, ev.latlng.lng);
      reverseLookup(ev.latlng.lat, ev.latlng.lng);
    });
    setTimeout(() => activePickerMap?.invalidateSize(), 180);
  } else {
    body.querySelector('#mpCanvas').innerHTML = `<div class="empty-state">Map library loading… Try searching or GPS above.</div>`;
  }

  body.querySelector('#mpSearchForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const q = body.querySelector('#mpSearchInput').value.trim();
    if (!q) return;
    resultsEl.innerHTML = `<div style="padding:0.4rem 0.6rem;font-size:0.8rem;color:var(--text-muted)">Searching map…</div>`;
    try {
      const { results } = await api(`/api/locations/search?q=${encodeURIComponent(q)}`);
      if (!results?.length) {
        resultsEl.innerHTML = `<div style="padding:0.4rem 0.6rem;font-size:0.8rem;color:var(--text-muted)">No matches — click anywhere on the map instead!</div>`;
        return;
      }
      resultsEl.innerHTML = results.map((r, i) =>
        `<button type="button" class="map-search-item" data-mp-res="${i}">📍 <strong>${esc(r.name)}</strong><br><small style="color:var(--text-muted)">${esc(r.display_name)}</small></button>`
      ).join('');
      resultsEl.querySelectorAll('[data-mp-res]').forEach((btn) => btn.addEventListener('click', () => {
        const chosen = results[Number(btn.dataset.mpRes)];
        resultsEl.innerHTML = '';
        updateFields(chosen.lat, chosen.lng, chosen.name, chosen.zone);
        if (activePickerMap && marker) {
          activePickerMap.setView([chosen.lat, chosen.lng], 14);
          marker.setLatLng([chosen.lat, chosen.lng]);
        }
      }));
    } catch (err) {
      resultsEl.innerHTML = `<div style="padding:0.4rem 0.6rem;font-size:0.8rem;color:var(--danger)">${esc(err.message)}</div>`;
    }
  });

  body.querySelector('#mpGpsBtn').addEventListener('click', () => {
    if (!navigator.geolocation) {
      toast('GPS not supported on this device.', 'warn');
      return;
    }
    toast('Detecting GPS location…');
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        const la = Number(pos.coords.latitude.toFixed(6));
        const lo = Number(pos.coords.longitude.toFixed(6));
        updateFields(la, lo, `GPS (${la.toFixed(3)}, ${lo.toFixed(3)})`);
        if (activePickerMap && marker) {
          activePickerMap.setView([la, lo], 15);
          marker.setLatLng([la, lo]);
        }
        reverseLookup(la, lo);
      },
      (err) => toast(`GPS error: ${err.message}`, 'error'),
      { enableHighAccuracy: true, timeout: 8000 }
    );
  });

  body.querySelector('#mpClearBtn')?.addEventListener('click', () => {
    dlg.close();
    if (onClear) onClear();
  });

  body.querySelector('#mpConfirmBtn').addEventListener('click', () => {
    const finalLoc = {
      lat: selLat,
      lng: selLng,
      label: labelInp.value.trim() || `${selLat.toFixed(4)}, ${selLng.toFixed(4)}`,
      zone: zoneInp.value.trim() || 'addis_ababa',
      source: 'map',
    };
    dlg.close();
    if (onSelect) onSelect(finalLoc);
  });
}

async function openLocationPickerDialog() {
  openMapLocationPicker({
    initialLat: state.userLocation?.lat,
    initialLng: state.userLocation?.lng,
    initialLabel: state.userLocation?.label,
    initialZone: state.zone,
    showClear: Boolean(state.userLocation),
    onSelect: async (loc) => {
      saveUserLocation(loc);
      if (state.user) {
        api('/api/auth/profile', {
          method: 'PUT',
          body: { zone: loc.zone, location_name: loc.label, latitude: loc.lat, longitude: loc.lng },
        }).then((r) => { if (r?.user) state.user = r.user; }).catch(() => {});
      }
      toast(`Location set: ${loc.label}`);
      renderApp();
    },
    onClear: () => {
      saveUserLocation(null);
      renderApp();
    },
  });
}

function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function fmtMoney(v) {
  return `${Number(v || 0).toLocaleString('en-US', { minimumFractionDigits: 0, maximumFractionDigits: 2 })} ETB`;
}

function fmtCountdown(expiresAt) {
  const diff = new Date(expiresAt).getTime() - Date.now();
  if (diff <= 0) return '00:00:00';
  const h = Math.floor(diff / 3600000);
  const m = Math.floor((diff % 3600000) / 60000);
  const s = Math.floor((diff % 60000) / 1000);
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function haptic(kind = 'light') {
  try {
    const hf = window.Telegram?.WebApp?.HapticFeedback;
    if (!hf) return;
    if (kind === 'success' || kind === 'error' || kind === 'warning') hf.notificationOccurred(kind);
    else hf.impactOccurred(kind);
  } catch (_) {}
}

function syncTelegramBackButton() {
  const tg = window.Telegram?.WebApp;
  if (!tg?.BackButton) return;
  const hasOpenDialog = Boolean(document.querySelector('dialog[open]'));
  if (hasOpenDialog || state.view !== 'shop') tg.BackButton.show();
  else tg.BackButton.hide();
}

function toast(msg, type = 'ok') {
  if (type === 'error') haptic('error');
  else if (type === 'warn') haptic('warning');
  else haptic('success');

  const icon = type === 'error' ? '❌' : type === 'warn' ? '⚠️' : '✅';
  const region = document.querySelector('#toastRegion');
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  const span = document.createElement('span');
  span.textContent = `${icon} ${msg}`;
  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'toast-close';
  closeBtn.setAttribute('aria-label', 'Dismiss notification');
  closeBtn.textContent = '×';
  closeBtn.addEventListener('click', () => el.remove());
  el.appendChild(span);
  el.appendChild(closeBtn);
  region.appendChild(el);
  setTimeout(() => el.remove(), 4800);
}

function renderOrderStepper(status) {
  const s = String(status || '');
  if (['REFUNDED', 'REFUND_PENDING', 'REFUND_FAILED'].includes(s)) {
    return `<div class="escrow-stepper" aria-label="Refund status">
      <div class="escrow-step done"><span class="escrow-step-dot">✓</span><span>Escrow</span></div>
      <div class="escrow-step done"><span class="escrow-step-dot">⏱</span><span>Expired</span></div>
      <div class="escrow-step ${s === 'REFUND_FAILED' ? 'alert' : 'active'}"><span class="escrow-step-dot">${s === 'REFUND_FAILED' ? '!' : '↩'}</span><span>Refund</span></div>
      <div class="escrow-step ${s === 'REFUNDED' ? 'done' : ''}"><span class="escrow-step-dot">${s === 'REFUNDED' ? '✓' : '·'}</span><span>Done</span></div>
    </div>`;
  }
  const rankMap = {
    PENDING_PAYMENT: 0,
    CANCELLED: -1,
    ESCROW_HELD: 1,
    CONFIRMED_FOR_DISPATCH: 2,
    PICKED_UP: 3,
    OUT_FOR_DELIVERY: 3,
    FAILED_ATTEMPT: 3,
    RETURN_HOLD: 3,
    DISPUTED: 3,
    SETTLED: 4,
  };
  const rank = rankMap[s] ?? 0;
  const steps = [
    { idx: 1, lbl: 'Escrow', icon: '🔒' },
    { idx: 2, lbl: 'Group Filled', icon: '👥' },
    { idx: 3, lbl: s === 'DISPUTED' ? 'Disputed' : 'Delivery', icon: s === 'DISPUTED' ? '!' : '🚚' },
    { idx: 4, lbl: 'OTP Settled', icon: '✓' },
  ];
  return `<div class="escrow-stepper" aria-label="Order escrow progress">
    ${steps.map((st) => {
      let cls = '';
      if (rank >= st.idx) cls = st.idx === 3 && s === 'DISPUTED' ? 'alert' : 'done';
      else if (rank + 1 === st.idx && rank >= 0) cls = 'active';
      return `<div class="escrow-step ${cls}"><span class="escrow-step-dot">${cls === 'done' ? '✓' : st.icon}</span><span>${st.lbl}</span></div>`;
    }).join('')}
  </div>`;
}

// Safari fallback for <dialog closedby="any"> per Modern Web Guidance
if (!('closedBy' in HTMLDialogElement.prototype)) {
  const outside = (e, dialog) => {
    const r = dialog.getBoundingClientRect();
    return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
  };
  for (const dialog of document.querySelectorAll('dialog[closedby="any"]')) {
    let pressedOutside = false;
    dialog.addEventListener('pointerdown', (e) => { pressedOutside = outside(e, dialog); });
    dialog.addEventListener('pointerup', (e) => { if (pressedOutside && outside(e, dialog)) dialog.close(); });
  }
}

document.querySelectorAll('dialog').forEach((dlg) => {
  dlg.addEventListener('close', syncTelegramBackButton);
});

document.querySelectorAll('[data-close-dialog]').forEach((btn) => {
  btn.addEventListener('click', () => {
    haptic('light');
    document.getElementById(btn.dataset.closeDialog)?.close();
  });
});

function showModal(dlg) {
  if (!dlg.open) dlg.showModal();
  syncTelegramBackButton();
}

function openGenericDialog(title, html) {
  const dlg = document.querySelector('#genericDialog');
  document.querySelector('#genericDialogTitle').textContent = title;
  document.querySelector('#genericDialogBody').innerHTML = html;
  showModal(dlg);
}

const ROLE_ALLOWED_VIEWS = {
  customer: ['shop', 'groups', 'orders', 'profile'],
  vendor: ['shop', 'groups', 'vendor', 'profile'],
  affiliate: ['shop', 'groups', 'affiliate', 'profile'],
  rider: ['admin', 'profile'],
  admin: ['shop', 'groups', 'orders', 'vendor', 'affiliate', 'admin', 'profile'],
};

function getAllowedViewsForUser(user) {
  if (!user) return [];
  return ROLE_ALLOWED_VIEWS[user.role] || ROLE_ALLOWED_VIEWS.customer;
}

function updateChromeText() {
  document.documentElement.lang = state.lang;
  document.body.classList.toggle('is-tg-miniapp', state.isTgMiniApp);
  document.body.classList.toggle('is-guest', !state.user);

  const titleEl = document.querySelector('#brandTitleText');
  const subEl = document.querySelector('#brandSubText');
  if (titleEl) titleEl.textContent = t(state.lang, 'brandTitle');
  if (subEl) subEl.textContent = t(state.lang, 'brandSub');
  const logoImg = document.querySelector('#brandLogoImg');
  if (logoImg) logoImg.alt = `${t(state.lang, 'brandTitle')} — Together We Shop, Together We Grow`;

  const allowedViews = getAllowedViewsForUser(state.user);
  const navMap = {
    shop: 'navShop',
    groups: 'navGroups',
    orders: 'navOrders',
    profile: 'navProfile',
    vendor: 'navVendor',
    affiliate: 'navAffiliate',
    admin: 'navAdmin',
  };

  document.querySelectorAll('.nav-btn').forEach((b) => {
    const view = b.dataset.view;
    const visible = Boolean(state.user) && allowedViews.includes(view);
    b.classList.toggle('hidden', !visible);
    b.textContent = t(state.lang, navMap[view]);
    if (visible && view === state.view) b.setAttribute('aria-current', 'page');
    else b.removeAttribute('aria-current');
  });

  document.querySelectorAll('.bottom-nav button').forEach((b) => {
    const view = b.dataset.view;
    const visible = Boolean(state.user) && allowedViews.includes(view);
    b.classList.toggle('hidden', !visible);
    const lbl = b.querySelector('.bn-lbl');
    if (lbl && navMap[view]) lbl.textContent = t(state.lang, navMap[view]);
    if (visible && view === state.view) b.setAttribute('aria-current', 'page');
    else b.removeAttribute('aria-current');
  });

  document.querySelectorAll('.lang-toggle button').forEach((b) => {
    b.setAttribute('aria-pressed', String(b.dataset.lang === state.lang));
  });

  const authArea = document.querySelector('#authArea');
  if (state.user) {
    authArea.innerHTML = `
      <span class="badge badge-ok" title="${esc(state.user.phone)}">${esc(state.user.full_name.split(' ')[0])} · ${esc(state.user.role)}</span>
      ${state.isTgMiniApp ? '' : `<button type="button" class="btn btn-sm btn-outline" id="signOutBtn">${esc(t(state.lang, 'signOut'))}</button>`}
    `;
    authArea.querySelector('#signOutBtn')?.addEventListener('click', () => {
      setToken('');
      state.user = null;
      state.view = 'shop';
      state.unreadCount = 0;
      updateNotifBellUI();
      toast(state.lang === 'am' ? 'ወጥተዋል።' : 'Signed out.');
      renderApp();
    });
  } else {
    authArea.innerHTML = `<button type="button" class="btn btn-sm btn-primary" id="signInBtn">${esc(t(state.lang, 'signIn'))}</button>`;
    authArea.querySelector('#signInBtn').addEventListener('click', () => openAuthDialog('login'));
  }

  updateNotifBellUI();
  renderGatewayBanner();
  syncTelegramBackButton();
}

function renderGatewayBanner() {
  const banner = document.querySelector('#gatewayBanner');
  const cfg = state.publicConfig;
  // Do NOT show internal payment gateway / admin settings banners before login
  if (!cfg || !state.user) {
    banner.innerHTML = '';
    return;
  }

  const isAdmin = state.user.role === 'admin';
  if (!cfg.arifpay_configured && !cfg.simulator_enabled) {
    if (!isAdmin) {
      banner.innerHTML = '';
      return;
    }
    banner.innerHTML = `<div class="gateway-banner warn">
      <span>⚠️ ${esc(t(state.lang, 'gatewayMissing'))}</span>
      <button type="button" class="btn btn-sm btn-accent" id="bannerSettingsBtn">${esc(t(state.lang, 'openSettings'))}</button>
    </div>`;
    banner.querySelector('#bannerSettingsBtn')?.addEventListener('click', () => {
      state.view = 'admin';
      state.adminTab = 'settings';
      renderApp();
    });
  } else if (cfg.simulator_enabled && !cfg.arifpay_configured) {
    if (!isAdmin) {
      banner.innerHTML = '';
      return;
    }
    banner.innerHTML = `<div class="gateway-banner sim">
      <span>🧪 ${esc(t(state.lang, 'gatewaySim'))}</span>
      <button type="button" class="btn btn-sm btn-outline" id="bannerSettingsBtn">${esc(t(state.lang, 'openSettings'))}</button>
    </div>`;
    banner.querySelector('#bannerSettingsBtn')?.addEventListener('click', () => {
      state.view = 'admin';
      state.adminTab = 'settings';
      renderApp();
    });
  } else if (isAdmin) {
    banner.innerHTML = `<div class="gateway-banner ok">
      <span>✅ ${esc(t(state.lang, 'gatewayLive'))} (${esc(cfg.arifpay_mode.toUpperCase())}) ${cfg.simulator_enabled ? '· Simulator ON' : ''}</span>
    </div>`;
  } else {
    banner.innerHTML = '';
  }
}

async function refreshPublicConfig() {
  state.publicConfig = await api('/api/config/public');
  renderGatewayBanner();
}

function openAuthDialog(mode = 'login', opts = {}) {
  const dlg = document.querySelector('#authDialog');
  const body = document.querySelector('#authDialogBody');
  document.querySelector('#authDialogTitle').textContent = mode === 'register' ? 'Create Account / መዝግብ' : mode === 'otp' ? 'Phone OTP Login' : 'Sign In / ግባ';

  body.innerHTML = `
    <div class="subtabs" style="margin-block-end:0.85rem">
      <button type="button" class="subtab" data-authmode="login" aria-selected="${mode === 'login'}">Password</button>
      <button type="button" class="subtab" data-authmode="otp" aria-selected="${mode === 'otp'}">Phone OTP</button>
      <button type="button" class="subtab" data-authmode="register" aria-selected="${mode === 'register'}">Register</button>
    </div>
    <div id="authModeBody"></div>
  `;

  body.querySelectorAll('[data-authmode]').forEach((b) => b.addEventListener('click', () => openAuthDialog(b.dataset.authmode)));
  const slot = body.querySelector('#authModeBody');

  if (mode === 'login') {
    slot.innerHTML = `
      <form id="loginForm">
        <div class="field">
          <label for="lId">Phone or Email</label>
          <input id="lId" name="identifier" type="text" required autocomplete="username" placeholder="+251911000005 or admin@habeshagroupbuy.et" autofocus />
        </div>
        <div class="field">
          <label for="lPw">Password</label>
          <div class="password-wrap">
            <input id="lPw" name="password" type="password" required autocomplete="current-password" />
            <button type="button" id="lPwToggle" aria-pressed="false">Show</button>
          </div>
        </div>
        <button type="submit" class="btn btn-primary" style="width:100%">Sign In</button>
      </form>
      <div class="demo-accounts-box">
        <strong>Demo Accounts (click to fill):</strong>
        <div class="flex-gap" style="margin-top:0.4rem">
          <button type="button" class="btn btn-sm btn-outline" data-demo="+251911000005|Buyer@2026">Buyer</button>
          <button type="button" class="btn btn-sm btn-outline" data-demo="+251911000002|Vendor@2026">Vendor</button>
          <button type="button" class="btn btn-sm btn-outline" data-demo="+251911000004|Rider@2026">Rider</button>
          <button type="button" class="btn btn-sm btn-outline" data-demo="admin@habeshagroupbuy.et|Admin@2026">Admin</button>
        </div>
      </div>
    `;
    slot.querySelector('#lPwToggle').addEventListener('click', (e) => {
      const inp = slot.querySelector('#lPw');
      const show = inp.type === 'password';
      inp.type = show ? 'text' : 'password';
      e.target.textContent = show ? 'Hide' : 'Show';
      e.target.setAttribute('aria-pressed', String(show));
    });
    slot.querySelectorAll('[data-demo]').forEach((b) => b.addEventListener('click', () => {
      const [id, pw] = b.dataset.demo.split('|');
      slot.querySelector('#lId').value = id;
      slot.querySelector('#lPw').value = pw;
    }));
    slot.querySelector('#loginForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        const res = await api('/api/auth/login', {
          method: 'POST',
          body: { identifier: e.target.identifier.value, password: e.target.password.value },
        });
        setToken(res.token);
        state.user = res.user;
        dlg.close();
        toast(`Welcome, ${res.user.full_name}!`);
        renderApp();
      } catch (err) { toast(err.message, 'error'); }
    });
  } else if (mode === 'otp') {
    slot.innerHTML = `
      <form id="otpReqForm">
        <div class="field">
          <label for="oPhone">Ethiopian Phone Number</label>
          <input id="oPhone" name="phone" type="tel" required placeholder="+251911223344" autocomplete="tel" />
        </div>
        <button type="submit" class="btn btn-outline" style="width:100%">Send 6-Digit OTP</button>
      </form>
      <div id="otpDevHint" style="margin-top:0.5rem"></div>
      <form id="otpVerifyForm" style="margin-top:0.85rem">
        <div class="field">
          <label for="oCode">Enter 6-Digit OTP</label>
          <input id="oCode" name="code" type="text" inputmode="numeric" autocomplete="one-time-code" pattern="\\d{6}" required />
        </div>
        <button type="submit" class="btn btn-primary" style="width:100%">Verify & Sign In</button>
      </form>
    `;
    slot.querySelector('#otpReqForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        const r = await api('/api/auth/otp/request', { method: 'POST', body: { phone: e.target.phone.value } });
        toast('OTP sent!');
        if (r.dev_otp_preview) {
          slot.querySelector('#otpDevHint').innerHTML = `<div class="gateway-banner sim">Dev OTP Preview (SMS not configured): <strong class="mono">${esc(r.dev_otp_preview)}</strong></div>`;
        }
      } catch (err) { toast(err.message, 'error'); }
    });
    slot.querySelector('#otpVerifyForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        const phone = slot.querySelector('#oPhone').value;
        const r = await api('/api/auth/otp/verify', { method: 'POST', body: { phone, code: e.target.code.value } });
        setToken(r.token);
        state.user = r.user;
        dlg.close();
        toast(`Welcome, ${r.user.full_name}!`);
        renderApp();
      } catch (err) { toast(err.message, 'error'); }
    });
  } else {
    const preRef = opts.referralCode || state.pendingRefCode || '';
    const defaultRole = opts.defaultRole || (state.pendingRefType === 'affiliate' ? 'vendor' : 'customer');
    slot.innerHTML = `
      ${preRef ? `<div class="ref-banner">🎁 ${state.pendingRefType === 'affiliate' ? 'Vendor Affiliate Invitation' : 'Friend Referral'} Code Applied: <span class="mono">${esc(preRef)}</span></div>` : ''}
      <form id="regForm">
        <div class="field"><label for="rName">Full Name *</label><input id="rName" name="full_name" required autocomplete="name" /></div>
        <div class="field"><label for="rPhone">Phone (+251...) *</label><input id="rPhone" name="phone" type="tel" required placeholder="+251911223344" autocomplete="tel" /></div>
        <div class="field"><label for="rRole">Account Type</label>
          <select id="rRole" name="role">
            <option value="customer" ${defaultRole === 'customer' ? 'selected' : ''}>Customer (Shopper)</option>
            <option value="vendor" ${defaultRole === 'vendor' ? 'selected' : ''}>Vendor (Wholesaler / Retailer)</option>
            <option value="affiliate" ${defaultRole === 'affiliate' ? 'selected' : ''}>Affiliate Worker (Recruit Vendors)</option>
          </select>
        </div>
        <div class="field"><label for="rZone">City / Location Zone</label>
          <input id="rZone" name="zone" type="text" value="addis_ababa" placeholder="e.g. Addis Ababa, Sebeta, Adama, Hawassa..." />
        </div>
        <div class="field"><label for="rRef">Referral / Affiliate Code (optional)</label>
          <input id="rRef" name="referral_code" type="text" value="${esc(preRef)}" placeholder="CUS-XXXXXX or AFF-XXXXXX" />
        </div>
        <div class="field"><label for="rPw">Password *</label><input id="rPw" name="password" type="password" minlength="6" required autocomplete="new-password" /></div>
        <button type="submit" class="btn btn-primary" style="width:100%">Create Account</button>
      </form>
    `;
    slot.querySelector('#regForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const f = e.target;
      try {
        const r = await api('/api/auth/register', {
          method: 'POST',
          body: {
            full_name: f.full_name.value, phone: f.phone.value, role: f.role.value,
            zone: f.zone.value, password: f.password.value, language: state.lang,
            referral_code: f.referral_code.value.trim() || null,
          },
        });
        setToken(r.token);
        state.user = r.user;
        if (r.referral_linked) {
          localStorage.removeItem('hgb_ref_code');
          localStorage.removeItem('hgb_ref_type');
          state.pendingRefCode = '';
          state.pendingRefType = '';
        }
        dlg.close();
        if (r.user.role === 'affiliate') state.view = 'affiliate';
        toast(r.referral_linked ? 'Account created & referral linked!' : 'Account created!');
        renderApp();
      } catch (err) { toast(err.message, 'error'); }
    });
  }

  showModal(dlg);
}

function buildShareUrls(product, groupCode = null) {
  const botUser = state.publicConfig?.telegram_bot_username;
  const publicOrigin = (location.protocol === 'https:' ? location.origin : (state.publicConfig?.public_app_url || location.origin)).replace(/\/+$/, '');
  const webUrl = `${publicOrigin}/?product=${product.id || product.product_id}${groupCode ? `&group=${encodeURIComponent(groupCode)}` : ''}`;
  const tgMiniAppUrl = botUser
    ? `https://t.me/${botUser}?start=${groupCode ? `group_${encodeURIComponent(groupCode)}` : `prod_${product.id || product.product_id}`}`
    : webUrl;
  return { webUrl, tgMiniAppUrl, botUser };
}

function openShareDialog(product, groupCode = null) {
  haptic('light');
  const dlg = document.querySelector('#shareDialog');
  const title = state.lang === 'am' ? product.title_am : product.title_en;
  const { webUrl, tgMiniAppUrl, botUser } = buildShareUrls(product, groupCode);
  const shareText = `Join my group buy for "${title}" at ${fmtMoney(product.group_price)} (Save ${product.discount_percent || 0}%)! Escrow protected via ArifPay/telebirr:`;
  const tgShareHref = `https://t.me/share/url?url=${encodeURIComponent(tgMiniAppUrl)}&text=${encodeURIComponent(shareText)}`;
  const waShareHref = `https://wa.me/?text=${encodeURIComponent(`${shareText} ${webUrl}`)}`;

  document.querySelector('#shareDialogBody').innerHTML = `
    <p style="margin-top:0;font-size:0.9rem"><strong>${esc(title)}</strong></p>
    <p style="font-size:0.84rem;color:var(--text-muted)">${esc(shareText)}</p>
    <div class="flex-gap" style="margin-block-end:0.9rem">
      <button type="button" class="btn btn-primary" id="shareTgActionBtn">Share on Telegram</button>
      <button type="button" class="btn btn-accent" id="shareWaActionBtn">Share on WhatsApp</button>
    </div>
    ${botUser ? `
      <div class="field">
        <label for="tgMiniUrl">Telegram Mini-App Deep Link</label>
        <div class="flex-gap">
          <input id="tgMiniUrl" type="text" readonly value="${esc(tgMiniAppUrl)}" style="flex:1" />
          <button type="button" class="btn btn-outline" id="copyTgBtn">Copy</button>
        </div>
      </div>
    ` : ''}
    <div class="field">
      <label for="tiktokCopyUrl">Web Link (TikTok bio / comments)</label>
      <div class="flex-gap">
        <input id="tiktokCopyUrl" type="text" readonly value="${esc(webUrl)}" style="flex:1" />
        <button type="button" class="btn btn-outline" id="copyLinkBtn">Copy</button>
      </div>
    </div>
  `;
  document.querySelector('#shareTgActionBtn')?.addEventListener('click', () => {
    if (window.Telegram?.WebApp?.openTelegramLink) {
      window.Telegram.WebApp.openTelegramLink(tgShareHref);
    } else {
      window.open(tgShareHref, '_blank', 'noopener,noreferrer');
    }
  });
  document.querySelector('#shareWaActionBtn')?.addEventListener('click', () => {
    if (window.Telegram?.WebApp?.openLink) {
      window.Telegram.WebApp.openLink(waShareHref);
    } else {
      window.open(waShareHref, '_blank', 'noopener,noreferrer');
    }
  });
  document.querySelector('#copyTgBtn')?.addEventListener('click', async () => {
    await navigator.clipboard?.writeText(tgMiniAppUrl).catch(() => {});
    toast('Telegram Mini-App link copied!');
  });
  document.querySelector('#copyLinkBtn').addEventListener('click', async () => {
    await navigator.clipboard?.writeText(webUrl).catch(() => {});
    toast('Link copied!');
  });
  showModal(dlg);
}

function fmtSlotsLeft(n) {
  const count = Math.max(0, Number(n || 0));
  if (state.lang === 'am') return `${count} ${t(state.lang, 'slotsLeft')}`;
  return `${count} ${count === 1 ? 'slot left' : 'slots left'}`;
}

async function openProductDetail(productId) {
  haptic('light');
  const dlg = document.querySelector('#productDialog');
  const body = document.querySelector('#productDialogBody');
  document.querySelector('#productDialogTitle').textContent = state.lang === 'am' ? 'የምርት ዝርዝር' : 'Product Details';
  body.innerHTML = `<div class="loading-wrap"><progress aria-label="Loading" class="loading-spinner"></progress><span>${state.lang === 'am' ? 'በመጫን ላይ…' : 'Loading…'}</span></div>`;
  showModal(dlg);

  try {
    const locQs = locationQueryString();
    const { product } = await api(`/api/products/${productId}${locQs ? `?${locQs}` : ''}`);
    const title = state.lang === 'am' ? product.title_am : product.title_en;
    const desc = state.lang === 'am' ? (product.description_am || product.description_en) : (product.description_en || product.description_am);
    const feeAddis = state.publicConfig?.delivery_fees?.addis_ababa ?? 60;
    const feeSebeta = state.publicConfig?.delivery_fees?.sebeta_hawas ?? 95;
    const savingsAmt = Math.max(0, Number(product.regular_price || 0) - Number(product.group_price || 0));
    const discountPct = product.regular_price > 0
      ? Math.round((savingsAmt / Number(product.regular_price)) * 100)
      : 0;
    product.discount_percent = discountPct;

    document.querySelector('#productDialogTitle').textContent = title;
    body.innerHTML = `
      <div class="pd-hero">
        <div class="pd-media">
          ${product.image_path ? `<img src="${esc(product.image_path)}" alt="${esc(title)}" />` : ''}
          <span class="discount-badge">${esc(t(state.lang, 'save'))} ${discountPct}%</span>
          <span class="cat-tag">${esc(product.category_icon || '')} ${esc(state.lang === 'am' ? (product.category_name_am || '') : (product.category_name_en || ''))}</span>
        </div>
        <div class="pd-info">
          <div class="pd-price-box">
            <div class="price-row" style="align-items:baseline">
              <span class="price-group" style="font-size:1.55rem">${fmtMoney(product.group_price)}</span>
              <span class="price-regular">${fmtMoney(product.regular_price)}</span>
            </div>
            ${savingsAmt > 0 ? `<span class="badge badge-ok">🎉 ${esc(t(state.lang, 'save'))} ${fmtMoney(savingsAmt)}</span>` : ''}
          </div>
          <p class="pd-desc">${esc(desc || '')}</p>
          <div class="pd-specs">
            <span class="meta-chip">🏪 ${esc(product.vendor_name || '')}</span>
            <span class="meta-chip">👥 ${product.target_group_size} ${state.lang === 'am' ? 'ገዢዎች' : 'buyers'}</span>
            <span class="meta-chip">⏱ ${product.group_duration_hours}h</span>
            <span class="meta-chip">📦 ${product.stock_qty} ${state.lang === 'am' ? 'ክምችት' : 'in stock'}</span>
            ${product.expiry_date ? `<span class="meta-chip">📅 ${esc(t(state.lang, 'expiryLabel'))} ${esc(String(product.expiry_date).slice(0, 10))}</span>` : ''}
            ${product.warranty_months ? `<span class="meta-chip">🛠️ ${esc(t(state.lang, 'warrantyLabel'))} ${product.warranty_months} ${esc(t(state.lang, 'months'))}</span>` : ''}
          </div>
          <div class="escrow-note-bar" style="margin:0">🛡️ ${esc(t(state.lang, 'escrowGuarantee'))}</div>
          <div class="pd-delivery-row">
            <span>🚚 ${esc(t(state.lang, 'zoneAddis'))}: <strong>${fmtMoney(feeAddis)}</strong></span>
            <span>·</span>
            <span>${esc(t(state.lang, 'zoneSebeta'))}: <strong>${fmtMoney(feeSebeta)}</strong></span>
          </div>
        </div>
      </div>

      <section class="pd-groups-section">
        <div class="pd-section-head">
          <h3>🔥 ${esc(t(state.lang, 'groupsTitle'))}</h3>
          <span class="badge badge-info">${product.open_groups?.length || 0}</span>
        </div>

        ${product.open_groups?.length ? `
          <div class="pd-groups-list">
            ${product.open_groups.map((g) => {
              const paidPct = Math.min(100, (Number(g.paid_count || 0) / Math.max(1, Number(g.target_size || 1))) * 100);
              const payingPct = Math.min(100 - paidPct, (Number(g.active_locked_count || 0) / Math.max(1, Number(g.target_size || 1))) * 100);
              const isJoined = g.user_join_status === 'JOINED';
              const isPending = g.user_join_status === 'PENDING_PAYMENT';
              const isAlmostFull = g.slots_remaining === 1 && !isJoined && !isPending;
              return `
                <article class="pd-group-card ${isJoined ? 'is-joined' : ''} ${isAlmostFull ? 'is-urgent' : ''}">
                  <div class="pd-gc-top">
                    <div class="flex-gap" style="gap:0.4rem">
                      <span class="mono pd-gc-code">${esc(g.code)}</span>
                      ${isJoined ? `<span class="badge badge-ok">${esc(t(state.lang, 'alreadyJoined'))}</span>` : ''}
                      ${isPending ? `<span class="badge badge-warn">${esc(t(state.lang, 'pendingPaymentBadge'))}</span>` : ''}
                      ${isAlmostFull ? `<span class="badge badge-warn">🔥 ${esc(t(state.lang, 'almostFull'))}</span>` : ''}
                    </div>
                    <span class="pd-gc-timer">⏱ <span class="countdown" data-expires="${esc(g.expires_at)}">${fmtCountdown(g.expires_at)}</span></span>
                  </div>

                  <div class="pd-gc-progress">
                    <div class="group-progress-label">
                      <span><strong>${g.paid_count}/${g.target_size}</strong> ${esc(t(state.lang, 'paidLegend'))}${Number(g.active_locked_count || 0) > 0 ? ` · ${g.active_locked_count} ${esc(t(state.lang, 'payingLegend'))}` : ''} · ${esc(fmtSlotsLeft(g.slots_remaining))}</span>
                    </div>
                    <div class="seg-progress-track" style="height:8px;margin-top:5px">
                      <div class="seg-fill-paid" style="width:${paidPct}%"></div>
                      <div class="seg-fill-paying" style="width:${payingPct}%"></div>
                    </div>
                  </div>

                  <div class="pd-gc-meta">
                    ${renderGroupLocationHtml(g)}
                  </div>

                  <div class="pd-gc-members">
                    ${state.user && g.members_preview?.length
                      ? `${renderInlineMemberChipsHtml(g)}
                         <button type="button" class="btn btn-sm btn-outline" data-open-members="${esc(g.code)}">👥 ${esc(t(state.lang, 'viewMembers'))} ›</button>`
                      : `<button type="button" class="members-strip-btn compact" data-open-members="${esc(g.code)}" style="margin-top:0">
                           <span class="members-summary-text">${state.user ? `👥 ${g.paid_count || 0}/${g.target_size} ${esc(t(state.lang, 'groupMembers'))}` : `🔒 ${esc(t(state.lang, 'signInToViewMembers'))} (${g.paid_count || 0}/${g.target_size})`}</span>
                           <span class="members-strip-cta">${state.user ? esc(t(state.lang, 'viewMembers')) : esc(t(state.lang, 'signIn'))} ›</span>
                         </button>`}
                  </div>

                  <div class="pd-gc-actions">
                    ${g.user_join_status && g.user_join_status !== 'NONE'
                      ? `<button type="button" class="btn btn-outline" data-view-my-order="${g.user_order_id || ''}">${esc(t(state.lang, 'viewMyOrder'))}</button>`
                      : `<button type="button" class="btn btn-primary" data-det-join="${g.id}" ${g.slots_remaining <= 0 ? 'disabled' : ''}>${esc(t(state.lang, 'joinGroup'))}</button>`}
                  </div>
                </article>
              `;
            }).join('')}
          </div>
        ` : `
          <div class="pd-empty-groups">
            <p>${esc(t(state.lang, 'noGroups'))}</p>
          </div>
        `}
      </section>

      <div class="pd-footer-bar">
        <button type="button" class="btn btn-primary" id="detStartGroup">+ ${esc(t(state.lang, 'startGroup'))}</button>
        <button type="button" class="btn btn-outline" id="detShare">${esc(t(state.lang, 'shareBtn'))}</button>
      </div>
    `;

    body.querySelector('#detStartGroup').addEventListener('click', () => {
      dlg.close();
      openCheckoutDialog(product, null);
    });
    body.querySelector('#detShare').addEventListener('click', () => {
      openShareDialog(product, product.open_groups?.[0]?.code || null);
    });
    body.querySelectorAll('[data-open-members]').forEach((b) => b.addEventListener('click', () => {
      openGroupMembersDialog(b.dataset.openMembers);
    }));
    body.querySelectorAll('[data-view-my-order]').forEach((b) => b.addEventListener('click', () => {
      dlg.close();
      state.view = 'orders';
      renderApp();
    }));
    body.querySelectorAll('[data-det-join]').forEach((b) => b.addEventListener('click', () => {
      const grp = product.open_groups.find((g) => String(g.id) === b.dataset.detJoin);
      if (grp) {
        dlg.close();
        openCheckoutDialog(product, grp);
      }
    }));
  } catch (err) {
    body.innerHTML = `<div class="empty-state" style="color:var(--danger)">${esc(err.message)}</div>`;
  }
}

function openCheckoutDialog(product, group = null) {
  haptic('medium');
  if (!state.user) {
    toast(state.lang === 'am' ? 'እባክዎ መጀመሪያ ይግቡ።' : 'Please sign in first to join a group.', 'warn');
    openAuthDialog('login');
    return;
  }
  if (state.user.role !== 'customer') {
    toast(t(state.lang, 'customerOnlyNotice'), 'warn');
    return;
  }
  if (group?.user_join_status && group.user_join_status !== 'NONE') {
    toast(
      group.user_join_status === 'PENDING_PAYMENT'
        ? (state.lang === 'am' ? 'በዚህ ቡድን ውስጥ ያልተጠናቀቀ ክፍያ አለዎት — ወደ ትዕዛዞቼ ይሂዱ።' : 'You already have a pending reservation in this group — redirecting to My Orders.')
        : (state.lang === 'am' ? 'ይህን ቡድን ቀድመው ተቀላቅለዋል — ወደ ትዕዛዞቼ ይሂዱ።' : 'You have already joined this group — redirecting to My Orders.'),
      'warn'
    );
    state.view = 'orders';
    renderApp();
    return;
  }

  const dlg = document.querySelector('#checkoutDialog');
  const body = document.querySelector('#checkoutDialogBody');
  const cfg = state.publicConfig || {};
  const methods = cfg.payment_methods?.length ? cfg.payment_methods : [{ code: 'TELEBIRR_USSD', label: 'telebirr (USSD Direct)' }];
  const title = state.lang === 'am' ? product.title_am : product.title_en;
  const needsRealPhone = /^\+251000/.test(state.user.phone || '');

  const feeForZone = (z) => {
    const low = String(z || '').toLowerCase();
    if (low === 'addis_ababa' || low.includes('addis')) return Number(cfg.delivery_fees?.addis_ababa ?? 60);
    if (low === 'sebeta_hawas' || low.includes('sebeta') || low.includes('alem gena')) return Number(cfg.delivery_fees?.sebeta_hawas ?? 95);
    return Number(cfg.delivery_fees?.sebeta_hawas ?? 95);
  };
  let pickedDeliveryLoc = state.userLocation
    ? { ...state.userLocation }
    : (Number.isFinite(Number(state.user.latitude)) && Math.abs(Number(state.user.latitude)) > 0.001
      ? { lat: Number(state.user.latitude), lng: Number(state.user.longitude), label: state.user.location_name || state.user.address || zoneLabel(state.user.zone), zone: state.user.zone }
      : null);

  body.innerHTML = `
    <form id="checkoutForm">
      <div style="background:var(--surface-muted);padding:0.75rem;border-radius:10px;margin-block-end:0.9rem">
        <strong>${esc(title)}</strong>
        <div style="font-size:0.82rem;color:var(--text-muted)">
          ${group ? `Joining group <strong>${esc(group.code)}</strong> (${group.slots_remaining} slot(s) left)` : `Starting a new group (${product.target_group_size} buyers, ${product.group_duration_hours}h timer)`}
        </div>
      </div>

      ${needsRealPhone ? `
        <div class="field" style="background:var(--accent-soft);padding:0.75rem;border-radius:10px;border:1px solid #f59e0b">
          <label for="coPhone">Ethiopian Phone for telebirr / M-Pesa *</label>
          <div class="flex-gap">
            <input id="coPhone" name="real_phone" type="tel" required placeholder="+251911223344" style="flex:1" />
            ${window.Telegram?.WebApp?.requestContact ? `<button type="button" class="btn btn-sm btn-outline" id="tgSharePhoneBtn">Share from Telegram</button>` : ''}
          </div>
          <span class="hint">Required for telebirr USSD push & delivery OTP notifications.</span>
        </div>
      ` : ''}

      <div class="field">
        <label for="coZone">Delivery City / Zone (Unlimited via Map)</label>
        <div class="flex-gap">
          <input id="coZone" name="delivery_zone" type="text" required value="${esc(pickedDeliveryLoc?.zone || state.zone || 'addis_ababa')}" placeholder="e.g. Addis Ababa, Adama, Hawassa..." style="flex:1" />
          <button type="button" class="btn btn-sm btn-accent" id="coPickMapBtn">🗺️ ${esc(t(state.lang, 'pickOnMap'))}</button>
        </div>
      </div>
      <div class="field">
        <label for="coAddr">Delivery Address / Landmark *</label>
        <input id="coAddr" name="delivery_address" type="text" required value="${esc(pickedDeliveryLoc?.label || state.user.address || '')}" placeholder="Pick on map or enter street/landmark" />
      </div>

      ${!group ? `
        <div class="field" style="background:var(--primary-soft);padding:0.65rem 0.75rem;border-radius:10px">
          <div class="row-between">
            <span style="font-size:0.79rem;font-weight:700;color:var(--primary)">📍 ${esc(t(state.lang, 'shareGpsHint'))}</span>
            <button type="button" class="btn btn-sm btn-outline" id="coGpsBtn">${pickedDeliveryLoc ? `✅ ${esc(t(state.lang, 'gpsReady'))}` : esc(t(state.lang, 'useMyGps'))}</button>
          </div>
          <div id="coGpsNote" style="font-size:0.74rem;color:var(--text-muted);margin-top:0.25rem">
            ${pickedDeliveryLoc ? `Pinned: ${esc(pickedDeliveryLoc.label)} (${Number(pickedDeliveryLoc.lat).toFixed(4)}, ${Number(pickedDeliveryLoc.lng).toFixed(4)})` : 'Tap Pick on Map above to drop an exact pin anywhere.'}
          </div>
        </div>
      ` : `
        <div class="escrow-note-bar" style="margin-block:0 0.85rem">
          ${renderGroupLocationHtml(group)}
          <div style="font-size:0.75rem;color:var(--text-muted);margin-top:0.15rem">${esc(t(state.lang, 'startedBy'))} ${esc(group.creator_name || 'Member')}</div>
        </div>
      `}

      <fieldset style="padding:0.75rem">
        <legend>ArifPay Payment Method</legend>
        <div class="checkbox-grid">
          ${methods.map((m, idx) => `
            <label class="check-pill">
              <input type="radio" name="payment_method" value="${esc(m.code)}" ${idx === 0 ? 'checked' : ''} style="accent-color:var(--primary)" />
              ${esc(state.lang === 'am' ? (m.labelAm || m.label) : m.label)}
            </label>
          `).join('')}
          <label class="check-pill">
            <input type="radio" name="payment_method" value="HOSTED" style="accent-color:var(--primary)" />
            ArifPay Hosted Checkout
          </label>
        </div>
      </fieldset>

      <div id="coSummary" style="font-size:0.9rem;margin-block-end:0.85rem"></div>
      <p style="font-size:0.76rem;color:var(--text-muted);margin:0 0 0.85rem">
        🔒 Slot locked for <strong>${cfg.slot_lock_minutes || 5} min</strong> while paying. Funds stay locked in escrow until Delivery OTP handover or auto-refund if group expires unfilled.
      </p>
      <button type="submit" class="btn btn-primary" id="coPayBtn" style="width:100%">Pay into Escrow</button>
    </form>
  `;

  const syncTotal = () => {
    const z = body.querySelector('#coZone').value;
    const fee = feeForZone(z);
    const total = Number(product.group_price) + fee;
    body.querySelector('#coSummary').innerHTML = `
      <div class="row-between"><span>Wholesale Item</span><strong>${fmtMoney(product.group_price)}</strong></div>
      <div class="row-between"><span>Delivery Fee</span><strong>${fmtMoney(fee)}</strong></div>
      <div class="row-between" style="border-top:1px solid var(--border);margin-top:0.3rem;padding-top:0.3rem;font-size:1.05rem">
        <span>Total Escrow Deposit</span><strong style="color:var(--primary)">${fmtMoney(total)}</strong>
      </div>
    `;
    body.querySelector('#coPayBtn').textContent = `Pay ${fmtMoney(total)} via ArifPay Escrow`;
  };
  body.querySelector('#coZone').addEventListener('input', syncTotal);
  syncTotal();

  body.querySelector('#coPickMapBtn')?.addEventListener('click', () => {
    openMapLocationPicker({
      initialLat: pickedDeliveryLoc?.lat,
      initialLng: pickedDeliveryLoc?.lng,
      initialLabel: body.querySelector('#coAddr').value || pickedDeliveryLoc?.label,
      initialZone: body.querySelector('#coZone').value || state.zone,
      title: state.lang === 'am' ? 'የመላኪያ ቦታ በካርታ ይምረጡ' : 'Pick Delivery / Group Location on Map',
      onSelect: (loc) => {
        pickedDeliveryLoc = loc;
        saveUserLocation(loc);
        body.querySelector('#coZone').value = loc.zone;
        body.querySelector('#coAddr').value = loc.label;
        const note = body.querySelector('#coGpsNote');
        if (note) note.textContent = `Pinned: ${loc.label} (${loc.lat.toFixed(4)}, ${loc.lng.toFixed(4)})`;
        const btnG = body.querySelector('#coGpsBtn');
        if (btnG) btnG.textContent = `✅ ${t(state.lang, 'gpsReady')}`;
        syncTotal();
      },
    });
  });

  body.querySelector('#tgSharePhoneBtn')?.addEventListener('click', () => {
    window.Telegram?.WebApp?.requestContact?.((sent) => {
      if (sent) toast('Phone shared in bot chat! Refresh or paste it above.');
    });
  });

  body.querySelector('#coGpsBtn')?.addEventListener('click', () => {
    const note = body.querySelector('#coGpsNote');
    const btnGps = body.querySelector('#coGpsBtn');
    if (!navigator.geolocation) {
      note.textContent = 'GPS not available — use Pick on Map above.';
      return;
    }
    note.textContent = 'Getting GPS location…';
    navigator.geolocation.getCurrentPosition(
      async (pos) => {
        const la = Number(pos.coords.latitude.toFixed(6));
        const lo = Number(pos.coords.longitude.toFixed(6));
        let loc = { lat: la, lng: lo, label: `GPS (${la.toFixed(3)}, ${lo.toFixed(3)})`, zone: body.querySelector('#coZone').value || state.zone, source: 'gps' };
        try {
          const rev = await api(`/api/locations/reverse?lat=${la}&lng=${lo}`);
          if (rev?.place) {
            loc = { lat: la, lng: lo, label: rev.place.name, zone: rev.place.zone, source: 'gps' };
            body.querySelector('#coZone').value = loc.zone;
            body.querySelector('#coAddr').value = loc.label;
          }
        } catch (_) {}
        pickedDeliveryLoc = loc;
        saveUserLocation(loc);
        btnGps.textContent = `✅ ${t(state.lang, 'gpsReady')}`;
        note.textContent = `Pinned: ${loc.label} (${la.toFixed(4)}, ${lo.toFixed(4)})`;
        syncTotal();
      },
      (err) => {
        note.textContent = `GPS error (${err.message}) — use Pick on Map above.`;
      },
      { enableHighAccuracy: true, timeout: 8000 }
    );
  });

  body.querySelector('#checkoutForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = body.querySelector('#coPayBtn');
    btn.disabled = true;
    try {
      const f = e.target;
      if (f.real_phone && f.real_phone.value.trim()) {
        const pr = await api('/api/auth/profile', {
          method: 'PUT',
          body: { phone: f.real_phone.value.trim(), telebirr_phone: f.real_phone.value.trim() },
        });
        state.user = pr.user;
      }
      const checkoutBody = {
        product_id: product.id || product.product_id,
        group_id: group?.id || null,
        delivery_zone: f.delivery_zone.value.trim() || state.zone,
        delivery_address: f.delivery_address.value,
        delivery_lat: pickedDeliveryLoc?.lat ?? null,
        delivery_lng: pickedDeliveryLoc?.lng ?? null,
        payment_method: f.payment_method.value,
        lang: state.lang,
      };
      if (!group && pickedDeliveryLoc) {
        checkoutBody.creator_lat = pickedDeliveryLoc.lat;
        checkoutBody.creator_lng = pickedDeliveryLoc.lng;
        checkoutBody.creator_location_name = f.delivery_address.value.trim() || pickedDeliveryLoc.label;
      }
      const res = await api('/api/orders/checkout', {
        method: 'POST',
        body: checkoutBody,
      });

      if (res.mode === 'SIMULATOR') {
        body.innerHTML = `
          <div class="gateway-banner sim">🧪 <strong>Slot Reserved (${esc(res.group.code)})</strong> — Sandbox Simulator mode is enabled in Admin Settings.</div>
          <p style="font-size:0.88rem">Order: <strong>${esc(res.order.order_number)}</strong><br>Total: <strong>${fmtMoney(res.order.total_amount)}</strong><br>Lock expires: <strong>${new Date(res.lock_expires_at).toLocaleTimeString()}</strong></p>
          <button type="button" class="btn btn-primary" id="simConfirmBtn" style="width:100%">Simulate ArifPay SUCCESS Webhook → Hold in Escrow</button>
        `;
        body.querySelector('#simConfirmBtn').addEventListener('click', async () => {
          const sr = await api(`/api/orders/${res.order.id}/simulate-payment`, { method: 'POST' });
          toast(sr.group_filled ? 'Group FILLED! Your Delivery OTP is ready!' : 'Payment held in escrow!');
          dlg.close();
          state.view = 'orders';
          renderApp();
        });
      } else {
        body.innerHTML = `
          <div class="gateway-banner ok">✅ ArifPay Checkout Initiated (${esc(res.arifpay_mode.toUpperCase())})</div>
          <p style="font-size:0.88rem">
            Order: <strong>${esc(res.order.order_number)}</strong><br>
            Session ID: <span class="mono">${esc(res.session_id || '—')}</span><br>
            Message: ${esc(res.gateway_message || 'Pending payment')}
          </p>
          <div class="flex-gap" style="flex-direction:column;align-items:stretch">
            ${res.payment_url ? `<button type="button" class="btn btn-primary" id="openPayUrlBtn">Open ArifPay Checkout Page</button>` : ''}
            <button type="button" class="btn btn-outline" id="verifyNowBtn">Check / Verify Payment Status Now</button>
            ${res.simulator_available ? `<button type="button" class="btn btn-accent" id="simFallbackBtn">Simulate Webhook SUCCESS (Test Mode)</button>` : ''}
          </div>
        `;
        body.querySelector('#openPayUrlBtn')?.addEventListener('click', () => {
          if (window.Telegram?.WebApp?.openLink) {
            window.Telegram.WebApp.openLink(res.payment_url);
          } else {
            window.open(res.payment_url, '_blank', 'noopener,noreferrer');
          }
        });
        body.querySelector('#verifyNowBtn').addEventListener('click', async () => {
          const vr = await api(`/api/orders/${res.order.id}/verify-payment`, { method: 'POST' });
          toast(`Gateway status: ${vr.gateway_status} → Order: ${vr.order_status}`);
          if (['ESCROW_HELD', 'CONFIRMED_FOR_DISPATCH'].includes(vr.order_status)) {
            dlg.close();
            state.view = 'orders';
            renderApp();
          }
        });
        body.querySelector('#simFallbackBtn')?.addEventListener('click', async () => {
          const sr = await api(`/api/orders/${res.order.id}/simulate-payment`, { method: 'POST' });
          toast(sr.group_filled ? 'Group FILLED! Delivery OTP ready!' : 'Escrow held (simulated).');
          dlg.close();
          state.view = 'orders';
          renderApp();
        });
      }
    } catch (err) {
      toast(err.message, 'error');
      if (err.code === 'ALREADY_IN_GROUP' || err.code === 'ALREADY_IN_GROUP_PENDING') {
        dlg.close();
        state.view = 'orders';
        renderApp();
        return;
      }
      if (err.code === 'ROLE_NOT_CUSTOMER' || err.code === 'CANNOT_BUY_OWN_PRODUCT') {
        dlg.close();
        return;
      }
      btn.disabled = false;
    }
  });

  showModal(dlg);
}

async function renderShop(root) {
  if (!Array.isArray(state.categories) || state.categories.length === 0) {
    const cr = await api('/api/categories');
    state.categories = Array.isArray(cr?.categories) ? cr.categories : [];
  }
  const qs = new URLSearchParams();
  if (state.category && state.category !== 'all') qs.set('category', state.category);
  if (state.search.trim()) qs.set('q', state.search.trim());
  if (state.userLocation) {
    qs.set('lat', state.userLocation.lat);
    qs.set('lng', state.userLocation.lng);
  }
  const pr = await api(`/api/products?${qs.toString()}`);
  state.products = Array.isArray(pr?.products) ? pr.products : [];

  root.innerHTML = `
    <div class="hero">
      <div>
        <div class="hero-eyebrow">🛡️ ${esc(t(state.lang, 'heroEyebrow'))}</div>
        <h1>${esc(t(state.lang, 'heroTitle'))}</h1>
        <p>${esc(t(state.lang, 'heroDesc'))}</p>
      </div>
      <div class="hero-stats">
        <div class="hero-stat"><strong>${esc(t(state.lang, 'statEscrow'))}</strong><span>${esc(t(state.lang, 'statEscrowSub'))}</span></div>
        <div class="hero-stat"><strong>${esc(t(state.lang, 'statRefund'))}</strong><span>${esc(t(state.lang, 'statRefundSub'))}</span></div>
        <div class="hero-stat"><strong>${esc(t(state.lang, 'statZones'))}</strong><span>${esc(t(state.lang, 'statZonesSub'))}</span></div>
        <div class="hero-stat"><strong>${esc(t(state.lang, 'statArifpay'))}</strong><span>${esc(t(state.lang, 'statArifpaySub'))}</span></div>
      </div>
    </div>

    <div class="filter-bar">
      <search>
        <form class="search-form" id="searchForm">
          <input type="search" id="searchInput" value="${esc(state.search)}" placeholder="${esc(t(state.lang, 'searchPlaceholder'))}" aria-label="Search products" />
          <button type="submit" class="btn btn-primary">${esc(t(state.lang, 'searchBtn'))}</button>
        </form>
      </search>
      <button type="button" class="btn btn-sm ${state.userLocation ? 'btn-primary' : 'btn-outline'}" id="shopNearMeBtn">
        🗺️ ${state.userLocation ? esc(state.userLocation.label.split(',')[0]) : esc(t(state.lang, 'pickOnMap'))}
      </button>
    </div>

    <div class="category-pills" role="group" aria-label="Product categories">
      <button type="button" class="cat-pill" data-cat="all" aria-pressed="${state.category === 'all'}">${esc(t(state.lang, 'allCategories'))}</button>
      ${state.categories.map((c) => `
        <button type="button" class="cat-pill" data-cat="${esc(c.slug)}" aria-pressed="${state.category === c.slug}">
          ${esc(c.icon)} ${esc(state.lang === 'am' ? c.name_am : c.name_en)}
        </button>
      `).join('')}
    </div>

    ${state.products.length === 0 ? `<div class="card empty-state"><p>${esc(t(state.lang, 'noProducts'))}</p></div>` : `
      <div class="product-grid">
        ${state.products.map((p) => {
          const title = state.lang === 'am' ? p.title_am : p.title_en;
          const catName = state.lang === 'am' ? p.category_name_am : p.category_name_en;
          const openCount = p.open_groups.length;
          const minSlots = openCount ? Math.min(...p.open_groups.map((g) => Number(g.slots_remaining || 0))) : null;
          const anyJoined = p.open_groups.some((g) => g.user_join_status === 'JOINED');
          const anyPending = p.open_groups.some((g) => g.user_join_status === 'PENDING_PAYMENT');
          return `
            <article class="product-card product-card-clean">
              <div class="product-media" data-detail="${p.id}">
                ${p.image_path ? `<img src="${esc(p.image_path)}" alt="${esc(title)}" loading="lazy" />` : ''}
                <span class="discount-badge">${esc(t(state.lang, 'save'))} ${p.discount_percent}%</span>
                <span class="cat-tag">${esc(p.category_icon)} ${esc(catName)}</span>
              </div>
              <div class="product-body">
                <button type="button" class="product-title-btn product-title-clamp" data-detail="${p.id}">${esc(title)}</button>
                <div class="product-meta">
                  <span class="meta-chip">🏪 ${esc(p.vendor_name || '')}</span>
                  ${p.expiry_date ? `<span class="meta-chip">📅 ${esc(String(p.expiry_date).slice(0, 10))}</span>` : ''}
                  ${p.warranty_months ? `<span class="meta-chip">🛠️ ${p.warranty_months} ${esc(t(state.lang, 'months'))}</span>` : ''}
                </div>
                <div class="price-row">
                  <span class="price-group">${fmtMoney(p.group_price)}</span>
                  <span class="price-regular">${fmtMoney(p.regular_price)}</span>
                </div>

                <button type="button" class="deal-summary-pill ${openCount ? 'has-groups' : ''} ${anyJoined ? 'is-joined' : ''}" data-detail="${p.id}">
                  <span>
                    ${openCount
                      ? (anyJoined
                        ? `${esc(t(state.lang, 'alreadyJoined'))} · ${openCount} ${state.lang === 'am' ? 'ክፍት ቡድን' : (openCount === 1 ? 'open group' : 'open groups')}`
                        : anyPending
                          ? `${esc(t(state.lang, 'pendingPaymentBadge'))} · ${openCount} ${state.lang === 'am' ? 'ክፍት ቡድን' : (openCount === 1 ? 'open group' : 'open groups')}`
                          : `🔥 ${openCount} ${state.lang === 'am' ? 'ክፍት ቡድን' : (openCount === 1 ? 'open group' : 'open groups')} · ${esc(fmtSlotsLeft(minSlots))}`)
                      : `👥 ${p.target_group_size} ${state.lang === 'am' ? 'ገዢዎች' : 'buyers'} · ${p.group_duration_hours}h ${state.lang === 'am' ? 'ቆይታ' : 'timer'}`}
                  </span>
                  <span class="deal-summary-arrow">›</span>
                </button>

                <div class="card-actions">
                  ${openCount
                    ? `<button type="button" class="btn btn-primary" data-detail="${p.id}">${state.lang === 'am' ? 'ይመልከቱ እና ይቀላቀሉ' : 'View & Join'}</button>`
                    : `<button type="button" class="btn btn-primary" data-start="${p.id}">${esc(t(state.lang, 'startGroup'))}</button>`}
                  <button type="button" class="btn btn-outline" data-share="${p.id}" aria-label="Share">${esc(t(state.lang, 'shareBtn'))}</button>
                </div>
              </div>
            </article>
          `;
        }).join('')}
      </div>
    `}
  `;

  root.querySelector('#searchForm').addEventListener('submit', (e) => {
    e.preventDefault();
    state.search = root.querySelector('#searchInput').value;
    renderShop(root);
  });
  root.querySelector('#shopNearMeBtn')?.addEventListener('click', openLocationPickerDialog);
  root.querySelectorAll('[data-cat]').forEach((b) => b.addEventListener('click', () => {
    haptic('light');
    state.category = b.dataset.cat;
    renderShop(root);
  }));
  root.querySelectorAll('[data-detail]').forEach((el) => el.addEventListener('click', () => {
    openProductDetail(el.dataset.detail);
  }));
  root.querySelectorAll('[data-start]').forEach((b) => b.addEventListener('click', () => {
    const prod = state.products.find((p) => String(p.id) === b.dataset.start);
    if (prod) openCheckoutDialog(prod, null);
  }));
  root.querySelectorAll('[data-view-my-order]').forEach((b) => b.addEventListener('click', () => {
    state.view = 'orders';
    renderApp();
  }));
  root.querySelectorAll('[data-join]').forEach((b) => b.addEventListener('click', () => {
    const [pid, gid] = b.dataset.join.split(':');
    const prod = state.products.find((p) => String(p.id) === pid);
    const grp = prod?.open_groups.find((g) => String(g.id) === gid);
    if (prod && grp) openCheckoutDialog(prod, grp);
  }));
  root.querySelectorAll('[data-share]').forEach((b) => b.addEventListener('click', () => {
    const prod = state.products.find((p) => String(p.id) === b.dataset.share);
    if (prod) openShareDialog(prod, prod.open_groups[0]?.code || null);
  }));
}

async function renderGroups(root) {
  const qs = new URLSearchParams();
  if (state.userLocation) {
    qs.set('lat', state.userLocation.lat);
    qs.set('lng', state.userLocation.lng);
    qs.set('sort', state.groupSort || 'nearest');
  }
  const { groups } = await api(`/api/groups${qs.toString() ? `?${qs.toString()}` : ''}`);
  root.innerHTML = `
    <div class="row-between" style="margin-block-end:0.65rem">
      <div>
        <h2 style="margin:0">🔥 ${esc(t(state.lang, 'groupsTitle'))}</h2>
        <p style="margin:0.15rem 0 0;font-size:0.85rem;color:var(--text-muted)">${esc(t(state.lang, 'groupsSub'))}</p>
      </div>
    </div>
    <div class="loc-bar">
      <span>
        📍 ${state.userLocation
          ? `<strong>${esc(state.userLocation.label)}</strong>`
          : esc(state.lang === 'am' ? 'ርቀቱን ለማየት ቦታዎን ይምረጡ' : 'Set your location to see distance from each group creator')}
      </span>
      <div class="flex-gap">
        <button type="button" class="btn btn-sm ${state.groupsViewMode !== 'map' ? 'btn-primary' : 'btn-outline'}" id="grpListModeBtn">☰ ${esc(t(state.lang, 'listViewBtn'))}</button>
        <button type="button" class="btn btn-sm ${state.groupsViewMode === 'map' ? 'btn-primary' : 'btn-outline'}" id="grpMapModeBtn">🗺️ ${esc(t(state.lang, 'mapViewBtn'))}</button>
        ${state.userLocation ? `
          <button type="button" class="btn btn-sm ${state.groupSort === 'nearest' ? 'btn-primary' : 'btn-outline'}" data-gsort="nearest">${esc(t(state.lang, 'sortNearest'))}</button>
          <button type="button" class="btn btn-sm ${state.groupSort !== 'nearest' ? 'btn-primary' : 'btn-outline'}" data-gsort="ending">${esc(t(state.lang, 'sortAlmostFull'))}</button>
        ` : ''}
        <button type="button" class="btn btn-sm btn-accent" id="grpNearMeBtn">🗺️ ${state.userLocation ? esc(t(state.lang, 'setLocation')) : esc(t(state.lang, 'pickOnMap'))}</button>
      </div>
    </div>
    ${state.groupsViewMode === 'map' ? `<div id="groupsMapCanvas" class="groups-map-canvas"></div>` : groups.length === 0 ? `<div class="card empty-state"><p>${esc(t(state.lang, 'noGroups'))}</p></div>` : `
      <div class="groups-grid">
        ${groups.map((g) => {
          const title = state.lang === 'am' ? g.title_am : g.title_en;
          const pct = Math.min(100, Math.round((Number(g.paid_count) / Number(g.target_size)) * 100));
          const urgent = g.slots_remaining === 1;
          return `
            <article class="live-group-card ${urgent ? 'urgent' : ''}">
              <div class="live-group-top">
                ${g.image_path ? `<img src="${esc(g.image_path)}" alt="${esc(title)}" class="live-group-thumb" loading="lazy" />` : ''}
                <div style="min-width:0;flex:1">
                  <div class="flex-gap" style="margin-bottom:0.2rem">
                    <span class="mono" style="font-weight:800">${esc(g.code)}</span>
                    ${g.user_join_status === 'JOINED' ? `<span class="badge badge-ok">${esc(t(state.lang, 'alreadyJoined'))}</span>` : g.user_join_status === 'PENDING_PAYMENT' ? `<span class="badge badge-warn">${esc(t(state.lang, 'pendingPaymentBadge'))}</span>` : ''}
                    ${urgent && g.user_join_status === 'NONE' ? `<span class="badge badge-warn">🔥 ${esc(t(state.lang, 'almostFull'))}</span>` : ''}
                  </div>
                  <div style="font-weight:700;font-size:0.94rem;line-height:1.25">${esc(title)}</div>
                  <div class="price-row" style="margin-top:0.2rem">
                    <span class="price-group" style="font-size:1.05rem">${fmtMoney(g.group_price)}</span>
                    <span class="price-regular" style="font-size:0.8rem">${fmtMoney(g.regular_price)}</span>
                  </div>
                </div>
              </div>
              <div style="background:var(--surface-muted);border-radius:8px;padding:0.45rem 0.6rem">
                <div style="font-size:0.75rem;font-weight:700;color:var(--text)">${esc(t(state.lang, 'startedBy'))} ${esc(g.creator_name || 'Member')}</div>
                ${renderGroupLocationHtml(g)}
              </div>
              <div>
                <div class="group-progress-label">
                  <span><strong>${g.paid_count}/${g.target_size}</strong> · ${esc(fmtSlotsLeft(g.slots_remaining))}</span>
                  <span class="countdown" data-expires="${esc(g.expires_at)}">${fmtCountdown(g.expires_at)}</span>
                </div>
                <div class="progress-track"><div class="progress-fill" style="width:${pct}%"></div></div>
              </div>
              ${renderAvatarStackHtml(g)}
              <div class="card-actions">
                ${g.user_join_status && g.user_join_status !== 'NONE'
                  ? `<button type="button" class="btn btn-outline" data-view-my-order="${g.user_order_id || ''}">${esc(t(state.lang, 'viewMyOrder'))}</button>`
                  : `<button type="button" class="btn btn-primary" data-grp-join="${esc(g.code)}" ${g.slots_remaining <= 0 ? 'disabled' : ''}>${esc(t(state.lang, 'joinGroup'))}</button>`}
                <button type="button" class="btn btn-outline" data-grp-share="${esc(g.code)}">${esc(t(state.lang, 'shareBtn'))}</button>
              </div>
            </article>
          `;
        }).join('')}
      </div>
    `}
  `;

  root.querySelector('#grpListModeBtn')?.addEventListener('click', () => {
    state.groupsViewMode = 'list';
    renderGroups(root);
  });
  root.querySelector('#grpMapModeBtn')?.addEventListener('click', () => {
    state.groupsViewMode = 'map';
    renderGroups(root);
  });
  root.querySelector('#grpNearMeBtn')?.addEventListener('click', openLocationPickerDialog);
  if (state.groupsViewMode === 'map' && typeof window.L !== 'undefined') {
    if (activeGroupsMap) { try { activeGroupsMap.remove(); } catch (_) {} activeGroupsMap = null; }
    const mapEl = root.querySelector('#groupsMapCanvas');
    if (mapEl) {
      const center = state.userLocation ? [state.userLocation.lat, state.userLocation.lng] : [9.0108, 38.7613];
      activeGroupsMap = window.L.map(mapEl).setView(center, 11);
      attachMapLayers(activeGroupsMap);
      const pts = [];
      if (state.userLocation) {
        pts.push([state.userLocation.lat, state.userLocation.lng]);
        window.L.circleMarker([state.userLocation.lat, state.userLocation.lng], {
          radius: 9, color: '#1d4ed8', fillColor: '#3b82f6', fillOpacity: 0.9, weight: 2,
        }).addTo(activeGroupsMap).bindPopup(`<strong>📍 Your Location</strong><br>${esc(state.userLocation.label)}`);
      }
      for (const g of groups) {
        if (!Number.isFinite(Number(g.latitude)) || !Number.isFinite(Number(g.longitude))) continue;
        const lat = Number(g.latitude);
        const lng = Number(g.longitude);
        if (Math.abs(lat) < 0.001 && Math.abs(lng) < 0.001) continue;
        pts.push([lat, lng]);
        const title = state.lang === 'am' ? g.title_am : g.title_en;
        const dist = fmtDistance(g.distance_km);
        const m = window.L.marker([lat, lng]).addTo(activeGroupsMap);
        m.bindPopup(`
          <div class="map-popup-title">${esc(title)}</div>
          <div class="map-popup-meta">
            <span class="mono">${esc(g.code)}</span> · <strong style="color:#0f5c42">${fmtMoney(g.group_price)}</strong><br>
            ${g.paid_count}/${g.target_size} (${esc(fmtSlotsLeft(g.slots_remaining))})<br>
            📍 ${esc(g.location_name || zoneLabel(g.location_zone))}${dist ? ` · ${esc(dist)}` : ''}
          </div>
          <div style="display:flex;gap:0.3rem;flex-wrap:wrap">
            <button type="button" class="btn btn-sm btn-primary" data-mp-join="${esc(g.code)}">${g.user_join_status && g.user_join_status !== 'NONE' ? esc(t(state.lang, 'viewMyOrder')) : esc(t(state.lang, 'joinGroup'))}</button>
            <button type="button" class="btn btn-sm btn-outline" data-mp-members="${esc(g.code)}">👥</button>
          </div>
        `);
        m.on('popupopen', (ev) => {
          const el = ev.popup.getElement();
          el?.querySelector('[data-mp-join]')?.addEventListener('click', () => {
            if (g.user_join_status && g.user_join_status !== 'NONE') { state.view = 'orders'; renderApp(); }
            else openCheckoutDialog({ ...g, id: g.product_id }, g);
          });
          el?.querySelector('[data-mp-members]')?.addEventListener('click', () => openGroupMembersDialog(g.code));
        });
      }
      if (pts.length > 1) activeGroupsMap.fitBounds(pts, { padding: [36, 36], maxZoom: 14 });
      setTimeout(() => activeGroupsMap?.invalidateSize(), 150);
    }
  }
  root.querySelectorAll('[data-gsort]').forEach((b) => b.addEventListener('click', () => {
    state.groupSort = b.dataset.gsort;
    renderGroups(root);
  }));
  root.querySelectorAll('[data-open-members]').forEach((b) => b.addEventListener('click', () => {
    openGroupMembersDialog(b.dataset.openMembers);
  }));
  root.querySelectorAll('[data-view-my-order]').forEach((b) => b.addEventListener('click', () => {
    state.view = 'orders';
    renderApp();
  }));
  root.querySelectorAll('[data-grp-join]').forEach((b) => b.addEventListener('click', () => {
    const g = groups.find((x) => x.code === b.dataset.grpJoin);
    if (g) openCheckoutDialog({ ...g, id: g.product_id }, g);
  }));
  root.querySelectorAll('[data-grp-share]').forEach((b) => b.addEventListener('click', () => {
    const g = groups.find((x) => x.code === b.dataset.grpShare);
    if (g) openShareDialog(g, g.code);
  }));
}

async function renderOrders(root) {
  if (!state.user) {
    root.innerHTML = `<div class="card empty-state">
      <h2>${esc(t(state.lang, 'myOrdersTitle'))}</h2>
      <p>Sign in to view your escrow status, Delivery Confirmation OTP, payment receipts, and auto-refunds.</p>
      <button type="button" class="btn btn-primary" id="ordSignIn">Sign In</button>
    </div>`;
    root.querySelector('#ordSignIn').addEventListener('click', () => openAuthDialog('login'));
    return;
  }

  const { orders } = await api('/api/orders/my');
  root.innerHTML = `
    <div class="row-between" style="margin-block-end:0.85rem">
      <h2 style="margin:0">${esc(t(state.lang, 'myOrdersTitle'))}</h2>
    </div>
    ${orders.length === 0 ? `<div class="card empty-state"><p>${esc(t(state.lang, 'noOrders'))}</p></div>` : orders.map((o) => `
      <div class="order-card">
        <div class="row-between">
          <div>
            <strong>${esc(state.lang === 'am' ? o.title_am : o.title_en)}</strong>
            <div class="mono" style="color:var(--text-muted)">${esc(o.order_number)} · Group ${esc(o.group_code)} (${o.paid_count}/${o.target_size})</div>
          </div>
          <div class="flex-gap">
            <span class="badge ${['SETTLED'].includes(o.status) ? 'badge-ok' : ['DISPUTED', 'REFUND_FAILED', 'CANCELLED'].includes(o.status) ? 'badge-danger' : ['REFUNDED'].includes(o.status) ? 'badge-muted' : 'badge-info'}">${esc(o.status)}</span>
            ${o.payment_simulated ? '<span class="badge badge-warn">SIMULATED</span>' : ''}
          </div>
        </div>
        <div class="flex-gap" style="font-size:0.85rem;color:var(--text-muted)">
          <span>Total: <strong style="color:var(--text)">${fmtMoney(o.total_amount)}</strong></span>
          <span>Zone: ${esc(o.delivery_zone)}</span>
          <span>Method: ${esc(o.arifpay_payment_method || '—')}</span>
          ${o.arifpay_transaction_id ? `<span class="mono">Receipt: ${esc(o.arifpay_transaction_id)}</span>` : ''}
        </div>
        ${renderOrderStepper(o.status)}
        ${o.otp_locked ? `
          <div class="gateway-banner warn" style="margin:0.35rem 0;border-color:var(--danger);background:var(--danger-soft);color:#991b1b">
            🔒 <strong>${state.lang === 'am' ? 'የDelivery OTP ኮድ ተቆልፏል' : 'Delivery OTP Locked'}</strong> — ${state.lang === 'am' ? 'ብዙ የተሳሳቱ ሙከራዎች ስለተደረጉ አድሚንን ያነጋግሩ።' : 'Too many failed attempts. Contact Admin to unlock before handover.'}
          </div>
        ` : o.delivery_otp ? `
          <div class="otp-box">
            <div>
              <div style="font-size:0.78rem;font-weight:700;color:var(--primary)">${esc(t(state.lang, 'otpTitle'))}</div>
              <div style="font-size:0.72rem;color:var(--text-muted)">${esc(t(state.lang, 'otpNote'))}</div>
            </div>
            <div class="otp-digits">${esc(o.delivery_otp)}</div>
          </div>
        ` : o.status === 'ESCROW_HELD' ? `
          <div style="font-size:0.78rem;color:var(--text-muted);background:var(--surface-muted);padding:0.45rem 0.7rem;border-radius:8px">
            ⏳ ${state.lang === 'am' ? 'ቡድኑ ሲሞላ ልዩ ባለ 6 አሃዝ Delivery OTP ኮድዎ እዚህ ይታያል።' : 'Your private 6-digit Delivery OTP will appear here as soon as the group fills.'}
          </div>
        ` : ''}
        <div class="flex-gap">
          ${o.status === 'PENDING_PAYMENT' ? `<button type="button" class="btn btn-sm btn-primary" data-ver="${o.id}">${esc(t(state.lang, 'verifyPayment'))}</button>` : ''}
          ${o.status === 'PENDING_PAYMENT' && state.publicConfig?.simulator_enabled ? `<button type="button" class="btn btn-sm btn-accent" data-sim="${o.id}">${esc(t(state.lang, 'simulatePay'))}</button>` : ''}
          ${['CONFIRMED_FOR_DISPATCH', 'PICKED_UP', 'OUT_FOR_DELIVERY', 'FAILED_ATTEMPT', 'RETURN_HOLD'].includes(o.status) ? `<button type="button" class="btn btn-sm btn-danger" data-disp="${o.id}">${esc(t(state.lang, 'reportIssue'))}</button>` : ''}
          <button type="button" class="btn btn-sm btn-outline" data-open-members="${esc(o.group_code)}">👥 ${esc(t(state.lang, 'groupMembers'))} (${o.paid_count}/${o.target_size}${Number(o.group_locked_count || 0) > 0 ? ` · ${o.group_locked_count}⏳` : ''})</button>
          <button type="button" class="btn btn-sm btn-outline" data-rcpt="${o.id}">${esc(t(state.lang, 'receiptBtn'))}</button>
        </div>
      </div>
    `).join('')}
  `;

  root.querySelectorAll('[data-open-members]').forEach((b) => b.addEventListener('click', () => {
    openGroupMembersDialog(b.dataset.openMembers);
  }));

  root.querySelectorAll('[data-ver]').forEach((b) => b.addEventListener('click', async () => {
    try {
      const r = await api(`/api/orders/${b.dataset.ver}/verify-payment`, { method: 'POST' });
      toast(`Gateway: ${r.gateway_status} → Order: ${r.order_status}`);
      renderOrders(root);
    } catch (err) { toast(err.message, 'error'); }
  }));

  root.querySelectorAll('[data-sim]').forEach((b) => b.addEventListener('click', async () => {
    try {
      const r = await api(`/api/orders/${b.dataset.sim}/simulate-payment`, { method: 'POST' });
      toast(r.group_filled ? 'Group FILLED! Delivery OTP generated!' : 'Simulated payment held in escrow.');
      renderOrders(root);
    } catch (err) { toast(err.message, 'error'); }
  }));

  root.querySelectorAll('[data-disp]').forEach((b) => b.addEventListener('click', () => {
    openGenericDialog('Report Issue / Freeze Escrow', `
      <form id="dispForm">
        <p style="font-size:0.86rem;color:var(--text-muted)">Opening a dispute freezes your escrow funds until Admin review. Do NOT give your Delivery OTP.</p>
        <div class="field"><label for="dispReason">Describe the issue *</label><textarea id="dispReason" required minlength="5" placeholder="e.g. Packaging damaged or item expired"></textarea></div>
        <button type="submit" class="btn btn-danger" style="width:100%">Submit Dispute & Freeze Escrow</button>
      </form>
    `);
    document.querySelector('#dispForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        await api(`/api/orders/${b.dataset.disp}/dispute`, { method: 'POST', body: { reason: document.querySelector('#dispReason').value } });
        document.querySelector('#genericDialog').close();
        toast('Escrow frozen pending Admin dispute review.');
        renderOrders(root);
      } catch (err) { toast(err.message, 'error'); }
    });
  }));

  root.querySelectorAll('[data-rcpt]').forEach((b) => b.addEventListener('click', async () => {
    const { order } = await api(`/api/orders/${b.dataset.rcpt}`);
    openGenericDialog(`Payment Receipt — ${order.order_number}`, `
      <div class="row-between"><span>Status</span><strong>${esc(order.status)}</strong></div>
      <div class="row-between"><span>Product</span><strong>${esc(order.title_en)}</strong></div>
      <div class="row-between"><span>Group Code</span><span class="mono">${esc(order.group_code)}</span></div>
      <div class="row-between"><span>Item Wholesale</span><span>${fmtMoney(order.items_subtotal)}</span></div>
      <div class="row-between"><span>Delivery (${esc(order.delivery_zone)})</span><span>${fmtMoney(order.delivery_fee)}</span></div>
      <div class="row-between" style="border-top:1px solid var(--border);margin-top:0.4rem;padding-top:0.4rem"><strong>Total Paid</strong><strong>${fmtMoney(order.total_amount)}</strong></div>
      <hr style="border:none;border-top:1px dashed var(--border);margin:0.8rem 0" />
      <div class="mono" style="font-size:0.76rem;color:var(--text-muted)">
        ArifPay Nonce: ${esc(order.arifpay_nonce || '—')}<br>
        Session ID: ${esc(order.arifpay_session_id || '—')}<br>
        Transaction ID: ${esc(order.arifpay_transaction_id || '—')}<br>
        Simulated: ${order.payment_simulated ? 'YES' : 'NO'}
      </div>
    `);
  }));
}

async function renderProfile(root) {
  if (!state.user) {
    root.innerHTML = `<div class="card empty-state">
      <h2>${esc(t(state.lang, 'profileTitle'))}</h2>
      <p>Sign in with your phone number or open inside Telegram (@${esc(state.publicConfig?.telegram_bot_username || 'HabeshaGroupBuyBot')}) for automatic 1-tap login.</p>
      <div class="flex-gap" style="justify-content:center">
        <button type="button" class="btn btn-primary" id="profSignIn">Sign In</button>
        ${state.publicConfig?.telegram_bot_username ? `<a class="btn btn-outline" target="_blank" rel="noopener noreferrer" href="https://t.me/${esc(state.publicConfig.telegram_bot_username)}">Open in Telegram</a>` : ''}
      </div>
    </div>`;
    root.querySelector('#profSignIn').addEventListener('click', () => openAuthDialog('login'));
    return;
  }

  const notifRes = await api('/api/notifications?limit=20').catch(() => ({ notifications: [], unread_count: 0 }));
  state.unreadCount = Number(notifRes.unread_count || 0);
  updateNotifBellUI();
  const u = state.user;
  const initials = (u.full_name || 'U').slice(0, 1).toUpperCase();
  const isPlaceholderPhone = /^\+251000/.test(u.phone || '');

  root.innerHTML = `
    <div class="profile-hero">
      <div class="profile-avatar">${esc(initials)}</div>
      <div style="flex:1;min-width:0">
        <div style="font-size:1.15rem;font-weight:800">${esc(u.full_name)}</div>
        <div style="font-size:0.84rem;opacity:0.88">${esc(u.role.toUpperCase())}${u.telegram_username ? ` · @${esc(u.telegram_username)}` : ''} · ${esc(u.phone)}</div>
      </div>
      <button type="button" class="btn btn-sm btn-outline" id="profSignOut" style="background:rgba(255,255,255,0.16);color:#fff;border-color:rgba(255,255,255,0.35)">${esc(t(state.lang, 'signOut'))}</button>
    </div>

    <div class="card">
      <div class="card-header"><h3>Account & Delivery Settings</h3></div>
      <form id="profileForm">
        <div class="form-grid">
          <div class="field">
            <label for="pfName">Full Name</label>
            <input id="pfName" name="full_name" type="text" value="${esc(u.full_name)}" required />
          </div>
          <div class="field">
            <label for="pfPhone">Ethiopian Phone (telebirr / M-Pesa)</label>
            <div class="flex-gap">
              <input id="pfPhone" name="phone" type="tel" value="${isPlaceholderPhone ? '' : esc(u.phone)}" placeholder="+251911223344" style="flex:1" />
              ${window.Telegram?.WebApp?.requestContact ? `<button type="button" class="btn btn-sm btn-outline" id="pfTgPhone">Share</button>` : ''}
            </div>
            ${isPlaceholderPhone ? `<span class="hint" style="color:var(--accent-hover)">Add your real phone number so telebirr/M-Pesa checkout works.</span>` : ''}
          </div>
          <div class="field">
            <label for="pfZone">Default City / Location Zone (Unlimited)</label>
            <div class="flex-gap">
              <input id="pfZone" name="zone" type="text" value="${esc(u.zone || 'addis_ababa')}" placeholder="e.g. Addis Ababa, Adama, Hawassa..." style="flex:1" />
              <button type="button" class="btn btn-sm btn-accent" id="pfPickMapBtn">🗺️ ${esc(t(state.lang, 'pickOnMap'))}</button>
            </div>
            <input type="hidden" id="pfLat" name="latitude" value="${esc(u.latitude ?? '')}" />
            <input type="hidden" id="pfLng" name="longitude" value="${esc(u.longitude ?? '')}" />
            <input type="hidden" id="pfLocName" name="location_name" value="${esc(u.location_name ?? '')}" />
          </div>
          <div class="field">
            <label for="pfLang">Language / ቋንቋ</label>
            <select id="pfLang" name="language">
              <option value="am" ${state.lang === 'am' ? 'selected' : ''}>አማርኛ (Amharic)</option>
              <option value="en" ${state.lang === 'en' ? 'selected' : ''}>English</option>
            </select>
          </div>
        </div>
        <div class="field">
          <label for="pfAddr">Saved Delivery Address / Landmark</label>
          <input id="pfAddr" name="address" type="text" value="${esc(u.address || '')}" placeholder="e.g. Kazanchis, near Total" />
        </div>
        <button type="submit" class="btn btn-primary">${esc(t(state.lang, 'saveProfile'))}</button>
      </form>
    </div>

    <div class="card" id="custReferralCard">
      <div class="empty-state" style="padding:0.75rem">Loading referrals &amp; commission balance…</div>
    </div>

    <div class="card">
      <div class="card-header">
        <h3>🔔 ${esc(t(state.lang, 'notifTitle'))} (${notifRes.notifications.length})</h3>
        <button type="button" class="btn btn-sm btn-outline" id="openNotifCenterFromProfile">Open All</button>
      </div>
      ${notifRes.notifications.length === 0 ? `<div class="empty-state" style="padding:1rem">${esc(t(state.lang, 'noNotifs'))}</div>` : notifRes.notifications.slice(0, 6).map(renderNotifCardHtml).join('')}
    </div>
  `;

  // Async hydrate My Referrals & Commission Balance for Customer Profile
  if (u.role === 'customer') {
    api('/api/referrals/me').then((ref) => {
      const box = root.querySelector('#custReferralCard');
      if (!box) return;
      box.innerHTML = `
        <div class="card-header">
          <div>
            <h3>🎁 ${state.lang === 'am' ? 'የእኔ ግብዣ እና ኮሚሽን' : 'My Referral Link & Earnings'}</h3>
            <span class="ref-code-pill" style="margin-top:0.25rem">${esc(ref.referral_code)}</span>
          </div>
          <span class="badge ${ref.settings.enabled ? 'badge-ok' : 'badge-muted'}">
            ${ref.settings.enabled ? `${ref.settings.commission_percent}% · ${esc(ref.settings.duration)}` : 'Paused by Admin'}
          </span>
        </div>
        <div class="kpi-grid" style="grid-template-columns:repeat(auto-fit,minmax(130px,1fr))">
          <div class="kpi-card"><div class="kpi-label">Available</div><div class="kpi-value" style="color:var(--primary)">${fmtMoney(ref.wallet.available_balance)}</div></div>
          <div class="kpi-card"><div class="kpi-label">Total Earned</div><div class="kpi-value">${fmtMoney(ref.wallet.total_earned)}</div></div>
          <div class="kpi-card"><div class="kpi-label">Paid Out</div><div class="kpi-value">${fmtMoney(ref.wallet.total_paid)}</div></div>
          <div class="kpi-card"><div class="kpi-label">Invited Friends</div><div class="kpi-value">${ref.referred_customers.length}</div></div>
        </div>
        <div class="field">
          <label for="custRefWebUrl">Share Link (Web / WhatsApp / TikTok)</label>
          <div class="flex-gap">
            <input id="custRefWebUrl" type="text" readonly value="${esc(ref.links.web_url)}" style="flex:1" />
            <button type="button" class="btn btn-sm btn-primary" id="copyCustRefWeb">Copy</button>
            <a class="btn btn-sm btn-accent" target="_blank" rel="noopener noreferrer" href="https://wa.me/?text=${encodeURIComponent(`Join Hibret Gebeya with my referral link: ${ref.links.web_url}`)}">WhatsApp</a>
          </div>
        </div>
        ${ref.links.telegram_url ? `
          <div class="field">
            <label for="custRefTgUrl">Telegram Referral Link</label>
            <div class="flex-gap">
              <input id="custRefTgUrl" type="text" readonly value="${esc(ref.links.telegram_url)}" style="flex:1" />
              <button type="button" class="btn btn-sm btn-outline" id="copyCustRefTg">Copy</button>
              <a class="btn btn-sm btn-outline" target="_blank" rel="noopener noreferrer" href="https://t.me/share/url?url=${encodeURIComponent(ref.links.telegram_url)}&text=${encodeURIComponent('Join Hibret Gebeya and save together!')}">Telegram</a>
            </div>
          </div>
        ` : ''}
        <form id="custWithdrawForm" class="flex-gap" style="margin-block:0.65rem">
          <input name="amount" type="number" step="0.01" min="${ref.settings.min_withdrawal_amount}" max="${Math.max(ref.settings.min_withdrawal_amount, ref.wallet.available_balance)}" placeholder="Withdraw ETB (min ${ref.settings.min_withdrawal_amount})" style="max-width:220px" required />
          <button type="submit" class="btn btn-sm btn-primary" ${ref.wallet.available_balance < ref.settings.min_withdrawal_amount ? 'disabled' : ''}>Request Withdrawal</button>
          <span style="font-size:0.75rem;color:var(--text-muted)">Min ${fmtMoney(ref.settings.min_withdrawal_amount)} · ${esc(ref.settings.payout_mode)}</span>
        </form>
        ${ref.referred_customers.length ? `
          <div class="table-wrapper" style="margin-top:0.5rem"><table>
            <thead><tr><th>Friend</th><th>Zone</th><th>Completed Orders</th><th>Earned</th></tr></thead>
            <tbody>${ref.referred_customers.map((f) => `<tr><td>${esc(f.display_name)}</td><td>${esc(f.zone)}</td><td>${f.completed_orders}</td><td><strong>${fmtMoney(f.total_commission_earned)}</strong></td></tr>`).join('')}</tbody>
          </table></div>
        ` : `<div style="font-size:0.82rem;color:var(--text-muted)">Share your link above — earn ${ref.settings.commission_percent}% when invited friends complete Delivery OTP orders!</div>`}
      `;
      box.querySelector('#copyCustRefWeb')?.addEventListener('click', async () => {
        await navigator.clipboard?.writeText(ref.links.web_url).catch(() => {});
        toast('Referral link copied!');
      });
      box.querySelector('#copyCustRefTg')?.addEventListener('click', async () => {
        await navigator.clipboard?.writeText(ref.links.telegram_url).catch(() => {});
        toast('Telegram referral link copied!');
      });
      box.querySelector('#custWithdrawForm')?.addEventListener('submit', async (e) => {
        e.preventDefault();
        try {
          await api('/api/referrals/withdraw', { method: 'POST', body: { amount: Number(e.target.amount.value) } });
          toast('Referral withdrawal requested!');
          renderProfile(root);
        } catch (err) { toast(err.message, 'error'); }
      });
    }).catch(() => {
      const box = root.querySelector('#custReferralCard');
      if (box) box.remove();
    });
  } else {
    root.querySelector('#custReferralCard')?.remove();
  }

  root.querySelector('#openNotifCenterFromProfile')?.addEventListener('click', openNotificationCenter);
  root.querySelectorAll('[data-notif-read]').forEach((b) => b.addEventListener('click', async () => {
    const r = await api(`/api/notifications/${b.dataset.notifRead}/read`, { method: 'POST' });
    state.unreadCount = Number(r.unread_count || 0);
    renderProfile(root);
  }));
  root.querySelectorAll('[data-notif-del]').forEach((b) => b.addEventListener('click', async () => {
    const r = await api(`/api/notifications/${b.dataset.notifDel}`, { method: 'DELETE' });
    state.unreadCount = Number(r.unread_count || 0);
    renderProfile(root);
  }));
  root.querySelectorAll('[data-notif-open]').forEach((b) => b.addEventListener('click', async () => {
    await api(`/api/notifications/${b.dataset.notifOpen}/read`, { method: 'POST' }).catch(() => {});
    state.view = b.dataset.viewTarget;
    if (b.dataset.viewTarget === 'admin' && b.dataset.tabTarget) state.adminTab = b.dataset.tabTarget;
    await renderApp();
    refreshUnreadCount();
  }));

  root.querySelector('#profSignOut').addEventListener('click', () => {
    setToken('');
    state.user = null;
    toast(state.lang === 'am' ? 'ወጥተዋል።' : 'Signed out.');
    renderApp();
  });

  root.querySelector('#pfTgPhone')?.addEventListener('click', () => {
    window.Telegram?.WebApp?.requestContact?.((sent) => {
      if (sent) toast('Shared phone in Telegram chat! Re-open in a moment.');
    });
  });

  root.querySelector('#pfPickMapBtn')?.addEventListener('click', () => {
    openMapLocationPicker({
      initialLat: root.querySelector('#pfLat').value || u.latitude,
      initialLng: root.querySelector('#pfLng').value || u.longitude,
      initialLabel: root.querySelector('#pfAddr').value || u.location_name || u.address,
      initialZone: root.querySelector('#pfZone').value || u.zone,
      onSelect: (loc) => {
        root.querySelector('#pfZone').value = loc.zone;
        root.querySelector('#pfAddr').value = loc.label;
        root.querySelector('#pfLat').value = loc.lat;
        root.querySelector('#pfLng').value = loc.lng;
        root.querySelector('#pfLocName').value = loc.label;
        saveUserLocation(loc);
        toast(`Map pin ready: ${loc.label}`);
      },
    });
  });

  root.querySelector('#profileForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = e.target;
    try {
      const payload = {
        full_name: f.full_name.value.trim(),
        zone: f.zone.value.trim() || 'addis_ababa',
        language: f.language.value,
        address: f.address.value.trim(),
        location_name: f.location_name?.value || f.address.value.trim(),
      };
      if (f.latitude?.value && f.longitude?.value) {
        payload.latitude = Number(f.latitude.value);
        payload.longitude = Number(f.longitude.value);
      }
      if (f.phone.value.trim()) {
        payload.phone = f.phone.value.trim();
        payload.telebirr_phone = f.phone.value.trim();
      }
      const res = await api('/api/auth/profile', { method: 'PUT', body: payload });
      state.user = res.user;
      state.zone = res.user.zone;
      state.lang = res.user.language;
      localStorage.setItem('hgb_zone', state.zone);
      localStorage.setItem('hgb_lang', state.lang);
      toast('Profile updated!');
      renderApp();
    } catch (err) {
      toast(err.message, 'error');
    }
  });
}

async function renderApp() {
  // Enforce guest & role-based route access so unnecessary views cannot be opened
  if (!state.user && state.view !== 'shop') {
    state.view = 'shop';
  } else if (state.user) {
    const allowed = getAllowedViewsForUser(state.user);
    if (!allowed.includes(state.view)) {
      state.view = allowed[0] || 'shop';
    }
  }
  updateChromeText();
  const root = document.querySelector('#viewRoot');
  const helpers = { toast, openGenericDialog, openAuthDialog, refreshPublicConfig, renderApp };
  root.innerHTML = `<div class="loading-wrap"><progress aria-label="Loading" class="loading-spinner"></progress><span>${state.lang === 'am' ? 'በመጫን ላይ…' : 'Loading…'}</span></div>`;
  try {
    if (state.view === 'shop') await renderShop(root);
    else if (state.view === 'groups') await renderGroups(root);
    else if (state.view === 'orders') await renderOrders(root);
    else if (state.view === 'profile') await renderProfile(root);
    else if (state.view === 'vendor') await renderVendorPanel(root, state, helpers);
    else if (state.view === 'affiliate') await renderAffiliatePanel(root, state, helpers);
    else if (state.view === 'admin') await renderAdminPanel(root, state, helpers);
  } catch (err) {
    root.innerHTML = `<div class="card empty-state"><p style="color:var(--danger)">${esc(err.message)}</p></div>`;
  }
}

// Live ticking countdowns every second
setInterval(() => {
  document.querySelectorAll('.countdown[data-expires]').forEach((el) => {
    el.textContent = fmtCountdown(el.dataset.expires);
  });
}, 1000);

// Navigation wiring
document.querySelectorAll('[data-view]').forEach((btn) => {
  btn.addEventListener('click', () => {
    haptic('light');
    state.view = btn.dataset.view;
    renderApp();
    window.scrollTo({ top: 0, behavior: 'smooth' });
  });
});

document.querySelector('#brandHomeBtn').addEventListener('click', () => {
  haptic('light');
  state.view = 'shop';
  renderApp();
});

document.querySelectorAll('.lang-toggle button').forEach((btn) => {
  btn.addEventListener('click', () => {
    haptic('light');
    state.lang = btn.dataset.lang;
    localStorage.setItem('hgb_lang', state.lang);
    renderApp();
  });
});

document.querySelector('#notifBellBtn')?.addEventListener('click', openNotificationCenter);

// Poll role-based unread notification badge every 15 seconds while signed in
setInterval(() => {
  if (state.user) refreshUnreadCount();
}, 15000);

async function bootstrap() {
  try {
    // Full Telegram Mini-App initialization (theme, haptics, BackButton, initData auth)
    const tg = window.Telegram?.WebApp;
    if (tg) {
      tg.ready();
      tg.expand();
      if (tg.initData && tg.initData.length > 0) {
        state.isTgMiniApp = true;
      }
      const tp = tg.themeParams || {};
      if (tp.bg_color) document.documentElement.style.setProperty('--bg', tp.bg_color);
      if (tp.secondary_bg_color) document.documentElement.style.setProperty('--surface', tp.secondary_bg_color);
      if (tp.text_color) document.documentElement.style.setProperty('--text', tp.text_color);
      if (tp.hint_color) document.documentElement.style.setProperty('--text-muted', tp.hint_color);
      if (tg.BackButton) {
        tg.BackButton.onClick(() => {
          const openDlg = document.querySelector('dialog[open]');
          if (openDlg) openDlg.close();
          else if (state.view !== 'shop') {
            state.view = 'shop';
            renderApp();
          }
        });
      }
      if (tg.initData && !getToken()) {
        try {
          const sp = tg.initDataUnsafe?.start_param || '';
          const r = await api('/api/auth/telegram', {
            method: 'POST',
            body: { initData: tg.initData, referral_code: sp.startsWith('ref_') ? sp.slice(4) : null },
          });
          setToken(r.token);
          state.user = r.user;
        } catch (_) {}
      }
    }

    await refreshPublicConfig();

    if (getToken()) {
      try {
        const me = await api('/api/auth/me');
        state.user = me.user;
        await refreshUnreadCount();
      } catch {
        setToken('');
      }
    }

    const params = new URLSearchParams(location.search);
    const startParam = tg?.initDataUnsafe?.start_param || '';

    // Capture incoming Affiliate (?aff=CODE) or Customer Referral (?ref=CODE) links
    const affCode = params.get('aff') || (startParam.startsWith('aff_') ? startParam.slice(4) : '');
    const refCode = params.get('ref') || (startParam.startsWith('ref_') ? startParam.slice(4) : '');
    if (affCode) {
      state.pendingRefCode = affCode.trim().toUpperCase();
      state.pendingRefType = 'affiliate';
      localStorage.setItem('hgb_ref_code', state.pendingRefCode);
      localStorage.setItem('hgb_ref_type', 'affiliate');
    } else if (refCode) {
      state.pendingRefCode = refCode.trim().toUpperCase();
      state.pendingRefType = 'customer';
      localStorage.setItem('hgb_ref_code', state.pendingRefCode);
      localStorage.setItem('hgb_ref_type', 'customer');
    }

    if (params.get('payment') === 'success') {
      toast('Returned from ArifPay checkout! Click Verify Payment to confirm escrow.');
      state.view = 'orders';
    } else if (['orders', 'groups', 'profile', 'vendor', 'affiliate', 'admin'].includes(params.get('view'))) {
      state.view = params.get('view');
    }

    await renderApp();

    if (!state.user && (affCode || refCode)) {
      openAuthDialog('register', {
        defaultRole: affCode ? 'vendor' : 'customer',
        referralCode: affCode || refCode,
      });
    }

    // Handle deep links: ?group=CODE, ?product=ID, or Telegram start_param (group_CODE / prod_ID)
    const groupCode = params.get('group') || (startParam.startsWith('group_') ? startParam.slice(6) : '');
    const productId = params.get('product') || (startParam.startsWith('prod_') ? startParam.slice(5) : '');
    if (groupCode) {
      try {
        const locQs = locationQueryString();
        const { group } = await api(`/api/groups/${encodeURIComponent(groupCode)}${locQs ? `?${locQs}` : ''}`);
        const { product } = await api(`/api/products/${group.product_id}${locQs ? `?${locQs}` : ''}`);
        if (product && group.status === 'OPEN') {
          if (state.user) openCheckoutDialog(product, group);
          else await openProductDetail(group.product_id);
        }
      } catch (_) {}
    } else if (productId) {
      try {
        await openProductDetail(productId);
      } catch (_) {}
    }
    return;
  } catch (err) {
    toast(err.message, 'error');
  }
  await renderApp();
}

bootstrap();
