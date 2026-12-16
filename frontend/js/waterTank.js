/**
 * @file waterTank.js
 * Wasserstand im 3D-Modell: halbtransparentes Sichtfenster am Tank und ein
 * Wasserkörper, der mit dem gemessenen Füllstand steigt und fällt.
 *
 * Alle Maße in CAD-Einheiten (cm, Z = Höhe) von models/plant-pot-model.obj.
 * Die Umrisse wurden aus Schnitten durch das Modell gewonnen. Wird das Modell
 * geändert, müssen TANK und die Umrisse angepasst werden.
 *   - Becken: 0,5–4,5 cm, über die ganze Grundfläche unter dem Pflanzeinsatz
 *   - Kammer: 4,5–12,3 cm, sichelförmig rechts neben dem Pflanzeinsatz
 */
import * as THREE from 'three';

export const TANK = Object.freeze({
  floor: 0.5,        // Tankboden
  basinTop: 4.5,     // Oberkante Becken = Boden des Pflanzeinsatzes
  ceiling: 12.3,     // Tankdecke
  full: 11.5,        // 100 % – etwas unter der Tankdecke
  windowFromX: 4.8   // Alles rechts davon (Kammerbereich) wird zum Sichtfenster
});

/** Innenumriss des Beckens (Schnitt bei z = 2,5 cm). */
const BASIN_OUTLINE = [
  [3.50, 8.75], [0.00, 8.75], [-0.10, 8.75], [-1.24, 8.65], [-1.62, 8.60], [-2.73, 8.30],
  [-3.10, 8.18], [-4.14, 7.69], [-4.49, 7.51], [-5.43, 6.85], [-5.73, 6.61], [-6.54, 5.80],
  [-6.80, 5.51], [-7.45, 4.56], [-7.65, 4.23], [-8.14, 3.19], [-8.27, 2.83], [-8.57, 1.72],
  [-8.64, 1.34], [-8.74, 0.19], [-8.74, -0.19], [-8.64, -1.34], [-8.57, -1.72], [-8.27, -2.83],
  [-8.14, -3.19], [-7.65, -4.23], [-7.45, -4.56], [-6.80, -5.51], [-6.54, -5.80], [-5.73, -6.61],
  [-5.43, -6.85], [-4.49, -7.51], [-4.14, -7.69], [-3.10, -8.18], [-2.73, -8.30], [-1.62, -8.60],
  [-1.24, -8.65], [-0.10, -8.75], [0.00, -8.75], [3.50, -8.75], [7.00, -8.75], [7.76, -8.68],
  [8.52, -8.62], [9.26, -8.42], [9.99, -8.22], [10.68, -7.90], [11.38, -7.58], [12.00, -7.14],
  [12.62, -6.70], [13.16, -6.16], [13.70, -5.62], [14.14, -5.00], [14.58, -4.38], [14.90, -3.68],
  [15.22, -2.99], [15.42, -2.26], [15.62, -1.52], [15.68, -0.76], [15.75, 0.00], [15.68, 0.76],
  [15.62, 1.52], [15.42, 2.26], [15.22, 2.99], [14.90, 3.68], [14.58, 4.38], [14.14, 5.00],
  [13.70, 5.62], [13.16, 6.16], [12.62, 6.70], [12.00, 7.14], [11.38, 7.58], [10.68, 7.90],
  [9.99, 8.22], [9.26, 8.42], [8.52, 8.62], [7.76, 8.68], [7.00, 8.75]
];

