import { MS_PER_DAY, getCurrentTimeInTimezone, getTimezoneDateParts } from './time.js';

const CATEGORY_SEPARATOR_REGEX = /[\/，,\s]+/;

// 匯率以 CNY 為基準，數值代表「1 CNY 可兌換多少該幣別」。
// Frankfurter 未提供 TWD，因此以保守的兜底匯率補上；API 失敗時亦使用此表。
// 注意：這是寫死在程式碼裡的舊匯率，只能當兜底，
// 使用時必須透過 getRatesInfo 標示 source:'fallback'／stale:true，
// 不能假裝它是即時匯率。
const FALLBACK_RATES = {
  CNY: 1,
  USD: 0.1433,
  HKD: 1.1111,
  TWD: 4.55,
  JPY: 22.73,
  EUR: 0.1225,
  GBP: 0.1064,
  KRW: 189.4,
  TRY: 4.45
};

/**
 * 取得匯率並附帶來源／新鮮度，讓呼叫端可以誠實標示。
 * source: 'live'（剛從 API 抓到）、'cache'（24 小時內快取）、'fallback'（API 失敗用的兜底舊匯率）。
 */
async function getRatesInfo(env) {
  const CACHE_KEY = 'SYSTEM_EXCHANGE_RATES_TWD_V2';
  const CACHE_TTL = 86400000; // 24 小時

  try {
    const cached = await env.SUBSCRIPTIONS_KV.get(CACHE_KEY, { type: 'json' });
    const now = Date.now();
    if (
      cached && Number.isFinite(cached.ts) && cached.ts <= now &&
      now - cached.ts < CACHE_TTL && cached.rates &&
      typeof cached.rates === 'object' && !Array.isArray(cached.rates)
    ) {
      return { rates: cached.rates, source: 'cache', fetchedAt: cached.ts, stale: false };
    }
    const response = await fetch('https://api.frankfurter.dev/v1/latest?base=CNY');
    if (response.ok) {
      const data = await response.json();
      const apiRates = data?.rates && typeof data.rates === 'object' && !Array.isArray(data.rates)
        ? data.rates
        : {};
      const newRates = {
        ...FALLBACK_RATES,
        ...apiRates,
        'CNY': 1
      };
      const fetchedAt = Date.now();

      await env.SUBSCRIPTIONS_KV.put(CACHE_KEY, JSON.stringify({
        ts: fetchedAt,
        rates: newRates
      }));

      return { rates: newRates, source: 'live', fetchedAt, stale: false };
    } else {
      console.warn('[匯率] API 請求失敗，改用備用匯率');
    }
  } catch (error) {
    console.error('[匯率] 取得匯率時發生錯誤：', error);
  }
  return { rates: FALLBACK_RATES, source: 'fallback', fetchedAt: null, stale: true };
}

async function getDynamicRates(env) {
  const info = await getRatesInfo(env);
  return info.rates;
}

function convertToTWD(amount, currency, rates) {
  const numericAmount = Number(amount);
  if (!Number.isFinite(numericAmount) || numericAmount <= 0) return 0;
  const code = String(currency || 'TWD').toUpperCase();
  if (code === 'TWD') return numericAmount;
  const sourceRate = rates ? Number(rates[code]) : NaN;
  const twdRate = rates ? Number(rates.TWD) : NaN;
  // 缺少有效匯率時回傳 null，讓呼叫端明確知道這筆沒換算到、
  // 不要計入總額；絕對不要默默把外幣金額當台幣加總。
  if (!Number.isFinite(sourceRate) || sourceRate <= 0 || !Number.isFinite(twdRate) || twdRate <= 0) return null;
  // rates 是每 1 CNY 可兌換的外幣數量，先換算回 CNY 再換算成 TWD。
  return (numericAmount / sourceRate) * twdRate;
}

