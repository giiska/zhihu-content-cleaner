// ==UserScript==
// @name         知乎创作中心 · 批量删除回答/文章
// @name:en      Zhihu Creator Center · Batch Delete Answers
// @namespace    https://github.com/giiska/zhihu-content-cleaner
// @version      2.0.1
// @description  在知乎创作中心批量删除自己发布的回答 / 文章。半自动、可预览、限速、可随时中断，不调用任何内部接口。
// @author       giiska
// @license      MIT
// @match        https://www.zhihu.com/creator/manage/creation/*
// @run-at       document-idle
// @grant        none
// @noframes
// ==/UserScript==

/**
 * 本脚本只处理「回答 / 文章」列表（卡片内含 /answer/ 链接）。
 * 草稿页结构不同（链接为 /question/<qid>#write，删除按钮直接在操作栏里），
 * 请使用同仓库的 draft.js。两个脚本互不干扰：各自只在识别到自己类型的卡片时挂载面板。
 *
 * 已验证：2026-12 于个人账号实测可正常删除回答。
 *
 * 设计原则（改版后修复脚本时只需看这三处）：
 * 1. 卡片定位  —— 以 /answer/<id> 链接为锚点，向上找「只含这一个 id」的最外层容器，不依赖 class。
 * 2. 操作入口  —— 在卡片内逐个试按钮，点开后能出现「删除」菜单项的才算命中，不依赖 class。
 * 3. 确认弹窗  —— 优先点带 primary 的按钮，其次按文本匹配「确定 / 确认」。
 */