/** Innenumriss der sichelförmigen Kammer (Schnitt bei z = 8 cm). */
const CHAMBER_OUTLINE = [
  [9.06, -3.57], [9.29, -2.94], [9.53, -2.01], [9.65, -1.38], [9.73, -0.42], [9.74, 0.22],
  [9.66, 1.18], [9.58, 1.81], [9.34, 2.74], [9.15, 3.35], [8.76, 4.23], [8.48, 4.81],
  [7.95, 5.61], [7.58, 6.13], [6.92, 6.83], [6.48, 7.29], [5.71, 7.87], [5.20, 8.25],
  [6.26, 8.25], [7.00, 8.25], [7.58, 8.20], [8.48, 8.12], [9.04, 7.97], [9.91, 7.72],
  [10.44, 7.47], [11.24, 7.08], [11.72, 6.74], [12.44, 6.20], [12.86, 5.79], [13.46, 5.13],
  [13.80, 4.65], [14.27, 3.89], [14.52, 3.36], [14.85, 2.52], [15.01, 1.96], [15.17, 1.08],
  [15.23, 0.49], [15.23, -0.40], [15.19, -0.99], [15.02, -1.87], [14.88, -2.44], [14.55, -3.27],
  [14.32, -3.81], [14.31, -3.82], [13.87, -4.54], [13.50, -5.08], [12.93, -5.70], [12.48, -6.17],
  [11.81, -6.67], [11.27, -7.06], [10.52, -7.43], [9.93, -7.71], [9.12, -7.94], [8.49, -8.11],
  [7.65, -8.19], [7.00, -8.25], [6.01, -8.25], [5.20, -8.25], [5.71, -7.87], [6.43, -7.33],
  [6.89, -6.88], [7.51, -6.22], [7.89, -5.71], [8.39, -4.96], [8.70, -4.39]
];

const ANIMATION_MS = 900;
/** Abstand der Clipping-Ebenen zu Tankboden/-decke in cm. */
const CLIP_CLEARANCE = 0.08;

/** Leicht verkleinerter Umriss, damit das Wasser nicht mit den Wänden flimmert. */
function createShape(outline, inset = 0.06) {
  const cx = outline.reduce((sum, p) => sum + p[0], 0) / outline.length;
  const cy = outline.reduce((sum, p) => sum + p[1], 0) / outline.length;
  const shape = new THREE.Shape();
  outline.forEach(([x, y], index) => {
    const dx = x - cx;
    const dy = y - cy;
    const length = Math.hypot(dx, dy) || 1;
    const px = x - (dx / length) * inset;
    const py = y - (dy / length) * inset;
    if (index === 0) shape.moveTo(px, py);
    else shape.lineTo(px, py);
  });
  shape.closePath();
  return shape;
}

/** Prisma mit Höhe 1 ab z = 0; die Füllhöhe wird über scale.z eingestellt. */
function createWaterPrism(outline, material, baseZ) {
  const geometry = new THREE.ExtrudeGeometry(createShape(outline), { depth: 1, bevelEnabled: false, curveSegments: 1 });
  const mesh = new THREE.Mesh(geometry, material);
  mesh.position.z = baseZ;
  mesh.renderOrder = 1;
  return mesh;
}

/**
 * Baut Sichtfenster und Wasserkörper in das OBJ-Objekt ein. Aufruf erst, wenn das
 * Objekt endgültig positioniert und skaliert in der Szene liegt (Clipping in Weltkoordinaten).
 * Der Renderer braucht `localClippingEnabled = true`.
 *
 * @param {THREE.Object3D} object - Geladenes OBJ; Geometrie in CAD-Koordinaten.
 * @param {THREE.Material} potMaterial - Material des Topfs (Farbe für das Fenster).
 * @returns {{updateWaterLevel: (percent: number | null) => void}}
 */
