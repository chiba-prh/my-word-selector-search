'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

const CONTENT_JS = fs.readFileSync(path.join(__dirname, 'content.js'), 'utf8');

/**
 * content.js を jsdom の window に読み込んで、キー操作をシミュレートするための環境を作る。
 *
 * @param {object} opts
 * @param {string} opts.url            ページのURL（gemini判定用）
 * @param {string} opts.selectionText  window.getSelection().toString() が返す文字列
 * @param {'body'|'input'|'textarea'|'editable'|'none'} opts.active  フォーカス中の要素
 *   'none' の場合は document.activeElement を null にする（Geminiページ等の実挙動を再現）
 */
function setup(opts = {}) {
  const {
    url = 'https://example.com/',
    selectionText = '',
    active = 'body',
  } = opts;

  const dom = new JSDOM('<!DOCTYPE html><body></body>', {
    url,
    runScripts: 'outside-only',
    pretendToBeVisual: true,
  });
  const { window } = dom;
  const { document } = window;

  // --- 選択範囲のモック（caretRangeFromPoint は jsdom に無いので selection を直接返す）---
  window.getSelection = () => ({
    toString: () => selectionText,
    isCollapsed: selectionText.length === 0,
    removeAllRanges() {},
    addRange() {},
    modify() {},
  });
  window.document.caretRangeFromPoint = () => null;

  // --- window.open のスパイ ---
  const opened = [];
  window.open = (openUrl, target) => {
    opened.push({ url: openUrl, target });
    return null;
  };

  // --- chrome API のモック ---
  const messages = [];
  window.chrome = {
    runtime: {
      id: 'test-extension-id',
      sendMessage: (msg) => messages.push(msg),
    },
  };

  // --- フォーカス対象の準備 ---
  if (active === 'input') {
    const el = document.createElement('input');
    document.body.appendChild(el);
    el.focus();
  } else if (active === 'textarea') {
    const el = document.createElement('textarea');
    document.body.appendChild(el);
    el.focus();
  } else if (active === 'editable') {
    const el = document.createElement('div');
    el.setAttribute('contenteditable', 'true');
    // jsdom は isContentEditable を実装していないので、実ブラウザの挙動を再現する
    Object.defineProperty(el, 'isContentEditable', { value: true });
    document.body.appendChild(el);
    el.focus();
  } else if (active === 'none') {
    // 実ブラウザでは document.activeElement が null になる場面がある。
    // jsdom は常に body を返すので、null を返すよう上書きして再現する。
    Object.defineProperty(document, 'activeElement', { value: null, configurable: true });
  }

  // --- content.js を読み込む（IIFE が実行され、リスナーが登録される）---
  window.eval(CONTENT_JS);

  /**
   * 実際の KeyboardEvent を window に dispatch する。
   * @returns {boolean} defaultPrevented（＝consume() が呼ばれたか）
   */
  function press(key, modifiers = {}) {
    const ev = new window.KeyboardEvent('keydown', {
      key,
      bubbles: true,
      cancelable: true,
      ctrlKey: !!modifiers.ctrl,
      altKey: !!modifiers.alt,
      metaKey: !!modifiers.meta,
    });
    window.dispatchEvent(ev);
    return ev.defaultPrevented;
  }

  return { window, document, opened, messages, press };
}

// ---------------------------------------------------------------------------

test('e: 単語選択中に Gemini を新規タブで開く', () => {
  const { opened, press } = setup({ selectionText: '犬' });
  const prevented = press('e');

  assert.strictEqual(opened.length, 1, 'window.open が1回呼ばれる');
  assert.ok(
    opened[0].url.startsWith('https://gemini.google.com/app?q='),
    'Gemini のURL: ' + opened[0].url,
  );
  assert.ok(
    opened[0].url.includes(encodeURIComponent('犬 とは？')),
    'クエリに「犬 とは？」が含まれる',
  );
  assert.strictEqual(opened[0].target, '_blank', '別タブで開く');
  assert.strictEqual(prevented, true, 'defaultPrevented（consume）される');
});

