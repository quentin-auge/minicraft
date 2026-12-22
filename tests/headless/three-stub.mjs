// Minimal `three` stand-in for headless suites (three-free logic only).
// Real Vector3 math (pick math, camera compat); everything else is an inert
// placeholder that constructs, clones, and accepts property writes. Never
// renders anything.
export class Vector3 {
  constructor(x = 0, y = 0, z = 0) { this.x = x; this.y = y; this.z = z; }
  set(x, y, z) { this.x = x; this.y = y; this.z = z; return this; }
  setScalar(s) { this.x = s; this.y = s; this.z = s; return this; }
  copy(v) { this.x = v.x; this.y = v.y; this.z = v.z; return this; }
  clone() { return new Vector3(this.x, this.y, this.z); }
  add(v) { this.x += v.x; this.y += v.y; this.z += v.z; return this; }
  sub(v) { this.x -= v.x; this.y -= v.y; this.z -= v.z; return this; }
  multiplyScalar(s) { this.x *= s; this.y *= s; this.z *= s; return this; }
  length() { return Math.hypot(this.x, this.y, this.z); }
  normalize() { const l = this.length() || 1; return this.multiplyScalar(1 / l); }
  negate() { this.x = -this.x; this.y = -this.y; this.z = -this.z; return this; }
  angleTo(v) {
    const a = this.length() || 1, b = (v.length ? v.length() : Math.hypot(v.x, v.y, v.z)) || 1;
    const d = (this.x * v.x + this.y * v.y + this.z * v.z) / (a * b);
    return Math.acos(Math.max(-1, Math.min(1, d)));
  }
}

export class Euler {
  constructor(x = 0, y = 0, z = 0, order = "XYZ") { this.x = x; this.y = y; this.z = z; this.order = order; }
  set(x, y, z, order = "XYZ") { this.x = x; this.y = y; this.z = z; this.order = order; return this; }
  copy(e) { return this.set(e.x, e.y, e.z, e.order); }
  clone() { return new Euler(this.x, this.y, this.z, this.order); }
}

export class Quaternion {
  constructor(x = 0, y = 0, z = 0, w = 1) { this.x = x; this.y = y; this.z = z; this.w = w; }
  set(x, y, z, w) { this.x = x; this.y = y; this.z = z; this.w = w; return this; }
  copy(q) { return this.set(q.x, q.y, q.z, q.w); }
  clone() { return new Quaternion(this.x, this.y, this.z, this.w); }
}

export class Color {
  constructor(v = 0xffffff) { this.r = 1; this.g = 1; this.b = 1; if (v !== undefined) this.set(v); }
  set(v) {
    if (typeof v === "number") { this.r = ((v >> 16) & 255) / 255; this.g = ((v >> 8) & 255) / 255; this.b = (v & 255) / 255; }
    return this;
  }
  setHex(v) { return this.set(v); }
  setRGB(r, g, b) { this.r = r; this.g = g; this.b = b; return this; }
  copy(c) { this.r = c.r; this.g = c.g; this.b = c.b; return this; }
  clone() { const c = new Color(); return c.copy(this); }
  lerp(c, t) { this.r += (c.r - this.r) * t; this.g += (c.g - this.g) * t; this.b += (c.b - this.b) * t; return this; }
}

// Inert placeholder: constructs from anything, clones, swallows method
// calls and property writes. Enough for module evaluation and for logic
// paths that never draw.
function dummy(...args) {
  if (args.length === 1 && typeof args[0] === "object" && args[0] !== null) Object.assign(this, args[0]);
}
dummy.prototype.clone = function () { const c = Object.create(Object.getPrototypeOf(this)); return Object.assign(c, this); };
dummy.prototype.add = function () { return this; };
dummy.prototype.remove = function () { return this; };
dummy.prototype.dispose = function () {};
dummy.prototype.setUsage = function () { return this; };
dummy.prototype.updateMatrixWorld = function () {};
dummy.prototype.updateMatrix = function () {};
dummy.prototype.setFromMatrixColumn = function () { return this; };
dummy.prototype.setAttribute = function () { return this; };
dummy.prototype.setIndex = function () { return this; };
dummy.prototype.getAttribute = function () { return { array: new Float32Array(0), count: 0 }; };
dummy.prototype.computeVertexNormals = function () {};
dummy.prototype.computeBoundingSphere = function () {};

class DummyGeometry extends dummy {
  constructor() { super(); this.attributes = {}; }
  setAttribute(name, attr) { this.attributes[name] = attr; return this; }
  getAttribute(name) { return this.attributes[name]; }
  setDrawRange() {}
}
class DummyMaterial extends dummy {
  constructor(...args) {
    super(...args);
    // Like three: numeric color/emissive options become Color objects.
    if (typeof this.color === "number") this.color = new Color(this.color);
    if (typeof this.emissive === "number") this.emissive = new Color(this.emissive);
  }
  // Like three: clone deep-copies color/emissive so per-mob material
  // clones (enderman coat paint) stay independent in the stub too.
  clone() {
    const c = Object.create(Object.getPrototypeOf(this));
    Object.assign(c, this);
    if (this.color?.clone) c.color = this.color.clone();
    if (this.emissive?.clone) c.emissive = this.emissive.clone();
    return c;
  }
}
class DummyObject extends dummy {
  constructor() {
    super();
    this.userData = {};
    this.position = new Vector3();
    this.rotation = new Euler();
    this.scale = new Vector3(1, 1, 1);
  }
}
class DummyLight extends dummy {}
class DummyMesh extends dummy {
  constructor(...args) {
    super(...args);
    this.userData = {};
    this.position = new Vector3();
    this.rotation = new Euler();
    this.scale = new Vector3(1, 1, 1);
  }
}
class DummyPoints extends dummy {
  constructor(geo, mat) { super(); this.geometry = geo; this.material = mat; }
}
class DummySprite extends dummy {}

