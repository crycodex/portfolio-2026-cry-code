import { avatar } from ".";
import { avatarHologram } from "./hologram";
import { AnimationAction, AnimationMixer, LoopOnce, LoopPingPong } from "three";
import gsap from "gsap";
import { resources } from "../../../utils/resources";
import { sceneWeights } from "../../../animations/scenes";
import { face } from "./face";
import { sleepingSprite } from "../contact/sleeping-sprite";
import { playSound } from "../../../features/sounds/utils/sounds";
import { headLook } from "./head-look";
import { smoothstep } from "../../../utils/math";
import { stopSnoreRepetition } from "../../../features/sounds/core/contact";

import type { AnimationClip, Object3D } from "three";

let mixer: AnimationMixer;
let activeAction: string | null = null;
const actions = new Map<string, AnimationAction>();
let isAwake = false;
// the model swaps its hands depending on this, see scripts/build-avatar.mjs
let handsOnHips = true;
const HANDS_LEAVE_HIPS = 0.1;
const wavingStrength = { value: 0 };
// owned by the wake up timeline while the contact scene is active
const contactWeights = { sleeping: 1, "wake-up": 0, "contact-idle": 0 };
export const introStandIntensity = { value: 0 };
let hologramMixer: AnimationMixer;
const hologramActions = new Map<string, AnimationAction>();

const init = () => {
  mixer = new AnimationMixer(avatar.getMesh() as Object3D);
  hologramMixer = new AnimationMixer(avatarHologram.getMesh() as Object3D);

  setupActions();
  setupHologramActions();

  play("desktop-idle");

  headLook.init([avatar.getMesh(), avatarHologram.getMesh()]);
};

const getActionFromMesh = (name: string) => {
  const resource = resources.items["avatar-model"];
  const action = resource.animations.find((animation: AnimationClip) => animation.name === name);
  if (!action) {
    console.warn(`[AvatarAnimations] Action ${name} not found`);
    return null;
  }
  return action;
};

const setupAction = (name: string, clipName: string, loopType: any, clamp: boolean = false, autoPlay: boolean = false) => {
  const clip = getActionFromMesh(clipName);
  if (clip) {
    const action = mixer.clipAction(clip);
    action.loop = loopType;
    if (clamp) action.clampWhenFinished = true;
    actions.set(name, action);
    if (autoPlay) action.play();
  }
};

const setupHologramAction = (name: string, clipName: string, loopType: any, clamp: boolean = false, autoPlay: boolean = false) => {
  const clip = getActionFromMesh(clipName);
  if (clip) {
    const action = hologramMixer.clipAction(clip);
    action.loop = loopType;
    if (clamp) action.clampWhenFinished = true;
    hologramActions.set(name, action);
    if (autoPlay) action.play();
  }
};

const setupActions = () => {
  setupAction("desktop-idle", "idle", LoopPingPong);
  setupAction("t-idle", "t-idle", LoopPingPong, false, true);
  setupAction("left-desktop", "left-desktop", LoopOnce, true);
  setupAction("sleeping", "sleeping", LoopPingPong, false, true);
  setupAction("wake-up", "wake-up", LoopOnce, true);
  setupAction("contact-idle", "contact-idle", LoopPingPong, false, true);
  setupAction("wave", "wave", LoopOnce, true);
  setupAction("sit", "sit", LoopOnce, true, true);
};

const setupHologramActions = () => {
  setupHologramAction("desktop-idle", "idle", LoopPingPong, false, true);
  setupHologramAction("t-idle", "t-idle", LoopPingPong, false, true);
  setupHologramAction("left-desktop", "left-desktop", LoopOnce, true);
  setupHologramAction("contact-idle", "contact-idle", LoopPingPong, false, true);
  setupHologramAction("wave", "wave", LoopOnce, true);
  setupHologramAction("sit", "sit", LoopOnce, true, true);
};

const play = (name: string, transition: number = 0.5) => {
  if (activeAction === name) return;
  let newAction = actions.get(name);
  let newHologramAction = hologramActions.get(name);
  
  if (!newAction || !newHologramAction) {
    console.warn(`[AvatarAnimations] Action ${name} not found, falling back to desktop-idle`);
    newAction = actions.get("desktop-idle");
    newHologramAction = hologramActions.get("desktop-idle");
    name = "desktop-idle";
    if (activeAction === name || !newAction || !newHologramAction) return;
  }

  newAction.reset().play();
  newHologramAction.reset().play();

  if (activeAction) {
    const currentAction = actions.get(activeAction);
    if (currentAction) currentAction.crossFadeTo(newAction, transition);

    const currentHologramAction = hologramActions.get(activeAction);
    if (currentHologramAction) currentHologramAction.crossFadeTo(newHologramAction, transition);
  }

  activeAction = name;
};

