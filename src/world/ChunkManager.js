import { CHUNK_SIZE, LOAD_RADIUS, SEA_LEVEL, WORLD_HEIGHT } from "../constants.js";
import { Blocks } from "../blocks/BlockTypes.js";
import { hash32, randomFloat } from "../utils/Random.js";
import { Chunk } from "./Chunk.js";
import { TerrainGenerator } from "./TerrainGenerator.js";
import { CaveGenerator } from "./CaveGenerator.js";
import { LightEngine } from "./LightEngine.js";
import { MeshBuilder } from "../rendering/MeshBuilder.js";

export class ChunkManager {
  constructor(scene, saveManager, seed, textureAtlas) {
    this.scene = scene;
    this.saveManager = saveManager;
    this.seed = seed >>> 0;
    this.chunks = new Map();
    this.pending = [];
    this.pendingSet = new Set();
    this.terrain = new TerrainGenerator(this.seed);
    this.caves = new CaveGenerator(this.seed, this.terrain);
    this.lightEngine = new LightEngine();
    this.meshBuilder = new MeshBuilder(scene, this, textureAtlas);
    this.renderDistance = LOAD_RADIUS;
    this.lastPlayerChunkKey = null;
    this.lastQueuedRenderDistance = this.renderDistance;
    this.dirtyQueue = [];
    this.dirtySet = new Set();
    this.workAccumulator = 0;
    this.generatingSet = new Set();
    this.worker = null;
    this.workerFallback = false;
    this.maxInFlight = 4;
    this.waterQueue = [];
    this.waterQueued = new Set();
    this.waterLevels = new Map();
    this.waterTimer = 0;
    this.createWorker();
  }

  update(playerPosition, deltaSeconds = 0) {
    this.waterTimer += deltaSeconds;
    if (this.waterTimer >= 0.2) {
      this.waterTimer = 0;
      this.updateWater(64);
    }
    const playerChunk = this.worldToChunk(playerPosition.x, playerPosition.z);
    const chunkKey = this.key(playerChunk.cx, playerChunk.cz);
    const needsStreamingUpdate = chunkKey !== this.lastPlayerChunkKey || this.lastQueuedRenderDistance !== this.renderDistance;
    if (needsStreamingUpdate) {
      this.queueNearbyChunks(playerChunk.cx, playerChunk.cz);
      this.unloadFarChunks(playerChunk.cx, playerChunk.cz);
      this.lastPlayerChunkKey = chunkKey;
      this.lastQueuedRenderDistance = this.renderDistance;
    }

    this.workAccumulator += deltaSeconds;
    if (this.workAccumulator < 0.05 && (this.pending.length || this.dirtyQueue.length)) {
      return;
    }
    this.workAccumulator = 0;

    if (this.pending.length) {
      this.generatePending(1);
    }

    if (this.dirtyQueue.length) {
      const meshBudget = deltaSeconds > 0.016 ? 1 : 2;
      this.rebuildDirtyMeshes(meshBudget, playerChunk.cx, playerChunk.cz);
    }
  }

  queueNearbyChunks(centerCx, centerCz) {
    for (let radius = 0; radius <= this.renderDistance; radius++) {
      for (let dz = -radius; dz <= radius; dz++) {
        for (let dx = -radius; dx <= radius; dx++) {
          if (Math.max(Math.abs(dx), Math.abs(dz)) !== radius) continue;
          const cx = centerCx + dx;
          const cz = centerCz + dz;
          const key = this.key(cx, cz);
          if (!this.chunks.has(key) && !this.pendingSet.has(key) && !this.generatingSet.has(key)) {
            this.pending.push(key);
            this.pendingSet.add(key);
          }
        }
      }
    }
  }

  generatePending(budget) {
    for (let i = 0; i < budget && this.pending.length; i++) {
      if (this.worker && !this.workerFallback && this.generatingSet.size >= this.maxInFlight) break;
      const key = this.pending.shift();
      if (!key) break;
      this.pendingSet.delete(key);
      if (this.chunks.has(key) || this.generatingSet.has(key)) continue;
      const [cx, cz] = key.split(",").map(Number);
      this.generatingSet.add(key);
      if (this.worker && !this.workerFallback) {
        this.worker.postMessage({ type: "generate", payload: { seed: this.seed, cx, cz, key } });
        continue;
      }

      const chunk = new Chunk(cx, cz);
      this.terrain.generateBase(chunk);
      this.caves.carve(chunk);
      this.finalizeChunkGeneration(chunk, key, cx, cz);
    }
  }

