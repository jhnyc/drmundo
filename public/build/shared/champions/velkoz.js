import { LOL_SCALE } from '../constants.js';
export const VEL_KOZ_CONFIG = {
    id: 'velkoz',
    name: "Vel'Koz",
    title: 'The Eye of the Void',
    defaultPlayerName: "Vel'Koz",
    defaultBotName: "Arclight Vel'Koz (Bot)",
    roleTag: 'Geometry Sniper',
    accentColor: '#d94dff',
    accentHex: 0xd94dff,
    victoryLine: 'Knowledge through... disintegration!',
    fightBannerSub: 'BEND PLASMA FISSION ANGLES & DODGE THE SPLIT',
    stats: {
        maxHp: 1720,
        hpRegenPerSec: 8,
        baseMoveSpeed: 375,
        hitboxRadius: 65
    },
    hud: {
        level: 9,
        displayStats: {
            ad: 55,
            armor: 64,
            mr: 52
        },
        resource: {
            type: 'mana',
            barColor: '#3498db',
            label: 'Mana'
        },
        accuracyLabel: 'Fission Acc',
        hitsStatLabel: 'Fission Hits',
        icons: {
            circle: '/assets/icons/velkoz_circle.png',
            square: '/assets/icons/velkoz_square.png',
            passive: '/assets/icons/velkoz_p.png',
            q: '/assets/icons/velkoz_q.png',
            q2: '/assets/icons/velkoz_q2.png',
            w: '/assets/icons/velkoz_w.png',
            e: '/assets/icons/velkoz_e.png',
            r: '/assets/icons/velkoz_r.png'
        },
        passive: {
            name: 'Organic Deconstruction',
            description: 'Precision Void geometry channels 8 HP/s regeneration and high-velocity Plasma Fission.'
        },
        disabledAbilities: {
            w: { name: 'Void Rift', description: 'Disabled in Baron Pit 1v1' },
            e: { name: 'Tectonic Disruption', description: 'Disabled in Baron Pit 1v1' },
            r: { name: 'Life Form Disintegration Ray', description: 'Disabled in Baron Pit 1v1' }
        }
    },
    model: {
        kind: 'glb',
        url: '/assets/models/velkoz.glb',
        scale: LOL_SCALE * 0.92,
        pelvisBones: ['Root'],
        pelvisRootMotionFactor: 0.15,
        castOriginBone: 'Buffbone_Cstm_EyeBall',
        castAnimDuration: 0.92,
        clips: {
            idle: {
                clipName: 'Velkoz_Idle1v2.anm',
                fallbackClipName: 'Velkoz_LookAround.anm',
                loop: 'repeat',
                timeScale: 1.0
            },
            run: { clipName: 'Run', loop: 'repeat', timeScale: 1.08 },
            run_haste: { clipName: 'Run_Haste', fallbackClipName: 'Run', loop: 'repeat', timeScale: 1.2 },
            q_cast: {
                clipName: 'Spell1',
                loop: 'once',
                clampWhenFinished: true,
                timeScale: 1.08
            },
            death: { clipName: 'Death_Base', loop: 'once', clampWhenFinished: true, timeScale: 1.0 },
            taunt: { clipName: 'Taunt', loop: 'repeat', timeScale: 1.0 },
            joke: { clipName: 'Joke', loop: 'repeat', timeScale: 1.0 },
            dance: { clipName: 'Dance', loop: 'repeat', timeScale: 1.0 },
            laugh: { clipName: 'Laugh', loop: 'repeat', timeScale: 1.0 },
            recall: { clipName: 'Recall', fallbackClipName: 'Channel', loop: 'repeat', timeScale: 1.0 }
        }
    },
    q: {
        archetype: 'split_projectile',
        name: 'Plasma Fission',
        description: 'Fires a plasma bolt that slows by 70%. Reactivate Q (or hit max range/enemy) to split it 90° into two faster bolts.',
        costLabel: 'Q1 / Q2',
        hpCost: 0,
        refundOnHit: 0,
        cooldown: 5.0,
        castTime: 0.25,
        range: 1100,
        speed: 1300,
        radius: 50,
        spawnOffset: 60,
        recastDelay: 0.25,
        split: {
            range: 1100,
            speed: 2100,
            radius: 45
        },
        damage: {
            flatMin: 275,
            percentCurrentHp: 0.1
        },
        slow: {
            percent: 0.7,
            duration: 1.6
        },
        indicator: {
            shape: 't_split',
            width: 100,
            range: 1100,
            splitWidth: 90,
            splitRange: 1100,
            colorHex: 0xd94dff
        },
        projectileVisual: {
            kind: 'void_plasma',
            primaryColorHex: 0xd94dff,
            coreColorHex: 0xfff0ff,
            enemyColorHex: 0xff2b55,
            ballTextureUrl: '/assets/vfx/velkoz_q_ball.png',
            coreCenterTextureUrl: '/assets/vfx/velkoz_q_core_center.png',
            coreGlowTextureUrl: '/assets/vfx/velkoz_q_core_glow.png',
            coreRingTextureUrl: '/assets/vfx/velkoz_q_core_ring.png',
            trailTextureUrl: '/assets/vfx/velkoz_q_trail.png',
            lightningTextureUrl: '/assets/vfx/velkoz_q_lightning.png',
            ringTextureUrl: '/assets/vfx/velkoz_q_ring.png',
            ringRedTextureUrl: '/assets/vfx/velkoz_q_ring_red.png',
            implodeCircleTextureUrl: '/assets/vfx/velkoz_q_implode_circle.png',
            implodeDotsTextureUrl: '/assets/vfx/velkoz_q_implode_dots.png',
            splitExplosionTextureUrl: '/assets/vfx/velkoz_q_split_explosion.png',
            splitSparkTextureUrl: '/assets/vfx/velkoz_q_split_spark.png',
            hitTextureUrl: '/assets/vfx/velkoz_q_tar.png',
            voidGlowTextureUrl: '/assets/vfx/velkoz_q_void_glow.png',
            tentaclesTextureUrl: '/assets/vfx/velkoz_q_tentacles.png',
            telegraphTextureUrl: '/assets/vfx/velkoz_q_telegraph.png',
            windupTextureUrl: '/assets/vfx/velkoz_q_windup.png',
            starTrailTextureUrl: '/assets/vfx/velkoz_q_startrail.png',
            ashTextureUrl: '/assets/vfx/velkoz_q_ash.png'
        },
        vfx: {
            hitColorHex: 0xe666ff,
            missColorHex: 0x9b59b6
        }
    },
    audio: {
        chooseVo: ['/assets/audio/velkoz_choose_vo.ogg'],
        tauntVo: ['/assets/audio/velkoz_taunt_vo_0.ogg', '/assets/audio/velkoz_ban_vo.ogg'],
        qCastSfx: ['/assets/audio/velkoz_q_cast_sfx.ogg'],
        qCastSfxVolume: 1.0,
        qCastVo: ['/assets/audio/velkoz_q_vo_0.ogg', '/assets/audio/velkoz_q_vo_1.ogg'],
        qCastVoChance: 0.4,
        qSplitSfx: ['/assets/audio/velkoz_q_split_sfx.ogg'],
        qSplitSfxVolume: 1.05,
        qHitSfx: ['/assets/audio/velkoz_q_hit_sfx.ogg'],
        qHitSfxVolume: 1.15
    }
};