const setWeight = (key: string, weight: number) => {
  const action = actions.get(key);
  if (action) action.weight = weight;
  const hologramAction = hologramActions.get(key);
  if (hologramAction) hologramAction.weight = weight;
};

const setProgress = (key: string, progress: number) => {
  for (const action of [actions.get(key), hologramActions.get(key)]) {
    if (!action) continue;
    action.paused = true;
    action.time = action.getClip().duration * progress;
  }
};

const updateIntro = () => {
  // Sitting down (intro) and standing up (scroll) scrub the same clip: mixing the two poses instead
  // drags the legs through the chair
  const standUp = avatar.tIdleIntensity.value;
  const progress = Math.min(1 - introStandIntensity.value, 1 - Math.min(1, standUp / 0.8));
  setProgress("sit", progress);
  handsOnHips = progress < HANDS_LEAVE_HIPS;

  const standing = smoothstep(0.55, 1, standUp);
  const seated = (1 - standing) * smoothstep(0.92, 1, progress);
  setWeight("sit", 1 - standing - seated);
  setWeight("desktop-idle", seated * (1 - wavingStrength.value));
  setWeight("left-desktop", seated * (1 - wavingStrength.value));
  setWeight("t-idle", 0);
  setWeight("contact-idle", standing);
  setWeight("sleeping", 0);
  setWeight("wake-up", 0);
  setWeight("wave", seated * wavingStrength.value);
};

const wave = () => {
  const waveAction = actions.get("wave");
  const hologramWaveAction = hologramActions.get("wave");
  if (!waveAction) return;
  const tl = gsap.timeline();

  const waveDuration = waveAction.getClip().duration;
  waveAction.reset().play();
  if (hologramWaveAction) hologramWaveAction.reset().play();

  tl.add(face.wave());
  tl.to(wavingStrength, { value: 1, duration: 0.4, ease: "power2.inOut" }, 0);
  tl.to(wavingStrength, { value: 0, duration: 0.5, ease: "power2.inOut" }, Math.max(0.4, waveDuration - 0.4));

  return tl;
};

const wakeUp = () => {
  if (isAwake) return;
  isAwake = true;
  const wakeUpAction = actions.get("wake-up");
  if (!wakeUpAction) return;

  stopSnoreRepetition();
  playSound("gasp");

  wakeUpAction.reset().play();
  const duration = wakeUpAction.getClip().duration;

  const tl = gsap.timeline();
  tl.to(contactWeights, { sleeping: 0, "wake-up": 1, duration: 0.2, ease: "none" }, 0);
  tl.to(contactWeights, { "wake-up": 0, "contact-idle": 1, duration: 0.5, ease: "power1.inOut" }, duration);

  face.wakeUp();
  sleepingSprite.hide();
};

const updateContact = () => {
  handsOnHips = true;
  setWeight("desktop-idle", 0);
  setWeight("left-desktop", 0);
  setWeight("t-idle", 0);
  setWeight("wave", 0);
  setWeight("sit", 0);

  // always set them: the intro leaves "contact-idle" at full weight, which kept the avatar from ever sleeping
  setWeight("sleeping", contactWeights.sleeping);
  setWeight("wake-up", contactWeights["wake-up"]);
  setWeight("contact-idle", contactWeights["contact-idle"]);
};

const update = () => {
  const isContact = sceneWeights.contact > 0.001;
  if (isContact) {
    updateContact();
  } else {
    updateIntro();
  }

  const delta = gsap.ticker.deltaRatio(60) / 60;
  headLook.restore();
  mixer.update(delta);
  // the hologram only shows up in the about section; keep its clips in sync with the avatar
  hologramMixer.update(delta);
  headLook.apply(isContact ? contactWeights["contact-idle"] : Math.min(1, sceneWeights.about * 1.5));
};

export const animations = { init, play, actions, update, wakeUp, getIsAwake: () => isAwake, getHandsOnHips: () => handsOnHips, wave };
