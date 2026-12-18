// @ts-check
/**
 * 批次 2（安全／誠實）＋收尾包測試
 * - 安全標頭、跨站 Origin 拒絕、還原限流
 * - JWT：alg 驗證、exp 必填、常數時間比較
 * - JWT_SECRET 優先讀 Worker Secret，不寫回 KV
 * - 匯率缺失回 null（不默默當台幣加總）
 * - 舊備份髒資料：可救的正規化、救不回的逐筆略過並回報
 * - dashboard／config 頁有 escapeHtml 且使用者欄位有跳脫
 */
import { describe, it, expect, beforeEach } from 'vitest';
// @ts-ignore
import { env } from 'cloudflare:test';

import app from '../../src/app.js';
import { generateJWT, verifyJWT, timingSafeEqual } from '../../src/core/auth.js';
import { convertToTWD } from '../../src/core/currency.js';
import { checkRateLimit } from '../../src/core/rate-limit.js';
import { getConfig, setConfig } from '../../src/data/config.js';
import * as subRepo from '../../src/data/subscriptions.repo.js';
import { dashboardPage, configPage, adminPage } from '../../src/views/pages.js';

async function clearKv() {
  const list = await env.SUBSCRIPTIONS_KV.list();
  await Promise.all(list.keys.map((k) => env.SUBSCRIPTIONS_KV.delete(k.name)));
}

async function seedConfigAndCookie() {
  await env.SUBSCRIPTIONS_KV.put(
    'config',
    JSON.stringify({ JWT_SECRET: 'test-jwt-secret', TIMEZONE: 'Asia/Taipei' })
  );
  const token = await generateJWT('chi-owner', 'test-jwt-secret');
  return 'token=' + token;
}

/** 用正確 secret 簽任意 header/payload（測 alg／exp 邊界） */
async function signToken(header, payload, secret) {
  const input = btoa(JSON.stringify(header)) + '.' + btoa(JSON.stringify(payload));
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(input));
  const hex = Array.from(new Uint8Array(sig))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
  return input + '.' + hex;
}

beforeEach(clearKv);

describe('JWT 收尾', () => {
  it('正常 token 通過，含 iat/exp', async () => {
    const token = await generateJWT('chi-owner', 's3cret');
    const payload = await verifyJWT(token, 's3cret');
    expect(payload.username).toBe('chi-owner');
    expect(payload.exp).toBeGreaterThan(payload.iat);
  });

  it('alg 不是 HS256（none 混淆）→ 拒絕，即使簽章正確', async () => {
    const exp = Math.floor(Date.now() / 1000) + 3600;
    const token = await signToken({ alg: 'none', typ: 'JWT' }, { username: 'x', exp }, 's3cret');
    expect(await verifyJWT(token, 's3cret')).toBeNull();
  });

  it('缺 exp → 拒絕（永不過期的 token 不接受）', async () => {
    const token = await signToken({ alg: 'HS256', typ: 'JWT' }, { username: 'x' }, 's3cret');
    expect(await verifyJWT(token, 's3cret')).toBeNull();
  });

  it('exp 已過期 → 拒絕', async () => {
    const exp = Math.floor(Date.now() / 1000) - 10;
    const token = await signToken({ alg: 'HS256', typ: 'JWT' }, { username: 'x', exp }, 's3cret');
    expect(await verifyJWT(token, 's3cret')).toBeNull();
  });

  it('timingSafeEqual 基本正確性', () => {
    expect(timingSafeEqual('abc', 'abc')).toBe(true);
    expect(timingSafeEqual('abc', 'abd')).toBe(false);
    expect(timingSafeEqual('abc', 'abcd')).toBe(false);
    expect(timingSafeEqual('', '')).toBe(true);
    expect(timingSafeEqual('', 'a')).toBe(false);
  });
});

describe('JWT_SECRET Worker Secret 優先', () => {
  it('env 有 JWT_SECRET 時用 env 的，且不把值寫進 KV', async () => {
    const envWithSecret = { ...env, JWT_SECRET: 'env-secret-value' };
    const cfg = await getConfig(envWithSecret);
    expect(cfg.JWT_SECRET).toBe('env-secret-value');
    const raw = await env.SUBSCRIPTIONS_KV.get('config');
    expect(raw == null || !raw.includes('env-secret-value')).toBe(true);
  });

  it('setConfig 在 env secret 模式下不把 JWT_SECRET 存回 KV', async () => {
    const envWithSecret = { ...env, JWT_SECRET: 'env-secret-value' };
    await setConfig(envWithSecret, { JWT_SECRET: 'env-secret-value', TIMEZONE: 'Asia/Tokyo' });
    const raw = await env.SUBSCRIPTIONS_KV.get('config');
    expect(raw).not.toContain('env-secret-value');
    expect(JSON.parse(raw).TIMEZONE).toBe('Asia/Tokyo');
  });

  it('env 沒設 secret 時維持 KV 行為（相容現有部署）', async () => {
    await env.SUBSCRIPTIONS_KV.put('config', JSON.stringify({ JWT_SECRET: 'kv-secret' }));
    const cfg = await getConfig(env);
    expect(cfg.JWT_SECRET).toBe('kv-secret');
  });
});

