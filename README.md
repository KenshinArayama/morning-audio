# Morning Audio（ケンシン専用・毎朝の耳学問ポータル）

自転車通勤や家事の時間に、Braveのバックグラウンド再生で「AI最新情報ラジオ（MP3）」と「厳選YouTube（ビジネス・AI・子育て・健康）」を1タップで聴ける自動生成ポータルです。

## ローカル実行
```bash
npm.cmd run generate
npm.cmd test
```

## GitHub Pages での自動配信手順
1. GitHub で新規リポジトリを作成し、このディレクトリをプッシュする。
2. リポジトリの **Settings > Pages** で Source を `Deploy from a branch`、Branch を `main` / `/docs` に設定する。
3. （任意）より自然なAIラジオ台本にする場合、**Settings > Secrets and variables > Actions** に `GEMINI_API_KEY` を登録する（未設定でもフォールバック台本で動作します）。
4. 毎朝1:23 JST（遅延を見込んで前倒し実行）に自動更新されたページをスマホの Brave でブックマークして再生する。