  createWorker() {
    if (typeof window === "undefined" || typeof Worker === "undefined") {
      this.workerFallback = true;
      return;
    }

    try {
      this.worker = new Worker(new URL("./ChunkWorker.js", import.meta.url), { type: "module" });
      this.worker.onmessage = (event) => this.handleWorkerMessage(event.data);
      this.worker.onerror = (error) => {
        console.error("Chunk worker failed", error);
        this.workerFallback = true;
        this.worker.terminate();
        this.worker = null;
        for (const key of this.generatingSet) {
          if (!this.pendingSet.has(key)) {
            this.pending.push(key);
            this.pendingSet.add(key);
          }
        }
        this.generatingSet.clear();
      };
    } catch (error) {
      console.warn("Chunk worker unavailable", error);
      this.workerFallback = true;
    }
  }

  handleWorkerMessage(message) {
    if (!message || message.type !== "chunk-ready") return;

    const { key, cx, cz, blocks } = message;
    if (!key || this.chunks.has(key)) {
      this.generatingSet.delete(key);
      return;
    }

    this.generatingSet.delete(key);

    const chunk = new Chunk(cx, cz);
    chunk.blocks = new Uint8Array(blocks);
    this.finalizeChunkGeneration(chunk, key, cx, cz);
  }

  finalizeChunkGeneration(chunk, key, cx, cz) {
    this.generatingSet.delete(key);
    this.addVegetation(chunk);
    this.applySavedChanges(chunk);
    chunk.hasGenerated = true;
    chunk.dirty = true;
    this.chunks.set(key, chunk);
    this.queueChunkForMeshBuild(chunk);
    this.markNeighborsDirty(cx, cz);
    this.resumeBoundaryWater(cx, cz);
  }

  resumeBoundaryWater(cx, cz) {
    const x0 = cx * CHUNK_SIZE;
    const z0 = cz * CHUNK_SIZE;
    for (const [dx, dz] of [[-1, 0], [1, 0], [0, -1], [0, 1]]) {
      if (!this.chunks.has(this.key(cx + dx, cz + dz))) continue;
      for (let i = 0; i < CHUNK_SIZE; i++) {
        const x = x0 + (dx < 0 ? 0 : dx > 0 ? CHUNK_SIZE - 1 : i);
        const z = z0 + (dz < 0 ? 0 : dz > 0 ? CHUNK_SIZE - 1 : i);
        for (let y = 0; y < WORLD_HEIGHT; y++) {
          const a = this.getBlock(x, y, z);
          const b = this.getBlock(x + dx, y, z + dz);
          if (a === Blocks.WATER && b === Blocks.AIR) this.queueWater(x, y, z);
          if (b === Blocks.WATER && a === Blocks.AIR) this.queueWater(x + dx, y, z + dz);
        }
      }
    }
  }

  // Used for the initial spawn, before the streaming worker can return terrain.
  ensureChunkAt(worldX, worldZ) {
    const { cx, cz } = this.worldToChunk(worldX, worldZ);
    const key = this.key(cx, cz);
    if (this.chunks.has(key)) return;
    const chunk = new Chunk(cx, cz);
    this.terrain.generateBase(chunk);
    this.caves.carve(chunk);
    this.finalizeChunkGeneration(chunk, key, cx, cz);
  }

  requestChunkAt(worldX, worldZ) {
    const { cx, cz } = this.worldToChunk(worldX, worldZ);
    const key = this.key(cx, cz);
    if (this.chunks.has(key) || this.generatingSet.has(key)) return;
    if (this.pendingSet.has(key)) this.pending = this.pending.filter((entry) => entry !== key);
    this.pending.unshift(key);
    this.pendingSet.add(key);
  }

  rebuildDirtyMeshes(budget, centerCx = 0, centerCz = 0) {
    if (!this.dirtyQueue.length) return;
    const dirtyChunks = this.dirtyQueue
      .filter((chunk) => chunk?.dirty && chunk?.hasGenerated)
      .sort((a, b) => this.getMeshBuildPriority(a, centerCx, centerCz) - this.getMeshBuildPriority(b, centerCx, centerCz));

    const selected = dirtyChunks.slice(0, Math.max(1, budget));
    this.dirtyQueue = this.dirtyQueue.filter((chunk) => {
      if (!chunk || !chunk.hasGenerated || !chunk.dirty) {
        if (chunk) {
          this.dirtySet.delete(this.key(chunk.cx, chunk.cz));
        }
        return false;
      }
      if (selected.includes(chunk)) {
        this.dirtySet.delete(this.key(chunk.cx, chunk.cz));
        return false;
      }
      return true;
    });

    for (const chunk of selected) {
      if (!chunk?.dirty || !chunk?.hasGenerated) continue;
      if (chunk.lightDirty) {
        this.lightEngine.compute(chunk);
        chunk.lightDirty = false;
      }
      this.meshBuilder.build(chunk, 0);
    }
  }

