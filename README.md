# RemoteDroid

異なるWi-Fiネットワーク環境下にある制限付きWindows PC（Webブラウザのみ）から、非rootのAndroidスマートフォンをリアルタイムで画面閲覧・リモート操作するためのシステム一式です。

## ディレクトリ構成

```text
remotedroid/
├── .github/workflows/build-apk.yml   # GitHub Actions による Android APK 自動ビルド設定
├── relay-server/                     # Node.js WebSocket (WSS) リレーサーバー (Render無料枠対応)
│   ├── package.json
│   └── server.js
├── android-host/                     # Android ホストアプリ (Kotlin / MediaProjection + AccessibilityService)
│   ├── settings.gradle.kts
│   ├── build.gradle.kts
│   └── app/...
└── web-client/                       # PC ブラウザ用静的フロントエンド (GitHub Pages / Netlify 対応)
    ├── index.html
    ├── style.css
    └── app.js
```

## クイックスタート

1. **リレーサーバーをデプロイ（Render.com）**
   - 本ディレクトリ一式を GitHub リポジトリにプッシュします。
   - Render.com で New Web Service を作成し、Root Directory に `relay-server`、Build Command に `npm install`、Start Command に `npm start` を指定してデプロイします。
   - 発行されたURLを `wss://<your-app>.onrender.com/ws` の形式で控えます。

2. **PCクライアントを公開（GitHub Pages / Netlify）**
   - `web-client/` の3ファイルを GitHub Pages または Netlify で公開します。

3. **Android APK をビルド＆インストール**
   - GitHub リポジトリの Actions タブから `Build Android Host APK` を実行し、生成された `RemoteDroidHost-debug-apk` から `app-debug.apk` をダウンロードして Android 端末にインストールします。
   - アプリ内の「ユーザー補助設定を開く」から **RemoteDroid リモート操作** を有効化します（Android 13以降は「制限付き設定を許可」が必要）。
   - リレーサーバーURL・ルームID・パスコードを入力して共有を開始し、PCブラウザから同じ情報で接続します。
