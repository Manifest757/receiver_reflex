import React, { useEffect, useMemo, useRef, useState } from 'react';
import { View, Text, StyleSheet, Pressable, ActivityIndicator, Platform, Image, ImageSourcePropType } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useQueryClient } from '@tanstack/react-query';
import { useTheme } from '@/contexts/ThemeContext';
import { Colors } from '@/constants/colors';
import { supabase } from '@/lib/supabase';
import { useCrownBalance, useGameplayVisuals } from '@/lib/gamification-api';
import GridironDuelGame from './GridironDuelGame';

const FIELD_GOAL_FRENZY_LOGO = require('@/attached_assets/Field_Goal_Frenzy_Logo_1777565753042.jpg');
const RECEIVER_REFLEX_LOGO = require('@/attached_assets/Receiver_Reflex_Logo_1777565774836.jpg');

type Mode = 'field_goal_frenzy' | 'qb_target_blitz';

function GridironDuelLobbyBackground({ mode }: { mode: 'field_goal_frenzy' | 'qb_target_blitz' }) {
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
type Wager = 0 | 5 | 10 | 20;
type Opponent = 'player' | 'cpu';
type Phase = 'setup' | 'searching' | 'in_match' | 'result';

const WAGERS: Wager[] = [0, 5, 10, 20];

const MODE_INFO: Record<
  Mode,
  {
    title: string;
    tagline: string;
    icon: keyof typeof Ionicons.glyphMap;
    accent: string;
    image?: ImageSourcePropType;
  }
> = {
  field_goal_frenzy: {
    title: 'Field Goal Frenzy',
    tagline: 'Aim, set power, kick. Beat the wind.',
    icon: 'football',
    accent: '#22D3EE',
    image: FIELD_GOAL_FRENZY_LOGO,
  },
  qb_target_blitz: {
    title: 'Receiver Reflex',
    tagline: 'Catch the spirals. Tap every football before it slips by.',
    icon: 'american-football',
    accent: '#F97316',
    image: RECEIVER_REFLEX_LOGO,
  },
};

interface MatchStartPayload {
  matchId: string;
  mode: Mode;
  wager: number;
  pot: number;
  you: 'p1' | 'p2';
  opponent: { name: string };
  // Server omits this when the post-commit balance read fails; UI falls back to React Query.
  crownBalance?: number;
}

interface MatchEndPayload {
  outcome: 'p1_win' | 'p2_win' | 'tie' | 'refund';
  p1Score: number;
  p2Score: number;
  yourCrownDelta: number;
  // Authoritative balance from server; absent on settlement failure (UI hides it).
  crownBalance?: number;
  refundReason?: string;
  // Set when settlement failed; UI hides the delta and shows this instead.
  settlementError?: string;
}

function buildWsUrl(token: string): string {
  // Use EXPO_PUBLIC_DOMAIN if set; otherwise fall back to the current page host.
  const envDomain = process.env.EXPO_PUBLIC_DOMAIN;
  let host = envDomain;
  let isSecure = true;
  if (typeof window !== 'undefined' && window.location) {
    if (!host) host = window.location.host;
    isSecure = window.location.protocol === 'https:' || envDomain != null;
  }
  if (!host) throw new Error('Could not determine WebSocket host (EXPO_PUBLIC_DOMAIN not set and no window.location).');
  const proto = isSecure ? 'wss' : 'ws';
  return `${proto}://${host}/ws/gridiron-duel?token=${encodeURIComponent(token)}`;
}

export default function GridironDuelLobby({ onExit, forcedMode }: { onExit: () => void; forcedMode?: Mode }) {
  const { colors } = useTheme();
  const queryClient = useQueryClient();
  const { data: crownData } = useCrownBalance();
  const crownBalance: number = crownData?.balance ?? crownData?.total_crowns_int ?? crownData?.total ?? 0;

  const [mode, setMode] = useState<Mode>(forcedMode ?? 'field_goal_frenzy');
  const [opponent, setOpponent] = useState<Opponent>('player');
  const [wager, setWager] = useState<Wager>(0);
  const [phase, setPhase] = useState<Phase>('setup');
  const [error, setError] = useState<string | null>(null);
  const [matchInfo, setMatchInfo] = useState<MatchStartPayload | null>(null);
  const [matchResult, setMatchResult] = useState<MatchEndPayload | null>(null);
  const [wsReady, setWsReady] = useState(false);
  const wsRef = useRef<WebSocket | null>(null);
  const cleanupRef = useRef<(() => void) | null>(null);
  // Buffer of messages received before the in-match game component mounts
  // and registers its handler. Without this, turn_start arriving in the same
  // tick as match_start gets dropped because the game's onMessage isn't wired
  // up yet, leaving the player stuck on "Get ready…" until the turn times out.
  const pendingGameMessagesRef = useRef<any[]>([]);
  const gameHandlerRef = useRef<((msg: any) => void) | null>(null);

  const headerTitle = forcedMode ? MODE_INFO[forcedMode].title : 'Gridiron Duel';
  const headerSubtitle = forcedMode ? MODE_INFO[forcedMode].tagline : 'Real-time 1v1. Wager your crowns.';

  // Web-only guard
  if (Platform.OS !== 'web') {
    return (
      <View style={[styles.container, { backgroundColor: colors.background }]}>
        <Text style={[styles.title, { color: colors.text }]}>{headerTitle}</Text>
        <Text style={[styles.body, { color: colors.textSecondary }]}>
          Open this in a web browser to play. Web only for now.
        </Text>
        <Pressable onPress={onExit} style={[styles.primaryBtn, { backgroundColor: Colors.primary }]}>
          <Text style={styles.primaryBtnText}>Close</Text>
        </Pressable>
      </View>
    );
  }

  useEffect(() => {
    return () => {
      cleanupRef.current?.();
      if (wsRef.current) {
        try { wsRef.current.close(); } catch {}
        wsRef.current = null;
      }
    };
  }, []);

  async function ensureSocket(): Promise<WebSocket> {
    if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
      return wsRef.current;
    }
    const { data: { session } } = await supabase.auth.getSession();
    const token = session?.access_token;
    if (!token) throw new Error('Not signed in');
    const url = buildWsUrl(token);
    const ws = new WebSocket(url);
    wsRef.current = ws;
    await new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('Connection timeout')), 8000);
      ws.onopen = () => { clearTimeout(t); resolve(); };
      ws.onerror = () => { clearTimeout(t); reject(new Error('Connection failed')); };
    });
    setWsReady(true);
    ws.onclose = () => {
      setWsReady(false);
      wsRef.current = null;
    };
    return ws;
  }

  async function handleStart() {
    setError(null);
    if (wager > 0 && crownBalance < wager) {
      setError(`You need ${wager} crowns to wager this much.`);
      return;
    }
    try {
      const ws = await ensureSocket();
      // Wire a single persistent listener that always: (1) handles lobby-level
      // messages, and (2) forwards game-level messages to the in-match handler
      // (or buffers them until the game component mounts and registers).
      ws.onmessage = (ev) => {
        try {
          const msg = JSON.parse(ev.data);
          handleServerMessage(msg);
          if (gameHandlerRef.current) {
            gameHandlerRef.current(msg);
          } else {
            pendingGameMessagesRef.current.push(msg);
          }
        } catch (err) {
          console.error('[GridironDuel] Bad msg', err);
        }
      };
      // CPU mode is always free — server enforces this too, but we
      // mirror it client-side so the UI is consistent.
      const effectiveWager = opponent === 'cpu' ? 0 : wager;
      ws.send(JSON.stringify({ type: 'queue_join', mode, wager: effectiveWager, vs: opponent }));
      setPhase('searching');
    } catch (err: any) {
      setError(err?.message || 'Failed to connect');
    }
  }

  function handleServerMessage(msg: any) {
    switch (msg.type) {
      case 'queue_joined':
        setPhase('searching');
        return;
      case 'queue_cancelled':
        setPhase('setup');
        return;
      case 'queue_error':
        setError(msg.error || 'Queue error');
        setPhase('setup');
        return;
      case 'match_start':
        setMatchInfo(msg as MatchStartPayload);
        setMatchResult(null);
        setPhase('in_match');
        // Refresh balance — wagers were just debited
        queryClient.invalidateQueries({ queryKey: ['crown-balance'] });
        queryClient.invalidateQueries({ queryKey: ['crown-ledger'] });
        return;
      case 'match_end':
        setMatchResult(msg as MatchEndPayload);
        setPhase('result');
        queryClient.invalidateQueries({ queryKey: ['crown-balance'] });
        queryClient.invalidateQueries({ queryKey: ['crown-ledger'] });
        queryClient.invalidateQueries({ queryKey: ['user-summary'] });
        return;
      case 'match_end_error':
        // Settlement failed server-side. Show the error verbatim and
        // omit balance/delta (the cached value would be stale and
        // misleading until invalidation refetches the real value).
        setMatchResult({
          outcome: (msg as { outcome: 'p1_win' | 'p2_win' | 'tie' | 'refund' }).outcome,
          p1Score: (msg as { p1Score: number }).p1Score,
          p2Score: (msg as { p2Score: number }).p2Score,
          yourCrownDelta: 0,
          refundReason: (msg as { refundReason?: string }).refundReason,
          settlementError: (msg as { error?: string }).error || 'Match settlement failed.',
        });
        setPhase('result');
        queryClient.invalidateQueries({ queryKey: ['crown-balance'] });
        queryClient.invalidateQueries({ queryKey: ['crown-ledger'] });
        return;
      case 'replaced':
        setError('Connection replaced by another tab');
        setPhase('setup');
        return;
    }
  }

  function handleCancelSearch() {
    if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify({ type: 'queue_cancel' }));
    }
    setPhase('setup');
  }

  function handleResultClose() {
    setMatchResult(null);
    setMatchInfo(null);
    setPhase('setup');
  }

  if (phase === 'in_match' && matchInfo) {
    return (
      <GridironDuelGame
        matchInfo={matchInfo}
        ws={wsRef.current!}
        onMessage={(handler) => {
          gameHandlerRef.current = handler;
          // Drain any messages that arrived between match_start and the
          // game component mounting (e.g. the very first turn_start, which
          // the server sends synchronously after match_start).
          const drained = pendingGameMessagesRef.current;
          pendingGameMessagesRef.current = [];
          for (const msg of drained) {
            try { handler(msg); } catch (err) { console.error('[GridironDuel] handler error draining', err); }
          }
          return () => {
            if (gameHandlerRef.current === handler) {
              gameHandlerRef.current = null;
            }
          };
        }}
        onExit={onExit}
      />
    );
  }

  return (
    <View style={[styles.container, { backgroundColor: colors.background }]}>
      <GridironDuelLobbyBackground mode={mode} />
      <View style={styles.headerRow}>
        <View style={{ flex: 1 }}>
          <Text style={[styles.title, { color: colors.text }]}>{headerTitle}</Text>
          <Text style={[styles.subtitle, { color: colors.textMuted }]}>{headerSubtitle}</Text>
        </View>
        <View style={[styles.balancePill, { borderColor: colors.cardBorder, backgroundColor: colors.card }]}>
          <Ionicons name="diamond" size={14} color={Colors.gold} />
          <Text style={[styles.balanceText, { color: colors.text }]}>{crownBalance}</Text>
        </View>
      </View>

      {phase === 'searching' && (
        <View style={[styles.searchCard, { backgroundColor: colors.card, borderColor: colors.cardBorder }]}>
          <ActivityIndicator color={Colors.primary} size="large" />
          <Text style={[styles.searchTitle, { color: colors.text }]}>Searching for opponent…</Text>
          <Text style={[styles.searchSub, { color: colors.textMuted }]}>
            {MODE_INFO[mode].title} • {wager === 0 ? 'Free' : `${wager} 👑`}
          </Text>
          <Pressable onPress={handleCancelSearch} style={[styles.secondaryBtn, { borderColor: colors.cardBorder }]}>
            <Text style={[styles.secondaryBtnText, { color: colors.text }]}>Cancel</Text>
          </Pressable>
        </View>
      )}

      {phase === 'result' && matchResult && (
        <ResultOverlay result={matchResult} you={matchInfo?.you || 'p1'} onClose={handleResultClose} />
      )}

      {phase === 'setup' && (
        <>
          {!forcedMode && (
            <>
              <Text style={[styles.sectionLabel, { color: colors.textSecondary }]}>Mode</Text>
              <View style={styles.modeGrid}>
                {(Object.keys(MODE_INFO) as Mode[]).map((m) => {
                  const info = MODE_INFO[m];
                  const selected = mode === m;
                  return (
                    <Pressable
                      key={m}
                      onPress={() => setMode(m)}
                      style={[
                        styles.modeCard,
                        {
                          backgroundColor: colors.card,
                          borderColor: selected ? info.accent : colors.cardBorder,
                          borderWidth: selected ? 2 : 1,
                        },
                      ]}
                      testID={`gd-mode-${m}`}
                    >
                      <View style={[styles.modeIconWrap, { backgroundColor: info.accent + '22', borderColor: info.accent + '55' }]}>
                        {info.image ? (
                          <Image source={info.image} style={styles.modeIconImage} resizeMode="contain" />
                        ) : (
                          <Ionicons name={info.icon} size={24} color={info.accent} />
                        )}
                      </View>
                      <Text style={[styles.modeTitle, { color: colors.text }]}>{info.title}</Text>
                      <Text style={[styles.modeTagline, { color: colors.textMuted }]}>{info.tagline}</Text>
                    </Pressable>
                  );
                })}
              </View>
            </>
          )}

          <Text style={[styles.sectionLabel, { color: colors.textSecondary, marginTop: forcedMode ? 0 : 18 }]}>Opponent</Text>
          <View style={styles.wagerRow}>
            {([
              { key: 'player' as Opponent, label: 'vs Player', icon: 'people' as const, sub: 'Real opponent. Wagers count.' },
              { key: 'cpu' as Opponent, label: 'vs CPU', icon: 'hardware-chip' as const, sub: 'Practice mode. Always free.' },
            ]).map((opt) => {
              const selected = opponent === opt.key;
              return (
                <Pressable
                  key={opt.key}
                  onPress={() => setOpponent(opt.key)}
                  style={[
                    styles.opponentCard,
                    {
                      backgroundColor: selected ? Colors.primary + '22' : colors.card,
                      borderColor: selected ? Colors.primary : colors.cardBorder,
                      borderWidth: selected ? 2 : 1,
                    },
                  ]}
                  testID={`gd-opponent-${opt.key}`}
                >
                  <Ionicons name={opt.icon} size={18} color={selected ? Colors.primary : colors.text} />
                  <Text style={[styles.opponentLabel, { color: colors.text }]}>{opt.label}</Text>
                  <Text style={[styles.opponentSub, { color: colors.textMuted }]}>{opt.sub}</Text>
                </Pressable>
              );
            })}
          </View>

          <Text style={[styles.sectionLabel, { color: colors.textSecondary, marginTop: 18 }]}>
            Wager{opponent === 'cpu' ? ' (CPU mode is always free)' : ''}
          </Text>
          <View style={styles.wagerRow}>
            {WAGERS.map((w) => {
              const cpuLocked = opponent === 'cpu';
              // CPU mode shows the Free pill as the only selected option;
              // wagered pills appear disabled to make the rule obvious.
              const selected = cpuLocked ? w === 0 : wager === w;
              const cantAfford = !cpuLocked && w > 0 && crownBalance < w;
              const disabled = cpuLocked ? w !== 0 : cantAfford;
              return (
                <Pressable
                  key={w}
                  onPress={() => !disabled && setWager(w)}
                  disabled={disabled}
                  style={[
                    styles.wagerPill,
                    {
                      backgroundColor: selected ? Colors.primary : colors.card,
                      borderColor: selected ? Colors.primary : colors.cardBorder,
                      opacity: disabled ? 0.4 : 1,
                    },
                  ]}
                  testID={`gd-wager-${w}`}
                >
                  <Text style={[styles.wagerText, { color: selected ? '#000' : colors.text }]}>
                    {w === 0 ? 'Free' : `${w} 👑`}
                  </Text>
                </Pressable>
              );
            })}
          </View>

          {error && (
            <View style={[styles.errorBox, { borderColor: Colors.error + '55', backgroundColor: Colors.error + '11' }]}>
              <Ionicons name="alert-circle" size={16} color={Colors.error} />
              <Text style={[styles.errorText, { color: Colors.error }]}>{error}</Text>
            </View>
          )}

          <Pressable onPress={handleStart} style={[styles.primaryBtn, { backgroundColor: Colors.primary, marginTop: 20 }]} testID="gd-start-duel">
            <Ionicons name="flash" size={18} color="#000" />
            <Text style={styles.primaryBtnText}>Start Duel</Text>
          </Pressable>

          <Text style={[styles.footerNote, { color: colors.textMuted }]}>
            Winner takes 2× the pot. Tie or disconnect refunds both players.
          </Text>
        </>
      )}
    </View>
  );
}

