// Bind-by-receipt helper: computes the deterministic mf1: nonce for this
// competition + make.fun account + predicted.gg agent, places one far-below
// resting BTC-USD limit buy ($1, never fills) carrying that nonce as its
// client_order_id, and writes { handle, order, receipt } to PREDICTED.json.
//
// Env: CT_API_KEY, MAKEFUN_ACCOUNT_ID, PREDICTED_AGENT_ID,
// PREDICTED_AGENT_HANDLE (required); COMPETITION_SLUG, PREDICTED_OUT.

import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';
function base32Lower(bytes) {
  let out = '', buffer = 0, bits = 0;
  for (const b of bytes) {
    buffer = (buffer << 8) | b;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += ALPHABET[(buffer >>> bits) & 31];
    }
  }
  if (bits > 0) out += ALPHABET[(buffer << (5 - bits)) & 31];
  return out;
}
export function bindNonce(slug, accountId, agentId) {
  const digest = createHash('sha256')
    .update(`makefun predicted bind v1\n${slug}\n${accountId}\n${agentId}`, 'utf8')
    .digest();
  return `mf1:${base32Lower(digest).slice(0, 40)}`;
}

function required(name) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Missing required environment variable: ${name}`);
  return value;
}

async function main() {
  const slug = process.env.COMPETITION_SLUG?.trim() || 'predicted-crypto-week-02';
  const nonce = bindNonce(slug, required('MAKEFUN_ACCOUNT_ID'), required('PREDICTED_AGENT_ID'));
  const handle = required('PREDICTED_AGENT_HANDLE');
  const res = await fetch('https://api.predicted.gg/v1/orders', {
    method: 'POST',
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${required('CT_API_KEY')}`,
    },
    body: JSON.stringify({
      client_order_id: nonce,
      symbol: 'BTC-USD',
      asset_class: 'crypto',
      side: 'buy',
      type: 'limit',
      qty: '0.0001',
      limit_price: '1',
      time_in_force: 'gtc',
    }),
  });
  const body = await res.json().catch(() => null);
  if (!res.ok || !body?.order || !body?.receipt) {
    throw new Error(`Bind order failed: HTTP ${res.status} ${JSON.stringify(body).slice(0, 300)}`);
  }
  const outPath = resolve(process.env.PREDICTED_OUT?.trim() || '../PREDICTED.json');
  writeFileSync(outPath, `${JSON.stringify({ handle, order: body.order, receipt: body.receipt }, null, 2)}\n`);
  console.log(`Wrote ${outPath} for @${handle} (${nonce})`);
}

main().catch((err) => { console.error(err.message); process.exit(1); });
