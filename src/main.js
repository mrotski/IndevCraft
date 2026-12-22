import { Blocks, isSolid } from "./blocks/BlockTypes.js";
import { CHUNK_SIZE, WORLD_HEIGHT } from "./constants.js";
import { SaveManager } from "./storage/SaveManager.js";
import { SettingsManager } from "./storage/SettingsManager.js";
import { BlockParticles } from "./rendering/BlockParticles.js";
import { loadTextureAtlas } from "./rendering/TextureAtlas.js";
import { ChunkManager } from "./world/ChunkManager.js";
import { Atmosphere } from "./world/Atmosphere.js";
import { Controls } from "./player/Controls.js";
import { Player } from "./player/Player.js";
import { Chat } from "./ui/Chat.js";
import { HUD } from "./ui/HUD.js";
import { CreativeInventory } from "./ui/CreativeInventory.js";
import { PauseMenu } from "./ui/PauseMenu.js";
import { MusicPlayer } from "./audio/MusicPlayer.js";

let pendingTeleport = null;

export async function startGame() {
  const canvas = document.getElementById("gameCanvas");
  const loading = document.getElementById("loading");

  if (!window.THREE) {
    loading.innerHTML = "<strong>Three.js failed to load.</strong><span>Check your network connection and reload.</span>";
    throw new Error("Three.js unavailable");
  }

  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.5));
  renderer.setSize(window.innerWidth, window.innerHeight);
  renderer.outputColorSpace = THREE.SRGBColorSpace;

  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x6faddb);

  const camera = new THREE.PerspectiveCamera(75, window.innerWidth / window.innerHeight, 0.1, 1000);
  camera.position.set(0, 64, 0);

  const skyLight = new THREE.HemisphereLight(0xffffff, 0x443322, 0.9);
  scene.add(skyLight);

  const saveManager = new SaveManager();
  if (!saveManager.data) {
    const seed = Math.floor(Math.random() * 0xffffffff);
    saveManager.create(seed);
  }

  const settingsManager = new SettingsManager();
  const hotbarItems = saveManager.getHotbar();

  const textureAtlas = await loadTextureAtlas();
  const chunkManager = new ChunkManager(scene, saveManager, saveManager.seed, textureAtlas);
  chunkManager.renderDistance = settingsManager.getRenderDistanceRadius();
  const savedPlayer = saveManager.getPlayer();
  const validSavedCoordinates = Array.isArray(savedPlayer?.position) &&
    savedPlayer.position.length === 3 && savedPlayer.position.every(Number.isFinite) &&
    savedPlayer.position.every((value) => Math.abs(value) < 1e7);
  const savedChunk = validSavedCoordinates
    ? chunkManager.worldToChunk(savedPlayer.position[0], savedPlayer.position[2])
    : { cx: 0, cz: 0 };
  chunkManager.ensureChunkAt(savedChunk.cx * CHUNK_SIZE, savedChunk.cz * CHUNK_SIZE);
  chunkManager.queueNearbyChunks(savedChunk.cx, savedChunk.cz);
  chunkManager.generatePending(25);
  chunkManager.rebuildDirtyMeshes(25);

  const controls = new Controls(canvas);
  const worldTimeState = {
    value: saveManager.getWorldTime(),
  };
  const hasValidSavedPosition =
    validSavedCoordinates &&
    savedPlayer.position[1] > 2 &&
    savedPlayer.position[1] < WORLD_HEIGHT - 2 &&
    canPlayerOccupy(new THREE.Vector3(...savedPlayer.position), chunkManager);
  if (!hasValidSavedPosition) chunkManager.ensureChunkAt(0, 0);
  const startPosition = hasValidSavedPosition
    ? new THREE.Vector3(...savedPlayer.position)
    : chunkManager.findSpawn();

  if (hasValidSavedPosition && Array.isArray(savedPlayer?.rotation) && savedPlayer.rotation.length === 2 && savedPlayer.rotation.every(Number.isFinite)) {
    controls.pitch = savedPlayer.rotation[0];
    controls.yaw = savedPlayer.rotation[1];
  }

  const player = new Player(camera, canvas, chunkManager, controls, startPosition);
  const atmosphere = new Atmosphere(scene, skyLight);
  atmosphere.setFogEnabled(settingsManager.getFogEnabled());
  atmosphere.update(player.position, worldTimeState.value, 0);

  const musicPlayer = new MusicPlayer();
  musicPlayer.attachUserGestureListeners(document);

  let pauseMenu = null;
  let creativeInventory = null;
  let chat = null;
  let loadingWorld = false;
  const hud = new HUD(saveManager.seed, textureAtlas, hotbarItems, () => pauseMenu?.isOpen() || chat?.isOpen() || creativeInventory?.isOpen());
  const blockParticles = new BlockParticles(scene, textureAtlas, camera);
  const syncHotbar = () => {
    saveManager.setHotbar(hotbarItems);
    hud.setHotbarItems(hotbarItems);
    creativeInventory?.setHotbarItems(hotbarItems);
  };
  const syncInputState = () => {
    controls.inputEnabled = controls.pointerLocked && !(pauseMenu?.isOpen() || chat?.isOpen() || creativeInventory?.isOpen());
  };
  const openInventory = () => {
    if (pauseMenu?.isOpen() || chat?.isOpen()) return;
    creativeInventory?.show();
    syncInputState();
    if (document.pointerLockElement) {
      document.exitPointerLock();
    }
  };
  const closeInventory = () => {
    creativeInventory?.hide();
    syncInputState();
    if (!pauseMenu?.isOpen() && !chat?.isOpen() && !document.pointerLockElement) {
      canvas.requestPointerLock();
    }
  };
  chat = new Chat({
    canOpen: () => !pauseMenu?.isOpen() && !creativeInventory?.isOpen(),
    onCommand(command) {
      return runCommand(command, player, chunkManager, saveWorld, setWorldTime);
    },
    onShow: syncInputState,
    onHide: syncInputState,
  });
  creativeInventory = new CreativeInventory({
    textureAtlas,
    onSelectSlot(index) {
      hud.setSelectedIndex(index);
    },
    onAssignBlock(blockId) {
      const index = hud.getSelectedIndex();
      hotbarItems[index] = blockId;
      syncHotbar();
      saveWorld();
    },
  });
  hud.setSelectionChangeHandler((index) => creativeInventory.setSelectedIndex(index));
  syncHotbar();
  creativeInventory.setSelectedIndex(hud.getSelectedIndex());

  pauseMenu = new PauseMenu({
    saveManager,
    settingsManager,
    onBack() {
      if (!document.pointerLockElement) {
        canvas.requestPointerLock();
      }
    },
    onSave(name) {
      if (!saveWorld()) return null;
      return saveManager.saveNamed(name);
    },
    onLoad(name) {
      if (!saveWorld()) return;
      if (!saveManager.loadNamed(name)) return;
      loadingWorld = true;
      window.location.reload();
    },
    onRenderDistanceChange(preset) {
      const radius = Number.isFinite(Number(preset)) ? Number(preset) : settingsManager.getRenderDistanceRadius();
      chunkManager.renderDistance = radius;
    },
    onFogChange(enabled) {
      atmosphere.setFogEnabled(enabled);
    },
  });

  let lastPointerLocked = document.pointerLockElement === canvas;
  document.addEventListener("pointerlockchange", () => {
    const nowLocked = document.pointerLockElement === canvas;
    if (lastPointerLocked && !nowLocked && !pauseMenu.isOpen() && !chat?.isOpen() && !creativeInventory.isOpen()) {
      pauseMenu.show();
    }
    lastPointerLocked = nowLocked;
    syncInputState();
  });

  canvas.addEventListener("contextmenu", (event) => event.preventDefault());
  canvas.addEventListener("pointerdown", (event) => {
    if (chat?.isOpen() || pauseMenu.isOpen() || creativeInventory.isOpen()) return;
    event.preventDefault();
    if (!controls.pointerLocked) {
      canvas.requestPointerLock();
      return;
    }
    if (event.button !== 0 && event.button !== 2) return;
    const hit = chunkManager.raycast(player.camera.position, player.getViewDirection(), 8);
    if (!hit) return;

    if (event.button === 0) {
      blockParticles.burst(hit.block, hit.x, hit.y, hit.z);
      chunkManager.setBlock(hit.x, hit.y, hit.z, Blocks.AIR);
    } else if (event.button === 2 && hit.place) {
      const { x, y, z } = hit.place;
      const selectedBlock = hud.getSelectedBlock();
      if (selectedBlock == null) return;
      if (!player.intersectsBlock(x, y, z)) {
        chunkManager.setBlock(x, y, z, selectedBlock);
      }
    }
  });

  window.addEventListener("keydown", (event) => {
    if (event.code === "Escape") {
      if (chat?.isOpen()) {
        event.preventDefault();
        chat.hide();
        syncInputState();
        return;
      }
      if (creativeInventory.isOpen()) {
        event.preventDefault();
        closeInventory();
        return;
      }
      if (pauseMenu.isOpen()) {
        event.preventDefault();
        pauseMenu.hide();
        syncInputState();
        return;
      }
      event.preventDefault();
      pauseMenu.show();
      syncInputState();
      return;
    }

    if (event.code === "KeyE" && !pauseMenu.isOpen() && !chat?.isOpen()) {
      event.preventDefault();
      if (creativeInventory.isOpen()) {
        closeInventory();
      } else {
        openInventory();
      }
      return;
    }

    if (pauseMenu.isOpen() || chat.isOpen() || creativeInventory.isOpen()) return;

    if (event.code === "F1") {
      event.preventDefault();
      hud.toggleHidden();
      return;
    }
    if (event.code === "F3") {
      event.preventDefault();
      hud.toggleDebugGui();
      return;
    }
    if (event.code === "KeyF") {
      saveWorld();
      return;
    }
    if (event.code === "KeyR") {
      event.preventDefault();
      chunkManager.ensureChunkAt(0, 0);
      player.position.copy(chunkManager.findSpawn());
      player.velocity.set(0, 0, 0);
      saveWorld();
    }
  });

  function onResize() {
    camera.aspect = window.innerWidth / window.innerHeight;
    camera.updateProjectionMatrix();
    renderer.setSize(window.innerWidth, window.innerHeight);
  }

  window.addEventListener("resize", onResize);
  window.addEventListener("beforeunload", () => {
    if (!loadingWorld) saveWorld();
  });
  syncInputState();

  let lastFrameTime = 0;
  let renderedFrames = 0;
  let lastSaveAttempt = performance.now();

  function animate() {
    requestAnimationFrame(animate);
    const now = performance.now();
    const deltaSeconds = lastFrameTime > 0 ? Math.min((now - lastFrameTime) / 1000, 0.05) : 1 / 60;
    const fps = lastFrameTime > 0 ? Math.round(1000 / (now - lastFrameTime)) : 60;
    lastFrameTime = now;
    if (saveManager.hasPendingChanges && now - lastSaveAttempt >= 30000) {
      lastSaveAttempt = now;
      saveWorld();
    }

    if (pendingTeleport) {
      chunkManager.requestChunkAt(pendingTeleport.worldX, pendingTeleport.worldZ);
      const ready = chunkManager.hasGeneratedChunkAtWorld(pendingTeleport.worldX, pendingTeleport.worldZ);
      if (ready) {
        if (pendingTeleport.useSurface) {
          player.position.copy(chunkManager.findSurfacePosition(pendingTeleport.worldX, pendingTeleport.worldZ));
        } else {
          player.position.set(pendingTeleport.x, pendingTeleport.y, pendingTeleport.z);
        }
        player.velocity.set(0, 0, 0);
        saveWorld();
        pendingTeleport = null;
      }
    }

    if (!pauseMenu.isOpen() && !creativeInventory.isOpen() && !chat.isOpen()) {
      player.update(deltaSeconds);
    }
    blockParticles.update(deltaSeconds);
    chunkManager.update(player.position, deltaSeconds);
    if (!pauseMenu.isOpen()) worldTimeState.value += deltaSeconds * 1000;
    const daylight = atmosphere.update(player.position, worldTimeState.value, deltaSeconds);
    chunkManager.meshBuilder.setDaylight(daylight);
    hud.update(fps, player, chunkManager);
    renderer.render(scene, player.camera);

    renderedFrames++;
    if (renderedFrames >= 2) {
      loading.classList.add("hidden");
    }
  }

  animate();

  function saveWorld() {
    saveManager.setHotbar(hotbarItems);
    saveManager.setPlayer(player.position, new THREE.Vector2(controls.pitch, controls.yaw));
    saveManager.setWorldTime(worldTimeState.value);
    const saved = saveManager.flush();
    if (!saved) chat?.addMessage("World could not be saved. Browser storage may be full or unavailable.");
    return saved;
  }

  function setWorldTime(worldTimeMs) {
    worldTimeState.value = Number.isFinite(worldTimeMs) ? worldTimeMs : 0;
    atmosphere.update(player.position, worldTimeState.value, 0);
  }
}

