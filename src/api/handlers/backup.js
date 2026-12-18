// @ts-check
/**
 * 設定與資料備份／還原
 *
 * GET  /api/backup?includeSecrets=0|1
 * POST /api/restore  body: { backup, mode: 'merge'|'replace', includeSecrets?: boolean }
 *
 * 設計原則：
 * - 預設匯出不包含金鑰／密碼，避免備份檔案外洩
 * - JWT_SECRET 永不匯出，匯入時也不會覆寫（避免工作階段意外失效；更換環境後請重新登入）
 * - 訂閱與 reminder_rules 會一併匯出，確保多條提醒規則可完整遷移
 */
import { getConfig, setConfig, DEFAULT_CONFIG } from '../../data/config.js';
import * as subRepo from '../../data/subscriptions.repo.js';
import * as remindersRepo from '../../data/reminders.repo.js';
import { getCategories } from '../../data/categories.js';
import { getKVJson, putKVJson } from '../../data/kv.js';
import { SECRET_FIELDS } from './config.js';
import { VERSION } from './extras.js';
import { validateSubscriptionInput } from '../../core/validation.js';

const BACKUP_FORMAT = 'substracker-backup';
const BACKUP_VERSION = 1;

/** 還原快照的 KV key 前綴（key 後面接 ISO 時間戳） */
const SNAPSHOT_PREFIX = 'backup:snapshot:';
/** 快照最多保留份數（不含正在建立的這一份） */
const MAX_SNAPSHOTS = 3;

/**
 * 設定 allowlist：只有這些 key 可以從備份寫進現有設定。
 * 其他 key（例如備份檔被動過手腳塞進來的未知設定）一律忽略並記 log，
 * 避免備份檔把任意設定寫進站台。
 */
const KNOWN_CONFIG_KEYS = new Set([
  ...Object.keys(DEFAULT_CONFIG),
  ...SECRET_FIELDS,
  'JWT_SECRET',
  'ADMIN_PASSWORD'
]);

/** 永不匯出／覆寫的欄位 */
const NEVER_EXPORT_FIELDS = ['JWT_SECRET', 'ADMIN_PASSWORD'];

/**
 * @param {any} data
 * @param {number} [status]
 */
function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' }
  });
}

/**
 * @param {any} config
 * @param {boolean} includeSecrets
 */
function buildExportConfig(config, includeSecrets) {
  /** @type {Record<string, any>} */
  const out = { ...config };
  delete out.JWT_SECRET;

  if (!includeSecrets) {
    delete out.ADMIN_PASSWORD;
    for (const key of SECRET_FIELDS) {
      if (key in out) out[key] = '';
    }
  } else {
    // 即使選擇匯出金鑰，也不會匯出 JWT_SECRET
    delete out.JWT_SECRET;
  }

  return out;
}

/**
 * GET /api/backup
 *
 * @param {Request} request
 * @param {{ SUBSCRIPTIONS_KV: KVNamespace }} env
 */
export async function handleExportBackup(request, env) {
  try {
    const url = new URL(request.url);
    const includeSecrets =
      url.searchParams.get('includeSecrets') === '1' ||
      url.searchParams.get('includeSecrets') === 'true';

    const config = await getConfig(env);
    const categories = await getCategories(env);
    const subscriptions = await subRepo.listAll(env);

    /** @type {Record<string, any[]>} */
    const reminderRules = {};
    for (const sub of subscriptions) {
      if (!sub || !sub.id) continue;
      let rules = await remindersRepo.listForSubscription(env, sub.id);
      if (rules.length === 0) {
        rules = [remindersRepo.legacyFieldToRule(sub)];
      }
      reminderRules[sub.id] = rules;
    }

    // 匯出資料不會附帶執行階段產生的額外欄位
    const cleanSubs = subscriptions.map((sub) => {
      const { reminderRules: _rr, reminderRulesSummary: _rs, ...rest } = sub || {};
      return rest;
    });

    const backup = {
      format: BACKUP_FORMAT,
      version: BACKUP_VERSION,
      appVersion: VERSION,
      exportedAt: new Date().toISOString(),
      includeSecrets,
      config: buildExportConfig(config, includeSecrets),
      categories,
      subscriptions: cleanSubs,
      reminderRules
    };

    return new Response(JSON.stringify(backup, null, 2), {
      status: 200,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Disposition': `attachment; filename="substracker-backup-${new Date()
          .toISOString()
          .slice(0, 10)}.json"`
      }
    });
  } catch (error) {
    console.error('[backup] 匯出失敗：', error);
    return json(
      { success: false, message: '匯出失敗：' + (error && error.message ? error.message : String(error)) },
      500
    );
  }
}

