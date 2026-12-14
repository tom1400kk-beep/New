import { playGames } from "./playGames";
import { startConferenceTournaments, advanceTournamentRounds, startNationalTournaments } from "./postseason";
import { advancePreseasonBracketRounds } from "./preseasonTournaments";
import { runOffseason, type OffseasonResult } from "./offseason";
import { updateApPollSnapshots } from "./apPoll";
import { computeAndApplySeasonAwards } from "./awards";
import { applyWeeklyPracticeForSave } from "./practice";
import { maybeGenerateEvent, type EventContext } from "../engine/events";
import { maybeGenerateMediaInterview, type MediaContext } from "../engine/media";
import { sortedPair } from "../engine/rivalry";
import { computeTeamChemistry } from "../engine/chemistry";
import { mulberry32 } from "../engine/rng";
import type { Division, TournamentType } from "../types";
import { newId, type WorldState, type GameEventRow } from "./types";

const DAY_MS = 24 * 60 * 60 * 1000;
function addDays(d: Date, days: number): Date {
  return new Date(d.getTime() + days * DAY_MS);
}

function allConferenceTournamentsCompleteForDivision(state: WorldState, seasonYear: number, division: Division): boolean {
  const tournaments = state.tournaments.filter((t) => t.seasonYear === seasonYear && t.division === division && t.type === "CONFERENCE_TOURNAMENT");
  if (tournaments.length === 0) return true;
  return tournaments.every((t) => {
    const games = state.games.filter((g) => g.tournamentId === t.id);
    const maxRound = Math.max(...games.map((g) => g.round ?? 1), 0);
    const finalRoundGames = games.filter((g) => (g.round ?? 1) === maxRound);
    return finalRoundGames.length === 1 && finalRoundGames[0].isPlayed;
  });
}

function mainTournamentCompleteForDivision(state: WorldState, seasonYear: number, division: Division): boolean {
  const type = division === "D1" ? "NCAA_TOURNAMENT" : division === "D2" ? "D2_NATIONAL" : "D3_NATIONAL";
  const tournament = state.tournaments.find((t) => t.seasonYear === seasonYear && t.division === division && t.type === type);
  if (!tournament) return false;
  const games = state.games.filter((g) => g.tournamentId === tournament.id);
  const maxRound = Math.max(...games.map((g) => g.round ?? 1), 0);
  const finalRoundGames = games.filter((g) => (g.round ?? 1) === maxRound);
  return finalRoundGames.length === 1 && finalRoundGames[0].isPlayed;
}

function allConferenceTournamentsComplete(state: WorldState, seasonYear: number, divisions: Division[]): boolean {
  return divisions.every((d) => allConferenceTournamentsCompleteForDivision(state, seasonYear, d));
}

function mainTournamentComplete(state: WorldState, seasonYear: number, divisions: Division[]): boolean {
  return divisions.every((d) => mainTournamentCompleteForDivision(state, seasonYear, d));
}

function nationalTournamentTypesForDivision(division: Division): TournamentType[] {
  return division === "D1" ? ["NCAA_TOURNAMENT", "NIT"] : division === "D2" ? ["D2_NATIONAL"] : ["D3_NATIONAL"];
}

export interface AdvanceResult {
  gamesPlayedToday: number;
  newPhase: string;
  event: GameEventRow | null;
  offseasonResult?: OffseasonResult;
}

