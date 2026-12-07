// The one displacement-mode label of a mob (three-free): which locomotion
// rule owns its movement right now, strongest owner first. Read-only: the
// mover never branches on it. The debug tint and the headless audit both
// read this single list, so a new mode is one entry here.
//
// Owners, strongest first:
//   blast     ballistic flight after a mega blast (owns the whole tick)
//   carried   held by the grab hook or riding a vessel (frozen)
//   hop       shore exit leap (owns the slice until touchdown)
//   liquid-column tall-liquid column regime (enter, rise, cruise, drain)
//   frozen    soak face / dwell / pivot (turns in place only)
//   entry     violet: walking to a tunnel mouth it drew
//   passage   orange: threading a 2-wide mouth
//   step      yellow: walking a staircase (drop commit, chained)
//   yield     1-wide yield (onewide.js R8): turned around, walking back
//   rail      red: true 1-wide corridor servo
//   ride      blue: wall-follow touch ride
//   nav       green plan driving a commit (no rail)
//   swim      floating on a surface (no regime)
//   air       falling (no support, not floating)
//   turnaway  peer-grind escape maneuver
//   detour    stuck detour around a peer
//   smooth    locked 2-wide exit line
//   roam      open roam commit (8-wind heading, stride target)
//   wander    no commit: decide pending, or the fallback chase
export const MODE_KEYS = [
  "blast", "carried", "hop", "liquid-column", "frozen", "entry", "passage", "step",
  "yield", "rail", "ride", "nav", "swim", "air", "turnaway", "detour", "smooth", "roam", "wander",
];

export function mobMode(mob) {
  if (mob._blast) return "blast";
  if (mob._carried || mob._riding) return "carried";
  if (mob.hop) return "hop";
  if (mob.liquid) return "liquid-column";
  if ((mob._soakDwell ?? 0) > 0 || mob._soakFace === true || mob._soakPivot === true) return "frozen";
  if (mob.roam?.entry === true) return "entry";
  if (mob.inPassage) return "passage";
  if (mob.roam?.step === true || mob.stepping) return "step";
  if (mob._onewide?.yieldT > 0 && mob._onewide.yieldFrom) return "yield";
  if (mob.lane && mob.followLine?.touch !== true) return "rail";
  if (mob.lane) return "ride";
  if (mob.nav) return "nav";
  if (mob._wasFloating) return "swim";
  if ((mob.vel?.y ?? 0) < -0.5) return "air";
  if ((mob._turnAway ?? 0) > 0) return "turnaway";
  if (mob._detour) return "detour";
  if (mob.roam?.smooth === true) return "smooth";
  if (mob.roam?.mode === "commit") return "roam";
  return "wander";
}
