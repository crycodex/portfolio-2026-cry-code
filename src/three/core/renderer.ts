import { WebGLRenderer, Vector3 } from "three";
import gsap from "gsap";
import { scene } from "./scene";
import { renderTarget } from "./renderTarget";
import { camera } from "./camera";
import { sceneWeights } from "../../animations/scenes";
import { colors } from "../common/colors";
import { threeSizes } from "../utils/sizes";

import type { Camera, Object3D, Scene } from "three";

let instance: WebGLRenderer | null = null;
let canvas: HTMLCanvasElement | null = null;
let visible = true;
let isActive = false;

const emptyVector = new Vector3();

const init = (_canvas: HTMLCanvasElement | null) => {
  if (instance) return;
  canvas = _canvas;
  instance = new WebGLRenderer({
    canvas: canvas!,
    antialias: true,
    alpha: false,
  });

  gsap.ticker.add(tick);
  threeSizes.on("resize", resize);
  resize();
};

const getInstance = () => {
  if (!instance) throw new Error("Renderer not initialized");
  return instance;
};

const resize = () => {
  if (!instance) return;
  instance.setSize(threeSizes.width, threeSizes.height, false);
  instance.setPixelRatio(Math.min(threeSizes.pixelRatio, maxPixelRatio));
};

// The canvas is covered by the regular sections between "about" and "contact"
const isAnySceneVisible = () => sceneWeights.hero > 0.001 || sceneWeights.about > 0.001 || sceneWeights.contact > 0.001;

const tick = () => {
  const shouldBeVisible = !camera.instance.position.equals(emptyVector) && isActive;

  if (canvas && shouldBeVisible !== visible) {
    canvas.style.visibility = shouldBeVisible ? "visible" : "hidden";
    visible = shouldBeVisible;
  }

  if (!instance || !shouldBeVisible || !isAnySceneVisible()) return;

  adaptQuality();

  if (sceneWeights.about > 0.001) {
    renderTarget.render();
  }

  const color = sceneWeights.contact > 0.001 ? colors.bgSecondary : colors.bgPrimary;
  instance.setClearColor(color);
  instance.render(scene.instance, camera.instance);
};

// Lower the resolution step by step on devices that can't keep up
const MIN_PIXEL_RATIO = 1;
const SAMPLE_FRAMES = 90;
const SLOW_FRAME = 1000 / 42;
let maxPixelRatio = 2;
let sampledFrames = 0;
let sampledTime = 0;
let lastFrame = 0;

const adaptQuality = () => {
  const now = performance.now();
  const frame = now - lastFrame;
  lastFrame = now;
  if (frame > 200) return; // tab switch or resumed rendering

  sampledFrames++;
  sampledTime += frame;
  if (sampledFrames < SAMPLE_FRAMES) return;

  const average = sampledTime / sampledFrames;
  sampledFrames = 0;
  sampledTime = 0;

  const current = Math.min(threeSizes.pixelRatio, maxPixelRatio);
  if (average < SLOW_FRAME || current <= MIN_PIXEL_RATIO) return;
  maxPixelRatio = Math.max(MIN_PIXEL_RATIO, current - 0.25);
  resize();
};

const compile = async () => {
  await Promise.all([compileScene(camera.instance, scene.instance), compileScene(camera.instance, renderTarget.scene)]);
};

const setIsActive = (value: boolean) => {
  isActive = value;
};

const compileScene = async (camera: Camera, sceneToCompile: Scene) => {
  if (!instance) {
    console.error("Renderer not initialized");
    return;
  }

  return new Promise<void>(async (resolve) => {
    if (!instance) {
      return;
    }

    const invisibleObjects: Object3D[] = [];
    const instancedWithOriginalCullState: [Object3D, boolean][] = [];

    sceneToCompile.traverse((child) => {
      if (child.visible === false) {
        invisibleObjects.push(child);
        child.visible = true;
      }

      if (child.frustumCulled === true) {
        instancedWithOriginalCullState.push([child, child.frustumCulled]);
        child.frustumCulled = false; // Ensure it's rendered
      }
    });

    instance.compile(sceneToCompile, camera);

    invisibleObjects.forEach((child) => (child.visible = false));
    instancedWithOriginalCullState.forEach(([child, originalState]) => {
      child.frustumCulled = originalState;
    });

    renderTarget.render();

    resolve();
  });
};

const destroy = () => {
  if (!instance) return;
  instance.dispose();
  gsap.ticker.remove(tick);
  instance = null;
  visible = true;
};

export const renderer = { init, destroy, getInstance, compile, setIsActive };
