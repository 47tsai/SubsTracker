// @ts-check
/**
 * 批次 1 測試：續訂驗證＋上限、金額驗證進還原、getConfig 容錯、
 * 還原快照＋驗證、mergeConfig allowlist。
 */
import { describe, it, expect, beforeEach } from 'vitest';
// @ts-ignore
import { env } from 'cloudflare:test';

import app from '../../src/app.js';
import { generateJWT } from '../../src/core/auth.js';
import {
  validateAmount,
  validateCurrency,
  validatePeriod,
  validateSubscriptionInput
} from '../../src/core/validation.js';
import { getConfig } from '../../src/data/config.js';
import { getKVJson } from '../../src/data/kv.js';
import * as subRepo from '../../src/data/subscriptions.repo.js';
import {
  createRestoreSnapshot,
  listRestoreSnapshots
} from '../../src/api/handlers/backup.js';

async function clearKv() {
  const list = await env.SUBSCRIPTIONS_KV.list();
  await Promise.all(list.keys.map((k) => env.SUBSCRIPTIONS_KV.delete(k.name)));
}

// 測試用登入：直接放一枚測試 JWT_SECRET，再用它簽 session token。
// 不走帳密登入（舊帳密登入已由 Chi Auth 取代，getConfig 還會刪掉舊帳密欄位）。
async function loginCookie() {
  await env.SUBSCRIPTIONS_KV.put(
    'config',
    JSON.stringify({ JWT_SECRET: 'test-jwt-secret', TIMEZONE: 'Asia/Shanghai' })
  );
  const token = await generateJWT('chi-owner', 'test-jwt-secret');
  return 'token=' + token;
}

function validSub(overrides = {}) {
  return {
    name: 'Test',
    expiryDate: '2027-06-01T00:00:00.000Z',
    periodValue: 1,
    periodUnit: 'month',
    amount: 100,
    currency: 'TWD',
    autoRenew: false,
    ...overrides
  };
}

async function postSubscription(cookie, body) {
  return app.request('/api/subscriptions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie },
    body: JSON.stringify(body)
  }, env);
}

function validBackup(overrides = {}) {
  return {
    format: 'substracker-backup',
    version: 1,
    subscriptions: [
      {
        id: 'b1',
        name: 'BackupSub',
        expiryDate: '2027-06-01T00:00:00.000Z',
        periodValue: 1,
        periodUnit: 'month',
        amount: 50,
        currency: 'TWD'
      }
    ],
    ...overrides
  };
}

async function postRestore(cookie, body) {
  return app.request('/api/restore', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie },
    body: JSON.stringify(body)
  }, env);
}

beforeEach(clearKv);

describe('驗證 helper（單元）', () => {
  it('合法輸入全部通過，金額 null（免費／未知）也合法', () => {
    expect(validateSubscriptionInput(validSub())).toBeNull();
    expect(validateSubscriptionInput(validSub({ amount: null }))).toBeNull();
    expect(validateSubscriptionInput(validSub({ amount: 0 }))).toBeNull();
    expect(validateSubscriptionInput({ name: 'x', expiryDate: '2027-01-01' })).toBeNull();
  });

  it('非法週期單位／週期數要擋', () => {
    expect(validatePeriod(1, 'week')).toMatch('day、month 或 year');
    expect(validatePeriod(0, 'month')).toMatch('≥ 1 的整數');
    expect(validatePeriod(-1, 'month')).toMatch('≥ 1 的整數');
    expect(validatePeriod(1.5, 'month')).toMatch('≥ 1 的整數');
    expect(validatePeriod('1', 'month')).toMatch('≥ 1 的整數');
  });

  it('非法金額要擋：負數、字串、NaN、無限大', () => {
    expect(validateAmount(-5)).toMatch('≥ 0');
    expect(validateAmount('abc')).toMatch('≥ 0');
    expect(validateAmount(NaN)).toMatch('≥ 0');
    expect(validateAmount(Infinity)).toMatch('≥ 0');
    expect(validateAmount(null)).toBeNull();
    expect(validateAmount(undefined)).toBeNull();
  });

  it('非法幣別要擋：非 ISO 4217、小寫', () => {
    expect(validateCurrency('XXX')).toMatch('ISO 4217');
    expect(validateCurrency('twd')).toMatch('ISO 4217');
    expect(validateCurrency('TWD')).toBeNull();
    expect(validateCurrency('USD')).toBeNull();
    expect(validateCurrency('JPY')).toBeNull();
  });
});

