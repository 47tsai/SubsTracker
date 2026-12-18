const CryptoJS = {
  HmacSHA256: function(message, key) {
    const keyData = new TextEncoder().encode(key);
    const messageData = new TextEncoder().encode(message);

    return Promise.resolve().then(() => {
      return crypto.subtle.importKey(
        "raw",
        keyData,
        { name: "HMAC", hash: {name: "SHA-256"} },
        false,
        ["sign"]
      );
    }).then(cryptoKey => {
      return crypto.subtle.sign(
        "HMAC",
        cryptoKey,
        messageData
      );
    }).then(buffer => {
      const hashArray = Array.from(new Uint8Array(buffer));
      return hashArray.map(b => b.toString(16).padStart(2, '0')).join('');
    });
  }
};

async function generateJWT(username, secret) {
  const header = { alg: 'HS256', typ: 'JWT' };
  const now = Math.floor(Date.now() / 1000);
  const payload = { username, iat: now, exp: now + 86400 };

  const base64Header = btoa(JSON.stringify(header));
  const base64Payload = btoa(JSON.stringify(payload));
  const signatureInput = base64Header + '.' + base64Payload;
  const signature = await CryptoJS.HmacSHA256(signatureInput, secret);

  return signatureInput + '.' + signature;
}

async function verifyJWT(token, secret) {
  try {
    if (!token || !secret) {
      console.log('[JWT] Token 或 Secret 為空');
      return null;
    }

    const parts = token.split('.');
    if (parts.length !== 3) {
      console.log('[JWT] Token 格式錯誤，分段數量：', parts.length);
      return null;
    }

    const [headerBase64, payloadBase64, signature] = parts;
    // 驗 alg：只接受 HS256，拒絕 none／其他演算法混淆
    const header = JSON.parse(atob(headerBase64));
    if (!header || header.alg !== 'HS256' || (header.typ != null && header.typ !== 'JWT')) {
      console.log('[JWT] 不支援的 alg/typ');
      return null;
    }
    const signatureInput = headerBase64 + '.' + payloadBase64;
    const expectedSignature = await CryptoJS.HmacSHA256(signatureInput, secret);

    if (!timingSafeEqual(signature, expectedSignature)) {
      console.log('[JWT] 簽章驗證失敗');
      return null;
    }

    const payload = JSON.parse(atob(payloadBase64));
    // exp 必填：缺 exp 的 token 永不過期，一律拒絕
    const exp = Number(payload.exp);
    if (payload.exp == null || !Number.isFinite(exp) || exp <= Math.floor(Date.now() / 1000)) {
      console.log('[JWT] Token 缺 exp 或已過期');
      return null;
    }
    console.log('[JWT] 驗證成功，使用者：', payload.username);
    return payload;
  } catch (error) {
    console.error('[JWT] 驗證過程發生錯誤：', error);
    return null;
  }
}

/** 常數時間字串比較（長度不同也走完整迴圈，避免時序側信道） */
function timingSafeEqual(a, b) {
  const sa = String(a); const sb = String(b);
  let diff = sa.length ^ sb.length;
  const len = Math.max(sa.length, sb.length);
  for (let i = 0; i < len; i++) {
    diff |= (sa.charCodeAt(i % sa.length) || 0) ^ (sb.charCodeAt(i % sb.length) || 0);
  }
  return diff === 0;
}

export { generateJWT, verifyJWT, timingSafeEqual };
