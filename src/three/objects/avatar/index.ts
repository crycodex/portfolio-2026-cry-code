import { resources } from "../../../utils/resources";
import { Mesh, Vector3, Euler, Group, ShaderMaterial, LinearSRGBColorSpace, SRGBColorSpace, MeshStandardMaterial } from "three";
import { scene } from "../../core/scene";
import { animations } from "./animations";
import { sceneWeights, sceneWeightsInOut } from "../../../animations/scenes";
import { clone as cloneSkeleton } from "three/examples/jsm/utils/SkeletonUtils.js";
import { face } from "./face";
import { createDissolveMatcap } from "./dissolve-matcap";
import { leftDesktop as avatarLeftDesktop } from "./left-desktop";
import matcapVertexShader from "../../shaders/avatar-matcap/vertex.glsl";
import matcapFragmentShader from "../../shaders/avatar-matcap/fragment.glsl";
import headVertexShader from "../../shaders/avatar-head/vertex.glsl";
import headFragmentShader from "../../shaders/avatar-head/fragment.glsl";
import { room } from "../room";
import gsap from "gsap";
import { aboutProgress } from "../../../animations/transitions/about";
//import { avatarHologram } from "./hologram";

import type { Material, Bone, Object3D, Texture } from "three";

let mesh: Mesh | null = null;
let rightHandBone: Bone | null = null;
let standingParts: Object3D[] = [];
let seatedPart: Object3D | null = null;

const tIdleIntensity = { value: 0 };

const slide = new Vector3();

const waypointsPosition = new Vector3();
const waypointsRotation = new Euler();
const transform = new Group();
const uniforms = { uProgress: { value: 0 }, uAmbientStrength: { value: 0 } };
const contactPosition = new Vector3(0, -13, 0);
const contactRotation = new Euler(0, -Math.PI / 2, 0);

const init = () => {
  setupMesh();
  animations.init();
  face.init();
  avatarLeftDesktop.init();
  gsap.ticker.add(tick);
};

const getMaterial = (name: string): Material | null => {
  if (name === "face") return face.getMaterial();
  if (name === "head") {
    const texture = resources.items["head-texture"];
    texture.flipY = false;
    texture.colorSpace = LinearSRGBColorSpace;
    texture.generateMipmaps = false;
    return new ShaderMaterial({
      vertexShader: headVertexShader,
      fragmentShader: headFragmentShader,
      transparent: true,
      uniforms: {
        uHeadTexture: { value: texture },
        ...uniforms,
      },
    });
  }

  const tex = resources.items["matcap-black"];
  tex.colorSpace = LinearSRGBColorSpace;
  tex.generateMipmaps = false;

  return new ShaderMaterial({
    vertexShader: matcapVertexShader,
    fragmentShader: matcapFragmentShader,
    transparent: true,
    uniforms: {
      uMatcap: { value: tex },
      ...uniforms,
    },
  });
};

const assignMatcap = (child: Mesh): boolean => {
  let tex: Texture | null = null;

  const orig = child.material as MeshStandardMaterial;
  if (orig?.map) {
    orig.map.colorSpace = SRGBColorSpace;
    const matcapTex = resources.items["matcap-white"];
    matcapTex.colorSpace = LinearSRGBColorSpace;
    
    child.material = createDissolveMatcap({ map: orig.map, matcap: matcapTex, uniforms });
    // it owns its matcap, no need to swap the shared uniform on every render
    return false;
  }

  if (child.name === "black") {
    tex = resources.items["matcap-black"];
  } else if (child.name === "gray") {
    tex = resources.items["matcap-gray"];
  } else if (child.name === "skin") {
    tex = resources.items["matcap-skin"];
  } else if (child.name === "white") {
    tex = resources.items["matcap-white"];
  }

  if (tex) {
    tex.colorSpace = LinearSRGBColorSpace;
    child.userData.matcap = tex;
    return true;
  }

  return false;
};

const setupMesh = () => {
  if (mesh) return;
  const resource = resources.items["avatar-model"];
  mesh = cloneSkeleton(resource.scene.children[0]) as Mesh;

  mesh.frustumCulled = false;

  mesh.traverse((child) => {
    if (child instanceof Mesh) {
      // Si el GLB trae su propia textura, conservar el material original
      // para que assignMatcap() pueda detectarla (fix: antes se pisaba aqui).
      const nativeMap = (child.material as MeshStandardMaterial)?.map ?? null;
      if (!nativeMap) {
        const mat = getMaterial(child.name);
        if (!mat) return;
        child.material = mat;
      }
      child.frustumCulled = false;
      child.renderOrder = child.name === "face" ? 25 : 24;

      const hasMatcap = assignMatcap(child);
      if (hasMatcap) {
        child.onBeforeRender = () => {
          // @ts-ignore
          child.material.uniforms.uMatcap.value = child.userData.matcap;
        };
      }
    }
  });

  const brain = mesh.getObjectByName("brain") as Mesh;
  if (brain) {
    mesh.remove(brain);
  }

  standingParts = mesh.children.filter((child) => child.name.endsWith("-standing"));
  seatedPart = mesh.getObjectByName("seated") ?? null;

  mesh.rotation.z = 0;

  transform.add(mesh);

  // GLTFLoader strips the dots from node names: "hand.R" becomes "handR"
  rightHandBone = (mesh.getObjectByName("handR") ?? mesh.getObjectByName("bone-right-hand") ?? null) as Bone | null;

  scene.instance.add(transform);
};

const updateHands = () => {
  const handsOnHips = animations.getHandsOnHips();
  for (const part of standingParts) part.visible = handsOnHips;
  if (seatedPart) seatedPart.visible = !handsOnHips;
};

const tick = () => {
  animations.update();
  updateHands();

  const isContact = sceneWeights.contact > 0.001;

  if (isContact) {
    if (mesh) mesh.visible = true;
    transform.position.copy(contactPosition);
    transform.rotation.copy(contactRotation);
    uniforms.uProgress.value = 0;
    uniforms.uAmbientStrength.value = 0;
    transform.visible = true;
    return;
  }

  transform.position.copy(waypointsPosition);
  transform.rotation.copy(waypointsRotation);

  // sits down away from the desk and rolls in together with the chair (the desk is at local -Z)
  transform.position.add(slide.set(0, 0, room.getChairSlide()).applyEuler(waypointsRotation));

  //uniforms.uProgress.value = sceneWeightsInOut.about.in * 1.1 - 0.1;
  uniforms.uProgress.value = aboutProgress.value * 1.1 - 0.1;
  uniforms.uAmbientStrength.value = sceneWeightsInOut.about.in;

  // fully dissolved into the hologram: skip drawing it
  if (mesh) mesh.visible = uniforms.uProgress.value < 0.999;
};

const destroy = () => {
  //mesh = null;
  //transform.clear();
  face.destroy();
  gsap.ticker.remove(tick);
};

export const avatar = {
  init,
  destroy,
  getMesh: () => mesh,
  getRightHandBone: () => rightHandBone,
  tIdleIntensity,
  waypointsPosition,
  waypointsRotation,
  uniforms,
  transform,
};
