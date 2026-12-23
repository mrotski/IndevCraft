import test from "node:test";
import assert from "node:assert/strict";
import "../vendor/three.min.js";
import { Chunk } from "../src/world/Chunk.js";
import { ChunkManager } from "../src/world/ChunkManager.js";
import { TerrainGenerator } from "../src/world/TerrainGenerator.js";
import { CaveGenerator } from "../src/world/CaveGenerator.js";
import { Blocks } from "../src/blocks/BlockTypes.js";
import { Player } from "../src/player/Player.js";

const saves = () => ({
  getChunkChanges: () => null,
  setBlockChange: () => {},
});

function makeManager(seed = 123) {
  return new ChunkManager(new THREE.Scene(), saves(), seed, {
    texture: new THREE.Texture(),
    getUV: () => ({ u0: 0, v0: 0, u1: 1, v1: 1 }),
  });
}

test("worker terrain matches the synchronous generator", async () => {
  let response;
  globalThis.self = { postMessage: (message) => { response = message; } };
  await import("../src/world/ChunkWorker.js");
  self.onmessage({ data: { type: "generate", payload: { seed: 123, cx: -2, cz: 3, key: "-2,3" } } });
  const chunk = new Chunk(-2, 3);
  const terrain = new TerrainGenerator(123);
  terrain.generateBase(chunk);
  new CaveGenerator(123, terrain).carve(chunk);
  assert.deepEqual(new Uint8Array(response.blocks), chunk.blocks);
  delete globalThis.self;
});

test("spawn exists immediately and negative coordinates map correctly", () => {
  const manager = makeManager();
  const spawn = manager.findSpawn();
  assert.ok(manager.hasGeneratedChunkAtWorld(spawn.x, spawn.z));
  assert.equal(manager.getBlock(spawn.x, Math.floor(spawn.y) - 1, spawn.z) === Blocks.AIR, false);
  assert.deepEqual(manager.worldToLocal(-1, -17), { cx: -1, cz: -2, lx: 15, lz: 15 });
  assert.equal(manager.setBlock(0, -1, 0, Blocks.STONE), false);
});

test("transparent boundaries and raycasts select the expected faces", () => {
  const manager = makeManager();
  manager.ensureChunkAt(0, 0);
  manager.setBlock(2, 95, 2, Blocks.GLASS);
  manager.setBlock(3, 95, 2, Blocks.GLASS);
  const chunk = manager.chunks.get("0,0");
  assert.equal(manager.meshBuilder.shouldRenderFace(chunk, 2, 95, 2, { offset: [1, 0, 0] }), false);
  const hit = manager.raycast(new THREE.Vector3(2.5, 95.5, 4.5), new THREE.Vector3(0, 0, -1), 8);
  assert.deepEqual(hit.place, { x: 2, y: 95, z: 3 });
});

test("player cannot move into an ungenerated chunk", () => {
  const manager = makeManager();
  manager.ensureChunkAt(0, 0);
  const player = new Player(new THREE.PerspectiveCamera(), null, manager, { pitch: 0, yaw: 0 }, new THREE.Vector3(15.5, 95, 5));
  assert.equal(player.canOccupy(new THREE.Vector3(16, 95, 5)), false);
});

test("meshes are rebuilt and disposed without disposing shared materials", () => {
  const manager = makeManager();
  manager.ensureChunkAt(0, 0);
  manager.rebuildDirtyMeshes(1);
  const chunk = manager.chunks.get("0,0");
  assert.ok(chunk.meshes.length > 0);
  const material = chunk.mesh.material;
  let disposed = false;
  material.addEventListener("dispose", () => { disposed = true; });
  manager.setBlock(1, 95, 1, Blocks.STONE);
  manager.rebuildDirtyMeshes(1);
  assert.equal(chunk.dirty, false);
  chunk.dispose();
  assert.equal(disposed, false);
  assert.equal(manager.scene.children.length, 0);
});

test("block changes persist across chunk regeneration", () => {
  const changes = {};
  const manager = makeManager();
  manager.saveManager = {
    getChunkChanges: (key) => changes[key],
    setBlockChange: (key, index, block) => {
      changes[key] ??= {};
      changes[key][index] = block;
    },
  };
  manager.ensureChunkAt(0, 0);
  manager.setBlock(2, 95, 2, Blocks.PLANKS);
  manager.chunks.get("0,0").dispose();
  manager.chunks.delete("0,0");
  manager.ensureChunkAt(0, 0);
  assert.equal(manager.getBlock(2, 95, 2), Blocks.PLANKS);
});

test("new saves have a usable hotbar and named worlds retain edits", async () => {
  const values = new Map();
  globalThis.localStorage = {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, String(value)),
    key: (index) => [...values.keys()][index] ?? null,
    get length() { return values.size; },
  };
  const { SaveManager } = await import("../src/storage/SaveManager.js");
  const manager = new SaveManager();
  manager.create(123);
  assert.ok(manager.getHotbar().every((block) => block > 0));
  manager.setBlockChange("0,0", 10, Blocks.PLANKS);
  assert.equal(manager.hasPendingChanges, true);
  assert.equal(manager.saveNamed("Test world"), "Test world");
  assert.equal(manager.hasPendingChanges, false);
  const loaded = new SaveManager();
  assert.equal(loaded.getChunkChanges("0,0")[10], Blocks.PLANKS);
  delete globalThis.localStorage;
});

test("water flows into opened blocks and crosses loaded chunk boundaries", () => {
  const manager = makeManager();
  manager.ensureChunkAt(0, 0);
  manager.ensureChunkAt(16, 0);
  manager.setBlock(15, 95, 4, Blocks.WATER);
  manager.setBlock(16, 95, 4, Blocks.STONE);
  manager.setBlock(16, 95, 4, Blocks.AIR);
  for (let i = 0; i < 20; i++) manager.updateWater(64);
  assert.equal(manager.getBlock(16, 95, 4), Blocks.WATER);
  assert.equal(manager.getBlock(15, 94, 4), Blocks.WATER);
});
