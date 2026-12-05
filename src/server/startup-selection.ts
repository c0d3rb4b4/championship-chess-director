import type { CatalogueGame } from "../shared/catalogue.js";
import { AuthorityHttpError } from "./game-summary.js";

export interface StartupRound {
  id: string;
  ongoing?: boolean;
  finishedAt?: number;
}

export function startupGame(games: CatalogueGame[], rounds: StartupRound[] | undefined, now: number): CatalogueGame {
  const ordered = [...games].sort((a, b) => a.order - b.order);
  // During an authority outage, the published schedule is the best cold-start fallback.
  if (!rounds) return ordered.findLast(game => game.scheduledStart !== null && Date.parse(game.scheduledStart) <= now) ?? ordered[0];
  const byId = new Map(rounds.map(round => [round.id, round]));
  const status = (game: CatalogueGame) => game.binding && byId.get(game.binding.roundId);
  const finished = (game: CatalogueGame) => {
    const round = status(game);
    return round && round.finishedAt !== undefined && round.finishedAt <= now ? round.finishedAt : undefined;
  };
  const live = ordered.findLast(game => status(game)?.ongoing && finished(game) === undefined);
  if (live) return live;
  const completed = ordered.findLast(game => finished(game) !== undefined);
  if (!completed) return ordered[0];
  if (now - finished(completed)! <= 60 * 60 * 1000) return completed;
  return ordered.find(game => game.order > completed.order) ?? ordered.at(-1)!;
}

/** Two serial requests discover the tournament and its round states, including cold finish times.
 * Round timing schema: https://github.com/lichess-org/api/blob/master/doc/specs/schemas/BroadcastRoundInfo.yaml
 */
export async function fetchStartupRounds(games: CatalogueGame[], now: number, signal: AbortSignal, request = fetch): Promise<StartupRound[]> {
  const bound = games.filter(game => game.binding);
  if (!bound.length) return [];
  const probe = startupGame(bound, undefined, now);
  const json = async (path: string) => {
    signal.throwIfAborted();
    const response = await request(`https://lichess.org/api/broadcast/${path}`, {
      signal, headers: { Accept: "application/json" }, cache: "no-store",
    });
    if (!response.ok) throw new AuthorityHttpError(response.status);
    return response.json();
  };
  const body = await json(`-/-/${probe.binding!.roundId}`);
  if (body.round?.id !== probe.binding!.roundId || typeof body.tour?.id !== "string" || !/^[A-Za-z0-9]{8}$/.test(body.tour.id))
    throw Error("Startup round does not match the championship binding");
  const tournament = await json(body.tour.id);
  if (tournament.tour?.id !== body.tour.id || !Array.isArray(tournament.rounds))
    throw Error("Invalid championship round states");
  const rounds: StartupRound[] = tournament.rounds;
  if (rounds.some(round => !round || typeof round.id !== "string" ||
      (round.ongoing !== undefined && typeof round.ongoing !== "boolean") ||
      (round.finishedAt !== undefined && (!Number.isSafeInteger(round.finishedAt) || round.finishedAt < 0))) ||
      new Set(rounds.map(round => round.id)).size !== rounds.length ||
      bound.some(game => !rounds.some(round => round.id === game.binding!.roundId)))
    throw Error("Missing or invalid championship round states");
  return rounds;
}
