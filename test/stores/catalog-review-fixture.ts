import type { decisionInput } from "../../src/catalog/mapdecide";

export function chooseCatalogGame(name: string): Ai {
  return {
    async run(_model: string, { questions }: ReturnType<typeof decisionInput>) {
      const choice = Object.entries(questions.game.criteria).find(([, candidate]) =>
        candidate.startsWith(`${name} (`),
      )?.[0];
      if (choice === undefined) throw new Error(`Missing catalog candidate: ${name}`);
      return { answers: { game: { choice, probabilities: { [choice]: 0.99 } } } };
    },
  } as unknown as Ai;
}
