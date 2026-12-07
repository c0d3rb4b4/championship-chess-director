export function published(accuracy: number) {
  return { accuracy, acpl: 12, inaccuracy: 1, mistake: 0, blunder: 0 };
}

export function lichessSummary(pgn: string, chapterId: string, white = 90, black = 96) {
  return new Response(pgn, { headers: { "x-lichess-analysis": JSON.stringify({
    summary: { id: chapterId, white: published(white), black: published(black) },
  }) } });
}