function calculateMonthlyExpense(subscriptions, timezone, rates) {
  const now = getCurrentTimeInTimezone(timezone);
  const parts = getTimezoneDateParts(now, timezone);
  const currentYear = parts.year;
  const currentMonth = parts.month;

  // 缺匯率的幣別不計入總額，記下來讓儀表板標示「匯率缺失」。
  const missingCurrencies = new Set();
  let amount = 0;
  subscriptions.forEach(sub => {
    const paymentHistory = sub.paymentHistory || [];
    paymentHistory.forEach(payment => {
      if (!payment.amount || payment.amount <= 0) return;
      const paymentDate = new Date(payment.date);
      // 無效日期不能交給 getTimezoneDateParts：該函式會以現在時間作為通用備援，
      // 否則損壞的付款紀錄可能被誤算進本月或今年的支出。
      if (Number.isNaN(paymentDate.getTime())) return;
      const paymentParts = getTimezoneDateParts(paymentDate, timezone);
      if (paymentParts.year === currentYear && paymentParts.month === currentMonth) {
        const converted = convertToTWD(payment.amount, sub.currency, rates);
        if (converted == null) missingCurrencies.add(String(sub.currency || 'TWD').toUpperCase());
        else amount += converted;
      }
    });
  });

  const lastMonth = currentMonth === 1 ? 12 : currentMonth - 1;
  const lastMonthYear = currentMonth === 1 ? currentYear - 1 : currentYear;
  let lastMonthAmount = 0;
  subscriptions.forEach(sub => {
    const paymentHistory = sub.paymentHistory || [];
    paymentHistory.forEach(payment => {
      if (!payment.amount || payment.amount <= 0) return;
      const paymentDate = new Date(payment.date);
      // 無效日期不能交給 getTimezoneDateParts：該函式會以現在時間作為通用備援，
      // 否則損壞的付款紀錄可能被誤算進本月或今年的支出。
      if (Number.isNaN(paymentDate.getTime())) return;
      const paymentParts = getTimezoneDateParts(paymentDate, timezone);
      if (paymentParts.year === lastMonthYear && paymentParts.month === lastMonth) {
        const converted = convertToTWD(payment.amount, sub.currency, rates);
        if (converted == null) missingCurrencies.add(String(sub.currency || 'TWD').toUpperCase());
        else lastMonthAmount += converted;
      }
    });
  });

  let trend = 0;
  let trendDirection = 'flat';
  if (lastMonthAmount > 0) {
    trend = Math.round(((amount - lastMonthAmount) / lastMonthAmount) * 100);
    if (trend > 0) trendDirection = 'up';
    else if (trend < 0) trendDirection = 'down';
  } else if (amount > 0) {
    trend = 100;
    trendDirection = 'up';
  }
  return { amount, trend: Math.abs(trend), trendDirection, missingCurrencies: [...missingCurrencies] };
}

function calculateYearlyExpense(subscriptions, timezone, rates) {
  const now = getCurrentTimeInTimezone(timezone);
  const parts = getTimezoneDateParts(now, timezone);
  const currentYear = parts.year;

  const missingCurrencies = new Set();
  let amount = 0;
  subscriptions.forEach(sub => {
    const paymentHistory = sub.paymentHistory || [];
    paymentHistory.forEach(payment => {
      if (!payment.amount || payment.amount <= 0) return;
      const paymentDate = new Date(payment.date);
      // 無效日期不能交給 getTimezoneDateParts：該函式會以現在時間作為通用備援，
      // 否則損壞的付款紀錄可能被誤算進本月或今年的支出。
      if (Number.isNaN(paymentDate.getTime())) return;
      const paymentParts = getTimezoneDateParts(paymentDate, timezone);
      if (paymentParts.year === currentYear) {
        const converted = convertToTWD(payment.amount, sub.currency, rates);
        if (converted == null) missingCurrencies.add(String(sub.currency || 'TWD').toUpperCase());
        else amount += converted;
      }
    });
  });

  const monthlyAverage = amount / parts.month;
  return { amount, monthlyAverage, missingCurrencies: [...missingCurrencies] };
}

function getRecentPayments(subscriptions, timezone) {
  const now = getCurrentTimeInTimezone(timezone);
  const sevenDaysAgo = new Date(now.getTime() - 7 * MS_PER_DAY);
  const recentPayments = [];
  subscriptions.forEach(sub => {
    const paymentHistory = sub.paymentHistory || [];
    paymentHistory.forEach(payment => {
      if (!payment.amount || payment.amount <= 0) return;
      const paymentDate = new Date(payment.date);
      if (paymentDate >= sevenDaysAgo && paymentDate <= now) {
        recentPayments.push({
          name: sub.name,
          amount: payment.amount,
          currency: sub.currency || 'TWD',
          customType: sub.customType,
          paymentDate: payment.date,
          note: payment.note
        });
      }
    });
  });
  return recentPayments.sort((a, b) => new Date(b.paymentDate) - new Date(a.paymentDate));
}

