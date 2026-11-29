import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const directory = "test-results/provider-screenshots";
const commit = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
const report = [
  "# Match-day rehearsal",
  "",
  `Tested commit \`${commit}\`. All images and clips use fixture inputs.`,
  "",
  "| Programme | 1920 × 1080 | 1280 × 720 |",
  "|---|---|---|",
];

// Check the media itself so a missing scene, truncated encode or wrong viewport fails the job.
function media(file, width, height) {
  const probe = JSON.parse(execFileSync("ffprobe", ["-v", "error", "-show_streams", "-of", "json",
    join(directory, file)], { encoding: "utf8" }));
  const [video] = probe.streams;
  if (probe.streams.length !== 1 || video.codec_type !== "video" || video.width !== width || video.height !== height ||
      (file.endsWith(".mp4") && (video.codec_name !== "h264" || !(Number(video.duration) > 0)))) {
    throw Error(`Unexpected media format for ${file}`);
  }
  if (file.startsWith("videos/auto-")) {
    // Chromium can encode an 800px trace frame in the corner of a nominal 720p video.
    // The programme canvas is dark all the way to its lower-right edge.
    const corner = execFileSync("ffmpeg", ["-v","error","-ss","0.2","-i",join(directory,file),"-frames:v","1",
      "-vf","crop=4:4:iw-4:ih-4,scale=1:1","-pix_fmt","rgb24","-f","rawvideo","-threads","1","pipe:1"]);
    if (corner.length !== 3 || Math.max(...corner) > 70) throw Error(`Incomplete programme viewport in ${file}`);
  }
  return `[${file.split("/").pop()}](${file})`;
}

for (const [label, stem] of [
  ["Countdown with previous replay", "g4/waiting-ply-2"],
  ["Countdown without predecessor", "g4/game-1-no-predecessor"],
  ["Released move border and panel timer", "unattended/move-cue"],
  ["Time used", "unattended/time"],
  ["Live evaluation history", "unattended/history"],
  ["Unattended comparison", "unattended/comparison"],
  ["Unattended game in numbers", "unattended/numbers"],
  ["Settled live variation", "unattended/spotlight"],
  ["Released live position", "g2/live"],
  ["Conclusion", "g3/result"],
  ["Game in numbers", "g3/numbers"],
  ["Time used", "g3/time"],
  ["Evaluation history", "g3/evaluation"],
  ["Mid-replay promotion", "g3/replay"],
]) {
  report.push(`| ${label} | ${media(stem + "-1080.jpg", 1920, 1080)} | ${media(stem + "-720.jpg", 1280, 720)} |`);
}

report.push("", "## Portrait phone review", "", "| Scene | 320 px | 360 px | 390 px |", "|---|---|---|---|");
for (const scene of ["live", "sparse", "spotlight", "live-history", "long-history", "time", "numbers", "waiting", "result", "recap-replay"]) {
  const links = [320, 360, 390].map(w => media(`phone/${scene}-${w}.jpg`, w, Math.round(w*16/9)));
  report.push(`| ${scene} | ${links.join(" | ")} |`);
}
report.push("", "## Silent transitions", "");
for (const name of ["auto-rotation", "auto-entrance", "auto-return", "auto-interrupt", "auto-move-cue", "g4-opening-takeover", "g2-confirmed-result", "g3-result-to-recap"]) {
  report.push("- " + media(`videos/${name}-720p.mp4`, 1280, 720));
}

report.push("- Portrait spotlight and played move " + media("videos/06-portrait-spotlight-interruption-720p.mp4", 720, 1280));

report.push("", "## Eligible release to browser paint (ms)", "",
  "| Transition | Delay | 1080p | 720p | Vertical | Preview |", "|---|---|---|---|---|---|");
for (const [label, folder] of [["Opening", "g4"], ["Final move and result", "g5/result"]]) {
  for (const delay of [0, 60]) {
    const file = `${folder}/paint-D${delay}.json`;
    const { hd, sd, preview } = JSON.parse(readFileSync(join(directory, file), "utf8"));
    if (![hd, sd, preview].every(ms => Number.isFinite(ms) && ms >= 0 && ms < 500)) {
      throw Error(`Missing or late paint in ${file}`);
    }
    report.push(`| [${label}](${file}) | ${delay} s | ${hd} | ${sd} | — | ${preview} |`);
  }
}
for (const seconds of [0, 60]) {
  const file = `unattended/interrupt-D${seconds}.json`;
  const rows = JSON.parse(readFileSync(join(directory,file),"utf8"));
  if (rows.length !== 8 || !["emphasis","comparison","time","history","numbers","entrance","PV step","exit"].every(label => rows.some(r => r.label === label))) throw Error("Incomplete live interrupt matrix");
  for (const row of rows) {
    if (row.paints.length !== 4 || row.paints.some(ms => !(ms >= 0 && ms < 500))) throw Error("Late live move");
    report.push(`| [${row.label}](${file}) | ${seconds} s | ${row.paints.join(" | ")} |`);
  }
}
const { first, second } = JSON.parse(readFileSync(join(directory,"unattended/endurance.json"),"utf8"));
if (first.timelineMs !== 8*3600000 || first.digest !== second.digest) throw Error("Endurance replay mismatch");
report.push("", `[Eight-hour accelerated replays and resource samples](unattended/endurance.json). Minimum rolling large-board share ${(first.minimumLargeShare*100).toFixed(1)}%.`);
writeFileSync(join(directory, "MATCH-DAY.md"), report.join("\n") + "\n");
