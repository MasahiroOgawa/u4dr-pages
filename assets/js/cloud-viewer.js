// The 4-D point-cloud viewer: orbit, pan and zoom a reconstructed scene, and scrub its time.
//
// The cloud arrives as the flat interleaved buffer scripts/site/make_web_cloud.py writes --
// three float32 positions then three uint8 colours per point, 15 bytes, little-endian. It is
// read with a DataView rather than two typed-array views because the stride is not a multiple
// of 4, so a Float32Array cannot be laid over it directly.
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';

const STRIDE = 15;

function decode(buffer) {
  const n = Math.floor(buffer.byteLength / STRIDE);
  const view = new DataView(buffer);
  const position = new Float32Array(n * 3);
  const color = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) {
    const at = i * STRIDE;
    position[i * 3] = view.getFloat32(at, true);
    position[i * 3 + 1] = view.getFloat32(at + 4, true);
    position[i * 3 + 2] = view.getFloat32(at + 8, true);
    // sRGB bytes into the linear space the renderer works in, so the cloud is not washed out.
    color[i * 3] = (view.getUint8(at + 12) / 255) ** 2.2;
    color[i * 3 + 1] = (view.getUint8(at + 13) / 255) ** 2.2;
    color[i * 3 + 2] = (view.getUint8(at + 14) / 255) ** 2.2;
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(position, 3));
  geometry.setAttribute('color', new THREE.BufferAttribute(color, 3));
  return geometry;
}

async function fetchCloud(base, file) {
  const response = await fetch(`${base}/${file}`);
  if (!response.ok) throw new Error(`${file}: HTTP ${response.status}`);
  return decode(await response.arrayBuffer());
}

export async function mountCloudViewer(host, base) {
  const status = host.querySelector('[data-role="status"]');
  const say = (text) => { if (status) status.textContent = text; };
  const canvasHost = host.querySelector('[data-role="canvas"]');

  // THE PAGE MUST STAY READABLE WITHOUT WEBGL OR WITHOUT THE DATA, because the numbers and
  // the videos above it are the result and the viewer is only how you inspect it. That
  // promise covers three things that throw, not one: the manifest fetch, constructing the
  // renderer (a machine with no WebGL throws here), and the cloud fetches themselves (a 404
  // or a truncated buffer). With only the first in a try, the other two rejected the
  // returned promise with nobody listening and the status sat at "loading…" for ever.
  try {
    return await build(host, base, say, canvasHost);
  } catch (error) {
    say(`point cloud unavailable (${error.message})`);
    return null;
  }
}


async function build(host, base, say, canvasHost) {
  const response = await fetch(`${base}/cloud.json`);
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const manifest = await response.json();

  const renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
  canvasHost.appendChild(renderer.domElement);

  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(55, 1, 0.01, 1000);
  const controls = new OrbitControls(camera, renderer.domElement);
  controls.enableDamping = true;
  controls.dampingFactor = 0.08;

  const centre = new THREE.Vector3(...manifest.centre);
  const radius = manifest.radius || 1;
  // Looking slightly down the +z of the reconstruction, backed off by the scene's own radius,
  // so every sequence frames itself without a per-scene camera written into the page.
  camera.position.copy(centre).add(new THREE.Vector3(0, -0.35 * radius, -2.1 * radius));
  camera.up.set(0, -1, 0);
  controls.target.copy(centre);
  controls.minDistance = radius * 0.05;
  controls.maxDistance = radius * 12;

  const pointSize = () => Math.max(radius / 400, 0.002);
  const staticPoints = new THREE.Points(
    await fetchCloud(base, manifest.static.file),
    new THREE.PointsMaterial({ size: pointSize(), vertexColors: true, sizeAttenuation: true }),
  );
  scene.add(staticPoints);

  // The moving points are drawn larger and never thinned to nothing: they are the part of the
  // scene the method claims is in motion, and at a shared point size they vanish into the rest.
  const frames = await Promise.all(manifest.frames.map((f) => fetchCloud(base, f.file)));
  const moving = frames.length
    ? new THREE.Points(frames[0], new THREE.PointsMaterial({
      size: pointSize() * 2.4, vertexColors: true, sizeAttenuation: true,
    }))
    : null;
  if (moving) scene.add(moving);

  const resize = () => {
    const { clientWidth: w } = canvasHost;
    const h = Math.round(w * 0.6);
    renderer.setSize(w, h, false);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
  };
  new ResizeObserver(resize).observe(canvasHost);
  resize();

  const slider = host.querySelector('[data-role="time"]');
  const label = host.querySelector('[data-role="frame"]');
  let frame = 0;
  const show = (i) => {
    frame = ((i % frames.length) + frames.length) % frames.length;
    if (moving) moving.geometry = frames[frame];
    if (slider) slider.value = String(frame);
    if (label) label.textContent = `${frame + 1} / ${frames.length}`;
  };
  if (slider && frames.length) {
    slider.max = String(frames.length - 1);
    slider.addEventListener('input', () => show(Number(slider.value)));
    show(0);
  }

  let playing = frames.length > 1;
  const playButton = host.querySelector('[data-role="play"]');
  const paint = () => { if (playButton) playButton.textContent = playing ? 'Pause' : 'Play'; };
  if (playButton) {
    playButton.addEventListener('click', () => { playing = !playing; paint(); });
    paint();
  }
  host.querySelector('[data-role="reset"]')?.addEventListener('click', () => {
    camera.position.copy(centre).add(new THREE.Vector3(0, -0.35 * radius, -2.1 * radius));
    controls.target.copy(centre);
    controls.update();
  });

  let last = 0;
  renderer.setAnimationLoop((now) => {
    if (playing && frames.length > 1 && now - last > 110) { show(frame + 1); last = now; }
    controls.update();
    renderer.render(scene, camera);
  });

  say(`${manifest.static.count.toLocaleString()} points, ${frames.length} time step(s) — ${manifest.attribution}`);
  return { scene, camera, controls };
}
