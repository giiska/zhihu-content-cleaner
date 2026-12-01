// ==UserScript==
// @name         知乎创作中心 · 批量删除草稿
// @name:en      Zhihu Creator Center · Batch Delete Drafts
// @namespace    https://github.com/giiska/zhihu-content-cleaner
// @version      1.0.0
// @description  在知乎创作中心批量删除自己未发布的草稿。半自动、可预览、限速、可随时中断，不调用任何内部接口。
// @author       giiska
// @license      MIT
// @match        https://www.zhihu.com/creator/manage/creation/*
// @run-at       document-idle
// @grant        none
// @noframes
// ==/UserScript==

/**
 * 草稿卡片结构与回答不同（实测 DOM）：
 *
 *   <div class="CreationManage-CreationCard ...">
 *     <a href="https://www.zhihu.com/question/<qid>#write">标题 + 编辑时间</a>
 *     <a href="...#write">正文摘要</a>
 *     <div>
 *       <a type="button" class="Button CreationCard-ActionButton">…编辑</a>
 *       <button type="button" class="Button CreationCard-ActionButton">
 *         <span><svg class="Zi Zi--Trash"></svg></span>删除
 *       </button>
 *     </div>
 *   </div>
 *
 * 两个要点：
 * 1. 草稿链接是 /question/<qid>#write，不含 /answer/，所以不能沿用回答脚本的定位方式。
 * 2. 删除是操作栏里的直接按钮（带垃圾桶图标），不需要「更多」二级菜单。
 *
 * 与 index.js 互不干扰：本脚本只在发现「非回答/非文章/非想法」的卡片时挂载面板。
 */
(() => {
  'use strict';

  const CFG = {
    MIN_DELAY: 4000,
    MAX_DELAY: 9000,
    MAX_FAILS: 3,
    DEBUG: false,
  };

  const PANEL_ID = 'zbd-draft-panel';
  const CARD_SEL = '[class*="CreationManage-CreationCard"]';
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

  /* ---------------- 卡片识别 ---------------- */

  function titleOf(card) {
    const link = card.querySelector('a[href*="#write"]') || card.querySelector('a[href]');
    const raw = (link && link.innerText) || '';
    const first = raw
      .trim()
      .split('\n')
      .map((s) => s.trim())
      .filter(Boolean)[0];
    return (first || (card.innerText || '').trim().slice(0, 40)).slice(0, 40);
  }

  // 草稿身份：question id + 标题前 12 字（同一问题可能有多份草稿）
  function keyOf(card) {
    const link = card.querySelector('a[href*="#write"]') || card.querySelector('a[href]');
    const href = (link && link.getAttribute('href')) || '';
    const m = href.match(/\/question\/(\d+)/);
    const title = titleOf(card);
    return m ? `q${m[1]}|${title.slice(0, 12)}` : title.slice(0, 24) || null;
  }

  // 只认「草稿型」卡片：没有 /answer/ /p/ /pin/ 链接，且有 #write 编辑链接
  function isDraftCard(card) {
    if (!card.querySelector('a[href*="#write"]')) return false;
    const hrefs = [...card.querySelectorAll('a[href]')].map((a) => a.getAttribute('href') || '');
    return !hrefs.some((x) => /\/(answer|p|pin)\/\d+/.test(x));
  }

  function findCards() {
    const seen = new Set();
    const out = [];
    for (const card of document.querySelectorAll(CARD_SEL)) {
      if (!visible(card) || !isDraftCard(card)) continue;
      const key = keyOf(card);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      out.push({ card, key, title: titleOf(card) });
    }
    return out;
  }

  /* ---------------- 删除动作 ---------------- */

  // 明确会触发其他真实动作的，不点
  const BAD = /编辑|修改|赞同|反对|^赞|评论|收藏|分享|转发|举报|邀请|复制|置顶|关注|申请|私密/;

  // 草稿的删除按钮：垃圾桶图标 或 文字/aria 含「删除」
  function deleteButtonsOf(card) {
    return [...card.querySelectorAll('button,[role="button"]')].filter((b) => {
      if (!visible(b)) return false;
      const label = norm(b.innerText) + ' ' + (b.getAttribute('aria-label') || '');
      if (BAD.test(label)) return false;
      return !!b.querySelector('svg.Zi--Trash') || /删除/.test(label);
    });
  }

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

  const cardGone = (item) => !findCards().some((c) => c.key === item.key);

  async function attemptDelete(item, btn) {
    const dlgBefore = new Set(allDialogs());
    const delBefore = new Set(findAll('删除', { exact: false }));

    click(btn);

    // 三种可能：弹确认框 / 展开二级菜单 / 直接删掉
    const hit = await waitFor(() => {
      const dlg = allDialogs().find((d) => !dlgBefore.has(d));
      if (dlg) return { kind: 'dialog', dlg };
      const items = findAll('删除', { exact: false }).filter(
        (el) => !delBefore.has(el) && !el.closest(DLG_SEL)
      );
      if (items.length) return { kind: 'menu', el: items[items.length - 1] };
      if (cardGone(item)) return { kind: 'gone' };
      return null;
    }, 2200);

    if (!hit) return false;
    if (hit.kind === 'gone') return true;

    if (hit.kind === 'menu') {
      click(hit.el);
      const dlg = await waitFor(() => allDialogs().find((d) => !dlgBefore.has(d)), 4000);
      if (dlg) await clickPrimary(dlg);
    } else {
      await clickPrimary(hit.dlg);
    }

    return !!(await waitFor(() => cardGone(item), 8000));
  }

  async function deleteOne(item) {
    const btns = deleteButtonsOf(item.card);
    if (CFG.DEBUG) {
      console.log(
        `[zbd-draft] ${item.title} 删除按钮:`,
        btns.map((b) => norm(b.innerText) || b.getAttribute('aria-label') || b.id),
        '\n  全部按钮:',
        [...item.card.querySelectorAll('button,[role="button"]')].map(
          (b) => norm(b.innerText) || b.getAttribute('aria-label') || b.id
        )
      );
    }
    for (const btn of btns) {
      if (S.stop) return false;
      if (await attemptDelete(item, btn)) return true;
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
    const keys = () => findCards().map((c) => c.key).join('|');
    const before = keys();
    const cand = [
      ...findAll('下一页', { exact: false }),
      ...document.querySelectorAll('[aria-label*="下一页"],[class*="PaginationButton-next"]'),
    ].filter((el) => visible(el) && !el.hasAttribute('disabled'));

    if (cand.length) click(cand[0]);
    else window.scrollTo(0, document.body.scrollHeight);

    await sleep(2600);
    return keys() !== before;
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
    if (level === 'err' || level === 'warn') console.warn('[zbd-draft]', text);
    else console.log('[zbd-draft]', text);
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
      log('未识别到草稿：确认当前是草稿列表页且有数据', 'err');
      return;
    }
    log(`本页识别到 ${cards.length} 条：`, 'info');
    cards.forEach((c, i) => log(`${i + 1}. ${c.title}  (${c.key})`, 'dim'));
  }

  async function start(limit) {
    if (S.running) return;
    if (!findCards().length) {
      log('未识别到草稿，已取消', 'err');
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

      const item = findCards().find((c) => !S.skip.has(c.key));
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
        S.skip.add(item.key);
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
    if (!findCards().length) return false; // 只在本页确实有草稿卡片时挂载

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
    head.appendChild(h('span', '', '知乎批量删除 · 草稿'));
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
      '草稿删除后无法恢复。先「预览」核对清单。'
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

    log(`已挂载。当前 ${findCards().length} 条草稿`, 'dim');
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