export function addWaterTank(object, potMaterial) {
  const glassMaterial = new THREE.MeshStandardMaterial({
    color: potMaterial.color.clone().offsetHSL(0, 0, 0.12),
    roughness: 0.15,
    metalness: 0,
    transparent: true,
    opacity: 0.28,
    depthWrite: false,
    side: THREE.DoubleSide
  });

  // Sichtfenster per Clipping: Der Bereich rechts von windowFromX zwischen
  // Tankboden und Tankdecke wird aus dem matten Topf ausgeschnitten und von
  // einer zweiten, halbtransparenten Kopie derselben Geometrie gezeigt.
  // Clipping-Ebenen arbeiten in Weltkoordinaten: CAD-X bleibt X, CAD-Z wird Y.
  object.updateMatrixWorld(true);
  const windowX = object.localToWorld(new THREE.Vector3(TANK.windowFromX, 0, 0)).x;
  // Die Ebenen liegen bewusst knapp neben Tankboden und Tankdecke: Flächen, die
  // genau auf einer Clipping-Ebene liegen, flackern sonst beim Drehen.
  const bottomY = object.localToWorld(new THREE.Vector3(0, 0, TANK.floor - CLIP_CLEARANCE)).y;
  const topY = object.localToWorld(new THREE.Vector3(0, 0, TANK.ceiling - CLIP_CLEARANCE)).y;

  // Matt: weggeschnitten wird nur, was rechts UND zwischen Boden und Decke liegt.
  potMaterial.clippingPlanes = [
    new THREE.Plane(new THREE.Vector3(-1, 0, 0), windowX),  // rechts vom Fenster
    new THREE.Plane(new THREE.Vector3(0, -1, 0), bottomY),  // über dem Tankboden
    new THREE.Plane(new THREE.Vector3(0, 1, 0), -topY)      // unter der Tankdecke
  ];
  potMaterial.clipIntersection = true;
  // Glas: sichtbar bleibt nur genau dieser Bereich.
  glassMaterial.clippingPlanes = [
    new THREE.Plane(new THREE.Vector3(1, 0, 0), -windowX),
    new THREE.Plane(new THREE.Vector3(0, -1, 0), topY),
    new THREE.Plane(new THREE.Vector3(0, 1, 0), -bottomY)
  ];

  const meshes = [];
  object.traverse(child => { if (child.isMesh) meshes.push(child); });
  for (const mesh of meshes) {
    const glass = new THREE.Mesh(mesh.geometry, glassMaterial);
    glass.renderOrder = 2;
    mesh.parent.add(glass);
  }

  const waterMaterial = new THREE.MeshPhysicalMaterial({
    color: 0x3ea6e8,
    roughness: 0.08,
    metalness: 0,
    transparent: true,
    opacity: 0.72,
    side: THREE.DoubleSide
  });
  // Kleiner Abstand zum Tankboden verhindert Flimmern (Z-Fighting) mit dem Boden.
  const basin = createWaterPrism(BASIN_OUTLINE, waterMaterial, TANK.floor + 0.04);
  const chamber = createWaterPrism(CHAMBER_OUTLINE, waterMaterial, TANK.basinTop);
  object.add(basin, chamber);

  let shown = 0;
  let animation = null;

  /** Setzt die Wasserhöhe in cm über dem Tankboden. */
  function applyHeight(height) {
    const basinFill = THREE.MathUtils.clamp(height - 0.04, 0, TANK.basinTop - TANK.floor - 0.08);
    const chamberFill = THREE.MathUtils.clamp(height - (TANK.basinTop - TANK.floor), 0, TANK.full - TANK.basinTop);
    basin.visible = basinFill > 0.01;
    chamber.visible = chamberFill > 0.01;
    basin.scale.z = Math.max(basinFill, 0.001);
    chamber.scale.z = Math.max(chamberFill, 0.001);
  }
  applyHeight(0);

  return {
    /**
     * @param {number | null} percent - Füllstand 0–100 % (linear über die Höhe), null = unbekannt.
     * @returns {void}
     */
    updateWaterLevel(percent) {
      const target = typeof percent === 'number' && Number.isFinite(percent)
        ? THREE.MathUtils.clamp(percent, 0, 100) / 100 * (TANK.full - TANK.floor)
        : 0;
      if (animation) cancelAnimationFrame(animation);
      const start = shown;
      const startTime = performance.now();
      const step = now => {
        const t = Math.min(1, (now - startTime) / ANIMATION_MS);
        shown = start + (target - start) * (1 - Math.pow(1 - t, 3));
        applyHeight(shown);
        animation = t < 1 ? requestAnimationFrame(step) : null;
      };
      animation = requestAnimationFrame(step);
    }
  };
}
