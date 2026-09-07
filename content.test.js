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

// --- F2 / F3 / d の新規ショートカット ---

test('F2: 単語選択に関係なく Gemini を新規タブで開く', () => {
  const { opened, press } = setup({ selectionText: '' });
  const prevented = press('F2');

  assert.strictEqual(opened.length, 1, 'window.open が1回呼ばれる');
  assert.strictEqual(opened[0].url, 'https://gemini.google.com/', 'Gemini トップを開く');
  assert.strictEqual(opened[0].target, '_blank', '別タブで開く');
  assert.strictEqual(prevented, true, 'consume される');
});

test('F3: 単語選択に関係なく Claude を新規タブで開く', () => {
  const { opened, press } = setup({ selectionText: '' });
  const prevented = press('F3');

  assert.strictEqual(opened.length, 1);
  assert.strictEqual(opened[0].url, 'https://claude.ai/', 'Claude を開く');
  assert.strictEqual(opened[0].target, '_blank');
  assert.strictEqual(prevented, true);
});

test('d: open_gemini_window を screenHeight 付きで送る', () => {
  const { messages, press } = setup({ selectionText: '' });
  const prevented = press('d');

  assert.strictEqual(messages.length, 1, 'sendMessage が1回呼ばれる');
  assert.strictEqual(messages[0].action, 'open_gemini_window');
  assert.ok('screenHeight' in messages[0], 'screenHeight を含む');
  assert.strictEqual(prevented, true);
});

for (const key of ['F2', 'F3', 'd']) {
  test(`入力欄フォーカス中は ${key} を無効化する`, () => {
    const { opened, messages, press } = setup({ selectionText: '', active: 'input' });
    const prevented = press(key);
    assert.strictEqual(opened.length, 0, '何も開かない');
    assert.strictEqual(messages.length, 0, 'メッセージも送らない');
    assert.strictEqual(prevented, false, 'イベントを止めない');
  });
}

// ===========================================================================
// Gemini 側の自動入力・送信（autoSubmit）
// ===========================================================================

const { VirtualConsole } = require('jsdom');
const delay = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Gemini ページ相当の DOM を組んで content.js を読み込む。
 * bodyHtml に入力欄や送信ボタンを配置して各ケースを再現する。
 */
function setupGemini(bodyHtml, { url = 'https://gemini.google.com/app' } = {}) {
  // execCommand 等の未実装警告を握りつぶすため、リスナ無しの VirtualConsole を使う
  const dom = new JSDOM(`<!DOCTYPE html><body>${bodyHtml}</body>`, {
    url,
    runScripts: 'outside-only',
    pretendToBeVisual: true,
    virtualConsole: new VirtualConsole(),
  });
  const { window } = dom;
  window.eval(CONTENT_JS);
  return { window, document: window.document, api: window.__wordSelectorGemini };
}

test('findEditor: .ql-editor が見つかる', () => {
  const { api, document } = setupGemini('<div class="ql-editor" contenteditable="true"></div>');
  assert.ok(api.findEditor(), 'エディタを検出');
  assert.strictEqual(api.findEditor(), document.querySelector('.ql-editor'));
});

test('findEditor: .ql-editor が無くても contenteditable div をフォールバックで見つける', () => {
  const { api } = setupGemini('<div contenteditable="true" id="fallback"></div>');
  assert.ok(api.findEditor(), 'フォールバックで検出');
  assert.strictEqual(api.findEditor().id, 'fallback');
});

test('findSendButton: aria-label が「送信」でも「Send」でも見つかる', () => {
  const jp = setupGemini('<button aria-label="送信">x</button>');
  assert.ok(jp.api.findSendButton());
  const en = setupGemini('<button aria-label="Send message">x</button>');
  assert.ok(en.api.findSendButton());
});

test('insertText: execCommand が使えない環境では input イベントで確実に流し込む', () => {
  const { api, document } = setupGemini('<div class="ql-editor" contenteditable="true"></div>');
  const editor = document.querySelector('.ql-editor');
  let inputFired = false;
  editor.addEventListener('input', () => { inputFired = true; });

  api.insertText(editor, 'テスト質問');

  assert.strictEqual(editor.textContent, 'テスト質問', 'テキストが入力される');
  assert.strictEqual(inputFired, true, 'input イベントが発火する');
});

