import { animations as avatarAnimations, introStandIntensity } from "../three/objects/avatar/animations";
import { prefersReducedMotion } from "../utils/motion";
import { isFeatureEnabled } from "../utils/features";
import gsap from "gsap";
import { mouse } from "../three/objects/room/mouse";
import { room } from "../three/objects/room";

const SIT_START = 0.9;
const SIT_DURATION = 1.8;
const CHAIR_DISTANCE = 1.15;

let played = false;

const play = () => {
  if (played) return;
  played = true;

  if (prefersReducedMotion()) {
    mouse.enabled.value = true;
    return;
  }

  const tl = gsap.timeline();

  // stands in front of the chair, sits down (the clip has its own easing) and rolls in to the desk
  tl.fromTo(introStandIntensity, { value: 1 }, { value: 0, duration: SIT_DURATION, ease: "none" }, SIT_START);
  tl.fromTo(
    room.chairSlide,
    { value: CHAIR_DISTANCE },
    { value: 0, duration: 0.9, ease: "power2.inOut" },
    SIT_START + SIT_DURATION - 0.1,
  );

  const seatedAt = SIT_START + SIT_DURATION + 0.9;
  if (isFeatureEnabled("introWave")) tl.call(() => void avatarAnimations.wave(), [], seatedAt);

  tl.set(mouse.enabled, { value: true }, seatedAt);
};

export const intro = { play };
