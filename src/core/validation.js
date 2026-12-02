// @ts-check
/**
 * 訂閱資料驗證（批次 1：資料正確性）
 *
 * 規則（白話）：
 * - 續訂週期單位只能是 day／month／year，週期數必須是 ≥1 的整數
 * - 金額可以是 null（免費／未知），但只要是數字就必須是有限數且 ≥0
 * - 幣別必須是 ISO 4217 三碼大寫（例如 TWD、USD、JPY）
 * - 自動續訂補齊最多 120 個週期，超過就回錯，不要靜默截斷（與
 *   scheduler.js 的國曆上限一致；農曆排程是 60，這裡取較寬的 120，
 *   因為建立／更新是使用者主動操作，排程是背景補齊）
 *
 * 注意：欄位「沒填」不算錯——沒填週期就用預設（1 個月），沒填金額
 * 就是免費／未知（null）。只有「有填但不合法」才回 400。
 */

/** @type {readonly string[]} */
export const VALID_PERIOD_UNITS = ['day', 'month', 'year'];

/** 自動續訂補齊的週期上限（個數） */
export const MAX_RENEW_PERIODS = 120;

/** ISO 4217 幣別代碼（字母碼） */
export const ISO_4217_CURRENCIES = new Set([
  'AED', 'AFN', 'ALL', 'AMD', 'ANG', 'AOA', 'ARS', 'AUD', 'AWG', 'AZN',
  'BAM', 'BBD', 'BDT', 'BGN', 'BHD', 'BIF', 'BMD', 'BND', 'BOB', 'BRL',
  'BSD', 'BTN', 'BWP', 'BYN', 'BZD', 'CAD', 'CDF', 'CHF', 'CLP', 'CNY',
  'COP', 'CRC', 'CUC', 'CUP', 'CVE', 'CZK', 'DJF', 'DKK', 'DOP', 'DZD',
  'EGP', 'ERN', 'ETB', 'EUR', 'FJD', 'FKP', 'GBP', 'GEL', 'GHS', 'GIP',
  'GMD', 'GNF', 'GTQ', 'GYD', 'HKD', 'HNL', 'HRK', 'HTG', 'HUF', 'IDR',
  'ILS', 'INR', 'IQD', 'IRR', 'ISK', 'JMD', 'JOD', 'JPY', 'KES', 'KGS',
  'KHR', 'KMF', 'KPW', 'KRW', 'KWD', 'KYD', 'KZT', 'LAK', 'LBP', 'LKR',
  'LRD', 'LSL', 'LYD', 'MAD', 'MDL', 'MGA', 'MKD', 'MMK', 'MNT', 'MOP',
  'MRU', 'MUR', 'MVR', 'MWK', 'MXN', 'MYR', 'MZN', 'NAD', 'NGN', 'NIO',
  'NOK', 'NPR', 'NZD', 'OMR', 'PAB', 'PEN', 'PGK', 'PHP', 'PKR', 'PLN',
  'PYG', 'QAR', 'RON', 'RSD', 'RUB', 'RWF', 'SAR', 'SBD', 'SCR', 'SDG',
  'SEK', 'SGD', 'SHP', 'SLE', 'SLL', 'SOS', 'SRD', 'SSP', 'STN', 'SYP',
  'SZL', 'THB', 'TJS', 'TMT', 'TND', 'TOP', 'TRY', 'TTD', 'TWD', 'TZS',
  'UAH', 'UGX', 'USD', 'UYU', 'UZS', 'VES', 'VND', 'VUV', 'WST', 'XAF',
  'XCD', 'XOF', 'XPF', 'YER', 'ZAR', 'ZMW', 'ZWL'
]);

/**
 * 驗證金額：null／undefined 表示免費／未知（合法）；其餘必須是有限數且 ≥0。
 *
 * @param {any} amount
 * @returns {string | null} 不合法時回傳錯誤訊息，合法回 null
 */
export function validateAmount(amount) {
  if (amount === undefined || amount === null) return null;
  if (typeof amount !== 'number' || !Number.isFinite(amount) || amount < 0) {
    return '金額必須是 ≥ 0 的數字（免費／未知請留空）';
  }
  return null;
}

/**
 * 驗證幣別：沒填不算錯；有填必須是 ISO 4217 三碼大寫。
 *
 * @param {any} currency
 * @returns {string | null}
 */
export function validateCurrency(currency) {
  if (currency === undefined || currency === null || currency === '') return null;
  if (typeof currency !== 'string' || !ISO_4217_CURRENCIES.has(currency)) {
    return '幣別必須是 ISO 4217 代碼（例如 TWD、USD、JPY）';
  }
  return null;
}

/**
 * 驗證續訂週期：沒填不算錯（用預設 1 個月）；有填則單位必須是
 * day／month／year，週期數必須是 ≥1 的整數。
 *
 * @param {any} periodValue
 * @param {any} periodUnit
 * @returns {string | null}
 */
export function validatePeriod(periodValue, periodUnit) {
  if (periodUnit !== undefined && periodUnit !== null && periodUnit !== '') {
    if (!VALID_PERIOD_UNITS.includes(periodUnit)) {
      return '續訂週期單位必須是 day、month 或 year';
    }
  }
  if (periodValue !== undefined && periodValue !== null && periodValue !== '') {
    if (typeof periodValue !== 'number' || !Number.isInteger(periodValue) || periodValue < 1) {
      return '續訂週期數必須是 ≥ 1 的整數';
    }
  }
  return null;
}

/**
 * 一次驗證訂閱輸入的週期／金額／幣別（建立、更新、還原共用）。
 * 只驗「有填」的欄位，沒填的用預設值，不算錯。
 *
 * @param {any} input 訂閱物件（建立／更新／備份條目）
 * @returns {string | null} 不合法時回傳第一個錯誤訊息，合法回 null
 */
export function validateSubscriptionInput(input) {
  if (!input || typeof input !== 'object') return '訂閱資料格式無效';
  return (
    validatePeriod(input.periodValue, input.periodUnit) ||
    validateAmount(input.amount) ||
    validateCurrency(input.currency)
  );
}
