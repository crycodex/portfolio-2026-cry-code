import { animations as avatarAnimations, introStandIntensity } from "../three/objects/avatar/animations";
import { prefersReducedMotion } from "../utils/motion";
import { isFeatureEnabled } from "../utils/features";
import gsap from "gsap";
import { mouse } from "../three/objects/room/mouse";
import { avatar } from "../three/objects/avatar";

let played = false;

const play = () => {
  if (played) return;
  played = true;

  if (prefersReducedMotion()) {
    mouse.enabled.value = true;
    return;
  }

  const tl = gsap.timeline();

  tl.fromTo(avatar.introWeight, { value: 1 }, { value: 0, duration: 3, ease: "power2.inOut" }, 0);
  tl.from(introStandIntensity, { value: 1, duration: 1.8, ease: "power3.out" }, 3);

  // say hi once seated, the wave is hidden while the avatar is standing
  if (isFeatureEnabled("introWave")) tl.call(() => void avatarAnimations.wave(), [], 4.2);

  tl.set(mouse.enabled, { value: true }, 4.2);
};

export const intro = { play };
