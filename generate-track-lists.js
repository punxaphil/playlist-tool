#!/usr/bin/env node
require("dotenv").config();
const fs = require("fs");
const path = require("path");
const yaml = require("js-yaml");
const { authenticate, getAllTracks } = require("./src/spotify-client");

async function main() {
  const listsFile = path.join(__dirname, ".lists.yml");
  const doc = yaml.load(fs.readFileSync(listsFile, "utf8"));

  const allLists = [...(doc.source_lists || []), ...(doc.combo_lists || [])];

  console.log(`Found ${allLists.length} playlists to process.`);

  await authenticate();

  const outDir = path.join(__dirname, "generated");
  if (!fs.existsSync(outDir)) fs.mkdirSync(outDir);

  for (const list of allLists) {
    const { name, id } = list;
    console.log(`\nFetching tracks for "${name}" (${id})...`);
    try {
      const tracks = await getAllTracks(id, true);
      const lines = tracks.map((t) => {
        const artists = (t.artists || []).map((a) => a.name).join(", ");
        return `${artists} - ${t.name}`;
      });
      const filename = `${name} - ${id}.txt`;
      const filepath = path.join(outDir, filename);
      fs.writeFileSync(filepath, lines.join("\n") + "\n", "utf8");
      console.log(`  Wrote ${lines.length} tracks to ${filename}`);
    } catch (err) {
      console.error(`  Failed to fetch "${name}": ${err.message || err}`);
    }
  }

  console.log("\nDone.");
}

main().catch((err) => {
  console.error("Fatal error:", err.message || err);
  process.exitCode = 1;
});
