// Locomotion audit CLI: node --experimental-detect-module tests/headless/mobs/audit/run.mjs
//   [--scene name[,name]] [--seconds 60] [--seeds 1,2] [--dt 0.0166] [--jitter] [--json] [--detail]
// Prints one line per scene (stutter / blocking / collisions / cost), and
// with --detail the mode shares, top transitions, flaps and the worst
// episodes with their positions and modes.
import { SCENES, villageScene } from "./scenes.mjs";
import { runScene } from "./harness.mjs";

const args = process.argv.slice(2);
const opt = (k, d) => {
  const i = args.indexOf(`--${k}`);
  return i >= 0 ? args[i + 1] : d;
};
const flag = (k) => args.includes(`--${k}`);
const seconds = +opt("seconds", 60);
const dt = +opt("dt", 1 / 60);
const seeds = opt("seeds", "1").split(",").map(Number);
const only = opt("scene", null)?.split(",") ?? null;

const scenes = [...SCENES, await villageScene()].filter((s) => !only || only.includes(s.name));
const rows = [];
for (const scene of scenes) {
  for (const seed of seeds) {
    const r = runScene(scene, { seconds, dt, seed, jitter: flag("jitter") });
    rows.push(r);
    if (flag("json")) continue;
    const p = r.perMobMin;
    console.log(
      `${(r.name + "#" + seed).padEnd(22)} mobs=${String(r.mobs).padStart(2)} ` +
      `hic=${p.hiccups} wob=${p.wobbles} flip=${p.flips} snap=${p.snaps} flap=${p.flaps} | ` +
      `stuck=${r.stuck.count}(long ${r.stuck.long}, max ${r.stuck.maxS}s) pace=${r.pace.count} spin=${r.spin.count} | ` +
      `wall=${r.wallTicks} core=${r.peer.coreTicks}/${r.peer.coreMax}${r.peer.coreMax !== r.peer.solidCoreMax ? `(solid ${r.peer.solidCoreMax})` : ""} part=${r.peer.partTicks}/${r.peer.partMax} over=${r.overlap.s}s/${r.overlap.n}(avoidable ${r.overlap.avoidable}) pile=${r.crowd.pileMax} nn=${r.crowd.nnMean} | ${r.cost.usPerMobTick}us/mob ${r.cost.frameMaxMs}ms` +
      (r.extra ? ` | ${JSON.stringify(r.extra)}` : ""),
    );
    if (flag("detail")) {
      console.log("   modes  ", JSON.stringify(r.modeShare));
      console.log("   trans  ", JSON.stringify(r.topTrans));
      console.log("   flaps  ", JSON.stringify(r.topFlaps));
      console.log("   bymode ", JSON.stringify(r.byMode));
      for (const e of r.stuckEps) console.log("   stuck  ", JSON.stringify(e));
      for (const e of r.paceEps) console.log("   pace   ", JSON.stringify(e));
      for (const e of r.spinEps) console.log("   spin   ", JSON.stringify(e));
      for (const e of r.events) console.log("   event  ", JSON.stringify(e));
      if (r.onewide) {
        const { worst, lostEps, ...ow } = r.onewide;
        console.log("   1-wide ", JSON.stringify(ow));
        for (const e of lostEps) console.log("   offrail", JSON.stringify(e));
        for (const w of worst) console.log("   meeting", JSON.stringify(w));
      }
    }
  }
}
if (flag("json")) console.log(JSON.stringify(rows, null, 1));