  getMeshBuildPriority(chunk, centerCx = 0, centerCz = 0) {
    const distance = Math.max(Math.abs(chunk.cx - centerCx), Math.abs(chunk.cz - centerCz));
    const hasMesh = chunk.mesh ? 0 : 1;
    return distance * 10 + hasMesh;
  }

  unloadFarChunks(centerCx, centerCz) {
    for (const [key, chunk] of this.chunks) {
      const distance = Math.max(Math.abs(chunk.cx - centerCx), Math.abs(chunk.cz - centerCz));
      if (distance > this.renderDistance) {
        chunk.dispose();
        chunk.dirty = false;
        this.dirtySet.delete(key);
        this.chunks.delete(key);
      }
    }
    this.pending = this.pending.filter((key) => {
      const [cx, cz] = key.split(",").map(Number);
      if (Math.max(Math.abs(cx - centerCx), Math.abs(cz - centerCz)) <= this.renderDistance) return true;
      this.pendingSet.delete(key);
      return false;
    });
  }

  addVegetation(chunk) {
    for (let z = 0; z < CHUNK_SIZE; z++) {
      for (let x = 0; x < CHUNK_SIZE; x++) {
        const worldX = chunk.cx * CHUNK_SIZE + x;
        const worldZ = chunk.cz * CHUNK_SIZE + z;
        const topY = this.findSurfaceY(chunk, x, z);
        if (topY <= SEA_LEVEL || topY >= WORLD_HEIGHT - 8) continue;

        const roll = randomFloat(this.seed ^ 0x51a7, worldX, 0, worldZ);
        if (roll > 0.975) {
          this.placeTree(chunk, x, topY + 1, z);
        }
      }
    }
  }

  findSurfaceY(chunk, x, z) {
    for (let y = WORLD_HEIGHT - 2; y > 1; y--) {
      const block = chunk.getBlock(x, y, z);
      if (block === Blocks.GRASS || block === Blocks.SAND || block === Blocks.DIRT || block === Blocks.STONE) {
        return y;
      }
    }
    return 0;
  }

  placeTree(chunk, x, y, z) {
    if (x < 2 || x > CHUNK_SIZE - 3 || z < 2 || z > CHUNK_SIZE - 3) return;
    const height = 4 + (hash32(this.seed ^ 0x777, chunk.cx * CHUNK_SIZE + x, y, chunk.cz * CHUNK_SIZE + z) % 2);
    for (let yy = 0; yy < height; yy++) {
      chunk.setBlock(x, y + yy, z, Blocks.WOOD);
    }
    const leafBase = y + height - 2;
    for (let yy = 0; yy < 4; yy++) {
      const radius = yy === 3 ? 1 : 2;
      for (let dz = -radius; dz <= radius; dz++) {
        for (let dx = -radius; dx <= radius; dx++) {
          if (Math.abs(dx) === radius && Math.abs(dz) === radius && yy > 0) continue;
          const lx = x + dx;
          const ly = leafBase + yy;
          const lz = z + dz;
          if (!chunk.inBounds(lx, ly, lz)) continue;
          if (chunk.getBlock(lx, ly, lz) === Blocks.AIR) chunk.setBlock(lx, ly, lz, Blocks.LEAVES);
        }
      }
    }
  }

  applySavedChanges(chunk) {
    const changes = this.saveManager.getChunkChanges(this.key(chunk.cx, chunk.cz));
    if (!changes) return;
    for (const [index, blockId] of Object.entries(changes)) {
      chunk.blocks[Number(index)] = blockId;
    }
  }

  getBlock(worldX, worldY, worldZ) {
    if (worldY < 0 || worldY >= WORLD_HEIGHT) return Blocks.AIR;
    const { cx, cz, lx, lz } = this.worldToLocal(worldX, worldZ);
    const chunk = this.chunks.get(this.key(cx, cz));
    if (!chunk) return Blocks.AIR;
    return chunk.getBlock(lx, Math.floor(worldY), lz);
  }

