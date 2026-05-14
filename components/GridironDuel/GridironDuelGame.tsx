import React, { useEffect, useRef, useState } from 'react';
import { View, Text, StyleSheet, Pressable, Platform, Animated, Image } from 'react-native';
import { useGameplayVisuals } from '@/lib/gamification-api';
import { Ionicons } from '@expo/vector-icons';
import { useTheme } from '@/contexts/ThemeContext';
import { Colors } from '@/constants/colors';
import {
  MAX_LAUNCH_ANGLE_RAD,
  computeFgGeometry,
  simulateKick,
  FG_NEAR_DISTANCE,
  FG_FAR_DISTANCE,
  ballPositionAt,
  defenderForRound,
  defenderHandPositionAt,
  gustDeltaVxForCanvas,
  gustForRound,
  isCrossingPerfect,
  multiplierForStreak,
  sweetSpotCenterX,
  sweetSpotHalfWidthPx,
  type FgDefenderEvent,
  type FgGustEvent,
} from '@shared/gridiron-duel/fg-physics';

// Stadium photo used as the photo-realistic background for Receiver Reflex
// AND Field Goal Frenzy. Loaded once and drawn directly to canvas behind
// the football targets / behind the goal post for a more realistic look.
const RECEIVER_FIELD_BG = require('@/attached_assets/Field_Goal_Frenzy_1777560065524.jpg');
const FG_FIELD_BG = RECEIVER_FIELD_BG;
const FIELD_GOAL_FRENZY_LOGO = require('@/attached_assets/Field_Goal_Frenzy_Logo_1777565753042.jpg');
const RECEIVER_REFLEX_LOGO = require('@/attached_assets/Receiver_Reflex_Logo_1777565774836.jpg');

// Photo-realistic goal post image (transparent PNG). Loaded once at mount
// and drawn each frame in renderFgScene. The image's left/right uprights
// and crossbar live at known fractional coordinates inside the PNG —
// see GOAL_POST_* constants in renderFgScene — and we pre-cache it so the
// first kick of the match doesn't flash empty uprights.
const GOAL_POST_IMG = require('@/attached_assets/goal_post_1777500000000.png');
// Photo-realistic football images used by Receiver Reflex (and FG flight).
// FOOTBALL_IMG is a transparent-background ball drawn rotated each frame
// to render an in-flight spiral. FOOTBALL_CATCH_IMG is the hands+ball
// composite drawn on a successful catch in place of the procedural hands.
const FOOTBALL_IMG = require('@/attached_assets/Football_1777561074966.png');
const FOOTBALL_CATCH_IMG = require('@/attached_assets/Football_Catch_1777561512961.png');

// Goal post asset coordinates (1024x1024 PNG, fraction of width/height) and
// the kick physics live in `shared/gridiron-duel/fg-physics.ts` so the
// server scores against the exact same trajectory the canvas renders.

// Render a single American football centered at (px, py), rotated by the
// given angle (radians). Used by Receiver Reflex to draw incoming spirals.
// When `img` is provided and loaded, draws the photo-realistic football
// image rotated around its center; otherwise falls back to the procedural
// vector ball so the canvas never goes blank while the asset loads.
function drawFootball(
  ctx: CanvasRenderingContext2D,
  px: number,
  py: number,
  radiusX: number,
  radiusY: number,
  angle: number,
  img?: HTMLImageElement | null,
) {
  if (img && img.naturalWidth > 0) {
    ctx.save();
    ctx.translate(px, py);
    ctx.rotate(angle);
    // Fit the image inside a square sized to the football's long axis so
    // the on-screen footprint matches the procedural ball, while preserving
    // the photo's natural aspect ratio (the asset is roughly head-on so it
    // reads as a ball rather than a stretched ellipse).
    const target = radiusX * 2;
    const aspect = img.naturalWidth / img.naturalHeight;
    let drawW: number, drawH: number;
    if (aspect >= 1) {
      drawW = target;
      drawH = target / aspect;
    } else {
      drawH = target;
      drawW = target * aspect;
    }
    ctx.drawImage(img, -drawW / 2, -drawH / 2, drawW, drawH);
    ctx.restore();
    return;
  }

  ctx.save();
  ctx.translate(px, py);
  ctx.rotate(angle);

  // Brown leather body
  ctx.fillStyle = '#7c2d12';
  ctx.beginPath();
  ctx.ellipse(0, 0, radiusX, radiusY, 0, 0, Math.PI * 2);
  ctx.fill();

  // Subtle highlight to suggest a curved leather surface
  const sheen = ctx.createLinearGradient(0, -radiusY, 0, radiusY);
  sheen.addColorStop(0, 'rgba(255,255,255,0.18)');
  sheen.addColorStop(1, 'rgba(0,0,0,0.18)');
  ctx.fillStyle = sheen;
  ctx.beginPath();
  ctx.ellipse(0, 0, radiusX, radiusY, 0, 0, Math.PI * 2);
  ctx.fill();

  // Outline
  ctx.strokeStyle = '#3b1208';
  ctx.lineWidth = Math.max(1, radiusX * 0.045);
  ctx.beginPath();
  ctx.ellipse(0, 0, radiusX, radiusY, 0, 0, Math.PI * 2);
  ctx.stroke();

  // White laces band running across the long axis
  ctx.strokeStyle = '#f8fafc';
  ctx.lineWidth = Math.max(1.2, radiusX * 0.07);
  ctx.beginPath();
  ctx.moveTo(-radiusX * 0.42, 0);
  ctx.lineTo(radiusX * 0.42, 0);
  ctx.stroke();

  // Cross-laces
  const laceCount = 4;
  const laceSpan = radiusX * 0.55;
  const laceY = radiusY * 0.32;
  ctx.lineWidth = Math.max(1, radiusX * 0.05);
  for (let i = 0; i < laceCount; i++) {
    const t = i / (laceCount - 1);
    const lx = -laceSpan / 2 + t * laceSpan;
    ctx.beginPath();
    ctx.moveTo(lx, -laceY);
    ctx.lineTo(lx, laceY);
    ctx.stroke();
  }

  ctx.restore();
}

// Render a single small cupped catching hand at (px, py). `side` is -1
// for the left hand (drawn at the bottom-left of the ball) and 1 for the
// right hand (drawn at the bottom-right). `rx`/`ry` are the hand's
// palm radii (sized small relative to the ball). `alpha` controls fade.
function drawCatchingHand(
  ctx: CanvasRenderingContext2D,
  px: number,
  py: number,
  rx: number,
  ry: number,
  side: 1 | -1,
  alpha: number,
) {
  if (alpha <= 0) return;
  const skin = '#e6b48a';
  const skinShadow = '#a86a3d';
  const nail = '#f3d2b3';
  const prevAlpha = ctx.globalAlpha;
  ctx.globalAlpha = Math.min(1, alpha);

  ctx.save();
  ctx.translate(px, py);
  // Tilt the palm inward toward the ball above. Right hand mirrors left.
  ctx.rotate(side * -0.55);

  const palmW = rx;
  const palmH = ry;

  // Palm shadow underlay for a bit of depth
  ctx.fillStyle = skinShadow;
  ctx.beginPath();
  ctx.ellipse(0, palmH * 0.2, palmW * 1.05, palmH * 1.08, 0, 0, Math.PI * 2);
  ctx.fill();

  // Palm
  ctx.fillStyle = skin;
  ctx.beginPath();
  ctx.ellipse(0, 0, palmW, palmH, 0, 0, Math.PI * 2);
  ctx.fill();

  // Four small fingers along the top edge of the palm (reaching toward
  // the ball above the hand).
  const fingerR = palmH * 0.4;
  const fingerSpan = palmW * 1.2;
  for (let i = 0; i < 4; i++) {
    const t = i / 3;
    const fx = -fingerSpan / 2 + t * fingerSpan;
    const fy = -palmH * 0.85;
    ctx.fillStyle = skin;
    ctx.beginPath();
    ctx.ellipse(fx, fy, fingerR * 0.7, fingerR, 0, 0, Math.PI * 2);
    ctx.fill();
    // Tiny fingernail highlight
    ctx.fillStyle = nail;
    ctx.beginPath();
    ctx.ellipse(fx, fy - fingerR * 0.45, fingerR * 0.38, fingerR * 0.26, 0, 0, Math.PI * 2);
    ctx.fill();
  }

  // Thumb on the inside (toward the ball / center of the catch)
  ctx.fillStyle = skin;
  ctx.beginPath();
  ctx.ellipse(side * -palmW * 0.9, -palmH * 0.05, fingerR * 0.9, fingerR * 0.55, side * -0.6, 0, Math.PI * 2);
  ctx.fill();

  // Subtle palm crease
  ctx.strokeStyle = 'rgba(120, 70, 35, 0.45)';
  ctx.lineWidth = Math.max(1, palmH * 0.06);
  ctx.beginPath();
  ctx.moveTo(-palmW * 0.55, palmH * 0.1);
  ctx.quadraticCurveTo(0, palmH * 0.35, palmW * 0.55, palmH * 0.05);
  ctx.stroke();

  ctx.restore();
  ctx.globalAlpha = prevAlpha;
}

// Big retro "IT'S GOOD!" celebration banner for a successful field goal.
// Pops in fast (≤180ms scale-up with overshoot), holds, then fades.
// `age` is ms since the made result was recorded.
function drawItsGoodBanner(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  age: number,
) {
  // Scale curve: overshoot to 1.15 by 180ms, settle to 1.0 by 320ms,
  // then hold. Fade alpha to 0 between 1300–1800ms.
  let scale = 1;
  if (age < 180) {
    const t = age / 180;
    scale = 1.25 * t;
  } else if (age < 320) {
    const t = (age - 180) / 140;
    scale = 1.25 - 0.25 * t;
  }
  let alpha = 1;
  if (age > 1300) {
    alpha = Math.max(0, 1 - (age - 1300) / 500);
  }

  const cx = w / 2;
  const cy = h * 0.32;
  const baseSize = Math.max(36, Math.min(96, Math.floor(w * 0.13)));
  const fontSize = Math.round(baseSize * scale);
  // BebasNeue is loaded at app startup (@expo-google-fonts/bebas-neue) and
  // is available globally in canvas font strings on web. Fall back to
  // Impact / sans-serif if the font isn't ready yet.
  const fontFamily = '"BebasNeue_400Regular", "Bebas Neue", Impact, "Arial Black", sans-serif';

  ctx.save();
  ctx.globalAlpha = alpha;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.font = `${fontSize}px ${fontFamily}`;

  const text = "IT'S GOOD!";

  // Drop shadow for depth
  ctx.shadowColor = 'rgba(0, 0, 0, 0.85)';
  ctx.shadowBlur = 18;
  ctx.shadowOffsetY = 6;

  // Heavy black outline (retro arcade feel)
  ctx.lineJoin = 'round';
  ctx.miterLimit = 2;
  ctx.strokeStyle = '#0b0b0b';
  ctx.lineWidth = Math.max(4, fontSize * 0.12);
  ctx.strokeText(text, cx, cy);

  // Reset shadow before the gradient fill so the gradient stays crisp
  ctx.shadowColor = 'transparent';
  ctx.shadowBlur = 0;
  ctx.shadowOffsetY = 0;

  // Gold gradient fill
  const grad = ctx.createLinearGradient(cx, cy - fontSize / 2, cx, cy + fontSize / 2);
  grad.addColorStop(0, '#FEF3C7');
  grad.addColorStop(0.45, '#FCD34D');
  grad.addColorStop(0.55, '#F59E0B');
  grad.addColorStop(1, '#B45309');
  ctx.fillStyle = grad;
  ctx.fillText(text, cx, cy);

  // Inner highlight stroke for that classic chrome look
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.55)';
  ctx.lineWidth = Math.max(1, fontSize * 0.025);
  ctx.strokeText(text, cx, cy);

  ctx.restore();
}

