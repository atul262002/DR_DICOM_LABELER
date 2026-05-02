export const DR_CLASSES = [
  { id: 0 as const, name: "No DR", keys: ["0"] as const },
  { id: 1 as const, name: "Mild DR", keys: ["1"] as const },
  { id: 2 as const, name: "Moderate DR", keys: ["2"] as const },
  { id: 3 as const, name: "Severe DR", keys: ["3"] as const },
  { id: 4 as const, name: "Proliferative DR", keys: ["4"] as const },
  { id: 5 as const, name: "Non gradeable", keys: ["5"] as const },
];

export type DRGrade = (typeof DR_CLASSES)[number]["id"];

export function classById(id: number) {
  return DR_CLASSES.find((c) => c.id === id);
}
