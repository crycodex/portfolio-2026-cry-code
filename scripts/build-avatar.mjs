/**
 * Rebuilds src/assets/models/avatar.glb:
 *  1. un-mirrors the geometry (the exported mesh was flipped, the badge text read backwards)
 *  2. rebuilds the skeleton in mesh space, without the negative armature scale
 *  3. retargets the original animation clips (motion source rig) onto it
 *  4. fits the seated clips to the chair and the desk, and generates the "sit" clip (stand -> sit)
 *  5. re-encodes textures as WebP and quantizes vertex attributes
 *
 * usage: node scripts/build-avatar.mjs <avatar-in.glb> <motion-source.glb> <out.glb>
 * needs python3 with Pillow (WebP encoding)
 *
 * The input must be the original export (git show 93f05bc:src/assets/models/avatar.glb), not a rebuilt file.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { Euler, Matrix4, Quaternion, Vector3 } from "three";

const [avatarPath, motionPath, outPath] = process.argv.slice(2);
if (!outPath) throw new Error("usage: build-avatar.mjs <avatar-in.glb> <motion-source.glb> <out.glb>");

const TEXTURE_SIZE = 1024;
const FPS = 24;
const ENCODE_WEBP = `
import sys
from PIL import Image
image = Image.open(sys.argv[1]).convert("RGB")
image.thumbnail((int(sys.argv[3]),) * 2, Image.LANCZOS)
image.save(sys.argv[2] + ".webp", "WEBP", quality=88, method=6)
open(sys.argv[2] + ".rgb", "wb").write(image.resize((512, 512)).tobytes())
`;

// ---------------------------------------------------------------- glb reading
const COMPONENTS = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT4: 16 };
const READERS = {
  5121: [1, (b, o) => b.readUInt8(o)],
  5123: [2, (b, o) => b.readUInt16LE(o)],
  5125: [4, (b, o) => b.readUInt32LE(o)],
  5126: [4, (b, o) => b.readFloatLE(o)],
};

const load = (file) => {
  const buffer = fs.readFileSync(file);
  const jsonLength = buffer.readUInt32LE(12);
  return { json: JSON.parse(buffer.subarray(20, 20 + jsonLength)), bin: buffer.subarray(28 + jsonLength) };
};

const read = ({ json, bin }, index) => {
  const accessor = json.accessors[index];
  const view = json.bufferViews[accessor.bufferView];
  const size = COMPONENTS[accessor.type];
  const [bytes, get] = READERS[accessor.componentType];
  const stride = view.byteStride ?? size * bytes;
  const start = (view.byteOffset ?? 0) + (accessor.byteOffset ?? 0);
  const data = new Float64Array(accessor.count * size);
  for (let i = 0; i < accessor.count; i++)
    for (let c = 0; c < size; c++) data[i * size + c] = get(bin, start + i * stride + c * bytes);
  return { data, size, count: accessor.count };
};

// ----------------------------------------------------------------- rig helpers
// The exported wrist and finger joints float next to the hand: use positions measured on the mesh (left side).
const ARM_JOINTS = {
  forearm: [-0.42, 2.9, 0.77],
  hand: [-0.19, 2.51, 0.62],
  fingers: [0, 2.46, 0.47],
};

const createRig = (gltf, { mirror = false } = {}) => {
  const { json } = gltf;
  const skin = json.skins[0];
  const joints = new Set(skin.joints);
  const parent = new Map();
  json.nodes.forEach((node, i) => node.children?.forEach((child) => parent.set(child, i)));
  const byName = new Map(json.nodes.map((node, i) => [node.name, i]));
  const inverseBind = read(gltf, skin.inverseBindMatrices).data;
  const bind = new Map(skin.joints.map((joint, i) => [joint, new Matrix4().fromArray(inverseBind, i * 16).invert()]));

  const bindRotation = (name) => new Quaternion().setFromRotationMatrix(bind.get(byName.get(name)));
  const bindPosition = (name) => {
    const [bone, suffix] = name.split(".");
    const position = new Vector3().setFromMatrixPosition(bind.get(byName.get(name)));
    if (mirror && ARM_JOINTS[bone])
      position.set(...ARM_JOINTS[bone]).setZ(ARM_JOINTS[bone][2] * (suffix === "L" ? 1 : -1));
    return mirror ? position.setZ(-position.z) : position;
  };

  // avatar/index.ts zeroes the armature's z rotation, so do the same here
  const armatureNode = json.nodes[json.scenes[0].nodes[0]];
  const euler = new Euler().setFromQuaternion(new Quaternion(...armatureNode.rotation));
  const armature = new Matrix4().compose(
    new Vector3(...(armatureNode.translation ?? [0, 0, 0])),
    new Quaternion().setFromEuler(new Euler(euler.x, euler.y, 0)),
    new Vector3(...armatureNode.scale),
  );

  // joint transforms in scene space for a clip at a given time
  const pose = (clip, time) => {
    const local = new Map(
      skin.joints.map((joint) => {
        const node = json.nodes[joint];
        return [
          joint,
          {
            translation: new Vector3(...(node.translation ?? [0, 0, 0])),
            rotation: new Quaternion(...(node.rotation ?? [0, 0, 0, 1])),
            scale: new Vector3(...(node.scale ?? [1, 1, 1])),
          },
        ];
      }),
    );
    for (const { target, sampler } of clip.channels) {
      const joint = local.get(target.node);
      if (!joint) continue;
      const times = clip.tracks[sampler].times.data;
      const values = clip.tracks[sampler].values;
      let i = 0;
      while (i < times.length - 2 && times[i + 1] <= time) i++;
      const next = Math.min(i + 1, times.length - 1);
      const span = times[next] - times[i];
      const t = span > 0 ? Math.max(0, Math.min(1, (time - times[i]) / span)) : 0;
      const Type = target.path === "rotation" ? Quaternion : Vector3;
      const a = new Type().fromArray(values.data, i * values.size);
      const b = new Type().fromArray(values.data, next * values.size);
      joint[target.path].copy(target.path === "rotation" ? a.slerp(b, t) : a.lerp(b, t));
    }
    const world = new Map();
    const resolve = (joint) => {
      if (world.has(joint)) return world.get(joint);
      const { translation, rotation, scale } = local.get(joint);
      const matrix = new Matrix4().compose(translation, rotation, scale);
      matrix.premultiply(joints.has(parent.get(joint)) ? resolve(parent.get(joint)) : armature);
      world.set(joint, matrix);
      return matrix;
    };
    skin.joints.forEach(resolve);
    return (name) => {
      const position = new Vector3();
      const rotation = new Quaternion();
      world.get(byName.get(name)).decompose(position, rotation, new Vector3());
      return { position, rotation };
    };
  };

  const clips = new Map(
    json.animations.map((animation) => {
      const tracks = animation.samplers.map((s) => ({ times: read(gltf, s.input), values: read(gltf, s.output) }));
      const duration = Math.max(...tracks.map(({ times }) => times.data.at(-1)));
      return [animation.name, { channels: animation.channels, tracks, duration }];
    }),
  );

  return { json, skin, parent, byName, bindRotation, bindPosition, pose, clips };
};

// left-to-right / up / forward basis measured from the bind pose
const basis = (rig, names) => {
  const lateral = rig.bindPosition(names.thighL).sub(rig.bindPosition(names.thighR)).normalize();
  const up = rig.bindPosition(names.head).sub(rig.bindPosition(names.hips));
  up.addScaledVector(lateral, -up.dot(lateral)).normalize();
  const forward = new Vector3().crossVectors(lateral, up);
  const toes = rig.bindPosition(names.toeL).sub(rig.bindPosition(names.footL));
  if (toes.dot(forward) < 0) throw new Error("rig is mirrored in its own space");
  return {
    up,
    forward,
    rotation: new Quaternion().setFromRotationMatrix(new Matrix4().makeBasis(lateral, up, forward)),
  };
};

// -------------------------------------------------------------------- retarget
const side = (suffix, prefix, names) => [
  [`clavicle.${suffix}`, names.shoulder, null],
  [`upper_arm.${suffix}`, names.arm, [`forearm.${suffix}`, names.forearm]],
  [`forearm.${suffix}`, names.forearm, [`hand.${suffix}`, names.hand]],
  [`hand.${suffix}`, names.hand, [`fingers.${suffix}`, names.index]],
  [`fingers.${suffix}`, names.index, null],
  [`thigh.${suffix}`, `${prefix}UpLegBone`, [`shin.${suffix}`, `${prefix}LegBone`]],
  [`shin.${suffix}`, `${prefix}LegBone`, [`foot.${suffix}`, `${prefix}FootBone`]],
  [`foot.${suffix}`, `${prefix}FootBone`, null],
  [`toe.${suffix}`, `${prefix}ToeBaseBone`, null],
];

// [avatar bone, motion bone, [avatar child, motion child] used to align the limb direction]
const BONES = [
  ["hips", "hipsBone", null],
  ["spine", "spineBone", null],
  ["chest", "spine2Bone", null],
  ["neck", "spine2Bone", null],
  ["head", "headBone", null],
  ...side("L", "left", {
    shoulder: "leftShoulderBone",
    arm: "leftArmBone",
    forearm: "leftForeArmBone",
    hand: "leftHandBone",
    index: "leftHandIndex1Bone",
  }),
  ...side("R", "right", {
    shoulder: "rightShoulder",
    arm: "rightarmBone",
    forearm: "rightForearmBone",
    hand: "rightHandBone",
    index: "bone-right-hand",
  }),
];

const avatarGltf = load(avatarPath);
const avatar = createRig(avatarGltf, { mirror: true });
const motion = createRig(load(motionPath));

const avatarBasis = basis(avatar, {
  thighL: "thigh.L",
  thighR: "thigh.R",
  head: "head",
  hips: "hips",
  toeL: "toe.L",
  footL: "foot.L",
});
const motionBasis = basis(motion, {
  thighL: "leftUpLegBone",
  thighR: "rightUpLegBone",
  head: "headBone",
  hips: "hipsBone",
  toeL: "leftToeBaseBone",
  footL: "leftFootBone",
});
// rotates the avatar's bind orientation onto the motion rig's one
const toMotion = motionBasis.rotation.clone().multiply(avatarBasis.rotation.clone().invert());

// keep the soles on the floor: the avatar's hips sit at a different height
const standingHips = motion.pose(motion.clips.get("t-idle"), 0)("hipsBone").position.y;
const hipsRatio = avatar.bindPosition("hips").y / standingHips;

const direction = (rig, from, to) => rig.bindPosition(to).sub(rig.bindPosition(from)).normalize();

const mapping = BONES.map(([name, source, child]) => {
  const rest = toMotion.clone();
  if (child) {
    // the rigs were bound in different poses: line both limbs up first
    const current = direction(avatar, name, child[0]).applyQuaternion(toMotion);
    rest.premultiply(new Quaternion().setFromUnitVectors(current, direction(motion, source, child[1])));
  }
  return { name, source, rest, sourceRestInverse: motion.bindRotation(source).invert() };
});

// Standing up, the avatar looks best with the hands on the hips it was modelled with
const HANDS_ON_HIPS = new Set(["t-idle", "contact-idle", "sleeping", "wake-up"]);
const ARMS = /^(clavicle|upper_arm|forearm|hand|fingers)\./;
// this avatar has longer arms and a thicker waist than the original one: fit it to the chair and the keyboard
const SEATED = new Set(["idle", "left-desktop", "wave"]);
const SEAT_OFFSET = new Vector3(0.15, -0.02, -0.2); // the desk is at -Z
const standingArms = (name, rotations) => {
  if (!HANDS_ON_HIPS.has(name)) return;
  for (const [bone, values] of rotations) if (ARMS.test(bone)) values.forEach((value) => value.identity()); // bind pose
};

// ------------------------------------------------------------- inverse kinematics
const parentOf = (name) => avatar.json.nodes[avatar.parent.get(avatar.byName.get(name))].name;

// joint positions of a pose; every joint is bound with an identity rotation
const forwardKinematics = (world, hips) => {
  const positions = new Map([["hips", hips.clone()]]);
  for (const [name] of BONES) {
    if (name === "hips") continue;
    const parent = parentOf(name);
    const offset = avatar.bindPosition(name).sub(avatar.bindPosition(parent)).applyQuaternion(world.get(parent));
    positions.set(name, offset.add(positions.get(parent)));
  }
  return positions;
};

const aimBone = (world, bone, child, target) => {
  const current = direction(avatar, bone, child).applyQuaternion(world.get(bone));
  world.get(bone).premultiply(new Quaternion().setFromUnitVectors(current, target.clone().normalize()));
};

// two bone IK: puts `end` on the target, bending the middle joint towards `pole` (a direction)
const reach = (world, hips, [root, middle, end], target, pole) => {
  const origin = forwardKinematics(world, hips).get(root);
  const upper = avatar.bindPosition(middle).distanceTo(avatar.bindPosition(root));
  const lower = avatar.bindPosition(end).distanceTo(avatar.bindPosition(middle));
  const axis = target.clone().sub(origin);
  const distance = Math.min(axis.length(), (upper + lower) * 0.999);
  axis.normalize();
  const along = (upper ** 2 - lower ** 2 + distance ** 2) / (2 * distance);
  const height = Math.sqrt(Math.max(0, upper ** 2 - along ** 2));
  const bend = pole.clone().addScaledVector(axis, -pole.dot(axis)).normalize();
  const joint = axis.clone().multiplyScalar(along).addScaledVector(bend, height);
  aimBone(world, root, middle, joint);
  aimBone(world, middle, end, axis.clone().multiplyScalar(distance).sub(joint));
};

const LEG = (suffix) => [`thigh.${suffix}`, `shin.${suffix}`, `foot.${suffix}`];
const ARM = (suffix) => [`upper_arm.${suffix}`, `forearm.${suffix}`, `hand.${suffix}`];
const cloneWorld = (world) => new Map([...world].map(([name, rotation]) => [name, rotation.clone()]));

// palm down on the desk, fingers pointing at the screen
const handFrame = (suffix) => {
  const fingers = direction(avatar, `hand.${suffix}`, `fingers.${suffix}`);
  const back = new Vector3(0, 0, suffix === "L" ? -1 : 1);
  back.addScaledVector(fingers, -back.dot(fingers)).normalize();
  return { fingers, back };
};
const orientHand = (suffix, pointing, backward) => {
  const { fingers, back } = handFrame(suffix);
  const from = new Matrix4().makeBasis(fingers, back, new Vector3().crossVectors(fingers, back));
  const forward = pointing.clone().normalize();
  const up = backward.clone().addScaledVector(forward, -backward.dot(forward)).normalize();
  const to = new Matrix4().makeBasis(forward, up, new Vector3().crossVectors(forward, up));
  return new Quaternion().setFromRotationMatrix(to.multiply(from.transpose()));
};
const typingHand = (suffix) =>
  orientHand(suffix, new Vector3(suffix === "L" ? 0.2 : -0.1, -0.12, -1), new Vector3(0, 1, 0));

// open palm towards the camera, swinging from side to side
const TO_CAMERA = new Vector3(0.53, 0.25, 0.84).normalize();
const wavingHand = (suffix, time) => {
  const swing = new Quaternion().setFromAxisAngle(TO_CAMERA, Math.sin(time * 11) * 0.38);
  return orientHand(suffix, new Vector3(0, 1, 0).applyQuaternion(swing), TO_CAMERA.clone().negate());
};

const DESK_WRISTS = { L: new Vector3(-0.12, 1.68, -0.74), R: new Vector3(0.74, 1.66, -0.72) };
const MIN_WRIST_HEIGHT = 1.62;
let idleWrists = null;

const fitSeated = (name, world, hips, time) => {
  const before = forwardKinematics(world, hips);
  hips.add(SEAT_OFFSET);
  for (const suffix of ["L", "R"]) {
    const [, knee, ankle] = LEG(suffix);
    const pole = before.get(knee).clone().sub(before.get(ankle)).setY(0.6);
    const target = before
      .get(ankle)
      .clone()
      .add(new Vector3(SEAT_OFFSET.x, 0, SEAT_OFFSET.z));
    reach(world, hips, LEG(suffix), target.setY(avatar.bindPosition(ankle).y), pole);
  }
  if (name === "wave") {
    for (const suffix of ["L", "R"]) {
      const target = before.get(`hand.${suffix}`).clone().add(SEAT_OFFSET);
      const raised = suffix === "L" ? smoothstep(2.12, 2.45, target.y) : 0;
      target.y += raised * 0.45 - (1 - raised) * 0.42;
      reach(world, hips, ARM(suffix), target, new Vector3(suffix === "L" ? -0.6 : 0.8, -1, 0.2));
      const rotation = typingHand(suffix).slerp(wavingHand(suffix, time), raised);
      world.set(`hand.${suffix}`, rotation);
      world.set(`fingers.${suffix}`, rotation.clone());
    }
    return;
  }

  idleWrists ??= { L: before.get("hand.L").clone(), R: before.get("hand.R").clone() };
  for (const suffix of ["L", "R"]) {
    const target = before.get(`hand.${suffix}`).clone().sub(idleWrists[suffix]).add(DESK_WRISTS[suffix]);
    target.y = Math.max(MIN_WRIST_HEIGHT, target.y);
    reach(world, hips, ARM(suffix), target, new Vector3(suffix === "L" ? -0.8 : 0.8, -1, 0.3));
    world.set(`hand.${suffix}`, typingHand(suffix));
    // tap on the keyboard
    const tap =
      name === "idle" && suffix === "R" ? 0 : Math.max(0, Math.sin(time * 14 + (suffix === "L" ? 0 : 1.7))) * 0.22;
    const down = new Quaternion().setFromAxisAngle(new Vector3(-1, 0, 0), tap);
    world.set(`fingers.${suffix}`, down.multiply(typingHand(suffix)));
  }
};

const toLocal = (world, name) => {
  const parent = parentOf(name);
  const local = world.get(name).clone();
  return world.has(parent) ? local.premultiply(world.get(parent).clone().invert()) : local;
};
const pushLocals = (world, rotations) => {
  for (const [name] of BONES) {
    const local = toLocal(world, name);
    const previous = rotations.get(name).at(-1);
    if (previous && previous.dot(local) < 0) local.set(-local.x, -local.y, -local.z, -local.w);
    rotations.get(name).push(local);
  }
};

/** Stands in front of the chair, leans forward and sits with the feet planted. Ends on the first idle frame. */
const SIT_DURATION = 1.8;
const STAND_DISTANCE = 0.98; // from the seat to the spot in front of it
const LEAN = { hips: 0.3, spine: 0.55, chest: 0.75, neck: 0.45, head: 0.3 };
const createSitClip = (seated) => {
  const frames = Math.round(SIT_DURATION * FPS) + 1;
  const times = Array.from({ length: frames }, (_, i) => (i / (frames - 1)) * SIT_DURATION);
  const rotations = new Map(BONES.map(([name]) => [name, []]));
  const hips = [];

  const up = new Vector3(0, 1, 0);
  const facing = new Quaternion().setFromAxisAngle(up, Math.PI / 2); // from +X to the desk
  const leanAxis = new Vector3(-1, 0, 0);
  const standing = new Map(BONES.map(([name]) => [name, facing.clone()]));
  const standingHips = new Vector3(seated.hips.x, avatar.bindPosition("hips").y, seated.hips.z - STAND_DISTANCE);
  const from = forwardKinematics(standing, standingHips);
  const to = forwardKinematics(seated.world, seated.hips);

  for (const time of times) {
    const t = time / SIT_DURATION;
    const settle = smoothstep(0.1, 0.8, t);
    const lean = smoothstep(0, 0.42, t) * (1 - smoothstep(0.55, 0.95, t));

    const world = new Map();
    for (const [name] of BONES) {
      const rotation = standing.get(name).clone().slerp(seated.world.get(name), settle);
      if (LEAN[name]) rotation.premultiply(new Quaternion().setFromAxisAngle(leanAxis, LEAN[name] * lean));
      world.set(name, rotation);
    }

    const position = new Vector3(
      seated.hips.x,
      standingHips.y + (seated.hips.y - standingHips.y) * smoothstep(0.12, 0.74, t),
      standingHips.z + (seated.hips.z - standingHips.z) * smoothstep(0.02, 0.66, t),
    );
    position.y -= 0.035 * Math.sin(Math.PI * smoothstep(0.68, 0.92, t)); // the seat gives in a little

    for (const [suffix, start] of [
      ["L", 0.6],
      ["R", 0.72],
    ]) {
      const [, knee, ankle] = LEG(suffix);
      const step = smoothstep(start, start + 0.26, t);
      const target = from.get(ankle).clone().lerp(to.get(ankle), step);
      target.y += Math.sin(Math.PI * step) * 0.07;
      const seatedPole = to.get(knee).clone().sub(to.get(ankle)).setY(0.6).normalize();
      reach(world, position, LEG(suffix), target, new Vector3(0, 0, -1).lerp(seatedPole, step));
      for (const bone of [`foot.${suffix}`, `toe.${suffix}`])
        world.set(bone, standing.get(bone).clone().slerp(seated.world.get(bone), step));

      // the arms hang from the torso: blend them relative to the chest
      const arms = smoothstep(0.08, 0.95, t);
      for (const bone of [`clavicle.${suffix}`, ...ARM(suffix), `fingers.${suffix}`]) {
        const relative = (pose) => pose.get("chest").clone().invert().multiply(pose.get(bone));
        world.set(
          bone,
          world
            .get("chest")
            .clone()
            .multiply(relative(standing).slerp(relative(seated.world), arms)),
        );
      }
    }
    pushLocals(world, rotations);
    hips.push(position);
  }
  return { times, rotations, hips };
};

