/**
 * @file plantModel.js
 * Prozedural erzeugte 3D-Pflanzen (Basilikum, Petersilie) für die Erdoberfläche des Topfs.
 * Es werden keine zusätzlichen Modelldateien benötigt.
 */
import * as THREE from 'three';

const DRY_TINT = new THREE.Color(0xc9b25a);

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
 * Erzeugt ein Blatt mit Mittelrippe und Farbverlauf (Vertex-Farben).
 * Lokales System: Länge entlang +Z, Breite entlang X, Oberseite +Y.
 *
 * @param {object} o
 * @param {number} o.length - Blattlänge.
 * @param {number} o.width - Maximale Blattbreite.
 * @param {number} [o.base=0.6] - Rundung am Blattgrund (kleiner = runder).
 * @param {number} [o.tip=1.1] - Zuspitzung an der Spitze (größer = spitzer).
 * @param {number} [o.dome=0.2] - Nach unten gewölbte Ränder (relativ zur Breite).
 * @param {number} [o.crease=0.05] - Falz entlang der Mittelrippe (relativ zur Breite).
 * @param {number} [o.arch=0.08] - Aufwölbung in Längsrichtung (relativ zur Länge).
 * @param {number} [o.droop=0.18] - Absenkung der Spitze (relativ zur Länge).
 * @param {number} [o.teeth=0] - Anzahl Zähne pro Blattseite.
 * @param {number} [o.toothDepth=0] - Zahntiefe (relativ zur halben Breite).
 * @param {number} [o.veins=0] - Anzahl Seitennerven pro Blattseite (heller abgesetzt).
 * @param {number} [o.pucker=0] - Leichte Wölbung zwischen den Nerven (relativ zur Breite).
 * @param {THREE.Color} o.center - Farbe an der Mittelrippe.
 * @param {THREE.Color} o.edge - Farbe am Rand.
 * @returns {THREE.BufferGeometry}
 */
function createLeafGeometry(o) {
  const {
    length, width, base = 0.6, tip = 1.1, dome = 0.2, crease = 0.05, arch = 0.08,
    droop = 0.18, teeth = 0, toothDepth = 0, veins = 0, pucker = 0, center, edge
  } = o;
  const geometry = new THREE.PlaneGeometry(1, 1, veins ? 18 : 10, veins ? 32 : 20);
  const vein = edge.clone().lerp(new THREE.Color(0xd8f0b0), 0.55);
  const position = geometry.attributes.position;
  const colors = new Float32Array(position.count * 3);
  const widest = base / (base + tip);
  const peak = Math.pow(widest, base) * Math.pow(1 - widest, tip);
  const color = new THREE.Color();

  for (let i = 0; i < position.count; i++) {
    const across = position.getX(i) * 2;   // -1 … 1
    const along = position.getY(i) + 0.5;  // 0 = Stiel, 1 = Spitze
    let profile = Math.pow(along, base) * Math.pow(1 - along, tip) / peak;
    if (teeth > 0) {
      const saw = (along * teeth) % 1;
      profile *= 1 - toothDepth * saw * Math.min(1, along * 3);
    }
    const half = width * 0.5 * Math.max(profile, 0.015);
    const side = Math.abs(across);
    const x = across * half;
    const z = along * length;
    const y =
      -dome * width * side * side * profile
      - crease * width * (1 - side) * profile * 0.5
      + arch * length * Math.sin(Math.PI * along)
      - droop * length * along * along;
    // Seitennerven laufen schräg von der Mittelrippe zum Rand.
    const veinPhase = (along * veins - side * 0.9 + 10) % 1;
    const bump = veins ? Math.sin(veinPhase * Math.PI) : 0;
    position.setXYZ(i, x, y + pucker * width * bump * profile * side, z);

    color.copy(center).lerp(edge, Math.min(1, side * 0.9 + along * 0.15));
    if (veins) {
      if (side < 0.06) color.lerp(vein, 0.7);
    }
    colors.set([color.r, color.g, color.b], i * 3);
  }
  geometry.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  geometry.computeVertexNormals();
  return geometry;
}

