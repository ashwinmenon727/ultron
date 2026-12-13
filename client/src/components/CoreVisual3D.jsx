import React, { useEffect, useRef, useState } from 'react';
import * as THREE from 'three';

function smoothstep(edge0, edge1, x) {
  const t = Math.max(0, Math.min(1, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

function gaussian2D(x, y, cx, cy, sx, sy) {
  const dx = (x - cx) / sx;
  const dy = (y - cy) / sy;
  return Math.exp(-0.5 * (dx * dx + dy * dy));
}

/**
 * Evaluates a point & outward normal on an original abstract sculptural human bust.
 * Kept strictly non-iconic (pure modernist topographic gallery form).
 */
function evaluateSculpturePoint(u, v) {
  // v in [-1.15, 1.12] (neck/chin -> crown), u in [-0.72*PI, +0.72*PI]
  const y = v * 1.18;

  // Horizontal width profile: slender neck -> jawline -> cheekbones -> forehead -> crown
  let rx = 0.78 * Math.sqrt(Math.max(0.06, 1 - Math.pow((v - 0.12) / 1.12, 2)));
  if (v < -0.52) {
    const jawT = smoothstep(-0.96, -0.45, v);
    rx = rx * (0.58 + 0.42 * jawT);
  }
  if (v < -0.88) {
    // Sculpted neck column flaring slightly onto gallery plinth
    const neckT = smoothstep(-1.15, -0.88, v);
    rx = 0.47 + (rx - 0.47) * neckT;
  }

  let rz = 0.86 * Math.sqrt(Math.max(0.08, 1 - Math.pow((v - 0.08) / 1.12, 2)));
  if (v < -0.85) {
    rz = Math.max(0.42, rz * (0.68 + 0.32 * smoothstep(-1.15, -0.85, v)));
  }

  const sinU = Math.sin(u);
  const cosU = Math.cos(u);
  const x = rx * sinU;
  let z = rz * cosU;

  // Sculptural facial topography only on front hemisphere
  const frontMask = smoothstep(-0.15, 0.45, cosU);
  if (frontMask > 0) {
    const nx = x / Math.max(0.25, rx);
    // Cranial dome & brow ridge
    const brow = 0.085 * gaussian2D(nx, v, 0.0, 0.33, 0.62, 0.11);
    // Subtle orbital recesses for almond eyes
    const leftSocket = -0.105 * gaussian2D(nx, v, -0.34, 0.21, 0.20, 0.085);
    const rightSocket = -0.105 * gaussian2D(nx, v, 0.34, 0.21, 0.20, 0.085);
    // Clean geometric nasal bridge & tip
    const noseBridge = 0.195 * gaussian2D(nx, v, 0.0, 0.04, 0.105, 0.21) * smoothstep(-0.19, 0.02, v);
    const noseTip = 0.075 * gaussian2D(nx, v, 0.0, -0.13, 0.125, 0.075);
    // Cheekbone planes
    const leftCheek = 0.068 * gaussian2D(nx, v, -0.52, -0.01, 0.24, 0.14);
    const rightCheek = 0.068 * gaussian2D(nx, v, 0.52, -0.01, 0.24, 0.14);
    // Subtle jaw/chin prominence & concave throat hollow
    const mouthPlane = 0.045 * gaussian2D(nx, v, 0.0, -0.36, 0.24, 0.07);
    const chinProm = 0.095 * gaussian2D(nx, v, 0.0, -0.64, 0.22, 0.13);
    const throatCut = -0.11 * gaussian2D(nx, v, 0.0, -0.96, 0.38, 0.14);

    z += frontMask * (
      brow +
      leftSocket +
      rightSocket +
      noseBridge +
      noseTip +
      leftCheek +
      rightCheek +
      mouthPlane +
      chinProm +
      throatCut
    );
  }

  return new THREE.Vector3(x, y, z);
}

function buildSculptureGeometries(lowPower = false) {
  const rings = lowPower ? 48 : 74;
  const cols = lowPower ? 52 : 76;
  const uMax = Math.PI * 0.68;

  const grid = [];
  for (let r = 0; r < rings; r += 1) {
    const v = -1.12 + (r / (rings - 1)) * 2.22;
    const row = [];
    for (let c = 0; c < cols; c += 1) {
      const u = -uMax + (c / (cols - 1)) * (uMax * 2);
      row.push(evaluateSculpturePoint(u, v));
    }
    grid.push(row);
  }

  // Approximate smooth surface normals on grid for left-white / right-red museum lighting
  const normals = [];
  for (let r = 0; r < rings; r += 1) {
    const nRow = [];
    for (let c = 0; c < cols; c += 1) {
      const pL = grid[r][Math.max(0, c - 1)];
      const pR = grid[r][Math.min(cols - 1, c + 1)];
      const pD = grid[Math.max(0, r - 1)][c];
      const pU = grid[Math.min(rings - 1, r + 1)][c];
      const tanU = new THREE.Vector3().subVectors(pR, pL);
      const tanV = new THREE.Vector3().subVectors(pU, pD);
      const n = new THREE.Vector3().crossVectors(tanU, tanV).normalize();
      if (n.lengthSq() === 0) n.set(0, 0, 1);
      nRow.push(n);
    }
    normals.push(nRow);
  }

  // Build horizontal contour LineSegments + matching initial dispersed particle targets
  const segCount = rings * (cols - 1);
  const positions = new Float32Array(segCount * 6);
  const startPositions = new Float32Array(segCount * 6);
  const normalArr = new Float32Array(segCount * 6);
  const rowRatio = new Float32Array(segCount * 2);

  const particlePositions = [];
  const particleStarts = [];
  const particleNormals = [];
  const particleSeeds = [];

  let ptr = 0;
  let ratioPtr = 0;

  for (let r = 0; r < rings; r += 1) {
    const vNorm = r / (rings - 1);
    for (let c = 0; c < cols; c += 1) {
      const p = grid[r][c];
      const n = normals[r][c];

      // Deterministic pseudo-random dispersed museum cloud coordinate
      const hashA = Math.sin(r * 12.9898 + c * 78.233) * 43758.5453;
      const hashB = Math.sin(r * 39.346 + c * 11.135) * 24634.6345;
      const randA = hashA - Math.floor(hashA);
      const randB = hashB - Math.floor(hashB);
      const theta = randA * Math.PI * 2;
      const spreadR = 1.6 + randB * 2.2;
      const sx = p.x * 1.45 + Math.cos(theta) * spreadR;
      const sy = p.y * 1.35 + (randA - 0.5) * 1.9;
      const sz = p.z - 0.7 + (randB - 0.5) * 2.4;

      if (c % 2 === 0 || !lowPower) {
        particlePositions.push(p.x, p.y, p.z);
        particleStarts.push(sx, sy, sz);
        particleNormals.push(n.x, n.y, n.z);
        particleSeeds.push(randA);
      }

      if (c < cols - 1) {
        const p2 = grid[r][c + 1];
        const n2 = normals[r][c + 1];
        const hashC = Math.sin(r * 12.9898 + (c + 1) * 78.233) * 43758.5453;
        const hashD = Math.sin(r * 39.346 + (c + 1) * 11.135) * 24634.6345;
        const randC = hashC - Math.floor(hashC);
        const randD = hashD - Math.floor(hashD);
        const theta2 = randC * Math.PI * 2;
        const spreadR2 = 1.6 + randD * 2.2;

        positions[ptr] = p.x;
        positions[ptr + 1] = p.y;
        positions[ptr + 2] = p.z;
        positions[ptr + 3] = p2.x;
        positions[ptr + 4] = p2.y;
        positions[ptr + 5] = p2.z;

        startPositions[ptr] = sx;
        startPositions[ptr + 1] = sy;
        startPositions[ptr + 2] = sz;
        startPositions[ptr + 3] = p2.x * 1.45 + Math.cos(theta2) * spreadR2;
        startPositions[ptr + 4] = p2.y * 1.35 + (randC - 0.5) * 1.9;
        startPositions[ptr + 5] = p2.z - 0.7 + (randD - 0.5) * 2.4;

        normalArr[ptr] = n.x;
        normalArr[ptr + 1] = n.y;
        normalArr[ptr + 2] = n.z;
        normalArr[ptr + 3] = n2.x;
        normalArr[ptr + 4] = n2.y;
        normalArr[ptr + 5] = n2.z;

        rowRatio[ratioPtr] = vNorm;
        rowRatio[ratioPtr + 1] = vNorm;

        ptr += 6;
        ratioPtr += 2;
      }
    }
  }

  const contourGeo = new THREE.BufferGeometry();
  contourGeo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  contourGeo.setAttribute('aStartPos', new THREE.BufferAttribute(startPositions, 3));
  contourGeo.setAttribute('normal', new THREE.BufferAttribute(normalArr, 3));
  contourGeo.setAttribute('aRow', new THREE.BufferAttribute(rowRatio, 1));

  // Inner dark stone occluder surface so orbital chin ring passes behind head cleanly without seeing back lines
  const occluderPos = [];
  const occluderIdx = [];
  for (let r = 0; r < rings; r += 1) {
    for (let c = 0; c < cols; c += 1) {
      const p = grid[r][c];
      occluderPos.push(p.x * 0.965, p.y, p.z * 0.965 - 0.02);
    }
  }
  for (let r = 0; r < rings - 1; r += 1) {
    for (let c = 0; c < cols - 1; c += 1) {
      const a = r * cols + c;
      const b = a + 1;
      const d = (r + 1) * cols + c;
      const e = d + 1;
      occluderIdx.push(a, b, d, b, e, d);
    }
  }
  const occluderGeo = new THREE.BufferGeometry();
  occluderGeo.setAttribute('position', new THREE.Float32BufferAttribute(occluderPos, 3));
  occluderGeo.setIndex(occluderIdx);

  const pointsGeo = new THREE.BufferGeometry();
  pointsGeo.setAttribute('position', new THREE.Float32BufferAttribute(particlePositions, 3));
  pointsGeo.setAttribute('aStartPos', new THREE.Float32BufferAttribute(particleStarts, 3));
  pointsGeo.setAttribute('normal', new THREE.Float32BufferAttribute(particleNormals, 3));
  pointsGeo.setAttribute('aSeed', new THREE.Float32BufferAttribute(particleSeeds, 1));

  return { contourGeo, occluderGeo, pointsGeo };
}

function buildAlmondEyeGeometry(sideSign) {
  const shape = new THREE.Shape();
  const w = 0.138;
  const h = 0.031;
  shape.moveTo(-w, -0.004 * sideSign);
  shape.quadraticCurveTo(0, h * 1.18, w, 0.012 * -sideSign);
  shape.quadraticCurveTo(0, -h * 0.92, -w, -0.004 * sideSign);
  return new THREE.ShapeGeometry(shape, 20);
}

function buildTickRingGeometry() {
  const ticks = 96;
  const radius = 0.88;
  const positions = new Float32Array(ticks * 6);
  const colors = new Float32Array(ticks * 6);
  let p = 0;

  for (let i = 0; i < ticks; i += 1) {
    const a = (i / ticks) * Math.PI * 2;
    const isMajor = i % 8 === 0;
    const isMedium = i % 4 === 0;
    const innerR = radius;
    const outerR = radius + (isMajor ? 0.085 : isMedium ? 0.052 : 0.026);
    const cosA = Math.cos(a);
    const sinA = Math.sin(a);

    positions[p] = cosA * innerR;
    positions[p + 1] = 0;
    positions[p + 2] = sinA * innerR;
    positions[p + 3] = cosA * outerR;
    positions[p + 4] = 0;
    positions[p + 5] = sinA * outerR;

    const r = isMajor ? 1.0 : 0.937;
    const g = isMajor ? 0.29 : 0.91;
    const b = isMajor ? 0.141 : 0.863;
    const dim = isMajor ? 1.0 : isMedium ? 0.62 : 0.34;
    colors[p] = r * dim;
    colors[p + 1] = g * dim;
    colors[p + 2] = b * dim;
    colors[p + 3] = r * dim;
    colors[p + 4] = g * dim;
    colors[p + 5] = b * dim;
    p += 6;
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geo.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  return geo;
}

function createLipVertices(pointsCount = 29) {
  return new Float32Array(pointsCount * 3);
}

function updateLipCurve(attr, openness, isUpper) {
  const count = attr.count;
  const halfU = 0.30;
  for (let i = 0; i < count; i += 1) {
    const t = (i / (count - 1)) * 2 - 1; // -1..1
    const u = t * halfU;
    const base = evaluateSculpturePoint(u, -0.36);
    const arch = 1 - t * t;
    const cupidBow = isUpper ? Math.sin((1 - Math.abs(t)) * Math.PI) * 0.012 : 0;
    const offset = isUpper
      ? 0.008 + openness * 0.048 * arch + cupidBow
      : -0.008 - openness * 0.068 * arch;
    attr.setXYZ(i, base.x, base.y + offset, base.z + 0.026);
  }
  attr.needsUpdate = true;
}

const CONTOUR_VERTEX_SHADER = `
  attribute float aRow;
  uniform float uAssemble;
  uniform float uTime;
  uniform float uListenAmp;
  uniform float uThinkAmp;
  uniform float uErrorAmp;
  varying vec3 vWorldNormal;
  varying float vRow;
  varying float vEnergy;

  void main() {
    vec3 pos = position;

    // Listening: radial outward ripple across contour rings
    if (uListenAmp > 0.01) {
      float wave = sin(aRow * 26.0 - uTime * 8.5) * 0.036 * uListenAmp;
      pos += normalize(vec3(pos.x, 0.0, max(0.25, pos.z))) * wave;
    }

    // Error: subtle horizontal scan glitch
    float scanEnergy = 0.0;
    if (uErrorAmp > 0.01) {
      float band = step(0.84, fract(sin(floor(aRow * 48.0) * 19.31 + floor(uTime * 14.0) * 7.13) * 43758.5));
      pos.x += band * (sin(uTime * 55.0 + aRow * 30.0) * 0.095) * uErrorAmp;
      scanEnergy = band * uErrorAmp;
    }

    // Thinking: smooth wave traveling down crown -> chin
    float thinkBand = exp(-pow((fract(aRow - uTime * 0.55) - 0.5) * 5.0, 2.0)) * uThinkAmp;

    vWorldNormal = normalize(mat3(modelMatrix) * normal);
    vRow = aRow;
    vEnergy = clamp(thinkBand + scanEnergy + uListenAmp * 0.35, 0.0, 1.0);
    gl_Position = projectionMatrix * modelViewMatrix * vec4(pos, 1.0);
  }
`;

const CONTOUR_FRAGMENT_SHADER = `
  uniform float uAssemble;
  varying vec3 vWorldNormal;
  varying float vRow;
  varying float vEnergy;

  void main() {
    vec3 n = normalize(vWorldNormal);
    vec3 leftKeyDir = normalize(vec3(-0.82, 0.22, 0.52));
    vec3 rightRimDir = normalize(vec3(0.88, -0.08, 0.34));

    float leftLit = pow(max(0.0, dot(n, leftKeyDir)), 1.08);
    float rightLit = pow(max(0.0, dot(n, rightRimDir)), 1.25);

    vec3 boneWhite = vec3(0.937, 0.910, 0.863); // #EFE8DC
    vec3 emberRed = vec3(1.0, 0.290, 0.141);    // #FF4A24
    vec3 shadowBase = vec3(0.145, 0.130, 0.118);

    vec3 col = shadowBase + boneWhite * leftLit * 0.92 + emberRed * rightLit * 1.12;
    col = mix(col, emberRed * 1.15, vEnergy * 0.55);

    // Reveal horizontal contours cleanly bottom-to-top as dispersed particles lock into place
    float revealFront = smoothstep(0.22, 0.96, uAssemble);
    float rowMask = 1.0 - smoothstep(revealFront - 0.10, revealFront + 0.10, vRow);
    float edgeFade = smoothstep(0.0, 0.08, vRow);
    float alpha = (0.35 + 0.65 * edgeFade) * smoothstep(0.18, 0.55, uAssemble) * rowMask;
    gl_FragColor = vec4(col, alpha);
  }
`;

const PARTICLE_VERTEX_SHADER = `
  attribute vec3 aStartPos;
  attribute float aSeed;
  uniform float uAssemble;
  uniform float uTime;
  uniform float uPointSize;
  varying float vScatter;

  void main() {
    float t = clamp(uAssemble, 0.0, 1.0);
    float ease = 1.0 - pow(1.0 - t, 3.0);
    float swirl = (1.0 - ease) * sin(uTime * 2.5 + aSeed * 12.0) * 0.14;
    vec3 pos = mix(aStartPos, position, ease) + vec3(swirl, (1.0 - ease) * cos(uTime * 2.0 + aSeed * 8.0) * 0.08, 0.0);
    vScatter = 1.0 - ease;
    vec4 mvPos = modelViewMatrix * vec4(pos, 1.0);
    gl_PointSize = max(1.2, uPointSize * (1.0 + vScatter * 2.1) / max(1.0, -mvPos.z));
    gl_Position = projectionMatrix * mvPos;
  }
`;

const PARTICLE_FRAGMENT_SHADER = `
  varying float vScatter;
  void main() {
    vec2 d = gl_PointCoord - vec2(0.5);
    if (dot(d, d) > 0.25) discard;
    vec3 col = mix(vec3(0.937, 0.910, 0.863), vec3(1.0, 0.290, 0.141), 0.35 + vScatter * 0.45);
    gl_FragColor = vec4(col, 0.06 + vScatter * 0.84);
  }
`;

export default function CoreVisual3D({
  state = 'idle',
  micLevel = 0,
  playbackAnalyserRef = null,
  lowPower = false
}) {
  const mountRef = useRef(null);
  const [webglReady, setWebglReady] = useState(true);

  const stateRef = useRef(state);
  stateRef.current = String(state || 'idle').toLowerCase();
  const micRef = useRef(micLevel);
  micRef.current = Number(micLevel || 0);
  const lowPowerRef = useRef(lowPower);
  lowPowerRef.current = Boolean(lowPower);
  const playbackRef = useRef(playbackAnalyserRef);
  playbackRef.current = playbackAnalyserRef;
  const hasAssembledOnceRef = useRef(false);
  const rendererRef = useRef(null);
  const assembleTriggerRef = useRef(() => {});

  useEffect(() => {
    if (rendererRef.current && mountRef.current) {
      const w = mountRef.current.clientWidth || 640;
      const h = mountRef.current.clientHeight || 520;
      rendererRef.current.setPixelRatio(lowPower ? 1 : Math.min(window.devicePixelRatio || 1, 2));
      rendererRef.current.setSize(w, h, false);
    }
  }, [lowPower]);

  useEffect(() => {
    const container = mountRef.current;
    if (!container) return undefined;

    let renderer;
    try {
      renderer = new THREE.WebGLRenderer({
        antialias: true,
        alpha: true,
        powerPreference: 'default'
      });
    } catch {
      setWebglReady(false);
      return undefined;
    }
    rendererRef.current = renderer;

    const dpr = lowPowerRef.current ? 1 : Math.min(window.devicePixelRatio || 1, 2);
    renderer.setPixelRatio(dpr);
    renderer.setClearColor(0x000000, 0);
    renderer.setSize(container.clientWidth || 640, container.clientHeight || 520, false);
    container.innerHTML = '';
    container.appendChild(renderer.domElement);

    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(
      34,
      (container.clientWidth || 640) / Math.max(1, container.clientHeight || 520),
      0.1,
      40
    );
    camera.position.set(0, 0.08, 4.35);

    const rootGroup = new THREE.Group();
    scene.add(rootGroup);

    const headGroup = new THREE.Group();
    rootGroup.add(headGroup);

    const { contourGeo, occluderGeo, pointsGeo } = buildSculptureGeometries(false);

    const occluderMat = new THREE.MeshBasicMaterial({
      color: 0x070605,
      colorWrite: true,
      depthWrite: true
    });
    const occluderMesh = new THREE.Mesh(occluderGeo, occluderMat);
    headGroup.add(occluderMesh);

    const uniforms = {
      uAssemble: { value: 0.0 },
      uTime: { value: 0.0 },
      uListenAmp: { value: 0.0 },
      uThinkAmp: { value: 0.0 },
      uErrorAmp: { value: 0.0 },
      uPointSize: { value: lowPower ? 5.0 : 6.2 }
    };

    const contourMat = new THREE.ShaderMaterial({
      vertexShader: CONTOUR_VERTEX_SHADER,
      fragmentShader: CONTOUR_FRAGMENT_SHADER,
      uniforms,
      transparent: true,
      depthTest: true
    });
    const contourLines = new THREE.LineSegments(contourGeo, contourMat);
    headGroup.add(contourLines);

    const particleMat = new THREE.ShaderMaterial({
      vertexShader: PARTICLE_VERTEX_SHADER,
      fragmentShader: PARTICLE_FRAGMENT_SHADER,
      uniforms,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending
    });
    const particleCloud = new THREE.Points(pointsGeo, particleMat);
    headGroup.add(particleCloud);

    // Glowing red almond eyes set into the sculpted sockets
    const eyeMat = new THREE.MeshBasicMaterial({
      color: 0xff4a24,
      transparent: true,
      opacity: 0.96
    });
    const eyeHaloMat = new THREE.MeshBasicMaterial({
      color: 0xff4a24,
      transparent: true,
      opacity: 0.24,
      blending: THREE.AdditiveBlending,
      depthWrite: false
    });

    const leftEyeGeo = buildAlmondEyeGeometry(-1);
    const rightEyeGeo = buildAlmondEyeGeometry(1);

    const leftEyePos = evaluateSculpturePoint(-0.34, 0.21);
    const rightEyePos = evaluateSculpturePoint(0.34, 0.21);

    const leftEye = new THREE.Group();
    leftEye.position.set(leftEyePos.x, leftEyePos.y, leftEyePos.z + 0.032);
    leftEye.rotation.y = -0.26;
    leftEye.rotation.z = 0.07;
    leftEye.add(new THREE.Mesh(leftEyeGeo, eyeMat));
    const leftHalo = new THREE.Mesh(leftEyeGeo, eyeHaloMat);
    leftHalo.scale.set(1.38, 1.85, 1);
    leftEye.add(leftHalo);

    const rightEye = new THREE.Group();
    rightEye.position.set(rightEyePos.x, rightEyePos.y, rightEyePos.z + 0.032);
    rightEye.rotation.y = 0.26;
    rightEye.rotation.z = -0.07;
    rightEye.add(new THREE.Mesh(rightEyeGeo, eyeMat));
    const rightHalo = new THREE.Mesh(rightEyeGeo, eyeHaloMat);
    rightHalo.scale.set(1.38, 1.85, 1);
    rightEye.add(rightHalo);

    headGroup.add(leftEye);
    headGroup.add(rightEye);

    // Thin articulated upper & lower lips driven by live TTS playback audio
    const upperLipGeo = new THREE.BufferGeometry();
    const lowerLipGeo = new THREE.BufferGeometry();
    const upperPos = new THREE.BufferAttribute(createLipVertices(29), 3);
    const lowerPos = new THREE.BufferAttribute(createLipVertices(29), 3);
    upperLipGeo.setAttribute('position', upperPos);
    lowerLipGeo.setAttribute('position', lowerPos);
    updateLipCurve(upperPos, 0, true);
    updateLipCurve(lowerPos, 0, false);

    const lipMat = new THREE.LineBasicMaterial({
      color: 0xefe8dc,
      transparent: true,
      opacity: 0.88
    });
    const upperLip = new THREE.Line(upperLipGeo, lipMat);
    const lowerLip = new THREE.Line(lowerLipGeo, lipMat);
    headGroup.add(upperLip);
    headGroup.add(lowerLip);

    // Orbiting chin ring of museum tick marks (passes in front of and behind the chin)
    const tickGeo = buildTickRingGeometry();
    const tickMat = new THREE.LineBasicMaterial({
      vertexColors: true,
      transparent: true,
      opacity: 0.92,
      depthTest: true
    });
    const tickRing = new THREE.LineSegments(tickGeo, tickMat);
    const tickPivot = new THREE.Group();
    tickPivot.position.set(0, -0.78, 0);
    tickPivot.rotation.set(0.24, 0, -0.08);
    tickPivot.add(tickRing);
    rootGroup.add(tickPivot);

    // Pointer tracking & assembly animation trigger
    const targetPointer = { x: 0, y: 0 };
    const currentRot = { x: 0, y: 0 };
    const initialAlreadyAssembled = hasAssembledOnceRef.current;
    hasAssembledOnceRef.current = true;
    let assembleStart = initialAlreadyAssembled ? performance.now() - 2000 : performance.now();
    const ASSEMBLE_MS = 1350;

    assembleTriggerRef.current = () => {
      assembleStart = performance.now();
      uniforms.uAssemble.value = 0;
    };

    const onPointerMove = event => {
      const rect = container.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      const nx = ((event.clientX - rect.left) / rect.width) * 2 - 1;
      const ny = ((event.clientY - rect.top) / rect.height) * 2 - 1;
      targetPointer.x = Math.max(-1, Math.min(1, nx));
      targetPointer.y = Math.max(-1, Math.min(1, ny));
    };

    const onResize = () => {
      const w = container.clientWidth || 640;
      const h = container.clientHeight || 520;
      camera.aspect = w / Math.max(1, h);
      camera.updateProjectionMatrix();
      renderer.setPixelRatio(lowPowerRef.current ? 1 : Math.min(window.devicePixelRatio || 1, 2));
      renderer.setSize(w, h, false);
    };

    window.addEventListener('pointermove', onPointerMove, { passive: true });
    window.addEventListener('resize', onResize);

    const timeDomainBuf = new Uint8Array(128);
    let nextBlinkAt = performance.now() + 2600;
    let blinkProgress = -1;
    let lastRenderAt = 0;
    let rafId = 0;

    const renderFrame = now => {
      rafId = requestAnimationFrame(renderFrame);
      if (document.hidden) return;

      const minIntervalMs = lowPowerRef.current ? 48 : 0; // ~20fps in GPU saver mode, 60fps normal
      if (minIntervalMs && now - lastRenderAt < minIntervalMs) return;
      lastRenderAt = now;

      const tSec = now * 0.001;
      uniforms.uTime.value = tSec;

      // Smooth assembly curve
      const elapsedAssemble = (now - assembleStart) / ASSEMBLE_MS;
      uniforms.uAssemble.value = Math.min(1, Math.max(0, elapsedAssemble));

      const st = stateRef.current;
      const targetListen = st === 'listening' || st === 'wake_detected' ? Math.max(0.45, Math.min(1.4, 0.45 + micRef.current * 2.2)) : 0;
      const targetThink = st === 'thinking' || st === 'processing' || st === 'executing' ? 1.0 : 0;
      const targetError = st === 'error' ? 1.0 : 0;

      uniforms.uListenAmp.value += (targetListen - uniforms.uListenAmp.value) * 0.14;
      uniforms.uThinkAmp.value += (targetThink - uniforms.uThinkAmp.value) * 0.12;
      uniforms.uErrorAmp.value += (targetError - uniforms.uErrorAmp.value) * 0.18;

      // Sample real Piper Web Audio amplitude when speaking
      let speakAmp = 0;
      const analyser = playbackRef.current?.current;
      if (analyser && st === 'speaking') {
        analyser.getByteTimeDomainData(timeDomainBuf);
        let sumSq = 0;
        for (let i = 0; i < timeDomainBuf.length; i += 1) {
          const v = (timeDomainBuf[i] - 128) / 128;
          sumSq += v * v;
        }
        speakAmp = Math.min(1, Math.sqrt(sumSq / timeDomainBuf.length) * 3.8);
      } else if (st === 'speaking') {
        speakAmp = 0.36 + 0.24 * Math.abs(Math.sin(tSec * 9.5));
      }
      updateLipCurve(upperPos, speakAmp, true);
      updateLipCurve(lowerPos, speakAmp, false);
      lipMat.color.setHex(st === 'error' || st === 'speaking' ? 0xff4a24 : 0xefe8dc);

      // Slow museum idle turn + smooth pointer tracking
      const idleYaw = Math.sin(tSec * 0.34) * 0.18;
      const idlePitch = Math.cos(tSec * 0.27) * 0.04;
      const goalYaw = idleYaw + targetPointer.x * 0.28;
      const goalPitch = idlePitch + targetPointer.y * 0.14;
      currentRot.y += (goalYaw - currentRot.y) * 0.065;
      currentRot.x += (goalPitch - currentRot.x) * 0.065;
      headGroup.rotation.y = currentRot.y;
      headGroup.rotation.x = currentRot.x;

      // Natural blinking
      if (now >= nextBlinkAt && blinkProgress < 0) {
        blinkProgress = 0;
        nextBlinkAt = now + 3200 + (Math.sin(now) * 0.5 + 0.5) * 2600;
      }
      let eyeScaleY = 1;
      if (blinkProgress >= 0) {
        blinkProgress += lowPowerRef.current ? 0.35 : 0.14;
        eyeScaleY = blinkProgress < 1 ? Math.max(0.06, Math.abs(Math.cos(blinkProgress * Math.PI))) : 1;
        if (blinkProgress >= 1) blinkProgress = -1;
      }
      leftEye.scale.y = eyeScaleY;
      rightEye.scale.y = eyeScaleY;

      const eyeOpacity = st === 'error' ? 0.45 + 0.55 * Math.sin(tSec * 36) : 0.94;
      eyeMat.opacity = eyeOpacity * (0.25 + 0.75 * uniforms.uAssemble.value);
      eyeHaloMat.opacity = (st === 'thinking' || st === 'speaking' ? 0.34 : 0.22) * uniforms.uAssemble.value;

      // Orbiting chin ring counter-rotation
      tickRing.rotation.y = tSec * (st === 'thinking' ? 0.75 : st === 'executing' ? 1.05 : 0.28);

      renderer.render(scene, camera);
    };

    rafId = requestAnimationFrame(renderFrame);

    return () => {
      cancelAnimationFrame(rafId);
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('resize', onResize);
      contourGeo.dispose();
      occluderGeo.dispose();
      pointsGeo.dispose();
      leftEyeGeo.dispose();
      rightEyeGeo.dispose();
      upperLipGeo.dispose();
      lowerLipGeo.dispose();
      tickGeo.dispose();
      occluderMat.dispose();
      contourMat.dispose();
      particleMat.dispose();
      eyeMat.dispose();
      eyeHaloMat.dispose();
      lipMat.dispose();
      tickMat.dispose();
      renderer.dispose();
      if (renderer.domElement && renderer.domElement.parentNode === container) {
        container.removeChild(renderer.domElement);
      }
      if (rendererRef.current === renderer) {
        rendererRef.current = null;
      }
    };
  }, []);

  return (
    <div
      className={`museum-core-canvas-wrap state-${String(state || 'idle').toLowerCase()}`}
      data-core-state={String(state || 'idle').toLowerCase()}
      data-low-power={lowPower ? 'true' : 'false'}
      onClick={() => {
        assembleTriggerRef.current?.();
      }}
      role="img"
      aria-label={`ULTRON 3D sculptural core: ${state}`}
      title="Click to reassemble particle sculpture"
    >
      {webglReady ? (
        <div ref={mountRef} className="museum-webgl-mount" />
      ) : (
        <div className="museum-webgl-fallback">
          <div className="fallback-face-outline">
            <span className="fallback-eye left" />
            <span className="fallback-eye right" />
          </div>
        </div>
      )}
    </div>
  );
}
