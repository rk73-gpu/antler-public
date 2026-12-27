# antler

院内の業務連絡に使う、チャットWebアプリ。スマートフォンのブラウザで使える。サーバはDockerのコンテナ1つで動き、データベースなどの追加の準備はいらない。

- **アカウント**: 利用申請、管理者による承認・却下・停止、パスワードの変更と再設定
- **チャンネル**: 1対1と複数人の会話、招待、名前の変更、メンバーを外す、退出
- **メッセージ**: すぐ届く新着、未読数、編集、削除、検索
- **ファイル**: 画像・音声・任意のファイルの共有。画像と音声は画面内で開ける


## 必要なもの

Docker と Docker Compose。ブラウザは、iPhoneのSafari、AndroidとPCのChrome、Firefoxの新しい版を想定している。

## 起動(Docker)

```bash
git clone https://github.com/rk73-gpu/antler-public.git
cd antler-public
cp .env.example .env      # ADMIN_PASSWORD を設定する
docker compose up -d --build
```

`http://<サーバのIPアドレス>:8080` を開き、管理者でログインする。`ADMIN_PASSWORD` を空にした場合は、
`docker compose logs antler` に表示された初期パスワードを使う。

### 使い始めるまで

1. 使う人が、ログイン画面の「はじめての方は利用を申請」から申請する
2. 管理者が「ユーザ管理」で承認する
3. 承認された人がログインし、一覧の右上の「+」から相手を選んでチャンネルを作る

イメージの作成時はインターネット接続が必要。接続できないサーバには、別のPCで作ったイメージを
`docker save antler -o antler.tar` で書き出し、サーバで `docker load -i antler.tar` して `docker compose up -d --no-build` する。

## 操作の記録

誰がいつ何をしたかを、CSVで取り出せる。Excelで開ける。

```bash
docker compose exec -T antler node server/src/audit-export.ts > audit.csv
```

## 更新

OSやライブラリの脆弱性の修正を取り込むため、月に1回ほど、バックアップを取ってから実行する。

```bash
git pull
docker compose build --pull --no-cache
docker compose up -d
```

## バックアップと復元

DBとファイルはすべてDockerボリューム `antler_data` にある。整合性を保つため、止めてから取る。

```bash
mkdir -p backup
docker compose stop
docker compose run --rm -T antler tar czf - -C /data . > backup/antler.tgz
docker compose start
gzip -t backup/antler.tgz && echo OK
```

バックアップには全員のメッセージとファイルが暗号化されずに入る。保存先は、見られる人を限った場所にすること。

復元は次のとおり。**現在のデータは消える。**

```bash
docker compose stop
gzip -t backup/antler.tgz && docker compose run --rm -T antler \
  sh -c 'find /data -mindepth 1 -delete && tar xzf - -C /data' < backup/antler.tgz
docker compose start
```

`docker compose down -v` はデータごと消えるので使わない。

## 開発

Node.js 24以上。

```bash
npm install
ADMIN_PASSWORD=dev-password npm run dev   # http://localhost:5173
npm run typecheck
npm test

# 画面テスト(iPhone・Android・PC相当のブラウザ)。初回だけブラウザを入れる
npx playwright install --with-deps chromium webkit firefox
npm run build && npm run test:e2e
```

- `server/`: Fastify + SQLite(Node.js内蔵)。TypeScriptをNode.jsが直接実行するため、ビルドは不要
- `web/`: React + Vite
- `shared/types.ts`: APIの型
- `e2e/`: 画面テスト

## 主な仕様

権限と見える範囲
- 途中から招待された人には、招待前のメッセージとファイルを見せない
- メッセージとファイルを編集・削除できるのは、送った本人だけ。削除した内容はサーバからも消え、「削除されました」の表示だけが残る(以前に取ったバックアップには残る)
- チャンネル名の変更とメンバーを外す操作は、チャンネルの管理者(作成者)か、そのチャンネルに参加しているシステム管理者ができる
- 退出した人・外された人は、すぐに何も見られなくなる。招待し直されても、以前の分は見えない
- チャンネルの管理者が退出すると、いちばん長く参加している人に引き継ぐ。最後の1人が退出すると、内容はすべて消える
- 検索の対象は、自分に見えるメッセージとファイル名だけ

ファイル
- 1件50MB、1人あたり24時間で合計500MB・累計5GB、全体で50GBまで。`.env` で変更できる。使用量はユーザ管理画面に出る
- サーバの空き容量が1GBを切ると、ファイルを受け付けない(文章は送れる)
- 画面内で開くのは画像と音声の決まった形式だけ。ほかはダウンロードになる

ログイン
- 最後に使ってから約7日で切れる。停止・権限変更・パスワード再設定では、すぐにログアウトされる
- 失敗は、同じ接続元とIDの組で5分間に10回まで。IDと同じものや単純なパスワードは使えない
- パスワードを忘れた人には、管理者がユーザ管理画面で再設定する

運用
- ログイン、承認、停止、招待、編集、削除、ファイルを開いた操作などを、日時・操作した人・接続元とともに記録する。アプリを更新しても残り、アプリからは変更も削除もできない。本文やファイル名は記録しない
- 新着はSSE(HTTP)で届く。画面を閉じている間の通知はない

## 注意

HTTPで動くため、パスワードも本文も暗号化されずに流れる。信頼できる院内ネットワークだけで使い、インターネットに公開しないこと。

業務連絡のためのアプリで、診療録など法令で保存が義務づけられた記録の保管には使えない(編集前・削除前の内容は残らない)。
