// @ts-check
/**
 * 通知排程入口
 *
 * 舊版 sendNotificationToAllChannels 現在只是 dispatch.dispatch 的包裝層，
 * 保留函式簽章以維持向後相容。新程式碼請直接使用 dispatch / testChannel。
 *
 */
import { dispatch } from './dispatch.js';

/**
 * @param {string} title
 * @param {string} commonContent
 * @param {any} config
 * @param {string} [logPrefix='[排程工作]']
 * @param {{ env?: any, subId?: string, ruleId?: string, metadata?: Object }} [options]
 */
export async function sendNotificationToAllChannels(
  title,
  commonContent,
  config,
  logPrefix = '[排程工作]',
  options = {}
) {
  const result = await dispatch(
    { title, content: commonContent },
    config,
    {
      logPrefix,
      env: options.env,
      subId: options.subId,
      ruleId: options.ruleId,
      metadata: options.metadata
    }
  );

  // 舊呼叫端預期的欄位名稱；results 帶各管道的成功／錯誤明細，
  // 呼叫端據此回報真實結果，不要只看 successCount。
  return {
    attempted: result.attempted,
    successCount: result.successCount,
    failedCount: result.failedCount,
    results: result.results,
    channelResults: result.channelResults
  };
}

export { dispatch, testChannel } from './dispatch.js';