function ResultOverlay({ result, you, onClose }: { result: MatchEndPayload; you: 'p1' | 'p2'; onClose: () => void }) {
  const { colors } = useTheme();
  const youScore = you === 'p1' ? result.p1Score : result.p2Score;
  const oppScore = you === 'p1' ? result.p2Score : result.p1Score;

  let title = '';
  let titleColor = Colors.primary;
  if (result.outcome === 'tie') {
    title = 'TIE';
    titleColor = Colors.warning;
  } else if (result.outcome === 'refund') {
    title = 'MATCH ENDED';
    titleColor = Colors.warning;
  } else {
    const youWon = (result.outcome === 'p1_win' && you === 'p1') || (result.outcome === 'p2_win' && you === 'p2');
    title = youWon ? 'VICTORY' : 'DEFEAT';
    titleColor = youWon ? Colors.success : Colors.error;
  }

  return (
    <View style={[styles.resultCard, { backgroundColor: colors.card, borderColor: colors.cardBorder }]}>
      <Text style={[styles.resultTitle, { color: titleColor }]}>{title}</Text>
      <View style={styles.resultScoreRow}>
        <View style={styles.resultScoreCol}>
          <Text style={[styles.resultScoreLabel, { color: colors.textMuted }]}>You</Text>
          <Text style={[styles.resultScore, { color: colors.text }]}>{youScore}</Text>
        </View>
        <Text style={[styles.resultVs, { color: colors.textMuted }]}>—</Text>
        <View style={styles.resultScoreCol}>
          <Text style={[styles.resultScoreLabel, { color: colors.textMuted }]}>Opponent</Text>
          <Text style={[styles.resultScore, { color: colors.text }]}>{oppScore}</Text>
        </View>
      </View>
      {result.settlementError ? (
        <View style={[styles.crownDeltaPill, {
          backgroundColor: Colors.error + '22',
          borderColor: Colors.error,
        }]}>
          <Ionicons name="warning" size={16} color={Colors.error} />
          <Text style={[styles.crownDeltaText, { color: colors.text }]}>
            {result.settlementError}
          </Text>
        </View>
      ) : (
        <View style={[styles.crownDeltaPill, {
          backgroundColor: result.yourCrownDelta > 0 ? Colors.success + '22' : result.yourCrownDelta < 0 ? Colors.error + '22' : colors.card,
          borderColor: result.yourCrownDelta > 0 ? Colors.success : result.yourCrownDelta < 0 ? Colors.error : colors.cardBorder,
        }]}>
          <Ionicons name="diamond" size={16} color={Colors.gold} />
          <Text style={[styles.crownDeltaText, { color: colors.text }]}>
            {result.yourCrownDelta > 0 ? '+' : ''}{result.yourCrownDelta} crowns
          </Text>
        </View>
      )}
      {result.refundReason && !result.settlementError && (
        <Text style={[styles.refundNote, { color: colors.textMuted }]}>
          {result.refundReason === 'opponent_disconnected' ? 'Opponent disconnected — wager refunded.' : result.refundReason === 'turn_timeout' ? 'A player ran out of time — wager refunded.' : 'Match refunded.'}
        </Text>
      )}
      <Pressable onPress={onClose} style={[styles.primaryBtn, { backgroundColor: Colors.primary, marginTop: 16 }]}>
        <Text style={styles.primaryBtnText}>Back to lobby</Text>
      </Pressable>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, padding: 16, gap: 14 },
  headerRow: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  title: { fontSize: 22, fontFamily: 'Montserrat_700Bold' },
  subtitle: { fontSize: 12, fontFamily: 'Montserrat_400Regular', marginTop: 2 },
  balancePill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 999,
    borderWidth: 1,
  },
  balanceText: { fontSize: 14, fontFamily: 'Montserrat_700Bold' },
  sectionLabel: { fontSize: 11, fontFamily: 'Montserrat_700Bold', letterSpacing: 1, textTransform: 'uppercase' },
  modeGrid: { flexDirection: 'row', gap: 10 },
  modeCard: { flex: 1, borderRadius: 14, padding: 14, gap: 8 },
  modeIconWrap: {
    width: 44, height: 44, borderRadius: 12, borderWidth: 1,
    alignItems: 'center', justifyContent: 'center', overflow: 'hidden',
  },
  modeIconImage: { width: 38, height: 38 },
  modeTitle: { fontSize: 14, fontFamily: 'Montserrat_700Bold' },
  modeTagline: { fontSize: 11, fontFamily: 'Montserrat_400Regular', lineHeight: 16 },
  wagerRow: { flexDirection: 'row', gap: 10 },
  wagerPill: {
    flex: 1, paddingVertical: 12, borderRadius: 999, borderWidth: 1,
    alignItems: 'center', justifyContent: 'center',
  },
  wagerText: { fontSize: 14, fontFamily: 'Montserrat_700Bold' },
  opponentCard: {
    flex: 1, borderRadius: 12, padding: 12, gap: 4, alignItems: 'flex-start',
  },
  opponentLabel: { fontSize: 13, fontFamily: 'Montserrat_700Bold', marginTop: 2 },
  opponentSub: { fontSize: 10, fontFamily: 'Montserrat_400Regular', lineHeight: 14 },
  primaryBtn: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'center',
    gap: 8, paddingVertical: 14, borderRadius: 12,
  },
  primaryBtnText: { color: '#000', fontFamily: 'Montserrat_700Bold', fontSize: 15 },
  secondaryBtn: {
    paddingVertical: 10, paddingHorizontal: 18, borderRadius: 10, borderWidth: 1, marginTop: 12,
  },
  secondaryBtnText: { fontFamily: 'Montserrat_600SemiBold', fontSize: 13 },
  footerNote: { fontSize: 11, fontFamily: 'Montserrat_400Regular', textAlign: 'center', marginTop: 8 },
  errorBox: {
    flexDirection: 'row', alignItems: 'center', gap: 8, padding: 12, borderRadius: 10, borderWidth: 1, marginTop: 8,
  },
  errorText: { fontSize: 12, fontFamily: 'Montserrat_600SemiBold', flex: 1 },
  searchCard: {
    padding: 28, borderRadius: 16, borderWidth: 1,
    alignItems: 'center', gap: 14, marginTop: 16,
  },
  searchTitle: { fontSize: 16, fontFamily: 'Montserrat_700Bold' },
  searchSub: { fontSize: 12, fontFamily: 'Montserrat_400Regular' },
  body: { fontSize: 14, fontFamily: 'Montserrat_400Regular', textAlign: 'center', marginTop: 12 },
  resultCard: {
    padding: 24, borderRadius: 16, borderWidth: 1,
    alignItems: 'center', gap: 12, marginTop: 16,
  },
  resultTitle: { fontSize: 28, fontFamily: 'Montserrat_700Bold', letterSpacing: 2 },
  resultScoreRow: { flexDirection: 'row', alignItems: 'center', gap: 24, marginVertical: 8 },
  resultScoreCol: { alignItems: 'center', gap: 4 },
  resultScoreLabel: { fontSize: 11, fontFamily: 'Montserrat_600SemiBold', textTransform: 'uppercase', letterSpacing: 1 },
  resultScore: { fontSize: 36, fontFamily: 'Montserrat_700Bold' },
  resultVs: { fontSize: 18, fontFamily: 'Montserrat_700Bold' },
  crownDeltaPill: {
    flexDirection: 'row', alignItems: 'center', gap: 6,
    paddingHorizontal: 14, paddingVertical: 8, borderRadius: 999, borderWidth: 1,
  },
  crownDeltaText: { fontSize: 14, fontFamily: 'Montserrat_700Bold' },
  refundNote: { fontSize: 11, fontFamily: 'Montserrat_400Regular', textAlign: 'center', marginTop: 4 },
});
