const { spawn, execSync } = require("child_process");
const https = require("https");
const http = require("http");
const fs = require("fs");
const os = require("os");
const path = require("path");

const TMP_FILE = path.join(os.tmpdir(), "spotify-suggest-preview.mp3");

let currentProcess = null;

function stopPreview() {
  if (currentProcess) {
    currentProcess.kill();
    currentProcess = null;
    return true;
  }
  return false;
}

function download(url) {
  return new Promise((resolve, reject) => {
    const mod = url.startsWith("https") ? https : http;
    mod
      .get(url, (res) => {
        if (res.statusCode === 301 || res.statusCode === 302) {
          return download(res.headers.location).then(resolve).catch(reject);
        }
        if (res.statusCode !== 200) {
          return reject(new Error(`HTTP ${res.statusCode}`));
        }
        const file = fs.createWriteStream(TMP_FILE);
        res.pipe(file);
        file.on("finish", () => file.close(resolve));
        file.on("error", reject);
      })
      .on("error", reject);
  });
}

/**
 * Pause Spotify Desktop.
 */
function pauseSpotifyDesktop() {
  try {
    execSync("osascript -e 'tell application \"Spotify\" to pause'", {
      stdio: "ignore",
      timeout: 3000,
    });
  } catch {
    // ignore
  }
}

async function playPreview(previewUrl) {
  stopPreview();
  if (!previewUrl) return false;
  try {
    pauseSpotifyDesktop();
    await download(previewUrl);
    currentProcess = spawn("afplay", [TMP_FILE], { stdio: "ignore" });
    currentProcess.on("close", () => {
      currentProcess = null;
    });
    currentProcess.on("error", () => {
      currentProcess = null;
    });
    return true;
  } catch {
    return false;
  }
}

function isPlaying() {
  return currentProcess !== null;
}

module.exports = { playPreview, stopPreview, isPlaying, pauseSpotifyDesktop };