/**
 * 驗證備份結構
 * @param {any} raw
 * @returns {{ ok: true, backup: any } | { ok: false, message: string }}
 */
/**
 * @param {any} sub
 * @param {number} index
 * @returns {string|null} 錯誤訊息
 */
function validateSubscriptionEntry(sub, index) {
  if (!sub || typeof sub !== 'object') {
    return `subscriptions[${index}] 不是物件`;
  }
  if (typeof sub.id !== 'string' || !sub.id.trim()) {
    return `subscriptions[${index}] 缺少有效的 ID`;
  }
  if (typeof sub.name !== 'string' || !sub.name.trim()) {
    return `subscriptions[${index}] 缺少 name 欄位`;
  }
  if (!sub.expiryDate || Number.isNaN(new Date(sub.expiryDate).getTime())) {
    return `subscriptions[${index}] 缺少有效的到期日期 expiryDate`;
  }
  // 週期／金額／幣別不合法的條目由 validateBackup 逐筆略過並回報，
  // 不再整份備份拒絕（舊備份有一筆髒資料就全還原不了）。
  // 金額 null 是合法的（免費／未知），只驗「有填的數字」。
  const inputError = validateSubscriptionInput(sub);
  if (inputError) {
    return `subscriptions[${index}] ${inputError}`;
  }
  return null;
}

/**
 * 舊備份常見的「髒但可救」格式先正規化，不要整筆拒絕：
 * 金額／週期數是數字字串、幣別小寫、週期單位大小寫混雜、id 是數字。
 * 救不回來的條目逐筆略過並回報清單，其餘照常還原。
 * @param {any} sub
 * @returns {any}
 */
function sanitizeSubscriptionEntry(sub) {
  if (!sub || typeof sub !== 'object' || Array.isArray(sub)) return sub;
  const out = { ...sub };
  if (typeof out.id === 'number' && Number.isFinite(out.id)) out.id = String(out.id);
  if (typeof out.id === 'string') out.id = out.id.trim();
  if (typeof out.name === 'string') out.name = out.name.trim();
  if (typeof out.amount === 'string') {
    out.amount = out.amount.trim() === '' ? null : Number(out.amount);
  }
  if (typeof out.periodValue === 'string' && out.periodValue.trim() !== '') {
    out.periodValue = Number(out.periodValue);
  }
  if (typeof out.periodUnit === 'string') out.periodUnit = out.periodUnit.trim().toLowerCase();
  if (typeof out.currency === 'string') out.currency = out.currency.trim().toUpperCase();
  return out;
}

function validateBackup(raw) {
  if (!raw || typeof raw !== 'object') {
    return { ok: false, message: '備份內容不是有效的 JSON 物件' };
  }
  if (raw.format && raw.format !== BACKUP_FORMAT) {
    return { ok: false, message: `不支援的備份格式：${raw.format}` };
  }
  if (raw.version != null && Number(raw.version) > BACKUP_VERSION) {
    return { ok: false, message: `備份版本過新（${raw.version}），請先升級應用程式再匯入` };
  }
  if (!Array.isArray(raw.subscriptions)) {
    return { ok: false, message: '備份缺少 subscriptions 陣列' };
  }
  if (raw.reminderRules != null && typeof raw.reminderRules !== 'object') {
    return { ok: false, message: 'reminderRules 必須是物件' };
  }
  // 逐筆驗證：壞條目略過並列清單，不要一筆髒資料擋掉整份舊備份。
  const valid = [];
  const skipped = [];
  const seenIds = new Set();
  for (let i = 0; i < raw.subscriptions.length; i++) {
    const entry = sanitizeSubscriptionEntry(raw.subscriptions[i]);
    const err = validateSubscriptionEntry(entry, i);
    if (err) {
      skipped.push({ index: i, id: entry && entry.id ? String(entry.id) : null, message: err });
      continue;
    }
    if (seenIds.has(entry.id)) {
      skipped.push({ index: i, id: entry.id, message: `subscriptions[${i}] id 與前面重複，已略過` });
      continue;
    }
    seenIds.add(entry.id);
    valid.push(entry);
  }
  return { ok: true, backup: { ...raw, subscriptions: valid }, skipped };
}

