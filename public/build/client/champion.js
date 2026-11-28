import * as THREE from 'three';
import { clone as cloneSkinned } from 'three/addons/utils/SkeletonUtils.js';
import { DEFAULT_CHAMPION_ID, getChampionConfig } from '../shared/champions/index.js';
import { ensureKtx2Loader, gltfLoader, objLoader, scene, scheduleKtx2Dispose, textureLoader } from './scene.js';
const _pelvisWorld = new THREE.Vector3();
const _castOriginFallback = new THREE.Vector3();
const sharedShadowGeo = new THREE.CircleGeometry(52, 24);
sharedShadowGeo.rotateX(-Math.PI / 2);
const sharedShadowMat = new THREE.MeshBasicMaterial({
    color: 0x000000,
    transparent: true,
    opacity: 0.42,
    depthWrite: false
});
const gltfTemplateCache = new Map();
const gltfLoadingPromises = new Map();
function collectMaterialTextures(mat, out) {
    const rec = mat;
    for (const key of ['map', 'normalMap', 'roughnessMap', 'metalnessMap', 'emissiveMap']) {
        const val = rec[key];
        if (val && val.isTexture) {
            out.add(val);
        }
    }
}
async function loadChampionGltfTemplate(championId) {
    const cached = gltfTemplateCache.get(championId);
    if (cached)
        return cached;
    const inflight = gltfLoadingPromises.get(championId);
    if (inflight)
        return inflight;
    const config = getChampionConfig(championId);
    const promise = (async () => {
        ensureKtx2Loader();
        try {
            const gltf = await gltfLoader.loadAsync(config.model.url);
            // Prune unreferenced animation clips so mixer caches and memory stay lean
            const wantedClipNames = new Set();
            for (const clipCfg of Object.values(config.model.clips)) {
                if (clipCfg.clipName)
                    wantedClipNames.add(clipCfg.clipName);
                if (clipCfg.fallbackClipName)
                    wantedClipNames.add(clipCfg.fallbackClipName);
            }
            let prunedAnimations = gltf.animations.filter((clip) => wantedClipNames.has(clip.name));
            if (prunedAnimations.length === 0 && gltf.animations.length > 0) {
                prunedAnimations = [gltf.animations[0]];
            }
            // Prune permanently invisible meshes and their orphaned GPU textures
            const hiddenMeshes = [];
            const keptTextures = new Set();
            gltf.scene.traverse((child) => {
                if (!child.isMesh)
                    return;
                const mesh = child;
                const mat = mesh.material;
                if (mat && !Array.isArray(mat)) {
                    const ud = (mat.userData || {});
                    if (ud.visible === false) {
                        hiddenMeshes.push(mesh);
                        return;
                    }
                    collectMaterialTextures(mat, keptTextures);
                }
                else if (Array.isArray(mat)) {
                    for (const m of mat) {
                        collectMaterialTextures(m, keptTextures);
                    }
                }
            });
            const orphanTextures = new Set();
            for (const mesh of hiddenMeshes) {
                mesh.parent?.remove(mesh);
                mesh.geometry?.dispose();
                const mat = mesh.material;
                if (mat && !Array.isArray(mat)) {
                    collectMaterialTextures(mat, orphanTextures);
                    mat.dispose();
                }
            }
            for (const tex of orphanTextures) {
                if (!keptTextures.has(tex)) {
                    tex.dispose();
                }
            }
            const entry = {
                scene: gltf.scene,
                animations: prunedAnimations
            };
            gltfTemplateCache.set(championId, entry);
            return entry;
        }
        finally {
            scheduleKtx2Dispose();
            gltfLoadingPromises.delete(championId);
        }
    })();
    gltfLoadingPromises.set(championId, promise);
    return promise;
}
export class ChampionRig {
    slot;
    root;
    championId = null;
    config;
    model = null;
    pelvisNode = null;
    castOriginNode = null;
    mixer = null;
    clips = new Map();
    activeAction = null;
    currentAnimKey = '';
    castHiddenMesh = null;
    castHoldTimer = 0;
    loadToken = 0;
    shadowDisc;
    bodyMaterials = [];
    flashTintTimer = 0;
    healTintTimer = 0;
    ghostTrailEmitTimer = 0;
    lastTintHex = -1;
    lastEmissiveInt = -1;
    lastBodyOpacity = -1;
    constructor(slot, initialChampionId = DEFAULT_CHAMPION_ID) {
        this.slot = slot;
        this.config = getChampionConfig(initialChampionId);
        this.root = new THREE.Group();
        scene.add(this.root);
        this.shadowDisc = new THREE.Mesh(sharedShadowGeo, sharedShadowMat);
        this.shadowDisc.position.y = 1.5;
        this.root.add(this.shadowDisc);
        if (slot === 0) {
            this.root.position.set(-300, 0, -300);
            this.root.rotation.y = Math.PI * 0.25;
        }
        else {
            this.root.position.set(300, 0, 300);
            this.root.rotation.y = -Math.PI * 0.75;
        }
    }
    clearCurrentModel() {
        if (this.mixer) {
            this.mixer.stopAllAction();
            if (this.model) {
                this.mixer.uncacheRoot(this.model);
            }
            this.mixer = null;
        }
        this.clips.clear();
        this.activeAction = null;
        this.currentAnimKey = '';
        this.pelvisNode = null;
        this.castOriginNode = null;
        this.castHiddenMesh = null;
        for (const mat of this.bodyMaterials) {
            mat.dispose();
        }
        this.bodyMaterials = [];
        this.lastTintHex = -1;
        this.lastEmissiveInt = -1;
        this.lastBodyOpacity = -1;
        if (this.model) {
            this.root.remove(this.model);
            this.model = null;
        }
    }
    async load(championId = this.config.id) {
        if (this.championId === championId && this.model)
            return;
        const token = ++this.loadToken;
        this.championId = championId;
        this.config = getChampionConfig(championId);
        const modelCfg = this.config.model;
        const shadowScale = Math.max(0.8, this.config.stats.hitboxRadius / 65);
        this.shadowDisc.scale.setScalar(shadowScale);
        const template = await loadChampionGltfTemplate(championId);
        if (token !== this.loadToken)
            return;
        this.clearCurrentModel();
        this.model = cloneSkinned(template.scene);
        this.model.scale.setScalar(modelCfg.scale);
        this.model.position.set(0, 0, 0);
        for (const boneName of modelCfg.pelvisBones) {
            const node = this.model.getObjectByName(boneName);
            if (node) {
                this.pelvisNode = node;
                break;
            }
        }
        if (modelCfg.castOriginBone) {
            this.castOriginNode = this.model.getObjectByName(modelCfg.castOriginBone) || null;
        }
        const hideCfg = modelCfg.castMeshHide;
        this.model.traverse((child) => {
            if (child.isMesh) {
                const mesh = child;
                mesh.frustumCulled = false;
                mesh.castShadow = false;
                mesh.receiveShadow = false;
                if (mesh.material && !Array.isArray(mesh.material)) {
                    const mat = mesh.material.clone();
                    mat.side = THREE.DoubleSide;
                    mat.forceSinglePass = true;
                    mesh.material = mat;
                    const ud = (mat.userData || {});
                    mesh.visible = true;
                    this.bodyMaterials.push(mat);
                    if (hideCfg &&
                        (mat.name === hideCfg.materialName ||
                            (hideCfg.materialHash !== undefined && ud.hash === hideCfg.materialHash))) {
                        this.castHiddenMesh = mesh;
                    }
                }
            }
        });
        this.root.add(this.model);
        this.mixer = new THREE.AnimationMixer(this.model);
        for (const clip of template.animations) {
            this.clips.set(clip.name, clip);
        }
        this.playAnim('idle', true);
    }
    playAnim(animKey, forceRestart = false) {
        if (!this.mixer)
            return;
        if (this.currentAnimKey === animKey && !forceRestart)
            return;
        const clipCfg = this.config.model.clips[animKey] || this.config.model.clips.idle;
        const clip = this.clips.get(clipCfg.clipName) ||
            (clipCfg.fallbackClipName ? this.clips.get(clipCfg.fallbackClipName) : undefined) ||
            this.clips.values().next().value;
        if (!clip)
            return;
        this.currentAnimKey = animKey;
        const nextAction = this.mixer.clipAction(clip);
        nextAction.reset();
        if (clipCfg.loop === 'once') {
            nextAction.setLoop(THREE.LoopOnce, 1);
            nextAction.clampWhenFinished = Boolean(clipCfg.clampWhenFinished ?? true);
        }
        else {
            nextAction.setLoop(THREE.LoopRepeat, Infinity);
        }
        nextAction.timeScale = clipCfg.timeScale ?? 1.0;
        if (this.activeAction && this.activeAction !== nextAction) {
            nextAction.crossFadeFrom(this.activeAction, 0.12, false);
        }
        nextAction.play();
        this.activeAction = nextAction;
    }
    getCastOriginWorldPos(out) {
        if (this.castOriginNode) {
            this.castOriginNode.updateWorldMatrix(true, false);
            this.castOriginNode.getWorldPosition(out);
            out.y = Math.max(40, out.y);
            return out;
        }
        return out.set(this.root.position.x, 95, this.root.position.z);
    }
    triggerCastVisual() {
        this.playAnim('q_cast', true);
        if (this.config.model.castMeshHide) {
            this.castHoldTimer = this.config.model.castMeshHide.totalDuration;
        }
        else {
            this.castHoldTimer = this.config.model.castAnimDuration ?? Math.max(0.45, this.config.q.castTime);
        }
    }
    triggerFlashBlink(toX, toZ) {
        this.root.position.x = toX;
        this.root.position.z = toZ;
        this.flashTintTimer = 0.3;
    }
    triggerHealOverlay() {
        this.healTintTimer = 0.55;
    }
    update(dt, serverPlayer, onGhostTrailStep, nowSec = 0) {
        if (serverPlayer?.championId && serverPlayer.championId !== this.championId) {
            void this.load(serverPlayer.championId);
        }
        if (this.mixer) {
            this.mixer.update(dt);
        }
        const hideCfg = this.config.model.castMeshHide;
        if (this.castHoldTimer > 0) {
            this.castHoldTimer = Math.max(0, this.castHoldTimer - dt);
        }
        if (this.castHiddenMesh && hideCfg) {
            if (this.castHoldTimer > 0) {
                this.castHiddenMesh.visible = this.castHoldTimer > hideCfg.visibleBeforeRemaining;
            }
            else {
                this.castHiddenMesh.visible = true;
            }
        }
        if (this.flashTintTimer > 0)
            this.flashTintTimer = Math.max(0, this.flashTintTimer - dt);
        if (this.healTintTimer > 0)
            this.healTintTimer = Math.max(0, this.healTintTimer - dt);
        if (!serverPlayer) {
            this.root.visible = false;
            return;
        }
        this.root.visible = true;
        const lerpFactor = Math.min(1, dt * 22);
        this.root.position.x += (serverPlayer.x - this.root.position.x) * lerpFactor;
        this.root.position.z += (serverPlayer.z - this.root.position.z) * lerpFactor;
        const diffAngle = Math.atan2(Math.sin(serverPlayer.angle - this.root.rotation.y), Math.cos(serverPlayer.angle - this.root.rotation.y));
        this.root.rotation.y += diffAngle * Math.min(1, dt * 18);
        if (this.model && this.pelvisNode) {
            this.pelvisNode.updateWorldMatrix(true, false);
            this.pelvisNode.getWorldPosition(_pelvisWorld);
            this.root.worldToLocal(_pelvisWorld);
            const factor = this.config.model.pelvisRootMotionFactor;
            this.model.position.x -= _pelvisWorld.x * factor;
            this.model.position.z -= _pelvisWorld.z * factor;
        }
        // Airborne knockup arc (applies cleanly to any GLB champion)
        const knockupTimer = serverPlayer.knockupTimer ?? 0;
        const knockupDuration = serverPlayer.knockupDuration ?? 0;
        const baseShadowScale = Math.max(0.8, this.config.stats.hitboxRadius / 65);
        if (this.model) {
            if (knockupTimer > 0 && knockupDuration > 0) {
                const progress = Math.max(0, Math.min(1, 1 - knockupTimer / knockupDuration));
                const arcY = Math.sin(progress * Math.PI) * 155;
                this.model.position.y = arcY;
                this.shadowDisc.scale.setScalar(baseShadowScale * (1 - 0.35 * Math.sin(progress * Math.PI)));
            }
            else {
                this.model.position.y = 0;
                this.shadowDisc.scale.setScalar(baseShadowScale);
            }
        }
        const lockRemaining = hideCfg ? hideCfg.lockAnimUntilRemaining : 0.05;
        if (this.currentAnimKey === 'q_cast' && this.castHoldTimer > lockRemaining) {
            // Allow cast animation to play through release
        }
        else {
            this.playAnim(serverPlayer.anim || 'idle');
        }
        let emissiveHex = 0x000000;
        let colorHex = 0xffffff;
        let emissiveInt = 0.0;
        let bodyOpacity = 1.0;
        if (this.flashTintTimer > 0) {
            emissiveHex = 0xffaa1d;
            colorHex = 0xfff0b5;
            emissiveInt = (this.flashTintTimer / 0.3) * 1.65;
        }
        else if (this.healTintTimer > 0) {
            emissiveHex = 0x26e658;
            colorHex = 0xc2ffd2;
            emissiveInt = (this.healTintTimer / 0.55) * 1.15;
        }
        else if (serverPlayer.ghostTimer > 0) {
            emissiveHex = 0x16a8ff;
            colorHex = 0xd4f0ff;
            emissiveInt = 0.52 + Math.sin(nowSec * 14) * 0.14;
            bodyOpacity = 0.86;
        }
        else if (serverPlayer.slowTimer > 0) {
            emissiveHex = 0x5c2d91;
            colorHex = 0xdcc4ff;
            emissiveInt = 0.32;
        }
        const tintKey = emissiveHex ^ (colorHex << 1);
        if (tintKey !== this.lastTintHex ||
            Math.abs(emissiveInt - this.lastEmissiveInt) > 0.005 ||
            bodyOpacity !== this.lastBodyOpacity) {
            this.lastTintHex = tintKey;
            this.lastEmissiveInt = emissiveInt;
            this.lastBodyOpacity = bodyOpacity;
            for (const mat of this.bodyMaterials) {
                if ('emissive' in mat && mat.emissive) {
                    mat.emissive.setHex(emissiveHex);
                    mat.emissiveIntensity = emissiveInt;
                }
                else {
                    mat.color.setHex(colorHex);
                }
                if (bodyOpacity < 0.99) {
                    mat.transparent = true;
                    mat.opacity = bodyOpacity;
                }
                else {
                    mat.transparent = false;
                    mat.opacity = 1.0;
                }
            }
        }
        if (serverPlayer.ghostTimer > 0) {
            this.ghostTrailEmitTimer -= dt;
            if (this.ghostTrailEmitTimer <= 0) {
                this.ghostTrailEmitTimer = 0.042;
                onGhostTrailStep?.(this.root.position.x, this.root.position.z, this.root.rotation.y);
            }
        }
        else {
            this.ghostTrailEmitTimer = 0;
        }
    }
}
export const championRigs = [
    new ChampionRig(0, DEFAULT_CHAMPION_ID),
    new ChampionRig(1, DEFAULT_CHAMPION_ID)
];
const projectileTemplateCache = new Map();
const projectileLoadingPromises = new Map();
export function getCachedProjectileTemplate(championId) {
    const champ = getChampionConfig(championId);
    if (champ.q.archetype !== 'linear_projectile')
        return null;
    if (champ.q.projectileVisual.kind !== 'obj_model')
        return null;
    const key = `${champ.q.projectileVisual.objUrl}|${champ.q.projectileVisual.textureUrl}`;
    const cached = projectileTemplateCache.get(key);
    if (!cached) {
        void loadProjectileTemplate(champ.q.projectileVisual);
        return null;
    }
    return cached;
}
export async function loadProjectileTemplate(visual) {
    if (visual.kind !== 'obj_model')
        return null;
    const key = `${visual.objUrl}|${visual.textureUrl}`;
    const existing = projectileTemplateCache.get(key);
    if (existing)
        return existing;
    const inflight = projectileLoadingPromises.get(key);
    if (inflight)
        return inflight;
    const promise = (async () => {
        try {
            const [weaponObj, weaponTex] = await Promise.all([
                objLoader.loadAsync(visual.objUrl),
                textureLoader.loadAsync(visual.textureUrl)
            ]);
            weaponTex.colorSpace = THREE.SRGBColorSpace;
            const group = new THREE.Group();
            weaponObj.traverse((child) => {
                if (child.isMesh) {
                    const mesh = child;
                    mesh.geometry.center();
                    mesh.material = new THREE.MeshBasicMaterial({
                        map: weaponTex,
                        color: 0xe6fff0,
                        side: THREE.DoubleSide
                    });
                }
            });
            weaponObj.scale.setScalar(visual.scale);
            group.add(weaponObj);
            projectileTemplateCache.set(key, group);
            return group;
        }
        catch {
            return null;
        }
        finally {
            projectileLoadingPromises.delete(key);
        }
    })();
    projectileLoadingPromises.set(key, promise);
    return promise;
}
const zoneMeshTemplateCache = new Map();
const zoneMeshLoadingPromises = new Map();
export function getCachedZoneMeshTemplate(championId) {
    const champ = getChampionConfig(championId);
    if (champ.q.archetype !== 'delayed_ground_aoe')
        return null;
    const vis = champ.q.zoneVisual;
    if (!vis.meshUrl || !vis.meshTextureUrl)
        return null;
    const key = `${vis.meshUrl}|${vis.meshTextureUrl}`;
    const cached = zoneMeshTemplateCache.get(key);
    if (!cached) {
        void loadZoneMeshTemplate(vis);
        return null;
    }
    return cached;
}
export async function loadZoneMeshTemplate(vis) {
    if (!vis.meshUrl || !vis.meshTextureUrl)
        return null;
    const key = `${vis.meshUrl}|${vis.meshTextureUrl}`;
    const existing = zoneMeshTemplateCache.get(key);
    if (existing)
        return existing;
    const inflight = zoneMeshLoadingPromises.get(key);
    if (inflight)
        return inflight;
    const promise = (async () => {
        try {
            const [spikeObj, spikeTex] = await Promise.all([
                objLoader.loadAsync(vis.meshUrl),
                textureLoader.loadAsync(vis.meshTextureUrl)
            ]);
            spikeTex.colorSpace = THREE.SRGBColorSpace;
            const group = new THREE.Group();
            spikeObj.traverse((child) => {
                if (child.isMesh) {
                    const mesh = child;
                    mesh.material = new THREE.MeshBasicMaterial({
                        map: spikeTex,
                        color: vis.spikeColorHex,
                        side: THREE.DoubleSide,
                        forceSinglePass: true,
                        transparent: true,
                        opacity: 1
                    });
                }
            });
            group.add(spikeObj);
            zoneMeshTemplateCache.set(key, group);
            return group;
        }
        catch {
            return null;
        }
        finally {
            zoneMeshLoadingPromises.delete(key);
        }
    })();
    zoneMeshLoadingPromises.set(key, promise);
    return promise;
}
