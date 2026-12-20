import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { MsEdgeTTS, OUTPUT_FORMAT } from "msedge-tts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");
const CONFIG_PATH = path.join(ROOT_DIR, "config", "sources.json");
const HISTORY_PATH = path.join(ROOT_DIR, "data", "history.json");
const ARCHIVE_PATH = path.join(ROOT_DIR, "data", "archive.json");
const DOCS_DIR = path.join(ROOT_DIR, "docs");
const AUDIO_DIR = path.join(DOCS_DIR, "audio");
const LATEST_AUDIO_PATH = path.join(AUDIO_DIR, "latest.mp3");
const HTML_PATH = path.join(DOCS_DIR, "index.html");

const DRY_RUN_HISTORY = process.argv.includes("--dry-run-history");

function decodeXmlEntities(str = "") {
  return str
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#x27;/g, "'")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function escapeHtml(str = "") {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function formatDuration(sec) {
  if (!Number.isFinite(sec) || sec <= 0) return "";
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = Math.floor(sec % 60);
  if (h > 0) {
    return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
  }
  return `${m}:${String(s).padStart(2, "0")}`;
}

async function fetchText(url, timeoutMs = 15000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: { "User-Agent": "Mozilla/5.0 (morning-audio-bot)" },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
    return await res.text();
  } finally {
    clearTimeout(timer);
  }
}

async function fetchVideoDurationSec(videoId) {
  try {
    const html = await fetchText(`https://www.youtube.com/watch?v=${videoId}`, 10000);
    const m = html.match(/"lengthSeconds":"(\d+)"/);
    return m ? Number(m[1]) : null;
  } catch {
    return null;
  }
}

function cleanRssSummary(rawText = "", maxLen = 220) {
  let text = decodeXmlEntities(rawText);
  if (!text) return "";

  // 末尾が句点なしで切れている場合や「...」「…」以降の断片を落とす
  const lastEndIdx = Math.max(text.lastIndexOf("。"), text.lastIndexOf("！"), text.lastIndexOf("？"));
  if (lastEndIdx !== -1) {
    text = text.slice(0, lastEndIdx + 1);
  }

  // 三点リーダーや連続ドットを整理（音声で「てんてん」と読まれるのを防ぐ）
  text = text.replace(/\s*(\.{2,}|…+)\s*$/g, "").replace(/\s*(\.{2,}|…+)\s*/g, " ").trim();

  // 上限文字数を超える場合は、必ず文末（。！？）で区切る
  if (text.length > maxLen) {
    const sliced = text.slice(0, maxLen);
    const cutIdx = Math.max(sliced.lastIndexOf("。"), sliced.lastIndexOf("！"), sliced.lastIndexOf("？"));
    if (cutIdx === -1) return "";
    text = sliced.slice(0, cutIdx + 1);
  }

  // 完結していない断片は音声で途切れるため空にする
  if (!/[。！？]$/.test(text)) {
    return "";
  }

  return text;
}

function parseRssItems(xml, sourceName) {
  const items = [];
  const itemMatches = xml.match(/<(item|entry)\b[\s\S]*?<\/\1>/gi) || [];
  for (const block of itemMatches.slice(0, 5)) {
    const titleMatch = block.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    const linkMatch =
      block.match(/<link[^>]*href=["']([^"']+)["'][^>]*\/?>/i) ||
      block.match(/<link[^>]*>([\s\S]*?)<\/link>/i);
    const descMatch =
      block.match(/<description[^>]*>([\s\S]*?)<\/description>/i) ||
      block.match(/<summary[^>]*>([\s\S]*?)<\/summary>/i) ||
      block.match(/<content[^>]*>([\s\S]*?)<\/content>/i);
    const title = decodeXmlEntities(titleMatch?.[1] || "");
    const link = decodeXmlEntities(linkMatch?.[1] || "");
    const summary = cleanRssSummary(descMatch?.[1] || "");
    if (title) {
      items.push({ source: sourceName, title, link, summary });
    }
  }
  return items;
}

