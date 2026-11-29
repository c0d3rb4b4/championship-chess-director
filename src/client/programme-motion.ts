const panelEase = "cubic-bezier(.22,.77,.16,1)";
const travelEase = "cubic-bezier(.42, 0, .58, 1)";
const spotlightDuration = 1050;
const interruptionDuration = 750;
const active = new Set<Animation>();
let departing: { layer: HTMLElement; animation: Animation } | undefined;
let pendingHighlight: HTMLElement | undefined;

type Motion = "cut" | "normal" | "interruption";

export const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");

function animate(
  element: Element,
  frames: Keyframe[],
  options: KeyframeAnimationOptions,
  startTime?: CSSNumberish | null,
) {
  const animation = element.animate(frames, options);
  if (startTime != null) animation.startTime = startTime;
  active.add(animation);
  const forget = () => active.delete(animation);
  animation.addEventListener("finish", forget, { once: true });
  animation.addEventListener("cancel", forget, { once: true });
  return animation;
}

function showPendingHighlight() {
  const board = pendingHighlight;
  board?.removeAttribute("data-move-highlight-pending");
  pendingHighlight = undefined;
  return board;
}

export function cutProgrammeMotion(keep?: HTMLElement): void {
  for (const animation of active) animation.cancel();
  active.clear();
  if (departing && departing.layer !== keep) departing.layer.remove();
  departing = undefined;
  showPendingHighlight();
}

reducedMotion.addEventListener("change", () => {
  if (reducedMotion.matches) cutProgrammeMotion();
});

export function revealPanel(panel: HTMLElement, delay = 0): void {
  animate(panel, [
    { opacity: delay ? 0 : .38, transform: "translate(64px, 28px) scale(.965)" },
    { opacity: 1, transform: "translate(0, 0) scale(1)" },
  ], { duration: 760, delay, easing: panelEase, fill: "backwards" });
}

function depart(layer: HTMLElement, frames: Keyframe[], timing: KeyframeAnimationOptions, startTime: CSSNumberish | null): void {
  layer.dataset.departing = "";
  layer.inert = true;
  layer.setAttribute("aria-hidden", "true");
  layer.querySelectorAll("[data-testid]").forEach(node => node.removeAttribute("data-testid"));
  const animation = animate(layer, frames, { ...timing, fill: "forwards" }, startTime);
  departing = { layer, animation };
  animation.addEventListener("finish", () => {
    if (departing?.animation !== animation) return;
    layer.remove();
    departing = undefined;
    const settled = showPendingHighlight();
    settled?.querySelectorAll("[data-last-move-square]").forEach(square => {
      animate(square, [{ opacity: 0 }, { opacity: 1 }], {
        duration: 220,
        easing: panelEase,
        fill: "backwards",
      });
    });
  }, { once: true });
}

function revealPlayedMove(board: HTMLElement, panel: HTMLElement, delay: number): void {
  board.dataset.moveHighlightPending = "";
  pendingHighlight = board;
  revealPanel(panel, delay);
}

function pose(element: HTMLElement): Keyframe {
  const style = getComputedStyle(element);
  return { transform: style.transform, opacity: style.opacity };
}

function offstage(programme: HTMLElement, anchor: HTMLElement): string {
  const x = programme.offsetWidth - anchor.offsetLeft;
  // In portrait the analysis board lands below the live board and its move
  // list lands alongside it. Enter from the lower right to clear both.
  const y = programme.parentElement?.dataset.orientation === "portrait"
    ? programme.offsetHeight - anchor.offsetTop : 0;
  return `translate(${x}px, ${y}px)`;
}

export function interruptPanel(programme: HTMLElement, markup: string): void {
  const panel = programme.querySelector<HTMLElement>(".comparison-panel:not([data-departing])")!;
  const board = programme.querySelector<HTMLElement>(".actual-board-wrap")!;
  const from = pose(panel);
  // Retire old-root content on the first frame; only the panel surface travels out.
  if (programme.dataset.state === "underway") panel.replaceChildren();
  cutProgrammeMotion();
  panel.insertAdjacentHTML("beforebegin", markup);
  const next = panel.previousElementSibling as HTMLElement;
  depart(panel, [from, { transform: offstage(programme, panel), opacity: 0 }],
    { duration: interruptionDuration, easing: travelEase }, programme.ownerDocument.timeline.currentTime);
  revealPlayedMove(board, next, interruptionDuration);
}

