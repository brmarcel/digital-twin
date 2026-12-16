/**
 * @file plantModel.js
 * Prozedural erzeugte 3D-Pflanzen (Basilikum, Petersilie) für die Erdoberfläche des Topfs.
 * Es werden keine zusätzlichen Modelldateien benötigt.
 */
import * as THREE from 'three';

const DRY_TINT = new THREE.Color(0xa39a45);

/**
 * Deterministischer Zufallsgenerator, damit die Pflanze bei jedem Laden gleich aussieht.
 * @param {number} seed
 * @returns {() => number} Zahl im Bereich [0, 1).
 */
function createRandom(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Erzeugt ein gewölbtes Blatt. Lokales System: Länge entlang +Z, Breite entlang X, oben +Y.
 *
 * @param {object} options
 * @param {number} options.length - Blattlänge.
 * @param {number} options.width - Maximale Blattbreite.
 * @param {number} [options.cup=0.25] - Wölbung quer zur Mittelrippe (relativ zur Breite).
 * @param {number} [options.bend=0.15] - Absenkung zur Blattspitze (relativ zur Länge).
 * @param {number} [options.teeth=0] - Anzahl Zähne am Blattrand.
 * @param {number} [options.toothDepth=0] - Zahntiefe (relativ zur Breite).
 * @param {number} [options.widest=0.4] - Position der breitesten Stelle (0–1).
 * @returns {THREE.BufferGeometry}
 */
function createLeafGeometry({ length, width, cup = 0.25, bend = 0.15, teeth = 0, toothDepth = 0, widest = 0.4 }) {
  const geometry = new THREE.PlaneGeometry(1, 1, 8, 16);
  const position = geometry.attributes.position;
  const exponent = Math.log(0.5) / Math.log(widest);

  for (let i = 0; i < position.count; i++) {
    const across = position.getX(i) * 2;        // -1 … 1
    const along = position.getY(i) + 0.5;       // 0 … 1 (Stiel → Spitze)
    let profile = Math.sin(Math.PI * Math.pow(along, exponent));
    if (teeth > 0) profile *= 1 - toothDepth * Math.abs(Math.sin(along * Math.PI * teeth));
    const halfWidth = width * 0.5 * Math.max(profile, 0.02);
    const x = across * halfWidth;
    const z = along * length;
    const y = -cup * width * across * across * profile - bend * length * along * along;
    position.setXYZ(i, x, y + cup * width * 0.5 * profile, z);
  }
  geometry.computeVertexNormals();
  return geometry;
}

/**
 * Hängt ein Blatt so an, dass es um `azimuth` gedreht nach außen zeigt und um
 * `elevation` angehoben ist. Die Neigung lässt sich später für das Welken ändern.
 */
function attachLeaf(parent, geometry, material, position, azimuth, elevation, leaves) {
  const yaw = new THREE.Group();
  yaw.position.copy(position);
  yaw.rotation.y = azimuth;
  const pitch = new THREE.Group();
  pitch.rotation.x = -elevation;
  pitch.userData.baseRotation = -elevation;
  pitch.add(new THREE.Mesh(geometry, material));
  yaw.add(pitch);
  parent.add(yaw);
  leaves.push(pitch);
}

function createStem(curve, radius, material) {
  return new THREE.Mesh(new THREE.TubeGeometry(curve, 16, radius, 6, false), material);
}

/**
 * Basilikum: mehrere aufrechte Triebe mit kreuzgegenständigen, breit-ovalen, glänzenden Blättern.
 * @param {number} r - Radius der Erdoberfläche.
 */
function buildBasil(r) {
  const random = createRandom(7);
  const group = new THREE.Group();
  const leaves = [];
  const leafMaterial = new THREE.MeshStandardMaterial({ color: 0x3f9e3c, roughness: 0.42, metalness: 0, side: THREE.DoubleSide });
  const stemMaterial = new THREE.MeshStandardMaterial({ color: 0x5f8f3a, roughness: 0.7 });

  const stems = [
    { angle: 0, tilt: 0.05, height: 1.55 },
    { angle: 0.5, tilt: 0.42, height: 1.2 },
    { angle: 1.6, tilt: 0.48, height: 1.05 },
    { angle: 2.7, tilt: 0.4, height: 1.25 },
    { angle: 3.8, tilt: 0.5, height: 1.0 },
    { angle: 5.0, tilt: 0.42, height: 1.15 }
  ];

  for (const stem of stems) {
    const height = r * stem.height;
    const dir = new THREE.Vector3(Math.cos(stem.angle), 0, Math.sin(stem.angle));
    const top = dir.clone().multiplyScalar(height * stem.tilt).setY(height);
    const curve = new THREE.CatmullRomCurve3([
      new THREE.Vector3(0, -0.02, 0).addScaledVector(dir, r * 0.06),
      dir.clone().multiplyScalar(height * stem.tilt * 0.35).setY(height * 0.4),
      top
    ]);
    group.add(createStem(curve, r * 0.026, stemMaterial));

    const nodes = 4;
    for (let n = 0; n < nodes; n++) {
      const t = 0.25 + (n / (nodes - 1)) * 0.72;
      const point = curve.getPointAt(Math.min(t, 0.999));
      // Unten große, oben kleine Blätter.
      const size = r * (0.62 - 0.34 * (n / (nodes - 1))) * (0.9 + random() * 0.2);
      const geometry = createLeafGeometry({ length: size, width: size * 0.62, cup: 0.32, bend: 0.22, widest: 0.38 });
      const base = stem.angle + (n % 2) * Math.PI / 2 + (random() - 0.5) * 0.3;
      const elevation = 0.15 + (n / nodes) * 0.55;
      attachLeaf(group, geometry, leafMaterial, point, base, elevation, leaves);
      attachLeaf(group, geometry, leafMaterial, point, base + Math.PI, elevation, leaves);
    }

    // Junger Blattschopf an der Triebspitze.
    const tipGeometry = createLeafGeometry({ length: r * 0.22, width: r * 0.14, cup: 0.4, bend: 0.05, widest: 0.4 });
    for (let k = 0; k < 4; k++) {
      attachLeaf(group, tipGeometry, leafMaterial, top, stem.angle + k * Math.PI / 2, 1.0, leaves);
    }
  }

  return { group, leaves, leafMaterial, baseColor: leafMaterial.color.clone() };
}

/**
 * Glatte Petersilie: viele lange, bogig nach außen wachsende Blattstiele mit
 * dreiteiligen, gezähnten Fiederblättchen.
 * @param {number} r - Radius der Erdoberfläche.
 */
function buildParsley(r) {
  const random = createRandom(23);
  const group = new THREE.Group();
  const leaves = [];
  const leafMaterial = new THREE.MeshStandardMaterial({ color: 0x2f7f34, roughness: 0.62, metalness: 0, side: THREE.DoubleSide });
  const stemMaterial = new THREE.MeshStandardMaterial({ color: 0x6a9a45, roughness: 0.7 });
  const leafletGeometry = createLeafGeometry({
    length: r * 0.2, width: r * 0.15, cup: 0.12, bend: 0.08, teeth: 5, toothDepth: 0.22, widest: 0.55
  });

  const count = 16;
  for (let i = 0; i < count; i++) {
    const angle = (i / count) * Math.PI * 2 + random() * 0.35;
    const height = r * (0.9 + random() * 0.65);
    const reach = r * (0.25 + random() * 0.45);
    const dir = new THREE.Vector3(Math.cos(angle), 0, Math.sin(angle));
    const tip = dir.clone().multiplyScalar(reach).setY(height);
    const curve = new THREE.CatmullRomCurve3([
      new THREE.Vector3(0, -0.02, 0).addScaledVector(dir, r * 0.05),
      dir.clone().multiplyScalar(reach * 0.3).setY(height * 0.6),
      tip
    ]);
    group.add(createStem(curve, r * 0.012, stemMaterial));

    // Ein Endblatt und zwei Seitenfiedern, jeweils aus drei Blättchen.
    const tangent = curve.getTangentAt(1);
    const tipAzimuth = Math.atan2(tangent.x, tangent.z);
    const tipElevation = Math.asin(THREE.MathUtils.clamp(tangent.y, -1, 1)) * 0.5;
    const clusters = [
      { t: 1, spread: 0, scale: 1 },
      { t: 0.8, spread: 0.9, scale: 0.8 },
      { t: 0.8, spread: -0.9, scale: 0.8 }
    ];
    for (const cluster of clusters) {
      const point = curve.getPointAt(cluster.t * 0.999);
      for (const lobe of [-0.55, 0, 0.55]) {
        attachLeaf(group, leafletGeometry, leafMaterial, point,
          tipAzimuth + cluster.spread + lobe, tipElevation + 0.1 - Math.abs(lobe) * 0.3, leaves);
        const last = leaves[leaves.length - 1];
        last.scale.setScalar(cluster.scale * (lobe === 0 ? 1 : 0.85));
      }
    }
  }

  return { group, leaves, leafMaterial, baseColor: leafMaterial.color.clone() };
}

const BUILDERS = { basil: buildBasil, parsley: buildParsley };

/**
 * Verwaltet die Pflanze im Topf.
 *
 * @param {THREE.Scene} scene - Szene des Zwillings.
 * @param {{x: number, y: number, z: number, radius: number}} soil - Mittelpunkt und Radius der Erdoberfläche.
 * @returns {{setSpecies: (id: string | null) => void, setVitality: (value: number) => void, getBox: () => THREE.Box3}}
 */
export function createPlantModel(scene, soil) {
  const root = new THREE.Group();
  root.position.set(soil.x, soil.y, soil.z);
  scene.add(root);

  let current = null;
  let vitality = 1;

  function dispose(plant) {
    plant.group.traverse(child => {
      if (child.isMesh) child.geometry.dispose();
    });
    plant.leafMaterial.dispose();
    root.remove(plant.group);
  }

  function applyVitality() {
    if (!current) return;
    const dryness = 1 - vitality;
    current.leafMaterial.color.copy(current.baseColor).lerp(DRY_TINT, dryness * 0.75);
    for (const leaf of current.leaves) {
      leaf.rotation.x = leaf.userData.baseRotation + dryness * 0.7;
    }
  }

  return {
    /** @param {string | null} id - 'basil', 'parsley' oder null für einen leeren Topf. */
    setSpecies(id) {
      if (current) dispose(current);
      current = null;
      const build = BUILDERS[id];
      if (!build) return;
      current = build(soil.radius);
      root.add(current.group);
      applyVitality();
    },
    /** @param {number} value - 1 = vital, 0 = stark welk (z. B. bei zu trockener Erde). */
    setVitality(value) {
      vitality = THREE.MathUtils.clamp(value, 0, 1);
      applyVitality();
    },
    getBox() {
      return new THREE.Box3().setFromObject(root);
    }
  };
}
