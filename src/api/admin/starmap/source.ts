import { STARMAP_INTERACTION_SCRIPT } from "./interaction";
import { STARMAP_PARTICLES_SCRIPT } from "./particles";
import { STARMAP_RIVERS_SCRIPT } from "./rivers";
import { STARMAP_STARS_SCRIPT } from "./stars";

export const STARMAP_APP_SCRIPT = [
  STARMAP_RIVERS_SCRIPT,
  STARMAP_PARTICLES_SCRIPT,
  STARMAP_STARS_SCRIPT,
  STARMAP_INTERACTION_SCRIPT
].join("\n");