async function collectAiNews(rssList) {
  const all = [];
  for (const rss of rssList) {
    try {
      const xml = await fetchText(rss.url);
      const parsed = parseRssItems(xml, rss.name);
      all.push(...parsed.slice(0, 2));
    } catch (err) {
      console.warn(`[WARN] RSS取得失敗 (${rss.name}): ${err.message}`);
    }
  }
  return all.slice(0, 5);
}

function parseYouTubeFeed(xml, channelName, genre) {
  const entries = xml.match(/<entry>[\s\S]*?<\/entry>/gi) || [];
  const videos = [];
  for (const entry of entries.slice(0, 6)) {
    const idMatch = entry.match(/<yt:videoId>([^<]+)<\/yt:videoId>/);
    const titleMatch = entry.match(/<title>([\s\S]*?)<\/title>/);
    const pubMatch = entry.match(/<published>([^<]+)<\/published>/);
    const descMatch = entry.match(/<media:description>([\s\S]*?)<\/media:description>/);
    const linkMatch = entry.match(/<link[^>]*href=["']([^"']+)["']/);

    const videoId = idMatch?.[1]?.trim();
    const title = decodeXmlEntities(titleMatch?.[1] || "");
    const url = linkMatch?.[1] || `https://www.youtube.com/watch?v=${videoId}`;
    const published = pubMatch?.[1] || "";
    const description = decodeXmlEntities(descMatch?.[1] || "").slice(0, 120);

    if (!videoId || !title) continue;
    if (url.includes("/shorts/") || /#shorts?\b/i.test(title) || /ショート/.test(title)) {
      continue;
    }
    if (/(60代|70代|80代|90代|老後|シニア|年金|定年後)/.test(title + " " + description)) {
      continue;
    }

    videos.push({
      videoId,
      title,
      url,
      published,
      description,
      channelName,
      genreId: genre.id,
      genreLabel: genre.label,
      genreColor: genre.color,
      durationSec: null,
      durationText: "",
    });
  }
  return videos;
}

async function collectYouTubeVideos(genres, historyIds) {
  const selected = [];
  const historySet = new Set(historyIds);

  for (const genre of genres) {
    const candidates = [];
    for (const ch of genre.channels) {
      try {
        const feedUrl = `https://www.youtube.com/feeds/videos.xml?channel_id=${ch.channel_id}`;
        const xml = await fetchText(feedUrl);
        candidates.push(...parseYouTubeFeed(xml, ch.name, genre));
      } catch (err) {
        console.warn(`[WARN] YouTube RSS失敗 (${ch.name}): ${err.message}`);
      }
    }

    candidates.sort((a, b) => new Date(b.published) - new Date(a.published));

    const fresh = candidates.filter((v) => !historySet.has(v.videoId));
    const pool = fresh.length > 0 ? fresh : candidates;

    const limit = genre.id === "business" || genre.id === "ai" ? 2 : 1;
    let pickedForGenre = 0;

    for (const v of pool) {
      if (pickedForGenre >= limit) break;
      if (selected.some((s) => s.videoId === v.videoId)) continue;

      const sec = await fetchVideoDurationSec(v.videoId);
      if (sec !== null && sec < 90) {
        // 90秒未満はショート動画として除外
        continue;
      }
      v.durationSec = sec;
      v.durationText = sec ? formatDuration(sec) : "時間不明";
      selected.push(v);
      pickedForGenre++;
    }
  }

  return selected.slice(0, 6);
}

