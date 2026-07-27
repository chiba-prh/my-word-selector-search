// content.jsからのメッセージを受け取って処理する
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message.action === "close_active_tab") {
        // 命令を送ってきたタブ（自分自身）を閉じる
        chrome.tabs.remove(sender.tab.id);
    }

    // dキー: Geminiを画面左に縦長のポップアップウィンドウで開く
    // （旧 gemini-new-tab-shortcut 拡張の挙動を統合）
    if (message.action === "open_gemini_window") {
        const screenHeight = message.screenHeight || 1080; // 送信元の画面の高さ
        const windowWidth = 600; // ウィンドウの幅（狭めの縦長。お好みで調整可）
        chrome.windows.create({
            url: "https://gemini.google.com/",
            type: "popup", // アドレスバー等を隠したポップアップ
            left: 0,
            top: 0,
            width: windowWidth,
            height: screenHeight,
        });
    }
});