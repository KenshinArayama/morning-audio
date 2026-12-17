import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");

async function main() {
  const htmlPath = path.join(ROOT_DIR, "docs", "index.html");
  const audioPath = path.join(ROOT_DIR, "docs", "audio", "latest.mp3");
  const archivePath = path.join(ROOT_DIR, "data", "archive.json");

  const html = await fs.readFile(htmlPath, "utf-8");
  assert.ok(html.includes("<audio"), "HTMLに<audio>タグが含まれていること");
  assert.ok(html.includes("day-tabs"), "HTMLに日付切り替えUI(day-tabs)が含まれていること");
  assert.ok(html.includes("duration-badge"), "HTMLに動画の長さバッジ(duration-badge)が含まれていること");
  assert.ok(html.includes("watch_videos?video_ids="), "HTMLに連続再生プレイリストURLが含まれていること");

  const audioStat = await fs.stat(audioPath);
  assert.ok(audioStat.size > 10 * 1024, `MP3サイズが10KB以上であること (actual: ${audioStat.size} bytes)`);

  const archive = JSON.parse(await fs.readFile(archivePath, "utf-8"));
  assert.ok(Array.isArray(archive) && archive.length > 0, "archive.jsonに1日以上のデータがあること");
  const latest = archive[0];
  assert.ok(latest.videos.length > 0, "videosが1本以上あること");
  assert.equal(latest.videos[latest.videos.length - 1].genreId, "business", "最後のジャンルがbusinessであること");

  console.log(`PASS: HTML OK, MP3=${audioStat.size} bytes, Videos=${latest.videos.length}, ArchiveDays=${archive.length}`);
}

main().catch((err) => {
  console.error("FAIL:", err.message);
  process.exit(1);
});