/** Leicht verjüngter Stängel entlang einer Kurve. */
function createStem(curve, radiusBottom, radiusTop, material) {
  const segments = 20;
  const radial = 7;
  const geometry = new THREE.TubeGeometry(curve, segments, 1, radial, false);
  const position = geometry.attributes.position;
  const point = new THREE.Vector3();
  for (let s = 0; s <= segments; s++) {
    const t = s / segments;
    curve.getPointAt(t, point);
    const radius = THREE.MathUtils.lerp(radiusBottom, radiusTop, t);
    for (let k = 0; k <= radial; k++) {
      const index = s * (radial + 1) + k;
      const vx = position.getX(index) - point.x;
      const vy = position.getY(index) - point.y;
      const vz = position.getZ(index) - point.z;
      position.setXYZ(index, point.x + vx * radius, point.y + vy * radius, point.z + vz * radius);
    }
  }
  geometry.computeVertexNormals();
  return new THREE.Mesh(geometry, material);
}

/**
 * Hängt ein Blatt so an, dass es um `azimuth` gedreht nach außen zeigt und um
 * `elevation` angehoben ist. Die Neigung lässt sich später für das Welken ändern.
 */
function attachLeaf(parent, geometry, material, position, azimuth, elevation, leaves, roll = 0, petiole = null) {
  const yaw = new THREE.Group();
  yaw.position.copy(position);
  yaw.rotation.y = azimuth;
  const pitch = new THREE.Group();
  pitch.rotation.x = -elevation;
  pitch.userData.baseRotation = -elevation;
  const mesh = new THREE.Mesh(geometry, material);
  mesh.rotation.z = roll;
  pitch.add(mesh);
  if (petiole) {
    // Kurzer Blattstiel zwischen Knoten und Blattgrund.
    const stalk = new THREE.Mesh(petiole.geometry, petiole.material);
    stalk.rotation.x = Math.PI / 2;
    stalk.position.z = petiole.length / 2;
    pitch.add(stalk);
    mesh.position.z = petiole.length * 0.9;
  }
  yaw.add(pitch);
  parent.add(yaw);
  leaves.push(pitch);
  return pitch;
}

/** Richtung (Azimut) eines Vektors in der XZ-Ebene, passend zu attachLeaf. */
function azimuthOf(vector) {
  return Math.atan2(vector.x, vector.z);
}

/**
 * Basilikum (Genoveser Typ): buschige Pflanze aus mehreren Trieben mit kurzen
 * Internodien, kreuzgegenständigen, löffelartig gewölbten, glänzenden Blättern,
 * Seitentrieben in den Blattachseln und hellgrünen jungen Blättern an den Spitzen.
 * @param {number} r - Radius der Erdoberfläche.
 */