async function buildRadioScriptWithGemini(newsList, apiKey) {
  const newsText = newsList
    .map((n, i) => `${i + 1}. [${n.source}] ${n.title} - ${n.summary}`)
    .join("\n");

  const prompt = `あなたは朝の通勤ラジオ番組の構成作家です。
以下の最新AIニュースをもとに、「5分以内で聴ける自然な男女2人の掛け合いラジオ台本」をJSON配列で出力してください。
- 挨拶・番組紹介・リスナーへの呼びかけなどの前置きは一切入れず、1ターン目からすぐ1つ目のニュースの本題に入ってください。
- 女性ホスト（speaker: "nanami"）が進行し、男性解説者（speaker: "keita"）が分かりやすく噛み砕いて解説します。
- 1発言は短くテンポよく、全体で8〜12ターンにしてください。
- 出力は必ずJSON配列のみ（例: [{"speaker":"nanami","text":"..."},{"speaker":"keita","text":"..."}]）にしてください。

ニュース一覧:
${newsText}`;

  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent?key=${apiKey}`;
  const res = await fetch(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      contents: [{ parts: [{ text: prompt }] }],
      generationConfig: { responseMimeType: "application/json" },
    }),
  });
  if (!res.ok) throw new Error(`Gemini API HTTP ${res.status}`);
  const data = await res.json();
  const raw = data?.candidates?.[0]?.content?.parts?.[0]?.text || "[]";
  const parsed = JSON.parse(raw);
  if (!Array.isArray(parsed) || parsed.length === 0) {
    throw new Error("Gemini output was empty");
  }
  return parsed;
}

function buildFallbackRadioScript(newsList) {
  const lines = [];

  if (newsList.length === 0) {
    lines.push({
      speaker: "nanami",
      text: "本日はRSSニュースの取得が少なかったため、このあと続く厳選YouTubeリストを中心にぜひお楽しみください。",
    });
  } else {
    newsList.slice(0, 4).forEach((item, idx) => {
      lines.push({
        speaker: "nanami",
        text: `${idx + 1}つ目、${item.source}より。「${item.title}」。`,
      });
      if (item.summary) {
        lines.push({
          speaker: "keita",
          text: item.summary,
        });
      }
    });
  }

  lines.push({
    speaker: "nanami",
    text: "以上、本日のAIニュースでした。",
  });
  return lines;
}

async function synthesizeRadioMp3(scriptLines, datedPath, latestPath) {
  const tts = new MsEdgeTTS();
  const buffers = [];

  for (const line of scriptLines) {
    const voice = line.speaker === "keita" ? "ja-JP-KeitaNeural" : "ja-JP-NanamiNeural";
    await tts.setMetadata(voice, OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3);
    const { audioStream } = tts.toStream(line.text);
    const chunks = [];
    await new Promise((resolve, reject) => {
      audioStream.on("data", (chunk) => chunks.push(chunk));
      audioStream.on("end", resolve);
      audioStream.on("error", reject);
    });
    buffers.push(Buffer.concat(chunks));
  }

  const finalBuf = Buffer.concat(buffers);
  await fs.mkdir(path.dirname(datedPath), { recursive: true });
  await fs.writeFile(datedPath, finalBuf);
  await fs.writeFile(latestPath, finalBuf);
}

async function cleanupOldAudio(keepDateKeys) {
  const keepFiles = new Set(["latest.mp3", ...keepDateKeys.map((k) => `${k}.mp3`)]);
  const files = await fs.readdir(AUDIO_DIR);
  for (const f of files) {
    if (f.endsWith(".mp3") && !keepFiles.has(f)) {
      await fs.unlink(path.join(AUDIO_DIR, f)).catch(() => {});
    }
  }
}

function renderHtml(archive) {
  const initialDay = archive[0];
  const safeArchiveJson = JSON.stringify(archive).replace(/</g, "\\u003c");

  return `<!DOCTYPE html>
<html lang="ja">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Morning Audio | ${escapeHtml(initialDay.dateStr)}</title>
  <style>
    :root {
      --bg-base: #0f172a;
      --bg-surface: #1e293b;
      --bg-elevated: #273549;
      --text-primary: #f8fafc;
      --text-muted: #94a3b8;
      --accent: #f59e0b;
      --accent-ink: #1c1917;
      --border: #334155;
      --danger: #ef4444;
      --success: #10b981;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "Hiragino Kaku Gothic ProN", "Noto Sans JP", sans-serif;
      background-color: var(--bg-base);
      color: var(--text-primary);
      line-height: 1.65;
      padding: 16px 14px 56px;
    }
    .container { max-width: 680px; margin: 0 auto; }
    header { margin-bottom: 16px; }
    .eyebrow {
      font-size: 0.8rem;
      font-weight: 700;
      color: var(--accent);
      letter-spacing: 0.05em;
    }
    h1 { margin: 4px 0 4px; font-size: 1.45rem; font-weight: 800; }
    .subtitle { margin: 0; color: var(--text-muted); font-size: 0.88rem; }

    .day-tabs {
      display: flex;
      gap: 8px;
      overflow-x: auto;
      padding: 4px 0 12px;
      margin-bottom: 8px;
    }
    .day-tab {
      flex: 0 0 auto;
      padding: 7px 14px;
      border-radius: 999px;
      border: 1px solid var(--border);
      background: var(--bg-surface);
      color: var(--text-muted);
      font-size: 0.84rem;
      font-weight: 600;
      cursor: pointer;
    }
    .day-tab.is-active {
      background: var(--accent);
      color: var(--accent-ink);
      border-color: var(--accent);
    }
    .day-note {
      font-size: 0.78rem;
      color: var(--text-muted);
      margin: 0 0 14px;
    }

    .card {
      background: var(--bg-surface);
      border: 1px solid var(--border);
      border-radius: 14px;
      padding: 16px;
      margin-bottom: 14px;
    }
    .radio-card { border-left: 4px solid var(--accent); }
    .section-title {
      font-size: 1.02rem;
      font-weight: 700;
      margin: 0 0 10px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
    }
    audio { width: 100%; margin: 6px 0 10px; }
    .audio-controls {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
      margin-bottom: 10px;
    }
    .ctrl-btn {
      padding: 6px 12px;
      border-radius: 8px;
      border: 1px solid var(--border);
      background: var(--bg-elevated);
      color: var(--text-primary);
      font-size: 0.82rem;
      font-weight: 600;
      cursor: pointer;
    }
    .ctrl-btn.is-active {
      border-color: var(--accent);
      color: var(--accent);
    }
    .audio-status {
      font-size: 0.8rem;
      color: var(--text-muted);
      margin: 4px 0 8px;
    }
    .audio-status.is-error { color: #fca5a5; }

    .btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 6px;
      padding: 11px 16px;
      border-radius: 10px;
      font-weight: 700;
      font-size: 0.9rem;
      text-decoration: none;
      border: none;
      cursor: pointer;
    }
    .btn:focus-visible, .ctrl-btn:focus-visible, .day-tab:focus-visible {
      outline: 2px solid var(--accent);
      outline-offset: 2px;
    }
    .btn-primary { background: var(--accent); color: var(--accent-ink); flex: 1; }
    .btn-playlist {
      width: 100%;
      background: #dc2626;
      color: #ffffff;
      margin-bottom: 16px;
      padding: 13px 16px;
      font-size: 0.95rem;
    }
    .btn-ghost {
      background: var(--bg-elevated);
      color: var(--text-primary);
      border: 1px solid var(--border);
    }

    .card-top {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
      margin-bottom: 8px;
    }
    .badge-group { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
    .badge {
      font-size: 0.74rem;
      font-weight: 700;
      padding: 3px 10px;
      border-radius: 999px;
      background: color-mix(in srgb, var(--badge-color) 16%, transparent);
      color: var(--badge-color);
      border: 1px solid color-mix(in srgb, var(--badge-color) 38%, transparent);
    }
    .duration-badge {
      font-size: 0.75rem;
      font-weight: 700;
      padding: 3px 9px;
      border-radius: 999px;
      background: var(--bg-elevated);
      color: var(--text-primary);
      border: 1px solid var(--border);
    }
    .meta { font-size: 0.78rem; color: var(--text-muted); }
    .video-title { margin: 0 0 6px; font-size: 1rem; line-height: 1.45; }
    .video-desc { margin: 0 0 12px; font-size: 0.84rem; color: var(--text-muted); }
    .card-actions { display: flex; gap: 8px; }
    .video-card.is-done { opacity: 0.45; }

    .news-list { list-style: none; padding: 0; margin: 10px 0 0; font-size: 0.84rem; }
    .news-list li { padding: 7px 0; border-top: 1px solid var(--border); }
    .news-source { color: var(--accent); font-weight: 700; margin-right: 6px; }
    .news-list a { color: var(--text-primary); text-decoration: none; }
    .news-list a:hover { text-decoration: underline; }
    details summary { cursor: pointer; color: var(--text-muted); font-size: 0.84rem; }
  </style>
</head>
<body>
  <div class="container">
    <header>
      <div class="eyebrow" id="currentDateLabel">${escapeHtml(initialDay.dateStr)}</div>
      <h1>🎧 ケンシン専用・朝の耳学問</h1>
      <p class="subtitle">通勤25分・Braveバックグラウンド再生対応</p>
    </header>

    <nav class="day-tabs" id="dayTabs" aria-label="配信日切り替え"></nav>
    <p class="day-note" id="dayNote"></p>

    <main>
      <section class="card radio-card" aria-labelledby="radioHeading">
        <h2 class="section-title" id="radioHeading">
          <span>📻 パート1：AI最新情報ラジオ</span>
          <span class="meta" id="turnCountLabel">${initialDay.scriptTurnCount}ターン</span>
        </h2>
        <audio id="radioPlayer" controls preload="metadata" src="${escapeHtml(initialDay.audioSrc)}"></audio>
        <div class="audio-controls">
          <button class="ctrl-btn" type="button" onclick="seekAudio(-15)">↺ 15秒戻す</button>
          <button class="ctrl-btn" type="button" onclick="seekAudio(15)">15秒進める ↻</button>
          <button class="ctrl-btn speed-btn is-active" type="button" onclick="setSpeed(1.0, this)">1.0x</button>
          <button class="ctrl-btn speed-btn" type="button" onclick="setSpeed(1.25, this)">1.25x</button>
          <button class="ctrl-btn speed-btn" type="button" onclick="setSpeed(1.5, this)">1.5x</button>
        </div>
        <div class="audio-status" id="audioStatus"></div>
        <details>
          <summary id="newsSummaryLabel">今日のラジオで扱ったAIニュース一覧（${initialDay.newsList.length}件）</summary>
          <ul class="news-list" id="newsList"></ul>
        </details>
      </section>

      <section aria-labelledby="youtubeHeading">
        <h2 class="section-title" id="youtubeHeading">
          <span>🎬 パート2：厳選YouTube</span>
          <span class="meta" id="videoCountLabel">${initialDay.videos.length}本</span>
        </h2>
        <a class="btn btn-playlist" id="playlistBtn" href="#" target="_blank" rel="noopener">
          ▶ 厳選動画をまとめて連続再生
        </a>
        <div id="videoList"></div>
      </section>
    </main>
  </div>

  <script>
    const ARCHIVE_DATA = ${safeArchiveJson};
    const DONE_KEY = "morning_audio_done_ids";
    let activeIndex = 0;

    function esc(str = "") {
      return String(str)
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#39;");
    }

    function getDoneIds() {
      try { return JSON.parse(localStorage.getItem(DONE_KEY) || "[]"); }
      catch { return []; }
    }

    function toggleDone(id) {
      const done = new Set(getDoneIds());
      if (done.has(id)) done.delete(id);
      else done.add(id);
      localStorage.setItem(DONE_KEY, JSON.stringify([...done]));
      syncDoneUI();
    }

    function syncDoneUI() {
      const done = new Set(getDoneIds());
      document.querySelectorAll(".video-card").forEach((el) => {
        const id = el.dataset.videoId;
        const btn = el.querySelector(".mark-done");
        if (done.has(id)) {
          el.classList.add("is-done");
          if (btn) btn.textContent = "✓ 視聴済み";
        } else {
          el.classList.remove("is-done");
          if (btn) btn.textContent = "✓ 聞いた";
        }
      });
    }

    function seekAudio(delta) {
      const player = document.getElementById("radioPlayer");
      if (!player) return;
      player.currentTime = Math.max(0, (player.currentTime || 0) + delta);
    }

    function setSpeed(rate, btn) {
      const player = document.getElementById("radioPlayer");
      if (player) player.playbackRate = rate;
      document.querySelectorAll(".speed-btn").forEach((b) => b.classList.remove("is-active"));
      if (btn) btn.classList.add("is-active");
    }

    function renderDayTabs() {
      const tabsEl = document.getElementById("dayTabs");
      const noteEl = document.getElementById("dayNote");
      tabsEl.innerHTML = ARCHIVE_DATA.map((day, idx) => {
        const label = idx === 0 ? \`今日 (\${day.dateStr.slice(5)})\` : idx === 1 ? \`前日 (\${day.dateStr.slice(5)})\` : day.dateStr.slice(5);
        return \`<button class="day-tab \${idx === activeIndex ? "is-active" : ""}" type="button" onclick="selectDay(\${idx})">\${esc(label)}</button>\`;
      }).join("");
      noteEl.textContent = ARCHIVE_DATA.length <= 1
        ? "※ 前日分のリストは、明朝の自動更新からこのタブに自動で追加されます。"
        : "";
    }

    function selectDay(idx) {
      activeIndex = idx;
      const day = ARCHIVE_DATA[idx];
      if (!day) return;

      document.getElementById("currentDateLabel").textContent = day.dateStr;
      document.getElementById("turnCountLabel").textContent = \`\${day.scriptTurnCount}ターン\`;
      document.getElementById("videoCountLabel").textContent = \`\${day.videos.length}本\`;
      document.getElementById("newsSummaryLabel").textContent = \`この日のラジオで扱ったAIニュース一覧（\${day.newsList.length}件）\`;

      const player = document.getElementById("radioPlayer");
      const statusEl = document.getElementById("audioStatus");
      statusEl.textContent = "";
      statusEl.classList.remove("is-error");
      player.src = day.audioSrc;
      player.load();

      document.getElementById("newsList").innerHTML = day.newsList.map((n) => \`
        <li>
          <span class="news-source">\${esc(n.source)}</span>
          <a href="\${esc(n.link || "#")}" target="_blank" rel="noopener">\${esc(n.title)}</a>
        </li>
      \`).join("");

      const videoIds = day.videos.map((v) => v.videoId).join(",");
      const playlistBtn = document.getElementById("playlistBtn");
      playlistBtn.href = videoIds ? \`https://www.youtube.com/watch_videos?video_ids=\${videoIds}\` : "https://www.youtube.com";
      playlistBtn.textContent = \`▶ 厳選\${day.videos.length}本をまとめて連続再生\`;

      document.getElementById("videoList").innerHTML = day.videos.map((v) => {
        const pubDate = v.published ? v.published.slice(0, 10) : "";
        const durationBadge = v.durationText ? \`<span class="duration-badge">⏱ \${esc(v.durationText)}</span>\` : "";
        return \`
          <article class="card video-card" data-video-id="\${esc(v.videoId)}">
            <div class="card-top">
              <div class="badge-group">
                <span class="badge" style="--badge-color: \${esc(v.genreColor)}">\${esc(v.genreLabel)}</span>
                \${durationBadge}
              </div>
              <span class="meta">\${esc(v.channelName)} ・ \${esc(pubDate)}</span>
            </div>
            <h3 class="video-title">\${esc(v.title)}</h3>
            \${v.description ? \`<p class="video-desc">\${esc(v.description)}...</p>\` : ""}
            <div class="card-actions">
              <a class="btn btn-primary" href="\${esc(v.url)}" target="_blank" rel="noopener">▶ YouTubeで聴く</a>
              <button class="btn btn-ghost mark-done" type="button" onclick="toggleDone('\${esc(v.videoId)}')">✓ 聞いた</button>
            </div>
          </article>
        \`;
      }).join("");

      renderDayTabs();
      syncDoneUI();
    }

    const radioPlayer = document.getElementById("radioPlayer");
    radioPlayer.addEventListener("error", () => {
      const statusEl = document.getElementById("audioStatus");
      statusEl.textContent = "音声の読み込みに失敗しました（ファイル未生成またはブラウザの再生制限の可能性があります）。";
      statusEl.classList.add("is-error");
    });

    selectDay(0);
  </script>
</body>
</html>`;
}

async function main() {
  const config = JSON.parse(await fs.readFile(CONFIG_PATH, "utf-8"));
  let history = { deliveredIds: [] };
  try {
    history = JSON.parse(await fs.readFile(HISTORY_PATH, "utf-8"));
  } catch {
    // 初回は空
  }

  let archive = [];
  try {
    archive = JSON.parse(await fs.readFile(ARCHIVE_PATH, "utf-8"));
    if (!Array.isArray(archive)) archive = [];
  } catch {
    archive = [];
  }

  const now = new Date();
  const dateKey = now.toLocaleDateString("sv-SE", { timeZone: "Asia/Tokyo" });
  const dateStr = now.toLocaleDateString("ja-JP", {
    timeZone: "Asia/Tokyo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    weekday: "short",
  });

  console.log("1. AIニュースRSSを取得中...");
  const newsList = await collectAiNews(config.ai_news_rss);
  console.log(`   取得件数: ${newsList.length}件`);

  console.log("2. ラジオ台本を生成中...");
  let scriptLines;
  const apiKey = process.env.GEMINI_API_KEY;
  if (apiKey) {
    try {
      scriptLines = await buildRadioScriptWithGemini(newsList, apiKey);
      console.log("   Gemini APIで台本を生成しました。");
    } catch (err) {
      console.warn(`[WARN] Gemini台本生成失敗、フォールバックを使用: ${err.message}`);
      scriptLines = buildFallbackRadioScript(newsList, dateStr);
    }
  } else {
    scriptLines = buildFallbackRadioScript(newsList, dateStr);
    console.log("   フォールバック台本を生成しました。");
  }

  console.log("3. Edge TTSで音声(MP3)を生成中...");
  const datedAudioPath = path.join(AUDIO_DIR, `${dateKey}.mp3`);
  await synthesizeRadioMp3(scriptLines, datedAudioPath, LATEST_AUDIO_PATH);
  console.log(`   保存完了: ${datedAudioPath}`);

  console.log("4. 厳選YouTube動画と再生時間を取得中...");
  const videos = await collectYouTubeVideos(config.youtube_genres, history.deliveredIds || []);
  console.log(`   選定件数: ${videos.length}本`);

  const todayEntry = {
    dateKey,
    dateStr,
    audioSrc: `audio/${dateKey}.mp3`,
    newsList,
    videos,
    scriptTurnCount: scriptLines.length,
  };

  archive = [todayEntry, ...archive.filter((d) => d.dateKey !== dateKey)].slice(0, 7);
  await fs.mkdir(path.dirname(ARCHIVE_PATH), { recursive: true });
  await fs.writeFile(ARCHIVE_PATH, JSON.stringify(archive, null, 2), "utf-8");
  await cleanupOldAudio(archive.map((d) => d.dateKey));

  console.log("5. ポータルHTMLを生成中...");
  const html = renderHtml(archive);
  await fs.mkdir(DOCS_DIR, { recursive: true });
  await fs.writeFile(HTML_PATH, html, "utf-8");
  console.log(`   保存完了: ${HTML_PATH}`);

  if (!DRY_RUN_HISTORY) {
    const merged = [...new Set([...(history.deliveredIds || []), ...videos.map((v) => v.videoId)])].slice(-200);
    await fs.mkdir(path.dirname(HISTORY_PATH), { recursive: true });
    await fs.writeFile(
      HISTORY_PATH,
      JSON.stringify({ updatedAt: now.toISOString(), deliveredIds: merged }, null, 2),
      "utf-8"
    );
  }

  console.log("✅ 生成処理がすべて完了しました。");
}

main().catch((err) => {
  console.error("❌ エラー:", err);
  process.exit(1);
});
