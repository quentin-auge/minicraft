// Headless entry hook: resolves `three` to the stub and installs the
// minimal DOM before any test module evaluates. Run with:
//   node --import ./tests/headless/three-register.mjs <test.mjs>
import { register } from "node:module";
import "./dom-stub.mjs";

register(new URL("./three-resolve-hook.mjs", import.meta.url));
