const fs = require("fs");
const path = require("path");

const HISTORY_FILE = path.join(__dirname, "..", ".suggest-history.json");

const EMPTY = { suggested: [], blockedTracks: [], blockedArtists: [] };

function load() {
  try {
    const raw = JSON.parse(fs.readFileSync(HISTORY_FILE, "utf8"));
    return { ...EMPTY, ...raw };
  } catch {
    return { ...EMPTY };
  }
}

function save(data) {
  fs.writeFileSync(HISTORY_FILE, JSON.stringify(data, null, 2) + "\n", "utf8");
}

function trackInfo(track) {
  return {
    uri: track.uri,
    id: track.id,
    name: track.name,
    artist: (track.artists || []).map((a) => a.name).join(", "),
  };
}

function markSuggested(data, track) {
  if (!data.suggested.some((s) => s.uri === track.uri)) {
    data.suggested.push({
      ...trackInfo(track),
      date: new Date().toISOString().slice(0, 10),
    });
  }
  save(data);
}

function blockTrack(data, track) {
  if (!data.blockedTracks.some((s) => s.uri === track.uri)) {
    data.blockedTracks.push(trackInfo(track));
  }
  markSuggested(data, track);
}

function blockArtist(data, track) {
  for (const artist of track.artists || []) {
    if (!data.blockedArtists.some((a) => a.id === artist.id)) {
      data.blockedArtists.push({ id: artist.id, name: artist.name });
    }
  }
  markSuggested(data, track);
}

/**
 * Block a track by name only (no Spotify track object needed).
 */
function blockTrackByName(data, artist, song) {
  if (!data.blockedTracks.some((s) => s.artist === artist && s.name === song)) {
    data.blockedTracks.push({ uri: null, id: null, name: song, artist });
  }
  if (!data.suggested.some((s) => s.artist === artist && s.name === song)) {
    data.suggested.push({
      uri: null,
      id: null,
      name: song,
      artist,
      date: new Date().toISOString().slice(0, 10),
    });
  }
  save(data);
}

/**
 * Block an artist by name only (no Spotify track object needed).
 */
function blockArtistByName(data, artistName) {
  if (!data.blockedArtists.some((a) => a.name === artistName)) {
    data.blockedArtists.push({ id: null, name: artistName });
  }
  save(data);
}

/**
 * Mark a track as suggested by name only (no block, just remember it was seen).
 */
function markSuggestedByName(data, artist, song) {
  if (!data.suggested.some((s) => s.artist === artist && s.name === song)) {
    data.suggested.push({
      uri: null,
      id: null,
      name: song,
      artist,
      date: new Date().toISOString().slice(0, 10),
    });
  }
  save(data);
}

function shouldSkip(data, track, existingUris) {
  if (!track || !track.uri) return true;
  if (existingUris.has(track.uri)) return true;
  if (data.suggested.some((s) => s.uri === track.uri)) return true;
  if (data.blockedTracks.some((s) => s.uri === track.uri)) return true;
  const artistIds = (track.artists || []).map((a) => a.id);
  if (data.blockedArtists.some((ba) => artistIds.includes(ba.id))) return true;

  // Also check by name for entries stored without URI
  const name = track.name;
  const artist = (track.artists || []).map((a) => a.name).join(", ");
  if (data.suggested.some((s) => s.name === name && s.artist === artist))
    return true;
  if (data.blockedTracks.some((s) => s.name === name && s.artist === artist))
    return true;
  if (
    data.blockedArtists.some((ba) =>
      (track.artists || []).some((a) => a.name === ba.name),
    )
  )
    return true;
  return false;
}

module.exports = {
  load,
  save,
  markSuggested,
  blockTrack,
  blockArtist,
  blockTrackByName,
  blockArtistByName,
  markSuggestedByName,
  shouldSkip,
};