  setBlock(worldX, worldY, worldZ, blockId, fromWater = false) {
    if (worldY < 0 || worldY >= WORLD_HEIGHT) return false;
    const { cx, cz, lx, lz } = this.worldToLocal(worldX, worldZ);
    const chunk = this.chunks.get(this.key(cx, cz));
    if (!chunk) return false;
    const y = Math.floor(worldY);
    if (chunk.getBlock(lx, y, lz) === blockId) return false;
    if (!chunk.setBlock(lx, y, lz, blockId)) return false;
    if (!fromWater) this.waterLevels.delete(`${Math.floor(worldX)},${y},${Math.floor(worldZ)}`);
    const localIndex = Chunk.index(lx, y, lz);
    this.saveManager.setBlockChange(this.key(cx, cz), localIndex, blockId);
    this.queueChunkForMeshBuild(chunk);
    if (lx === 0) this.queueChunkForMeshBuild(this.chunks.get(this.key(cx - 1, cz)));
    if (lx === CHUNK_SIZE - 1) this.queueChunkForMeshBuild(this.chunks.get(this.key(cx + 1, cz)));
    if (lz === 0) this.queueChunkForMeshBuild(this.chunks.get(this.key(cx, cz - 1)));
    if (lz === CHUNK_SIZE - 1) this.queueChunkForMeshBuild(this.chunks.get(this.key(cx, cz + 1)));
    if (!fromWater) {
      this.queueWater(worldX, y, worldZ);
      this.queueWater(worldX, y + 1, worldZ);
      this.queueWater(worldX - 1, y, worldZ);
      this.queueWater(worldX + 1, y, worldZ);
      this.queueWater(worldX, y, worldZ - 1);
      this.queueWater(worldX, y, worldZ + 1);
    }
    return true;
  }

  queueWater(x, y, z) {
    x = Math.floor(x);
    y = Math.floor(y);
    z = Math.floor(z);
    if (y < 0 || y >= WORLD_HEIGHT || !this.hasGeneratedChunkAtWorld(x, z) ||
        this.getBlock(x, y, z) !== Blocks.WATER) return;
    const key = `${x},${y},${z}`;
    if (this.waterQueued.has(key)) return;
    this.waterQueued.add(key);
    this.waterQueue.push([x, y, z, key]);
  }

  updateWater(budget) {
    for (let i = 0; i < budget && this.waterQueue.length; i++) {
      const [x, y, z, key] = this.waterQueue.shift();
      this.waterQueued.delete(key);
      if (!this.hasGeneratedChunkAtWorld(x, z) || this.getBlock(x, y, z) !== Blocks.WATER) continue;
      const level = this.waterLevels.get(key) ?? 0;
      // Fill downward first, then spread across the four horizontal faces.
      for (const [nx, ny, nz] of [[x, y - 1, z], [x - 1, y, z], [x + 1, y, z], [x, y, z - 1], [x, y, z + 1]]) {
        const nextLevel = ny < y ? 0 : level + 1;
        if (nextLevel > 7) continue;
        if (ny < 0 || !this.hasGeneratedChunkAtWorld(nx, nz) || this.getBlock(nx, ny, nz) !== Blocks.AIR) continue;
        if (this.setBlock(nx, ny, nz, Blocks.WATER, true)) {
          this.waterLevels.set(`${nx},${ny},${nz}`, nextLevel);
          this.queueWater(nx, ny, nz);
        }
      }
    }
  }

  getSunLight(worldX, worldY, worldZ) {
    if (worldY >= WORLD_HEIGHT) return 15;
    if (worldY < 0) return 0;
    const { cx, cz, lx, lz } = this.worldToLocal(worldX, worldZ);
    const chunk = this.chunks.get(this.key(cx, cz));
    if (!chunk) return 15;
    return chunk.getSunLight(lx, Math.floor(worldY), lz);
  }

  getBlockLight(worldX, worldY, worldZ) {
    if (worldY < 0 || worldY >= WORLD_HEIGHT) return 0;
    const { cx, cz, lx, lz } = this.worldToLocal(worldX, worldZ);
    const chunk = this.chunks.get(this.key(cx, cz));
    if (!chunk) return 0;
    return chunk.getBlockLight(lx, Math.floor(worldY), lz);
  }

  findSpawn() {
    this.ensureChunkAt(0, 0);
    return this.findSurfacePosition(0, 0);
  }

