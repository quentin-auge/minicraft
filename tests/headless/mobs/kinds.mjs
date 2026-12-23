// The one eligible-mob roster for locomotion rigs: every
// LIVESTOCK_SPECS kind (all farm kinds carry walk+float), derived
// from the registry so a new kind rides every rig with no test edit.
// Eligibility predicates read the spec plus its runtime circles
// (specCircles: the h/hw/nose a body actually moves with).
import { LIVESTOCK_SPECS, specCircles } from "../../../src/mobs/livestock.js";

export const KINDS = Object.keys(LIVESTOCK_SPECS);

export const kindsWhere = (pred) => KINDS.filter((k) => pred(LIVESTOCK_SPECS[k], specCircles(LIVESTOCK_SPECS[k])));
