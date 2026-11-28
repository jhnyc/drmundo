import * as THREE from 'three';
import { CHAMPION_LIST, getChampionConfig } from '../shared/champions/index.js';
import { championRigs, getCachedProjectileTemplate, getCachedZoneMeshTemplate } from './champion.js';
import { camera, renderer, scene, textureLoader, viewportHeight, vfxTextures } from './scene.js';
import { state } from './state.js';
const activeProjectileMeshes = new Map();
const activeGroundZoneMeshes = new Map();
const transientVfx = [];
const seenProjIds = new Set();
const seenZoneIds = new Set();
// Cached champion VFX textures keyed by URL
const champTextureCache = new Map();
// Retain prewarmed materials so Three.js WebGLPrograms refcounts stay > 0 permanently
const prewarmedVfxMats = [];
/**
 * Create a single-pass transparent MeshBasicMaterial so DoubleSide VFX quads
 * never trigger Three.js two-pass BackSide/FrontSide shader splits at runtime.
 */
function createVfxBasicMat(params) {
    return new THREE.MeshBasicMaterial({
        transparent: true,
        side: THREE.DoubleSide,
        depthWrite: false,
        forceSinglePass: true,
        ...params
    });
}
// Single pooled THREE.Points particle system for all rock debris (1 draw call, zero allocations)
const MAX_DEBRIS = 96;
const debrisPositions = new Float32Array(MAX_DEBRIS * 3);
const debrisVelocities = new Float32Array(MAX_DEBRIS * 3);
const debrisAges = new Float32Array(MAX_DEBRIS);
const debrisDurations = new Float32Array(MAX_DEBRIS);
let debrisActiveCount = 0;
for (let i = 0; i < MAX_DEBRIS; i++) {
    debrisPositions[i * 3 + 1] = -9999;
}
const debrisGeo = new THREE.BufferGeometry();
const debrisPosAttr = new THREE.BufferAttribute(debrisPositions, 3);
debrisPosAttr.setUsage(THREE.DynamicDrawUsage);
debrisGeo.setAttribute('position', debrisPosAttr);
const debrisMat = new THREE.PointsMaterial({
    color: 0xc2b0d8,
    size: 26,
    sizeAttenuation: true,
    transparent: true,
    opacity: 0.9,
    depthWrite: false
});
const debrisPoints = new THREE.Points(debrisGeo, debrisMat);
debrisPoints.frustumCulled = false;
debrisPoints.visible = false;
scene.add(debrisPoints);
// Single pooled GPU Points system for all sparkles & ghost orbs (1 draw call, zero runtime allocations)
const MAX_SPARKLES = 192;
const sparklePositions = new Float32Array(MAX_SPARKLES * 3);
const sparkleVelocities = new Float32Array(MAX_SPARKLES * 3);
const sparkleColors = new Float32Array(MAX_SPARKLES * 3);
const sparkleSizes = new Float32Array(MAX_SPARKLES);
const sparkleBaseSizes = new Float32Array(MAX_SPARKLES);
const sparkleAlphas = new Float32Array(MAX_SPARKLES);
const sparkleAges = new Float32Array(MAX_SPARKLES);
const sparkleDurations = new Float32Array(MAX_SPARKLES);
const sparkleKinds = new Uint8Array(MAX_SPARKLES); // 0 = sparkle, 1 = ghost orb
let sparkleActiveCount = 0;
for (let i = 0; i < MAX_SPARKLES; i++) {
    sparklePositions[i * 3 + 1] = -9999;
}
const sparkleGeo = new THREE.BufferGeometry();
const sparklePosAttr = new THREE.BufferAttribute(sparklePositions, 3);
sparklePosAttr.setUsage(THREE.DynamicDrawUsage);
const sparkleColorAttr = new THREE.BufferAttribute(sparkleColors, 3);
sparkleColorAttr.setUsage(THREE.DynamicDrawUsage);
const sparkleSizeAttr = new THREE.BufferAttribute(sparkleSizes, 1);
sparkleSizeAttr.setUsage(THREE.DynamicDrawUsage);
const sparkleAlphaAttr = new THREE.BufferAttribute(sparkleAlphas, 1);
sparkleAlphaAttr.setUsage(THREE.DynamicDrawUsage);
sparkleGeo.setAttribute('position', sparklePosAttr);
sparkleGeo.setAttribute('aColor', sparkleColorAttr);
sparkleGeo.setAttribute('aSize', sparkleSizeAttr);
sparkleGeo.setAttribute('aAlpha', sparkleAlphaAttr);
const _tempColor = new THREE.Color();
const sparkleUniforms = {
    uScale: {
        value: (viewportHeight * renderer.getPixelRatio() * 0.5) /
            Math.tan(THREE.MathUtils.degToRad(camera.fov * 0.5))
    },
    uMap: { value: null },
    uHasMap: { value: 0 }
};
export function updateVfxViewportScale(height, pixelRatio) {
    sparkleUniforms.uScale.value =
        (height * pixelRatio * 0.5) / Math.tan(THREE.MathUtils.degToRad(camera.fov * 0.5));
}
const sparkleShaderMat = new THREE.ShaderMaterial({
    uniforms: sparkleUniforms,
    vertexShader: `
    attribute vec3 aColor;
    attribute float aSize;
    attribute float aAlpha;
    uniform float uScale;
    varying vec3 vColor;
    varying float vAlpha;
    void main() {
      vColor = aColor;
      vAlpha = aAlpha;
      vec4 mvPosition = modelViewMatrix * vec4(position, 1.0);
      gl_PointSize = aSize * uScale / max(1.0, -mvPosition.z);
      gl_Position = projectionMatrix * mvPosition;
    }
  `,
    fragmentShader: `
    uniform sampler2D uMap;
    uniform float uHasMap;
    varying vec3 vColor;
    varying float vAlpha;
    void main() {
      if (vAlpha <= 0.005) discard;
      vec2 uv = gl_PointCoord;
      float dist = length(uv - vec2(0.5));
      if (dist > 0.5) discard;
      vec4 tex = uHasMap > 0.5
        ? texture2D(uMap, vec2(uv.x, 1.0 - uv.y))
        : vec4(1.0, 1.0, 1.0, 1.0 - smoothstep(0.12, 0.5, dist));
      float alpha = tex.a * vAlpha;
      if (alpha <= 0.005) discard;
      gl_FragColor = vec4(tex.rgb * vColor, alpha);
    }
  `,
    transparent: true,
    blending: THREE.AdditiveBlending,
    depthWrite: false
});
const sparklePoints = new THREE.Points(sparkleGeo, sparkleShaderMat);
sparklePoints.frustumCulled = false;
sparklePoints.visible = false;
scene.add(sparklePoints);
function extractTopLeftShardTexture(sourceTex) {
    const img = sourceTex.image;
    if (!img || !img.width || !img.height)
        return null;
    const canvas = document.createElement('canvas');
    canvas.width = 64;
    canvas.height = 64;
    const ctx = canvas.getContext('2d');
    if (!ctx)
        return null;
    ctx.drawImage(img, 0, 0, img.width / 2, img.height / 2, 0, 0, 64, 64);
    const cropped = new THREE.CanvasTexture(canvas);
    cropped.colorSpace = THREE.SRGBColorSpace;
    return cropped;
}
export async function loadChampionVfxTextures() {
    const urls = new Set();
    const repeatUrls = new Set();
    const sprite2x2Urls = new Set();
    for (const champ of CHAMPION_LIST) {
        if (champ.q.archetype === 'delayed_ground_aoe') {
            const zv = champ.q.zoneVisual;
            if (zv.crackTextureUrl)
                urls.add(zv.crackTextureUrl);
            if (zv.indicatorTextureUrl)
                urls.add(zv.indicatorTextureUrl);
            if (zv.smokeTextureUrl)
                urls.add(zv.smokeTextureUrl);
            if (zv.auraTextureUrl)
                urls.add(zv.auraTextureUrl);
            if (zv.rockTextureUrl)
                urls.add(zv.rockTextureUrl);
        }
        else if (champ.q.archetype === 'split_projectile') {
            const pv = champ.q.projectileVisual;
            const pvUrls = [
                pv.ballTextureUrl,
                pv.coreCenterTextureUrl,
                pv.coreGlowTextureUrl,
                pv.coreRingTextureUrl,
                pv.trailTextureUrl,
                pv.lightningTextureUrl,
                pv.ringTextureUrl,
                pv.ringRedTextureUrl,
                pv.implodeCircleTextureUrl,
                pv.implodeDotsTextureUrl,
                pv.splitExplosionTextureUrl,
                pv.splitSparkTextureUrl,
                pv.hitTextureUrl,
                pv.voidGlowTextureUrl,
                pv.tentaclesTextureUrl,
                pv.telegraphTextureUrl,
                pv.windupTextureUrl,
                pv.starTrailTextureUrl,
                pv.ashTextureUrl
            ];
            for (const u of pvUrls)
                urls.add(u);
            repeatUrls.add(pv.trailTextureUrl);
            repeatUrls.add(pv.lightningTextureUrl);
            repeatUrls.add(pv.starTrailTextureUrl);
            repeatUrls.add(pv.ashTextureUrl);
            sprite2x2Urls.add(pv.coreCenterTextureUrl);
        }
    }
    await Promise.all(Array.from(urls).map(async (url) => {
        try {
            const tex = await textureLoader.loadAsync(url);
            tex.colorSpace = THREE.SRGBColorSpace;
            if (repeatUrls.has(url)) {
                tex.wrapS = THREE.RepeatWrapping;
                tex.wrapT = THREE.RepeatWrapping;
            }
            if (sprite2x2Urls.has(url)) {
                tex.repeat.set(0.5, 0.5);
                tex.offset.set(0, 0.5);
            }
            champTextureCache.set(url, tex);
            if (url.includes('rockshards') && !debrisMat.map) {
                const singleTile = extractTopLeftShardTexture(tex);
                if (singleTile) {
                    debrisMat.map = singleTile;
                    debrisMat.needsUpdate = true;
                }
            }
        }
        catch { }
    }));
}
// Shared reusable geometries (never disposed per-effect, zero runtime allocations)
const sharedUnitRingGeo = new THREE.RingGeometry(0.7, 0.93, 28);
sharedUnitRingGeo.rotateX(-Math.PI / 2);
const sharedZoneOuterRingGeo = new THREE.RingGeometry(0.93, 1.0, 56);
sharedZoneOuterRingGeo.rotateX(-Math.PI / 2);
const sharedZoneRimCylinderGeo = new THREE.CylinderGeometry(1, 1, 16, 48, 1, true);
const sharedZoneFillGeo = new THREE.CircleGeometry(1, 48);
sharedZoneFillGeo.rotateX(-Math.PI / 2);
const sharedZoneDecalGeo = new THREE.PlaneGeometry(2.15, 2.15);
sharedZoneDecalGeo.rotateX(-Math.PI / 2);
const sharedSmokeRayGeo = new THREE.PlaneGeometry(0.85, 1.65);
sharedSmokeRayGeo.translate(0, 0.825, 0);
const sharedFallbackSpikeGeo = new THREE.ConeGeometry(16, 120, 5);
sharedFallbackSpikeGeo.translate(0, 60, 0);
const sharedProjFallbackGeo = new THREE.BoxGeometry(22, 55, 140);
const sharedOrbGeo = new THREE.SphereGeometry(1, 14, 12);
const sharedRingBurstGeo = new THREE.RingGeometry(1, 1.35, 36);
sharedRingBurstGeo.rotateX(-Math.PI / 2);
const sharedSkybeamGeo = new THREE.PlaneGeometry(1, 1);
sharedSkybeamGeo.translate(0, 0.5, 0);
const sharedFlashHaloGeo = new THREE.PlaneGeometry(185, 185);
sharedFlashHaloGeo.rotateX(-Math.PI / 2);
const sharedFlashStarGeo = new THREE.PlaneGeometry(155, 155);
sharedFlashStarGeo.rotateX(-Math.PI / 2);
const sharedHealBurst1Geo = new THREE.PlaneGeometry(230, 230);
sharedHealBurst1Geo.rotateX(-Math.PI / 2);
const sharedHealBurst2Geo = new THREE.PlaneGeometry(210, 210);
sharedHealBurst2Geo.rotateX(-Math.PI / 2);
sharedHealBurst2Geo.rotateY(Math.PI / 4);
const sharedHealBoltGeo = new THREE.CylinderGeometry(88, 64, 95, 28, 1, true);
const sharedGhostCylGeo = new THREE.CylinderGeometry(82, 54, 125, 24, 1, true);
const sharedGhostRibbonGeo = new THREE.PlaneGeometry(92, 42);
const sharedPlasmaPlaneGeo = new THREE.PlaneGeometry(1, 1);
const sharedPlasmaSphereGeo = new THREE.SphereGeometry(1, 22, 18);
const _eyeOriginVec = new THREE.Vector3();
function buildTaperedBeamGeo() {
    const segs = 14;
    const positions = [];
    const uvs = [];
    const indices = [];
    const tilts = [0, Math.PI / 3];
    for (let tIdx = 0; tIdx < tilts.length; tIdx++) {
        const tilt = tilts[tIdx];
        const cosT = Math.cos(tilt);
        const sinT = Math.sin(tilt);
        const baseVert = tIdx * (segs + 1) * 2;
        for (let i = 0; i <= segs; i++) {
            const s = i / segs; // 0 = tail tip (z = -1), 1 = orb head (z = 0)
            const z = -(1 - s);
            const halfW = 0.14 + 0.86 * Math.pow(s, 0.72);
            positions.push(-halfW * cosT, -halfW * sinT, z);
            uvs.push(s, 0);
            positions.push(halfW * cosT, halfW * sinT, z);
            uvs.push(s, 1);
            if (i < segs) {
                const row = baseVert + i * 2;
                indices.push(row, row + 1, row + 2);
                indices.push(row + 1, row + 3, row + 2);
            }
        }
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
    geo.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
    geo.setIndex(indices);
    return geo;
}
const sharedTaperedBeamGeo = buildTaperedBeamGeo();
let velkozEndIndicatorTex = null;
function getVelkozEndIndicatorTex() {
    if (velkozEndIndicatorTex)
        return velkozEndIndicatorTex;
    const c = document.createElement('canvas');
    c.width = 256;
    c.height = 256;
    const ctx = c.getContext('2d');
    ctx.clearRect(0, 0, 256, 256);
    // Outer glow
    ctx.save();
    ctx.translate(128, 128);
    ctx.scale(1, -1); // Canvas +Y maps to -Z after rotation.x = -PI/2, so flip Y so tip points +Z
    // Dark obsidian 3-pronged Void chevron pointing forward (+Z)
    ctx.beginPath();
    ctx.moveTo(0, 94);
    ctx.lineTo(54, 18);
    ctx.lineTo(82, -46);
    ctx.lineTo(28, -22);
    ctx.lineTo(0, -78);
    ctx.lineTo(-28, -22);
    ctx.lineTo(-82, -46);
    ctx.lineTo(-54, 18);
    ctx.closePath();
    ctx.fillStyle = 'rgba(18, 4, 34, 0.88)';
    ctx.fill();
    ctx.shadowColor = '#d94dff';
    ctx.shadowBlur = 18;
    ctx.strokeStyle = '#c83dff';
    ctx.lineWidth = 7;
    ctx.stroke();
    ctx.shadowBlur = 6;
    ctx.strokeStyle = '#ff99ff';
    ctx.lineWidth = 2.5;
    ctx.stroke();
    // Three Void eye dots inside chevron
    const dots = [
        [0, 26, 11],
        [-26, -12, 8],
        [26, -12, 8]
    ];
    for (const [dx, dy, r] of dots) {
        ctx.beginPath();
        ctx.arc(dx, dy, r, 0, Math.PI * 2);
        ctx.fillStyle = '#e87aff';
        ctx.fill();
        ctx.beginPath();
        ctx.arc(dx, dy, r * 0.48, 0, Math.PI * 2);
        ctx.fillStyle = '#ffffff';
        ctx.fill();
    }
    ctx.restore();
    const tex = new THREE.CanvasTexture(c);
    tex.colorSpace = THREE.SRGBColorSpace;
    velkozEndIndicatorTex = tex;
    return tex;
}
function createPlasmaOrbMaterial(isSplit, isAlly) {
    const coreHex = isSplit ? 0x14042e : 0xffffff;
    const midHex = isAlly ? 0xf23dff : 0xff2955;
    const rimHex = isAlly ? 0x8b24ff : 0xff1a3c;
    return new THREE.ShaderMaterial({
        uniforms: {
            uTime: { value: 0 },
            uIsSplit: { value: isSplit ? 1.0 : 0.0 },
            uColorCore: { value: new THREE.Color(coreHex) },
            uColorMid: { value: new THREE.Color(midHex) },
            uColorRim: { value: new THREE.Color(rimHex) },
            uOpacity: { value: 1.0 }
        },
        vertexShader: `
      varying vec3 vNormalV;
      varying vec3 vViewDir;
      varying vec2 vUv;
      void main() {
        vUv = uv;
        vec4 mvPos = modelViewMatrix * vec4(position, 1.0);
        vNormalV = normalize(normalMatrix * normal);
        vViewDir = normalize(-mvPos.xyz);
        gl_Position = projectionMatrix * mvPos;
      }
    `,
        fragmentShader: `
      uniform float uTime;
      uniform float uIsSplit;
      uniform vec3 uColorCore;
      uniform vec3 uColorMid;
      uniform vec3 uColorRim;
      uniform float uOpacity;
      varying vec3 vNormalV;
      varying vec3 vViewDir;
      varying vec2 vUv;
      void main() {
        float ndotv = clamp(abs(dot(normalize(vNormalV), normalize(vViewDir))), 0.0, 1.0);
        float pulse = 0.92 + 0.08 * sin(uTime * 22.0 + vUv.y * 6.2831);
        vec3 col;
        float alpha;
        if (uIsSplit > 0.5) {
          // Dark obsidian-indigo Void core with blazing neon-magenta rim + white-hot inner ring
          float rim = pow(1.0 - ndotv, 1.65);
          col = mix(uColorCore, uColorMid, smoothstep(0.18, 0.72, rim));
          col = mix(col, vec3(1.0, 0.88, 1.0), smoothstep(0.68, 0.95, rim) * pulse);
          alpha = (0.88 + 0.12 * rim) * uOpacity;
        } else {
          // Blinding white-pink plasma core fading out to neon magenta and electric violet
          col = mix(uColorRim, uColorMid, smoothstep(0.08, 0.52, ndotv));
          col = mix(col, uColorCore, smoothstep(0.45, 0.88, ndotv) * pulse);
          alpha = smoothstep(0.02, 0.35, ndotv) * uOpacity;
        }
        gl_FragColor = vec4(col, alpha);
      }
    `,
        transparent: true,
        depthWrite: false
    });
}
function createPlasmaTrailMaterial(trailMap, lightningMap, ashMap, isAlly, isSplit) {
    return new THREE.ShaderMaterial({
        uniforms: {
            uTime: { value: 0 },
            uTrailMap: { value: trailMap || null },
            uHasTrail: { value: trailMap ? 1.0 : 0.0 },
            uLightningMap: { value: lightningMap || null },
            uHasLightning: { value: lightningMap ? 1.0 : 0.0 },
            uAshMap: { value: ashMap || null },
            uHasAsh: { value: ashMap ? 1.0 : 0.0 },
            uColorHead: { value: new THREE.Color(isSplit ? 0xff99ff : 0xffdcff) },
            uColorMid: { value: new THREE.Color(isAlly ? 0xe82bff : 0xff2858) },
            uColorTail: { value: new THREE.Color(isAlly ? 0x5c18ff : 0xa3143c) },
            uOpacity: { value: isSplit ? 0.92 : 0.96 }
        },
        vertexShader: `
      varying vec2 vUv;
      void main() {
        vUv = uv;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
        fragmentShader: `
      uniform float uTime;
      uniform sampler2D uTrailMap;
      uniform float uHasTrail;
      uniform sampler2D uLightningMap;
      uniform float uHasLightning;
      uniform sampler2D uAshMap;
      uniform float uHasAsh;
      uniform vec3 uColorHead;
      uniform vec3 uColorMid;
      uniform vec3 uColorTail;
      uniform float uOpacity;
      varying vec2 vUv;
      void main() {
        // vUv.x: 0 = tail tip, 1 = orb head. vUv.y: 0..1 across ribbon width
        float edge = sin(vUv.y * 3.14159265);
        float widthMask = pow(max(0.0, edge), 1.3);
        float lenMask = smoothstep(0.0, 0.25, vUv.x) * smoothstep(1.0, 0.91, vUv.x);

        float scrollU = vUv.x * 1.4 + uTime * 3.4;
        float texNoise = uHasTrail > 0.5
          ? (0.55 + 0.65 * texture2D(uTrailMap, vec2(scrollU, vUv.y)).r)
          : 1.0;
        float bolts = uHasLightning > 0.5
          ? texture2D(uLightningMap, vec2(vUv.y, vUv.x * 1.6 + uTime * 4.5)).r
          : 0.0;

        float ashCut = 1.0;
        if (uHasAsh > 0.5) {
          float ash = texture2D(uAshMap, vec2(vUv.x * 2.2 + uTime * 2.4, vUv.y * 1.3)).r;
          float midZone = smoothstep(0.2, 0.45, vUv.x) * (1.0 - smoothstep(0.75, 0.95, vUv.x));
          ashCut = 1.0 - midZone * smoothstep(0.45, 0.85, ash) * 0.55;
        }

        vec3 col = mix(uColorTail, uColorMid, smoothstep(0.08, 0.62, vUv.x));
        col = mix(col, uColorHead, smoothstep(0.6, 0.95, vUv.x));
        col += vec3(0.45, 0.22, 0.55) * pow(max(0.0, edge), 4.0) * smoothstep(0.35, 0.95, vUv.x);
        col += vec3(0.75, 0.55, 1.0) * bolts * 0.42;

        float alpha = widthMask * lenMask * texNoise * ashCut * uOpacity;
        if (alpha <= 0.005) discard;
        gl_FragColor = vec4(col, alpha);
      }
    `,
        transparent: true,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
        side: THREE.DoubleSide,
        forceSinglePass: true
    });
}
export function syncProjectiles(dt) {
    seenProjIds.clear();
    for (const proj of state.serverProjectiles) {
        seenProjIds.add(proj.id);
        let entry = activeProjectileMeshes.get(proj.id);
        if (!entry) {
            const champ = getChampionConfig(proj.championId);
            const meshGroup = new THREE.Group();
            const materials = [];
            let spinner;
            let spinAxis = 'x';
            let spinSpeed = 24;
            const isAlly = proj.ownerSlot === state.mySlot;
            const qCfg = champ.q;
            if (qCfg.archetype === 'split_projectile') {
                const pv = qCfg.projectileVisual;
                const isSplit = proj.kind === 'split';
                const tintHex = isAlly ? pv.primaryColorHex : pv.enemyColorHex;
                const orbRadius = isSplit ? 21 : 27;
                const glowScale = isSplit ? 78 : 112;
                const trailWidth = isSplit ? 42 : 66;
                const sx = proj.startX ?? proj.x;
                const sz = proj.startZ ?? proj.z;
                // 1. 3D Volumetric GLSL Plasma Orb
                const orbMat = createPlasmaOrbMaterial(isSplit, isAlly);
                materials.push(orbMat);
                const orbMesh = new THREE.Mesh(sharedPlasmaSphereGeo, orbMat);
                orbMesh.scale.setScalar(orbRadius);
                meshGroup.add(orbMesh);
                // 2. Camera-facing additive outer plasma bloom sprite
                const glowTex = champTextureCache.get(pv.coreGlowTextureUrl);
                const spriteMat = new THREE.SpriteMaterial({
                    map: glowTex || undefined,
                    color: tintHex,
                    transparent: true,
                    opacity: isSplit ? 0.78 : 0.9,
                    blending: THREE.AdditiveBlending,
                    depthWrite: false
                });
                materials.push(spriteMat);
                const glowSprite = new THREE.Sprite(spriteMat);
                glowSprite.scale.set(glowScale, glowScale, 1);
                meshGroup.add(glowSprite);
                // 3. Tapered GLSL Plasma Comet-Beam stretching strictly along -Z behind the orb
                const trailTex = champTextureCache.get(pv.trailTextureUrl);
                const lightTex = champTextureCache.get(pv.lightningTextureUrl);
                const ashTex = champTextureCache.get(pv.ashTextureUrl);
                const trailMat = createPlasmaTrailMaterial(trailTex, lightTex, ashTex, isAlly, isSplit);
                materials.push(trailMat);
                const tailMesh = new THREE.Mesh(sharedTaperedBeamGeo, trailMat);
                tailMesh.scale.set(trailWidth, trailWidth, 32);
                meshGroup.add(tailMesh);
                // 4. Secondary dark Void ash wake inside primary comet stream
                let ashMesh;
                if (!isSplit && ashTex) {
                    const ashMat = createVfxBasicMat({
                        map: ashTex,
                        color: 0x160524,
                        opacity: 0.65
                    });
                    materials.push(ashMat);
                    ashMesh = new THREE.Mesh(sharedTaperedBeamGeo, ashMat);
                    ashMesh.scale.set(trailWidth * 0.62, trailWidth * 0.62, 28);
                    meshGroup.add(ashMesh);
                }
                // 5. Soft subtle ground light projection (replaces flat floor donut)
                const floorGlowMat = createVfxBasicMat({
                    map: glowTex || undefined,
                    color: tintHex,
                    opacity: isSplit ? 0.24 : 0.34,
                    blending: THREE.AdditiveBlending
                });
                materials.push(floorGlowMat);
                const floorGlow = new THREE.Mesh(sharedPlasmaPlaneGeo, floorGlowMat);
                floorGlow.rotation.x = -Math.PI / 2;
                floorGlow.scale.setScalar(isSplit ? 88 : 122);
                floorGlow.position.y = -82;
                meshGroup.add(floorGlow);
                // 6. Official Vel'Koz Q EndIndicator chevron at primary max-range endpoint
                let endIndicator;
                if (!isSplit) {
                    const endMat = createVfxBasicMat({
                        map: getVelkozEndIndicatorTex(),
                        color: isAlly ? 0xffffff : 0xff6688,
                        opacity: 0.88
                    });
                    materials.push(endMat);
                    endIndicator = new THREE.Mesh(sharedPlasmaPlaneGeo, endMat);
                    endIndicator.rotation.x = -Math.PI / 2;
                    endIndicator.rotation.z = Math.atan2(proj.dirX, proj.dirZ);
                    const endDist = Math.min(qCfg.range, 880);
                    const ex = sx + proj.dirX * endDist;
                    const ez = sz + proj.dirZ * endDist;
                    endIndicator.position.set(ex, 6, ez);
                    endIndicator.scale.set(112, 112, 1);
                    scene.add(endIndicator);
                }
                meshGroup.position.set(proj.x, 85, proj.z);
                meshGroup.rotation.y = Math.atan2(proj.dirX, proj.dirZ);
                scene.add(meshGroup);
                spinner = orbMesh;
                entry = {
                    meshGroup,
                    spinner,
                    spinAxis: 'y',
                    spinSpeed: 8,
                    materials,
                    isPlasma: true,
                    isSplit,
                    isAlly,
                    age: 0,
                    emitTimer: 0,
                    startX: sx,
                    startZ: sz,
                    maxRange: qCfg.range,
                    tailMesh,
                    ashMesh,
                    orbMat,
                    trailMat,
                    endIndicator
                };
                activeProjectileMeshes.set(proj.id, entry);
            }
            else {
                if (qCfg.archetype === 'linear_projectile') {
                    const vis = qCfg.projectileVisual;
                    if (vis.kind === 'obj_model') {
                        const tpl = getCachedProjectileTemplate(proj.championId);
                        if (tpl) {
                            spinner = tpl.clone();
                        }
                        else {
                            const fallbackMat = new THREE.MeshStandardMaterial({ color: 0xd0e8ff, metalness: 0.8 });
                            materials.push(fallbackMat);
                            spinner = new THREE.Mesh(sharedProjFallbackGeo, fallbackMat);
                        }
                        spinAxis = vis.spinAxis;
                        spinSpeed = vis.spinSpeed;
                    }
                    else {
                        const orbMat = new THREE.MeshStandardMaterial({
                            color: vis.coreColorHex,
                            emissive: new THREE.Color(vis.glowColorHex),
                            emissiveIntensity: 1.2,
                            roughness: 0.2
                        });
                        materials.push(orbMat);
                        const orbMesh = new THREE.Mesh(sharedOrbGeo, orbMat);
                        orbMesh.scale.setScalar(vis.radius * 0.55);
                        spinner = orbMesh;
                        spinAxis = 'y';
                        spinSpeed = 10;
                    }
                }
                else {
                    const fallbackMat = new THREE.MeshStandardMaterial({ color: 0xd0e8ff, metalness: 0.8 });
                    materials.push(fallbackMat);
                    spinner = new THREE.Mesh(sharedProjFallbackGeo, fallbackMat);
                }
                meshGroup.add(spinner);
                const ringMat = createVfxBasicMat({
                    color: isAlly ? 0x26a9ff : 0xff4254,
                    opacity: 0.55
                });
                materials.push(ringMat);
                const groundRing = new THREE.Mesh(sharedUnitRingGeo, ringMat);
                groundRing.scale.setScalar(proj.radius);
                groundRing.position.y = -62;
                meshGroup.add(groundRing);
                meshGroup.position.set(proj.x, 65, proj.z);
                meshGroup.rotation.y = Math.atan2(proj.dirX, proj.dirZ);
                scene.add(meshGroup);
                entry = { meshGroup, spinner, spinAxis, spinSpeed, materials };
                activeProjectileMeshes.set(proj.id, entry);
            }
        }
        else {
            entry.meshGroup.position.x += proj.dirX * proj.speed * dt;
            entry.meshGroup.position.z += proj.dirZ * proj.speed * dt;
            const corr = Math.min(1, dt * 18);
            entry.meshGroup.position.x += (proj.x - entry.meshGroup.position.x) * corr;
            entry.meshGroup.position.z += (proj.z - entry.meshGroup.position.z) * corr;
            entry.meshGroup.rotation.y = Math.atan2(proj.dirX, proj.dirZ);
        }
        if (entry.isPlasma) {
            entry.age = (entry.age ?? 0) + dt;
            if (entry.orbMat)
                entry.orbMat.uniforms.uTime.value = entry.age;
            if (entry.trailMat)
                entry.trailMat.uniforms.uTime.value = entry.age;
            const travDist = Math.hypot(entry.meshGroup.position.x - (entry.startX ?? entry.meshGroup.position.x), entry.meshGroup.position.z - (entry.startZ ?? entry.meshGroup.position.z));
            const maxTail = entry.isSplit ? 340 : 410;
            const tailLen = Math.max(24, Math.min(travDist + 24, maxTail));
            const tailWidth = entry.isSplit ? 42 : 66;
            if (entry.tailMesh) {
                entry.tailMesh.scale.set(tailWidth, tailWidth, tailLen);
            }
            if (entry.ashMesh) {
                entry.ashMesh.scale.set(tailWidth * 0.62, tailWidth * 0.62, tailLen * 0.92);
            }
            if (entry.endIndicator) {
                const s = 110 + Math.sin(entry.age * 10) * 6;
                entry.endIndicator.scale.set(s, s, 1);
            }
            entry.emitTimer = (entry.emitTimer ?? 0) - dt;
            if (entry.emitTimer <= 0) {
                entry.emitTimer = entry.isSplit ? 0.024 : 0.028;
                const px = entry.meshGroup.position.x;
                const pz = entry.meshGroup.position.z;
                const spread = entry.isSplit ? 14 : 24;
                spawnSparkleParticle(px + (Math.random() - 0.5) * spread, 82 + (Math.random() - 0.5) * 18, pz + (Math.random() - 0.5) * spread, -proj.dirX * 140 + (Math.random() - 0.5) * 55, (Math.random() - 0.5) * 30, -proj.dirZ * 140 + (Math.random() - 0.5) * 55, entry.isAlly ? (Math.random() < 0.35 ? 0xfff0ff : 0xe84dff) : 0xff3b6b, entry.isSplit ? 22 : 28, 0.26);
            }
        }
        else {
            entry.spinner.rotation[entry.spinAxis] += dt * entry.spinSpeed;
        }
    }
    for (const [id, entry] of activeProjectileMeshes.entries()) {
        if (!seenProjIds.has(id)) {
            scene.remove(entry.meshGroup);
            if (entry.endIndicator)
                scene.remove(entry.endIndicator);
            for (const m of entry.materials)
                m.dispose();
            activeProjectileMeshes.delete(id);
        }
    }
}
export function spawnCastAuraVfx(championId, x, z, slot, dirX = 0, dirZ = 1) {
    const champ = getChampionConfig(championId);
    if (champ.q.archetype === 'split_projectile') {
        const pv = champ.q.projectileVisual;
        const eyePos = slot !== undefined && championRigs[slot]
            ? championRigs[slot].getCastOriginWorldPos(_eyeOriginVec)
            : _eyeOriginVec.set(x, 95, z);
        const windupGroup = new THREE.Group();
        windupGroup.position.copy(eyePos);
        windupGroup.rotation.y = Math.atan2(dirX, dirZ);
        const glowTex = champTextureCache.get(pv.coreGlowTextureUrl);
        const windupTex = champTextureCache.get(pv.windupTextureUrl);
        const flareMat = new THREE.SpriteMaterial({
            map: glowTex || undefined,
            color: 0xff80ff,
            transparent: true,
            opacity: 0.95,
            blending: THREE.AdditiveBlending,
            depthWrite: false
        });
        const flareSprite = new THREE.Sprite(flareMat);
        flareSprite.scale.set(28, 28, 1);
        windupGroup.add(flareSprite);
        const windupMat = createVfxBasicMat({
            map: windupTex || undefined,
            color: pv.primaryColorHex,
            opacity: 0.88,
            blending: THREE.AdditiveBlending
        });
        const windupRing = new THREE.Mesh(sharedPlasmaPlaneGeo, windupMat);
        windupRing.scale.set(84, 84, 1);
        windupRing.rotation.x = -Math.PI / 2;
        windupGroup.add(windupRing);
        // 6 forward-fanned electric magenta-pink muzzle plasma rays bursting from Vel'Koz's eye
        const rayMat = createVfxBasicMat({
            map: champTextureCache.get(pv.lightningTextureUrl) || undefined,
            color: 0xff66ff,
            opacity: 0.92,
            blending: THREE.AdditiveBlending
        });
        const rays = [];
        const rayAngles = [-0.55, -0.32, -0.1, 0.12, 0.34, 0.56];
        for (const ang of rayAngles) {
            const rMesh = new THREE.Mesh(sharedPlasmaPlaneGeo, rayMat);
            rMesh.rotation.x = -Math.PI / 2;
            rMesh.rotation.z = ang;
            rMesh.position.set(Math.sin(ang) * 44, 0, Math.cos(ang) * 44);
            rMesh.scale.set(22, 86, 1);
            windupGroup.add(rMesh);
            rays.push(rMesh);
        }
        scene.add(windupGroup);
        for (let i = 0; i < 8; i++) {
            const ang = (i / 8) * Math.PI * 2;
            spawnSparkleParticle(eyePos.x + Math.cos(ang) * 52, eyePos.y + (Math.random() - 0.5) * 16, eyePos.z + Math.sin(ang) * 52, -Math.cos(ang) * 195, 0, -Math.sin(ang) * 195, 0xff80ff, 22, 0.24);
        }
        transientVfx.push({
            mesh: windupGroup,
            age: 0,
            duration: 0.34,
            update(dt) {
                const t = this.age / this.duration;
                const shrink = Math.max(0.22, 1.1 - t * 0.85);
                windupRing.scale.set(84 * shrink, 84 * shrink, 1);
                windupRing.rotation.z += dt * 9;
                windupMat.opacity = 0.88 * (1 - t);
                const flareScale = t < 0.65 ? 24 + (t / 0.65) * 72 : 96 * (1 - (t - 0.65) / 0.35);
                flareSprite.scale.set(Math.max(8, flareScale), Math.max(8, flareScale), 1);
                flareMat.opacity = t < 0.72 ? 0.95 : 0.95 * (1 - (t - 0.72) / 0.28);
                const rayStretch = 0.4 + Math.min(1.0, t / 0.55) * 0.95;
                for (const rm of rays) {
                    rm.scale.set(22 * (1 - t * 0.45), 95 * rayStretch, 1);
                }
                rayMat.opacity = t < 0.35 ? 0.92 : Math.max(0, 0.92 * (1 - (t - 0.35) / 0.65));
            },
            onDispose() {
                windupMat.dispose();
                flareMat.dispose();
                rayMat.dispose();
            }
        });
        return;
    }
    if (champ.q.archetype !== 'delayed_ground_aoe')
        return;
    const auraUrl = champ.q.zoneVisual.auraTextureUrl;
    const auraTex = auraUrl ? champTextureCache.get(auraUrl) : undefined;
    if (!auraTex) {
        spawnRingBurstVfx(x, z, champ.accentHex, 30, 120, 0.3);
        return;
    }
    const mat = createVfxBasicMat({
        map: auraTex,
        color: champ.q.zoneVisual.eruptColorHex,
        opacity: 0.85,
        blending: THREE.AdditiveBlending
    });
    const mesh = new THREE.Mesh(sharedZoneDecalGeo, mat);
    mesh.position.set(x, 4, z);
    mesh.scale.setScalar(55);
    scene.add(mesh);
    transientVfx.push({
        mesh,
        age: 0,
        duration: 0.36,
        update() {
            const t = this.age / this.duration;
            mesh.scale.setScalar(55 + t * 48);
            mat.opacity = 0.85 * (1 - t);
        },
        onDispose() {
            mat.dispose();
        }
    });
}
function spawnRockDebrisParticle(x, y, z, vx, vy, vz, _size, duration) {
    for (let i = 0; i < MAX_DEBRIS; i++) {
        if (debrisDurations[i] <= 0) {
            const idx = i * 3;
            debrisPositions[idx] = x;
            debrisPositions[idx + 1] = y;
            debrisPositions[idx + 2] = z;
            debrisVelocities[idx] = vx;
            debrisVelocities[idx + 1] = vy;
            debrisVelocities[idx + 2] = vz;
            debrisAges[i] = 0;
            debrisDurations[i] = duration;
            debrisActiveCount += 1;
            debrisPoints.visible = true;
            debrisPosAttr.needsUpdate = true;
            return;
        }
    }
}
function updateRockDebrisPool(dt) {
    if (debrisActiveCount === 0)
        return;
    let active = 0;
    for (let i = 0; i < MAX_DEBRIS; i++) {
        const dur = debrisDurations[i];
        if (dur <= 0)
            continue;
        debrisAges[i] += dt;
        const idx = i * 3;
        if (debrisAges[i] >= dur) {
            debrisDurations[i] = 0;
            debrisPositions[idx + 1] = -9999;
            continue;
        }
        active += 1;
        debrisVelocities[idx + 1] -= 420 * dt;
        debrisPositions[idx] += debrisVelocities[idx] * dt;
        debrisPositions[idx + 1] = Math.max(4, debrisPositions[idx + 1] + debrisVelocities[idx + 1] * dt);
        debrisPositions[idx + 2] += debrisVelocities[idx + 2] * dt;
    }
    debrisActiveCount = active;
    debrisPosAttr.needsUpdate = true;
    if (active === 0) {
        debrisPoints.visible = false;
    }
}
export function syncGroundZones(dt) {
    seenZoneIds.clear();
    for (const zone of state.serverGroundZones) {
        seenZoneIds.add(zone.id);
        let entry = activeGroundZoneMeshes.get(zone.id);
        const isAlly = zone.ownerSlot === state.mySlot;
        const champ = getChampionConfig(zone.championId);
        const zv = champ.q.archetype === 'delayed_ground_aoe' ? champ.q.zoneVisual : null;
        if (!entry) {
            const group = new THREE.Group();
            group.position.set(zone.x, 2.5, zone.z);
            const materials = [];
            const teamColor = isAlly ? 0x26a9ff : 0xff2b3d;
            // 1. Official Riot ground crack fissures decal (blended dark into pit floor)
            const crackTex = zv?.crackTextureUrl ? champTextureCache.get(zv.crackTextureUrl) : undefined;
            const crackMat = createVfxBasicMat({
                map: crackTex || undefined,
                color: isAlly ? 0x6f558f : 0x804658,
                opacity: 0.72
            });
            materials.push(crackMat);
            const crackMesh = new THREE.Mesh(sharedZoneDecalGeo, crackMat);
            crackMesh.scale.setScalar(zone.radius);
            crackMesh.rotation.y = (zone.id * 1.37) % (Math.PI * 2);
            group.add(crackMesh);
            // 2. Official Riot indicator rim glow cylinder + crisp outer team circle
            const indTex = zv?.indicatorTextureUrl ? champTextureCache.get(zv.indicatorTextureUrl) : undefined;
            if (indTex) {
                const indMat = createVfxBasicMat({
                    map: indTex,
                    color: isAlly ? 0x9b6eff : 0xff3048,
                    opacity: 0.95,
                    blending: THREE.AdditiveBlending
                });
                materials.push(indMat);
                const indRim = new THREE.Mesh(sharedZoneRimCylinderGeo, indMat);
                indRim.scale.set(zone.radius, 1.4, zone.radius);
                indRim.position.y = 8;
                group.add(indRim);
            }
            const outerMat = createVfxBasicMat({
                color: teamColor,
                opacity: 0.92
            });
            materials.push(outerMat);
            const outerRing = new THREE.Mesh(sharedZoneOuterRingGeo, outerMat);
            outerRing.scale.setScalar(zone.radius);
            outerRing.position.y = 1.2;
            group.add(outerRing);
            // 3. Expanding detonation timer fill
            const fillMat = createVfxBasicMat({
                color: isAlly ? 0x6236ff : 0xff1e3c,
                opacity: 0.22,
                blending: THREE.AdditiveBlending
            });
            materials.push(fillMat);
            const fillMesh = new THREE.Mesh(sharedZoneFillGeo, fillMat);
            fillMesh.position.y = 0.6;
            group.add(fillMesh);
            scene.add(group);
            entry = { group, crackMesh, fillMesh, outerRing, rockTimer: 0, materials };
            activeGroundZoneMeshes.set(zone.id, entry);
        }
        const progress = zone.duration > 0 ? Math.max(0.05, Math.min(1, 1 - zone.remaining / zone.duration)) : 1;
        entry.fillMesh.scale.setScalar(zone.radius * progress);
        // Subtle ground tremor + pebble bounce right before eruption
        const tremor = progress * 3.5;
        entry.crackMesh.position.set((Math.random() - 0.5) * tremor, 0, (Math.random() - 0.5) * tremor);
        entry.rockTimer -= dt;
        if (entry.rockTimer <= 0) {
            entry.rockTimer = 0.085;
            const a = Math.random() * Math.PI * 2;
            const r = Math.random() * zone.radius * 0.85;
            spawnRockDebrisParticle(zone.x + Math.cos(a) * r, 6, zone.z + Math.sin(a) * r, (Math.random() - 0.5) * 40, 75 + Math.random() * 70, (Math.random() - 0.5) * 40, 16 + Math.random() * 14, 0.28);
        }
    }
    for (const [id, entry] of activeGroundZoneMeshes.entries()) {
        if (!seenZoneIds.has(id)) {
            scene.remove(entry.group);
            for (const m of entry.materials)
                m.dispose();
            activeGroundZoneMeshes.delete(id);
        }
    }
}
export function spawnPlasmaSplitVfx(championId, x, z, dirX, dirZ) {
    const champ = getChampionConfig(championId);
    if (champ.q.archetype !== 'split_projectile')
        return;
    const pv = champ.q.projectileVisual;
    const splitGroup = new THREE.Group();
    splitGroup.position.set(x, 85, z);
    splitGroup.rotation.y = Math.atan2(dirX, dirZ);
    // 1. 3D Dark-Void Implosion Sphere (obsidian core + neon magenta Fresnel shock rim)
    const vortexMat = createPlasmaOrbMaterial(true, true);
    const vortexSphere = new THREE.Mesh(sharedPlasmaSphereGeo, vortexMat);
    vortexSphere.scale.setScalar(34);
    splitGroup.add(vortexSphere);
    // 2. Camera-facing fission starburst flash sprite
    const expSpriteMat = new THREE.SpriteMaterial({
        map: champTextureCache.get(pv.splitExplosionTextureUrl) || undefined,
        color: 0xff80ff,
        transparent: true,
        opacity: 1.0,
        blending: THREE.AdditiveBlending,
        depthWrite: false
    });
    const expSprite = new THREE.Sprite(expSpriteMat);
    expSprite.scale.set(90, 90, 1);
    splitGroup.add(expSprite);
    // 3. Perpendicular plasma bridge along split axis (local X = +/-90 deg to dir)
    const bridgeMat = createVfxBasicMat({
        map: champTextureCache.get(pv.trailTextureUrl) || undefined,
        color: 0xf04cff,
        opacity: 0.95,
        blending: THREE.AdditiveBlending
    });
    const bridgeMesh = new THREE.Mesh(sharedPlasmaPlaneGeo, bridgeMat);
    bridgeMesh.rotation.x = -Math.PI / 2;
    bridgeMesh.scale.set(70, 44, 1);
    splitGroup.add(bridgeMesh);
    // 4. Soft ground Void flash (no flat solid ring!)
    const floorMat = createVfxBasicMat({
        map: champTextureCache.get(pv.coreGlowTextureUrl) || undefined,
        color: 0xb833ff,
        opacity: 0.55,
        blending: THREE.AdditiveBlending
    });
    const floorFlash = new THREE.Mesh(sharedPlasmaPlaneGeo, floorMat);
    floorFlash.rotation.x = -Math.PI / 2;
    floorFlash.position.y = -82;
    floorFlash.scale.setScalar(135);
    splitGroup.add(floorFlash);
    scene.add(splitGroup);
    const perpX = -dirZ;
    const perpZ = dirX;
    for (let i = 0; i < 16; i++) {
        const side = i % 2 === 0 ? 1 : -1;
        const speed = 160 + Math.random() * 200;
        spawnSparkleParticle(x, 85 + (Math.random() - 0.5) * 14, z, perpX * side * speed + (Math.random() - 0.5) * 65, (Math.random() - 0.5) * 45, perpZ * side * speed + (Math.random() - 0.5) * 65, i % 3 === 0 ? 0xffffff : 0xf04cff, 28 + Math.random() * 14, 0.32 + Math.random() * 0.12);
    }
    transientVfx.push({
        mesh: splitGroup,
        age: 0,
        duration: 0.38,
        update() {
            const t = this.age / this.duration;
            vortexMat.uniforms.uTime.value = this.age;
            // Contract tightly at first (0..0.22), then expand & fade
            const s = t < 0.22 ? 38 - (t / 0.22) * 16 : 22 + ((t - 0.22) / 0.78) * 32;
            vortexSphere.scale.setScalar(s);
            vortexMat.uniforms.uOpacity.value = t < 0.3 ? 1.0 : Math.max(0, 1 - (t - 0.3) / 0.7);
            const expScale = 75 + 115 * (1 - Math.pow(1 - t, 2.2));
            expSprite.scale.set(expScale, expScale, 1);
            expSpriteMat.opacity = Math.max(0, 1 - Math.pow(t, 1.3));
            bridgeMesh.scale.set(70 + t * 220, 44 * (1 - t * 0.55), 1);
            bridgeMat.opacity = Math.max(0, 0.95 * (1 - t * 1.6));
            floorFlash.scale.setScalar(135 + t * 85);
            floorMat.opacity = Math.max(0, 0.55 * (1 - t));
        },
        onDispose() {
            vortexMat.dispose();
            expSpriteMat.dispose();
            bridgeMat.dispose();
            floorMat.dispose();
        }
    });
}
export function spawnPlasmaHitVfx(championId, x, z) {
    const champ = getChampionConfig(championId);
    if (champ.q.archetype !== 'split_projectile')
        return;
    const pv = champ.q.projectileVisual;
    const hitGroup = new THREE.Group();
    hitGroup.position.set(x, 82, z);
    // 1. Bright white-pink impact burst sprite
    const tarSpriteMat = new THREE.SpriteMaterial({
        map: champTextureCache.get(pv.hitTextureUrl) || champTextureCache.get(pv.coreGlowTextureUrl) || undefined,
        color: 0xff77ff,
        transparent: true,
        opacity: 1.0,
        blending: THREE.AdditiveBlending,
        depthWrite: false
    });
    const tarSprite = new THREE.Sprite(tarSpriteMat);
    tarSprite.scale.set(95, 95, 1);
    hitGroup.add(tarSprite);
    // 2. 6 radial neon-magenta plasma shards bursting off the target's body
    const shardMat = createVfxBasicMat({
        map: champTextureCache.get(pv.splitSparkTextureUrl) || undefined,
        color: 0xff4dff,
        opacity: 0.95,
        blending: THREE.AdditiveBlending
    });
    const shards = [];
    for (let i = 0; i < 6; i++) {
        const ang = (i / 6) * Math.PI * 2 + Math.random() * 0.3;
        const sm = new THREE.Mesh(sharedPlasmaPlaneGeo, shardMat);
        sm.rotation.x = -Math.PI / 2;
        sm.rotation.z = ang;
        sm.userData.ang = ang;
        sm.scale.set(22, 62, 1);
        hitGroup.add(sm);
        shards.push(sm);
    }
    scene.add(hitGroup);
    for (let i = 0; i < 16; i++) {
        const a = (i / 16) * Math.PI * 2 + Math.random() * 0.3;
        const spd = 95 + Math.random() * 155;
        spawnSparkleParticle(x, 82 + (Math.random() - 0.5) * 20, z, Math.cos(a) * spd, 30 + Math.random() * 70, Math.sin(a) * spd, i % 2 === 0 ? 0xffffff : 0xf04cff, 26 + Math.random() * 14, 0.34);
    }
    transientVfx.push({
        mesh: hitGroup,
        age: 0,
        duration: 0.36,
        update() {
            const t = this.age / this.duration;
            const s = 90 + 110 * (1 - Math.pow(1 - t, 2));
            tarSprite.scale.set(s, s, 1);
            tarSpriteMat.opacity = Math.max(0, Math.pow(1 - t, 1.3));
            for (const sm of shards) {
                const ang = sm.userData.ang;
                const dist = 24 + t * 65;
                sm.position.set(Math.cos(ang) * dist, 0, Math.sin(ang) * dist);
                sm.scale.set(22 * (1 - t * 0.5), 62 * (1 - t * 0.35), 1);
            }
            shardMat.opacity = Math.max(0, 0.95 * (1 - t));
        },
        onDispose() {
            tarSpriteMat.dispose();
            shardMat.dispose();
        }
    });
}
export function spawnPlasmaMissVfx(championId, x, z) {
    const champ = getChampionConfig(championId);
    if (champ.q.archetype !== 'split_projectile')
        return;
    const pv = champ.q.projectileVisual;
    const fizzleMat = new THREE.SpriteMaterial({
        map: champTextureCache.get(pv.coreGlowTextureUrl) || undefined,
        color: 0xb84dff,
        transparent: true,
        opacity: 0.8,
        blending: THREE.AdditiveBlending,
        depthWrite: false
    });
    const fizzle = new THREE.Sprite(fizzleMat);
    fizzle.position.set(x, 82, z);
    fizzle.scale.set(58, 58, 1);
    scene.add(fizzle);
    transientVfx.push({
        mesh: fizzle,
        age: 0,
        duration: 0.22,
        update() {
            const t = this.age / this.duration;
            const s = Math.max(8, 58 * (1 - t));
            fizzle.scale.set(s, s, 1);
            fizzleMat.opacity = 0.8 * (1 - t);
        },
        onDispose() {
            fizzleMat.dispose();
        }
    });
}
export function spawnZoneEruptionVfx(championId, x, z, radius) {
    const champ = getChampionConfig(championId);
    const zv = champ.q.archetype === 'delayed_ground_aoe' ? champ.q.zoneVisual : null;
    const eruptColor = zv?.eruptColorHex ?? 0xb833ff;
    spawnRingBurstVfx(x, z, eruptColor, radius * 0.3, radius * 1.15, 0.38);
    // 1. Lingering shattered ground crack crater
    const crackTex = zv?.crackTextureUrl ? champTextureCache.get(zv.crackTextureUrl) : undefined;
    if (crackTex) {
        const craterMat = createVfxBasicMat({
            map: crackTex,
            color: 0x735b8a,
            opacity: 0.8
        });
        const crater = new THREE.Mesh(sharedZoneDecalGeo, craterMat);
        crater.position.set(x, 2.5, z);
        crater.scale.setScalar(radius);
        crater.rotation.y = Math.random() * Math.PI * 2;
        scene.add(crater);
        transientVfx.push({
            mesh: crater,
            age: 0,
            duration: 0.85,
            update() {
                const t = this.age / this.duration;
                craterMat.opacity = 0.92 * (1 - Math.pow(t, 1.8));
            },
            onDispose() {
                craterMat.dispose();
            }
        });
    }
    // 2. Official Riot 3D Rupture spike cluster mesh (chogath_q_spikes.obj)
    const spikeTemplate = getCachedZoneMeshTemplate(championId);
    const spikeGroup = new THREE.Group();
    spikeGroup.position.set(x, 0, z);
    const baseRadius = zv?.meshBaseRadius || 116.5;
    const horizScale = radius / baseRadius;
    const vertScale = horizScale * 1.45;
    const spikeMats = [];
    if (spikeTemplate) {
        const clone = spikeTemplate.clone();
        clone.traverse((child) => {
            if (child.isMesh) {
                const mesh = child;
                if (mesh.material && !Array.isArray(mesh.material)) {
                    const mat = mesh.material.clone();
                    mesh.material = mat;
                    spikeMats.push(mat);
                }
            }
        });
        clone.rotation.y = Math.random() * Math.PI * 2;
        spikeGroup.add(clone);
    }
    else {
        const fallbackMat = new THREE.MeshStandardMaterial({
            color: zv?.spikeColorHex ?? 0xdfd0f7,
            emissive: new THREE.Color(eruptColor),
            emissiveIntensity: 0.5,
            transparent: true,
            opacity: 0.96
        });
        spikeMats.push(fallbackMat);
        for (let i = 0; i < 8; i++) {
            const m = new THREE.Mesh(sharedFallbackSpikeGeo, fallbackMat);
            const a = (i / 8) * Math.PI * 2;
            const r = i === 0 ? 0 : baseRadius * 0.55;
            m.position.set(Math.cos(a) * r, 0, Math.sin(a) * r);
            spikeGroup.add(m);
        }
    }
    spikeGroup.scale.set(horizScale, 0.05, horizScale);
    spikeGroup.position.y = -95;
    scene.add(spikeGroup);
    transientVfx.push({
        mesh: spikeGroup,
        age: 0,
        duration: 0.72,
        update() {
            const t = this.age / this.duration;
            let yFactor;
            if (t < 0.14) {
                // Violent upward eruption
                const k = t / 0.14;
                yFactor = 1 - Math.pow(1 - k, 3);
            }
            else if (t < 0.58) {
                // Hold jagged spikes protruding from ground
                yFactor = 1;
            }
            else {
                // Sink cleanly back into earth
                const k = (t - 0.58) / 0.42;
                yFactor = Math.max(0.05, 1 - k * k);
            }
            spikeGroup.scale.set(horizScale, vertScale * yFactor, horizScale);
            spikeGroup.position.y = -95 * (1 - yFactor);
            const opacity = t > 0.7 ? Math.max(0, 1 - (t - 0.7) / 0.3) : 1;
            for (const m of spikeMats) {
                m.opacity = opacity;
            }
        },
        onDispose() {
            for (const m of spikeMats)
                m.dispose();
        }
    });
    // 3. Official Riot Void smoke rays shooting up from the rupture (single shared material)
    const smokeTex = zv?.smokeTextureUrl ? champTextureCache.get(zv.smokeTextureUrl) : undefined;
    if (smokeTex) {
        const smokeGroup = new THREE.Group();
        smokeGroup.position.set(x, 0, z);
        const smokeMat = createVfxBasicMat({
            map: smokeTex,
            color: eruptColor,
            opacity: 0.72,
            blending: THREE.AdditiveBlending
        });
        for (let i = 0; i < 3; i++) {
            const plane = new THREE.Mesh(sharedSmokeRayGeo, smokeMat);
            plane.rotation.y = (i * Math.PI) / 3;
            plane.scale.set(radius * 1.4, radius * 1.35, 1);
            smokeGroup.add(plane);
        }
        scene.add(smokeGroup);
        transientVfx.push({
            mesh: smokeGroup,
            age: 0,
            duration: 0.48,
            update() {
                const t = this.age / this.duration;
                smokeGroup.scale.set(1 + t * 0.25, 1 + t * 0.35, 1 + t * 0.25);
                smokeMat.opacity = 0.72 * Math.pow(1 - t, 1.4);
            },
            onDispose() {
                smokeMat.dispose();
            }
        });
    }
    // 4. Flying rock shards & Void sparkles
    for (let i = 0; i < 14; i++) {
        const angle = (i / 14) * Math.PI * 2 + Math.random() * 0.35;
        const r = Math.random() * radius * 0.75;
        spawnRockDebrisParticle(x + Math.cos(angle) * r, 18, z + Math.sin(angle) * r, Math.cos(angle) * (65 + Math.random() * 90), 200 + Math.random() * 170, Math.sin(angle) * (65 + Math.random() * 90), 22 + Math.random() * 18, 0.55 + Math.random() * 0.22);
    }
}
const MAX_RING_BURSTS = 12;
const ringBurstPool = [];
for (let i = 0; i < MAX_RING_BURSTS; i++) {
    const mat = createVfxBasicMat({
        color: 0xffffff,
        opacity: 0.9,
        blending: THREE.AdditiveBlending
    });
    const mesh = new THREE.Mesh(sharedRingBurstGeo, mat);
    mesh.visible = false;
    scene.add(mesh);
    ringBurstPool.push({
        mesh,
        mat,
        active: false,
        age: 0,
        duration: 0.42,
        baseScale: 20,
        scaleRatio: 1
    });
}
export function spawnRingBurstVfx(x, z, colorHex, startR = 20, endR = 135, duration = 0.42) {
    let slot = ringBurstPool[0];
    let maxAge = -1;
    for (const entry of ringBurstPool) {
        if (!entry.active) {
            slot = entry;
            break;
        }
        if (entry.age > maxAge) {
            maxAge = entry.age;
            slot = entry;
        }
    }
    const baseScale = Math.max(1, startR);
    slot.active = true;
    slot.age = 0;
    slot.duration = duration;
    slot.baseScale = baseScale;
    slot.scaleRatio = endR / baseScale;
    slot.mat.color.setHex(colorHex);
    slot.mat.opacity = 0.9;
    slot.mesh.position.set(x, 6, z);
    slot.mesh.scale.setScalar(baseScale);
    slot.mesh.visible = true;
}
let moveArrowBladeGeo = null;
let moveArrowTexture = null;
function getMoveArrowAssets() {
    if (!moveArrowBladeGeo) {
        const segments = 12;
        const positions = [];
        const uvs = [];
        const indices = [];
        for (let i = 0; i <= segments; i++) {
            const s = i / segments;
            const r = 46 * (1 - s) + 3 * s;
            const y = 44 * Math.pow(1 - s, 1.55) + 2;
            let halfW;
            if (s < 0.65) {
                const k = s / 0.65;
                halfW = 10.5 * (1 - k) + 4.2 * k;
            }
            else if (s < 0.78) {
                const k = (s - 0.65) / 0.13;
                halfW = 4.2 * (1 - k) + 8.8 * k;
            }
            else {
                const k = (s - 0.78) / 0.22;
                halfW = 8.8 * (1 - k) + 0.3 * k;
            }
            positions.push(r, y, -halfW);
            uvs.push(s, 0);
            positions.push(r, y, halfW);
            uvs.push(s, 1);
            if (i < segments) {
                const base = i * 2;
                indices.push(base, base + 1, base + 2);
                indices.push(base + 1, base + 3, base + 2);
            }
        }
        const geo = new THREE.BufferGeometry();
        geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
        geo.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
        geo.setIndex(indices);
        geo.computeVertexNormals();
        moveArrowBladeGeo = geo;
    }
    if (!moveArrowTexture) {
        const canvas = document.createElement('canvas');
        canvas.width = 64;
        canvas.height = 64;
        const ctx = canvas.getContext('2d');
        const grad = ctx.createLinearGradient(0, 0, 0, 64);
        grad.addColorStop(0, '#0b5c0b');
        grad.addColorStop(0.14, '#38ff24');
        grad.addColorStop(0.5, '#7bff52');
        grad.addColorStop(0.86, '#38ff24');
        grad.addColorStop(1, '#0b5c0b');
        ctx.fillStyle = grad;
        ctx.fillRect(0, 0, 64, 64);
        ctx.fillStyle = 'rgba(10, 70, 10, 0.75)';
        ctx.fillRect(0, 0, 4, 64);
        ctx.fillRect(60, 0, 4, 64);
        const tex = new THREE.CanvasTexture(canvas);
        tex.colorSpace = THREE.SRGBColorSpace;
        moveArrowTexture = tex;
    }
    return { geo: moveArrowBladeGeo, tex: moveArrowTexture };
}
const MAX_MOVE_INDICATORS = 8;
const moveIndicatorPool = [];
function ensureMoveIndicatorPool() {
    if (moveIndicatorPool.length > 0)
        return moveIndicatorPool;
    const { geo, tex } = getMoveArrowAssets();
    const angles = [0, Math.PI / 2, Math.PI, -Math.PI / 2];
    for (let i = 0; i < MAX_MOVE_INDICATORS; i++) {
        const group = new THREE.Group();
        const mat = createVfxBasicMat({
            map: tex,
            color: 0xffffff,
            opacity: 0.96
        });
        for (const ang of angles) {
            const blade = new THREE.Mesh(geo, mat);
            blade.rotation.y = ang;
            group.add(blade);
        }
        group.visible = false;
        scene.add(group);
        moveIndicatorPool.push({
            group,
            mat,
            active: false,
            age: 0,
            duration: 0.34
        });
    }
    return moveIndicatorPool;
}
export function spawnMoveClickIndicator(x, z) {
    const pool = ensureMoveIndicatorPool();
    let slot = pool[0];
    let maxAge = -1;
    for (const entry of pool) {
        if (!entry.active) {
            slot = entry;
            break;
        }
        if (entry.age > maxAge) {
            maxAge = entry.age;
            slot = entry;
        }
    }
    slot.active = true;
    slot.age = 0;
    slot.duration = 0.34;
    slot.group.position.set(x, 2, z);
    slot.group.scale.setScalar(1.05);
    slot.mat.opacity = 0.96;
    slot.group.visible = true;
}
function createSkybeamMesh(x, z, colorHex, width, height) {
    const group = new THREE.Group();
    group.position.set(x, 0, z);
    const mat = createVfxBasicMat({
        map: vfxTextures.skybeamGlow || undefined,
        color: colorHex,
        opacity: 0.92,
        blending: THREE.AdditiveBlending
    });
    const angles = [0, Math.PI / 3, (2 * Math.PI) / 3];
    for (const ang of angles) {
        const plane = new THREE.Mesh(sharedSkybeamGeo, mat);
        plane.scale.set(width, height, 1);
        plane.rotation.y = ang;
        group.add(plane);
    }
    return { group, mat };
}
function syncSparkleMap() {
    const tex = vfxTextures.flashSpark || vfxTextures.flashHalo || null;
    if (sparkleUniforms.uMap.value !== tex) {
        sparkleUniforms.uMap.value = tex;
        sparkleUniforms.uHasMap.value = tex ? 1.0 : 0.0;
    }
}
function allocSparkleSlot(x, y, z, vx, vy, vz, colorHex, size, duration, kind, initialAlpha) {
    syncSparkleMap();
    let slot = -1;
    let maxAge = -1;
    for (let i = 0; i < MAX_SPARKLES; i++) {
        if (sparkleDurations[i] <= 0) {
            slot = i;
            break;
        }
        if (sparkleAges[i] > maxAge) {
            maxAge = sparkleAges[i];
            slot = i;
        }
    }
    if (slot === -1)
        slot = 0;
    const idx = slot * 3;
    sparklePositions[idx] = x;
    sparklePositions[idx + 1] = y;
    sparklePositions[idx + 2] = z;
    sparkleVelocities[idx] = vx;
    sparkleVelocities[idx + 1] = vy;
    sparkleVelocities[idx + 2] = vz;
    _tempColor.setHex(colorHex);
    sparkleColors[idx] = _tempColor.r;
    sparkleColors[idx + 1] = _tempColor.g;
    sparkleColors[idx + 2] = _tempColor.b;
    sparkleBaseSizes[slot] = size;
    sparkleSizes[slot] = size;
    sparkleAlphas[slot] = initialAlpha;
    sparkleAges[slot] = 0;
    sparkleDurations[slot] = duration;
    sparkleKinds[slot] = kind;
    if (sparkleDurations[slot] > 0) {
        sparkleActiveCount = Math.max(sparkleActiveCount, 1);
    }
    sparklePoints.visible = true;
    sparklePosAttr.needsUpdate = true;
    sparkleColorAttr.needsUpdate = true;
    sparkleSizeAttr.needsUpdate = true;
    sparkleAlphaAttr.needsUpdate = true;
}
function spawnSparkleParticle(x, y, z, vx, vy, vz, colorHex, size, duration) {
    allocSparkleSlot(x, y, z, vx, vy, vz, colorHex, size, duration, 0, 1.0);
}
function updateSparklePool(dt) {
    if (sparkleActiveCount === 0)
        return;
    let active = 0;
    for (let i = 0; i < MAX_SPARKLES; i++) {
        const dur = sparkleDurations[i];
        if (dur <= 0)
            continue;
        sparkleAges[i] += dt;
        const idx = i * 3;
        if (sparkleAges[i] >= dur) {
            sparkleDurations[i] = 0;
            sparkleAlphas[i] = 0;
            sparklePositions[idx + 1] = -9999;
            continue;
        }
        active += 1;
        const age = sparkleAges[i];
        const t = age / dur;
        sparklePositions[idx] += sparkleVelocities[idx] * dt;
        sparklePositions[idx + 1] += sparkleVelocities[idx + 1] * dt;
        sparklePositions[idx + 2] += sparkleVelocities[idx + 2] * dt;
        if (sparkleKinds[i] === 0) {
            const pulse = 0.8 + 0.35 * Math.sin(age * 28);
            sparkleSizes[i] = sparkleBaseSizes[i] * (1 - t * 0.55) * pulse;
            sparkleAlphas[i] = Math.max(0, 1 - Math.pow(t, 1.5));
        }
        else {
            sparkleSizes[i] = sparkleBaseSizes[i] * (1 - t * 0.45);
            sparkleAlphas[i] = 0.72 * Math.pow(1 - t, 1.3);
        }
    }
    sparkleActiveCount = active;
    sparklePosAttr.needsUpdate = true;
    sparkleSizeAttr.needsUpdate = true;
    sparkleAlphaAttr.needsUpdate = true;
    if (active === 0) {
        sparklePoints.visible = false;
    }
}
function spawnFlashBurstAtPoint(x, z, isDestination) {
    const beamWidth = isDestination ? 44 : 38;
    const beamHeight = isDestination ? 560 : 480;
    const { group: beamGroup, mat: beamMat } = createSkybeamMesh(x, z, 0xfff088, beamWidth, beamHeight);
    scene.add(beamGroup);
    transientVfx.push({
        mesh: beamGroup,
        age: 0,
        duration: 0.42,
        update() {
            const t = this.age / this.duration;
            const widthScale = Math.max(0.15, 1 - t * 0.75);
            beamGroup.scale.set(widthScale, 1 + t * 0.12, widthScale);
            beamMat.opacity = 0.95 * Math.pow(1 - t, 1.6);
        },
        onDispose() {
            beamMat.dispose();
        }
    });
    const burstGroup = new THREE.Group();
    burstGroup.position.set(x, 4, z);
    const haloMat = createVfxBasicMat({
        map: vfxTextures.flashHalo || vfxTextures.flashBurst || undefined,
        color: 0xffb82e,
        opacity: 0.9,
        blending: THREE.AdditiveBlending
    });
    burstGroup.add(new THREE.Mesh(sharedFlashHaloGeo, haloMat));
    const starMat = createVfxBasicMat({
        map: vfxTextures.flashBurst || undefined,
        color: 0xfff59e,
        opacity: 0.98,
        blending: THREE.AdditiveBlending
    });
    const starMesh = new THREE.Mesh(sharedFlashStarGeo, starMat);
    starMesh.position.y = 2;
    burstGroup.add(starMesh);
    scene.add(burstGroup);
    transientVfx.push({
        mesh: burstGroup,
        age: 0,
        duration: 0.38,
        update() {
            const t = this.age / this.duration;
            const s = 0.75 + 0.85 * (1 - Math.pow(1 - t, 2));
            burstGroup.scale.setScalar(s);
            haloMat.opacity = 0.9 * (1 - t);
            starMat.opacity = 0.98 * Math.pow(1 - t, 1.4);
        },
        onDispose() {
            haloMat.dispose();
            starMat.dispose();
        }
    });
    const sparkCount = 14;
    for (let i = 0; i < sparkCount; i++) {
        const angle = (i / sparkCount) * Math.PI * 2 + Math.random() * 0.4;
        const r = 18 + Math.random() * 68;
        const sx = x + Math.cos(angle) * r;
        const sz = z + Math.sin(angle) * r;
        const sy = 14 + Math.random() * 85;
        const speed = 45 + Math.random() * 95;
        spawnSparkleParticle(sx, sy, sz, Math.cos(angle) * speed, 35 + Math.random() * 75, Math.sin(angle) * speed, 0xffe97d, 34 + Math.random() * 24, 0.32 + Math.random() * 0.22);
    }
}
export function spawnFlashVfx(slot, fromX, fromZ, toX, toZ) {
    const rig = championRigs[slot];
    if (rig) {
        rig.triggerFlashBlink(toX, toZ);
    }
    spawnFlashBurstAtPoint(fromX, fromZ, false);
    spawnFlashBurstAtPoint(toX, toZ, true);
    const dx = toX - fromX;
    const dz = toZ - fromZ;
    const trailCount = 14;
    for (let i = 0; i < trailCount; i++) {
        const frac = (i + 0.5) / trailCount;
        const jitterX = (Math.random() - 0.5) * 42;
        const jitterZ = (Math.random() - 0.5) * 42;
        const px = fromX + dx * frac + jitterX;
        const pz = fromZ + dz * frac + jitterZ;
        const py = 35 + Math.random() * 95;
        spawnSparkleParticle(px, py, pz, (Math.random() - 0.5) * 40, 25 + Math.random() * 55, (Math.random() - 0.5) * 40, 0xffdf55, 28 + Math.random() * 18, 0.28 + frac * 0.22);
    }
}
export function spawnHealVfx(slot, x, z) {
    const rig = championRigs[slot];
    if (rig) {
        rig.triggerHealOverlay();
    }
    const healGroup = new THREE.Group();
    healGroup.position.set(x, 5, z);
    const burstMat1 = createVfxBasicMat({
        map: vfxTextures.flashBurst || undefined,
        color: 0x2eff5e,
        opacity: 0.95,
        blending: THREE.AdditiveBlending
    });
    const burstMesh1 = new THREE.Mesh(sharedHealBurst1Geo, burstMat1);
    healGroup.add(burstMesh1);
    const burstMat2 = createVfxBasicMat({
        map: vfxTextures.flashBurst || undefined,
        color: 0x7dffaa,
        opacity: 0.88,
        blending: THREE.AdditiveBlending
    });
    const burstMesh2 = new THREE.Mesh(sharedHealBurst2Geo, burstMat2);
    burstMesh2.position.y = 2;
    healGroup.add(burstMesh2);
    const boltMat = createVfxBasicMat({
        map: vfxTextures.healBolts || vfxTextures.healWisps || undefined,
        color: 0x39ff7a,
        opacity: 0.9,
        blending: THREE.AdditiveBlending
    });
    const boltCylinder = new THREE.Mesh(sharedHealBoltGeo, boltMat);
    boltCylinder.position.y = 48;
    healGroup.add(boltCylinder);
    scene.add(healGroup);
    transientVfx.push({
        mesh: healGroup,
        age: 0,
        duration: 0.62,
        update(dt) {
            const t = this.age / this.duration;
            const expand = 0.65 + 0.85 * (1 - Math.pow(1 - t, 2.2));
            burstMesh1.scale.setScalar(expand);
            burstMesh2.scale.setScalar(expand * 0.92);
            burstMesh2.rotation.y += dt * 1.8;
            boltCylinder.rotation.y -= dt * 4.5;
            boltCylinder.scale.set(0.85 + t * 0.55, 1 + t * 0.3, 0.85 + t * 0.55);
            const fade = Math.pow(1 - t, 1.4);
            burstMat1.opacity = 0.95 * fade;
            burstMat2.opacity = 0.85 * fade;
            boltMat.opacity = 0.9 * fade;
        },
        onDispose() {
            burstMat1.dispose();
            burstMat2.dispose();
            boltMat.dispose();
        }
    });
    for (let i = 0; i < 16; i++) {
        const angle = (i / 16) * Math.PI * 2 + Math.random() * 0.3;
        const r = 24 + Math.random() * 64;
        spawnSparkleParticle(x + Math.cos(angle) * r, 18 + Math.random() * 70, z + Math.sin(angle) * r, Math.cos(angle) * 28, 85 + Math.random() * 75, Math.sin(angle) * 28, i % 3 === 0 ? 0x5effd8 : 0x44ff6e, 30 + Math.random() * 20, 0.42 + Math.random() * 0.25);
    }
}
export function spawnGhostVfx(_slot, x, z) {
    const group = new THREE.Group();
    group.position.set(x, 65, z);
    const cylMat = createVfxBasicMat({
        map: vfxTextures.hasteShockwave || vfxTextures.ghostTrail || undefined,
        color: 0x22d8ff,
        opacity: 0.92,
        blending: THREE.AdditiveBlending
    });
    const shockMesh = new THREE.Mesh(sharedGhostCylGeo, cylMat);
    group.add(shockMesh);
    scene.add(group);
    transientVfx.push({
        mesh: group,
        age: 0,
        duration: 0.45,
        update(dt) {
            const t = this.age / this.duration;
            shockMesh.rotation.y += dt * 7.5;
            group.scale.set(0.8 + t * 0.75, 1 + t * 0.25, 0.8 + t * 0.75);
            cylMat.opacity = 0.92 * Math.pow(1 - t, 1.3);
        },
        onDispose() {
            cylMat.dispose();
        }
    });
}
const MAX_GHOST_RIBBONS = 24;
const ghostRibbonPool = [];
for (let i = 0; i < MAX_GHOST_RIBBONS; i++) {
    const mat = createVfxBasicMat({
        color: 0x24c8ff,
        opacity: 0.68,
        blending: THREE.AdditiveBlending
    });
    const mesh = new THREE.Mesh(sharedGhostRibbonGeo, mat);
    mesh.visible = false;
    scene.add(mesh);
    ghostRibbonPool.push({
        mesh,
        mat,
        active: false,
        age: 0,
        duration: 0.36,
        backX: 0,
        backZ: 0
    });
}
export function spawnGhostTrailStep(x, z, facingAngle) {
    const backX = -Math.sin(facingAngle);
    const backZ = -Math.cos(facingAngle);
    const sideX = Math.cos(facingAngle);
    const sideZ = -Math.sin(facingAngle);
    let ribbonSlot = ghostRibbonPool[0];
    let maxAge = -1;
    for (const entry of ghostRibbonPool) {
        if (!entry.active) {
            ribbonSlot = entry;
            break;
        }
        if (entry.age > maxAge) {
            maxAge = entry.age;
            ribbonSlot = entry;
        }
    }
    const ribbonTex = vfxTextures.ghostTrail || vfxTextures.hasteShockwave || null;
    if (ribbonSlot.mat.map !== ribbonTex) {
        ribbonSlot.mat.map = ribbonTex;
        ribbonSlot.mat.needsUpdate = true;
    }
    const lateralOffset = (Math.random() - 0.5) * 48;
    const heightOffset = 35 + Math.random() * 85;
    ribbonSlot.active = true;
    ribbonSlot.age = 0;
    ribbonSlot.duration = 0.36;
    ribbonSlot.backX = backX;
    ribbonSlot.backZ = backZ;
    ribbonSlot.mesh.position.set(x + backX * 28 + sideX * lateralOffset, heightOffset, z + backZ * 28 + sideZ * lateralOffset);
    ribbonSlot.mesh.rotation.y = facingAngle + Math.PI / 2;
    ribbonSlot.mesh.rotation.z = (Math.random() - 0.5) * 0.35;
    ribbonSlot.mesh.scale.set(1, 1, 1);
    ribbonSlot.mat.opacity = 0.68;
    ribbonSlot.mesh.visible = true;
    const isGreenOrb = Math.random() < 0.62;
    const orbLat = (Math.random() - 0.5) * 44;
    const startScale = isGreenOrb ? 54 : 42;
    allocSparkleSlot(x + backX * 36 + sideX * orbLat, 65 + Math.random() * 65, z + backZ * 36 + sideZ * orbLat, backX * 70, 18, backZ * 70, isGreenOrb ? 0x22ff68 : 0x1ec8ff, startScale, 0.44, 1, 0.72);
}
function updatePooledVfx(dt) {
    for (let i = 0; i < MAX_RING_BURSTS; i++) {
        const r = ringBurstPool[i];
        if (!r.active)
            continue;
        r.age += dt;
        if (r.age >= r.duration) {
            r.active = false;
            r.mesh.visible = false;
        }
        else {
            const t = r.age / r.duration;
            const s = r.baseScale * (1 + (r.scaleRatio - 1) * (1 - Math.pow(1 - t, 2)));
            r.mesh.scale.setScalar(s);
            r.mat.opacity = 0.9 * (1 - t);
        }
    }
    for (let i = 0; i < moveIndicatorPool.length; i++) {
        const m = moveIndicatorPool[i];
        if (!m.active)
            continue;
        m.age += dt;
        if (m.age >= m.duration) {
            m.active = false;
            m.group.visible = false;
        }
        else {
            const t = m.age / m.duration;
            const ease = 1 - Math.pow(1 - t, 2);
            m.group.scale.setScalar(1.05 - 0.68 * ease);
            m.mat.opacity = t < 0.45 ? 0.96 : 0.96 * (1 - (t - 0.45) / 0.55);
        }
    }
    for (let i = 0; i < MAX_GHOST_RIBBONS; i++) {
        const g = ghostRibbonPool[i];
        if (!g.active)
            continue;
        g.age += dt;
        if (g.age >= g.duration) {
            g.active = false;
            g.mesh.visible = false;
        }
        else {
            const t = g.age / g.duration;
            g.mesh.position.x += g.backX * 95 * dt;
            g.mesh.position.z += g.backZ * 95 * dt;
            g.mesh.scale.set(1 + t * 0.45, Math.max(0.2, 1 - t * 0.6), 1);
            g.mat.opacity = 0.68 * (1 - t);
        }
    }
}
export function updateTransientVfx(dt) {
    updateRockDebrisPool(dt);
    updateSparklePool(dt);
    updatePooledVfx(dt);
    for (let i = transientVfx.length - 1; i >= 0; i--) {
        const vfx = transientVfx[i];
        vfx.age += dt;
        if (vfx.age >= vfx.duration) {
            scene.remove(vfx.mesh);
            vfx.onDispose?.();
            const last = transientVfx.length - 1;
            if (i !== last) {
                transientVfx[i] = transientVfx[last];
            }
            transientVfx.pop();
        }
        else {
            vfx.update(dt);
        }
    }
}
/**
 * Compile and keep alive all VFX shader programs + GPU textures during startup
 * loading so casting abilities or summoner spells never triggers mid-match stutters.
 */
export function prewarmAllVfxShaders() {
    if (prewarmedVfxMats.length > 0)
        return;
    for (const tex of Object.values(vfxTextures)) {
        if (tex)
            renderer.initTexture(tex);
    }
    for (const tex of champTextureCache.values()) {
        renderer.initTexture(tex);
    }
    syncSparkleMap();
    ensureMoveIndicatorPool();
    const warmupGroup = new THREE.Group();
    warmupGroup.position.set(0, 5, 0);
    warmupGroup.scale.setScalar(0.0001);
    const basicNormal = createVfxBasicMat({
        map: vfxTextures.flashBurst || undefined
    });
    const basicAdd = createVfxBasicMat({
        map: vfxTextures.skybeamGlow || undefined,
        blending: THREE.AdditiveBlending
    });
    const basicAddSolid = createVfxBasicMat({
        color: 0xffffff,
        blending: THREE.AdditiveBlending
    });
    const basicSolidRing = createVfxBasicMat({
        color: 0xffffff
    });
    const plasmaPlanePrewarm = createVfxBasicMat({
        map: champTextureCache.get('/assets/vfx/velkoz_q_split_explosion.png') || undefined,
        blending: THREE.AdditiveBlending
    });
    const orbPrewarm = createPlasmaOrbMaterial(false, true);
    const trailPrewarm = createPlasmaTrailMaterial(champTextureCache.get('/assets/vfx/velkoz_q_trail.png'), champTextureCache.get('/assets/vfx/velkoz_q_lightning.png'), champTextureCache.get('/assets/vfx/velkoz_q_ash.png'), true, false);
    prewarmedVfxMats.push(basicNormal, basicAdd, basicAddSolid, basicSolidRing, plasmaPlanePrewarm, orbPrewarm, trailPrewarm, sparkleShaderMat);
    warmupGroup.add(new THREE.Mesh(sharedZoneDecalGeo, basicNormal));
    warmupGroup.add(new THREE.Mesh(sharedSmokeRayGeo, basicAdd));
    warmupGroup.add(new THREE.Mesh(sharedZoneFillGeo, basicAddSolid));
    warmupGroup.add(new THREE.Mesh(sharedRingBurstGeo, basicSolidRing));
    warmupGroup.add(new THREE.Mesh(sharedPlasmaPlaneGeo, plasmaPlanePrewarm));
    warmupGroup.add(new THREE.Mesh(sharedPlasmaSphereGeo, orbPrewarm));
    warmupGroup.add(new THREE.Mesh(sharedTaperedBeamGeo, trailPrewarm));
    for (const champ of CHAMPION_LIST) {
        const projTpl = getCachedProjectileTemplate(champ.id);
        if (projTpl) {
            const clone = projTpl.clone();
            clone.traverse((child) => {
                const mesh = child;
                if (mesh.isMesh && mesh.material && !Array.isArray(mesh.material)) {
                    prewarmedVfxMats.push(mesh.material);
                }
            });
            warmupGroup.add(clone);
        }
        const zoneTpl = getCachedZoneMeshTemplate(champ.id);
        if (zoneTpl) {
            const clone = zoneTpl.clone();
            clone.traverse((child) => {
                const mesh = child;
                if (mesh.isMesh && mesh.material && !Array.isArray(mesh.material)) {
                    prewarmedVfxMats.push(mesh.material);
                }
            });
            warmupGroup.add(clone);
        }
    }
    warmupGroup.traverse((child) => {
        child.frustumCulled = false;
    });
    const prevDebrisVis = debrisPoints.visible;
    const prevSparkleVis = sparklePoints.visible;
    debrisPoints.visible = true;
    sparklePoints.visible = true;
    scene.add(warmupGroup);
    renderer.compile(scene, camera);
    // Perform one micro draw pass so ANGLE/Metal also builds final GPU pipelines upfront
    renderer.render(scene, camera);
    scene.remove(warmupGroup);
    debrisPoints.visible = prevDebrisVis;
    sparklePoints.visible = prevSparkleVis;
}
// ============================================================================
// DYNAMIC SKILLSHOT INDICATOR (LINE OR GROUND AOE CIRCLE PER CHAMPION)
// ============================================================================
const lineIndicatorGroup = new THREE.Group();
lineIndicatorGroup.visible = false;
scene.add(lineIndicatorGroup);
const lineIndicatorMat = createVfxBasicMat({
    color: 0x0ac8b9,
    opacity: 0.32
});
const lineGeoCache = new Map();
const lineIndicatorMesh = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), lineIndicatorMat);
lineIndicatorMesh.position.y = 4;
lineIndicatorGroup.add(lineIndicatorMesh);
const circleRangeRingGeo = new THREE.RingGeometry(0.985, 1.0, 64);
circleRangeRingGeo.rotateX(-Math.PI / 2);
const circleRangeRingMat = createVfxBasicMat({
    color: 0x0ac8b9,
    opacity: 0.42
});
const circleRangeMesh = new THREE.Mesh(circleRangeRingGeo, circleRangeRingMat);
circleRangeMesh.visible = false;
circleRangeMesh.position.y = 3;
scene.add(circleRangeMesh);
const circleTargetGroup = new THREE.Group();
circleTargetGroup.visible = false;
scene.add(circleTargetGroup);
const circleTargetFillMat = createVfxBasicMat({
    color: 0xb833ff,
    opacity: 0.25
});
const circleTargetFill = new THREE.Mesh(sharedZoneFillGeo, circleTargetFillMat);
circleTargetFill.position.y = 4;
circleTargetGroup.add(circleTargetFill);
const circleTargetRimMat = createVfxBasicMat({
    color: 0x0ac8b9,
    opacity: 0.88
});
const circleTargetRim = new THREE.Mesh(sharedZoneOuterRingGeo, circleTargetRimMat);
circleTargetRim.position.y = 4.5;
circleTargetGroup.add(circleTargetRim);
let cyanArrowIndicatorTex = null;
function getCyanArrowIndicatorTex() {
    if (cyanArrowIndicatorTex)
        return cyanArrowIndicatorTex;
    const c = document.createElement('canvas');
    c.width = 128;
    c.height = 512;
    const ctx = c.getContext('2d');
    ctx.clearRect(0, 0, 128, 512);
    // Subtle translucent body fill
    const grad = ctx.createLinearGradient(0, 512, 0, 0);
    grad.addColorStop(0, 'rgba(40, 255, 232, 0.08)');
    grad.addColorStop(0.85, 'rgba(40, 255, 232, 0.24)');
    grad.addColorStop(1, 'rgba(180, 255, 250, 0.55)');
    ctx.fillStyle = grad;
    ctx.beginPath();
    ctx.moveTo(16, 512);
    ctx.lineTo(16, 48);
    ctx.lineTo(64, 0);
    ctx.lineTo(112, 48);
    ctx.lineTo(112, 512);
    ctx.closePath();
    ctx.fill();
    // Crisp glowing cyan-teal side rails & forward arrow chevron
    ctx.strokeStyle = 'rgba(72, 255, 240, 0.92)';
    ctx.lineWidth = 4;
    ctx.beginPath();
    ctx.moveTo(16, 512);
    ctx.lineTo(16, 48);
    ctx.lineTo(64, 4);
    ctx.lineTo(112, 48);
    ctx.lineTo(112, 512);
    ctx.stroke();
    // Center guide line
    ctx.strokeStyle = 'rgba(180, 255, 250, 0.45)';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(64, 512);
    ctx.lineTo(64, 18);
    ctx.stroke();
    const tex = new THREE.CanvasTexture(c);
    tex.colorSpace = THREE.SRGBColorSpace;
    cyanArrowIndicatorTex = tex;
    return tex;
}
const tSplitIndicatorGroup = new THREE.Group();
tSplitIndicatorGroup.visible = false;
scene.add(tSplitIndicatorGroup);
const tSplitLineMat = createVfxBasicMat({
    map: getCyanArrowIndicatorTex(),
    color: 0xffffff,
    opacity: 0.92,
    blending: THREE.AdditiveBlending
});
const tSplitCrossMat = createVfxBasicMat({
    color: 0x28ffe8,
    opacity: 0.2,
    blending: THREE.AdditiveBlending
});
const tSplitMainMesh = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), tSplitLineMat);
tSplitMainMesh.position.y = 4;
tSplitIndicatorGroup.add(tSplitMainMesh);
const tSplitCrossMesh = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), tSplitCrossMat);
tSplitCrossMesh.position.y = 4.2;
tSplitCrossMesh.rotation.x = -Math.PI / 2;
tSplitIndicatorGroup.add(tSplitCrossMesh);
export function updateSkillshotIndicator() {
    const myPlayer = state.serverPlayers[state.mySlot];
    if (!state.showSkillshotIndicator ||
        !myPlayer ||
        !myPlayer.alive ||
        state.roomState !== 'playing') {
        lineIndicatorGroup.visible = false;
        circleRangeMesh.visible = false;
        circleTargetGroup.visible = false;
        tSplitIndicatorGroup.visible = false;
        return;
    }
    const champ = getChampionConfig(myPlayer.championId);
    const ind = champ.q.indicator;
    if (ind.shape === 't_split') {
        lineIndicatorGroup.visible = false;
        circleRangeMesh.visible = false;
        circleTargetGroup.visible = false;
        tSplitIndicatorGroup.visible = true;
        const mainKey = `${ind.width}x${ind.range}`;
        let mainGeo = lineGeoCache.get(mainKey);
        if (!mainGeo) {
            mainGeo = new THREE.PlaneGeometry(ind.width, ind.range);
            mainGeo.translate(0, ind.range / 2, 0);
            mainGeo.rotateX(-Math.PI / 2);
            lineGeoCache.set(mainKey, mainGeo);
        }
        if (tSplitMainMesh.geometry !== mainGeo) {
            tSplitMainMesh.geometry = mainGeo;
        }
        const dx = state.mouseWorld.x - myPlayer.x;
        const dz = state.mouseWorld.z - myPlayer.z;
        const dist = Math.hypot(dx, dz);
        const splitDist = Math.max(120, Math.min(dist || ind.range * 0.6, ind.range));
        tSplitMainMesh.scale.set(1, 1, 1);
        tSplitCrossMesh.scale.set(ind.splitRange, ind.splitWidth, 1);
        tSplitCrossMesh.position.set(0, 4.2, -splitDist);
        tSplitLineMat.color.setHex(0xffffff);
        tSplitIndicatorGroup.position.set(myPlayer.x, 0, myPlayer.z);
        tSplitIndicatorGroup.rotation.y = Math.atan2(dx, dz) + Math.PI;
        return;
    }
    tSplitIndicatorGroup.visible = false;
    if (ind.shape === 'line') {
        circleRangeMesh.visible = false;
        circleTargetGroup.visible = false;
        lineIndicatorGroup.visible = true;
        const key = `${ind.width}x${ind.range}`;
        let geo = lineGeoCache.get(key);
        if (!geo) {
            geo = new THREE.PlaneGeometry(ind.width, ind.range);
            geo.translate(0, ind.range / 2, 0);
            geo.rotateX(-Math.PI / 2);
            lineGeoCache.set(key, geo);
        }
        if (lineIndicatorMesh.geometry !== geo) {
            lineIndicatorMesh.geometry = geo;
        }
        lineIndicatorMat.color.setHex(ind.colorHex);
        lineIndicatorGroup.position.set(myPlayer.x, 0, myPlayer.z);
        const dx = state.mouseWorld.x - myPlayer.x;
        const dz = state.mouseWorld.z - myPlayer.z;
        lineIndicatorGroup.rotation.y = Math.atan2(dx, dz) + Math.PI;
        return;
    }
    lineIndicatorGroup.visible = false;
    circleRangeMesh.visible = true;
    circleRangeMesh.position.set(myPlayer.x, 3, myPlayer.z);
    circleRangeMesh.scale.setScalar(ind.range);
    circleRangeRingMat.color.setHex(0x0ac8b9);
    circleTargetGroup.visible = true;
    const dx = state.mouseWorld.x - myPlayer.x;
    const dz = state.mouseWorld.z - myPlayer.z;
    const dist = Math.hypot(dx, dz);
    const clampedDist = Math.min(dist, ind.range);
    const tx = dist > 1e-3 ? myPlayer.x + (dx / dist) * clampedDist : myPlayer.x;
    const tz = dist > 1e-3 ? myPlayer.z + (dz / dist) * clampedDist : myPlayer.z;
    circleTargetGroup.position.set(tx, 0, tz);
    circleTargetFill.scale.setScalar(ind.radius);
    circleTargetRim.scale.setScalar(ind.radius);
    circleTargetFillMat.color.setHex(ind.colorHex);
    circleTargetRimMat.color.setHex(0x0ac8b9);
}
