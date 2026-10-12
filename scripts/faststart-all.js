#!/usr/bin/env node
/**
 * R2의 모든 강의 영상에 ffmpeg -movflags faststart 적용 후 재업로드
 * 사용법: node scripts/faststart-all.js
 * 필요 env: R2_ENDPOINT, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET_NAME
 */

require("dotenv").config({ path: require("path").join(__dirname, "../.env") });
const { S3Client, ListObjectsV2Command, GetObjectCommand, PutObjectCommand } = require("@aws-sdk/client-s3");
const { execSync } = require("child_process");
const fs = require("fs");
const path = require("path");
const os = require("os");

const R2_ENDPOINT = process.env.R2_ENDPOINT || "";
const R2_ACCESS_KEY_ID = process.env.R2_ACCESS_KEY_ID || "";
const R2_SECRET_ACCESS_KEY = process.env.R2_SECRET_ACCESS_KEY || "";
const R2_BUCKET = process.env.R2_BUCKET_NAME || "lms-videos";

if (!R2_ENDPOINT || !R2_ACCESS_KEY_ID || !R2_SECRET_ACCESS_KEY) {
  console.error("❌ .env에 R2_ENDPOINT, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY를 설정하세요.");
  process.exit(1);
}

const r2 = new S3Client({
  region: "auto",
  endpoint: R2_ENDPOINT,
  credentials: { accessKeyId: R2_ACCESS_KEY_ID, secretAccessKey: R2_SECRET_ACCESS_KEY },
});

const TMP_DIR = path.join(os.tmpdir(), "lms-faststart");
fs.mkdirSync(TMP_DIR, { recursive: true });

async function streamToFile(stream, filePath) {
  const { Readable } = require("stream");
  const writable = fs.createWriteStream(filePath);
  await new Promise((resolve, reject) => {
    Readable.from(stream).pipe(writable).on("finish", resolve).on("error", reject);
  });
}

function humanSize(bytes) {
  if (bytes > 1e9) return (bytes / 1e9).toFixed(1) + " GB";
  if (bytes > 1e6) return (bytes / 1e6).toFixed(1) + " MB";
  return (bytes / 1e3).toFixed(0) + " KB";
}

async function processVideo(key, size) {
  const tmpInput = path.join(TMP_DIR, "input.mp4");
  const tmpOutput = path.join(TMP_DIR, "output.mp4");

  console.log(`\n▶ ${key} (${humanSize(size)})`);

  // 1. 다운로드
  process.stdout.write("  다운로드 중...");
  const { Body } = await r2.send(new GetObjectCommand({ Bucket: R2_BUCKET, Key: key }));
  await streamToFile(Body, tmpInput);
  console.log(" 완료");

  // 2. moov atom 이동 여부 확인 (faststart 이미 적용됐는지)
  try {
    const probe = execSync(
      `ffprobe -v quiet -print_format json -show_format "${tmpInput}" 2>&1`,
      { encoding: "utf8" }
    );
    // ffprobe로 moov 위치 확인은 복잡하므로 무조건 처리
  } catch {}

  // 3. faststart 처리 (재인코딩 없음 - 수십 초 내 완료)
  process.stdout.write("  faststart 처리 중...");
  try {
    execSync(
      `ffmpeg -y -i "${tmpInput}" -movflags faststart -c copy "${tmpOutput}" 2>/dev/null`,
      { stdio: "pipe" }
    );
  } catch (e) {
    console.log(" 실패:", e.message.slice(0, 100));
    fs.rmSync(tmpInput, { force: true });
    return;
  }
  const outSize = fs.statSync(tmpOutput).size;
  console.log(` 완료 (${humanSize(outSize)})`);

  // 4. R2 재업로드
  process.stdout.write("  R2 업로드 중...");
  const fileStream = fs.createReadStream(tmpOutput);
  await r2.send(new PutObjectCommand({
    Bucket: R2_BUCKET,
    Key: key,
    Body: fileStream,
    ContentType: "video/mp4",
    ContentLength: outSize,
  }));
  console.log(" 완료 ✓");

  fs.rmSync(tmpInput, { force: true });
  fs.rmSync(tmpOutput, { force: true });
}

async function main() {
  console.log("=== R2 영상 faststart 일괄 처리 ===");
  console.log(`버킷: ${R2_BUCKET}`);

  // 영상 목록 조회
  const list = await r2.send(new ListObjectsV2Command({ Bucket: R2_BUCKET, Prefix: "videos/", MaxKeys: 500 }));
  const videos = (list.Contents || []).filter((o) => o.Key.endsWith(".mp4"));

  if (!videos.length) {
    console.log("처리할 영상이 없습니다.");
    return;
  }

  console.log(`\n총 ${videos.length}개 영상 발견\n`);
  videos.forEach((v, i) => console.log(`  ${i + 1}. ${v.Key} (${humanSize(v.Size)})`));
  console.log();

  let success = 0, fail = 0;
  for (const video of videos) {
    try {
      await processVideo(video.Key, video.Size);
      success++;
    } catch (e) {
      console.error(`  ❌ 오류: ${e.message}`);
      fail++;
    }
  }

  console.log(`\n=== 완료: 성공 ${success}개 / 실패 ${fail}개 ===`);
  fs.rmSync(TMP_DIR, { recursive: true, force: true });
}

main().catch((e) => { console.error(e); process.exit(1); });