function buildBasil(r) {
  const random = createRandom(11);
  const group = new THREE.Group();
  const leaves = [];
  const leafMaterial = new THREE.MeshStandardMaterial({
    color: 0xffffff, vertexColors: true, roughness: 0.28, metalness: 0, side: THREE.DoubleSide
  });
  const stemMaterial = new THREE.MeshStandardMaterial({ color: 0x7aa84e, roughness: 0.6 });

  const mature = { center: new THREE.Color(0x3d8a30), edge: new THREE.Color(0x245d1e) };
  const young = { center: new THREE.Color(0x86cc5c), edge: new THREE.Color(0x4f9f36) };

  /** Basilikumblatt: breit-eiförmig, leicht gezähnt, nach unten gewölbt. */
  function basilLeaf(size, colors, dome = 0.3) {
    return createLeafGeometry({
      length: size, width: size * 0.78, base: 0.5, tip: 0.9, dome, crease: 0.12,
      arch: 0.14, droop: 0.24, teeth: 8, toothDepth: 0.012, veins: 6, pucker: 0.03, ...colors
    });
  }

  /** Junger Blattschopf an einer Triebspitze. */
  function addTip(point, direction, scale) {
    const az = azimuthOf(direction);
    const small = basilLeaf(r * 0.26 * scale, young, 0.4);
    const tiny = basilLeaf(r * 0.15 * scale, young, 0.45);
    attachLeaf(group, small, leafMaterial, point, az, 0.7, leaves);
    attachLeaf(group, small, leafMaterial, point, az + Math.PI, 0.7, leaves);
    attachLeaf(group, tiny, leafMaterial, point, az + Math.PI / 2, 1.0, leaves);
    attachLeaf(group, tiny, leafMaterial, point, az - Math.PI / 2, 1.0, leaves);
  }

  /** Ein Trieb mit Blattpaaren an jedem Knoten und optionalen Seitentrieben. */
  function addShoot(start, direction, length, tilt, nodes, leafScale, branchAt) {
    const dir = direction.clone().setY(0).normalize();
    const end = start.clone().addScaledVector(dir, length * tilt).setY(start.y + length);
    const mid = start.clone().addScaledVector(dir, length * tilt * 0.35).setY(start.y + length * 0.5);
    const curve = new THREE.CatmullRomCurve3([start, mid, end]);
    group.add(createStem(curve, r * 0.028 * leafScale, r * 0.014 * leafScale, stemMaterial));

    let az = azimuthOf(dir) + Math.PI / 2;
    for (let n = 0; n < nodes; n++) {
      const progress = nodes === 1 ? 1 : n / (nodes - 1);
      // Internodien werden nach oben kürzer.
      // Unterer Stängelabschnitt bleibt blattlos, damit die Pflanze über der Erde steht.
      const t = (nodes === 1 ? 0.6 : 0.46) + 0.46 * (1 - Math.pow(1 - progress, 1.4));
      const point = curve.getPointAt(t);
      const size = r * leafScale * (0.74 - 0.32 * progress) * (0.9 + random() * 0.2);
      const colors = progress > 0.7 ? young : mature;
      const elevation = 0.14 + progress * 0.45 + random() * 0.1;
      const geometry = basilLeaf(size, colors);
      const petiole = {
        length: size * 0.22,
        geometry: new THREE.CylinderGeometry(r * 0.008, r * 0.011, size * 0.22, 5),
        material: stemMaterial
      };
      attachLeaf(group, geometry, leafMaterial, point, az + (random() - 0.5) * 0.25, elevation, leaves, (random() - 0.5) * 0.3, petiole);
      attachLeaf(group, geometry, leafMaterial, point, az + Math.PI + (random() - 0.5) * 0.25, elevation, leaves, (random() - 0.5) * 0.3, petiole);

      // Seitentriebe aus den Blattachseln.
      if (branchAt.includes(n)) {
        for (const sideAz of [az + Math.PI / 4, az + Math.PI + Math.PI / 4]) {
          const sideDir = new THREE.Vector3(Math.sin(sideAz), 0, Math.cos(sideAz));
          addShoot(point.clone(), sideDir, length * 0.38, 0.8, 2, leafScale * 0.65, []);
        }
      }
      az += Math.PI / 2; // kreuzgegenständig
    }
    addTip(end, dir, leafScale);
  }

  const shoots = [
    { angle: 0.2, offset: 0.05, length: 1.4, tilt: 0.1, branch: [0, 1] },
    { angle: 1.5, offset: 0.14, length: 1.2, tilt: 0.34, branch: [1] },
    { angle: 2.8, offset: 0.12, length: 1.25, tilt: 0.3, branch: [0] },
    { angle: 4.1, offset: 0.13, length: 1.15, tilt: 0.36, branch: [1] },
    { angle: 5.3, offset: 0.12, length: 1.25, tilt: 0.32, branch: [0] }
  ];
  for (const shoot of shoots) {
    const dir = new THREE.Vector3(Math.sin(shoot.angle), 0, Math.cos(shoot.angle));
    const start = dir.clone().multiplyScalar(r * shoot.offset).setY(-0.01);
    addShoot(start, dir, r * shoot.length, shoot.tilt, 4, 1, shoot.branch);
  }

  return { group, leaves, materials: [leafMaterial] };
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
  const leafMaterial = new THREE.MeshStandardMaterial({
    color: 0xffffff, vertexColors: true, roughness: 0.55, metalness: 0, side: THREE.DoubleSide
  });
  const stemMaterial = new THREE.MeshStandardMaterial({ color: 0x74a64c, roughness: 0.65 });
  const leafletGeometry = createLeafGeometry({
    length: r * 0.32, width: r * 0.25, base: 0.9, tip: 0.7, dome: 0.1, crease: 0.04,
    arch: 0.04, droop: 0.1, teeth: 5, toothDepth: 0.3,
    center: new THREE.Color(0x3f8f3a), edge: new THREE.Color(0x24682a)
  });

  const count = 18;
  for (let i = 0; i < count; i++) {
    const angle = (i / count) * Math.PI * 2 + random() * 0.35;
    const height = r * (1.15 + random() * 0.6);
    const reach = r * (0.4 + random() * 0.6);
    const dir = new THREE.Vector3(Math.cos(angle), 0, Math.sin(angle));
    const tip = dir.clone().multiplyScalar(reach).setY(height);
    const curve = new THREE.CatmullRomCurve3([
      new THREE.Vector3(0, -0.02, 0).addScaledVector(dir, r * 0.06),
      dir.clone().multiplyScalar(reach * 0.3).setY(height * 0.6),
      tip
    ]);
    group.add(createStem(curve, r * 0.02, r * 0.011, stemMaterial));

    // Ein Endblatt und zwei Seitenfiedern, jeweils aus drei Blättchen.
    const tangent = curve.getTangentAt(1);
    const tipAzimuth = azimuthOf(tangent);
    const tipElevation = Math.asin(THREE.MathUtils.clamp(tangent.y, -1, 1)) * 0.5;
    const clusters = [
      { t: 1, spread: 0, scale: 1 },
      { t: 0.8, spread: 0.9, scale: 0.8 },
      { t: 0.8, spread: -0.9, scale: 0.8 }
    ];
    for (const cluster of clusters) {
      const point = curve.getPointAt(cluster.t * 0.999);
      for (const lobe of [-0.55, 0, 0.55]) {
        const leaf = attachLeaf(group, leafletGeometry, leafMaterial, point,
          tipAzimuth + cluster.spread + lobe, tipElevation + 0.1 - Math.abs(lobe) * 0.3, leaves);
        leaf.scale.setScalar(cluster.scale * (lobe === 0 ? 1 : 0.85));
      }
    }
  }

  return { group, leaves, materials: [leafMaterial] };
}

const BUILDERS = { basil: buildBasil, parsley: buildParsley };

/**
 * Verwaltet die Pflanze im Topf.
 *
 * @param {THREE.Scene} scene - Szene des Zwillings.
 * @param {{x: number, y: number, z: number, radius: number}} soil - Mittelpunkt und Radius der Erdoberfläche.
 * @returns {{setSpecies: (id: string | null) => void, setVitality: (value: number) => void}}
 */
export function createPlantModel(scene, soil) {
  const root = new THREE.Group();
  root.position.set(soil.x, soil.y, soil.z);
  scene.add(root);

  let current = null;
  let vitality = 1;

  function dispose(plant) {
    const materials = new Set();
    plant.group.traverse(child => {
      if (!child.isMesh) return;
      child.geometry.dispose();
      materials.add(child.material);
    });
    materials.forEach(material => material.dispose());
    root.remove(plant.group);
  }

  function applyVitality() {
    if (!current) return;
    const dryness = 1 - vitality;
    for (const material of current.materials) {
      material.color.set(0xffffff).lerp(DRY_TINT, dryness * 0.8);
    }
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
    }
  };
}
