#!/usr/bin/env node
require("dotenv").config();
const fs = require("fs");
const path = require("path");
const { execSync } = require("child_process");
const yaml = require("js-yaml");
const { authenticate } = require("./src/spotify-client");
const { spotifyApi, withRetry } = require("./src/spotify-client");
const {
  playPreview,
  stopPreview,
  isPlaying,
  pauseSpotifyDesktop,
} = require("./src/suggest-player");
const history = require("./src/suggest-history");
const engine = require("./src/suggest-engine");
const queue = require("./src/suggest-queue");

const LISTS_FILE = path.join(__dirname, ".lists.yml");
const BATCH_SIZE = 50;
const MIN_PENDING = 100;

// ── Helpers ──────────────────────────────────────────────────────────────────

function loadLists() {
  if (!fs.existsSync(LISTS_FILE)) {
    console.error(`\n  Error: ${LISTS_FILE} not found.`);
    console.error("  Create a .lists.yml file with your Spotify playlists.\n");
    process.exit(1);
  }
  const doc = yaml.load(fs.readFileSync(LISTS_FILE, "utf8"));
  return {
    sourceLists: doc.source_lists || [],
    comboLists: doc.combo_lists || [],
  };
}

function clearScreen() {
  process.stdout.write("\x1B[2J\x1B[H");
}

function pad(str, len) {
  if (str.length > len) return str.slice(0, len - 1) + "…";
  return str + " ".repeat(len - str.length);
}

/**
 * Bigram (Dice coefficient) similarity between two strings. Returns 0..1.
 */
function similarity(a, b) {
  if (a === b) return 1;
  if (a.length < 2 || b.length < 2) return 0;
  const bigrams = (s) => {
    const bg = new Map();
    for (let i = 0; i < s.length - 1; i++) {
      const pair = s.slice(i, i + 2);
      bg.set(pair, (bg.get(pair) || 0) + 1);
    }
    return bg;
  };
  const bgA = bigrams(a);
  const bgB = bigrams(b);
  let overlap = 0;
  for (const [pair, count] of bgA) {
    overlap += Math.min(count, bgB.get(pair) || 0);
  }
  return (2 * overlap) / (a.length - 1 + b.length - 1);
}

/**
 * Find closest match in searchIndex for a given normalized name.
 * Returns { line, listName, pct } or null.
 */
function findClosestMatch(normalizedName, searchIndex) {
  let best = null;
  let bestScore = 0;
  for (const entry of searchIndex) {
    const score = similarity(normalizedName, entry.normalized);
    if (score > bestScore) {
      bestScore = score;
      best = entry;
    }
  }
  if (!best || bestScore < 0.3) return null;
  return {
    line: best.line,
    listName: best.listName,
    pct: Math.round(bestScore * 100),
  };
}

function openInSpotify(track) {
  try {
    execSync(`open "${track.uri}"`, { stdio: "ignore" });
  } catch {
    /* ignore */
  }
}

async function addToPlaylist(playlistId, trackUri) {
  await withRetry(() => spotifyApi.addTracksToPlaylist(playlistId, [trackUri]));
}

/**
 * Lazy-resolve a suggestion to a full Spotify track object.
 * Caches the result on the suggestion object.
 */
async function resolveTrack(suggestion) {
  if (suggestion.track) return suggestion.track;
  const track = await engine.searchTrack(suggestion.artist, suggestion.song);
  if (track) suggestion.track = track;
  return track;
}

// ── Step 1: Interactive multi-select ─────────────────────────────────────────

function multiSelect(items) {
  return new Promise((resolve) => {
    const selected = new Set(items.map((_, i) => i));
    let cursor = 0;

    function draw() {
      clearScreen();
      const lines = [
        "",
        "  Select playlists to get suggestions for:",
        "  (↑/↓ move, Space toggle, Enter confirm)",
        "",
      ];
      for (let i = 0; i < items.length; i++) {
        const pointer = i === cursor ? ">" : " ";
        const check = selected.has(i) ? "[x]" : "[ ]";
        lines.push(`   ${pointer} ${check} ${items[i].name}`);
      }
      lines.push("");
      process.stdout.write(lines.join("\n"));
    }

    process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdin.setEncoding("utf8");

    draw();

    const handler = (key) => {
      if (key === "\u0003") {
        process.exit();
      } // Ctrl+C
      if (key === "\x1B[A" || key === "k") {
        cursor = Math.max(0, cursor - 1);
        draw();
      } else if (key === "\x1B[B" || key === "j") {
        cursor = Math.min(items.length - 1, cursor + 1);
        draw();
      } else if (key === " ") {
        if (selected.has(cursor)) selected.delete(cursor);
        else selected.add(cursor);
        draw();
      } else if (key === "\r") {
        process.stdin.removeListener("data", handler);
        process.stdin.setRawMode(false);
        process.stdin.pause();
        const result = [...selected].sort().map((i) => items[i]);
        if (result.length === 0) {
          console.log("\n  No lists selected. Exiting.\n");
          process.exit(0);
        }
        resolve(result);
      }
    };
    process.stdin.on("data", handler);
  });
}

