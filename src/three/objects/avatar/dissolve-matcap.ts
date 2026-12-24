import { DoubleSide, MeshMatcapMaterial } from "three";
import progressVertex from "../../shaders/includes/avatar-progress/vertex.glsl";
import progressFragment from "../../shaders/includes/avatar-progress/fragment.glsl";
import ambientFragment from "../../shaders/includes/about-ambient.glsl";

import type { IUniform, Texture } from "three";

/** Textured matcap that dissolves along the same scan line as the hologram, instead of fading out as a whole. */
export const createDissolveMatcap = ({
  map,
  matcap,
  uniforms,
}: {
  map: Texture;
  matcap: Texture;
  uniforms: Record<"uProgress" | "uAmbientStrength", IUniform<number>>;
}) => {
  const material = new MeshMatcapMaterial({ map, matcap, transparent: true, side: DoubleSide });

  material.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, uniforms);

    shader.vertexShader = `${progressVertex}\n${shader.vertexShader}`.replace(
      "#include <project_vertex>",
      "#include <project_vertex>\n  vModelProgress = getModelProgress(transformed);",
    );

    shader.fragmentShader = `${progressFragment}\n${ambientFragment}\n${shader.fragmentShader}`
      .replace("#include <map_fragment>", "if (getProgress() < 0.5) discard;\n  #include <map_fragment>")
      .replace(
        "#include <opaque_fragment>",
        "outgoingLight = applyAmbient(outgoingLight);\n  #include <opaque_fragment>",
      );
  };
  material.customProgramCacheKey = () => "avatar-dissolve-matcap";

  return material;
};