export function advanceOneDay(state: WorldState): AdvanceResult {
  const divisions: Division[] = state.teams.length > 0 ? [...new Set(state.teams.map((t) => t.division as Division))] : ["D1"];
  const seasonYear = state.save.currentSeasonYear;
  const today = state.save.currentDate;

  const todaysGames = state.games.filter((g) => !g.isPlayed && g.date.getTime() === today.getTime());
  playGames(state, todaysGames.map((g) => g.id));

  // Advance any preseason multi-team event whose round just finished (Maui
  // Invitational, Battle 4 Atlantis, etc.) — independent of season phase.
  advancePreseasonBracketRounds(state, seasonYear, addDays(today, 1));

  for (const p of state.players) {
    if (!p.isInjured) continue;
    const weeksLeft = p.injuryWeeksLeft - 1;
    if (weeksLeft <= 0) { p.isInjured = false; p.injuryWeeksLeft = 0; } else { p.injuryWeeksLeft = weeksLeft; }
  }

  for (const p of state.players) {
    if (!p.isSuspended) continue;
    const daysLeft = p.suspensionDaysLeft - 1;
    if (daysLeft <= 0) { p.isSuspended = false; p.suspensionDaysLeft = 0; } else { p.suspensionDaysLeft = daysLeft; }
  }

  let generatedEvent: GameEventRow | null = null;
  if (state.save.coachTeamId) {
    const pendingCount = state.events.filter((e) => e.status === "PENDING").length;
    if (pendingCount === 0) {
      const rng = mulberry32(Date.now() ^ Math.floor(Math.random() * 1e9));
      let ev = null;

      // Media only shows up after a game the coach's own team actually played.
      const myGameToday = state.games.find(
        (g) => g.isPlayed && g.date.getTime() === today.getTime() && (g.homeTeamId === state.save.coachTeamId || g.awayTeamId === state.save.coachTeamId),
      );
      if (myGameToday) {
        const isHome = myGameToday.homeTeamId === state.save.coachTeamId;
        const myTeam = state.teams.find((t) => t.id === (isHome ? myGameToday.homeTeamId : myGameToday.awayTeamId))!;
        const oppTeam = state.teams.find((t) => t.id === (isHome ? myGameToday.awayTeamId : myGameToday.homeTeamId))!;
        const myScore = (isHome ? myGameToday.homeScore : myGameToday.awayScore) ?? 0;
        const oppScore = (isHome ? myGameToday.awayScore : myGameToday.homeScore) ?? 0;
        const headCoach = state.coaches.find((c) => c.id === myTeam.headCoachId);
        const [pairA, pairB] = sortedPair(myTeam.id, oppTeam.id);
        const rivalry = state.rivalries.find((r) => r.teamAId === pairA && r.teamBId === pairB && r.active);

        // This season only — otherwise a new coach's first loss could be reported
        // as a streak that includes the previous staff's games.
        const recentGames = state.games
          .filter((g) => g.seasonYear === seasonYear && g.isPlayed && (g.homeTeamId === state.save.coachTeamId || g.awayTeamId === state.save.coachTeamId))
          .sort((a, b) => b.date.getTime() - a.date.getTime())
          .slice(0, 15);
        let winStreak = 0, lossStreak = 0;
        for (const g of recentGames) {
          const won = g.homeTeamId === state.save.coachTeamId ? (g.homeScore ?? 0) > (g.awayScore ?? 0) : (g.awayScore ?? 0) > (g.homeScore ?? 0);
          if (winStreak === 0 && lossStreak === 0) { won ? winStreak++ : lossStreak++; }
          else if (winStreak > 0 && won) winStreak++;
          else if (lossStreak > 0 && !won) lossStreak++;
          else break;
        }

        const mediaCtx: MediaContext = {
          opponentName: oppTeam.name, teamPrestige: myTeam.prestige, division: myTeam.division as Division,
          opponentPrestige: oppTeam.prestige, result: myScore > oppScore ? "WIN" : "LOSS", margin: myScore - oppScore,
          winStreak, lossStreak, isTournament: myGameToday.tournamentId !== null,
          isRivalry: !!rivalry, rivalryIntensity: rivalry?.intensity,
          legalityReputation: headCoach?.legalityReputation ?? 75,
          firstSeasonAtSchool: (headCoach?.yearsAtCurrentJob ?? 0) === 0,
        };
        ev = maybeGenerateMediaInterview(rng, mediaCtx);
      }

      if (!ev) {
        const rosterPlayers = state.players
          .filter((p) => p.teamId === state.save.coachTeamId)
          .map((p) => ({ id: p.id, firstName: p.firstName, lastName: p.lastName, characterRating: p.characterRating, disciplineRating: p.disciplineRating, scoring: p.scoring, countryOfOrigin: p.countryOfOrigin }));
        const chemistry = computeTeamChemistry(rosterPlayers);
        const phase: EventContext["phase"] = state.save.currentPhase === "OFFSEASON" ? "OFFSEASON" : "IN_SEASON";
        const coachTeam = state.teams.find((t) => t.id === state.save.coachTeamId);
        const coach = coachTeam ? state.coaches.find((c) => c.id === coachTeam.headCoachId) : undefined;
        const gamesCoachedThisSeason = state.games.filter(
          (g) => g.seasonYear === seasonYear && g.isPlayed && (g.homeTeamId === state.save.coachTeamId || g.awayTeamId === state.save.coachTeamId),
        ).length;
        const ctx: EventContext = {
          teamId: state.save.coachTeamId, players: rosterPlayers, chemistry, phase, recentWinPct: 0.5,
          coachArchetype: coach?.archetype ?? null,
          coachBackground: coach?.background ?? null,
          newToProgram: (coach?.yearsAtCurrentJob ?? 0) === 0 && gamesCoachedThisSeason === 0,
        };
        ev = maybeGenerateEvent(rng, ctx);
      }

      if (ev) {
        const row: GameEventRow = {
          id: newId(), seasonYear, date: today, type: ev.type, title: ev.title, description: ev.description,
          teamId: state.save.coachTeamId, playerId: ev.playerId, status: "PENDING",
          optionsJson: JSON.stringify(ev.options), chosenOptionId: null,
        };
        state.events.push(row);
        generatedEvent = row;
      }
    }
  }

  let phase = state.save.currentPhase;
  let nextDate = addDays(today, 1);
  let offseasonResult: OffseasonResult | undefined;

  if (phase === "PRESEASON") {
    const nonTournamentGames = state.games.filter((g) => g.seasonYear === seasonYear && g.tournamentId === null);
    const firstGame = nonTournamentGames.reduce<Date | null>((min, g) => (min === null || g.date < min ? g.date : min), null);
    if (firstGame && nextDate.getTime() >= firstGame.getTime()) phase = "REGULAR_SEASON";
  } else if (phase === "REGULAR_SEASON") {
    const remaining = state.games.filter((g) => g.seasonYear === seasonYear && g.tournamentId === null && !g.isPlayed).length;
    if (remaining === 0) {
      // Every division's regular season just finished simultaneously (they
      // share one calendar) — the one point per season this can run exactly once.
      computeAndApplySeasonAwards(state, seasonYear);
      phase = "CONFERENCE_TOURNAMENT";
      for (const d of divisions) startConferenceTournaments(state, seasonYear, d, nextDate);
    }
  } else if (phase === "CONFERENCE_TOURNAMENT") {
    advanceTournamentRounds(state, seasonYear, ["CONFERENCE_TOURNAMENT"], nextDate);
    if (allConferenceTournamentsComplete(state, seasonYear, divisions)) {
      phase = "NCAA_TOURNAMENT";
      for (const d of divisions) startNationalTournaments(state, seasonYear, d, addDays(nextDate, 2));
      nextDate = addDays(nextDate, 2);
    }
  } else if (phase === "NCAA_TOURNAMENT" || phase === "NIT") {
    const types = divisions.flatMap(nationalTournamentTypesForDivision);
    advanceTournamentRounds(state, seasonYear, types, nextDate);
    if (mainTournamentComplete(state, seasonYear, divisions)) {
      phase = "OFFSEASON";
      offseasonResult = runOffseason(state);
      return { gamesPlayedToday: todaysGames.length, newPhase: state.save.currentPhase, event: generatedEvent, offseasonResult };
    }
  } else if (phase === "OFFSEASON") {
    if (state.save.coachTeamId) phase = "PRESEASON";
    else nextDate = today;
  }

  // AP Top 25: a fresh snapshot every Monday, frozen in between — matches how
  // a real poll behaves, unlike KenPom/RPI which always reflect the latest game.
  if (nextDate.getDay() === 1 && phase !== "OFFSEASON") {
    updateApPollSnapshots(state, seasonYear, divisions, nextDate);
  }

  // Weekly practice: preseason and regular season only — tournament weeks
  // are all business (travel, scouting the next opponent), not general
  // skill-building practice.
  if (nextDate.getDay() === 1 && (phase === "PRESEASON" || phase === "REGULAR_SEASON")) {
    applyWeeklyPracticeForSave(state);
  }

  state.save.currentDate = nextDate;
  state.save.currentPhase = phase;
  state.save.updatedAt = new Date();

  return { gamesPlayedToday: todaysGames.length, newPhase: phase, event: generatedEvent, offseasonResult };
}

