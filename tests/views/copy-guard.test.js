// @ts-check
import { describe, expect, it } from 'vitest';
import adminPage from '../../src/views/adminPage.html';
import configPage from '../../src/views/configPage.html';
import dashboardPage from '../../src/views/dashboardPage.html';
import loginPage from '../../src/views/loginPage.html';
import notifyLogsPage from '../../src/views/notifyLogsPage.html';
import themeResources from '../../src/views/theme-resources.html';

const pages = {
  adminPage,
  configPage,
  dashboardPage,
  loginPage,
  notifyLogsPage,
  themeResources,
};

// 只檢查可見文案：拿掉 script/style/註解後再掃。
// 白名單（正式產品名，不是 AI 文案）：企業微信機器人、QQ 機器人。
const WHITELIST = ['企業微信機器人', 'QQ 機器人'];
const BANNED = [
  /AI\s*生成/i,
  /由\s*AI/i,
  /AI\s*助手/i,
  /AI\s*製作/i,
  /人工智慧/,
  /ChatGPT/i,
];

function visibleCopy(html) {
  let text = html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ');
  for (const name of WHITELIST) text = text.split(name).join(' ');
  return text;
}

describe('visible copy guard', () => {
  for (const [name, html] of Object.entries(pages)) {
    it(`${name} has no AI-attribution copy`, () => {
      const text = visibleCopy(html);
      for (const pattern of BANNED) {
        expect(text, `${name} matched ${pattern}`).not.toMatch(pattern);
      }
    });
  }

  it('keeps the formal bot product names', () => {
    expect(configPage).toContain('企業微信機器人');
    expect(configPage).toContain('QQ 機器人');
  });

  it('does not reintroduce the removed explanatory copy', () => {
    expect(loginPage).not.toContain('登入以管理你的訂閱');
    expect(configPage).not.toContain('該如何理解');
    expect(notifyLogsPage).toContain('紀錄保留 30 天。');
  });
});

describe('chi-system v2 integration', () => {
  it('loads vendored chi-system assets pinned to bca57b8', () => {
    expect(themeResources).toContain('/chi-system/theme.js?v=bca57b8');
    expect(themeResources).toContain('/chi-system/tokens.css?v=bca57b8');
    expect(themeResources).toContain('/chi-system/components.css?v=bca57b8');
    expect(themeResources).toContain('/chi-system/motion.js?v=bca57b8');
  });

  it('rolls count/stat numbers via ChiNumber, amounts stay plain', () => {
    expect(adminPage).toContain('window.ChiNumber.set(numEl, filtered.length');
    expect(dashboardPage).toContain('window.ChiNumber.html(data.activeSubscriptions.active');
    expect(notifyLogsPage).toContain('window.ChiNumber.set(el, value');
    // 金額不滾：支出金額仍是純文字插值，不經 ChiNumber。
    expect(dashboardPage).toContain('NT$${data.monthlyExpense.amount.toFixed(0)}');
    expect(dashboardPage).toContain('NT$${data.yearlyExpense.amount.toFixed(0)}');
  });

  it('button/segmented rebound uses motion tokens and respects reduced-motion', () => {
    expect(themeResources).toContain('--chi-motion-ease-spring');
    expect(themeResources).toContain('.seg-control button:active { transform: scale(0.97); }');
    expect(themeResources).toContain('@media (prefers-reduced-motion: reduce)');
  });

  it('bridges legacy themeMode / html.dark to chi-theme-mode', () => {
    expect(themeResources).toContain("localStorage.getItem('themeMode')");
    expect(themeResources).toContain("localStorage.setItem('chi-theme-mode',m)");
    expect(themeResources).toContain('chi-theme-change');
    expect(themeResources).toContain('window.updateAppTheme');
    expect(themeResources).toContain('themeModeSelect');
  });
});