let seatedPose = null;
const retarget = (name, clip) => {
  const frames = Math.max(2, Math.round(clip.duration * FPS) + 1);
  const times = Array.from({ length: frames }, (_, i) => (i / (frames - 1)) * clip.duration);
  const rotations = new Map(BONES.map(([name]) => [name, []]));

  // the scene expects the standing clips centered and looking at +X
  const isStanding = HANDS_ON_HIPS.has(name);
  const first = motion.pose(clip, 0)("hipsBone");
  const hipsMapping = mapping.find((bone) => bone.name === "hips");
  const forward = new Vector3(1, 0, 0).applyQuaternion(
    first.rotation.clone().multiply(hipsMapping.sourceRestInverse).multiply(hipsMapping.rest),
  );
  const turn = new Quaternion().setFromAxisAngle(
    new Vector3(0, 1, 0),
    isStanding ? Math.atan2(forward.z, forward.x) : 0,
  );
  const hips = [];

  for (const time of times) {
    const pose = motion.pose(clip, time);
    const world = new Map();
    for (const { name, source, rest, sourceRestInverse } of mapping) {
      world.set(
        name,
        turn.clone().multiply(pose(source).rotation).multiply(sourceRestInverse).multiply(rest).normalize(),
      );
    }
    const position = pose("hipsBone").position;
    position.y *= hipsRatio;
    if (isStanding)
      position.set(position.x - first.position.x, position.y, position.z - first.position.z).applyQuaternion(turn);
    if (SEATED.has(name)) fitSeated(name, world, position, time);
    if (name === "idle") seatedPose ??= { world: cloneWorld(world), hips: position.clone() };
    pushLocals(world, rotations);
    hips.push(position);
  }
  standingArms(name, rotations);
  return { times, rotations, hips };
};