/**
 * 合併設定：預設不會以空值覆寫金鑰；只有 includeSecrets 啟用時才會寫入非空金鑰
 *
 * @param {any} current
 * @param {any} incoming
 * @param {boolean} includeSecrets
 */
function mergeConfig(current, incoming, includeSecrets) {
  if (!incoming || typeof incoming !== 'object') return current;

  /** @type {Record<string, any>} */
  const next = { ...current };

  for (const [key, value] of Object.entries(incoming)) {
    if (NEVER_EXPORT_FIELDS.includes(key) || key === 'JWT_SECRET') continue;

    // 不在 allowlist 的 key 直接忽略（並記 log），備份檔不能亂塞設定。
    if (!KNOWN_CONFIG_KEYS.has(key)) {
      console.warn(`[backup] 還原設定：忽略未知 key「${key}」`);
      continue;
    }

    if (SECRET_FIELDS.includes(key) || key === 'ADMIN_PASSWORD') {
      if (!includeSecrets) continue;
      if (typeof value === 'string' && value.trim() !== '') {
        next[key] = value;
      }
      continue;
    }

    if (value !== undefined) {
      next[key] = value;
    }
  }

  // 一律保留現有 JWT
  next.JWT_SECRET = current.JWT_SECRET;
  return next;
}

/**
 * 還原前快照：把「現在」的訂閱＋提醒規則＋分類＋設定（不含 JWT_SECRET，
 * 還原時本來就不覆寫 JWT）原樣存一份到 KV，key 是
 * `backup:snapshot:<時間戳>`，只保留最近 3 份。
 *
 * 用途：replaceAll 是「先刪全部再寫」，中途失敗資料就沒了；
 * 有快照至少能用同一支 /api/restore（body 帶 snapshotKey）手動還原回來。
 * 目前不做自動回滾——自動回滾一旦誤判反而會把好的資料蓋掉，
 * 先留快照＋人工確認。
 *
 * @param {{ SUBSCRIPTIONS_KV: KVNamespace }} env
 * @returns {Promise<string>} 快照的 KV key
 */
export async function createRestoreSnapshot(env) {
  const subscriptions = await subRepo.listAll(env);
  /** @type {Record<string, any[]>} */
  const reminderRules = {};
  for (const sub of subscriptions) {
    if (!sub || !sub.id) continue;
    reminderRules[sub.id] = await remindersRepo.listForSubscription(env, sub.id);
  }
  const categories = await getCategories(env);
  const rawConfig = await getKVJson(env, 'config', null);
  const config =
    rawConfig && typeof rawConfig === 'object' && !Array.isArray(rawConfig) ? rawConfig : {};

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  // 隨機尾碼：同一毫秒內連續還原兩次也不會撞 key。
  const key = `${SNAPSHOT_PREFIX}${stamp}-${Math.random().toString(36).slice(2, 8)}`;
  const snapshot = {
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    appVersion: VERSION,
    exportedAt: new Date().toISOString(),
    snapshot: true,
    config: buildExportConfig(config, true),
    categories,
    subscriptions,
    reminderRules
  };
  await putKVJson(env, key, snapshot);

  // 只留最近 3 份，舊的刪掉（key 按時間戳排序，新的在後面）。
  const listed = await env.SUBSCRIPTIONS_KV.list({ prefix: SNAPSHOT_PREFIX });
  const keys = listed.keys.map((k) => k.name).sort();
  const stale = keys.slice(0, Math.max(0, keys.length - MAX_SNAPSHOTS));
  await Promise.all(stale.map((k) => env.SUBSCRIPTIONS_KV.delete(k)));
  return key;
}

