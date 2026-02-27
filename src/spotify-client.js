const SpotifyWebApi = require("spotify-web-api-node");
const { API_LIMIT } = require("./constants");

const spotifyApi = new SpotifyWebApi({
  clientId: process.env.SPOTIFY_CLIENT_ID,
  clientSecret: process.env.SPOTIFY_CLIENT_SECRET,
  refreshToken: process.env.SPOTIFY_REFRESH_TOKEN,
});

async function fetchPaginatedTracks(playlistId, silent = false) {
  if (!silent)
    console.log(`Fetching paginated tracks for playlist ID: ${playlistId}`);
  let tracks = [];
  let offset = 0;
  try {
    let hasNext = true;
    while (hasNext) {
      if (!silent) console.log(`  - Fetching tracks, offset: ${offset}`);
      const response = await spotifyApi.getPlaylistTracks(playlistId, {
        offset,
        limit: API_LIMIT,
      });
      tracks = tracks.concat(response.body.items);
      hasNext = Boolean(response.body.next);
      if (hasNext) offset += API_LIMIT;
    }
    if (!silent)
      console.log(
        `  - Successfully fetched ${tracks.length} track items for playlist ID: ${playlistId}`,
      );
    return tracks;
  } catch (err) {
    const isNotFound =
      err?.statusCode === 404 ||
      (err?.message && err.message.includes("Resource not found"));
    const isSpotifyEditorial = playlistId.startsWith("37i9dQZF1");

    if (isNotFound && isSpotifyEditorial) {
      console.error(`Error fetching playlist ID: ${playlistId}`);
      console.error(
        `  This appears to be a Spotify editorial/curated playlist (e.g., "God Jul", "Discover Weekly").`,
      );
      console.error(
        `  Spotify restricts API access to many of their curated playlists.`,
      );
      console.error(
        `  Workaround: Manually copy the tracks to your own playlist first, then use that as a source.`,
      );
    } else {
      console.error(
        `Error fetching tracks for playlist ID: ${playlistId}`,
        err && err.message ? err.message : err,
      );
    }
    throw err;
  }
}

async function getAllTracks(playlistId, silent = false) {
  if (!silent) console.log(`Getting all tracks for playlist ID: ${playlistId}`);
  const items = await fetchPaginatedTracks(playlistId, silent);
  const tracks = items.map((item) => item.track).filter(Boolean);
  if (!silent)
    console.log(
      `  - Found ${tracks.length} valid tracks for playlist ID: ${playlistId}`,
    );
  return tracks;
}

async function authenticate(silent = false) {
  if (!silent) console.log("--- Authenticating with Spotify ---");
  const data = await spotifyApi.refreshAccessToken();
  spotifyApi.setAccessToken(data.body["access_token"]);
  if (!silent) console.log("--- Authentication successful ---");
}

async function getPlaylistName(playlistId) {
  const res = await spotifyApi.getPlaylist(playlistId);
  return res?.body?.name || playlistId;
}

/**
 * Wrap a Spotify API call with automatic token refresh on 401.
 */
async function withRetry(fn) {
  try {
    return await fn();
  } catch (err) {
    if (
      err?.statusCode === 401 ||
      (err?.message && err.message.includes("access token expired"))
    ) {
      await authenticate(true);
      return await fn();
    }
    throw err;
  }
}

module.exports = {
  spotifyApi,
  fetchPaginatedTracks,
  getAllTracks,
  authenticate,
  getPlaylistName,
  withRetry,
};