type Mode = 'field_goal_frenzy' | 'qb_target_blitz';

interface MatchInfo {
  matchId: string;
  mode: Mode;
  wager: number;
  pot: number;
  you: 'p1' | 'p2';
  opponent: { name: string };
  // Server omits this when the post-commit balance read fails; UI hides the chip.
  crownBalance?: number;
}

interface QbTarget {
  id: number;
  x: number;
  y: number;
  vx: number;
  vy: number;
  spawnT: number;
  lifeT: number;
}

interface TurnStartFg {
  type: 'turn_start';
  round: number;
  totalRounds: number;
  active: 'p1' | 'p2';
  turnDeadline: number;
  distance: number;
  windMph: number;
  // Horizontal post offset on the field (-1 = far left hash, 0 = center,
  // +1 = far right hash). Driven by the per-match deterministic layout
  // on the server so both clients see the post in the same place.
  offsetX: number;
  p1Score: number;
  p2Score: number;
}

interface TurnStartQb {
  type: 'turn_start';
  round: number;
  totalRounds: number;
  active: 'p1' | 'p2';
  turnDeadline: number;
  targets: QbTarget[];
  durationMs: number;
  p1Score: number;
  p2Score: number;
}

interface TurnResult {
  type: 'turn_result';
  round: number;
  role: 'p1' | 'p2';
  p1Score: number;
  p2Score: number;
  // FG
  made?: boolean;
  blocked?: boolean;
  perfect?: boolean;
  reason?: 'made' | 'wide' | 'doink' | 'short' | 'blocked';
  basePoints?: number;
  perfectBonus?: number;
  rawPoints?: number;
  multiplier?: number;
  points?: number;
  streakAfter?: number;
  p1Streak?: number;
  p2Streak?: number;
  angle?: number;
  power?: number;
  distance?: number;
  windMph?: number;
  offsetX?: number;
  mode?: Mode;
  // QB
  hits?: number;
  totalTargets?: number;
}

function GridironDuelGameBackground({ mode }: { mode: 'field_goal_frenzy' | 'qb_target_blitz' }) {
  const { gameplayBackgroundUrl } = useGameplayVisuals(mode);
  if (!gameplayBackgroundUrl) return null;
  return (
    <Image
      source={{ uri: gameplayBackgroundUrl }}
      style={StyleSheet.absoluteFill}
      resizeMode="cover"
    />
  );
}

interface Props {
  matchInfo: MatchInfo;
  ws: WebSocket;
  onMessage: (handler: (msg: any) => void) => () => void;
  onExit: () => void;
}