test('trySubmit: エディタがあれば入力し、送信ボタンをクリックする', async () => {
  const { api, document } = setupGemini(
    '<div class="ql-editor" contenteditable="true"></div>' +
    '<button aria-label="送信">send</button>',
  );
  let clicked = false;
  document.querySelector('button').addEventListener('click', () => { clicked = true; });

  const ok = api.trySubmit('犬 とは？');
  assert.strictEqual(ok, true, '試行成功を返す');
  assert.strictEqual(document.querySelector('.ql-editor').textContent, '犬 とは？', '入力される');

  await delay(600); // trySubmit 内の送信 setTimeout(400) を待つ
  assert.strictEqual(clicked, true, '送信ボタンがクリックされる');
});

test('trySubmit: 送信ボタンが見つからないときは Enter キーで送信する（旧バグの回帰テスト）', async () => {
  // ★ 送信ボタンが無い＝旧コードでは入力すらされなかったケース
  const { api, document } = setupGemini('<div class="ql-editor" contenteditable="true"></div>');
  const editor = document.querySelector('.ql-editor');
  let enterPressed = false;
  editor.addEventListener('keydown', (e) => { if (e.key === 'Enter') enterPressed = true; });

  const ok = api.trySubmit('猫 とは？');
  assert.strictEqual(ok, true);
  assert.strictEqual(editor.textContent, '猫 とは？', '送信ボタンが無くても入力される');

  await delay(600);
  assert.strictEqual(enterPressed, true, 'Enter キーで送信される');
});

test('trySubmit: エディタがまだ無いときは false（ポーリング継続）', () => {
  const { api } = setupGemini('<div>まだ描画されていない</div>');
  assert.strictEqual(api.trySubmit('犬 とは？'), false);
});

test('trySubmit: 送信ボタンが最初 disabled でも、有効化されたらリトライでクリックする（側面パネル併用時の未送信対策）', async () => {
  // 側面パネル併用時など、描画が遅れてテキスト登録前は送信ボタンが disabled のケースを再現
  const { api, document } = setupGemini(
    '<div class="ql-editor" contenteditable="true"></div>' +
    '<button aria-label="送信" disabled>send</button>',
  );
  const editor = document.querySelector('.ql-editor');
  const btn = document.querySelector('button');
  let clicked = false;
  let enterPressed = false;
  btn.addEventListener('click', () => { clicked = true; });
  editor.addEventListener('keydown', (e) => { if (e.key === 'Enter') enterPressed = true; });

  api.trySubmit('犬 とは？');

  // 最初の送信タイミング(400ms)ではまだ disabled → クリックされない
  await delay(500);
  assert.strictEqual(clicked, false, 'disabled の間はクリックしない');
  assert.strictEqual(enterPressed, false, 'disabled ボタンがあるうちは Enter で暴発しない');

  // テキストが登録され送信ボタンが有効化されたと仮定
  btn.disabled = false;

  // リトライ(300ms間隔)で有効化を検知してクリックされる
  await delay(700);
  assert.strictEqual(clicked, true, '有効化後にリトライでクリックされる');
});

test('submit: aria-disabled="true" の送信ボタンはクリックせず false を返す', () => {
  const { api, document } = setupGemini(
    '<div class="ql-editor" contenteditable="true"></div>' +
    '<button aria-label="送信" aria-disabled="true">send</button>',
  );
  const editor = document.querySelector('.ql-editor');
  let clicked = false;
  document.querySelector('button').addEventListener('click', () => { clicked = true; });

  const sent = api.submit(editor);
  assert.strictEqual(sent, false, 'まだ送信できないので false');
  assert.strictEqual(clicked, false, 'aria-disabled のボタンはクリックしない');
});

test('submit: 送信ボタンが無ければ Enter を送って true を返す', () => {
  const { api, document } = setupGemini('<div class="ql-editor" contenteditable="true"></div>');
  const editor = document.querySelector('.ql-editor');
  let enterPressed = false;
  editor.addEventListener('keydown', (e) => { if (e.key === 'Enter') enterPressed = true; });

  const sent = api.submit(editor);
  assert.strictEqual(sent, true);
  assert.strictEqual(enterPressed, true);
});
