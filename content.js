(function() {
    'use strict';

    // --- 1. Geminiサイト上での自動送信処理 ---
    // ここで return しないように変更しました
    if (location.hostname === 'gemini.google.com') {
        // 入力欄（Quillエディタ）を探す。DOM変更に備えて複数のセレクタでフォールバック。
        const findEditor = () =>
            document.querySelector('.ql-editor[contenteditable="true"]') ||
            document.querySelector('rich-textarea [contenteditable="true"]') ||
            document.querySelector('div[contenteditable="true"]');

        // 送信ボタンを探す。aria-label は言語やUI更新で変わるため複数候補を試す。
        const findSendButton = () =>
            document.querySelector('button[aria-label*="送信"]') ||
            document.querySelector('button[aria-label*="Send"]') ||
            document.querySelector('button.send-button') ||
            document.querySelector('button[mattooltip*="送信"]');

        // エディタにテキストを入れる。execCommand が使えない環境では input イベントで流し込む。
        function insertText(editor, text) {
            editor.focus();
            let ok = false;
            try { ok = document.execCommand('insertText', false, text); } catch (e) {}
            if (!ok || editor.textContent.trim() === '') {
                editor.textContent = text;
                editor.dispatchEvent(new InputEvent('input', {
                    bubbles: true, cancelable: true, inputType: 'insertText', data: text,
                }));
            }
        }

        // 送信を1回試みる。実際に送信できたら true、まだできなければ false を返す。
        function submit(editor) {
            const btn = findSendButton();
            if (btn) {
                // テキストが未登録の間、送信ボタンは disabled のまま。
                // その場合は false を返してリトライに委ね、有効化され次第クリックする。
                // （サイドバー＝Gemini/Claudeの側面パネル併用時に、描画が遅れて
                //   「タブは開くが送信されない」問題への対策）
                const disabled = btn.disabled || btn.getAttribute('aria-disabled') === 'true';
                if (disabled) return false;
                btn.click();
                return true;
            }
            // 送信ボタンが見つからない環境では Enter キーで送信する。
            editor.dispatchEvent(new KeyboardEvent('keydown', {
                key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true,
            }));
            return true;
        }

        // 1回の試行：エディタが見つかれば入力し、送信をリトライしながら試みる。成否を返す。
        // ※ 送信ボタンの有無に入力を依存させない（見つからないと入力すらされない旧バグの修正）。
        // ※ 送信ボタンが有効化されるまで（またはタイムアウトまで）繰り返しクリックを試みる
        //   （側面パネル併用時などに1回きりの送信が空振りする問題の対策）。
        function trySubmit(query) {
            const editor = findEditor();
            if (!editor) return false;
            insertText(editor, query);

            let attempts = 0;
            const MAX_ATTEMPTS = 30; // 400ms + 30×300ms ≒ 9.4秒まで送信を試み続ける
            const clearUrl = () => {
                const cleanUrl = location.protocol + "//" + location.host + location.pathname;
                history.replaceState({ path: cleanUrl }, '', cleanUrl);
            };

            const attempt = () => {
                // モデル未登録で送信ボタンが有効化されない／再描画で消えたケースに備え、
                // エディタが空なら入力し直す。
                const ed = findEditor() || editor;
                if (ed.textContent.trim() === '') insertText(ed, query);

                if (submit(ed)) { clearUrl(); return; }              // 送信成功
                if (++attempts >= MAX_ATTEMPTS) { clearUrl(); return; } // 諦める（URLは掃除）
                setTimeout(attempt, 300);
            };

            setTimeout(attempt, 400);
            return true;
        }

        const autoSubmit = () => {
            const query = new URLSearchParams(location.search).get('q');
            if (!query) return;

            const timer = setInterval(() => {
                if (trySubmit(query)) clearInterval(timer);
            }, 500);
            setTimeout(() => clearInterval(timer), 15000);
        };

        // テスト用に内部関数を公開（本番動作には影響しない）
        window.__wordSelectorGemini = { findEditor, findSendButton, insertText, submit, trySubmit };

        if (document.readyState === 'complete') autoSubmit();
        else window.addEventListener('load', autoSubmit);
    }

    // --- 2. 共通のショートカット処理 ---
    let mouseX = 0, mouseY = 0;

    window.addEventListener('mousemove', (e) => {
        mouseX = e.clientX;
        mouseY = e.clientY;
    }, { passive: true });

    function selectWord(x, y) {
        const active = document.activeElement;
        // 入力中（contenteditable等）は選択処理を行わない
        // active は null になり得る（document_start 直後や focus 未確定時）ので必ずガードする
        if (active && (["INPUT", "TEXTAREA"].includes(active.tagName) || active.isContentEditable)) return null;
        
        const sel = window.getSelection();
        const range = document.caretRangeFromPoint(x, y);
        if (range) {
            sel.removeAllRanges();
            sel.addRange(range);
            try {
                sel.modify('move', 'backward', 'word');
                sel.modify('extend', 'forward', 'word');
            } catch (e) {}
            return sel.toString().trim();
        }
        return null;
    }

    window.addEventListener('mouseup', (e) => {
        if (e.button === 0 && window.getSelection().isCollapsed) {
            setTimeout(() => selectWord(e.clientX, e.clientY), 10);
        }
    }, true);

    window.addEventListener('keydown', (e) => {
        const active = document.activeElement;

        // 【重要】Geminiの入力欄でタイピングしている時はショートカットを無効化する
        // これがないと、Geminiへの質問文に「w」や「r」が含まれると誤作動します
        // active は null になり得る（Geminiページ等）ので必ずガードする
        if (active && (["INPUT", "TEXTAREA"].includes(active.tagName) || active.isContentEditable)) return;

        // 修飾キー（Ctrl/Alt/Meta）が押されている時は、ブラウザ標準ショートカットを尊重して無効化
        if (e.ctrlKey || e.altKey || e.metaKey) return;

        const key = e.key.toLowerCase();
        function getTargetWord() {
            let word = window.getSelection().toString().trim();
            if (!word) word = selectWord(mouseX, mouseY);
            return word;
        }

        // ショートカットを処理したら、サイドバー等の他リスナーへ伝播させないよう即座に止める
        function consume() {
            e.preventDefault();
            e.stopPropagation();
            if (e.stopImmediatePropagation) e.stopImmediatePropagation();
        }

        // 【wキー】Google検索
        if (key === 'w') {
            const word = getTargetWord();
            if (word) {
                consume();
                window.open(`https://www.google.com/search?q=${encodeURIComponent(word)}`, '_blank');
            }
        }

        // 【eキー】Geminiでさらに検索
        if (key === 'e') {
            const word = getTargetWord();
            if (word) {
                consume();
                const prompt = `${word} とは？`;
                window.open(`https://gemini.google.com/app?q=${encodeURIComponent(prompt)}`, '_blank');
            }
        }

        // 【qキー】タブを閉じる
        if (key === 'q') {
            if (chrome.runtime && chrome.runtime.id) {
                consume();
                chrome.runtime.sendMessage({action: "close_active_tab"});
            }
        }

        // 【dキー】Geminiを画面左に縦長のポップアップウィンドウで開く
        // （旧 gemini-new-tab-shortcut 拡張の挙動を統合）
        if (key === 'd') {
            if (chrome.runtime && chrome.runtime.id) {
                consume();
                chrome.runtime.sendMessage({
                    action: "open_gemini_window",
                    screenHeight: window.screen.availHeight,
                });
            }
        }

        // 【F2キー】新しいタブで普通にGeminiを開く（単語選択は不要）
        if (key === 'f2') {
            consume();
            window.open('https://gemini.google.com/', '_blank');
        }

        // 【F3キー】新しいタブで普通にClaudeを開く（単語選択は不要）
        if (key === 'f3') {
            consume();
            window.open('https://claude.ai/', '_blank');
        }
    }, true);
})();