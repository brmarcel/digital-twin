/**
 * @file scene.js
 * Verwaltet die Three.js-Szene, Beleuchtung, Kamera und Maussteuerung.
 */
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';

const BACKGROUND_DARK = 0x171f29;
const BACKGROUND_LIGHT = 0xeaf0f6;
const GRID_SIZE = 10;
const GRID_DIVISIONS = 20;
const GRID_HEIGHT = -1.0;
const BOTTOM_LIGHT_INTENSITY = 1.0;
// Blickrichtung der Startansicht und Rand um das eingepasste Modell (1 = randlos).
const VIEW_DIRECTION = new THREE.Vector3(0.75, 0.55, 1).normalize();
const FRAME_MARGIN = 1.04;

/**
 * Erstellt die 3D-Szene und startet die Render-Schleife.
 *
 * @returns {{
 *   scene: THREE.Scene,
 *   frameModel: (size: THREE.Vector3, center?: THREE.Vector3) => void,
 *   setTheme: (theme: string) => void,
 *   setInsets: (insets: {right?: number, bottom?: number, top?: number}) => void
 * }} Die Szene, Kameraausrichtung, Theme-Umschaltung und Platzbedarf von Overlays.
 */
export function createScene() {
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(BACKGROUND_DARK);

  const stage = document.getElementById('scene-stage');
  if (!stage) throw new Error('3D-Container #scene-stage fehlt.');

  const width = () => Math.max(1, stage.clientWidth);
  const height = () => Math.max(1, stage.clientHeight);
  const camera = new THREE.PerspectiveCamera(45, width() / height(), 0.01, 10000);
  camera.position.set(3, 2, 4);

  const renderer = new THREE.WebGLRenderer({ antialias: true });
  renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
  // Für das Sichtfenster am Wassertank (Clipping einzelner Materialien).
  renderer.localClippingEnabled = true;
  renderer.setSize(width(), height());
  stage.appendChild(renderer.domElement);

  scene.add(new THREE.HemisphereLight(0xffffff, 0x596273, 2.5));

  const sun = new THREE.DirectionalLight(0xffffff, 2.2);
  sun.position.set(3, 6, 5);
  scene.add(sun);

  const bottomLight = new THREE.DirectionalLight(0xffffff, BOTTOM_LIGHT_INTENSITY);
  bottomLight.position.set(0, -5, 0);
  scene.add(bottomLight);

  // Zwei dezente Raster mit passendem Kontrast, abhängig vom aktuellen Theme.
  const gridDark = new THREE.GridHelper(GRID_SIZE, GRID_DIVISIONS, 0x555555, 0x333333);
  const gridLight = new THREE.GridHelper(GRID_SIZE, GRID_DIVISIONS, 0xb1bdc9, 0xd5dfe8);
  for (const grid of [gridDark, gridLight]) {
    grid.position.y = GRID_HEIGHT;
    scene.add(grid);
  }

  /** Ändert ausschließlich Hintergrund und Raster; Modellmaterialien bleiben unverändert. */
  function setTheme(theme) {
    const light = theme === 'light';
    scene.background.set(light ? BACKGROUND_LIGHT : BACKGROUND_DARK);
    gridDark.visible = !light;
    gridLight.visible = light;
  }
  setTheme(document.documentElement.dataset.theme);

  const controls = new OrbitControls(camera, renderer.domElement);
  controls.enableDamping = true;
  let lastFrame = null;

  /**
   * Passt die Kamera an die bereits zentrierte, skalierte Modellgröße an.
   *
   * @param {THREE.Vector3} size - Modellabmessungen in Three.js-Einheiten.
   * @param {THREE.Vector3} [center] - Mittelpunkt des Modells (Standard: Ursprung).
   * @returns {void}
   */
  function frameModel(size, center = new THREE.Vector3()) {
    lastFrame = { size: size.clone(), center: center.clone() };
    const radius = size.length() * 0.5;

    // Exakte Einpassung: Alle Ecken der Box müssen in die von Overlays freie
    // Bildfläche passen, egal ob sie durch Höhe oder Breite begrenzt ist.
    const w = width();
    const h = height();
    const tanV = Math.tan(THREE.MathUtils.degToRad(camera.fov * 0.5));
    const tanVFree = tanV * Math.max(0.2, (h - insets.top - insets.bottom) / h);
    const tanHFree = tanV * (w / h) * Math.max(0.2, (w - insets.right) / w);

    const back = VIEW_DIRECTION.clone();             // vom Modell zur Kamera
    const right = new THREE.Vector3().crossVectors(THREE.Object3D.DEFAULT_UP, back).normalize();
    const up = new THREE.Vector3().crossVectors(back, right);
    let distance = 0;
    const corner = new THREE.Vector3();
    for (let i = 0; i < 8; i++) {
      corner.set(
        (i & 1 ? 0.5 : -0.5) * size.x,
        (i & 2 ? 0.5 : -0.5) * size.y,
        (i & 4 ? 0.5 : -0.5) * size.z
      );
      const depth = corner.dot(back);
      distance = Math.max(
        distance,
        depth + Math.abs(corner.dot(right)) / tanHFree,
        depth + Math.abs(corner.dot(up)) / tanVFree
      );
    }
    distance *= FRAME_MARGIN;

    camera.position.copy(center).addScaledVector(back, distance);
    camera.near = 0.01;
    camera.far = distance * 20;
    camera.updateProjectionMatrix();

    controls.target.copy(center);
    controls.minDistance = radius * 0.7;
    controls.maxDistance = distance * 6;
    controls.update();
  }

  // Die 3D-Bühne ist nicht mehr das komplette Browserfenster.
  // ResizeObserver berücksichtigt auch responsive Dashboard-Layoutwechsel.
  const insets = { right: 0, bottom: 0, top: 0 };

  /**
   * Verschiebt die Bildmitte nach links bzw. oben, damit Overlays rechts
   * (Sollwerte) und unten (Pflanzenauswahl) das Modell nicht verdecken.
   */
  function applyViewOffset() {
    const w = width();
    const h = height();
    camera.aspect = w / h;
    const x = insets.right < w * 0.6 ? insets.right / 2 : 0;
    const y = insets.bottom + insets.top < h * 0.6 ? (insets.bottom - insets.top) / 2 : 0;
    if (x !== 0 || y !== 0) camera.setViewOffset(w, h, x, y, w, h);
    else camera.clearViewOffset();
    camera.updateProjectionMatrix();
  }

  /**
   * @param {{right?: number, bottom?: number, top?: number}} values - Von Overlays belegte Pixel am rechten, unteren bzw. oberen Rand.
   * @returns {void}
   */
  function setInsets({ right = 0, bottom = 0, top = 0 }) {
    const next = {
      right: Math.max(0, Math.round(right)),
      bottom: Math.max(0, Math.round(bottom)),
      top: Math.max(0, Math.round(top))
    };
    if (next.right === insets.right && next.bottom === insets.bottom && next.top === insets.top) return;
    Object.assign(insets, next);
    applyViewOffset();
    // Freie Fläche hat sich geändert (z. B. Sollwerte ein-/ausgeblendet): Topf neu einpassen.
    if (lastFrame) frameModel(lastFrame.size, lastFrame.center);
  }

  // Bei Größenänderung der Bühne neu ausrichten. Der Pflanzenwechsel ändert den Zoom nie.
  let lastStageSize = '';
  const resizeObserver = new ResizeObserver(() => {
    applyViewOffset();
    renderer.setSize(width(), height());
    const stageSize = `${width()}x${height()}`;
    if (lastFrame && stageSize !== lastStageSize) frameModel(lastFrame.size, lastFrame.center);
    lastStageSize = stageSize;
  });
  resizeObserver.observe(stage);

  /** Zeichnet die Szene und aktualisiert die gedämpfte Kamerasteuerung. */
  function animate() {
    requestAnimationFrame(animate);
    controls.update();
    renderer.render(scene, camera);
  }

  animate();
  return { scene, frameModel, setTheme, setInsets };
}
