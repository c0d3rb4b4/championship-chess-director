// The composition can change without a new released snapshot.
export function isPortrait() {
  return typeof document !== "undefined" && document.getElementById("app")?.dataset.orientation === "portrait";
}