async function runCommand(command, player, chunkManager, saveWorld, setWorldTime) {
  const parts = command.slice(1).trim().split(/\s+/);
  const name = parts.shift()?.toLowerCase();

  if (name === "tp") {
    const values = parts.map(Number);
    if ((values.length !== 2 && values.length !== 3) ||
        values.some((value) => !Number.isFinite(value) || Math.abs(value) > 1e6)) {
      return "Usage: /tp <x> <y> <z> or /tp <x> <z>";
    }
    const [x, y, z] = values.length === 2 ? [values[0], 0, values[1]] : values;
    if (values.length === 3 && (y < 1 || y > WORLD_HEIGHT - 2)) {
      return `Y must be between 1 and ${WORLD_HEIGHT - 2}.`;
    }
    const useSurface = values.length === 2;
    if (!chunkManager.hasGeneratedChunkAtWorld(x, z)) {
      pendingTeleport = { worldX: x, worldZ: z, x, y, z, useSurface };
      chunkManager.requestChunkAt(x, z);
      return "Preparing destination terrain...";
    }
    pendingTeleport = null;
    if (useSurface) player.position.copy(chunkManager.findSurfacePosition(x, z));
    else player.position.set(x, y, z);
    player.velocity.set(0, 0, 0);
    saveWorld();
    return `Teleported to ${player.position.x.toFixed(1)} ${player.position.y.toFixed(1)} ${player.position.z.toFixed(1)}`;
  }

  if (name === "time") {
    const subcommand = parts.shift()?.toLowerCase();
    if (subcommand !== "set" || parts.length !== 1) {
      return "Usage: /time set day|night|dawn|midnight";
    }

    const preset = parts[0].toLowerCase();
    const cycleLength = 14 * 60 * 1000;
    const timeMap = {
      midnight: 0,
      dawn: cycleLength * 0.25,
      day: cycleLength * 0.5,
      night: cycleLength * 0.75,
    };

    if (!(preset in timeMap)) {
      return "Usage: /time set day|night|dawn|midnight";
    }

    setWorldTime(timeMap[preset]);
    saveWorld();
    return `Set time to ${preset}`;
  }

  if (name === "seed") {
    return `Seed: ${chunkManager.seed}`;
  }

  return `Unknown command: /${name ?? ""}`;
}

function canPlayerOccupy(position, chunkManager) {
  const halfWidth = 0.31;
  const height = 1.82;
  const minX = Math.floor(position.x - halfWidth);
  const maxX = Math.floor(position.x + halfWidth);
  const minY = Math.floor(position.y);
  const maxY = Math.floor(position.y + height);
  const minZ = Math.floor(position.z - halfWidth);
  const maxZ = Math.floor(position.z + halfWidth);

  for (let y = minY; y <= maxY; y++) {
    for (let z = minZ; z <= maxZ; z++) {
      for (let x = minX; x <= maxX; x++) {
        if (isSolid(chunkManager.getBlock(x, y, z))) {
          return false;
        }
      }
    }
  }
  return true;
}
