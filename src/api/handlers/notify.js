import { getConfig } from '../../data/config.js';
import { sendNotificationToAllChannels } from '../../services/notify/index.js';

async function handleThirdPartyNotify(request, env, config, url) {
  const path = url.pathname.slice(4);
  if (!path.startsWith('/notify/')) return null;

  const pathSegments = path.split('/');
  const tokenFromPath = pathSegments[2] || '';
  const tokenFromHeader = (request.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '').trim();
  const tokenFromQuery = url.searchParams.get('token') || '';
  const providedToken = tokenFromPath || tokenFromHeader || tokenFromQuery;
  const expectedToken = config.THIRD_PARTY_API_TOKEN || '';

  if (!expectedToken) {
    return new Response(
      JSON.stringify({ message: '第三方 API 已停用，請先在管理頁面設定存取權杖' }),
      { status: 403, headers: { 'Content-Type': 'application/json' } }
    );
  }

  if (!providedToken || providedToken !== expectedToken) {
    return new Response(
      JSON.stringify({ message: '未經授權的存取，權杖無效或缺少權杖' }),
      { status: 401, headers: { 'Content-Type': 'application/json' } }
    );
  }

  if (request.method !== 'POST') return null;

  try {
    const body = await request.json();
    const title = body.title || '第三方通知';
    const content = body.content || '';

    if (!content) {
      return new Response(
        JSON.stringify({ message: '缺少必填參數 content' }),
        { status: 400, headers: { 'Content-Type': 'application/json' } }
      );
    }

    const config = await getConfig(env);
    const bodyTagsRaw = Array.isArray(body.tags)
      ? body.tags
      : (typeof body.tags === 'string' ? body.tags.split(/[,，\s]+/) : []);
    const bodyTags = Array.isArray(bodyTagsRaw)
      ? bodyTagsRaw.filter(tag => typeof tag === 'string' && tag.trim().length > 0).map(tag => tag.trim())
      : [];

    const result = await sendNotificationToAllChannels(title, content, config, '[第三方API]', {
      metadata: { tags: bodyTags }
    });

    // 誠實回報：只回傳真實的傳送結果，不再無條件說成功。
    // msgid 是本站產生的參照碼，不是管道回條，僅在真的發出時才給。
    const failures = (Array.isArray(result.results) ? result.results : [])
      .filter((r) => !r.success)
      .map((r) => ({ channel: r.channel, error: r.error || '傳送失敗' }));
    const referenceId = 'MSGID' + Date.now();

    if (result.attempted === 0) {
      return new Response(
        JSON.stringify({
          message: '未啟用任何通知管道',
          response: { errcode: 1, errmsg: '未啟用任何通知管道' }
        }),
        { status: 502, headers: { 'Content-Type': 'application/json' } }
      );
    }

    if (result.successCount === 0) {
      return new Response(
        JSON.stringify({
          message: '全部通知管道傳送失敗',
          response: {
            errcode: 1,
            errmsg: '全部通知管道傳送失敗',
            channelResults: result.channelResults,
            failures
          }
        }),
        { status: 502, headers: { 'Content-Type': 'application/json' } }
      );
    }

    if (result.failedCount > 0) {
      return new Response(
        JSON.stringify({
          message: '部分通知管道傳送成功',
          partial: true,
          response: {
            errcode: 0,
            errmsg: 'ok',
            msgid: referenceId,
            msgidNote: '本站參照碼，非管道回條',
            partial: true,
            failures
          }
        }),
        { headers: { 'Content-Type': 'application/json' } }
      );
    }

    return new Response(
      JSON.stringify({
        message: '傳送成功',
        response: {
          errcode: 0,
          errmsg: 'ok',
          msgid: referenceId,
          msgidNote: '本站參照碼，非管道回條'
        }
      }),
      { headers: { 'Content-Type': 'application/json' } }
    );
  } catch (error) {
    console.error('[第三方API] 傳送通知失敗:', error);
    return new Response(
      JSON.stringify({
        message: '傳送失敗',
        response: {
          errcode: 1,
          errmsg: error.message
        }
      }),
      { status: 500, headers: { 'Content-Type': 'application/json' } }
    );
  }
}

export { handleThirdPartyNotify };
