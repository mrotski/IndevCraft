import { TerrainGenerator } from "./TerrainGenerator.js";
import { CaveGenerator } from "./CaveGenerator.js";
import { Chunk } from "./Chunk.js";

let currentSeed;
let terrain;
let caves;

self.onmessage = (event) => {
  const { type, payload } = event.data || {};
  if (type !== "generate") return;
  const { seed, cx, cz, key } = payload;
  if (currentSeed !== seed) {
    currentSeed = seed;
    terrain = new TerrainGenerator(seed);
    caves = new CaveGenerator(seed, terrain);
  }
  const chunk = new Chunk(cx, cz);
  terrain.generateBase(chunk);
  caves.carve(chunk);
  self.postMessage({ type: "chunk-ready", key, cx, cz, blocks: chunk.blocks.buffer }, [chunk.blocks.buffer]);
};
