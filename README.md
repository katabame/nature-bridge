# homebridge-nature-bridge

[Nature Remo](https://nature.global/) の家電とセンサーを HomeKit に公開する [Homebridge](https://homebridge.io/) プラグインです。[Nature Remo Cloud API](https://developer.nature.global/) を使います。

## 対応機器

| Nature Remo 側 | HomeKit 側 | 備考 |
| --- | --- | --- |
| Remo 本体のセンサー（`newest_events`） | 温度 / 湿度 / 照度 / 人感センサー | 搭載しているセンサーだけを公開します。Remo がオフラインのときは「異常あり」と表示します |
| エアコン（`AC`） | ヒーター・クーラー | 電源、冷房・暖房・自動、設定温度、風量、首振り（対応機種のみ）。除湿・送風は別スイッチで操作します |
| 照明（`LIGHT`） | 電球 | オン・オフ |
| テレビ（`TV`） | テレビ | 電源、入力切替（`input-*` ボタン）、リモコンの十字キー、音量 |
| 自分で登録した赤外線家電（`IR`） | シグナルごとのスイッチ | オンにすると信号を送り、1 秒後に自動でオフに戻ります |
| スマートメーター（`EL_SMART_METER`、Remo E / E lite） | コンセント＋Eve の電力値 | 瞬時電力 (W) と積算電力量 (kWh)。オプションで照度センサーも追加できます（lux = W） |

## 設定

アクセストークンは [home.nature.global](https://home.nature.global) で発行してください。

```json
{
  "platform": "NatureBridge",
  "name": "Nature Remo",
  "accessToken": "YOUR_TOKEN",
  "refreshInterval": 60
}
```

| キー | 既定値 | 説明 |
| --- | --- | --- |
| `accessToken` | （必須） | Cloud API のアクセストークン |
| `refreshInterval` | `60` | 状態を取得する間隔（秒）。最小値は 30 |
| `exposeSensors` | `true` | Remo 本体のセンサーを公開する |
| `motionTimeout` | `120` | 最後の人感イベントから、動きありとして扱う秒数 |
| `exposeSignals` | `true` | 赤外線家電のシグナルをスイッチとして公開する |
| `exposeAirconModeSwitches` | `true` | エアコンの除湿・送風モードをスイッチとして公開する |
| `smartMeterLightSensor` | `false` | スマートメーターの電力 (W) を照度センサーの lux として公開する。ホームアプリのオートメーションで使うためのものです |
| `exclude` | `[]` | 公開しない家電やデバイスの ID またはニックネーム |

## 補足

- **API のリクエスト上限**: Cloud API は 1 アカウントあたり 5 分間に 30 リクエストまでです。1 回の状態取得で `GET /1/devices` と `GET /1/appliances` の 2 リクエストを使うので、既定の 60 秒間隔では 5 分間に 10 リクエストになります。429 が返ったときは `X-Rate-Limit-Reset` の時刻まで送信を止めます。
- **エアコン**: ホームアプリは電源・モード・温度をほぼ同時に送ってくるので、0.5 秒待ってからまとめて 1 回のリクエストにしています。電源オフの間に温度だけ変えた場合は、エアコンが勝手に起動しないよう何も送りません。
- **テレビ**: Cloud API はテレビの電源状態を返さないため、最後に操作した状態をプラグイン側で覚えておきます。1 つのブリッジに複数のテレビを入れると、iOS の制限で正しく表示されないことがあります。
- **風量**: 風量 1〜N と「自動」を 0〜100% のスライダーに割り当てています。「自動」は 100% です。
- **首振り**: 風向きの選択肢に `swing` がある機種だけ表示します。首振りをオフにすると、風向きを `auto`（なければ最初の固定位置）に戻します。
- **家電の追加・削除**: Nature アプリで家電を追加・削除すると、次の状態取得のときに HomeKit にも反映されます。Homebridge の再起動は不要です。

## 開発

```sh
npm install
npm test          # ユニットテストと Homebridge 込みの結合テスト（vitest）
npm run build     # dist/ に出力
```