export function switchSpotlight(
  programme: HTMLElement,
  spotlight: boolean,
  incomingMarkup: string,
  motion: Motion,
): void {
  const actual = programme.querySelector<HTMLElement>(".actual-game")!;
  const board = actual.querySelector<HTMLElement>(".actual-board-wrap")!;
  const leaving = programme.querySelector<HTMLElement>(
    spotlight ? ".comparison-panel:not([data-departing])" : ".spotlight-layer",
  )!;
  const from = motion === "cut" ? undefined : board.getBoundingClientRect();
  const portrait = programme.parentElement?.dataset.orientation === "portrait";
  const labels = from && portrait ? Array.from(actual.querySelectorAll<HTMLElement>(
    ".player-identity, [data-clock], .board-eval-readout",
  ), element => ({ element, before: element.getBoundingClientRect() })) : [];
  const leavingStart = pose(leaving);
  cutProgrammeMotion(leaving);

  if (motion === "interruption" && (programme.dataset.state === "underway" || programme.parentElement?.dataset.orientation === "portrait")) {
    leaving.querySelectorAll(portrait ? ".analysis-region, .variation-rail" : ".analysis-board, .variation-rail").forEach(node => node.replaceChildren());
  }
  actual.classList.toggle("large-actual", !spotlight);
  actual.classList.toggle("mini-actual", spotlight);
  board.classList.toggle("mini-board", spotlight);
  const position = actual.querySelector<HTMLElement>(".mini-position")!;
  position.hidden = !spotlight;
  if (!spotlight) programme.querySelector(".comparison-panel:not([data-departing])")?.remove();
  actual.insertAdjacentHTML("afterend", incomingMarkup);
  const incoming = actual.nextElementSibling as HTMLElement;
  if (!from) {
    leaving.remove();
    return;
  }

  // Both board edges interpolate with the same progress. A gap at both
  // endpoints leaves a gap throughout, including when resuming from mid-flight.
  const to = actual.getBoundingClientRect();
  const canvasScale = programme.getBoundingClientRect().width / programme.offsetWidth;
  const duration = motion === "interruption" ? interruptionDuration : spotlightDuration;
  const startTime = programme.ownerDocument.timeline.currentTime;
  const travel = { duration, easing: travelEase, fill: "backwards" } as const;
  const line = (spotlight ? incoming : leaving).querySelector<HTMLElement>(".analysis-region")!;
  const outside = offstage(programme, line);
  if (canvasScale > 0 && to.width > 0) {
    // The portrait player rows reflow when the board shrinks. Anchor the
    // transform to the played squares, including on a mid-flight reversal.
    const targetBoard = board.getBoundingClientRect();
    const ratio = from.width / targetBoard.width;
    const x = (from.left - to.left - (targetBoard.left - to.left) * ratio) / canvasScale;
    const y = (from.top - to.top - (targetBoard.top - to.top) * ratio) / canvasScale;
    const layoutWidth = actual.offsetWidth * canvasScale;
    // The mini board stacks its clocks below the names. Start each label at its
    // painted position and size, even when reversing a transition mid-flight.
    for (const { element, before } of labels) {
      const after = element.getBoundingClientRect();
      const firstX = from.left + (after.left - targetBoard.left) * ratio;
      const firstY = from.top + (after.top - targetBoard.top) * ratio;
      const dx = (before.left - firstX) / (canvasScale * ratio);
      const dy = (before.top - firstY) / (canvasScale * ratio);
      animate(element, [
        { transformOrigin: "top left", transform: `translate(${dx}px, ${dy}px) scale(${1 / ratio})` },
        { transformOrigin: "top left", transform: "none" },
      ], travel, startTime);
    }
    if (portrait && spotlight) animate(actual.querySelector(".board-slug")!,
      [{ opacity: 0, offset: 0 }, { opacity: 0, offset: .66 }, { opacity: 1 }], travel, startTime);
    animate(actual, [
      { transform: `translate(${x}px, ${y}px) scale(${ratio * to.width / layoutWidth})` },
      { transform: `translate(0, 0) scale(${to.width / layoutWidth})` },
    ], travel, startTime);
  }

  // Only the outgoing artwork survives the cut; it can no longer represent a live scene.
  depart(leaving, [
    leavingStart,
    spotlight ? { transform: "translate(80px, -32px) scale(.97)", opacity: 0 }
      : { transform: outside, opacity: 1 },
  ], {
    duration: spotlight ? 460 : duration,
    easing: spotlight ? panelEase : travelEase,
  }, startTime);

  if (spotlight) {
    animate(incoming, [{ transform: outside }, { transform: "none" }], travel, startTime);
    animate(position, [{ opacity: 0 }, { opacity: 1 }],
      { duration: 280, delay: duration - 280, easing: panelEase, fill: "backwards" });
  } else if (motion === "interruption") {
    revealPlayedMove(board, incoming, duration);
  } else revealPanel(incoming, 360);
}
