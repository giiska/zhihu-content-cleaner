// ==UserScript==
// @name         知乎 · 批量删除私信会话
// @name:en      Zhihu · Batch Delete Conversations
// @namespace    https://github.com/giiska/zhihu-content-cleaner
// @version      1.1.0
// @description  在知乎私信页批量删除会话。默认只清理官方私信（单向广告），可切换为全部会话。半自动、可预览、限速、可随时中断。
// @author       giiska
// @license      MIT
// @match        https://www.zhihu.com/messages*
// @run-at       document-idle
// @grant        none
// @noframes
// ==/UserScript==

/**
 * 会话项结构（实测 DOM）：
 *
 *   <div class="ChatUserListItem [ChatUserListItem--active]">
 *     <div><img alt="头像"></div>
 *     <div class="ChatUserListItem-Content">
 *       <div class="ChatUserListItem-Name">
 *         <span class="userName"><span class="userName-nameArea">Scarlett</span></span>
 *         <time datetime="2011-12-02T09:54:15.000Z">2011-12-02</time>
 *       </div>
 *       <div class="ChatUserListItem-Snippet">最后一条消息摘要…</div>
 *     </div>
 *     <button aria-label="更多" class="Chat-ActionMenuPopover-Button">
 *       <svg class="Zi Zi--Dots Message-status--more"></svg>
 *     </button>
 *   </div>
 *
 * 流程：点「更多」→ 菜单里点「删除」→ 处理可能的确认框。
 *
 * 注意：这里的「删除」是删除会话，即从你的会话列表中移除。
 * 对方侧的聊天记录不受影响，平台侧留存以知乎隐私政策为准。
 *
 * v1.1.0：默认只清理「官方私信」（机构号单向下发的广告 / 通知），真人对话保留。
 * 官方判定 = 会话项内有认证标识（Badge / Verified）或用户名命中 OFFICIAL_KW 关键词。
 * 判定有误时，改 CFG.OFFICIAL_KW 增删关键词，或在面板上切换为「全部会话」。
 */
