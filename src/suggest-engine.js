const fs = require("fs");
const path = require("path");
const { execSync, exec } = require("child_process");
const { spotifyApi, withRetry, getAllTracks } = require("./spotify-client");

const GENERATED_DIR = path.join(__dirname, "..", "generated");

/**
 * Normalize an "Artist - Song" string for dedup comparison.
 * Lowercases, strips punctuation, collapses whitespace.
 */
function normalizeName(str) {
  return str
    .toLowerCase()
    .replace(/[^a-z0-9åäöéèü ]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Build a normalized key from artist + song strings.
 */
function makeKey(artist, song) {
  return normalizeName(`${artist} - ${song}`);
}

/**
 * Load cached track lines per list from generated/ folder.
 * Returns { [listId]: string[] } where each string is "Artist - Song".
 */
function loadTracksByList(lists) {
  const result = {};
  for (const list of lists) {
    const filename = `${list.name} - ${list.id}.txt`;
    const filePath = path.join(GENERATED_DIR, filename);
    try {
      const lines = fs
        .readFileSync(filePath, "utf8")
        .split("\n")
        .map((l) => l.trim())
        .filter((l) => l.length > 0);
      result[list.id] = lines;
    } catch {
      result[list.id] = [];
    }
  }
  return result;
}

/**
 * Build a Set of normalized "artist - song" keys from all cached tracks.
 */
function buildExistingNamesSet(tracksByList) {
  const names = new Set();
  for (const lines of Object.values(tracksByList)) {
    for (const line of lines) {
      names.add(normalizeName(line));
    }
  }
  return names;
}

/**
 * Pick n random items from an array.
 */
function pickRandom(arr, n) {
  const copy = [...arr];
  const out = [];
  for (let i = 0; i < Math.min(n, copy.length); i++) {
    const idx = Math.floor(Math.random() * copy.length);
    out.push(copy.splice(idx, 1)[0]);
  }
  return out;
}

/**
 * Build a prompt asking copilot CLI for N song suggestions for given lists.
 */
function buildBatchPrompt(
  lists,
  tracksByList,
  blockedArtists,
  blockedTracks,
  count,
) {
  const listDescriptions = lists
    .map((l) => {
      const lines = tracksByList[l.id] || [];
      const samples = pickRandom(lines, 10).join("; ");
      return `- "${l.name}": ${l.description || "No description."} Examples: ${samples}`;
    })
    .join("\n");

  const blockedArtistStr =
    blockedArtists.length > 0
      ? `\nDo NOT suggest songs by these artists: ${blockedArtists
          .slice(0, 50)
          .map((a) => a.name)
          .join(", ")}.`
      : "";

  const blockedTrackStr =
    blockedTracks.length > 0
      ? `\nDo NOT suggest these songs: ${blockedTracks
          .slice(-30)
          .map((t) => `${t.artist} - ${t.name}`)
          .join("; ")}.`
      : "";

  return (
    `Suggest ${count} songs for my Spotify playlists. For each song, tell me which playlist it fits best.\n` +
    `\nThe playlists:\n${listDescriptions}\n` +
    `${blockedArtistStr}${blockedTrackStr}\n` +
    `\nReply with ONLY a list of lines, one per song, in this exact format:\n` +
    `Artist - Song Title | PlaylistName\n` +
    `\nNo numbering, no explanations, no extra text. Just ${count} lines in that format.`
  );
}

/**
 * Call `copilot -p "<prompt>"` and return stdout.
 */
function askCopilot(prompt) {
  try {
    const result = execSync(`copilot -p ${JSON.stringify(prompt)}`, {
      encoding: "utf8",
      timeout: 120000,
      stdio: ["pipe", "pipe", "pipe"],
    });
    return result.trim();
  } catch {
    return null;
  }
}

/**
 * Parse batch response. Each line should be "Artist - Song | PlaylistName"
 */
function parseBatchResponse(response, listNames) {
  if (!response) return [];

  const lines = response
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  const results = [];

  const metaPatterns = /^(✔|✘|└|Total|Usage|Permission|Read |List |\$|>)/;
  const nameSet = new Set(listNames.map((n) => n.toLowerCase()));

  for (const line of lines) {
    if (metaPatterns.test(line)) continue;
    if (!line.includes(" - ") || !line.includes("|")) continue;

    // Strip markdown bold, numbering, bullets
    let cleaned = line
      .replace(/\*\*/g, "")
      .replace(/^[\d]+[.)]\s*/, "")
      .replace(/^[-–—•]\s*/, "")
      .trim();

    const pipeIdx = cleaned.lastIndexOf("|");
    if (pipeIdx === -1) continue;

    const trackPart = cleaned.slice(0, pipeIdx).trim();
    const listPart = cleaned.slice(pipeIdx + 1).trim();

    // Split on last " - " to handle artist names with hyphens (A-ha, Eagle-Eye Cherry)
    const lastDash = trackPart.lastIndexOf(" - ");
    const lastEnDash = trackPart.lastIndexOf(" \u2013 ");
    const lastEmDash = trackPart.lastIndexOf(" \u2014 ");
    const splitPos = Math.max(lastDash, lastEnDash, lastEmDash);
    if (splitPos <= 0) continue;

    const sepLen = lastDash === splitPos ? 3 : 3;
    const artist = trackPart
      .slice(0, splitPos)
      .replace(/^["']+|["']+$/g, "")
      .trim();
    const song = trackPart
      .slice(splitPos + sepLen)
      .replace(/^["']+|["']+$/g, "")
      .trim();
    const listName = listPart.replace(/^["']+|["']+$/g, "").trim();

    if (artist && song && nameSet.has(listName.toLowerCase())) {
      results.push({ artist, song, listName });
    }
  }

  return results;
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
 * Search Spotify for a track matching artist + song name.
 * Validates that the returned track actually matches the requested song.
 */
async function searchTrack(artist, song) {
  const songNorm = normalizeName(song);
  const artistNorm = normalizeName(artist);

  function stripSuffix(name) {
    // Remove common Spotify suffixes: "- Remastered 2009", "(feat. X)", "- Radio Edit" etc.
    return name
      .replace(
        /\s*[-–—]\s*(remaster(ed)?|deluxe|bonus|radio edit|single|live|acoustic|anniversary|mono|stereo).*$/i,
        "",
      )
      .replace(
        /\s*\(\s*(feat\.|ft\.|with|remaster|deluxe|bonus|radio|live|acoustic|mono|stereo).*\)\s*$/i,
        "",
      )
      .trim();
  }

  function isMatch(track) {
    const trackNameRaw = normalizeName(track.name);
    const trackNameClean = normalizeName(stripSuffix(track.name));
    const trackArtists = (track.artists || []).map((a) =>
      normalizeName(a.name),
    );
    // Song name: try both raw and cleaned versions
    const nameSim = Math.max(
      similarity(trackNameRaw, songNorm),
      similarity(trackNameClean, songNorm),
    );
    const nameOk = nameSim >= 0.7;
    // At least one artist must be very similar
    const artistOk = trackArtists.some((a) => similarity(a, artistNorm) >= 0.7);
    return nameOk && artistOk;
  }

  try {
    const query = `track:${song} artist:${artist}`;
    const res = await withRetry(() =>
      spotifyApi.searchTracks(query, { limit: 5, market: "SE" }),
    );
    const items = res.body.tracks?.items || [];
    const match = items.find(isMatch);
    if (match) return match;

    // Fallback: looser search but still validate
    const res2 = await withRetry(() =>
      spotifyApi.searchTracks(`${artist} ${song}`, { limit: 5, market: "SE" }),
    );
    const items2 = res2.body.tracks?.items || [];
    return items2.find(isMatch) || null;
  } catch {
    return null;
  }
}

/**
 * Generate a batch of suggestions.
 * Returns array of { artist, song, listName } — no Spotify lookup.
 */
function generateBatch(
  selectedLists,
  tracksByList,
  historyData,
  existingNames,
  count,
) {
  const listNames = selectedLists.map((l) => l.name);
  const prompt = buildBatchPrompt(
    selectedLists,
    tracksByList,
    historyData.blockedArtists || [],
    historyData.blockedTracks || [],
    count,
  );

  process.stdout.write(`  Asking copilot for ${count} suggestions...\n`);
  const response = askCopilot(prompt);
  const parsed = parseBatchResponse(response, listNames);

  process.stdout.write(
    `  Copilot returned ${parsed.length} parseable suggestions.\n`,
  );

  const results = [];
  const seenKeys = new Set();

  for (const { artist, song, listName } of parsed) {
    const key = makeKey(artist, song);
    if (seenKeys.has(key)) continue;
    if (existingNames.has(key)) continue;

    // Check history by name
    if (historyData.suggested?.some((s) => makeKey(s.artist, s.name) === key))
      continue;
    if (
      historyData.blockedTracks?.some((s) => makeKey(s.artist, s.name) === key)
    )
      continue;

    // Check blocked artists by name
    const artistNorm = normalizeName(artist);
    if (
      (historyData.blockedArtists || []).some(
        (ba) => normalizeName(ba.name) === artistNorm,
      )
    )
      continue;

    seenKeys.add(key);
    results.push({ artist, song, listName });
  }

  process.stdout.write(
    `  ${results.length} new suggestions after filtering.\n`,
  );
  return results;
}

/**
 * Async version of askCopilot — does not block the event loop.
 */
function askCopilotAsync(prompt) {
  return new Promise((resolve) => {
    exec(
      `copilot -p ${JSON.stringify(prompt)}`,
      {
        encoding: "utf8",
        timeout: 120000,
      },
      (err, stdout) => {
        if (err) return resolve(null);
        resolve((stdout || "").trim());
      },
    );
  });
}

/**
 * Async version of generateBatch — uses non-blocking copilot call.
 */
async function generateBatchAsync(
  selectedLists,
  tracksByList,
  historyData,
  existingNames,
  count,
) {
  const listNames = selectedLists.map((l) => l.name);
  const prompt = buildBatchPrompt(
    selectedLists,
    tracksByList,
    historyData.blockedArtists || [],
    historyData.blockedTracks || [],
    count,
  );

  const response = await askCopilotAsync(prompt);
  const parsed = parseBatchResponse(response, listNames);

  const results = [];
  const seenKeys = new Set();

  for (const { artist, song, listName } of parsed) {
    const key = makeKey(artist, song);
    if (seenKeys.has(key)) continue;
    if (existingNames.has(key)) continue;

    if (historyData.suggested?.some((s) => makeKey(s.artist, s.name) === key))
      continue;
    if (
      historyData.blockedTracks?.some((s) => makeKey(s.artist, s.name) === key)
    )
      continue;

    const artistNorm = normalizeName(artist);
    if (
      (historyData.blockedArtists || []).some(
        (ba) => normalizeName(ba.name) === artistNorm,
      )
    )
      continue;

    seenKeys.add(key);
    results.push({ artist, song, listName });
  }

  return results;
}

/**
 * Return lists that are missing generated files.
 */
function listsWithMissingFiles(lists) {
  if (!fs.existsSync(GENERATED_DIR)) return lists;
  return lists.filter((list) => {
    const filePath = path.join(GENERATED_DIR, `${list.name} - ${list.id}.txt`);
    return !fs.existsSync(filePath);
  });
}

/**
 * Get the oldest mtime among generated files for given lists (ms since epoch).
 * Returns 0 if no files found.
 */
function oldestGeneratedTime(lists) {
  let oldest = Infinity;
  let found = false;
  for (const list of lists) {
    const filePath = path.join(GENERATED_DIR, `${list.name} - ${list.id}.txt`);
    try {
      const stat = fs.statSync(filePath);
      oldest = Math.min(oldest, stat.mtimeMs);
      found = true;
    } catch {
      /* missing file */
    }
  }
  return found ? oldest : 0;
}

/**
 * Fetch tracks from Spotify and write generated files for given lists.
 */
async function populateGeneratedFiles(lists, silent = false) {
  if (!fs.existsSync(GENERATED_DIR)) fs.mkdirSync(GENERATED_DIR);
  for (const list of lists) {
    if (!silent)
      process.stdout.write(`  Fetching tracks for "${list.name}"...\n`);
    try {
      const tracks = await getAllTracks(list.id, true);
      const lines = tracks.map((t) => {
        const artists = (t.artists || []).map((a) => a.name).join(", ");
        return `${artists} - ${t.name}`;
      });
      const filename = `${list.name} - ${list.id}.txt`;
      fs.writeFileSync(
        path.join(GENERATED_DIR, filename),
        lines.join("\n") + "\n",
        "utf8",
      );
      if (!silent)
        process.stdout.write(`  Wrote ${lines.length} tracks to ${filename}\n`);
    } catch (err) {
      if (!silent)
        process.stdout.write(
          `  Failed "${list.name}": ${err.message || err}\n`,
        );
    }
  }
}

/**
 * Append a single "Artist - Song" line to a generated file.
 */
function appendToGeneratedFile(list, artist, song) {
  const filename = `${list.name} - ${list.id}.txt`;
  const filePath = path.join(GENERATED_DIR, filename);
  try {
    fs.appendFileSync(filePath, `${artist} - ${song}\n`, "utf8");
  } catch {
    /* ignore if file missing */
  }
}

module.exports = {
  loadTracksByList,
  buildExistingNamesSet,
  normalizeName,
  makeKey,
  pickRandom,
  generateBatch,
  generateBatchAsync,
  searchTrack,
  buildBatchPrompt,
  parseBatchResponse,
  listsWithMissingFiles,
  oldestGeneratedTime,
  populateGeneratedFiles,
  appendToGeneratedFile,
};