export default function GridironDuelGame({ matchInfo, ws, onMessage, onExit }: Props) {
  const { colors } = useTheme();
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const containerRef = useRef<View | null>(null);
  const [containerSize, setContainerSize] = useState({ width: 800, height: 500 });

  const [round, setRound] = useState(1);
  const [active, setActive] = useState<'p1' | 'p2'>('p1');
  const [p1Score, setP1Score] = useState(0);
  const [p2Score, setP2Score] = useState(0);
  const [turnDeadline, setTurnDeadline] = useState<number>(0);
  const [phase, setPhase] = useState<'waiting' | 'aiming' | 'powering' | 'flight' | 'qb_active' | 'turn_result' | 'round_end' | 'idle'>('waiting');
  const [bannerText, setBannerText] = useState<string>('Get ready…');

  // Field Goal state (refs to avoid re-renders during raf).
  //
  // With swipe-to-kick, `angle` and `power` are derived live from the
  // active player's pointer drag rather than from oscillation meters.
  // Both are normalized — angle is the signed horizontal aim in [-1, 1]
  // (kick goes left/right of the ball) and power is the kick magnitude
  // in [0, 1]. `locked` mirrors them at the moment the player releases
  // and is what we send to the server / replay during flight.
  const fgStateRef = useRef({
    distance: 25,
    offsetX: 0,
    windMph: 0,
    angle: 0,
    power: 0,
    locked: { angle: 0, power: 0 },
    flightT: 0,
    // `at` is when the server result arrived (used to know we *have* an
    // outcome). `shownAt` is the local-render timestamp at which the
    // ball visibly crossed the crossbar between the uprights — that's
    // the instant the "IT'S GOOD!" celebration is allowed to start.
    // Until shownAt is non-null, no celebration is drawn for either
    // player. Misses leave shownAt null and never celebrate (banner
    // gate also checks `made`).
    flightOutcome: null as null | {
      made: boolean;
      blocked: boolean;
      perfect: boolean;
      points: number;
      perfectBonus: number;
      multiplier: number;
      streakAfter: number;
      reason: 'made' | 'wide' | 'doink' | 'short' | 'blocked';
      at: number;
      shownAt: number | null;
      // Banner is rendered when the visible event happens. We hold the
      // intended banner text here and the renderer commits it via
      // setBannerText when the ball clears the post / is blocked / has
      // clearly missed.
      pendingBanner: string;
      bannerCommitted: boolean;
      // Snapshot of the visible block frame so the renderer can freeze
      // the ball there briefly.
      blockedAtT: number | null;
    },
    // Per-round wind gust (long rounds only — derived deterministically
    // from matchId+round). null elsewhere.
    gust: null as FgGustEvent | null,
    // Per-round defender (55-yd only). null elsewhere.
    defender: null as FgDefenderEvent | null,
    // Wall-clock timestamp captured the first frame the gust fires
    // during flight. Drives a brief "GUST!" pulse on the wind indicator
    // chip so the player sees on-HUD feedback in addition to the
    // mid-flight ball nudge.
    gustFlashAt: null as number | null,
  });

  // Streaks (rendered as HUD chips on Field Goal Frenzy).
  const [p1Streak, setP1Streak] = useState(0);
  const [p2Streak, setP2Streak] = useState(0);

  // Active drag state for the swipe-to-kick input. While the player is
  // pressing on the ball we track the drag origin (pixel coords on
  // canvas), the current pointer position, and the timestamp the drag
  // started so we can derive a flick "speed bonus" on release. Only
  // populated for the active player on their own turn.
  const dragRef = useRef<null | {
    startX: number;
    startY: number;
    curX: number;
    curY: number;
    startT: number;
    pointerId: number | null;
  }>(null);

  // QB state
  const qbStateRef = useRef({
    targets: [] as QbTarget[],
    startTime: 0,
    durationMs: QB_DURATION_DEFAULT,
    taps: [] as Array<{ x: number; y: number; t: number }>,
    hitTargetIds: new Set<number>(),
  });

  const lastResultRef = useRef<TurnResult | null>(null);
  const opponentMirrorRef = useRef<{ animation?: any; angle?: number; power?: number; phase?: string; taps?: Array<{ x: number; y: number; t: number }> }>({});

  // Pregame "READY?... HIKE!" callout shown right before each of the
  // player's own turns. Sequence: 'ready' (~750ms) → 'hike' (~600ms) →
  // 'idle'. While the overlay is up, taps are gated and the actual phase
  // transition is deferred so the player gets the full turn duration of
  // un-blocked play.
  const [pregameStep, setPregameStep] = useState<'idle' | 'ready' | 'hike'>('idle');
  const pregameTimersRef = useRef<number[]>([]);
  function clearPregameTimers() {
    pregameTimersRef.current.forEach((id) => clearTimeout(id));
    pregameTimersRef.current = [];
  }
  useEffect(() => () => clearPregameTimers(), []);

  // Pop-in animation for the callout text. Resets and replays on every
  // step change so READY? and HIKE! each get their own bouncy entrance.
  const pregamePopRef = useRef(new Animated.Value(0)).current;
  useEffect(() => {
    if (pregameStep === 'idle') return;
    pregamePopRef.setValue(0);
    Animated.spring(pregamePopRef, {
      toValue: 1,
      friction: 4,
      tension: 110,
      useNativeDriver: false,
    }).start();
  }, [pregameStep, pregamePopRef]);

  // Pre-load the Receiver Reflex stadium photo background once on mount so
  // we can blit it under the targets every frame without re-fetching.
  // Metro on web resolves require()'d image assets to either a string URL or
  // an object like { uri, ... }; handle both shapes.
  const receiverBgImgRef = useRef<HTMLImageElement | null>(null);
  // Pre-load the photo-realistic goal post asset so the first kick of
  // Field Goal Frenzy doesn't flash empty uprights. While the image is
  // still loading we render the legacy vector uprights as a fallback.
  const goalPostImgRef = useRef<HTMLImageElement | null>(null);
  // Photo-realistic football and catching-hands images for Receiver Reflex
  // (and FG flight ball). Cached once at mount so the first spiral of the
  // match doesn't flash empty geometry. The renderer falls back to the
  // procedural football until these resolve.
  const footballImgRef = useRef<HTMLImageElement | null>(null);
  const footballCatchImgRef = useRef<HTMLImageElement | null>(null);
  useEffect(() => {
    if (Platform.OS !== 'web') return;
    function resolveUri(asset: any): string | undefined {
      return typeof asset === 'string'
        ? asset
        : asset?.uri || asset?.default || asset?.src;
    }
    const bgUri = resolveUri(RECEIVER_FIELD_BG);
    if (bgUri) {
      const img = new window.Image();
      img.onload = () => { receiverBgImgRef.current = img; };
      img.src = bgUri;
    }
    const postUri = resolveUri(GOAL_POST_IMG);
    if (postUri) {
      const img = new window.Image();
      img.onload = () => { goalPostImgRef.current = img; };
      img.src = postUri;
    }
    const ballUri = resolveUri(FOOTBALL_IMG);
    if (ballUri) {
      const img = new window.Image();
      img.onload = () => { footballImgRef.current = img; };
      img.src = ballUri;
    }
    const catchUri = resolveUri(FOOTBALL_CATCH_IMG);
    if (catchUri) {
      const img = new window.Image();
      img.onload = () => { footballCatchImgRef.current = img; };
      img.src = catchUri;
    }
  }, []);

  const isYourTurn = active === matchInfo.you;

  useEffect(() => {
    function onResize() {
      if (canvasRef.current) {
        const parent = canvasRef.current.parentElement;
        if (parent) {
          const w = parent.clientWidth;
          const h = parent.clientHeight;
          setContainerSize({ width: w, height: h });
        }
      }
    }
    onResize();
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  // Server message handler
  useEffect(() => {
    const unsub = onMessage((msg: any) => {
      switch (msg.type) {
        case 'turn_start': {
          setRound(msg.round);
          setActive(msg.active);
          setTurnDeadline(msg.turnDeadline);
          setP1Score(msg.p1Score);
          setP2Score(msg.p2Score);
          lastResultRef.current = null;
          opponentMirrorRef.current = {};

          const isYou = msg.active === matchInfo.you;
          // Cancel any in-flight pregame from a previous turn before
          // starting a new one (shouldn't normally overlap, but be safe).
          clearPregameTimers();
          setPregameStep('idle');
          // Pregame countdown is YOU only — the opponent's turn starts
          // immediately so the spectating player sees their action right
          // away.
          const PREGAME_READY_MS = 750;
          const PREGAME_HIKE_MS = 600;
          const PREGAME_TOTAL_MS = PREGAME_READY_MS + PREGAME_HIKE_MS;
          const startGameplay = () => {
            if (matchInfo.mode === 'field_goal_frenzy') {
              setPhase('aiming');
            } else {
              // Anchor qb startTime to the moment gameplay actually begins
              // so targets don't pre-spawn during the callout.
              qbStateRef.current.startTime = performance.now();
              setPhase('qb_active');
            }
          };

          if (matchInfo.mode === 'field_goal_frenzy') {
            const m = msg as TurnStartFg;
            // Derive the round's wind gust + defender deterministically
            // from (matchId, round) — both clients agree without extra
            // socket bandwidth, and the server uses the same hash when
            // scoring so any visible gust nudge / defender block flows
            // through to the points awarded.
            const gust = gustForRound(m.distance, matchInfo.matchId, m.round);
            const defender = defenderForRound(m.distance, matchInfo.matchId, m.round);
            fgStateRef.current = {
              distance: m.distance,
              offsetX: typeof m.offsetX === 'number' ? m.offsetX : 0,
              windMph: m.windMph,
              angle: 0,
              power: 0,
              locked: { angle: 0, power: 0 },
              flightT: 0,
              flightOutcome: null,
              gust,
              defender,
              gustFlashAt: null,
            };
            // Cancel any drag carried over from the previous turn so a
            // stale press can't fire a kick on the new round.
            dragRef.current = null;
            setBannerText(isYou ? `Your turn — ${m.distance} yds` : `${matchInfo.opponent.name}'s kick — ${m.distance} yds`);
          } else {
            const m = msg as TurnStartQb;
            qbStateRef.current = {
              targets: m.targets,
              // Placeholder; will be re-anchored when gameplay actually
              // begins (after the pregame callout, or immediately for the
              // opponent).
              startTime: performance.now() + PREGAME_TOTAL_MS,
              durationMs: m.durationMs,
              taps: [],
              hitTargetIds: new Set(),
            };
            setBannerText(isYou ? 'Your turn — CATCH THE FOOTBALLS!' : `${matchInfo.opponent.name}'s turn`);
          }

          if (isYou) {
            setPregameStep('ready');
            pregameTimersRef.current.push(
              window.setTimeout(() => setPregameStep('hike'), PREGAME_READY_MS) as unknown as number,
            );
            pregameTimersRef.current.push(
              window.setTimeout(() => {
                setPregameStep('idle');
                startGameplay();
              }, PREGAME_TOTAL_MS) as unknown as number,
            );
          } else {
            startGameplay();
          }
          return;
        }
        case 'turn_result': {
          lastResultRef.current = msg as TurnResult;
          setP1Score(msg.p1Score);
          setP2Score(msg.p2Score);
          if (matchInfo.mode === 'field_goal_frenzy') {
            const r = msg as TurnResult;
            const who = r.role === matchInfo.you ? 'You' : matchInfo.opponent.name;
            // Build the banner copy now but DO NOT set bannerText yet —
            // the renderer commits it the moment the visible event
            // happens (ball through uprights / clearly missed / hit
            // the defender). This keeps "the banner says I made it"
            // and "the ball just went through the post" in lockstep.
            let pendingBanner: string;
            if (r.blocked) {
              pendingBanner = `${who === 'You' ? 'You got' : `${who} was`} BLOCKED!`;
            } else if (r.made) {
              const mult = r.multiplier && r.multiplier > 1 ? ` ×${r.multiplier}` : '';
              pendingBanner = r.perfect
                ? `${who} — PERFECT KICK! +${r.points}${mult}`
                : `${who} made it! +${r.points}${mult}`;
            } else {
              pendingBanner = `${who} missed!`;
            }

            const flightOutcome = {
              made: !!r.made,
              blocked: !!r.blocked,
              perfect: !!r.perfect,
              points: r.points || 0,
              perfectBonus: r.perfectBonus || 0,
              multiplier: r.multiplier || 1,
              streakAfter: r.streakAfter || 0,
              reason: (r.reason || (r.made ? 'made' : 'wide')) as
                | 'made' | 'wide' | 'doink' | 'short' | 'blocked',
              at: performance.now(),
              shownAt: null as number | null,
              pendingBanner,
              bannerCommitted: false,
              blockedAtT: null as number | null,
            };

            if ((r.role !== matchInfo.you) && fgStateRef.current.flightOutcome === null) {
              // Spectator: set up flight from server-locked angle/power.
              fgStateRef.current.locked = { angle: r.angle || 0, power: r.power || 0 };
              fgStateRef.current.flightT = 0;
              fgStateRef.current.flightOutcome = flightOutcome;
              setPhase('flight');
            } else {
              // Active player: refresh outcome with server result while
              // preserving any visible-event timestamps already captured
              // (shownAt / blockedAtT / bannerCommitted) so we don't
              // re-fire the celebration or bury the committed banner.
              const prev = fgStateRef.current.flightOutcome;
              fgStateRef.current.flightOutcome = {
                ...flightOutcome,
                shownAt: prev?.shownAt ?? null,
                blockedAtT: prev?.blockedAtT ?? null,
                bannerCommitted: prev?.bannerCommitted ?? false,
              };
              if (phase !== 'flight') setPhase('flight');
            }
            // Keep the streak HUD in sync regardless of who kicked.
            if (typeof r.p1Streak === 'number') setP1Streak(r.p1Streak);
            if (typeof r.p2Streak === 'number') setP2Streak(r.p2Streak);
          } else {
            const r = msg as TurnResult;
            setPhase('turn_result');
            setBannerText(`${r.role === matchInfo.you ? 'You' : matchInfo.opponent.name}: ${r.hits}/${r.totalTargets} hits • +${r.points}`);
          }
          return;
        }
        case 'turn_timeout': {
          setBannerText('Time up!');
          setPhase('turn_result');
          return;
        }
        case 'round_end': {
          setP1Score(msg.p1Score);
          setP2Score(msg.p2Score);
          setPhase('round_end');
          setBannerText(`Round ${msg.round} complete`);
          return;
        }
        case 'opponent_disconnected': {
          setBannerText('Opponent disconnected');
          return;
        }
        case 'opponent_live_input': {
          opponentMirrorRef.current = msg.payload || {};
          return;
        }
      }
    });
    return unsub;
  }, [onMessage, matchInfo.you, matchInfo.mode, matchInfo.opponent.name, phase]);

  // Send live input throttler (active player only)
  const lastSentRef = useRef(0);
  function maybeSendLive(payload: any) {
    const now = performance.now();
    if (now - lastSentRef.current < 80) return;
    lastSentRef.current = now;
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: 'live_input', payload }));
    }
  }

  // Render loop
  useEffect(() => {
    let raf = 0;
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const dpr = Math.min(2, window.devicePixelRatio || 1);
    canvas.width = Math.floor(containerSize.width * dpr);
    canvas.height = Math.floor(containerSize.height * dpr);
    canvas.style.width = `${containerSize.width}px`;
    canvas.style.height = `${containerSize.height}px`;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    let lastTs = performance.now();

    function render(ts: number) {
      const dt = Math.min(50, ts - lastTs);
      lastTs = ts;
      const w = containerSize.width;
      const h = containerSize.height;
      ctx!.clearRect(0, 0, w, h);

      // Both modes share the same photo-realistic stadium backdrop for a
      // more "real broadcast" feel. While the image is still loading we
      // fall back to the synthetic field so the canvas isn't blank.
      const bg = receiverBgImgRef.current;
      if (bg) {
        // Cover-fit the photo to the canvas (preserve aspect, crop overflow).
        const imgAspect = bg.naturalWidth / bg.naturalHeight;
        const canvasAspect = w / h;
        let drawW: number, drawH: number, drawX: number, drawY: number;
        if (imgAspect > canvasAspect) {
          drawH = h;
          drawW = h * imgAspect;
          drawX = (w - drawW) / 2;
          drawY = 0;
        } else {
          drawW = w;
          drawH = w / imgAspect;
          drawX = 0;
          drawY = (h - drawH) / 2;
        }
        ctx!.drawImage(bg, drawX, drawY, drawW, drawH);
      } else {
        renderField(ctx!, w, h);
      }

      if (matchInfo.mode === 'field_goal_frenzy') {
        renderFgScene(ctx!, w, h, dt);
      } else {
        renderQbScene(ctx!, w, h, ts);
      }

      raf = requestAnimationFrame(render);
    }
    raf = requestAnimationFrame(render);
    return () => cancelAnimationFrame(raf);
  }, [containerSize.width, containerSize.height, matchInfo.mode, phase, isYourTurn]);

  function renderField(ctx: CanvasRenderingContext2D, w: number, h: number) {
    // Sky/turf gradient
    const grad = ctx.createLinearGradient(0, 0, 0, h);
    grad.addColorStop(0, '#0F172A');
    grad.addColorStop(0.55, '#1E3A8A');
    grad.addColorStop(0.56, '#15803D');
    grad.addColorStop(1, '#166534');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, w, h);

    // Yard lines on lower half
    ctx.strokeStyle = 'rgba(255,255,255,0.25)';
    ctx.lineWidth = 1;
    const fieldTop = h * 0.56;
    for (let i = 1; i <= 10; i++) {
      const yy = fieldTop + ((h - fieldTop) * i) / 11;
      ctx.beginPath();
      ctx.moveTo(0, yy);
      ctx.lineTo(w, yy);
      ctx.stroke();
    }
  }

  function renderFgScene(ctx: CanvasRenderingContext2D, w: number, h: number, _dt: number) {
    const st = fgStateRef.current;

    // Ball anchor (line of scrimmage). The kick always launches from
    // canvas center horizontally; the post moves left/right per round
    // via offsetX so each kick still feels like a stadium-perspective
    // attempt rather than the ball moving around.
    const ballRadiusX = 12;
    const ballRadiusY = 8;

    // Goal-post placement, ball start, and upright bounds all come from
    // the shared geometry helper so the rendered post lines up exactly
    // with what the server scores against in `simulateFgKickOutcome`.
    // Distance drives the post's perspective (size + height up the
    // field) so closer kicks show a larger post lower on screen and
    // longer kicks show a smaller post higher up the field, while the
    // post bottom always stays planted on the turf.
    const geo = computeFgGeometry(w, h, st.offsetX, st.distance);
    const {
      ballStartX,
      ballStartY,
      postCenterX,
      crossbarY,
      drawW,
      drawH,
      imageTopY,
      imageLeftX,
      leftUprightX,
      rightUprightX,
    } = geo;

    const postImg = goalPostImgRef.current;
    if (postImg) {
      ctx.drawImage(postImg, imageLeftX, imageTopY, drawW, drawH);
    } else {
      // Fallback while the image is still loading: draw simple uprights
      // anchored to the same bounds so the first frame isn't empty.
      const topY = imageTopY + drawH * 0.05;
      ctx.strokeStyle = '#FCD34D';
      ctx.lineWidth = 6;
      ctx.beginPath();
      ctx.moveTo(leftUprightX, topY);
      ctx.lineTo(leftUprightX, crossbarY);
      ctx.lineTo(rightUprightX, crossbarY);
      ctx.lineTo(rightUprightX, topY);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(postCenterX, crossbarY);
      ctx.lineTo(postCenterX, imageTopY + drawH);
      ctx.stroke();
    }

    // Sweet-spot release indicator: a thin yellow band on the crossbar
    // showing the PERFECT KICK target zone. Drawn during aiming/flight
    // so the player can see where the ball needs to cross to earn the
    // perfect bonus. Half-width is distance-aware to match the
    // server's isCrossingPerfect check.
    if (phase === 'aiming' || phase === 'flight') {
      const spCenter = sweetSpotCenterX(geo);
      const spHalf = sweetSpotHalfWidthPx(geo, st.distance);
      ctx.save();
      ctx.fillStyle = 'rgba(252, 211, 77, 0.35)';
      ctx.fillRect(spCenter - spHalf, crossbarY - 3, spHalf * 2, 6);
      ctx.strokeStyle = 'rgba(252, 211, 77, 0.9)';
      ctx.lineWidth = 1.5;
      ctx.strokeRect(spCenter - spHalf, crossbarY - 3, spHalf * 2, 6);
      ctx.restore();
    }

    // Defender (55-yd round only): drawn as a dark silhouette planted
    // ahead of the kicker. During the jump window we lift the silhouette
    // so the hand visibly meets the ball at peak — server uses the
    // exact same defenderHandPositionAt curve to score blocks.
    if (st.defender) {
      const def = st.defender;
      const defT = phase === 'flight' ? st.flightT : 0;
      const jumpEnd = def.jumpStartSec + def.jumpDurationSec;
      const isJumping = defT >= def.jumpStartSec && defT <= jumpEnd;
      const hand = defenderHandPositionAt(defT, def, geo);
      const baseY = geo.imageBottomY;
      const figureH = (baseY - geo.crossbarY) * 0.55;
      const figureW = figureH * 0.4;
      const cx = geo.postCenterX + def.centerOffsetFrac * geo.openingWidth;
      const lift = isJumping && hand ? Math.max(0, baseY - hand.y) * 0.4 : 0;
      ctx.save();
      ctx.fillStyle = isJumping ? 'rgba(31, 41, 55, 0.95)' : 'rgba(31, 41, 55, 0.85)';
      ctx.beginPath();
      ctx.ellipse(cx, baseY - lift - figureH * 0.55, figureW * 0.55, figureH * 0.55, 0, 0, Math.PI * 2);
      ctx.fill();
      if (hand) {
        ctx.strokeStyle = 'rgba(31, 41, 55, 0.95)';
        ctx.lineWidth = 4;
        ctx.beginPath();
        ctx.moveTo(cx, baseY - lift - figureH * 0.4);
        ctx.lineTo(hand.x, hand.y);
        ctx.stroke();
        ctx.fillStyle = isJumping ? '#F87171' : 'rgba(31, 41, 55, 0.85)';
        ctx.beginPath();
        ctx.arc(hand.x, hand.y, 6, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.restore();
    }

    // Resolve current angle/power for display. Active player uses their
    // own live drag values; spectator uses the mirrored values relayed
    // by the server during the active player's drag.
    const youAreActive = isYourTurn;
    let displayAngle = st.angle;
    let displayPower = st.power;
    let showPreview = false;
    if (youAreActive) {
      // Preview is visible whenever the player is actively dragging.
      if (phase === 'aiming' && dragRef.current) {
        showPreview = true;
        // Fresh derivation from the current drag — keeps preview
        // reactive without waiting for the next maybeSendLive throttle.
        const drag = dragRef.current;
        const derived = deriveKickFromDrag(
          drag.startX, drag.startY, drag.curX, drag.curY, drag.startT, performance.now(), w,
        );
        if (derived) {
          displayAngle = derived.angle;
          displayPower = derived.power;
          st.angle = derived.angle;
          st.power = derived.power;
          maybeSendLive({ phase: 'aiming', angle: derived.angle, power: derived.power });
        }
      }
    } else {
      const m = opponentMirrorRef.current;
      if (m.phase === 'aiming' && typeof m.angle === 'number' && typeof m.power === 'number') {
        displayAngle = m.angle;
        displayPower = m.power;
        showPreview = phase !== 'flight';
      }
    }

    // Live trajectory preview while a drag is in progress (active or
    // mirrored). We sample the same physics used by the actual flight
    // and draw a fading dotted arc so the player can dial in angle and
    // power before releasing.
    if (showPreview && displayPower > 0.02) {
      const sim = simulateKick(displayAngle, displayPower, st.windMph);
      // Compute the *predicted* crossbar crossing X for this drag so we
      // can color the arc segment that lands inside the sweet-spot zone
      // green (locked-in PERFECT KICK) and the rest of the arc cyan.
      // Uses the same ballPositionAt + isCrossingPerfect helpers the
      // server uses to score, so what the player sees is what they get.
      let predictedCrossingX: number | null = null;
      let predictedCrossingT: number | null = null;
      {
        const a = 0.5 * sim.g;
        const b = sim.vy;
        const c = ballStartY - geo.crossbarY;
        const disc = b * b - 4 * a * c;
        if (disc >= 0) {
          const tCross = (-b - Math.sqrt(disc)) / (2 * a);
          if (tCross > 0) {
            const gustVxPreview = gustDeltaVxForCanvas(st.gust, w);
            const gustTSecPreview = st.gust ? st.gust.gustTSec : Infinity;
            const pos = ballPositionAt(
              tCross, ballStartX, ballStartY, sim.vx, sim.vy, sim.g,
              gustVxPreview, gustTSecPreview,
            );
            predictedCrossingX = pos.x;
            predictedCrossingT = tCross;
          }
        }
      }
      const willBePerfect =
        predictedCrossingX !== null &&
        isCrossingPerfect(predictedCrossingX, geo, st.distance);

      const SAMPLES = 22;
      ctx.save();
      ctx.setLineDash([6, 5]);
      ctx.lineWidth = 2;
      // Walk the arc; switch stroke color to green for the segment
      // immediately around the predicted crossbar crossing when that
      // crossing lands in the sweet-spot zone. Otherwise draw cyan.
      const sweetTSpan = 0.06; // ~60ms either side of crossing = visible green segment
      ctx.beginPath();
      let started = false;
      let curColor: 'cyan' | 'green' = 'cyan';
      const setColor = (c: 'cyan' | 'green') => {
        ctx.strokeStyle =
          c === 'green' ? 'rgba(34, 197, 94, 0.95)' : 'rgba(34, 211, 238, 0.85)';
      };
      setColor(curColor);
      for (let i = 0; i <= SAMPLES; i++) {
        const tPreview = (i / SAMPLES) * 1.2;
        const gustVxPreview = gustDeltaVxForCanvas(st.gust, w);
        const gustTSecPreview = st.gust ? st.gust.gustTSec : Infinity;
        const pos = ballPositionAt(
          tPreview, ballStartX, ballStartY, sim.vx, sim.vy, sim.g,
          gustVxPreview, gustTSecPreview,
        );
        const px = pos.x;
        const py = pos.y;
        if (py > h + 20) break;
        const inSweetSegment =
          willBePerfect &&
          predictedCrossingT !== null &&
          Math.abs(tPreview - predictedCrossingT) <= sweetTSpan;
        const wantColor: 'cyan' | 'green' = inSweetSegment ? 'green' : 'cyan';
        if (!started) {
          ctx.moveTo(px, py);
          started = true;
          curColor = wantColor;
        } else if (wantColor !== curColor) {
          ctx.stroke();
          ctx.beginPath();
          ctx.moveTo(px, py);
          curColor = wantColor;
          setColor(curColor);
        } else {
          ctx.lineTo(px, py);
        }
      }
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.restore();

      // Sweet-spot lock indicator: when the predicted crossing lands in
      // the sweet-spot, draw a green ring + "LOCKED" badge at the
      // crossing point so the player knows they have the perfect kick
      // dialed in *before* releasing.
      if (willBePerfect && predictedCrossingX !== null) {
        ctx.save();
        ctx.strokeStyle = 'rgba(34, 197, 94, 0.95)';
        ctx.lineWidth = 3;
        ctx.beginPath();
        ctx.arc(predictedCrossingX, geo.crossbarY, 12, 0, Math.PI * 2);
        ctx.stroke();
        ctx.fillStyle = 'rgba(22, 101, 52, 0.92)';
        ctx.fillRect(predictedCrossingX - 32, geo.crossbarY - 30, 64, 18);
        ctx.fillStyle = '#dcfce7';
        ctx.font = 'bold 11px sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText('LOCKED', predictedCrossingX, geo.crossbarY - 21);
        ctx.textAlign = 'start';
        ctx.restore();
      }

      // Aim line + arrow at the ball: visual reinforcement of the
      // drag direction (slingshot — it points where the ball is
      // headed, not where the finger is).
      const launchDir = -Math.PI / 2 + displayAngle * MAX_LAUNCH_ANGLE_RAD;
      const aimLen = h * 0.18 * (0.5 + displayPower * 0.5);
      const aimX = ballStartX + Math.cos(launchDir) * aimLen;
      const aimY = ballStartY + Math.sin(launchDir) * aimLen;
      ctx.strokeStyle = '#22D3EE';
      ctx.lineWidth = 3;
      ctx.beginPath();
      ctx.moveTo(ballStartX, ballStartY);
      ctx.lineTo(aimX, aimY);
      ctx.stroke();
      ctx.fillStyle = '#22D3EE';
      ctx.beginPath();
      ctx.arc(aimX, aimY, 6, 0, Math.PI * 2);
      ctx.fill();

      // Compact power readout above the ball so the player can see how
      // hard the kick will be without taking eyes off the target.
      const pct = Math.round(displayPower * 100);
      ctx.fillStyle = 'rgba(0,0,0,0.55)';
      ctx.fillRect(ballStartX - 38, ballStartY - 38, 76, 20);
      ctx.fillStyle = pct >= 95 ? '#22C55E' : '#fff';
      ctx.font = 'bold 11px sans-serif';
      ctx.textBaseline = 'middle';
      ctx.textAlign = 'center';
      ctx.fillText(`PWR ${pct}%`, ballStartX, ballStartY - 28);
      ctx.textAlign = 'start';
    }

    // Ball: animated during flight, otherwise static at the kick spot.
    // Use the brown leather football for a more realistic look in both
    // states. During flight the ball orients toward its travel direction
    // and slowly spins to suggest a spiral.
    if (phase === 'flight') {
      const prevT = st.flightT;
      // Block-freeze: once the ball has been visibly intercepted by the
      // jumping defender, stop advancing flight time so the impact
      // moment is held on screen briefly.
      const out0 = st.flightOutcome;
      if (!(out0 && out0.blocked && out0.blockedAtT !== null)) {
        st.flightT += _dt / 1000;
      }
      const sim = simulateKick(st.locked.angle, st.locked.power, st.windMph);
      const t = st.flightT;
      // Apply the per-round wind gust deterministically. ballPositionAt
      // returns the same trajectory the server walks in
      // simulateFgKickOutcome, so the visible gust nudge agrees with
      // the scored crossing point.
      const gustDeltaVx = gustDeltaVxForCanvas(st.gust, w);
      const gustTSec = st.gust ? st.gust.gustTSec : Infinity;
      const pos = ballPositionAt(t, ballStartX, ballStartY, sim.vx, sim.vy, sim.g, gustDeltaVx, gustTSec);
      const bx = pos.x;
      const by = pos.y;
      // Tangent of the parabolic arc points the ball along its flight path.
      const vyNow = pos.vyNow;
      const heading = Math.atan2(vyNow, pos.vxNow);
      const spin = t * 6; // spiral spin
      // Perspective shrink: as the ball travels in screen-space from
      // ballStartY up toward crossbarY, it's receding into the field
      // and should appear smaller. Drive the scale by the ball's
      // current y-progress between those two planes (clamped to
      // [0, 1]) so the shrink tracks what the player actually sees,
      // independent of wind/power changes to the trajectory.
      const ySpan = ballStartY - crossbarY;
      const yProgress = ySpan > 0
        ? Math.max(0, Math.min(1, (ballStartY - by) / ySpan))
        : 0;
      // The shrink endpoint is distance-aware so the ball at the
      // crossbar matches the apparent depth of the post. Closer rounds
      // (where the post is drawn larger and lower) end at a milder
      // shrink; longer rounds (where the post is drawn smaller and
      // higher up the field) end at a more pronounced shrink. We
      // interpolate between SHRINK_END_NEAR and SHRINK_END_FAR using
      // the same closeness ramp computeFgGeometry uses for the post's
      // perspective scale, so the ball's depth cue stays consistent
      // with the post across all FG_DISTANCES.
      const closeness = Math.max(
        0,
        Math.min(
          1,
          (FG_FAR_DISTANCE - st.distance) /
            (FG_FAR_DISTANCE - FG_NEAR_DISTANCE),
        ),
      );
      const SHRINK_START = 1.0;
      const SHRINK_END_NEAR = 0.75;
      const SHRINK_END_FAR = 0.55;
      const shrinkEnd =
        SHRINK_END_FAR + (SHRINK_END_NEAR - SHRINK_END_FAR) * closeness;
      const perspective = SHRINK_START + (shrinkEnd - SHRINK_START) * yProgress;
      // Use the resting ball's 1.5x base multiplier (matches the
      // pre-kick render below) so SHRINK_START=1.0 means launch is
      // visually identical to the tee'd-up ball — no size pop on
      // release. Shrink develops from there as the ball climbs.
      drawFootball(ctx, bx, by, ballRadiusX * 1.5 * perspective, ballRadiusY * 1.5 * perspective, heading + spin, footballImgRef.current);

      // Gate the celebration on the visible ball crossing the crossbar
      // plane between the uprights while still moving upward. Server
      // result may have arrived earlier than the ball's on-screen
      // arrival; we capture the actual on-screen "made" moment as
      // shownAt and use that as the age origin for the flash + banner.
      //
      // Fallback: if the server result arrives *after* the ball has
      // already visibly passed the crossbar (e.g. the flight rendered
      // ahead of the network round-trip), capture shownAt the first
      // frame we see the ball above and between the uprights so the
      // celebration still fires.
      const out = st.flightOutcome;
      if (out && out.made && out.shownAt === null) {
        const prevPos = ballPositionAt(prevT, ballStartX, ballStartY, sim.vx, sim.vy, sim.g, gustDeltaVx, gustTSec);
        const prevBy = prevPos.y;
        const crossedFromBelow = prevBy > geo.crossbarY && by <= geo.crossbarY && vyNow <= 0;
        const alreadyAbove = prevBy <= geo.crossbarY && by <= geo.crossbarY;
        // Interpolate the ball's x at the *exact* moment it crosses the
        // crossbar plane so a fast-moving kick near an upright edge
        // isn't missed when this frame happens to sample bx just past
        // the upright.
        let crossingX = bx;
        if (crossedFromBelow && by !== prevBy) {
          const f = (prevBy - geo.crossbarY) / (prevBy - by);
          const tCross = prevT + f * (t - prevT);
          const crossPos = ballPositionAt(tCross, ballStartX, ballStartY, sim.vx, sim.vy, sim.g, gustDeltaVx, gustTSec);
          crossingX = crossPos.x;
        }
        const insideUprights = crossingX >= leftUprightX && crossingX <= rightUprightX;
        if (insideUprights && (crossedFromBelow || alreadyAbove)) {
          out.shownAt = performance.now();
        }
      }

      // Visible-block detection: if the server says blocked, freeze the
      // ball at the first frame the ball overlaps the defender's hand.
      if (out && out.blocked && out.blockedAtT === null && st.defender) {
        const hand = defenderHandPositionAt(t, st.defender, geo);
        if (hand) {
          const dx = bx - hand.x;
          const dy = by - hand.y;
          const halfW =
            st.defender.halfWidthFrac * geo.openingWidth + ballRadiusX * 1.5;
          const halfH =
            st.defender.halfHeightRefPx * (w / 800) + ballRadiusY * 1.5;
          if (Math.abs(dx) <= halfW && Math.abs(dy) <= halfH) {
            out.blockedAtT = t;
          }
        }
      }

      // Banner commit: hold the pendingBanner until the visible event
      // happens — made = ball cleared crossbar (shownAt set), blocked =
      // hand-impact frame, miss = ball is clearly past the post or off
      // the bottom of the canvas without ever crossing inside.
      if (out && !out.bannerCommitted) {
        const madeShown = out.made && out.shownAt !== null;
        const blockedShown = out.blocked && out.blockedAtT !== null;
        const missedShown =
          !out.made && !out.blocked && (by > h + 30 || by < geo.crossbarY - 40);
        if (madeShown || blockedShown || missedShown) {
          out.bannerCommitted = true;
          setBannerText(out.pendingBanner);
        }
      }

      // Capture the wall-clock timestamp the gust fires the first
      // frame we cross gustTSec during flight, so the wind indicator
      // can flash "GUST!" on the HUD even if the ball nudge is subtle.
      if (st.gust && st.gustFlashAt === null && prevT < st.gust.gustTSec && t >= st.gust.gustTSec) {
        st.gustFlashAt = performance.now();
      }

      // Wind-gust visual cue: a brief swirl rendered at the ball when
      // the gust kicks in, so the player can SEE that the ball was
      // nudged. Only renders for ~250ms after gust onset.
      if (st.gust && t >= st.gust.gustTSec && t < st.gust.gustTSec + 0.25) {
        const fade = 1 - (t - st.gust.gustTSec) / 0.25;
        ctx.save();
        ctx.strokeStyle = `rgba(148, 197, 255, ${fade.toFixed(3)})`;
        ctx.lineWidth = 2;
        const arrowDir = st.gust.deltaVxRef < 0 ? -1 : 1;
        for (let k = 0; k < 3; k++) {
          ctx.beginPath();
          const baseY2 = by + (k - 1) * 6;
          ctx.moveTo(bx - 18 * arrowDir, baseY2);
          ctx.lineTo(bx + 18 * arrowDir, baseY2);
          ctx.lineTo(bx + 12 * arrowDir, baseY2 - 4);
          ctx.moveTo(bx + 18 * arrowDir, baseY2);
          ctx.lineTo(bx + 12 * arrowDir, baseY2 + 4);
          ctx.stroke();
        }
        ctx.restore();
      }
    } else {
      // Resting ball at the kick spot — slightly tilted forward like a
      // tee'd-up kicking ball.
      drawFootball(ctx, ballStartX, ballStartY, ballRadiusX * 1.5, ballRadiusY * 1.5, -0.35, footballImgRef.current);
      // Subtle tap-the-ball halo while it's the active player's turn
      // and they haven't started a drag yet — gives a clear "press
      // here to swipe" affordance.
      if (youAreActive && phase === 'aiming' && !dragRef.current) {
        const pulse = 0.45 + 0.25 * Math.sin(performance.now() / 250);
        ctx.strokeStyle = `rgba(252, 211, 77, ${pulse})`;
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.ellipse(ballStartX, ballStartY, ballRadiusX * 1.5 + 8, ballRadiusY * 1.5 + 6, 0, 0, Math.PI * 2);
        ctx.stroke();
      }
    }

    // "IT'S GOOD!" celebration overlay on a successful kick. Pops in fast
    // with a slight bounce, holds, then fades. Also flashes the goal post
    // gold so it's unmistakable that the kick was good.
    //
    // Gated on shownAt — the moment the in-flight ball actually crossed
    // the crossbar plane between the uprights. The server result may
    // have landed before the ball animation reached the post; we wait
    // for the visible crossing so the celebration matches what the
    // player sees, not when the network message arrived. Misses leave
    // shownAt null and never reach this branch.
    const outcome = st.flightOutcome;
    if (outcome && outcome.made && outcome.shownAt !== null) {
      const age = performance.now() - outcome.shownAt;
      // Goal post gold flash for the first ~700ms
      if (age < 700) {
        const flashAlpha = 0.55 * (1 - age / 700);
        ctx.save();
        ctx.fillStyle = `rgba(252, 211, 77, ${flashAlpha})`;
        // Bar across the upright opening
        const barTop = imageTopY + drawH * 0.05;
        ctx.fillRect(leftUprightX - 4, barTop, (rightUprightX - leftUprightX) + 8, crossbarY - barTop);
        ctx.restore();
      }
      // Text overlay window: 0–1800ms
      if (age < 1800) {
        drawItsGoodBanner(ctx, w, h, age);
      }
      // PERFECT KICK + multiplier flourish stacked under the main banner.
      if (age < 1800 && (outcome.perfect || outcome.multiplier > 1)) {
        const alpha = age < 1500 ? 1 : Math.max(0, 1 - (age - 1500) / 300);
        ctx.save();
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillStyle = `rgba(252, 211, 77, ${alpha})`;
        ctx.font = 'bold 22px sans-serif';
        const lines: string[] = [];
        if (outcome.perfect) lines.push(`PERFECT KICK +${outcome.perfectBonus}`);
        if (outcome.multiplier > 1) lines.push(`STREAK ×${outcome.multiplier}`);
        let y = h * 0.42;
        for (const ln of lines) {
          ctx.fillText(ln, w / 2, y);
          y += 26;
        }
        ctx.restore();
      }
    }

    // Streak chips (you / opponent) — small HUD chips so the player can
    // see how close the next make is to the 1.5×/2× combo tier.
    {
      const yourStreak = matchInfo.you === 'p1' ? p1Streak : p2Streak;
      const oppStreak = matchInfo.you === 'p1' ? p2Streak : p1Streak;
      const yourMult = multiplierForStreak(yourStreak);
      const oppMult = multiplierForStreak(oppStreak);
      const drawChip = (x: number, label: string, streak: number, mult: number) => {
        ctx.save();
        ctx.fillStyle = streak >= 2 ? 'rgba(252, 211, 77, 0.9)' : 'rgba(0,0,0,0.55)';
        ctx.fillRect(x, 46, 130, 24);
        ctx.fillStyle = streak >= 2 ? '#1f2937' : '#fff';
        ctx.font = 'bold 11px sans-serif';
        ctx.textBaseline = 'middle';
        ctx.textAlign = 'start';
        ctx.fillText(`${label} 🔥${streak}  ×${mult}`, x + 8, 58);
        ctx.restore();
      };
      drawChip(12, 'YOU', yourStreak, yourMult);
      drawChip(w - 142, 'OPP', oppStreak, oppMult);
    }

    // Wind indicator. Flashes yellow with a "GUST!" label for ~700ms
    // when the gust fires during flight, so the player gets a HUD-level
    // cue in addition to the at-ball swirl.
    {
      const gustAge = st.gustFlashAt !== null ? performance.now() - st.gustFlashAt : Infinity;
      const flashing = gustAge >= 0 && gustAge < 700;
      const flashAlpha = flashing ? 1 - gustAge / 700 : 0;
      ctx.fillStyle = flashing
        ? `rgba(252, 211, 77, ${0.55 + 0.4 * flashAlpha})`
        : 'rgba(0,0,0,0.5)';
      ctx.fillRect(12, 12, 130, 28);
      ctx.fillStyle = flashing ? '#1f2937' : '#fff';
      ctx.font = 'bold 12px sans-serif';
      ctx.textBaseline = 'middle';
      ctx.textAlign = 'start';
      if (flashing) {
        ctx.fillText('GUST!', 18, 26);
      } else {
        const arrow = st.windMph > 0 ? '→' : st.windMph < 0 ? '←' : '·';
        ctx.fillText(`Wind ${arrow} ${Math.abs(st.windMph).toFixed(1)} mph`, 18, 26);
      }
    }

    // Distance indicator (now reflects the per-round layout's distance).
    ctx.fillStyle = 'rgba(0,0,0,0.5)';
    ctx.fillRect(w - 142, 12, 130, 28);
    ctx.fillStyle = '#fff';
    ctx.fillText(`Distance: ${st.distance} yds`, w - 136, 26);
  }

  function renderQbScene(ctx: CanvasRenderingContext2D, w: number, h: number, ts: number) {
    const qb = qbStateRef.current;
    const elapsed = phase === 'qb_active' ? ts - qb.startTime : qb.durationMs;

    // Spectator: render opponent's recent taps as fading ghost markers
    // (server relays opponent_live_input.payload.taps for the active
    // player). This satisfies the cross-client mirroring requirement
    // so both sides see the same animation.
    if (!isYourTurn) {
      const oppTaps = opponentMirrorRef.current.taps || [];
      for (const tap of oppTaps) {
        // Age the tap relative to the active player's elapsed turn
        // time. Anything older than ~600ms is faded out completely.
        const age = elapsed - tap.t;
        if (age < 0 || age > 600) continue;
        const px = tap.x * w;
        const py = tap.y * h;
        const lifePct = 1 - age / 600;
        const radius = 14 + (1 - lifePct) * 40;
        ctx.strokeStyle = `rgba(34, 211, 238, ${0.7 * lifePct})`;
        ctx.lineWidth = 3;
        ctx.beginPath();
        ctx.arc(px, py, radius, 0, Math.PI * 2);
        ctx.stroke();
        ctx.fillStyle = `rgba(34, 211, 238, ${0.55 * lifePct})`;
        ctx.beginPath();
        ctx.arc(px, py, 6, 0, Math.PI * 2);
        ctx.fill();
      }
      // Spectator label
      ctx.fillStyle = 'rgba(0,0,0,0.55)';
      ctx.fillRect(12, 12, 220, 28);
      ctx.fillStyle = '#22D3EE';
      ctx.font = 'bold 12px sans-serif';
      ctx.textBaseline = 'middle';
      ctx.fillText(`Watching ${matchInfo.opponent.name} — live`, 18, 26);
    }

    // Render incoming spirals — each "target" is a real American football
    // sailing across the field of view. Hit balls flash green and bloom
    // out; missed balls keep tumbling on their trajectory.
    for (const tgt of qb.targets) {
      const dt = elapsed - tgt.spawnT;
      if (dt < 0 || dt > tgt.lifeT) continue;
      const tx = tgt.x + tgt.vx * (dt / 1000);
      const ty = tgt.y + tgt.vy * (dt / 1000);
      const px = tx * w;
      const py = ty * h;
      const isHit = qb.hitTargetIds.has(tgt.id);
      const lifePct = 1 - dt / tgt.lifeT;
      // Footballs grow slightly as they "approach" the receiver — earlier in
      // their life they're smaller (further away), and they expand toward
      // catchable size at full life.
      const approachT = Math.min(1, dt / Math.min(tgt.lifeT, 800));
      const baseRadiusX = 26 + approachT * 12;
      const radiusX = baseRadiusX * (isHit ? 1 + (1 - lifePct) * 0.6 : 1);
      const radiusY = radiusX * 0.62;
      // Spin + heading: footballs tumble on the way and orient toward the
      // direction of flight so the spiral reads naturally.
      const heading = Math.atan2(tgt.vy, tgt.vx);
      const spin = dt * 0.012;

      // Soft glow / catch-zone halo, color-coded by state and intensifying
      // as the ball approaches.
      const haloRadius = radiusX * 1.55;
      const halo = ctx.createRadialGradient(px, py, radiusX * 0.6, px, py, haloRadius);
      if (isHit) {
        halo.addColorStop(0, `rgba(34, 197, 94, ${0.55 * lifePct + 0.1})`);
        halo.addColorStop(1, 'rgba(34, 197, 94, 0)');
      } else {
        halo.addColorStop(0, `rgba(249, 115, 22, ${0.32 * approachT})`);
        halo.addColorStop(1, 'rgba(249, 115, 22, 0)');
      }
      ctx.fillStyle = halo;
      ctx.beginPath();
      ctx.arc(px, py, haloRadius, 0, Math.PI * 2);
      ctx.fill();

      // The football itself — when the photo asset is loaded we render the
      // real spiraling ball image; otherwise we fall back to the procedural
      // ellipse so the canvas isn't empty during the very first frames.
      const catchImg = footballCatchImgRef.current;
      if (!isHit || !catchImg || catchImg.naturalWidth === 0) {
        drawFootball(ctx, px, py, radiusX, radiusY, heading + spin, footballImgRef.current);
      }

      // Hit confirmation: replace the in-flight ball with the photo-realistic
      // hands-cradling-the-ball composite, sized so the football inside the
      // image visually matches the in-flight ball. A green halo (drawn
      // above) and a brief floating ✓ keep the existing "good catch"
      // feedback intact.
      if (isHit) {
        const fade = Math.max(0, lifePct);
        // Tiny pop on appearance, then settle.
        const pop = 1 + (1 - lifePct) * 0.2;
        if (catchImg && catchImg.naturalWidth > 0) {
          // The catch asset is wider than tall (hands extend out past the
          // ball). Scaling its overall width to ~4.5× the football's
          // radiusX keeps the cradled ball close to the in-flight ball's
          // size while letting the hands frame it naturally.
          const catchAspect = catchImg.naturalWidth / catchImg.naturalHeight;
          const catchW = radiusX * 4.5 * pop;
          const catchH = catchW / catchAspect;
          const prevAlpha = ctx.globalAlpha;
          ctx.globalAlpha = Math.min(1, fade);
          ctx.drawImage(catchImg, px - catchW / 2, py - catchH / 2, catchW, catchH);
          ctx.globalAlpha = prevAlpha;
        } else {
          // Fallback while the asset is still loading: keep the procedural
          // hands so the catch still reads as a catch.
          const handR = radiusX * 0.45 * pop;
          const offX = radiusX * 0.7;
          const offY = radiusY * 0.55;
          drawCatchingHand(ctx, px - offX, py + offY, handR, handR * 0.85, -1, fade);
          drawCatchingHand(ctx, px + offX, py + offY, handR, handR * 0.85, 1, fade);
        }
        // Small green check floating above the catch
        ctx.fillStyle = `rgba(34, 197, 94, ${fade})`;
        ctx.font = `bold ${Math.round(radiusX * 0.6)}px sans-serif`;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText('✓', px, py - radiusY * 1.6);
        ctx.textAlign = 'start';
      }
    }

    // Time bar for active player
    if (phase === 'qb_active') {
      const remaining = Math.max(0, qb.durationMs - elapsed);
      const pct = remaining / qb.durationMs;
      const barW = w * 0.6;
      const barH = 8;
      const barX = (w - barW) / 2;
      const barY = h - 22;
      ctx.fillStyle = 'rgba(0,0,0,0.5)';
      ctx.fillRect(barX, barY, barW, barH);
      ctx.fillStyle = pct > 0.3 ? '#22C55E' : '#EF4444';
      ctx.fillRect(barX, barY, barW * pct, barH);
      ctx.strokeStyle = '#fff';
      ctx.strokeRect(barX, barY, barW, barH);

      // Auto-end turn when duration elapsed
      if (elapsed >= qb.durationMs && isYourTurn) {
        // Send action with collected taps
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'action', payload: { taps: qb.taps } }));
        }
        setPhase('idle');
      }
    }

    // Hit count indicator
    if (isYourTurn) {
      ctx.fillStyle = 'rgba(0,0,0,0.5)';
      ctx.fillRect(12, 12, 130, 28);
      ctx.fillStyle = '#fff';
      ctx.font = 'bold 12px sans-serif';
      ctx.textBaseline = 'middle';
      ctx.fillText(`Hits: ${qb.hitTargetIds.size}/${qb.targets.length}`, 18, 26);
    }
  }

  // ---- Swipe-to-kick input + physics helpers --------------------------------
  //
  // The active player presses on the football, drags away from the post in a
  // slingshot motion, and releases to launch. The drag's direction sets the
  // launch angle (kick goes the OPPOSITE way the finger pulls — like a
  // slingshot or Angry Birds), and the drag's length plus release-flick
  // speed set the power. A tiny drag is treated as a cancel so the ball
  // doesn't go off if the player just taps.

  // Drag distance (in px) at which power saturates to 100%. Tuned around
  // the canvas's roughly 600px height — players don't need to drag the
  // entire screen to maximum-power.
  const MAX_DRAG_LEN_PX = 220;
  // Minimum drag distance to register as a real swipe (vs. a stray tap).
  const MIN_DRAG_LEN_PX = 8;
  // Cap on the release-flick "speed bonus" component of power. A snappy
  // flick adds up to +15% power on top of the drag-length component, so
  // skilled players can push beyond what a slow drag of the same length
  // would produce.
  const MAX_SPEED_BONUS = 0.15;
  // Pixels-per-millisecond at which the speed bonus saturates.
  const MAX_SPEED_PX_PER_MS = 2.5;

  // Convert a drag (in canvas pixel space) into normalized angle/power
  // suitable for the server wire format. Returns null if the drag is
  // shorter than MIN_DRAG_LEN_PX (i.e. treat as cancel/tap).
  function deriveKickFromDrag(
    startX: number, startY: number, curX: number, curY: number,
    startT: number, nowT: number, _w: number,
  ): null | { angle: number; power: number } {
    const dx = curX - startX;
    const dy = curY - startY;
    const len = Math.sqrt(dx * dx + dy * dy);
    if (len < MIN_DRAG_LEN_PX) return null;
    // Slingshot: ball flies opposite to drag direction. Pulling DOWN-LEFT
    // launches UP-RIGHT. We compute the launch vector (-dx, -dy) and
    // measure its angle from straight-up (negative y in screen space).
    const launchVx = -dx;
    const launchVy = -dy;
    // angleFromVertical is positive when the launch tilts to the right.
    const angleFromVertical = Math.atan2(launchVx, -launchVy);
    const angleNorm = Math.max(-1, Math.min(1, angleFromVertical / MAX_LAUNCH_ANGLE_RAD));
    // Power: drag-length component, capped, plus a flick-speed bonus.
    const lenComponent = Math.min(1, len / MAX_DRAG_LEN_PX);
    const dtMs = Math.max(1, nowT - startT);
    const speedPxPerMs = len / dtMs;
    const speedComponent = Math.min(MAX_SPEED_BONUS, (speedPxPerMs / MAX_SPEED_PX_PER_MS) * MAX_SPEED_BONUS);
    const power = Math.max(0, Math.min(1, lenComponent + speedComponent));
    return { angle: angleNorm, power };
  }

  // Kick physics + geometry constants live in
  // shared/gridiron-duel/fg-physics.ts so the server scores against
  // the same trajectory the canvas renders. simulateKick is imported
  // at the top of this file.

  // Pointer event handlers — unified for mouse + touch + pen via the
  // PointerEvents API. Bound to the canvas only on web.
  function onCanvasPointerDown(e: any) {
    if (!canvasRef.current || !isYourTurn) return;
    if (pregameStep !== 'idle') return;

    const rect = canvasRef.current.getBoundingClientRect();
    const cx = (e.clientX ?? e.nativeEvent?.clientX) - rect.left;
    const cy = (e.clientY ?? e.nativeEvent?.clientY) - rect.top;

    if (matchInfo.mode === 'field_goal_frenzy' && phase === 'aiming') {
      // Hit-test: only start a drag if the pointer pressed on (or very
      // near) the football. Pressing anywhere else on the canvas should
      // be a no-op so a stray click in the upper field can't accidentally
      // launch a kick. The hit zone is a generous ellipse around the
      // ball — finger-friendly without being so big that it overlaps the
      // post or the wind/distance HUD.
      const w = containerSize.width;
      const h = containerSize.height;
      const ballStartX = w / 2;
      const ballStartY = h * 0.85;
      const HIT_RADIUS_X = 56;
      const HIT_RADIUS_Y = 56;
      const dxHit = (cx - ballStartX) / HIT_RADIUS_X;
      const dyHit = (cy - ballStartY) / HIT_RADIUS_Y;
      if (dxHit * dxHit + dyHit * dyHit > 1) {
        // Press missed the ball — ignore. The player can press again on
        // the ball to start the slingshot.
        return;
      }
      // Anchor the drag at the ball position AND initialize the current
      // position to the same point so a press without movement registers
      // as a zero-length drag (i.e. cancelled on release). Only finger
      // movement contributes to the kick vector.
      dragRef.current = {
        startX: ballStartX,
        startY: ballStartY,
        curX: ballStartX,
        curY: ballStartY,
        startT: performance.now(),
        pointerId: typeof e.pointerId === 'number' ? e.pointerId : null,
      };
      // Try to capture so move/up keep firing if the pointer leaves the
      // canvas. Some browsers require a valid pointerId.
      if (typeof e.pointerId === 'number' && canvasRef.current.setPointerCapture) {
        try { canvasRef.current.setPointerCapture(e.pointerId); } catch { /* ignore */ }
      }
      return;
    }

    if (matchInfo.mode === 'qb_target_blitz' && phase === 'qb_active') {
      const qb = qbStateRef.current;
      const w = containerSize.width;
      const h = containerSize.height;
      const tNow = performance.now() - qb.startTime;
      const nx = cx / w;
      const ny = cy / h;
      qb.taps.push({ x: nx, y: ny, t: tNow });
      for (const tgt of qb.targets) {
        if (qb.hitTargetIds.has(tgt.id)) continue;
        const dt = tNow - tgt.spawnT;
        if (dt < 0 || dt > tgt.lifeT) continue;
        const tx = tgt.x + tgt.vx * (dt / 1000);
        const ty = tgt.y + tgt.vy * (dt / 1000);
        const dx = nx - tx;
        const dy = ny - ty;
        if (Math.sqrt(dx * dx + dy * dy) <= 0.08) {
          qb.hitTargetIds.add(tgt.id);
          break;
        }
      }
      maybeSendLive({ phase: 'tapping', taps: qb.taps.slice(-3) });
    }
  }

  function onCanvasPointerMove(e: any) {
    if (!dragRef.current || !canvasRef.current) return;
    const rect = canvasRef.current.getBoundingClientRect();
    const cx = (e.clientX ?? e.nativeEvent?.clientX) - rect.left;
    const cy = (e.clientY ?? e.nativeEvent?.clientY) - rect.top;
    dragRef.current.curX = cx;
    dragRef.current.curY = cy;
    // The render loop reads dragRef every frame to recompute angle/power
    // and feed maybeSendLive — no need to send from here.
  }

  // Pointer cancel — fires when the OS interrupts the gesture (e.g. an
  // iOS edge swipe, system gesture, or context menu). Always abort the
  // in-flight drag without committing a kick so the player doesn't lose
  // a turn to an OS-level interruption.
  function onCanvasPointerCancel(e: any) {
    const drag = dragRef.current;
    dragRef.current = null;
    if (drag && canvasRef.current && typeof drag.pointerId === 'number' && canvasRef.current.releasePointerCapture) {
      try { canvasRef.current.releasePointerCapture(drag.pointerId); } catch { /* ignore */ }
    }
    if (matchInfo.mode === 'field_goal_frenzy') {
      const st = fgStateRef.current;
      st.angle = 0;
      st.power = 0;
      maybeSendLive({ phase: 'aiming', angle: 0, power: 0 });
    }
  }

  function onCanvasPointerUp(e: any) {
    if (!dragRef.current) return;
    const drag = dragRef.current;
    dragRef.current = null;
    if (canvasRef.current && typeof drag.pointerId === 'number' && canvasRef.current.releasePointerCapture) {
      try { canvasRef.current.releasePointerCapture(drag.pointerId); } catch { /* ignore */ }
    }
    if (matchInfo.mode !== 'field_goal_frenzy') return;
    if (phase !== 'aiming') return;

    const rect = canvasRef.current?.getBoundingClientRect();
    let curX = drag.curX, curY = drag.curY;
    if (rect) {
      const ex = e.clientX ?? e.nativeEvent?.clientX;
      const ey = e.clientY ?? e.nativeEvent?.clientY;
      if (typeof ex === 'number' && typeof ey === 'number') {
        curX = ex - rect.left;
        curY = ey - rect.top;
      }
    }
    const w = containerSize.width;
    const derived = deriveKickFromDrag(
      drag.startX, drag.startY, curX, curY, drag.startT, performance.now(), w,
    );
    if (!derived) {
      // Tap/cancel — leave the player in aiming so they can try again.
      const st = fgStateRef.current;
      st.angle = 0;
      st.power = 0;
      maybeSendLive({ phase: 'aiming', angle: 0, power: 0 });
      return;
    }
    const st = fgStateRef.current;
    st.locked.angle = derived.angle;
    st.locked.power = derived.power;
    st.angle = derived.angle;
    st.power = derived.power;
    if (ws.readyState === WebSocket.OPEN) {
      // Pass the active player's current canvas dimensions so the
      // server can simulate the same ballistic trajectory the canvas
      // is about to render — this keeps "ball visibly went through
      // the uprights" and "server scored a make" in lockstep.
      ws.send(JSON.stringify({
        type: 'action',
        payload: {
          angle: derived.angle,
          power: derived.power,
          canvasWidth: containerSize.width,
          canvasHeight: containerSize.height,
        },
      }));
    }
    st.flightT = 0;
    setPhase('flight');
  }

  // Time remaining display
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 250);
    return () => clearInterval(id);
  }, []);
  const timeLeft = turnDeadline > 0 ? Math.max(0, Math.ceil((turnDeadline - now) / 1000)) : 0;

  if (Platform.OS !== 'web') {
    return (
      <View style={[styles.container, { backgroundColor: colors.background }]}>
        <Text style={[styles.body, { color: colors.text }]}>Web only.</Text>
        <Pressable onPress={onExit} style={[styles.exitBtn, { backgroundColor: Colors.error }]}>
          <Text style={styles.exitBtnText}>Forfeit</Text>
        </Pressable>
      </View>
    );
  }

  return (
    <View style={[styles.container, { backgroundColor: '#0A0A0F' }]} ref={containerRef}>
      <GridironDuelGameBackground mode={matchInfo.mode} />
      {/* Top metadata strip — mode, wager pot, your live crown balance */}
      <View style={styles.metaStrip}>
        {matchInfo.mode === 'field_goal_frenzy' ? (
          <Image
            source={FIELD_GOAL_FRENZY_LOGO}
            style={styles.metaModeLogo}
            resizeMode="contain"
            accessibilityLabel="Field Goal Frenzy"
          />
        ) : (
          <Image
            source={RECEIVER_REFLEX_LOGO}
            style={styles.metaModeLogo}
            resizeMode="contain"
            accessibilityLabel="Receiver Reflex"
          />
        )}
        <View style={styles.metaPill}>
          <Ionicons name="trophy" size={12} color="#FCD34D" />
          <Text style={styles.metaPillText}>POT {matchInfo.pot}</Text>
        </View>
        <View style={styles.metaPill}>
          <Ionicons name="cash" size={12} color="#FCD34D" />
          <Text style={styles.metaPillText}>WAGER {matchInfo.wager}</Text>
        </View>
        <View style={styles.metaSpacer} />
        {matchInfo.crownBalance !== undefined && (
          <View style={styles.metaPill}>
            <Ionicons name="wallet" size={12} color="#22D3EE" />
            <Text style={styles.metaPillText}>BALANCE {matchInfo.crownBalance}</Text>
          </View>
        )}
      </View>

      {/* VS-style duel header with both player names + scores */}
      <View style={styles.header}>
        <View style={[styles.scoreCol, isYourTurn && styles.scoreColActive]}>
          <Text style={styles.scoreLabel}>YOU</Text>
          <Text style={styles.scoreValue}>{matchInfo.you === 'p1' ? p1Score : p2Score}</Text>
        </View>
        <View style={styles.middleHeader}>
          <View style={styles.vsRow}>
            <Text style={styles.vsBadge}>VS</Text>
          </View>
          <Text style={styles.roundText}>ROUND {round} OF 5</Text>
          {turnDeadline > 0 && phase !== 'round_end' && (
            <Text style={styles.timerText}>{timeLeft}s</Text>
          )}
        </View>
        <View style={[styles.scoreCol, !isYourTurn && styles.scoreColActive]}>
          <Text style={styles.scoreLabel}>{matchInfo.opponent.name.toUpperCase().slice(0, 12)}</Text>
          <Text style={styles.scoreValue}>{matchInfo.you === 'p1' ? p2Score : p1Score}</Text>
        </View>
      </View>

      {/* Banner */}
      <View style={[styles.banner, { backgroundColor: isYourTurn ? Colors.primary + '33' : 'rgba(0,0,0,0.5)' }]}>
        <Text style={styles.bannerText}>{bannerText}</Text>
      </View>

      {/* Canvas stage */}
      <View style={styles.canvasWrap}>
        {Platform.OS === 'web'
          ? React.createElement<React.CanvasHTMLAttributes<HTMLCanvasElement> & {
              ref: React.RefObject<HTMLCanvasElement | null>;
            }>('canvas', {
              ref: canvasRef,
              // PointerEvents unify mouse + touch + pen. We use them
              // instead of onClick because Field Goal Frenzy needs a
              // press → drag → release gesture (slingshot kick), and
              // QB Target Blitz still works fine with pointerdown
              // standing in for tap.
              onPointerDown: onCanvasPointerDown,
              onPointerMove: onCanvasPointerMove,
              onPointerUp: onCanvasPointerUp,
              onPointerCancel: onCanvasPointerCancel,
              style: {
                display: 'block',
                width: '100%',
                height: '100%',
                cursor: isYourTurn ? (matchInfo.mode === 'field_goal_frenzy' ? 'grab' : 'crosshair') : 'default',
                touchAction: 'none',
                userSelect: 'none',
              },
            })
          : null}

        {/* Pregame "READY?... HIKE!" callout — retro sports broadcast text */}
        {pregameStep !== 'idle' && (
          <View style={styles.pregameOverlay} pointerEvents="none">
            <Animated.Text
              key={pregameStep}
              style={[
                styles.pregameText,
                pregameStep === 'hike' && styles.pregameTextHike,
                {
                  opacity: pregamePopRef,
                  transform: [
                    {
                      scale: pregamePopRef.interpolate({
                        inputRange: [0, 1],
                        outputRange: [0.35, 1],
                      }),
                    },
                    { skewX: '-10deg' },
                  ],
                },
              ]}
            >
              {pregameStep === 'ready' ? 'READY?' : 'HIKE!'}
            </Animated.Text>
          </View>
        )}
      </View>

      {/* Controls hint */}
      <View style={styles.hintBar}>
        {matchInfo.mode === 'field_goal_frenzy' && isYourTurn && phase === 'aiming' && (
          <Text style={styles.hintText}>Press the ball, drag back like a slingshot, release to KICK</Text>
        )}
        {matchInfo.mode === 'qb_target_blitz' && isYourTurn && phase === 'qb_active' && (
          <Text style={styles.hintText}>Tap targets to score</Text>
        )}
        {!isYourTurn && (phase === 'aiming' || phase === 'powering' || phase === 'qb_active') && (
          <Text style={styles.hintText}>Watching opponent…</Text>
        )}
      </View>

      <Pressable onPress={onExit} style={[styles.exitBtn, { backgroundColor: '#7f1d1d' }]} testID="gd-forfeit">
        <Ionicons name="exit-outline" size={14} color="#fff" />
        <Text style={styles.exitBtnText}>Forfeit</Text>
      </Pressable>
    </View>
  );
}