/**
 * 列出目前留存的還原快照（給未來設定頁／手動還原用）。
 *
 * @param {{ SUBSCRIPTIONS_KV: KVNamespace }} env
 * @returns {Promise<Array<{ key: string, exportedAt: string, subscriptions: number }>>}
 */
export async function listRestoreSnapshots(env) {
  const listed = await env.SUBSCRIPTIONS_KV.list({ prefix: SNAPSHOT_PREFIX });
  const out = [];
  for (const k of listed.keys) {
    const snap = await getKVJson(env, k.name, null);
    out.push({
      key: k.name,
      exportedAt: (snap && snap.exportedAt) || '',
      subscriptions: Array.isArray(snap && snap.subscriptions) ? snap.subscriptions.length : 0
    });
  }
  return out.sort((a, b) => (a.key < b.key ? -1 : 1));
}

/**
 * POST /api/restore
 *
 * @param {Request} request
 * @param {{ SUBSCRIPTIONS_KV: KVNamespace }} env
 */
export async function handleImportBackup(request, env) {
  try {
    let body;
    try {
      body = await request.json();
    } catch {
      return json({ success: false, message: '請求本文不是有效的 JSON' }, 400);
    }

    // 手動還原快照：body 帶 snapshotKey 時，從 KV 讀該快照當備份。
    // 快照還原預設是覆寫模式（就是要回到快照那一刻的狀態），
    // 只有明確傳 mode: 'merge' 時才改合併。
    let rawBackup;
    let mode = body && body.mode === 'replace' ? 'replace' : 'merge';
    if (body && typeof body.snapshotKey === 'string' && body.snapshotKey) {
      if (!body.snapshotKey.startsWith(SNAPSHOT_PREFIX)) {
        return json({ success: false, message: '快照 key 格式無效' }, 400);
      }
      rawBackup = await getKVJson(env, body.snapshotKey, null);
      if (!rawBackup) {
        return json({ success: false, message: '找不到該還原快照（可能已被清理）' }, 400);
      }
      if (!body.mode) mode = 'replace';
    } else {
      // 相容格式：body 可直接是備份，或 { backup, mode, includeSecrets }
      rawBackup = body && body.backup ? body.backup : body;
    }
    const includeSecrets = !!(body && body.includeSecrets);

    const validated = validateBackup(rawBackup);
    if (!validated.ok) {
      return json({ success: false, message: /** @type {any} */ (validated).message }, 400);
    }
    const backup = /** @type {any} */ (validated).backup;
    const skipped = /** @type {any} */ (validated).skipped || [];
    if (backup.subscriptions.length === 0 && skipped.length > 0) {
      return json(
        { success: false, message: '備份裡沒有可還原的訂閱（全部條目都不合法）', skipped },
        400
      );
    }
    // 覆寫模式有壞條目時預設不動手：覆寫會先刪現有資料，
    // 略過的條目等於遺失。要嘛先修備份，要嘛明確 allowPartial 才部分還原
    // （還原前快照仍會保留，可手動救回）。
    if (mode === 'replace' && skipped.length > 0 && !(body && body.allowPartial)) {
      return json(
        {
          success: false,
          message:
            `覆寫模式發現 ${skipped.length} 筆不合法條目，已取消還原以免遺失資料。` +
            '請修正備份後重試、改用合併模式，或確認略過這些條目後以 allowPartial 還原。',
          skipped
        },
        400
      );
    }

    // 先寫入訂閱與規則，再寫入設定，避免設定已更新但資料不完整
    const incomingSubs = backup.subscriptions.filter((s) => s && typeof s.id === 'string' && s.id);
    if (mode === 'replace' && incomingSubs.length === 0) {
      return json(
        { success: false, message: '覆寫模式不接受空的訂閱清單（請確認備份完整，或改用合併模式）' },
        400
      );
    }

    // 還原前先快照「現在」的資料（覆寫／合併都做）：萬一還原中途失敗，
    // 可以用這份快照手動還原回來。快照失敗就不繼續，避免無保護還原。
    const snapshotKey = await createRestoreSnapshot(env);

    const rulesMap =
      backup.reminderRules && typeof backup.reminderRules === 'object' ? backup.reminderRules : {};

    let importedSubs = 0;
    let importedRules = 0;

    if (mode === 'replace') {
      const existing = await subRepo.listAll(env);
      for (const sub of existing) {
        if (sub && sub.id) {
          await remindersRepo.clearForSubscription(env, sub.id);
        }
      }
      await subRepo.replaceAll(env, incomingSubs);
      importedSubs = incomingSubs.length;

      // 覆寫後驗證：筆數與 ID 都要對得上。對不上就回 500，
      // 並告訴使用者還原前快照的 key（可用同一支 API 帶 snapshotKey 手動還原）。
      // 這裡不做自動回滾——自動回滾誤判時會把資料再蓋一次，留給人工確認。
      const after = await subRepo.listAll(env);
      const afterIds = new Set(after.map((s) => s && s.id));
      const missing = incomingSubs.filter((s) => !afterIds.has(s.id));
      if (after.length !== incomingSubs.length || missing.length > 0) {
        return json(
          {
            success: false,
            message:
              `還原後驗證失敗：應有 ${incomingSubs.length} 筆、實際 ${after.length} 筆` +
              `，資料可能不完整。還原前快照已保留在 ${snapshotKey}，` +
              '請用該快照手動還原，不要重複還原同一份備份。',
            snapshotKey
          },
          500
        );
      }
    } else {
      for (const sub of incomingSubs) {
        await subRepo.save(env, sub);
        importedSubs++;
      }
    }

    for (const sub of incomingSubs) {
      let rules = Array.isArray(rulesMap[sub.id]) ? rulesMap[sub.id] : null;
      if (!rules && Array.isArray(sub.reminderRules)) rules = sub.reminderRules;
      if (rules && rules.length > 0) {
        const normalized = rules.map((r) => remindersRepo.normalizeRule(r));
        await remindersRepo.replaceForSubscription(env, sub.id, normalized);
        importedRules += normalized.length;
        try {
          const { syncLegacyReminderFields } = await import('../../data/subscriptions.js');
          await syncLegacyReminderFields(env, sub.id, normalized);
        } catch {
          /* ignore */
        }
      }
    }

    // 分類
    if (Array.isArray(backup.categories)) {
      const cats = backup.categories
        .filter((c) => typeof c === 'string' && c.trim())
        .map((c) => c.trim());
      if (mode === 'replace') {
        await putKVJson(env, 'categories', [...new Set(cats)].sort());
      } else {
        const existing = await getCategories(env);
        const set = new Set([...existing, ...cats]);
        await putKVJson(env, 'categories', [...set].sort());
      }
    }

    // 設定最後寫入
    const currentConfig = await getConfig(env);
    if (backup.config && typeof backup.config === 'object') {
      const merged = mergeConfig(currentConfig, backup.config, includeSecrets);
      await setConfig(env, merged);
    }

    return json({
      success: true,
      message:
        `還原完成（模式：${mode === 'replace' ? '覆寫' : '合併'}）` +
        (skipped.length ? `，略過 ${skipped.length} 筆不合法條目` : ''),
      snapshotKey,
      skipped,
      stats: {
        subscriptions: importedSubs,
        reminderRules: importedRules,
        categories: Array.isArray(backup.categories) ? backup.categories.length : 0,
        configRestored: !!backup.config,
        secretsApplied: includeSecrets,
        skipped: skipped.length
      }
    });
  } catch (error) {
    console.error('[backup] 匯入失敗：', error);
    return json(
      { success: false, message: '匯入失敗：' + (error && error.message ? error.message : String(error)) },
      500
    );
  }
}