export const Scene = DummyObject;
export const Group = DummyObject;
export const Object3D = DummyObject;
export const Mesh = DummyMesh;
export const Points = DummyPoints;
export const Sprite = DummySprite;
export const Line = DummyObject;
export const LineSegments = DummyObject;
export const LineLoop = DummyObject;
export const PointLight = DummyLight;
export const DirectionalLight = DummyLight;
export const AmbientLight = DummyLight;
export const HemisphereLight = DummyLight;
export const Fog = dummy;
// Real box attributes (24 verts, per-face normals, indexed) so merged-
// geometry builders (farm.js mergedBoxes) run headless exactly as live.
class StubBoxGeometry extends DummyGeometry {
  constructor(w = 1, h = 1, d = 1) {
    super();
    const FACES = [
      [[1, 0, 0], [[1, -1, -1], [1, -1, 1], [1, 1, 1], [1, 1, -1]]],
      [[-1, 0, 0], [[-1, -1, 1], [-1, -1, -1], [-1, 1, -1], [-1, 1, 1]]],
      [[0, 1, 0], [[-1, 1, -1], [1, 1, -1], [1, 1, 1], [-1, 1, 1]]],
      [[0, -1, 0], [[-1, -1, 1], [1, -1, 1], [1, -1, -1], [-1, -1, -1]]],
      [[0, 0, 1], [[-1, -1, 1], [1, -1, 1], [1, 1, 1], [-1, 1, 1]]],
      [[0, 0, -1], [[1, -1, -1], [-1, -1, -1], [-1, 1, -1], [1, 1, -1]]],
    ];
    const positions = [], normals = [], indices = [];
    const mkAttr = (arr) => ({
      array: new Float32Array(arr), count: arr.length / 3, itemSize: 3,
      getX: (i) => arr[i * 3], getY: (i) => arr[i * 3 + 1], getZ: (i) => arr[i * 3 + 2],
    });
    FACES.forEach(([n, quad], f) => {
      for (const [x, y, z] of quad) {
        positions.push((x * w) / 2, (y * h) / 2, (z * d) / 2);
        normals.push(...n);
      }
      const b = f * 4;
      indices.push(b, b + 1, b + 2, b, b + 2, b + 3);
    });
    this.attributes.position = mkAttr(positions);
    this.attributes.normal = mkAttr(normals);
    this.index = { array: new Uint16Array(indices) };
  }
  translate(x, y, z) {
    const a = this.attributes.position.array;
    for (let i = 0; i < a.length; i += 3) { a[i] += x; a[i + 1] += y; a[i + 2] += z; }
    return this;
  }
}
export const BoxGeometry = StubBoxGeometry;
export const PlaneGeometry = DummyGeometry;
export class Shape {
  moveTo() {}
  lineTo() {}
  closePath() {}
}
export const ShapeGeometry = DummyGeometry;
export const SphereGeometry = DummyGeometry;
export const BufferGeometry = DummyGeometry;
export const InstancedMesh = class extends DummyMesh {
  constructor(geo, mat, n) { super(); this.geometry = geo; this.material = mat; this.count = n; this.instanceMatrix = { array: new Float32Array(n * 16), needsUpdate: false, setUsage() {} }; this.frustumCulled = true; }
  setMatrixAt() {}
  getMatrixAt() {}
};
export const MeshBasicMaterial = DummyMaterial;
export const MeshLambertMaterial = DummyMaterial;
export const MeshStandardMaterial = DummyMaterial;
export const PointsMaterial = DummyMaterial;
export const SpriteMaterial = DummyMaterial;
export const ShaderMaterial = DummyMaterial;
class DummyBufferAttribute extends dummy {
  constructor(array, itemSize) { super(); this.array = array; this.itemSize = itemSize; this.needsUpdate = false; }
}
export const BufferAttribute = DummyBufferAttribute;
export const Float32BufferAttribute = DummyBufferAttribute;
export const Matrix4 = dummy;
export class Raycaster {
  constructor() { this.camera = null; }
  set() {}
  setFromCamera() {}
  intersectObject() { return []; }
  intersectObjects() { return []; }
}
export const CanvasTexture = dummy;
export const Sphere = dummy;

export const NormalBlending = 1;
export const AdditiveBlending = 2;
export const FrontSide = 0;
export const BackSide = 1;
export const DoubleSide = 2;
export const SRGBColorSpace = "srgb";
export const NearestFilter = 1;
export const LinearMipmapLinearFilter = 2;
export const RepeatWrapping = 3;
export const ClampToEdgeWrapping = 4;
