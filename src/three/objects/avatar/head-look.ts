import { Euler, Quaternion } from "three";
import gsap from "gsap";
import { camera } from "../../core/camera";
import { damp } from "../../../utils/math";

import type { Object3D } from "three";

const MAX_YAW = 0.55;
const MAX_PITCH = 0.3;
const SPEED = 0.08;

let heads: { bone: Object3D; animated: Quaternion }[] = [];
const look = { yaw: 0, pitch: 0 };
const euler = new Euler();
const offset = new Quaternion();

const init = (meshes: (Object3D | null)[]) => {
  heads = meshes.flatMap((mesh) => {
    const bone = mesh?.getObjectByName("head");
    return bone ? [{ bone, animated: bone.quaternion.clone() }] : [];
  });
};

/** Undo the last offset: the mixer skips bones whose value did not change, so it would accumulate. */
const restore = () => {
  for (const { bone, animated } of heads) bone.quaternion.copy(animated);
};

/** Turn the head towards the cursor, on top of the current clip. The rig looks at +X with Y up. */
const apply = (strength: number) => {
  const delta = gsap.ticker.deltaRatio(60);
  look.yaw = damp(look.yaw, camera.cursor.x * 2 * MAX_YAW * strength, SPEED, delta);
  look.pitch = damp(look.pitch, -camera.cursor.y * 2 * MAX_PITCH * strength, SPEED, delta);
  offset.setFromEuler(euler.set(0, look.yaw, look.pitch, "YZX"));

  for (const { bone, animated } of heads) {
    animated.copy(bone.quaternion);
    bone.quaternion.multiply(offset);
  }
};

export const headLook = { init, restore, apply };
