// @ts-check
/**
 * 固定窗限流（存在 SUBSCRIPTIONS_KV）
 *
 * 設計：
 * - 計數 key 是 `ratelimit:<scope>:<key>:<分鐘窗>`，KV 過期時間比窗長一點，
 *   避免跨窗殘留計數；不同測試 beforeEach 會清空 KV，計數器跟著重置。
 * - KV 讀寫失敗時放行（fail open）：限流壞了不該把整個站打掛，
 *   失敗會記 log，之後再修。
 * - key 裡不要放原始 token／密碼，呼叫端先做指紋或只放使用者 id。
 */

/** 固定窗 60 秒內的 Unix 分鐘窗編號 */
function currentWindow(windowSeconds) {
  return Math.floor(Date.now() / (windowSeconds * 1000));
}

/** 距離窗結束還剩幾秒（給 Retry-After 用） */
function secondsToWindowEnd(windowSeconds) {
  const nowSeconds = Math.floor(Date.now() / 1000);
  return windowSeconds - (nowSeconds % windowSeconds);
}

/**
 * @param {any} env
 * @param {string} scope 例如 'login' / 'notify' / 'restore'
 * @param {string} key 區分用的 key（IP、使用者 id、token 指紋）
 * @param {number} limit 同一窗內允許次數
 * @param {number} [windowSeconds=60]
 * @returns {Promise<{ allowed: boolean, remaining: number, retryAfter: number }>}
 */
async function checkRateLimit(env, scope, key, limit, windowSeconds = 60) {
  const retryAfter = secondsToWindowEnd(windowSeconds);
  try {
    const kv = env && env.SUBSCRIPTIONS_KV;
    if (!kv) return { allowed: true, remaining: limit, retryAfter: 0 };
    const windowId = currentWindow(windowSeconds);
    const kvKey = `ratelimit:${scope}:${key}:${windowId}`;
    const current = Number(await kv.get(kvKey)) || 0;
    if (current >= limit) {
      return { allowed: false, remaining: 0, retryAfter };
    }
    await kv.put(kvKey, String(current + 1), { expirationTtl: windowSeconds + 5 });
    return { allowed: true, remaining: limit - current - 1, retryAfter: 0 };
  } catch (error) {
    console.error('[限流] 計數失敗，放行：', error);
    return { allowed: true, remaining: limit, retryAfter: 0 };
  }
}

/** 從請求取用戶端 IP（Cloudflare 優先，其次 X-Forwarded-For 首位） */
function getClientIp(request) {
  const cfIp = request.headers.get('CF-Connecting-IP');
  if (cfIp) return cfIp.trim();
  const forwarded = request.headers.get('X-Forwarded-For');
  if (forwarded) return forwarded.split(',')[0].trim();
  return 'unknown';
}

/** token 指紋（djb2 雜湊）：限流 key 用指紋，不把原始 token 寫進 KV key */
function fingerprintToken(token) {
  const value = String(token || '');
  let hash = 5381;
  for (let i = 0; i < value.length; i++) {
    hash = ((hash << 5) + hash + value.charCodeAt(i)) >>> 0;
  }
  return hash.toString(16);
}

/** 超限時的 429 回應（JSON，附 Retry-After） */
function rateLimitResponse(retryAfter) {
  return new Response(
    JSON.stringify({ success: false, message: '請求過於頻繁，請稍後再試', code: 'rate_limited' }),
    {
      status: 429,
      headers: {
        'Content-Type': 'application/json',
        'Retry-After': String(retryAfter),
        'Cache-Control': 'no-store'
      }
    }
  );
}

export { checkRateLimit, getClientIp, fingerprintToken, rateLimitResponse };
