const { API_LIMIT } = require('./constants');
const { spotifyApi } = require('./spotify-client');

async function removeTracksInChunks(playlistId, trackUris) {
  console.log(`Removing ${trackUris.length} tracks from playlist ID: ${playlistId}`);
  for (let i = 0; i < trackUris.length; i += API_LIMIT) {
    const chunk = trackUris.slice(i, i + API_LIMIT);
    console.log(`  - Removing chunk of ${chunk.length} tracks`);
    await spotifyApi.removeTracksFromPlaylist(playlistId, chunk);
  }
  console.log('  - Finished removing tracks.');
}

async function clearPlaylist(playlistId) {
  console.log(`Clearing playlist ID: ${playlistId}`);
  // Replace with an empty list instead of removing track by track:
  // unavailable/local tracks in the playlist have URIs Spotify rejects
  // on removal ("Invalid base62 id"), but a replace clears them too.
  // Unconditional: a playlist of only unavailable items still needs clearing.
  await spotifyApi.replaceTracksInPlaylist(playlistId, []);
  console.log('  - Playlist cleared successfully.');
}

async function addTrackIndividually(playlistId, trackChunk, failedTracks) {
  console.log(`  - Retrying failed chunk... adding ${trackChunk.length} tracks one by one.`);
  for (const track of trackChunk) {
    try {
      console.log(`    - Adding track: ${track.name} by ${track.artists.map(a => a.name).join(', ')}`);
      await spotifyApi.addTracksToPlaylist(playlistId, [track.uri]);
    } catch (err) {
      console.error(`    - FAILED to add track: ${track.uri}. Skipping.`, err.body);
      failedTracks.push(track);
    }
  }
}

async function addTracksInChunks(playlistId, tracks, failedTracks) {
  console.log(`Adding ${tracks.length} tracks to playlist ID: ${playlistId}`);
  for (let i = 0; i < tracks.length; i += API_LIMIT) {
    const chunk = tracks.slice(i, i + API_LIMIT);
    const trackUris = chunk.map(t => t.uri);
    try {
      console.log(`  - Adding chunk of ${chunk.length} tracks`);
      await spotifyApi.addTracksToPlaylist(playlistId, trackUris);
    } catch (err) {
      console.error(`  - FAILED to add chunk.`, err.body);
      await addTrackIndividually(playlistId, chunk, failedTracks);
    }
  }
  console.log('  - Finished adding tracks.');
}

module.exports = {
  removeTracksInChunks,
  clearPlaylist,
  addTracksInChunks,
};
