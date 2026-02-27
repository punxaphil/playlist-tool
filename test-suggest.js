#!/usr/bin/env node
require("dotenv").config();
const { authenticate } = require("./src/spotify-client");
const engine = require("./src/suggest-engine");
const history = require("./src/suggest-history");
const yaml = require("js-yaml");
const fs = require("fs");

async function test() {
  const doc = yaml.load(fs.readFileSync(".lists.yml", "utf8"));
  const lists = doc.source_lists;
  console.log(
    "Lists:",
    lists.map((l) => l.name),
  );

  await authenticate(true);
  console.log("Auth OK");

  console.log("Loading tracks...");
  const tracksByList = await engine.loadTracksByList(lists);
  for (const l of lists) {
    console.log(`  ${l.name}: ${(tracksByList[l.id] || []).length} tracks`);
  }

  const existingUris = new Set();
  for (const tracks of Object.values(tracksByList)) {
    for (const t of tracks) if (t?.uri) existingUris.add(t.uri);
  }

  const historyData = history.load();
  console.log("\nGenerating batch of 5 suggestions for Soft + Slow...");
  const selected = lists.filter((l) => l.name === "Soft" || l.name === "Slow");
  const batch = await engine.generateBatch(
    selected,
    tracksByList,
    historyData,
    existingUris,
    5,
  );

  console.log(`\nGot ${batch.length} results:`);
  for (const s of batch) {
    const t = s.track;
    const artist = (t.artists || []).map((a) => a.name).join(", ");
    console.log(
      `  ${artist} - ${t.name} → ${s.listName} (preview: ${t.preview_url ? "yes" : "no"})`,
    );
  }
}
test().catch((e) => console.error(e));
