# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

Nature Remo Cloud API を使い、Nature Remo の家電・センサーを HomeKit に公開する Homebridge の dynamic platform プラグイン（`homebridge-nature-bridge`、platform 名 `NatureBridge`）。

## コマンド

```sh
npm run lint        # ESLint（typescript-eslint の型情報付きルール、--max-warnings=0）
npm run typecheck   # tsc --noEmit（src と test）
npm test            # vitest run（ユニットテスト＋Homebridge 込みの結合テスト）
npm run build       # dist/ を作り直す（tsconfig.build.json、src のみ）

npx vitest run test/platform.test.ts            # 1 ファイルだけ
npx vitest run -t "merges Active, mode"          # テスト名で絞り込み
```

CI（`.github/workflows/ci.yml`）は Node 22 / 24 で `npm ci`（`prepare` でビルドも走る）→ lint → typecheck → test を実行する。

## 前提と制約

- ESM（`"type": "module"`）。相対 import には `.js` 拡張子を付ける。Node 22 以上、Homebridge 1.8 / 2.x。
- **実行時の依存パッケージはゼロ**。HTTP は Node 組み込みの `fetch`。依存を足すと配布物と利用者の環境に入るので避ける。
- GitHub から直接入れられるよう `prepare` でビルドする（`dist/` はコミットしない）。
- Nature Cloud API の上限は **1 アカウント 5 分間に 30 リクエスト**。定期取得 1 回で `GET /1/devices` と `GET /1/appliances` の 2 リクエストを使う。リクエストを増やす変更は慎重に。
- API の型は OpenAPI 仕様（https://swagger.nature.global/swagger.json）の一部を `src/api.ts` に手書きしている。仕様にはエアコンのモード名・風向き・ボタン名などの値一覧が**ない**ため、それらの扱いは推測になる。実データは `test/fixtures/toshiba.json`（東芝のエアコン・テレビ）にあり、推測で書いたロジックはこれで検証する。

## アーキテクチャ

`src/platform.ts` の `NatureRemoPlatform` が中心。各アクセサリーは `StateHandler<T>`（`update(data)` と任意の `dispose()`）を実装し、プラットフォームが状態を押し込む。

- **状態の流れ**: `onGet` から API を呼ばない。定期取得（`poll()`）で得た状態を `update()` で渡し、各ハンドラーが `updateCharacteristic` で反映する。`onGet` はキャッシュした値を返すだけ。
- **書き込み**: 状態を変える API 呼び出しは必ず `platform.command(applianceId, fn)` を通す。呼び出し時刻を記録し、その前に始まった定期取得の結果を捨てる（操作後に表示が古い状態へ戻るのを防ぐ）。エラーは `platform.communicationError()` で `HapStatusError`（「応答なし」）にして throw する。`onSet` が返す Promise は `platform.respondInTime(work, revert)` で包む（2 秒で HomeKit に先に応答する。HAP は 3 秒で警告、9 秒でエラーにするため。遅れて失敗したら `revert` で表示を戻す）。
- **検出**: `discover()` は差分方式。既存のハンドラーは作り直さず、新しい ID だけ作り、消えた ID は `dispose()` して unregister する。`inventoryOf()`（ID・type・IR はシグナルの有無）が変わったときだけ定期取得から再検出する。各アクセサリーの生成は `isolate()` で個別に例外を捕まえる（起動時の未処理の例外は Homebridge 全体を落とすため）。
- **起動時の失敗**: 初回取得が失敗している間は、キャッシュ済みアクセサリーの特性に「応答なし」を返すハンドラーを付ける（`markUnreachable` / `clearUnreachable`）。ネットワークエラーは 5〜40 秒で再試行する。
- **時刻**: API が返す時刻（`created_at`、`X-Rate-Limit-Reset`）はサーバー時刻。`NatureClient.toLocalTime()` で `Date` ヘッダーから求めた時差を補正してから `Date.now()` と比べる。
- **上限の扱い**: `NatureClient` がレスポンスヘッダー（`X-Rate-Limit-*`）から残り回数を覚え、429 の後はリセットまで送らない。残りが少ないと定期取得を後回しにして操作用の枠を残す。

アクセサリーの種類（`src/accessories/`）:

| Nature の type | クラス | 要点 |
| --- | --- | --- |
| Remo 本体（`newest_events`） | `RemoSensorAccessory` | 人感はタイムアウト時刻にタイマーで解除。`online === false` で StatusFault |
| `AC` | `AirconAccessory` | HeaterCooler。HomeKit の複数の set を 500ms まとめて 1 リクエストにする。変換ロジックは `airconLogic.ts`（純粋関数、ユニットテスト対象） |
| `LIGHT` | `LightAccessory` | Lightbulb の On のみ |
| `TV` | `TvAccessory` | 電源状態は API にないので `context.tvActive` に保存 |
| `IR` | `SignalsAccessory` | on/off の信号がそろえば状態付き Lightbulb にまとめ、残りは押すと戻る Switch |
| `EL_SMART_METER` | `SmartMeterAccessory` | Outlet＋Eve の Consumption / Total Consumption（独自 UUID の特性） |

`airconLogic.ts` の主な約束: 電源オフ中の設定変更は送らない（送るとエアコンが起動する）。自動モードなどの相対温度（絶対値 5 以下）には絶対温度を送らない。風量の選択肢が `[""]` だけのモードでは `air_volume` を送らない。

## 壊すと利用者に影響すること

- **アクセサリーの UUID** は `uuid.generate('device:<id>')` / `uuid.generate('appliance:<id>')`。変えると HomeKit 上で別のアクセサリーになり、利用者の部屋割り・シーン・オートメーションが消える。サービスの subtype（`mode-dry`、`input:<ボタン名>`、シグナル ID）も同様。
- **ConfiguredName は作成時だけ設定する**（`ensureService`）。毎回設定するとホームアプリで付けた名前が上書きされる。
- `accessory.context` に保存した値は、Homebridge が正常終了時にしかディスクへ書かない。すぐ残したい値は `api.updatePlatformAccessories()` を呼ぶ。
- 設定キーを足したら `config.schema.json` の `schema.properties` と `layout` の両方に追加する（`test/configSchema.test.ts` が検出する）。真偽値・配列・正の数のキーは `src/config.ts` の `BOOLEAN_KEYS` などにも足す（手書きの config.json の型違いを読み込み時に直している。`test/config.test.ts` がスキーマの型と照合する）。既定値の定数（`DEFAULT_REFRESH_SEC` など）とスキーマの既定値もテストで照合している。

## HAP の注意点

- `setProps` で範囲や `validValues` を狭める前に、特性の値を新しい範囲に入れておく（既定値 0 が範囲外だと警告が出る）。
- Manufacturer / Model / SerialNumber は 2 文字以上でないと HomeKit が拒否する（`setAccessoryInfo` で対処済み）。
- HAP は書き込みに応答した時点で値を保存する。押すと戻るスイッチなどのリセットは、応答の後に `afterAnswer()` で行う（先にタイマーを始めると、送信が遅いときにリセットが上書きされる）。

## テスト

- `test/platform.test.ts` は本物の `HomebridgeAPI` と HAP を使う結合テスト。`HomebridgeAPI` は公開されていないので `../node_modules/homebridge/dist/api.js` から読む。Nature API は `FakeNature` が `fetch` を差し替えて模擬する（`holdAppliances` / `holdPosts` で応答を保留でき、競合状態を再現できる）。HAP の特性の警告（範囲外の値など。本物の Homebridge ではログに出る）は `afterEach` で検出し、1 件でもあればテストを失敗させる。
- 不具合を直すときは、修正を外すと失敗するテストを付ける。

## 文書・リリース

- README、設定画面（`config.schema.json`）、リリースノートは日本語。コードのコメントとログは英語。
- リリースの手順は次のとおり。
  1. `npm version X.Y.Z --no-git-tag-version` をして「Release vX.Y.Z」でコミットし、push する。
  2. CI の成功を確認する。
  3. 注釈付きタグを付けて push する。
  4. タグ時点のコードを別ディレクトリに clone し、lint / typecheck / test を通してから `npm pack` する。
  5. `gh release create` で tarball を添付する。
- コミットは 1Password の SSH 鍵で署名される（`commit.gpgsign`）。署名に失敗しても署名を外して回避しない。
