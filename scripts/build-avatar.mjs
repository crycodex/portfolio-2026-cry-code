/**
 * Rebuilds src/assets/models/avatar.glb:
 *  1. un-mirrors the geometry (the exported mesh was flipped, the badge text read backwards)
 *  2. rebuilds the skeleton in mesh space, without the negative armature scale
 *  3. retargets the original animation clips (motion source rig) onto it
 *  4. re-encodes textures as WebP and quantizes vertex attributes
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
const SEAT_FORWARD = 0.2;
const SEAT_DOWN = 0.12;
const standingArms = (name, rotations) => {
  if (!HANDS_ON_HIPS.has(name)) return;
  for (const [bone, values] of rotations) if (ARMS.test(bone)) values.forEach((value) => value.identity()); // bind pose
};

const retarget = (name, clip) => {
  const frames = Math.max(2, Math.round(clip.duration * FPS) + 1);
  const times = Array.from({ length: frames }, (_, i) => (i / (frames - 1)) * clip.duration);
  const rotations = new Map(BONES.map(([name]) => [name, []]));

  // the scene expects the standing clips centered and looking at +X
  const isStanding = HANDS_ON_HIPS.has(name);
  const first = motion.pose(SEATED.has(name) ? motion.clips.get("idle") : clip, 0)("hipsBone");
  const hipsMapping = mapping.find((bone) => bone.name === "hips");
  const forward = new Vector3(1, 0, 0).applyQuaternion(
    first.rotation.clone().multiply(hipsMapping.sourceRestInverse).multiply(hipsMapping.rest),
  );
  const seatOffset = forward.clone().setY(0).setLength(SEAT_FORWARD).setY(-SEAT_DOWN);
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
    for (const [name] of BONES) {
      const parentName = avatar.json.nodes[avatar.parent.get(avatar.byName.get(name))].name;
      const local = world.get(name).clone();
      if (world.has(parentName)) local.premultiply(world.get(parentName).clone().invert());
      const previous = rotations.get(name).at(-1);
      if (previous && previous.dot(local) < 0) local.set(-local.x, -local.y, -local.z, -local.w);
      rotations.get(name).push(local);
    }
    const position = pose("hipsBone").position;
    position.y *= hipsRatio;
    if (isStanding)
      position.set(position.x - first.position.x, position.y, position.z - first.position.z).applyQuaternion(turn);
    if (SEATED.has(name)) position.add(seatOffset);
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

const isSkinColor = (primitive, u, v) => {
  const texture = source.materials[primitive.material].pbrMetallicRoughness.baseColorTexture.index;
  const rgb = pixels[source.textures[texture].source];
  const wrap = (x) => Math.min(511, Math.floor((x - Math.floor(x)) * 512));
  const offset = (wrap(v) * 512 + wrap(u)) * 3;
  const [r, g, b] = rgb.subarray(offset, offset + 3);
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
    else if (vertex.y > 2.66) isArm = away && (skin || Math.abs(vertex.z) > 0.56 || lower.along < 0.45);
    else isArm = skin && Math.abs(vertex.z) > 0.2; // fingers, but not the badge
    region[i] = isArm ? FOREARM : 0;
    if (!isArm) {
      const hips = smoothstep(2.75, 2.45, vertex.y);
      setWeights(raw, i, [
        [jointIndex("hips"), hips],
        [jointIndex("spine"), 1 - hips],
      ]);
      // the shirt bulges out to meet the hand: flatten it
      if (vertex.y > 2.52) raw.POSITION.data[i * 3 + 2] = Math.max(-0.43, Math.min(0.43, -vertex.z));
      continue;
    }

    const forearm = smoothstep(-0.2, 0.2, lower.along);
    const isThumb = vertex.y < 2.58 && Math.abs(vertex.z) < 0.55;
    const hand = isThumb ? 1 : smoothstep(0.8, 1.1, lower.along);
    const finger = smoothstep(0.7, 1.3, palm.along);
    setWeights(raw, i, [
      [jointIndex(`upper_arm.${suffix}`), 1 - forearm],
      [jointIndex(`forearm.${suffix}`), forearm * (1 - hand)],
      [jointIndex(`hand.${suffix}`), forearm * hand * (1 - finger)],
      [jointIndex(`fingers.${suffix}`), forearm * hand * finger],
    ]);
  }
  return region;
};

// cutting the welds leaves a few loose triangles behind
const MIN_FRAGMENT_FACES = 150;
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
 * Moving the hands away leaves a hole in the clothes they were welded to. Fill it with a flattened, dark copy of the
 * removed faces that stays with the body, slightly inside of it so it is hidden while the hands rest on the hips.
 */