describe('建立／更新訂閱的驗證（API）', () => {
  it('週期單位 week、週期數 0／-1／1.5 都回 400', async () => {
    const cookie = await loginCookie();
    for (const bad of [
      { periodUnit: 'week' },
      { periodValue: 0 },
      { periodValue: -1 },
      { periodValue: 1.5 }
    ]) {
      const res = await postSubscription(cookie, validSub(bad));
      expect(res.status).toBe(400);
    }
  });

  it('金額 -5／字串都回 400，金額 null 回 201', async () => {
    const cookie = await loginCookie();
    for (const bad of [{ amount: -5 }, { amount: 'abc' }]) {
      const res = await postSubscription(cookie, validSub(bad));
      expect(res.status).toBe(400);
    }
    const ok = await postSubscription(cookie, validSub({ amount: null }));
    expect(ok.status).toBe(201);
  });

  it('幣別 XXX／小寫 twd 回 400', async () => {
    const cookie = await loginCookie();
    for (const bad of [{ currency: 'XXX' }, { currency: 'twd' }]) {
      const res = await postSubscription(cookie, validSub(bad));
      expect(res.status).toBe(400);
    }
  });

  it('到期日過期太久（10 年前、月繳）補齊超過 120 個週期要回錯，不是靜默截斷', async () => {
    const cookie = await loginCookie();
    const res = await postSubscription(
      cookie,
      validSub({ expiryDate: '2016-01-01T00:00:00.000Z', autoRenew: true })
    );
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.message).toMatch('120');
  });

  it('到期日過期太久（2020 年、日繳）也要回錯', async () => {
    const cookie = await loginCookie();
    const res = await postSubscription(
      cookie,
      validSub({
        expiryDate: '2020-01-01T00:00:00.000Z',
        periodValue: 1,
        periodUnit: 'day',
        autoRenew: true
      })
    );
    expect(res.status).toBe(400);
  });

  it('更新時金額 -5／週期單位 week 回 400', async () => {
    const cookie = await loginCookie();
    const created = await postSubscription(cookie, validSub());
    expect(created.status).toBe(201);
    const { subscription } = await created.json();
    for (const bad of [{ amount: -5 }, { periodUnit: 'week' }]) {
      const res = await app.request(`/api/subscriptions/${subscription.id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ ...validSub(), ...bad })
      }, env);
      expect(res.status).toBe(400);
    }
  });
});

describe('getConfig 容錯', () => {
  it('KV 裡的 config 是壞 JSON 時不拋錯、回預設設定', async () => {
    await env.SUBSCRIPTIONS_KV.put('config', '{this is not json');
    const config = await getConfig(env);
    expect(config.TIMEZONE).toBe('Asia/Taipei');
    expect(config.JWT_SECRET).toBeTruthy();
  });
});

describe('還原驗證與 allowlist', () => {
  it('備份裡金額 -5／週期 week／幣別 XXX，整筆還原拒絕 400', async () => {
    const cookie = await loginCookie();
    for (const badSub of [
      { amount: -5 },
      { periodUnit: 'week' },
      { periodValue: 0 },
      { currency: 'XXX' }
    ]) {
      const res = await postRestore(cookie, {
        backup: validBackup({ subscriptions: [{ ...validBackup().subscriptions[0], ...badSub }] }),
        mode: 'merge'
      });
      expect(res.status).toBe(400);
    }
  });

  it('備份設定裡的未知 key 不寫入，已知 key（TIMEZONE）正常還原', async () => {
    const cookie = await loginCookie();
    const res = await postRestore(cookie, {
      backup: validBackup({ config: { TIMEZONE: 'Asia/Tokyo', UNKNOWN_FOO: 'x' } }),
      mode: 'merge'
    });
    expect(res.status).toBe(200);
    const cfgRes = await app.request('/api/config', { headers: { Cookie: cookie } }, env);
    const cfg = await cfgRes.json();
    expect(cfg.TIMEZONE).toBe('Asia/Tokyo');
    expect(cfg.UNKNOWN_FOO).toBeUndefined();
  });
});

describe('還原快照', () => {
  it('覆寫還原前會留快照，快照裡是還原前的舊資料', async () => {
    const cookie = await loginCookie();
    await subRepo.save(env, {
      id: 'old1',
      name: 'OldSub',
      expiryDate: '2027-06-01T00:00:00.000Z'
    });
    const res = await postRestore(cookie, { backup: validBackup(), mode: 'replace' });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.snapshotKey).toMatch(/^backup:snapshot:/);

    const snap = await getKVJson(env, body.snapshotKey, null);
    expect(snap.subscriptions).toHaveLength(1);
    expect(snap.subscriptions[0].name).toBe('OldSub');

    const after = await subRepo.listAll(env);
    expect(after).toHaveLength(1);
    expect(after[0].name).toBe('BackupSub');
  });

  it('用 snapshotKey 可以把資料還原回快照那一刻', async () => {
    const cookie = await loginCookie();
    await subRepo.save(env, {
      id: 'old1',
      name: 'OldSub',
      expiryDate: '2027-06-01T00:00:00.000Z'
    });
    const first = await postRestore(cookie, { backup: validBackup(), mode: 'replace' });
    const { snapshotKey } = await first.json();

    const back = await postRestore(cookie, { snapshotKey });
    expect(back.status).toBe(200);
    const after = await subRepo.listAll(env);
    expect(after).toHaveLength(1);
    expect(after[0].name).toBe('OldSub');
  });

  it('快照只留最近 3 份', async () => {
    const cookie = await loginCookie();
    for (let i = 0; i < 4; i++) {
      const res = await postRestore(cookie, {
        backup: validBackup({
          subscriptions: [{ ...validBackup().subscriptions[0], id: `b${i}`, name: `Sub${i}` }]
        }),
        mode: 'replace'
      });
      expect(res.status).toBe(200);
    }
    const snaps = await listRestoreSnapshots(env);
    expect(snaps).toHaveLength(3);
  });

  it('createRestoreSnapshot 直接呼叫也會留快照', async () => {
    await subRepo.save(env, {
      id: 's1',
      name: 'One',
      expiryDate: '2027-06-01T00:00:00.000Z'
    });
    const key = await createRestoreSnapshot(env);
    expect(key).toMatch(/^backup:snapshot:/);
    const snaps = await listRestoreSnapshots(env);
    expect(snaps).toHaveLength(1);
    expect(snaps[0].subscriptions).toBe(1);
  });
});