export interface AutoAdvanceResult {
  daysAdvanced: number;
  gamesPlayedTotal: number;
  userGamePlayed: boolean;
  events: GameEventRow[];
  finalPhase: string;
  offseasonResult?: OffseasonResult;
  stopReason: "USER_GAME" | "EVENT" | "OFFSEASON" | "PHASE_CHANGE" | "DAY_LIMIT" | "STALLED";
}

const AUTO_ADVANCE_MAX_DAYS = 60;

// Repeatedly calls advanceOneDay, stopping the moment something worth the
// coach's attention happens — their own team playing a game, a random event
// or media interview firing, the season transitioning into a new phase, or
// the offseason resolving — rather than blindly burning through a fixed
// number of days. Also bails out if the calendar stalls (e.g. the coach was
// just fired and there's no job to accept yet), so it can never spin forever.
export function advanceMultipleDays(state: WorldState, maxDays: number): AutoAdvanceResult {
  const cappedMax = Math.max(1, Math.min(Math.floor(maxDays) || 1, AUTO_ADVANCE_MAX_DAYS));
  let daysAdvanced = 0;
  let gamesPlayedTotal = 0;
  let userGamePlayed = false;
  const events: GameEventRow[] = [];
  let finalPhase = "";
  let offseasonResult: OffseasonResult | undefined;
  let stopReason: AutoAdvanceResult["stopReason"] = "DAY_LIMIT";

  for (let i = 0; i < cappedMax; i++) {
    const phaseBefore = state.save.currentPhase;
    const dateBefore = state.save.currentDate;

    let hasUserGameToday = false;
    if (state.save.coachTeamId) {
      hasUserGameToday = state.games.some(
        (g) => !g.isPlayed && g.date.getTime() === dateBefore.getTime() &&
          (g.homeTeamId === state.save.coachTeamId || g.awayTeamId === state.save.coachTeamId),
      );
    }

    const result = advanceOneDay(state);
    daysAdvanced++;
    gamesPlayedTotal += result.gamesPlayedToday;
    finalPhase = result.newPhase;
    if (result.event) events.push(result.event);
    if (result.offseasonResult) offseasonResult = result.offseasonResult;

    if (hasUserGameToday && result.gamesPlayedToday > 0) { userGamePlayed = true; stopReason = "USER_GAME"; break; }
    if (result.event) { stopReason = "EVENT"; break; }
    if (result.offseasonResult) { stopReason = "OFFSEASON"; break; }
    if (result.newPhase !== phaseBefore) { stopReason = "PHASE_CHANGE"; break; }
    if (state.save.currentDate.getTime() === dateBefore.getTime()) { stopReason = "STALLED"; break; }
  }

  return { daysAdvanced, gamesPlayedTotal, userGamePlayed, events, finalPhase, offseasonResult, stopReason };
}