describe('安全標頭與 Origin', () => {
  it('回應帶安全標頭', async () => {
    const res = await app.request('/', {}, env);
    expect(res.headers.get('X-Frame-Options')).toBe('DENY');
    expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(res.headers.get('Content-Security-Policy')).toContain("frame-ancestors 'none'");
  });

  it('跨站 Origin 的寫入 POST → 403', async () => {
    const cookie = await seedConfigAndCookie();
    const res = await app.request(
      '/api/restore',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: cookie,
          Origin: 'https://evil.example.com'
        },
        body: JSON.stringify({ backup: { subscriptions: [] }, mode: 'merge' })
      },
      env
    );
    expect(res.status).toBe(403);
  });
});

describe('限流', () => {
  it('超過上限回 allowed=false 與 retryAfter', async () => {
    for (let i = 0; i < 5; i++) {
      const r = await checkRateLimit(env, 'restore', 'tester', 5);
      expect(r.allowed).toBe(true);
    }
    const blocked = await checkRateLimit(env, 'restore', 'tester', 5);
    expect(blocked.allowed).toBe(false);
    expect(blocked.retryAfter).toBeGreaterThan(0);
  });
});

describe('匯率誠實', () => {
  it('缺匯率回 null，不默默把外幣當台幣', () => {
    expect(convertToTWD(100, 'USD', { TWD: 4.5 })).toBeNull();
    expect(convertToTWD(100, 'TWD', {})).toBe(100);
  });
});

describe('舊備份髒資料還原', () => {
  const dirtyBackup = {
    format: 'substracker-backup',
    version: 1,
    subscriptions: [
      // 可救：金額字串、幣別小寫、週期字串、單位大小寫
      {
        id: 'dirty-ok',
        name: '  舊訂閱  ',
        expiryDate: '2026-12-01T00:00:00.000Z',
        amount: '299',
        currency: 'twd',
        periodValue: '1',
        periodUnit: 'Month',
        isActive: true
      },
      // 救不回：缺 name
      { id: 'bad-1', expiryDate: '2026-12-01T00:00:00.000Z' },
      // 救不回：金額負數
      {
        id: 'bad-2',
        name: '負金額',
        expiryDate: '2026-12-01T00:00:00.000Z',
        amount: -5,
        currency: 'TWD'
      },
      // 重複 id
      {
        id: 'dirty-ok',
        name: '重複',
        expiryDate: '2026-12-01T00:00:00.000Z',
        isActive: true
      }
    ],
    reminderRules: {}
  };

  it('合併模式：可救的正規化匯入，壞的逐筆略過並回報', async () => {
    const cookie = await seedConfigAndCookie();
    const res = await app.request(
      '/api/restore',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ backup: dirtyBackup, mode: 'merge' })
      },
      env
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.stats.subscriptions).toBe(1);
    expect(body.stats.skipped).toBe(3);
    expect(body.skipped.map((s) => s.id)).toEqual(['bad-1', 'bad-2', 'dirty-ok']);
    const all = await subRepo.listAll(env);
    expect(all).toHaveLength(1);
    expect(all[0].amount).toBe(299);
    expect(all[0].currency).toBe('TWD');
    expect(all[0].periodValue).toBe(1);
    expect(all[0].periodUnit).toBe('month');
    expect(all[0].name).toBe('舊訂閱');
  });

  it('覆寫模式有壞條目 → 400 不動現有資料；allowPartial 才部分還原', async () => {
    const cookie = await seedConfigAndCookie();
    await subRepo.save(env, {
      id: 'keep-me',
      name: 'Keep',
      expiryDate: '2026-09-01T00:00:00.000Z',
      isActive: true
    });
    const res = await app.request(
      '/api/restore',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ backup: dirtyBackup, mode: 'replace' })
      },
      env
    );
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.skipped).toHaveLength(3);
    expect((await subRepo.listAll(env)).map((s) => s.id)).toEqual(['keep-me']);

    const res2 = await app.request(
      '/api/restore',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ backup: dirtyBackup, mode: 'replace', allowPartial: true })
      },
      env
    );
    expect(res2.status).toBe(200);
    expect((await subRepo.listAll(env)).map((s) => s.id)).toEqual(['dirty-ok']);
  });

  it('全部條目都不合法 → 400 附清單', async () => {
    const cookie = await seedConfigAndCookie();
    const res = await app.request(
      '/api/restore',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({
          backup: { format: 'substracker-backup', version: 1, subscriptions: [{ id: 'x' }] },
          mode: 'merge'
        })
      },
      env
    );
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.skipped).toHaveLength(1);
  });
});

describe('頁面跳脫', () => {
  it('dashboard 有 escapeHtml 且訂閱名稱／分類有跳脫', () => {
    const html = dashboardPage();
    expect(html).toContain('function escapeHtml');
    expect(html).toContain('${escapeHtml(s.name)}');
    expect(html).toContain('${escapeHtml(item.category)}');
    expect(html).not.toContain('<div class="list-item-name">${s.name}</div>');
  });

  it('config 有 escapeHtml，admin 的 data-id 與 onclick 參數有跳脫', () => {
    expect(configPage).toContain('function escapeHtml');
    expect(adminPage).toContain('escapeHtml(subscription.id)');
    expect(adminPage).toContain('escapeJsArg(subscription.id)');
    expect(adminPage).not.toContain("data-id=\"' + subscription.id + '\"");
  });
});
