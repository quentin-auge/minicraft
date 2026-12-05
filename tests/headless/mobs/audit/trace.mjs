// Per-mob state trace for one audit scene:
//   node --experimental-detect-module tests/headless/mobs/audit/trace.mjs
//     --scene maze --mob 9 --from 9 --to 12 [--every 6] [--seed 1]
// Prints the mob's mode, pose, commit, lane and clocks every N ticks inside
// the time window (seconds), so a stuck / pacing / stutter episode reported
// by run.mjs can be read tick by tick.
import { SCENES, villageScene } from "./scenes.mjs";
import { createAudit, auditTick } from "./harness.mjs";
import { clearEntryClaims } from "../../../../src/mobs/entry.js";
import { mobMode } from "../../../../src/mobs/modes.js";

const args = process.argv.slice(2);
const opt = (k, d) => { const i = args.indexOf(`--${k}`); return i >= 0 ? args[i + 1] : d; };
const name = opt("scene", "maze");
const k = +opt("mob", 0);
const from = +opt("from", 0), to = +opt("to", 5);
const every = +opt("every", 6);
const seed = +opt("seed", 1);
const scene = name === "village" ? await villageScene() : SCENES.find((s) => s.name === name);
clearEntryClaims();
const built = scene.build(seed);
const audit = createAudit(name, built.mobs);
const f = (v) => (v == null ? "-" : (+v).toFixed(2));
const ticks = Math.round(to / audit.dt);
for (let i = 0; i < ticks; i++) {
  built.beforeTick?.(i, audit);
  auditTick(audit);
  const t = (i + 1) * audit.dt;
  if (t < from || i % every) continue;
  const m = built.mobs[k];
  const r = m.roam;
  console.log([
    `t=${t.toFixed(2)}`, mobMode(m).padEnd(8),
    `p=(${f(m.pos.x)},${f(m.pos.y)},${f(m.pos.z)})`, `yaw=${f(m.yaw)}`, `yT=${f(m.yawTarget)}`,
    `tgt=${m.target ? `(${f(m.target.x)},${f(m.target.z)})` : "-"}`,
    `roam=${r ? `${r.mode ?? "?"}${r.entry ? "/entry" : ""}${r.step ? "/step" : ""}${r.smooth ? "/smooth" : ""}${r.nav ? "/nav" : ""} h=${f(r.heading)} t=${f(r.t)}/${f(r.span)}` : "-"}`,
    `lane=${m.lane ? `${f(m.lane.axis)}${m.followLine?.touch ? "/touch" : ""}` : "-"}`,
    `stuck=${f(m.stuckT)} sv=${f(m.servoStall)} wT=${f(m.wanderT)}`,
    m.nav ? `nav i=${m.nav.index}/${m.nav.path.length} still=${f(m.nav.stillT)} rp=${m.nav.replans}` : "",
    m._plan ? `plan=${f(m._plan.heading)}/${m._plan.slow}` : "",
    m._turnAway > 0 ? `away=${f(m._turnAway)}` : "", m._detour ? "detour" : "", m._peerHold ? "HOLD" : "",
    m.passage ? `pass=${m.passage.kind}` : "", m.liquid ? `liq=${m.liquid.phase}` : "",
  ].filter(Boolean).join(" "));
}