  findSurfacePosition(worldX, worldZ) {
    for (let y = WORLD_HEIGHT - 2; y >= 0; y--) {
      const block = this.getBlock(worldX, y, worldZ);
      if (block !== Blocks.AIR && block !== Blocks.WATER) {
        return new THREE.Vector3(Math.floor(worldX) + 0.5, y + 1.01, Math.floor(worldZ) + 0.5);
      }
    }
    return new THREE.Vector3(Math.floor(worldX) + 0.5, SEA_LEVEL + 20, Math.floor(worldZ) + 0.5);
  }

  hasGeneratedChunkAtWorld(worldX, worldZ) {
    const { cx, cz } = this.worldToChunk(worldX, worldZ);
    return this.chunks.has(this.key(cx, cz));
  }

  raycast(origin, direction, maxDistance = 6) {
    const rayDirection = direction.normalize();
    let x = Math.floor(origin.x);
    let y = Math.floor(origin.y);
    let z = Math.floor(origin.z);
    const stepX = rayDirection.x > 0 ? 1 : -1;
    const stepY = rayDirection.y > 0 ? 1 : -1;
    const stepZ = rayDirection.z > 0 ? 1 : -1;
    const deltaX = rayDirection.x === 0 ? Number.POSITIVE_INFINITY : Math.abs(1 / rayDirection.x);
    const deltaY = rayDirection.y === 0 ? Number.POSITIVE_INFINITY : Math.abs(1 / rayDirection.y);
    const deltaZ = rayDirection.z === 0 ? Number.POSITIVE_INFINITY : Math.abs(1 / rayDirection.z);
    let maxX = rayDirection.x === 0 ? Number.POSITIVE_INFINITY : ((stepX > 0 ? x + 1 : x) - origin.x) / rayDirection.x;
    let maxY = rayDirection.y === 0 ? Number.POSITIVE_INFINITY : ((stepY > 0 ? y + 1 : y) - origin.y) / rayDirection.y;
    let maxZ = rayDirection.z === 0 ? Number.POSITIVE_INFINITY : ((stepZ > 0 ? z + 1 : z) - origin.z) / rayDirection.z;
    let distance = 0;
    let normal = { x: 0, y: 0, z: 0 };

    while (distance <= maxDistance) {
      const block = this.getBlock(x, y, z);
      if (block !== Blocks.AIR && block !== Blocks.WATER) {
        return {
          x,
          y,
          z,
          block,
          normal,
          place: { x: x + normal.x, y: y + normal.y, z: z + normal.z },
        };
      }

      if (maxX < maxY && maxX < maxZ) {
        x += stepX;
        distance = maxX;
        maxX += deltaX;
        normal = { x: -stepX, y: 0, z: 0 };
      } else if (maxY < maxZ) {
        y += stepY;
        distance = maxY;
        maxY += deltaY;
        normal = { x: 0, y: -stepY, z: 0 };
      } else {
        z += stepZ;
        distance = maxZ;
        maxZ += deltaZ;
        normal = { x: 0, y: 0, z: -stepZ };
      }
    }
    return null;
  }

  queueChunkForMeshBuild(chunk) {
    if (!chunk || !chunk.hasGenerated) return;
    chunk.dirty = true;
    const key = this.key(chunk.cx, chunk.cz);
    if (this.dirtySet.has(key)) return;
    this.dirtyQueue.push(chunk);
    this.dirtySet.add(key);
  }

  markNeighborsDirty(cx, cz) {
    for (const [dx, dz] of [[-1, 0], [1, 0], [0, -1], [0, 1]]) {
      this.queueChunkForMeshBuild(this.chunks.get(this.key(cx + dx, cz + dz)));
    }
  }

  worldToChunk(x, z) {
    return {
      cx: Math.floor(x / CHUNK_SIZE),
      cz: Math.floor(z / CHUNK_SIZE),
    };
  }

  worldToLocal(x, z) {
    const cx = Math.floor(x / CHUNK_SIZE);
    const cz = Math.floor(z / CHUNK_SIZE);
    return {
      cx,
      cz,
      lx: ((Math.floor(x) % CHUNK_SIZE) + CHUNK_SIZE) % CHUNK_SIZE,
      lz: ((Math.floor(z) % CHUNK_SIZE) + CHUNK_SIZE) % CHUNK_SIZE,
    };
  }

  key(cx, cz) {
    return `${cx},${cz}`;
  }
}
