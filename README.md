# Receiver Reflex (Gridiron Duel export)

  This repository contains an exported snapshot of the **Gridiron Duel** mini-game from the Fantasy Royale codebase. **Receiver Reflex** is one of the two modes implemented inside `GridironDuelGame.tsx` (the other mode is **Field Goal Frenzy**). Both modes share the same component, lobby, WebSocket protocol, and asset pipeline, so the entire `components/GridironDuel/` folder is included as-is rather than trying to extract just the Receiver Reflex slice.

  ## Contents

  - `components/GridironDuel/GridironDuelGame.tsx` — the in-match game component. Hosts both Receiver Reflex (`mode: 'qb_target_blitz'`) and Field Goal Frenzy (`mode: 'field_goal_frenzy'`) and renders to an HTML `<canvas>` on web.
  - `components/GridironDuel/GridironDuelLobby.tsx` — pre-match lobby: mode select, opponent (player vs CPU), wager pills, matchmaking over WebSocket, and post-match result overlay.
  - `attached_assets/` — the six image assets the two source files `require()`:
    - `Receiver_Reflex_Logo_1777565774836.jpg`
    - `Field_Goal_Frenzy_Logo_1777565753042.jpg`
    - `Field_Goal_Frenzy_1777560065524.jpg` (shared field background)
    - `goal_post_1777500000000.png`
    - `Football_1777561074966.png`
    - `Football_Catch_1777561512961.png`

  ## Not standalone

  This is **not a runnable project on its own.** The two source files were lifted out of a larger Expo / React Native app and depend on infrastructure that is not included here:

  - An **Expo + React Native** runtime (also pulls in `@expo/vector-icons`, `@tanstack/react-query`).
  - The Metro bundler with the `@/` path alias pointing at the parent app's project root, so imports like `@/contexts/ThemeContext`, `@/constants/colors`, `@/lib/supabase`, `@/lib/gamification-api`, and `@/attached_assets/...` resolve.
  - A `@shared/gridiron-duel/fg-physics` module providing the deterministic kick physics shared between client and server.
  - A backend WebSocket endpoint at `/ws/gridiron-duel` that drives matchmaking, turn ticks, and scoring.
  - Supabase auth (used for the WebSocket token).

  To actually run the game, drop these files back into a Fantasy-Royale-shaped Expo app that provides the dependencies above. As a code reference / read-only export, no install step is required.
  