export class Controls {
  constructor(canvas) {
    this.canvas = canvas;
    this.keys = new Set();
    this.yaw = 0;
    this.pitch = 0;
    this.pointerLocked = false;
    this.inputEnabled = true;

    document.addEventListener("pointerlockchange", () => {
      this.pointerLocked = document.pointerLockElement === canvas;
    });

    document.addEventListener("mousemove", (event) => {
      if (!this.pointerLocked || !this.inputEnabled) return;
      const sensitivity = 0.0024;
      this.yaw += event.movementX * sensitivity;
      this.pitch += event.movementY * sensitivity;
      const limit = Math.PI / 2 - 0.01;
      this.pitch = Math.max(-limit, Math.min(limit, this.pitch));
    });

    document.addEventListener("keydown", (event) => {
      if (!this.inputEnabled) return;
      this.keys.add(event.code);
      if (["Space", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"].includes(event.code)) {
        event.preventDefault();
      }
    });

    document.addEventListener("keyup", (event) => {
      this.keys.delete(event.code);
    });
    document.addEventListener("pointerlockchange", () => {
      if (!this.pointerLocked) this.keys.clear();
    });
    window.addEventListener("blur", () => this.keys.clear());
  }

  isDown(code) {
    return this.inputEnabled && this.keys.has(code);
  }

  getMoveVector() {
    let forward = 0;
    let right = 0;
    if (this.isDown("KeyW")) forward += 1;
    if (this.isDown("KeyS")) forward -= 1;
    if (this.isDown("KeyD")) right += 1;
    if (this.isDown("KeyA")) right -= 1;
    return { forward, right };
  }
}