(() => {
  'use strict';

  const CFG = {
    MIN_DELAY: 3000,
    MAX_DELAY: 7000,
    MAX_FAILS: 3,
    DEBUG: false,
    SCOPE: 'official', // 'official' = 仅官方私信（默认）；'all' = 全部会话
    OFFICIAL_KW: [
      '知乎', '小助手', '实验室', '官方', '研习社', '学院', '课堂', '笔记',
      '萌宠', '电影', '旅行', '户外', '会员', '客服', '创作', '大学', '教育',
    ],
  };

  const PANEL_ID = 'zbd-msg-panel';
  const ITEM_SEL = '.ChatUserListItem, [class*="ChatUserListItem"]';
  const CLS_ACTIVE = /--active/;
  const DLG_SEL = '[role="dialog"],[class*="Modal"],[class*="Dialog"]';

  const S = { running: false, stop: false, skip: new Set(), deleted: 0, fails: 0 };

  /* ---------------- 基础工具 ---------------- */

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const rnd = (a, b) => a + Math.random() * (b - a);
  const norm = (s) => (s || '').replace(/\s+/g, '');
  const visible = (el) =>
    !!el && el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden';

  function h(tag, style, text) {
    const n = document.createElement(tag);
    if (style) n.style.cssText = style;
    if (text != null) n.textContent = text;
    return n;
  }

  function click(el) {
    if (!el) return false;
    const r = el.getBoundingClientRect();
    const o = {
      bubbles: true, cancelable: true, view: window,
      clientX: r.left + r.width / 2, clientY: r.top + r.height / 2,
    };
    el.dispatchEvent(new MouseEvent('mousedown', o));
    el.dispatchEvent(new MouseEvent('mouseup', o));
    el.dispatchEvent(new MouseEvent('click', o));
    return true;
  }

  function hover(el) {
    if (!el) return;
    ['pointerover', 'mouseover', 'mousemove'].forEach((t) =>
      el.dispatchEvent(new MouseEvent(t, { bubbles: true, cancelable: true, view: window }))
    );
  }

  async function waitFor(fn, timeout = 4000, step = 120) {
    const t0 = Date.now();
    while (Date.now() - t0 < timeout) {
      const v = fn();
      if (v) return v;
      await sleep(step);
    }
    return null;
  }

  function findAll(text, { exact = true, root = document, maxLen = 14 } = {}) {
    const out = [];
    for (const el of root.querySelectorAll('button,[role="button"],a,li,div,span')) {
      if (!visible(el)) continue;
      const t = norm(el.innerText);
      if (!t || t.length > maxLen) continue;
      if (exact ? t !== text : !t.includes(text)) continue;
      if ([...el.children].some((c) => norm(c.innerText) === t)) continue;
      out.push(el);
    }
    return out;
  }

  async function closeMenus() {
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', keyCode: 27, bubbles: true }));
    click(document.body);
    await sleep(200);
  }

  const allDialogs = () => [...document.querySelectorAll(DLG_SEL)].filter(visible);

  /* ---------------- 会话识别 ---------------- */

  function nameOf(item) {
    const n =
      item.querySelector('[class*="userName-nameArea"]') ||
      item.querySelector('[class*="ChatUserListItem-Name"]');
    const first = ((n && n.innerText) || '')
      .trim()
      .split('\n')
      .map((s) => s.trim())
      .filter(Boolean)[0];
    return (first || '未知会话').slice(0, 24);
  }

  function keyOf(item) {
    const t = item.querySelector('time');
    const time = (t && (t.getAttribute('datetime') || t.innerText)) || '';
    return `${nameOf(item)}|${norm(time)}`;
  }

  // 官方判定：认证标识优先，其次关键词
  function isOfficial(item) {
    const badge = item.el.querySelector(
      '[class*="Badge"],[class*="Verified"],[class*="Official"],[class*="Certif"]'
    );
    if (badge && visible(badge)) return { official: true, reason: '认证标识' };
    const kw = CFG.OFFICIAL_KW.find((k) => item.name.includes(k));
    if (kw) return { official: true, reason: `关键词「${kw}」` };
    return { official: false, reason: '' };
  }

  function findItems() {
    const seen = new Set();
    const out = [];
    for (const el of document.querySelectorAll(ITEM_SEL)) {
      if (!visible(el)) continue;
      const key = keyOf(el);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      const item = { el, key, name: nameOf(el), official: false, reason: '' };
      Object.assign(item, isOfficial(item));
      out.push(item);
    }
    return out;
  }

  // 「更多」按钮：优先 aria-label，其次类名，最后取最后一个 button
  function moreButtonOf(item) {
    const sel = [
      'button[aria-label="更多"]',
      '[class*="Chat-ActionMenuPopover-Button"]',
      'button[class*="ActionMenuPopover"]',
    ];
    for (const s of sel) {
      const b = [...item.el.querySelectorAll(s)].find(visible);
      if (b) return b;
    }
    const btns = [...item.el.querySelectorAll('button')].filter(visible);
    return btns.length ? btns[btns.length - 1] : null;
  }

  /* ---------------- 删除动作 ---------------- */

  const itemGone = (item) => !findItems().some((i) => i.key === item.key);

  async function clickPrimary(dlg) {
    const btn = await waitFor(() => {
      const p = [...dlg.querySelectorAll('button,[role="button"]')].find(
        (b) => visible(b) && /primary/i.test(String(b.className))
      );
      if (p) return p;
      return (
        findAll('确定', { exact: false, root: dlg })
          .concat(findAll('确认', { exact: false, root: dlg }))
          .concat(findAll('删除', { exact: false, root: dlg }))[0] || null
      );
    }, 3000);
    if (btn) {
      click(btn);
      return true;
    }
    return false;
  }

  async function attemptDelete(item) {
    const btn = moreButtonOf(item);
    if (!btn) return false;

    const dlgBefore = new Set(allDialogs());
    const delBefore = new Set(findAll('删除', { exact: false }));

    click(btn);

    // 三种可能：菜单里出现「删除」/ 直接弹确认框 / 会话直接消失
    const hit = await waitFor(() => {
      const items = findAll('删除', { exact: false }).filter(
        (el) => !delBefore.has(el) && !el.closest(DLG_SEL)
      );
      if (items.length) return { kind: 'menu', el: items[items.length - 1] };
      const dlg = allDialogs().find((d) => !dlgBefore.has(d));
      if (dlg) return { kind: 'dialog', dlg };
      if (itemGone(item)) return { kind: 'gone' };
      return null;
    }, 2000);

    if (!hit) return false;
    if (hit.kind === 'gone') return true;

    if (hit.kind === 'menu') {
      click(hit.el);
      const dlg = await waitFor(() => allDialogs().find((d) => !dlgBefore.has(d)), 4000);
      if (dlg) await clickPrimary(dlg);
    } else {
      await clickPrimary(hit.dlg);
    }

    return !!(await waitFor(() => itemGone(item), 8000));
  }

  /* ---------------- 风控与翻页 ---------------- */

  function risk() {
    const t = document.body.innerText || '';
    return ['操作过于频繁', '安全验证', '拖动滑块', '访问过于频繁', '账号存在异常'].find((k) =>
      t.includes(k)
    );
  }

  // 会话列表通常是滚动加载，没有页码
  async function loadMore() {
    const before = findItems().length;
    const scroller =
      [...document.querySelectorAll('div')].find(
        (d) => d.scrollHeight > d.clientHeight + 40 && /Chat/i.test(String(d.className))
      ) || document.scrollingElement;

    scroller.scrollTop = scroller.scrollHeight;
    window.scrollTo(0, document.body.scrollHeight);
    await sleep(1600);

    return findItems().length > before;
  }

  /* ---------------- 面板 ---------------- */

  let logBox;
  let statusEl;
  let startBtn;
  let stopBtn;
  let previewBtn;
  let limitInput;
  let scopeSelect;

  function log(text, level = 'info') {
    const colors = {
      info: '#1f2329', ok: '#1a7f37', err: '#d93026', warn: '#b26a00', dim: '#8a919f',
    };
    if (logBox) {
      const line = h('div', `color:${colors[level] || colors.info}`, `${new Date().toLocaleTimeString()}  ${text}`);
      logBox.appendChild(line);
      while (logBox.childElementCount > 400) logBox.firstElementChild.remove();
      logBox.scrollTop = logBox.scrollHeight;
    }
    if (level === 'err' || level === 'warn') console.warn('[zbd-msg]', text);
    else console.log('[zbd-msg]', text);
  }

  function setBusy(busy) {
    if (!startBtn) return;
    startBtn.disabled = busy;
    previewBtn.disabled = busy;
    stopBtn.disabled = !busy;
    startBtn.style.opacity = busy ? '.5' : '1';
    statusEl.textContent = busy ? '运行中…' : '待机';
  }

  function preview() {
    const items = findItems();
    if (!items.length) {
      log('未识别到会话：确认已打开私信页且有会话', 'err');
      return;
    }
    const off = items.filter((i) => i.official).length;
    log(`本页 ${items.length} 个会话：官方 ${off} / 其他 ${items.length - off}`, 'info');
    items.forEach((i, k) =>
      log(`${k + 1}. ${i.official ? '[官方]' : '[其他]'} ${i.name}${i.reason ? ' — ' + i.reason : ''}`, 'dim')
    );
  }

  async function start(limit, scope) {
    if (S.running) return;
    const scopeText = scope === 'all' ? '全部会话' : '仅官方私信';
    const pool = () => findItems().filter((i) => scope === 'all' || i.official);
    if (!pool().length) {
      log(`范围内没有可删会话（${scopeText}），已取消`, 'err');
      return;
    }

    S.running = true;
    S.stop = false;
    S.deleted = 0;
    S.fails = 0;
    S.skip.clear();
    setBusy(true);
    log(`开始：${scopeText}，本次上限 ${limit} 个`, 'info');

    while (!S.stop && S.deleted < limit) {
      const hit = risk();
      if (hit) {
        log(`检测到「${hit}」，已暂停。请人工完成验证后重新开始`, 'warn');
        break;
      }

      const item = pool().find((i) => !S.skip.has(i.key));
      if (!item) {
        if (!(await loadMore())) {
          log(`已无更多可删会话（${scopeText}）`, 'info');
          break;
        }
        continue;
      }

      hover(item.el);
      await sleep(150);

      const ok = await attemptDelete(item);
      if (ok) {
        S.deleted++;
        S.fails = 0;
        log(`✓ [${S.deleted}] ${item.official ? '[官方] ' : ''}${item.name}`, 'ok');
        statusEl.textContent = `运行中… 已删 ${S.deleted}`;
      } else if (!S.stop) {
        S.fails++;
        S.skip.add(item.key);
        log(`✗ ${item.name} — 未找到删除入口，已跳过`, 'err');
        if (S.fails >= CFG.MAX_FAILS) {
          log('连续失败过多，已停止', 'warn');
          break;
        }
      }

      if (!S.stop) await sleep(rnd(CFG.MIN_DELAY, CFG.MAX_DELAY));
    }

    S.running = false;
    setBusy(false);
    log(`结束：本次删除 ${S.deleted} 个会话`, 'info');
  }

  function mount() {
    if (document.getElementById(PANEL_ID)) return true;
    if (!/^\/messages/.test(location.pathname)) return false;
    if (!document.body) return false;
    if (!findItems().length) return false;

    const root = h(
      'div',
      'position:fixed;right:16px;bottom:16px;width:300px;z-index:2147483647;background:#fff;' +
        'border:1px solid #dcdfe6;border-radius:10px;box-shadow:0 8px 28px rgba(0,0,0,.18);' +
        'font:12px/1.6 -apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif;color:#1f2329;overflow:hidden'
    );
    root.id = PANEL_ID;

    const head = h(
      'div',
      'display:flex;align-items:center;justify-content:space-between;padding:8px 12px;' +
        'background:#f6f7f9;border-bottom:1px solid #eceef1;font-weight:600'
    );
    head.appendChild(h('span', '', '知乎批量删除 · 私信'));
    const fold = h(
      'button',
      'border:0;background:transparent;cursor:pointer;font-size:12px;color:#8a919f',
      '收起'
    );
    head.appendChild(fold);

    const body = h('div', 'padding:10px 12px');

    const row = h('div', 'display:flex;gap:6px;align-items:center;margin-bottom:8px');
    limitInput = h(
      'input',
      'width:56px;padding:3px 6px;border:1px solid #dcdfe6;border-radius:4px;font-size:12px'
    );
    limitInput.type = 'number';
    limitInput.value = '20';
    limitInput.min = '1';
    limitInput.max = '500';
    row.appendChild(h('span', 'color:#646a73', '本次上限'));
    row.appendChild(limitInput);

    const btnStyle =
      'flex:1;padding:5px 8px;border:1px solid #dcdfe6;border-radius:6px;background:#fff;' +
      'cursor:pointer;font-size:12px';
    previewBtn = h('button', btnStyle, '预览');
    startBtn = h('button', `${btnStyle};background:#1772f6;border-color:#1772f6;color:#fff`, '开始');
    stopBtn = h('button', `${btnStyle};color:#d93026`, '停止');
    stopBtn.disabled = true;
    row.append(previewBtn, startBtn, stopBtn);

    const row2 = h('div', 'display:flex;gap:6px;align-items:center;margin-bottom:8px');
    scopeSelect = h(
      'select',
      'flex:1;padding:3px 6px;border:1px solid #dcdfe6;border-radius:4px;font-size:12px;' +
        'background:#fff;cursor:pointer'
    );
    [
      ['official', '仅官方私信（默认）'],
      ['all', '全部会话'],
    ].forEach(([v, t]) => {
      const o = document.createElement('option');
      o.value = v;
      o.textContent = t;
      scopeSelect.appendChild(o);
    });
    scopeSelect.value = CFG.SCOPE;
    row2.append(h('span', 'color:#646a73', '范围'), scopeSelect);

    statusEl = h('div', 'color:#646a73;margin-bottom:6px', '待机');
    logBox = h(
      'div',
      'max-height:180px;overflow:auto;background:#fafbfc;border:1px solid #eceef1;' +
        'border-radius:6px;padding:6px 8px;font-family:ui-monospace,Menlo,Consolas,monospace;' +
        'font-size:11px;line-height:1.55;white-space:pre-wrap;word-break:break-all'
    );
    const tip = h(
      'div',
      'color:#8a919f;margin-top:6px;font-size:11px',
      '默认只删官方私信（单向广告）。删除会话 = 从你的列表移除，对方仍保有记录。'
    );

    body.append(row, row2, statusEl, logBox, tip);
    root.append(head, body);
    document.body.appendChild(root);

    fold.onclick = () => {
      const hidden = body.style.display === 'none';
      body.style.display = hidden ? '' : 'none';
      fold.textContent = hidden ? '收起' : '展开';
    };
    previewBtn.onclick = preview;
    startBtn.onclick = () => start(parseInt(limitInput.value, 10) || 20, scopeSelect.value);
    stopBtn.onclick = () => {
      S.stop = true;
      log('已请求停止，等当前会话处理完…', 'warn');
    };

    log(`已挂载。当前 ${findItems().length} 个会话`, 'dim');
    return true;
  }

  /* ---------------- 启动 ---------------- */

  mount();
  let tries = 0;
  const timer = setInterval(() => {
    if (mount() || ++tries > 30) clearInterval(timer);
  }, 1000);
  window.addEventListener('popstate', () => setTimeout(mount, 300));
})();