// --------------------------------------------------------------------- writing
const source = avatarGltf.json;
const chunks = [];
const out = { ...source, accessors: [], bufferViews: [], animations: [], images: [], buffers: [] };
let offset = 0;

const addView = (data, extra = {}) => {
  const buffer = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  const padding = (4 - (buffer.length % 4)) % 4;
  chunks.push(buffer, Buffer.alloc(padding));
  out.bufferViews.push({ buffer: 0, byteOffset: offset, byteLength: buffer.length, ...extra });
  offset += buffer.length + padding;
  return out.bufferViews.length - 1;
};
const addAccessor = (data, type, componentType, count, extra = {}, view = {}) => {
  out.accessors.push({ bufferView: addView(data, view), componentType, count, type, ...extra });
  return out.accessors.length - 1;
};
const ARRAY = { target: 34962 };

const smoothstep = (a, b, x) => {
  const t = Math.max(0, Math.min(1, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

const temp = fs.mkdtempSync(path.join(os.tmpdir(), "avatar-"));
const pixels = source.images.map((image, i) => {
  const view = source.bufferViews[image.bufferView];
  const input = path.join(temp, `${i}.png`);
  fs.writeFileSync(input, avatarGltf.bin.subarray(view.byteOffset ?? 0, (view.byteOffset ?? 0) + view.byteLength));
  execFileSync("python3", ["-c", ENCODE_WEBP, input, path.join(temp, String(i)), String(TEXTURE_SIZE)]);
  return fs.readFileSync(path.join(temp, `${i}.rgb`));
});

const sampleColor = (primitive, u, v) => {
  const texture = source.materials[primitive.material].pbrMetallicRoughness.baseColorTexture.index;
  const rgb = pixels[source.textures[texture].source];
  const wrap = (x) => Math.min(511, Math.floor((x - Math.floor(x)) * 512));
  const offset = (wrap(v) * 512 + wrap(u)) * 3;
  return rgb.subarray(offset, offset + 3);
};
const isSkinColor = (primitive, u, v) => {
  const [r, g, b] = sampleColor(primitive, u, v);
  return r > 95 && r > b * 1.25 && g < r * 0.92;
};

const jointIndex = (name) => avatar.skin.joints.indexOf(avatar.byName.get(name));
const setWeights = (raw, i, entries) => {
  const top = [...entries].sort((a, b) => b[1] - a[1]).slice(0, 4);
  for (let c = 0; c < 4; c++) [raw.JOINTS_0.data[i * 4 + c], raw.WEIGHTS_0.data[i * 4 + c]] = top[c] ?? [0, 0];
};

/**
 * The avatar was modelled and auto-weighted with its hands resting on the hips, so forearms and hands were glued to
 * the pelvis. Weight them along elbow -> wrist -> fingers, and keep the jaw rigid with the head.
 * Returns the arm region of every vertex, 0 being the rest of the body.
 */
const UPPER_ARM = 1;
const FOREARM = 2;
const HAND = 3;
const reweight = (meshName, primitive, raw) => {
  const count = raw.POSITION.count;
  const region = new Int8Array(count);
  for (let i = 0; i < count; i++) {
    const vertex = new Vector3().fromArray(raw.POSITION.data, i * 3); // still in the original, mirrored space
    const suffix = vertex.z > 0 ? "L" : "R";
    vertex.z *= -1;

    // the chin hangs below the head joint: follow a plane tilted towards the face. The shirt shares the seam around
    // the neck, so it needs the very same weights there or it opens up when the head turns
    if (vertex.y > 3.5 && Math.abs(vertex.z) < 0.4) {
      const head = smoothstep(3.62, 3.76, vertex.y + Math.max(0, vertex.x - 0.04) * 2);
      const amount = meshName === "skin" ? 1 : smoothstep(3.5, 3.6, vertex.y);
      const weights = new Map([
        [jointIndex("head"), head * amount],
        [jointIndex("neck"), (1 - head) * amount],
      ]);
      for (let c = 0; c < 4; c++) {
        const joint = raw.JOINTS_0.data[i * 4 + c];
        weights.set(joint, (weights.get(joint) ?? 0) + raw.WEIGHTS_0.data[i * 4 + c] * (1 - amount));
      }
      setWeights(raw, i, weights);
      continue;
    }

    const [shoulder, elbow, wrist, fingers] = ["upper_arm", "forearm", "hand", "fingers"].map((bone) =>
      avatar.bindPosition(`${bone}.${suffix}`),
    );
    const [upper, lower, palm, tips] = [
      [shoulder, elbow],
      [elbow, wrist],
      [wrist, fingers],
      [fingers, fingers.clone().multiplyScalar(2).sub(wrist)],
    ].map(([a, b]) => {
      const axis = b.clone().sub(a);
      const along = vertex.clone().sub(a).dot(axis) / axis.lengthSq();
      return {
        along,
        distance: a
          .clone()
          .addScaledVector(axis, Math.max(0, Math.min(1, along)))
          .distanceTo(vertex),
      };
    });
    const nearHand = Math.min(lower.distance, palm.distance, tips.distance);
    if (upper.along < 0.8 && upper.distance < 0.3 && Math.abs(vertex.z) > 0.45) {
      region[i] = UPPER_ARM;
      const rigid = smoothstep(0.25, 0.55, upper.along); // keep the original shoulder blend above that
      const weights = new Map([[jointIndex(`upper_arm.${suffix}`), rigid]]);
      for (let c = 0; c < 4; c++) {
        const joint = raw.JOINTS_0.data[i * 4 + c];
        weights.set(joint, (weights.get(joint) ?? 0) + raw.WEIGHTS_0.data[i * 4 + c] * (1 - rigid));
      }
      setWeights(raw, i, weights);
      continue;
    }
    if (vertex.y > 3.2 || vertex.y < 2.28 || nearHand > 0.4) continue;

    const skin = isSkinColor(primitive, raw.TEXCOORD_0.data[i * 2], raw.TEXCOORD_0.data[i * 2 + 1]);
    const away = Math.abs(vertex.z) > 0.47; // there is a gap between the bent arm and the waist
    let isArm;
    if (meshName === "skin")
      isArm = true; // forearm, bracelet and back of the hand
    else if (vertex.y > 2.66) isArm = away && (skin || Math.abs(vertex.z) > 0.56 || vertex.y > 2.78);
    else isArm = skin && Math.abs(vertex.z) > 0.2; // fingers, but not the badge
    if (!isArm) continue;
    const forearm = smoothstep(-0.2, 0.2, lower.along);
    const isThumb = vertex.y < 2.58 && Math.abs(vertex.z) < 0.55;
    const hand = isThumb ? 1 : smoothstep(0.8, 1.1, lower.along);
    const finger = smoothstep(0.7, 1.3, palm.along);
    region[i] = hand > (skin ? 0.6 : 0.97) ? HAND : FOREARM; // the bracelets stay on the forearm
    setWeights(raw, i, [
      [jointIndex(`upper_arm.${suffix}`), 1 - forearm],
      [jointIndex(`forearm.${suffix}`), forearm * (1 - hand)],
      [jointIndex(`hand.${suffix}`), forearm * hand * (1 - finger)],
      [jointIndex(`fingers.${suffix}`), forearm * hand * finger],
    ]);
  }

  // the auto weights tied some of the waist to the hands resting on it
  const armJoints = new Set(["L", "R"].flatMap((suffix) => [...ARM(suffix), `fingers.${suffix}`].map(jointIndex)));
  for (let i = 0; i < count; i++) {
    if (region[i] || raw.POSITION.data[i * 3 + 1] > 2.9) continue;
    const entries = [0, 1, 2, 3].map((c) => [raw.JOINTS_0.data[i * 4 + c], raw.WEIGHTS_0.data[i * 4 + c]]);
    const body = entries.filter(([joint]) => !armJoints.has(joint));
    if (body.some(([, weight]) => weight > 0)) setWeights(raw, i, body);
  }
  return region;
};

/** Even out the weights around the armpits: hard steps between torso and arm tear the shirt when the arm goes up. */
const smoothArmpits = (raw, faces, region) => {
  const { data: positions, count } = raw.POSITION;
  const ids = new Map();
  const id = Array.from({ length: count }, (_, i) => {
    const key = Array.from(positions.subarray(i * 3, i * 3 + 3), (v) => v.toFixed(4)).join();
    if (!ids.has(key)) ids.set(key, ids.size);
    return ids.get(key);
  });
  const size = avatar.skin.joints.length;
  let weights = Array.from({ length: ids.size }, () => new Float64Array(size));
  const movable = new Uint8Array(ids.size);
  for (let i = 0; i < count; i++) {
    weights[id[i]].fill(0);
    let sum = 0;
    for (let c = 0; c < 4; c++) sum += raw.WEIGHTS_0.data[i * 4 + c];
    for (let c = 0; c < 4; c++) weights[id[i]][raw.JOINTS_0.data[i * 4 + c]] += raw.WEIGHTS_0.data[i * 4 + c] / sum;
    const y = positions[i * 3 + 1];
    movable[id[i]] = y > 2.72 && y < 3.5 && Math.abs(positions[i * 3 + 2]) > 0.22 && region[i] < FOREARM ? 1 : 0;
  }
  const neighbours = Array.from({ length: ids.size }, () => new Set());
  for (const face of faces)
    for (const a of face) for (const b of face) if (id[a] !== id[b]) neighbours[id[a]].add(id[b]);
  for (let iteration = 0; iteration < 30; iteration++) {
    weights = weights.map((own, i) => {
      if (!movable[i] || !neighbours[i].size) return own;
      const next = new Float64Array(size);
      for (const j of neighbours[i]) for (let k = 0; k < size; k++) next[k] += weights[j][k] / neighbours[i].size;
      for (let k = 0; k < size; k++) next[k] = (next[k] + own[k]) / 2;
      return next;
    });
  }
  for (let i = 0; i < count; i++) if (movable[id[i]]) setWeights(raw, i, [...weights[id[i]].entries()]);
};

// cutting the welds leaves a few loose triangles behind
const MIN_FRAGMENT_FACES = 200;
const withoutFragments = (faces, { data, count }) => {
  const parent = Array.from({ length: count }, (_, i) => i);
  const find = (i) => {
    while (parent[i] !== i) i = parent[i] = parent[parent[i]];
    return i;
  };
  const seen = new Map();
  for (let i = 0; i < count; i++) {
    const key = Array.from(data.subarray(i * 3, i * 3 + 3), (v) => v.toFixed(4)).join();
    if (seen.has(key)) parent[find(i)] = find(seen.get(key));
    else seen.set(key, i);
  }
  for (const [a, b, c] of faces) {
    parent[find(a)] = find(b);
    parent[find(b)] = find(c);
  }
  const sizes = new Map();
  for (const [a] of faces) sizes.set(find(a), (sizes.get(find(a)) ?? 0) + 1);
  return faces.filter(([a]) => sizes.get(find(a)) >= MIN_FRAGMENT_FACES);
};

const encodeAttribute = (name, { data, count, size }) => {
  if (name === "POSITION" || name === "NORMAL") for (let i = 2; i < data.length; i += 3) data[i] *= -1;
  if (name === "POSITION") {
    const axis = (c) => Float32Array.from({ length: count }, (_, i) => data[i * 3 + c]);
    const min = [0, 1, 2].map((c) => axis(c).reduce((a, b) => Math.min(a, b)));
    const max = [0, 1, 2].map((c) => axis(c).reduce((a, b) => Math.max(a, b)));
    return addAccessor(Float32Array.from(data), "VEC3", 5126, count, { min, max }, ARRAY);
  }
  if (name === "NORMAL") {
    const normals = new Int16Array(count * 4); // padded to 4 bytes
    for (let i = 0; i < count; i++)
      for (let c = 0; c < 3; c++) normals[i * 4 + c] = Math.round(data[i * 3 + c] * 32767);
    return addAccessor(normals, "VEC3", 5122, count, { normalized: true }, { ...ARRAY, byteStride: 8 });
  }
  if (name === "TEXCOORD_0") {
    if (data.some((v) => v < 0 || v > 1)) return addAccessor(Float32Array.from(data), "VEC2", 5126, count, {}, ARRAY);
    return addAccessor(
      Uint16Array.from(data, (v) => Math.round(v * 65535)),
      "VEC2",
      5123,
      count,
      { normalized: true },
      ARRAY,
    );
  }
  if (name === "JOINTS_0") return addAccessor(Uint8Array.from(data), "VEC4", 5121, count, {}, ARRAY);
  if (name === "WEIGHTS_0") {
    const weights = new Uint8Array(data.length);
    for (let i = 0; i < count; i++) {
      const vertex = Array.from(data.subarray(i * size, (i + 1) * size));
      const sum = vertex.reduce((a, b) => a + b, 0) || 1;
      const rounded = vertex.map((v) => Math.round((v / sum) * 255));
      rounded[rounded.indexOf(Math.max(...rounded))] += 255 - rounded.reduce((a, b) => a + b, 0);
      weights.set(rounded, i * size);
    }
    return addAccessor(weights, "VEC4", 5121, count, { normalized: true }, ARRAY);
  }
  throw new Error(`unexpected attribute ${name}`);
};

/**
 * The model was sculpted with the hands fused to the hips, so there is nothing behind them. It is split in:
 *  - the common parts, always visible
 *  - "<name>-standing": the original hands and the clothes they touch, shown while they rest on the hips
 *  - "seated": complete hands and a closed waist, shown as soon as the hands move away
 */
const parts = source.meshes.map((mesh, meshIndex) => {
  const [primitive] = mesh.primitives;
  const raw = Object.fromEntries(Object.entries(primitive.attributes).map(([name, i]) => [name, read(avatarGltf, i)]));
  const name = source.nodes.find((node) => node.mesh === meshIndex).name;
  const region = reweight(name, primitive, raw);
  const indices = read(avatarGltf, primitive.indices).data;
  const faces = Array.from({ length: indices.length / 3 }, (_, i) => Array.from(indices.subarray(i * 3, i * 3 + 3)));
  return { name, primitive, raw, region, faces };
});
// vertices are duplicated along texture and material seams: give the copies the same weights or the seams open up
const seams = new Map();
const weldSeams = () => {
  if (!seams.size)
    for (const p of parts)
      for (const i of p.region.keys()) {
        const key = Array.from(p.raw.POSITION.data.subarray(i * 3, i * 3 + 3), (v) => v.toFixed(3)).join();
        if (!seams.has(key)) seams.set(key, []);
        seams.get(key).push([p, i]);
      }
  for (const copies of seams.values()) {
    if (copies.length < 2) continue;
    const [from, index] = copies.reduce((a, b) => (b[0].region[b[1]] > a[0].region[a[1]] ? b : a));
    for (const [to, i] of copies) {
      to.region[i] = from.region[index];
      for (const name of ["JOINTS_0", "WEIGHTS_0"])
        for (let c = 0; c < 4; c++) to.raw[name].data[i * 4 + c] = from.raw[name].data[index * 4 + c];
    }
  }
};
weldSeams();
const part = (name) => parts.find((candidate) => candidate.name === name);
smoothArmpits(part("black").raw, part("black").faces, part("black").region);
weldSeams();
const vertexAt = ({ raw }, i) => new Vector3().fromArray(raw.POSITION.data, i * 3);

// clothes right next to the hands bulge out to meet them
const CONTACT = -1;
const CONTACT_DISTANCE = 0.08;
const handVertices = parts.flatMap((p) =>
  [...p.region.keys()].filter((i) => p.region[i] === HAND).map((i) => vertexAt(p, i)),
);
for (const p of [part("black"), part("gray")])
  for (const i of p.region.keys()) {
    const vertex = vertexAt(p, i);
    if (p.region[i] || vertex.y > 2.9 || vertex.y < 2.2) continue;
    if (handVertices.some((hand) => hand.distanceToSquared(vertex) < CONTACT_DISTANCE ** 2)) p.region[i] = CONTACT;
  }

const isStandingFace = ({ raw, region }, face) => {
  const regions = face.map((i) => region[i]);
  const isLow = face.every((i) => raw.POSITION.data[i * 3 + 1] < 2.8);
  return (
    regions.includes(HAND) || regions.includes(CONTACT) || (isLow && regions.includes(FOREARM) && regions.includes(0))
  );
};

// ------------------------------------------------------------------ seated mesh
const seated = { POSITION: [], NORMAL: [], TEXCOORD_0: [], JOINTS_0: [], WEIGHTS_0: [] };
const seatedFaces = [];
const addSeatedVertex = (position, normal, uv, weights) => {
  const entries = [...weights]
    .filter(([, w]) => w > 0)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 4);
  while (entries.length < 4) entries.push([0, 0]);
  seated.POSITION.push(position.x, position.y, -position.z); // the encoder mirrors it back
  seated.NORMAL.push(normal.x, normal.y, -normal.z);
  seated.TEXCOORD_0.push(...uv);
  seated.JOINTS_0.push(...entries.map(([joint]) => joint));
  seated.WEIGHTS_0.push(...entries.map(([, weight]) => weight));
  return seated.POSITION.length / 3 - 1;
};

// texel at a brightness percentile among the vertices that match
const plainTexel = (p, percentile, matches) => {
  const texels = [...p.region.keys()]
    .filter((i) => matches(vertexAt(p, i), i))
    .map((i) => {
      const uv = [...p.raw.TEXCOORD_0.data.subarray(i * 2, i * 2 + 2)];
      return { uv, light: sampleColor(p.primitive, ...uv).reduce((a, b) => a + b, 0) };
    })
    .sort((a, b) => a.light - b.light);
  return texels[Math.floor(texels.length * percentile)].uv;
};
const isSkin = (p, i) => isSkinColor(p.primitive, ...p.raw.TEXCOORD_0.data.subarray(i * 2, i * 2 + 2));
const shirtTexel = plainTexel(
  part("black"),
  0.42,
  (v, i) => part("black").region[i] === 0 && v.y > 2.6 && v.y < 3 && v.x < 0,
);
const trousersTexel = plainTexel(
  part("gray"),
  0.3,
  (v, i) => part("gray").region[i] === 0 && v.y > 2.2 && v.y < 2.5 && v.x < 0,
);
// the forearms use another texture: look for its average tone in the main one
const skinTexel = (() => {
  const arm = part("skin");
  const tones = [...arm.region.keys()]
    .filter((i) => arm.region[i] === FOREARM && isSkin(arm, i))
    .map((i) => sampleColor(arm.primitive, ...arm.raw.TEXCOORD_0.data.subarray(i * 2, i * 2 + 2)));
  const tone = [0, 1, 2].map((c) => tones.reduce((sum, color) => sum + color[c], 0) / tones.length);
  const main = part("black");
  let best = { distance: Infinity, uv: [0, 0] };
  for (let u = 0; u < 512; u += 3)
    for (let v = 0; v < 512; v += 3) {
      const uv = [(u + 0.5) / 512, (v + 0.5) / 512];
      const distance = Math.hypot(...[...sampleColor(main.primitive, ...uv)].map((value, c) => value - tone[c]));
      if (distance < best.distance) best = { distance, uv };
    }
  return best.uv;
})();

/** Closes the sides of the waist: samples the body as a radius per height and angle and interpolates the gaps. */
const buildWaist = () => {
  const CENTER_X = -0.13;
  const [BOTTOM, TOP, STEP] = [2.17, 2.95, 0.03];
  const ROWS = Math.round((TOP - BOTTOM) / STEP) + 1;
  const COLUMNS = 72;
  const HEM = 2.35; // the end of the shirt, which goes over the trousers
  const size = avatar.skin.joints.length;
  const cells = Array.from({ length: ROWS * COLUMNS }, () => ({ radii: [], weights: new Float64Array(size) }));
  const at = (row, column) => cells[row * COLUMNS + ((column + COLUMNS) % COLUMNS)];

  for (const p of [part("black"), part("gray")])
    for (const i of p.region.keys()) {
      if (p.region[i]) continue;
      const vertex = vertexAt(p, i);
      const row = Math.round((vertex.y - BOTTOM) / STEP);
      if (row < 0 || row >= ROWS) continue;
      const angle = Math.atan2(-vertex.z, vertex.x - CENTER_X);
      const cell = at(row, Math.round((angle / (2 * Math.PI)) * COLUMNS));
      cell.radii.push(Math.hypot(vertex.z, vertex.x - CENTER_X));
      for (let c = 0; c < 4; c++) cell.weights[p.raw.JOINTS_0.data[i * 4 + c]] += p.raw.WEIGHTS_0.data[i * 4 + c];
    }

  for (const cell of cells) {
    cell.known = cell.radii.length > 0;
    cell.radii.sort((a, b) => a - b);
    cell.radius = cell.known ? cell.radii[Math.floor(cell.radii.length * 0.9)] : 0.4;
    const sum = cell.weights.reduce((a, b) => a + b, 0);
    if (sum) cell.weights = cell.weights.map((w) => w / sum);
    else cell.weights[jointIndex("hips")] = 1;
  }
  for (let iteration = 0; iteration < 600; iteration++)
    for (let row = 0; row < ROWS; row++)
      for (let column = 0; column < COLUMNS; column++) {
        const cell = at(row, column);
        if (cell.known) continue;
        const around = [at(row, column - 1), at(row, column + 1)];
        if (row > 0) around.push(at(row - 1, column));
        if (row < ROWS - 1) around.push(at(row + 1, column));
        cell.radius = around.reduce((sum, c) => sum + c.radius, 0) / around.length;
        cell.weights = cell.weights.map((_, k) => around.reduce((sum, c) => sum + c.weights[k], 0) / around.length);
      }

  const point = (row, column) => {
    const angle = (column / COLUMNS) * 2 * Math.PI;
    const { radius: outer, known } = at(row, column);
    const radius = outer - (known ? 0.014 : 0.002);
    return new Vector3(CENTER_X + Math.cos(angle) * radius, BOTTOM + row * STEP, Math.sin(angle) * radius);
  };
  // the gaps plus a margin tucked under the surrounding clothes
  const isGap = (row, column) => {
    for (let i = -2; i <= 3; i++)
      for (let j = -2; j <= 3; j++) if (row + i >= 0 && row + i < ROWS && !at(row + i, column + j).known) return true;
    return false;
  };
  const vertices = new Map();
  const vertex = (row, column) => {
    const key = row * COLUMNS + ((column + COLUMNS) % COLUMNS);
    if (!vertices.has(key)) {
      const tangent = point(row, column + 1).sub(point(row, column - 1));
      const rise = point(Math.min(ROWS - 1, row + 1), column).sub(point(Math.max(0, row - 1), column));
      const normal = rise.cross(tangent).normalize();
      if (normal.dot(point(row, column).sub(new Vector3(CENTER_X, BOTTOM + row * STEP, 0))) < 0) normal.negate();
      const uv = BOTTOM + row * STEP > HEM ? shirtTexel : trousersTexel;
      vertices.set(key, addSeatedVertex(point(row, column), normal, uv, at(row, column).weights.entries()));
    }
    return vertices.get(key);
  };
  for (let row = 0; row < ROWS - 1; row++)
    for (let column = 0; column < COLUMNS; column++) {
      if (!isGap(row, column)) continue;
      const [a, b, c, d] = [
        vertex(row, column),
        vertex(row, column + 1),
        vertex(row + 1, column + 1),
        vertex(row + 1, column),
      ];
      seatedFaces.push([a, c, b], [a, d, c]);
    }
};

// A relaxed hand as a distance field. x: fingers, y: back of the hand, z: thumb side
const capsule = (a, b, radiusA, radiusB = radiusA) => {
  const [start, end] = [new Vector3(...a), new Vector3(...b)];
  const axis = end.clone().sub(start);
  return (p) => {
    const t = Math.max(0, Math.min(1, p.clone().sub(start).dot(axis) / axis.lengthSq()));
    return start.clone().addScaledVector(axis, t).distanceTo(p) - (radiusA + (radiusB - radiusA) * t);
  };
};
const blend = (a, b, k) => {
  const h = Math.max(k - Math.abs(a - b), 0) / k;
  return Math.min(a, b) - (h * h * k) / 4;
};
const PALM = [
  capsule([-0.03, 0, 0], [0.03, 0, 0], 0.062, 0.058),
  capsule([0.03, 0, 0.03], [0.185, 0.008, 0.062], 0.046, 0.034),
  capsule([0.03, 0, 0], [0.195, 0.012, 0.018], 0.046, 0.036),
  capsule([0.03, 0, -0.02], [0.185, 0.008, -0.026], 0.046, 0.034),
  capsule([0.03, 0, -0.035], [0.165, 0, -0.066], 0.042, 0.03),
];
const finger = (base, length, spread, radius) => {
  const joint = [base[0] + length * 0.5, base[1] + 0.004, base[2] + spread * 0.5];
  const tip = [base[0] + length * 0.93, base[1] - length * 0.3, base[2] + spread];
  const [near, far] = [capsule(base, joint, radius, radius * 0.94), capsule(joint, tip, radius * 0.94, radius * 0.8)];
  return (p) => blend(near(p), far(p), 0.012);
};
const FINGERS = [
  finger([0.185, 0.008, 0.064], 0.2, 0.02, 0.0265),
  finger([0.195, 0.012, 0.018], 0.225, 0.006, 0.0275),
  finger([0.185, 0.008, -0.028], 0.205, -0.01, 0.0265),
  finger([0.165, 0, -0.07], 0.16, -0.024, 0.023),
];
const THUMB = [
  capsule([0.03, -0.012, 0.04], [0.105, -0.028, 0.115], 0.038, 0.031),
  capsule([0.105, -0.028, 0.115], [0.19, -0.04, 0.135], 0.031, 0.024),
];
const handDistance = (p) => {
  const palm = PALM.map((shape) => shape(p)).reduce((a, b) => blend(a, b, 0.03));
  const thumb = blend(THUMB[0](p), THUMB[1](p), 0.012);
  const fingers = FINGERS.map((shape) => blend(palm, shape(p), 0.022));
  return Math.min(...fingers, blend(palm, thumb, 0.035));
};

/** Surface nets: one vertex per cell crossed by the surface, one quad per crossed edge. */
const polygonize = (distance, min, max, step) => {
  const size = max.map((v, i) => Math.ceil((v - min[i]) / step) + 1);
  const index = (x, y, z) => (z * size[1] + y) * size[0] + x;
  const at = (x, y, z) => new Vector3(min[0] + x * step, min[1] + y * step, min[2] + z * step);
  const values = new Float64Array(size[0] * size[1] * size[2]);
  for (let z = 0; z < size[2]; z++)
    for (let y = 0; y < size[1]; y++) for (let x = 0; x < size[0]; x++) values[index(x, y, z)] = distance(at(x, y, z));

  const vertices = [];
  const cellVertex = new Map();
  const corners = [0, 1, 2, 3, 4, 5, 6, 7].map((i) => [i & 1, (i >> 1) & 1, i >> 2]);
  for (let z = 0; z < size[2] - 1; z++)
    for (let y = 0; y < size[1] - 1; y++)
      for (let x = 0; x < size[0] - 1; x++) {
        const cell = corners.map(([i, j, k]) => values[index(x + i, y + j, z + k)]);
        const sum = new Vector3();
        let crossings = 0;
        for (let a = 0; a < 8; a++)
          for (const bit of [1, 2, 4]) {
            const b = a | bit;
            if (b === a || cell[a] < 0 === cell[b] < 0) continue;
            const t = cell[a] / (cell[a] - cell[b]);
            const [from, to] = [corners[a], corners[b]].map(([i, j, k]) => at(x + i, y + j, z + k));
            sum.add(from.lerp(to, t));
            crossings++;
          }
        if (!crossings) continue;
        cellVertex.set(index(x, y, z), vertices.length);
        vertices.push(sum.divideScalar(crossings));
      }

  const faces = [];
  const axes = [
    [1, 0, 0],
    [0, 1, 0],
    [0, 0, 1],
  ];
  for (let z = 1; z < size[2] - 1; z++)
    for (let y = 1; y < size[1] - 1; y++)
      for (let x = 1; x < size[0] - 1; x++)
        axes.forEach((axis, i) => {
          const inside = values[index(x, y, z)] < 0;
          if (inside === values[index(x + axis[0], y + axis[1], z + axis[2])] < 0) return;
          const [u, v] = [axes[(i + 1) % 3], axes[(i + 2) % 3]];
          const quad = [
            [0, 0],
            [1, 0],
            [1, 1],
            [0, 1],
          ].map(([a, b]) =>
            cellVertex.get(index(x - a * u[0] - b * v[0], y - a * u[1] - b * v[1], z - a * u[2] - b * v[2])),
          );
          if (!inside) quad.reverse();
          faces.push([quad[0], quad[1], quad[2]], [quad[0], quad[2], quad[3]]);
        });
  return { vertices, faces };
};

const HAND_SCALE = 1.12;
const buildHands = () => {
  const { vertices, faces } = polygonize(handDistance, [-0.18, -0.13, -0.14], [0.45, 0.09, 0.2], 0.0105);
  const epsilon = 0.004;
  const normals = vertices.map((v) =>
    new Vector3(
      ...["x", "y", "z"].map((axis) => {
        const [a, b] = [v.clone(), v.clone()];
        a[axis] += epsilon;
        b[axis] -= epsilon;
        return handDistance(a) - handDistance(b);
      }),
    ).normalize(),
  );
  for (const suffix of ["L", "R"]) {
    // same frame as typingHand(), with the thumbs pointing at each other
    // center of the forearm where it meets the hand; the joint itself is not in the middle
    const joints = ["forearm", "hand"].map((bone) => avatar.bindPosition(`${bone}.${suffix}`));
    const arm = joints[1].clone().sub(joints[0]);
    const cuff = [...part("skin").region.keys()]
      .filter((i) => part("skin").region[i] === FOREARM)
      .map((i) => vertexAt(part("skin"), i))
      .map((v) => v.setZ(-v.z))
      .filter((v) => v.z * joints[1].z > 0)
      .filter((v) => {
        const along = v.clone().sub(joints[0]).dot(arm) / arm.lengthSq();
        return along > 0.8 && along < 1;
      });
    const wrist = cuff.reduce((sum, v) => sum.add(v), new Vector3()).divideScalar(cuff.length);
    wrist.addScaledVector(arm, 0.08);
    const { fingers, back } = handFrame(suffix);
    const thumb = new Vector3().crossVectors(fingers, back).multiplyScalar(suffix === "L" ? 1 : -1);
    const toBind = (v) =>
      new Vector3()
        .addScaledVector(fingers, v.x * HAND_SCALE)
        .addScaledVector(back, v.y * HAND_SCALE)
        .addScaledVector(thumb, v.z * HAND_SCALE);
    const [hand, tips] = [jointIndex(`hand.${suffix}`), jointIndex(`fingers.${suffix}`)];
    const ids = vertices.map((v, i) => {
      const bend = smoothstep(0.16, 0.25, v.x) * smoothstep(0.1, 0.075, v.z);
      return addSeatedVertex(toBind(v).add(wrist), toBind(normals[i]).normalize(), skinTexel, [
        [hand, 1 - bend],
        [tips, bend],
      ]);
    });
    for (const [a, b, c] of faces)
      seatedFaces.push(suffix === "L" ? [ids[a], ids[b], ids[c]] : [ids[a], ids[c], ids[b]]);
  }
};
buildWaist();
buildHands();

// ----------------------------------------------------------------- write meshes
out.meshes = [];
const extraNodes = [];
const writeMesh = (primitive, raw, faces) => {
  const used = new Map();
  const indices = faces.flat().map((i) => {
    if (!used.has(i)) used.set(i, used.size);
    return used.get(i);
  });
  const attributes = Object.entries(raw).map(([name, { data, size }]) => {
    const compact = new Float64Array(used.size * size);
    for (const [from, to] of used) for (let c = 0; c < size; c++) compact[to * size + c] = data[from * size + c];
    return [name, encodeAttribute(name, { data: compact, size, count: used.size })];
  });
  out.meshes.push({
    primitives: [
      {
        ...primitive,
        attributes: Object.fromEntries(attributes),
        indices: addAccessor(Uint16Array.from(indices), "SCALAR", 5123, indices.length, {}, { target: 34963 }),
      },
    ],
  });
  return out.meshes.length - 1;
};
// no winding swap: the export was wound for its negative scale, so mirroring the vertices already fixes it
for (const p of parts)
  writeMesh(
    p.primitive,
    p.raw,
    withoutFragments(
      p.faces.filter((face) => !isStandingFace(p, face)),
      p.raw.POSITION,
    ),
  );
for (const p of parts) {
  const standing = p.faces.filter((face) => isStandingFace(p, face));
  if (standing.length)
    extraNodes.push({ name: `${p.name}-standing`, mesh: writeMesh(p.primitive, p.raw, standing), skin: 0 });
}
const SIZES = { POSITION: 3, NORMAL: 3, TEXCOORD_0: 2, JOINTS_0: 4, WEIGHTS_0: 4 };
const seatedRaw = Object.fromEntries(
  Object.entries(seated).map(([name, data]) => [name, { data, size: SIZES[name], count: data.length / SIZES[name] }]),
);
extraNodes.push({ name: "seated", mesh: writeMesh(part("black").primitive, seatedRaw, seatedFaces), skin: 0 });

// every joint is bound with an identity rotation, only its position matters
const jointName = (joint) => source.nodes[joint].name;
const inverseBind = avatar.skin.joints.flatMap((joint) =>
  new Matrix4().setPosition(avatar.bindPosition(jointName(joint)).negate()).toArray(),
);
out.skins = [
  {
    ...avatar.skin,
    inverseBindMatrices: addAccessor(Float32Array.from(inverseBind), "MAT4", 5126, avatar.skin.joints.length),
  },
];

// idle goes first: the other seated clips are fitted relative to it
const names = [...motion.clips.keys()].sort((a, b) => (b === "idle") - (a === "idle"));
const clips = names.map((name) => [name, retarget(name, motion.clips.get(name))]);
clips.push(["sit", createSitClip(seatedPose)]);

for (const [name, { times, rotations, hips }] of clips) {
  const animation = { name, channels: [], samplers: [] };
  const allTimes = addAccessor(Float32Array.from(times), "SCALAR", 5126, times.length, {
    min: [0],
    max: [times.at(-1)],
  });
  const track = (bone, target, type, values) => {
    const output = addAccessor(Float32Array.from(values.flatMap((v) => v.toArray())), type, 5126, values.length);
    animation.samplers.push({ input: allTimes, output, interpolation: "LINEAR" });
    animation.channels.push({
      sampler: animation.samplers.length - 1,
      target: { node: avatar.byName.get(bone), path: target },
    });
  };
  track("hips", "translation", "VEC3", hips);
  for (const [bone, values] of rotations) track(bone, "rotation", "VEC4", values);
  out.animations.push(animation);
}

out.images = source.images.map((image, i) => ({
  name: image.name,
  mimeType: "image/webp",
  bufferView: addView(fs.readFileSync(path.join(temp, `${i}.webp`))),
}));
fs.rmSync(temp, { recursive: true });
out.textures = source.textures.map(({ source: image, ...texture }) => ({
  ...texture,
  extensions: { EXT_texture_webp: { source: image } },
}));

const armatureIndex = source.scenes[0].nodes[0];
const joints = new Set(avatar.skin.joints);
out.nodes = source.nodes.map((node, i) => {
  const { translation: _t, rotation: _r, scale: _s, matrix: _m, ...rest } = node;
  if (i === armatureIndex || !joints.has(i)) return rest;
  const position = avatar.bindPosition(node.name);
  const parent = avatar.parent.get(i);
  if (joints.has(parent)) position.sub(avatar.bindPosition(jointName(parent)));
  return { ...rest, translation: position.toArray() };
});
out.nodes[armatureIndex].children = [
  ...out.nodes[armatureIndex].children,
  ...extraNodes.map((node) => out.nodes.push(node) - 1),
];
out.extensionsUsed = ["EXT_texture_webp", "KHR_mesh_quantization"];
out.extensionsRequired = ["EXT_texture_webp", "KHR_mesh_quantization"];
out.buffers = [{ byteLength: offset }];

let json = Buffer.from(JSON.stringify(out));
json = Buffer.concat([json, Buffer.alloc((4 - (json.length % 4)) % 4, 0x20)]);
const header = Buffer.alloc(20);
header.write("glTF", 0);
header.writeUInt32LE(2, 4);
header.writeUInt32LE(28 + json.length + offset, 8);
header.writeUInt32LE(json.length, 12);
header.write("JSON", 16);
const binHeader = Buffer.alloc(8);
binHeader.writeUInt32LE(offset, 0);
binHeader.write("BIN\0", 4);
fs.writeFileSync(outPath, Buffer.concat([header, json, binHeader, ...chunks]));
console.log(`${outPath}: ${(fs.statSync(outPath).size / 1e6).toFixed(2)} MB`);
