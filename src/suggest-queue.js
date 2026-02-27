const fs = require("fs");
const path = require("path");

const QUEUE_FILE = path.join(__dirname, "..", ".suggest-queue.json");

const EMPTY = {
  selectedListIds: [],
  items: [],
};

function load() {
  try {
    const raw = JSON.parse(fs.readFileSync(QUEUE_FILE, "utf8"));
    return { ...EMPTY, ...raw };
  } catch {
    return { ...EMPTY };
  }
}

function save(queue) {
  fs.writeFileSync(QUEUE_FILE, JSON.stringify(queue, null, 2) + "\n", "utf8");
}

/**
 * Get only the pending (not-done) items from the queue.
 */
function pending(queue) {
  return queue.items.filter((item) => !item.done);
}

/**
 * Add verified suggestions to the queue (deduplicating by key).
 * Each item: { artist, song, listName, closestMatch, track, done, action, addedTo, key }
 */
function addItems(queue, items) {
  const existingKeys = new Set(queue.items.map((i) => i.key));
  let added = 0;
  for (const item of items) {
    if (!existingKeys.has(item.key)) {
      queue.items.push(item);
      existingKeys.add(item.key);
      added++;
    }
  }
  if (added > 0) save(queue);
  return added;
}

/**
 * Mark an item as done and save.
 */
function markDone(queue, item, action, addedTo) {
  item.done = true;
  item.action = action;
  if (addedTo) item.addedTo = addedTo;
  save(queue);
}

/**
 * Serialize a suggestion item for persistence.
 * Strips the full track object, keeping only essential Spotify info.
 */
function serializeItem(s) {
  const trackInfo = s.track
    ? {
        uri: s.track.uri,
        id: s.track.id,
        name: s.track.name,
        artists: (s.track.artists || []).map((a) => ({
          id: a.id,
          name: a.name,
        })),
        preview_url: s.track.preview_url || null,
      }
    : null;

  return {
    artist: s.artist,
    song: s.song,
    listName: s.listName,
    closestMatch: s.closestMatch || null,
    track: trackInfo,
    done: s.done || false,
    action: s.action || null,
    addedTo: s.addedTo || null,
    key: s.key,
  };
}

module.exports = { load, save, pending, addItems, markDone, serializeItem };
