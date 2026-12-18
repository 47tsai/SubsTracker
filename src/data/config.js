import { getKVJson, putKVJson } from './kv.js';

const DEFAULT_CONFIG = {
  TG_BOT_TOKEN: '',
  TG_CHAT_ID: '',
  TG_TOPIC_ID: '',
  NOTIFYX_API_KEY: '',
  WEBHOOK_URL: '',
  WEBHOOK_METHOD: 'POST',
  WEBHOOK_HEADERS: '',
  WEBHOOK_TEMPLATE: '',
  SHOW_LUNAR: false,
  WECHATBOT_WEBHOOK: '',
  WECHATBOT_MSG_TYPE: 'text',
  WECHATBOT_AT_MOBILES: '',
  WECHATBOT_AT_ALL: 'false',
  RESEND_API_KEY: '',
  EMAIL_FROM: '',
  EMAIL_FROM_NAME: '訂閱提醒系統',
  EMAIL_TO: '',
  BARK_DEVICE_KEY: '',
  BARK_SERVER: 'https://api.day.app',
  BARK_IS_ARCHIVE: 'false',
  ENABLED_NOTIFIERS: ['notifyx'],
  THEME_MODE: 'system',
  TIMEZONE: 'Asia/Taipei',
  NOTIFICATION_HOURS: [],
  THIRD_PARTY_API_TOKEN: '',
  DEBUG_LOGS: false,
  PAYMENT_HISTORY_LIMIT: 100,
  GOTIFY_SERVER_URL: '',
  GOTIFY_APP_TOKEN: '',
  SERVERCHAN_SENDKEY: '',
  PUSHPLUS_TOKEN: '',
  PUSHPLUS_TOPIC: '',
  PUSHPLUS_CHANNEL: '',
  NTFY_SERVER: 'https://ntfy.sh',
  NTFY_TOPIC: '',
  NTFY_TOKEN: '',
  WPUSH_APIKEY: '',
  WPUSH_CHANNEL: '',
  WPUSH_TOPIC_CODE: ''
};

async function getConfig(env) {
  if (!env.SUBSCRIPTIONS_KV) {
    console.error('[設定] KV 儲存未繫結');
    throw new Error('KV 儲存未繫結');
  }
  // 用有 try/catch 的 getKVJson 讀取：KV 裡的 config 一旦是壞 JSON，
  // 以前是裸 JSON.parse 直接拋錯、全站 500；現在改回預設設定並記 log，
  // 讓站台維持可用（損毀的設定檔已無法救回，之後由 JWT 密鑰產生流程
  // 寫回一份新的最小設定；管理員需重新到設定頁補回通知等設定）。
  const parsed = await getKVJson(env, 'config', null);
  console.log('[設定] 從 KV 讀取設定:', parsed ? '成功' : '空設定');
  const config =
    parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};

  // Remove credentials from the former built-in username/password login.
  const hadLegacyCredentials = Object.hasOwn(config, 'ADMIN_USERNAME') || Object.hasOwn(config, 'ADMIN_PASSWORD');
  delete config.ADMIN_USERNAME;
  delete config.ADMIN_PASSWORD;
  if (hadLegacyCredentials) {
    await env.SUBSCRIPTIONS_KV.put('config', JSON.stringify(config));
  }

  // JWT_SECRET 優先讀 Worker Secret（env.JWT_SECRET）：設了就不再把密鑰
  // 寫進 KV config。未設時維持舊行為（KV 內既有值／自動產生）相容現有部署。
  // 遷移：wrangler secret put JWT_SECRET 後，KV 內舊值即不再被使用，
  // 可自行從 KV config 移除；換 secret 會讓現有 session 失效需重登。
  const envSecret = typeof env.JWT_SECRET === 'string' && env.JWT_SECRET.trim() ? env.JWT_SECRET : null;
  let jwtSecret = envSecret || config.JWT_SECRET;
  if (!jwtSecret) {
    console.log('[設定] 產生新的 JWT 密鑰');
    jwtSecret = crypto.randomUUID();
    const updatedConfig = { ...config, JWT_SECRET: jwtSecret };
    await env.SUBSCRIPTIONS_KV.put('config', JSON.stringify(updatedConfig));
  }

  return {
    ...DEFAULT_CONFIG,
    ...config,
    JWT_SECRET: jwtSecret
  };
}

async function setConfig(env, config) {
  const toStore = { ...config };
  // 已改用 Worker Secret 時，絕不把 secret 值寫回 KV
  if (typeof env.JWT_SECRET === 'string' && env.JWT_SECRET.trim()) {
    delete toStore.JWT_SECRET;
  }
  await putKVJson(env, 'config', toStore);
}

export {
  DEFAULT_CONFIG,
  getConfig,
  setConfig
};
