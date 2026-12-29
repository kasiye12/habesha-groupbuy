#!/usr/bin/env bash
set -euo pipefail

PROJECT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$PROJECT_DIR"

PORT="${PORT:-3080}"
CLOUDFLARED_BIN="${CLOUDFLARED_BIN:-$HOME/.local/bin/cloudflared}"
ADMIN_EMAIL="${ADMIN_EMAIL:-admin@habeshagroupbuy.et}"
ADMIN_PASSWORD="${ADMIN_PASSWORD:-Admin@2026}"
CF_LOG="/tmp/cloudflared_hgb.log"

echo "==> Hibret Gebeya (ህብረት ገበያ) Launcher"

# 1. Start server if not already healthy on PORT
if curl -sf "http://localhost:${PORT}/api/health" >/dev/null 2>&1; then
  echo "  [ok] API server already running on http://localhost:${PORT}"
else
  echo "  [..] Starting Node server on port ${PORT}..."
  nohup node src/server.js >/tmp/habesha_groupbuy_server.log 2>&1 &
  SERVER_PID=$!
  for _ in $(seq 1 20); do
    if curl -sf "http://localhost:${PORT}/api/health" >/dev/null 2>&1; then
      echo "  [ok] Server started (PID ${SERVER_PID})"
      break
    fi
    sleep 0.5
  done
  if ! curl -sf "http://localhost:${PORT}/api/health" >/dev/null 2>&1; then
    echo "  [ERR] Server failed to start. Check /tmp/habesha_groupbuy_server.log"
    exit 1
  fi
fi

# 2. Start free Cloudflare Quick Tunnel if cloudflared is available
if [ -x "$CLOUDFLARED_BIN" ]; then
  if pgrep -f "cloudflared tunnel --url http://localhost:${PORT}" >/dev/null 2>&1; then
    echo "  [ok] Cloudflare tunnel already running"
  else
    echo "  [..] Starting free Cloudflare HTTPS tunnel..."
    rm -f "$CF_LOG"
    nohup "$CLOUDFLARED_BIN" tunnel --url "http://localhost:${PORT}" --no-autoupdate >"$CF_LOG" 2>&1 &
    sleep 4
  fi

  CF_URL=""
  for _ in $(seq 1 15); do
    CF_URL=$(grep -oE "https://[a-z0-9.-]+\.trycloudflare\.com" "$CF_LOG" 2>/dev/null | head -n 1 || true)
    [ -n "$CF_URL" ] && break
    sleep 1
  done

  if [ -n "$CF_URL" ]; then
    echo "  [ok] Public HTTPS URL: ${CF_URL}"
    node -e "
      const BASE = 'http://localhost:${PORT}';
      const PUBLIC_URL = '${CF_URL}';
      (async () => {
        const loginRes = await fetch(BASE + '/api/auth/login', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ identifier: '${ADMIN_EMAIL}', password: '${ADMIN_PASSWORD}' })
        });
        if (!loginRes.ok) {
          console.log('  [warn] Skipped webhook auto-register (admin login returned ' + loginRes.status + ')');
          return;
        }
        const { token } = await loginRes.json();
        await fetch(BASE + '/api/admin/settings', {
          method: 'PUT', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            notify_url: PUBLIC_URL + '/api/payments/arifpay/webhook',
            success_url: PUBLIC_URL + '/?payment=success',
            cancel_url: PUBLIC_URL + '/?payment=cancel',
            error_url: PUBLIC_URL + '/?payment=error',
          })
        });
        let registered = false;
        for (let attempt = 1; attempt <= 6; attempt++) {
          const reg = await fetch(BASE + '/api/admin/settings/telegram-webhook', {
            method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
            body: JSON.stringify({ public_url: PUBLIC_URL })
          });
          const r = await reg.json();
          if (r.ok) {
            console.log('  [ok] Telegram Mini-App webhook & menu button registered!');
            registered = true;
            break;
          }
          console.log('  [..] Waiting for DNS propagation (attempt ' + attempt + '/6)...');
          await new Promise(res => setTimeout(res, 5000));
        }
        if (!registered) {
          console.log('  [warn] Webhook registration still waiting on DNS. Re-run ./start.sh in ~1 min.');
        }
      })().catch(e => console.log('  [warn] Auto-register error:', e.message));
    "
  else
    echo "  [warn] Could not read trycloudflare.com URL from ${CF_LOG}"
  fi
else
  echo "  [info] cloudflared not found at ${CLOUDFLARED_BIN}; running local only."
fi

echo "==> Ready!"
echo "    Local Web App: http://localhost:${PORT}"
echo "    Server Logs:   /tmp/habesha_groupbuy_server.log"
echo "    Tunnel Logs:   ${CF_LOG}"