function getUpcomingRenewals(subscriptions, timezone) {
  const now = getCurrentTimeInTimezone(timezone);
  const sevenDaysLater = new Date(now.getTime() + 7 * MS_PER_DAY);
  return subscriptions
    .filter(sub => {
      if (!sub.isActive) return false;
      const renewalDate = new Date(sub.expiryDate);
      return renewalDate >= now && renewalDate <= sevenDaysLater;
    })
    .map(sub => {
      const renewalDate = new Date(sub.expiryDate);
      const daysUntilRenewal = Math.ceil((renewalDate - now) / MS_PER_DAY);
      return {
        name: sub.name,
        amount: sub.amount || 0,
        currency: sub.currency || 'TWD',
        customType: sub.customType,
        renewalDate: sub.expiryDate,
        daysUntilRenewal
      };
    })
    .sort((a, b) => a.daysUntilRenewal - b.daysUntilRenewal);
}

function getExpenseByType(subscriptions, timezone, rates) {
  const now = getCurrentTimeInTimezone(timezone);
  const parts = getTimezoneDateParts(now, timezone);
  const currentYear = parts.year;
  const typeMap = {};
  const missingCurrencies = new Set();
  let total = 0;
  subscriptions.forEach(sub => {
    const paymentHistory = sub.paymentHistory || [];
    paymentHistory.forEach(payment => {
      if (!payment.amount || payment.amount <= 0) return;
      const paymentDate = new Date(payment.date);
      // 無效日期不能交給 getTimezoneDateParts：該函式會以現在時間作為通用備援，
      // 否則損壞的付款紀錄可能被誤算進本月或今年的支出。
      if (Number.isNaN(paymentDate.getTime())) return;
      const paymentParts = getTimezoneDateParts(paymentDate, timezone);
      if (paymentParts.year === currentYear) {
        const type = sub.customType || '未分類';
        const amountTWD = convertToTWD(payment.amount, sub.currency, rates);
        if (amountTWD == null) {
          missingCurrencies.add(String(sub.currency || 'TWD').toUpperCase());
          return;
        }
        typeMap[type] = (typeMap[type] || 0) + amountTWD;
        total += amountTWD;
      }
    });
  });

  // 仍回傳陣列（前端直接用），缺失幣別掛在回傳陣列的 missingCurrencies 屬性上。
  const result = Object.entries(typeMap)
    .map(([type, amount]) => ({
      type,
      amount,
      percentage: total > 0 ? Math.round((amount / total) * 100) : 0
    }))
    .sort((a, b) => b.amount - a.amount);
  result.missingCurrencies = [...missingCurrencies];
  return result;
}

function getExpenseByCategory(subscriptions, timezone, rates) {
  const now = getCurrentTimeInTimezone(timezone);
  const parts = getTimezoneDateParts(now, timezone);
  const currentYear = parts.year;

  const categoryMap = {};
  const missingCurrencies = new Set();
  let total = 0;
  subscriptions.forEach(sub => {
    const paymentHistory = sub.paymentHistory || [];
    paymentHistory.forEach(payment => {
      if (!payment.amount || payment.amount <= 0) return;
      const paymentDate = new Date(payment.date);
      // 無效日期不能交給 getTimezoneDateParts：該函式會以現在時間作為通用備援，
      // 否則損壞的付款紀錄可能被誤算進本月或今年的支出。
      if (Number.isNaN(paymentDate.getTime())) return;
      const paymentParts = getTimezoneDateParts(paymentDate, timezone);
      if (paymentParts.year === currentYear) {
        const categories = sub.category ? sub.category.split(CATEGORY_SEPARATOR_REGEX).filter(c => c.trim()) : ['未分類'];
        const amountTWD = convertToTWD(payment.amount, sub.currency, rates);
        if (amountTWD == null) {
          missingCurrencies.add(String(sub.currency || 'TWD').toUpperCase());
          return;
        }

        categories.forEach(category => {
          const cat = category.trim() || '未分類';
          categoryMap[cat] = (categoryMap[cat] || 0) + amountTWD / categories.length;
        });
        total += amountTWD;
      }
    });
  });

  // 仍回傳陣列（前端直接用），缺失幣別掛在回傳陣列的 missingCurrencies 屬性上。
  const result = Object.entries(categoryMap)
    .map(([category, amount]) => ({
      category,
      amount,
      percentage: total > 0 ? Math.round((amount / total) * 100) : 0
    }))
    .sort((a, b) => b.amount - a.amount);
  result.missingCurrencies = [...missingCurrencies];
  return result;
}

export {
  FALLBACK_RATES,
  getDynamicRates,
  getRatesInfo,
  convertToTWD,
  calculateMonthlyExpense,
  calculateYearlyExpense,
  getRecentPayments,
  getUpcomingRenewals,
  getExpenseByType,
  getExpenseByCategory
};
