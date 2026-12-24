import { PerspectiveCamera, Group, Vector3, Object3D } from "three";
import { threeSizes } from "../utils/sizes";
import { isTouch } from "../../utils/observer";
import gsap from "gsap";
import { scene } from "./scene";
import { waypoints } from "../../animations/waypoints";
import { sceneWeights, sceneWeightsInOut } from "../../animations/scenes";
import { sizes } from "../../utils/sizes";
import { damp } from "../../utils/math";
import { prefersReducedMotion } from "../../utils/motion";

const PARALLAX_INTENSITY = 1;
const PARALLAX_SPEED = 0.06;
const contactPosition = {
  portrait: new Vector3(0, -5.2, 20),
  landscape: new Vector3(0, -8.5, 9),
};
const contactFocus = {
  portrait: new Vector3(0, -6.8, 0),
  landscape: new Vector3(0, -10.5, 0),
};

const instance = new PerspectiveCamera(38, window.innerWidth / window.innerHeight, 0.01, 100);

const parallaxGroup = new Group();
scene.instance.add(parallaxGroup);
parallaxGroup.add(instance);

const cursor = { x: 0, y: 0 };

const init = () => {
  threeSizes.on("resize", resize);
  resize();

  if (!isTouch() && !prefersReducedMotion()) {
    window.addEventListener("mousemove", handleMouseMove);
  }

  gsap.ticker.add(tick);
  tick();
};

const handleMouseMove = (event: MouseEvent) => {
  // the canvas is measured asynchronously, the mouse can move before that
  if (!threeSizes.width || !threeSizes.height) return;
  cursor.x = event.clientX / threeSizes.width - 0.5;
  cursor.y = event.clientY / threeSizes.height - 0.5;
};

const updateParallax = (object: Object3D) => {
  const delta = gsap.ticker.deltaRatio();
  object.position.x = damp(object.position.x, cursor.x * PARALLAX_INTENSITY, PARALLAX_SPEED, delta);
  object.position.y = damp(object.position.y, -cursor.y * PARALLAX_INTENSITY, PARALLAX_SPEED, delta);
};

const calculateContactTransform = () => {
  const isLandscape = sizes.isLandscape;
  const breakpoint = isLandscape ? "landscape" : "portrait";
  const isMd = sizes.matchMedia("md");

  const inProgress = 1 - sceneWeightsInOut.contact.in;
  const outProgress = sceneWeightsInOut.contact.out;

  instance.position.copy(contactPosition[breakpoint]);
  //instance.position.y += inProgress * (isMd ? 4 : 6);
  //instance.position.y -= outProgress * (isMd ? 4 : 6);
  if (isLandscape && isMd) {
    instance.position.y += inProgress * 4;
    instance.position.y -= outProgress * 4;
  }

  instance.lookAt(contactFocus[breakpoint]);
};

const tick = () => {
  const isContact = sceneWeights.contact > 0.001;

  if (isContact === false) {
    instance.position.copy(waypoints.position);

    if (sizes.matchMedia("md")) {
      instance.position.y -= sceneWeightsInOut.about.out * 2.75;
    }
  }

  updateParallax(parallaxGroup);

  if (isContact) {
    calculateContactTransform();
  } else {
    instance.lookAt(waypoints.focus);
  }
};

const resize = () => {
  instance.aspect = threeSizes.width / threeSizes.height;
  instance.updateProjectionMatrix();
};

const project = (point: Vector3): { x: number; y: number } => {
  const projected = point.clone();
  projected.project(instance);

  const x = projected.x * threeSizes.width * 0.5;
  const y = -projected.y * threeSizes.height * 0.5;

  return { x, y };
};

const destroy = () => {
  threeSizes.off("resize", resize);
  gsap.ticker.remove(tick);
  window.removeEventListener("mousemove", handleMouseMove);
  cursor.x = 0;
  cursor.y = 0;
};

export const camera = { cursor, init, destroy, instance, parallaxGroup, updateParallax, project };
