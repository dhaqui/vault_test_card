# PayPal Save Cards for Purchase Later (3DS) — Railway Ready

PayPal JS SDK の `CardFields` コンポーネントを使い、**カードを保存するだけ**（即時決済なし）の Vault フローを実装したサンプルです。3D Secure 強制 (`SCA_ALWAYS`) でセットアップトークンを生成します。

参照: <https://developer.paypal.com/docs/checkout/save-payment-methods/purchase-later/js-sdk/cards/>

## 構成

```
.
├── server.js              Express サーバー本体
├── views/index.ejs        フロント (CardFields + 3DS ハンドリング)
├── public/styles.css      スタイル
├── package.json
├── .env.example
└── .gitignore
```

主な API エンドポイント:

| メソッド | パス | 役割 |
| --- | --- | --- |
| POST | `/api/vault/setup-token` | `verification_method: SCA_ALWAYS` 付きで Setup Token を生成 |
| POST | `/api/vault/payment-token` | `onApprove` で受け取った Setup Token を Payment Token に交換、保存 |
| GET  | `/api/vault/payment-methods/:customerId` | （任意）保存済みカード一覧をハッシュ化した参照 ID で返す |
| GET  | `/healthz` | ヘルスチェック |

## ローカル実行

```bash
cp .env.example .env
# PAYPAL_CLIENT_ID / PAYPAL_CLIENT_SECRET を埋める
npm install
npm run dev
```

ブラウザで <http://localhost:8888> を開き、テストカードを入力して「カードを保存」を押すと、3DS モーダル → サーバー側で Payment Token に交換 → ステータス表示、という流れになります。

### テストカード（3DS シナリオ含む）

ドキュメント記載の Visa/Mastercard を使ってください。3DS 認証画面が出るカードと出ないカードがあります。Sandbox の Developer Dashboard > Mock > Credit Card Generator でも生成可能。

## Railway デプロイ

1. このリポジトリを GitHub に push
2. Railway で **New Project → Deploy from GitHub Repo** を選択し、本リポジトリを選ぶ
3. Railway の **Variables** タブで以下を設定:
   - `PAYPAL_CLIENT_ID`
   - `PAYPAL_CLIENT_SECRET`
   - `PAYPAL_ENV` = `sandbox`（本番時は `live`）
4. Railway は `npm start` を自動で叩きます。`PORT` は Railway が自動注入するので設定不要
5. 払い出されるパブリック URL でアクセス確認

> Railway のビルダーが Node 18+ を選んでいることを確認してください。`package.json` の `engines.node` で指定済みです。

## 本番化の前にやるべきこと

このサンプルは「動かして体感する」用に作っているので、本番で使う前に以下が必要です。

- **`savedTokens` Map を DB に置き換え**（Postgres / DynamoDB など）。今はメモリなのでサーバー再起動で消えます。
- **認証の追加**: 現状はログインの概念がないので、誰がカードを保存しているか紐付けできません。`/api/vault/setup-token` を呼ぶ前に自社の認証セッションでユーザを特定し、既存の PayPal `customer.id` があれば `customerId` を渡してください（コード内コメント参照）。
- **`liabilityShift` の判定強化**: 現状はログ出力のみ。`NO` / `UNKNOWN` の場合に保存を拒否するなど、リスクポリシーに合わせた処理を追加。
- **CSRF / レート制限**: `express-rate-limit` などを導入。
- **PayPal Webhook**: `VAULT.PAYMENT-TOKEN.CREATED` などの Webhook を受けるエンドポイントを追加すると、非同期での状態同期が確実になります。
- **ログのマスキング**: `last_digits` や `customer.id` 以外を出さないようロガーを整える。
- **PayPal-Request-Id の冪等性**: 現状は `crypto.randomUUID()` で毎回新しい ID を発行しています。リトライ時に同じ ID を使い回す設計にすると、二重作成を防げます。

## 仕組みのおさらい

1. ブラウザが `/api/vault/setup-token` を叩く → サーバーが PayPal `/v3/vault/setup-tokens` に **空の card + `verification_method: SCA_ALWAYS`** で POST → setup token を返す
2. SDK が hosted iframe でカード番号を回収し、必要なら 3DS モーダルを表示
3. `onApprove({ vaultSetupToken, liabilityShift })` 発火 → ブラウザが `/api/vault/payment-token` に POST
4. サーバーが PayPal `/v3/vault/payment-tokens` に SETUP_TOKEN を交換リクエスト → 永続的な `payment-token` と `customer.id` を取得 → 自社 DB に保存

これで、後日この `payment-token` を Orders API の `payment_source.token` に渡せば、買い手が不在でも課金できます。