(() => {
  'use strict';

  const CFG = {
    MIN_DELAY: 4000, // 两条之间最小间隔(ms)
    MAX_DELAY: 9000, // 最大间隔(ms)
    MAX_FAILS: 3,    // 连续失败几次自动停
    DEBUG: false,    // true 时在控制台打印每张卡的候选按钮
  };

  const PANEL_ID = 'zbd-panel';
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

  async function waitFor(fn, timeout = 4000, step = 120) {
    const t0 = Date.now();
    while (Date.now() - t0 < timeout) {
      const v = fn();
      if (v) return v;
      await sleep(step);
    }
    return null;
  }

  // 文本匹配，只取最内层元素（避免点到外层容器）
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

  // 关闭已展开的浮层。事件目标是 body，不会误点到页面上的链接
  async function closeMenus() {
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', keyCode: 27, bubbles: true }));
    click(document.body);
    await sleep(200);
  }

  /* ---------------- 卡片定位 ---------------- */

  const idOfAnchor = (a) => {
    const m = (a.getAttribute('href') || '').match(/\/answer\/(\d+)/);
    return m ? m[1] : null;
  };

  function containerFor(startEl) {
    let el = startEl;
    let best = null;
    for (let i = 0; i < 12 && el && el !== document.body; i++) {
      el = el.parentElement;
      if (!el) break;
      const ids = new Set(
        [...el.querySelectorAll('a[href*="/answer/"]')].map(idOfAnchor).filter(Boolean)
      );
      if (ids.size > 1) break; // 已跨到别的卡片，停止外扩
      if (ids.size === 1 && el.querySelector('button,[role="button"]')) best = el;
    }
    return best;
  }

  function findCards() {
    const map = new Map();
    for (const a of document.querySelectorAll('a[href*="/answer/"]')) {
      if (!visible(a)) continue;
      const id = idOfAnchor(a);
      if (!id) continue;
      const isWrite = (a.getAttribute('href') || '').includes('#write');
      if (!map.has(id)) map.set(id, { id, titleA: null, writeA: null });
      const rec = map.get(id);
      if (isWrite) rec.writeA = rec.writeA || a;
      else rec.titleA = rec.titleA || a;
    }

    const out = [];
    for (const rec of map.values()) {
      const seed = rec.titleA || rec.writeA;
      if (!seed) continue;
      const card = containerFor(seed);
      if (!card) continue;
      const title =
        norm(rec.titleA && rec.titleA.innerText).slice(0, 40) ||
        norm(card.innerText).slice(0, 40);
      out.push({ id: rec.id, card, title });
    }
    return out;
  }

  /* ---------------- 删除动作 ---------------- */

  // 会触发真实动作的按钮，一律不点
  const BAD = /编辑|修改|赞同|反对|^赞|评论|收藏|分享|转发|举报|邀请|复制|置顶|关注|申请/;

  function candidatesOf(card) {
    const all = [...card.querySelectorAll('button,[role="button"]')].filter(
      (b) =>
        visible(b) &&
        !BAD.test(norm(b.innerText) + ' ' + (b.getAttribute('aria-label') || ''))
    );
    const tier1 = all.filter((b) => {
      const s = norm(b.innerText) + ' ' + (b.getAttribute('aria-label') || '') + ' ' + (b.id || '');
      return /更多|操作|Popover|more/i.test(s);
    });
    return { tier1, tier2: all.filter((b) => !tier1.includes(b)) };
  }

  async function confirmDialog() {
    const okBtn = await waitFor(() => {
      const dlg = [...document.querySelectorAll('[role="dialog"],[class*="Modal"],[class*="Dialog"]')]
        .find(visible);
      if (!dlg) return null;
      const p = [...dlg.querySelectorAll('button,[role="button"]')].find(
        (b) => visible(b) && /primary/i.test(String(b.className))
      );
      if (p) return p;
      return findAll('确定', { exact: false, root: dlg })
        .concat(findAll('确认', { exact: false, root: dlg }))[0] || null;
    }, 4500);
    if (okBtn) {
      click(okBtn);
      return true;
    }
    return false; // 没有弹窗，可能是直接删除
  }

  async function tryDelete(id, btn) {
    const before = new Set(findAll('删除', { exact: false }));
    click(btn);

    const del = await waitFor(() => {
      const now = findAll('删除', { exact: false }).filter(
        (el) =>
          !before.has(el) &&
          !el.closest('[role="dialog"],[class*="Modal"],[class*="Dialog"]')
      );
      return now.length ? now[now.length - 1] : null;
    }, 1600);
    if (!del) return false;

    click(del);
    await confirmDialog();

    const gone = await waitFor(
      () => ![...document.querySelectorAll(`a[href*="/answer/${id}"]`)].some(visible),
      8000
    );
    return !!gone;
  }

  async function deleteOne(item) {
    const { tier1, tier2 } = candidatesOf(item.card);
    if (CFG.DEBUG) {
      console.log(
        `[zbd] ${item.title} 候选按钮:`,
        [...tier1, ...tier2].map(
          (b) => norm(b.innerText) || b.getAttribute('aria-label') || b.id
        )
      );
    }
    for (const btn of [...tier1, ...tier2]) {
      if (S.stop) return false;
      if (await tryDelete(item.id, btn)) return true;
      await closeMenus();
    }
    return false;
  }

  /* ---------------- 风控与翻页 ---------------- */

  function risk() {
    const t = document.body.innerText || '';
    return ['操作过于频繁', '安全验证', '拖动滑块', '访问过于频繁', '账号存在异常'].find((k) =>
      t.includes(k)
    );
  }

  async function nextPage() {
    const ids = () => findCards().map((c) => c.id).join('|');
    const before = ids();
    const cand = [
      ...findAll('下一页', { exact: false }),
      ...document.querySelectorAll('[aria-label*="下一页"],[class*="PaginationButton-next"]'),
    ].filter((el) => visible(el) && !el.hasAttribute('disabled'));

    if (cand.length) click(cand[0]);
    else window.scrollTo(0, document.body.scrollHeight);

    await sleep(2600);
    return ids() !== before;
  }

  /* ---------------- 面板 ---------------- */

  let logBox;
  let statusEl;
  let startBtn;
  let stopBtn;
  let previewBtn;
  let limitInput;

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
    if (level === 'err' || level === 'warn') console.warn('[zbd]', text);
    else console.log('[zbd]', text);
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
    const cards = findCards();
    if (!cards.length) {
      log('未识别到条目：确认当前是回答列表页且有数据', 'err');
      return;
    }
    log(`本页识别到 ${cards.length} 条：`, 'info');
    cards.forEach((c, i) => log(`${i + 1}. ${c.title}  (id=${c.id})`, 'dim'));
  }

  async function start(limit) {
    if (S.running) return;
    if (!findCards().length) {
      log('未识别到条目，已取消', 'err');
      return;
    }

    S.running = true;
    S.stop = false;
    S.deleted = 0;
    S.fails = 0;
    S.skip.clear();
    setBusy(true);
    log(`开始，本次上限 ${limit} 条`, 'info');

    while (!S.stop && S.deleted < limit) {
      const hit = risk();
      if (hit) {
        log(`检测到「${hit}」，已暂停。请人工完成验证后重新开始`, 'warn');
        break;
      }

      const item = findCards().find((c) => !S.skip.has(c.id));
      if (!item) {
        if (!(await nextPage())) {
          log('已无更多条目', 'info');
          break;
        }
        continue;
      }

      const ok = await deleteOne(item);
      if (ok) {
        S.deleted++;
        S.fails = 0;
        log(`✓ [${S.deleted}] ${item.title}`, 'ok');
        statusEl.textContent = `运行中… 已删 ${S.deleted}`;
      } else if (!S.stop) {
        S.fails++;
        S.skip.add(item.id);
        log(`✗ ${item.title} — 未找到可用的删除入口，已跳过`, 'err');
        if (S.fails >= CFG.MAX_FAILS) {
          log('连续失败过多，已停止', 'warn');
          break;
        }
      }

      if (!S.stop) await sleep(rnd(CFG.MIN_DELAY, CFG.MAX_DELAY));
    }

    S.running = false;
    setBusy(false);
    log(`结束：本次删除 ${S.deleted} 条`, 'info');
  }

  function mount() {
    if (document.getElementById(PANEL_ID)) return true;
    if (!/\/creator\/manage\/creation\//.test(location.pathname)) return false;
    if (!document.body) return false;
    // 只在本页确实有回答卡片时挂载，避免与 draft.js 在草稿页重复出现
    if (!findCards().length) return false;

    const root = h(
      'div',
      'position:fixed;right:16px;bottom:16px;width:320px;z-index:2147483647;background:#fff;' +
        'border:1px solid #dcdfe6;border-radius:10px;box-shadow:0 8px 28px rgba(0,0,0,.18);' +
        'font:12px/1.6 -apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif;color:#1f2329;overflow:hidden'
    );
    root.id = PANEL_ID;

    const head = h(
      'div',
      'display:flex;align-items:center;justify-content:space-between;padding:8px 12px;' +
        'background:#f6f7f9;border-bottom:1px solid #eceef1;font-weight:600'
    );
    head.appendChild(h('span', '', '知乎批量删除 · 回答'));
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

    statusEl = h('div', 'color:#646a73;margin-bottom:6px', '待机');
    logBox = h(
      'div',
      'max-height:200px;overflow:auto;background:#fafbfc;border:1px solid #eceef1;' +
        'border-radius:6px;padding:6px 8px;font-family:ui-monospace,Menlo,Consolas,monospace;' +
        'font-size:11px;line-height:1.55;white-space:pre-wrap;word-break:break-all'
    );
    const tip = h(
      'div',
      'color:#8a919f;margin-top:6px;font-size:11px',
      '先「预览」核对清单再「开始」。删除不可恢复。'
    );

    body.append(row, statusEl, logBox, tip);
    root.append(head, body);
    document.body.appendChild(root);

    fold.onclick = () => {
      const hidden = body.style.display === 'none';
      body.style.display = hidden ? '' : 'none';
      fold.textContent = hidden ? '收起' : '展开';
    };
    previewBtn.onclick = preview;
    startBtn.onclick = () => start(parseInt(limitInput.value, 10) || 20);
    stopBtn.onclick = () => {
      S.stop = true;
      log('已请求停止，等当前条目处理完…', 'warn');
    };

    log(`已挂载。当前 ${findCards().length} 条`, 'dim');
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