test('w: 単語選択中に Google 検索を新規タブで開く', () => {
  const { opened, press } = setup({ selectionText: '猫' });
  const prevented = press('w');

  assert.strictEqual(opened.length, 1);
  assert.ok(opened[0].url.startsWith('https://www.google.com/search?q='));
  assert.ok(opened[0].url.includes(encodeURIComponent('猫')));
  assert.strictEqual(prevented, true);
});

test('q: chrome.runtime.sendMessage で close_active_tab を送る', () => {
  const { messages, press } = setup({ selectionText: '' });
  const prevented = press('q');

  assert.strictEqual(messages.length, 1, 'sendMessage が1回呼ばれる');
  assert.strictEqual(messages[0].action, 'close_active_tab');
  assert.strictEqual(prevented, true);
});

test('大文字 E（Shift併用）でも動作する（key を小文字化しているため）', () => {
  const { opened, press } = setup({ selectionText: '鳥' });
  press('E');
  assert.strictEqual(opened.length, 1);
  assert.ok(opened[0].url.startsWith('https://gemini.google.com/app?q='));
});

// --- ここがサイドバー競合修正の肝：処理したらイベントを止める ---

test('e を処理したとき、後続の window capture リスナーへ伝播しない（サイドバー競合対策）', () => {
  const { window, opened, press } = setup({ selectionText: '狐' });

  let sidebarReceived = false;
  // サイドバー拡張を模した「後から登録された capture リスナー」
  window.addEventListener('keydown', () => { sidebarReceived = true; }, true);

  press('e');

  assert.strictEqual(opened.length, 1, 'Gemini は開く');
  assert.strictEqual(sidebarReceived, false, 'サイドバー側リスナーには届かない');
});

test('単語が無いときは consume せず、他リスナーへ伝播する（誤ブロックしない）', () => {
  const { window, opened, press } = setup({ selectionText: '' });

  let sidebarReceived = false;
  window.addEventListener('keydown', () => { sidebarReceived = true; }, true);

  const prevented = press('e');

  assert.strictEqual(opened.length, 0, '単語が無いので何も開かない');
  assert.strictEqual(prevented, false, 'defaultPrevented されない');
  assert.strictEqual(sidebarReceived, true, '他リスナーには通常通り届く');
});

test('document.activeElement が null でも例外を投げず e が機能する（Geminiページ回帰テスト）', () => {
  const { opened, press } = setup({
    url: 'https://gemini.google.com/app',
    selectionText: '犬',
    active: 'none',
  });
  // 例外が投げられていれば press 内の dispatch で処理が中断し opened は 0 のまま
  const prevented = press('e');
  assert.strictEqual(opened.length, 1, 'activeElement=null でも Gemini を開く');
  assert.strictEqual(prevented, true);
});

// --- 入力中は無効化 ---

for (const active of ['input', 'textarea', 'editable']) {
  test(`入力欄（${active}）にフォーカス中は e ショートカットを無効化する`, () => {
    const { opened, press } = setup({ selectionText: '犬', active });
    const prevented = press('e');
    assert.strictEqual(opened.length, 0, '検索は開かない');
    assert.strictEqual(prevented, false, 'イベントを止めない（普通に文字入力される）');
  });
}

// --- 修飾キー併用時はブラウザ標準ショートカットを尊重 ---

for (const mod of ['ctrl', 'alt', 'meta']) {
  test(`${mod}+e はブラウザ標準を尊重して無効化する`, () => {
    const { opened, press } = setup({ selectionText: '犬' });
    const prevented = press('e', { [mod]: true });
    assert.strictEqual(opened.length, 0);
    assert.strictEqual(prevented, false);
  });
}

// --- 無関係なキーは何もしない ---

test('関係ないキー（a）は何もしない', () => {
  const { opened, messages, press } = setup({ selectionText: '犬' });
  const prevented = press('a');
  assert.strictEqual(opened.length, 0);
  assert.strictEqual(messages.length, 0);
  assert.strictEqual(prevented, false);
});