const WAIST = 0.4;
const patch = { POSITION: [], NORMAL: [], TEXCOORD_0: [], JOINTS_0: [], WEIGHTS_0: [], faces: [] };
const patchHole = (meshName, raw, faces) => {
  const copies = new Map();
  const copy = (i) => {
    if (copies.has(i)) return copies.get(i);
    const position = new Vector3().fromArray(raw.POSITION.data, i * 3);
    const outward = new Vector3(position.x + 0.15, 0, position.z).normalize();
    position.addScaledVector(outward, -0.07);
    position.z = Math.max(-WAIST, Math.min(WAIST, position.z));
    const hips = smoothstep(2.75, 2.45, position.y);
    patch.POSITION.push(...position);
    patch.NORMAL.push(...outward);
    patch.JOINTS_0.push(jointIndex("hips"), jointIndex("spine"), 0, 0);
    patch.WEIGHTS_0.push(hips, 1 - hips, 0, 0);
    copies.set(i, patch.POSITION.length / 3 - 1);
    return copies.get(i);
  };
  const y = (i) => raw.POSITION.data[i * 3 + 1];
  const z = (i) => Math.abs(raw.POSITION.data[i * 3 + 2]);
  for (const face of faces) {
    if (face.some((i) => y(i) > 2.68) || (meshName === "skin" && face.some((i) => z(i) > 0.66))) continue;
    patch.faces.push(face.map(copy));
  }
};
const appendPatch = (raw, kept) => {
  const offset = raw.POSITION.count;
  // any plain cloth texel: middle of the back
  let cloth = 0;
  for (let i = 0; i < offset; i++) {
    const distance = (v) =>
      Math.hypot(raw.POSITION.data[v * 3] + 0.45, raw.POSITION.data[v * 3 + 1] - 2.9, raw.POSITION.data[v * 3 + 2]);
    if (distance(i) < distance(cloth)) cloth = i;
  }
  const uv = raw.TEXCOORD_0.data.slice(cloth * 2, cloth * 2 + 2);
  const added = patch.POSITION.length / 3;
  for (const [name, attribute] of Object.entries(raw)) {
    const extra = name === "TEXCOORD_0" ? Array.from({ length: added }, () => [...uv]).flat() : patch[name];
    attribute.data = Float64Array.from([...attribute.data, ...extra]);
    attribute.count += added;
  }
  kept.push(...patch.faces.map((face) => face.map((i) => i + offset)));
};

// the shirt goes last, it receives the patches of the other meshes
const isShirt = (meshIndex) => source.nodes.find((node) => node.mesh === meshIndex).name === "black";
const meshOrder = source.meshes.map((_, i) => i).sort((a, b) => isShirt(a) - isShirt(b));
out.meshes = [];
const buildMesh = (mesh, meshIndex) => ({
  ...mesh,
  primitives: mesh.primitives.map((primitive) => {
    const raw = Object.fromEntries(
      Object.entries(primitive.attributes).map(([name, i]) => [name, read(avatarGltf, i)]),
    );
    const meshName = source.nodes.find((node) => node.mesh === meshIndex).name;
    const region = reweight(meshName, primitive, raw);
    const faces = read(avatarGltf, primitive.indices).data;
    const kept = [];
    const removed = [];
    for (let i = 0; i < faces.length; i += 3) {
      const face = Array.from(faces.subarray(i, i + 3));
      const regions = face.map((vertex) => region[vertex]);
      const isWeld = regions.includes(FOREARM) && regions.includes(0); // hand welded to the clothes
      if (regions.includes(FOREARM)) removed.push(face);
      if (!isWeld) kept.push(face);
    }
    const faceList = withoutFragments(kept, raw.POSITION);
    patchHole(meshName, raw, removed);
    if (meshName === "black") appendPatch(raw, faceList);
    // no winding swap: the export was wound for its negative scale, so mirroring the vertices already fixes it
    const data = faceList.flat();
    const count = data.length;
    const attributes = Object.entries(raw).map(([name, attribute]) => [name, encodeAttribute(name, attribute)]);
    const wide = raw.POSITION.count > 65535;
    return {
      ...primitive,
      attributes: Object.fromEntries(attributes),
      indices: addAccessor(
        (wide ? Uint32Array : Uint16Array).from(data),
        "SCALAR",
        wide ? 5125 : 5123,
        count,
        {},
        { target: 34963 },
      ),
    };
  }),
});
for (const i of meshOrder) out.meshes[i] = buildMesh(source.meshes[i], i);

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

for (const [name, clip] of motion.clips) {
  const { times, rotations, hips } = retarget(name, clip);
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
