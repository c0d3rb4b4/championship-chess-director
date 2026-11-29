export const programmeThemes = [
  { id: "classic", label: "Classic", description: "Silver and graphite" },
  { id: "after-dark", label: "After Dark", description: "Violet and electric lime" },
] as const;

export type ProgrammeTheme = (typeof programmeThemes)[number]["id"];
export const defaultProgrammeTheme = "classic" satisfies ProgrammeTheme;

export function isProgrammeTheme(value: unknown): value is ProgrammeTheme {
  return programmeThemes.some(theme => theme.id === value);
}
