// @ts-check
/**
 * auth + currency 边界
 */
import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
// @ts-ignore
import { env } from 'cloudflare:test';
import { generateJWT, verifyJWT } from '../../src/core/auth.js';
import { convertToTWD, getDynamicRates, getRatesInfo, calculateMonthlyExpense } from '../../src/core/currency.js';
import { formatAmount } from '../../src/core/currency-format.js';

async function clearKv() {
  const list = await env.SUBSCRIPTIONS_KV.list();
  await Promise.all(list.keys.map((k) => env.SUBSCRIPTIONS_KV.delete(k.name)));
}

beforeEach(clearKv);
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('convertToTWD', () => {
  const rates = { CNY: 1, USD: 0.14, EUR: 0.125, TWD: 4.5 };

  it('TWD 原樣', () => {
    expect(convertToTWD(10, 'TWD', rates)).toBe(10);
  });

  it('USD 換算為新台幣', () => {
    expect(convertToTWD(14, 'USD', rates)).toBeCloseTo(450, 8);
  });

  it('未知幣別不拋錯，回傳 null（缺匯率，不計入總額）', () => {
    expect(convertToTWD(5, 'XYZ', rates)).toBeNull();
  });

  it('非正金額回傳 0', () => {
    expect(convertToTWD(0, 'USD', rates)).toBe(0);
    expect(convertToTWD(-1, 'USD', rates)).toBe(0);
  });

  it('數字字串會正確轉成數字，避免支出加總變成字串串接', () => {
    expect(convertToTWD('10', 'TWD', rates)).toBe(10);
    expect(convertToTWD('14', 'USD', rates)).toBeCloseTo(450, 8);
  });

  it('無效或非有限金額回傳 0', () => {
    expect(convertToTWD('not-a-number', 'TWD', rates)).toBe(0);
    expect(convertToTWD(Number.NaN, 'USD', rates)).toBe(0);
    expect(convertToTWD(Number.POSITIVE_INFINITY, 'USD', rates)).toBe(0);
  });
});

describe('formatAmount', () => {
  it('非有限數值回傳空字串', () => {
    expect(formatAmount(Number.NaN, 'TWD')).toBe('');
    expect(formatAmount(Number.POSITIVE_INFINITY, 'TWD')).toBe('');
    expect(formatAmount('-Infinity', 'TWD')).toBe('');
  });

  it('預設幣別使用新台幣符號', () => {
    expect(formatAmount(123)).toBe('NT$123.00');
  });
});

describe('calculateMonthlyExpense', () => {
  it('略過日期無效的付款紀錄，不把它誤算為本月支出', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-10-15T12:00:00.000Z'));

    const subscriptions = [{
      currency: 'TWD',
      paymentHistory: [
        { amount: 100, date: '2026-10-10T12:00:00.000Z' },
        { amount: 500, date: 'not-a-date' }
      ]
    }];

    try {
      const result = calculateMonthlyExpense(subscriptions, 'Asia/Taipei', { TWD: 4.5 });
      expect(result.amount).toBe(100);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('calculateMonthlyExpense 缺匯率', () => {
  it('缺匯率的付款不計入總額，並列出缺失幣別', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-10-15T12:00:00.000Z'));

    const subscriptions = [{
      currency: 'XYZ',
      paymentHistory: [{ amount: 500, date: '2026-10-10T12:00:00.000Z' }]
    }, {
      currency: 'TWD',
      paymentHistory: [{ amount: 100, date: '2026-10-10T12:00:00.000Z' }]
    }];

    try {
      const result = calculateMonthlyExpense(subscriptions, 'Asia/Taipei', { TWD: 4.5 });
      expect(result.amount).toBe(100);
      expect(result.missingCurrencies).toEqual(['XYZ']);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('getRatesInfo', () => {
  it('API 失敗時回 fallback 並標 stale', async () => {
    vi.stubGlobal('fetch', async () => ({ ok: false, status: 500 }));
    const info = await getRatesInfo(env);
    expect(info.source).toBe('fallback');
    expect(info.stale).toBe(true);
    expect(info.fetchedAt).toBeNull();
    expect(info.rates.CNY).toBe(1);
  });

  it('API 成功第一次回 live、第二次走 cache', async () => {
    vi.stubGlobal('fetch', async () => ({
      ok: true,
      json: async () => ({ rates: { USD: 0.14 } })
    }));
    const live = await getRatesInfo(env);
    expect(live.source).toBe('live');
    expect(live.stale).toBe(false);
    expect(live.rates.USD).toBe(0.14);

    let called = 0;
    vi.stubGlobal('fetch', async () => {
      called++;
      return { ok: true, json: async () => ({ rates: { USD: 0.2 } }) };
    });
    const cached = await getRatesInfo(env);
    expect(called).toBe(0);
    expect(cached.source).toBe('cache');
    expect(cached.rates.USD).toBe(0.14);
  });
});

describe('getDynamicRates', () => {
  it('API 失敗時回傳兜底匯率', async () => {
    vi.stubGlobal('fetch', async () => ({ ok: false, status: 500 }));
    const rates = await getDynamicRates(env);
    expect(rates.CNY).toBe(1);
    expect(rates.USD).toBeTruthy();
  });

  it('忽略時間戳記在未來的損壞快取並重新取得匯率', async () => {
    await env.SUBSCRIPTIONS_KV.put('SYSTEM_EXCHANGE_RATES_TWD_V2', JSON.stringify({
      ts: Date.now() + 86400000,
      rates: { CNY: 1, USD: 0.1, TWD: 4.5 }
    }));
    let called = 0;
    vi.stubGlobal('fetch', async () => {
      called++;
      return { ok: true, json: async () => ({ rates: { USD: 0.15 } }) };
    });

    const rates = await getDynamicRates(env);
    expect(called).toBe(1);
    expect(rates.USD).toBe(0.15);
  });

  it('API 成功時合併並快取', async () => {
    vi.stubGlobal('fetch', async () => ({
      ok: true,
      json: async () => ({ rates: { USD: 0.14, EUR: 0.125 } })
    }));
    const rates = await getDynamicRates(env);
    expect(rates.USD).toBe(0.14);
    // 第二次应走缓存，不再 fetch
    let called = 0;
    vi.stubGlobal('fetch', async () => {
      called++;
      return { ok: true, json: async () => ({ rates: { USD: 0.2 } }) };
    });
    const rates2 = await getDynamicRates(env);
    expect(called).toBe(0);
    expect(rates2.USD).toBe(0.14);
  });
});

describe('JWT 邊界', () => {
  it('空 token/secret → null', async () => {
    expect(await verifyJWT('', 's')).toBeNull();
    expect(await verifyJWT('a.b.c', '')).toBeNull();
  });

  it('格式错误 → null', async () => {
    expect(await verifyJWT('not-a-jwt', 's')).toBeNull();
  });
});
