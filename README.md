# yata

> **音声から「かわいくなさ」を多次元的に発見する。それに失敗したら「かわいい」。**

**yata**（八咫鏡 — 音という鏡）は、音声から「かわいくなさ（＝聴き手の身体が『一緒にいたくない』と感じる兆候）」を **74次元** で検出し、LLM が少ないトークンで音を「視る」ための **LLM 音声可視化（Text / SVG / PNG）** まで備えた、**ゼロ依存・純 JavaScript (ESM)** の検証スイートです。

人声・ささやき・韻律・間/リズム・UI音/効果音・電子音・空間/ステレオ・録音/デジタル劣化・心理音響まで、TTS に閉じず音全般を対象とします。

- 設計思想の背景: [`docs/PHILOSOPHY.md`](docs/PHILOSOPHY.md)
- 番人 LLM・開発憲法: [`AGENTS.md`](AGENTS.md)

---

## yata で Genesis を映す

[TTS-LABO の Genesis](https://github.com/poidowl/TTS-LABO/tree/Genesis/concepts/genesis) がローカルに保存したフォルダを1つ指定する。Node 20 以上。合成エンジンや音声サービスの再起動は不要。

```sh
node bench/genesis.mjs /path/to/institute-XXXX ./mirror-01
node bench/genesis.mjs /path/to/corpus-XXXX ./mirror-02 --clip 0
node bench/genesis.mjs /path/to/parallel-XXXX ./mirror-03 --study 1-D
node bench/genesis.mjs /path/to/genesis-pairs ./mirror-04
```

### TTS-LABO & Genesis v2.8.0-operators 物理レンズ（v0.14・非拒否）

[`poidowl/TTS-LABO`](https://github.com/poidowl/TTS-LABO) と [`poidowl/genesis`](https://github.com/poidowl/genesis)（`v2.8.0-operators`）から持ち帰った、依存ゼロ・純 JS の **非拒否（non-veto）物理レンズ群** を `src/lenses/` に収録しています。`core_veto`（`F1`–`F6`）の合否や既存 `F1`–`F74` 閾値、`extractFeatures()` の処理速度、`renderTextVision()` の行数制限（`micro <= 15` / `compact <= 32`）には影響しません。

| レンズ | モジュール | 測るもの |
| --- | --- | --- |
| **MIMI 0.1** | `src/lenses/mimi.mjs` | 5次 Butterworth 3 kHz HPF の 5 ms フレーム突出（SOLO `+15 dB` / 任意 REF `+9 dB`） |
| **Link 01** | `src/lenses/cross_band_link.mjs` | LR4 3 kHz 分割の低域×高域 10 ms 包絡差分コサイン類似度（帯域ズレ検出） |
| **Air-Caress 1D** | `src/lenses/air_caress.mjs` | 48 kHz 1D 躍度比・曲率・1.85–5.6 kHz クリック波高率・ポーズ呼吸床 |
| **Flight SVD & シラフ度** | `src/lenses/vowel_svd_flight.mjs` | 連続声門位相 28帯域 ERB SVD（`tractSvd90`）と咽頭ホンク／ろれつ崩壊監査、`KOE1` 直接解析 |
| **3層対数ラグ RGB 骨格** | `src/lenses/lag_rgb.mjs` | 零FFT `0.25–760 ms` の声道長骨格・声門閉鎖非対称 `R`・乱流 `B`・長ラグ再帰（PNG/SVG 出力） |
| **Genesis 演算子 & GVOX 検査** | `src/lenses/genesis_vessel.mjs` | 盲目 PCM→`alpha`/`condensationS`/`sigma`/`lambdaEst`/フレーズ傾斜フロー抽出、および `GVOX v1`（2,953 B QR ゲノム）・`.vessel.json`・`.voicelaws.json`・`.lawbook.json`・`FS01` 監査 |

```sh
node unkawaii_detector.mjs voice.wav --lenses
node unkawaii_detector.mjs voice.wav --view compact --lenses --lag-png lag.png --lag-svg lag.svg
node unkawaii_detector.mjs --compare before.wav after.wav --lenses
node unkawaii_detector.mjs --inspect-genesis /path/to/orphan.gvox.txt
node unkawaii_detector.mjs --inspect-genesis /path/to/orphan.voicelaws.json
```

`bench/genesis.mjs` は `pairs.json`（`{ id?, text?, base, after, teacher?, gvox?, voicelaws? }` の配列）も受け取り、新レンズの記述値（`mimiDb` / `linkCos` / `caress` / `tractSvd` / `sobriety` / `lagAsym`）を並べて比較します。

新規出力先の index.html を開く。台詞と実験を選び、音の谷・音色変化のピーク付近を再生、判定が切り替わった軸と根拠、処理式と素材履歴を見比べる。画面下のリンクで同じ実験の比較を直交性の画面に渡す。結果は genesis.json、軸の重なりは axes-*.json にも保存する。入力は変更しない。**音声、台詞、素材番号や認識結果を含むため、出力も非公開のローカル領域に置く。** HTML は外部通信不要。

| 入力 | 左 → 右 | 補足 |
| --- | --- | --- |
| corpus.json | ぬくみ → VOICEVOX | 素材の対応と手本との差 |
| registry.json の resonance | 基準 → 調整音 | 第3音は VOICEVOX。帯域境界と調整量を表示 |
| registry.json の sieve | 補正前 → 補正後 | 第3音は元のぬくみ。無加工・平坦化・帯域の偏り・乱れ・響き班の音を別々に集計 |
| registry.json の hikkoshi / kuda | 再描画した基準 → 候補 | [TTS-LABO #30](https://github.com/poidowl/TTS-LABO/pull/30) 形式。再認識結果があれば併記 |
| results.json | base → 各案 | 既定は最後の周。--study で別の案も指定可能 |

--clip は0始まりの文番号。研究所の --study は r1-1 等のID。研究所では比較音のある完了済み研究が対象で、ASR だけの実行には対応しない。同じ台帳の最初の ASR 結果を文番号で結び、脱落候補の切り出しがあれば再生できる。元音の認識結果と候補の再認識は別々に表示する。

手本を含む組は48 kHz のぬくみを低域通過後24 kHzに間引いて測る。ほかは48 kHz。再生は元ファイルを使う。軸ごとの「距離の縮小」は基準と参照の絶対差から、比較音と参照の絶対差を引いたもの。聴感の改善を保証しない。並列実験の FS01 は同じ長さのパケットで10 msごとの同じ格納位置を比較する。素材やタイミングが変われば別の音同士が対応しうる。差のあったフィールドから原因を断定しない。配信への自動反映なし。

### 半 dB 実験を映す

[Genesis の small_steps.py](https://github.com/poidowl/TTS-LABO/blob/Genesis/concepts/genesis/SMALL_STEPS.md) で作った steps-XXXX をそのまま入力にできる。

```sh
node bench/genesis.mjs /path/to/steps-XXXX ./mirror-04
```

同じ台詞で継ぎ目の減衰、高域の増減、無加工を比較する。FS01 の振幅バイトを読み直し、変更区間・部分音の周波数範囲・個数を表示。区間のボタンは開始の180 ms手前から再生する。表示する設計図の境界と実際に波形が変わる時刻は、窓の重なり等によりずれる場合がある。

FS01 と WAV を保存時のハッシュと照合する。変更したフレーム、振幅以外の書き換え、指定帯域や記録した境界からの逸脱、無加工時の音声不一致も検査する。これはファイルの取り違えを見つけるための照合で、合成の正しさや聞こえ方を保証しない。

「同じ台詞で実験を横断」は元の設計図と基準 WAV が同一の実験だけを結ぶ。「同じ実験の全比較」は別の台詞でも傾向が続くかを見る。無加工と正負の対照は独立試行ではない。少数の対照から軸の独立性を断定しない。

## 測定軸の直交性を調べる

同じ素材を少しずつ変えたとき、どの測定器が一緒に動き、どの測定器だけが反応するか。既存の判定を変えずに調べる。ここでの直交性は応答ベクトルの角度を指す。聴き手の好みと独立な表現の自由度を扱う ORTHOGONAL_AXES は従来どおり。

```sh
# 手持ちの朗読や効果音に対照加工を加える
node bench/orthogonality.mjs audit-01 speech.wav chime.wav
# 同じ台詞の基準と候補を交互に指定する。Genesis の出力にも使える
node bench/orthogonality.mjs --pairs audit-02 a/base.wav a/candidate.wav b/base.wav b/candidate.wav c/base.wav c/candidate.wav
```

新規出力先の index.html を開き2軸を選ぶ。Aのみ・両方・Bのみ・変化なしは、各軸で検出のオン／オフが変わった件数。ボタンを繰り返し押すと該当音を順に試聴できる。表には連続値の差も残す。audit.json に元ファイル名と測定値を記録し、試聴用 WAV を同じ場所に保存する。非公開音声では出力先も非公開にする。

- 通常はモノラル化し、2 Hz・9 Hz の振幅変調、一次差分の加算、一次全域通過フィルタ、中央の短い音量の谷を各2強度で生成する。基準を含め素材ごとに RMS を揃え、共通ゲインでピークを抑え16 bit WAV にしてから測る。各加工に副作用がある。中央が無音なら谷が効かないこともある。
- --pairs は各組のサンプルレート・チャンネル数を揃えた WAV をそのまま使う。録音レベルや台詞の違いも影響する。比較は同じ素材内で行い、別の素材群でも再確認する。
- 各軸の変化量（加工後 − 基準）を並べ、共通観測3件以上でコサイン類似度を計算する。+1 は比例、−1 は逆比例、0 はこの実験内で直交。無反応や観測不足は未判定。初期表示は全件観測かつ3件以上動いた軸から絶対値が最大の組を優先。witness は符号を揃え単位長にした2軸の差が最大の比較。閾値のオン／オフと連続値の類似は区別する。
- 実効次元は全件で観測でき変化した軸を単位長にし、グラム行列 G の tr(G)² / tr(G²) で計算。比較件数が上限。微小な動きも等重みで、加工の選び方や重複でも変わる。独立な聴感の総数や音の良さを表す値ではない。
- 既存の隔離軸・tokiko由来の軸・F30 は集計外。短い谷 dip、緩い強弱 contour に加え、motion は連続する約50 ms分のメル分析フレームでスペクトル形状が何方向に動くかを見る。48帯域の隣接電力を24組にまとめ、平方根を取りフレームごとに単位長にして上と同じ実効次元を計算。活動窓が8個以上なら90パーセンタイルを返す。いずれも記述値で拒否判定なし。

## Astra · 一息の中の流れを比べる

同じ台詞の2テイクを `node bench/compare_legato.mjs before.wav after.wav` で比較できる。
既存の F71–F74 に加え、`extractFeatures(...).phraseFlow` に二つの記述値を返す。

- **短い谷（dip P90）** は、連続した活動区間内で、前後30 msの両端が有声のときに中央の音量が両端より何 dB 沈んだかの90パーセンタイル。
- **ゆっくりした強弱（contour P90−P10）** は、連続した活動区間で200 ms平均した音量の広がり。有声で終わる窓だけを集計する。

短い谷が浅くても、ゆっくりした強弱まで失われていれば一様に平らになった可能性がある。通常の発音でも谷は生じる。二値に合否や優劣は付けず、最も深い谷の時刻を聴き直す。各指標の有効窓が8個未満なら値は `null`。この窓数は重なりを含む。

[日本語朗読の対照試聴](bench/phrase-flow-ab.wav) は LibriVox『小倉百人一首』の [tuning 用原音](https://archive.org/download/hyakunin_isshu_librivox/hyakunin_001-010_teika.mp3) の18秒から3.5秒（public domain）。前半が原音、後半が同じ声に9 Hzの振幅変調を掛けたもの。実効音量を合わせた。短い谷は0.25→5.78 dB、ゆっくりした強弱は1.90→1.87 dB。この1録音の加工対照での動作確認であり、自然さの合格基準には使わない。

## 第0公理（思想）

1. **「かわいい」は全部は書けない。でも「かわいくない」は書ける。**
2. 音は「鏡」であり、威圧・トゲ・計算・空洞・破綻・息苦しさ・不自然な間といった「一緒にいたくないなにか」が映ったとき、ヒトはかわいくないと感じる。
3. 74次元の反証軸（Falsifiers `F1`–`F74`）をすべてすり抜けて反証に失敗した音だけを `SURVIVED_KAWAII_CANDIDATE` として残す。
4. すり抜けた反例が見つかったら、新しい検出軸を1本追加して篩（ふるい）を細かくする。

---

## 74次元の「かわいくなさ」反証軸 (`F1`–`F74`)

| カテゴリ | 軸 ID | 検出対象 |
| :--- | :--- | :--- |
| **Core (v0.1 互換)** | `F1`–`F6` | 鋭いエッジ/高域攻撃（ささやき保護付き）、機械的硬直、純ノイズ、無相関チャネル、ぶつ切り語尾、フルスケール破綻 |
| **波形・ダイナミクス** | `F7`–`F11` | サブフルスケール平坦クリップ、DCオフセット、微小クリック/欠落、音圧の壁（息苦しさ）、機械的トレモロ |
| **攻撃性・心理音響** | `F12`–`F16`, `F31` | 威圧的低音域、超低域ランブル、ヘルムホルツ粗さ（うなり）、耳障りな高域ホイッスル、歯擦音フィズ、力み（ささやき保護付き） |
| **空洞・音色停滞** | `F17`–`F20`, `F32` | 金属的コム共振、箱鳴り/こもり、電話帯域制限、無菌純音ビープ、音色の完全停滞 |
| **韻律・制御・間** | `F21`–`F27` | 低HNRノイズ沼、平坦モノトーン、不安定ピッチ揺れ、作為的LFOビブラート、Auto-Tune階段、語中リバウンド衝撃、メトロノーム硬直 |
| **環境・デジタル・空間** | `F28`–`F30` | 50/60Hz 電源ハム、ビットクラッシュ/折り返し、ステレオ位相反転・極端な偏り（モノラル自動スキップ） |
| **反霧ミラー (v0.9)** | `F33`–`F40` | 遠隔張り上げ、チップマンク過剰高ピッチ、合成チューブ平坦（80–200Hz欠落＋高域塗りつぶし）、調音継ぎ目、非連動高域エキサイタ、スペクトル鈍化、硬直音節拍子、対称声門スパイク |
| **韻律・調音ダイナミクス (v0.10)** | `F41`–`F48` | 語尾下落欠如、音節ダイナミクス平坦、無声子音枯渇、HNRコントラスト平坦、鈍重調音、ピッチアクセント硬直、機械的ポーズ詰め込み、均一アタック固定 |
| **空間・コーデック・位相 (v0.10)** | `F49`–`F56` | 過剰残響テイル、プリエコー滲み、帯域穴あき、倍音位相コーラス、高域帯域カットオフ、コンプポンピング、倍音間バズ床、位相固定インパルスバズ |
| **微細表現・声区・聴覚疲労 (v0.10–v0.11)** | `F57`–`F65` | 語尾減衰単調、高次フォルマント凍結、近接低中域ブーミー、歯擦音引き伸ばし、ボーカルフライ引きずり、声区破綻ジャンプ、微細トレモロ緊張、外耳道疲労指数、**高域位相粒立ち (`F65`)** |
| **測定軸 (tokiko 数値比較)** | `F66`–`F70` | 声の立ち上がり時間（最鋭の1点は除外・声門ビート耐性校正済み）、破裂の >3 kHz と後続母音の対比（いちばん弱い破裂を残す）、短い鼻音ピーク、2.8–3.8 kHz 共鳴峰、4.7–5.2 kHz 共鳴の谷。`F31` / `F35` / `F40` は触らない。`F38` が消えても改善の根拠にしない |
| **流麗さ・境界分布ミラー (v0.13)** | `F71`–`F74` | 有声境目の `F1`–`F3` フォルマント・包絡段差 `P85`（`F71`）、全 `C↔V` 境界＋無声化破裂の高域・傾斜ショック `P75`（`F72`）、有声共鳴内の口腔対ムラ 20ms 開閉急崖 `P85`（`F73`）、声門努力（$F_0$・傾斜）から遊離した後段 AGC 音量揺れ（`F74`） |

全軸の一覧は `node unkawaii_detector.mjs --list-falsifiers` で確認できます。

### 判定ポリシーと v0.4–v0.11 の主な改善

- **既定ポリシー = `core_veto`**: `F1`–`F6`（`ORIGINAL_6_FALSIFIERS`）のみでハード拒否を行い、`F7`–`F74`（`TOOLBOX_FALSIFIERS`、`F30` 除く67軸）は非拒否の診断ヒント、`F30`（ステレオ逆相）は直交軸（`ORTHOGONAL_AXES`）として分離します。
- **`--policy shelf_veto --contested ...`**: Protected Shelf 監査（`auditFalsifiersAgainstShelf`）で `CONTESTED` になった軸の拒否権を自動停止します。全74軸ハード拒否が必要な場合のみ `--policy veto_all` を明示指定します。
- **v0.11 高域位相粒立ちミラー（`F65_HF_PHASE_GRAININESS`・追加 FFT ゼロ）**:
  - 1.2–4.5 kHz 聴覚フィルタ帯域（2400 Hz, Q=0.8）の時間波形尖度（`hfBandWaveKurt` — Patterson 1987 / Kohlrausch 1995）を実装し、広帯域では見逃される高次倍音の位相揃え「粒立ち」を捕捉（約 21ms のサンプルレート連動窓、有声母音コア窓 `<4` では `observed: false` 扱い）。38 クリップ監査で既存64軸すべてと **64/64（100.0%）直交（`max |r| = 0.542`）**。
- **v0.10 64軸直交ミラー（`F41`–`F64`・追加 FFT ゼロ）**:
  - 3つの新規モジュール（`src/falsifiers/dynamics.mjs`、`src/falsifiers/acoustics.mjs`、`src/falsifiers/fatigue.mjs`）で 24 軸を追加し、64×64 相関監査で `1,977 / 2,016` ペア（`98.07%`）が `|r| < 0.60`。※直交＝重複が少ないことの証拠で、正しく見分ける証拠ではありません。監査セットに非CC0の VOICEVOX 音声が含まれ、音声も監査スクリプトもリポジトリに無いため **再現不能・証拠としては撤回**（v0.11.1）。
  - **オーナー耳による Goodhart 罠修正**: `F35_SYNTHETIC_TUBE_FLATNESS` から生ジッタ下限ペナルティ（`jitter < 0.048`）を撤去。生ジッタ追従が合成側に喉の痰がらみノイズを誘発する問題を解消し、物理的な低域ボディ欠落＋高域塗りつぶし検出へ純化。
- **v0.9 反霧ミラー（`F33`–`F40`）& `F1` ささやき保護**:
  - `F1_HARSH_EDGE` に Arnal 4–16 Hz 発話変調 vs 30–150 Hz 粗さ帯を用いた `isSoftHumanWhisper` ガードを追加し、人間の柔らかいささやきを通しつつ猫の威嚇・怒ったトラ・鋭いエッジを捕捉。
  - 合成音声の「霧・継ぎ目・エキサイタ分離・硬直拍子」を捉える `F33`–`F40` を追加（旧記載の「生声・VOICEVOX vs 合成で `AUC = 1.000`」は、VOICEVOX が CC0 でなく音声・スクリプトも未収録のため撤回。`F37`・`F38`（および実音 10% 以下の `F24`）は現在 `tokiko_derived` タグ付き）。
- **v0.8 Core-6 実音キャリブレーション、F5 観測可否（`observed` / `[UNOBSERVED]`）& 未見 PD/CC0 ホールドアウト評価**:
  - **Core-6 物理修正**: `F5_ABRUPT_TAIL` が録音末尾 15ms に音が残る途中切り出し（`tailTruncatedAtEof`）を誤爆せず `observed: false`（`[UNOBSERVED]`）として「自然な余韻（`observed: true, score: 0`）」と明確に分離。`F3_PURE_NOISE` にスペクトル平坦度ガード（`>= 0.25`）、`F4_NO_COMMON_CAUSE` に RMS×重心相関、`F1_HARSH_EDGE` に無声ラフヒス／非周期ラフうなり検出を追加。
  - **未見 PD/CC0 ホールドアウト評価（ゼロ調整）**: 閾値調整に一切使っていない Public Domain / CC0 音源 9 本（人間の「しーっ」・ささやき・発話・子犬・怒ったトラ・路面電車警告音・食洗機）での実測を [`bench/real_audio_audit/HELDOUT_RESULTS.md`](bench/real_audio_audit/HELDOUT_RESULTS.md) に公開。
  - **Voice Compass 物理補正 & 重み出典明記**: 途中切り出しペナルティ撤廃・文献由来の帯域/尺度とヒューリスティック重みをコード内に明記。
- **v0.7 過剰整えレンズ、2トラック関係対話ミラー & 生きた息の余韻モード（*"The Unpolished & Relational Mirror"*）**:
  - **過剰整え / 生きている不完全さレンズ（`computeSanitizationIndex`・非拒否診断）**: 「完璧じゃない　きれいに整えようとしてない」（[`docs/PHILOSOPHY.md`](docs/PHILOSOPHY.md) 第9節）に基づき、微細揺らぎ消去・ピッチ平坦/階段化・ダイナミクス平坦化・リズム/スペクトル硬直の4手がかりから `sanitizationScore`（`[0, 1]`）と `imperfectionLabel`（`alive_unpolished` / `balanced` / `over_sanitized` / `silent`）を算出。`renderTextVision`（`SAN=0.XX`）へ併記し、`--compare` では B が過剰に整えられた場合に `OVER-SANITIZATION WARNING` を通知。
  - **2トラック関係対話ミラー（`src/dialogue.mjs` / `--dialogue <a.wav> <b.wav>`）**: 第5領域「関係の断絶・間」を実装。2トラックを 10ms RMS 枠で整列し、相づち（`backch`）・重なり交代（`ovHandoff`）・無音からの同時発話（`simStart`）・`active_listening` を区別しつつ5行のコンパクト地図（`renderDialogueMap`）で可視化。
  - **生きた息の余韻反事実モード（`--cf-mode breath_tail`）**: ぶつ切り語尾にクリックゼロの柔らかな指数減衰＋微かな有機的呼気尾（`~0.18s`）を局所付加し、死んだ無音カットオフと生きた抜けを耳で比較可能に。
- **v0.6 呼吸・間プロファイル、Voice Compass、窓別タイムライン差分 & 最小反事実オーディオミラー**:
  - **呼吸・間プロファイル（`computeBreathPauseProfile`）**: `activeDutyCycle` / `pauseCount` / `meanPauseSec` / `longestContinuousSec` / `breathlessWallRatio` / `cadenceLabel`（`silent` / `brief_glance` / `phrased_breath` / `continuous_wall`）を `extractFeatures` と `extractSegmentTimeline` へ統合し、`renderSegmentTimeline` のヘッダ（4行枠維持）に `duty=XX% pauses=N maxRun=X.Xs [cadenceLabel]` を表示。
  - **Voice Compass（`computeVoiceCompass`・非拒否診断レンズ）**: 「声＝誰かに聞かせるために出した音で、呼吸器を使ったもの」（[`docs/PHILOSOPHY.md`](docs/PHILOSOPHY.md) 第8節）を `respiratoryScore` × `directnessScore` の2軸4象限（`addressed_breath` / `distant_or_private_breath` / `non_breath_signal` / `ambient_or_hollow`）へ分解し、`extractFeatures`・`extractSegmentTimeline`・`renderTextVision`（`RESP=0.XX DIR=0.XX [label]`）へ統合。
  - **窓別タイムライン差分（`renderTimelineDiff` / `--timeline-diff` / `--compare ... --timeline`）**: 2音の `0.5s` 窓ごとの変化（`dPRES`, `dACT%`, `dMPS`, `dF0`）を5行で表示し、最も変化した半秒窓（`HOTSPOT`）を特定。
  - **最小反事実オーディオミラー（`src/counterfactual.mjs` / `--counterfactual <out.wav>`）**: `findTimelineHotspot` で最も粗い半秒窓を特定し、`generateCounterfactualSlice` がその窓 `[startSec..endSec]` **だけ**をゼロ位相ローパス＋30–150 Hz エンベロープ粗さ減衰＋コサインクロスフェードで局所緩和（窓外のサンプルはビット単位で原音と同一）した試聴用 WAV と差分を同時出力。
- **v0.5 神経科学 DSP レンズ & 時間分割ミラー（`--timeline`）**:
  - **Arnal MPS 30–150 Hz 粗さ**（`mpsRoughness30_150` / `mpsSpeech4_16` / `mpsRoughToSpeechRatio` — Arnal et al. 2015/2025）と **非線形サブハーモニクス**（`subharmonicRatio` — Fitch et al. 2002 / Anikin 2020）を純 JS で実装し、コンパクトテキスト視覚（`MPS30-150`, `SUBH`）へ統合。
  - `extractSegmentTimeline` / `renderSegmentTimeline` / `--timeline` により、`0.5s` 窓ごとの存在感 `PRES(active%)`（有声・連動の質＋その半秒で音が鳴っていた割合）× MPS 30–150 Hz 粗さ × F0 を4行で一覧表示。
- **v0.5 耳判例メモリ（`--shelf` / `--precedents` + `--scope`）**:
  - オーナーのブラインド3択・2択鏡審査結果（コミット `245ed15` 版での `🪞 原音派 5–0`、独立等確率のもとで全5回原音になる単純確率 `1/108 ≈ 0.0093`、`#4 tie`）を [`bench/real_audio_audit/MIRROR_AUDIT_VERDICT.md`](bench/real_audio_audit/MIRROR_AUDIT_VERDICT.md) および [`bench/real_audio_audit/ear_precedents.json`](bench/real_audio_audit/ear_precedents.json) に永続化。
  - `--shelf bench/real_audio_audit/ear_precedents.json --scope tokiko_japanese_speech` のように適用範囲（`--scope`）を明示した場合のみスコープ付き判例（`[EAR-OVERRULED 5-0 @ tokiko_japanese_speech (245ed15)]` 等）が適用され、別ドメインの音への誤適用を防ぎます（`general_audio` の `[ORTHOGONAL]` のみ常時適用）。
- **鏡の耳審査 & 実音監査**:
  - 3択ブラインド「なる」鏡審査デモ（原音 vs 抑揚保持・揺れ弱め vs 完全フラット）: [`bench/mirror_audit_demo.html`](bench/mirror_audit_demo.html)
  - 再現可能な実音・保護棚監査レポート（MPS / サブハーモニクス実音評価含む）: [`bench/real_audio_audit/RESULTS.md`](bench/real_audio_audit/RESULTS.md)

---

## yata で tokiko を磨くときの Goodhart よけ（3つのルール）

yata は「明らかにアカン音」を見つける道具です。**点数そのものを目標にしない**でください。tokiko で鳴ったフィルタを足し、tokiko をそれに合わせ、また足す、を回すと、yata は「本物の声との距離」ではなく「前の tokiko との差」を測るようになります（v0.10 の `F35` で痰がらみノイズ、v0.11 の `F37`/`F38`/`F65` が実例）。

1. **新しいフィルタは本物の声で先に試す。** `node bench/real_voice_gate.mjs --cache-dir <wavs> --tokiko-dir <tokiko>` で PD/CC0 実音（BY・BY-SA・VOICEVOX 除外）の誤爆率を出し、20% を超えるものは `quarantined`（JSON には残すがテキスト・SVG・PNG のスコアボードから隠す）。実音で 10% 以下なのに tokiko の 2/3 以上で鳴るものは `tokiko_derived` タグ（現在 `F24`・`F37`・`F38`。その軸に合わせて tokiko を調整しない）。`--write` で `src/falsifiers/gate.mjs` を再生成。
2. **調整用と確認用の音を分ける。** 閾値・ガード・表示選びに使ってよいのは `manifest.json` と `tuning_pd_cc0_manifest.json` だけ。`heldout_pd_cc0_manifest.json` は `bench/real_audio_audit/run_heldout.mjs` で確かめるだけ。見て何かを直したら、そのクリップは tuning へ移す（`ho_whisper` → `tu_whisper` が前例）。`test/gate.test.mjs` が src/test 内の held-out ID 混入を検出します。
3. **最後は耳か ASR で決める。** 合否は core-6（F1–F6）だけ。診断軸の増減で「良くなった」とは言わない。方向が変わるときだけ 10 秒の A/B を 1 本。

## 使い方（CLI）

Node.js v18+ があれば外部パッケージなしでそのまま動きます。

```bash
# 1. 基本解析（既定は --policy core_veto：基本6軸で判定＋ツールボックス軸を診断併記）
node unkawaii_detector.mjs sample.wav
node unkawaii_detector.mjs sample.wav --format json
node unkawaii_detector.mjs sample.wav --shelf bench/real_audio_audit/ear_precedents.json --scope tokiko_japanese_speech
node unkawaii_detector.mjs sample.wav --policy shelf_veto --contested F24_CALCULATED_PITCH_LFO,F23_ERRATIC_PITCH_WARBLE
node unkawaii_detector.mjs sample.wav --policy veto_all    # 全64軸でハード拒否
node unkawaii_detector.mjs sample.wav --falsifiers core   # v0.1 の6軸のみで検証

# 2. LLM 音声可視化（高密度テキスト / 60Hz MEL下限 / 異常区間ズーム / 0.5s 時間分割ミラー / 最小反事実 WAV / SVG / PNG）
node unkawaii_detector.mjs sample.wav --view compact --charset unicode
node unkawaii_detector.mjs sample.wav --view micro
node unkawaii_detector.mjs sample.wav --view compact --zoom auto
node unkawaii_detector.mjs sample.wav --view compact --zoom 0.1..0.4
node unkawaii_detector.mjs sample.wav --timeline
node unkawaii_detector.mjs sample.wav --counterfactual cf_softened.wav
node unkawaii_detector.mjs sample.wav --counterfactual cf_softened.wav --cf-window 0.5..1.0
node unkawaii_detector.mjs sample.wav --counterfactual cf_breath.wav --cf-mode breath_tail
node unkawaii_detector.mjs sample.wav --svg vision.svg --png vision.png

# 3. 2音の比較・A/B ビジュアル差分・窓別タイムライン差分・2トラック関係対話ミラー
node unkawaii_detector.mjs --compare a.wav b.wav
node unkawaii_detector.mjs --compare a.wav b.wav --timeline
node unkawaii_detector.mjs --compare a.wav b.wav --view compact --svg cmp.svg --png cmp.png
node unkawaii_detector.mjs --diff a.wav b.wav --timeline --charset unicode --svg diff.svg --png diff.png
node unkawaii_detector.mjs --timeline-diff a.wav b.wav
node unkawaii_detector.mjs --dialogue speaker_a.wav speaker_b.wav
node unkawaii_detector.mjs --dialogue speaker_a.wav speaker_b.wav --format json

# 4. 反例発見ループ（合成コーパスで v0.1 6軸 vs 全64軸を比較）
node unkawaii_detector.mjs --discover
node unkawaii_detector.mjs --discover --view

# 5. 全64軸の一覧
node unkawaii_detector.mjs --list-falsifiers
```

---

## プログラムから使う（ES Module）

v0.1 のすべてのエクスポートと 100% 後方互換です。

```js
import {
  decodeWavBuffer,
  encodeWavBuffer,
  extractFeatures,
  extractAudioProfile,
  extractSegmentTimeline,
  computeBreathPauseProfile,
  computeVoiceCompass,
  computeSanitizationIndex,
  analyzeDialogue,
  renderDialogueMap,
  findTimelineHotspot,
  generateCounterfactualSlice,
  DEFAULT_FALSIFIERS,
  ORIGINAL_6_FALSIFIERS,
  TOOLBOX_FALSIFIERS,
  ORTHOGONAL_AXES,
  createFalsifiers,
  analyzeSamples,
  compareReports,
  formatForLLM,
  auditFalsifiersAgainstShelf,
  formatShelfAuditForLLM,
  loadEarPrecedents,
  applyEarPrecedents,
  renderTextVision,
  renderSegmentTimeline,
  renderTimelineDiff,
  renderSvgVision,
  renderPngVision,
  buildCorpus,
  runDiscoveryLoop,
} from "./unkawaii_detector.mjs";

// 既定は policy: "core_veto"（必要に応じ "shelf_veto" / "veto_all" や precedents を指定）
const precedents = loadEarPrecedents("./bench/real_audio_audit/ear_precedents.json");
const report = analyzeSamples(float32Samples, 24000, { label: "take_01", precedents });
console.log(formatForLLM(report));

const profile = extractAudioProfile(float32Samples, 24000);
console.log(renderTextVision(profile, report, { mode: "compact", zoom: "auto" }));
console.log(renderSegmentTimeline(extractSegmentTimeline(profile, float32Samples, 24000)));

// 最も粗い0.5s窓だけを局所緩和した最小反事実オーディオを生成（または mode: "breath_tail"）
const cf = generateCounterfactualSlice(float32Samples, 24000);
console.log(cf.timelineDiff);

// 2トラックの掛け合い・被り・間を可視化
const dlg = analyzeDialogue(samplesA, 24000, samplesB, 24000);
console.log(renderDialogueMap(dlg));
```

### 新しい「かわいくなさ」軸を1本足す

```js
const customFalsifiers = [
  ...DEFAULT_FALSIFIERS,
  {
    id: "F65_CUSTOM_UNKAWAII",
    domain: "custom",
    name: "My Newly Discovered Unkawaii Dimension",
    detect(f) {
      const triggered = f.meanHfRatio > 0.65;
      return {
        triggered,
        score: f.meanHfRatio,
        threshold: 0.65,
        evidence: `hfRatio=${f.meanHfRatio}`,
        hint: "Adjust spectral tilt.",
      };
    },
  },
];
```

閾値だけを安全に上書きしたい場合は `createFalsifiers({ F8_DC_OFFSET_BIAS: 0.05 })` を使えます（`DEFAULT_FALSIFIERS` は変更されません）。

---

## テスト & ベンチマーク

```bash
npm test          # 単体・統合テスト (test/*.test.mjs) — v0.11.1: 85/85
npm run test:e2e  # 独立 E2E テストスイート (e2e/*.test.mjs) — v0.11.1: 27/27（軸数はレジストリから導出）
node bench/real_voice_gate.mjs --cache-dir /tmp/yata_real_wavs --cache-dir /tmp/yata_heldout  # 診断軸の実音誤爆率
node bench/real_audio_audit/run_heldout.mjs --fetch --cache-dir /tmp/yata_heldout              # held-out 確認（調整に使わない）
npm run bench     # 検出マトリクス & レイテンシベンチマーク
npm run discover  # 反例発見ループ
```

## 同梱構成

- `unkawaii_detector.mjs` — 後方互換ファサード＆CLI
- `src/wav.mjs`, `src/dsp.mjs`, `src/features.mjs` — ゼロ依存 WAV I/O・Radix-2 FFT/STFT・音響特徴量・呼吸/間プロファイル・Voice Compass・過剰整えレンズ・`AudioProfile`
- `src/dialogue.mjs` — 2トラック関係対話ミラー（ターン交代・被り衝突・共有沈黙）
- `src/counterfactual.mjs` — ホットスポット検出＆最小局所反事実オーディオ生成（`soften_mps` / `breath_tail`）
- `src/falsifiers/*.mjs`, `src/report.mjs`, `src/shelf.mjs` — 64次元反証軸レジストリ・ポリシー分離（`core_veto` / `shelf_veto` / `veto_all`）・Protected Shelf 監査
- `src/visualize/*.mjs` — 段階的テキスト可視化（60Hz MEL下限）・時間分割ミラー＆窓別差分・6パネル SVG・純 JS PNG エンコーダ＆可視化
- `src/synth.mjs`, `src/discovery.mjs` — 決定論的合成コーパス＆反例発見ループ
- `bench/` — ベンチマーク・3択ブラインド鏡審査デモ（[`mirror_audit_demo.html`](bench/mirror_audit_demo.html)）・実音監査（[`real_audio_audit/RESULTS.md`](bench/real_audio_audit/RESULTS.md)）
- `docs/PHILOSOPHY.md`, `AGENTS.md` — 思想ブリーフ＆番人ガイド