// ── Step 2: Track list browser ───────────────────────────────────────────────

function renderTrackList(
  suggestions,
  cursor,
  targetLists,
  stats,
  playingIdx,
  fetching,
) {
  clearScreen();
  const W = 60;
  const listKeys = targetLists.map((l, i) => `[${i + 1}] ${l.name}`).join("  ");
  const fetchLabel = fetching ? "  ⟳ fetching..." : "";
  const pendingCount = suggestions.filter((s) => !s.done).length;

  const lines = [
    "",
    `  Suggestions (${pendingCount} pending / ${suggestions.length} total)      ${listKeys}`,
    `  [p] play  [s] skip/block  [a] block artist  [o] open  [f] search  [q] quit`,
    `  Added: ${stats.added}  Blocked: ${stats.blocked}  Skipped: ${stats.skipped}${fetchLabel}`,
    "  " + "─".repeat(W),
  ];

  // Show a window of tracks around the cursor
  const windowSize = Math.min(
    20,
    process.stdout.rows ? process.stdout.rows - 8 : 20,
  );
  const halfWin = Math.floor(windowSize / 2);
  let start = Math.max(0, cursor - halfWin);
  let end = Math.min(suggestions.length, start + windowSize);
  if (end - start < windowSize) start = Math.max(0, end - windowSize);

  for (let i = start; i < end; i++) {
    const s = suggestions[i];
    const label = `${s.artist} - ${s.song}`;
    const listTag = s.listName;
    const pointer = i === cursor ? "▶" : " ";
    const playIcon = i === playingIdx ? " ♫" : "";
    const status = s.done
      ? s.action === "added"
        ? ` ✓ → ${s.addedTo}`
        : " ✗"
      : "";

    const main = pad(`${pointer} ${label}`, W - listTag.length - 4);
    let row = `  ${main} [${listTag}]${playIcon}${status}`;

    // Show closest match from existing playlists
    if (s.closestMatch && !s.done) {
      const m = s.closestMatch;
      row += ` (${m.pct}%: ${m.line} [${m.listName}])`;
    }

    lines.push(row);
  }

  if (suggestions.length > windowSize) {
    lines.push(`  ... ${cursor + 1}/${suggestions.length}`);
  }

  lines.push("");
  process.stdout.write(lines.join("\n"));
}

// ── Search mode ──────────────────────────────────────────────────────────────

function renderSearch(query, results, searchCursor) {
  clearScreen();
  const W = 60;
  const lines = [
    "",
    `  Search tracks in source playlists  (Esc to go back)`,
    `  > ${query}█`,
    "  " + "─".repeat(W),
  ];

  if (query.length === 0) {
    lines.push("  Type to search...");
  } else if (results.length === 0) {
    lines.push("  No matches.");
  } else {
    const windowSize = Math.min(
      20,
      process.stdout.rows ? process.stdout.rows - 8 : 20,
    );
    const halfWin = Math.floor(windowSize / 2);
    let start = Math.max(0, searchCursor - halfWin);
    let end = Math.min(results.length, start + windowSize);
    if (end - start < windowSize) start = Math.max(0, end - windowSize);

    for (let i = start; i < end; i++) {
      const r = results[i];
      const pointer = i === searchCursor ? "▶" : " ";
      const main = pad(`${pointer} ${r.line}`, W - r.listName.length - 4);
      lines.push(`  ${main} [${r.listName}]`);
    }
    if (results.length > windowSize) {
      lines.push(`  ... ${searchCursor + 1}/${results.length}`);
    }
  }

  lines.push("");
  process.stdout.write(lines.join("\n"));
}

// ── Main ─────────────────────────────────────────────────────────────────────

