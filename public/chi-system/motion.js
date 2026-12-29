/* chi-system Motion — 數字逐位滾動（vanilla，無依賴）。
 * 用法：
 *   el.innerHTML = ChiNumber.html(1234, { label: '1,234 個網站' });
 *   ChiNumber.set(el, 1280);            // 已有 .chi-number 時逐位滾到新值
 *   <span data-chi-number="1234"></span> // 載入時自動渲染
 * 無障礙：外層帶 aria-label 讀完整數字，逐位欄位 aria-hidden。
 * prefers-reduced-motion 時直接顯示格式化數字，不滾動。
 */
(function () {
  'use strict';

  function reducedMotion() {
    return typeof window !== 'undefined'
      && typeof window.matchMedia === 'function'
      && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  }

  function format(value) {
    var n = Number(value);
    if (!Number.isFinite(n)) return String(value == null ? '' : value);
    return Math.round(n).toLocaleString('en-US');
  }

  function escapeHtml(v) {
    return String(v).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function digitsHtml(formatted) {
    var html = '';
    for (var i = 0; i < formatted.length; i++) {
      var ch = formatted[i];
      if (ch >= '0' && ch <= '9') {
        html += '<span class="chi-number__digit"><span class="chi-number__strip" data-chi-digit="' + ch
          + '" style="transform:translateY(-' + ch + 'em)">';
        for (var d = 0; d <= 9; d++) html += '<span>' + d + '</span>';
        html += '</span></span>';
      } else {
        html += '<span class="chi-number__sep">' + escapeHtml(ch) + '</span>';
      }
    }
    return html;
  }

  function html(value, options) {
    var opts = options || {};
    var formatted = format(value);
    var label = opts.label || formatted;
    if (reducedMotion()) {
      return '<span class="chi-number" role="img" aria-label="' + escapeHtml(label) + '">'
        + escapeHtml(formatted) + '</span>';
    }
    return '<span class="chi-number" role="img" aria-label="' + escapeHtml(label) + '">'
      + '<span aria-hidden="true" style="display:inline-flex;align-items:flex-start">'
      + digitsHtml(formatted) + '</span></span>';
  }

  function set(el, value, options) {
    if (!el) return;
    var opts = options || {};
    var formatted = format(value);
    var label = opts.label || formatted;
    var root = el.classList && el.classList.contains('chi-number') ? el : el.querySelector('.chi-number');
    var strips = root ? root.querySelectorAll('[data-chi-digit]') : [];
    var digits = formatted.replace(/[^0-9]/g, '');
    // 位數相同且已有逐位欄位：只改 transform，CSS transition 負責滾動。
    if (!reducedMotion() && root && strips.length === digits.length && digits.length > 0) {
      root.setAttribute('aria-label', label);
      strips.forEach(function (strip, i) {
        strip.setAttribute('data-chi-digit', digits[i]);
        strip.style.transform = 'translateY(-' + digits[i] + 'em)';
      });
      return;
    }
    el.innerHTML = html(value, opts);
  }

  function initAll(root) {
    (root || document).querySelectorAll('[data-chi-number]').forEach(function (el) {
      if (el.getAttribute('data-chi-number-initialized') === 'true') return;
      el.setAttribute('data-chi-number-initialized', 'true');
      set(el, el.getAttribute('data-chi-number'), {
        label: el.getAttribute('data-chi-number-label') || undefined,
      });
    });
  }

  if (typeof document !== 'undefined') {
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', function () { initAll(); });
    else initAll();
  }

  window.ChiNumber = { html: html, set: set, format: format, initAll: initAll };
})();
