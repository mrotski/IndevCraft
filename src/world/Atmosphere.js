const CYCLE_LENGTH_MS = 14 * 60 * 1000;

export class Atmosphere {
  constructor(scene, sunLight) {
    this.scene = scene;
    this.sunLight = sunLight;
    this.fogEnabled = true;

    this.daySky = new THREE.Color(0x77b9ea);
    this.nightSky = new THREE.Color(0x09111f);
    this.dayFog = new THREE.Color(0xb9dcf6);
    this.nightFog = new THREE.Color(0x0b1324);
    const celestialLoader = new THREE.TextureLoader();

    this.sunSprite = new THREE.Sprite(new THREE.SpriteMaterial({
      map: loadCelestialTexture(celestialLoader, new URL("../sun.png", import.meta.url).href),
      transparent: true,
      depthWrite: false,
    }));
    this.sunSprite.scale.set(18, 18, 1);
    this.scene.add(this.sunSprite);

    this.moonSprite = new THREE.Sprite(new THREE.SpriteMaterial({
      map: loadCelestialTexture(celestialLoader, new URL("../moon.png", import.meta.url).href),
      transparent: true,
      depthWrite: false,
    }));
    this.moonSprite.scale.set(14, 14, 1);
    this.scene.add(this.moonSprite);
  }

  setFogEnabled(enabled) {
    this.fogEnabled = !!enabled;
    if (!this.fogEnabled) {
      this.scene.fog = null;
    }
  }

  update(playerPosition, worldTimeMs, deltaSeconds) {
    const cycleMs = ((worldTimeMs % CYCLE_LENGTH_MS) + CYCLE_LENGTH_MS) % CYCLE_LENGTH_MS;
    const phase = cycleMs / CYCLE_LENGTH_MS;
    const sunAngle = phase * Math.PI * 2 - Math.PI / 2;
    const sunFactor = Math.max(0, Math.sin(sunAngle));
    const moonFactor = Math.max(0, Math.sin(sunAngle + Math.PI));
    const daylight = smoothstep(0.03, 0.88, sunFactor);
    const nightBlend = smoothstep(0.08, 0.78, moonFactor);
    const skyColor = this.nightSky.clone().lerp(this.daySky, daylight);
    skyColor.lerp(new THREE.Color(0x142438), nightBlend * 0.35);
    this.scene.background.copy(skyColor);

    if (this.fogEnabled) {
      if (!this.scene.fog) {
        this.scene.fog = new THREE.Fog(skyColor.getHex(), 28, 74);
      }
      const fogColor = this.nightFog.clone().lerp(this.dayFog, daylight);
      fogColor.lerp(new THREE.Color(0x203044), nightBlend * 0.45);
      this.scene.fog.color.copy(fogColor);
      this.scene.fog.near = lerp(20, 34, daylight);
      this.scene.fog.far = lerp(54, 88, daylight);
    }

    this.sunLight.intensity = lerp(0.12, 0.95, daylight);
    if (this.sunLight.color) {
      this.sunLight.color.set(0xfff6df).lerp(new THREE.Color(0x99b6ff), 1 - daylight);
    }
    if (this.sunLight.groundColor) {
      this.sunLight.groundColor.set(0x4a3d2c).lerp(new THREE.Color(0x111a2b), 1 - daylight);
    }

    const radius = 132;
    const heightScale = 88;
    const sunOffset = new THREE.Vector3(
      Math.cos(sunAngle) * radius,
      Math.sin(sunAngle) * heightScale + 18,
      Math.sin(sunAngle * 0.45) * 18,
    );
    const moonOffset = new THREE.Vector3(
      Math.cos(sunAngle + Math.PI) * radius,
      Math.sin(sunAngle + Math.PI) * heightScale + 16,
      Math.sin((sunAngle + Math.PI) * 0.45) * 18,
    );

    this.sunSprite.visible = sunFactor > 0.02;
    this.moonSprite.visible = moonFactor > 0.02;
    this.sunSprite.material.opacity = 0.25 + 0.75 * sunFactor;
    this.moonSprite.material.opacity = 0.25 + 0.75 * moonFactor;
    this.sunSprite.position.copy(playerPosition).add(sunOffset);
    this.moonSprite.position.copy(playerPosition).add(moonOffset);
    return daylight;
  }
}

function lerp(a, b, t) {
  return a + (b - a) * t;
}

function loadCelestialTexture(loader, src) {
  const texture = loader.load(src);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.magFilter = THREE.LinearFilter;
  texture.minFilter = THREE.LinearFilter;
  texture.generateMipmaps = false;
  return texture;
}

function smoothstep(edge0, edge1, x) {
  const t = Math.max(0, Math.min(1, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}