async function main() {
  const { sourceLists } = loadLists();
  if (sourceLists.length === 0) {
    console.error("No source_lists found in .lists.yml");
    process.exit(1);
  }

  const targetLists = sourceLists;
  const allLists = [...sourceLists, ...loadLists().comboLists];

  // Auto-populate generated files for any lists missing them
  const missingLists = engine.listsWithMissingFiles(allLists);
  if (missingLists.length > 0) {
    console.log(
      `\n  Missing generated files for: ${missingLists.map((l) => l.name).join(", ")}`,
    );
    console.log("  Fetching from Spotify...");
    await authenticate(true);
    await engine.populateGeneratedFiles(missingLists);
    console.log("  Done populating.\n");
  }

  // Always pick lists (even when resuming, allow changing selection)
  const selectedLists = await multiSelect(sourceLists);
  clearScreen();

  // Load existing queue
  const queueData = queue.load();

  // Check if selected lists changed from previous queue
  const prevIds = (queueData.selectedListIds || []).sort().join(",");
  const newIds = selectedLists
    .map((l) => l.id)
    .sort()
    .join(",");
  if (prevIds !== newIds) {
    // Selection changed — clear old queue
    queueData.items = [];
    queueData.selectedListIds = selectedLists.map((l) => l.id);
    queue.save(queueData);
  }

  const pendingItems = queue.pending(queueData);
  const resuming = pendingItems.length > 0;

  if (resuming) {
    console.log(
      `\n  Resuming with ${pendingItems.length} pending suggestions.`,
    );
  } else {
    console.log(
      `\n  Suggestions for: ${selectedLists.map((l) => l.name).join(", ")}`,
    );
  }
  console.log("  Authenticating with Spotify...");
  await authenticate(true);

  console.log("  Loading cached tracks from generated/ ...");
  const tracksByList = engine.loadTracksByList(sourceLists);
  const existingNames = engine.buildExistingNamesSet(tracksByList);
  const totalTracks = Object.values(tracksByList).reduce(
    (sum, lines) => sum + lines.length,
    0,
  );
  console.log(
    `  Loaded ${totalTracks} tracks across ${sourceLists.length} source playlists.`,
  );

  // Background refresh of generated files if older than 1 day
  const ONE_DAY = 24 * 60 * 60 * 1000;
  const oldestGenerated = engine.oldestGeneratedTime(allLists);
  if (oldestGenerated > 0 && Date.now() - oldestGenerated > ONE_DAY) {
    console.log(
      "  Generated files are stale (>1 day). Refreshing in background...",
    );
    engine.populateGeneratedFiles(allLists, true).catch(() => {});
  }

  // Build searchable index
  const searchIndex = [];
  for (const list of sourceLists) {
    const lines = tracksByList[list.id] || [];
    for (const line of lines) {
      searchIndex.push({
        line,
        listName: list.name,
        normalized: engine.normalizeName(line),
      });
    }
  }

  const historyData = history.load();
  console.log(
    `  History: ${historyData.suggested.length} suggested, ${historyData.blockedTracks.length} blocked, ${historyData.blockedArtists.length} blocked artists`,
  );

  // ── Build live suggestions array from queue ──
  const suggestions = queueData.items;

  // Compute stats from existing items
  const stats = { added: 0, blocked: 0, skipped: 0 };
  for (const item of suggestions) {
    if (item.done) {
      if (item.action === "added") stats.added++;
      else if (item.action === "blocked") stats.blocked++;
      else stats.skipped++;
    }
  }

  let cursor = 0;
  // Jump to first undone
  for (let i = 0; i < suggestions.length; i++) {
    if (!suggestions[i].done) {
      cursor = i;
      break;
    }
  }

  let playingIdx = -1;
  let busy = false;
  let mode = "browse";
  let searchQuery = "";
  let searchResults = [];
  let searchCursor = 0;
  let fetching = false;
  let fetchAborted = false;

  function doSearch() {
    if (searchQuery.length === 0) {
      searchResults = [];
      searchCursor = 0;
      return;
    }
    const q = engine.normalizeName(searchQuery);
    searchResults = searchIndex.filter((r) => r.normalized.includes(q));
    searchCursor = Math.min(
      searchCursor,
      Math.max(0, searchResults.length - 1),
    );
  }

  function render() {
    if (mode === "browse") {
      renderTrackList(
        suggestions,
        cursor,
        targetLists,
        stats,
        playingIdx,
        fetching,
      );
    } else {
      renderSearch(searchQuery, searchResults, searchCursor);
    }
  }

  function advanceCursor() {
    for (let i = cursor + 1; i < suggestions.length; i++) {
      if (!suggestions[i].done) {
        cursor = i;
        return;
      }
    }
    for (let i = 0; i < suggestions.length; i++) {
      if (!suggestions[i].done) {
        cursor = i;
        return;
      }
    }
    // All done — background will add more, just stay put
  }

  // ── Background fetch loop ──
  async function fetchOneBatch() {
    const raw = await engine.generateBatchAsync(
      selectedLists,
      tracksByList,
      historyData,
      existingNames,
      BATCH_SIZE,
    );
    if (raw.length === 0) return 0;

    const verified = [];
    for (const s of raw) {
      const track = await engine.searchTrack(s.artist, s.song);
      if (!track) continue;
      if (history.shouldSkip(historyData, track, new Set())) continue;

      const key = engine.makeKey(s.artist, s.song);
      // Also skip if already in queue
      if (queueData.items.some((q) => q.key === key)) continue;

      const normalized = engine.normalizeName(`${s.artist} - ${s.song}`);
      const closestMatch = findClosestMatch(normalized, searchIndex);
      verified.push(
        queue.serializeItem({
          artist: s.artist,
          song: s.song,
          listName: s.listName,
          closestMatch,
          track,
          done: false,
          action: null,
          addedTo: null,
          key,
        }),
      );
    }

    if (verified.length > 0) {
      queue.addItems(queueData, verified);
      render();
    }

    return verified.length;
  }

  async function backgroundFetchLoop() {
    while (!fetchAborted) {
      const pendingCount = queue.pending(queueData).length;
      if (pendingCount >= MIN_PENDING) {
        // Enough pending — wait a bit then check again
        await new Promise((r) => setTimeout(r, 5000));
        continue;
      }

      fetching = true;
      render();

      try {
        await fetchOneBatch();
      } catch {
        // Ignore errors in background fetch
      }

      fetching = false;
      render();

      // Small pause between batches
      await new Promise((r) => setTimeout(r, 1000));
    }
  }

  // ── Start browsing ──

  // If fresh start with no pending items, fetch first batch before showing UI
  if (queue.pending(queueData).length === 0) {
    console.log("\n  Fetching first batch of suggestions...");
    fetching = true;
    const count = await fetchOneBatch();
    fetching = false;
    if (count === 0) {
      console.log("  No valid suggestions found. Try again later.\n");
      process.exit(0);
    }
  } else if (resuming) {
    console.log(
      `\n  Resuming with ${pendingItems.length} pending suggestions.`,
    );
  }

  // Jump cursor to first undone item
  cursor = 0;
  for (let i = 0; i < suggestions.length; i++) {
    if (!suggestions[i].done) {
      cursor = i;
      break;
    }
  }

  process.stdin.setRawMode(true);
  process.stdin.resume();
  process.stdin.setEncoding("utf8");
  render();

  // Start background fetching
  backgroundFetchLoop();

  process.stdin.on("data", async (key) => {
    if (key === "\u0003") {
      fetchAborted = true;
      stopPreview();
      clearScreen();
      process.exit();
    }
    if (busy) return;
    busy = true;

    try {
      // ── Search mode ──
      if (mode === "search") {
        if (key === "\x1B" || key === "\x1B\x1B") {
          mode = "browse";
          searchQuery = "";
          searchResults = [];
          searchCursor = 0;
          render();
        } else if (key === "\x1B[A" || key === "\x1B[B") {
          if (key === "\x1B[A") searchCursor = Math.max(0, searchCursor - 1);
          else
            searchCursor = Math.min(searchResults.length - 1, searchCursor + 1);
          render();
        } else if (key === "\x7F" || key === "\b") {
          searchQuery = searchQuery.slice(0, -1);
          doSearch();
          render();
        } else if (key === "\r") {
          mode = "browse";
          searchQuery = "";
          searchResults = [];
          searchCursor = 0;
          render();
        } else if (key.length === 1 && key >= " ") {
          searchQuery += key;
          doSearch();
          render();
        }
        return;
      }

      // ── Browse mode ──
      const current = suggestions[cursor];
      if (!current) return;

      // Navigation
      if (key === "\x1B[A" || key === "k") {
        cursor = Math.max(0, cursor - 1);
        render();
      } else if (key === "\x1B[B" || key === "j") {
        cursor = Math.min(suggestions.length - 1, cursor + 1);
        render();
      }

      // Play / stop preview
      else if (key === "p") {
        if (playingIdx === cursor && isPlaying()) {
          stopPreview();
          playingIdx = -1;
        } else {
          stopPreview();
          const track = await resolveTrack(current);
          if (track?.preview_url) {
            const ok = await playPreview(track.preview_url);
            playingIdx = ok ? cursor : -1;
          } else if (track) {
            pauseSpotifyDesktop();
            openInSpotify(track);
          }
        }
        render();
      }

      // Open in Spotify
      else if (key === "o") {
        const track = await resolveTrack(current);
        if (track) openInSpotify(track);
      }

      // Number keys: add to list
      else if (/^[1-9]$/.test(key)) {
        const idx = parseInt(key, 10) - 1;
        if (idx < targetLists.length && !current.done) {
          stopPreview();
          if (playingIdx === cursor) playingIdx = -1;
          const track = await resolveTrack(current);
          if (!track) {
            process.stdout.write(`\n  Could not find track on Spotify.\n`);
            await new Promise((r) => setTimeout(r, 1500));
          } else {
            const target = targetLists[idx];
            try {
              await addToPlaylist(target.id, track.uri);
              existingNames.add(engine.makeKey(current.artist, current.song));
              history.markSuggested(historyData, track);
              queue.markDone(queueData, current, "added", target.name);
              engine.appendToGeneratedFile(
                target,
                current.artist,
                current.song,
              );
              // Also update in-memory tracksByList and searchIndex
              const line = `${current.artist} - ${current.song}`;
              if (!tracksByList[target.id]) tracksByList[target.id] = [];
              tracksByList[target.id].push(line);
              searchIndex.push({
                line,
                listName: target.name,
                normalized: engine.normalizeName(line),
              });
              stats.added++;
            } catch (err) {
              process.stdout.write(`\n  Error: ${err.message}\n`);
              await new Promise((r) => setTimeout(r, 1500));
            }
          }
          advanceCursor();
          render();
        }
      }

      // Skip (block song)
      else if (key === "s") {
        if (!current.done) {
          stopPreview();
          if (playingIdx === cursor) playingIdx = -1;
          history.blockTrack(historyData, current.track);
          queue.markDone(queueData, current, "skipped");
          stats.skipped++;
          advanceCursor();
          render();
        }
      }

      // Block artist
      else if (key === "a") {
        if (!current.done) {
          stopPreview();
          if (playingIdx === cursor) playingIdx = -1;
          history.blockArtist(historyData, current.track);
          queue.markDone(queueData, current, "blocked");
          stats.blocked++;
          // Also mark other suggestions by same artist as blocked
          const artistNorm = engine.normalizeName(current.artist);
          for (const s of suggestions) {
            if (!s.done && engine.normalizeName(s.artist) === artistNorm) {
              history.blockArtist(historyData, s.track);
              queue.markDone(queueData, s, "blocked");
              stats.blocked++;
            }
          }
          advanceCursor();
          render();
        }
      }

      // Search
      else if (key === "f") {
        mode = "search";
        searchQuery = "";
        searchResults = [];
        searchCursor = 0;
        render();
      }

      // Show URI/ID
      else if (key === "u") {
        const t = current.track;
        if (t) {
          process.stdout.write(`\n  ID:  ${t.id}\n  URI: ${t.uri}\n`);
          await new Promise((r) => setTimeout(r, 3000));
          render();
        }
      }

      // Enter: mark as seen and move on
      else if (key === "\r") {
        if (!current.done) {
          stopPreview();
          if (playingIdx === cursor) playingIdx = -1;
          history.markSuggested(historyData, current.track);
          queue.markDone(queueData, current, "skipped");
          stats.skipped++;
          advanceCursor();
          render();
        }
      }

      // Quit
      else if (key === "q") {
        fetchAborted = true;
        stopPreview();
        clearScreen();
        console.log(`\n  Session complete.`);
        console.log(
          `  Added: ${stats.added}  Blocked: ${stats.blocked}  Skipped: ${stats.skipped}`,
        );
        console.log(
          `  ${queue.pending(queueData).length} suggestions still pending in queue.\n`,
        );
        process.exit(0);
      }
    } finally {
      busy = false;
    }
  });
}

main().catch((err) => {
  stopPreview();
  console.error("Fatal error:", err.message || err);
  process.exit(1);
});