const QB_DURATION_DEFAULT = 10000;

const styles = StyleSheet.create({
  container: { flex: 1, padding: 12, gap: 8 },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
    paddingHorizontal: 8,
    paddingVertical: 8,
    backgroundColor: 'rgba(0,0,0,0.5)',
    borderRadius: 12,
    borderWidth: 1,
    borderColor: 'rgba(255,255,255,0.15)',
  },
  scoreCol: {
    alignItems: 'center',
    minWidth: 90,
    paddingVertical: 4,
    paddingHorizontal: 10,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: 'transparent',
  },
  scoreColActive: {
    backgroundColor: 'rgba(252, 211, 77, 0.12)',
    borderColor: '#FCD34D',
  },
  scoreLabel: { color: '#94A3B8', fontFamily: 'Montserrat_700Bold', fontSize: 10, letterSpacing: 1 },
  scoreValue: { color: '#fff', fontFamily: 'Montserrat_700Bold', fontSize: 26, marginTop: 2 },
  middleHeader: { alignItems: 'center', flex: 1, gap: 4 },
  vsRow: {
    width: 36,
    height: 36,
    borderRadius: 18,
    backgroundColor: 'rgba(252, 211, 77, 0.18)',
    borderWidth: 2,
    borderColor: '#FCD34D',
    alignItems: 'center',
    justifyContent: 'center',
  },
  vsBadge: { color: '#FCD34D', fontFamily: 'Montserrat_700Bold', fontSize: 13, letterSpacing: 1 },
  roundText: { color: Colors.primary, fontFamily: 'Montserrat_700Bold', fontSize: 12, letterSpacing: 1 },
  modeText: { color: '#fff', fontFamily: 'Montserrat_700Bold', fontSize: 13, letterSpacing: 0.5 },
  timerText: { color: Colors.warning, fontFamily: 'Montserrat_700Bold', fontSize: 11 },
  metaStrip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 10,
    paddingVertical: 6,
    backgroundColor: 'rgba(0,0,0,0.4)',
    borderRadius: 10,
    borderWidth: 1,
    borderColor: 'rgba(255,255,255,0.1)',
    flexWrap: 'wrap',
  },
  metaText: { color: '#fff', fontFamily: 'Montserrat_700Bold', fontSize: 11, letterSpacing: 0.5 },
  metaModeLogo: { width: 210, height: 84, marginVertical: -4 },
  metaPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 8,
    paddingVertical: 3,
    backgroundColor: 'rgba(255,255,255,0.06)',
    borderRadius: 999,
    borderWidth: 1,
    borderColor: 'rgba(255,255,255,0.1)',
  },
  metaPillText: { color: '#fff', fontFamily: 'Montserrat_700Bold', fontSize: 10, letterSpacing: 0.5 },
  metaSpacer: { flex: 1 },
  banner: {
    paddingVertical: 8,
    borderRadius: 8,
    alignItems: 'center',
  },
  bannerText: { color: '#fff', fontFamily: 'Montserrat_700Bold', fontSize: 14 },
  canvasWrap: {
    flex: 1,
    borderRadius: 12,
    overflow: 'hidden',
    borderWidth: 1,
    borderColor: 'rgba(255,255,255,0.15)',
    minHeight: 280,
  },
  hintBar: { alignItems: 'center', paddingVertical: 4 },
  hintText: { color: '#fff', fontFamily: 'Montserrat_600SemiBold', fontSize: 12 },
  // Pregame "READY?... HIKE!" overlay sits over the canvas and locks input
  // for the brief callout. The text uses a chunky Impact-stack typeface
  // with italic skew + heavy black drop shadow for a retro arcade-sports
  // broadcast feel.
  pregameOverlay: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: 'rgba(0,0,0,0.45)',
    zIndex: 10,
  },
  pregameText: {
    fontFamily: 'Impact, "Anton", "Bebas Neue", "Oswald", "Arial Narrow", sans-serif',
    fontSize: 110,
    fontWeight: '900',
    fontStyle: 'italic',
    letterSpacing: 4,
    color: '#FCD34D',
    textShadowColor: '#000',
    textShadowOffset: { width: 6, height: 6 },
    textShadowRadius: 0,
    paddingHorizontal: 24,
  },
  pregameTextHike: {
    color: '#EF4444',
    fontSize: 140,
    letterSpacing: 6,
  },
  exitBtn: {
    position: 'absolute',
    right: 12,
    bottom: 12,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 8,
  },
  exitBtnText: { color: '#fff', fontFamily: 'Montserrat_700Bold', fontSize: 12 },
  body: { fontSize: 14, fontFamily: 'Montserrat_400Regular', textAlign: 'center', marginTop: 12 },
});
