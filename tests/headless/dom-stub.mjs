// Minimal DOM for headless suites: procedural canvas textures run at import
// time (document.createElement("canvas")), but nothing is ever read back —
// the 2d context is a no-op recorder. Loaded before every test module via
// three-register.mjs (--import).
function ctx2d() {
  const grad = { addColorStop() {} };
  const state = {
    canvas: {},
    createRadialGradient: () => grad,
    createLinearGradient: () => grad,
  };
  return new Proxy(state, {
    get(t, k) {
      if (k in t) return t[k];
      return () => {};
    },
    set(t, k, v) { t[k] = v; return true; },
  });
}

const canvasProto = {
  width: 16,
  height: 16,
  getContext: () => ctx2d(),
};

globalThis.document = globalThis.document ?? {
  createElement: (tag) => {
    if (tag === "canvas") return { ...canvasProto };
    return {};
  },
};
